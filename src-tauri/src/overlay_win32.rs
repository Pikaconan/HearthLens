//! Platform window tracking, overlay geometry, global cursor / mouse-wheel
//! observers and single-instance locks.
//!
//! Coordinate semantics (CRITICAL for Retina / HiDPI):
//! - Windows `GetClientRect + ClientToScreen`, `GetCursorPos` and
//!   `MSLLHOOKSTRUCT.pt` all report **physical pixels**. `WindowRect.is_logical`
//!   is therefore `false` on Windows and all Tauri positions/sizes must use
//!   `PhysicalPosition` / `PhysicalSize`.
//! - macOS `CGWindowBounds` and `CGEventGetLocation` report **global logical
//!   points** (top-left origin in the Quartz / CGEvent coordinate space).
//!   `WindowRect.is_logical` is `true` on macOS and all Tauri positions/sizes
//!   must use `LogicalPosition` / `LogicalSize`; the OS multiplies by the
//!   display's backing scale factor (2.0 on Retina).
//!
//! The pure mapping functions below are compiled and tested on every platform
//! so both scale 1.0 and Retina 2.0 behavior are verified in Windows CI too.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WindowRect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
    pub is_minimized: bool,
    pub is_foreground: bool,
    /// `true` when coordinates are logical points (macOS), `false` for physical
    /// pixels (Windows).
    pub is_logical: bool,
}

/// One Windows wheel notch (`WHEEL_DELTA`).
pub const MOUSE_WHEEL_NOTCH: i32 = 120;

/// Whether `get_cursor_pos()` / mouse wheel coordinates are global logical
/// points (macOS Quartz) instead of physical pixels (Windows).
pub const fn global_input_is_logical() -> bool {
    cfg!(target_os = "macos")
}

/// Tauri-independent overlay geometry derived from a [`WindowRect`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct OverlayGeometry {
    pub logical: bool,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// Convert a tracked Hearthstone window rect into exact Tauri placement input.
/// Logical coordinates must go through `LogicalPosition`/`LogicalSize` so the
/// OS applies the backing scale factor exactly once (no manual `* 2` on Retina).
pub fn overlay_geometry_for(rect: &WindowRect) -> OverlayGeometry {
    OverlayGeometry {
        logical: rect.is_logical,
        x: rect.x as f64,
        y: rect.y as f64,
        width: rect.width as f64,
        height: rect.height as f64,
    }
}

/// Apply a [`WindowRect`] to the Tauri overlay window using the coordinate
/// space declared by `rect.is_logical`.
pub fn apply_overlay_rect(window: &tauri::WebviewWindow, rect: &WindowRect) {
    if rect.width <= 0 || rect.height <= 0 {
        return;
    }
    if rect.is_logical {
        let _ = window.set_position(tauri::LogicalPosition::new(rect.x as f64, rect.y as f64));
        let _ = window.set_size(tauri::LogicalSize::new(
            rect.width as f64,
            rect.height as f64,
        ));
    } else {
        let _ = window.set_position(tauri::PhysicalPosition::new(rect.x, rect.y));
        let _ = window.set_size(tauri::PhysicalSize::new(
            rect.width as u32,
            rect.height as u32,
        ));
    }
}

/// Map a global cursor/wheel point into overlay-local **logical** coordinates.
///
/// Inputs:
/// - `gx`, `gy`: the global point. Physical pixels when `global_is_logical` is
///   `false` (Windows), global logical points when `true` (macOS Quartz).
/// - `overlay_pos_phys`, `overlay_size_phys`: Tauri `outer_position()` /
///   `outer_size()`, which are ALWAYS physical pixels on both platforms.
/// - `scale`: Tauri `scale_factor()` (backing scale, e.g. 2.0 on Retina).
///   Non-finite or `<= 0` values defensively fall back to `1.0`.
///
/// Returns `(rel_x, rel_y, inside)`.
///
/// Windows (`global_is_logical == false`):
/// - `inside = gx in [pos_x, pos_x + width] && gy in [pos_y, pos_y + height]`
/// - `rel_x = (gx - pos_x) / scale`, `rel_y = (gy - pos_y) / scale`
///
/// macOS (`global_is_logical == true`):
/// - First convert the physical overlay rect to logical points:
///   `ox = pos_x / scale`, `oy = pos_y / scale`, `ow = width / scale`,
///   `oh = height / scale`
/// - `rel_x = gx - ox`, `rel_y = gy - oy`
/// - `inside = rel_x in [0, ow] && rel_y in [0, oh]`
///
/// Negative secondary-display coordinates work in both branches because the
/// same affine relation is applied without clamping.
pub fn map_global_point_to_overlay_logical(
    gx: f64,
    gy: f64,
    global_is_logical: bool,
    overlay_pos_phys: (i32, i32),
    overlay_size_phys: (u32, u32),
    scale: f64,
) -> (f64, f64, bool) {
    if !gx.is_finite() || !gy.is_finite() {
        return (0.0, 0.0, false);
    }
    let scale = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };
    let pos_x = overlay_pos_phys.0 as f64;
    let pos_y = overlay_pos_phys.1 as f64;
    let width = overlay_size_phys.0 as f64;
    let height = overlay_size_phys.1 as f64;

    if global_is_logical {
        // Physical overlay rect -> logical points (divide by backing scale).
        let ox = pos_x / scale;
        let oy = pos_y / scale;
        let ow = width / scale;
        let oh = height / scale;
        let rel_x = gx - ox;
        let rel_y = gy - oy;
        let inside = rel_x >= 0.0 && rel_x <= ow && rel_y >= 0.0 && rel_y <= oh;
        (rel_x, rel_y, inside)
    } else {
        // Global point and overlay rect are both physical pixels; relative
        // offsets are converted to CSS/logical pixels for WebView events.
        let inside = gx >= pos_x
            && gx <= pos_x + width
            && gy >= pos_y
            && gy <= pos_y + height;
        let rel_x = (gx - pos_x) / scale;
        let rel_y = (gy - pos_y) / scale;
        (rel_x, rel_y, inside)
    }
}

/// Normalize macOS scroll wheel deltas into the Windows `WHEEL_DELTA = 120`
/// convention consumed by the overlay frontend (`scrollTop -= delta / 120 * 48`).
///
/// - Line-based wheel events (`is_continuous == false`): one notch (`±1`) maps
///   to `±120`.
/// - Trackpad / Magic Mouse continuous events: `pointDeltaAxis1` is in points;
///   scaling by `120 / 48 = 2.5` makes the frontend scroll exactly the reported
///   point distance.
/// - Clamped to `±2400` to avoid pathological event bursts.
pub fn map_wheel_delta_macos(is_continuous: bool, line_delta: i64, point_delta: i64) -> i32 {
    let raw = if is_continuous {
        if point_delta != 0 {
            (point_delta as f64) * 2.5
        } else {
            (line_delta as f64) * 120.0
        }
    } else {
        (line_delta as f64) * 120.0
    };
    if !raw.is_finite() {
        return 0;
    }
    let rounded = raw.round();
    if rounded == 0.0 {
        0
    } else {
        rounded.clamp(-2400.0, 2400.0) as i32
    }
}

/// Derive the install directory from a macOS Hearthstone executable path.
///
/// `.../Hearthstone.app/Contents/MacOS/Hearthstone` -> directory containing the
/// `.app` bundle (e.g. `/Applications/Hearthstone` for
/// `/Applications/Hearthstone/Hearthstone.app/...`, or `/Applications` when the
/// bundle lives directly in `/Applications`).
pub fn install_dir_from_macos_exe_path(exe_path: &str) -> Option<std::path::PathBuf> {
    use std::path::Path;
    let path = Path::new(exe_path);
    if path.as_os_str().is_empty() {
        return None;
    }
    let mut current = path.parent();
    while let Some(dir) = current {
        let is_app_bundle = dir
            .file_name()
            .and_then(|name| name.to_str())
            .map(|name| name.ends_with(".app"))
            .unwrap_or(false);
        if is_app_bundle {
            return dir.parent().map(|parent| parent.to_path_buf());
        }
        current = dir.parent();
    }
    path.parent().map(|parent| parent.to_path_buf())
}

/// Snapshot of one macOS Quartz window candidate (cross-platform data shape
/// so Windows CI can unit-test the selection/minimized liveness logic).
#[derive(Debug, Clone, PartialEq)]
pub struct MacWindowCandidate {
    pub owner: String,
    pub layer: i32,
    pub pid: u32,
    pub window_number: i32,
    pub onscreen: bool,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// Match the Hearthstone window owner (English or Simplified Chinese client).
pub fn is_hearthstone_owner(owner: &str) -> bool {
    owner.eq_ignore_ascii_case("Hearthstone") || owner == "炉石传说"
}

/// Choose the main Hearthstone window from Quartz candidates.
///
/// `onscreen` windows always win over off-screen/minimized windows; within
/// each group the largest valid window (layer 0, >= 200x150) is picked.
/// Off-screen/minimized windows are still returned so callers can distinguish
/// "minimized / other Space" from "process exited".
pub fn select_macos_hearthstone_window(
    candidates: &[MacWindowCandidate],
) -> Option<MacWindowCandidate> {
    let mut best_onscreen: Option<&MacWindowCandidate> = None;
    let mut best_offscreen: Option<&MacWindowCandidate> = None;
    let mut best_onscreen_area = 0.0f64;
    let mut best_offscreen_area = 0.0f64;
    for candidate in candidates {
        if !is_hearthstone_owner(&candidate.owner) || candidate.layer != 0 {
            continue;
        }
        if candidate.pid == 0 || candidate.window_number == 0 {
            continue;
        }
        let width = candidate.width;
        let height = candidate.height;
        if !width.is_finite()
            || !height.is_finite()
            || !candidate.x.is_finite()
            || !candidate.y.is_finite()
            || width < 200.0
            || height < 150.0
        {
            continue;
        }
        let area = width * height;
        if candidate.onscreen {
            if best_onscreen.is_none() || area > best_onscreen_area {
                best_onscreen_area = area;
                best_onscreen = Some(candidate);
            }
        } else if best_offscreen.is_none() || area > best_offscreen_area {
            best_offscreen_area = area;
            best_offscreen = Some(candidate);
        }
    }
    best_onscreen.or(best_offscreen).cloned()
}

/// Whether a macOS executable path belongs to the Hearthstone game client.
pub fn is_hearthstone_process_path(path: &str) -> bool {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.ends_with("/hearthstone.app/contents/macos/hearthstone") {
        return true;
    }
    if let Some(name) = std::path::Path::new(trimmed)
        .file_name()
        .and_then(|name| name.to_str())
    {
        if name.eq_ignore_ascii_case("Hearthstone") && lower.contains("hearthstone.app") {
            return true;
        }
    }
    false
}

/// One overlay-follow sample reused by the 200ms background poll: combines the
/// window rect and own-process foreground flag so NSWorkspace is queried once.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HearthstoneWindowSample {
    pub rect: Option<WindowRect>,
    pub self_foreground: bool,
}

#[cfg(target_os = "windows")]
mod imp {
    use super::WindowRect;
    use std::path::PathBuf;
    use std::sync::mpsc::Sender;
    use std::sync::OnceLock;
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, HANDLE, HWND, LPARAM, LRESULT, POINT,
        RECT, WPARAM,
    };
    use windows::Win32::Graphics::Gdi::ClientToScreen;
    use windows::Win32::System::Threading::{
        CreateMutexW, OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        BringWindowToTop, CallNextHookEx, DispatchMessageW, FindWindowW, GetClientRect,
        GetCursorPos, GetForegroundWindow, GetMessageW, GetWindowThreadProcessId, IsIconic,
        SetForegroundWindow, SetWindowsHookExW, ShowWindow, TranslateMessage, HHOOK, MSG,
        MSLLHOOKSTRUCT, SW_RESTORE, SW_SHOW, WH_MOUSE_LL, WM_MOUSEWHEEL,
    };

    static WHEEL_TX: OnceLock<std::sync::Mutex<Option<Sender<(i32, i32, i32)>>>> = OnceLock::new();

    unsafe extern "system" fn low_level_mouse_proc(
        code: i32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        if code >= 0 && wparam.0 as u32 == WM_MOUSEWHEEL {
            let info = &*(lparam.0 as *const MSLLHOOKSTRUCT);
            let delta = ((info.mouseData >> 16) as u16) as i16 as i32;
            if let Some(lock) = WHEEL_TX.get() {
                if let Ok(guard) = lock.lock() {
                    if let Some(tx) = guard.as_ref() {
                        let _ = tx.send((info.pt.x, info.pt.y, delta));
                    }
                }
            }
        }
        CallNextHookEx(HHOOK::default(), code, wparam, lparam)
    }

    /// Spawn a dedicated Win32 message-pump thread that observes `WM_MOUSEWHEEL` events
    /// without blocking or consuming them, so click-through overlay panels can scroll smoothly.
    pub fn start_mouse_wheel_observer(tx: Sender<(i32, i32, i32)>) {
        let cell = WHEEL_TX.get_or_init(|| std::sync::Mutex::new(None));
        if let Ok(mut guard) = cell.lock() {
            *guard = Some(tx);
        }
        std::thread::spawn(|| unsafe {
            let hook = SetWindowsHookExW(WH_MOUSE_LL, Some(low_level_mouse_proc), None, 0);
            if hook.is_err() {
                return;
            }
            let mut msg = MSG::default();
            while GetMessageW(&mut msg, HWND::default(), 0, 0).as_bool() {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        });
    }

    fn to_wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn find_hearthstone_hwnd() -> Option<HWND> {
        let class_name = to_wide("UnityWndClass");
        let titles = ["炉石传说", "Hearthstone"];
        for title in titles {
            let title_w = to_wide(title);
            let hwnd =
                unsafe { FindWindowW(PCWSTR(class_name.as_ptr()), PCWSTR(title_w.as_ptr())) };
            if let Ok(h) = hwnd {
                if !h.0.is_null() {
                    return Some(h);
                }
            }
        }
        None
    }

    /// Return the live Hearthstone window handle (`HWND`) and process ID (`PID`).
    pub fn find_hearthstone_hwnd_and_pid() -> Option<(isize, u32)> {
        let hwnd = find_hearthstone_hwnd()?;
        let mut pid: u32 = 0;
        unsafe {
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
        }
        if pid == 0 {
            return None;
        }
        Some((hwnd.0 as isize, pid))
    }

    /// Resolve the running Hearthstone executable's parent directory (e.g. `C:\Program Files (x86)\Hearthstone`).
    pub fn find_hearthstone_install_dir() -> Option<PathBuf> {
        let hwnd = find_hearthstone_hwnd()?;
        let mut pid: u32 = 0;
        unsafe {
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
        }
        if pid == 0 {
            return None;
        }
        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
        let mut buf = vec![0u16; 1024];
        let mut size = buf.len() as u32;
        let ok = unsafe {
            QueryFullProcessImageNameW(handle, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut size)
        }
        .is_ok();
        let _ = unsafe { CloseHandle(handle) };
        if !ok || size == 0 {
            return None;
        }
        let exe_path = String::from_utf16_lossy(&buf[..size as usize]);
        PathBuf::from(exe_path).parent().map(|p| p.to_path_buf())
    }

    pub fn find_hearthstone_window() -> Option<WindowRect> {
        let hwnd = find_hearthstone_hwnd()?;
        let is_minimized = unsafe { IsIconic(hwnd).as_bool() };
        let fg = unsafe { GetForegroundWindow() };
        let is_foreground = fg == hwnd;

        let mut client_rect = RECT::default();
        if unsafe { GetClientRect(hwnd, &mut client_rect) }.is_err() {
            return None;
        }
        let mut top_left = POINT {
            x: client_rect.left,
            y: client_rect.top,
        };
        let _ = unsafe { ClientToScreen(hwnd, &mut top_left) };

        let width = (client_rect.right - client_rect.left).max(0);
        let height = (client_rect.bottom - client_rect.top).max(0);
        if width == 0 || height == 0 {
            return None;
        }

        Some(WindowRect {
            x: top_left.x,
            y: top_left.y,
            width,
            height,
            is_minimized,
            is_foreground,
            // Windows reports physical pixels; never treat them as logical points.
            is_logical: false,
        })
    }

    pub fn is_window_foreground(raw_hwnd: isize) -> bool {
        let fg = unsafe { GetForegroundWindow() };
        fg.0 as isize == raw_hwnd
    }

    /// Restore (if minimized) and bring the Hearthstone game window to the foreground.
    /// Returns `Some(WindowRect)` when Hearthstone is running, or `None` if not found.
    pub fn focus_hearthstone_window() -> Option<WindowRect> {
        let hwnd = find_hearthstone_hwnd()?;
        unsafe {
            if IsIconic(hwnd).as_bool() {
                let _ = ShowWindow(hwnd, SW_RESTORE);
            }
            let _ = BringWindowToTop(hwnd);
            let _ = SetForegroundWindow(hwnd);
        }
        find_hearthstone_window()
    }

    pub fn get_cursor_pos() -> Option<(i32, i32)> {
        let mut pt = POINT::default();
        if unsafe { GetCursorPos(&mut pt) }.is_ok() {
            Some((pt.x, pt.y))
        } else {
            None
        }
    }

    pub fn macos_accessibility_granted() -> bool {
        true
    }

    pub fn macos_screen_recording_granted() -> bool {
        true
    }

    pub fn is_own_process_frontmost() -> bool {
        false
    }

    pub fn sample_hearthstone_window() -> super::HearthstoneWindowSample {
        super::HearthstoneWindowSample {
            rect: find_hearthstone_window(),
            self_foreground: false,
        }
    }

    pub fn ensure_mouse_wheel_observer_running() -> bool {
        false
    }

    pub struct SingleInstanceGuard {
        handles: Vec<HANDLE>,
    }

    impl Drop for SingleInstanceGuard {
        fn drop(&mut self) {
            for handle in self.handles.drain(..) {
                if !handle.is_invalid() {
                    unsafe {
                        let _ = CloseHandle(handle);
                    }
                }
            }
        }
    }

    pub fn focus_existing_window() {
        let titles = [
            "HearthLens 炉镜 — 炉石传说记牌器",
            "HearthLens",
            "HSBuddy — 炉石传说记牌器",
            "HSBuddy",
        ];
        for title in titles {
            let title_w = to_wide(title);
            if let Ok(hwnd) = unsafe { FindWindowW(PCWSTR::null(), PCWSTR(title_w.as_ptr())) } {
                if !hwnd.0.is_null() {
                    unsafe {
                        if IsIconic(hwnd).as_bool() {
                            let _ = ShowWindow(hwnd, SW_RESTORE);
                        } else {
                            let _ = ShowWindow(hwnd, SW_SHOW);
                        }
                        let _ = BringWindowToTop(hwnd);
                        let _ = SetForegroundWindow(hwnd);
                    }
                    return;
                }
            }
        }
    }

    fn create_single_instance_mutex(mutex_name: &str) -> Option<HANDLE> {
        let name_w = to_wide(mutex_name);
        let handle = unsafe { CreateMutexW(None, false, PCWSTR(name_w.as_ptr())) }.ok()?;
        let already_exists = unsafe { GetLastError() } == ERROR_ALREADY_EXISTS;
        if already_exists {
            unsafe {
                let _ = CloseHandle(handle);
            }
            return None;
        }
        Some(handle)
    }

    pub fn acquire_single_instance_named(mutex_name: &str) -> Option<SingleInstanceGuard> {
        let handle = create_single_instance_mutex(mutex_name)?;
        Some(SingleInstanceGuard {
            handles: vec![handle],
        })
    }

    /// Acquire every mutex in `mutex_names`; if any already exists, release all acquired
    /// handles and return `None` so two instances (including mixed old/new versions) can
    /// never run concurrently.
    pub fn acquire_single_instance_group(mutex_names: &[&str]) -> Option<SingleInstanceGuard> {
        let mut handles = Vec::with_capacity(mutex_names.len());
        for name in mutex_names {
            match create_single_instance_mutex(name) {
                Some(handle) => handles.push(handle),
                None => {
                    // Dropping the guard closes every mutex acquired so far.
                    drop(SingleInstanceGuard { handles });
                    return None;
                }
            }
        }
        Some(SingleInstanceGuard { handles })
    }

    /// Acquire the global HearthLens single-instance lock, holding both the current
    /// mutex name and the legacy HSBuddy name so mixed old/new installs cannot double-run.
    /// If another instance is already running, brings its main window to the foreground.
    pub fn acquire_single_instance() -> Option<SingleInstanceGuard> {
        const MUTEX_NAMES: [&str; 2] = [
            "Local\\HearthLens_SingleInstance_Mutex_v1",
            "Local\\HSBuddy_SingleInstance_Mutex_v1",
        ];
        let guard = acquire_single_instance_group(&MUTEX_NAMES);
        if guard.is_none() {
            focus_existing_window();
        }
        guard
    }
}

#[cfg(target_os = "macos")]
mod imp {
    use super::{
        install_dir_from_macos_exe_path, is_hearthstone_owner, is_hearthstone_process_path,
        map_wheel_delta_macos, select_macos_hearthstone_window, HearthstoneWindowSample,
        MacWindowCandidate, WindowRect,
    };
    use std::ffi::{c_char, c_void};
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicBool, AtomicPtr, Ordering};
    use std::sync::mpsc::Sender;
    use std::sync::{Mutex, OnceLock};

    type CFTypeRef = *const c_void;
    type CFStringRef = *const c_void;
    type CFArrayRef = *const c_void;
    type CFDictionaryRef = *const c_void;
    type CFNumberRef = *const c_void;
    type CFMachPortRef = *mut c_void;
    type CFRunLoopSourceRef = *mut c_void;
    type CFRunLoopRef = *mut c_void;
    type CGEventRef = *const c_void;
    type CGEventTapProxy = *mut c_void;

    /// kCGWindowListOptionAll (0): includes minimized and other-Space windows
    /// so a running Hearthstone is never mistaken for a closed process.
    const K_CG_WINDOW_LIST_OPTION_ALL: u32 = 0;
    const K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS: u32 = 1 << 4;
    /// Kept for `CGWindowListCopyWindowInfo` calls that explicitly filter later.
    const K_CG_NULL_WINDOW_ID: u32 = 0;
    const K_CG_SESSION_EVENT_TAP: u32 = 1;
    const K_CG_HEAD_INSERT_EVENT_TAP: u32 = 0;
    const K_CG_EVENT_TAP_OPTION_LISTEN_ONLY: u32 = 1;
    const K_CG_EVENT_SCROLL_WHEEL: u32 = 22;
    const K_CG_EVENT_FIELD_IS_CONTINUOUS: u32 = 88;
    const K_CG_SCROLL_WHEEL_EVENT_DELTA_AXIS1: u32 = 11;
    const K_CG_SCROLL_WHEEL_EVENT_POINT_DELTA_AXIS1: u32 = 96;
    const K_CG_EVENT_TAP_DISABLED_BY_TIMEOUT: u32 = 0xFFFF_FFFE;
    const K_CG_EVENT_TAP_DISABLED_BY_USER_INPUT: u32 = 0xFFFF_FFFF;
    const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
    const K_CF_NUMBER_SINT32_TYPE: i32 = 3;

    #[repr(C)]
    #[derive(Debug, Clone, Copy, Default)]
    struct CGPoint {
        x: f64,
        y: f64,
    }

    #[repr(C)]
    #[derive(Debug, Clone, Copy, Default)]
    struct CGSize {
        width: f64,
        height: f64,
    }

    #[repr(C)]
    #[derive(Debug, Clone, Copy, Default)]
    struct CGRect {
        origin: CGPoint,
        size: CGSize,
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        static kCFRunLoopCommonModes: CFStringRef;
        fn CFRelease(cf: CFTypeRef);
        fn CFArrayGetCount(array: CFArrayRef) -> isize;
        fn CFArrayGetValueAtIndex(array: CFArrayRef, idx: isize) -> *const c_void;
        fn CFDictionaryGetValue(dict: CFDictionaryRef, key: *const c_void) -> *const c_void;
        fn CFNumberGetValue(number: CFNumberRef, the_type: i32, value_ptr: *mut c_void) -> u8;
        fn CFBooleanGetValue(boolean: CFTypeRef) -> u8;
        fn CFStringGetCString(
            string: CFStringRef,
            buffer: *mut c_char,
            buffer_size: isize,
            encoding: u32,
        ) -> u8;
        fn CFMachPortCreateRunLoopSource(
            allocator: *const c_void,
            port: CFMachPortRef,
            order: isize,
        ) -> CFRunLoopSourceRef;
        fn CFRunLoopGetCurrent() -> CFRunLoopRef;
        fn CFRunLoopAddSource(run_loop: CFRunLoopRef, source: CFRunLoopSourceRef, mode: CFStringRef);
        fn CFRunLoopRun();
    }

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        static kCGWindowOwnerName: CFStringRef;
        static kCGWindowLayer: CFStringRef;
        static kCGWindowOwnerPID: CFStringRef;
        static kCGWindowBounds: CFStringRef;
        static kCGWindowNumber: CFStringRef;
        static kCGWindowIsOnscreen: CFStringRef;
        fn CGWindowListCopyWindowInfo(option: u32, relative_to_window: u32) -> CFArrayRef;
        fn CGRectMakeWithDictionaryRepresentation(
            dictionary: CFDictionaryRef,
            rect: *mut CGRect,
        ) -> u8;
        fn CGPreflightScreenCaptureAccess() -> u8;
        fn CGEventCreate(event: CGEventRef) -> CGEventRef;
        fn CGEventGetLocation(event: CGEventRef) -> CGPoint;
        fn CGEventGetIntegerValueField(event: CGEventRef, field: u32) -> i64;
        fn CGEventTapCreate(
            tap: u32,
            place: u32,
            options: u32,
            events_of_interest: u64,
            callback: CGEventTapCallBack,
            user_info: *mut c_void,
        ) -> CFMachPortRef;
        fn CGEventTapEnable(tap: CFMachPortRef, enable: bool);
    }

    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn AXIsProcessTrusted() -> u8;
    }

    #[link(name = "AppKit", kind = "framework")]
    extern "C" {}

    #[link(name = "objc")]
    extern "C" {
        fn objc_getClass(name: *const c_char) -> *mut c_void;
        fn sel_registerName(name: *const c_char) -> *mut c_void;
        fn objc_autoreleasePoolPush() -> *mut c_void;
        fn objc_autoreleasePoolPop(pool: *mut c_void);
        /// Only ever called through typed trans-mutes matching the exact
        /// selector signature (Apple Silicon arm64 forbids raw variadic calls).
        fn objc_msgSend();
    }

    #[link(name = "proc")]
    extern "C" {
        fn proc_pidpath(pid: i32, buffer: *mut c_void, buffersize: u32) -> i32;
        fn proc_listallpids(buffer: *mut c_void, buffersize: i32) -> i32;
    }

    type CGEventTapCallBack = extern "C" fn(
        proxy: CGEventTapProxy,
        event_type: u32,
        event: CGEventRef,
        user_info: *mut c_void,
    ) -> CGEventRef;

    static WHEEL_TX: OnceLock<Mutex<Option<Sender<(i32, i32, i32)>>>> = OnceLock::new();
    static TAP_PORT: AtomicPtr<c_void> = AtomicPtr::new(std::ptr::null_mut());
    static WHEEL_THREAD_ALIVE: AtomicBool = AtomicBool::new(false);
    static WHEEL_ENSURE_LOCK: Mutex<()> = Mutex::new(());

    /// Transmute `objc_msgSend` to an exact typed function pointer. Every call
    /// site below uses a signature matching the Objective-C selector
    /// parameter and return types exactly (mandatory on arm64).
    macro_rules! msg_send {
        ($fnty:ty, $recv:expr, $sel:expr $(, $arg:expr)*) => {{
            let raw: *const () = objc_msgSend as *const ();
            let f: $fnty = std::mem::transmute(raw);
            f($recv, $sel $(, $arg)*)
        }};
    }

    fn sel(name: &[u8]) -> *mut c_void {
        debug_assert!(name.last() == Some(&0));
        unsafe { sel_registerName(name.as_ptr() as *const c_char) }
    }

    /// Query NSWorkspace inside a local autorelease pool (background polling
    /// must not accumulate autoreleased objects).
    fn frontmost_pid() -> Option<u32> {
        unsafe {
            let pool = objc_autoreleasePoolPush();
            let result = frontmost_pid_inner();
            objc_autoreleasePoolPop(pool);
            result
        }
    }

    unsafe fn frontmost_pid_inner() -> Option<u32> {
        let class = objc_getClass(b"NSWorkspace\0".as_ptr() as *const c_char);
        if class.is_null() {
            return None;
        }
        let shared_sel = sel(b"sharedWorkspace\0");
        let workspace: *mut c_void = msg_send!(
            extern "C" fn(*mut c_void, *mut c_void) -> *mut c_void,
            class,
            shared_sel
        );
        if workspace.is_null() {
            return None;
        }
        let app_sel = sel(b"frontmostApplication\0");
        let app: *mut c_void = msg_send!(
            extern "C" fn(*mut c_void, *mut c_void) -> *mut c_void,
            workspace,
            app_sel
        );
        if app.is_null() {
            return None;
        }
        let pid_sel = sel(b"processIdentifier\0");
        let pid: i32 = msg_send!(
            extern "C" fn(*mut c_void, *mut c_void) -> i32,
            app,
            pid_sel
        );
        if pid > 0 {
            Some(pid as u32)
        } else {
            None
        }
    }

    fn dict_number(dict: CFDictionaryRef, key: CFStringRef) -> Option<i32> {
        unsafe {
            let value = CFDictionaryGetValue(dict, key as *const c_void) as CFNumberRef;
            if value.is_null() {
                return None;
            }
            let mut out: i32 = 0;
            if CFNumberGetValue(
                value,
                K_CF_NUMBER_SINT32_TYPE,
                (&mut out as *mut i32).cast::<c_void>(),
            ) != 0
            {
                Some(out)
            } else {
                None
            }
        }
    }

    fn dict_bool(dict: CFDictionaryRef, key: CFStringRef) -> bool {
        unsafe {
            let value = CFDictionaryGetValue(dict, key as *const c_void);
            !value.is_null() && CFBooleanGetValue(value) != 0
        }
    }

    fn dict_string(dict: CFDictionaryRef, key: CFStringRef) -> Option<String> {
        unsafe {
            // Get Rule: value is borrowed from the dictionary, never released.
            let value = CFDictionaryGetValue(dict, key as *const c_void) as CFStringRef;
            if value.is_null() {
                return None;
            }
            let mut buffer = [0i8; 512];
            if CFStringGetCString(
                value,
                buffer.as_mut_ptr() as *mut c_char,
                buffer.len() as isize,
                K_CF_STRING_ENCODING_UTF8,
            ) == 0
            {
                return None;
            }
            let bytes: Vec<u8> = buffer
                .iter()
                .take_while(|&&byte| byte != 0)
                .map(|&byte| byte as u8)
                .collect();
            String::from_utf8(bytes).ok()
        }
    }

    /// Snapshot every relevant window (including minimized / other-Space ones).
    /// The returned CFArray is owned by us and released exactly once; all
    /// dictionary values follow the Get Rule and are never released.
    fn list_windows() -> Vec<MacWindowCandidate> {
        let mut entries = Vec::new();
        unsafe {
            let array = CGWindowListCopyWindowInfo(
                K_CG_WINDOW_LIST_OPTION_ALL | K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS,
                K_CG_NULL_WINDOW_ID,
            );
            if array.is_null() {
                return entries;
            }
            let count = CFArrayGetCount(array);
            for index in 0..count {
                let dict = CFArrayGetValueAtIndex(array, index) as CFDictionaryRef;
                if dict.is_null() {
                    continue;
                }
                let Some(owner) = dict_string(dict, kCGWindowOwnerName) else {
                    continue;
                };
                if !is_hearthstone_owner(&owner) {
                    continue;
                }
                let layer = dict_number(dict, kCGWindowLayer).unwrap_or(0);
                let pid = dict_number(dict, kCGWindowOwnerPID).unwrap_or(0);
                let window_number = dict_number(dict, kCGWindowNumber).unwrap_or(0);
                let onscreen = dict_bool(dict, kCGWindowIsOnscreen);
                // kCGWindowBounds is itself a CFDictionary with X/Y/Width/Height
                // keys; Get Rule: borrowed from the window dictionary.
                let bounds_dict =
                    CFDictionaryGetValue(dict, kCGWindowBounds as *const c_void) as CFDictionaryRef;
                if bounds_dict.is_null() || pid <= 0 {
                    continue;
                }
                let mut bounds = CGRect::default();
                if CGRectMakeWithDictionaryRepresentation(bounds_dict, &mut bounds) == 0 {
                    continue;
                }
                entries.push(MacWindowCandidate {
                    owner,
                    layer,
                    pid: pid as u32,
                    window_number,
                    onscreen,
                    x: bounds.origin.x,
                    y: bounds.origin.y,
                    width: bounds.size.width,
                    height: bounds.size.height,
                });
            }
            // The CFArray returned by CGWindowListCopyWindowInfo is owned.
            CFRelease(array as CFTypeRef);
        }
        entries
    }

    fn find_hearthstone_process_pid() -> Option<u32> {
        unsafe {
            let max_count = proc_listallpids(std::ptr::null_mut(), 0);
            if max_count <= 0 {
                return None;
            }
            let mut pids = vec![0i32; (max_count as usize).saturating_add(64)];
            let count = proc_listallpids(
                pids.as_mut_ptr().cast::<c_void>(),
                (pids.len() * std::mem::size_of::<i32>()) as i32,
            );
            if count <= 0 {
                return None;
            }
            let filled = (count as usize).min(pids.len());
            pids.truncate(filled);
            let self_pid = std::process::id() as i32;
            for pid in pids {
                if pid <= 0 || pid == self_pid {
                    continue;
                }
                let mut buffer = vec![0u8; 4096];
                let len = proc_pidpath(
                    pid,
                    buffer.as_mut_ptr().cast::<c_void>(),
                    buffer.len() as u32,
                );
                if len <= 0 {
                    continue;
                }
                let exe_path = String::from_utf8_lossy(&buffer[..len as usize]);
                if is_hearthstone_process_path(&exe_path) {
                    return Some(pid as u32);
                }
            }
            None
        }
    }

    fn find_hearthstone_pid() -> Option<u32> {
        if let Some(entry) = select_macos_hearthstone_window(&list_windows()) {
            return Some(entry.pid);
        }
        find_hearthstone_process_pid()
    }

    fn sample_internal() -> HearthstoneWindowSample {
        let entries = list_windows();
        let best = select_macos_hearthstone_window(&entries);
        // Single NSWorkspace query reused for both Hearthstone-foreground and
        // own-process-foreground detection (wrapped in an autorelease pool).
        let front = frontmost_pid();
        let self_pid = std::process::id();
        let self_foreground = matches!(front, Some(pid) if pid == self_pid);
        let rect = best
            .map(|entry| {
                let is_foreground =
                    matches!(front, Some(pid) if pid == entry.pid || pid == self_pid);
                WindowRect {
                    x: entry.x.round() as i32,
                    y: entry.y.round() as i32,
                    width: entry.width.round().max(0.0) as i32,
                    height: entry.height.round().max(0.0) as i32,
                    // Off-screen / minimized windows keep a rect but report
                    // minimized so the overlay hides without resetting tracking.
                    is_minimized: !entry.onscreen,
                    is_foreground,
                    // Quartz window bounds are global logical points.
                    is_logical: true,
                }
            })
            .filter(|rect| rect.width > 0 && rect.height > 0);
        HearthstoneWindowSample {
            rect,
            self_foreground,
        }
    }

    pub fn sample_hearthstone_window() -> HearthstoneWindowSample {
        sample_internal()
    }

    pub fn find_hearthstone_window() -> Option<WindowRect> {
        sample_internal().rect
    }

    pub fn find_hearthstone_hwnd_and_pid() -> Option<(isize, u32)> {
        // Prefer the window id, but fall back to process liveness when the
        // window is minimized / on another Space / temporarily not listed.
        // Only a truly exited Hearthstone process returns None.
        if let Some(entry) = select_macos_hearthstone_window(&list_windows()) {
            return Some((entry.window_number as isize, entry.pid));
        }
        find_hearthstone_process_pid().map(|pid| (0, pid))
    }

    pub fn find_hearthstone_install_dir() -> Option<PathBuf> {
        let pid = find_hearthstone_pid()?;
        let mut buffer = vec![0u8; 4096];
        let len = unsafe {
            proc_pidpath(
                pid as i32,
                buffer.as_mut_ptr().cast::<c_void>(),
                buffer.len() as u32,
            )
        };
        if len <= 0 {
            return None;
        }
        let exe_path = String::from_utf8_lossy(&buffer[..len as usize]).to_string();
        install_dir_from_macos_exe_path(&exe_path)
    }

    pub fn is_window_foreground(_raw_hwnd: isize) -> bool {
        false
    }

    /// Best-effort foregrounding of Hearthstone. AppKit activation must run on
    /// the main thread, so background callers simply refresh the window rect.
    pub fn focus_hearthstone_window() -> Option<WindowRect> {
        find_hearthstone_window()
    }

    pub fn get_cursor_pos() -> Option<(i32, i32)> {
        unsafe {
            let event = CGEventCreate(std::ptr::null());
            if event.is_null() {
                return None;
            }
            let point = CGEventGetLocation(event);
            CFRelease(event as CFTypeRef);
            if !point.x.is_finite() || !point.y.is_finite() {
                return None;
            }
            // Global logical points (Quartz top-left origin).
            Some((point.x.round() as i32, point.y.round() as i32))
        }
    }

    pub fn macos_accessibility_granted() -> bool {
        unsafe { AXIsProcessTrusted() != 0 }
    }

    pub fn macos_screen_recording_granted() -> bool {
        unsafe { CGPreflightScreenCaptureAccess() != 0 }
    }

    pub fn is_own_process_frontmost() -> bool {
        frontmost_pid() == Some(std::process::id())
    }

    extern "C" fn mouse_wheel_tap_callback(
        _proxy: CGEventTapProxy,
        event_type: u32,
        event: CGEventRef,
        _user_info: *mut c_void,
    ) -> CGEventRef {
        if event_type == K_CG_EVENT_TAP_DISABLED_BY_TIMEOUT
            || event_type == K_CG_EVENT_TAP_DISABLED_BY_USER_INPUT
        {
            let port = TAP_PORT.load(Ordering::Relaxed);
            if !port.is_null() {
                unsafe { CGEventTapEnable(port, true) };
            }
            return event;
        }
        if event.is_null() {
            return event;
        }
        unsafe {
            let continuous = CGEventGetIntegerValueField(event, K_CG_EVENT_FIELD_IS_CONTINUOUS) != 0;
            let line_delta =
                CGEventGetIntegerValueField(event, K_CG_SCROLL_WHEEL_EVENT_DELTA_AXIS1);
            let point_delta =
                CGEventGetIntegerValueField(event, K_CG_SCROLL_WHEEL_EVENT_POINT_DELTA_AXIS1);
            let delta = map_wheel_delta_macos(continuous, line_delta, point_delta);
            if delta != 0 {
                let point = CGEventGetLocation(event);
                if point.x.is_finite() && point.y.is_finite() {
                    if let Some(lock) = WHEEL_TX.get() {
                        if let Ok(guard) = lock.lock() {
                            if let Some(tx) = guard.as_ref() {
                                let _ = tx.send((
                                    point.x.round() as i32,
                                    point.y.round() as i32,
                                    delta,
                                ));
                            }
                        }
                    }
                }
            }
        }
        event
    }

    fn wheel_observer_thread() {
        unsafe {
            let mask: u64 = 1u64 << K_CG_EVENT_SCROLL_WHEEL;
            let tap = CGEventTapCreate(
                K_CG_SESSION_EVENT_TAP,
                K_CG_HEAD_INSERT_EVENT_TAP,
                K_CG_EVENT_TAP_OPTION_LISTEN_ONLY,
                mask,
                mouse_wheel_tap_callback,
                std::ptr::null_mut(),
            );
            if tap.is_null() {
                crate::app_log::warn(
                    "overlay",
                    "无法创建全局滚轮监听（缺少辅助功能权限，可在「系统设置 → 隐私与安全性 → 辅助功能」中授权），已跳过穿透滚轮转发",
                );
                WHEEL_THREAD_ALIVE.store(false, Ordering::SeqCst);
                return;
            }
            TAP_PORT.store(tap, Ordering::SeqCst);
            let source = CFMachPortCreateRunLoopSource(std::ptr::null(), tap, 0);
            if source.is_null() {
                TAP_PORT.store(std::ptr::null_mut(), Ordering::SeqCst);
                CFRelease(tap as CFTypeRef);
                WHEEL_THREAD_ALIVE.store(false, Ordering::SeqCst);
                return;
            }
            let run_loop = CFRunLoopGetCurrent();
            CFRunLoopAddSource(run_loop, source, kCFRunLoopCommonModes);
            CGEventTapEnable(tap, true);
            CFRunLoopRun();
            // Only reached if the run loop is stopped externally.
            TAP_PORT.store(std::ptr::null_mut(), Ordering::SeqCst);
            CFRelease(source as CFTypeRef);
            CFRelease(tap as CFTypeRef);
            WHEEL_THREAD_ALIVE.store(false, Ordering::SeqCst);
        }
    }

    /// Idempotently ensure the listen-only scroll-wheel tap is running.
    /// Called at startup and again when the user grants Accessibility and
    /// refreshes capabilities: if a previous attempt exited because the tap
    /// could not be created, this spawns a fresh observer exactly once.
    pub fn ensure_mouse_wheel_observer_running() -> bool {
        let _guard = WHEEL_ENSURE_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if WHEEL_THREAD_ALIVE.load(Ordering::SeqCst) {
            return true;
        }
        let has_sender = WHEEL_TX
            .get()
            .and_then(|slot| slot.lock().ok().map(|guard| guard.is_some()))
            .unwrap_or(false);
        if !has_sender {
            return false;
        }
        WHEEL_THREAD_ALIVE.store(true, Ordering::SeqCst);
        let spawn = std::thread::Builder::new()
            .name("hearthlens-mouse-wheel".into())
            .spawn(wheel_observer_thread);
        if spawn.is_err() {
            WHEEL_THREAD_ALIVE.store(false, Ordering::SeqCst);
            return false;
        }
        true
    }

    /// Observe global scroll wheel events with a listen-only CGEventTap.
    /// Missing Accessibility permission makes `CGEventTapCreate` return NULL:
    /// we log a single warning and exit the thread gracefully (never panic).
    pub fn start_mouse_wheel_observer(tx: Sender<(i32, i32, i32)>) {
        let slot = WHEEL_TX.get_or_init(|| Mutex::new(None));
        if let Ok(mut guard) = slot.lock() {
            *guard = Some(tx);
        }
        let _ = ensure_mouse_wheel_observer_running();
    }

    /// Acquire the single-instance lock via `open + flock(LOCK_EX | LOCK_NB)` on
    /// macOS. The lock is per open file description, so a second acquisition in
    /// the same process is correctly rejected until the guard is dropped.
    pub struct SingleInstanceGuard {
        files: Vec<std::fs::File>,
    }

    impl Drop for SingleInstanceGuard {
        fn drop(&mut self) {
            // Closing the descriptors releases the flock locks immediately.
            self.files.clear();
        }
    }

    const LOCK_EX: i32 = 2;
    const LOCK_NB: i32 = 4;

    #[link(name = "System")]
    extern "C" {
        fn flock(fd: i32, operation: i32) -> i32;
    }

    fn try_flock_file(path: &Path) -> Option<std::fs::File> {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(path)
            .ok()?;
        use std::os::unix::io::AsRawFd;
        let rc = unsafe { flock(file.as_raw_fd(), LOCK_EX | LOCK_NB) };
        if rc == 0 {
            Some(file)
        } else {
            None
        }
    }

    fn lock_path_for_name(name: &str) -> PathBuf {
        let sanitized: String = name
            .chars()
            .map(|ch| {
                if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.') {
                    ch
                } else {
                    '_'
                }
            })
            .collect();
        std::env::temp_dir()
            .join("hearthlens-locks")
            .join(format!("{sanitized}.lock"))
    }

    pub fn acquire_single_instance_named(mutex_name: &str) -> Option<SingleInstanceGuard> {
        let file = try_flock_file(&lock_path_for_name(mutex_name))?;
        Some(SingleInstanceGuard { files: vec![file] })
    }

    pub fn acquire_single_instance_group(mutex_names: &[&str]) -> Option<SingleInstanceGuard> {
        let mut files = Vec::with_capacity(mutex_names.len());
        for name in mutex_names {
            match try_flock_file(&lock_path_for_name(name)) {
                Some(file) => files.push(file),
                None => {
                    // Dropping closes every descriptor acquired so far -> no fd leak.
                    drop(SingleInstanceGuard { files });
                    return None;
                }
            }
        }
        Some(SingleInstanceGuard { files })
    }

    pub fn focus_existing_window() {}

    /// Acquire the global HearthLens single-instance lock in the app data root.
    pub fn acquire_single_instance() -> Option<SingleInstanceGuard> {
        let root = crate::default_app_data_root();
        let lock_path = root.join("hearthlens.lock");
        let file = try_flock_file(&lock_path)?;
        Some(SingleInstanceGuard { files: vec![file] })
    }

    /// Configure the transparent overlay NSWindow for full-screen Space coverage.
    /// MUST be called on the main thread (Tauri `.setup` callback).
    pub(super) fn configure_ns_window(ns_window: *mut c_void) {
        if ns_window.is_null() {
            return;
        }
        // NSWindow levels / collection behavior constants (AppKit).
        const NS_STATUS_WINDOW_LEVEL: isize = 25;
        const NS_WINDOW_COLLECTION_BEHAVIOR_CAN_JOIN_ALL_SPACES: usize = 1 << 0;
        const NS_WINDOW_COLLECTION_BEHAVIOR_STATIONARY: usize = 1 << 4;
        const NS_WINDOW_COLLECTION_BEHAVIOR_IGNORES_CYCLE: usize = 1 << 6;
        const NS_WINDOW_COLLECTION_BEHAVIOR_FULL_SCREEN_AUXILIARY: usize = 1 << 8;

        unsafe {
            // NSStatusWindowLevel (25) keeps the click-through HUD above a
            // full-screen Hearthstone window without covering system lock
            // screen / Mission Control layers.
            let set_level: extern "C" fn(*mut c_void, *mut c_void, isize) = std::mem::transmute(
                objc_msgSend as *const (),
            );
            set_level(ns_window, sel(b"setLevel:\0"), NS_STATUS_WINDOW_LEVEL);

            let behavior = NS_WINDOW_COLLECTION_BEHAVIOR_CAN_JOIN_ALL_SPACES
                | NS_WINDOW_COLLECTION_BEHAVIOR_STATIONARY
                | NS_WINDOW_COLLECTION_BEHAVIOR_IGNORES_CYCLE
                | NS_WINDOW_COLLECTION_BEHAVIOR_FULL_SCREEN_AUXILIARY;
            let set_behavior: extern "C" fn(*mut c_void, *mut c_void, usize) =
                std::mem::transmute(objc_msgSend as *const ());
            set_behavior(ns_window, sel(b"setCollectionBehavior:\0"), behavior);

            // Objective-C `BOOL` is a 1-byte scalar on both arm64 and x86_64;
            // use an explicit i8 ABI parameter so the universal binary matches
            // the C calling convention on both architectures.
            let set_bool: extern "C" fn(*mut c_void, *mut c_void, i8) =
                std::mem::transmute(objc_msgSend as *const ());
            set_bool(ns_window, sel(b"setHidesOnDeactivate:\0"), 0i8);
            set_bool(ns_window, sel(b"setHasShadow:\0"), 0i8);
        }
    }
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
mod imp {
    use super::WindowRect;
    use std::path::PathBuf;
    use std::sync::mpsc::Sender;

    pub struct SingleInstanceGuard;

    pub fn acquire_single_instance() -> Option<SingleInstanceGuard> {
        Some(SingleInstanceGuard)
    }

    pub fn acquire_single_instance_named(_mutex_name: &str) -> Option<SingleInstanceGuard> {
        Some(SingleInstanceGuard)
    }

    pub fn acquire_single_instance_group(_mutex_names: &[&str]) -> Option<SingleInstanceGuard> {
        Some(SingleInstanceGuard)
    }

    pub fn focus_existing_window() {}

    pub fn start_mouse_wheel_observer(_tx: Sender<(i32, i32, i32)>) {}

    pub fn find_hearthstone_hwnd_and_pid() -> Option<(isize, u32)> {
        None
    }

    pub fn find_hearthstone_install_dir() -> Option<PathBuf> {
        None
    }

    pub fn find_hearthstone_window() -> Option<WindowRect> {
        None
    }

    pub fn is_window_foreground(_raw_hwnd: isize) -> bool {
        false
    }

    pub fn focus_hearthstone_window() -> Option<WindowRect> {
        None
    }

    pub fn get_cursor_pos() -> Option<(i32, i32)> {
        None
    }

    pub fn macos_accessibility_granted() -> bool {
        true
    }

    pub fn macos_screen_recording_granted() -> bool {
        true
    }

    pub fn is_own_process_frontmost() -> bool {
        false
    }

    pub fn sample_hearthstone_window() -> super::HearthstoneWindowSample {
        super::HearthstoneWindowSample {
            rect: None,
            self_foreground: false,
        }
    }

    pub fn ensure_mouse_wheel_observer_running() -> bool {
        false
    }
}

pub use imp::{
    acquire_single_instance, acquire_single_instance_group, acquire_single_instance_named,
    find_hearthstone_hwnd_and_pid, find_hearthstone_install_dir, find_hearthstone_window,
    ensure_mouse_wheel_observer_running, focus_existing_window, focus_hearthstone_window,
    get_cursor_pos, is_window_foreground, macos_accessibility_granted,
    macos_screen_recording_granted, sample_hearthstone_window, start_mouse_wheel_observer,
    SingleInstanceGuard,
};

/// Best-effort check whether our own app process is currently frontmost.
/// Used by the macOS overlay auto-follow loop to mirror the Windows
/// `overlay.hwnd() == GetForegroundWindow()` check.
pub fn is_own_process_frontmost() -> bool {
    imp::is_own_process_frontmost()
}

/// Configure platform-specific overlay window behavior (main thread only).
/// Windows is a no-op: `tauri.conf.json` already sets `alwaysOnTop`.
pub fn configure_overlay_window(window: &tauri::WebviewWindow) {
    #[cfg(target_os = "macos")]
    {
        if let Ok(raw) = window.ns_window() {
            imp::configure_ns_window(raw as *mut std::ffi::c_void);
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = window;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_single_instance_mutex_blocks_second_and_releases_on_drop() {
        let name = format!("Local\\HearthLens_Test_Mutex_{}", uuid::Uuid::new_v4());
        let first = acquire_single_instance_named(&name);
        assert!(first.is_some(), "First acquisition must succeed");

        let second = acquire_single_instance_named(&name);
        assert!(
            second.is_none(),
            "Second acquisition while first is alive must be blocked"
        );

        drop(first);

        let third = acquire_single_instance_named(&name);
        assert!(
            third.is_some(),
            "Acquisition after releasing first guard must succeed"
        );
    }

    #[test]
    fn test_new_and_legacy_mutex_group_prevents_double_run() {
        let new_name = format!("Local\\HearthLens_Test_New_{}", uuid::Uuid::new_v4());
        let legacy_name = format!("Local\\HSBuddy_Test_Legacy_{}", uuid::Uuid::new_v4());
        let names = [new_name.as_str(), legacy_name.as_str()];

        let first = acquire_single_instance_group(&names);
        assert!(first.is_some(), "First group acquisition must succeed");

        let second = acquire_single_instance_group(&names);
        assert!(
            second.is_none(),
            "Second group acquisition must be blocked by the held pair"
        );

        drop(first);
        assert!(
            acquire_single_instance_group(&names).is_some(),
            "Releasing the pair must allow a new instance"
        );
    }

    #[test]
    fn test_legacy_mutex_holder_blocks_new_version() {
        let new_name = format!("Local\\HearthLens_Test_New_{}", uuid::Uuid::new_v4());
        let legacy_name = format!("Local\\HSBuddy_Test_Legacy_{}", uuid::Uuid::new_v4());
        let names = [new_name.as_str(), legacy_name.as_str()];

        // Simulate an old HSBuddy instance holding only the legacy mutex.
        let legacy_only = acquire_single_instance_named(&legacy_name);
        assert!(legacy_only.is_some());

        assert!(
            acquire_single_instance_group(&names).is_none(),
            "Legacy mutex holder must block the new version"
        );

        // The failed group acquisition must not leak the newly created mutex:
        // after releasing the legacy instance, the new version can start.
        drop(legacy_only);
        let reacquired = acquire_single_instance_group(&names);
        assert!(
            reacquired.is_some(),
            "No mutex handle may leak after a blocked group acquisition"
        );
        drop(reacquired);
    }

    #[test]
    fn windows_physical_global_point_maps_with_scale_1_and_2() {
        // 100% display: phys == logical, scale 1.0
        let (rx, ry, inside) = map_global_point_to_overlay_logical(
            150.0,
            200.0,
            false,
            (100, 100),
            (1000, 800),
            1.0,
        );
        assert_eq!((rx, ry, inside), (50.0, 100.0, true));

        // 200% display: overlay at physical (200, 400), size 2000x1600,
        // global point physical (700, 1000) -> logical offset (250, 300).
        let (rx, ry, inside) = map_global_point_to_overlay_logical(
            700.0,
            1000.0,
            false,
            (200, 400),
            (2000, 1600),
            2.0,
        );
        assert_eq!((rx, ry, inside), (250.0, 300.0, true));

        // Boundary edges are inclusive.
        let (_, _, inside_left) = map_global_point_to_overlay_logical(
            200.0,
            400.0,
            false,
            (200, 400),
            (2000, 1600),
            2.0,
        );
        assert!(inside_left);
        let (_, _, inside_right) = map_global_point_to_overlay_logical(
            2200.0,
            2000.0,
            false,
            (200, 400),
            (2000, 1600),
            2.0,
        );
        assert!(inside_right);
        let (_, _, outside) = map_global_point_to_overlay_logical(
            199.0,
            400.0,
            false,
            (200, 400),
            (2000, 1600),
            2.0,
        );
        assert!(!outside);
    }

    #[test]
    fn macos_logical_global_point_maps_with_scale_1_and_2() {
        // Non-Retina 1.0: overlay physical rect equals logical rect.
        let (rx, ry, inside) = map_global_point_to_overlay_logical(
            420.0,
            320.0,
            true,
            (100, 200),
            (800, 600),
            1.0,
        );
        assert_eq!((rx, ry, inside), (320.0, 120.0, true));

        // Retina 2.0: outer_position/size are physical pixels (2x logical).
        // Overlay physical (200, 400), size 1600x1200 -> logical (100, 200) 800x600.
        // Quartz global point (420, 320) -> relative (320, 120), inside.
        let (rx, ry, inside) = map_global_point_to_overlay_logical(
            420.0,
            320.0,
            true,
            (200, 400),
            (1600, 1200),
            2.0,
        );
        assert_eq!((rx, ry, inside), (320.0, 120.0, true));

        // Right/bottom edges in logical coordinates.
        let (rx, ry, inside) = map_global_point_to_overlay_logical(
            900.0,
            800.0,
            true,
            (200, 400),
            (1600, 1200),
            2.0,
        );
        assert_eq!((rx, ry), (800.0, 600.0));
        assert!(inside, "bottom-right corner is inclusive in logical space");

        // Outside by one logical point.
        let (_, _, inside) = map_global_point_to_overlay_logical(
            900.5,
            800.0,
            true,
            (200, 400),
            (1600, 1200),
            2.0,
        );
        assert!(!inside);
    }

    #[test]
    fn negative_secondary_display_coordinates_map_correctly() {
        // Windows physical pixels on a display to the left of the primary monitor.
        let (rx, ry, inside) = map_global_point_to_overlay_logical(
            -1750.0,
            100.0,
            false,
            (-1920, 0),
            (1920, 1080),
            2.0,
        );
        assert_eq!((rx, ry, inside), (85.0, 50.0, true));
        let (_, _, outside) = map_global_point_to_overlay_logical(
            -1921.0,
            100.0,
            false,
            (-1920, 0),
            (1920, 1080),
            2.0,
        );
        assert!(!outside);

        // macOS logical points on a negative-origin Retina display.
        let (rx, ry, inside) = map_global_point_to_overlay_logical(
            -1700.0,
            300.0,
            true,
            (-3840, 0),
            (3840, 2160),
            2.0,
        );
        // Logical overlay origin (-1920, 0), size 1920x1080.
        assert_eq!((rx, ry, inside), (220.0, 300.0, true));
        let (_, _, outside) = map_global_point_to_overlay_logical(
            -1921.0,
            300.0,
            true,
            (-3840, 0),
            (3840, 2160),
            2.0,
        );
        assert!(!outside);
    }

    #[test]
    fn invalid_scale_or_non_finite_points_fall_back_safely() {
        for scale in [0.0, -2.0, f64::NAN, f64::INFINITY] {
            let (rx, ry, inside) = map_global_point_to_overlay_logical(
                150.0,
                200.0,
                false,
                (100, 100),
                (1000, 800),
                scale,
            );
            assert_eq!((rx, ry, inside), (50.0, 100.0, true), "scale {scale}");
        }
        assert_eq!(
            map_global_point_to_overlay_logical(
                f64::NAN,
                0.0,
                false,
                (0, 0),
                (10, 10),
                1.0,
            ),
            (0.0, 0.0, false)
        );
    }

    #[test]
    fn overlay_geometry_preserves_coordinate_space() {
        let physical = WindowRect {
            x: 10,
            y: 20,
            width: 800,
            height: 600,
            is_minimized: false,
            is_foreground: true,
            is_logical: false,
        };
        let geo = overlay_geometry_for(&physical);
        assert!(!geo.logical);
        assert_eq!((geo.x, geo.y, geo.width, geo.height), (10.0, 20.0, 800.0, 600.0));

        let logical = WindowRect {
            is_logical: true,
            ..physical
        };
        let geo = overlay_geometry_for(&logical);
        assert!(geo.logical);
        assert_eq!((geo.x, geo.y, geo.width, geo.height), (10.0, 20.0, 800.0, 600.0));
    }

    #[test]
    fn macos_wheel_delta_normalizes_to_windows_notches() {
        assert_eq!(map_wheel_delta_macos(false, 1, 0), 120);
        assert_eq!(map_wheel_delta_macos(false, -1, 0), -120);
        assert_eq!(map_wheel_delta_macos(false, 3, 0), 360);
        assert_eq!(map_wheel_delta_macos(false, 0, 0), 0);
        // Continuous trackpad: 48 points maps to one Windows notch.
        assert_eq!(map_wheel_delta_macos(true, 0, 48), 120);
        assert_eq!(map_wheel_delta_macos(true, 0, -48), -120);
        assert_eq!(map_wheel_delta_macos(true, 0, -5), -13);
        // Huge burst is clamped.
        assert_eq!(map_wheel_delta_macos(true, 0, 10_000), 2400);
        assert_eq!(map_wheel_delta_macos(false, -100, 0), -2400);
    }

    #[test]
    fn macos_window_selection_keeps_minimized_and_other_space_windows_alive() {
        let onscreen = MacWindowCandidate {
            owner: "Hearthstone".into(),
            layer: 0,
            pid: 4242,
            window_number: 101,
            onscreen: true,
            x: 0.0,
            y: 0.0,
            width: 1920.0,
            height: 1080.0,
        };
        let minimized = MacWindowCandidate {
            owner: "炉石传说".into(),
            layer: 0,
            pid: 4242,
            window_number: 102,
            onscreen: false,
            x: 40.0,
            y: 60.0,
            width: 1280.0,
            height: 720.0,
        };
        let tiny_hidden = MacWindowCandidate {
            owner: "Hearthstone".into(),
            layer: 0,
            pid: 4242,
            window_number: 103,
            onscreen: false,
            width: 120.0,
            height: 80.0,
            ..minimized.clone()
        };
        let wrong_layer = MacWindowCandidate {
            owner: "Hearthstone".into(),
            layer: 1,
            window_number: 104,
            ..onscreen.clone()
        };
        let other_app = MacWindowCandidate {
            owner: "Battle.net".into(),
            window_number: 105,
            ..onscreen.clone()
        };

        // On-screen main window wins when both exist.
        let candidates = vec![
            other_app.clone(),
            wrong_layer.clone(),
            tiny_hidden.clone(),
            minimized.clone(),
            onscreen.clone(),
        ];
        let chosen = select_macos_hearthstone_window(&candidates).expect("main window");
        assert_eq!(chosen.window_number, 101);
        assert!(chosen.onscreen);

        // Minimized / other-Space window is STILL returned (not treated as exit),
        // with onscreen=false so callers map it to is_minimized=true.
        let background_only = vec![other_app, wrong_layer, tiny_hidden, minimized.clone()];
        let chosen = select_macos_hearthstone_window(&background_only)
            .expect("minimized/other-space window must remain detectable");
        assert_eq!(chosen.window_number, 102);
        assert!(!chosen.onscreen);
        assert_eq!(chosen.pid, 4242);

        // No Hearthstone window at all -> None (process scan can still confirm life).
        assert!(select_macos_hearthstone_window(&[]).is_none());
    }

    #[test]
    fn hearthstone_process_path_matches_app_bundle_binaries() {
        for good in [
            "/Applications/Hearthstone/Hearthstone.app/Contents/MacOS/Hearthstone",
            "/Applications/Hearthstone.app/Contents/MacOS/Hearthstone",
            "/Users/tester/Games/Hearthstone/Hearthstone.app/Contents/MacOS/Hearthstone",
        ] {
            assert!(is_hearthstone_process_path(good), "must match {good}");
        }
        for bad in [
            "",
            "/Applications/Hearthstone/Battle.net.app/Contents/MacOS/Battle.net",
            "/Applications/Hearthstone/Helper.app/Contents/MacOS/Helper",
            "/usr/bin/open",
            "/Applications/Hearthstone/Logs/Hearthstone",
        ] {
            assert!(!is_hearthstone_process_path(bad), "must reject {bad}");
        }
    }

    #[test]
    fn macos_exe_path_resolves_install_dir_for_both_bundle_locations() {
        assert_eq!(
            install_dir_from_macos_exe_path(
                "/Applications/Hearthstone/Hearthstone.app/Contents/MacOS/Hearthstone"
            ),
            Some(std::path::PathBuf::from("/Applications/Hearthstone"))
        );
        assert_eq!(
            install_dir_from_macos_exe_path(
                "/Applications/Hearthstone.app/Contents/MacOS/Hearthstone"
            ),
            Some(std::path::PathBuf::from("/Applications"))
        );
        assert_eq!(
            install_dir_from_macos_exe_path(
                "/Users/tester/Games/Hearthstone/Hearthstone.app/Contents/MacOS/Hearthstone"
            ),
            Some(std::path::PathBuf::from("/Users/tester/Games/Hearthstone"))
        );
        // Non-bundle executable gracefully falls back to its parent directory.
        assert_eq!(
            install_dir_from_macos_exe_path("/usr/local/bin/hearthstone"),
            Some(std::path::PathBuf::from("/usr/local/bin"))
        );
        assert_eq!(install_dir_from_macos_exe_path(""), None);
    }
}
