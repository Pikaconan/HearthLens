use crate::stream_overlay::StreamOverlayState;
use crate::AppState;
use tauri::{AppHandle, Emitter, State};

#[tauri::command]
pub(crate) async fn get_stream_overlay_state(
    state: State<'_, AppState>,
) -> Result<StreamOverlayState, String> {
    Ok(state.stream_overlay.state())
}

#[tauri::command]
pub(crate) async fn reset_stream_overlay_session(
    state: State<'_, AppState>,
) -> Result<StreamOverlayState, String> {
    Ok(state.stream_overlay.reset_session())
}

#[tauri::command]
pub(crate) async fn set_stream_overlay_mock_mode(
    enabled: bool,
    state: State<'_, AppState>,
) -> Result<StreamOverlayState, String> {
    Ok(state.stream_overlay.set_mock_mode(enabled))
}

#[tauri::command]
pub(crate) async fn capture_stream_overlay_rank_badge(
    state: State<'_, AppState>,
) -> Result<StreamOverlayState, String> {
    Ok(state.stream_overlay.capture_rank_badge_now())
}

#[tauri::command]
pub(crate) async fn set_stream_overlay_camera_probe(
    active: bool,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state.stream_overlay.set_camera_probe(active);
    Ok(())
}

#[tauri::command]
pub(crate) async fn pick_stream_media_file(
    kind: String,
    app: AppHandle,
) -> Result<Option<String>, String> {
    let cache_dir = crate::app_data_root(&app).join("cache");
    tauri::async_runtime::spawn_blocking(move || {
        crate::stream_overlay::pick_and_import_stream_media(&kind, &cache_dir)
    })
    .await
    .map_err(|err| format!("选择媒体文件任务失败：{err}"))?
}

#[tauri::command]
pub(crate) async fn import_stream_media_file(
    kind: String,
    source_path: String,
    app: AppHandle,
) -> Result<String, String> {
    let cache_dir = crate::app_data_root(&app).join("cache");
    tauri::async_runtime::spawn_blocking(move || {
        crate::stream_overlay::import_stream_media_to_cache(
            &cache_dir,
            &kind,
            std::path::Path::new(&source_path),
        )
    })
    .await
    .map_err(|err| format!("导入媒体文件任务失败：{err}"))?
}

#[tauri::command]
pub(crate) async fn clear_stream_media_file(
    state: State<'_, AppState>,
    app: AppHandle,
) -> Result<(), String> {
    let cache_root = crate::app_data_root(&app).join("cache");
    // Commit media_file_path="" first so settings/UI stay consistent even if disk cleanup fails.
    let saved = {
        let mut guard = state.settings.lock().unwrap();
        let mut next = guard.clone();
        next.stream_overlay.media_file_path.clear();
        state
            .storage
            .lock()
            .unwrap()
            .commit_settings(&mut guard, next)?
    };
    state
        .stream_overlay
        .apply_settings(saved.stream_overlay_enabled, &saved.stream_overlay);
    let _ = app.emit("overlay-settings-updated", &saved);
    crate::stream_overlay::clear_stream_media_cache(&cache_root)
        .map_err(|err| format!("已清空媒体配置，但清理缓存文件失败，请重试清理：{err}"))?;
    Ok(())
}
