//! Cross-platform capability descriptors and OS-specific privacy helpers.
//!
//! All capability decisions are pure constants per target OS so business logic
//! can short-circuit Windows-only features on macOS without scattering
//! `#[cfg]` blocks through the game logic. The macOS permission probes are
//! read-only and never prompt the user.

use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlatformCapabilities {
    /// `"windows" | "macos" | "linux"`
    pub os: String,
    pub supports_recording: bool,
    pub supports_fps_monitor: bool,
    pub supports_stream_rank_auto_capture: bool,
    pub supports_bnet_account_switch: bool,
    /// Always `true` on non-macOS platforms.
    pub macos_accessibility_granted: bool,
    /// Always `true` on non-macOS platforms.
    pub macos_screen_recording_granted: bool,
}

pub const fn os_name() -> &'static str {
    if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else {
        "linux"
    }
}

/// Windows Media Foundation / WGC game capture is only implemented on Windows.
pub const fn supports_recording() -> bool {
    cfg!(target_os = "windows")
}

pub const fn supports_fps_monitor() -> bool {
    cfg!(target_os = "windows")
}

pub const fn supports_stream_rank_auto_capture() -> bool {
    cfg!(target_os = "windows")
}

/// Battle.net account switching relies on Windows registry/process/cookie
/// paths, so it is disabled on macOS in this release.
pub const fn supports_bnet_account_switch() -> bool {
    cfg!(target_os = "windows")
}

/// Build the capability snapshot from raw OS name and probed permission bits.
/// Pure so both Windows and macOS CI can verify the desktop profiles.
pub fn build_capabilities(
    os: &str,
    macos_accessibility_granted: bool,
    macos_screen_recording_granted: bool,
) -> PlatformCapabilities {
    let windows = os == "windows";
    let macos = os == "macos";
    PlatformCapabilities {
        os: os.to_string(),
        supports_recording: windows,
        supports_fps_monitor: windows,
        supports_stream_rank_auto_capture: windows,
        supports_bnet_account_switch: windows,
        macos_accessibility_granted: if macos {
            macos_accessibility_granted
        } else {
            true
        },
        macos_screen_recording_granted: if macos {
            macos_screen_recording_granted
        } else {
            true
        },
    }
}

pub fn current_capabilities() -> PlatformCapabilities {
    #[cfg(target_os = "macos")]
    {
        let accessibility = crate::overlay_win32::macos_accessibility_granted();
        let screen_recording = crate::overlay_win32::macos_screen_recording_granted();
        // Idempotent retry: if the listen-only scroll-wheel tap previously
        // exited because Accessibility was denied, a capability refresh after
        // the user grants permission restarts it automatically.
        if accessibility {
            let _ = crate::overlay_win32::ensure_mouse_wheel_observer_running();
        }
        build_capabilities(os_name(), accessibility, screen_recording)
    }
    #[cfg(not(target_os = "macos"))]
    {
        build_capabilities(os_name(), true, true)
    }
}

/// Map a whitelisted privacy pane name to its fixed System Settings deep link.
/// Any other input is rejected so a caller can never inject an arbitrary URL.
pub fn privacy_pane_url(pane: &str) -> Result<&'static str, String> {
    // Exact whitelist match: no trimming, so control characters or padded
    // strings can never slip through.
    match pane {
        "accessibility" => Ok(
            "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
        ),
        "screen_recording" => Ok(
            "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
        ),
        _ => Err("不支持的 macOS 隐私设置面板（仅支持 accessibility / screen_recording）".into()),
    }
}

/// Open one of the whitelisted macOS Privacy & Security panes without a shell.
pub fn open_macos_privacy_settings(pane: &str) -> Result<(), String> {
    let url = privacy_pane_url(pane)?;
    #[cfg(target_os = "macos")]
    {
        let status = std::process::Command::new("/usr/bin/open")
            .arg(url)
            .status()
            .map_err(|e| format!("无法打开 macOS 系统设置：{e}"))?;
        if !status.success() {
            return Err("无法打开 macOS 系统设置，请手动前往「系统设置 → 隐私与安全性」".into());
        }
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = url;
        Err("当前系统不是 macOS，无法打开 macOS 隐私设置".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_profile_enables_all_desktop_features_and_grants_are_true() {
        let caps = build_capabilities("windows", false, false);
        assert_eq!(caps.os, "windows");
        assert!(caps.supports_recording);
        assert!(caps.supports_fps_monitor);
        assert!(caps.supports_stream_rank_auto_capture);
        assert!(caps.supports_bnet_account_switch);
        // Permission bits are macOS-only and must always read true elsewhere.
        assert!(caps.macos_accessibility_granted);
        assert!(caps.macos_screen_recording_granted);
    }

    #[test]
    fn macos_profile_disables_windows_only_features_and_reports_permissions() {
        let denied = build_capabilities("macos", false, false);
        assert_eq!(denied.os, "macos");
        assert!(!denied.supports_recording);
        assert!(!denied.supports_fps_monitor);
        assert!(!denied.supports_stream_rank_auto_capture);
        assert!(!denied.supports_bnet_account_switch);
        assert!(!denied.macos_accessibility_granted);
        assert!(!denied.macos_screen_recording_granted);

        let granted = build_capabilities("macos", true, true);
        assert!(granted.macos_accessibility_granted);
        assert!(granted.macos_screen_recording_granted);
        assert!(!granted.supports_recording);
    }

    #[test]
    fn linux_profile_is_conservative() {
        let caps = build_capabilities("linux", false, false);
        assert_eq!(caps.os, "linux");
        assert!(!caps.supports_recording);
        assert!(!caps.supports_bnet_account_switch);
        assert!(caps.macos_accessibility_granted);
        assert!(caps.macos_screen_recording_granted);
    }

    #[test]
    fn privacy_pane_whitelist_only_accepts_known_panes() {
        assert_eq!(
            privacy_pane_url("accessibility").unwrap(),
            "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
        );
        assert_eq!(
            privacy_pane_url("screen_recording").unwrap(),
            "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
        );
        for bad in [
            "",
            "camera",
            "microphone",
            "accessibility?x=1",
            "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
            "accessibility; open /Applications/Calculator.app",
            "screen_recording\n",
        ] {
            assert!(privacy_pane_url(bad).is_err(), "must reject {bad:?}");
        }
    }
}
