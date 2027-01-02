//! Shared card-art cache and Tauri custom protocol `hsart://`.
//!
//! Routes are strictly whitelisted and always map to the fixed upstream
//! HearthstoneJSON art host; cache files live under `{cache_dir}/art/...`.
//! Downloads share one reqwest client, a global concurrency limiter and
//! per-key singleflight de-duplication, validate image magic bytes, and are
//! committed via atomic temp-file rename.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use reqwest::Client;
use tauri::http::{header, Method, Request, Response, StatusCode};
use tokio::sync::Semaphore;

pub(crate) const CARD_ART_UPSTREAM_BASE: &str = "https://art.hearthstonejson.com/v1";
const CACHE_CONTROL_IMMUTABLE: &str = "public, max-age=604800, immutable";
const CACHE_CONTROL_NO_STORE: &str = "no-store";
const MAX_CONCURRENT_DOWNLOADS: usize = 12;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(12);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_CARD_ID_LEN: usize = 64;

const HS_LOCALES: &[&str] = &[
    "zhCN", "zhTW", "enUS", "enGB", "deDE", "esES", "esMX", "frFR", "itIT", "jaJP", "koKR",
    "plPL", "ptBR", "ruRU", "thTH",
];

type Reply = Response<Vec<u8>>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ArtKind {
    Tile,
    Render,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ArtRoute {
    pub kind: ArtKind,
    pub card_id: String,
    pub locale: Option<String>,
    pub size: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ArtError {
    NotFound,
    BadGateway,
}

impl ArtRoute {
    pub(crate) fn tile(card_id: &str) -> Result<Self, ArtError> {
        if !is_valid_card_id(card_id) {
            return Err(ArtError::BadGateway);
        }
        Ok(Self {
            kind: ArtKind::Tile,
            card_id: card_id.to_string(),
            locale: None,
            size: None,
        })
    }

    pub(crate) fn render(card_id: &str, locale: &str, size: &str) -> Result<Self, ArtError> {
        if !is_valid_card_id(card_id) || !is_valid_locale(locale) || !is_valid_size(size) {
            return Err(ArtError::BadGateway);
        }
        Ok(Self {
            kind: ArtKind::Render,
            card_id: card_id.to_string(),
            locale: Some(locale.to_string()),
            size: Some(size.to_string()),
        })
    }

    pub(crate) fn relative_path(&self) -> PathBuf {
        match self.kind {
            ArtKind::Tile => PathBuf::from("art")
                .join("tile")
                .join(format!("{}.jpg", self.card_id)),
            ArtKind::Render => {
                let locale = self.locale.as_deref().unwrap_or("enUS");
                let size = self.size.as_deref().unwrap_or("256x");
                PathBuf::from("art")
                    .join("render")
                    .join(locale)
                    .join(size)
                    .join(format!("{}.png", self.card_id))
            }
        }
    }

    pub(crate) fn upstream_url(&self, base: &str) -> String {
        let base = base.trim_end_matches('/');
        match self.kind {
            ArtKind::Tile => format!("{base}/tiles/{}.jpg", self.card_id),
            ArtKind::Render => {
                let locale = self.locale.as_deref().unwrap_or("enUS");
                let size = self.size.as_deref().unwrap_or("256x");
                format!(
                    "{base}/render/latest/{locale}/{size}/{}.png",
                    self.card_id
                )
            }
        }
    }

    fn content_type(&self) -> &'static str {
        match self.kind {
            ArtKind::Tile => "image/jpeg",
            ArtKind::Render => "image/png",
        }
    }

    fn matches_magic(&self, bytes: &[u8]) -> bool {
        match self.kind {
            ArtKind::Tile => is_jpeg(bytes),
            ArtKind::Render => is_png(bytes),
        }
    }
}

fn is_valid_card_id(card_id: &str) -> bool {
    let len = card_id.len();
    if len == 0 || len > MAX_CARD_ID_LEN {
        return false;
    }
    card_id
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn is_valid_locale(locale: &str) -> bool {
    HS_LOCALES.contains(&locale)
}

fn is_valid_size(size: &str) -> bool {
    matches!(size, "256x" | "512x")
}

fn is_jpeg(bytes: &[u8]) -> bool {
    bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF
}

fn is_png(bytes: &[u8]) -> bool {
    bytes.len() >= 8 && bytes[..8] == [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]
}

pub(crate) fn parse_art_route(path: &str, query: Option<&str>) -> Result<ArtRoute, ()> {
    if query.is_some() {
        return Err(());
    }
    let trimmed = path.strip_prefix('/').ok_or(())?;
    let segments: Vec<&str> = trimmed.split('/').collect();
    match segments.as_slice() {
        ["tile", filename] => {
            let card_id = filename.strip_suffix(".jpg").ok_or(())?;
            if !is_valid_card_id(card_id) {
                return Err(());
            }
            Ok(ArtRoute {
                kind: ArtKind::Tile,
                card_id: card_id.to_string(),
                locale: None,
                size: None,
            })
        }
        ["render", locale, size, filename] => {
            let card_id = filename.strip_suffix(".png").ok_or(())?;
            if !is_valid_card_id(card_id) || !is_valid_locale(locale) || !is_valid_size(size) {
                return Err(());
            }
            Ok(ArtRoute {
                kind: ArtKind::Render,
                card_id: card_id.to_string(),
                locale: Some((*locale).to_string()),
                size: Some((*size).to_string()),
            })
        }
        _ => Err(()),
    }
}

fn shared_client() -> &'static Client {
    static CLIENT: OnceLock<Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        Client::builder()
            .timeout(REQUEST_TIMEOUT)
            .connect_timeout(CONNECT_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .user_agent("HearthLens/0.9 card-art")
            .build()
            .expect("failed to build shared card-art HTTP client")
    })
}

fn shared_semaphore() -> &'static Semaphore {
    static SEMAPHORE: OnceLock<Semaphore> = OnceLock::new();
    SEMAPHORE.get_or_init(|| Semaphore::new(MAX_CONCURRENT_DOWNLOADS))
}

type InflightMap = HashMap<String, Arc<tokio::sync::OnceCell<Result<Vec<u8>, ArtError>>>>;

fn inflight_locks() -> &'static Mutex<InflightMap> {
    static INFLIGHT: OnceLock<Mutex<InflightMap>> = OnceLock::new();
    INFLIGHT.get_or_init(|| Mutex::new(HashMap::new()))
}

fn lock_map(map: &Mutex<InflightMap>) -> std::sync::MutexGuard<'_, InflightMap> {
    map.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn read_cached_file(path: &Path, route: &ArtRoute) -> Option<Vec<u8>> {
    match fs::read(path) {
        Ok(bytes) if !bytes.is_empty() && route.matches_magic(&bytes) => Some(bytes),
        _ => None,
    }
}

fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "缓存目标路径无父目录".to_string())?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    crate::atomic_file::replace(path, bytes)
}

async fn download_art(route: &ArtRoute, upstream_base: &str) -> Result<Vec<u8>, ArtError> {
    let _permit = shared_semaphore()
        .acquire()
        .await
        .map_err(|_| ArtError::BadGateway)?;
    let resp = shared_client()
        .get(route.upstream_url(upstream_base))
        .send()
        .await
        .map_err(|_| ArtError::BadGateway)?;
    let status = resp.status();
    if status == reqwest::StatusCode::NOT_FOUND {
        return Err(ArtError::NotFound);
    }
    if status != reqwest::StatusCode::OK {
        return Err(ArtError::BadGateway);
    }
    let bytes = resp.bytes().await.map_err(|_| ArtError::BadGateway)?;
    if bytes.is_empty() || !route.matches_magic(&bytes) {
        return Err(ArtError::BadGateway);
    }
    Ok(bytes.to_vec())
}

struct InflightGuard {
    key: String,
    flight: Arc<tokio::sync::OnceCell<Result<Vec<u8>, ArtError>>>,
}

impl InflightGuard {
    fn new(key: String, flight: Arc<tokio::sync::OnceCell<Result<Vec<u8>, ArtError>>>) -> Self {
        Self { key, flight }
    }
}

impl Drop for InflightGuard {
    fn drop(&mut self) {
        let mut map = lock_map(inflight_locks());
        if let Some(current) = map.get(&self.key) {
            if Arc::ptr_eq(current, &self.flight) {
                map.remove(&self.key);
            }
        }
    }
}

pub(crate) async fn fetch_art_bytes_from(
    cache_dir: &Path,
    route: &ArtRoute,
    upstream_base: &str,
) -> Result<Vec<u8>, ArtError> {
    let target_path = cache_dir.join(route.relative_path());
    if let Some(bytes) = read_cached_file(&target_path, route) {
        return Ok(bytes);
    }

    let key = format!("{upstream_base}|{}", target_path.display());
    let flight = {
        let mut map = lock_map(inflight_locks());
        map.entry(key.clone())
            .or_insert_with(|| Arc::new(tokio::sync::OnceCell::new()))
            .clone()
    };
    let _guard = InflightGuard::new(key, flight.clone());
    flight
        .get_or_init(|| async {
            if let Some(bytes) = read_cached_file(&target_path, route) {
                return Ok(bytes);
            }
            let bytes = download_art(route, upstream_base).await?;
            atomic_write(&target_path, &bytes).map_err(|_| ArtError::BadGateway)?;
            Ok(bytes)
        })
        .await
        .clone()
}

pub(crate) async fn ensure_art_file(
    cache_dir: &Path,
    route: &ArtRoute,
) -> Result<PathBuf, ArtError> {
    fetch_art_bytes_from(cache_dir, route, CARD_ART_UPSTREAM_BASE).await?;
    Ok(cache_dir.join(route.relative_path()))
}

fn response_base(status: StatusCode) -> tauri::http::response::Builder {
    Response::builder()
        .status(status)
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
}

fn empty_response(status: StatusCode) -> Reply {
    response_base(status)
        .header(header::CACHE_CONTROL, CACHE_CONTROL_NO_STORE)
        .body(Vec::new())
        .unwrap()
}

fn bad_request() -> Reply {
    empty_response(StatusCode::BAD_REQUEST)
}

fn method_not_allowed() -> Reply {
    response_base(StatusCode::METHOD_NOT_ALLOWED)
        .header(header::CACHE_CONTROL, CACHE_CONTROL_NO_STORE)
        .header(header::ALLOW, "GET, HEAD, OPTIONS")
        .body(Vec::new())
        .unwrap()
}

fn options_response() -> Reply {
    response_base(StatusCode::NO_CONTENT)
        .header(header::CACHE_CONTROL, CACHE_CONTROL_NO_STORE)
        .header(header::ACCESS_CONTROL_ALLOW_METHODS, "GET, HEAD, OPTIONS")
        .header(header::ACCESS_CONTROL_ALLOW_HEADERS, "*")
        .header(header::ALLOW, "GET, HEAD, OPTIONS")
        .body(Vec::new())
        .unwrap()
}

fn image_response(route: &ArtRoute, head_only: bool, bytes: Vec<u8>) -> Reply {
    let builder = response_base(StatusCode::OK)
        .header(header::CONTENT_TYPE, route.content_type())
        .header(header::CACHE_CONTROL, CACHE_CONTROL_IMMUTABLE)
        .header(header::CONTENT_LENGTH, bytes.len().to_string());
    if head_only {
        builder.body(Vec::new()).unwrap()
    } else {
        builder.body(bytes).unwrap()
    }
}

pub(crate) async fn handle_protocol_request_with_base(
    request: Request<Vec<u8>>,
    cache_dir: &Path,
    upstream_base: &str,
) -> Reply {
    if *request.method() == Method::OPTIONS {
        if parse_art_route(request.uri().path(), request.uri().query()).is_err() {
            return bad_request();
        }
        return options_response();
    }
    if !matches!(*request.method(), Method::GET | Method::HEAD) {
        return method_not_allowed();
    }
    let route = match parse_art_route(request.uri().path(), request.uri().query()) {
        Ok(route) => route,
        Err(()) => return bad_request(),
    };
    match fetch_art_bytes_from(cache_dir, &route, upstream_base).await {
        Ok(bytes) => image_response(&route, *request.method() == Method::HEAD, bytes),
        Err(ArtError::NotFound) => empty_response(StatusCode::NOT_FOUND),
        Err(ArtError::BadGateway) => empty_response(StatusCode::BAD_GATEWAY),
    }
}

pub(crate) async fn handle_protocol_request(
    request: Request<Vec<u8>>,
    cache_dir: &Path,
) -> Reply {
    handle_protocol_request_with_base(request, cache_dir, CARD_ART_UPSTREAM_BASE).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    const JPEG: &[u8] = &[0xFF, 0xD8, 0xFF, 0xE0, b'j', b'p', b'g'];
    const PNG: &[u8] = &[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, b'p', b'n', b'g'];

    fn temp_cache(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "hearthlens-card-art-{tag}-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    type MockHandler = Arc<dyn Fn(usize, &str) -> (u16, Vec<u8>, u64) + Send + Sync>;

    struct MockServer {
        base: String,
        hits: Arc<AtomicUsize>,
        task: tokio::task::JoinHandle<()>,
    }

    impl Drop for MockServer {
        fn drop(&mut self) {
            self.task.abort();
        }
    }

    async fn spawn_mock(handler: MockHandler) -> MockServer {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_for_task = hits.clone();
        let task = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let handler = handler.clone();
                let hits = hits_for_task.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let Ok(n) = socket.read(&mut buf).await else {
                        return;
                    };
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let path = req
                        .lines()
                        .next()
                        .and_then(|line| line.split_whitespace().nth(1))
                        .unwrap_or("/")
                        .to_string();
                    let hit = hits.fetch_add(1, Ordering::SeqCst) + 1;
                    let (status, body, delay_ms) = handler(hit, &path);
                    if delay_ms > 0 {
                        tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                    }
                    let reason = match status {
                        200 => "OK",
                        404 => "Not Found",
                        _ => "Error",
                    };
                    let response = format!(
                        "HTTP/1.1 {status} {reason}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = socket.write_all(response.as_bytes()).await;
                    let _ = socket.write_all(&body).await;
                    let _ = socket.shutdown().await;
                });
            }
        });
        MockServer {
            base: format!("http://{}:{}/v1", addr.ip(), addr.port()),
            hits,
            task,
        }
    }

    fn get_request(uri: &str) -> Request<Vec<u8>> {
        Request::builder()
            .method(Method::GET)
            .uri(uri)
            .body(Vec::new())
            .unwrap()
    }

    fn head_request(uri: &str) -> Request<Vec<u8>> {
        Request::builder()
            .method(Method::HEAD)
            .uri(uri)
            .body(Vec::new())
            .unwrap()
    }

    #[test]
    fn route_whitelist_accepts_valid_paths_and_rejects_traversal_or_bad_queries() {
        let tile = parse_art_route("/tile/CORE_EDR_004_2026.jpg", None).unwrap();
        assert_eq!(tile.kind, ArtKind::Tile);
        assert_eq!(tile.card_id, "CORE_EDR_004_2026");
        assert_eq!(
            tile.relative_path(),
            PathBuf::from("art/tile/CORE_EDR_004_2026.jpg")
        );

        let render = parse_art_route("/render/zhCN/512x/CORE_EDR_004_2026.png", None).unwrap();
        assert_eq!(render.kind, ArtKind::Render);
        assert_eq!(
            render.relative_path(),
            PathBuf::from("art/render/zhCN/512x/CORE_EDR_004_2026.png")
        );
        assert!(parse_art_route("/render/zhCN/256x/CORE_EDR_004_2026.png", None).is_ok());
        assert!(parse_art_route("/render/enUS/512x/A.png", None).is_ok());
        assert!(parse_art_route("/render/frFR/512x/A.png", None).is_ok());

        for bad in [
            "/tile/.jpg",
            "/tile/..jpg",
            "/tile/../secret.jpg",
            "/tile/a.b.jpg",
            "/tile/a_b-C9.jpg/extra",
            "/tile/a%2Fb.jpg",
            "/tile/a\\b.jpg",
            "/tile/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg",
            "/render/zhcn/256x/A.png",
            "/render/aaAA/256x/A.png",
            "/render/ptPT/256x/A.png",
            "/render/zhCN/128x/A.png",
            "/render/zhCN/1024x/A.png",
            "/render/../256x/A.png",
            "/render/zhCN/256x/../A.png",
            "/render/zhCN/256x/A.PNG",
            "/render/zhCN/256x/A.jpg",
            "/other/A.jpg",
            "tile/A.jpg",
            "/tile/A.jpg/",
        ] {
            assert!(parse_art_route(bad, None).is_err(), "must reject {bad}");
        }
        assert!(parse_art_route("/tile/A.jpg", Some("v=1")).is_err());
        assert!(parse_art_route("/tile/A.jpg", Some("")).is_err());
    }

    #[tokio::test]
    async fn protocol_methods_options_cors_and_bad_paths_never_touch_cache() {
        let cache = temp_cache("methods");
        let options = Request::builder()
            .method(Method::OPTIONS)
            .uri("hsart://localhost/tile/A.jpg")
            .body(Vec::new())
            .unwrap();
        let resp = handle_protocol_request_with_base(options, &cache, "http://127.0.0.1:9/v1")
            .await;
        assert_eq!(resp.status(), StatusCode::NO_CONTENT);
        assert_eq!(resp.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN], "*");
        assert!(resp.headers()[header::ACCESS_CONTROL_ALLOW_METHODS]
            .to_str()
            .unwrap()
            .contains("GET"));
        assert!(resp.body().is_empty());

        for bad_options_uri in ["hsart://localhost/no?x=y", "hsart://localhost/tile/A.jpg?x=1"] {
            let bad_options = Request::builder()
                .method(Method::OPTIONS)
                .uri(bad_options_uri)
                .body(Vec::new())
                .unwrap();
            let resp = handle_protocol_request_with_base(
                bad_options,
                &cache,
                "http://127.0.0.1:9/v1",
            )
            .await;
            assert_eq!(resp.status(), StatusCode::BAD_REQUEST, "{bad_options_uri}");
            assert_eq!(resp.headers()[header::CACHE_CONTROL], CACHE_CONTROL_NO_STORE);
        }

        let post = Request::builder()
            .method(Method::POST)
            .uri("hsart://localhost/tile/A.jpg")
            .body(Vec::new())
            .unwrap();
        let resp = handle_protocol_request_with_base(post, &cache, "http://127.0.0.1:9/v1").await;
        assert_eq!(resp.status(), StatusCode::METHOD_NOT_ALLOWED);
        assert_eq!(resp.headers()[header::ALLOW], "GET, HEAD, OPTIONS");
        assert_eq!(resp.headers()[header::CACHE_CONTROL], CACHE_CONTROL_NO_STORE);

        for uri in [
            "hsart://localhost/tile/..%2Fsecret.jpg",
            "hsart://localhost/tile/../A.jpg",
            "http://hsart.localhost/render/zhCN/128x/A.png",
            "http://hsart.localhost/tile/A.jpg?x=1",
            "http://hsart.localhost/tile/A.jpg?",
        ] {
            let resp =
                handle_protocol_request_with_base(get_request(uri), &cache, "http://127.0.0.1:9/v1")
                    .await;
            assert_eq!(resp.status(), StatusCode::BAD_REQUEST, "{uri}");
            assert_eq!(resp.headers()[header::CACHE_CONTROL], CACHE_CONTROL_NO_STORE);
        }
        assert!(!cache.join("art").exists());
        let _ = fs::remove_dir_all(&cache);
    }

    #[tokio::test]
    async fn disk_cache_hit_returns_directly_without_network_and_tracks_locale_size() {
        let cache = temp_cache("cache-hit");
        let server = spawn_mock(Arc::new(|_, _| (200, PNG.to_vec(), 0))).await;
        let render = parse_art_route("/render/zhTW/512x/CARD_A.png", None).unwrap();
        let target = cache.join(render.relative_path());
        fs::create_dir_all(target.parent().unwrap()).unwrap();
        fs::write(&target, PNG).unwrap();
        let bytes = fetch_art_bytes_from(&cache, &render, &server.base).await.unwrap();
        assert_eq!(bytes, PNG);
        assert_eq!(server.hits.load(Ordering::SeqCst), 0);

        // Same card at another locale/size is a distinct cache entry.
        let other = parse_art_route("/render/zhCN/256x/CARD_A.png", None).unwrap();
        let fetched = fetch_art_bytes_from(&cache, &other, &server.base).await.unwrap();
        assert_eq!(fetched, PNG);
        assert_eq!(server.hits.load(Ordering::SeqCst), 1);
        assert_eq!(
            fs::read(cache.join("art/render/zhCN/256x/CARD_A.png")).unwrap(),
            PNG
        );
        let _ = fs::remove_dir_all(&cache);
    }

    #[tokio::test]
    async fn magic_validation_rejects_fake_error_pages_and_leaves_no_partial_files() {
        let cache = temp_cache("magic");
        let server = spawn_mock(Arc::new(|_, _| {
            (200, b"<html>proxy error</html>".to_vec(), 0)
        }))
        .await;
        let tile = parse_art_route("/tile/CARD_BAD.jpg", None).unwrap();
        let err = fetch_art_bytes_from(&cache, &tile, &server.base)
            .await
            .unwrap_err();
        assert_eq!(err, ArtError::BadGateway);
        let target = cache.join(tile.relative_path());
        assert!(!target.exists());
        assert!(!target.parent().unwrap().exists());

        // Empty body and wrong magic for the expected type are also rejected.
        let empty_server = spawn_mock(Arc::new(|_, _| (200, Vec::new(), 0))).await;
        assert_eq!(
            fetch_art_bytes_from(&cache, &tile, &empty_server.base)
                .await
                .unwrap_err(),
            ArtError::BadGateway
        );
        let wrong_server = spawn_mock(Arc::new(|_, _| (200, JPEG.to_vec(), 0))).await;
        let render = parse_art_route("/render/zhCN/256x/CARD_BAD.png", None).unwrap();
        assert_eq!(
            fetch_art_bytes_from(&cache, &render, &wrong_server.base)
                .await
                .unwrap_err(),
            ArtError::BadGateway
        );
        assert!(!cache.join(render.relative_path()).exists());
        let _ = fs::remove_dir_all(&cache);
    }

    #[tokio::test]
    async fn singleflight_dedupes_concurrent_downloads_for_same_key() {
        let cache = temp_cache("singleflight");
        let server = spawn_mock(Arc::new(|_, _| (200, JPEG.to_vec(), 150))).await;
        let tile = Arc::new(parse_art_route("/tile/CARD_SF.jpg", None).unwrap());
        let mut tasks = Vec::new();
        for _ in 0..8 {
            let cache = cache.clone();
            let route = tile.clone();
            let base = server.base.clone();
            tasks.push(tokio::spawn(async move {
                fetch_art_bytes_from(&cache, &route, &base).await
            }));
        }
        for task in tasks {
            assert_eq!(task.await.unwrap().unwrap(), JPEG);
        }
        assert_eq!(
            server.hits.load(Ordering::SeqCst),
            1,
            "same-key concurrent requests must share one upstream download"
        );
        assert_eq!(fs::read(cache.join(tile.relative_path())).unwrap(), JPEG);
        let _ = fs::remove_dir_all(&cache);
    }

    #[tokio::test]
    async fn head_returns_headers_with_empty_body_and_get_returns_cached_image() {
        let cache = temp_cache("head");
        let render = parse_art_route("/render/zhCN/256x/CARD_HEAD.png", None).unwrap();
        let target = cache.join(render.relative_path());
        fs::create_dir_all(target.parent().unwrap()).unwrap();
        fs::write(&target, PNG).unwrap();

        let resp = handle_protocol_request_with_base(
            head_request("hsart://localhost/render/zhCN/256x/CARD_HEAD.png"),
            &cache,
            "http://127.0.0.1:9/v1",
        )
        .await;
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(resp.headers()[header::CONTENT_TYPE], "image/png");
        assert_eq!(resp.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN], "*");
        assert_eq!(resp.headers()[header::CACHE_CONTROL], CACHE_CONTROL_IMMUTABLE);
        assert_eq!(resp.headers()[header::CONTENT_LENGTH], PNG.len().to_string());
        assert!(resp.body().is_empty());

        let resp = handle_protocol_request_with_base(
            get_request("http://hsart.localhost/render/zhCN/256x/CARD_HEAD.png"),
            &cache,
            "http://127.0.0.1:9/v1",
        )
        .await;
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(resp.body(), PNG);
        let _ = fs::remove_dir_all(&cache);
    }

    #[tokio::test]
    async fn upstream_404_and_errors_return_no_store_without_writing_cache() {
        let cache = temp_cache("errors");
        let not_found = spawn_mock(Arc::new(|_, _| (404, b"missing".to_vec(), 0))).await;
        let tile = parse_art_route("/tile/CARD_404.jpg", None).unwrap();
        let resp = handle_protocol_request_with_base(
            get_request("hsart://localhost/tile/CARD_404.jpg"),
            &cache,
            &not_found.base,
        )
        .await;
        assert_eq!(resp.status(), StatusCode::NOT_FOUND);
        assert_eq!(resp.headers()[header::CACHE_CONTROL], CACHE_CONTROL_NO_STORE);
        assert!(resp.body().is_empty());
        assert!(!cache.join(tile.relative_path()).exists());

        let upstream_error = spawn_mock(Arc::new(|_, _| (500, b"oops".to_vec(), 0))).await;
        let resp = handle_protocol_request_with_base(
            get_request("hsart://localhost/tile/CARD_500.jpg"),
            &cache,
            &upstream_error.base,
        )
        .await;
        assert_eq!(resp.status(), StatusCode::BAD_GATEWAY);
        assert_eq!(resp.headers()[header::CACHE_CONTROL], CACHE_CONTROL_NO_STORE);
        assert!(!cache.join("art/tile/CARD_500.jpg").exists());

        let fake = spawn_mock(Arc::new(|_, _| {
            (200, b"<html>bad gateway</html>".to_vec(), 0)
        }))
        .await;
        let resp = handle_protocol_request_with_base(
            get_request("hsart://localhost/tile/CARD_FAKE.jpg"),
            &cache,
            &fake.base,
        )
        .await;
        assert_eq!(resp.status(), StatusCode::BAD_GATEWAY);
        assert_eq!(resp.headers()[header::CACHE_CONTROL], CACHE_CONTROL_NO_STORE);
        assert!(!cache.join("art/tile/CARD_FAKE.jpg").exists());
        let _ = fs::remove_dir_all(&cache);
    }

    #[tokio::test]
    async fn atomic_write_replaces_existing_target_and_cleans_temp_files() {
        let cache = temp_cache("atomic");
        let target = cache.join("art/tile/OVERWRITE.jpg");
        atomic_write(&target, JPEG).unwrap();
        atomic_write(&target, &[0xFF, 0xD8, 0xFF, 1, 2, 3]).unwrap();
        assert_eq!(fs::read(&target).unwrap(), &[0xFF, 0xD8, 0xFF, 1, 2, 3]);
        let leftovers: Vec<_> = fs::read_dir(target.parent().unwrap())
            .unwrap()
            .flatten()
            .filter(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "temp files must be cleaned up");
        let _ = fs::remove_dir_all(&cache);
    }
    #[tokio::test]
    async fn corrupted_legacy_cache_is_refetched_replaced_or_returns_502() {
        let cache = temp_cache("corrupt-cache");
        let server = spawn_mock(Arc::new(|_, _| (200, JPEG.to_vec(), 0))).await;
        let tile = parse_art_route("/tile/CARD_DIRTY.jpg", None).unwrap();
        let tile_target = cache.join(tile.relative_path());
        fs::create_dir_all(tile_target.parent().unwrap()).unwrap();
        fs::write(&tile_target, b"<html>old proxy error</html>").unwrap();

        let bytes = fetch_art_bytes_from(&cache, &tile, &server.base)
            .await
            .unwrap();
        assert_eq!(bytes, JPEG);
        assert_eq!(server.hits.load(Ordering::SeqCst), 1);
        assert_eq!(fs::read(&tile_target).unwrap(), JPEG);

        // A wrong-format (JPEG) file inside a render .png cache is also treated as a miss.
        let render = parse_art_route("/render/zhCN/512x/CARD_DIRTY.png", None).unwrap();
        let render_target = cache.join(render.relative_path());
        fs::create_dir_all(render_target.parent().unwrap()).unwrap();
        fs::write(&render_target, JPEG).unwrap();
        let png_server = spawn_mock(Arc::new(|_, _| (200, PNG.to_vec(), 0))).await;
        let bytes = fetch_art_bytes_from(&cache, &render, &png_server.base)
            .await
            .unwrap();
        assert_eq!(bytes, PNG);
        assert_eq!(png_server.hits.load(Ordering::SeqCst), 1);
        assert_eq!(fs::read(&render_target).unwrap(), PNG);

        // If the upstream cannot replace a corrupted legacy file, return 502 and
        // never echo the stale HTML bytes back to the webview.
        let failed_target = cache.join("art/tile/CARD_STALE.jpg");
        fs::create_dir_all(failed_target.parent().unwrap()).unwrap();
        fs::write(&failed_target, b"<html>stale error</html>").unwrap();
        let failing = spawn_mock(Arc::new(|_, _| (500, b"upstream down".to_vec(), 0))).await;
        let resp = handle_protocol_request_with_base(
            get_request("hsart://localhost/tile/CARD_STALE.jpg"),
            &cache,
            &failing.base,
        )
        .await;
        assert_eq!(resp.status(), StatusCode::BAD_GATEWAY);
        assert_eq!(resp.headers()[header::CACHE_CONTROL], CACHE_CONTROL_NO_STORE);
        assert!(resp.body().is_empty());
        assert!(!String::from_utf8_lossy(resp.body()).contains("stale"));
        assert_eq!(
            fs::read(&failed_target).unwrap(),
            b"<html>stale error</html>",
            "failed refresh leaves the old corrupted file unreachable, to retry next time"
        );

        let html_server = spawn_mock(Arc::new(|_, _| {
            (200, b"<html>still bad</html>".to_vec(), 0)
        }))
        .await;
        let resp = handle_protocol_request_with_base(
            get_request("hsart://localhost/tile/CARD_STALE.jpg"),
            &cache,
            &html_server.base,
        )
        .await;
        assert_eq!(resp.status(), StatusCode::BAD_GATEWAY);
        assert_eq!(resp.headers()[header::CACHE_CONTROL], CACHE_CONTROL_NO_STORE);
        assert!(resp.body().is_empty());
        let _ = fs::remove_dir_all(&cache);
    }

    #[tokio::test]
    async fn singleflight_guard_removes_own_entry_on_cancel_and_error_retry() {
        // Cancellation of the in-flight leader must release the map entry so a
        // subsequent retry starts a fresh download.
        let cache = temp_cache("singleflight-cancel");
        let server = spawn_mock(Arc::new(|_, _| (200, JPEG.to_vec(), 200))).await;
        let tile = Arc::new(parse_art_route("/tile/CARD_CANCEL.jpg", None).unwrap());
        let task = {
            let cache = cache.clone();
            let tile = tile.clone();
            let base = server.base.clone();
            tokio::spawn(async move { fetch_art_bytes_from(&cache, &tile, &base).await })
        };
        for _ in 0..200 {
            if server.hits.load(Ordering::SeqCst) >= 1 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert_eq!(server.hits.load(Ordering::SeqCst), 1);
        task.abort();
        let _ = task.await;
        let bytes = fetch_art_bytes_from(&cache, &tile, &server.base)
            .await
            .unwrap();
        assert_eq!(bytes, JPEG);
        assert_eq!(
            server.hits.load(Ordering::SeqCst),
            2,
            "cancelled leader must not leave a stuck singleflight entry"
        );
        assert_eq!(fs::read(cache.join(tile.relative_path())).unwrap(), JPEG);
        let _ = fs::remove_dir_all(&cache);

        // A failed attempt must remove its entry so the next call can retry.
        let retry_cache = temp_cache("singleflight-retry");
        let retry_server = spawn_mock(Arc::new(|hit, _| {
            if hit == 1 {
                (500, b"temporary failure".to_vec(), 0)
            } else {
                (200, JPEG.to_vec(), 0)
            }
        }))
        .await;
        let retry_tile = parse_art_route("/tile/CARD_RETRY.jpg", None).unwrap();
        assert_eq!(
            fetch_art_bytes_from(&retry_cache, &retry_tile, &retry_server.base)
                .await
                .unwrap_err(),
            ArtError::BadGateway
        );
        assert_eq!(
            fetch_art_bytes_from(&retry_cache, &retry_tile, &retry_server.base)
                .await
                .unwrap(),
            JPEG
        );
        assert_eq!(retry_server.hits.load(Ordering::SeqCst), 2);
        assert_eq!(
            fs::read(retry_cache.join(retry_tile.relative_path())).unwrap(),
            JPEG
        );
        let _ = fs::remove_dir_all(&retry_cache);
    }

    #[tokio::test]
    async fn atomic_write_failure_preserves_existing_target_and_cleans_temp() {
        let cache = temp_cache("atomic-fail");
        let target = cache.join("art/tile/KEEP.jpg");
        atomic_write(&target, JPEG).unwrap();
        let parent = target.parent().unwrap();

        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            let _lock = fs::OpenOptions::new()
                .read(true)
                .share_mode(1)
                .open(&target)
                .unwrap();
            let err = atomic_write(&target, &[0xFF, 0xD8, 0xFF, 9, 9, 9]);
            assert!(err.is_err(), "locked destination must fail replacement");
            assert_eq!(
                fs::read(&target).unwrap(),
                JPEG,
                "failed replacement must never delete the existing target"
            );
            let leftovers: Vec<_> = fs::read_dir(parent)
                .unwrap()
                .flatten()
                .filter(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
                .collect();
            assert!(leftovers.is_empty(), "temp file must be cleaned up on failure");
        }

        #[cfg(not(windows))]
        {
            let dir_target = cache.join("art/tile/DIR_TARGET.jpg");
            fs::create_dir_all(&dir_target).unwrap();
            assert!(atomic_write(&dir_target, JPEG).is_err());
            assert!(dir_target.is_dir(), "existing target directory remains intact");
            let leftovers: Vec<_> = fs::read_dir(parent)
                .unwrap()
                .flatten()
                .filter(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
                .collect();
            assert!(leftovers.is_empty(), "temp file must be cleaned up on failure");
            assert_eq!(fs::read(&target).unwrap(), JPEG);
        }
        let _ = fs::remove_dir_all(&cache);
    }

}
