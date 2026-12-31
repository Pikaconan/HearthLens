//! Global overlay hotkey registration.
//!
//! Windows uses a dedicated message-pump thread with `RegisterHotKey` /
//! `UnregisterHotKey` and a minimal `extern "system"` FFI binding so no extra
//! crate features or dependencies are needed. Other platforms expose the same
//! interface as a safe stub for future macOS support.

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
            "alt" => {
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

#[cfg(not(target_os = "windows"))]
mod platform {
    use super::{HotkeyCallback, HotkeySpec};

    pub struct Registration;

    impl Registration {
        fn stop(self) {}
    }

    pub fn apply(_spec: Option<HotkeySpec>, _callback: HotkeyCallback) -> Result<(), String> {
        // Clean stub for future macOS implementation.
        Ok(())
    }

    pub fn shutdown() {}

    pub fn status() -> (bool, Option<String>) {
        (false, None)
    }
}

pub use platform::status;

pub fn apply(spec: Option<HotkeySpec>, callback: HotkeyCallback) -> Result<(), String> {
    platform::apply(spec, callback)
}

pub fn shutdown() {
    platform::shutdown();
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
