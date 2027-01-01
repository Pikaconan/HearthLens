use crate::models::{AppSettings, OverlayHotkeyStatus};
use crate::{overlay_win32, AppState};
use std::sync::atomic::Ordering;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State};

#[tauri::command]
pub(crate) async fn get_overlay_visible(app: AppHandle) -> Result<bool, String> {
    if let Some(overlay) = app.get_webview_window("overlay") {
        return Ok(overlay_win32::overlay_visible(&overlay));
    }
    Ok(false)
}

#[tauri::command]
pub(crate) async fn set_overlay_visible(
    visible: bool,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    if visible && state.overlay_temp_hidden.load(Ordering::SeqCst) {
        return Err("浮窗已临时隐藏，请先恢复显示后再显示浮窗".into());
    }
    if let Some(overlay) = app.get_webview_window("overlay") {
        if visible {
            let mut rect = overlay_win32::focus_hearthstone_window();
            if rect.is_none() && overlay_win32::find_hearthstone_hwnd_and_pid().is_some() {
                tokio::time::sleep(Duration::from_millis(90)).await;
                rect = overlay_win32::focus_hearthstone_window();
            }
            let Some(mut r) = rect else {
                return Err("请先启动《炉石传说》后再显示透明浮窗".to_string());
            };
            if r.is_minimized {
                tokio::time::sleep(Duration::from_millis(90)).await;
                if let Some(fresh) = overlay_win32::find_hearthstone_window() {
                    r = fresh;
                }
            }
            if !r.is_minimized && r.width > 0 && r.height > 0 {
                // Handles physical (Windows) vs logical point (macOS) coordinates.
                overlay_win32::apply_overlay_rect(&overlay, &r);
            }
            if state.overlay_temp_hidden.load(Ordering::SeqCst) {
                let _ = overlay_win32::set_overlay_passthrough(&overlay, true);
                return Err("浮窗已临时隐藏，请先恢复显示后再显示浮窗".into());
            }
            let locked = state.settings.lock().unwrap().overlay_locked;
            let _ = overlay_win32::set_overlay_passthrough(&overlay, locked);
            overlay_win32::show_overlay(&overlay, locked).map_err(|e| e.to_string())?;
        } else {
            overlay_win32::hide_overlay(&overlay).map_err(|e| e.to_string())?;
        }
        let _ = app.emit("overlay-visibility-changed", visible);
        return Ok(visible);
    }
    Err("Overlay window not found".to_string())
}

#[tauri::command]
pub(crate) async fn is_hearthstone_running() -> Result<bool, String> {
    Ok(overlay_win32::find_hearthstone_hwnd_and_pid().is_some())
}

#[tauri::command]
pub(crate) async fn set_overlay_locked(
    locked: bool,
    state: State<'_, AppState>,
    app: AppHandle,
) -> Result<AppSettings, String> {
    if !locked && state.overlay_temp_hidden.load(Ordering::SeqCst) {
        crate::ensure_overlay_unlock_allowed(true)?;
    }
    // Only allow unlocking overlay dragging while Hearthstone is running,
    // and immediately bring Hearthstone to the foreground so no other window blocks the view.
    let target_rect = if !locked {
        let mut rect = overlay_win32::focus_hearthstone_window();
        if rect.is_none() {
            // If Hearthstone was just restored from minimized, give Win32 a brief moment to report its client rect
            if overlay_win32::find_hearthstone_hwnd_and_pid().is_some() {
                tokio::time::sleep(Duration::from_millis(90)).await;
                rect = overlay_win32::focus_hearthstone_window();
            }
        }
        let Some(r) = rect else {
            return Err("请先启动《炉石传说》后再解锁浮窗拖拽".to_string());
        };
        if r.is_minimized {
            tokio::time::sleep(Duration::from_millis(90)).await;
            overlay_win32::find_hearthstone_window().or(Some(r))
        } else {
            Some(r)
        }
    } else {
        None
    };

    if !locked && state.overlay_temp_hidden.load(Ordering::SeqCst) {
        crate::ensure_overlay_unlock_allowed(true)?;
    }
    let updated = {
        let mut s = state.settings.lock().unwrap();
        let mut next = s.clone();
        next.overlay_locked = locked;
        state
            .storage
            .lock()
            .unwrap()
            .commit_settings(&mut s, next)?
    };
    if !locked && state.overlay_temp_hidden.load(Ordering::SeqCst) {
        // A hotkey hide raced with the unlock request: immediately restore the
        // safe click-through lock and reject the edit-mode transition.
        let relocked = {
            let mut s = state.settings.lock().unwrap();
            let mut next = s.clone();
            next.overlay_locked = true;
            state
                .storage
                .lock()
                .unwrap()
                .commit_settings(&mut s, next)
                .unwrap_or_else(|_| {
                    s.overlay_locked = true;
                    s.revision = s.revision.saturating_add(1);
                    s.clone()
                })
        };
        if let Some(overlay) = app.get_webview_window("overlay") {
            let _ = overlay_win32::set_overlay_passthrough(&overlay, true);
            let _ = overlay_win32::hide_overlay(&overlay);
        }
        let _ = app.emit("overlay-settings-updated", &relocked);
        return Err("浮窗已临时隐藏，请先恢复显示后再解锁布局".into());
    }
    if let Some(overlay) = app.get_webview_window("overlay") {
        let _ = overlay_win32::set_overlay_passthrough(&overlay, locked);
        if !locked {
            if let Some(rect) = target_rect {
                if !rect.is_minimized && rect.width > 0 && rect.height > 0 {
                    overlay_win32::apply_overlay_rect(&overlay, &rect);
                }
            }
            let _ = overlay_win32::show_overlay(&overlay, locked);
            #[cfg(not(target_os = "macos"))]
            let _ = overlay.set_focus();
            let _ = app.emit("overlay-visibility-changed", true);
        } else {
            // When locking back to click-through, return input focus to Hearthstone cleanly
            let _ = overlay_win32::focus_hearthstone_window();
        }
    }
    let _ = app.emit("overlay-settings-updated", &updated);
    Ok(updated)
}

// Keep the two edges ordered on the IPC thread; no async work on this path.
#[tauri::command]
pub(crate) fn set_overlay_dragging(dragging: bool, state: State<'_, AppState>) {
    state.overlay_dragging.store(dragging, Ordering::Relaxed);
}

#[tauri::command]
pub(crate) async fn set_overlay_interactive(
    interactive: bool,
    state: State<'_, AppState>,
    app: AppHandle,
) -> Result<(), String> {
    if state.overlay_temp_hidden.load(Ordering::SeqCst) {
        if let Some(overlay) = app.get_webview_window("overlay") {
            let _ = overlay_win32::set_overlay_passthrough(&overlay, true);
        }
        return Ok(());
    }
    let locked = state.settings.lock().unwrap().overlay_locked;
    if !locked {
        return Ok(());
    }
    if let Some(overlay) = app.get_webview_window("overlay") {
        let _ = overlay_win32::set_overlay_passthrough(&overlay, !interactive);
        if !interactive {
            #[cfg(target_os = "windows")]
            if let Ok(hwnd) = overlay.hwnd() {
                if overlay_win32::is_window_foreground(hwnd.0 as isize) {
                    let _ = overlay_win32::focus_hearthstone_window();
                }
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn open_main_tab(tab: String, app: AppHandle) -> Result<(), String> {
    if let Some(main_win) = app.get_webview_window("main") {
        let _ = main_win.show();
        let _ = main_win.unminimize();
        let _ = main_win.set_focus();
    }
    let _ = app.emit_to("main", "navigate-main-tab", &tab);
    Ok(())
}

#[tauri::command]
pub(crate) async fn get_overlay_temp_hidden(state: State<'_, AppState>) -> Result<bool, String> {
    Ok(state.overlay_temp_hidden.load(Ordering::SeqCst))
}

#[tauri::command]
pub(crate) async fn set_overlay_temp_hidden(
    hidden: bool,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    Ok(crate::set_overlay_temp_hidden(&app, state.inner(), hidden))
}

#[tauri::command]
pub(crate) async fn get_overlay_hotkey_status(
    state: State<'_, AppState>,
) -> Result<OverlayHotkeyStatus, String> {
    let (enabled, hotkey) = {
        let settings = state.settings.lock().unwrap();
        (
            settings.overlay_toggle_hotkey_enabled,
            settings.overlay_toggle_hotkey.clone(),
        )
    };
    let (registered, error) = crate::hotkey::status();
    let error = if enabled && !hotkey.trim().is_empty() && !registered && error.is_none() {
        Some("全局快捷键当前未成功注册，请检查快捷键是否被系统或其他程序占用".to_string())
    } else {
        error
    };
    Ok(OverlayHotkeyStatus {
        enabled,
        hotkey,
        registered,
        error,
    })
}
