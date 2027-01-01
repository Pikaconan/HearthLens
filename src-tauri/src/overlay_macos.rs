//! Only the nonactivating panel receives mouse events. Tao retains its original
//! window, delegate and content container for geometry and lifecycle calls.
use super::WindowRect;
use crate::app_log;
use objc2::{
    rc::Retained,
    runtime::{AnyObject, ProtocolObject},
    MainThreadMarker, MainThreadOnly,
};
use objc2_app_kit::{
    NSBackingStoreType, NSColor, NSPanel, NSPopUpMenuWindowLevel, NSScreen, NSView, NSWindow,
    NSWindowCollectionBehavior as Behavior, NSWindowStyleMask,
};
use objc2_foundation::{
    NSActivityOptions, NSObjectProtocol, NSPoint, NSProcessInfo, NSRect, NSSize, NSString,
};
use std::cell::OnceCell;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use tauri::{utils::config::WindowConfig, WebviewWindow};

// WKWebView must receive the first press without activating the desktop.
pub(crate) fn configure_macos_input(windows: &mut [WindowConfig]) {
    if let Some(overlay) = windows.iter_mut().find(|w| w.label == "overlay") {
        overlay.accept_first_mouse = true;
        overlay.focus = false;
        overlay.focusable = false;
    }
}

// Background cursor polling must follow the panel, not the hidden TaoWindow.
static VISIBLE: AtomicBool = AtomicBool::new(false);

pub(super) fn visible() -> bool {
    VISIBLE.load(Ordering::Acquire)
}

/// Idempotent holder for a single owned resource (the App Nap activity token).
///
/// acquire never creates a second token while one is held, release is a no-op
/// without a token, and dropping the slot drops the token so its own Drop
/// implementation can release the OS resource.
pub(super) struct ActivitySlot<T> {
    token: Mutex<Option<T>>,
}

impl<T> ActivitySlot<T> {
    pub(super) const fn new() -> Self {
        Self {
            token: Mutex::new(None),
        }
    }

    /// Returns true only when a fresh token was created.
    pub(super) fn acquire(&self, create: impl FnOnce() -> T) -> bool {
        let mut held = self.lock();
        if held.is_some() {
            return false;
        }
        *held = Some(create());
        true
    }

    /// Returns true only when a held token was dropped (released).
    pub(super) fn release(&self) -> bool {
        self.lock().take().is_some()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Option<T>> {
        self.token.lock().unwrap_or_else(|poison| poison.into_inner())
    }
}

/// Owned NSProcessInfo activity token. Drop always balances beginActivity
/// with endActivity: exactly once.
struct ActivityToken(Retained<ProtocolObject<dyn NSObjectProtocol>>);

// NSProcessInfo documents both activity APIs as thread-safe, so the token is
// created and released from whichever thread shows or hides the overlay.
unsafe impl Send for ActivityToken {}

impl Drop for ActivityToken {
    fn drop(&mut self) {
        let info = NSProcessInfo::processInfo();
        // SAFETY: the token is the object returned by beginActivityWithOptions:reason:.
        unsafe { info.endActivity(&self.0) };
    }
}

fn begin_activity_token() -> ActivityToken {
    let info = NSProcessInfo::processInfo();
    // Keep App Nap / background throttling away while the overlay is on screen
    // without blocking idle system sleep or touching any private API.
    let options = NSActivityOptions::UserInitiatedAllowingIdleSystemSleep
        | NSActivityOptions::LatencyCritical;
    let reason = NSString::from_str("HearthLens overlay keeps live card tracking responsive");
    ActivityToken(info.beginActivityWithOptions_reason(options, &reason))
}

static ACTIVITY: ActivitySlot<ActivityToken> = ActivitySlot::new();

fn hold_activity() {
    if ACTIVITY.acquire(begin_activity_token) {
        app_log::info("overlay", "NSProcessInfo activity token acquired");
    }
}

fn release_activity() {
    if ACTIVITY.release() {
        app_log::info("overlay", "NSProcessInfo activity token released");
    }
}

/// Synchronous, idempotent release used when the overlay hides or the app exits.
pub(super) fn cleanup_activity() {
    release_activity();
}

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
    panel.setMovable(false);
    panel.setMovableByWindowBackground(false);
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
    overlay.set_focusable(false)?;
    overlay.with_webview(|webview| {
        let Some(mtm) = MainThreadMarker::new() else {
            return;
        };
        // Tauri supplies both borrowed AppKit objects inside its main-thread
        // callback. Move only the WKWebView, never replace Tao's class or
        // remove its root view (Tao uses contentView().unwrap()).
        let (Some(window), Some(view)) = (unsafe {
            (
                webview.ns_window().cast::<NSWindow>().as_ref(),
                webview.inner().cast::<NSView>().as_ref(),
            )
        }) else {
            app_log::error("overlay", "Missing AppKit window or WKWebView");
            return;
        };
        window.setIgnoresMouseEvents(true);
        window.orderOut(None);
        HOST.with(|host| {
            let panel = host.get_or_init(|| new_panel(mtm, window.frame()));
            panel.setContentView(Some(view));
            let obj: &AnyObject = window.as_ref();
            app_log::info(
                "overlay",
                format!(
                    "class={} host=NSPanel style={:#x} webview_attached={} tao_visible={}",
                    obj.class().name().to_string_lossy(),
                    panel.styleMask().bits(),
                    view.window()
                        .is_some_and(|w| w.windowNumber() == panel.windowNumber()),
                    window.isVisible()
                ),
            );
        });
    })
}

pub(super) fn set_passthrough(overlay: &WebviewWindow, ignore: bool) -> tauri::Result<()> {
    on_main(overlay, move |_, panel, _| {
        panel.setIgnoresMouseEvents(ignore);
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

pub(super) fn order_overlay_front_macos(
    overlay: &WebviewWindow,
    locked: bool,
) -> tauri::Result<()> {
    on_main(overlay, move |_, panel, _| {
        configure_ns_window(panel);
        panel.setIgnoresMouseEvents(locked);
        panel.orderFrontRegardless();
        let visible = panel.isVisible();
        VISIBLE.store(visible, Ordering::Release);
        if visible {
            // Hold the activity token only while the panel is actually visible.
            hold_activity();
        }
        app_log::info(
            "overlay",
            format!(
                "ordered panel={} level={} frame={:?} active_space={} visible={} passthrough={}",
                panel.windowNumber(),
                panel.level(),
                panel.frame(),
                panel.isOnActiveSpace(),
                panel.isVisible(),
                panel.ignoresMouseEvents()
            ),
        );
    })
}

pub(super) fn hide(overlay: &WebviewWindow) -> tauri::Result<()> {
    // Release synchronously before touching the window so hiding never depends
    // on the main-thread queue. Idempotent when already released.
    release_activity();
    on_main(overlay, |_, panel, _| {
        panel.setIgnoresMouseEvents(true);
        panel.orderOut(None);
        VISIBLE.store(false, Ordering::Release);
        // A queued order_overlay_front_macos may have acquired a token after
        // the synchronous release above; release again once the panel is out.
        release_activity();
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    #[test]
    fn only_overlay_accepts_first_mouse_without_taking_focus() {
        let mut windows = [
            WindowConfig {
                label: "main".into(),
                focus: true,
                focusable: true,
                accept_first_mouse: false,
                ..Default::default()
            },
            WindowConfig {
                label: "overlay".into(),
                ..Default::default()
            },
        ];
        configure_macos_input(&mut windows);
        assert!(windows[0].focus && windows[0].focusable && !windows[0].accept_first_mouse);
        assert!(!windows[1].focus && !windows[1].focusable && windows[1].accept_first_mouse);
    }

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

    struct FakeToken(std::sync::Arc<AtomicUsize>);

    impl Drop for FakeToken {
        fn drop(&mut self) {
            self.0.fetch_add(1, Ordering::SeqCst);
        }
    }

    #[test]
    fn activity_slot_state_machine_is_idempotent_and_releases_on_drop() {
        let releases = std::sync::Arc::new(AtomicUsize::new(0));
        let creations = std::sync::atomic::AtomicUsize::new(0);
        {
            let slot: ActivitySlot<FakeToken> = ActivitySlot::new();
            let create = || {
                creations.fetch_add(1, Ordering::SeqCst);
                FakeToken(releases.clone())
            };
            assert!(slot.acquire(create));
            assert!(!slot.acquire(create));
            assert_eq!(creations.load(Ordering::SeqCst), 1);
            assert!(slot.release());
            assert_eq!(releases.load(Ordering::SeqCst), 1);
            assert!(!slot.release());
            assert_eq!(releases.load(Ordering::SeqCst), 1);
            assert!(slot.acquire(create));
            assert_eq!(creations.load(Ordering::SeqCst), 2);
        }
        assert_eq!(releases.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn macos_activity_token_begin_end_and_drop_are_balanced() {
        let slot: ActivitySlot<ActivityToken> = ActivitySlot::new();
        assert!(slot.acquire(begin_activity_token));
        assert!(!slot.acquire(begin_activity_token));
        assert!(slot.release());
        assert!(!slot.release());
        assert!(slot.acquire(begin_activity_token));
        drop(slot);
        let empty: ActivitySlot<ActivityToken> = ActivitySlot::new();
        drop(empty);
    }

    #[test]
    fn queued_show_followed_by_hide_leaves_no_activity_token() {
        // hide() releases on entry before the queued show runs (nothing held
        // yet), the show on the main thread acquires, then hide's on_main
        // callback releases again after orderOut.
        let releases = std::sync::Arc::new(AtomicUsize::new(0));
        let slot: ActivitySlot<FakeToken> = ActivitySlot::new();
        assert!(!slot.release());
        assert!(slot.acquire(|| FakeToken(releases.clone())));
        assert!(slot.release());
        assert_eq!(releases.load(Ordering::SeqCst), 1);
        // No residual token: a later hide/cleanup is a no-op.
        assert!(!slot.release());
        assert_eq!(releases.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn cleanup_activity_is_idempotent_without_a_held_token() {
        cleanup_activity();
        cleanup_activity();
        assert!(!ACTIVITY.release());
    }
}
