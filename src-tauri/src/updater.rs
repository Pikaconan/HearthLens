//! Client-side HearthLens update check + verified in-app auto update
//! (Windows x86_64 + macOS universal).
//!
//! Reads the read-only `/v1/release.json` manifest from the official
//! HearthLens-Data origin, validates signed auto-update metadata with the
//! hard-coded Ed25519 release public key, streams downloads with SHA-256 +
//! signature verification, and hands off to the shell-free bootstrap helper.

pub mod apply;

use crate::meta_browser::resolve_meta_api_base_url;
use crate::AppState;
use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use ring::digest::{Context as Sha256Context, SHA256};
use ring::signature::{UnparsedPublicKey, ED25519};
use tokio::io::AsyncWriteExt;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write as _;
use std::path::{Path, PathBuf};
#[cfg(any(target_os = "windows", target_os = "macos", test))]
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, State};

pub use apply::handle_cli_update_args;

const UPDATE_TIMEOUT_SECS: u64 = 8;
const DOWNLOAD_CONNECT_TIMEOUT_SECS: u64 = 10;
const DOWNLOAD_TOTAL_TIMEOUT_SECS: u64 = 1800;
const PROGRESS_EMIT_INTERVAL_MS: u64 = 120;
const RELEASE_TAG_BASE_URL: &str = "https://github.com/Pikaconan/HearthLens/releases/tag";
const MAX_NOTES_CHARS: usize = 2000;
const MAX_AUTO_UPDATE_BYTES: u64 = 256 * 1024 * 1024;

/// Official Ed25519 release signing public key (raw 32 bytes, standard Base64).
pub const UPDATE_PUBLIC_KEY_B64: &str = "fI4B6kRNR5hccmsmRnat9ruaN9XKa93MmEh907E0+Qk=";
const PLATFORM_KEY_WINDOWS: &str = "windows-x86_64";
const PLATFORM_KEY_MACOS: &str = "macos-universal";
const CANONICAL_UPDATE_PREFIX: &str = "hearthlens-update-v1";

pub const AUTO_UPDATE_UNWRITABLE_WINDOWS: &str = "当前程序目录无写入权限，请使用浏览器下载";
pub const AUTO_UPDATE_UNWRITABLE_MACOS: &str = "请先将炉镜拖入「应用程序」文件夹后再使用自动更新";

const ERR_TIMEOUT: &str = "连接更新服务超时，请稍后重试";
const ERR_NETWORK: &str = "网络不可用，请检查网络连接后重试";
const ERR_RESPONSE: &str = "更新服务响应异常，请稍后重试";
const ERR_CLIENT: &str = "初始化网络客户端失败，请稍后重试";
const ERR_CONFIG: &str = "更新服务配置异常，请稍后重试";
const ERR_GENERIC: &str = "检查更新失败，请稍后重试";
const ERR_DOWNLOAD_CANCELLED: &str = "__cancelled__";
const ERR_DOWNLOAD_FAILED: &str = "下载失败，请稍后重试或使用浏览器下载";
const ERR_DOWNLOAD_TIMEOUT: &str = "下载超时，请检查网络后重试";
const ERR_DOWNLOAD_NETWORK: &str = "网络不可用，下载失败，请重试";
const ERR_DOWNLOAD_SIZE: &str = "下载文件大小校验失败，请重新下载";
const ERR_VERIFY_FAILED: &str = "更新包校验失败，请重新下载";
const ERR_APPLY_NOT_READY: &str = "更新包尚未准备好，请先完成下载";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub current_version: String,
    pub latest_version: String,
    pub latest_tag: String,
    pub has_update: bool,
    pub published_at: Option<String>,
    pub notes: Option<String>,
    pub download_url: String,
    pub download_filename: Option<String>,
    pub download_size: Option<u64>,
    pub release_url: String,
    pub platform: String,
    pub checked_at: i64,
    pub can_auto_update: bool,
    pub auto_update_unavailable_reason: Option<String>,
    pub auto_update_filename: Option<String>,
    pub auto_update_size: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrustedAutoUpdate {
    pub tag: String,
    pub version: String,
    pub platform_key: String,
    pub platform: String,
    pub download_url: String,
    pub filename: String,
    pub size: u64,
    pub sha256: String,
    pub signature: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppUpdateProgress {
    /// "idle" | "downloading" | "verifying" | "ready" | "applying" | "cancelled" | "error"
    pub phase: String,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub percent: f64,
    pub version: Option<String>,
    pub error: Option<String>,
    /// Global monotonic sequence inside the backend manager (never decreases).
    pub seq: u64,
    /// Backend-managed download transaction identifier.
    pub transaction_id: u64,
}

impl Default for AppUpdateProgress {
    fn default() -> Self {
        Self {
            phase: "idle".to_string(),
            downloaded_bytes: 0,
            total_bytes: 0,
            percent: 0.0,
            version: None,
            error: None,
            seq: 0,
            transaction_id: 0,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AutoUpdateManifest {
    #[serde(default)]
    windows: Option<AutoUpdateAsset>,
    #[serde(default)]
    macos: Option<AutoUpdateAsset>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AutoUpdateAsset {
    #[serde(default)]
    filename: Option<String>,
    #[serde(default)]
    size: Option<u64>,
    #[serde(default)]
    sha256: Option<String>,
    #[serde(default)]
    signature: Option<String>,
    #[serde(default)]
    download_path: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReleaseManifest {
    #[serde(default)]
    schema_version: Option<u32>,
    #[serde(default)]
    tag: Option<String>,
    #[serde(default)]
    version: Option<String>,
    #[serde(default)]
    filename: Option<String>,
    #[serde(default)]
    size: Option<u64>,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    download_path: Option<String>,
    #[serde(default)]
    versioned_download_path: Option<String>,
    /// Accepted for forward compatibility but intentionally ignored: the
    /// release URL is always built from the fixed repository and validated tag.
    #[serde(default)]
    #[allow(dead_code)]
    release_url: Option<String>,
    #[serde(default)]
    notes: Option<String>,
    #[serde(default)]
    macos: Option<MacosReleaseAsset>,
    /// Kept as raw JSON so malformed/unknown auto-update metadata degrades
    /// silently instead of failing the whole update check.
    #[serde(default)]
    auto_update: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MacosReleaseAsset {
    #[serde(default)]
    filename: Option<String>,
    #[serde(default)]
    size: Option<u64>,
    #[serde(default)]
    download_path: Option<String>,
    #[serde(default)]
    versioned_download_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AutoUpdateWriteProbe {
    Writable,
    Unwritable(String),
}

fn parse_component(part: &str) -> Option<u64> {
    if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    part.parse::<u64>().ok()
}

fn parse_strict_semver(rest: &str) -> Option<(u64, u64, u64)> {
    if rest.is_empty() {
        return None;
    }
    let mut parts = rest.split('.');
    let major = parse_component(parts.next()?)?;
    let minor = parse_component(parts.next()?)?;
    let patch = parse_component(parts.next()?)?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

/// Parse a strict three-part semver string (`major.minor.patch`), accepting an
/// optional single leading lowercase `v`. No whitespace, suffix or extra parts.
pub fn parse_semver(raw: &str) -> Option<(u64, u64, u64)> {
    let rest = raw.strip_prefix('v').unwrap_or(raw);
    parse_strict_semver(rest)
}

/// True only when both versions are valid and `latest` is strictly newer.
pub fn is_newer_version(current: &str, latest: &str) -> bool {
    match (parse_semver(current), parse_semver(latest)) {
        (Some(current), Some(latest)) => latest > current,
        _ => false,
    }
}

fn is_valid_release_tag(tag: &str) -> bool {
    let Some(rest) = tag.strip_prefix('v') else {
        return false;
    };
    parse_strict_semver(rest).is_some()
}

/// Build the exact 6-line LF-separated canonical update signing message.
pub fn build_canonical_update_message(
    tag: &str,
    platform_key: &str,
    filename: &str,
    size: u64,
    sha256: &str,
) -> String {
    format!(
        "{CANONICAL_UPDATE_PREFIX}\n{tag}\n{platform_key}\n{filename}\n{size}\n{sha256}"
    )
}

fn decode_b64_exact<const N: usize>(raw: &str) -> Option<[u8; N]> {
    let decoded = STANDARD.decode(raw).ok()?;
    decoded.try_into().ok()
}

/// Verify a raw Ed25519 signature (standard Base64, 64 bytes) over `message`
/// using a raw 32-byte public key (standard Base64).
pub fn verify_ed25519_signature(
    public_key_b64: &str,
    message: &[u8],
    signature_b64: &str,
) -> bool {
    let Some(public_key) = decode_b64_exact::<32>(public_key_b64) else {
        return false;
    };
    let Ok(signature) = STANDARD.decode(signature_b64) else {
        return false;
    };
    if signature.len() != 64 {
        return false;
    }
    UnparsedPublicKey::new(&ED25519, public_key.as_ref())
        .verify(message, &signature)
        .is_ok()
}

pub fn verify_update_signature(message: &str, signature_b64: &str) -> bool {
    verify_ed25519_signature(UPDATE_PUBLIC_KEY_B64, message.as_bytes(), signature_b64)
}

fn platform_key_for_update(platform: &str) -> Option<&'static str> {
    match platform {
        "windows" => Some(PLATFORM_KEY_WINDOWS),
        "macos" => Some(PLATFORM_KEY_MACOS),
        _ => None,
    }
}

/// Recompute a file's size + SHA-256 and verify its Ed25519 signature against
/// the canonical 6-line metadata message. Used before replacing any binary.
#[allow(clippy::too_many_arguments)]
pub(crate) fn open_and_verify_locked_file(
    path: &Path,
    tag: &str,
    platform: &str,
    filename: &str,
    expected_size: u64,
    expected_sha256: &str,
    signature_b64: &str,
    public_key_b64: &str,
) -> Result<fs::File, String> {
    if expected_size == 0 || expected_size > MAX_AUTO_UPDATE_BYTES || !is_lower_sha256_hex(expected_sha256) {
        return Err(ERR_VERIFY_FAILED.to_string());
    }
    let Some(platform_key) = platform_key_for_update(platform) else {
        return Err(ERR_VERIFY_FAILED.to_string());
    };
    let mut file = apply::open_regular(path, false).map_err(|_| ERR_VERIFY_FAILED.to_string())?;
    let meta = file.metadata().map_err(|_| ERR_VERIFY_FAILED.to_string())?;
    if meta.file_type().is_symlink() || !meta.is_file() || meta.len() != expected_size {
        return Err(ERR_VERIFY_FAILED.to_string());
    }
    let mut hasher = Sha256Context::new(&SHA256);
    let mut buffer = [0u8; 64 * 1024];
    let mut total: u64 = 0;
    loop {
        let read = std::io::Read::read(&mut file, &mut buffer)
            .map_err(|_| ERR_VERIFY_FAILED.to_string())?;
        if read == 0 {
            break;
        }
        total = total
            .checked_add(read as u64)
            .ok_or_else(|| ERR_VERIFY_FAILED.to_string())?;
        if total > expected_size {
            return Err(ERR_VERIFY_FAILED.to_string());
        }
        hasher.update(&buffer[..read]);
    }
    if total != expected_size {
        return Err(ERR_VERIFY_FAILED.to_string());
    }
    let actual = hex_lower(hasher.finish().as_ref());
    if actual != expected_sha256 {
        return Err(ERR_VERIFY_FAILED.to_string());
    }
    let message = build_canonical_update_message(
        tag,
        platform_key,
        filename,
        expected_size,
        expected_sha256,
    );
    if !verify_ed25519_signature(public_key_b64, message.as_bytes(), signature_b64) {
        return Err(ERR_VERIFY_FAILED.to_string());
    }
    std::io::Seek::rewind(&mut file).map_err(|_| ERR_VERIFY_FAILED.to_string())?;
    Ok(file)
}

fn is_lower_sha256_hex(raw: &str) -> bool {
    raw.len() == 64 && raw.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

async fn verify_trusted_metadata(trusted: &TrustedAutoUpdate) -> bool {
    if !is_valid_release_tag(&trusted.tag)
        || !is_lower_sha256_hex(&trusted.sha256)
        || trusted.size == 0
        || trusted.size > MAX_AUTO_UPDATE_BYTES
    {
        return false;
    }
    let Some(platform_key) = platform_key_for_update(&trusted.platform) else {
        return false;
    };
    let message = build_canonical_update_message(
        &trusted.tag,
        platform_key,
        &trusted.filename,
        trusted.size,
        &trusted.sha256,
    );
    verify_update_signature(&message, &trusted.signature)
}

/// Validate a server-provided relative download path.
///
/// Only strict `/dl/<single-safe-segment>` paths are accepted. The optional
/// query is limited to the platform-specific `platform=<os>` parameter.
pub fn validate_download_path(raw: &str, platform: &str) -> Option<String> {
    if raw.is_empty() || raw.len() > 256 {
        return None;
    }
    if raw.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return None;
    }
    let lower = raw.to_ascii_lowercase();
    if raw.contains('\\')
        || raw.contains('#')
        || raw.contains("..")
        || raw.contains("://")
        || raw.contains('%')
        || lower.contains("%2e")
        || lower.contains("%2f")
        || lower.contains("%5c")
    {
        return None;
    }
    if !raw.starts_with("/dl/") || raw.contains("//") {
        return None;
    }
    let (path_part, query) = match raw.split_once('?') {
        Some((path, query)) => (path, Some(query)),
        None => (raw, None),
    };
    match platform {
        // macOS must explicitly request the DMG endpoint: `/dl/<tag>` without
        // `platform=macos` serves the Windows `.exe` on the Worker.
        "macos" => {
            if query != Some("platform=macos") {
                return None;
            }
        }
        "windows" => {
            if let Some(query) = query {
                if query != "platform=windows" {
                    return None;
                }
            }
        }
        _ => return None,
    }
    let segment = path_part.strip_prefix("/dl/")?;
    if segment.is_empty() || segment.contains('/') || segment == "." || segment == ".." {
        return None;
    }
    if !segment
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return None;
    }
    Some(raw.to_string())
}

/// Strict auto-update download path: must point at the exact current tag and
/// use only the platform-specific auto-update endpoint.
pub fn validate_auto_update_download_path(raw: &str, platform: &str, tag: &str) -> Option<String> {
    if !is_valid_release_tag(tag) {
        return None;
    }
    let allowed = match platform {
        "windows" => {
            raw == format!("/dl/{tag}") || raw == format!("/dl/{tag}?platform=windows")
        }
        "macos" => raw == format!("/dl/{tag}?platform=macos-tarball"),
        _ => false,
    };
    if allowed {
        Some(raw.to_string())
    } else {
        None
    }
}

fn sanitize_filename(raw: Option<&str>) -> Option<String> {
    let raw = raw?;
    if raw.is_empty() || raw.len() > 255 {
        return None;
    }
    if raw.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return None;
    }
    if raw.contains('/') || raw.contains('\\') || raw.contains("..") {
        return None;
    }
    if raw == "." || raw == ".." {
        return None;
    }
    Some(raw.to_string())
}

fn normalize_optional_text(raw: Option<&str>) -> Option<String> {
    let raw = raw?;
    let filtered: String = raw.chars().filter(|c| !c.is_control()).collect();
    let trimmed = filtered.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(trimmed.to_string())
}

/// Normalize optional release notes: unify line endings to `\n`, strip control
/// characters except `\n`, trim, and clip by Unicode scalar value to 2000 chars.
pub fn normalize_release_notes(raw: Option<&str>) -> Option<String> {
    let raw = raw?;
    let mut normalized = String::new();
    let chars: Vec<char> = raw.chars().collect();
    let mut index = 0;
    while index < chars.len() {
        let c = chars[index];
        if c == '\r' {
            if index + 1 < chars.len() && chars[index + 1] == '\n' {
                index += 1;
            }
            normalized.push('\n');
            index += 1;
            continue;
        }
        if c.is_control() && c != '\n' {
            index += 1;
            continue;
        }
        normalized.push(c);
        index += 1;
    }
    let trimmed = normalized.trim();
    if trimmed.is_empty() {
        return None;
    }
    let clipped: String = trimmed.chars().take(MAX_NOTES_CHARS).collect();
    let clipped = clipped.trim_end();
    if clipped.is_empty() {
        None
    } else {
        Some(clipped.to_string())
    }
}

fn build_notes(raw: Option<&str>) -> Option<String> {
    normalize_release_notes(raw)
}

fn current_platform() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else {
        "windows"
    }
}

fn now_unix_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn probe_directory_writable(dir: &Path) -> bool {
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let probe = dir.join(format!(
        ".hearthlens-write-probe-{}-{nonce}",
        std::process::id()
    ));
    match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe)
    {
        Ok(mut file) => {
            let wrote = file.write_all(b"probe").is_ok();
            drop(file);
            let _ = fs::remove_file(&probe);
            wrote
        }
        Err(_) => false,
    }
}

fn normalize_probe_path(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

fn probe_windows_write_for_exe(current_exe: &Path) -> AutoUpdateWriteProbe {
    let Some(parent) = current_exe.parent() else {
        return AutoUpdateWriteProbe::Unwritable(AUTO_UPDATE_UNWRITABLE_WINDOWS.to_string());
    };
    if probe_directory_writable(parent) {
        AutoUpdateWriteProbe::Writable
    } else {
        AutoUpdateWriteProbe::Unwritable(AUTO_UPDATE_UNWRITABLE_WINDOWS.to_string())
    }
}

fn probe_macos_write_for_exe(current_exe: &Path) -> AutoUpdateWriteProbe {
    let normalized = normalize_probe_path(current_exe);
    if normalized.starts_with("/Volumes/") || normalized.contains("/AppTranslocation/") {
        return AutoUpdateWriteProbe::Unwritable(AUTO_UPDATE_UNWRITABLE_MACOS.to_string());
    }
    let Some(app_bundle) = current_exe.ancestors().find(|ancestor| {
        ancestor
            .file_name()
            .and_then(|name| name.to_str())
            .map(|name| name == "HearthLens.app")
            .unwrap_or(false)
    }) else {
        return AutoUpdateWriteProbe::Unwritable(AUTO_UPDATE_UNWRITABLE_MACOS.to_string());
    };
    let Some(parent) = app_bundle.parent() else {
        return AutoUpdateWriteProbe::Unwritable(AUTO_UPDATE_UNWRITABLE_MACOS.to_string());
    };
    if probe_directory_writable(parent) && probe_directory_writable(app_bundle) {
        AutoUpdateWriteProbe::Writable
    } else {
        AutoUpdateWriteProbe::Unwritable(AUTO_UPDATE_UNWRITABLE_MACOS.to_string())
    }
}

pub fn probe_update_write_permission_for_exe(platform: &str, current_exe: &Path) -> AutoUpdateWriteProbe {
    if platform == "macos" {
        probe_macos_write_for_exe(current_exe)
    } else {
        probe_windows_write_for_exe(current_exe)
    }
}

pub fn probe_update_write_permission(platform: &str) -> AutoUpdateWriteProbe {
    match std::env::current_exe() {
        Ok(exe) => probe_update_write_permission_for_exe(platform, &exe),
        Err(_) => AutoUpdateWriteProbe::Unwritable(if platform == "macos" {
            AUTO_UPDATE_UNWRITABLE_MACOS.to_string()
        } else {
            AUTO_UPDATE_UNWRITABLE_WINDOWS.to_string()
        }),
    }
}

fn validate_auto_update_asset(
    auto_update: Option<&AutoUpdateManifest>,
    tag: &str,
    version: &str,
    base_url: &str,
    platform: &str,
    public_key_b64: &str,
) -> Option<TrustedAutoUpdate> {
    let auto_update = auto_update?;
    let (platform_key, asset) = match platform {
        "windows" => (PLATFORM_KEY_WINDOWS, auto_update.windows.as_ref()?),
        "macos" => (PLATFORM_KEY_MACOS, auto_update.macos.as_ref()?),
        _ => return None,
    };
    let filename = sanitize_filename(asset.filename.as_deref())?;
    let lower_name = filename.to_ascii_lowercase();
    match platform {
        "windows" if !lower_name.ends_with(".exe") => return None,
        "macos" if !lower_name.ends_with(".app.tar.gz") => return None,
        _ => {}
    }
    let size = asset.size?;
    if size == 0 || size > MAX_AUTO_UPDATE_BYTES {
        return None;
    }
    let sha256 = asset.sha256.as_deref()?;
    if !is_lower_sha256_hex(sha256) {
        return None;
    }
    let signature = asset.signature.as_deref()?;
    if STANDARD.decode(signature).ok()?.len() != 64 {
        return None;
    }
    let download_path = asset.download_path.as_deref()?;
    let valid_path = validate_auto_update_download_path(download_path, platform, tag)?;
    let message = build_canonical_update_message(tag, platform_key, &filename, size, sha256);
    if !verify_ed25519_signature(public_key_b64, message.as_bytes(), signature) {
        return None;
    }
    Some(TrustedAutoUpdate {
        tag: tag.to_string(),
        version: version.to_string(),
        platform_key: platform_key.to_string(),
        platform: platform.to_string(),
        download_url: format!("{base_url}{valid_path}"),
        filename,
        size,
        sha256: sha256.to_string(),
        signature: signature.to_string(),
    })
}

/// Validate and normalize a `/v1/release.json` payload into a structured
/// update result. Pure baseline assumes the runtime write probe is writable;
/// the Tauri command supplies the real probe via `build_update_result_with_probe`.
pub fn build_update_result(
    manifest_json: &str,
    current_version: &str,
    base_url: &str,
    platform: &str,
    checked_at: i64,
) -> Result<UpdateCheckResult, String> {
    build_update_result_with_probe(
        manifest_json,
        current_version,
        base_url,
        platform,
        checked_at,
        AutoUpdateWriteProbe::Writable,
    )
    .map(|(result, _)| result)
}

pub fn build_update_result_with_probe(
    manifest_json: &str,
    current_version: &str,
    base_url: &str,
    platform: &str,
    checked_at: i64,
    write_probe: AutoUpdateWriteProbe,
) -> Result<(UpdateCheckResult, Option<TrustedAutoUpdate>), String> {
    build_update_result_with_probe_and_pubkey(
        manifest_json,
        current_version,
        base_url,
        platform,
        checked_at,
        write_probe,
        UPDATE_PUBLIC_KEY_B64,
    )
}

#[allow(clippy::too_many_arguments)]
fn build_update_result_with_probe_and_pubkey(
    manifest_json: &str,
    current_version: &str,
    base_url: &str,
    platform: &str,
    checked_at: i64,
    write_probe: AutoUpdateWriteProbe,
    public_key_b64: &str,
) -> Result<(UpdateCheckResult, Option<TrustedAutoUpdate>), String> {
    let base = crate::meta_browser::validate_meta_api_base_url(base_url)
        .map_err(|_| ERR_CONFIG.to_string())?;
    if base.is_empty() {
        return Err(ERR_CONFIG.to_string());
    }
    let manifest: ReleaseManifest =
        serde_json::from_str(manifest_json).map_err(|_| ERR_RESPONSE.to_string())?;
    if let Some(schema) = manifest.schema_version {
        if schema != 1 {
            return Err(ERR_RESPONSE.to_string());
        }
    }
    let tag = manifest.tag.as_deref().unwrap_or("");
    if !is_valid_release_tag(tag) {
        return Err(ERR_RESPONSE.to_string());
    }
    let version = manifest.version.as_deref().unwrap_or("");
    if version != &tag[1..] || parse_semver(version).is_none() {
        return Err(ERR_RESPONSE.to_string());
    }
    let current = current_version.trim();
    let has_update = is_newer_version(current, version);
    let release_url = format!("{RELEASE_TAG_BASE_URL}/{tag}");
    let platform = if platform == "macos" { "macos" } else { "windows" };
    let notes = build_notes(manifest.notes.as_deref());
    let published_at = normalize_optional_text(manifest.published_at.as_deref());

    let (download_url, download_filename, download_size) = if platform == "macos" {
        let macos = manifest.macos.as_ref();
        let macos_path = macos.and_then(|asset| {
            asset
                .versioned_download_path
                .as_deref()
                .and_then(|path| validate_download_path(path, "macos"))
                .or_else(|| {
                    asset
                        .download_path
                        .as_deref()
                        .and_then(|path| validate_download_path(path, "macos"))
                })
        });
        match (macos, macos_path) {
            (Some(asset), Some(path)) => (
                format!("{base}{path}"),
                sanitize_filename(asset.filename.as_deref()),
                asset.size,
            ),
            // Old Worker without macOS asset metadata: point to the release
            // page instead of offering the Windows .exe filename/size.
            _ => (release_url.clone(), None, None),
        }
    } else {
        let download_path = manifest
            .versioned_download_path
            .as_deref()
            .and_then(|path| validate_download_path(path, "windows"))
            .or_else(|| {
                manifest
                    .download_path
                    .as_deref()
                    .and_then(|path| validate_download_path(path, "windows"))
            })
            .unwrap_or_else(|| format!("/dl/{tag}"));
        (
            format!("{base}{download_path}"),
            sanitize_filename(manifest.filename.as_deref()),
            manifest.size,
        )
    };

    let auto_update_manifest = manifest
        .auto_update
        .as_ref()
        .and_then(|value| serde_json::from_value::<AutoUpdateManifest>(value.clone()).ok());
    let trusted_candidate = if has_update {
        validate_auto_update_asset(
            auto_update_manifest.as_ref(),
            tag,
            version,
            &base,
            platform,
            public_key_b64,
        )
    } else {
        None
    };
    let mut can_auto_update = false;
    let mut auto_update_unavailable_reason = None;
    let mut auto_update_filename = None;
    let mut auto_update_size = None;
    let mut trusted_for_cache = None;
    if let Some(candidate) = trusted_candidate {
        auto_update_filename = Some(candidate.filename.clone());
        auto_update_size = Some(candidate.size);
        trusted_for_cache = Some(candidate);
        match write_probe {
            AutoUpdateWriteProbe::Writable => {
                can_auto_update = true;
            }
            AutoUpdateWriteProbe::Unwritable(reason) => {
                auto_update_unavailable_reason = Some(reason);
            }
        }
    }

    Ok((
        UpdateCheckResult {
            current_version: current.to_string(),
            latest_version: version.to_string(),
            latest_tag: tag.to_string(),
            has_update,
            published_at,
            notes,
            download_url,
            download_filename,
            download_size,
            release_url,
            platform: platform.to_string(),
            checked_at,
            can_auto_update,
            auto_update_unavailable_reason,
            auto_update_filename,
            auto_update_size,
        },
        trusted_for_cache,
    ))
}

// ==================== Managed updater state ====================

#[derive(Debug, Clone)]
struct ActiveUpdateTx {
    transaction_id: u64,
    trusted: TrustedAutoUpdate,
    cancel: Arc<AtomicBool>,
}

#[derive(Debug, Clone)]
struct ReadyArtifact {
    transaction_id: u64,
    trusted: TrustedAutoUpdate,
    path: PathBuf,
}

struct UpdaterInner {
    latest_candidate: Option<TrustedAutoUpdate>,
    active_tx: Option<ActiveUpdateTx>,
    ready_artifact: Option<ReadyArtifact>,
    progress: AppUpdateProgress,
    seq: u64,
    next_tx_id: u64,
}

pub struct UpdaterManager {
    updates_dir: PathBuf,
    inner: Mutex<UpdaterInner>,
}

impl UpdaterManager {
    pub fn new(updates_dir: PathBuf) -> Self {
        Self {
            updates_dir,
            inner: Mutex::new(UpdaterInner {
                latest_candidate: None,
                active_tx: None,
                ready_artifact: None,
                progress: AppUpdateProgress::default(),
                seq: 0,
                next_tx_id: 0,
            }),
        }
    }

    pub fn updates_dir(&self) -> &Path {
        &self.updates_dir
    }

    pub fn snapshot(&self) -> AppUpdateProgress {
        self.inner.lock().unwrap().progress.clone()
    }

    /// Only refresh the server candidate; never resets an in-flight download or
    /// an already-ready verified artifact.
    pub fn set_latest_candidate(&self, candidate: Option<TrustedAutoUpdate>) {
        self.inner.lock().unwrap().latest_candidate = candidate;
    }

    fn begin_download(
        &self,
    ) -> Result<(u64, TrustedAutoUpdate, Arc<AtomicBool>, AppUpdateProgress), String> {
        let mut inner = self.inner.lock().unwrap();
        if inner.active_tx.is_some() {
            return Err("更新下载正在进行中，请稍候".to_string());
        }
        if inner.progress.phase == "applying" {
            return Err("正在准备重启更新，请稍候".to_string());
        }
        let Some(trusted) = inner.latest_candidate.clone() else {
            return Err("当前没有可用的自动更新包，请重新检查更新".to_string());
        };
        let tx_id = inner.next_tx_id.saturating_add(1);
        inner.next_tx_id = tx_id;
        let cancel = Arc::new(AtomicBool::new(false));
        inner.active_tx = Some(ActiveUpdateTx {
            transaction_id: tx_id,
            trusted: trusted.clone(),
            cancel: cancel.clone(),
        });
        // Starting a new download replaces any previous ready artifact; the
        // new transaction is bound exclusively to this trusted snapshot.
        inner.ready_artifact = None;
        inner.seq = inner.seq.saturating_add(1);
        let progress = AppUpdateProgress {
            phase: "downloading".to_string(),
            downloaded_bytes: 0,
            total_bytes: trusted.size,
            percent: 0.0,
            version: Some(trusted.version.clone()),
            error: None,
            seq: inner.seq,
            transaction_id: tx_id,
        };
        inner.progress = progress.clone();
        Ok((tx_id, trusted, cancel, progress))
    }

    fn update_download_progress(
        &self,
        tx_id: u64,
        phase: &str,
        downloaded: u64,
        total: u64,
        version: &str,
        error: Option<String>,
    ) -> Option<AppUpdateProgress> {
        let mut inner = self.inner.lock().unwrap();
        let (matches, cancelled) = match inner.active_tx.as_ref() {
            Some(tx) if tx.transaction_id == tx_id => {
                (true, tx.cancel.load(Ordering::SeqCst))
            }
            _ => (false, false),
        };
        if !matches {
            return None;
        }
        if cancelled {
            return Some(inner.progress.clone());
        }
        inner.seq = inner.seq.saturating_add(1);
        let percent = if total > 0 {
            ((downloaded as f64 / total as f64) * 100.0).clamp(0.0, 100.0)
        } else {
            0.0
        };
        let progress = AppUpdateProgress {
            phase: phase.to_string(),
            downloaded_bytes: downloaded,
            total_bytes: total,
            percent,
            version: Some(version.to_string()),
            error,
            seq: inner.seq,
            transaction_id: tx_id,
        };
        inner.progress = progress.clone();
        Some(progress)
    }

    fn finish_download_success(
        &self,
        tx_id: u64,
        trusted: &TrustedAutoUpdate,
        path: PathBuf,
    ) -> Result<AppUpdateProgress, String> {
        let mut inner = self.inner.lock().unwrap();
        let (matches, cancelled) = match inner.active_tx.as_ref() {
            Some(tx) if tx.transaction_id == tx_id => {
                (true, tx.cancel.load(Ordering::SeqCst))
            }
            _ => (false, false),
        };
        if !matches {
            return Err("更新事务已失效".to_string());
        }
        if cancelled {
            return Err(ERR_DOWNLOAD_CANCELLED.to_string());
        }
        inner.active_tx = None;
        inner.ready_artifact = Some(ReadyArtifact {
            transaction_id: tx_id,
            trusted: trusted.clone(),
            path,
        });
        inner.seq = inner.seq.saturating_add(1);
        let progress = AppUpdateProgress {
            phase: "ready".to_string(),
            downloaded_bytes: trusted.size,
            total_bytes: trusted.size,
            percent: 100.0,
            version: Some(trusted.version.clone()),
            error: None,
            seq: inner.seq,
            transaction_id: tx_id,
        };
        inner.progress = progress.clone();
        Ok(progress)
    }

    fn finish_download_failure(
        &self,
        tx_id: u64,
        phase: &str,
        downloaded: u64,
        total: u64,
        version: &str,
        error: Option<String>,
    ) -> Option<AppUpdateProgress> {
        let mut inner = self.inner.lock().unwrap();
        let (matches, cancelled) = match inner.active_tx.as_ref() {
            Some(tx) if tx.transaction_id == tx_id => {
                (true, tx.cancel.load(Ordering::SeqCst))
            }
            _ => (false, false),
        };
        if !matches {
            return None;
        }
        inner.active_tx = None;
        let final_phase = if cancelled { "cancelled" } else { phase };
        let final_error = if cancelled { None } else { error };
        inner.seq = inner.seq.saturating_add(1);
        let percent = if total > 0 {
            ((downloaded as f64 / total as f64) * 100.0).clamp(0.0, 100.0)
        } else {
            0.0
        };
        let progress = AppUpdateProgress {
            phase: final_phase.to_string(),
            downloaded_bytes: downloaded,
            total_bytes: total,
            percent,
            version: Some(version.to_string()),
            error: final_error,
            seq: inner.seq,
            transaction_id: tx_id,
        };
        inner.progress = progress.clone();
        Some(progress)
    }

    fn cancel_download(&self) -> AppUpdateProgress {
        let mut inner = self.inner.lock().unwrap();
        let tx_info = inner.active_tx.as_ref().map(|tx| {
            tx.cancel.store(true, Ordering::SeqCst);
            (
                tx.transaction_id,
                tx.trusted.version.clone(),
                tx.trusted.size,
            )
        });
        if let Some((tx_id, version, total)) = tx_info {
            let downloaded = if inner.progress.transaction_id == tx_id {
                inner.progress.downloaded_bytes.min(total)
            } else {
                0
            };
            inner.seq = inner.seq.saturating_add(1);
            let percent = if total > 0 {
                ((downloaded as f64 / total as f64) * 100.0).clamp(0.0, 100.0)
            } else {
                0.0
            };
            let progress = AppUpdateProgress {
                phase: "cancelled".to_string(),
                downloaded_bytes: downloaded,
                total_bytes: total,
                percent,
                version: Some(version),
                error: None,
                seq: inner.seq,
                transaction_id: tx_id,
            };
            inner.progress = progress.clone();
        }
        inner.progress.clone()
    }

    /// Atomically claim the ready -> applying transition (exclusive against
    /// concurrent apply/start_download).
    fn begin_apply(&self) -> Result<ReadyArtifact, String> {
        let mut inner = self.inner.lock().unwrap();
        if inner.progress.phase == "applying" {
            return Err("正在准备重启并完成更新，请稍候".to_string());
        }
        if inner.active_tx.is_some() {
            return Err("更新下载尚未完成，请稍候".to_string());
        }
        if inner.progress.phase != "ready" {
            return Err(ERR_APPLY_NOT_READY.to_string());
        }
        let Some(artifact) = inner.ready_artifact.clone() else {
            return Err(ERR_APPLY_NOT_READY.to_string());
        };
        inner.seq = inner.seq.saturating_add(1);
        let progress = AppUpdateProgress {
            phase: "applying".to_string(),
            downloaded_bytes: artifact.trusted.size,
            total_bytes: artifact.trusted.size,
            percent: 100.0,
            version: Some(artifact.trusted.version.clone()),
            error: None,
            seq: inner.seq,
            transaction_id: artifact.transaction_id,
        };
        inner.progress = progress;
        Ok(artifact)
    }

    fn revert_applying_to_ready(&self, artifact: &ReadyArtifact) -> AppUpdateProgress {
        let mut inner = self.inner.lock().unwrap();
        let can_revert = inner.progress.phase == "applying"
            && inner.progress.transaction_id == artifact.transaction_id;
        if can_revert {
            inner.seq = inner.seq.saturating_add(1);
            inner.progress = AppUpdateProgress {
                phase: "ready".to_string(),
                downloaded_bytes: artifact.trusted.size,
                total_bytes: artifact.trusted.size,
                percent: 100.0,
                version: Some(artifact.trusted.version.clone()),
                error: None,
                seq: inner.seq,
                transaction_id: artifact.transaction_id,
            };
        }
        inner.progress.clone()
    }

    fn mark_apply_error(
        &self,
        artifact: &ReadyArtifact,
        message: &str,
        clear_ready: bool,
    ) -> AppUpdateProgress {
        let mut inner = self.inner.lock().unwrap();
        if clear_ready
            && inner
                .ready_artifact
                .as_ref()
                .map(|ready| ready.transaction_id == artifact.transaction_id)
                .unwrap_or(false)
        {
            inner.ready_artifact = None;
        }
        inner.seq = inner.seq.saturating_add(1);
        inner.progress = AppUpdateProgress {
            phase: "error".to_string(),
            downloaded_bytes: 0,
            total_bytes: artifact.trusted.size,
            percent: 0.0,
            version: Some(artifact.trusted.version.clone()),
            error: Some(message.to_string()),
            seq: inner.seq,
            transaction_id: artifact.transaction_id,
        };
        inner.progress.clone()
    }

    #[cfg(test)]
    fn ready_artifact(&self) -> Option<ReadyArtifact> {
        self.inner.lock().unwrap().ready_artifact.clone()
    }

    #[cfg(test)]
    fn latest_candidate_tag(&self) -> Option<String> {
        self.inner
            .lock()
            .unwrap()
            .latest_candidate
            .as_ref()
            .map(|candidate| candidate.tag.clone())
    }
}

// ==================== HTTP check ====================

fn build_update_client() -> Result<reqwest::Client, String> {
    static CLIENT: std::sync::OnceLock<Result<reqwest::Client, String>> =
        std::sync::OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(UPDATE_TIMEOUT_SECS))
                .connect_timeout(Duration::from_secs(5))
                .user_agent(format!("HearthLens/{}", env!("CARGO_PKG_VERSION")))
                .build()
                .map_err(|_| ERR_CLIENT.to_string())
        })
        .clone()
}

fn build_download_client() -> Result<reqwest::Client, String> {
    static CLIENT: std::sync::OnceLock<Result<reqwest::Client, String>> =
        std::sync::OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::custom(|attempt| {
                    if attempt.previous().len() >= 5 {
                        return attempt.error("too many redirects");
                    }
                    let url = attempt.url();
                    if url.scheme() != "https"
                        || !url.username().is_empty()
                        || url.password().is_some()
                    {
                        return attempt.error("unsafe redirect");
                    }
                    attempt.follow()
                }))
                .timeout(Duration::from_secs(DOWNLOAD_TOTAL_TIMEOUT_SECS))
                .connect_timeout(Duration::from_secs(DOWNLOAD_CONNECT_TIMEOUT_SECS))
                .user_agent(format!("HearthLens/{}", env!("CARGO_PKG_VERSION")))
                .build()
                .map_err(|_| ERR_CLIENT.to_string())
        })
        .clone()
}

fn classify_request_error(err: &reqwest::Error) -> String {
    if err.is_timeout() {
        ERR_TIMEOUT.to_string()
    } else if err.is_connect() || err.is_request() {
        ERR_NETWORK.to_string()
    } else {
        ERR_GENERIC.to_string()
    }
}

fn classify_download_error(err: &reqwest::Error) -> String {
    if err.is_timeout() {
        ERR_DOWNLOAD_TIMEOUT.to_string()
    } else if err.is_connect() || err.is_request() {
        ERR_DOWNLOAD_NETWORK.to_string()
    } else {
        ERR_DOWNLOAD_FAILED.to_string()
    }
}

async fn fetch_release_body(base_url: &str) -> Result<String, String> {
    let client = build_update_client()?;
    let url = format!("{base_url}/v1/release.json");
    let response = client
        .get(url)
        .header(reqwest::header::ACCEPT, "application/json")
        .send()
        .await
        .map_err(|err| classify_request_error(&err))?;
    if !response.status().is_success() {
        return Err(ERR_RESPONSE.to_string());
    }
    response
        .text()
        .await
        .map_err(|err| classify_request_error(&err))
}

#[tauri::command]
pub(crate) async fn check_app_update(
    state: State<'_, AppState>,
) -> Result<UpdateCheckResult, String> {
    let base = resolve_meta_api_base_url("").map_err(|_| ERR_CONFIG.to_string())?;
    let body = fetch_release_body(&base).await?;
    let platform = current_platform();
    let probe = probe_update_write_permission(platform);
    let (result, trusted) = build_update_result_with_probe(
        &body,
        env!("CARGO_PKG_VERSION"),
        &base,
        platform,
        now_unix_secs(),
        probe,
    )?;
    state.updater.set_latest_candidate(trusted);
    Ok(result)
}

// ==================== Download / verify commands ====================

fn emit_progress(app: &AppHandle, progress: Option<AppUpdateProgress>) {
    if let Some(progress) = progress {
        let _ = app.emit("app-update-progress", &progress);
    }
}

async fn wait_for_cancel(cancel: Arc<AtomicBool>) {
    loop {
        if cancel.load(Ordering::SeqCst) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

async fn perform_download(
    manager: Arc<UpdaterManager>,
    app: AppHandle,
    tx_id: u64,
    trusted: TrustedAutoUpdate,
    cancel: Arc<AtomicBool>,
) {
    let updates_dir = manager.updates_dir().to_path_buf();
    let final_path = updates_dir.join(&trusted.filename);
    let part_path = updates_dir.join(format!("{}.part", trusted.filename));
    let version = trusted.version.clone();

    let outcome: Result<AppUpdateProgress, String> = async {
        tokio::fs::create_dir_all(&updates_dir)
            .await
            .map_err(|_| "无法创建更新目录，请检查磁盘空间与权限".to_string())?;
        let _ = tokio::fs::remove_file(&part_path).await;
        if cancel.load(Ordering::SeqCst) {
            return Err(ERR_DOWNLOAD_CANCELLED.to_string());
        }
        let client = build_download_client()?;
        let response = tokio::select! {
            result = client
                .get(&trusted.download_url)
                .header(reqwest::header::ACCEPT, "application/octet-stream")
                .send() => result.map_err(|err| {
                    if cancel.load(Ordering::SeqCst) {
                        ERR_DOWNLOAD_CANCELLED.to_string()
                    } else {
                        classify_download_error(&err)
                    }
                })?,
            _ = wait_for_cancel(cancel.clone()) => {
                return Err(ERR_DOWNLOAD_CANCELLED.to_string());
            }
        };
        if !response.status().is_success() {
            return Err("更新包暂时不可用，请稍后重试或使用浏览器下载".to_string());
        }
        if let Some(length) = response.content_length() {
            if length > MAX_AUTO_UPDATE_BYTES || length > trusted.size {
                return Err(ERR_DOWNLOAD_SIZE.to_string());
            }
        }
        let mut file = tokio::fs::File::create(&part_path)
            .await
            .map_err(|_| "无法写入更新文件，请检查磁盘空间与权限".to_string())?;
        let mut hasher = Sha256Context::new(&SHA256);
        let mut downloaded: u64 = 0;
        let mut response = response;
        let mut last_emit = Instant::now() - Duration::from_millis(PROGRESS_EMIT_INTERVAL_MS);

        loop {
            if cancel.load(Ordering::SeqCst) {
                return Err(ERR_DOWNLOAD_CANCELLED.to_string());
            }
            let next_chunk = tokio::select! {
                chunk = response.chunk() => chunk,
                _ = wait_for_cancel(cancel.clone()) => {
                    return Err(ERR_DOWNLOAD_CANCELLED.to_string());
                }
            };
            match next_chunk {
                Ok(Some(chunk)) => {
                    if chunk.is_empty() {
                        continue;
                    }
                    let len = chunk.len() as u64;
                    downloaded = downloaded
                        .checked_add(len)
                        .ok_or_else(|| ERR_DOWNLOAD_SIZE.to_string())?;
                    if downloaded > MAX_AUTO_UPDATE_BYTES || downloaded > trusted.size {
                        return Err(ERR_DOWNLOAD_SIZE.to_string());
                    }
                    file.write_all(&chunk).await.map_err(|_| {
                        "写入更新文件失败，请检查磁盘空间与权限".to_string()
                    })?;
                    hasher.update(&chunk);
                    if last_emit.elapsed() >= Duration::from_millis(PROGRESS_EMIT_INTERVAL_MS)
                        || downloaded == trusted.size
                    {
                        emit_progress(
                            &app,
                            manager.update_download_progress(
                                tx_id,
                                "downloading",
                                downloaded,
                                trusted.size,
                                &version,
                                None,
                            ),
                        );
                        last_emit = Instant::now();
                    }
                }
                Ok(None) => break,
                Err(err) => {
                    if cancel.load(Ordering::SeqCst) {
                        return Err(ERR_DOWNLOAD_CANCELLED.to_string());
                    }
                    return Err(classify_download_error(&err));
                }
            }
        }
        file.flush()
            .await
            .map_err(|_| "写入更新文件失败，请检查磁盘空间与权限".to_string())?;
        let _ = file.sync_all().await;
        drop(file);

        if cancel.load(Ordering::SeqCst) {
            return Err(ERR_DOWNLOAD_CANCELLED.to_string());
        }
        if downloaded != trusted.size {
            return Err(ERR_DOWNLOAD_SIZE.to_string());
        }
        let digest = hasher.finish();
        let actual_sha256 = hex_lower(digest.as_ref());

        emit_progress(
            &app,
            manager.update_download_progress(
                tx_id,
                "verifying",
                downloaded,
                trusted.size,
                &version,
                None,
            ),
        );
        if actual_sha256 != trusted.sha256 || !verify_trusted_metadata(&trusted).await {
            return Err(ERR_VERIFY_FAILED.to_string());
        }
        if cancel.load(Ordering::SeqCst) {
            return Err(ERR_DOWNLOAD_CANCELLED.to_string());
        }
        if final_path.exists() {
            let _ = tokio::fs::remove_file(&final_path).await;
        }
        tokio::fs::rename(&part_path, &final_path)
            .await
            .map_err(|_| "保存更新文件失败，请检查磁盘空间与权限".to_string())?;
        manager.finish_download_success(tx_id, &trusted, final_path.clone())
    }
    .await;

    match outcome {
        Ok(progress) => emit_progress(&app, Some(progress)),
        Err(err) if err == ERR_DOWNLOAD_CANCELLED => {
            let _ = fs::remove_file(&part_path);
            let _ = fs::remove_file(&final_path);
            let current = manager.snapshot();
            let downloaded = current.downloaded_bytes.min(trusted.size);
            emit_progress(
                &app,
                manager.finish_download_failure(
                    tx_id,
                    "cancelled",
                    downloaded,
                    trusted.size,
                    &version,
                    None,
                ),
            );
        }
        Err(err) => {
            let _ = fs::remove_file(&part_path);
            emit_progress(
                &app,
                manager.finish_download_failure(
                    tx_id,
                    "error",
                    0,
                    trusted.size,
                    &version,
                    Some(err),
                ),
            );
        }
    }
}

#[tauri::command]
pub(crate) async fn start_app_update_download(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<AppUpdateProgress, String> {
    let manager = state.updater.clone();
    let (tx_id, trusted, cancel, initial) = manager.begin_download()?;
    emit_progress(&app, Some(initial.clone()));
    let app_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        perform_download(manager, app_handle, tx_id, trusted, cancel).await;
    });
    Ok(initial)
}

#[tauri::command]
pub(crate) async fn cancel_app_update_download(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<AppUpdateProgress, String> {
    let progress = state.updater.cancel_download();
    emit_progress(&app, Some(progress.clone()));
    Ok(progress)
}

#[tauri::command]
pub(crate) async fn get_app_update_state(
    state: State<'_, AppState>,
) -> Result<AppUpdateProgress, String> {
    Ok(state.updater.snapshot())
}

async fn verify_staged_file(
    path: &Path,
    trusted: &TrustedAutoUpdate,
) -> Result<fs::File, String> {
    let path = path.to_path_buf();
    let trusted = trusted.clone();
    tauri::async_runtime::spawn_blocking(move || {
        open_and_verify_locked_file(
            &path,
            &trusted.tag,
            &trusted.platform,
            &trusted.filename,
            trusted.size,
            &trusted.sha256,
            &trusted.signature,
            UPDATE_PUBLIC_KEY_B64,
        )
    })
    .await
    .map_err(|_| ERR_VERIFY_FAILED.to_string())?
}

#[cfg(target_os = "windows")]
fn prepare_and_spawn_update(
    _verified: &mut fs::File,
    check_busy: impl FnOnce() -> Result<(), String>,
    artifact: &ReadyArtifact,
    updates_dir: &Path,
) -> Result<(), String> {
    let trusted = &artifact.trusted;
    let tx_id = uuid::Uuid::new_v4().to_string();
    let current_exe =
        std::env::current_exe().map_err(|_| "无法定位当前程序路径".to_string())?;
    let (target_exe, _) = apply::resolve_windows_update_target(&current_exe, &trusted.tag);
    let paths = apply::derive_windows_apply_paths(&current_exe, &target_exe, &tx_id)?;
    let staged_path = artifact.path.clone();
    let nonce = uuid::Uuid::new_v4().to_string();
    let handoff = apply::UpdateHandoff {
        nonce_hash: apply::digest_hex(nonce.as_bytes()),
        cleanup_files: Default::default(),
        transaction_id: tx_id,
        parent_pid: std::process::id(),
        created_at_unix: now_unix_secs(),
        expected_tag: trusted.tag.clone(),
        expected_platform: "windows".to_string(),
        expected_filename: trusted.filename.clone(),
        expected_size: trusted.size,
        expected_sha256: trusted.sha256.clone(),
        expected_signature: trusted.signature.clone(),
        staged_path: staged_path.to_string_lossy().to_string(),
        staged_archive_path: None,
        old_exe: Some(current_exe.to_string_lossy().to_string()),
        target_exe: Some(target_exe.to_string_lossy().to_string()),
        target_app: None,
        staged_app: None,
        cleanup_dir: None,
        new_path: Some(paths.new_path.to_string_lossy().to_string()),
        old_backup_path: Some(paths.old_backup.to_string_lossy().to_string()),
        target_backup_path: paths
            .target_backup
            .map(|path| path.to_string_lossy().to_string()),
        old_app_backup_path: None,
    };
    let handoff_path = apply::create_handoff_file(updates_dir, &handoff)?;
    let handoff_filename = handoff_path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| "更新交接文件名无效".to_string())?
        .to_string();
    if let Err(e) = check_busy() {
        let _ = fs::remove_file(&handoff_path);
        return Err(e);
    }
    match Command::new(&staged_path)
        .env("HEARTHLENS_UPDATE_NONCE", &nonce)
        .env("HEARTHLENS_UPDATE_BINDING", apply::binding(&handoff, &nonce)?)
        .arg("--apply-update")
        .arg("--handoff")
        .arg(&handoff_filename)
        .spawn()
    {
        Ok(_) => Ok(()),
        Err(_) => {
            let _ = fs::remove_file(&handoff_path);
            Err("无法启动更新程序，请稍后重试或使用浏览器下载".to_string())
        }
    }
}

#[cfg(target_os = "macos")]
use self::prepare_and_spawn_macos as prepare_and_spawn_update;

#[cfg(any(target_os = "macos", test))]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn prepare_and_spawn_macos(
    verified: &mut fs::File,
    check_busy: impl FnOnce() -> Result<(), String>,
    artifact: &ReadyArtifact,
    updates_dir: &Path,
) -> Result<(), String> {
    let trusted = &artifact.trusted;
    let tx_id = uuid::Uuid::new_v4().to_string();
    let archive_path = artifact.path.clone();
    let prepared = apply::prepare_macos_update(verified, updates_dir, &tx_id, "staging")?;
    let target_app = apply::current_app_bundle_path()?;
    let old_backup = apply::derive_macos_old_app_backup(&target_app, &tx_id)?;
    let nonce = uuid::Uuid::new_v4().to_string();
    let handoff = apply::UpdateHandoff {
        nonce_hash: apply::digest_hex(nonce.as_bytes()),
        cleanup_files: Default::default(),
        transaction_id: tx_id,
        parent_pid: std::process::id(),
        created_at_unix: now_unix_secs(),
        expected_tag: trusted.tag.clone(),
        expected_platform: "macos".to_string(),
        expected_filename: trusted.filename.clone(),
        expected_size: trusted.size,
        expected_sha256: trusted.sha256.clone(),
        expected_signature: trusted.signature.clone(),
        staged_path: prepared.executable.to_string_lossy().to_string(),
        staged_archive_path: Some(archive_path.to_string_lossy().to_string()),
        old_exe: None,
        target_exe: None,
        target_app: Some(target_app.to_string_lossy().to_string()),
        staged_app: Some(prepared.staged_app.to_string_lossy().to_string()),
        cleanup_dir: Some(prepared.cleanup_dir.to_string_lossy().to_string()),
        new_path: None,
        old_backup_path: None,
        target_backup_path: None,
        old_app_backup_path: Some(old_backup.to_string_lossy().to_string()),
    };
    let handoff_path = match apply::create_handoff_file(updates_dir, &handoff) {
        Ok(path) => path,
        Err(err) => {
            let _ = fs::remove_dir_all(&prepared.cleanup_dir);
            return Err(err);
        }
    };
    let handoff_filename = handoff_path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| "更新交接文件名无效".to_string())?
        .to_string();
    if let Err(e) = check_busy() {
        let _ = fs::remove_file(&handoff_path);
        let _ = fs::remove_dir_all(&prepared.cleanup_dir);
        return Err(e);
    }
    match Command::new(&prepared.executable)
        .env("HEARTHLENS_UPDATE_NONCE", &nonce)
        .env("HEARTHLENS_UPDATE_BINDING", apply::binding(&handoff, &nonce)?)
        .arg("--apply-update")
        .arg("--handoff")
        .arg(&handoff_filename)
        .spawn()
    {
        Ok(_) => Ok(()),
        Err(_) => {
            let _ = fs::remove_dir_all(&prepared.cleanup_dir);
            let _ = fs::remove_file(&handoff_path);
            Err("无法启动更新程序，请稍后重试或使用浏览器下载".to_string())
        }
    }
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn prepare_and_spawn_update(
    _verified: &mut fs::File,
    check_busy: impl FnOnce() -> Result<(), String>,
    _artifact: &ReadyArtifact,
    _updates_dir: &Path,
) -> Result<(), String> {
    check_busy()?;
    Err("当前系统暂不支持应用内自动更新，请使用浏览器下载".to_string())
}

#[tauri::command]
pub(crate) async fn apply_app_update_and_restart(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let (in_game, recording) = {
        let in_game = state.game_state.lock().unwrap().in_game;
        let recording = state.recorder.lock().unwrap().is_recording();
        (in_game, recording)
    };
    apply::ensure_apply_allowed(in_game, recording)?;

    // Atomically claim ready -> applying (blocks concurrent apply/download).
    let artifact = state.updater.begin_apply()?;
    emit_progress(&app, Some(state.updater.snapshot()));
    let Ok(mut verified) = verify_staged_file(&artifact.path, &artifact.trusted).await else {
        let _ = tokio::fs::remove_file(&artifact.path).await;
        let progress = state
            .updater
            .mark_apply_error(&artifact, ERR_VERIFY_FAILED, true);
        emit_progress(&app, Some(progress));
        return Err(ERR_VERIFY_FAILED.to_string());
    };

    // Re-check busy state after disk verification, before any process spawn/exit.
    let (in_game_again, recording_again) = {
        let in_game = state.game_state.lock().unwrap().in_game;
        let recording = state.recorder.lock().unwrap().is_recording();
        (in_game, recording)
    };
    if let Err(err) = apply::ensure_apply_allowed(in_game_again, recording_again) {
        let progress = state.updater.revert_applying_to_ready(&artifact);
        emit_progress(&app, Some(progress));
        return Err(err);
    }

    let updates_dir = state.updater.updates_dir().to_path_buf();
    if let Err(err) = prepare_and_spawn_update(&mut verified, || {
        let playing = state.game_state.lock().unwrap().in_game;
        let recording = state.recorder.lock().unwrap().is_recording();
        apply::ensure_apply_allowed(playing, recording)
    }, &artifact, &updates_dir) {
        let progress = state.updater.revert_applying_to_ready(&artifact);
        emit_progress(&app, Some(progress));
        return Err(err);
    }
    app.exit(0);
    Ok(())
}

// ==================== Tests ====================
#[cfg(test)]
mod tests {
    use super::*;

    const BASE: &str = "https://data.hearthlens.cn";

    fn new_manifest_without_macos() -> &'static str {
        r#"{
            "schemaVersion": 1,
            "tag": "v0.9.2",
            "version": "0.9.2",
            "filename": "HearthLens-v0.9.2.exe",
            "size": 12345678,
            "publishedAt": "2027-01-02T08:00:00Z",
            "downloadPath": "/dl/latest",
            "versionedDownloadPath": "/dl/v0.9.2",
            "releaseUrl": "https://github.com/Pikaconan/HearthLens/releases/tag/v0.9.2"
        }"#
    }

    fn new_manifest_with_macos() -> &'static str {
        r#"{
            "schemaVersion": 1,
            "tag": "v0.9.2",
            "version": "0.9.2",
            "filename": "HearthLens-v0.9.2.exe",
            "size": 12345678,
            "publishedAt": "2027-01-02T08:00:00Z",
            "downloadPath": "/dl/latest",
            "versionedDownloadPath": "/dl/v0.9.2",
            "releaseUrl": "https://evil.example/download",
            "notes": "修复若干问题\r\n优化性能\t",
            "macos": {
                "filename": "HearthLens-v0.9.2-universal.dmg",
                "size": 23456789,
                "downloadPath": "/dl/latest?platform=macos",
                "versionedDownloadPath": "/dl/v0.9.2?platform=macos"
            }
        }"#
    }

    #[test]
    fn semver_parsing_is_strict() {
        assert_eq!(parse_semver("0.9.1"), Some((0, 9, 1)));
        assert_eq!(parse_semver("v0.9.2"), Some((0, 9, 2)));
        assert_eq!(parse_semver("1.0.0"), Some((1, 0, 0)));
        assert_eq!(parse_semver("10.20.30"), Some((10, 20, 30)));
        for bad in [
            "",
            "v",
            "1",
            "1.2",
            "1.2.3.4",
            "1.2.x",
            " 1.2.3",
            "1.2.3 ",
            "1.2.3-beta",
            "1.2.3+build",
            "vv1.2.3",
            "V1.2.3",
            "1..3",
            ".1.2",
            "1.2.",
            "-1.2.3",
            "+1.2.3",
            "18446744073709551616.0.0",
        ] {
            assert_eq!(parse_semver(bad), None, "must reject {bad:?}");
        }
    }

    #[test]
    fn newer_version_comparison_never_false_positive() {
        assert!(is_newer_version("0.9.1", "0.9.2"));
        assert!(is_newer_version("0.9.1", "0.10.0"));
        assert!(is_newer_version("0.9.1", "v1.0.0"));
        assert!(!is_newer_version("0.9.2", "0.9.2"));
        assert!(!is_newer_version("0.9.2", "0.9.1"));
        assert!(!is_newer_version("0.9.2", "invalid"));
        assert!(!is_newer_version("invalid", "0.9.3"));
    }

    #[test]
    fn download_path_validation_is_platform_strict() {
        for ok in ["/dl/latest", "/dl/v0.9.2"] {
            assert!(validate_download_path(ok, "windows").is_some());
            // macOS paths must carry `?platform=macos`, otherwise the Worker
            // serves the Windows `.exe`.
            assert!(validate_download_path(ok, "macos").is_none());
        }
        assert!(validate_download_path("/dl/v0.9.2?platform=macos", "macos").is_some());
        assert!(validate_download_path("/dl/latest?platform=macos", "macos").is_some());
        assert!(validate_download_path("/dl/v0.9.2?platform=macos", "windows").is_none());
        assert!(validate_download_path("/dl/v0.9.2?platform=windows", "windows").is_some());
        assert!(validate_download_path("/dl/v0.9.2?platform=windows", "macos").is_none());
        for bad in [
            "",
            "/v1/release.json",
            "/dl/",
            "/dl",
            "/dl/../v1/release.json",
            "/dl/%2e%2e/x",
            "/dl/%2f/x",
            "/dl/%5c/x",
            "/dl/latest?foo=bar",
            "/dl/latest?platform=linux",
            "/dl/latest?platform=macos&x=1",
            "/dl/latest#fragment",
            "/dl/latest//evil",
            "/dl/a/b",
            "https://data.hearthlens.cn/dl/latest",
            "//data.hearthlens.cn/dl/latest",
            "/dl\\latest",
            "/dl/la test",
            "/dl/la\nest",
        ] {
            assert!(
                validate_download_path(bad, "windows").is_none(),
                "must reject windows path {bad:?}"
            );
            assert!(
                validate_download_path(bad, "macos").is_none(),
                "must reject macos path {bad:?}"
            );
        }
    }

    #[test]
    fn new_release_manifest_parses_for_windows() {
        let result = build_update_result(
            new_manifest_with_macos(),
            "0.9.1",
            BASE,
            "windows",
            1_800_000_000,
        )
        .unwrap();
        assert_eq!(result.current_version, "0.9.1");
        assert_eq!(result.latest_version, "0.9.2");
        assert_eq!(result.latest_tag, "v0.9.2");
        assert!(result.has_update);
        assert_eq!(
            result.published_at.as_deref(),
            Some("2027-01-02T08:00:00Z")
        );
        assert_eq!(result.notes.as_deref(), Some("修复若干问题\n优化性能"));
        assert_eq!(
            result.download_url,
            "https://data.hearthlens.cn/dl/v0.9.2"
        );
        assert_eq!(
            result.download_filename.as_deref(),
            Some("HearthLens-v0.9.2.exe")
        );
        assert_eq!(result.download_size, Some(12345678));
        assert_eq!(
            result.release_url,
            "https://github.com/Pikaconan/HearthLens/releases/tag/v0.9.2"
        );
        assert_eq!(result.platform, "windows");
        assert_eq!(result.checked_at, 1_800_000_000);
    }

    #[test]
    fn new_release_manifest_parses_for_macos() {
        let result = build_update_result(
            new_manifest_with_macos(),
            "0.9.1",
            BASE,
            "macos",
            1_800_000_000,
        )
        .unwrap();
        assert_eq!(result.platform, "macos");
        assert_eq!(
            result.download_url,
            "https://data.hearthlens.cn/dl/v0.9.2?platform=macos"
        );
        assert_eq!(
            result.download_filename.as_deref(),
            Some("HearthLens-v0.9.2-universal.dmg")
        );
        assert_eq!(result.download_size, Some(23456789));
    }

    #[test]
    fn macos_path_without_platform_query_falls_back_to_next_valid_or_release_page() {
        // Unversioned macOS path missing platform=macos is rejected; the next
        // valid macOS downloadPath is used instead.
        let fallback_next = r#"{
            "schemaVersion": 1,
            "tag": "v0.9.2",
            "version": "0.9.2",
            "filename": "HearthLens-v0.9.2.exe",
            "size": 100,
            "macos": {
                "filename": "HearthLens-v0.9.2-universal.dmg",
                "size": 200,
                "versionedDownloadPath": "/dl/v0.9.2",
                "downloadPath": "/dl/latest?platform=macos"
            }
        }"#;
        let macos = build_update_result(fallback_next, "0.9.1", BASE, "macos", 1).unwrap();
        assert_eq!(
            macos.download_url,
            "https://data.hearthlens.cn/dl/latest?platform=macos"
        );
        assert_eq!(
            macos.download_filename.as_deref(),
            Some("HearthLens-v0.9.2-universal.dmg")
        );
        assert_eq!(macos.download_size, Some(200));

        // Both macOS paths lack platform=macos: fall back to the release page
        // with no .exe filename/size leaked.
        let fallback_release = r#"{
            "schemaVersion": 1,
            "tag": "v0.9.2",
            "version": "0.9.2",
            "filename": "HearthLens-v0.9.2.exe",
            "size": 100,
            "macos": {
                "filename": "HearthLens-v0.9.2-universal.dmg",
                "size": 200,
                "versionedDownloadPath": "/dl/v0.9.2",
                "downloadPath": "/dl/latest"
            }
        }"#;
        let macos = build_update_result(fallback_release, "0.9.1", BASE, "macos", 1).unwrap();
        assert_eq!(macos.download_url, macos.release_url);
        assert_eq!(macos.download_filename, None);
        assert_eq!(macos.download_size, None);
    }

    #[test]
    fn old_manifest_without_notes_or_macos_stays_compatible() {
        let windows = build_update_result(
            new_manifest_without_macos(),
            "0.9.1",
            BASE,
            "windows",
            10,
        )
        .unwrap();
        assert!(windows.has_update);
        assert_eq!(windows.notes, None);
        assert_eq!(
            windows.download_url,
            "https://data.hearthlens.cn/dl/v0.9.2"
        );

        let macos = build_update_result(
            new_manifest_without_macos(),
            "0.9.1",
            BASE,
            "macos",
            10,
        )
        .unwrap();
        assert_eq!(macos.download_url, macos.release_url);
        assert_eq!(macos.download_filename, None);
        assert_eq!(macos.download_size, None);
        assert_eq!(macos.notes, None);
    }

    #[test]
    fn release_url_is_always_rebuilt_from_fixed_repository() {
        let result =
            build_update_result(new_manifest_with_macos(), "0.9.1", BASE, "windows", 1).unwrap();
        assert_eq!(
            result.release_url,
            "https://github.com/Pikaconan/HearthLens/releases/tag/v0.9.2"
        );
        assert!(!result.release_url.contains("evil.example"));
    }

    #[test]
    fn invalid_manifest_is_rejected_with_sanitized_message() {
        let cases = [
            r#"{"schemaVersion": 2, "tag": "v0.9.2", "version": "0.9.2"}"#,
            r#"{"schemaVersion": 1, "tag": "0.9.2", "version": "0.9.2"}"#,
            r#"{"schemaVersion": 1, "tag": "V0.9.2", "version": "V0.9.2"}"#,
            r#"{"schemaVersion": 1, "tag": "v0.9.2", "version": "0.9.3"}"#,
            r#"{"schemaVersion": 1, "tag": "v0.9", "version": "0.9"}"#,
            r#"{"schemaVersion": 1, "tag": "v0.9.2-rc1", "version": "0.9.2-rc1"}"#,
            r#"{"schemaVersion": 1, "tag": "vv0.9.2", "version": "v0.9.2"}"#,
            r#"{"schemaVersion": 1, "tag": "v0.9.2", "version": "0.9.2 "}"#,
            "not-json",
        ];
        for raw in cases {
            let err = build_update_result(raw, "0.9.1", BASE, "windows", 1).unwrap_err();
            assert_eq!(err, ERR_RESPONSE, "unexpected error for {raw:?}");
            assert!(!err.contains("https://"));
            assert!(!err.contains("data.hearthlens.cn"));
        }
    }

    #[test]
    fn malicious_download_paths_fall_back_to_controlled_urls() {
        let raw = r#"{
            "schemaVersion": 1,
            "tag": "v0.9.2",
            "version": "0.9.2",
            "filename": "../evil.exe",
            "downloadPath": "https://evil.example/payload.exe",
            "versionedDownloadPath": "//evil.example/payload.exe"
        }"#;
        let windows =
            build_update_result(raw, "0.9.1", BASE, "windows", 1).unwrap();
        assert_eq!(
            windows.download_url,
            "https://data.hearthlens.cn/dl/v0.9.2"
        );
        assert_eq!(windows.download_filename, None);
        assert_eq!(windows.download_size, None);

        let macos = build_update_result(raw, "0.9.1", BASE, "macos", 1).unwrap();
        assert_eq!(macos.download_url, macos.release_url);
        assert_eq!(macos.download_filename, None);
        assert_eq!(macos.download_size, None);
    }

    #[test]
    fn macos_asset_with_invalid_path_falls_back_to_release_url() {
        let raw = r#"{
            "schemaVersion": 1,
            "tag": "v0.9.2",
            "version": "0.9.2",
            "filename": "HearthLens-v0.9.2.exe",
            "size": 100,
            "macos": {
                "filename": "HearthLens-v0.9.2-universal.dmg",
                "size": 200,
                "downloadPath": "https://evil.example/x.dmg",
                "versionedDownloadPath": "/dl/../x.dmg"
            }
        }"#;
        let macos = build_update_result(raw, "0.9.1", BASE, "macos", 1).unwrap();
        assert_eq!(macos.download_url, macos.release_url);
        assert_eq!(macos.download_filename, None);
        assert_eq!(macos.download_size, None);
    }

    #[test]
    fn notes_are_normalized_filtered_and_clipped_safely() {
        assert_eq!(normalize_release_notes(None), None);
        assert_eq!(normalize_release_notes(Some(" \t\r\n \u{0007} ")), None);
        assert_eq!(
            normalize_release_notes(Some("a\r\nb\rc\u{0001}d\t")),
            Some("a\nb\ncd".to_string())
        );
        let long = "更".repeat(2500);
        let clipped = normalize_release_notes(Some(&long)).unwrap();
        assert_eq!(clipped.chars().count(), 2000);
        assert!(clipped.chars().all(|c| c == '更'));
        let exact = "a".repeat(2000);
        assert_eq!(normalize_release_notes(Some(&exact)).unwrap(), exact);
    }

    #[test]
    fn same_or_older_latest_version_does_not_report_update() {
        let same =
            build_update_result(new_manifest_without_macos(), "0.9.2", BASE, "windows", 1)
                .unwrap();
        assert!(!same.has_update);
        let newer_current =
            build_update_result(new_manifest_without_macos(), "0.9.3", BASE, "windows", 1)
                .unwrap();
        assert!(!newer_current.has_update);
    }

    use ring::rand::SystemRandom;
    use ring::signature::{Ed25519KeyPair, KeyPair};

    struct TestSigner {
        public_key_b64: String,
        keypair: Ed25519KeyPair,
    }

    fn test_signer() -> TestSigner {
        let rng = SystemRandom::new();
        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
        let keypair = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap();
        let public_key_b64 = STANDARD.encode(keypair.public_key().as_ref());
        TestSigner {
            public_key_b64,
            keypair,
        }
    }

    fn sign_asset(
        signer: &TestSigner,
        tag: &str,
        platform_key: &str,
        filename: &str,
        size: u64,
        sha256: &str,
    ) -> String {
        let message = build_canonical_update_message(tag, platform_key, filename, size, sha256);
        STANDARD.encode(signer.keypair.sign(message.as_bytes()).as_ref())
    }

    fn auto_update_manifest(
        signer: &TestSigner,
        tag: &str,
        platform_key: &str,
        filename: &str,
        size: u64,
        sha256: &str,
        download_path: &str,
        windows: bool,
    ) -> String {
        let signature = sign_asset(
            signer,
            tag,
            platform_key,
            filename,
            size,
            sha256,
        );
        let version = tag.trim_start_matches('v');
        let asset = format!(
            r#"{{"filename":"{filename}","size":{size},"sha256":"{sha256}","signature":"{signature}","downloadPath":"{download_path}"}}"#
        );
        let auto = if windows {
            format!(r#"{{"windows":{asset}}}"#)
        } else {
            format!(r#"{{"macos":{asset}}}"#)
        };
        format!(
            r#"{{
                "schemaVersion": 1,
                "tag": "{tag}",
                "version": "{version}",
                "filename": "HearthLens-{tag}.exe",
                "size": 12345678,
                "downloadPath": "/dl/latest",
                "versionedDownloadPath": "/dl/{tag}",
                "autoUpdate": {auto}
            }}"#
        )
    }

    fn test_sha256(byte: u8) -> String {
        let mut ctx = Sha256Context::new(&SHA256);
        ctx.update(&vec![byte; 64]);
        hex_lower(ctx.finish().as_ref())
    }

    #[test]
    fn canonical_message_is_exact_six_lf_lines_without_trailing_newline() {
        let msg = build_canonical_update_message(
            "v0.9.2",
            "windows-x86_64",
            "HearthLens-v0.9.2.exe",
            24899584,
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        );
        assert_eq!(
            msg,
            "hearthlens-update-v1\nv0.9.2\nwindows-x86_64\nHearthLens-v0.9.2.exe\n24899584\n0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
        );
        assert_eq!(msg.lines().count(), 6);
        assert!(!msg.ends_with('\n'));
    }

    #[test]
    fn formal_public_key_is_valid_32_byte_raw_ed25519_key() {
        let raw = STANDARD.decode(UPDATE_PUBLIC_KEY_B64).unwrap();
        assert_eq!(raw.len(), 32);
    }

    #[test]
    fn ed25519_signature_accepts_only_authentic_message() {
        let signer = test_signer();
        let sha = test_sha256(7);
        let message =
            build_canonical_update_message("v0.9.2", "windows-x86_64", "HearthLens-v0.9.2.exe", 10, &sha);
        let signature = sign_asset(
            &signer,
            "v0.9.2",
            "windows-x86_64",
            "HearthLens-v0.9.2.exe",
            10,
            &sha,
        );
        assert!(verify_ed25519_signature(
            &signer.public_key_b64,
            message.as_bytes(),
            &signature
        ));
        // Tampered size / tag downgrade / platform swap / filename / bad signature.
        for tampered in [
            build_canonical_update_message("v0.9.2", "windows-x86_64", "HearthLens-v0.9.2.exe", 11, &sha),
            build_canonical_update_message("v0.9.1", "windows-x86_64", "HearthLens-v0.9.2.exe", 10, &sha),
            build_canonical_update_message("v0.9.2", "macos-universal", "HearthLens-v0.9.2.exe", 10, &sha),
            build_canonical_update_message("v0.9.2", "windows-x86_64", "HearthLens.exe", 10, &sha),
        ] {
            assert!(!verify_ed25519_signature(
                &signer.public_key_b64,
                tampered.as_bytes(),
                &signature
            ));
        }
        let mut bad_sig = STANDARD.decode(&signature).unwrap();
        bad_sig[0] ^= 0xff;
        assert!(!verify_ed25519_signature(
            &signer.public_key_b64,
            message.as_bytes(),
            &STANDARD.encode(bad_sig)
        ));
        assert!(!verify_update_signature(&message, &signature));
    }

    #[test]
    fn signed_auto_update_metadata_enables_in_app_update() {
        let signer = test_signer();
        let sha = test_sha256(3);
        let raw = auto_update_manifest(
            &signer,
            "v0.9.2",
            "windows-x86_64",
            "HearthLens-v0.9.2.exe",
            2048,
            &sha,
            "/dl/v0.9.2?platform=windows",
            true,
        );
        let (result, trusted) = build_update_result_with_probe_and_pubkey(
            &raw,
            "0.9.1",
            BASE,
            "windows",
            42,
            AutoUpdateWriteProbe::Writable,
            &signer.public_key_b64,
        )
        .unwrap();
        assert!(result.has_update);
        assert!(result.can_auto_update);
        assert_eq!(result.auto_update_unavailable_reason, None);
        assert_eq!(
            result.auto_update_filename.as_deref(),
            Some("HearthLens-v0.9.2.exe")
        );
        assert_eq!(result.auto_update_size, Some(2048));
        let trusted = trusted.unwrap();
        assert_eq!(trusted.tag, "v0.9.2");
        assert_eq!(trusted.version, "0.9.2");
        assert_eq!(trusted.platform_key, "windows-x86_64");
        assert_eq!(
            trusted.download_url,
            "https://data.hearthlens.cn/dl/v0.9.2?platform=windows"
        );
        assert_eq!(trusted.size, 2048);
        assert_eq!(trusted.sha256, sha);
    }

    #[test]
    fn signed_macos_auto_update_requires_tarball_path_and_platform_key() {
        let signer = test_signer();
        let sha = test_sha256(4);
        let raw = auto_update_manifest(
            &signer,
            "v0.9.2",
            "macos-universal",
            "HearthLens-v0.9.2-universal.app.tar.gz",
            4096,
            &sha,
            "/dl/v0.9.2?platform=macos-tarball",
            false,
        );
        let (result, trusted) = build_update_result_with_probe_and_pubkey(
            &raw,
            "0.9.1",
            BASE,
            "macos",
            42,
            AutoUpdateWriteProbe::Writable,
            &signer.public_key_b64,
        )
        .unwrap();
        assert!(result.can_auto_update);
        assert_eq!(result.auto_update_size, Some(4096));
        assert_eq!(
            trusted.unwrap().download_url,
            "https://data.hearthlens.cn/dl/v0.9.2?platform=macos-tarball"
        );
    }

    #[test]
    fn auto_update_rejects_tampering_downgrade_cross_platform_and_bad_paths() {
        let signer = test_signer();
        let sha = test_sha256(5);
        let valid = auto_update_manifest(
            &signer,
            "v0.9.2",
            "windows-x86_64",
            "HearthLens-v0.9.2.exe",
            2048,
            &sha,
            "/dl/v0.9.2?platform=windows",
            true,
        );
        let run = |raw: &str, current: &str, platform: &str| {
            build_update_result_with_probe_and_pubkey(
                raw,
                current,
                BASE,
                platform,
                1,
                AutoUpdateWriteProbe::Writable,
                &signer.public_key_b64,
            )
            .unwrap()
        };

        // Tamper filename after signing.
        let tampered_filename =
            valid.replace("HearthLens-v0.9.2.exe", "Evil-v0.9.2.exe");
        let (r, t) = run(&tampered_filename, "0.9.1", "windows");
        assert!(!r.can_auto_update && t.is_none());
        // Tamper size after signing.
        let tampered_size = valid.replace("\"size\":2048", "\"size\":2049");
        let (r, _) = run(&tampered_size, "0.9.1", "windows");
        assert!(!r.can_auto_update);
        // Downgrade tag/current equal => no update and no auto update.
        let (r, t) = run(&valid, "0.9.2", "windows");
        assert!(!r.has_update && !r.can_auto_update && t.is_none());
        // Cross-platform: windows-signed asset placed in macos slot.
        let cross = valid.replace("\"windows\":", "\"macos\":");
        let (r, _) = run(&cross, "0.9.1", "macos");
        assert!(!r.can_auto_update);
        // Cross-version path points at another tag.
        let bad_path = valid.replace("/dl/v0.9.2?platform=windows", "/dl/v0.9.1?platform=windows");
        let (r, _) = run(&bad_path, "0.9.1", "windows");
        assert!(!r.can_auto_update);
        // Bad signature.
        let bad_sig = valid.replace(
            "\"signature\":\"",
            "\"signature\":\"AAAA",
        );
        let (r, _) = run(&bad_sig, "0.9.1", "windows");
        assert!(!r.can_auto_update);
        // Wrong extension.
        let wrong_ext = auto_update_manifest(
            &signer,
            "v0.9.2",
            "windows-x86_64",
            "HearthLens-v0.9.2.msi",
            2048,
            &sha,
            "/dl/v0.9.2",
            true,
        );
        let (r, _) = run(&wrong_ext, "0.9.1", "windows");
        assert!(!r.can_auto_update);
        // Size over 256 MiB and zero size.
        for size in [0u64, MAX_AUTO_UPDATE_BYTES + 1] {
            let raw = auto_update_manifest(
                &signer,
                "v0.9.2",
                "windows-x86_64",
                "HearthLens-v0.9.2.exe",
                size,
                &sha,
                "/dl/v0.9.2",
                true,
            );
            let (r, _) = run(&raw, "0.9.1", "windows");
            assert!(!r.can_auto_update, "size {size} must be rejected");
        }
        // Uppercase sha256.
        let upper_sha = sha.to_ascii_uppercase();
        let raw = auto_update_manifest(
            &signer,
            "v0.9.2",
            "windows-x86_64",
            "HearthLens-v0.9.2.exe",
            2048,
            &upper_sha,
            "/dl/v0.9.2",
            true,
        );
        let (r, _) = run(&raw, "0.9.1", "windows");
        assert!(!r.can_auto_update);
    }

    #[test]
    fn auto_update_write_probe_unavailable_keeps_browser_fallback_silent_on_bad_meta() {
        let signer = test_signer();
        let sha = test_sha256(6);
        let raw = auto_update_manifest(
            &signer,
            "v0.9.2",
            "windows-x86_64",
            "HearthLens-v0.9.2.exe",
            2048,
            &sha,
            "/dl/v0.9.2",
            true,
        );
        let (result, trusted) = build_update_result_with_probe_and_pubkey(
            &raw,
            "0.9.1",
            BASE,
            "windows",
            1,
            AutoUpdateWriteProbe::Unwritable(AUTO_UPDATE_UNWRITABLE_WINDOWS.to_string()),
            &signer.public_key_b64,
        )
        .unwrap();
        assert!(!result.can_auto_update);
        assert_eq!(
            result.auto_update_unavailable_reason.as_deref(),
            Some(AUTO_UPDATE_UNWRITABLE_WINDOWS)
        );
        assert_eq!(
            result.auto_update_filename.as_deref(),
            Some("HearthLens-v0.9.2.exe")
        );
        assert_eq!(result.auto_update_size, Some(2048));
        // Verified metadata is still cached in backend managed state even when
        // this install location cannot self-replace; the UI keeps browser fallback.
        assert!(trusted.is_some());

        // Legacy manifest without autoUpdate: silent fallback, no reason.
        let result = build_update_result(
            new_manifest_with_macos(),
            "0.9.1",
            BASE,
            "windows",
            1,
        )
        .unwrap();
        assert!(!result.can_auto_update);
        assert_eq!(result.auto_update_unavailable_reason, None);
        assert_eq!(result.auto_update_filename, None);
        assert_eq!(result.auto_update_size, None);
    }

    #[test]
    fn macos_write_probe_rejects_volumes_and_translocation_paths() {
        let volumes = Path::new("/Volumes/HearthLens/HearthLens.app/Contents/MacOS/HearthLens");
        assert_eq!(
            probe_update_write_permission_for_exe("macos", volumes),
            AutoUpdateWriteProbe::Unwritable(AUTO_UPDATE_UNWRITABLE_MACOS.to_string())
        );
        let translocated =
            Path::new("/private/var/AppTranslocation/ABC/d/HearthLens.app/Contents/MacOS/HearthLens");
        assert_eq!(
            probe_update_write_permission_for_exe("macos", translocated),
            AutoUpdateWriteProbe::Unwritable(AUTO_UPDATE_UNWRITABLE_MACOS.to_string())
        );
        let outside = Path::new("/tmp/HearthLens");
        assert_eq!(
            probe_update_write_permission_for_exe("macos", outside),
            AutoUpdateWriteProbe::Unwritable(AUTO_UPDATE_UNWRITABLE_MACOS.to_string())
        );
    }

    fn make_trusted(version: &str, tag: &str) -> TrustedAutoUpdate {
        TrustedAutoUpdate {
            tag: tag.to_string(),
            version: version.to_string(),
            platform_key: "windows-x86_64".into(),
            platform: "windows".into(),
            download_url: format!("https://data.hearthlens.cn/dl/{tag}"),
            filename: format!("HearthLens-{tag}.exe"),
            size: 2048,
            sha256: test_sha256(8),
            signature: "AA==".into(),
        }
    }

    fn make_ready(manager: &UpdaterManager, trusted: &TrustedAutoUpdate) -> ReadyArtifact {
        manager.set_latest_candidate(Some(trusted.clone()));
        let (tx_id, tx_trusted, _cancel, _) = manager.begin_download().unwrap();
        let path = manager.updates_dir().join(&tx_trusted.filename);
        manager
            .finish_download_success(tx_id, &tx_trusted, path)
            .unwrap();
        manager.ready_artifact().unwrap()
    }

    #[test]
    fn updater_manager_binds_artifact_to_its_own_snapshot_and_preserves_ready_on_recheck() {
        let manager = UpdaterManager::new(std::env::temp_dir().join("hearthlens-test-updates"));
        assert!(manager.begin_download().is_err());
        let trusted_a = make_trusted("0.9.2", "v0.9.2");
        manager.set_latest_candidate(Some(trusted_a.clone()));
        let initial = manager.snapshot();
        assert_eq!(initial.phase, "idle");
        assert_eq!(initial.seq, 0);

        let (tx_id, tx_trusted, _cancel, downloading) = manager.begin_download().unwrap();
        assert_eq!(downloading.phase, "downloading");
        assert_eq!(downloading.transaction_id, tx_id);
        assert!(downloading.seq > initial.seq);
        assert!(manager.begin_download().is_err(), "single-flight lock must reject concurrent downloads");

        // Re-check discovers B while A is downloading: latest_candidate changes
        // only; the active transaction keeps A's immutable snapshot.
        let trusted_b = make_trusted("0.9.3", "v0.9.3");
        manager.set_latest_candidate(Some(trusted_b.clone()));
        assert_eq!(manager.latest_candidate_tag().as_deref(), Some("v0.9.3"));
        assert_eq!(manager.snapshot().phase, "downloading");
        assert_eq!(manager.snapshot().version.as_deref(), Some("0.9.2"));
        assert_eq!(tx_trusted.version, "0.9.2");

        let path = manager.updates_dir().join(&tx_trusted.filename);
        let ready = manager
            .finish_download_success(tx_id, &tx_trusted, path)
            .unwrap();
        assert_eq!(ready.phase, "ready");
        assert_eq!(ready.version.as_deref(), Some("0.9.2"));
        let artifact = manager.ready_artifact().unwrap();
        assert_eq!(artifact.transaction_id, tx_id);
        assert_eq!(artifact.trusted.version, "0.9.2");
        assert_ne!(artifact.trusted.version, trusted_b.version);

        // Re-check to B while ready must not reset ready to idle or swap artifact.
        let ready_seq = manager.snapshot().seq;
        manager.set_latest_candidate(Some(trusted_b));
        let after_recheck = manager.snapshot();
        assert_eq!(after_recheck.phase, "ready");
        assert_eq!(after_recheck.version.as_deref(), Some("0.9.2"));
        assert_eq!(after_recheck.seq, ready_seq);
        assert_eq!(manager.ready_artifact().unwrap().trusted.version, "0.9.2");
    }

    #[test]
    fn updater_manager_applying_is_exclusive_and_can_revert_to_ready() {
        let manager = UpdaterManager::new(std::env::temp_dir().join("hearthlens-test-apply"));
        let trusted = make_trusted("0.9.2", "v0.9.2");
        let _ready = make_ready(&manager, &trusted);
        let artifact = manager.begin_apply().unwrap();
        assert_eq!(manager.snapshot().phase, "applying");
        assert!(manager.begin_apply().is_err(), "concurrent apply must be blocked");
        assert!(manager.begin_download().is_err(), "download must be blocked while applying");
        // Simulate a busy-state second check before commit: revert safely.
        assert!(apply::ensure_apply_allowed(false, true).is_err());
        let reverted = manager.revert_applying_to_ready(&artifact);
        assert_eq!(reverted.phase, "ready");
        assert_eq!(reverted.version.as_deref(), Some("0.9.2"));
        // Ready again can be claimed atomically.
        assert!(manager.begin_apply().is_ok());
    }

    #[test]
    fn updater_manager_cancel_advances_seq_and_late_downloading_never_regresses() {
        let manager = UpdaterManager::new(std::env::temp_dir().join("hearthlens-test-cancel"));
        let trusted = make_trusted("0.9.2", "v0.9.2");
        manager.set_latest_candidate(Some(trusted));
        let (tx_id, _trusted, cancel, old_downloading) = manager.begin_download().unwrap();
        let cancelled = manager.cancel_download();
        assert!(cancel.load(Ordering::SeqCst));
        assert_eq!(cancelled.phase, "cancelled");
        assert!(cancelled.seq > old_downloading.seq);
        assert_eq!(cancelled.transaction_id, tx_id);
        // A lagging downloading update from the old transaction must not emit a
        // newer downloading snapshot than cancelled.
        let lagging = manager
            .update_download_progress(tx_id, "downloading", 10, 2048, "0.9.2", None)
            .unwrap();
        assert_eq!(lagging.phase, "cancelled");
        assert_eq!(lagging.seq, cancelled.seq);
        let late = manager.update_download_progress(tx_id, "verifying", 2048, 2048, "0.9.2", None).unwrap();
        assert_eq!(late.phase, "cancelled");
        assert_eq!(late.seq, cancelled.seq);
        let finished = manager
            .finish_download_failure(tx_id, "cancelled", 10, 2048, "0.9.2", None)
            .unwrap();
        assert_eq!(finished.phase, "cancelled");
        assert!(finished.seq > cancelled.seq);
    }


    #[test]
    fn malformed_auto_update_degrades_silently_without_failing_check() {
        let raw = r#"{
            "schemaVersion": 1,
            "tag": "v0.9.2",
            "version": "0.9.2",
            "autoUpdate": "not-an-object"
        }"#;
        let result = build_update_result(raw, "0.9.1", BASE, "windows", 1).unwrap();
        assert!(result.has_update);
        assert!(!result.can_auto_update);
        assert_eq!(result.auto_update_unavailable_reason, None);
        assert_eq!(result.auto_update_filename, None);
        assert_eq!(result.auto_update_size, None);

        let bad_types = r#"{
            "schemaVersion": 1,
            "tag": "v0.9.2",
            "version": "0.9.2",
            "autoUpdate": { "windows": { "filename": 123, "size": "big" } }
        }"#;
        let result = build_update_result(bad_types, "0.9.1", BASE, "windows", 1).unwrap();
        assert!(!result.can_auto_update);
        assert_eq!(result.auto_update_unavailable_reason, None);
    }
}
