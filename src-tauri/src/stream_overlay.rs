//! 原生游戏内「左下角直播浮窗」状态与抓帧管理（零端口、零本地 HTTP/SSE）。
//!
//! 关闭时使用 `AtomicBool` 单次短路，不启动任何抓帧线程；开启后仅按需同步
//! 脱敏状态给游戏内原生浮窗，并可通过 Tauri 事件推送给主窗/浮窗。

use crate::models::{GameStateSnapshot, MatchQueryFilter, MatchRecord};
use crate::storage::Storage;
use base64::{engine::general_purpose::STANDARD, Engine as _};
use chrono::{DateTime, Local, Timelike};
use serde::{Deserialize, Deserializer, Serialize};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::path::PathBuf;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::webview::{PermissionKind, PermissionResponse};
use tauri::{AppHandle, Emitter};

pub const RANK_CAPTURE_INTERVAL_MS: u64 = 2500;

fn default_rank_mode() -> String {
    "auto_capture".to_string()
}
fn default_manual_rank() -> u32 {
    2009
}
fn default_manual_rank_label() -> String {
    "传说排名".to_string()
}
fn default_rank_capture_x() -> f64 {
    0.002
}
fn default_rank_capture_y() -> f64 {
    0.805
}
fn default_rank_capture_size() -> f64 {
    0.088
}
fn default_stats_scope() -> String {
    "session".to_string()
}
fn default_card_width() -> u32 {
    356
}
fn default_opaque_background() -> bool {
    true
}
fn default_media_mode() -> String {
    "off".to_string()
}
fn default_media_fit() -> String {
    "cover".to_string()
}
fn default_camera_mirror() -> bool {
    true
}
fn default_camera_aspect() -> String {
    "4:3".to_string()
}

pub const STREAM_OVERLAY_MEDIA_MODES: [&str; 4] = ["off", "camera", "video", "image"];
pub const STREAM_OVERLAY_MEDIA_FITS: [&str; 2] = ["cover", "contain"];
pub const MAX_STREAM_MEDIA_PATH_CHARS: usize = 1024;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamOverlayConfig {
    #[serde(default)]
    pub always_visible: bool,
    #[serde(default = "default_rank_mode")]
    pub rank_mode: String,
    #[serde(default = "default_manual_rank")]
    pub manual_rank: u32,
    #[serde(default = "default_manual_rank_label")]
    pub manual_rank_label: String,
    #[serde(default = "default_rank_capture_x")]
    pub rank_capture_x: f64,
    #[serde(default = "default_rank_capture_y")]
    pub rank_capture_y: f64,
    #[serde(default = "default_rank_capture_size")]
    pub rank_capture_size: f64,
    #[serde(default = "default_stats_scope")]
    pub stats_scope: String,
    #[serde(default)]
    pub streamer_name: String,
    #[serde(default)]
    pub tagline: String,
    #[serde(default = "default_card_width")]
    pub card_width: u32,
    #[serde(default = "default_opaque_background")]
    pub opaque_background: bool,
    #[serde(default = "default_media_mode")]
    pub media_mode: String,
    #[serde(default)]
    pub media_file_path: String,
    #[serde(default = "default_media_fit")]
    pub media_fit: String,
    #[serde(default)]
    pub camera_enabled: bool,
    #[serde(default = "default_camera_mirror")]
    pub camera_mirror: bool,
    #[serde(default)]
    pub camera_device_id: String,
    #[serde(default = "default_camera_aspect")]
    pub camera_aspect: String,
}

/// Intermediate raw shape used to migrate legacy JSON that predates `mediaMode`.
/// If `mediaMode` is absent and legacy `cameraEnabled` was true, migrate to "camera".
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawStreamOverlayConfig {
    #[serde(default)]
    always_visible: bool,
    #[serde(default = "default_rank_mode")]
    rank_mode: String,
    #[serde(default = "default_manual_rank")]
    manual_rank: u32,
    #[serde(default = "default_manual_rank_label")]
    manual_rank_label: String,
    #[serde(default = "default_rank_capture_x")]
    rank_capture_x: f64,
    #[serde(default = "default_rank_capture_y")]
    rank_capture_y: f64,
    #[serde(default = "default_rank_capture_size")]
    rank_capture_size: f64,
    #[serde(default = "default_stats_scope")]
    stats_scope: String,
    #[serde(default)]
    streamer_name: String,
    #[serde(default)]
    tagline: String,
    #[serde(default = "default_card_width")]
    card_width: u32,
    #[serde(default = "default_opaque_background")]
    opaque_background: bool,
    #[serde(default)]
    media_mode: Option<String>,
    #[serde(default)]
    media_file_path: String,
    #[serde(default = "default_media_fit")]
    media_fit: String,
    #[serde(default)]
    camera_enabled: bool,
    #[serde(default = "default_camera_mirror")]
    camera_mirror: bool,
    #[serde(default)]
    camera_device_id: String,
    #[serde(default = "default_camera_aspect")]
    camera_aspect: String,
}

impl<'de> Deserialize<'de> for StreamOverlayConfig {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let raw = RawStreamOverlayConfig::deserialize(deserializer)?;
        let media_mode = match raw.media_mode {
            Some(mode) => mode.trim().to_string(),
            None => {
                if raw.camera_enabled {
                    "camera".to_string()
                } else {
                    default_media_mode()
                }
            }
        };
        let camera_enabled = media_mode == "camera";
        Ok(StreamOverlayConfig {
            always_visible: raw.always_visible,
            rank_mode: raw.rank_mode,
            manual_rank: raw.manual_rank,
            manual_rank_label: raw.manual_rank_label,
            rank_capture_x: raw.rank_capture_x,
            rank_capture_y: raw.rank_capture_y,
            rank_capture_size: raw.rank_capture_size,
            stats_scope: raw.stats_scope,
            streamer_name: raw.streamer_name,
            tagline: raw.tagline,
            card_width: raw.card_width,
            opaque_background: raw.opaque_background,
            media_mode,
            media_file_path: raw.media_file_path,
            media_fit: raw.media_fit,
            camera_enabled,
            camera_mirror: raw.camera_mirror,
            camera_device_id: raw.camera_device_id,
            camera_aspect: raw.camera_aspect,
        })
    }
}

impl Default for StreamOverlayConfig {
    fn default() -> Self {
        Self {
            always_visible: false,
            rank_mode: default_rank_mode(),
            manual_rank: default_manual_rank(),
            manual_rank_label: default_manual_rank_label(),
            rank_capture_x: default_rank_capture_x(),
            rank_capture_y: default_rank_capture_y(),
            rank_capture_size: default_rank_capture_size(),
            stats_scope: default_stats_scope(),
            streamer_name: String::new(),
            tagline: String::new(),
            card_width: default_card_width(),
            opaque_background: default_opaque_background(),
            media_mode: default_media_mode(),
            media_file_path: String::new(),
            media_fit: default_media_fit(),
            camera_enabled: false,
            camera_mirror: true,
            camera_device_id: String::new(),
            camera_aspect: default_camera_aspect(),
        }
    }
}

fn truncate_chars(raw: &str, max: usize) -> String {
    raw.chars().take(max).collect()
}

fn normalize_choice(raw: &str, allowed: &[&str], fallback: &str) -> String {
    let candidate = raw.trim();
    if allowed.iter().any(|item| *item == candidate) {
        candidate.to_string()
    } else {
        fallback.to_string()
    }
}

fn clamp_f64(value: f64, min: f64, max: f64, fallback: f64) -> f64 {
    if !value.is_finite() {
        fallback
    } else {
        value.clamp(min, max)
    }
}

fn sanitize_media_file_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.chars().any(|ch| ch.is_control()) {
        return String::new();
    }
    truncate_chars(trimmed, MAX_STREAM_MEDIA_PATH_CHARS)
}

/// Apply frontend legacy `cameraEnabled` patch semantics to a config.
/// - If `media_mode` is "camera", `camera_enabled` must be true; otherwise false.
/// - A legacy camera-only toggle off transitions "camera" -> "off"; toggling on -> "camera".
pub fn apply_legacy_camera_toggle(cfg: &mut StreamOverlayConfig, camera_enabled: bool) {
    if camera_enabled {
        cfg.media_mode = "camera".to_string();
    } else if cfg.media_mode == "camera" {
        cfg.media_mode = default_media_mode();
    }
    cfg.camera_enabled = camera_enabled;
}

pub fn normalize_stream_overlay_config(mut cfg: StreamOverlayConfig) -> StreamOverlayConfig {
    cfg.rank_mode = normalize_choice(
        &cfg.rank_mode,
        &["auto_capture", "manual"],
        "auto_capture",
    );
    cfg.manual_rank = cfg.manual_rank.clamp(1, 99999);
    cfg.manual_rank_label = truncate_chars(cfg.manual_rank_label.trim(), 20);
    if cfg.manual_rank_label.is_empty() {
        cfg.manual_rank_label = default_manual_rank_label();
    }
    cfg.rank_capture_x = clamp_f64(
        cfg.rank_capture_x,
        -0.05,
        0.40,
        default_rank_capture_x(),
    );
    cfg.rank_capture_y = clamp_f64(
        cfg.rank_capture_y,
        0.50,
        0.98,
        default_rank_capture_y(),
    );
    cfg.rank_capture_size = clamp_f64(
        cfg.rank_capture_size,
        0.04,
        0.25,
        default_rank_capture_size(),
    );
    cfg.stats_scope = normalize_choice(
        &cfg.stats_scope,
        &["session", "today", "active_deck"],
        "session",
    );
    cfg.streamer_name = truncate_chars(cfg.streamer_name.trim(), 24);
    cfg.tagline = truncate_chars(cfg.tagline.trim(), 48);
    cfg.card_width = cfg.card_width.clamp(240, 440);
    cfg.media_mode = normalize_choice(
        &cfg.media_mode,
        &STREAM_OVERLAY_MEDIA_MODES,
        "off",
    );
    cfg.camera_enabled = cfg.media_mode == "camera";
    cfg.media_file_path = sanitize_media_file_path(&cfg.media_file_path);
    cfg.media_fit = normalize_choice(&cfg.media_fit, &STREAM_OVERLAY_MEDIA_FITS, "cover");
    cfg.camera_device_id = truncate_chars(cfg.camera_device_id.trim(), 256);
    cfg.camera_aspect = normalize_choice(&cfg.camera_aspect, &["4:3", "16:9"], "4:3");
    cfg
}

/// Runtime rank-mode fallback: platforms without window capture (macOS) always
/// run in manual mode so no capture thread or error loop can start.
pub fn effective_rank_mode_for_platform(rank_mode: &str, auto_capture_supported: bool) -> String {
    if auto_capture_supported {
        rank_mode.to_string()
    } else {
        "manual".to_string()
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamOverlayState {
    pub enabled: bool,
    pub mock_mode: bool,
    pub in_game: bool,
    pub scene: String,
    pub player_class: String,
    pub active_deck_id: Option<String>,
    pub active_deck_name: Option<String>,
    pub rank_mode: String,
    pub manual_rank: u32,
    pub manual_rank_label: String,
    pub rank_badge_data_uri: Option<String>,
    pub rank_badge_updated_at: Option<i64>,
    pub stats_scope: String,
    pub wins: i32,
    pub losses: i32,
    pub ties: i32,
    pub win_rate: f64,
    pub win_streak: i32,
    pub session_wins: i32,
    pub session_losses: i32,
    pub session_ties: i32,
    pub session_streak: i32,
    pub streamer_name: String,
    pub tagline: String,
    pub media_file_path: String,
    pub last_error: Option<String>,
}

impl Default for StreamOverlayState {
    fn default() -> Self {
        Self {
            enabled: false,
            mock_mode: false,
            in_game: false,
            scene: "UNKNOWN".to_string(),
            player_class: "NEUTRAL".to_string(),
            active_deck_id: None,
            active_deck_name: None,
            rank_mode: default_rank_mode(),
            manual_rank: default_manual_rank(),
            manual_rank_label: default_manual_rank_label(),
            rank_badge_data_uri: None,
            rank_badge_updated_at: None,
            stats_scope: default_stats_scope(),
            wins: 0,
            losses: 0,
            ties: 0,
            win_rate: 0.0,
            win_streak: 0,
            session_wins: 0,
            session_losses: 0,
            session_ties: 0,
            session_streak: 0,
            streamer_name: String::new(),
            tagline: String::new(),
            media_file_path: String::new(),
            last_error: None,
        }
    }
}

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn local_day_start_ts(now: DateTime<Local>) -> i64 {
    let date = now.date_naive();
    date.and_hms_opt(0, 0, 0)
        .and_then(|midnight| midnight.and_local_timezone(Local).single())
        .map(|dt| dt.timestamp())
        .unwrap_or_else(|| now.timestamp() - now.num_seconds_from_midnight() as i64)
}

#[derive(Debug, Clone, Default, PartialEq)]
struct StatsSnapshot {
    wins: i32,
    losses: i32,
    ties: i32,
    win_rate: f64,
    win_streak: i32,
}

fn compute_stats<'a>(results_newest_first: impl IntoIterator<Item = &'a str>) -> StatsSnapshot {
    let mut wins = 0i32;
    let mut losses = 0i32;
    let mut ties = 0i32;
    let mut winning_streak = 0i32;
    let mut streak_open = true;
    for result in results_newest_first {
        let trimmed = result.trim();
        if trimmed.eq_ignore_ascii_case("WIN") {
            wins += 1;
            if streak_open {
                winning_streak += 1;
            }
        } else {
            streak_open = false;
            if trimmed.eq_ignore_ascii_case("LOSS") {
                losses += 1;
            } else {
                ties += 1;
            }
        }
    }
    let total = wins + losses + ties;
    let win_rate = if total > 0 {
        ((wins as f64 / total as f64) * 1000.0).round() / 10.0
    } else {
        0.0
    };
    StatsSnapshot {
        wins,
        losses,
        ties,
        win_rate,
        win_streak: winning_streak,
    }
}

fn stats_from_results_newest_first(results: &[String]) -> StatsSnapshot {
    compute_stats(results.iter().rev().map(String::as_str))
}

fn stats_from_matches_newest_first(matches: &[MatchRecord]) -> StatsSnapshot {
    compute_stats(matches.iter().map(|record| record.result.as_str()))
}

fn query_matches_all(storage: &Storage, mut filter: MatchQueryFilter) -> Vec<MatchRecord> {
    let mut all = Vec::new();
    for page in 1..=200usize {
        filter.page = Some(page);
        filter.page_size = Some(100);
        let Ok(result) = storage.query_matches(&filter) else {
            break;
        };
        let count = result.items.len();
        all.extend(result.items.into_iter().map(|row| row.record));
        if count == 0 || page >= result.total_pages {
            break;
        }
    }
    all
}

#[derive(Debug, Clone)]
struct LiveData {
    config: StreamOverlayConfig,
    mock_mode: bool,
    in_game: bool,
    scene: String,
    player_class: String,
    active_deck_id: Option<String>,
    active_deck_name: Option<String>,
    session_results: Vec<String>,
    rank_badge_data_uri: Option<String>,
    rank_badge_updated_at: Option<i64>,
    last_error: Option<String>,
}

impl LiveData {
    fn new(config: StreamOverlayConfig) -> Self {
        Self {
            config,
            mock_mode: false,
            in_game: false,
            scene: "UNKNOWN".to_string(),
            player_class: "NEUTRAL".to_string(),
            active_deck_id: None,
            active_deck_name: None,
            session_results: Vec::new(),
            rank_badge_data_uri: None,
            rank_badge_updated_at: None,
            last_error: None,
        }
    }
}

struct OverlayInner {
    enabled: AtomicBool,
    camera_probe_allowed: AtomicBool,
    live: Mutex<LiveData>,
    storage: Arc<Mutex<Storage>>,
    media_cache_root: Mutex<Option<PathBuf>>,
    app: Mutex<Option<AppHandle>>,
}

fn build_mock_state(
    enabled: bool,
    config: &StreamOverlayConfig,
    last_error: Option<String>,
) -> StreamOverlayState {
    StreamOverlayState {
        enabled,
        mock_mode: true,
        in_game: true,
        scene: "GAMEPLAY".to_string(),
        player_class: "MAGE".to_string(),
        active_deck_id: Some("mock-live-deck".to_string()),
        active_deck_name: Some("标准节奏法".to_string()),
        rank_mode: "manual".to_string(),
        manual_rank: 2009,
        manual_rank_label: config.manual_rank_label.clone(),
        rank_badge_data_uri: None,
        rank_badge_updated_at: None,
        stats_scope: config.stats_scope.clone(),
        wins: 9,
        losses: 3,
        ties: 0,
        win_rate: 75.0,
        win_streak: 3,
        session_wins: 9,
        session_losses: 3,
        session_ties: 0,
        session_streak: 3,
        streamer_name: if config.streamer_name.trim().is_empty() {
            "炉石主播".to_string()
        } else {
            config.streamer_name.clone()
        },
        tagline: if config.tagline.trim().is_empty() {
            "标准冲传说 · 零端口直播浮窗".to_string()
        } else {
            config.tagline.clone()
        },
        media_file_path: String::new(),
        last_error,
    }
}

impl OverlayInner {
    fn build_state(&self) -> StreamOverlayState {
        let enabled = self.enabled.load(Ordering::Relaxed);
        let (
            mock_mode,
            config,
            in_game,
            scene,
            player_class,
            active_deck_id,
            active_deck_name,
            rank_badge_data_uri,
            rank_badge_updated_at,
            last_error,
            session_results,
        ) = {
            let live = self.live.lock().unwrap();
            (
                live.mock_mode,
                live.config.clone(),
                live.in_game,
                live.scene.clone(),
                live.player_class.clone(),
                live.active_deck_id.clone(),
                live.active_deck_name.clone(),
                live.rank_badge_data_uri.clone(),
                live.rank_badge_updated_at,
                live.last_error.clone(),
                live.session_results.clone(),
            )
        };
        let media_file_path = {
            let cache_root = self.media_cache_root.lock().unwrap().clone();
            cache_root
                .and_then(|root| {
                    validate_managed_media_path(&root, &config.media_mode, &config.media_file_path)
                })
                .unwrap_or_default()
        };
        if mock_mode {
            let mut state = build_mock_state(enabled, &config, last_error);
            state.media_file_path = media_file_path;
            return state;
        }
        let session_stats = stats_from_results_newest_first(&session_results);
        let selected = match config.stats_scope.as_str() {
            "today" => {
                let start = local_day_start_ts(Local::now());
                let filter = MatchQueryFilter {
                    since_ts: Some(start),
                    ..Default::default()
                };
                let matches = {
                    let storage = self.storage.lock().unwrap();
                    query_matches_all(&storage, filter)
                };
                stats_from_matches_newest_first(&matches)
            }
            "active_deck" => match active_deck_id
                .clone()
                .filter(|id| !id.trim().is_empty())
            {
                Some(deck_id) => {
                    let filter = MatchQueryFilter {
                        deck_id: Some(deck_id),
                        ..Default::default()
                    };
                    let matches = {
                        let storage = self.storage.lock().unwrap();
                        query_matches_all(&storage, filter)
                    };
                    stats_from_matches_newest_first(&matches)
                }
                None => StatsSnapshot::default(),
            },
            _ => session_stats.clone(),
        };
        StreamOverlayState {
            enabled,
            mock_mode: false,
            in_game,
            scene,
            player_class,
            active_deck_id,
            active_deck_name,
            rank_mode: config.rank_mode.clone(),
            manual_rank: config.manual_rank,
            manual_rank_label: config.manual_rank_label.clone(),
            rank_badge_data_uri,
            rank_badge_updated_at,
            stats_scope: config.stats_scope.clone(),
            wins: selected.wins,
            losses: selected.losses,
            ties: selected.ties,
            win_rate: selected.win_rate,
            win_streak: selected.win_streak,
            session_wins: session_stats.wins,
            session_losses: session_stats.losses,
            session_ties: session_stats.ties,
            session_streak: session_stats.win_streak,
            streamer_name: config.streamer_name.clone(),
            tagline: config.tagline.clone(),
            media_file_path,
            last_error,
        }
    }

    fn emit_state(&self) {
        let state = self.build_state();
        let app = self.app.lock().unwrap().clone();
        if let Some(app) = app {
            let _ = app.emit("stream-overlay-state-updated", &state);
        }
    }
}

struct CaptureStop {
    tx: std::sync::mpsc::Sender<()>,
    join: std::thread::JoinHandle<()>,
}

pub struct StreamOverlayManager {
    inner: Arc<OverlayInner>,
    capture_stop: Mutex<Option<CaptureStop>>,
}

impl StreamOverlayManager {
    pub fn new(config: StreamOverlayConfig, storage: Arc<Mutex<Storage>>) -> Self {
        let normalized = normalize_stream_overlay_config(config);
        Self {
            inner: Arc::new(OverlayInner {
                enabled: AtomicBool::new(false),
                camera_probe_allowed: AtomicBool::new(false),
                live: Mutex::new(LiveData::new(normalized)),
                storage,
                media_cache_root: Mutex::new(None),
                app: Mutex::new(None),
            }),
            capture_stop: Mutex::new(None),
        }
    }

    pub fn attach_app(&self, app: AppHandle) {
        *self.inner.app.lock().unwrap() = Some(app);
    }

    pub fn set_media_cache_root(&self, cache_root: PathBuf) {
        *self.inner.media_cache_root.lock().unwrap() = Some(cache_root);
    }

    #[inline]
    pub fn is_enabled(&self) -> bool {
        self.inner.enabled.load(Ordering::Relaxed)
    }

    pub fn is_mock_mode(&self) -> bool {
        self.inner.live.lock().unwrap().mock_mode
    }

    pub fn is_camera_probe_allowed(&self) -> bool {
        self.inner.camera_probe_allowed.load(Ordering::Relaxed)
    }

    pub fn set_camera_probe(&self, active: bool) {
        self.inner
            .camera_probe_allowed
            .store(active, Ordering::Relaxed);
    }

    pub fn state(&self) -> StreamOverlayState {
        self.inner.build_state()
    }

    pub fn sync_capture(&self, want: bool) {
        // Platforms without window-capture support never spawn a capture thread.
        let want = want && crate::platform::supports_stream_rank_auto_capture();
        let mut slot = self.capture_stop.lock().unwrap();
        if want {
            if slot.is_some() {
                return;
            }
            let (tx, rx) = std::sync::mpsc::channel::<()>();
            let inner = self.inner.clone();
            let join = match std::thread::Builder::new()
                .name("hearthlens-live-rank-capture".to_string())
                .spawn(move || loop {
                    match rx.recv_timeout(Duration::from_millis(RANK_CAPTURE_INTERVAL_MS)) {
                        Ok(()) | Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
                        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                    }
                    if !inner.enabled.load(Ordering::Relaxed) {
                        continue;
                    }
                    let (should_capture, config) = {
                        let live = inner.live.lock().unwrap();
                        (
                            live.config.rank_mode == "auto_capture"
                                && live.in_game
                                && live.scene == "GAMEPLAY"
                                && !live.mock_mode,
                            live.config.clone(),
                        )
                    };
                    if !should_capture {
                        continue;
                    }
                    if let Ok(png) = capture_rank_region(&config, true) {
                        let mut wrote = false;
                        {
                            let mut live = inner.live.lock().unwrap();
                            // Re-check right before write-back so leaving the match / returning to
                            // the menu, minimizing, mock mode or disabling can never overwrite the
                            // last frozen valid badge.
                            if inner.enabled.load(Ordering::Relaxed)
                                && live.in_game
                                && live.scene == "GAMEPLAY"
                                && !live.mock_mode
                                && live.config.rank_mode == "auto_capture"
                            {
                                live.rank_badge_data_uri = Some(encode_png_data_uri(&png));
                                live.rank_badge_updated_at = Some(now_millis());
                                live.last_error = None;
                                wrote = true;
                            }
                        }
                        if wrote {
                            inner.emit_state();
                        }
                    }
                }) {
                Ok(join) => join,
                Err(_) => return,
            };
            *slot = Some(CaptureStop { tx, join });
        } else if let Some(stop) = slot.take() {
            let _ = stop.tx.send(());
            let _ = stop.join.join();
        }
    }

    pub fn apply_settings(&self, enabled: bool, config: &StreamOverlayConfig) {
        let mut normalized = normalize_stream_overlay_config(config.clone());
        // On platforms without GDI/window capture (macOS) the runtime safely
        // falls back to manual rank mode instead of logging capture errors.
        normalized.rank_mode = effective_rank_mode_for_platform(
            &normalized.rank_mode,
            crate::platform::supports_stream_rank_auto_capture(),
        );
        let was_enabled = self.inner.enabled.load(Ordering::Relaxed);
        let (config_changed, was_mock) = {
            let mut live = self.inner.live.lock().unwrap();
            let changed = live.config != normalized;
            if changed {
                live.config = normalized.clone();
            }
            (changed, live.mock_mode)
        };
        let enabled_changed = was_enabled != enabled;
        if enabled_changed {
            self.inner.enabled.store(enabled, Ordering::Relaxed);
        }
        if !enabled {
            self.sync_capture(false);
            let mut extra_changed = false;
            {
                let mut live = self.inner.live.lock().unwrap();
                if was_mock {
                    live.mock_mode = false;
                    extra_changed = true;
                }
                if live.last_error.is_some() {
                    live.last_error = None;
                    extra_changed = true;
                }
            }
            if self
                .inner
                .camera_probe_allowed
                .swap(false, Ordering::Relaxed)
            {
                extra_changed = true;
            }
            if enabled_changed || config_changed || extra_changed {
                self.inner.emit_state();
            }
            return;
        }
        let auto_capture = normalized.rank_mode == "auto_capture";
        self.sync_capture(auto_capture && !was_mock);
        if enabled_changed {
            let mut live = self.inner.live.lock().unwrap();
            live.last_error = None;
        }
        if enabled_changed || config_changed {
            self.inner.emit_state();
        }
    }

    pub fn shutdown(&self) {
        self.inner.enabled.store(false, Ordering::Relaxed);
        self.sync_capture(false);
        self.inner
            .camera_probe_allowed
            .store(false, Ordering::Relaxed);
    }

    pub fn sync_game(&self, snap: &GameStateSnapshot) {
        if !self.is_enabled() {
            return;
        }
        let in_game = snap.in_game;
        let scene = truncate_chars(snap.scene.trim(), 32);
        let player_class = snap.player_class.trim().to_ascii_uppercase();
        let active_deck_id = snap
            .active_deck_id
            .as_ref()
            .map(|id| truncate_chars(id, 96));
        let active_deck_name = snap
            .active_deck_name
            .as_ref()
            .map(|name| truncate_chars(name.trim(), 60));
        let changed = {
            let mut live = self.inner.live.lock().unwrap();
            if live.in_game != in_game
                || live.scene != scene
                || live.player_class != player_class
                || live.active_deck_id != active_deck_id
                || live.active_deck_name != active_deck_name
            {
                live.in_game = in_game;
                live.scene = scene;
                live.player_class = player_class;
                live.active_deck_id = active_deck_id;
                live.active_deck_name = active_deck_name;
                true
            } else {
                false
            }
        };
        if changed {
            self.inner.emit_state();
        }
    }

    pub fn record_match(&self, rec: &MatchRecord) {
        if !self.is_enabled() {
            return;
        }
        let result = if rec.result.eq_ignore_ascii_case("WIN") {
            "WIN"
        } else if rec.result.eq_ignore_ascii_case("LOSS") {
            "LOSS"
        } else {
            "TIE"
        };
        let mut pushed = false;
        {
            let mut live = self.inner.live.lock().unwrap();
            if !live.mock_mode {
                live.session_results.push(result.to_string());
                if live.session_results.len() > 1000 {
                    let excess = live.session_results.len() - 1000;
                    live.session_results.drain(0..excess);
                }
                pushed = true;
            }
        }
        if pushed {
            self.inner.emit_state();
        }
    }

    pub fn reset_session(&self) -> StreamOverlayState {
        {
            let mut live = self.inner.live.lock().unwrap();
            live.session_results.clear();
        }
        self.inner.emit_state();
        self.inner.build_state()
    }

    pub fn set_mock_mode(&self, enabled: bool) -> StreamOverlayState {
        let config = {
            let mut live = self.inner.live.lock().unwrap();
            live.mock_mode = enabled;
            live.config.clone()
        };
        if self.is_enabled() {
            self.sync_capture(
                config.rank_mode == "auto_capture"
                    && !enabled
                    && crate::platform::supports_stream_rank_auto_capture(),
            );
        }
        self.inner.emit_state();
        self.inner.build_state()
    }

    pub fn capture_rank_badge_now(&self) -> StreamOverlayState {
        if !self.is_enabled() {
            {
                let mut live = self.inner.live.lock().unwrap();
                live.last_error = Some("请先开启直播浮窗后再试截排名徽章".to_string());
            }
            self.inner.emit_state();
            return self.inner.build_state();
        }
        let (mock_mode, config) = {
            let live = self.inner.live.lock().unwrap();
            (live.mock_mode, live.config.clone())
        };
        if mock_mode {
            {
                let mut live = self.inner.live.lock().unwrap();
                live.last_error = Some("模拟演示模式下不抓取真实排名徽章".to_string());
            }
            self.inner.emit_state();
            return self.inner.build_state();
        }
        match capture_rank_region(&config, false) {
            Ok(png) => {
                {
                    let mut live = self.inner.live.lock().unwrap();
                    live.rank_badge_data_uri = Some(encode_png_data_uri(&png));
                    live.rank_badge_updated_at = Some(now_millis());
                    live.last_error = None;
                }
                self.inner.emit_state();
            }
            Err(err) => {
                {
                    let mut live = self.inner.live.lock().unwrap();
                    live.last_error = Some(err);
                }
                self.inner.emit_state();
            }
        }
        self.inner.build_state()
    }
}

impl Drop for StreamOverlayManager {
    fn drop(&mut self) {
        self.inner.enabled.store(false, Ordering::Relaxed);
        if let Ok(mut slot) = self.capture_stop.lock() {
            if let Some(stop) = slot.take() {
                let _ = stop.tx.send(());
                let _ = stop.join.join();
            }
        }
    }
}

/// Check whether a WebView URL belongs to this application's own origin.
/// Development server origins are accepted only when `allow_dev_origin` is true;
/// release builds pass `false` so the loopback dev port is strictly rejected.
pub fn is_own_webview_origin(raw_url: &str, allow_dev_origin: bool) -> bool {
    let Ok(url) = tauri::Url::parse(raw_url.trim()) else {
        return false;
    };
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    match (url.scheme(), url.host_str(), url.port()) {
        ("tauri", Some("localhost"), None) => true,
        ("http" | "https", Some("tauri.localhost"), None) => true,
        ("http", Some("127.0.0.1") | Some("localhost"), Some(15173)) => allow_dev_origin,
        _ => false,
    }
}

/// Strict WebView2 permission policy: only our own origin, only Camera, and only
/// when explicitly allowed by the live-overlay camera settings / probe flag.
/// Microphone, geolocation, notifications and every other sensitive kind are denied.
/// `allow_dev_origin` must only be true in debug builds.
pub fn evaluate_webview_permission_with_dev(
    url: &str,
    window_label: &str,
    kind: PermissionKind,
    stream_overlay_enabled: bool,
    camera_enabled: bool,
    camera_probe_allowed: bool,
    allow_dev_origin: bool,
) -> PermissionResponse {
    if !is_own_webview_origin(url, allow_dev_origin) {
        return PermissionResponse::Deny;
    }
    if !matches!(kind, PermissionKind::Camera) {
        return PermissionResponse::Deny;
    }
    let settings_allow = stream_overlay_enabled && camera_enabled;
    match window_label {
        "overlay" => {
            if settings_allow {
                PermissionResponse::Allow
            } else {
                PermissionResponse::Deny
            }
        }
        "main" => {
            if camera_probe_allowed || settings_allow {
                PermissionResponse::Allow
            } else {
                PermissionResponse::Deny
            }
        }
        _ => PermissionResponse::Deny,
    }
}

/// Release-mode strict permission policy: never accepts the dev server origin.
pub fn evaluate_webview_permission(
    url: &str,
    window_label: &str,
    kind: PermissionKind,
    stream_overlay_enabled: bool,
    camera_enabled: bool,
    camera_probe_allowed: bool,
) -> PermissionResponse {
    evaluate_webview_permission_with_dev(
        url,
        window_label,
        kind,
        stream_overlay_enabled,
        camera_enabled,
        camera_probe_allowed,
        false,
    )
}

pub fn png_crc32(data: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for &byte in data {
        crc ^= byte as u32;
        for _ in 0..8 {
            crc = if crc & 1 != 0 {
                (crc >> 1) ^ 0xEDB8_8320
            } else {
                crc >> 1
            };
        }
    }
    !crc
}

pub fn zlib_adler32(data: &[u8]) -> u32 {
    let mut a = 1u32;
    let mut b = 0u32;
    for &byte in data {
        a = (a + byte as u32) % 65521;
        b = (b + a) % 65521;
    }
    (b << 16) | a
}

fn push_png_chunk(out: &mut Vec<u8>, kind: &[u8; 4], payload: &[u8]) {
    out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    let start = out.len();
    out.extend_from_slice(kind);
    out.extend_from_slice(payload);
    let crc = png_crc32(&out[start..]);
    out.extend_from_slice(&crc.to_be_bytes());
}

fn encode_png_raw(width: u32, height: u32, color_type: u8, bpp: usize, pixels: &[u8]) -> Vec<u8> {
    assert!(width > 0 && height > 0, "PNG dimensions must be positive");
    let row_bytes = width as usize * bpp;
    assert_eq!(pixels.len(), row_bytes * height as usize, "PNG pixel buffer size mismatch");
    let mut raw = Vec::with_capacity((row_bytes + 1) * height as usize);
    for row in 0..height as usize {
        raw.push(0u8); // filter: None
        let start = row * row_bytes;
        raw.extend_from_slice(&pixels[start..start + row_bytes]);
    }
    let mut zlib = Vec::with_capacity(raw.len() + 8 + raw.len() / 65535 * 5);
    zlib.push(0x78);
    zlib.push(0x01);
    let mut offset = 0usize;
    while offset < raw.len() {
        let block_len = (raw.len() - offset).min(65535);
        let is_final = offset + block_len >= raw.len();
        zlib.push(if is_final { 1u8 } else { 0u8 });
        let len = block_len as u16;
        zlib.extend_from_slice(&len.to_le_bytes());
        zlib.extend_from_slice(&(!len).to_le_bytes());
        zlib.extend_from_slice(&raw[offset..offset + block_len]);
        offset += block_len;
    }
    zlib.extend_from_slice(&zlib_adler32(&raw).to_be_bytes());

    let mut out = Vec::with_capacity(zlib.len() + 64);
    out.extend_from_slice(&[137, 80, 78, 71, 13, 10, 26, 10]);
    let mut ihdr = Vec::with_capacity(13);
    ihdr.extend_from_slice(&width.to_be_bytes());
    ihdr.extend_from_slice(&height.to_be_bytes());
    ihdr.push(8); // bit depth
    ihdr.push(color_type); // 2 = RGB, 6 = RGBA
    ihdr.push(0); // compression
    ihdr.push(0); // filter
    ihdr.push(0); // interlace
    push_png_chunk(&mut out, b"IHDR", &ihdr);
    push_png_chunk(&mut out, b"IDAT", &zlib);
    push_png_chunk(&mut out, b"IEND", &[]);
    out
}

/// Pure Rust PNG encoder (zlib stored blocks + CRC32 + Adler32) for captured RGB frames.
pub fn encode_png_rgb(width: u32, height: u32, rgb: &[u8]) -> Vec<u8> {
    encode_png_raw(width, height, 2, 3, rgb)
}

/// Pure Rust PNG encoder supporting RGBA pixel buffers.
pub fn encode_png_rgba(width: u32, height: u32, rgba: &[u8]) -> Vec<u8> {
    encode_png_raw(width, height, 6, 4, rgba)
}

/// Compute the square crop region (x, y, size) inside the Hearthstone client
/// from proportional config values, clamped safely inside the window bounds.
pub fn compute_rank_capture_region(
    width: usize,
    height: usize,
    cfg: &StreamOverlayConfig,
) -> Option<(i64, i64, usize)> {
    if width < 16 || height < 16 {
        return None;
    }
    let width_i64 = i64::try_from(width).unwrap_or(i64::MAX);
    let height_i64 = i64::try_from(height).unwrap_or(i64::MAX);
    let max_size = width.min(height);
    let size_i64 = ((height_i64 as f64 * cfg.rank_capture_size).round())
        .clamp(16.0, max_size as f64) as i64;
    let size = usize::try_from(size_i64).ok()?;
    if size == 0 {
        return None;
    }
    let raw_x_f = (width_i64 as f64 * cfg.rank_capture_x).round();
    let raw_y_f = (height_i64 as f64 * cfg.rank_capture_y).round();
    let raw_x = if raw_x_f.is_finite() {
        raw_x_f.clamp(-(size_i64 as f64), width_i64 as f64) as i64
    } else {
        0
    };
    let raw_y = if raw_y_f.is_finite() {
        raw_y_f.clamp(-(size_i64 as f64), height_i64 as f64) as i64
    } else {
        0
    };
    let x1 = raw_x.checked_add(size_i64)?;
    let y1 = raw_y.checked_add(size_i64)?;
    // Require at least one pixel of intersection with the client area.
    if x1 <= 0 || y1 <= 0 || raw_x >= width_i64 || raw_y >= height_i64 {
        return None;
    }
    Some((raw_x, raw_y, size))
}

/// Extract a signed-origin rank region from a full-window BGRA frame.
/// Uses wide i64 coordinates and checked arithmetic everywhere so extreme
/// origins/sizes (i32::MAX / usize::MAX) can never overflow or panic in debug.
/// Out-of-bounds coordinates are filled naturally by clamping to the nearest
/// edge pixel. The non-black check only counts in-bounds pixels so replicated
/// edge fill cannot make an empty/black frame look valid.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn extract_rank_region_from_bgra(
    bgra: &[u8],
    buffer_width: usize,
    buffer_height: usize,
    origin_x: i64,
    origin_y: i64,
    size: usize,
) -> Option<Vec<u8>> {
    if size == 0 || size > 4096 || buffer_width == 0 || buffer_height == 0 {
        return None;
    }
    let buffer_len = buffer_width
        .checked_mul(buffer_height)?
        .checked_mul(4)?;
    if bgra.len() < buffer_len {
        return None;
    }
    let pixel_count = size.checked_mul(size)?;
    let rgb_len = pixel_count.checked_mul(3)?;
    let max_x = i64::try_from(buffer_width).ok()?.checked_sub(1)?;
    let max_y = i64::try_from(buffer_height).ok()?.checked_sub(1)?;
    let any_alpha = bgra.chunks_exact(4).any(|pixel| pixel[3] != 0);
    let mut rgb = Vec::with_capacity(rgb_len);
    let mut bright = 0usize;
    let mut in_bounds_total = 0usize;
    for row in 0..size {
        let row_offset = i64::try_from(row).ok()?;
        let sy = origin_y.checked_add(row_offset)?;
        let clamped_y = usize::try_from(sy.clamp(0, max_y)).ok()?;
        for col in 0..size {
            let col_offset = i64::try_from(col).ok()?;
            let sx = origin_x.checked_add(col_offset)?;
            let clamped_x = usize::try_from(sx.clamp(0, max_x)).ok()?;
            let idx = clamped_y
                .checked_mul(buffer_width)?
                .checked_add(clamped_x)?
                .checked_mul(4)?;
            let b = *bgra.get(idx)?;
            let g = *bgra.get(idx.checked_add(1)?)?;
            let r = *bgra.get(idx.checked_add(2)?)?;
            let a = *bgra.get(idx.checked_add(3)?)?;
            if sx >= 0 && sx <= max_x && sy >= 0 && sy <= max_y {
                in_bounds_total = in_bounds_total.checked_add(1)?;
                let visible = !any_alpha || a > 0;
                if visible && (r > 18 || g > 18 || b > 18) {
                    bright = bright.checked_add(1)?;
                }
            }
            rgb.push(r);
            rgb.push(g);
            rgb.push(b);
        }
    }
    if in_bounds_total > 0
        && bright >= 8
        && bright.checked_mul(200)? >= in_bounds_total
    {
        Some(rgb)
    } else {
        None
    }
}

fn capture_rank_region(cfg: &StreamOverlayConfig, require_foreground: bool) -> Result<Vec<u8>, String> {
    #[cfg(windows)]
    {
        win_capture::capture_rank_region(cfg, require_foreground)
    }
    #[cfg(not(windows))]
    {
        let _ = (cfg, require_foreground);
        Err("当前平台不支持窗口抓帧，请改用「手动数字」模式".to_string())
    }
}

#[cfg(windows)]
mod win_capture {
    use super::{encode_png_rgb, StreamOverlayConfig};
    use crate::overlay_win32;
    use windows::Win32::Foundation::{BOOL, HWND};
    use windows::Win32::Graphics::Gdi::{
        BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC,
        GetDIBits, ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS,
        HDC, HBITMAP, HGDIOBJ, SRCCOPY,
    };

    #[link(name = "user32")]
    extern "system" {
        #[link_name = "PrintWindow"]
        fn print_window(hwnd: HWND, hdc: HDC, flags: u32) -> BOOL;
    }

    struct WindowDc {
        hwnd: HWND,
        hdc: HDC,
    }
    impl WindowDc {
        fn get(hwnd: HWND) -> Result<Self, String> {
            let hdc = unsafe { GetDC(hwnd) };
            if hdc.0.is_null() {
                return Err("无法获取炉石窗口设备上下文".to_string());
            }
            Ok(Self { hwnd, hdc })
        }
    }
    impl Drop for WindowDc {
        fn drop(&mut self) {
            if !self.hdc.0.is_null() {
                unsafe {
                    let _ = ReleaseDC(self.hwnd, self.hdc);
                }
            }
        }
    }

    struct MemDc(HDC);
    impl MemDc {
        fn create(src: HDC) -> Result<Self, String> {
            let hdc = unsafe { CreateCompatibleDC(src) };
            if hdc.0.is_null() {
                return Err("无法创建抓帧内存 DC".to_string());
            }
            Ok(Self(hdc))
        }
    }
    impl Drop for MemDc {
        fn drop(&mut self) {
            if !self.0.0.is_null() {
                unsafe {
                    let _ = DeleteDC(self.0);
                }
            }
        }
    }

    struct Bitmap(HBITMAP);
    impl Bitmap {
        fn create(src: HDC, width: i32, height: i32) -> Result<Self, String> {
            let bitmap = unsafe { CreateCompatibleBitmap(src, width, height) };
            if bitmap.0.is_null() {
                return Err("无法创建抓帧位图".to_string());
            }
            Ok(Self(bitmap))
        }
    }
    impl Drop for Bitmap {
        fn drop(&mut self) {
            if !self.0 .0.is_null() {
                unsafe {
                    let _ = DeleteObject(HGDIOBJ(self.0 .0));
                }
            }
        }
    }

    struct SelectedObject {
        dc: HDC,
        old: HGDIOBJ,
    }
    impl SelectedObject {
        fn new(dc: HDC, bitmap: &Bitmap) -> Result<Self, String> {
            let old = unsafe { SelectObject(dc, bitmap.0) };
            if old.0.is_null() {
                return Err("无法选择抓帧位图".to_string());
            }
            Ok(Self { dc, old })
        }
    }
    impl Drop for SelectedObject {
        fn drop(&mut self) {
            if !self.old.0.is_null() {
                unsafe {
                    let _ = SelectObject(self.dc, self.old);
                }
            }
        }
    }

    fn read_dib(hdc: HDC, bitmap: HBITMAP, width: usize, height: usize) -> Result<Vec<u8>, String> {
        let mut bmi = BITMAPINFO::default();
        bmi.bmiHeader = BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width as i32,
            biHeight: -(height as i32),
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            biSizeImage: (width * height * 4) as u32,
            biXPelsPerMeter: 0,
            biYPelsPerMeter: 0,
            biClrUsed: 0,
            biClrImportant: 0,
        };
        let mut pixels = vec![0u8; width * height * 4];
        let lines = unsafe {
            GetDIBits(
                hdc,
                bitmap,
                0,
                height as u32,
                Some(pixels.as_mut_ptr() as *mut core::ffi::c_void),
                &mut bmi,
                DIB_RGB_COLORS,
            )
        };
        if lines == 0 {
            return Err("读取抓帧像素失败".to_string());
        }
        Ok(pixels)
    }

    fn try_print_window(
        hwnd: HWND,
        width: usize,
        height: usize,
        origin_x: i64,
        origin_y: i64,
        size: usize,
    ) -> Option<Vec<u8>> {
        let window_dc = WindowDc::get(hwnd).ok()?;
        let mem_dc = MemDc::create(window_dc.hdc).ok()?;
        let bitmap = Bitmap::create(window_dc.hdc, width as i32, height as i32).ok()?;
        let selected = SelectedObject::new(mem_dc.0, &bitmap).ok()?;
        let ok = unsafe { print_window(hwnd, mem_dc.0, 3) };
        drop(selected);
        if !ok.as_bool() {
            return None;
        }
        let full = read_dib(mem_dc.0, bitmap.0, width, height).ok()?;
        super::extract_rank_region_from_bgra(&full, width, height, origin_x, origin_y, size)
    }

    fn try_bitblt(
        hwnd: HWND,
        width: usize,
        height: usize,
        origin_x: i64,
        origin_y: i64,
        size: usize,
    ) -> Option<Vec<u8>> {
        let window_dc = WindowDc::get(hwnd).ok()?;
        let mem_dc = MemDc::create(window_dc.hdc).ok()?;
        let bitmap = Bitmap::create(window_dc.hdc, width as i32, height as i32).ok()?;
        let selected = SelectedObject::new(mem_dc.0, &bitmap).ok()?;
        let blt = unsafe {
            BitBlt(
                mem_dc.0,
                0,
                0,
                width as i32,
                height as i32,
                window_dc.hdc,
                0,
                0,
                SRCCOPY,
            )
        };
        drop(selected);
        blt.ok()?;
        let full = read_dib(mem_dc.0, bitmap.0, width, height).ok()?;
        super::extract_rank_region_from_bgra(&full, width, height, origin_x, origin_y, size)
    }

    pub(super) fn capture_rank_region(
        cfg: &StreamOverlayConfig,
        require_foreground: bool,
    ) -> Result<Vec<u8>, String> {
        let rect = overlay_win32::find_hearthstone_window()
            .ok_or_else(|| "未检测到《炉石传说》窗口，已保持上一张排名徽章".to_string())?;
        if rect.is_minimized {
            return Err("《炉石传说》窗口已最小化，已保持上一张排名徽章".to_string());
        }
        if require_foreground && !rect.is_foreground {
            return Err("《炉石传说》不在前台，已保持上一张排名徽章".to_string());
        }
        let width = rect.width.max(1) as usize;
        let height = rect.height.max(1) as usize;
        let (raw_hwnd, _pid) = overlay_win32::find_hearthstone_hwnd_and_pid()
            .ok_or_else(|| "未检测到《炉石传说》窗口句柄".to_string())?;
        let hwnd = HWND(raw_hwnd as *mut core::ffi::c_void);
        let Some((origin_x, origin_y, size)) =
            super::compute_rank_capture_region(width, height, cfg)
        else {
            return Err("炉石窗口尺寸过小，无法裁剪排名徽章".to_string());
        };
        if let Some(rgb) = try_print_window(hwnd, width, height, origin_x, origin_y, size) {
            return Ok(encode_png_rgb(size as u32, size as u32, &rgb));
        }
        // With the solid opaque card enabled, never fall back to desktop BitBlt which
        // could capture the live overlay itself instead of Hearthstone's own frame.
        if !cfg.opaque_background {
            if let Some(rgb) = try_bitblt(hwnd, width, height, origin_x, origin_y, size) {
                return Ok(encode_png_rgb(size as u32, size as u32, &rgb));
            }
        }
        Err("未能直接读取炉石自身画面（全黑或透明），已保持上一张定格".to_string())
    }
}

pub fn encode_png_data_uri(png: &[u8]) -> String {
    format!("data:image/png;base64,{}", STANDARD.encode(png))
}

// -------------------- Safe local media import/cache --------------------

const MAX_IMAGE_MEDIA_BYTES: u64 = 20 * 1024 * 1024;
const MAX_VIDEO_MEDIA_BYTES: u64 = 150 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StreamMediaKind {
    Video,
    Image,
}

impl StreamMediaKind {
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim() {
            "video" => Ok(Self::Video),
            "image" => Ok(Self::Image),
            _ => Err("媒体类型无效：仅支持 video 或 image".to_string()),
        }
    }

    fn allowed_extensions(self) -> &'static [&'static str] {
        match self {
            Self::Video => &["mp4", "webm"],
            Self::Image => &["png", "jpg", "jpeg", "webp", "gif"],
        }
    }

    fn max_bytes(self) -> u64 {
        match self {
            Self::Video => MAX_VIDEO_MEDIA_BYTES,
            Self::Image => MAX_IMAGE_MEDIA_BYTES,
        }
    }
}

fn media_magic_matches(ext: &str, header: &[u8]) -> bool {
    match ext {
        "png" => header.len() >= 8 && header[..8] == [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A],
        "jpg" | "jpeg" => header.len() >= 3 && header[..3] == [0xFF, 0xD8, 0xFF],
        "gif" => {
            header.len() >= 6
                && (&header[..6] == b"GIF87a" || &header[..6] == b"GIF89a")
        }
        "webp" => {
            header.len() >= 12 && &header[..4] == b"RIFF" && &header[8..12] == b"WEBP"
        }
        "mp4" => header.len() >= 8 && &header[4..8] == b"ftyp",
        "webm" => header.len() >= 4 && header[..4] == [0x1A, 0x45, 0xDF, 0xA3],
        _ => false,
    }
}

/// Validate a user-selected media file: regular file, strict extension whitelist,
/// strict size cap and magic header check. Returns the normalized extension.
pub(crate) fn validate_stream_media_file(
    kind_raw: &str,
    source_path: &std::path::Path,
) -> Result<String, String> {
    use std::io::Read;

    let kind = StreamMediaKind::parse(kind_raw)?;
    if source_path.as_os_str().is_empty() || source_path.to_string_lossy().trim().is_empty() {
        return Err("媒体文件路径不能为空".to_string());
    }
    let metadata = std::fs::metadata(source_path)
        .map_err(|_| "媒体文件不存在或无法访问".to_string())?;
    if !metadata.is_file() {
        return Err("媒体路径必须是已存在的普通文件".to_string());
    }
    let ext = source_path
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| value.to_ascii_lowercase())
        .unwrap_or_default();
    if !kind.allowed_extensions().iter().any(|item| *item == ext) {
        let label = match kind {
            StreamMediaKind::Video => "视频仅支持 .mp4 / .webm",
            StreamMediaKind::Image => "图片仅支持 .png / .jpg / .jpeg / .webp / .gif",
        };
        return Err(format!("不支持的媒体文件扩展名：{label}"));
    }
    let max = kind.max_bytes();
    if metadata.len() > max {
        let limit_mb = max / (1024 * 1024);
        return Err(format!("媒体文件过大：超过 {limit_mb} MiB 上限"));
    }
    let mut header = [0u8; 16];
    let mut file = std::fs::File::open(source_path)
        .map_err(|err| format!("无法读取媒体文件：{err}"))?;
    let read = file
        .read(&mut header)
        .map_err(|err| format!("无法读取媒体文件：{err}"))?;
    if !media_magic_matches(&ext, &header[..read]) {
        return Err("媒体文件内容校验失败（文件头魔数不匹配）".to_string());
    }
    Ok(ext)
}

pub(crate) fn managed_media_dir(cache_root: &std::path::Path) -> std::path::PathBuf {
    cache_root.join("stream_overlay_media")
}

pub(crate) fn is_managed_media_filename(name: &str) -> bool {
    let Some((stem, ext)) = name.rsplit_once('.') else {
        return false;
    };
    if !matches!(ext, "mp4" | "webm" | "png" | "jpg" | "jpeg" | "webp" | "gif") {
        return false;
    }
    let Some(rest) = stem.strip_prefix("media-") else {
        return false;
    };
    let Some((timestamp, uuid)) = rest.split_once('-') else {
        return false;
    };
    !timestamp.is_empty()
        && timestamp.bytes().all(|b| b.is_ascii_digit())
        && uuid.len() == 32
        && uuid
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn managed_display_path(path: &std::path::Path) -> String {
    let canonical = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let text = canonical.to_string_lossy().to_string();
    text.strip_prefix(r"\\?\").unwrap_or(&text).to_string()
}

fn canonical_managed_media_file(
    cache_root: &std::path::Path,
    raw_path: &str,
) -> Option<(std::path::PathBuf, String, String)> {
    let raw = raw_path.trim();
    if raw.is_empty() || raw.chars().any(|ch| ch.is_control()) {
        return None;
    }
    let path = std::path::Path::new(raw);
    let metadata = std::fs::metadata(path).ok()?;
    if !metadata.is_file() {
        return None;
    }
    let canonical = std::fs::canonicalize(path).ok()?;
    let managed_dir = std::fs::canonicalize(managed_media_dir(cache_root)).ok()?;
    if canonical.parent() != Some(managed_dir.as_path()) {
        return None;
    }
    let name = canonical.file_name()?.to_string_lossy().to_string();
    if !is_managed_media_filename(&name) {
        return None;
    }
    let ext = name.rsplit_once('.')?.1.to_string();
    Some((canonical, name, ext))
}

fn kind_from_managed_ext(ext: &str) -> Option<&'static str> {
    match ext {
        "mp4" | "webm" => Some("video"),
        "png" | "jpg" | "jpeg" | "webp" | "gif" => Some("image"),
        _ => None,
    }
}

/// Strict validation for configured media paths: must be a direct child file of
/// `<cache_root>/stream_overlay_media/`, match managed filename syntax, match the
/// current media_mode extension kind, and pass magic/size validation.
pub fn validate_managed_media_path(
    cache_root: &std::path::Path,
    media_mode: &str,
    raw_path: &str,
) -> Option<String> {
    let kind = StreamMediaKind::parse(media_mode).ok()?;
    let (canonical, name, file_ext) = canonical_managed_media_file(cache_root, raw_path)?;
    let ext = validate_stream_media_file(media_mode, &canonical).ok()?;
    if !kind.allowed_extensions().iter().any(|item| *item == ext) {
        return None;
    }
    if !file_ext.eq_ignore_ascii_case(&ext) {
        return None;
    }
    let _ = name;
    Some(managed_display_path(&canonical))
}

/// Verify that `raw_path` is a strictly managed media file of any valid kind
/// (used when reclaiming a replaced media file across mode switches).
fn verify_any_managed_media_file(
    cache_root: &std::path::Path,
    raw_path: &str,
) -> Option<std::path::PathBuf> {
    let (canonical, _name, file_ext) = canonical_managed_media_file(cache_root, raw_path)?;
    let kind = kind_from_managed_ext(&file_ext)?;
    let ext = validate_stream_media_file(kind, &canonical).ok()?;
    if !file_ext.eq_ignore_ascii_case(&ext) {
        return None;
    }
    Some(canonical)
}

/// Precisely delete the previous managed media file only when the committed
/// media_file_path actually changed. Never scans the directory for unrelated files.
pub(crate) fn cleanup_replaced_managed_media(
    cache_root: &std::path::Path,
    prev_media_path: &str,
    next_media_path: &str,
) -> Result<(), String> {
    let prev = prev_media_path.trim();
    let next = next_media_path.trim();
    if prev.is_empty() || prev == next {
        return Ok(());
    }
    let Some(prev_file) = verify_any_managed_media_file(cache_root, prev) else {
        return Ok(());
    };
    if !next.is_empty() {
        if let Ok(next_canonical) = std::fs::canonicalize(next) {
            if next_canonical == prev_file {
                return Ok(());
            }
        }
    }
    std::fs::remove_file(&prev_file).map_err(|err| format!("清理旧媒体缓存失败：{err}"))
}

/// Clear media_file_path unless it is a valid managed media file for media_mode.
pub(crate) fn sanitize_stream_overlay_media_path(
    cfg: &mut StreamOverlayConfig,
    cache_root: &std::path::Path,
) {
    if matches!(cfg.media_mode.as_str(), "video" | "image") {
        cfg.media_file_path =
            validate_managed_media_path(cache_root, &cfg.media_mode, &cfg.media_file_path)
                .unwrap_or_default();
    } else {
        cfg.media_file_path.clear();
    }
}

/// Delete every managed media file inside `<cache_root>/stream_overlay_media/`.
/// Non-managed files and `<cache_root>` root entries are never touched.
pub(crate) fn clear_stream_media_cache(cache_root: &std::path::Path) -> Result<(), String> {
    let dir = managed_media_dir(cache_root);
    let entries = match std::fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(format!("无法访问媒体缓存目录：{err}")),
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if !is_managed_media_filename(&name) {
            continue;
        }
        let path = entry.path();
        if path.is_file() {
            std::fs::remove_file(&path).map_err(|err| format!("清理媒体缓存失败：{err}"))?;
        }
    }
    Ok(())
}

static MEDIA_ID_COUNTER: AtomicU64 = AtomicU64::new(0);

fn generate_media_uuid_hex() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    let counter = MEDIA_ID_COUNTER.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id() as u64;
    let mut state = nanos ^ counter.rotate_left(17) ^ pid.rotate_left(32);
    fn splitmix64(value: &mut u64) -> u64 {
        *value = value.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = *value;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
    let high = splitmix64(&mut state);
    let low = splitmix64(&mut state);
    format!("{high:016x}{low:016x}")
}

/// Validate and atomically copy a local media file into
/// `<cache_root>/stream_overlay_media/media-<ts>-<uuid>.<ext>`.
/// Does NOT delete any existing cache copy; cleanup happens only after the new
/// configuration is committed successfully.
pub(crate) fn import_stream_media_to_cache(
    cache_root: &std::path::Path,
    kind_raw: &str,
    source_path: &std::path::Path,
) -> Result<String, String> {
    let ext = validate_stream_media_file(kind_raw, source_path)?;
    let dir = managed_media_dir(cache_root);
    std::fs::create_dir_all(&dir).map_err(|err| format!("无法创建媒体缓存目录：{err}"))?;
    let mut ts = now_millis().max(1);
    let mut target = dir.join(format!(
        "media-{ts}-{}.{ext}",
        generate_media_uuid_hex()
    ));
    while target.exists() {
        ts += 1;
        target = dir.join(format!(
            "media-{ts}-{}.{ext}",
            generate_media_uuid_hex()
        ));
    }
    let temp_name = format!(
        ".import-{}-{}.tmp",
        process_nonce(),
        target
            .file_name()
            .map(|name| name.to_string_lossy().to_string())
            .unwrap_or_default()
    );
    let temp = dir.join(temp_name);
    let copy_result =
        std::fs::copy(source_path, &temp).and_then(|_| std::fs::rename(&temp, &target));
    if let Err(err) = copy_result {
        let _ = std::fs::remove_file(&temp);
        return Err(format!("导入媒体文件失败：{err}"));
    }
    Ok(target.to_string_lossy().to_string())
}

fn process_nonce() -> u64 {
    MEDIA_ID_COUNTER.fetch_add(1, Ordering::Relaxed)
}

#[cfg(windows)]
fn pick_media_file_dialog(kind: StreamMediaKind) -> Result<Option<String>, String> {
    use std::ffi::c_void;

    #[repr(C)]
    struct OpenFileNameW {
        l_struct_size: u32,
        hwnd_owner: *mut c_void,
        h_instance: *mut c_void,
        lpstr_filter: *const u16,
        lpstr_custom_filter: *mut u16,
        n_max_cust_filter: u32,
        n_filter_index: u32,
        lpstr_file: *mut u16,
        n_max_file: u32,
        lpstr_file_title: *mut u16,
        n_max_file_title: u32,
        lpstr_initial_dir: *const u16,
        lpstr_title: *const u16,
        flags: u32,
        n_file_offset: u16,
        n_file_extension: u16,
        lpstr_def_ext: *const u16,
        l_cust_data: isize,
        lpfn_hook: *mut c_void,
        lp_template_name: *const u16,
        pv_reserved: *mut c_void,
        dw_reserved: u32,
        flags_ex: u32,
    }

    #[link(name = "comdlg32")]
    extern "system" {
        fn GetOpenFileNameW(ofn: *mut OpenFileNameW) -> i32;
    }

    const OFN_FILEMUSTEXIST: u32 = 0x0000_1000;
    const OFN_PATHMUSTEXIST: u32 = 0x0000_0800;
    const OFN_NOCHANGEDIR: u32 = 0x0000_0008;

    let filter_text = match kind {
        StreamMediaKind::Video => "视频文件 (*.mp4;*.webm)\0*.mp4;*.webm\0All Files (*.*)\0*.*\0\0",
        StreamMediaKind::Image => {
            "图片文件 (*.png;*.jpg;*.jpeg;*.webp;*.gif)\0*.png;*.jpg;*.jpeg;*.webp;*.gif\0All Files (*.*)\0*.*\0\0"
        }
    };
    let filter: Vec<u16> = filter_text.encode_utf16().collect();
    let title_text = match kind {
        StreamMediaKind::Video => "选择本地视频文件",
        StreamMediaKind::Image => "选择虚拟形象图片/动图",
    };
    let title: Vec<u16> = title_text.encode_utf16().chain(Some(0)).collect();
    let default_ext: Vec<u16> = match kind {
        StreamMediaKind::Video => "mp4\0",
        StreamMediaKind::Image => "png\0",
    }
    .encode_utf16()
    .collect();
    let mut file_buffer = vec![0u16; 32768];
    let mut ofn = OpenFileNameW {
        l_struct_size: std::mem::size_of::<OpenFileNameW>() as u32,
        hwnd_owner: std::ptr::null_mut(),
        h_instance: std::ptr::null_mut(),
        lpstr_filter: filter.as_ptr(),
        lpstr_custom_filter: std::ptr::null_mut(),
        n_max_cust_filter: 0,
        n_filter_index: 1,
        lpstr_file: file_buffer.as_mut_ptr(),
        n_max_file: file_buffer.len() as u32,
        lpstr_file_title: std::ptr::null_mut(),
        n_max_file_title: 0,
        lpstr_initial_dir: std::ptr::null(),
        lpstr_title: title.as_ptr(),
        flags: OFN_FILEMUSTEXIST | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR,
        n_file_offset: 0,
        n_file_extension: 0,
        lpstr_def_ext: default_ext.as_ptr(),
        l_cust_data: 0,
        lpfn_hook: std::ptr::null_mut(),
        lp_template_name: std::ptr::null(),
        pv_reserved: std::ptr::null_mut(),
        dw_reserved: 0,
        flags_ex: 0,
    };
    let picked = unsafe { GetOpenFileNameW(&mut ofn) };
    if picked == 0 {
        return Ok(None);
    }
    let len = file_buffer
        .iter()
        .position(|value| *value == 0)
        .unwrap_or(file_buffer.len());
    if len == 0 {
        return Ok(None);
    }
    Ok(Some(String::from_utf16_lossy(&file_buffer[..len])))
}

/// macOS native file picker via AppleScript `choose file` (no shell, fixed
/// script, only a whitelisted kind token is passed as argv).
#[cfg(target_os = "macos")]
fn pick_media_file_dialog(kind: StreamMediaKind) -> Result<Option<String>, String> {
    let kind_arg = match kind {
        StreamMediaKind::Video => "video",
        StreamMediaKind::Image => "image",
    };
    let script = r#"on run argv
set theKind to item 1 of argv
if theKind is "video" then
  set pickedFile to choose file with prompt "选择本地视频文件"
else
  set pickedFile to choose file with prompt "选择虚拟形象图片/动图" of type {"public.image"}
end if
return POSIX path of pickedFile
end run"#;
    let output = std::process::Command::new("/usr/bin/osascript")
        .arg("-e")
        .arg(script)
        .arg(kind_arg)
        .output()
        .map_err(|err| format!("无法打开 macOS 文件选择框：{err}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        // AppleScript returns -128 when the user cancels the dialog.
        if stderr.contains("-128") || stderr.to_ascii_lowercase().contains("user canceled") {
            return Ok(None);
        }
        return Err(format!("macOS 文件选择框未能正常完成：{}", stderr.trim()));
    }
    let selected = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if selected.is_empty() {
        Ok(None)
    } else {
        Ok(Some(selected))
    }
}

/// Show the native picker and import the selected file into the cache directory.
pub(crate) fn pick_and_import_stream_media(
    kind_raw: &str,
    cache_dir: &std::path::Path,
) -> Result<Option<String>, String> {
    let kind = StreamMediaKind::parse(kind_raw)?;
    #[cfg(any(windows, target_os = "macos"))]
    {
        let Some(selected) = pick_media_file_dialog(kind)? else {
            return Ok(None);
        };
        let cached = import_stream_media_to_cache(
            cache_dir,
            kind_raw,
            std::path::Path::new(&selected),
        )?;
        Ok(Some(cached))
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = (kind, cache_dir);
        Err("当前平台不支持原生文件选择框，请手动填写本地媒体路径".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{Deck, MatchRecord};
    use chrono::{Local, TimeZone, Timelike};

    fn manual_config() -> StreamOverlayConfig {
        StreamOverlayConfig {
            rank_mode: "manual".to_string(),
            ..StreamOverlayConfig::default()
        }
    }

    fn manager_for(config: StreamOverlayConfig, storage: Storage) -> (StreamOverlayManager, Arc<Mutex<Storage>>) {
        let storage = Arc::new(Mutex::new(storage));
        let manager = StreamOverlayManager::new(config, storage.clone());
        (manager, storage)
    }

    fn match_row(id: &str, deck_id: Option<&str>, result: &str, played_at: i64) -> MatchRecord {
        MatchRecord {
            id: id.to_string(),
            deck_id: deck_id.map(str::to_string),
            deck_name: deck_id.map(|_| "测试套牌".to_string()),
            player_class: "MAGE".to_string(),
            opponent_class: "WARRIOR".to_string(),
            opponent_name: Some("SECRET_OPPONENT_NAME#9999".to_string()),
            game_format: "STANDARD".to_string(),
            result: result.to_string(),
            went_first: true,
            turns: 9,
            duration_sec: 240,
            played_at,
            recording: None,
        }
    }

    fn insert_deck(storage: &Storage, deck_id: &str, name: &str) {
        storage
            .upsert_deck(&Deck {
                id: deck_id.to_string(),
                name: name.to_string(),
                hero_class: "MAGE".to_string(),
                format: 2,
                deck_code: "test".to_string(),
                cards: Vec::new(),
                created_at: 0,
                updated_at: 0,
                hsguru_deck_id: None,
                hsguru_archetype: None,
            })
            .unwrap();
    }

    fn snapshot_for(deck_id: &str, deck_name: &str) -> GameStateSnapshot {
        let mut snap = GameStateSnapshot::default();
        snap.in_game = true;
        snap.scene = "GAMEPLAY".to_string();
        snap.player_class = "MAGE".to_string();
        snap.opponent_class = "WARRIOR".to_string();
        snap.player_name = "SECRET_PLAYER_NAME#1111".to_string();
        snap.opponent_name = "SECRET_OPPONENT_NAME#2222".to_string();
        snap.active_deck_id = Some(deck_id.to_string());
        snap.active_deck_name = Some(deck_name.to_string());
        snap
    }

    #[test]
    fn config_defaults_deserialize_legacy_and_normalize() {
        let cfg = StreamOverlayConfig::default();
        assert!(!cfg.always_visible);
        assert_eq!(cfg.rank_mode, "auto_capture");
        assert_eq!(cfg.manual_rank, 2009);
        assert_eq!(cfg.manual_rank_label, "传说排名");
        assert!((cfg.rank_capture_x - 0.002).abs() < 1e-9);
        assert!((cfg.rank_capture_y - 0.805).abs() < 1e-9);
        assert!((cfg.rank_capture_size - 0.088).abs() < 1e-9);
        assert_eq!(cfg.stats_scope, "session");
        assert_eq!(cfg.streamer_name, "");
        assert_eq!(cfg.tagline, "");
        assert_eq!(cfg.card_width, 356);
        assert!(cfg.opaque_background);
        assert_eq!(cfg.media_mode, "off");
        assert_eq!(cfg.media_file_path, "");
        assert_eq!(cfg.media_fit, "cover");
        assert!(!cfg.camera_enabled);
        assert!(cfg.camera_mirror);
        assert_eq!(cfg.camera_device_id, "");
        assert_eq!(cfg.camera_aspect, "4:3");

        let parsed: StreamOverlayConfig = serde_json::from_value(serde_json::json!({})).unwrap();
        assert_eq!(parsed, cfg);

        // Legacy config without mediaMode but with cameraEnabled=true migrates to camera.
        let migrated: StreamOverlayConfig = serde_json::from_value(serde_json::json!({
            "cameraEnabled": true
        }))
        .unwrap();
        assert_eq!(migrated.media_mode, "camera");
        assert!(migrated.camera_enabled);
        let migrated_off: StreamOverlayConfig = serde_json::from_value(serde_json::json!({
            "cameraEnabled": false
        }))
        .unwrap();
        assert_eq!(migrated_off.media_mode, "off");
        assert!(!migrated_off.camera_enabled);
        // Explicit mediaMode wins over stale cameraEnabled.
        let explicit: StreamOverlayConfig = serde_json::from_value(serde_json::json!({
            "mediaMode": "video",
            "cameraEnabled": true
        }))
        .unwrap();
        assert_eq!(explicit.media_mode, "video");
        assert!(!explicit.camera_enabled);

        // Legacy OBS-era config keys are silently ignored, new fields fall back to defaults.
        let legacy: StreamOverlayConfig = serde_json::from_value(serde_json::json!({
            "port": 12345,
            "theme": "hearthlens_dark",
            "streamerName": "old",
            "announcements": ["old"],
            "rankMode": "cutout",
            "statsScope": "session_all",
            "showWatermark": true
        }))
        .unwrap();
        // Values that are still valid fields may parse while removed legacy keys are ignored.
        assert_eq!(legacy.streamer_name, "old");
        assert_eq!(legacy.rank_mode, "cutout");
        assert_eq!(legacy.stats_scope, "session_all");
        assert_eq!(legacy.camera_aspect, "4:3");
        assert_eq!(legacy.manual_rank, 2009);
        let normalized_legacy = normalize_stream_overlay_config(legacy);
        assert_eq!(normalized_legacy.rank_mode, "auto_capture");
        assert_eq!(normalized_legacy.stats_scope, "session");
    }

    #[test]
    fn normalize_clamps_ranges_and_truncates_text() {
        let dirty = StreamOverlayConfig {
            always_visible: true,
            rank_mode: "cutout".into(),
            manual_rank: 0,
            manual_rank_label: format!("  {}  ", "签".repeat(30)),
            rank_capture_x: -2.0,
            rank_capture_y: 99.0,
            rank_capture_size: 9.0,
            stats_scope: "session_all".into(),
            streamer_name: " 名".repeat(40),
            tagline: "标".repeat(90),
            card_width: 9999,
            opaque_background: false,
            media_mode: "weird".into(),
            media_file_path: format!("C:\\坏\0路径{}", "长".repeat(2000)),
            media_fit: "stretch".into(),
            camera_enabled: true,
            camera_mirror: false,
            camera_device_id: "dev".repeat(100),
            camera_aspect: "1:1".into(),
        };
        let normalized = normalize_stream_overlay_config(dirty);
        assert!(normalized.always_visible);
        assert_eq!(normalized.rank_mode, "auto_capture");
        assert_eq!(normalized.manual_rank, 1);
        assert_eq!(normalized.manual_rank_label.chars().count(), 20);
        assert!((normalized.rank_capture_x + 0.05).abs() < 1e-9);
        assert_eq!(normalized.rank_capture_y, 0.98);
        assert_eq!(normalized.rank_capture_size, 0.25);
        assert_eq!(normalized.stats_scope, "session");
        assert_eq!(normalized.streamer_name.chars().count(), 24);
        assert_eq!(normalized.tagline.chars().count(), 48);
        assert_eq!(normalized.card_width, 440);
        assert!(!normalized.opaque_background);
        assert_eq!(normalized.media_mode, "off");
        assert_eq!(normalized.media_file_path, "");
        assert_eq!(normalized.media_fit, "cover");
        assert!(!normalized.camera_enabled);
        assert!(!normalized.camera_mirror);
        assert_eq!(normalized.camera_device_id.chars().count(), 256);
        assert_eq!(normalized.camera_aspect, "4:3");

        // Valid media mode keeps cameraEnabled in lockstep; long paths truncate.
        let media = normalize_stream_overlay_config(StreamOverlayConfig {
            card_width: 100,
            media_mode: "image".into(),
            media_file_path: format!("  C:\\{}  ", "图".repeat(1100)),
            media_fit: "contain".into(),
            camera_enabled: true,
            ..StreamOverlayConfig::default()
        });
        assert_eq!(media.card_width, 240);
        assert_eq!(media.media_mode, "image");
        assert!(!media.camera_enabled);
        assert_eq!(media.media_file_path.chars().count(), 1024);
        assert!(media.media_file_path.starts_with("C:\\"));
        assert_eq!(media.media_fit, "contain");
        // Legacy camera toggle helper keeps mode/camera flag in lockstep.
        let mut toggled = StreamOverlayConfig::default();
        apply_legacy_camera_toggle(&mut toggled, true);
        assert_eq!(toggled.media_mode, "camera");
        assert!(toggled.camera_enabled);
        apply_legacy_camera_toggle(&mut toggled, false);
        assert_eq!(toggled.media_mode, "off");
        assert!(!toggled.camera_enabled);
        let mut keep_mode = StreamOverlayConfig {
            media_mode: "image".into(),
            ..StreamOverlayConfig::default()
        };
        apply_legacy_camera_toggle(&mut keep_mode, false);
        assert_eq!(keep_mode.media_mode, "image");
        assert!(!keep_mode.camera_enabled);
        let camera = normalize_stream_overlay_config(StreamOverlayConfig {
            media_mode: "camera".into(),
            ..StreamOverlayConfig::default()
        });
        assert!(camera.camera_enabled);

        let maxed = normalize_stream_overlay_config(StreamOverlayConfig {
            manual_rank: 999_999,
            manual_rank_label: "  ".into(),
            stats_scope: "active_deck".into(),
            camera_aspect: "16:9".into(),
            ..StreamOverlayConfig::default()
        });
        assert_eq!(maxed.manual_rank, 99999);
        assert_eq!(maxed.manual_rank_label, "传说排名");
        assert_eq!(maxed.stats_scope, "active_deck");
        assert_eq!(maxed.camera_aspect, "16:9");
    }

    #[test]
    fn unsupported_platform_rank_mode_falls_back_to_manual() {
        assert_eq!(
            effective_rank_mode_for_platform("auto_capture", false),
            "manual"
        );
        assert_eq!(
            effective_rank_mode_for_platform("auto_capture", true),
            "auto_capture"
        );
        assert_eq!(effective_rank_mode_for_platform("manual", true), "manual");
        assert_eq!(effective_rank_mode_for_platform("manual", false), "manual");
    }

    #[test]
    fn local_day_start_is_local_midnight() {
        let now = Local
            .with_ymd_and_hms(2026, 12, 29, 15, 42, 7)
            .single()
            .unwrap();
        let start = local_day_start_ts(now);
        let dt = Local.timestamp_opt(start, 0).single().unwrap();
        assert_eq!(dt.date_naive(), now.date_naive());
        assert_eq!(dt.hour(), 0);
        assert_eq!(dt.minute(), 0);
        assert_eq!(dt.second(), 0);
        assert!(start <= now.timestamp());
    }

    #[test]
    fn state_is_sanitized_and_never_leaks_personal_or_advisory_fields() {
        let cfg = StreamOverlayConfig {
            rank_mode: "manual".into(),
            manual_rank: 321,
            manual_rank_label: "传说第 321".into(),
            stats_scope: "session".into(),
            streamer_name: "测试主播".into(),
            tagline: "测试标语".into(),
            ..StreamOverlayConfig::default()
        };
        let (manager, _storage) = manager_for(cfg.clone(), Storage::open_in_memory().unwrap());
        manager.apply_settings(true, &cfg);
        manager.sync_game(&snapshot_for("deck-live", "测试套牌"));
        manager.record_match(&match_row("m1", Some("deck-live"), "WIN", 1_700_000_000));

        let state = manager.state();
        assert!(state.enabled);
        assert!(state.in_game);
        assert_eq!(state.scene, "GAMEPLAY");
        assert_eq!(state.player_class, "MAGE");
        assert_eq!(state.active_deck_id.as_deref(), Some("deck-live"));
        assert_eq!(state.active_deck_name.as_deref(), Some("测试套牌"));
        assert_eq!(state.rank_mode, "manual");
        assert_eq!(state.manual_rank, 321);
        assert_eq!(state.manual_rank_label, "传说第 321");
        assert_eq!(state.session_wins, 1);
        assert_eq!(state.wins, 1);
        assert_eq!(state.streamer_name, "测试主播");
        assert_eq!(state.tagline, "测试标语");
        assert_eq!(state.media_file_path, "");

        let json = serde_json::to_string(&state).unwrap();
        let lower = json.to_ascii_lowercase();
        for forbidden in [
            "SECRET_PLAYER_NAME",
            "SECRET_OPPONENT_NAME",
            "1111",
            "2222",
            "player_name",
            "opponent_name",
            "playername",
            "opponentname",
            "email",
            "apikey",
            "api_key",
            "mulligan",
            "discover",
            "ai_advisor",
            "aiadvisor",
            "C:\\\\",
        ] {
            assert!(
                !lower.contains(&forbidden.to_ascii_lowercase()),
                "privacy leak found in StreamOverlayState: {forbidden}"
            );
        }
    }

    #[test]
    fn stats_scopes_session_today_active_deck_and_reset_keeps_sqlite_history() {
        let storage = Storage::open_in_memory().unwrap();
        insert_deck(&storage, "deck-a", "套牌 A");
        insert_deck(&storage, "deck-b", "套牌 B");
        let now = Local::now();
        let start = local_day_start_ts(now);
        let base = std::cmp::max(now.timestamp(), start + 10);
        storage
            .insert_match(&match_row("today-win-1", Some("deck-a"), "WIN", base))
            .unwrap();
        storage
            .insert_match(&match_row("today-win-2", Some("deck-a"), "WIN", base - 1))
            .unwrap();
        storage
            .insert_match(&match_row("today-loss", Some("deck-b"), "LOSS", base - 2))
            .unwrap();
        storage
            .insert_match(&match_row("old-a-win", Some("deck-a"), "WIN", start - 3600))
            .unwrap();
        storage
            .insert_match(&match_row("old-b-loss", Some("deck-b"), "LOSS", start - 7200))
            .unwrap();

        let cfg_today = StreamOverlayConfig {
            stats_scope: "today".into(),
            ..manual_config()
        };
        let (manager, storage_arc) = manager_for(cfg_today.clone(), storage);
        manager.apply_settings(true, &cfg_today);
        manager.sync_game(&snapshot_for("deck-a", "套牌 A"));

        let state = manager.state();
        assert_eq!(state.stats_scope, "today");
        assert_eq!(state.wins, 2);
        assert_eq!(state.losses, 1);
        assert_eq!(state.ties, 0);
        assert_eq!(state.win_rate, 66.7);
        assert_eq!(state.win_streak, 2);
        assert_eq!(state.session_wins, 0);

        let cfg_deck = StreamOverlayConfig {
            stats_scope: "active_deck".into(),
            ..manual_config()
        };
        manager.apply_settings(true, &cfg_deck);
        let state = manager.state();
        assert_eq!(state.wins, 3);
        assert_eq!(state.losses, 0);
        assert_eq!(state.win_rate, 100.0);
        assert_eq!(state.win_streak, 3);

        // No tracked deck -> graceful 0-0.
        let idle = GameStateSnapshot::default();
        manager.sync_game(&idle);
        let state = manager.state();
        assert_eq!(state.wins, 0);
        assert_eq!(state.losses, 0);
        assert_eq!(state.wins + state.losses + state.ties, 0);
        manager.sync_game(&snapshot_for("deck-a", "套牌 A"));

        let cfg_session = manual_config();
        manager.apply_settings(true, &cfg_session);
        manager.record_match(&match_row("mem-1", None, "WIN", base));
        manager.record_match(&match_row("mem-2", None, "LOSS", base));
        manager.record_match(&match_row("mem-3", None, "WIN", base));
        let state = manager.state();
        assert_eq!(state.stats_scope, "session");
        assert_eq!(state.wins, 2);
        assert_eq!(state.losses, 1);
        assert_eq!(state.win_rate, 66.7);
        assert_eq!(state.win_streak, 1);
        assert_eq!(state.session_wins, 2);
        assert_eq!(state.session_streak, 1);

        // Reset clears only the in-memory session; SQLite history is untouched.
        let reset = manager.reset_session();
        assert_eq!(reset.session_wins, 0);
        assert_eq!(reset.wins, 0);
        let rows = storage_arc.lock().unwrap().list_matches(100).unwrap();
        assert_eq!(rows.len(), 5);
        manager.shutdown();
    }

    #[test]
    fn mock_mode_overrides_output_without_polluting_real_stats_or_sqlite() {
        let storage = Storage::open_in_memory().unwrap();
        insert_deck(&storage, "real-deck", "真实套牌");
        storage
            .insert_match(&match_row("history-1", Some("real-deck"), "LOSS", 1_700_000_000))
            .unwrap();
        let (manager, storage_arc) = manager_for(manual_config(), storage);
        manager.apply_settings(true, &manual_config());
        manager.sync_game(&snapshot_for("real-deck", "真实套牌"));
        manager.record_match(&match_row("session-1", Some("real-deck"), "WIN", 1_700_000_001));
        let real = manager.state();
        assert_eq!(real.session_wins, 1);
        assert_eq!(real.wins, 1);

        let mock = manager.set_mock_mode(true);
        assert!(mock.mock_mode);
        assert!(mock.in_game);
        assert_eq!(mock.wins, 9);
        assert_eq!(mock.losses, 3);
        assert_eq!(mock.win_rate, 75.0);
        assert_eq!(mock.win_streak, 3);
        assert_eq!(mock.session_wins, 9);
        assert_eq!(mock.session_streak, 3);
        assert_eq!(mock.rank_mode, "manual");
        assert_eq!(mock.manual_rank, 2009);
        assert_eq!(mock.active_deck_name.as_deref(), Some("标准节奏法"));
        assert!(!mock.streamer_name.is_empty());
        assert!(!mock.tagline.is_empty());
        assert_eq!(storage_arc.lock().unwrap().list_matches(100).unwrap().len(), 1);
        assert_eq!(manager.state().session_wins, 9);

        // Real matches arriving while mock mode is active must not pollute the real session.
        manager.record_match(&match_row("during-mock", Some("real-deck"), "LOSS", 1_700_000_002));

        let resumed = manager.set_mock_mode(false);
        assert!(!resumed.mock_mode);
        assert_eq!(resumed.session_wins, 1);
        assert_eq!(resumed.wins, 1);
        assert_eq!(resumed.active_deck_name.as_deref(), Some("真实套牌"));
        assert_eq!(storage_arc.lock().unwrap().list_matches(100).unwrap().len(), 1);
        manager.shutdown();
    }

    #[test]
    fn disabled_overlay_is_zero_work_and_manual_capture_does_not_run_capture_thread() {
        let (manager, _storage) = manager_for(StreamOverlayConfig::default(), Storage::open_in_memory().unwrap());
        assert!(!manager.is_enabled());
        assert!(manager.capture_stop.lock().unwrap().is_none());
        assert!(!manager.state().enabled);

        let auto = StreamOverlayConfig::default();
        let auto_supported = crate::platform::supports_stream_rank_auto_capture();
        manager.apply_settings(false, &auto);
        assert!(!manager.is_enabled());
        assert!(manager.capture_stop.lock().unwrap().is_none());
        // sync_game is short-circuited while disabled.
        manager.sync_game(&snapshot_for("deck-off", "关闭时不更新"));
        assert_eq!(manager.state().active_deck_name, None);

        manager.apply_settings(true, &auto);
        assert!(manager.is_enabled());
        assert_eq!(
            manager.capture_stop.lock().unwrap().is_some(),
            auto_supported,
            "capture thread only exists on platforms with window-capture support"
        );
        assert_eq!(
            manager.state().rank_mode,
            if auto_supported { "auto_capture" } else { "manual" },
            "unsupported platforms fall back to manual rank mode"
        );
        manager.sync_game(&snapshot_for("deck-on", "开启后套牌"));
        assert_eq!(manager.state().active_deck_name.as_deref(), Some("开启后套牌"));

        // Manual rank mode keeps zero capture thread.
        let manual = manual_config();
        manager.apply_settings(true, &manual);
        assert!(manager.capture_stop.lock().unwrap().is_none());

        // Auto mode restarts capture, mock mode temporarily pauses it.
        manager.apply_settings(true, &auto);
        assert_eq!(manager.capture_stop.lock().unwrap().is_some(), auto_supported);
        manager.set_mock_mode(true);
        assert!(manager.capture_stop.lock().unwrap().is_none());
        manager.set_mock_mode(false);
        assert_eq!(manager.capture_stop.lock().unwrap().is_some(), auto_supported);

        // Disabling stops & joins the capture thread and clears mock/probe flags.
        manager.set_camera_probe(true);
        manager.apply_settings(false, &auto);
        assert!(!manager.is_enabled());
        assert!(manager.capture_stop.lock().unwrap().is_none());
        assert!(!manager.is_camera_probe_allowed());
        assert!(!manager.is_mock_mode());
        manager.shutdown();
        assert!(!manager.is_enabled());
    }

    #[test]
    fn capture_rank_badge_now_requires_enabled_and_refuses_mock_mode() {
        let (manager, _storage) = manager_for(manual_config(), Storage::open_in_memory().unwrap());
        let disabled = manager.capture_rank_badge_now();
        assert!(disabled.last_error.unwrap_or_default().contains("开启直播浮窗"));

        manager.apply_settings(true, &manual_config());
        manager.set_mock_mode(true);
        let mock = manager.capture_rank_badge_now();
        assert!(mock.last_error.unwrap_or_default().contains("模拟演示模式"));
        manager.shutdown();
    }

    #[test]
    fn pure_rust_png_encoder_and_data_uri_are_valid() {
        let width = 160usize;
        let height = 300usize; // raw scanlines exceed one 65535-byte stored block
        let mut rgb = Vec::with_capacity(width * height * 3);
        for y in 0..height {
            for x in 0..width {
                rgb.push((x % 256) as u8);
                rgb.push((y % 256) as u8);
                rgb.push(((x + y) % 256) as u8);
            }
        }
        let png = encode_png_rgb(width as u32, height as u32, &rgb);
        verify_png(&png, width as u32, height as u32, 2, 3, &rgb);

        let rgba_pixels: Vec<u8> = (0..(4 * 3 * 4)).map(|i| ((i * 37) % 256) as u8).collect();
        let rgba = encode_png_rgba(4, 3, &rgba_pixels);
        verify_png(&rgba, 4, 3, 6, 4, &rgba_pixels);

        let uri = encode_png_data_uri(&png);
        assert!(uri.starts_with("data:image/png;base64,"));
        let encoded = uri.trim_start_matches("data:image/png;base64,");
        assert_eq!(STANDARD.decode(encoded).unwrap(), png);
    }

    #[test]
    fn rank_capture_geometry_supports_negative_offsets_and_rejects_tiny_windows() {
        let cfg = StreamOverlayConfig::default();
        let (x, y, size) = compute_rank_capture_region(1440, 1080, &cfg).unwrap();
        assert_eq!(x, 3);
        assert_eq!(y, 869);
        assert_eq!(size, 95);
        assert!(x + size as i64 <= 1440 && y + size as i64 <= 1080);
        assert_eq!(compute_rank_capture_region(100, 100, &cfg).unwrap().2, 16);

        // Negative X is preserved (no silent clamping to 0) and may extend past the left edge.
        let negative = StreamOverlayConfig {
            rank_capture_x: -0.05,
            rank_capture_y: 0.5,
            rank_capture_size: 0.25,
            ..cfg.clone()
        };
        let (x, y, size) = compute_rank_capture_region(800, 600, &negative).unwrap();
        assert_eq!(size, 150);
        assert_eq!(x, -40);
        assert_eq!(y, 300);
        assert!(x < 0 && x + size as i64 <= 800 && y + size as i64 <= 600);

        // Fully outside the client area returns None; positive edge overflow is allowed.
        let far_left = StreamOverlayConfig {
            rank_capture_x: -2.0,
            ..cfg.clone()
        };
        assert_eq!(compute_rank_capture_region(100, 100, &far_left), None);
        let right = StreamOverlayConfig {
            rank_capture_x: 0.40,
            rank_capture_y: 0.98,
            rank_capture_size: 0.25,
            ..cfg.clone()
        };
        let (x, y, size) = compute_rank_capture_region(200, 600, &right).unwrap();
        assert!(x > 0 && y > 0);
        assert!(x + size as i64 > 200 && y + size as i64 > 600);

        assert_eq!(compute_rank_capture_region(15, 100, &cfg), None);
        assert_eq!(compute_rank_capture_region(100, 15, &cfg), None);
        assert_eq!(compute_rank_capture_region(15, 15, &cfg), None);
        assert_eq!(compute_rank_capture_region(0, 0, &cfg), None);
        assert!(compute_rank_capture_region(16, 16, &cfg).is_some());
    }

    #[test]
    fn signed_rank_region_extraction_clamps_edges_and_ignores_out_of_bounds_for_brightness() {
        // 4x4 bright BGRA frame: RGBA (240, 100, 50, 255) -> BGR bytes [50, 100, 240, 255].
        let bright_frame: Vec<u8> = (0..16).flat_map(|_| [50u8, 100, 240, 255]).collect();
        // origin_x = -1: first output column must replicate source column 0.
        let left = extract_rank_region_from_bgra(&bright_frame, 4, 4, -1, 0, 4).unwrap();
        assert_eq!(left.len(), 4 * 4 * 3);
        for row in 0..4 {
            let base = row * 4 * 3;
            assert_eq!(&left[base..base + 3], &[240, 100, 50]);
        }
        // origin_x = 2: columns past the right edge replicate source column 3.
        let right = extract_rank_region_from_bgra(&bright_frame, 4, 4, 2, 0, 4).unwrap();
        for row in 0..4 {
            for col in 2..4 {
                let off = (row * 4 + col) * 3;
                assert_eq!(&right[off..off + 3], &[240, 100, 50]);
            }
        }
        // In-bounds dark pixels stay rejected even if out-of-bounds sampling fills edges.
        let mut dark = vec![0u8; 4 * 4 * 4];
        for pixel in dark.chunks_exact_mut(4) {
            pixel[3] = 255;
        }
        assert!(extract_rank_region_from_bgra(&dark, 4, 4, -2, -2, 4).is_none());
        // Tiny valid in-bounds area must not pass just because the rest was edge-filled.
        let mut edge_frame = vec![0u8; 100 * 100 * 4];
        for row in 0..4 {
            let idx = row * 100 * 4;
            edge_frame[idx] = 50;
            edge_frame[idx + 1] = 100;
            edge_frame[idx + 2] = 240;
            edge_frame[idx + 3] = 255;
        }
        assert!(extract_rank_region_from_bgra(&edge_frame, 100, 100, -99, 0, 4).is_none());
        assert!(extract_rank_region_from_bgra(&bright_frame, 4, 4, 0, 0, 0).is_none());
        assert!(extract_rank_region_from_bgra(&bright_frame[..10], 4, 4, 0, 0, 4).is_none());
    }

    #[test]
    fn extreme_capture_coordinates_never_overflow_or_panic() {
        let cfg = StreamOverlayConfig::default();
        // Extremely large window dimensions must not panic in debug builds.
        let huge = compute_rank_capture_region(usize::MAX, usize::MAX, &cfg);
        if let Some((x, y, size)) = huge {
            assert!(size >= 16);
            let _ = x.checked_add(size as i64);
            let _ = y.checked_add(size as i64);
        }
        // Extreme origins/sizes passed to extraction return None safely.
        let frame = vec![200u8; 4 * 4 * 4];
        assert!(extract_rank_region_from_bgra(
            &frame,
            4,
            4,
            i32::MAX as i64,
            i32::MAX as i64,
            4
        )
        .is_none());
        assert!(extract_rank_region_from_bgra(
            &frame,
            4,
            4,
            i64::MAX,
            i64::MAX,
            4
        )
        .is_none());
        assert!(extract_rank_region_from_bgra(&frame, 4, 4, 0, 0, usize::MAX).is_none());
        assert!(extract_rank_region_from_bgra(&frame, 4, 4, 0, 0, 2_000_000_000).is_none());
        assert!(extract_rank_region_from_bgra(
            &frame,
            usize::MAX,
            usize::MAX,
            0,
            0,
            4
        )
        .is_none());
        assert!(extract_rank_region_from_bgra(&frame, 4, 4, i64::MIN, i64::MIN, 4).is_none());
    }

    #[test]
    fn webview_permission_matrix_is_strict() {
        use PermissionKind::{Camera, Geolocation, Microphone, Notifications, ClipboardRead, DisplayCapture, Other};
        use PermissionResponse::{Allow, Deny};

        for url in [
            "http://tauri.localhost/index.html",
            "https://tauri.localhost/overlay.html",
            "tauri://localhost/overlay.html",
        ] {
            assert!(is_own_webview_origin(url, false), "expected own origin: {url}");
            assert!(is_own_webview_origin(url, true), "expected own origin in dev: {url}");
            assert_eq!(
                evaluate_webview_permission_with_dev(url, "overlay", Camera, true, true, false, false),
                Allow,
                "overlay camera allowed in prod: {url}"
            );
            assert_eq!(
                evaluate_webview_permission_with_dev(url, "overlay", Camera, true, true, false, true),
                Allow,
                "overlay camera allowed in dev: {url}"
            );
        }
        // Dev server origins: release builds must strictly reject them, debug builds allow them.
        for url in [
            "http://127.0.0.1:15173/",
            "http://127.0.0.1:15173/overlay.html?x=1",
            "http://localhost:15173/index.html",
        ] {
            assert!(!is_own_webview_origin(url, false), "prod must reject dev origin: {url}");
            assert!(is_own_webview_origin(url, true), "dev should accept dev origin: {url}");
            assert_eq!(
                evaluate_webview_permission_with_dev(url, "overlay", Camera, true, true, false, false),
                Deny,
                "prod overlay camera must deny dev origin: {url}"
            );
            assert_eq!(
                evaluate_webview_permission_with_dev(url, "main", Camera, true, true, true, false),
                Deny,
                "prod main camera probe must deny dev origin: {url}"
            );
            assert_eq!(
                evaluate_webview_permission_with_dev(url, "overlay", Camera, true, true, false, true),
                Allow,
                "dev overlay camera allowed: {url}"
            );
            assert_eq!(
                evaluate_webview_permission_with_dev(url, "main", Camera, false, false, true, true),
                Allow,
                "dev main camera probe allowed: {url}"
            );
        }
        for url in [
            "https://evil.example/",
            "http://127.0.0.1:15174/",
            "http://localhost:15173.evil.example/",
            "http://tauri.localhost.evil.example/",
            "https://tauri.localhost:444/",
            "http://user@tauri.localhost/",
            "file:///C:/Windows/win.ini",
            "javascript:alert(1)",
            "",
        ] {
            assert!(!is_own_webview_origin(url, false), "prod must reject origin: {url}");
            assert!(!is_own_webview_origin(url, true), "dev must reject origin: {url}");
            assert_eq!(
                evaluate_webview_permission(url, "main", Camera, true, true, true),
                Deny,
                "foreign origin camera probe must be denied: {url}"
            );
        }

        let prod = "http://tauri.localhost/overlay.html";
        assert_eq!(evaluate_webview_permission(prod, "overlay", Camera, true, true, false), Allow);
        assert_eq!(evaluate_webview_permission(prod, "overlay", Camera, true, false, true), Deny);
        assert_eq!(evaluate_webview_permission(prod, "overlay", Camera, false, true, true), Deny);
        assert_eq!(evaluate_webview_permission(prod, "main", Camera, true, true, false), Allow);
        assert_eq!(evaluate_webview_permission(prod, "main", Camera, false, false, true), Allow);
        assert_eq!(evaluate_webview_permission(prod, "main", Camera, false, false, false), Deny);
        assert_eq!(evaluate_webview_permission(prod, "main", Camera, true, false, false), Deny);
        assert_eq!(evaluate_webview_permission(prod, "other", Camera, true, true, true), Deny);

        // Every non-camera permission is denied even for an own-origin allowed window.
        for kind in [Microphone, Geolocation, Notifications, ClipboardRead, DisplayCapture, Other] {
            assert_eq!(evaluate_webview_permission(prod, "overlay", kind, true, true, true), Deny);
            assert_eq!(evaluate_webview_permission(prod, "main", kind, true, true, true), Deny);
        }
    }

    fn verify_png(
        png: &[u8],
        expected_width: u32,
        expected_height: u32,
        expected_color_type: u8,
        bpp: usize,
        expected_pixels: &[u8],
    ) {
        assert_eq!(&png[..8], &[137, 80, 78, 71, 13, 10, 26, 10]);
        let mut offset = 8usize;
        let mut ihdr: Option<(u32, u32, u8, u8)> = None;
        let mut idat = Vec::new();
        let mut saw_iend = false;
        while offset < png.len() {
            let len = u32::from_be_bytes(png[offset..offset + 4].try_into().unwrap()) as usize;
            let kind = &png[offset + 4..offset + 8];
            let payload = &png[offset + 8..offset + 8 + len];
            let stored_crc =
                u32::from_be_bytes(png[offset + 8 + len..offset + 12 + len].try_into().unwrap());
            let calc_crc = png_crc32(&png[offset + 4..offset + 8 + len]);
            assert_eq!(stored_crc, calc_crc);
            match kind {
                b"IHDR" => {
                    let w = u32::from_be_bytes(payload[0..4].try_into().unwrap());
                    let h = u32::from_be_bytes(payload[4..8].try_into().unwrap());
                    ihdr = Some((w, h, payload[8], payload[9]));
                    assert_eq!((payload[10], payload[11], payload[12]), (0, 0, 0));
                }
                b"IDAT" => idat.extend_from_slice(payload),
                b"IEND" => saw_iend = true,
                _ => {}
            }
            offset += 12 + len;
        }
        assert!(saw_iend);
        assert_eq!(ihdr, Some((expected_width, expected_height, 8, expected_color_type)));
        assert_eq!((idat[0], idat[1]), (0x78, 0x01));
        let adler_expected = u32::from_be_bytes(idat[idat.len() - 4..].try_into().unwrap());
        let deflate = &idat[2..idat.len() - 4];
        let mut raw = Vec::new();
        let mut pos = 0usize;
        loop {
            assert_eq!(deflate[pos] & 0b110, 0);
            let is_final = deflate[pos] & 1 != 0;
            let len = u16::from_le_bytes(deflate[pos + 1..pos + 3].try_into().unwrap()) as usize;
            let nlen = u16::from_le_bytes(deflate[pos + 3..pos + 5].try_into().unwrap());
            assert_eq!(nlen, !(len as u16));
            let start = pos + 5;
            raw.extend_from_slice(&deflate[start..start + len]);
            pos = start + len;
            if is_final {
                break;
            }
        }
        assert_eq!(pos, deflate.len());
        assert_eq!(zlib_adler32(&raw), adler_expected);
        let row_bytes = expected_width as usize * bpp;
        assert_eq!(raw.len(), (row_bytes + 1) * expected_height as usize);
        let mut reconstructed = Vec::with_capacity(expected_pixels.len());
        for row in 0..expected_height as usize {
            let start = row * (row_bytes + 1);
            assert_eq!(raw[start], 0);
            reconstructed.extend_from_slice(&raw[start + 1..start + 1 + row_bytes]);
        }
        assert_eq!(reconstructed, expected_pixels);
    }

    #[test]
    fn media_validation_rejects_bad_extension_size_magic_and_accepts_whitelist() {
        use std::io::Write;
        let base = std::env::temp_dir().join(format!(
            "hearthlens-media-test-{}-{}",
            std::process::id(),
            now_millis()
        ));
        std::fs::create_dir_all(&base).unwrap();
        let write_file = |path: &std::path::Path, bytes: &[u8]| {
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent).unwrap();
            }
            let mut file = std::fs::File::create(path).unwrap();
            file.write_all(bytes).unwrap();
        };
        // Valid magic headers for image/video extensions.
        let png = base.join("ok.png");
        write_file(&png, &[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 1, 2]);
        assert_eq!(validate_stream_media_file("image", &png).unwrap(), "png");
        let jpg = base.join("ok.JPG");
        write_file(&jpg, &[0xFF, 0xD8, 0xFF, 0xE0, 0, 0, 0, 0]);
        assert_eq!(validate_stream_media_file("image", &jpg).unwrap(), "jpg");
        let jpeg = base.join("ok.jpeg");
        write_file(&jpeg, &[0xFF, 0xD8, 0xFF, 0xE1, 0, 0, 0, 0]);
        assert_eq!(validate_stream_media_file("image", &jpeg).unwrap(), "jpeg");
        let gif = base.join("ok.gif");
        write_file(&gif, b"GIF89a\0\0");
        assert_eq!(validate_stream_media_file("image", &gif).unwrap(), "gif");
        let webp = base.join("ok.webp");
        write_file(&webp, b"RIFF\0\0\0\0WEBPxx");
        assert_eq!(validate_stream_media_file("image", &webp).unwrap(), "webp");
        let mp4 = base.join("ok.mp4");
        write_file(&mp4, &[0, 0, 0, 20, b'f', b't', b'y', b'p', 0, 0, 0, 0]);
        assert_eq!(validate_stream_media_file("video", &mp4).unwrap(), "mp4");
        let webm = base.join("ok.webm");
        write_file(&webm, &[0x1A, 0x45, 0xDF, 0xA3, 0x9F, 0x42]);
        assert_eq!(validate_stream_media_file("video", &webm).unwrap(), "webm");

        // Wrong magic, mismatched kind, wrong extension and directory are rejected.
        let bad_magic = base.join("badmagic.png");
        write_file(&bad_magic, &[0, 1, 2, 3, 4, 5, 6, 7]);
        assert!(validate_stream_media_file("image", &bad_magic).is_err());
        assert!(validate_stream_media_file("video", &png).is_err());
        assert!(validate_stream_media_file("image", &mp4).is_err());
        let bmp = base.join("bad.bmp");
        write_file(&bmp, b"BM\0\0\0\0");
        assert!(validate_stream_media_file("image", &bmp).is_err());
        assert!(validate_stream_media_file("image", &base).is_err());
        assert!(validate_stream_media_file("image", std::path::Path::new("")).is_err());
        assert!(validate_stream_media_file("audio", &png).is_err());

        // Strict size limits (sparse files, no large writes).
        let big_image = base.join("big.png");
        std::fs::File::create(&big_image).unwrap().set_len(20 * 1024 * 1024 + 1).unwrap();
        let err = validate_stream_media_file("image", &big_image).unwrap_err();
        assert!(err.contains("20 MiB"));
        let big_video = base.join("big.mp4");
        std::fs::File::create(&big_video).unwrap().set_len(150 * 1024 * 1024 + 1).unwrap();
        let err = validate_stream_media_file("video", &big_video).unwrap_err();
        assert!(err.contains("150 MiB"));

        // Imports live only in cache/stream_overlay_media/media-<ts>-<hex>.<ext>.
        let cache_root = base.join("cache");
        let managed_dir = managed_media_dir(&cache_root);
        std::fs::create_dir_all(&managed_dir).unwrap();
        let root_notes = cache_root.join("stream-media-notes.txt");
        write_file(&root_notes, b"notes");
        let root_original = cache_root.join("stream-media-original.png");
        write_file(&root_original, std::fs::read(&png).unwrap().as_slice());
        let managed_other = managed_dir.join("notes.txt");
        write_file(&managed_other, b"keep");
        let hex32 = "0123456789abcdef0123456789abcdef";
        let old_managed = managed_dir.join(format!("media-111-{hex32}.png"));
        write_file(&old_managed, std::fs::read(&png).unwrap().as_slice());

        let cached = import_stream_media_to_cache(&cache_root, "image", &root_original).unwrap();
        let cached_path = std::path::PathBuf::from(&cached);
        assert!(cached_path.exists());
        let name = cached_path.file_name().unwrap().to_string_lossy().to_string();
        assert!(is_managed_media_filename(&name), "name={name}");
        assert!(name.starts_with("media-") && name.ends_with(".png"));
        assert_eq!(cached_path.parent().unwrap(), managed_dir.as_path());
        // Import must NOT pre-delete old copies or unrelated cache files.
        assert!(old_managed.exists());
        assert!(root_notes.exists());
        assert!(root_original.exists());
        assert!(managed_other.exists());
        assert_eq!(std::fs::read(&cached_path).unwrap(), std::fs::read(&png).unwrap());

        // Second import succeeds without deleting the first; a failed third import keeps both.
        let cached2 = import_stream_media_to_cache(&cache_root, "image", &png).unwrap();
        let cached2_path = std::path::PathBuf::from(&cached2);
        assert_ne!(cached_path, cached2_path);
        assert!(cached_path.exists() && cached2_path.exists());
        assert!(import_stream_media_to_cache(&cache_root, "image", &bad_magic).is_err());
        assert!(cached_path.exists() && cached2_path.exists());

        // Strict managed path validation rejects external paths, traversal and type mismatch.
        assert_eq!(
            validate_managed_media_path(&cache_root, "image", &cached),
            Some(managed_display_path(&cached_path))
        );
        assert_eq!(
            validate_managed_media_path(&cache_root, "video", &cached),
            None,
            "png must not be accepted for video mode"
        );
        let replays = cache_root.join("replays");
        let private_mp4 = replays.join("private.mp4");
        write_file(&private_mp4, &std::fs::read(&mp4).unwrap());
        assert_eq!(
            validate_managed_media_path(
                &cache_root,
                "video",
                private_mp4.to_string_lossy().as_ref()
            ),
            None,
            "replays/private.mp4 must be rejected"
        );
        let non_managed_in_dir = managed_dir.join("replays-private.mp4");
        write_file(&non_managed_in_dir, &std::fs::read(&mp4).unwrap());
        assert_eq!(
            validate_managed_media_path(
                &cache_root,
                "video",
                non_managed_in_dir.to_string_lossy().as_ref()
            ),
            None
        );
        let direct_in_cache = cache_root.join(format!("media-123-{hex32}.mp4"));
        write_file(&direct_in_cache, &std::fs::read(&mp4).unwrap());
        assert_eq!(
            validate_managed_media_path(
                &cache_root,
                "video",
                direct_in_cache.to_string_lossy().as_ref()
            ),
            None,
            "cache root file is not in stream_overlay_media subdir"
        );
        let managed_bad_magic = managed_dir.join(format!("media-222-{hex32}.png"));
        write_file(&managed_bad_magic, &[0, 1, 2, 3, 4, 5, 6, 7]);
        assert_eq!(
            validate_managed_media_path(
                &cache_root,
                "image",
                managed_bad_magic.to_string_lossy().as_ref()
            ),
            None
        );
        let traversal = format!(
            "{}\\..\\..\\replays\\private.mp4",
            managed_dir.to_string_lossy()
        );
        assert_eq!(validate_managed_media_path(&cache_root, "video", &traversal), None);

        // Config sanitization clears unmanaged or mode-mismatched paths.
        let mut cfg_image = StreamOverlayConfig {
            media_mode: "image".into(),
            media_file_path: cached.clone(),
            ..StreamOverlayConfig::default()
        };
        sanitize_stream_overlay_media_path(&mut cfg_image, &cache_root);
        assert_eq!(cfg_image.media_file_path, managed_display_path(&cached_path));
        cfg_image.media_mode = "video".into();
        sanitize_stream_overlay_media_path(&mut cfg_image, &cache_root);
        assert_eq!(cfg_image.media_file_path, "", "png must clear when switching to video");
        let mut cfg_external = StreamOverlayConfig {
            media_mode: "video".into(),
            media_file_path: private_mp4.to_string_lossy().to_string(),
            ..StreamOverlayConfig::default()
        };
        sanitize_stream_overlay_media_path(&mut cfg_external, &cache_root);
        assert_eq!(cfg_external.media_file_path, "", "external replay paths must be cleared");

        // Strict 32 lowercase hex ID length: only 32 is accepted; 1/31/33/64 remain untouched
        // by both precise replacement cleanup and clear_stream_media_file.
        let invalid_length_names = [
            "media-301-a.png".to_string(),
            format!("media-302-{}.png", "a".repeat(31)),
            format!("media-303-{}.png", "a".repeat(33)),
            format!("media-304-{}.png", "a".repeat(64)),
            format!("media-305-{}.png", "A".repeat(32)),
        ];
        for name in &invalid_length_names {
            assert!(!is_managed_media_filename(name), "must reject {name}");
        }
        assert!(is_managed_media_filename(&format!("media-306-{hex32}.png")));
        let mut invalid_paths = Vec::new();
        for name in &invalid_length_names {
            let path = managed_dir.join(name);
            write_file(&path, std::fs::read(&png).unwrap().as_slice());
            assert_eq!(
                validate_managed_media_path(&cache_root, "image", path.to_string_lossy().as_ref()),
                None,
                "invalid-id filename must fail validation: {name}"
            );
            invalid_paths.push(path);
        }

        // Precise replacement cleanup only removes the replaced previous managed file.
        cleanup_replaced_managed_media(&cache_root, &cached2, &cached2).unwrap();
        assert!(cached_path.exists() && cached2_path.exists());
        cleanup_replaced_managed_media(&cache_root, &cached_path.to_string_lossy(), &cached2).unwrap();
        assert!(!cached_path.exists());
        assert!(old_managed.exists(), "old pre-existing managed files are not scanned");
        assert!(cached2_path.exists());
        assert!(root_notes.exists());
        assert!(root_original.exists());
        assert!(managed_other.exists());
        assert!(private_mp4.exists());
        for path in &invalid_paths {
            assert!(path.exists(), "invalid-length managed names must survive commit cleanup");
        }

        // Clear deletes only strict managed files; cache root, non-managed and bad-length names stay.
        clear_stream_media_cache(&cache_root).unwrap();
        assert!(!cached2_path.exists());
        assert!(!old_managed.exists());
        assert!(root_notes.exists());
        assert!(root_original.exists());
        assert!(managed_other.exists());
        assert!(private_mp4.exists());
        for path in &invalid_paths {
            assert!(path.exists(), "invalid-length managed names must survive clear");
        }
        clear_stream_media_cache(&cache_root).unwrap();
        clear_stream_media_cache(&base.join("missing-cache")).unwrap();

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn managed_media_replacement_cleanup_only_removes_committed_previous_file() {
        use std::io::Write;
        let base = std::env::temp_dir().join(format!(
            "hearthlens-media-replace-{}-{}",
            std::process::id(),
            now_millis()
        ));
        std::fs::create_dir_all(&base).unwrap();
        let source_a = base.join("source-a.png");
        let source_b = base.join("source-b.png");
        let png_bytes = [0x89u8, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0];
        std::fs::File::create(&source_a).unwrap().write_all(&png_bytes).unwrap();
        std::fs::File::create(&source_b).unwrap().write_all(&png_bytes).unwrap();
        let cache_root = base.join("cache");

        // Current config references A; user imports B before committing it.
        let path_a = import_stream_media_to_cache(&cache_root, "image", &source_a).unwrap();
        let path_b = import_stream_media_to_cache(&cache_root, "image", &source_b).unwrap();
        assert!(std::path::Path::new(&path_a).exists());
        assert!(std::path::Path::new(&path_b).exists());

        // Unrelated settings save (e.g. layout drag) keeps referencing A: B must survive.
        cleanup_replaced_managed_media(&cache_root, &path_a, &path_a).unwrap();
        assert!(std::path::Path::new(&path_a).exists());
        assert!(std::path::Path::new(&path_b).exists());
        assert_eq!(
            validate_managed_media_path(&cache_root, "image", &path_b),
            Some(managed_display_path(std::path::Path::new(&path_b)))
        );

        // Committing switch A -> B deletes only old A, keeping B valid.
        cleanup_replaced_managed_media(&cache_root, &path_a, &path_b).unwrap();
        assert!(!std::path::Path::new(&path_a).exists());
        assert!(std::path::Path::new(&path_b).exists());
        assert_eq!(
            validate_managed_media_path(&cache_root, "image", &path_b),
            Some(managed_display_path(std::path::Path::new(&path_b)))
        );

        // Switching to empty clears only B.
        cleanup_replaced_managed_media(&cache_root, &path_b, "").unwrap();
        assert!(!std::path::Path::new(&path_b).exists());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn media_mode_other_than_camera_strictly_denies_camera_permission() {
        use PermissionKind::Camera;
        use PermissionResponse::{Allow, Deny};
        let prod = "http://tauri.localhost/overlay.html";
        for mode in ["off", "video", "image"] {
            let cfg = normalize_stream_overlay_config(StreamOverlayConfig {
                media_mode: mode.into(),
                camera_enabled: true,
                ..StreamOverlayConfig::default()
            });
            assert_eq!(cfg.media_mode, mode);
            assert!(!cfg.camera_enabled);
            assert_eq!(
                evaluate_webview_permission_with_dev(
                    prod,
                    "overlay",
                    Camera,
                    true,
                    cfg.camera_enabled,
                    false,
                    false,
                ),
                Deny,
                "mode {mode} must deny camera"
            );
        }
        let camera = normalize_stream_overlay_config(StreamOverlayConfig {
            media_mode: "camera".into(),
            camera_enabled: false,
            ..StreamOverlayConfig::default()
        });
        assert!(camera.camera_enabled);
        assert_eq!(
            evaluate_webview_permission_with_dev(
                prod,
                "overlay",
                Camera,
                true,
                camera.camera_enabled,
                false,
                false,
            ),
            Allow
        );
    }

}

