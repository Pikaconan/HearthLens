//! AppKit owns the nonactivating Space host. The original TaoWindow stays
//! intact (including its Rust ivars, delegate, sendEvent: and WKWebView).
use super::WindowRect;
use crate::app_log;
use objc2::{rc::Retained, runtime::AnyObject, MainThreadMarker, MainThreadOnly};
use objc2_app_kit::{
    NSBackingStoreType, NSColor, NSPanel, NSPopUpMenuWindowLevel, NSScreen, NSWindow,
    NSWindowCollectionBehavior as Behavior, NSWindowOrderingMode, NSWindowStyleMask,
};
use objc2_foundation::{NSPoint, NSRect, NSSize};
use std::cell::OnceCell;
use tauri::WebviewWindow;

thread_local! {
    // One overlay per application. Access is confined to AppKit's main thread.
    static HOST: OnceCell<Retained<NSPanel>> = const { OnceCell::new() };
}

fn configure_ns_window(window: &NSWindow) {
    let mut behavior = Behavior::CanJoinAllSpaces
        | Behavior::Stationary
        | Behavior::IgnoresCycle
        | Behavior::FullScreenAuxiliary;
    if objc2::available!(macos = 13.0) {
        behavior |= Behavior::CanJoinAllApplications;
    }
    window.setCollectionBehavior(behavior);
    window.setLevel(NSPopUpMenuWindowLevel);
    window.setHidesOnDeactivate(false);
    window.setHasShadow(false);
}

fn new_panel(mtm: MainThreadMarker, frame: NSRect) -> Retained<NSPanel> {
    let panel = NSPanel::initWithContentRect_styleMask_backing_defer(
        NSPanel::alloc(mtm),
        frame,
        NSWindowStyleMask::NonactivatingPanel,
        NSBackingStoreType::Buffered,
        false,
    );
    // Lifetime is managed by Retained, not by close.
    unsafe { panel.setReleasedWhenClosed(false) };
    panel.setFloatingPanel(true);
    panel.setBecomesKeyOnlyIfNeeded(true);
    panel.setOpaque(false);
    panel.setBackgroundColor(Some(&NSColor::clearColor()));
    panel.setIgnoresMouseEvents(true);
    configure_ns_window(&panel);
    panel
}

fn on_main(
    overlay: &WebviewWindow,
    action: impl FnOnce(&NSWindow, &NSPanel, MainThreadMarker) + Send + 'static,
) -> tauri::Result<()> {
    let handle = overlay.clone();
    overlay.run_on_main_thread(move || {
        let Some(mtm) = MainThreadMarker::new() else {
            return;
        };
        let Ok(raw) = handle.ns_window() else {
            app_log::warn("overlay", "Could not resolve native overlay window");
            return;
        };
        // Tauri owns this NSWindow. Borrow only on the main thread while the
        // webview handle is live. No isa replacement or untyped objc_msgSend.
        let Some(window) = (unsafe { raw.cast::<NSWindow>().as_ref() }) else {
            return;
        };
        HOST.with(|host| {
            let panel = host.get_or_init(|| new_panel(mtm, window.frame()));
            action(window, panel, mtm);
        });
    })
}

pub(super) fn setup(overlay: &WebviewWindow) -> tauri::Result<()> {
    on_main(overlay, |window, panel, _| {
        let obj: &AnyObject = window.as_ref();
        app_log::info(
            "overlay",
            format!(
                "class={} host=NSPanel style={:#x}",
                obj.class().name().to_string_lossy(),
                panel.styleMask().bits()
            ),
        );
        configure_ns_window(window);
    })
}

// Quartz uses the top left of the primary display, AppKit its bottom left.
// Use the full primary frame (not visibleFrame or the current key screen).
fn cocoa_frame(rect: WindowRect, primary_top: f64) -> NSRect {
    NSRect::new(
        NSPoint::new(
            rect.x as f64,
            primary_top - rect.y as f64 - rect.height as f64,
        ),
        NSSize::new(rect.width as f64, rect.height as f64),
    )
}

pub(super) fn place(overlay: &WebviewWindow, rect: WindowRect) -> tauri::Result<()> {
    on_main(overlay, move |window, panel, mtm| {
        let Some(primary) = NSScreen::screens(mtm).firstObject() else {
            return;
        };
        let screen = primary.frame();
        let frame = cocoa_frame(rect, screen.origin.y + screen.size.height);
        // setContentSize: after setFrameTopLeftPoint: moves the top edge
        // when the height changes. Set both in a single AppKit operation.
        panel.setFrame_display(frame, false);
        window.setFrame_display(frame, true);
    })
}

pub(super) fn order_overlay_front_macos(overlay: &WebviewWindow) -> tauri::Result<()> {
    on_main(overlay, |window, panel, _| {
        configure_ns_window(panel);
        configure_ns_window(window);
        // Establish the host on the active Space before attaching a hidden
        // TaoWindow, which may still belong to the desktop on first show.
        panel.orderFrontRegardless();
        window.orderFrontRegardless();
        if window.parentWindow().is_none() {
            // The panel is a distinct, app-owned top-level window. The child
            // continues to receive normal Tao input and resize notifications.
            unsafe { panel.addChildWindow_ordered(window, NSWindowOrderingMode::Above) };
        }
        // Tao show() calls makeKeyAndOrderFront:. Order both directly instead
        // so an automatic show never activates HearthLens over the game.
        window.orderFrontRegardless();
        app_log::info(
            "overlay",
            format!(
                "ordered id={} host={} level={} frame={:?} active_space={} visible={}",
                window.windowNumber(),
                panel.windowNumber(),
                window.level(),
                window.frame(),
                window.isOnActiveSpace(),
                window.isVisible()
            ),
        );
    })
}

pub(super) fn hide(overlay: &WebviewWindow) -> tauri::Result<()> {
    on_main(overlay, |window, panel, _| {
        if window
            .parentWindow()
            .is_some_and(|p| std::ptr::eq(&*p, &**panel))
        {
            panel.removeChildWindow(window);
        }
        window.orderOut(None);
        panel.orderOut(None);
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quartz_to_appkit_preserves_fullscreen_menu_inset_and_secondary_origins() {
        let mut rect = WindowRect {
            x: 0,
            y: 0,
            width: 1512,
            height: 982,
            is_minimized: false,
            is_foreground: true,
            is_logical: true,
        };
        assert_eq!(cocoa_frame(rect, 982.).origin, NSPoint::new(0., 0.));
        rect.y = 33;
        rect.height = 949;
        assert_eq!(cocoa_frame(rect, 982.).origin, NSPoint::new(0., 0.));
        assert_eq!(cocoa_frame(rect, 982.).size.height, 949.);
        rect.x = -1920;
        rect.y = -1080;
        rect.height = 1080;
        assert_eq!(cocoa_frame(rect, 982.).origin, NSPoint::new(-1920., 982.));
    }
}
