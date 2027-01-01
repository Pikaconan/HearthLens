//! Global overlay hotkey registration.
//!
//! - Windows: dedicated message-pump thread with `RegisterHotKey` /
//!   `UnregisterHotKey` (raw FFI, no extra crate features).
//! - macOS: Carbon `RegisterEventHotKey` / `UnregisterEventHotKey` with a
//!   global application event handler (works without Accessibility permission)
//!   dispatching into a detached serial callback worker thread.
//! - Other platforms: safe stub.

use std::sync::Arc;

pub type HotkeyCallback = Arc<dyn Fn() + Send + Sync>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HotkeySpec {
    pub ctrl: bool,
    pub alt: bool,
    pub shift: bool,
    /// Canonical key: `A-Z`, `0-9` or `F1-F12`.
    pub key: String,
}

impl HotkeySpec {
    pub fn normalize(&self) -> String {
        let mut parts = Vec::with_capacity(4);
        if self.ctrl {
            parts.push("Ctrl".to_string());
        }
        if self.alt {
            parts.push("Alt".to_string());
        }
        if self.shift {
            parts.push("Shift".to_string());
        }
        parts.push(self.key.clone());
        parts.join("+")
    }
}

fn parse_key(token: &str) -> Result<String, String> {
    let upper = token.trim().to_ascii_uppercase();
    if upper.len() == 1 {
        let ch = upper.as_bytes()[0] as char;
        if ch.is_ascii_uppercase() || ch.is_ascii_digit() {
            return Ok(upper);
        }
    }
    if let Some(num) = upper.strip_prefix('F') {
        if !num.is_empty() && num.chars().all(|c| c.is_ascii_digit()) {
            if let Ok(n) = num.parse::<u8>() {
                if (1..=12).contains(&n) {
                    return Ok(format!("F{n}"));
                }
            }
        }
    }
    Err(format!(
        "不支持的按键：{token}（仅支持 A-Z、0-9、F1-F12）"
    ))
}

/// Parse and normalize a user supplied hotkey string.
/// Requires at least one of Ctrl/Alt/Shift plus exactly one key in A-Z/0-9/F1-F12.
pub fn parse_hotkey(input: &str) -> Result<HotkeySpec, String> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err("快捷键不能为空，请使用 Ctrl / Alt / Shift + 字母 / 数字 / F1-F12".into());
    }
    let mut ctrl = false;
    let mut alt = false;
    let mut shift = false;
    let mut key: Option<String> = None;
    let mut saw_modifier = false;
    for raw in trimmed.split('+') {
        let token = raw.trim();
        if token.is_empty() {
            return Err(format!(
                "快捷键格式无效：{trimmed}（示例：Ctrl+Shift+H）"
            ));
        }
        match token.to_ascii_lowercase().as_str() {
            "ctrl" | "control" => {
                if ctrl {
                    return Err("快捷键修饰键重复：Ctrl".into());
                }
                ctrl = true;
                saw_modifier = true;
            }
            // Accept macOS's "Option" naming as an alias of Alt so configs
            // round-trip identically on both platforms.
            "alt" | "option" | "opt" => {
                if alt {
                    return Err("快捷键修饰键重复：Alt".into());
                }
                alt = true;
                saw_modifier = true;
            }
            "shift" => {
                if shift {
                    return Err("快捷键修饰键重复：Shift".into());
                }
                shift = true;
                saw_modifier = true;
            }
            _ => {
                if key.is_some() {
                    return Err("快捷键只能包含一个普通按键".into());
                }
                key = Some(parse_key(token)?);
            }
        }
    }
    let Some(key) = key else {
        return Err("快捷键缺少普通按键（仅支持 A-Z、0-9、F1-F12）".into());
    };
    if !saw_modifier {
        return Err("快捷键至少需要包含一个修饰键（Ctrl / Alt / Shift）".into());
    }
    Ok(HotkeySpec {
        ctrl,
        alt,
        shift,
        key,
    })
}

pub fn normalize_hotkey(input: &str) -> Result<String, String> {
    parse_hotkey(input).map(|spec| spec.normalize())
}

/// Apple `Events.h` / Carbon ANSI virtual key codes for `A-Z`, `0-9`, `F1-F12`.
///
/// Kept outside `#[cfg(target_os = "macos")]` so Windows CI can verify the
/// complete table (all 48 keys unique, no omissions, exact hardware codes).
pub fn macos_virtual_keycode(key: &str) -> Option<u32> {
    let code = match key.trim().to_ascii_uppercase().as_str() {
        "A" => 0x00,
        "S" => 0x01,
        "D" => 0x02,
        "F" => 0x03,
        "H" => 0x04,
        "G" => 0x05,
        "Z" => 0x06,
        "X" => 0x07,
        "C" => 0x08,
        "V" => 0x09,
        "B" => 0x0B,
        "Q" => 0x0C,
        "W" => 0x0D,
        "E" => 0x0E,
        "R" => 0x0F,
        "Y" => 0x10,
        "T" => 0x11,
        "1" => 0x12,
        "2" => 0x13,
        "3" => 0x14,
        "4" => 0x15,
        "6" => 0x16,
        "5" => 0x17,
        "9" => 0x19,
        "7" => 0x1A,
        "8" => 0x1C,
        "0" => 0x1D,
        "O" => 0x1F,
        "U" => 0x20,
        "I" => 0x22,
        "P" => 0x23,
        "L" => 0x25,
        "J" => 0x26,
        "K" => 0x28,
        "N" => 0x2D,
        "M" => 0x2E,
        "F1" => 0x7A,
        "F2" => 0x78,
        "F3" => 0x63,
        "F4" => 0x76,
        "F5" => 0x60,
        "F6" => 0x61,
        "F7" => 0x62,
        "F8" => 0x64,
        "F9" => 0x65,
        "F10" => 0x6D,
        "F11" => 0x67,
        "F12" => 0x6F,
        _ => return None,
    };
    Some(code)
}

#[cfg(target_os = "macos")]
static MAIN_APP: std::sync::Mutex<Option<tauri::AppHandle>> = std::sync::Mutex::new(None);

/// Register the Tauri app handle used to dispatch Carbon HIToolbox calls to
/// the main thread on macOS. Safe no-op on other platforms.
pub fn register_main_dispatcher(app: tauri::AppHandle) {
    #[cfg(target_os = "macos")]
    {
        *MAIN_APP
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(app);
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
    }
}

/// Run a Carbon HIToolbox operation on the macOS main thread synchronously.
/// Carbon event/hotkey APIs are not thread-safe. When already on the main
/// thread (`.setup`, `RunEvent::Exit`, main-thread UI path) the closure runs
/// inline to avoid self-deadlock; otherwise it is posted through
/// `AppHandle::run_on_main_thread` and awaited on a channel.
#[cfg(target_os = "macos")]
fn run_on_main_thread_sync<R, F>(f: F) -> Result<R, String>
where
    R: Send + 'static,
    F: FnOnce() -> R + Send + 'static,
{
    #[link(name = "System")]
    extern "C" {
        fn pthread_main_np() -> i32;
    }
    // SAFETY: pthread_main_np has no preconditions.
    if unsafe { pthread_main_np() } != 0 {
        return Ok(f());
    }
    let app = MAIN_APP
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone()
        .ok_or_else(|| "全局快捷键需在主线程执行，但主线程调度器尚未初始化".to_string())?;
    let (tx, rx) = std::sync::mpsc::channel();
    app.run_on_main_thread(move || {
        let _ = tx.send(f());
    })
    .map_err(|e| format!("无法将全局快捷键操作调度到主线程：{e}"))?;
    rx.recv_timeout(std::time::Duration::from_secs(5))
        .map_err(|_| "等待主线程执行全局快捷键操作超时".to_string())
}

#[cfg(target_os = "windows")]
mod platform {
    use super::{HotkeyCallback, HotkeySpec};
    use std::sync::{mpsc, Mutex, MutexGuard};
    use std::thread::{self, JoinHandle};

    const HOTKEY_ID: i32 = 0x484C;
    const MOD_ALT: u32 = 0x0001;
    const MOD_CONTROL: u32 = 0x0002;
    const MOD_SHIFT: u32 = 0x0004;
    const MOD_NOREPEAT: u32 = 0x4000;
    const WM_HOTKEY: u32 = 0x0312;
    const WM_QUIT: u32 = 0x0012;
    const PM_NOREMOVE: u32 = 0x0000;

    #[repr(C)]
    struct POINT {
        x: i32,
        y: i32,
    }

    #[repr(C)]
    struct MSG {
        hwnd: isize,
        message: u32,
        wparam: usize,
        lparam: isize,
        time: u32,
        pt: POINT,
    }

    #[link(name = "user32")]
    extern "system" {
        fn RegisterHotKey(hwnd: isize, id: i32, modifiers: u32, vk: u32) -> i32;
        fn UnregisterHotKey(hwnd: isize, id: i32) -> i32;
        fn GetMessageW(msg: *mut MSG, hwnd: isize, min: u32, max: u32) -> i32;
        fn PeekMessageW(
            msg: *mut MSG,
            hwnd: isize,
            min: u32,
            max: u32,
            remove: u32,
        ) -> i32;
        fn TranslateMessage(msg: *const MSG) -> i32;
        fn DispatchMessageW(msg: *const MSG) -> isize;
        fn PostThreadMessageW(thread_id: u32, msg: u32, wparam: usize, lparam: isize) -> i32;
        fn GetLastError() -> u32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentThreadId() -> u32;
    }

    fn vk_code(key: &str) -> u32 {
        if key.len() == 1 {
            return key.as_bytes()[0] as u32;
        }
        if let Some(n) = key.strip_prefix('F').and_then(|s| s.parse::<u32>().ok()) {
            return 0x70 + (n - 1);
        }
        0
    }

    impl HotkeySpec {
        fn win_modifiers(&self) -> u32 {
            let mut flags = MOD_NOREPEAT;
            if self.alt {
                flags |= MOD_ALT;
            }
            if self.ctrl {
                flags |= MOD_CONTROL;
            }
            if self.shift {
                flags |= MOD_SHIFT;
            }
            flags
        }

        fn win_vk(&self) -> u32 {
            vk_code(&self.key)
        }
    }

    fn register_error(spec: &HotkeySpec, code: u32) -> String {
        let combo = spec.normalize();
        if code == 1409 {
            format!("快捷键 {combo} 已被系统或其他程序占用，请更换快捷键后重试")
        } else {
            format!("注册快捷键 {combo} 失败（Windows 错误码 {code}），请更换快捷键后重试")
        }
    }

    /// Separate serial callback worker. The Win32 message pump only posts into this
    /// channel, so stopping/joining the pump can never wait on user callback work.
    fn spawn_callback_worker(callback: HotkeyCallback) -> Result<mpsc::Sender<()>, String> {
        let (tx, rx) = mpsc::channel::<()>();
        thread::Builder::new()
            .name("hearthlens-hotkey-callback".into())
            .spawn(move || {
                while rx.recv().is_ok() {
                    callback();
                }
            })
            .map_err(|e| format!("无法创建全局快捷键回调线程：{e}"))?;
        Ok(tx)
    }

    pub struct Registration {
        thread_id: u32,
        join: JoinHandle<()>,
        callback_tx: Option<mpsc::Sender<()>>,
        spec: HotkeySpec,
        callback: HotkeyCallback,
    }

    impl Registration {
        fn stop(mut self) {
            unsafe {
                PostThreadMessageW(self.thread_id, WM_QUIT, 0, 0);
            }
            let _ = self.join.join();
            // Detach the serial callback worker: dropping its sender stops it after
            // any in-flight callback returns without ever self-joining.
            drop(self.callback_tx.take());
        }
    }

    fn register_thread(
        spec: HotkeySpec,
        callback: HotkeyCallback,
    ) -> Result<Registration, String> {
        let callback_tx = spawn_callback_worker(callback.clone())?;
        let pump_tx = callback_tx.clone();
        let (tx, rx) = mpsc::channel::<Result<u32, String>>();
        let thread_spec = spec.clone();
        let join = match thread::Builder::new()
            .name("hearthlens-hotkey-pump".into())
            .spawn(move || {
                // Ensure the thread message queue exists before registration.
                let mut msg = MSG {
                    hwnd: 0,
                    message: 0,
                    wparam: 0,
                    lparam: 0,
                    time: 0,
                    pt: POINT { x: 0, y: 0 },
                };
                unsafe {
                    PeekMessageW(&mut msg, 0, 0, 0, PM_NOREMOVE);
                }
                let ok = unsafe {
                    RegisterHotKey(
                        0,
                        HOTKEY_ID,
                        thread_spec.win_modifiers(),
                        thread_spec.win_vk(),
                    )
                };
                if ok == 0 {
                    let code = unsafe { GetLastError() };
                    let _ = tx.send(Err(register_error(&thread_spec, code)));
                    return;
                }
                let thread_id = unsafe { GetCurrentThreadId() };
                let _ = tx.send(Ok(thread_id));
                loop {
                    let result = unsafe { GetMessageW(&mut msg, 0, 0, 0) };
                    if result <= 0 {
                        break;
                    }
                    if msg.message == WM_HOTKEY && msg.wparam == HOTKEY_ID as usize {
                        // Never execute business callbacks on the message pump thread.
                        let _ = pump_tx.send(());
                    } else {
                        unsafe {
                            TranslateMessage(&msg);
                            DispatchMessageW(&msg);
                        }
                    }
                }
                unsafe {
                    UnregisterHotKey(0, HOTKEY_ID);
                }
            }) {
            Ok(join) => join,
            Err(e) => return Err(format!("无法创建全局快捷键监听线程：{e}")),
        };

        match rx.recv() {
            Ok(Ok(thread_id)) => Ok(Registration {
                thread_id,
                join,
                callback_tx: Some(callback_tx),
                spec,
                callback,
            }),
            Ok(Err(err)) => {
                let _ = join.join();
                Err(err)
            }
            Err(_) => {
                let _ = join.join();
                Err("全局快捷键监听线程异常退出".into())
            }
        }
    }

    static ACTIVE: Mutex<Option<Registration>> = Mutex::new(None);
    static LAST_ERROR: Mutex<Option<String>> = Mutex::new(None);

    fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
        mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn apply(spec: Option<HotkeySpec>, callback: HotkeyCallback) -> Result<(), String> {
        let mut guard = lock(&ACTIVE);
        let old = guard.take();
        let old_meta = old.as_ref().map(|reg| (reg.spec.clone(), reg.callback.clone()));
        if let Some(reg) = old {
            reg.stop();
        }
        match spec {
            None => {
                *lock(&LAST_ERROR) = None;
                Ok(())
            }
            Some(spec) => match register_thread(spec, callback.clone()) {
                Ok(reg) => {
                    *guard = Some(reg);
                    *lock(&LAST_ERROR) = None;
                    Ok(())
                }
                Err(err) => {
                    if let Some((old_spec, old_callback)) = old_meta {
                        if let Ok(reg) = register_thread(old_spec, old_callback) {
                            *guard = Some(reg);
                        }
                    }
                    *lock(&LAST_ERROR) = Some(err.clone());
                    Err(err)
                }
            },
        }
    }

    pub fn shutdown() {
        let mut guard = lock(&ACTIVE);
        if let Some(reg) = guard.take() {
            reg.stop();
        }
    }

    pub fn status() -> (bool, Option<String>) {
        let active = lock(&ACTIVE).is_some();
        let error = lock(&LAST_ERROR).clone();
        (active, error)
    }

    #[cfg(test)]
    pub fn test_spawn_callback_worker(callback: HotkeyCallback) -> Result<mpsc::Sender<()>, String> {
        spawn_callback_worker(callback)
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use super::{macos_virtual_keycode, HotkeyCallback, HotkeySpec};
    use std::ffi::c_void;
    use std::ptr;
    use std::sync::atomic::{AtomicPtr, Ordering};
    use std::sync::{mpsc, Mutex, MutexGuard};
    use std::thread;

    type OSStatus = i32;
    type EventRef = *mut c_void;
    type EventHandlerRef = *mut c_void;
    type EventHotKeyRef = *mut c_void;
    type EventTargetRef = *mut c_void;

    const HOTKEY_SIGNATURE: u32 = 0x484C_4E53; // 'HLNS'
    const HOTKEY_ID: u32 = 1;
    const K_EVENT_CLASS_KEYBOARD: u32 = 0x6B65_7962; // 'keyb'
    const K_EVENT_HOT_KEY_PRESSED: u32 = 5;
    const K_EVENT_PARAM_DIRECT_OBJECT: u32 = 0x2D2D_2D2D; // '----'
    const TYPE_EVENT_HOT_KEY_ID: u32 = 0x686B_6964; // 'hkid'
    const CONTROL_KEY: u32 = 1 << 12; // 0x1000
    const OPTION_KEY: u32 = 1 << 11; // 0x0800
    const SHIFT_KEY: u32 = 1 << 9; // 0x0200
    const EVENT_HOT_KEY_EXISTS_ERR: i32 = -9878;
    /// CarbonEvents.h: `kEventHotKeyExclusive = (1 << 0)`.
    /// Passing this option makes `RegisterEventHotKey` fail with
    /// `eventHotKeyExistsErr` when another app already owns the combination.
    const EVENT_HOT_KEY_EXCLUSIVE: u32 = 0x0000_0001;

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct EventHotKeyID {
        signature: u32,
        id: u32,
    }

    #[repr(C)]
    struct EventTypeSpec {
        event_class: u32,
        event_kind: u32,
    }

    #[link(name = "Carbon", kind = "framework")]
    extern "C" {
        fn GetApplicationEventTarget() -> EventTargetRef;
        /// Real exported Carbon symbol. `InstallApplicationEventHandler` is a
        /// C macro in CarbonEvents.h and is NOT exported by Carbon.tbd, so the
        /// macro expansion (`InstallEventHandler(GetApplicationEventTarget(), ...)`)
        /// must be spelled out explicitly or Mach-O linking fails.
        /// `ItemCount` is `unsigned long` = `usize` on 64-bit macOS.
        fn InstallEventHandler(
            in_target: EventTargetRef,
            in_handler: extern "C" fn(*mut c_void, EventRef, *mut c_void) -> OSStatus,
            in_num_types: usize,
            in_list: *const EventTypeSpec,
            in_user_data: *mut c_void,
            out_ref: *mut EventHandlerRef,
        ) -> OSStatus;
        fn RegisterEventHotKey(
            in_hot_key_code: u32,
            in_modifiers: u32,
            in_hot_key_id: EventHotKeyID,
            in_target: EventTargetRef,
            in_options: u32,
            out_ref: *mut EventHotKeyRef,
        ) -> OSStatus;
        fn UnregisterEventHotKey(in_hot_key: EventHotKeyRef) -> OSStatus;
        fn GetEventParameter(
            in_event: EventRef,
            in_name: u32,
            in_desired_type: u32,
            out_actual_type: *mut u32,
            in_buffer_size: usize,
            out_actual_size: *mut usize,
            out_data: *mut c_void,
        ) -> OSStatus;
    }

    fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
        mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    static CALLBACK_TX: Mutex<Option<mpsc::Sender<()>>> = Mutex::new(None);
    static HANDLER_INIT: Mutex<()> = Mutex::new(());
    static HANDLER_REF: AtomicPtr<c_void> = AtomicPtr::new(ptr::null_mut());
    static ACTIVE: Mutex<Option<Registration>> = Mutex::new(None);
    static LAST_ERROR: Mutex<Option<String>> = Mutex::new(None);

    /// Carbon event handler: runs on the main event loop, never executes user
    /// callbacks inline. It only forwards a notification to the serial worker.
    extern "C" fn hotkey_event_handler(
        _call_ref: *mut c_void,
        event: EventRef,
        _user_data: *mut c_void,
    ) -> OSStatus {
        if event.is_null() {
            return -50; // paramErr
        }
        let mut hotkey_id = EventHotKeyID {
            signature: 0,
            id: 0,
        };
        let mut actual_type: u32 = 0;
        let mut actual_size: usize = 0;
        let status = unsafe {
            GetEventParameter(
                event,
                K_EVENT_PARAM_DIRECT_OBJECT,
                TYPE_EVENT_HOT_KEY_ID,
                &mut actual_type,
                std::mem::size_of::<EventHotKeyID>(),
                &mut actual_size,
                (&mut hotkey_id as *mut EventHotKeyID).cast::<c_void>(),
            )
        };
        if status == 0 && hotkey_id.signature == HOTKEY_SIGNATURE {
            // Clone the sender under the lock and release it before sending so
            // the main thread can never hold a lock across callback work.
            let tx = lock(&CALLBACK_TX).clone();
            if let Some(tx) = tx {
                let _ = tx.send(());
            }
        }
        0 // noErr
    }

    fn ensure_event_handler() -> Result<(), String> {
        if !HANDLER_REF.load(Ordering::Acquire).is_null() {
            return Ok(());
        }
        let _guard = lock(&HANDLER_INIT);
        if !HANDLER_REF.load(Ordering::Acquire).is_null() {
            return Ok(());
        }
        let spec = EventTypeSpec {
            event_class: K_EVENT_CLASS_KEYBOARD,
            event_kind: K_EVENT_HOT_KEY_PRESSED,
        };
        let mut handler: EventHandlerRef = ptr::null_mut();
        let status = unsafe {
            InstallEventHandler(
                GetApplicationEventTarget(),
                hotkey_event_handler,
                1usize,
                &spec,
                ptr::null_mut(),
                &mut handler,
            )
        };
        if status != 0 || handler.is_null() {
            return Err(format!(
                "安装 macOS 全局快捷键事件处理器失败（OSStatus {status}）"
            ));
        }
        HANDLER_REF.store(handler, Ordering::Release);
        Ok(())
    }

    fn modifiers_for(spec: &HotkeySpec) -> u32 {
        let mut modifiers = 0u32;
        if spec.ctrl {
            modifiers |= CONTROL_KEY;
        }
        if spec.alt {
            modifiers |= OPTION_KEY;
        }
        if spec.shift {
            modifiers |= SHIFT_KEY;
        }
        modifiers
    }

    fn register_error(spec: &HotkeySpec, status: i32) -> String {
        let combo = spec.normalize();
        if status == EVENT_HOT_KEY_EXISTS_ERR {
            format!("快捷键 {combo} 已被系统或其他程序占用，请更换快捷键后重试")
        } else {
            format!("注册快捷键 {combo} 失败（macOS 错误码 {status}），请更换快捷键后重试")
        }
    }

    fn spawn_callback_worker(callback: HotkeyCallback) -> Result<mpsc::Sender<()>, String> {
        let (tx, rx) = mpsc::channel::<()>();
        thread::Builder::new()
            .name("hearthlens-hotkey-callback".into())
            .spawn(move || {
                while rx.recv().is_ok() {
                    callback();
                }
            })
            .map_err(|e| format!("无法创建全局快捷键回调线程：{e}"))?;
        Ok(tx)
    }

    pub struct Registration {
        /// `EventHotKeyRef` stored as usize so `Registration` stays `Send`.
        hotkey_ref: usize,
        callback_tx: Option<mpsc::Sender<()>>,
        spec: HotkeySpec,
        callback: HotkeyCallback,
    }

    impl Registration {
        fn stop(mut self) {
            if self.hotkey_ref != 0 {
                unsafe {
                    UnregisterEventHotKey(self.hotkey_ref as EventHotKeyRef);
                }
                self.hotkey_ref = 0;
            }
            // Clear the dispatch sender before dropping our own handle.
            *lock(&CALLBACK_TX) = None;
            // Do NOT join the callback worker: dropping the sender stops it
            // after any in-flight callback returns without self-join deadlock.
            drop(self.callback_tx.take());
        }
    }

    fn register_hotkey(
        spec: HotkeySpec,
        callback: HotkeyCallback,
    ) -> Result<Registration, String> {
        ensure_event_handler()?;
        let key_code = macos_virtual_keycode(&spec.key)
            .ok_or_else(|| format!("不支持的按键：{}", spec.key))?;
        let callback_tx = spawn_callback_worker(callback.clone())?;
        let mut hotkey_ref: EventHotKeyRef = ptr::null_mut();
        let status = unsafe {
            RegisterEventHotKey(
                key_code,
                modifiers_for(&spec),
                EventHotKeyID {
                    signature: HOTKEY_SIGNATURE,
                    id: HOTKEY_ID,
                },
                GetApplicationEventTarget(),
                EVENT_HOT_KEY_EXCLUSIVE,
                &mut hotkey_ref,
            )
        };
        if status != 0 || hotkey_ref.is_null() {
            // Dropping callback_tx stops the freshly spawned worker.
            drop(callback_tx);
            return Err(register_error(&spec, status));
        }
        *lock(&CALLBACK_TX) = Some(callback_tx.clone());
        Ok(Registration {
            hotkey_ref: hotkey_ref as usize,
            callback_tx: Some(callback_tx),
            spec,
            callback,
        })
    }

    pub fn apply(spec: Option<HotkeySpec>, callback: HotkeyCallback) -> Result<(), String> {
        let mut guard = lock(&ACTIVE);
        let old = guard.take();
        let old_meta = old.as_ref().map(|reg| (reg.spec.clone(), reg.callback.clone()));
        if let Some(reg) = old {
            reg.stop();
        }
        match spec {
            None => {
                *lock(&LAST_ERROR) = None;
                Ok(())
            }
            Some(spec) => match register_hotkey(spec, callback.clone()) {
                Ok(reg) => {
                    *guard = Some(reg);
                    *lock(&LAST_ERROR) = None;
                    Ok(())
                }
                Err(err) => {
                    // Restore the previous hotkey on conflict/failure.
                    if let Some((old_spec, old_callback)) = old_meta {
                        if let Ok(reg) = register_hotkey(old_spec, old_callback) {
                            *guard = Some(reg);
                        }
                    }
                    crate::app_log::warn("hotkey", &err);
                    *lock(&LAST_ERROR) = Some(err.clone());
                    Err(err)
                }
            },
        }
    }

    pub fn shutdown() {
        let mut guard = lock(&ACTIVE);
        if let Some(reg) = guard.take() {
            reg.stop();
        }
        *lock(&CALLBACK_TX) = None;
    }

    pub fn status() -> (bool, Option<String>) {
        let active = lock(&ACTIVE).is_some();
        let error = lock(&LAST_ERROR).clone();
        (active, error)
    }
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
mod platform {
    use super::{HotkeyCallback, HotkeySpec};

    pub struct Registration;

    impl Registration {
        fn stop(self) {}
    }

    pub fn apply(_spec: Option<HotkeySpec>, _callback: HotkeyCallback) -> Result<(), String> {
        // Clean stub for unsupported platforms.
        Ok(())
    }

    pub fn shutdown() {}

    pub fn status() -> (bool, Option<String>) {
        (false, None)
    }
}

pub use platform::status;

pub fn apply(spec: Option<HotkeySpec>, callback: HotkeyCallback) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        // All Carbon handler/hotkey calls must execute on the main thread.
        // Run the whole platform apply (including conflict rollback) there.
        return run_on_main_thread_sync(move || platform::apply(spec, callback))?;
    }
    #[cfg(not(target_os = "macos"))]
    {
        platform::apply(spec, callback)
    }
}

pub fn shutdown() {
    #[cfg(target_os = "macos")]
    {
        let _ = run_on_main_thread_sync(platform::shutdown);
    }
    #[cfg(not(target_os = "macos"))]
    {
        platform::shutdown();
    }
}

/// Pure state transition used by the temporary overlay visibility toggle.
pub fn toggled_overlay_temp_hidden(current: bool) -> bool {
    !current
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_and_normalizes_common_hotkeys() {
        assert_eq!(normalize_hotkey("Ctrl+Shift+H").unwrap(), "Ctrl+Shift+H");
        assert_eq!(
            normalize_hotkey(" shift + ctrl + h ").unwrap(),
            "Ctrl+Shift+H"
        );
        assert_eq!(
            normalize_hotkey("alt+ctrl+f12").unwrap(),
            "Ctrl+Alt+F12"
        );
        assert_eq!(
            normalize_hotkey("Shift+Alt+9").unwrap(),
            "Alt+Shift+9"
        );
        let spec = parse_hotkey("ctrl+alt+shift+a").unwrap();
        assert!(spec.ctrl && spec.alt && spec.shift);
        assert_eq!(spec.key, "A");
    }

    #[test]
    fn rejects_invalid_or_incomplete_hotkeys_with_chinese_errors() {
        for bad in [
            "",
            "   ",
            "H",
            "Ctrl",
            "Ctrl+Shift",
            "Ctrl+Shift+",
            "+H",
            "Ctrl+Shift+AB",
            "Ctrl+Shift+H+K",
            "Ctrl+Ctrl+H",
            "Win+Shift+H",
            "Ctrl+Shift+F13",
            "Ctrl+Shift+Space",
        ] {
            let err = parse_hotkey(bad).unwrap_err();
            assert!(
                err.contains("快捷键") || err.contains("不支持") || err.contains("格式"),
                "unexpected error for {bad:?}: {err}"
            );
        }
        assert!(parse_hotkey("Ctrl+Shift+F13")
            .unwrap_err()
            .contains("F1-F12"));
        assert!(parse_hotkey("Shift+H")
            .map(|s| s.normalize())
            .is_ok());
        assert!(parse_hotkey("Alt+0").is_ok());
    }

    #[test]
    fn accepts_macos_option_alias_and_normalizes_to_alt() {
        assert_eq!(normalize_hotkey("Option+Shift+H").unwrap(), "Alt+Shift+H");
        assert_eq!(normalize_hotkey("Opt+Ctrl+F5").unwrap(), "Ctrl+Alt+F5");
        assert_eq!(normalize_hotkey("Alt+Opt+H").unwrap_err(), "快捷键修饰键重复：Alt");
    }

    #[test]
    fn macos_virtual_keycode_covers_all_48_keys_uniquely_with_exact_values() {
        let expected: &[(&str, u32)] = &[
            ("A", 0x00), ("S", 0x01), ("D", 0x02), ("F", 0x03),
            ("H", 0x04), ("G", 0x05), ("Z", 0x06), ("X", 0x07),
            ("C", 0x08), ("V", 0x09), ("B", 0x0B), ("Q", 0x0C),
            ("W", 0x0D), ("E", 0x0E), ("R", 0x0F), ("Y", 0x10),
            ("T", 0x11), ("O", 0x1F), ("U", 0x20), ("I", 0x22),
            ("P", 0x23), ("L", 0x25), ("J", 0x26), ("K", 0x28),
            ("N", 0x2D), ("M", 0x2E),
            ("1", 0x12), ("2", 0x13), ("3", 0x14), ("4", 0x15),
            ("5", 0x17), ("6", 0x16), ("7", 0x1A), ("8", 0x1C),
            ("9", 0x19), ("0", 0x1D),
            ("F1", 0x7A), ("F2", 0x78), ("F3", 0x63), ("F4", 0x76),
            ("F5", 0x60), ("F6", 0x61), ("F7", 0x62), ("F8", 0x64),
            ("F9", 0x65), ("F10", 0x6D), ("F11", 0x67), ("F12", 0x6F),
        ];
        assert_eq!(expected.len(), 48, "must cover A-Z (26) + 0-9 (10) + F1-F12 (12)");
        let mut seen = std::collections::BTreeSet::new();
        for (key, code) in expected {
            assert_eq!(
                macos_virtual_keycode(key),
                Some(*code),
                "wrong ANSI keycode for {key}"
            );
            assert!(seen.insert(*code), "duplicate keycode 0x{code:02X} for {key}");
        }
        assert_eq!(seen.len(), 48);
        for unsupported in ["", "AB", "F13", "Space", "?", "Win"] {
            assert_eq!(macos_virtual_keycode(unsupported), None, "unsupported {unsupported:?}");
        }
        // Lowercase input is accepted and normalized to the same keycode.
        assert_eq!(macos_virtual_keycode("a"), Some(0x00));
        assert_eq!(macos_virtual_keycode("f12"), Some(0x6F));
    }

    #[test]
    fn temp_hidden_state_toggles_and_restores_explicitly() {
        assert_eq!(toggled_overlay_temp_hidden(false), true);
        assert_eq!(toggled_overlay_temp_hidden(true), false);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn hotkey_callback_reentrant_shutdown_does_not_deadlock() {
        use std::sync::mpsc;
        use std::sync::Mutex;
        use std::time::Duration;

        let entered = Arc::new(Mutex::new(false));
        let (entered_tx, entered_rx) = mpsc::channel::<()>();
        let (release_tx, release_rx) = mpsc::channel::<()>();
        let (done_tx, done_rx) = mpsc::channel::<()>();
        let release_rx = Arc::new(Mutex::new(release_rx));
        let entered_flag = entered.clone();
        let callback: HotkeyCallback = Arc::new(move || {
            *entered_flag.lock().unwrap() = true;
            let _ = entered_tx.send(());
            let _ = release_rx
                .lock()
                .unwrap()
                .recv_timeout(Duration::from_secs(2));
            // Re-entrant hot-update/unregister from inside the callback must not
            // wait on the callback thread itself.
            let _ = apply(None, Arc::new(|| {}));
            let _ = done_tx.send(());
        });
        let trigger = platform::test_spawn_callback_worker(callback).unwrap();
        trigger.send(()).unwrap();
        entered_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        // Main thread can stop/apply while the callback is still blocked.
        assert!(apply(None, Arc::new(|| {})).is_ok());
        release_tx.send(()).unwrap();
        done_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        assert!(*entered.lock().unwrap());
        shutdown();
    }

    #[test]
    fn apply_none_is_safe_and_clears_status() {
        let _ = apply(None, std::sync::Arc::new(|| {}));
        shutdown();
        let (active, _) = status();
        assert!(!active);
    }
}
