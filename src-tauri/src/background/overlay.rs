use crate::models::{CursorPosEvent, MouseWheelEvent};
use crate::{overlay_win32, AppState};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

fn should_forward_cursor(locked_and_visible: bool, dragging: &AtomicBool) -> bool {
    if !locked_and_visible {
        // A hidden webview may be suspended before it can report mouseup.
        dragging.store(false, Ordering::Relaxed);
        return false;
    }
    !dragging.load(Ordering::Relaxed)
}

pub(super) fn spawn(app_win: AppHandle) {
    let (wheel_tx, wheel_rx) = std::sync::mpsc::channel::<(i32, i32, i32)>();
    overlay_win32::start_mouse_wheel_observer(wheel_tx);

    tauri::async_runtime::spawn(async move {
        let mut last_rect: Option<overlay_win32::WindowRect> = None;
        let mut last_auto_visible: Option<bool> = None;
        let mut last_hs_running: Option<bool> = None;
        let mut tick_count: u32 = 0;
        let mut was_temp_hidden = false;

        loop {
            tick_count = tick_count.wrapping_add(1);
            let state = app_win.state::<AppState>();
            let temp_hidden = state.overlay_temp_hidden.load(Ordering::SeqCst);
            let (
                auto_follow,
                locked,
                fps_mon_enabled,
                fps_mon_always,
                stream_overlay_enabled,
                stream_overlay_always_visible,
            ) = {
                let s = state.settings.lock().unwrap();
                (
                    s.auto_follow_hearthstone,
                    s.overlay_locked,
                    s.fps_monitor_enabled,
                    s.fps_monitor_always_visible,
                    s.stream_overlay_enabled,
                    s.stream_overlay.always_visible,
                )
            };
            let stream_overlay_mock =
                stream_overlay_enabled && state.stream_overlay.is_mock_mode();

            if let Some(overlay) = app_win.get_webview_window("overlay") {
                if temp_hidden {
                    state.overlay_dragging.store(false, Ordering::Relaxed);
                    while wheel_rx.try_recv().is_ok() {}
                    let _ = overlay_win32::set_overlay_passthrough(&overlay, true);
                    if overlay_win32::overlay_visible(&overlay) {
                        let _ = overlay_win32::hide_overlay(&overlay);
                        let _ = app_win.emit("overlay-visibility-changed", false);
                    }
                    last_auto_visible = Some(false);
                    was_temp_hidden = true;
                    tokio::time::sleep(Duration::from_millis(33)).await;
                    continue;
                }
                let just_restored = was_temp_hidden;
                was_temp_hidden = false;
                // Drain pass-through global mouse wheel events and forward relative logical coordinates to overlay
                while let Ok((wx, wy, delta)) = wheel_rx.try_recv() {
                    if locked && overlay_win32::overlay_visible(&overlay) {
                        if let (Ok(pos), Ok(size), Ok(scale)) = (
                            overlay.outer_position(),
                            overlay.outer_size(),
                            overlay.scale_factor(),
                        ) {
                            // On Windows wheel coordinates are physical pixels; on macOS
                            // Quartz events are global logical points while Tauri's
                            // outer_position/outer_size stay physical. The shared mapping
                            // handles both spaces and Retina scale factors.
                            let (rel_x, rel_y, inside) =
                                overlay_win32::map_global_point_to_overlay_logical(
                                    wx as f64,
                                    wy as f64,
                                    overlay_win32::global_input_is_logical(),
                                    (pos.x, pos.y),
                                    (size.width, size.height),
                                    scale,
                                );
                            if inside {
                                let _ = app_win.emit(
                                    "overlay-mouse-wheel",
                                    MouseWheelEvent {
                                        x: rel_x,
                                        y: rel_y,
                                        delta,
                                    },
                                );
                            }
                        }
                    }
                }
                // Follow Hearthstone window & scene-aware auto-show/hide every ~200ms
                if tick_count % 6 == 0 || just_restored {
                    // One macOS NSWorkspace sample per poll (window rect + own
                    // process foreground), reused for the overlay focus check.
                    let tracking_sample = overlay_win32::sample_hearthstone_window();
                    let hs_rect_opt = tracking_sample.rect;
                    let hs_running = hs_rect_opt.is_some()
                        || overlay_win32::find_hearthstone_hwnd_and_pid().is_some();
                    if last_hs_running != Some(hs_running) {
                        last_hs_running = Some(hs_running);
                        let _ = app_win.emit("hearthstone-running-changed", hs_running);
                    }

                    if !hs_running && !locked {
                        // Hearthstone closed while overlay was unlocked: auto-lock and hide
                        let relocked = {
                            let mut s = state.settings.lock().unwrap();
                            // Always restore click-through, even if persistence is temporarily unavailable.
                            let mut next = s.clone();
                            next.overlay_locked = true;
                            if state
                                .storage
                                .lock()
                                .unwrap()
                                .commit_settings(&mut s, next)
                                .is_err()
                            {
                                s.overlay_locked = true;
                                s.revision = s.revision.saturating_add(1);
                                crate::app_log::warn(
                                    "overlay",
                                    "Could not persist automatic overlay lock",
                                );
                            }
                            s.clone()
                        };
                        let _ = overlay_win32::set_overlay_passthrough(&overlay, true);
                        let _ = overlay_win32::hide_overlay(&overlay);
                        last_auto_visible = Some(false);
                        let _ = app_win.emit("overlay-settings-updated", &relocked);
                        let _ = app_win.emit("overlay-visibility-changed", false);
                    }

                    if auto_follow {
                        let (in_game, scene) = {
                            let gs = state.game_state.lock().unwrap();
                            (gs.in_game, gs.scene.clone())
                        };

                        if let Some(rect) = hs_rect_opt {
                            #[cfg(target_os = "windows")]
                            let overlay_focused = overlay
                                .hwnd()
                                .ok()
                                .map(|h| overlay_win32::is_window_foreground(h.0 as isize))
                                .unwrap_or(false);
                            #[cfg(target_os = "macos")]
                            let overlay_focused = tracking_sample.self_foreground;
                            #[cfg(not(any(target_os = "windows", target_os = "macos")))]
                            let overlay_focused = false;

                            let hs_or_overlay_active = rect.is_foreground || overlay_focused;
                            let show_fps_standalone = fps_mon_enabled && fps_mon_always;
                            let show_live_card_standalone = stream_overlay_enabled
                                && (stream_overlay_always_visible || stream_overlay_mock);
                            let should_show = !rect.is_minimized
                                && (!locked
                                    || (hs_or_overlay_active
                                        && (in_game
                                            || scene == "GAMEPLAY"
                                            || show_fps_standalone
                                            || show_live_card_standalone)));

                            if last_rect != Some(rect) && !rect.is_minimized {
                                // Physical pixels on Windows, logical points on macOS.
                                overlay_win32::apply_overlay_rect(&overlay, &rect);
                            }
                            last_rect = Some(rect);

                            if last_auto_visible != Some(should_show) {
                                last_auto_visible = Some(should_show);
                                let allow_show =
                                    should_show && !state.overlay_temp_hidden.load(Ordering::SeqCst);
                                #[cfg(target_os = "macos")]
                                crate::app_log::info("overlay", format!(
                                    "should_show={should_show} allowed={allow_show} rect={rect:?} level={} locked={locked} in_game={in_game} scene={scene}",
                                    objc2_app_kit::NSPopUpMenuWindowLevel,
                                ));
                                if allow_show {
                                    let _ = overlay_win32::set_overlay_passthrough(&overlay, locked);
                                    let _ = overlay_win32::show_overlay(&overlay, locked);
                                } else {
                                    let _ = overlay_win32::hide_overlay(&overlay);
                                }
                                let _ = app_win.emit("overlay-visibility-changed", allow_show);
                            }
                        } else if last_rect.is_some() {
                            // Hearthstone closed
                            #[cfg(target_os = "macos")]
                            crate::app_log::info("overlay", format!(
                                "should_show=false rect=None level={} locked={locked} running={hs_running}",
                                objc2_app_kit::NSPopUpMenuWindowLevel,
                            ));
                            last_rect = None;
                            if locked && last_auto_visible != Some(false) {
                                last_auto_visible = Some(false);
                                let _ = overlay_win32::hide_overlay(&overlay);
                                let _ = app_win.emit("overlay-visibility-changed", false);
                            }
                        }
                    }
                }

                // Native mousemove owns the pointer during a live drag. Skip both
                // the Cocoa geometry queries and JS delivery until release.
                if should_forward_cursor(
                    locked && overlay_win32::overlay_visible(&overlay),
                    &state.overlay_dragging,
                ) {
                    if let (Some((cx, cy)), Ok(pos), Ok(size), Ok(scale)) = (
                        overlay_win32::get_cursor_pos(),
                        overlay.outer_position(),
                        overlay.outer_size(),
                        overlay.scale_factor(),
                    ) {
                        // Physical pixels on Windows, global logical points on macOS.
                        let (rel_x, rel_y, inside) =
                            overlay_win32::map_global_point_to_overlay_logical(
                                cx as f64,
                                cy as f64,
                                overlay_win32::global_input_is_logical(),
                                (pos.x, pos.y),
                                (size.width, size.height),
                                scale,
                            );
                        let _ = app_win.emit(
                            "overlay-cursor-pos",
                            CursorPosEvent {
                                x: rel_x,
                                y: rel_y,
                                inside,
                            },
                        );
                    }
                }
            }

            tokio::time::sleep(Duration::from_millis(33)).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cursor_polling_resumes_after_drop_or_hidden_drag() {
        let moving = AtomicBool::new(false);
        assert!(should_forward_cursor(true, &moving)); // includes button hover
        moving.store(true, Ordering::Relaxed);
        assert!(!should_forward_cursor(true, &moving));
        moving.store(false, Ordering::Relaxed);
        assert!(should_forward_cursor(true, &moving));
        moving.store(true, Ordering::Relaxed);
        assert!(!should_forward_cursor(false, &moving));
        assert!(should_forward_cursor(true, &moving));
    }
}
