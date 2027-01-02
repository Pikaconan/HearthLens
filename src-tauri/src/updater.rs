//! Client-side HearthLens update check (Windows + macOS).
//!
//! Reads the read-only `/v1/release.json` manifest from the official
//! HearthLens-Data origin and returns a strictly validated, structured update
//! result. Download links are always rebuilt from the controlled base URL and
//! validated `/dl/...` paths; server-provided external links are never trusted.

use crate::meta_browser::resolve_meta_api_base_url;
use serde::{Deserialize, Serialize};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const UPDATE_TIMEOUT_SECS: u64 = 8;
const RELEASE_TAG_BASE_URL: &str = "https://github.com/Pikaconan/HearthLens/releases/tag";
const MAX_NOTES_CHARS: usize = 2000;

const ERR_TIMEOUT: &str = "连接更新服务超时，请稍后重试";
const ERR_NETWORK: &str = "网络不可用，请检查网络连接后重试";
const ERR_RESPONSE: &str = "更新服务响应异常，请稍后重试";
const ERR_CLIENT: &str = "初始化网络客户端失败，请稍后重试";
const ERR_CONFIG: &str = "更新服务配置异常，请稍后重试";
const ERR_GENERIC: &str = "检查更新失败，请稍后重试";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub current_version: String,
    pub latest_version: String,
    pub latest_tag: String,
    pub has_update: bool,
    pub published_at: Option<String>,
    pub notes: Option<String>,
    pub download_url: String,
    pub download_filename: Option<String>,
    pub download_size: Option<u64>,
    pub release_url: String,
    pub platform: String,
    pub checked_at: i64,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReleaseManifest {
    #[serde(default)]
    schema_version: Option<u32>,
    #[serde(default)]
    tag: Option<String>,
    #[serde(default)]
    version: Option<String>,
    #[serde(default)]
    filename: Option<String>,
    #[serde(default)]
    size: Option<u64>,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    download_path: Option<String>,
    #[serde(default)]
    versioned_download_path: Option<String>,
    /// Accepted for forward compatibility but intentionally ignored: the
    /// release URL is always built from the fixed repository and validated tag.
    #[serde(default)]
    #[allow(dead_code)]
    release_url: Option<String>,
    #[serde(default)]
    notes: Option<String>,
    #[serde(default)]
    macos: Option<MacosReleaseAsset>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MacosReleaseAsset {
    #[serde(default)]
    filename: Option<String>,
    #[serde(default)]
    size: Option<u64>,
    #[serde(default)]
    download_path: Option<String>,
    #[serde(default)]
    versioned_download_path: Option<String>,
}

fn parse_component(part: &str) -> Option<u64> {
    if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    part.parse::<u64>().ok()
}

fn parse_strict_semver(rest: &str) -> Option<(u64, u64, u64)> {
    if rest.is_empty() {
        return None;
    }
    let mut parts = rest.split('.');
    let major = parse_component(parts.next()?)?;
    let minor = parse_component(parts.next()?)?;
    let patch = parse_component(parts.next()?)?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

/// Parse a strict three-part semver string (`major.minor.patch`), accepting an
/// optional single leading lowercase `v`. No whitespace, suffix or extra parts.
pub fn parse_semver(raw: &str) -> Option<(u64, u64, u64)> {
    let rest = raw.strip_prefix('v').unwrap_or(raw);
    parse_strict_semver(rest)
}

/// True only when both versions are valid and `latest` is strictly newer.
pub fn is_newer_version(current: &str, latest: &str) -> bool {
    match (parse_semver(current), parse_semver(latest)) {
        (Some(current), Some(latest)) => latest > current,
        _ => false,
    }
}

fn is_valid_release_tag(tag: &str) -> bool {
    let Some(rest) = tag.strip_prefix('v') else {
        return false;
    };
    parse_strict_semver(rest).is_some()
}

/// Validate a server-provided relative download path.
///
/// Only strict `/dl/<single-safe-segment>` paths are accepted. The optional
/// query is limited to the platform-specific `platform=<os>` parameter.
pub fn validate_download_path(raw: &str, platform: &str) -> Option<String> {
    if raw.is_empty() || raw.len() > 256 {
        return None;
    }
    if raw.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return None;
    }
    let lower = raw.to_ascii_lowercase();
    if raw.contains('\\')
        || raw.contains('#')
        || raw.contains("..")
        || raw.contains("://")
        || raw.contains('%')
        || lower.contains("%2e")
        || lower.contains("%2f")
        || lower.contains("%5c")
    {
        return None;
    }
    if !raw.starts_with("/dl/") || raw.contains("//") {
        return None;
    }
    let (path_part, query) = match raw.split_once('?') {
        Some((path, query)) => (path, Some(query)),
        None => (raw, None),
    };
    match platform {
        // macOS must explicitly request the DMG endpoint: `/dl/<tag>` without
        // `platform=macos` serves the Windows `.exe` on the Worker.
        "macos" => {
            if query != Some("platform=macos") {
                return None;
            }
        }
        "windows" => {
            if let Some(query) = query {
                if query != "platform=windows" {
                    return None;
                }
            }
        }
        _ => return None,
    }
    let segment = path_part.strip_prefix("/dl/")?;
    if segment.is_empty() || segment.contains('/') || segment == "." || segment == ".." {
        return None;
    }
    if !segment
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return None;
    }
    Some(raw.to_string())
}

fn sanitize_filename(raw: Option<&str>) -> Option<String> {
    let raw = raw?;
    if raw.is_empty() || raw.len() > 255 {
        return None;
    }
    if raw.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return None;
    }
    if raw.contains('/') || raw.contains('\\') || raw.contains("..") {
        return None;
    }
    if raw == "." || raw == ".." {
        return None;
    }
    Some(raw.to_string())
}

fn normalize_optional_text(raw: Option<&str>) -> Option<String> {
    let raw = raw?;
    let filtered: String = raw.chars().filter(|c| !c.is_control()).collect();
    let trimmed = filtered.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(trimmed.to_string())
}

/// Normalize optional release notes: unify line endings to `\n`, strip control
/// characters except `\n`, trim, and clip by Unicode scalar value to 2000 chars.
pub fn normalize_release_notes(raw: Option<&str>) -> Option<String> {
    let raw = raw?;
    let mut normalized = String::new();
    let chars: Vec<char> = raw.chars().collect();
    let mut index = 0;
    while index < chars.len() {
        let c = chars[index];
        if c == '\r' {
            if index + 1 < chars.len() && chars[index + 1] == '\n' {
                index += 1;
            }
            normalized.push('\n');
            index += 1;
            continue;
        }
        if c.is_control() && c != '\n' {
            index += 1;
            continue;
        }
        normalized.push(c);
        index += 1;
    }
    let trimmed = normalized.trim();
    if trimmed.is_empty() {
        return None;
    }
    let clipped: String = trimmed.chars().take(MAX_NOTES_CHARS).collect();
    let clipped = clipped.trim_end();
    if clipped.is_empty() {
        None
    } else {
        Some(clipped.to_string())
    }
}

fn build_notes(raw: Option<&str>) -> Option<String> {
    normalize_release_notes(raw)
}

fn current_platform() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else {
        "windows"
    }
}

fn now_unix_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Validate and normalize a `/v1/release.json` payload into a structured
/// update result. Pure so both old and new Worker payloads can be unit tested.
pub fn build_update_result(
    manifest_json: &str,
    current_version: &str,
    base_url: &str,
    platform: &str,
    checked_at: i64,
) -> Result<UpdateCheckResult, String> {
    let base = crate::meta_browser::validate_meta_api_base_url(base_url)
        .map_err(|_| ERR_CONFIG.to_string())?;
    if base.is_empty() {
        return Err(ERR_CONFIG.to_string());
    }
    let manifest: ReleaseManifest =
        serde_json::from_str(manifest_json).map_err(|_| ERR_RESPONSE.to_string())?;
    if let Some(schema) = manifest.schema_version {
        if schema != 1 {
            return Err(ERR_RESPONSE.to_string());
        }
    }
    let tag = manifest.tag.as_deref().unwrap_or("");
    if !is_valid_release_tag(tag) {
        return Err(ERR_RESPONSE.to_string());
    }
    let version = manifest.version.as_deref().unwrap_or("");
    if version != &tag[1..] || parse_semver(version).is_none() {
        return Err(ERR_RESPONSE.to_string());
    }
    let current = current_version.trim();
    let has_update = is_newer_version(current, version);
    let release_url = format!("{RELEASE_TAG_BASE_URL}/{tag}");
    let platform = if platform == "macos" { "macos" } else { "windows" };
    let notes = build_notes(manifest.notes.as_deref());
    let published_at = normalize_optional_text(manifest.published_at.as_deref());

    let (download_url, download_filename, download_size) = if platform == "macos" {
        let macos = manifest.macos.as_ref();
        let macos_path = macos.and_then(|asset| {
            asset
                .versioned_download_path
                .as_deref()
                .and_then(|path| validate_download_path(path, "macos"))
                .or_else(|| {
                    asset
                        .download_path
                        .as_deref()
                        .and_then(|path| validate_download_path(path, "macos"))
                })
        });
        match (macos, macos_path) {
            (Some(asset), Some(path)) => (
                format!("{base}{path}"),
                sanitize_filename(asset.filename.as_deref()),
                asset.size,
            ),
            // Old Worker without macOS asset metadata: point to the release
            // page instead of offering the Windows .exe filename/size.
            _ => (release_url.clone(), None, None),
        }
    } else {
        let download_path = manifest
            .versioned_download_path
            .as_deref()
            .and_then(|path| validate_download_path(path, "windows"))
            .or_else(|| {
                manifest
                    .download_path
                    .as_deref()
                    .and_then(|path| validate_download_path(path, "windows"))
            })
            .unwrap_or_else(|| format!("/dl/{tag}"));
        (
            format!("{base}{download_path}"),
            sanitize_filename(manifest.filename.as_deref()),
            manifest.size,
        )
    };

    Ok(UpdateCheckResult {
        current_version: current.to_string(),
        latest_version: version.to_string(),
        latest_tag: tag.to_string(),
        has_update,
        published_at,
        notes,
        download_url,
        download_filename,
        download_size,
        release_url,
        platform: platform.to_string(),
        checked_at,
    })
}

fn build_update_client() -> Result<reqwest::Client, String> {
    static CLIENT: std::sync::OnceLock<Result<reqwest::Client, String>> =
        std::sync::OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(UPDATE_TIMEOUT_SECS))
                .connect_timeout(Duration::from_secs(5))
                .user_agent(format!("HearthLens/{}", env!("CARGO_PKG_VERSION")))
                .build()
                .map_err(|_| ERR_CLIENT.to_string())
        })
        .clone()
}

fn classify_request_error(err: &reqwest::Error) -> String {
    if err.is_timeout() {
        ERR_TIMEOUT.to_string()
    } else if err.is_connect() || err.is_request() {
        ERR_NETWORK.to_string()
    } else {
        ERR_GENERIC.to_string()
    }
}

async fn fetch_release_body(base_url: &str) -> Result<String, String> {
    let client = build_update_client()?;
    let url = format!("{base_url}/v1/release.json");
    let response = client
        .get(url)
        .header(reqwest::header::ACCEPT, "application/json")
        .send()
        .await
        .map_err(|err| classify_request_error(&err))?;
    if !response.status().is_success() {
        return Err(ERR_RESPONSE.to_string());
    }
    response
        .text()
        .await
        .map_err(|err| classify_request_error(&err))
}

#[tauri::command]
pub(crate) async fn check_app_update() -> Result<UpdateCheckResult, String> {
    let base = resolve_meta_api_base_url("").map_err(|_| ERR_CONFIG.to_string())?;
    let body = fetch_release_body(&base).await?;
    build_update_result(
        &body,
        env!("CARGO_PKG_VERSION"),
        &base,
        current_platform(),
        now_unix_secs(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    const BASE: &str = "https://data.hearthlens.cn";

    fn new_manifest_without_macos() -> &'static str {
        r#"{
            "schemaVersion": 1,
            "tag": "v0.9.2",
            "version": "0.9.2",
            "filename": "HearthLens-v0.9.2.exe",
            "size": 12345678,
            "publishedAt": "2027-01-02T08:00:00Z",
            "downloadPath": "/dl/latest",
            "versionedDownloadPath": "/dl/v0.9.2",
            "releaseUrl": "https://github.com/Pikaconan/HearthLens/releases/tag/v0.9.2"
        }"#
    }

    fn new_manifest_with_macos() -> &'static str {
        r#"{
            "schemaVersion": 1,
            "tag": "v0.9.2",
            "version": "0.9.2",
            "filename": "HearthLens-v0.9.2.exe",
            "size": 12345678,
            "publishedAt": "2027-01-02T08:00:00Z",
            "downloadPath": "/dl/latest",
            "versionedDownloadPath": "/dl/v0.9.2",
            "releaseUrl": "https://evil.example/download",
            "notes": "修复若干问题\r\n优化性能\t",
            "macos": {
                "filename": "HearthLens-v0.9.2-universal.dmg",
                "size": 23456789,
                "downloadPath": "/dl/latest?platform=macos",
                "versionedDownloadPath": "/dl/v0.9.2?platform=macos"
            }
        }"#
    }

    #[test]
    fn semver_parsing_is_strict() {
        assert_eq!(parse_semver("0.9.1"), Some((0, 9, 1)));
        assert_eq!(parse_semver("v0.9.2"), Some((0, 9, 2)));
        assert_eq!(parse_semver("1.0.0"), Some((1, 0, 0)));
        assert_eq!(parse_semver("10.20.30"), Some((10, 20, 30)));
        for bad in [
            "",
            "v",
            "1",
            "1.2",
            "1.2.3.4",
            "1.2.x",
            " 1.2.3",
            "1.2.3 ",
            "1.2.3-beta",
            "1.2.3+build",
            "vv1.2.3",
            "V1.2.3",
            "1..3",
            ".1.2",
            "1.2.",
            "-1.2.3",
            "+1.2.3",
            "18446744073709551616.0.0",
        ] {
            assert_eq!(parse_semver(bad), None, "must reject {bad:?}");
        }
    }

    #[test]
    fn newer_version_comparison_never_false_positive() {
        assert!(is_newer_version("0.9.1", "0.9.2"));
        assert!(is_newer_version("0.9.1", "0.10.0"));
        assert!(is_newer_version("0.9.1", "v1.0.0"));
        assert!(!is_newer_version("0.9.2", "0.9.2"));
        assert!(!is_newer_version("0.9.2", "0.9.1"));
        assert!(!is_newer_version("0.9.2", "invalid"));
        assert!(!is_newer_version("invalid", "0.9.3"));
    }

    #[test]
    fn download_path_validation_is_platform_strict() {
        for ok in ["/dl/latest", "/dl/v0.9.2"] {
            assert!(validate_download_path(ok, "windows").is_some());
            // macOS paths must carry `?platform=macos`, otherwise the Worker
            // serves the Windows `.exe`.
            assert!(validate_download_path(ok, "macos").is_none());
        }
        assert!(validate_download_path("/dl/v0.9.2?platform=macos", "macos").is_some());
        assert!(validate_download_path("/dl/latest?platform=macos", "macos").is_some());
        assert!(validate_download_path("/dl/v0.9.2?platform=macos", "windows").is_none());
        assert!(validate_download_path("/dl/v0.9.2?platform=windows", "windows").is_some());
        assert!(validate_download_path("/dl/v0.9.2?platform=windows", "macos").is_none());
        for bad in [
            "",
            "/v1/release.json",
            "/dl/",
            "/dl",
            "/dl/../v1/release.json",
            "/dl/%2e%2e/x",
            "/dl/%2f/x",
            "/dl/%5c/x",
            "/dl/latest?foo=bar",
            "/dl/latest?platform=linux",
            "/dl/latest?platform=macos&x=1",
            "/dl/latest#fragment",
            "/dl/latest//evil",
            "/dl/a/b",
            "https://data.hearthlens.cn/dl/latest",
            "//data.hearthlens.cn/dl/latest",
            "/dl\\latest",
            "/dl/la test",
            "/dl/la\nest",
        ] {
            assert!(
                validate_download_path(bad, "windows").is_none(),
                "must reject windows path {bad:?}"
            );
            assert!(
                validate_download_path(bad, "macos").is_none(),
                "must reject macos path {bad:?}"
            );
        }
    }

    #[test]
    fn new_release_manifest_parses_for_windows() {
        let result = build_update_result(
            new_manifest_with_macos(),
            "0.9.1",
            BASE,
            "windows",
            1_800_000_000,
        )
        .unwrap();
        assert_eq!(result.current_version, "0.9.1");
        assert_eq!(result.latest_version, "0.9.2");
        assert_eq!(result.latest_tag, "v0.9.2");
        assert!(result.has_update);
        assert_eq!(
            result.published_at.as_deref(),
            Some("2027-01-02T08:00:00Z")
        );
        assert_eq!(result.notes.as_deref(), Some("修复若干问题\n优化性能"));
        assert_eq!(
            result.download_url,
            "https://data.hearthlens.cn/dl/v0.9.2"
        );
        assert_eq!(
            result.download_filename.as_deref(),
            Some("HearthLens-v0.9.2.exe")
        );
        assert_eq!(result.download_size, Some(12345678));
        assert_eq!(
            result.release_url,
            "https://github.com/Pikaconan/HearthLens/releases/tag/v0.9.2"
        );
        assert_eq!(result.platform, "windows");
        assert_eq!(result.checked_at, 1_800_000_000);
    }

    #[test]
    fn new_release_manifest_parses_for_macos() {
        let result = build_update_result(
            new_manifest_with_macos(),
            "0.9.1",
            BASE,
            "macos",
            1_800_000_000,
        )
        .unwrap();
        assert_eq!(result.platform, "macos");
        assert_eq!(
            result.download_url,
            "https://data.hearthlens.cn/dl/v0.9.2?platform=macos"
        );
        assert_eq!(
            result.download_filename.as_deref(),
            Some("HearthLens-v0.9.2-universal.dmg")
        );
        assert_eq!(result.download_size, Some(23456789));
    }

    #[test]
    fn macos_path_without_platform_query_falls_back_to_next_valid_or_release_page() {
        // Unversioned macOS path missing platform=macos is rejected; the next
        // valid macOS downloadPath is used instead.
        let fallback_next = r#"{
            "schemaVersion": 1,
            "tag": "v0.9.2",
            "version": "0.9.2",
            "filename": "HearthLens-v0.9.2.exe",
            "size": 100,
            "macos": {
                "filename": "HearthLens-v0.9.2-universal.dmg",
                "size": 200,
                "versionedDownloadPath": "/dl/v0.9.2",
                "downloadPath": "/dl/latest?platform=macos"
            }
        }"#;
        let macos = build_update_result(fallback_next, "0.9.1", BASE, "macos", 1).unwrap();
        assert_eq!(
            macos.download_url,
            "https://data.hearthlens.cn/dl/latest?platform=macos"
        );
        assert_eq!(
            macos.download_filename.as_deref(),
            Some("HearthLens-v0.9.2-universal.dmg")
        );
        assert_eq!(macos.download_size, Some(200));

        // Both macOS paths lack platform=macos: fall back to the release page
        // with no .exe filename/size leaked.
        let fallback_release = r#"{
            "schemaVersion": 1,
            "tag": "v0.9.2",
            "version": "0.9.2",
            "filename": "HearthLens-v0.9.2.exe",
            "size": 100,
            "macos": {
                "filename": "HearthLens-v0.9.2-universal.dmg",
                "size": 200,
                "versionedDownloadPath": "/dl/v0.9.2",
                "downloadPath": "/dl/latest"
            }
        }"#;
        let macos = build_update_result(fallback_release, "0.9.1", BASE, "macos", 1).unwrap();
        assert_eq!(macos.download_url, macos.release_url);
        assert_eq!(macos.download_filename, None);
        assert_eq!(macos.download_size, None);
    }

    #[test]
    fn old_manifest_without_notes_or_macos_stays_compatible() {
        let windows = build_update_result(
            new_manifest_without_macos(),
            "0.9.1",
            BASE,
            "windows",
            10,
        )
        .unwrap();
        assert!(windows.has_update);
        assert_eq!(windows.notes, None);
        assert_eq!(
            windows.download_url,
            "https://data.hearthlens.cn/dl/v0.9.2"
        );

        let macos = build_update_result(
            new_manifest_without_macos(),
            "0.9.1",
            BASE,
            "macos",
            10,
        )
        .unwrap();
        assert_eq!(macos.download_url, macos.release_url);
        assert_eq!(macos.download_filename, None);
        assert_eq!(macos.download_size, None);
        assert_eq!(macos.notes, None);
    }

    #[test]
    fn release_url_is_always_rebuilt_from_fixed_repository() {
        let result =
            build_update_result(new_manifest_with_macos(), "0.9.1", BASE, "windows", 1).unwrap();
        assert_eq!(
            result.release_url,
            "https://github.com/Pikaconan/HearthLens/releases/tag/v0.9.2"
        );
        assert!(!result.release_url.contains("evil.example"));
    }

    #[test]
    fn invalid_manifest_is_rejected_with_sanitized_message() {
        let cases = [
            r#"{"schemaVersion": 2, "tag": "v0.9.2", "version": "0.9.2"}"#,
            r#"{"schemaVersion": 1, "tag": "0.9.2", "version": "0.9.2"}"#,
            r#"{"schemaVersion": 1, "tag": "V0.9.2", "version": "V0.9.2"}"#,
            r#"{"schemaVersion": 1, "tag": "v0.9.2", "version": "0.9.3"}"#,
            r#"{"schemaVersion": 1, "tag": "v0.9", "version": "0.9"}"#,
            r#"{"schemaVersion": 1, "tag": "v0.9.2-rc1", "version": "0.9.2-rc1"}"#,
            r#"{"schemaVersion": 1, "tag": "vv0.9.2", "version": "v0.9.2"}"#,
            r#"{"schemaVersion": 1, "tag": "v0.9.2", "version": "0.9.2 "}"#,
            "not-json",
        ];
        for raw in cases {
            let err = build_update_result(raw, "0.9.1", BASE, "windows", 1).unwrap_err();
            assert_eq!(err, ERR_RESPONSE, "unexpected error for {raw:?}");
            assert!(!err.contains("https://"));
            assert!(!err.contains("data.hearthlens.cn"));
        }
    }

    #[test]
    fn malicious_download_paths_fall_back_to_controlled_urls() {
        let raw = r#"{
            "schemaVersion": 1,
            "tag": "v0.9.2",
            "version": "0.9.2",
            "filename": "../evil.exe",
            "downloadPath": "https://evil.example/payload.exe",
            "versionedDownloadPath": "//evil.example/payload.exe"
        }"#;
        let windows =
            build_update_result(raw, "0.9.1", BASE, "windows", 1).unwrap();
        assert_eq!(
            windows.download_url,
            "https://data.hearthlens.cn/dl/v0.9.2"
        );
        assert_eq!(windows.download_filename, None);
        assert_eq!(windows.download_size, None);

        let macos = build_update_result(raw, "0.9.1", BASE, "macos", 1).unwrap();
        assert_eq!(macos.download_url, macos.release_url);
        assert_eq!(macos.download_filename, None);
        assert_eq!(macos.download_size, None);
    }

    #[test]
    fn macos_asset_with_invalid_path_falls_back_to_release_url() {
        let raw = r#"{
            "schemaVersion": 1,
            "tag": "v0.9.2",
            "version": "0.9.2",
            "filename": "HearthLens-v0.9.2.exe",
            "size": 100,
            "macos": {
                "filename": "HearthLens-v0.9.2-universal.dmg",
                "size": 200,
                "downloadPath": "https://evil.example/x.dmg",
                "versionedDownloadPath": "/dl/../x.dmg"
            }
        }"#;
        let macos = build_update_result(raw, "0.9.1", BASE, "macos", 1).unwrap();
        assert_eq!(macos.download_url, macos.release_url);
        assert_eq!(macos.download_filename, None);
        assert_eq!(macos.download_size, None);
    }

    #[test]
    fn notes_are_normalized_filtered_and_clipped_safely() {
        assert_eq!(normalize_release_notes(None), None);
        assert_eq!(normalize_release_notes(Some(" \t\r\n \u{0007} ")), None);
        assert_eq!(
            normalize_release_notes(Some("a\r\nb\rc\u{0001}d\t")),
            Some("a\nb\ncd".to_string())
        );
        let long = "更".repeat(2500);
        let clipped = normalize_release_notes(Some(&long)).unwrap();
        assert_eq!(clipped.chars().count(), 2000);
        assert!(clipped.chars().all(|c| c == '更'));
        let exact = "a".repeat(2000);
        assert_eq!(normalize_release_notes(Some(&exact)).unwrap(), exact);
    }

    #[test]
    fn same_or_older_latest_version_does_not_report_update() {
        let same =
            build_update_result(new_manifest_without_macos(), "0.9.2", BASE, "windows", 1)
                .unwrap();
        assert!(!same.has_update);
        let newer_current =
            build_update_result(new_manifest_without_macos(), "0.9.3", BASE, "windows", 1)
                .unwrap();
        assert!(!newer_current.has_update);
    }
}
