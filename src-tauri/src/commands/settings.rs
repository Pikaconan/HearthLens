use crate::models::AppSettings;
use crate::{overlay_win32, AppState};
use tauri::{AppHandle, Emitter, Manager, State};

/// Serializes settings/hotkey updates without holding the `settings` mutex while
/// waiting for hotkey registration/unregistration to finish.
static SETTINGS_HOTKEY_WRITE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[tauri::command]
pub(crate) async fn get_settings(state: State<'_, AppState>) -> Result<AppSettings, String> {
    Ok(state.settings.lock().unwrap().clone())
}

pub(crate) fn apply_main_window_theme(app: &AppHandle, theme_mode: &str) {
    if let Some(main_win) = app.get_webview_window("main") {
        let target = match theme_mode {
            "light" => Some(tauri::Theme::Light),
            "dark" => Some(tauri::Theme::Dark),
            _ => None, // Follow OS system theme
        };
        let _ = main_win.set_theme(target);
    }
}

/// B3: Deep-merge a partial JSON settings patch into the authoritative `AppSettings`.
/// Merges nested `layout` keys individually and strictly ignores `activeDeckId`
/// (exclusively owned by deck-selection commands) so concurrent window updates never clobber each other.
fn apply_settings_patch(
    current: &AppSettings,
    patch: &serde_json::Value,
) -> Result<AppSettings, String> {
    let mut base_val = serde_json::to_value(current).map_err(|e| e.to_string())?;
    let Some(base_obj) = base_val.as_object_mut() else {
        return Err("内部设置序列化异常".to_string());
    };
    let Some(patch_obj) = patch.as_object() else {
        return Err("设置更新必须是 JSON 对象".to_string());
    };
    for (k, v) in patch_obj {
        if matches!(
            k.as_str(),
            "activeDeckId" | "active_deck_id" | "revision" | "overlayProfiles" | "layoutEpoch"
        ) {
            continue;
        }
        if k == "layout" {
            let Some(layout_epoch) = patch_obj.get("layoutEpoch").and_then(|e| e.as_u64()) else {
                return Err("浮窗布局写入缺少 layoutEpoch，已拒绝过期布局".into());
            };
            if layout_epoch != current.layout_epoch {
                return Err("浮窗布局方案已切换，已拒绝过期布局写入".into());
            }
            if let Some(patch_layout) = v.as_object() {
                let base_layout = base_obj
                    .entry("layout".to_string())
                    .or_insert_with(|| serde_json::json!({}));
                if let Some(base_layout_obj) = base_layout.as_object_mut() {
                    for (lk, lv) in patch_layout {
                        base_layout_obj.insert(lk.clone(), lv.clone());
                    }
                } else {
                    *base_layout = v.clone();
                }
            }
            continue;
        }
        if k == "stream_overlay_enabled" {
            base_obj.insert("streamOverlayEnabled".to_string(), v.clone());
            continue;
        }
        if matches!(k.as_str(), "autoCheckUpdates" | "auto_check_updates") {
            let Some(enabled) = v.as_bool() else {
                return Err("自动检查更新设置必须为布尔值".to_string());
            };
            base_obj.insert("autoCheckUpdates".to_string(), serde_json::json!(enabled));
            continue;
        }
        if matches!(k.as_str(), "ignoredUpdateVersion" | "ignored_update_version") {
            let normalized = normalize_ignored_update_version_value(v)?;
            base_obj.insert("ignoredUpdateVersion".to_string(), normalized);
            continue;
        }
        if k == "streamOverlay" || k == "stream_overlay" {
            if let Some(patch_stream) = v.as_object() {
                let base_stream = base_obj
                    .entry("streamOverlay".to_string())
                    .or_insert_with(|| serde_json::json!({}));
                if !base_stream.is_object() {
                    *base_stream = serde_json::json!({});
                }
                if let Some(base_stream_obj) = base_stream.as_object_mut() {
                    for (sk, sv) in patch_stream {
                        base_stream_obj.insert(sk.clone(), sv.clone());
                    }
                }
            }
            continue;
        }
        base_obj.insert(k.clone(), v.clone());
    }
    let mut parsed =
        serde_json::from_value::<AppSettings>(base_val).map_err(|e| format!("无效的设置字段: {}", e))?;
    normalize_update_settings(&mut parsed)?;
    normalize_counter_settings(&mut parsed);
    let stream_patch = patch_obj
        .get("streamOverlay")
        .or_else(|| patch_obj.get("stream_overlay"))
        .and_then(|value| value.as_object());
    if let Some(stream_patch) = stream_patch {
        let media_mode_patched =
            stream_patch.contains_key("mediaMode") || stream_patch.contains_key("media_mode");
        let camera_patched = stream_patch
            .get("cameraEnabled")
            .or_else(|| stream_patch.get("camera_enabled"))
            .and_then(|value| value.as_bool());
        if !media_mode_patched {
            if let Some(camera_enabled) = camera_patched {
                crate::stream_overlay::apply_legacy_camera_toggle(
                    &mut parsed.stream_overlay,
                    camera_enabled,
                );
            }
        }
    }
    normalize_stream_overlay_settings(&mut parsed);
    Ok(parsed)
}

/// Normalize an ignored update version value from a settings patch or persisted model.
/// `null` and empty/whitespace-only strings clear the ignored version; non-empty values
/// must be at most 32 chars of `[A-Za-z0-9.-]` after trimming.
pub(crate) fn normalize_ignored_update_version_str(raw: &str) -> Result<Option<String>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.chars().count() > 32 {
        return Err("忽略的版本号长度不能超过 32 个字符".to_string());
    }
    if !trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
    {
        return Err("忽略的版本号格式无效".to_string());
    }
    Ok(Some(trimmed.to_string()))
}

fn normalize_ignored_update_version_value(value: &serde_json::Value) -> Result<serde_json::Value, String> {
    match value {
        serde_json::Value::Null => Ok(serde_json::Value::Null),
        serde_json::Value::String(raw) => match normalize_ignored_update_version_str(raw)? {
            Some(version) => Ok(serde_json::Value::String(version)),
            None => Ok(serde_json::Value::Null),
        },
        _ => Err("忽略的版本号必须为字符串或 null".to_string()),
    }
}

pub(crate) fn normalize_update_settings(settings: &mut AppSettings) -> Result<(), String> {
    settings.ignored_update_version = match settings.ignored_update_version.as_deref() {
        Some(raw) => normalize_ignored_update_version_str(raw)?,
        None => None,
    };
    Ok(())
}

/// Normalize stream overlay settings at every persistence boundary (unknown themes
/// fall back to `hearthlens_dark`, numeric ranges and text lengths are clamped).
pub(crate) fn normalize_stream_overlay_settings(settings: &mut AppSettings) {
    settings.stream_overlay =
        crate::stream_overlay::normalize_stream_overlay_config(settings.stream_overlay.clone());
}

/// Normalize disabled counter ids against the authoritative catalog.
pub(crate) fn normalize_counter_settings(settings: &mut AppSettings) {
    settings.disabled_counters =
        crate::counters::normalize_disabled_counters(&settings.disabled_counters);
}

/// Validate/normalize the overlay hotkey at every persistence boundary.
pub(crate) fn normalize_overlay_hotkey_settings(settings: &mut AppSettings) -> Result<(), String> {
    let raw = settings.overlay_toggle_hotkey.trim();
    if raw.is_empty() {
        settings.overlay_toggle_hotkey.clear();
        return Ok(());
    }
    settings.overlay_toggle_hotkey =
        crate::hotkey::normalize_hotkey(raw).map_err(|e| format!("无效的浮窗隐藏快捷键：{e}"))?;
    Ok(())
}

#[tauri::command]
pub(crate) async fn patch_settings(
    patch: serde_json::Value,
    state: State<'_, AppState>,
    app: AppHandle,
) -> Result<AppSettings, String> {
    let cache_root = crate::app_data_root(&app).join("cache");
    let _write_guard = SETTINGS_HOTKEY_WRITE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let (
        next_candidate,
        prev_media_path,
        theme_changed,
        lock_changed,
        hp_disabled,
        hotkey_changed,
    ) = {
        let guard = state.settings.lock().unwrap();
        let prev_media_path = guard.stream_overlay.media_file_path.clone();
        let mut next = apply_settings_patch(&guard, &patch)?;
        crate::stream_overlay::sanitize_stream_overlay_media_path(
            &mut next.stream_overlay,
            &cache_root,
        );
        normalize_overlay_hotkey_settings(&mut next)?;
        let theme_changed = next.theme_mode != guard.theme_mode;
        let lock_changed = next.overlay_locked != guard.overlay_locked;
        let hp_disabled = guard.hearthpilot_enabled && !next.hearthpilot_enabled;
        let hotkey_changed = next.overlay_toggle_hotkey_enabled
            != guard.overlay_toggle_hotkey_enabled
            || next.overlay_toggle_hotkey != guard.overlay_toggle_hotkey;
        (
            next,
            prev_media_path,
            theme_changed,
            lock_changed,
            hp_disabled,
            hotkey_changed,
        )
    };
    // Never hold the settings lock across hotkey.apply(): the old callback may
    // still be running and waiting for the settings lock.
    if hotkey_changed {
        if let Err(err) = crate::apply_overlay_hotkey(&app, &next_candidate) {
            return Err(err);
        }
    }
    let merged = {
        let mut guard = state.settings.lock().unwrap();
        match state
            .storage
            .lock()
            .unwrap()
            .commit_settings(&mut guard, next_candidate)
        {
            Ok(saved) => saved,
            Err(err) => {
                let rollback = guard.clone();
                drop(guard);
                drop(_write_guard);
                if hotkey_changed {
                    let _ = crate::apply_overlay_hotkey(&app, &rollback);
                }
                return Err(err);
            }
        }
    };
    drop(_write_guard);
    if prev_media_path != merged.stream_overlay.media_file_path && !prev_media_path.is_empty() {
        // Re-check the latest authoritative reference while holding the settings lock so an
        // out-of-order concurrent commit (A->B then B->A) can never delete a restored file.
        let cleanup_result = {
            let guard = state.settings.lock().unwrap();
            let latest_media_path = guard.stream_overlay.media_file_path.clone();
            if latest_media_path == prev_media_path {
                Ok(())
            } else {
                crate::stream_overlay::cleanup_replaced_managed_media(
                    &cache_root,
                    &prev_media_path,
                    &latest_media_path,
                )
            }
        };
        if let Err(err) = cleanup_result {
            crate::app_log::warn("stream_overlay", &format!("清理旧媒体缓存失败：{err}"));
        }
    }

    if hp_disabled {
        state.hearthpilot.lock().unwrap().stop(Some(&app));
    }

    state
        .stream_overlay
        .apply_settings(merged.stream_overlay_enabled, &merged.stream_overlay);
    crate::seed_stream_overlay_snapshot(&state).await;
    if theme_changed {
        apply_main_window_theme(&app, &merged.theme_mode);
    }
    if lock_changed {
        if let Some(overlay) = app.get_webview_window("overlay") {
            let _ = overlay_win32::set_overlay_passthrough(&overlay, merged.overlay_locked);
        }
    }
    let _ = app.emit("overlay-settings-updated", &merged);
    Ok(merged)
}

#[tauri::command]
pub(crate) async fn manage_overlay_profile(
    action: String,
    name: String,
    state: State<'_, AppState>,
    app: AppHandle,
) -> Result<AppSettings, String> {
    let saved = {
        let mut guard = state.settings.lock().unwrap();
        let mut next = guard.clone();
        crate::overlay_profiles::update(&mut next, &action, &name)?;
        state
            .storage
            .lock()
            .unwrap()
            .commit_settings(&mut guard, next)?
    };
    state
        .stream_overlay
        .apply_settings(saved.stream_overlay_enabled, &saved.stream_overlay);
    crate::seed_stream_overlay_snapshot(&state).await;
    let _ = app.emit("overlay-settings-updated", &saved);
    Ok(saved)
}

#[tauri::command]
pub(crate) async fn save_settings(
    settings: AppSettings,
    state: State<'_, AppState>,
    app: AppHandle,
) -> Result<AppSettings, String> {
    // B3: `active_deck_id` is exclusively owned by deck-selection commands (`set_active_deck`,
    // `delete_deck`, `Decks.log`, `meta_import_deck`). Never let a stale theme/layout settings
    // snapshot overwrite the authoritative `active_deck_id`.
    let cache_root = crate::app_data_root(&app).join("cache");
    let _write_guard = SETTINGS_HOTKEY_WRITE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let (next_candidate, prev_media_path, hotkey_changed) = {
        let guard = state.settings.lock().unwrap();
        let prev_media_path = guard.stream_overlay.media_file_path.clone();
        let mut next = settings;
        next.active_deck_id = guard.active_deck_id.clone();
        next.overlay_profiles.clone_from(&guard.overlay_profiles);
        if next.layout_epoch != guard.layout_epoch {
            return Err("浮窗方案已切换，请使用最新设置".into());
        }
        normalize_overlay_hotkey_settings(&mut next)?;
        let hotkey_changed = next.overlay_toggle_hotkey_enabled
            != guard.overlay_toggle_hotkey_enabled
            || next.overlay_toggle_hotkey != guard.overlay_toggle_hotkey;
        normalize_update_settings(&mut next)?;
        normalize_counter_settings(&mut next);
        normalize_stream_overlay_settings(&mut next);
        crate::stream_overlay::sanitize_stream_overlay_media_path(
            &mut next.stream_overlay,
            &cache_root,
        );
        (next, prev_media_path, hotkey_changed)
    };
    if hotkey_changed {
        if let Err(err) = crate::apply_overlay_hotkey(&app, &next_candidate) {
            return Err(err);
        }
    }
    let (merged, prev_media_path) = {
        let mut guard = state.settings.lock().unwrap();
        match state
            .storage
            .lock()
            .unwrap()
            .commit_settings(&mut guard, next_candidate)
        {
            Ok(saved) => (saved, prev_media_path),
            Err(err) => {
                let rollback = guard.clone();
                drop(guard);
                drop(_write_guard);
                if hotkey_changed {
                    let _ = crate::apply_overlay_hotkey(&app, &rollback);
                }
                return Err(err);
            }
        }
    };
    drop(_write_guard);
    if prev_media_path != merged.stream_overlay.media_file_path && !prev_media_path.is_empty() {
        // Re-check the latest authoritative reference while holding the settings lock so an
        // out-of-order concurrent commit (A->B then B->A) can never delete a restored file.
        let cleanup_result = {
            let guard = state.settings.lock().unwrap();
            let latest_media_path = guard.stream_overlay.media_file_path.clone();
            if latest_media_path == prev_media_path {
                Ok(())
            } else {
                crate::stream_overlay::cleanup_replaced_managed_media(
                    &cache_root,
                    &prev_media_path,
                    &latest_media_path,
                )
            }
        };
        if let Err(err) = cleanup_result {
            crate::app_log::warn("stream_overlay", &format!("清理旧媒体缓存失败：{err}"));
        }
    }

    state
        .stream_overlay
        .apply_settings(merged.stream_overlay_enabled, &merged.stream_overlay);
    crate::seed_stream_overlay_snapshot(&state).await;
    apply_main_window_theme(&app, &merged.theme_mode);
    if let Some(overlay) = app.get_webview_window("overlay") {
        let _ = overlay_win32::set_overlay_passthrough(&overlay, merged.overlay_locked);
    }
    let _ = app.emit("overlay-settings-updated", &merged);
    Ok(merged)
}

#[tauri::command]
pub(crate) async fn list_counter_definitions(
) -> Result<Vec<crate::counters::CounterDefinition>, String> {
    Ok(crate::counters::counter_definitions())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::PanelPosition;

    #[test]
    fn legacy_news_settings_keys_are_silently_ignored() {
        let mut raw = serde_json::to_value(AppSettings::default()).unwrap();
        raw["newsDarkWeb"] = serde_json::json!(false);
        raw["newsReaderDarkMode"] = serde_json::json!(true);
        raw["newsAutoRefresh"] = serde_json::json!(true);
        raw["metaLastUrl"] = serde_json::json!("https://www.hsguru.com/decks?format=2");
        raw["metaEnhancedStyle"] = serde_json::json!(false);
        raw["metaTranslateZh"] = serde_json::json!(false);
        raw["metaApiBaseUrl"] = serde_json::json!("https://old-temp.example.com");
        raw["themeMode"] = serde_json::json!("dark");
        let parsed: AppSettings = serde_json::from_value(raw).unwrap();
        assert_eq!(parsed.theme_mode, "dark");
        assert_eq!(parsed.locale, "zhCN");
        assert_eq!(parsed.meta_api_base_url, "https://old-temp.example.com");

        let patched = apply_settings_patch(
            &parsed,
            &serde_json::json!({
                "themeMode": "light",
                "newsDarkWeb": true,
                "newsReaderDarkMode": false,
                "metaLastUrl": "https://www.hsguru.com/meta",
                "metaEnhancedStyle": true,
                "metaTranslateZh": true,
                "metaApiBaseUrl": "https://old-temp.example.com"
            }),
        )
        .unwrap();
        assert_eq!(patched.theme_mode, "light");
        assert_eq!(patched.locale, "zhCN");
        assert_eq!(patched.meta_api_base_url, "https://old-temp.example.com");
    }

    #[test]
    fn stream_overlay_patch_deep_merges_fields_and_normalizes() {
        let created = apply_settings_patch(
            &AppSettings::default(),
            &serde_json::json!({
                "streamOverlayEnabled": true,
                "streamOverlay": {
                    "alwaysVisible": true,
                    "rankMode": "manual",
                    "manualRank": 321,
                    "manualRankLabel": "  传说第 321  ",
                    "streamerName": "  测试主播  ",
                    "tagline": "  零端口直播  ",
                    "statsScope": "today",
                    "cameraEnabled": true,
                    "cameraAspect": "16:9",
                    "theme": "minimal",
                    "port": 30123
                }
            }),
        )
        .unwrap();
        assert!(created.stream_overlay_enabled);
        assert!(created.stream_overlay.always_visible);
        assert_eq!(created.stream_overlay.rank_mode, "manual");
        assert_eq!(created.stream_overlay.manual_rank, 321);
        assert_eq!(created.stream_overlay.manual_rank_label, "传说第 321");
        assert_eq!(created.stream_overlay.streamer_name, "测试主播");
        assert_eq!(created.stream_overlay.tagline, "零端口直播");
        assert_eq!(created.stream_overlay.stats_scope, "today");
        assert!(created.stream_overlay.camera_enabled);
        assert_eq!(created.stream_overlay.media_mode, "camera");
        assert_eq!(created.stream_overlay.camera_aspect, "16:9");

        // Partial nested patch must not clobber sibling fields; removed legacy keys are ignored.
        let updated = apply_settings_patch(
            &created,
            &serde_json::json!({
                "streamOverlay": {
                    "rankMode": "auto_capture",
                    "manualRank": 999999,
                    "rankCaptureX": 99.0,
                    "statsScope": "active_deck",
                    "streamerName": "",
                    "cameraMirror": false,
                    "cameraDeviceId": "d".repeat(400),
                    "theme": "hearthlens_light",
                    "rankModeUnknown": "cutout"
                }
            }),
        )
        .unwrap();
        assert_eq!(updated.stream_overlay.rank_mode, "auto_capture");
        assert_eq!(updated.stream_overlay.manual_rank, 99999);
        assert_eq!(updated.stream_overlay.rank_capture_x, 0.40);
        assert_eq!(updated.stream_overlay.stats_scope, "active_deck");
        assert_eq!(updated.stream_overlay.streamer_name, "");
        assert!(!updated.stream_overlay.camera_mirror);
        assert_eq!(updated.stream_overlay.camera_device_id.chars().count(), 256);
        assert!(updated.stream_overlay.always_visible);
        assert_eq!(updated.stream_overlay.tagline, "零端口直播");
        assert!(updated.stream_overlay.camera_enabled);
        assert_eq!(updated.stream_overlay.media_mode, "camera");
        assert_eq!(updated.stream_overlay.camera_aspect, "16:9");
        assert!(updated.stream_overlay_enabled);

        // Toggling the top-level switch keeps the nested configuration intact.
        let disabled = apply_settings_patch(
            &updated,
            &serde_json::json!({ "streamOverlayEnabled": false }),
        )
        .unwrap();
        assert!(!disabled.stream_overlay_enabled);
        assert_eq!(disabled.stream_overlay.stats_scope, "active_deck");

        // Unknown scope/mode values fall back safely; numeric ranges clamp.
        let clamped = apply_settings_patch(
            &disabled,
            &serde_json::json!({
                "streamOverlay": {
                    "rankMode": "cutout",
                    "statsScope": "weird",
                    "manualRank": 0,
                    "rankCaptureY": 0.0,
                    "rankCaptureSize": 9.0,
                    "cameraAspect": "1:1"
                }
            }),
        )
        .unwrap();
        assert_eq!(clamped.stream_overlay.rank_mode, "auto_capture");
        assert_eq!(clamped.stream_overlay.stats_scope, "session");
        assert_eq!(clamped.stream_overlay.manual_rank, 1);
        assert_eq!(clamped.stream_overlay.rank_capture_y, 0.5);
        assert_eq!(clamped.stream_overlay.rank_capture_size, 0.25);
        assert_eq!(clamped.stream_overlay.camera_aspect, "4:3");

        // mediaMode and legacy cameraEnabled stay in lockstep in both patch directions.
        let video = apply_settings_patch(
            &clamped,
            &serde_json::json!({ "streamOverlay": { "mediaMode": "video", "cameraEnabled": true } }),
        )
        .unwrap();
        assert_eq!(video.stream_overlay.media_mode, "video");
        assert!(!video.stream_overlay.camera_enabled);
        let image = apply_settings_patch(
            &clamped,
            &serde_json::json!({ "streamOverlay": { "mediaMode": "image" } }),
        )
        .unwrap();
        assert_eq!(image.stream_overlay.media_mode, "image");
        assert!(!image.stream_overlay.camera_enabled);
        let kept_image = apply_settings_patch(
            &image,
            &serde_json::json!({ "streamOverlay": { "cameraEnabled": false } }),
        )
        .unwrap();
        assert_eq!(kept_image.stream_overlay.media_mode, "image");
        assert!(!kept_image.stream_overlay.camera_enabled);
        let legacy_on = apply_settings_patch(
            &kept_image,
            &serde_json::json!({ "streamOverlay": { "cameraEnabled": true } }),
        )
        .unwrap();
        assert_eq!(legacy_on.stream_overlay.media_mode, "camera");
        assert!(legacy_on.stream_overlay.camera_enabled);
        let legacy_off = apply_settings_patch(
            &legacy_on,
            &serde_json::json!({ "streamOverlay": { "cameraEnabled": false } }),
        )
        .unwrap();
        assert_eq!(legacy_off.stream_overlay.media_mode, "off");
        assert!(!legacy_off.stream_overlay.camera_enabled);

        let appearance = apply_settings_patch(
            &legacy_off,
            &serde_json::json!({
                "streamOverlay": {
                    "cardWidth": 999,
                    "opaqueBackground": false,
                    "mediaFit": "contain",
                    "mediaFilePath": " C:\\bad\u{0000}path "
                }
            }),
        )
        .unwrap();
        assert_eq!(appearance.stream_overlay.card_width, 440);
        assert!(!appearance.stream_overlay.opaque_background);
        assert_eq!(appearance.stream_overlay.media_fit, "contain");
        assert_eq!(appearance.stream_overlay.media_file_path, "");
    }

    #[test]
    fn layout_patch_cannot_overwrite_a_new_profile_with_an_old_drag() {
        let mut prefs = AppSettings::default();
        crate::overlay_profiles::update(&mut prefs, "save", "A").unwrap();
        crate::overlay_profiles::update(&mut prefs, "apply", "A").unwrap();
        let drag = serde_json::json!({
            "layoutEpoch": 0, "layout": {"turnTimer": {"x": 22, "y": 30}},
            "overlayProfiles": [], "themeMode": "light"
        });
        let err = apply_settings_patch(&prefs, &drag).unwrap_err();
        assert!(err.contains("layoutEpoch") || err.contains("方案已切换"));
        let missing = serde_json::json!({ "layout": {"turnTimer": {"x": 22, "y": 30}} });
        assert!(apply_settings_patch(&prefs, &missing).is_err());
        let mut current = drag;
        current["layoutEpoch"] = 1.into();
        assert_eq!(
            apply_settings_patch(&prefs, &current)
                .unwrap()
                .layout
                .turn_timer
                .x,
            22.0
        );
        let mut stale0 = current.clone();
        stale0["layoutEpoch"] = 0.into();
        assert!(apply_settings_patch(&prefs, &stale0).is_err());
        // Explicit epoch=0 is accepted while the current layout is epoch 0.
        let fresh = AppSettings::default();
        let accepted = apply_settings_patch(
            &fresh,
            &serde_json::json!({
                "layoutEpoch": 0,
                "layout": {"turnTimer": {"x": 22, "y": 30}}
            }),
        )
        .unwrap();
        assert_eq!(accepted.layout.turn_timer.x, 22.0);
    }

    #[test]
    fn revision_is_authoritative_across_windows_and_restart() {
        let db = crate::storage::Storage::open_in_memory().unwrap();
        let mut current = AppSettings::default();
        let stale = current.clone();
        for (index, patch) in [
            serde_json::json!({"revision": 100, "themeMode": "dark"}),
            serde_json::json!({"layoutEpoch": 0, "layout":{"turnTimer":{"x":80,"y":40}}}),
            serde_json::json!({"overlayLocked":true}),
        ]
        .iter()
        .enumerate()
        {
            let candidate = apply_settings_patch(&current, patch).unwrap();
            let saved = db.commit_settings(&mut current, candidate).unwrap();
            assert_eq!(saved.revision, index as u64 + 1);
        }
        assert!(db.commit_settings(&mut current, stale).is_err());
        let loaded = db.load_settings();
        assert_eq!(loaded.theme_mode, "dark");
        assert_eq!(loaded.layout.turn_timer.x, 80.0);
        assert!(loaded.overlay_locked);
        assert_eq!(loaded.revision, current.revision);
    }

    #[test]
    fn test_b3_apply_settings_patch_merges_fields_and_layout_without_clobber() {
        let mut base = AppSettings::default();
        base.active_deck_id = Some("deck-authoritative".into());
        base.theme_mode = "light".into();
        base.overlay_opacity = 0.85;
        base.layout.player_deck = PanelPosition { x: 100.0, y: 200.0 };
        base.layout.opponent_panel = PanelPosition { x: 800.0, y: 120.0 };

        // Patch 1: Main window toggles theme & tries (maliciously/stalely) to overwrite activeDeckId
        let after_theme = apply_settings_patch(
            &base,
            &serde_json::json!({
                "themeMode": "dark",
                "activeDeckId": "stale-deck"
            }),
        )
        .unwrap();
        assert_eq!(after_theme.theme_mode, "dark");
        assert_eq!(
            after_theme.active_deck_id.as_deref(),
            Some("deck-authoritative"),
            "activeDeckId must NEVER be overwritten by settings patch"
        );
        assert_eq!(after_theme.overlay_opacity, 0.85);

        // Patch 2: Overlay drags ONLY playerDeck position -> preserves themeMode & opponentPanel
        let after_drag = apply_settings_patch(
            &after_theme,
            &serde_json::json!({
                "layoutEpoch": 0,
                "layout": {
                    "playerDeck": { "x": 350.0, "y": 420.0 }
                }
            }),
        )
        .unwrap();
        assert_eq!(after_drag.theme_mode, "dark");
        assert_eq!(after_drag.layout.player_deck.x, 350.0);
        assert_eq!(after_drag.layout.player_deck.y, 420.0);
        assert_eq!(after_drag.layout.opponent_panel.x, 800.0);
        assert_eq!(after_drag.layout.opponent_panel.y, 120.0);
    }

    #[test]
    fn legacy_settings_with_ai_advisor_fields_deserialize_and_patch_silently() {
        // Old settings.json persisted by versions that still shipped the AI advisor
        // plugin must load cleanly even though every aiAdvisor* field is now gone.
        let mut raw = serde_json::to_value(AppSettings::default()).unwrap();
        let obj = raw.as_object_mut().unwrap();
        obj.insert("aiAdvisorEnabled".into(), serde_json::json!(true));
        obj.insert(
            "aiAdvisorBaseUrl".into(),
            serde_json::json!("https://api.deepseek.com/v1"),
        );
        obj.insert("aiAdvisorHasApiKey".into(), serde_json::json!(true));
        obj.insert("aiAdvisorApiKey".into(), serde_json::json!("dpapi:v1:legacy-secret"));
        obj.insert("aiAdvisorLiveModel".into(), serde_json::json!("deepseek-chat"));
        obj.insert("aiAdvisorReviewModel".into(), serde_json::json!("deepseek-reasoner"));
        obj.insert("aiAdvisorExtraPrompt".into(), serde_json::json!("旧版补充指令"));
        obj.insert("aiAdvisorIncludeMeta".into(), serde_json::json!(false));
        obj.insert("futureUnknownKey".into(), serde_json::json!({"nested": true}));
        let layout = obj.get_mut("layout").and_then(|v| v.as_object_mut()).unwrap();
        layout.insert("aiAdvisorPanel".into(), serde_json::json!({"x": 1292.0, "y": 180.0}));
        layout.insert("hearthpilotPanel".into(), serde_json::json!({"x": 300.0, "y": 240.0}));
        raw["themeMode"] = serde_json::json!("dark");

        let parsed: AppSettings = serde_json::from_value(raw).unwrap();
        assert_eq!(parsed.theme_mode, "dark");
        assert_eq!(parsed.layout.hearthpilot_panel.x, 300.0);
        assert_eq!(parsed.layout.hearthpilot_panel.y, 240.0);
        let serialized = serde_json::to_string(&parsed).unwrap();
        assert!(!serialized.contains("aiAdvisor"));
        assert!(!serialized.contains("legacy-secret"));
        let roundtrip: AppSettings = serde_json::from_str(&serialized).unwrap();
        assert_eq!(roundtrip.layout.hearthpilot_panel.x, 300.0);

        // Stale patches from an older window carrying aiAdvisor* fields and a legacy
        // layout key are ignored instead of failing the whole settings update.
        let patched = apply_settings_patch(
            &parsed,
            &serde_json::json!({
                "aiAdvisorEnabled": false,
                "aiAdvisorBaseUrl": "not a url",
                "aiAdvisorApiKey": "",
                "layoutEpoch": 0,
                "layout": {
                    "aiAdvisorPanel": {"x": 1.0, "y": 2.0},
                    "turnTimer": {"x": 22.0, "y": 30.0}
                }
            }),
        )
        .unwrap();
        assert_eq!(patched.layout.turn_timer.x, 22.0);
        assert_eq!(patched.layout.turn_timer.y, 30.0);
        assert_eq!(patched.layout.hearthpilot_panel.x, 300.0);
        let patched_json = serde_json::to_string(&patched).unwrap();
        assert!(!patched_json.contains("aiAdvisor"));

        // Legacy overlay layout JSON without the removed panel field still loads.
        let legacy_layout = serde_json::json!({
            "playerDeck": {"x": 1664.0, "y": 40.0},
            "opponentPanel": {"x": 16.0, "y": 40.0},
            "secretPanel": {"x": 268.0, "y": 40.0},
            "turnTimer": {"x": 846.0, "y": 14.0},
            "hearthpilotPanel": {"x": 268.0, "y": 238.0},
            "aiAdvisorPanel": {"x": 1292.0, "y": 180.0},
            "liveCard": {"x": 8.0, "y": -1.0}
        });
        let layout: crate::models::OverlayLayout = serde_json::from_value(legacy_layout).unwrap();
        assert_eq!(layout.player_deck.x, 1664.0);
        assert_eq!(layout.hearthpilot_panel.x, 268.0);
        assert!(!serde_json::to_string(&layout).unwrap().contains("aiAdvisor"));
    }

    #[test]
    fn overlay_hotkey_and_auto_scale_legacy_defaults_and_validation() {
        let mut raw = serde_json::to_value(AppSettings::default()).unwrap();
        let obj = raw.as_object_mut().unwrap();
        obj.remove("overlayAutoScale");
        obj.remove("overlayToggleHotkeyEnabled");
        obj.remove("overlayToggleHotkey");
        let parsed: AppSettings = serde_json::from_value(raw).unwrap();
        assert!(parsed.overlay_auto_scale);
        assert!(parsed.overlay_toggle_hotkey_enabled);
        assert_eq!(parsed.overlay_toggle_hotkey, "Ctrl+Shift+H");

        let mut normalized = parsed.clone();
        normalized.overlay_toggle_hotkey = "  shift+ctrl+h  ".into();
        normalize_overlay_hotkey_settings(&mut normalized).unwrap();
        assert_eq!(normalized.overlay_toggle_hotkey, "Ctrl+Shift+H");

        let mut cleared = parsed.clone();
        cleared.overlay_toggle_hotkey = "   ".into();
        normalize_overlay_hotkey_settings(&mut cleared).unwrap();
        assert_eq!(cleared.overlay_toggle_hotkey, "");

        let mut invalid = parsed.clone();
        invalid.overlay_toggle_hotkey = "Shift+H+H".into();
        let err = normalize_overlay_hotkey_settings(&mut invalid).unwrap_err();
        assert!(err.contains("快捷键"), "unexpected error: {err}");

        let patched = apply_settings_patch(
            &parsed,
            &serde_json::json!({
                "overlayAutoScale": false,
                "overlayToggleHotkeyEnabled": false,
                "overlayToggleHotkey": "alt+shift+9"
            }),
        )
        .unwrap();
        assert!(!patched.overlay_auto_scale);
        assert!(!patched.overlay_toggle_hotkey_enabled);
        assert_eq!(patched.overlay_toggle_hotkey, "alt+shift+9");
        let mut normalized_patch = patched.clone();
        normalize_overlay_hotkey_settings(&mut normalized_patch).unwrap();
        assert_eq!(normalized_patch.overlay_toggle_hotkey, "Alt+Shift+9");
    }

    #[test]
    fn disabled_counters_legacy_defaults_and_normalization() {
        // Old settings JSON without disabledCounters deserializes to empty (= all enabled).
        let mut raw = serde_json::to_value(AppSettings::default()).unwrap();
        raw.as_object_mut().unwrap().remove("disabledCounters");
        let parsed: AppSettings = serde_json::from_value(raw).unwrap();
        assert!(parsed.disabled_counters.is_empty());

        // Unknown keys remain ignored and legacy fields are still accepted.
        let mut with_legacy = serde_json::to_value(AppSettings::default()).unwrap();
        with_legacy.as_object_mut().unwrap().remove("disabledCounters");
        with_legacy["metaLastUrl"] = serde_json::json!("https://old.example");
        let parsed2: AppSettings = serde_json::from_value(with_legacy).unwrap();
        assert!(parsed2.disabled_counters.is_empty());

        // Patch normalization: trim, drop unknown/empty/duplicates, preserve order.
        let patched = apply_settings_patch(
            &parsed,
            &serde_json::json!({
                "disabledCounters": [
                    " cthun ",
                    "not_a_counter",
                    "corpses",
                    "",
                    "cthun",
                    "corpses",
                    "  ",
                    "jade_guardians"
                ]
            }),
        )
        .unwrap();
        assert_eq!(
            patched.disabled_counters,
            vec!["cthun", "corpses", "jade_guardians"]
        );

        // Every catalog id is accepted and stays in order.
        let all_ids: Vec<String> = crate::counters::COUNTER_CATALOG
            .iter()
            .map(|d| d.id.clone())
            .collect();
        let patched_all = apply_settings_patch(
            &parsed,
            &serde_json::json!({ "disabledCounters": all_ids }),
        )
        .unwrap();
        assert_eq!(patched_all.disabled_counters, all_ids);

        // Catalog has 44 unique ids and definitions command returns JSON-friendly camelCase.
        assert_eq!(all_ids.len(), 44);
        let defs = crate::counters::counter_definitions();
        let value = serde_json::to_value(&defs[0]).unwrap();
        assert!(value.get("categoryLabel").is_some());
        assert!(value.get("description").is_some());
    }

    #[test]
    fn update_settings_defaults_backward_compatible_and_patch_validated() {
        // Old settings.json without the new fields loads with auto-check on and no ignored version.
        let mut raw = serde_json::to_value(AppSettings::default()).unwrap();
        raw.as_object_mut().unwrap().remove("autoCheckUpdates");
        raw.as_object_mut().unwrap().remove("ignoredUpdateVersion");
        raw["themeMode"] = serde_json::json!("dark");
        let parsed: AppSettings = serde_json::from_value(raw).unwrap();
        assert!(parsed.auto_check_updates);
        assert_eq!(parsed.ignored_update_version, None);
        assert_eq!(parsed.theme_mode, "dark");

        let default_json = serde_json::to_value(AppSettings::default()).unwrap();
        assert_eq!(default_json["autoCheckUpdates"], serde_json::json!(true));
        assert_eq!(default_json["ignoredUpdateVersion"], serde_json::Value::Null);

        let patched = apply_settings_patch(
            &parsed,
            &serde_json::json!({
                "autoCheckUpdates": false,
                "ignoredUpdateVersion": "  0.9.2  "
            }),
        )
        .unwrap();
        assert!(!patched.auto_check_updates);
        assert_eq!(patched.ignored_update_version.as_deref(), Some("0.9.2"));
        assert_eq!(patched.theme_mode, "dark");

        for clear in [
            serde_json::json!(null),
            serde_json::json!(""),
            serde_json::json!("   "),
        ] {
            let cleared = apply_settings_patch(
                &patched,
                &serde_json::json!({ "ignoredUpdateVersion": clear }),
            )
            .unwrap();
            assert_eq!(cleared.ignored_update_version, None);
        }

        for bad in [
            serde_json::json!("0.9.2; rm -rf"),
            serde_json::json!("v0.9.2 beta"),
            serde_json::json!("a".repeat(33)),
            serde_json::json!(123),
        ] {
            let err = apply_settings_patch(
                &parsed,
                &serde_json::json!({ "ignoredUpdateVersion": bad }),
            )
            .unwrap_err();
            assert!(err.contains("版本号"), "unexpected error: {err}");
        }
        let err = apply_settings_patch(
            &parsed,
            &serde_json::json!({ "autoCheckUpdates": "yes" }),
        )
        .unwrap_err();
        assert!(err.contains("自动检查更新"));

        // Snake-case aliases are accepted as well.
        let snake = apply_settings_patch(
            &parsed,
            &serde_json::json!({
                "auto_check_updates": false,
                "ignored_update_version": "v0.9.2"
            }),
        )
        .unwrap();
        assert!(!snake.auto_check_updates);
        assert_eq!(snake.ignored_update_version.as_deref(), Some("v0.9.2"));
    }

}
