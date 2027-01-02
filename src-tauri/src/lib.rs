pub mod app_log;
mod background;
pub mod bnet_account;
pub mod card_art;
pub mod card_browser;
pub mod card_db;
mod commands;
pub mod counters;
mod data_migration;
pub mod deck_builder;
pub mod deck_code;
mod deck_support;
pub mod discover_pool;
pub mod external_url;
pub mod game_state;
pub mod game_updates;
pub mod hearthpilot;
pub mod hotkey;
pub mod log_config;
pub mod log_watcher;
pub mod meta_browser;
pub mod models;
mod overlay_profiles;
pub mod overlay_win32;
pub mod parser;
mod pending;
pub mod platform;
pub mod recorder;
mod recording_files;
mod recording_session;
pub mod related_cards;
mod replay;
pub mod secret_engine;
pub mod storage;
pub mod stream_overlay;
pub mod updater;
mod win_icon;

use crate::background::spawn_background_tasks;
use crate::card_db::CardDb;
use crate::commands::settings::apply_main_window_theme;
use crate::game_state::GameState;
use crate::game_updates::GameSummary;
use crate::hearthpilot::HearthPilotManager;
use crate::models::{AppSettings, Deck, MetaDecksSnapshot};
use crate::pending::{flush_pending_matches, PendingQueue};
use crate::recorder::{FpsMonitorManager, RecorderManager};
use crate::recording_session::finalize_active_recording_sync;
use crate::replay::serve_recording_protocol;
use crate::storage::Storage;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager, RunEvent};

pub struct AppState {
    pub storage: Arc<Mutex<Storage>>,
    pub card_db: Arc<tokio::sync::RwLock<CardDb>>,
    pub game_state: Arc<Mutex<GameState>>,
    published_summary: Mutex<GameSummary>,
    pub settings: Arc<Mutex<AppSettings>>,
    pub recorder: Arc<Mutex<RecorderManager>>,
    pub fps_monitor: Arc<Mutex<FpsMonitorManager>>,
    pub pending_stop_match: Arc<Mutex<Option<(Option<String>, Instant)>>>,
    pub(crate) pending: Mutex<PendingQueue>,
    pub last_meta_copied_code: Arc<Mutex<Option<(String, Instant)>>>,
    pub meta_decks: Arc<Mutex<MetaDecksSnapshot>>,
    pub hearthpilot: Arc<Mutex<HearthPilotManager>>,
    pub stream_overlay: Arc<crate::stream_overlay::StreamOverlayManager>,
    pub updater: Arc<updater::UpdaterManager>,
    /// Non-persisted runtime state: overlay temporarily hidden by global hotkey.
    pub overlay_temp_hidden: AtomicBool,
    /// Whether the overlay was visible right before the hotkey hid it.
    pub overlay_temp_hidden_prev_visible: AtomicBool,
    /// Only an actual drag suppresses polling. Hovering still needs exit events.
    pub overlay_dragging: AtomicBool,
}

impl AppState {
    fn try_track(&self, app: &AppHandle, db: &CardDb, id: Option<&str>) -> Result<bool, String> {
        let updated = {
            // Keep the match check and the mutation atomic with respect to CREATE_GAME.
            let mut settings = self.settings.lock().unwrap();
            let mut gs = self.game_state.lock().unwrap();
            let storage = self.storage.lock().unwrap();
            if !game_updates::switch_tracking(&mut gs, &mut settings, &storage, id)? {
                return Ok(false);
            }
            settings.clone()
        };
        let _ = app.emit("overlay-settings-updated", &updated);
        self.publish_game(app, db);
        Ok(true)
    }

    // Serialize snapshot creation and delivery across commands, log polling and
    // card DB refreshes. Never hold the game-state mutex across IPC.
    fn publish_game(&self, app: &AppHandle, db: &CardDb) {
        let mut last = self.published_summary.lock().unwrap();
        let snap = self.game_state.lock().unwrap().snapshot(db);
        let _ = app.emit_to("overlay", "game-state-updated", &snap);
        let publish_result = last.publish_change(&snap, |summary| {
            app.emit_to("main", "game-summary-updated", summary)
        });
        drop(last);
        if self.stream_overlay.is_enabled() {
            self.stream_overlay.sync_game(&snap);
        }
        if publish_result.is_err() {
            app_log::warn(
                "game_state",
                "Game summary delivery failed. Will retry on next update.",
            );
        }
    }
}

/// Seed the stream overlay with the current live game/deck snapshot after it has
/// been enabled at runtime or restored on startup. Callers must already have
/// released settings/storage locks; the card_db read guard and game_state mutex
/// are dropped before syncing into stream_overlay.
pub(crate) async fn seed_stream_overlay_snapshot(state: &AppState) {
    if !state.stream_overlay.is_enabled() {
        return;
    }
    let db = state.card_db.read().await;
    let snap = {
        let gs = state.game_state.lock().unwrap();
        gs.snapshot(&db)
    };
    drop(db);
    state.stream_overlay.sync_game(&snap);
}

pub(crate) fn set_overlay_temp_hidden(app: &AppHandle, state: &AppState, hidden: bool) -> bool {
    let was_hidden = state.overlay_temp_hidden.swap(hidden, Ordering::SeqCst);
    if hidden {
        if !was_hidden {
            if let Some(overlay) = app.get_webview_window("overlay") {
                state.overlay_temp_hidden_prev_visible.store(
                    overlay_win32::overlay_visible(&overlay),
                    Ordering::SeqCst,
                );
            }
        }
        // Safety invariant: never leave an unlocked transparent overlay intercepting
        // clicks while the user believes all overlays are hidden.
        let unlocked = !state.settings.lock().unwrap().overlay_locked;
        if unlocked {
            let updated = {
                let mut guard = state.settings.lock().unwrap();
                let mut next = guard.clone();
                next.overlay_locked = true;
                match state
                    .storage
                    .lock()
                    .unwrap()
                    .commit_settings(&mut guard, next)
                {
                    Ok(saved) => saved,
                    Err(_) => {
                        guard.overlay_locked = true;
                        guard.revision = guard.revision.saturating_add(1);
                        guard.clone()
                    }
                }
            };
            let _ = app.emit("overlay-settings-updated", &updated);
        }
        if let Some(overlay) = app.get_webview_window("overlay") {
            let _ = overlay_win32::set_overlay_passthrough(&overlay, true);
            let _ = overlay_win32::hide_overlay(&overlay);
        }
        let _ = app.emit("overlay-visibility-changed", false);
        let _ = app.emit("overlay-temp-hidden-changed", true);
    } else {
        let prev_visible = state
            .overlay_temp_hidden_prev_visible
            .swap(false, Ordering::SeqCst);
        let auto_follow = state.settings.lock().unwrap().auto_follow_hearthstone;
        if let Some(overlay) = app.get_webview_window("overlay") {
            let _ = overlay_win32::set_overlay_passthrough(&overlay, true);
            if !auto_follow
                && prev_visible
                && overlay_win32::find_hearthstone_hwnd_and_pid().is_some()
            {
                let _ = overlay_win32::show_overlay(&overlay, true);
                let _ = app.emit("overlay-visibility-changed", true);
            }
        }
        let _ = app.emit("overlay-temp-hidden-changed", false);
    }
    hidden
}

pub(crate) fn ensure_overlay_unlock_allowed(temp_hidden: bool) -> Result<(), String> {
    if temp_hidden {
        Err("浮窗已临时隐藏，请先恢复显示后再解锁布局".into())
    } else {
        Ok(())
    }
}

pub(crate) fn toggle_overlay_temp_hidden_from_hotkey(app: &AppHandle) {
    let state = app.state::<AppState>();
    let current = state.overlay_temp_hidden.load(Ordering::SeqCst);
    set_overlay_temp_hidden(
        app,
        state.inner(),
        crate::hotkey::toggled_overlay_temp_hidden(current),
    );
}

pub(crate) fn apply_overlay_hotkey(app: &AppHandle, settings: &AppSettings) -> Result<(), String> {
    let spec = if settings.overlay_toggle_hotkey_enabled {
        let raw = settings.overlay_toggle_hotkey.trim();
        if raw.is_empty() {
            None
        } else {
            Some(crate::hotkey::parse_hotkey(raw)?)
        }
    } else {
        None
    };
    let app_handle = app.clone();
    let callback: crate::hotkey::HotkeyCallback = Arc::new(move || {
        toggle_overlay_temp_hidden_from_hotkey(&app_handle);
    });
    crate::hotkey::apply(spec, callback)
}

pub(crate) fn app_data_root(app: &AppHandle) -> PathBuf {
    app.path().app_local_data_dir().unwrap_or_else(|_| {
        dirs::data_local_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .join(data_migration::NEW_APP_DATA_DIR)
    })
}

fn default_app_data_root() -> PathBuf {
    dirs::data_local_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(data_migration::NEW_APP_DATA_DIR)
}

fn legacy_app_data_root() -> PathBuf {
    dirs::data_local_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(data_migration::LEGACY_APP_DATA_DIR)
}

fn startup_error(message: &str) {
    app_log::error("storage", message);
    #[cfg(windows)]
    {
        use windows::core::{w, PCWSTR};
        use windows::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK};
        let wide: Vec<u16> = message.encode_utf16().chain(Some(0)).collect();
        // SAFETY: the nul-terminated buffer outlives this synchronous dialog.
        unsafe {
            MessageBoxW(
                None,
                PCWSTR(wide.as_ptr()),
                w!("HearthLens"),
                MB_OK | MB_ICONERROR,
            );
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Enforce single-instance: if HearthLens is already running, focus its main window and exit immediately
    // BEFORE initializing WebView2 or SQLite so concurrent instances never conflict.
    let Some(_single_instance_guard) = overlay_win32::acquire_single_instance() else {
        return;
    };

    // Initialize logger, SQLite, settings and AppState BEFORE `tauri::Builder::default().manage(state)`
    // so WebView2 windows created from tauri.conf.json can NEVER race ahead of `.manage(state)`!
    let root = default_app_data_root();
    let log_path = app_log::init(&root.join("logs"));
    app_log::install_panic_hook();
    app_log::info(
        "startup",
        format!(
            "HearthLens v{} starting (data_root={:?}, log={:?})",
            env!("CARGO_PKG_VERSION"),
            root,
            log_path
        ),
    );
    let legacy_root = legacy_app_data_root();
    if let Err(error) = data_migration::migrate_legacy_data(&root, &legacy_root) {
        startup_error(&format!(
            "无法迁移旧版 HSBuddy 数据，HearthLens 将退出。\n{error}\n\n旧目录与旧数据库均保持原样未修改，请检查磁盘空间与文件访问权限后重试。"
        ));
        return;
    }
    let db_path = root.join("hearthlens.db");
    let cache_dir = root.join("cache");

    let storage = match Storage::open(&db_path) {
        Ok(storage) => storage,
        Err(error) => {
            startup_error(&format!("无法打开本地数据库，HearthLens 将退出。\n{error}\n\n请保留原数据库，检查应用版本和文件访问权限后重试。"));
            return;
        }
    };
    let mut settings = storage.load_settings();
    crate::stream_overlay::sanitize_stream_overlay_media_path(
        &mut settings.stream_overlay,
        &root.join("cache"),
    );
    // Always start in safe click-through locked mode so overlay never blocks desktop on startup
    settings.overlay_locked = true;
    let card_db = CardDb::new(cache_dir, &settings.locale);

    // C10: Seed demo Mage deck ONLY ONCE on genuine first launch; never resurrect it
    // if the user cleared their library, and never auto-bind it as the active tracked deck.
    if !settings.starter_deck_seeded {
        let is_empty = storage.list_decks().map(|d| d.is_empty()).unwrap_or(false);
        if is_empty && !settings.recording_prompted {
            let sample_deck = crate::deck_code::DecodedDeck {
                format: 2,
                heroes: vec![637],
                cards: vec![
                    models::DeckCardEntry {
                        dbf_id: 405,
                        count: 2,
                        sideboard_owner: None,
                    },
                    models::DeckCardEntry {
                        dbf_id: 69603,
                        count: 2,
                        sideboard_owner: None,
                    },
                    models::DeckCardEntry {
                        dbf_id: 662,
                        count: 2,
                        sideboard_owner: None,
                    },
                    models::DeckCardEntry {
                        dbf_id: 69620,
                        count: 1,
                        sideboard_owner: None,
                    },
                    models::DeckCardEntry {
                        dbf_id: 555,
                        count: 2,
                        sideboard_owner: None,
                    },
                    models::DeckCardEntry {
                        dbf_id: 69607,
                        count: 2,
                        sideboard_owner: None,
                    },
                    models::DeckCardEntry {
                        dbf_id: 315,
                        count: 2,
                        sideboard_owner: None,
                    },
                    models::DeckCardEntry {
                        dbf_id: 77,
                        count: 2,
                        sideboard_owner: None,
                    },
                    models::DeckCardEntry {
                        dbf_id: 1004,
                        count: 1,
                        sideboard_owner: None,
                    },
                ],
            };
            let code = crate::deck_code::encode_deck_string(&sample_deck);
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);
            let _ = storage.upsert_deck(&Deck {
                id: "demo-tempo-mage".to_string(),
                name: "示例：标准节奏法".to_string(),
                hero_class: "MAGE".to_string(),
                format: 2,
                deck_code: code,
                cards: sample_deck.cards,
                created_at: now,
                updated_at: now,
                hsguru_deck_id: None,
                hsguru_archetype: None,
            });
        }
        settings.starter_deck_seeded = true;
        let _ = storage.save_settings(&settings);
    }

    let mut gs = GameState::default();
    // C10: Restore ONLY an explicitly selected persisted deck (never silently bind an arbitrary/demo deck)
    let initial_deck = settings
        .active_deck_id
        .as_deref()
        .and_then(|id| storage.get_deck(id).ok().flatten());
    if let Some(deck) = initial_deck {
        settings.active_deck_id = Some(deck.id.clone());
        gs.set_active_deck(Some(deck));
    } else if settings.active_deck_id.is_some() {
        settings.active_deck_id = None;
        let _ = storage.save_settings(&settings);
    }

    let pending = match PendingQueue::open(root.join("pending_persist_queue.json")) {
        Ok(queue) => queue,
        Err(_) => {
            startup_error("无法读取待写入队列。请保留原文件，检查应用数据目录的访问权限后重试。");
            return;
        }
    };

    let startup_theme_mode = settings.theme_mode.clone();
    let stream_overlay_config = settings.stream_overlay.clone();
    let storage = Arc::new(Mutex::new(storage));
    let state = AppState {
        storage: storage.clone(),
        card_db: Arc::new(tokio::sync::RwLock::new(card_db)),
        published_summary: Mutex::new(gs.summary()),
        game_state: Arc::new(Mutex::new(gs)),
        settings: Arc::new(Mutex::new(settings)),
        recorder: Arc::new(Mutex::new(RecorderManager::default())),
        fps_monitor: Arc::new(Mutex::new(FpsMonitorManager::default())),
        pending_stop_match: Arc::new(Mutex::new(None)),
        pending: Mutex::new(pending),
        last_meta_copied_code: Arc::new(Mutex::new(None)),
        meta_decks: Arc::new(Mutex::new(MetaDecksSnapshot::default())),
        hearthpilot: Arc::new(Mutex::new(HearthPilotManager::default())),
        stream_overlay: Arc::new(crate::stream_overlay::StreamOverlayManager::new(
            stream_overlay_config,
            storage,
        )),
        updater: Arc::new(updater::UpdaterManager::new(root.join("updates"))),
        overlay_temp_hidden: AtomicBool::new(false),
        overlay_temp_hidden_prev_visible: AtomicBool::new(false),
        overlay_dragging: AtomicBool::new(false),
    };
    state
        .stream_overlay
        .set_media_cache_root(root.join("cache"));
    // Immediately flush any persisted pending writes from a previous crashed/locked exit
    flush_pending_matches(&state, None);

    let app = tauri::Builder::default()
        .manage(state)
        .on_permission_request(|webview, kind| {
            let app_handle = webview.app_handle();
            let state = app_handle.state::<AppState>();
            let (stream_overlay_enabled, camera_enabled) = {
                let settings = state.settings.lock().unwrap();
                (
                    settings.stream_overlay_enabled,
                    settings.stream_overlay.camera_enabled
                        && settings.stream_overlay.media_mode == "camera",
                )
            };
            let probe_allowed = state.stream_overlay.is_camera_probe_allowed();
            let url = webview.url().map(|u| u.to_string()).unwrap_or_default();
            crate::stream_overlay::evaluate_webview_permission_with_dev(
                &url,
                webview.label(),
                kind,
                stream_overlay_enabled,
                camera_enabled,
                probe_allowed,
                cfg!(debug_assertions),
            )
        })
        .register_asynchronous_uri_scheme_protocol("hsreplay", |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            tauri::async_runtime::spawn_blocking(move || {
                responder.respond(serve_recording_protocol(&app, request));
            });
        })
        .register_asynchronous_uri_scheme_protocol("hsart", |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            tauri::async_runtime::spawn(async move {
                let cache_dir = {
                    let state = app.state::<AppState>();
                    let db = state.card_db.read().await;
                    db.cache_dir().to_path_buf()
                };
                let response = crate::card_art::handle_protocol_request(request, &cache_dir).await;
                responder.respond(response);
            });
        })
        .on_window_event(|window, event| {
            if window.label() == "main" {
                match event {
                    tauri::WindowEvent::ScaleFactorChanged { scale_factor, .. } => {
                        #[cfg(windows)]
                        if let Ok(hwnd) = window.hwnd() {
                            win_icon::apply_main_window_icon(hwnd.0 as isize, Some(*scale_factor));
                        }
                        #[cfg(not(windows))]
                        let _ = scale_factor;
                    }
                    tauri::WindowEvent::CloseRequested { .. } => {
                        let app = window.app_handle();
                        if let Ok(mut hp) = app.state::<AppState>().hearthpilot.lock() {
                            hp.stop(None);
                        }
                        app.state::<AppState>().stream_overlay.shutdown();
                        crate::hotkey::shutdown();
                        // Release the macOS activity token synchronously; exit
                        // must not depend on queued main-thread work.
                        overlay_win32::cleanup_overlay();
                        if let Some(overlay) = app.get_webview_window("overlay") {
                            let _ = overlay.destroy();
                        }
                        app.exit(0);
                    }
                    _ => {}
                }
            }
        })
        .setup(move |app| {
            // macOS Carbon hotkey operations must run on the main thread; register
            // the dispatcher before any hotkey apply/shutdown call.
            crate::hotkey::register_main_dispatcher(app.handle().clone());
            apply_main_window_theme(app.handle(), &startup_theme_mode);
            // macOS: full-screen Space overlay level/collection behavior (no-op on Windows).
            if let Some(overlay) = app.get_webview_window("overlay") {
                overlay_win32::configure_overlay_window(&overlay);
            }
            if let Some(main_win) = app.get_webview_window("main") {
                let _ = main_win.show();
                let _ = main_win.unminimize();
                let _ = main_win.set_focus();
                #[cfg(windows)]
                if let Ok(hwnd) = main_win.hwnd() {
                    win_icon::apply_main_window_icon(hwnd.0 as isize, None);
                }
            }

            spawn_background_tasks(app.handle().clone());
            let state = app.state::<AppState>();
            state.stream_overlay.attach_app(app.handle().clone());
            let (enabled, config) = {
                let settings = state.settings.lock().unwrap();
                (
                    settings.stream_overlay_enabled,
                    settings.stream_overlay.clone(),
                )
            };
            state.stream_overlay.apply_settings(enabled, &config);
            if enabled && state.stream_overlay.is_enabled() {
                tauri::async_runtime::block_on(seed_stream_overlay_snapshot(&state));
            }
            let hotkey_settings = state.settings.lock().unwrap().clone();
            if let Err(error) = apply_overlay_hotkey(app.handle(), &hotkey_settings) {
                app_log::warn("hotkey", &error);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::decks::decode_deck_preview,
            commands::decks::import_deck,
            commands::decks::list_decks,
            commands::decks::resolve_deck_cards,
            commands::decks::resolve_deck_detail,
            commands::decks::get_deck_builder_meta,
            commands::decks::encode_built_deck,
            commands::decks::save_built_deck,
            commands::decks::delete_deck,
            commands::decks::set_active_deck,
            commands::game::get_game_state,
            commands::game::get_game_summary,
            commands::matches::get_pending_warning,
            commands::matches::list_matches,
            commands::matches::query_matches,
            commands::matches::list_recordings_with_match,
            commands::matches::delete_match,
            commands::matches::get_match_stats,
            commands::matches::get_daily_report,
            commands::settings::get_settings,
            commands::settings::patch_settings,
            commands::settings::list_counter_definitions,
            commands::settings::manage_overlay_profile,
            commands::settings::save_settings,
            commands::overlay::get_overlay_visible,
            commands::overlay::set_overlay_visible,
            commands::overlay::get_overlay_temp_hidden,
            commands::overlay::set_overlay_temp_hidden,
            commands::overlay::get_overlay_hotkey_status,
            commands::overlay::is_hearthstone_running,
            commands::overlay::set_overlay_locked,
            commands::overlay::set_overlay_interactive,
            commands::overlay::set_overlay_dragging,
            commands::overlay::open_main_tab,
            commands::cards::copy_to_clipboard,
            commands::cards::get_card_db_status,
            commands::cards::sync_card_db,
            commands::cards::get_card_art_path,
            commands::cards::get_related_cards,
            commands::cards::query_discover_pool_cmd,
            commands::cards::query_cards,
            commands::cards::get_card_facets,
            commands::cards::get_card_detail,
            commands::diagnostics::get_log_config_status,
            commands::platform::get_platform_capabilities,
            commands::platform::open_macos_privacy_settings,
            commands::diagnostics::apply_log_config,
            commands::meta::get_meta_cloud_manifest,
            commands::meta::refresh_meta_cloud_manifest,
            commands::meta::get_meta_cloud_slice,
            commands::meta::refresh_meta_cloud_slice,
            commands::meta::get_meta_cloud_archetypes,
            commands::meta::refresh_meta_cloud_archetypes,
            commands::meta::meta_copy_deck,
            commands::meta::meta_import_deck,
            commands::meta::set_mulligan_rank,
            commands::meta::lookup_mulligan_guide,
            commands::meta::sync_mulligan_for_scope,
            commands::accounts::get_bnet_status,
            commands::accounts::list_bnet_accounts,
            commands::accounts::save_current_bnet_account,
            commands::accounts::switch_bnet_account,
            commands::accounts::login_new_bnet_account,
            commands::accounts::update_bnet_account,
            commands::accounts::delete_bnet_account,
            commands::accounts::detect_bnet_path,
            commands::accounts::launch_bnet_client,
            commands::recordings::get_recorder_status,
            commands::recordings::get_fps_metrics,
            commands::recordings::get_recording_storage_summary,
            commands::recordings::toggle_recording_pin,
            commands::recordings::delete_recording,
            commands::recordings::open_recording_folder,
            commands::recordings::open_recordings_root,
            updater::check_app_update,
            updater::start_app_update_download,
            updater::cancel_app_update_download,
            updater::get_app_update_state,
            updater::apply_app_update_and_restart,
            commands::diagnostics::write_frontend_log,
            commands::diagnostics::get_app_log_path,
            commands::diagnostics::open_logs_folder,
            commands::recordings::compress_recording,
            commands::recordings::detect_ffmpeg_path,
            commands::plugins::get_hearthpilot_state,
            commands::plugins::check_hearthpilot_env,
            commands::plugins::hearthpilot_action,
            commands::plugins::pick_local_path_cmd,
            commands::plugins::open_plugin_url_cmd,
            commands::plugins::open_external_url,
            commands::stream_overlay::get_stream_overlay_state,
            commands::stream_overlay::reset_stream_overlay_session,
            commands::stream_overlay::set_stream_overlay_mock_mode,
            commands::stream_overlay::capture_stream_overlay_rank_badge,
            commands::stream_overlay::set_stream_overlay_camera_probe,
            commands::stream_overlay::pick_stream_media_file,
            commands::stream_overlay::import_stream_media_file,
            commands::stream_overlay::clear_stream_media_file,
        ])
        .build({
            let context = tauri::generate_context!();
            #[cfg(target_os = "macos")]
            let context = {
                let mut context = context;
                overlay_win32::configure_macos_input(&mut context.config_mut().app.windows);
                context
            };
            context
        })
        .expect("error while building HearthLens Tauri application");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            win_icon::cleanup_main_window_icons();
            // Synchronous, idempotent release of the macOS overlay activity token.
            overlay_win32::cleanup_overlay();
            app_log::info("shutdown", "HearthLens exiting cleanly");
            let state = app_handle.state::<AppState>();
            if let Ok(mut hp) = state.hearthpilot.lock() {
                hp.stop(None);
            }
            if let Ok(mut mon) = state.fps_monitor.lock() {
                mon.stop();
            }
            state.stream_overlay.shutdown();
            crate::hotkey::shutdown();
            // B2/B4: Flush any pending match writes and finalize recording using the shared
            // one-shot path so `pending_stop_match` links cleanly even on immediate app exit.
            flush_pending_matches(&state, None);
            finalize_active_recording_sync(&state, None, None);
            flush_pending_matches(&state, None);
        }
    });
}

mod atomic_file;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn platform_capability_builders_cover_desktop_contract() {
        let windows = platform::build_capabilities("windows", true, true);
        assert!(windows.supports_recording && windows.supports_stream_rank_auto_capture);
        let macos = platform::build_capabilities("macos", false, true);
        assert!(!macos.supports_recording && !macos.supports_bnet_account_switch);
        assert!(!macos.macos_accessibility_granted && macos.macos_screen_recording_granted);
    }

    #[test]
    fn temp_hidden_state_blocks_overlay_unlock_until_restored() {
        let err = ensure_overlay_unlock_allowed(true).unwrap_err();
        assert!(err.contains("临时隐藏"));
        assert!(ensure_overlay_unlock_allowed(false).is_ok());
    }
}
