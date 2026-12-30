// Native high-DPI Windows main-window icon loader.
//
// `tauri`/`tao` currently converts the app icon into a 1-bit mask `HICON` using
// `CreateIcon` and replaces the healthy PE resource icon (ID 32512) with a
// blurred/faulty bitmap. Instead, load the embedded 32bpp PE icon resource
// directly with `LoadImageW` at the exact DPI-aware metric sizes and install it
// with `WM_SETICON`. Only `HICON`s created by this module are ever destroyed.

#![cfg_attr(not(windows), allow(dead_code))]

use std::sync::Mutex;

const ICON_RESOURCE_ID: usize = 32512;
const WM_SETICON: u32 = 0x0080;
const ICON_SMALL: usize = 0;
const ICON_BIG: usize = 1;
const IMAGE_ICON: u32 = 1;
const LR_DEFAULTCOLOR: u32 = 0;
const SM_CXICON: i32 = 11;
const SM_CYICON: i32 = 12;
const SM_CXSMICON: i32 = 49;
const SM_CYSMICON: i32 = 50;
const FALLBACK_BIG_ICON_PX: i32 = 32;
const FALLBACK_SMALL_ICON_PX: i32 = 16;
const DEFAULT_DPI: u32 = 96;

/// Resolve the DPI that should drive opaque icon metrics.
/// A finite positive scale factor hint (from `ScaleFactorChanged`) wins;
/// otherwise fall back to the window DPI, and finally to 96.
pub fn resolve_target_dpi(window_dpi: u32, scale_factor_hint: Option<f64>) -> u32 {
    if let Some(scale) = scale_factor_hint {
        if scale.is_finite() && scale > 0.0 {
            let scaled = (scale * DEFAULT_DPI as f64).round();
            if scaled.is_finite() {
                return (scaled as u32).max(DEFAULT_DPI);
            }
        }
    }
    if window_dpi > 0 {
        window_dpi
    } else {
        DEFAULT_DPI
    }
}

/// Use the DPI-aware metric when valid, otherwise the classic icon fallback.
pub fn resolve_icon_metric(metric_px: i32, fallback_px: i32) -> i32 {
    if metric_px > 0 {
        metric_px
    } else {
        fallback_px
    }
}

/// Handles of `HICON`s created by this module (never external/`tao` handles).
#[derive(Default)]
#[cfg_attr(not(windows), allow(dead_code))]
struct OwnedMainWindowIcons {
    big: Option<isize>,
    small: Option<isize>,
}

/// Replace one owned slot with a freshly loaded icon.
/// - `None` (load failed) leaves the existing slot untouched and destroys nothing.
/// - First install from `None` never destroys the previous external handle.
/// - Replacing an owned handle destroys only the previously owned handle.
/// - Installing the same handle again is a no-op and never self-destroys.
#[cfg_attr(not(windows), allow(dead_code))]
fn swap_slot(
    slot: &mut Option<isize>,
    new_icon: Option<isize>,
    destroy: &mut impl FnMut(isize),
) -> Option<isize> {
    let Some(new_icon) = new_icon else {
        return None;
    };
    if *slot == Some(new_icon) {
        return Some(new_icon);
    }
    let previous_owned = slot.replace(new_icon);
    if let Some(old) = previous_owned {
        if old != new_icon {
            destroy(old);
        }
    }
    Some(new_icon)
}

#[cfg_attr(not(windows), allow(dead_code))]
impl OwnedMainWindowIcons {
    fn install_big(&mut self, new_icon: Option<isize>, destroy: &mut impl FnMut(isize)) {
        let _ = swap_slot(&mut self.big, new_icon, destroy);
    }

    fn install_small(&mut self, new_icon: Option<isize>, destroy: &mut impl FnMut(isize)) {
        let _ = swap_slot(&mut self.small, new_icon, destroy);
    }

    fn cleanup(&mut self, destroy: &mut impl FnMut(isize)) {
        if let Some(old) = self.big.take() {
            destroy(old);
        }
        if let Some(old) = self.small.take() {
            destroy(old);
        }
    }
}

static MAIN_WINDOW_ICONS: Mutex<OwnedMainWindowIcons> =
    Mutex::new(OwnedMainWindowIcons { big: None, small: None });

#[cfg(windows)]
mod platform {
    use super::*;
    use std::ffi::c_void;

    type HMODULE = *mut c_void;
    type HICON = *mut c_void;
    type HWND = *mut c_void;

    #[link(name = "kernel32")]
    extern "system" {
        fn GetModuleHandleW(lp_module_name: *const u16) -> HMODULE;
    }

    #[link(name = "user32")]
    extern "system" {
        fn GetDpiForWindow(hwnd: HWND) -> u32;
        fn GetSystemMetricsForDpi(n_index: i32, dpi: u32) -> i32;
        fn LoadImageW(
            hinst: HMODULE,
            name: *const u16,
            type_: u32,
            cx: i32,
            cy: i32,
            fu_load: u32,
        ) -> *mut c_void;
        fn SendMessageW(hwnd: HWND, msg: u32, wparam: usize, lparam: isize) -> isize;
        fn DestroyIcon(hicon: HICON) -> i32;
    }

    unsafe fn load_icon(hmodule: HMODULE, width: i32, height: i32) -> Option<isize> {
        let icon = LoadImageW(
            hmodule,
            ICON_RESOURCE_ID as *const u16,
            IMAGE_ICON,
            width,
            height,
            LR_DEFAULTCOLOR,
        );
        if icon.is_null() {
            None
        } else {
            Some(icon as isize)
        }
    }

    unsafe fn install_icon(hwnd: HWND, which: usize, big: bool, new_icon: Option<isize>) {
        let Some(icon) = new_icon else {
            // Resource load failed: never send an empty HICON and never touch existing handles.
            return;
        };
        // WM_SETICON returns the previously active HICON. The first swap may return
        // tao's own handle; it is intentionally ignored and never destroyed.
        let _previous_window_icon =
            SendMessageW(hwnd, WM_SETICON, which, icon as isize);
        let mut destroy = |old: isize| {
            if old != 0 {
                unsafe {
                    DestroyIcon(old as HICON);
                }
            }
        };
        let mut guard = MAIN_WINDOW_ICONS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if big {
            guard.install_big(Some(icon), &mut destroy);
        } else {
            guard.install_small(Some(icon), &mut destroy);
        }
    }

    pub(super) fn apply(hwnd: isize, scale_factor_hint: Option<f64>) {
        if hwnd == 0 {
            return;
        }
        let hwnd_ptr = hwnd as HWND;
        unsafe {
            let hmodule = GetModuleHandleW(std::ptr::null());
            if hmodule.is_null() {
                return;
            }
            let window_dpi = GetDpiForWindow(hwnd_ptr);
            let target_dpi = resolve_target_dpi(window_dpi, scale_factor_hint);
            let big_width = resolve_icon_metric(
                GetSystemMetricsForDpi(SM_CXICON, target_dpi),
                FALLBACK_BIG_ICON_PX,
            );
            let big_height = resolve_icon_metric(
                GetSystemMetricsForDpi(SM_CYICON, target_dpi),
                FALLBACK_BIG_ICON_PX,
            );
            let small_width = resolve_icon_metric(
                GetSystemMetricsForDpi(SM_CXSMICON, target_dpi),
                FALLBACK_SMALL_ICON_PX,
            );
            let small_height = resolve_icon_metric(
                GetSystemMetricsForDpi(SM_CYSMICON, target_dpi),
                FALLBACK_SMALL_ICON_PX,
            );

            let big_icon = load_icon(hmodule, big_width, big_height);
            install_icon(hwnd_ptr, ICON_BIG, true, big_icon);

            let small_icon = load_icon(hmodule, small_width, small_height);
            install_icon(hwnd_ptr, ICON_SMALL, false, small_icon);
        }
    }

    pub(super) fn cleanup() {
        let mut destroy = |old: isize| {
            if old != 0 {
                unsafe {
                    DestroyIcon(old as HICON);
                }
            }
        };
        let mut guard = MAIN_WINDOW_ICONS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.cleanup(&mut destroy);
    }
}

/// Install the embedded PE icon resource at the window's real DPI as both
/// `ICON_BIG` and `ICON_SMALL`. Safe no-op for a null HWND or failed loads.
pub fn apply_main_window_icon(hwnd: isize, scale_factor_hint: Option<f64>) {
    if hwnd == 0 {
        return;
    }
    #[cfg(windows)]
    platform::apply(hwnd, scale_factor_hint);
    #[cfg(not(windows))]
    {
        let _ = scale_factor_hint;
    }
}

/// Release all module-owned `HICON` handles on application exit.
pub fn cleanup_main_window_icons() {
    #[cfg(windows)]
    platform::cleanup();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dpi_resolution_handles_hints_and_fallbacks() {
        assert_eq!(resolve_target_dpi(0, None), 96);
        assert_eq!(resolve_target_dpi(120, None), 120);
        assert_eq!(resolve_target_dpi(0, Some(1.0)), 96);
        assert_eq!(resolve_target_dpi(96, Some(1.25)), 120);
        assert_eq!(resolve_target_dpi(96, Some(1.5)), 144);
        assert_eq!(resolve_target_dpi(96, Some(2.0)), 192);
        // Invalid hints fall back to the window DPI, then to 96.
        assert_eq!(resolve_target_dpi(144, Some(f64::NAN)), 144);
        assert_eq!(resolve_target_dpi(144, Some(-1.0)), 144);
        assert_eq!(resolve_target_dpi(144, Some(0.0)), 144);
        assert_eq!(resolve_target_dpi(0, Some(f64::NAN)), 96);
        assert_eq!(resolve_target_dpi(0, Some(f64::INFINITY)), 96);
        assert_eq!(resolve_target_dpi(0, Some(-0.5)), 96);
        // Positive but tiny hints are clamped to the 96 DPI floor.
        assert_eq!(resolve_target_dpi(0, Some(0.25)), 96);
    }

    #[test]
    fn icon_metric_uses_positive_metrics_and_fallbacks() {
        assert_eq!(resolve_icon_metric(48, 32), 48);
        assert_eq!(resolve_icon_metric(24, 16), 24);
        assert_eq!(resolve_icon_metric(0, 32), 32);
        assert_eq!(resolve_icon_metric(-1, 32), 32);
        assert_eq!(resolve_icon_metric(0, 16), 16);
        assert_eq!(resolve_icon_metric(-8, 16), 16);
    }

    #[test]
    fn owned_icon_lifecycle_destroys_only_previous_owned_handles() {
        use std::cell::RefCell;

        let mut icons = OwnedMainWindowIcons::default();
        let destroyed = RefCell::new(Vec::<isize>::new());
        let mut destroy = |handle: isize| destroyed.borrow_mut().push(handle);

        // First install: window previously held an external tao handle (e.g. 999).
        // Only our new handle enters the slot; the external handle must not be destroyed.
        let external_tao_handle = 999isize;
        assert_ne!(external_tao_handle, 101);
        icons.install_big(Some(101), &mut destroy);
        icons.install_small(Some(201), &mut destroy);
        assert_eq!(icons.big, Some(101));
        assert_eq!(icons.small, Some(201));
        assert!(
            destroyed.borrow().is_empty(),
            "first install must not destroy any handle"
        );

        // Replacement returns/destroys only the previous module-owned handle.
        icons.install_big(Some(102), &mut destroy);
        assert_eq!(icons.big, Some(102));
        assert_eq!(*destroyed.borrow(), vec![101]);

        // Installing the same handle again must not self-destroy.
        icons.install_big(Some(102), &mut destroy);
        assert_eq!(icons.big, Some(102));
        assert_eq!(*destroyed.borrow(), vec![101]);

        // Load failure (None) keeps the existing owned handle intact.
        icons.install_big(None, &mut destroy);
        icons.install_small(None, &mut destroy);
        assert_eq!(icons.big, Some(102));
        assert_eq!(icons.small, Some(201));
        assert_eq!(*destroyed.borrow(), vec![101]);

        // Cleanup releases all remaining owned handles and is idempotent.
        icons.cleanup(&mut destroy);
        assert_eq!(icons.big, None);
        assert_eq!(icons.small, None);
        assert_eq!(*destroyed.borrow(), vec![101, 102, 201]);
        icons.cleanup(&mut destroy);
        assert_eq!(*destroyed.borrow(), vec![101, 102, 201]);
    }

    #[test]
    fn apply_with_null_hwnd_is_safe_noop() {
        apply_main_window_icon(0, None);
        apply_main_window_icon(0, Some(1.5));
        cleanup_main_window_icons();
        cleanup_main_window_icons();
    }
}
