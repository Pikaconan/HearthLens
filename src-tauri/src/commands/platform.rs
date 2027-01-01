use crate::platform::{self, PlatformCapabilities};

#[tauri::command]
pub(crate) async fn get_platform_capabilities() -> Result<PlatformCapabilities, String> {
    Ok(platform::current_capabilities())
}

#[tauri::command]
pub(crate) async fn open_macos_privacy_settings(pane: String) -> Result<(), String> {
    platform::open_macos_privacy_settings(&pane)
}
