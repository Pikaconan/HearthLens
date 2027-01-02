//! Bootstrap update replacement helpers (Windows single-exe + macOS .app bundle).
//!
//! `main()` calls [`handle_cli_update_args`] before Tauri / WebView2 / the
//! single-instance lock starts. CLI only accepts a one-time handoff manifest
//! filename (`--apply-update --handoff <file>` / `--cleanup-update --handoff <file>`).

use crate::updater::{
    build_canonical_update_message, open_and_verify_locked_file, verify_ed25519_signature,
    UPDATE_PUBLIC_KEY_B64,
};
use serde::{Deserialize, Serialize};
#[cfg(test)]
use std::collections::HashSet;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[cfg(any(target_os = "windows", target_os = "macos", test))]
use std::process::Command;

pub const APPLY_BUSY_MESSAGE: &str = "当前正在对局或录屏中，请本局结束后再重启完成更新";
const HANDOFF_MAX_AGE_SECS: i64 = 120;
const MAX_UPDATE_BYTES: u64 = 256 * 1024 * 1024;
const MACOS_EXECUTABLE_NAME_MAX: usize = 255;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateHandoff {
    pub nonce_hash: String,
    pub cleanup_files: std::collections::BTreeMap<PathBuf, (u64, String)>,
    pub transaction_id: String,
    pub parent_pid: u32,
    pub created_at_unix: i64,
    pub expected_tag: String,
    pub expected_platform: String,
    pub expected_filename: String,
    pub expected_size: u64,
    pub expected_sha256: String,
    pub expected_signature: String,
    pub staged_path: String,
    #[serde(default)]
    pub staged_archive_path: Option<String>,
    #[serde(default)]
    pub old_exe: Option<String>,
    #[serde(default)]
    pub target_exe: Option<String>,
    #[serde(default)]
    pub target_app: Option<String>,
    #[serde(default)]
    pub staged_app: Option<String>,
    #[serde(default)]
    pub cleanup_dir: Option<String>,
    #[serde(default)]
    pub new_path: Option<String>,
    #[serde(default)]
    pub old_backup_path: Option<String>,
    #[serde(default)]
    pub target_backup_path: Option<String>,
    #[serde(default)]
    pub old_app_backup_path: Option<String>,
}

pub fn default_updates_root() -> PathBuf {
    dirs::data_local_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(crate::data_migration::NEW_APP_DATA_DIR)
        .join("updates")
}

fn current_os_platform() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else {
        "windows"
    }
}

pub fn ensure_apply_allowed(in_game: bool, recording: bool) -> Result<(), String> {
    if in_game || recording {
        Err(APPLY_BUSY_MESSAGE.to_string())
    } else {
        Ok(())
    }
}

fn now_unix_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn retry_fs<T>(mut action: impl FnMut() -> io::Result<T>) -> io::Result<T> {
    let mut last = None;
    for attempt in 0..20 {
        match action() {
            Ok(value) => return Ok(value),
            Err(err) => {
                let retryable = matches!(
                    err.kind(),
                    io::ErrorKind::PermissionDenied | io::ErrorKind::WouldBlock
                ) || err.raw_os_error() == Some(5)
                    || err.raw_os_error() == Some(32);
                last = Some(err);
                if !retryable || attempt == 19 {
                    break;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
        }
    }
    Err(last.unwrap_or_else(|| io::Error::new(io::ErrorKind::Other, "file operation failed")))
}

fn is_link_like(meta: &fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    false
}

fn safe_single_filename(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= 255
        && raw != "."
        && raw != ".."
        && !raw.contains("..")
        && !raw.contains('/')
        && !raw.contains('\\')
        && !raw.contains(':')
        && !raw.chars().any(|c| c.is_control() || c.is_whitespace())
}

pub fn is_safe_handoff_filename(raw: &str) -> bool {
    if !safe_single_filename(raw) || !raw.starts_with("handoff-") || !raw.ends_with(".json") {
        return false;
    }
    let tx = &raw["handoff-".len()..raw.len() - ".json".len()];
    tx.len() >= 16 && tx.len() <= 64 && tx.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

fn is_safe_tx_id(tx: &str) -> bool {
    tx.len() >= 16 && tx.len() <= 64 && tx.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

fn is_valid_release_tag(tag: &str) -> bool {
    let Some(rest) = tag.strip_prefix('v') else {
        return false;
    };
    let mut parts = rest.split('.');
    for _ in 0..3 {
        let Some(part) = parts.next() else {
            return false;
        };
        if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
            return false;
        }
    }
    parts.next().is_none()
}

fn is_lower_sha256(raw: &str) -> bool {
    raw.len() == 64 && raw.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn platform_key_for(platform: &str) -> Option<&'static str> {
    match platform {
        "windows" => Some("windows-x86_64"),
        "macos" => Some("macos-universal"),
        _ => None,
    }
}

fn handoff_file_name(tx_id: &str) -> String {
    format!("handoff-{tx_id}.json")
}

pub fn create_handoff_file(updates_dir: &Path, handoff: &UpdateHandoff) -> Result<PathBuf, String> {
    if !is_safe_tx_id(&handoff.transaction_id) {
        return Err("更新事务标识无效".to_string());
    }
    fs::create_dir_all(updates_dir).map_err(|_| "无法创建更新目录".to_string())?;
    let path = updates_dir.join(handoff_file_name(&handoff.transaction_id));
    let bytes = serde_json::to_vec(&handoff).map_err(|_| "无法写入更新交接文件".to_string())?;
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(&path)
        .map_err(|_| "更新交接文件已存在或无法创建".to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
    }
    file.write_all(&bytes)
        .map_err(|_| "无法写入更新交接文件".to_string())?;
    file.sync_all()
        .map_err(|_| "无法落盘更新交接文件".to_string())?;
    Ok(path)
}

pub fn digest_hex(data: &[u8]) -> String {
    ring::digest::digest(&ring::digest::SHA256, data)
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}
pub fn binding(h: &UpdateHandoff, nonce: &str) -> Result<String, String> {
    let key = ring::hmac::Key::new(ring::hmac::HMAC_SHA256, nonce.as_bytes());
    let bytes = serde_json::to_vec(h).map_err(|_| "交接信息无效")?;
    Ok(digest_hex(ring::hmac::sign(&key, &bytes).as_ref()))
}
fn claim(h: &UpdateHandoff, path: &Path, nonce: &str, auth: &str) -> Result<PathBuf, String> {
    if nonce.is_empty()
        || digest_hex(nonce.as_bytes()) != h.nonce_hash
        || binding(h, nonce)? != auth
    {
        return Err("交接授权无效".into());
    }
    let claimed = path.with_extension("claimed");
    if claimed.try_exists().map_err(|_| "交接状态异常")? {
        return Err("交接已认领".into());
    }
    fs::rename(path, &claimed).map_err(|_| "无法认领交接")?;
    Ok(claimed)
}
fn claim_session(h: &UpdateHandoff, path: &Path) -> Result<PathBuf, String> {
    claim(
        h,
        path,
        &std::env::var("HEARTHLENS_UPDATE_NONCE").unwrap_or_default(),
        &std::env::var("HEARTHLENS_UPDATE_BINDING").unwrap_or_default(),
    )
}
pub(super) fn open_regular(path: &Path, delete: bool) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows::Win32::Storage::FileSystem::{
            DELETE, FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_READ,
        };
        options
            .share_mode(1)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0);
        if delete {
            options.access_mode(FILE_GENERIC_READ.0 | DELETE.0);
        }
    }
    #[cfg(not(windows))]
    let _ = delete;
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(0x100 | 0x4); // Darwin O_NOFOLLOW | O_NONBLOCK
    }
    let f = options.open(path)?;
    let meta = f.metadata()?;
    if !meta.is_file() || is_link_like(&meta) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    Ok(f)
}
fn verify_payload(h: &UpdateHandoff, path: &Path, key: &str) -> Result<File, String> {
    file_metadata_checked(path, false, "更新包")?;
    open_and_verify_locked_file(
        path,
        &h.expected_tag,
        &h.expected_platform,
        &h.expected_filename,
        h.expected_size,
        &h.expected_sha256,
        &h.expected_signature,
        key,
    )
}

fn file_metadata_checked(
    path: &Path,
    expect_dir: bool,
    label: &str,
) -> Result<fs::Metadata, String> {
    let meta = fs::symlink_metadata(path).map_err(|_| format!("{label}不存在"))?;
    if is_link_like(&meta) {
        return Err(format!("{label}为符号链接或重解析点，已拒绝"));
    }
    if expect_dir {
        if !meta.is_dir() {
            return Err(format!("{label}不是目录"));
        }
    } else if !meta.is_file() {
        return Err(format!("{label}不是常规文件"));
    }
    Ok(meta)
}

fn validate_optional_regular(path: &Path, label: &str) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if is_link_like(&meta) || !meta.is_file() {
                Err(format!("{label}类型非法"))
            } else {
                Ok(())
            }
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err(format!("{label}无法访问")),
    }
}

fn validate_optional_dir(path: &Path, label: &str) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if is_link_like(&meta) || !meta.is_dir() {
                Err(format!("{label}类型非法"))
            } else {
                Ok(())
            }
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err(format!("{label}无法访问")),
    }
}

/// Validate that a cleanup target is a real regular file (or directory when
/// `allow_dir`) strictly inside `<updates_root>`, resolving symlinks and `..`.
pub fn validate_updates_child_path(
    updates_root: &Path,
    candidate: &Path,
    allow_dir: bool,
) -> Result<PathBuf, String> {
    let root = fs::canonicalize(updates_root).map_err(|_| "更新目录不存在".to_string())?;
    let symlink_meta =
        fs::symlink_metadata(candidate).map_err(|_| "更新暂存路径不存在".to_string())?;
    if is_link_like(&symlink_meta) {
        return Err("更新暂存路径不允许为符号链接或重解析点".to_string());
    }
    let canonical = fs::canonicalize(candidate).map_err(|_| "更新暂存路径无效".to_string())?;
    if canonical == root || !canonical.starts_with(&root) {
        return Err("更新暂存路径越界，已拒绝".to_string());
    }
    let meta = fs::metadata(&canonical).map_err(|_| "更新暂存路径无效".to_string())?;
    if allow_dir {
        if !meta.is_dir() {
            return Err("更新暂存路径不是目录".to_string());
        }
    } else if !meta.is_file() {
        return Err("更新暂存路径不是常规文件".to_string());
    }
    Ok(canonical)
}

// ==================== Windows naming / transaction ====================

fn is_windows_versioned_exe_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    let Some(rest) = lower.strip_prefix("hearthlens-v") else {
        return false;
    };
    let Some(version) = rest.strip_suffix(".exe") else {
        return false;
    };
    let mut parts = version.split('.');
    for _ in 0..3 {
        let Some(part) = parts.next() else {
            return false;
        };
        if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
            return false;
        }
    }
    parts.next().is_none()
}

/// Pure naming rule for Windows self-replacement.
pub fn resolve_windows_update_target(current_exe: &Path, new_tag: &str) -> (PathBuf, bool) {
    let file_name = current_exe
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("");
    if is_windows_versioned_exe_name(file_name) {
        let target = current_exe
            .parent()
            .unwrap_or_else(|| Path::new(""))
            .join(format!("HearthLens-{new_tag}.exe"));
        (target, true)
    } else {
        (current_exe.to_path_buf(), false)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WindowsApplyPaths {
    pub old_exe: PathBuf,
    pub target_exe: PathBuf,
    pub new_path: PathBuf,
    pub old_backup: PathBuf,
    pub target_backup: Option<PathBuf>,
}

fn parent_name(path: &Path, label: &str) -> Result<(PathBuf, String), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("{label}缺少父目录"))?
        .to_path_buf();
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| {
            !matches!(*n, "" | "." | "..")
                && !n.chars().any(|c| c.is_control() || matches!(c, '/' | '\\'))
        })
        .ok_or_else(|| format!("{label}文件名非法"))?
        .to_string();
    Ok((parent, name))
}

pub fn derive_windows_apply_paths(
    old_exe: &Path,
    target_exe: &Path,
    tx_id: &str,
) -> Result<WindowsApplyPaths, String> {
    if !is_safe_tx_id(tx_id) {
        return Err("更新事务标识无效".to_string());
    }
    let (old_parent, old_name) = parent_name(old_exe, "旧版本程序")?;
    let (target_parent, target_name) = parent_name(target_exe, "目标版本程序")?;
    if old_parent != target_parent {
        return Err("目标程序必须位于原程序同目录".to_string());
    }
    let new_path = target_parent.join(format!(".{target_name}.hl-new-{tx_id}"));
    let old_backup = old_parent.join(format!(".{old_name}.hl-bak-{tx_id}"));
    let target_backup = if target_exe != old_exe {
        Some(target_parent.join(format!(".{target_name}.hl-targetbak-{tx_id}")))
    } else {
        None
    };
    Ok(WindowsApplyPaths {
        old_exe: old_exe.to_path_buf(),
        target_exe: target_exe.to_path_buf(),
        new_path,
        old_backup,
        target_backup,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WindowsApplyFault {
    AfterBackupOld,
    AfterInstallNew,
}

fn rollout_failure(err: String, rollback: Result<(), String>) -> String {
    match rollback {
        Ok(()) => err,
        Err(rollback_err) => format!("{err}；恢复旧版本失败：{rollback_err}"),
    }
}

/// Execute the complete Windows self-replacement transaction with a unique
/// temporary copy, parent-exit wait, backup retention until the new app spawns,
/// and rollback on any failure.
#[allow(clippy::too_many_arguments)]
pub fn execute_windows_update_handoff<FWait, FSpawn>(
    handoff: &UpdateHandoff,
    staged_path: &Path,
    wait_parent_exit: FWait,
    spawn_new: FSpawn,
    fault: Option<WindowsApplyFault>,
    public_key_b64: &str,
) -> Result<(), String>
where
    FWait: FnOnce() -> bool,
    FSpawn: FnOnce(&Path) -> Result<(), String>,
{
    let old_exe = PathBuf::from(handoff.old_exe.as_deref().ok_or("交接信息缺少旧程序路径")?);
    let target_exe = PathBuf::from(
        handoff
            .target_exe
            .as_deref()
            .ok_or("交接信息缺少目标程序路径")?,
    );
    let paths = derive_windows_apply_paths(&old_exe, &target_exe, &handoff.transaction_id)?;
    if handoff.new_path.as_deref() != Some(paths.new_path.to_string_lossy().as_ref())
        || handoff.old_backup_path.as_deref() != Some(paths.old_backup.to_string_lossy().as_ref())
        || handoff.target_backup_path.as_deref()
            != paths
                .target_backup
                .as_ref()
                .map(|p| p.to_string_lossy().to_string())
                .as_deref()
    {
        return Err("交接文件中的事务路径与派生安装路径不一致".to_string());
    }

    if !wait_parent_exit() {
        return Err("等待旧版本退出超时，已安全中止更新".into());
    }
    file_metadata_checked(&old_exe, false, "旧程序")?;
    // size + SHA-256 + Ed25519 before touching the old executable.
    let mut source = open_regular(staged_path, false).map_err(|_| "更新暂存文件不存在".to_string())?;
    let mut new_file = match OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&paths.new_path)
    {
        Ok(file) => file,
        Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {
            return Err("更新临时文件已存在，已拒绝覆盖".to_string())
        }
        Err(_) => return Err("无法创建更新临时文件".to_string()),
    };
    let created_new = true;
    let copy_result: Result<(), String> = (|| {
        io::copy(&mut source, &mut new_file)
            .map_err(|_| "无法写入更新临时文件，请检查磁盘空间与权限".to_string())?;
        new_file
            .sync_all()
            .map_err(|_| "无法落盘更新临时文件".to_string())?;
        drop(new_file);
        open_and_verify_locked_file(
            &paths.new_path,
            &handoff.expected_tag,
            &handoff.expected_platform,
            &handoff.expected_filename,
            handoff.expected_size,
            &handoff.expected_sha256,
            &handoff.expected_signature,
            public_key_b64,
        )
        .map(drop)
    })();
    if let Err(err) = copy_result {
        let _ = fs::remove_file(&paths.new_path);
        return Err(err);
    }

    // Step 3: move old/target to unique backups; never overwrite existing backups.
    let mut moved_old = false;
    let mut moved_target = false;
    let mut installed = false;
    let rollback = |moved_old: bool,
                    moved_target: bool,
                    installed: bool,
                    created_new: bool,
                    paths: &WindowsApplyPaths|
     -> Result<(), String> {
        let restore = |from: &Path, to: &Path| -> Result<(), String> {
            if to.try_exists().unwrap_or(true) {
                return Err("恢复路径已被占用".into());
            }
            retry_fs(|| fs::rename(from, to)).map_err(|_| "恢复文件失败".into())
        };
        if installed {
            restore(&paths.target_exe, &paths.new_path)?;
        }
        if moved_target {
            restore(
                paths.target_backup.as_deref().ok_or("缺少备份")?,
                &paths.target_exe,
            )?;
        }
        if moved_old {
            restore(&paths.old_backup, &paths.old_exe)?;
        }
        if created_new {
            let _ = fs::remove_file(&paths.new_path);
        }
        Ok(())
    };

    let commit_result: Result<(), String> = (|| {
        if old_exe.exists() {
            file_metadata_checked(&old_exe, false, "旧版本程序")?;
            if paths.old_backup.exists() {
                return Err("事务备份路径已存在，已拒绝覆盖".to_string());
            }
            retry_fs(|| fs::rename(&old_exe, &paths.old_backup))
                .map_err(|_| "无法移走旧版本程序，请稍后重试".to_string())?;
            moved_old = true;
            if fault == Some(WindowsApplyFault::AfterBackupOld) {
                return Err("注入故障：备份旧版本后失败".to_string());
            }
        }
        if target_exe != old_exe && target_exe.exists() {
            file_metadata_checked(&target_exe, false, "原目标程序")?;
            let Some(target_bak) = paths.target_backup.as_ref() else {
                return Err("缺少目标备份路径".to_string());
            };
            if target_bak.exists() {
                return Err("事务目标备份路径已存在，已拒绝覆盖".to_string());
            }
            retry_fs(|| fs::rename(&target_exe, target_bak))
                .map_err(|_| "无法备份目标版本程序，请稍后重试".to_string())?;
            moved_target = true;
        }
        if target_exe.exists() {
            return Err("目标程序路径被占用，无法安装新版本".to_string());
        }
        retry_fs(|| fs::rename(&paths.new_path, &target_exe))
            .map_err(|_| "无法安装新版本程序，请稍后重试".to_string())?;
        installed = true;
        if fault == Some(WindowsApplyFault::AfterInstallNew) {
            return Err("注入故障：安装新版本后失败".to_string());
        }
        let _installed_guard = verify_payload(handoff, &target_exe, public_key_b64)?;
        spawn_new(&target_exe)?;
        Ok(())
    })();

    if let Err(err) = commit_result {
        let rb = rollback(moved_old, moved_target, installed, created_new, &paths);
        return Err(rollout_failure(err, rb));
    }
    // Backups intentionally remain until the newly started app's cleanup pass.
    Ok(())
}

// ==================== macOS tar / plist / symlink validation ====================

/// Validate `tar -tzf` entries for the macOS app tarball.
pub fn validate_macos_tar_entries(entries: &[String]) -> Result<(), String> {
    if entries.is_empty() {
        return Err("更新包为空或格式无效".to_string());
    }
    let mut has_macos_dir = false;
    let mut has_executable_entry = false;
    for raw in entries {
        let entry = raw.trim_end_matches('\r');
        if entry.is_empty() {
            continue;
        }
        if entry.starts_with('/')
            || entry.contains('\0')
            || entry.chars().any(|c| c.is_control())
            || entry.contains('\\')
        {
            return Err("更新包包含非法路径".to_string());
        }
        if !(entry == "HearthLens.app"
            || entry == "HearthLens.app/"
            || entry.starts_with("HearthLens.app/"))
        {
            return Err("更新包顶层目录必须为 HearthLens.app".to_string());
        }
        for segment in entry.split('/') {
            if segment == "." || segment == ".." {
                return Err("更新包包含路径穿越条目".to_string());
            }
        }
        if entry.starts_with("HearthLens.app/Contents/MacOS/") {
            has_macos_dir = true;
            let rest = entry.trim_start_matches("HearthLens.app/Contents/MacOS/");
            if !rest.is_empty() && !rest.contains('/') {
                has_executable_entry = true;
            }
        }
    }
    if !has_macos_dir || !has_executable_entry {
        return Err("更新包缺少 HearthLens.app/Contents/MacOS 可执行文件".to_string());
    }
    Ok(())
}

pub fn validate_macos_tar_verbose_types(
    output: &str,
    expected_entries: usize,
) -> Result<(), String> {
    let mut count = 0usize;
    for line in output.lines() {
        let line = line.trim_start();
        if line.is_empty() {
            continue;
        }
        count += 1;
        let kind = line.chars().next().unwrap_or(' ');
        if !matches!(kind, '-' | 'd' | 'l') {
            return Err("更新包包含不支持的链接或设备条目".to_string());
        }
    }
    if count != expected_entries {
        return Err("更新包条目校验失败".to_string());
    }
    Ok(())
}

fn safe_bundle_executable_value(raw: &str) -> bool {
    let raw = raw.trim();
    !raw.is_empty()
        && raw.len() <= MACOS_EXECUTABLE_NAME_MAX
        && raw != "."
        && raw != ".."
        && !raw.contains("..")
        && !raw.contains('/')
        && !raw.contains('\\')
        && !raw.chars().any(|c| c.is_control())
}

/// Extract `CFBundleExecutable` precisely from an XML Info.plist.
pub fn parse_cf_bundle_executable(plist: &str) -> Result<String, String> {
    use quick_xml::events::Event;
    let err = "Info.plist 根字典中的 CFBundleExecutable 无效";
    let mut reader = quick_xml::Reader::from_str(plist);
    reader.config_mut().trim_text(true);
    let mut stack = Vec::<Vec<u8>>::new();
    let mut found = None;
    let mut pending = false;
    let mut root = false;
    loop {
        let event = reader.read_event().map_err(|_| err)?;
        match event {
            Event::Comment(_) => continue,
            Event::Start(tag) => {
                let name = tag.name();
                if pending {
                    if name.as_ref() != "string" {
                        return Err(err.into());
                    }
                    let value = reader.read_text(name).map_err(|_| err)?.to_string();
                    if !safe_bundle_executable_value(&value)
                        || value.contains(['<', '&'])
                        || found.replace(value).is_some()
                    {
                        return Err(err.into());
                    }
                    pending = false;
                } else if stack.len() == 2 && name.as_ref() == "key" {
                    pending =
                        reader.read_text(name).map_err(|_| err)?.as_ref() == "CFBundleExecutable";
                } else {
                    if stack.is_empty() && name.as_ref() != "plist" {
                        return Err(err.into());
                    }
                    if stack.len() == 1 {
                        if root || name.as_ref() != "dict" {
                            return Err(err.into());
                        }
                        root = true;
                    }
                    stack.push(name.as_ref().as_bytes().to_vec());
                }
            }
            _ if pending => return Err(err.into()),
            Event::End(_) => {
                stack.pop().ok_or(err)?;
            }
            Event::Eof => break,
            _ => {}
        }
    }
    if !stack.is_empty() {
        return Err(err.into());
    }
    found.ok_or_else(|| err.into())
}

/// Resolve a symlink chain (multi-hop, cycle/dangling aware) and require the
/// final target to remain strictly inside `app_root`.
pub fn resolve_symlink_chain<R, E>(
    app_root: &Path,
    link_path: &Path,
    mut read_link: R,
    mut exists: E,
) -> Result<PathBuf, String>
where
    R: FnMut(&Path) -> io::Result<PathBuf>,
    E: FnMut(&Path) -> bool,
{
    let root = app_root;
    let mut current = root.to_path_buf();
    let outside = "符号链接指向应用包外部";
    let mut pending = link_path
        .strip_prefix(root)
        .map_err(|_| outside)?
        .to_path_buf();
    let mut hops = 0;
    while let Some(part) = pending.components().next() {
        let mut tail = pending.components();
        tail.next();
        let rest = tail.as_path().to_owned();
        match part {
            Component::Normal(name) => {
                current.push(name);
                match read_link(&current) {
                    Ok(dest) => {
                        hops += 1;
                        if hops > 16 {
                            return Err("符号链接循环或层数过多".into());
                        }
                        current.pop();
                        let mut next = if dest.is_absolute() {
                            current = root.to_path_buf();
                            dest.strip_prefix(root).map_err(|_| outside)?.to_path_buf()
                        } else {
                            dest
                        };
                        if !rest.as_os_str().is_empty() {
                            next.push(rest)
                        }
                        pending = next;
                        continue;
                    }
                    Err(_) if !exists(&current) => return Err("符号链接悬空".into()),
                    _ => {}
                }
            }
            Component::ParentDir if current != root => {
                current.pop();
            }
            Component::CurDir => {}
            _ => return Err(outside.into()),
        }
        pending = rest;
    }
    Ok(current)
}

/// Strictly verify every symlink inside the extracted `.app` stays within the
/// `.app` bundle itself, with no dangling or cyclic links.
pub fn validate_staged_app_symlinks(app_root: &Path) -> Result<(), String> {
    fn walk(app_root: &Path, dir: &Path) -> Result<(), String> {
        let entries = fs::read_dir(dir).map_err(|_| "读取更新包目录失败".to_string())?;
        for entry in entries {
            let entry = entry.map_err(|_| "读取更新包条目失败".to_string())?;
            let path = entry.path();
            let meta =
                fs::symlink_metadata(&path).map_err(|_| "读取更新包条目元数据失败".to_string())?;
            if meta.file_type().is_symlink() {
                let resolved = resolve_symlink_chain(
                    app_root,
                    &path,
                    |p| fs::read_link(p),
                    |p| {
                        fs::symlink_metadata(p)
                            .map(|m| !m.file_type().is_symlink())
                            .unwrap_or(false)
                    },
                )?;
                if !resolved.exists() {
                    return Err("更新包包含悬空符号链接".to_string());
                }
            } else if is_link_like(&meta) {
                return Err("更新包包含重解析点".to_string());
            } else if meta.is_dir() {
                walk(app_root, &path)?;
            } else if !meta.is_file() {
                return Err("更新包包含特殊文件".to_string());
            }
        }
        Ok(())
    }
    if file_metadata_checked(app_root, true, "应用包").is_err() {
        return Err("更新包缺少 HearthLens.app".to_string());
    }
    walk(app_root, app_root)
}

#[cfg(any(target_os = "macos", test))]
pub struct PreparedMacosUpdate {
    pub executable: PathBuf,
    pub staged_app: PathBuf,
    pub cleanup_dir: PathBuf,
}

#[cfg(any(target_os = "macos", test))]
pub fn prepare_macos_update(
    archive: &mut File,
    updates_dir: &Path,
    tx_id: &str,
    prefix: &str,
) -> Result<PreparedMacosUpdate, String> {
    if !is_safe_tx_id(tx_id) {
        return Err("更新事务标识无效".to_string());
    }
    let mut archive_input = || -> Result<std::process::Stdio, String> {
        use std::io::Seek;
        archive
            .rewind()
            .and_then(|_| archive.try_clone())
            .map(std::process::Stdio::from)
            .map_err(|_| "无法读取已验签归档".into())
    };
    let list_output = Command::new("/usr/bin/tar")
        .arg("-tzf")
        .arg("-")
        .stdin(archive_input()?)
        .output()
        .map_err(|_| "无法读取更新包".to_string())?;
    if !list_output.status.success() {
        return Err("更新包格式无效".to_string());
    }
    let list_text = String::from_utf8_lossy(&list_output.stdout);
    let entries: Vec<String> = list_text.lines().map(|line| line.to_string()).collect();
    validate_macos_tar_entries(&entries)?;
    let verbose_output = Command::new("/usr/bin/tar")
        .arg("-tvzf")
        .arg("-")
        .stdin(archive_input()?)
        .output()
        .map_err(|_| "无法校验更新包".to_string())?;
    if !verbose_output.status.success() {
        return Err("更新包校验失败".to_string());
    }
    let verbose_text = String::from_utf8_lossy(&verbose_output.stdout);
    validate_macos_tar_verbose_types(&verbose_text, entries.len())?;

    fs::create_dir_all(updates_dir).map_err(|_| "无法创建更新目录".to_string())?;
    let cleanup_dir = updates_dir.join(format!("{prefix}-{tx_id}"));
    if cleanup_dir.exists() {
        return Err("更新暂存目录已存在，已拒绝覆盖".to_string());
    }
    fs::create_dir(&cleanup_dir).map_err(|_| "无法创建更新暂存目录".to_string())?;
    let status = Command::new("/usr/bin/tar")
        .arg("-xzf")
        .arg("-")
        .stdin(archive_input()?)
        .arg("-C")
        .arg(&cleanup_dir)
        .args(["--no-same-owner", "--no-same-permissions"])
        .status()
        .map_err(|_| "无法解压更新包".to_string())?;
    if !status.success() {
        let _ = fs::remove_dir_all(&cleanup_dir);
        return Err("更新包解压失败".to_string());
    }
    let cleanup_on_err = |err: String| {
        let _ = fs::remove_dir_all(&cleanup_dir);
        Err(err)
    };
    let staged_app = cleanup_dir.join("HearthLens.app");
    if !staged_app.is_dir() {
        return cleanup_on_err("更新包缺少 HearthLens.app".to_string());
    }
    if let Err(err) = validate_staged_app_symlinks(&staged_app) {
        return cleanup_on_err(err);
    }
    let info_plist_path = staged_app.join("Contents/Info.plist");
    if let Err(_) = file_metadata_checked(&info_plist_path, false, "Info.plist") {
        return cleanup_on_err("更新包缺少 Info.plist".to_string());
    }
    let plist_text = match fs::read_to_string(&info_plist_path) {
        Ok(text) => text,
        Err(_) => return cleanup_on_err("无法读取 Info.plist".to_string()),
    };
    let executable_name = match parse_cf_bundle_executable(&plist_text) {
        Ok(name) => name,
        Err(err) => return cleanup_on_err(err),
    };
    let executable = staged_app.join("Contents/MacOS").join(&executable_name);
    if let Err(_) = file_metadata_checked(&executable, false, "更新包可执行文件") {
        return cleanup_on_err("更新包缺少 Info.plist 声明的可执行文件".to_string());
    }
    Ok(PreparedMacosUpdate {
        executable,
        staged_app,
        cleanup_dir,
    })
}

#[cfg(any(target_os = "macos", test))]
fn find_current_app_bundle(current_exe: &Path) -> Result<PathBuf, String> {
    for ancestor in current_exe.ancestors() {
        if let Some(name) = ancestor.file_name().and_then(|n| n.to_str()) {
            if name == "HearthLens.app" {
                return Ok(ancestor.to_path_buf());
            }
        }
    }
    Err("当前程序不在 HearthLens.app 应用包内".to_string())
}

pub fn derive_macos_old_app_backup(target_app: &Path, tx_id: &str) -> Result<PathBuf, String> {
    if !is_safe_tx_id(tx_id) {
        return Err("更新事务标识无效".to_string());
    }
    let (parent, name) = parent_name(target_app, "当前应用包")?;
    Ok(parent.join(format!(".{name}.hl-old-{tx_id}")))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MacosApplyFault {
    AfterMoveOld,
}

/// Perform the macOS `.app` swap with rollback and explicit new-app launch check.
#[allow(clippy::too_many_arguments)]
pub fn execute_macos_app_swap<FOpen>(
    target_app: &Path,
    staged_app: &Path,
    old_backup: &Path,
    open_new: FOpen,
    fault: Option<MacosApplyFault>,
    wait_parent_exit: bool,
) -> Result<(), String>
where
    FOpen: FnOnce(&Path) -> Result<(), String>,
{
    if !wait_parent_exit {
        return Err("等待旧版本退出超时，已安全中止更新".to_string());
    }
    if let Err(_) = file_metadata_checked(target_app, true, "当前应用包") {
        return Err("当前应用包不存在或类型非法".to_string());
    }
    if fs::symlink_metadata(old_backup).is_ok() {
        return Err("事务备份路径已存在，已拒绝覆盖".to_string());
    }
    retry_fs(|| fs::rename(target_app, old_backup)).map_err(|_| "无法备份当前应用".to_string())?;

    let restore = |old_backup: &Path, target_app: &Path| -> Result<(), String> {
        if target_app.try_exists().unwrap_or(true) {
            return Err("恢复路径已被占用".into());
        }
        retry_fs(|| fs::rename(old_backup, target_app))
            .map_err(|_| "恢复旧版本应用失败".to_string())
    };

    if fault == Some(MacosApplyFault::AfterMoveOld) {
        let rb = restore(old_backup, target_app);
        return Err(match rb {
            Ok(()) => "注入故障：备份当前应用后失败".to_string(),
            Err(e) => format!("注入故障：备份当前应用后失败；{e}"),
        });
    }
    if let Err(_) = retry_fs(|| fs::rename(staged_app, target_app)) {
        let rb = restore(old_backup, target_app);
        return Err(match rb {
            Ok(()) => "无法安装新版本应用".to_string(),
            Err(e) => format!("无法安装新版本应用；{e}"),
        });
    }
    if let Err(err) = open_new(target_app) {
        if staged_app.try_exists().unwrap_or(true) || fs::rename(target_app, staged_app).is_err() {
            return Err(format!("{err}；无法移回新应用，保留备份"));
        }
        return Err(rollout_failure(err, restore(old_backup, target_app)));
    }
    // Caller cleans old_backup only after this returns Ok.
    Ok(())
}

// ==================== Handoff validation & cleanup ====================

fn load_handoff_internal(
    updates_root: &Path,
    handoff_filename: &str,
    platform: &str,
    public_key_b64: &str,
    now: i64,
    require_staged_exists: bool,
) -> Result<(UpdateHandoff, PathBuf), String> {
    let expected_name = if require_staged_exists {
        handoff_filename.to_string()
    } else {
        format!(
            "handoff-{}",
            handoff_filename
                .strip_prefix("cleanup-")
                .ok_or("清理凭证无效")?
        )
    };
    if !is_safe_handoff_filename(&expected_name) {
        return Err("交接文件名非法".to_string());
    }
    let root = fs::canonicalize(updates_root).map_err(|_| "更新目录不存在".to_string())?;
    let raw_path = updates_root.join(handoff_filename);
    let handoff_path = validate_updates_child_path(&root, &raw_path, false)?;
    let bytes = fs::read(&handoff_path).map_err(|_| "无法读取更新交接文件".to_string())?;
    let handoff: UpdateHandoff =
        serde_json::from_slice(&bytes).map_err(|_| "更新交接文件格式无效".to_string())?;
    if !is_safe_tx_id(&handoff.transaction_id)
        || expected_name != handoff_file_name(&handoff.transaction_id)
    {
        return Err("更新交接文件身份不匹配".to_string());
    }
    if handoff.expected_platform != platform || platform_key_for(platform).is_none() {
        return Err("更新交接平台不匹配".to_string());
    }
    if handoff.created_at_unix > now + 60
        || now.saturating_sub(handoff.created_at_unix) > HANDOFF_MAX_AGE_SECS
    {
        return Err("更新交接文件已过期".to_string());
    }
    if !is_valid_release_tag(&handoff.expected_tag)
        || !safe_single_filename(&handoff.expected_filename)
        || handoff.expected_size == 0
        || handoff.expected_size > MAX_UPDATE_BYTES
        || !is_lower_sha256(&handoff.expected_sha256)
    {
        return Err("更新交接元数据无效".to_string());
    }
    let platform_key = platform_key_for(platform).ok_or_else(|| "更新平台无效".to_string())?;
    let message = build_canonical_update_message(
        &handoff.expected_tag,
        platform_key,
        &handoff.expected_filename,
        handoff.expected_size,
        &handoff.expected_sha256,
    );
    if !verify_ed25519_signature(
        public_key_b64,
        message.as_bytes(),
        &handoff.expected_signature,
    ) {
        return Err("更新交接签名校验失败".to_string());
    }

    let tx = handoff.transaction_id.as_str();
    if platform == "windows" {
        let staged_raw = PathBuf::from(&handoff.staged_path);
        let expected_staged = root.join(&handoff.expected_filename);
        if handoff.staged_path.is_empty() || staged_raw.is_relative() {
            return Err("更新暂存路径无效".to_string());
        }
        if require_staged_exists {
            let staged_canon = validate_updates_child_path(&root, &staged_raw, false)?;
            if staged_canon != expected_staged
                || staged_canon.file_name()
                    != Some(std::ffi::OsStr::new(&handoff.expected_filename))
            {
                return Err("更新暂存路径与签名元数据不一致".to_string());
            }
        } else if fs::symlink_metadata(&staged_raw).is_ok() {
            let staged_canon = validate_updates_child_path(&root, &staged_raw, false)?;
            if staged_canon != expected_staged {
                return Err("更新暂存路径与签名元数据不一致".to_string());
            }
        }
        let old_exe = PathBuf::from(handoff.old_exe.as_deref().ok_or("交接信息缺少旧程序路径")?);
        let target_exe = PathBuf::from(
            handoff
                .target_exe
                .as_deref()
                .ok_or("交接信息缺少目标程序路径")?,
        );
        if !old_exe.is_absolute() || !target_exe.is_absolute() {
            return Err("更新目标路径必须为绝对路径".to_string());
        }
        let (derived_target, _) = resolve_windows_update_target(&old_exe, &handoff.expected_tag);
        if derived_target != target_exe {
            return Err("目标程序路径不是从当前安装位置派生".to_string());
        }
        let paths = derive_windows_apply_paths(&old_exe, &target_exe, tx)?;
        if handoff.new_path.as_deref() != Some(paths.new_path.to_string_lossy().as_ref())
            || handoff.old_backup_path.as_deref()
                != Some(paths.old_backup.to_string_lossy().as_ref())
            || handoff.target_backup_path.as_deref()
                != paths
                    .target_backup
                    .as_ref()
                    .map(|p| p.to_string_lossy().to_string())
                    .as_deref()
        {
            return Err("交接文件事务路径与派生路径不一致".to_string());
        }
        let old_parent = fs::canonicalize(old_exe.parent().ok_or("旧程序缺少父目录")?)
            .map_err(|_| "旧程序安装目录无效".to_string())?;
        let target_parent = fs::canonicalize(target_exe.parent().ok_or("目标程序缺少父目录")?)
            .map_err(|_| "目标程序安装目录无效".to_string())?;
        if old_parent != target_parent {
            return Err("目标程序目录与当前安装目录不一致".to_string());
        }
        validate_optional_regular(&old_exe, "旧版本程序")?;
        validate_optional_regular(&target_exe, "目标版本程序")?;
        validate_optional_regular(&paths.new_path, "更新临时文件")?;
        validate_optional_regular(&paths.old_backup, "旧版本事务备份")?;
        if let Some(target_bak) = paths.target_backup.as_ref() {
            validate_optional_regular(target_bak, "目标版本事务备份")?;
        }
        if require_staged_exists && !old_exe.is_file() {
            return Err("当前旧版本程序不存在".to_string());
        }
    } else if platform == "macos" {
        let archive_raw = PathBuf::from(
            handoff
                .staged_archive_path
                .as_deref()
                .ok_or("交接信息缺少更新包归档路径")?,
        );
        let expected_archive = root.join(&handoff.expected_filename);
        if require_staged_exists {
            let archive_canon = validate_updates_child_path(&root, &archive_raw, false)?;
            if archive_canon != expected_archive {
                return Err("更新归档路径与签名元数据不一致".to_string());
            }
        } else if fs::symlink_metadata(&archive_raw).is_ok() {
            let archive_canon = validate_updates_child_path(&root, &archive_raw, false)?;
            if archive_canon != expected_archive {
                return Err("更新归档路径与签名元数据不一致".to_string());
            }
        }
        let cleanup_dir = PathBuf::from(
            handoff
                .cleanup_dir
                .as_deref()
                .ok_or("交接信息缺少暂存目录")?,
        );
        if !cleanup_dir.is_absolute() {
            return Err("更新暂存目录必须为绝对路径".to_string());
        }
        let cleanup_parent =
            fs::canonicalize(cleanup_dir.parent().ok_or("更新暂存目录缺少父目录")?)
                .map_err(|_| "更新暂存目录父路径无效".to_string())?;
        if cleanup_parent != root
            || cleanup_dir.file_name() != Some(std::ffi::OsStr::new(&format!("staging-{tx}")))
        {
            return Err("更新暂存目录越界".to_string());
        }
        if require_staged_exists {
            file_metadata_checked(&cleanup_dir, true, "更新暂存目录")?;
        } else {
            validate_optional_dir(&cleanup_dir, "更新暂存目录")?;
        }
        let staged_app = PathBuf::from(
            handoff
                .staged_app
                .as_deref()
                .ok_or("交接信息缺少暂存应用包")?,
        );
        if staged_app != cleanup_dir.join("HearthLens.app") {
            return Err("更新暂存应用包路径不一致".to_string());
        }
        if require_staged_exists {
            file_metadata_checked(&staged_app, true, "更新暂存应用包")?;
        } else {
            validate_optional_dir(&staged_app, "更新暂存应用包")?;
        }
        let staged_exe = PathBuf::from(&handoff.staged_path);
        if !staged_exe.is_absolute() {
            return Err("更新暂存可执行文件路径无效".to_string());
        }
        let exe_name = staged_exe
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or("更新暂存可执行文件名无效")?;
        if !safe_bundle_executable_value(exe_name) {
            return Err("更新暂存可执行文件名非法".to_string());
        }
        if staged_exe.parent() != Some(staged_app.join("Contents/MacOS").as_path()) {
            return Err("更新暂存可执行文件不在应用包内".to_string());
        }
        if require_staged_exists {
            validate_staged_app_symlinks(&staged_app)?;
            file_metadata_checked(&staged_exe, false, "更新暂存可执行文件")?;
            let plist_path = staged_app.join("Contents/Info.plist");
            let plist =
                fs::read_to_string(&plist_path).map_err(|_| "无法读取 Info.plist".to_string())?;
            let declared = parse_cf_bundle_executable(&plist)?;
            if declared != exe_name {
                return Err("暂存可执行文件与 Info.plist 不一致".to_string());
            }
        } else if fs::symlink_metadata(&staged_exe).is_ok() {
            validate_optional_regular(&staged_exe, "更新暂存可执行文件")?;
        }
        let target_app = PathBuf::from(
            handoff
                .target_app
                .as_deref()
                .ok_or("交接信息缺少目标应用包")?,
        );
        if !target_app.is_absolute()
            || target_app.file_name() != Some(std::ffi::OsStr::new("HearthLens.app"))
        {
            return Err("目标应用包路径无效".to_string());
        }
        let target_parent = fs::canonicalize(target_app.parent().ok_or("目标应用包缺少父目录")?)
            .map_err(|_| "目标应用目录无效".to_string())?;
        let old_backup = PathBuf::from(
            handoff
                .old_app_backup_path
                .as_deref()
                .ok_or("交接信息缺少应用包备份路径")?,
        );
        let derived_backup = derive_macos_old_app_backup(&target_app, tx)?;
        if old_backup != derived_backup
            || fs::canonicalize(old_backup.parent().ok_or("备份路径缺少父目录")?)
                .map_err(|_| "备份路径父目录无效".to_string())?
                != target_parent
        {
            return Err("应用包备份路径与事务不一致".to_string());
        }
        if require_staged_exists {
            file_metadata_checked(&target_app, true, "当前应用包")?;
        } else {
            validate_optional_dir(&target_app, "当前应用包")?;
        }
        validate_optional_dir(&old_backup, "旧版本应用包备份")?;
    } else {
        return Err("当前平台不支持更新".to_string());
    }
    Ok((handoff, handoff_path))
}

#[cfg(any(target_os = "macos", test))]
fn remove_regular_exact(
    path: &Path,
    allowed_parent: &Path,
    expected_name: &str,
    label: &str,
) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if is_link_like(&meta) || !meta.is_file() {
                return Err(format!("{label}类型非法，已拒绝清理"));
            }
            if path.file_name().and_then(|n| n.to_str()) != Some(expected_name) {
                return Err(format!("{label}文件名与事务不一致，已拒绝清理"));
            }
            let parent = fs::canonicalize(path.parent().ok_or("清理路径缺少父目录")?)
                .map_err(|_| format!("{label}父目录无效"))?;
            if parent != allowed_parent {
                return Err(format!("{label}位于允许目录之外，已拒绝清理"));
            }
            fs::remove_file(path).map_err(|_| format!("清理{label}失败"))?;
            Ok(())
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err(format!("{label}无法访问")),
    }
}

#[cfg(any(target_os = "macos", test))]
fn remove_dir_exact(
    path: &Path,
    allowed_parent: &Path,
    expected_name: &str,
    label: &str,
) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if is_link_like(&meta) || !meta.is_dir() {
                return Err(format!("{label}类型非法，已拒绝清理"));
            }
            if path.file_name().and_then(|n| n.to_str()) != Some(expected_name) {
                return Err(format!("{label}文件名与事务不一致，已拒绝清理"));
            }
            let parent = fs::canonicalize(path.parent().ok_or("清理路径缺少父目录")?)
                .map_err(|_| format!("{label}父目录无效"))?;
            if parent != allowed_parent {
                return Err(format!("{label}位于允许目录之外，已拒绝清理"));
            }
            retry_fs(|| fs::remove_dir_all(path)).map_err(|_| format!("清理{label}失败"))?;
            Ok(())
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err(format!("{label}无法访问")),
    }
}

fn identity(mut file: &File) -> Result<(u64, String), String> {
    let m = file.metadata().map_err(|_| "无法读取文件信息")?;
    let mut ctx = ring::digest::Context::new(&ring::digest::SHA256);
    let mut buf = [0u8; 65536];
    loop {
        let n = std::io::Read::read(&mut file, &mut buf).map_err(|_| "文件读取失败")?;
        if n == 0 {
            break;
        }
        ctx.update(&buf[..n]);
    }
    let hash = super::hex_lower(ctx.finish().as_ref());
    #[cfg(windows)]
    let hash = {
        use std::os::windows::io::AsRawHandle;
        use windows::Win32::{
            Foundation::HANDLE,
            Storage::FileSystem::{GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION},
        };
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        // The borrowed handle remains valid for the duration of this call.
        unsafe { GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut info) }
            .map_err(|_| "无法读取文件标识")?;
        format!(
            "{}:{}:{}:{hash}",
            info.dwVolumeSerialNumber, info.nFileIndexHigh, info.nFileIndexLow
        )
    };
    Ok((m.len(), hash))
}
#[cfg(any(windows, test))]
fn issue_cleanup(root: &Path, h: &UpdateHandoff) -> Result<(String, String), String> {
    let mut receipt = h.clone();
    receipt.created_at_unix = now_unix_secs();
    receipt.cleanup_files.clear();
    for raw in [
        Some(&h.staged_path),
        h.old_backup_path.as_ref(),
        h.target_backup_path.as_ref(),
    ]
    .into_iter()
    .flatten()
    {
        let p = PathBuf::from(raw);
        if p.try_exists().map_err(|_| "备份不可访问")? {
            receipt.cleanup_files.insert(
                p.clone(),
                identity(&open_regular(&p, false).map_err(|_| "备份文件无效")?)?,
            );
        }
    }
    let name = format!("cleanup-{}.json", h.transaction_id);
    let bytes = serde_json::to_vec(&receipt).map_err(|_| "清理凭证生成失败")?;
    let mut f = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(root.join(&name))
        .map_err(|_| "清理凭证已存在")?;
    f.write_all(&bytes)
        .and_then(|_| f.sync_all())
        .map_err(|_| "清理凭证写入失败")?;
    Ok((name, digest_hex(&bytes)))
}
fn cleanup_handoff_internal(
    root: &Path,
    name: &str,
    key: &str,
    auth: &str,
    running: &Path,
) -> Result<(), String> {
    cleanup_handoff_with_hook(root, name, key, auth, running, |_| {})
}
fn cleanup_handoff_with_hook(
    root: &Path,
    name: &str,
    key: &str,
    auth: &str,
    running: &Path,
    mut on_verified_before_dispose: impl FnMut(&Path),
) -> Result<(), String> {
    let root = fs::canonicalize(root).map_err(|_| "更新目录无效")?;
    let (h, path) = load_handoff_internal(&root, name, "windows", key, now_unix_secs(), false)?;
    if digest_hex(&serde_json::to_vec(&h).map_err(|_| "凭证无效")?) != auth {
        return Err("清理凭证不匹配".into());
    }
    let target = Path::new(h.target_exe.as_deref().ok_or("缺少目标程序")?);
    let installed = fs::canonicalize(target).map_err(|_| "目标程序不存在")?;
    if installed != fs::canonicalize(running).map_err(|_| "运行路径无效")? {
        return Err("运行程序不匹配".into());
    }
    let _installed_guard = verify_payload(&h, target, key)?;
    let parent = installed.parent().ok_or("目录无效")?;
    for (file, expected) in &h.cleanup_files {
        let allowed = if file == Path::new(&h.staged_path) {
            &root
        } else if [
            h.old_backup_path.as_deref(),
            h.target_backup_path.as_deref(),
        ]
        .into_iter()
        .flatten()
        .any(|v| file == Path::new(v))
        {
            parent
        } else {
            return Err("清理范围无效".into());
        };
        let parent =
            fs::canonicalize(file.parent().ok_or("清理路径无效")?).map_err(|_| "清理目录无效")?;
        if parent != allowed {
            return Err("清理范围无效".into());
        }
        let handle = match open_regular(file, true) {
            Ok(handle) => handle,
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(_) => return Err("无法锁定待清理文件".into()),
        };
        if identity(&handle)? != *expected {
            return Err("文件身份已变更".into());
        }
        on_verified_before_dispose(file);
        dispose(&handle, file)?;
    }
    let mut receipt = open_regular(&path, true).map_err(|_| "无法锁定清理凭证")?;
    let mut bytes = Vec::new();
    std::io::Read::read_to_end(&mut receipt, &mut bytes).map_err(|_| "读取凭证失败")?;
    if digest_hex(&bytes) != auth {
        return Err("凭证已变更".into());
    }
    dispose(&receipt, &path)
}
#[cfg(windows)]
fn dispose(file: &File, _path: &Path) -> Result<(), String> {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::{
        Foundation::{BOOLEAN, HANDLE},
        Storage::FileSystem::{
            FileDispositionInfo, SetFileInformationByHandle, FILE_DISPOSITION_INFO,
        },
    };
    let disposition = FILE_DISPOSITION_INFO {
        DeleteFile: BOOLEAN(1),
    };
    // The open DELETE handle identifies the exact object whose digest we verified.
    unsafe {
        SetFileInformationByHandle(
            HANDLE(file.as_raw_handle()),
            FileDispositionInfo,
            std::ptr::from_ref(&disposition).cast(),
            std::mem::size_of_val(&disposition) as u32,
        )
    }
    .map_err(|_| "清理文件失败".into())
}
#[cfg(not(windows))]
fn dispose(_file: &File, _path: &Path) -> Result<(), String> {
    #[cfg(test)]
    {
        return fs::remove_file(_path).map_err(|_| "清理失败".into());
    }
    #[cfg(not(test))]
    Err("当前平台不支持 Windows 清理".into())
}
fn cleanup_update_handoff(root: &Path, name: &str, platform: &str) -> Result<(), String> {
    if platform != "windows" {
        return Err("平台无效".into());
    }
    cleanup_handoff_internal(
        root,
        name,
        UPDATE_PUBLIC_KEY_B64,
        &std::env::var("HEARTHLENS_CLEANUP_BINDING").unwrap_or_default(),
        &std::env::current_exe().map_err(|_| "当前程序无效")?,
    )
}

// ==================== OS wait / helper process ====================

#[cfg(target_os = "windows")]
fn wait_for_process_exit(pid: u32, timeout: Duration) -> bool {
    use windows::Win32::Foundation::{CloseHandle, WAIT_OBJECT_0};
    use windows::Win32::System::Threading::{
        OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE,
    };
    if pid == 0 || pid == std::process::id() {
        return false;
    }
    let handle = match unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, pid) } {
        Ok(handle) => handle,
        Err(e) => return e.code().0 as u32 == 0x80070057,
    };
    let result =
        unsafe { WaitForSingleObject(handle, timeout.as_millis().min(u32::MAX as u128) as u32) };
    let _ = unsafe { CloseHandle(handle) };
    result == WAIT_OBJECT_0
}

#[cfg(target_os = "macos")]
fn wait_for_process_exit(pid: u32, timeout: Duration) -> bool {
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    if pid == 0 || pid == std::process::id() {
        return false;
    }
    let deadline = std::time::Instant::now() + timeout;
    loop {
        let result = unsafe { kill(pid as i32, 0) };
        if result != 0 {
            let err = io::Error::last_os_error();
            if err.raw_os_error() == Some(3) {
                return true;
            }
        }
        if std::time::Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn parse_handoff_cli(args: &[String], command_flag: &str) -> Option<String> {
    let mut handoff: Option<String> = None;
    let mut i = 0usize;
    let mut saw_command = false;
    while i < args.len() {
        match args[i].as_str() {
            flag if flag == command_flag => {
                saw_command = true;
                i += 1;
            }
            "--handoff" => {
                let value = args.get(i + 1)?.clone();
                if handoff.is_some()
                    || !is_safe_handoff_filename(&if command_flag == "--cleanup-update" {
                        format!("handoff-{}", value.strip_prefix("cleanup-")?)
                    } else {
                        value.clone()
                    })
                {
                    return None;
                }
                handoff = Some(value);
                i += 2;
            }
            _ => return None,
        }
    }
    if saw_command {
        handoff
    } else {
        None
    }
}

#[cfg(target_os = "windows")]
fn run_apply_update(args: &[String]) -> i32 {
    let Some(handoff_filename) = parse_handoff_cli(args, "--apply-update") else {
        return 1;
    };
    let updates_root = default_updates_root();
    let Ok((handoff, handoff_path)) = load_handoff_internal(
        &updates_root,
        &handoff_filename,
        "windows",
        UPDATE_PUBLIC_KEY_B64,
        now_unix_secs(),
        true,
    ) else {
        return 1;
    };
    let Ok(current_exe) = fs::canonicalize(std::env::current_exe().unwrap_or_default()) else {
        return 1;
    };
    let staged_path = match fs::canonicalize(&handoff.staged_path) {
        Ok(path) => path,
        Err(_) => return 1,
    };
    if current_exe != staged_path {
        return 1;
    }
    let parent_pid = handoff.parent_pid;
    let old_exe = handoff.old_exe.clone().map(PathBuf::from);
    let Ok(claimed) = claim_session(&handoff, &handoff_path) else {
        return 1;
    };
    let result = execute_windows_update_handoff(
        &handoff,
        &staged_path,
        || wait_for_process_exit(parent_pid, Duration::from_secs(15)),
        |target_exe| {
            let (spawn_handoff, auth) = issue_cleanup(&updates_root, &handoff)?;
            Command::new(target_exe)
                .env_remove("HEARTHLENS_UPDATE_NONCE")
                .env_remove("HEARTHLENS_UPDATE_BINDING")
                .env("HEARTHLENS_CLEANUP_BINDING", auth)
                .arg("--cleanup-update")
                .arg("--handoff")
                .arg(&spawn_handoff)
                .spawn()
                .map(|_| ())
                .map_err(|_| {
                    let _ = fs::remove_file(updates_root.join(spawn_handoff));
                    "无法启动新版本程序".to_string()
                })
        },
        None,
        UPDATE_PUBLIC_KEY_B64,
    );
    match result {
        Ok(()) => {
            let _ = fs::remove_file(claimed);
            0
        }
        Err(err) => {
            if err.contains("等待旧版本退出超时") {
                // Parent still alive: do not touch the old executable or spawn a duplicate.
                return 1;
            }
            if !err.contains("恢复旧版本失败") {
                if let Some(old) = old_exe {
                    if Command::new(old)
                        .env_remove("HEARTHLENS_UPDATE_NONCE")
                        .env_remove("HEARTHLENS_UPDATE_BINDING")
                        .spawn()
                        .is_err()
                    {
                        eprintln!("旧版本重启失败")
                    }
                }
            }

            1
        }
    }
}

#[cfg(target_os = "macos")]
use self::run_apply_macos as run_apply_update;
#[cfg(any(target_os = "macos", test))]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn run_apply_macos(args: &[String]) -> i32 {
    let Some(handoff_filename) = parse_handoff_cli(args, "--apply-update") else {
        return 1;
    };
    let updates_root = default_updates_root();
    let Ok((handoff, handoff_path)) = load_handoff_internal(
        &updates_root,
        &handoff_filename,
        "macos",
        UPDATE_PUBLIC_KEY_B64,
        now_unix_secs(),
        true,
    ) else {
        return 1;
    };
    let Ok(current_exe) = fs::canonicalize(std::env::current_exe().unwrap_or_default()) else {
        return 1;
    };
    let Ok(staged_path) = fs::canonicalize(&handoff.staged_path) else {
        return 1;
    };
    if current_exe != staged_path {
        return 1;
    }
    let Ok(claimed) = claim_session(&handoff, &handoff_path) else {
        return 1;
    };
    let tx = &handoff.transaction_id;
    let Ok(root) = fs::canonicalize(&updates_root) else {
        return 1;
    };
    let staging = root.join(format!("staging-{tx}"));
    let target = PathBuf::from(handoff.target_app.as_ref().unwrap());
    let backup = PathBuf::from(handoff.old_app_backup_path.as_ref().unwrap());
    let archive = root.join(&handoff.expected_filename);
    if !wait_for_process_exit(handoff.parent_pid, Duration::from_secs(15)) {
        let _ = remove_dir_exact(&staging, &root, &format!("staging-{tx}"), "临时目录");
        return 1;
    }
    let open = |p: &Path| -> Result<(), String> {
        if Command::new("/usr/bin/open")
            .env_remove("HEARTHLENS_UPDATE_NONCE")
            .env_remove("HEARTHLENS_UPDATE_BINDING")
            .arg("-n")
            .arg(p)
            .status()
            .is_ok_and(|s| s.success())
        {
            Ok(())
        } else {
            Err("应用启动失败".into())
        }
    };
    let mut commit = None;
    let result = (|| -> Result<(), String> {
        let mut verified = verify_payload(&handoff, &archive, UPDATE_PUBLIC_KEY_B64)?;
        let fresh = prepare_macos_update(&mut verified, &root, tx, "commit")?;
        commit = Some(fresh.cleanup_dir.clone());
        let exe = target.join(
            fresh
                .executable
                .strip_prefix(&fresh.staged_app)
                .map_err(|_| "程序路径非法")?,
        );
        execute_macos_app_swap(
            &target,
            &fresh.staged_app,
            &backup,
            |p| {
                file_metadata_checked(&exe, false, "新程序")?;
                open(p)
            },
            None,
            true,
        )?;
        file_metadata_checked(&target, true, "已安装应用")?;
        file_metadata_checked(&exe, false, "已安装程序")?;
        Ok(())
    })();
    if result.is_err() && backup.try_exists().unwrap_or(true) {
        return 1;
    }
    if let Some(dir) = commit {
        let _ = remove_dir_exact(&dir, &root, &format!("commit-{tx}"), "临时目录");
    }
    let _ = remove_dir_exact(&staging, &root, &format!("staging-{tx}"), "暂存目录");
    if result.is_err() {
        if open(&target).is_err() {
            eprintln!("旧版本重启失败")
        }
        return 1;
    }
    if let (Some(parent), Some(name)) =
        (target.parent(), backup.file_name().and_then(|s| s.to_str()))
    {
        let _ = remove_dir_exact(&backup, parent, name, "旧应用备份");
    }
    let _ = remove_regular_exact(&archive, &root, &handoff.expected_filename, "归档");
    let _ = fs::remove_file(claimed);
    0
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn run_apply_update(_args: &[String]) -> i32 {
    1
}

/// Process bootstrap CLI flags before Tauri starts. Returns `Some(code)` when
/// the helper process must exit immediately; `--cleanup-update` returns `None`
/// so the app continues starting normally.
pub fn handle_cli_update_args() -> Option<i32> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.iter().any(|arg| arg == "--apply-update") {
        return Some(run_apply_update(&args));
    }
    if args.iter().any(|arg| arg == "--cleanup-update") {
        if let Some(handoff_filename) = parse_handoff_cli(&args, "--cleanup-update") {
            let updates_root = default_updates_root();
            let platform = current_os_platform();
            if cleanup_update_handoff(&updates_root, &handoff_filename, platform).is_err() {
                let candidate = updates_root.join(&handoff_filename);
                if candidate.exists() {
                    std::thread::spawn(move || {
                        for _ in 0..25 {
                            if cleanup_update_handoff(&updates_root, &handoff_filename, platform)
                                .is_ok()
                            {
                                break;
                            }
                            std::thread::sleep(Duration::from_millis(200));
                        }
                    });
                }
            }
        }
        return None;
    }
    None
}

#[cfg(any(target_os = "macos", test))]
pub fn current_app_bundle_path() -> Result<PathBuf, String> {
    let current_exe = std::env::current_exe().map_err(|_| "无法定位当前应用路径".to_string())?;
    find_current_app_bundle(&current_exe)
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine as _;
    use ring::digest::{Context as Sha256Context, SHA256};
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
        TestSigner {
            public_key_b64: STANDARD.encode(keypair.public_key().as_ref()),
            keypair,
        }
    }

    fn unique_temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "hearthlens-updater-{label}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn sha256_hex(bytes: &[u8]) -> String {
        let mut ctx = Sha256Context::new(&SHA256);
        ctx.update(bytes);
        let digest = ctx.finish();
        digest.as_ref().iter().map(|b| format!("{b:02x}")).collect()
    }

    fn make_handoff(
        signer: &TestSigner,
        work_dir: &Path,
        tx: &str,
        content: &[u8],
        old_name: &str,
        target_name: &str,
    ) -> UpdateHandoff {
        let content_for_hash = content;
        let sha = sha256_hex(content_for_hash);
        let filename = "HearthLens-v0.9.2.exe";
        let message = build_canonical_update_message(
            "v0.9.2",
            "windows-x86_64",
            filename,
            content.len() as u64,
            &sha,
        );
        let signature = STANDARD.encode(signer.keypair.sign(message.as_bytes()).as_ref());
        let old_exe = work_dir.join(old_name);
        let target_exe = work_dir.join(target_name);
        let paths = derive_windows_apply_paths(&old_exe, &target_exe, tx).unwrap();
        fs::create_dir_all(work_dir.join("updates")).unwrap();
        let staged_path = work_dir.join("updates").join(filename);
        fs::write(&staged_path, content).unwrap();
        UpdateHandoff {
            nonce_hash: digest_hex(b"secret"),
            cleanup_files: Default::default(),
            transaction_id: tx.to_string(),
            parent_pid: 999999,
            created_at_unix: now_unix_secs(),
            expected_tag: "v0.9.2".to_string(),
            expected_platform: "windows".to_string(),
            expected_filename: filename.to_string(),
            expected_size: content.len() as u64,
            expected_sha256: sha,
            expected_signature: signature,
            staged_path: staged_path.to_string_lossy().to_string(),
            staged_archive_path: None,
            old_exe: Some(old_exe.to_string_lossy().to_string()),
            target_exe: Some(target_exe.to_string_lossy().to_string()),
            target_app: None,
            staged_app: None,
            cleanup_dir: None,
            new_path: Some(paths.new_path.to_string_lossy().to_string()),
            old_backup_path: Some(paths.old_backup.to_string_lossy().to_string()),
            target_backup_path: paths.target_backup.map(|p| p.to_string_lossy().to_string()),
            old_app_backup_path: None,
        }
    }

    #[test]
    fn windows_rename_rule_matches_only_versioned_exe() {
        let base = Path::new("C:/Apps/HearthLens");
        let (target, renamed) =
            resolve_windows_update_target(&base.join("hearthlens-v0.9.1.exe"), "v0.9.2");
        assert!(renamed);
        assert_eq!(target, base.join("HearthLens-v0.9.2.exe"));
        for name in [
            "HearthLens.exe",
            "炉镜.exe",
            "HearthLens-v0.9.exe",
            "HearthLens-v0.9.1-beta.exe",
            "HearthLens-v0.9.1.2.exe",
        ] {
            let original = base.join(name);
            let (target, renamed) = resolve_windows_update_target(&original, "v0.9.2");
            assert!(!renamed, "{name} must keep original name");
            assert_eq!(target, original);
        }
    }

    #[test]
    fn windows_transaction_success_preserves_preexisting_fixed_backups_and_retains_tx_backup() {
        let signer = test_signer();
        let dir = unique_temp_dir("tx-success");
        let updates = dir.join("updates");
        fs::create_dir_all(&updates).unwrap();
        let tx = "11111111-2222-3333-4444-555555555555";
        let handoff = make_handoff(
            &signer,
            &dir,
            tx,
            b"NEW-BINARY",
            "HearthLens.exe",
            "HearthLens.exe",
        );
        let old_exe = dir.join("HearthLens.exe");
        fs::write(&old_exe, b"OLD-BINARY").unwrap();
        // Pre-existing user files with legacy fixed suffixes must never be touched.
        fs::write(dir.join("HearthLens.exe.new"), b"USER-NEW").unwrap();
        fs::write(dir.join("HearthLens.exe.old.bak"), b"USER-BAK").unwrap();
        let spawned = std::cell::Cell::new(false);
        execute_windows_update_handoff(
            &handoff,
            Path::new(&handoff.staged_path),
            || true,
            |target| {
                spawned.set(true);
                assert_eq!(fs::read(target).unwrap(), b"NEW-BINARY");
                Ok(())
            },
            None,
            &signer.public_key_b64,
        )
        .unwrap();
        assert!(spawned.get());
        assert_eq!(fs::read(&old_exe).unwrap(), b"NEW-BINARY");
        // Unique backup must be retained until new app cleanup confirms.
        let old_bak = PathBuf::from(handoff.old_backup_path.as_deref().unwrap());
        assert_eq!(fs::read(&old_bak).unwrap(), b"OLD-BINARY");
        assert_eq!(
            fs::read(dir.join("HearthLens.exe.new")).unwrap(),
            b"USER-NEW"
        );
        assert_eq!(
            fs::read(dir.join("HearthLens.exe.old.bak")).unwrap(),
            b"USER-BAK"
        );
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn windows_transaction_rolls_back_on_spawn_and_install_failure() {
        let signer = test_signer();
        for (label, fault) in [
            ("spawn", None),
            ("install-fault", Some(WindowsApplyFault::AfterInstallNew)),
        ] {
            let dir = unique_temp_dir(label);
            let tx = format!("tx-{label}-{}", uuid::Uuid::new_v4());
            let handoff = make_handoff(
                &signer,
                &dir,
                &tx,
                b"NEW",
                "HearthLens-v0.9.1.exe",
                "HearthLens-v0.9.2.exe",
            );
            let old_exe = dir.join("HearthLens-v0.9.1.exe");
            let target = dir.join("HearthLens-v0.9.2.exe");
            fs::write(&old_exe, b"OLD").unwrap();
            fs::write(&target, b"TARGET-OLD").unwrap();
            fs::write(dir.join("HearthLens-v0.9.1.exe.new"), b"USER-NEW").unwrap();
            fs::write(dir.join("HearthLens-v0.9.1.exe.old.bak"), b"USER-BAK").unwrap();
            let result = execute_windows_update_handoff(
                &handoff,
                Path::new(&handoff.staged_path),
                || true,
                |_| Err("启动失败".to_string()),
                fault,
                &signer.public_key_b64,
            );
            let err = result.unwrap_err();
            assert!(err.contains("注入故障") || err.contains("启动失败"));
            assert_eq!(fs::read(&old_exe).unwrap(), b"OLD");
            assert_eq!(fs::read(&target).unwrap(), b"TARGET-OLD");
            assert!(!PathBuf::from(handoff.new_path.as_deref().unwrap()).exists());
            assert!(!PathBuf::from(handoff.old_backup_path.as_deref().unwrap()).exists());
            assert_eq!(
                fs::read(dir.join("HearthLens-v0.9.1.exe.new")).unwrap(),
                b"USER-NEW"
            );
            assert_eq!(
                fs::read(dir.join("HearthLens-v0.9.1.exe.old.bak")).unwrap(),
                b"USER-BAK"
            );
            let _ = fs::remove_dir_all(dir);
        }
    }

    #[test]
    fn windows_transaction_pid_timeout_aborts_without_touching_old_exe() {
        let signer = test_signer();
        let dir = unique_temp_dir("timeout");
        let tx = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
        let handoff = make_handoff(
            &signer,
            &dir,
            tx,
            b"NEW",
            "HearthLens.exe",
            "HearthLens.exe",
        );
        let old_exe = dir.join("HearthLens.exe");
        fs::write(&old_exe, b"OLD").unwrap();
        let err = execute_windows_update_handoff(
            &handoff,
            Path::new(&handoff.staged_path),
            || false,
            |_| Ok(()),
            None,
            &signer.public_key_b64,
        )
        .unwrap_err();
        assert!(err.contains("等待旧版本退出超时"));
        assert_eq!(fs::read(&old_exe).unwrap(), b"OLD");
        assert!(!PathBuf::from(handoff.new_path.as_deref().unwrap()).exists());
        assert!(!PathBuf::from(handoff.old_backup_path.as_deref().unwrap()).exists());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn handoff_file_is_one_time_validated_and_cleanup_revalidates_paths() {
        let signer = test_signer();
        let dir = unique_temp_dir("handoff");
        let updates = dir.join("updates");
        fs::create_dir_all(&updates).unwrap();
        let tx = "12345678-1234-1234-1234-123456789abc";
        let handoff = make_handoff(
            &signer,
            &dir,
            tx,
            b"NEW",
            "HearthLens.exe",
            "HearthLens.exe",
        );
        fs::write(dir.join("HearthLens.exe"), b"OLD").unwrap();
        let handoff_path = create_handoff_file(&updates, &handoff).unwrap();
        assert!(handoff_path.exists());
        // create_new exclusive: second create must fail, not overwrite.
        assert!(create_handoff_file(&updates, &handoff).is_err());
        let now = now_unix_secs();
        let loaded = load_handoff_internal(
            &updates,
            &handoff_file_name(tx),
            "windows",
            &signer.public_key_b64,
            now,
            true,
        );
        assert!(loaded.is_ok());
        // Expired handoff is rejected.
        let expired = load_handoff_internal(
            &updates,
            &handoff_file_name(tx),
            "windows",
            &signer.public_key_b64,
            now + HANDOFF_MAX_AGE_SECS + 1,
            true,
        );
        assert!(expired.unwrap_err().contains("过期"));
        // Path traversal filename is rejected.
        assert!(load_handoff_internal(
            &updates,
            "../handoff-evil.json",
            "windows",
            &signer.public_key_b64,
            now,
            true,
        )
        .is_err());
        let auth = binding(&handoff, "secret").unwrap();
        assert!(claim(&handoff, &handoff_path, "", &auth).is_err());
        assert!(claim(&handoff, &handoff_path, "bad", &auth).is_err());
        claim(&handoff, &handoff_path, "secret", &auth).unwrap();
        assert!(claim(&handoff, &handoff_path, "secret", &auth).is_err());
        let target = dir.join("HearthLens.exe");
        fs::write(&target, b"NEW").unwrap();
        let (name, token) = issue_cleanup(&updates, &handoff).unwrap();
        let cleanup =
            || cleanup_handoff_internal(&updates, &name, &signer.public_key_b64, &token, &target);
        fs::write(&handoff.staged_path, b"BAD").unwrap();
        assert!(cleanup().is_err());
        assert_eq!(fs::read(&handoff.staged_path).unwrap(), b"BAD");
        fs::write(&handoff.staged_path, b"NEW").unwrap();
        cleanup().unwrap();
        assert!(!Path::new(&handoff.staged_path).exists());
        for n in ["炉镜 (2).exe", "HearthLens (1).exe"] {
            assert!(derive_windows_apply_paths(&dir.join(n), &dir.join(n), tx).is_ok())
        }

        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn handoff_cleanup_rejects_outside_and_tampered_paths() {
        let signer = test_signer();
        let dir = unique_temp_dir("handoff-bad");
        let updates = dir.join("updates");
        fs::create_dir_all(&updates).unwrap();
        let tx = "abcdefab-1234-1234-1234-123456789abc";
        let mut handoff = make_handoff(
            &signer,
            &dir,
            tx,
            b"NEW",
            "HearthLens.exe",
            "HearthLens.exe",
        );
        // Tamper target path after signing handoff metadata.
        handoff.target_exe = Some(dir.join("../evil.exe").to_string_lossy().to_string());
        // Re-sign handoff metadata is not needed for path mismatch test: load validates path.
        let _ = create_handoff_file(&updates, &handoff).unwrap();
        let now = now_unix_secs();
        let err = load_handoff_internal(
            &updates,
            &handoff_file_name(tx),
            "windows",
            &signer.public_key_b64,
            now,
            true,
        )
        .unwrap_err();
        assert!(err.contains("派生") || err.contains("路径") || err.contains("不一致"));
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn macos_tar_entry_validation_rejects_traversal_and_bad_layouts() {
        let valid = vec![
            "HearthLens.app/".to_string(),
            "HearthLens.app/Contents/Info.plist".to_string(),
            "HearthLens.app/Contents/MacOS/HearthLens".to_string(),
        ];
        assert!(validate_macos_tar_entries(&valid).is_ok());
        for bad in [
            vec!["HearthLens.app/../evil".to_string()],
            vec!["/HearthLens.app/Contents/MacOS/HearthLens".to_string()],
            vec!["Other.app/Contents/MacOS/HearthLens".to_string()],
            vec!["HearthLens.app/Contents/evil\u{0000}.plist".to_string()],
            vec!["HearthLens.app/Contents/MacOS/".to_string()],
            vec!["HearthLens.app/Contents/MacOS/a/b".to_string()],
        ] {
            assert!(
                validate_macos_tar_entries(&bad).is_err(),
                "must reject {bad:?}"
            );
        }
        assert!(validate_macos_tar_verbose_types(
            "-rw-r--r-- 0 a b 1 Jan 1 file\ndrwxr-xr-x 0 a b 1 Jan 1 dir\nlrwxrwxrwx 0 a b 1 Jan 1 link\n",
            3
        )
        .is_ok());
        assert!(
            validate_macos_tar_verbose_types("hrw-r--r-- 0 a b 1 Jan 1 hardlink\n", 1).is_err()
        );
        assert!(validate_macos_tar_verbose_types("crw-rw-rw- 0 a b 1 Jan 1 device\n", 1).is_err());
    }

    #[test]
    fn macos_symlink_chain_must_stay_inside_app_bundle_without_dangling_or_cycles() {
        let root = Path::new("/tmp/staging/HearthLens.app");
        let link = root.join("Contents/Frameworks/link");
        // Relative target inside app.
        let mut links = std::collections::HashMap::new();
        links.insert(link.clone(), PathBuf::from("../MacOS/HearthLens"));
        let existing: HashSet<PathBuf> = [root.join("Contents/MacOS/HearthLens")]
            .into_iter()
            .collect();
        let resolved = resolve_symlink_chain(
            root,
            &link,
            |p| {
                links
                    .get(p)
                    .cloned()
                    .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "not link"))
            },
            |p| existing.contains(p) || link.starts_with(p) || root.join("Contents/MacOS") == p,
        )
        .unwrap();
        assert_eq!(resolved, root.join("Contents/MacOS/HearthLens"));

        // Target escapes HearthLens.app but stays inside staging dir -> rejected.
        assert!(resolve_symlink_chain(
            root,
            &root.join("Contents/Sub/foo"),
            |p| if p.ends_with("Sub") {
                Ok("../../outside".into())
            } else {
                Err(io::ErrorKind::InvalidInput.into())
            },
            |_| true
        )
        .is_err());
        let escape = root.join("Contents/link");
        let mut links2 = std::collections::HashMap::new();
        links2.insert(escape.clone(), PathBuf::from("../../Other.app/file"));
        let err = resolve_symlink_chain(
            root,
            &escape,
            |p| {
                links2
                    .get(p)
                    .cloned()
                    .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "not link"))
            },
            |_| true,
        )
        .unwrap_err();
        assert!(err.contains("外部"));

        // Multi-hop escape through second symlink inside app -> rejected.
        let hop1 = root.join("Contents/hop1");
        let hop2 = root.join("Contents/hop2");
        let mut links3 = std::collections::HashMap::new();
        links3.insert(hop1.clone(), PathBuf::from("hop2"));
        links3.insert(hop2.clone(), PathBuf::from("../../../outside"));
        assert!(resolve_symlink_chain(
            root,
            &hop1,
            |p| links3
                .get(p)
                .cloned()
                .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "not link")),
            |_| true,
        )
        .is_err());

        // Dangling target -> rejected.
        let dangling = root.join("Contents/dangling");
        let mut links4 = std::collections::HashMap::new();
        links4.insert(dangling.clone(), PathBuf::from("Missing"));
        assert!(resolve_symlink_chain(
            root,
            &dangling,
            |p| links4
                .get(p)
                .cloned()
                .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "not link")),
            |_| false,
        )
        .unwrap_err()
        .contains("悬空"));

        // Cycle -> rejected.
        let a = root.join("Contents/a");
        let b = root.join("Contents/b");
        let mut links5 = std::collections::HashMap::new();
        links5.insert(a.clone(), PathBuf::from("b"));
        links5.insert(b.clone(), PathBuf::from("a"));
        assert!(resolve_symlink_chain(
            root,
            &a,
            |p| links5
                .get(p)
                .cloned()
                .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "not link")),
            |_| true,
        )
        .unwrap_err()
        .contains("循环"));
    }

    #[test]
    fn info_plist_executable_parsing_is_exact_and_rejects_unsafe_names() {
        let ok = r#"<plist><dict><key>CFBundleName</key><string>HearthLens</string><key>CFBundleExecutable</key><string>HearthLens</string></dict></plist>"#;
        assert_eq!(parse_cf_bundle_executable(ok).unwrap(), "HearthLens");
        let fake = "<key>CFBundleExecutable</key><string>Evil</string>";
        assert!(parse_cf_bundle_executable(&format!(
            "<plist><dict><!--{fake}--><key>X</key><dict>{fake}</dict></dict></plist>"
        ))
        .is_err());
        assert_eq!(
            parse_cf_bundle_executable(&ok.replace(
                "<dict>",
                &format!("<dict><!--{fake}--><key>X</key><dict>{fake}</dict>")
            ))
            .unwrap(),
            "HearthLens"
        );
        let missing =
            "<plist><dict><key>CFBundleName</key><string>HearthLens</string></dict></plist>";
        assert!(parse_cf_bundle_executable(missing).is_err());
        let duplicate = "<key>CFBundleExecutable</key><string>A</string><key>CFBundleExecutable</key><string>B</string>";
        assert!(parse_cf_bundle_executable(duplicate).is_err());
        for bad in [
            "<key>CFBundleExecutable</key><string>../Evil</string>",
            "<key>CFBundleExecutable</key><string>a/b</string>",
            "<key>CFBundleExecutable</key><string>bad\u{0001}name</string>",
            "<key>CFBundleExecutable</key><string></string>",
        ] {
            assert!(
                parse_cf_bundle_executable(bad).is_err(),
                "must reject {bad:?}"
            );
        }
    }

    #[test]
    fn macos_swap_preserves_preexisting_fixed_old_and_rolls_back_on_open_failure() {
        let dir = unique_temp_dir("mac-swap");
        let target = dir.join("HearthLens.app");
        let staged = dir.join("staging").join("HearthLens.app");
        fs::create_dir_all(target.join("Contents")).unwrap();
        fs::create_dir_all(staged.join("Contents")).unwrap();
        fs::write(target.join("Contents/version"), b"OLD").unwrap();
        fs::write(staged.join("Contents/version"), b"NEW").unwrap();
        fs::write(dir.join("HearthLens.app.old"), b"USER-OLD-FIXED").unwrap();
        let tx = "fedcba98-1234-1234-1234-123456789abc";
        let backup = derive_macos_old_app_backup(&target, tx).unwrap();
        let err = execute_macos_app_swap(
            &target,
            &staged,
            &backup,
            |_| Err("open failed".to_string()),
            None,
            true,
        )
        .unwrap_err();
        assert!(err.contains("open failed"));
        assert_eq!(fs::read(target.join("Contents/version")).unwrap(), b"OLD");
        assert_eq!(
            fs::read(dir.join("HearthLens.app.old")).unwrap(),
            b"USER-OLD-FIXED"
        );
        assert!(!backup.exists());
        // Prepare a fresh staged bundle for the successful retry.
        fs::create_dir_all(staged.join("Contents")).unwrap();
        fs::write(staged.join("Contents/version"), b"NEW").unwrap();
        // Success retains backup until cleanup.
        execute_macos_app_swap(&target, &staged, &backup, |_| Ok(()), None, true).unwrap();
        assert_eq!(fs::read(target.join("Contents/version")).unwrap(), b"NEW");
        assert_eq!(fs::read(backup.join("Contents/version")).unwrap(), b"OLD");
        assert_eq!(
            fs::read(dir.join("HearthLens.app.old")).unwrap(),
            b"USER-OLD-FIXED"
        );
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn failed_restore_preserves_both_platform_backups() {
        let dir = unique_temp_dir("restore-blocked");
        let tx = "fedcba98-1234-1234-1234-123456789abc";
        let target = dir.join("HearthLens.app");
        let staged = dir.join("staged.app");
        let backup = derive_macos_old_app_backup(&target, tx).unwrap();
        fs::create_dir(&target).unwrap();
        fs::create_dir(&staged).unwrap();
        fs::write(target.join("version"), b"OLD").unwrap();
        let mut launches = 0;
        assert!(execute_macos_app_swap(
            &target,
            &staged,
            &backup,
            |new| {
                launches += 1;
                fs::remove_dir(new).unwrap();
                Err("open failed".into())
            },
            None,
            true
        )
        .is_err());
        assert_eq!(launches, 1);
        assert!(!target.exists());
        assert!(cleanup_update_handoff(&dir, &handoff_file_name(tx), "macos").is_err());
        assert_eq!(fs::read(backup.join("version")).unwrap(), b"OLD");
        let signer = test_signer();
        let h = make_handoff(&signer, &dir, tx, b"NEW", "炉镜 (2).exe", "炉镜 (2).exe");
        fs::write(h.old_exe.as_ref().unwrap(), b"OLD").unwrap();
        let err = execute_windows_update_handoff(
            &h,
            Path::new(&h.staged_path),
            || true,
            |_| {
                fs::write(h.new_path.as_ref().unwrap(), b"occupied").unwrap();
                Err("spawn failed".into())
            },
            None,
            &signer.public_key_b64,
        )
        .unwrap_err();
        assert!(err.contains("恢复旧版本失败"));
        assert_eq!(fs::read(h.old_backup_path.unwrap()).unwrap(), b"OLD");
        let _ = fs::remove_dir_all(dir);
    }
    #[test]
    fn apply_is_blocked_during_game_or_recording() {
        assert!(ensure_apply_allowed(true, false)
            .unwrap_err()
            .contains("当前正在对局或录屏中"));
        assert!(ensure_apply_allowed(false, true)
            .unwrap_err()
            .contains("当前正在对局或录屏中"));
        assert!(ensure_apply_allowed(true, true).is_err());
        assert!(ensure_apply_allowed(false, false).is_ok());
    }

    #[cfg(windows)]
    #[test]
    fn windows_verified_locked_handle_blocks_write_rename_delete_but_allows_read_and_spawn() {
        let signer = test_signer();
        let dir = unique_temp_dir("win-lock");
        let exe_path = dir.join("HearthLens-v0.9.2.exe");
        let sys_root = std::env::var_os("SystemRoot")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
        let cmd_src = sys_root.join("System32").join("cmd.exe");
        fs::copy(&cmd_src, &exe_path).unwrap();
        let exe_bytes = fs::read(&exe_path).unwrap();
        let sha = sha256_hex(&exe_bytes);
        let msg = build_canonical_update_message(
            "v0.9.2",
            "windows-x86_64",
            "HearthLens-v0.9.2.exe",
            exe_bytes.len() as u64,
            &sha,
        );
        let sig = STANDARD.encode(signer.keypair.sign(msg.as_bytes()).as_ref());

        let locked = open_and_verify_locked_file(
            &exe_path,
            "v0.9.2",
            "windows",
            "HearthLens-v0.9.2.exe",
            exe_bytes.len() as u64,
            &sha,
            &sig,
            &signer.public_key_b64,
        )
        .unwrap();

        // While holding the read-only shared handle: write, rename, and delete must fail.
        assert!(OpenOptions::new().write(true).open(&exe_path).is_err());
        assert!(fs::rename(&exe_path, dir.join("renamed.exe")).is_err());
        assert!(fs::remove_file(&exe_path).is_err());
        // Concurrent reading and spawning the executable image must remain allowed.
        assert_eq!(fs::read(&exe_path).unwrap().len(), exe_bytes.len());
        let status = Command::new(&exe_path)
            .args(["/C", "exit", "0"])
            .status()
            .unwrap();
        assert!(status.success());

        drop(locked);
        // Once released, modifying/removing succeeds again.
        fs::remove_file(&exe_path).unwrap();
        assert!(!exe_path.exists());

        // Also verify execute_windows_update_handoff keeps target_exe locked throughout spawn_new.
        let tx = "22222222-3333-4444-5555-666666666666";
        let handoff = make_handoff(
            &signer,
            &dir,
            tx,
            b"VERIFIED-PAYLOAD",
            "HearthLens.exe",
            "HearthLens.exe",
        );
        fs::write(dir.join("HearthLens.exe"), b"OLD-PAYLOAD").unwrap();
        let checked_lock = std::cell::Cell::new(false);
        execute_windows_update_handoff(
            &handoff,
            Path::new(&handoff.staged_path),
            || true,
            |target| {
                assert!(OpenOptions::new().write(true).open(target).is_err());
                assert!(fs::rename(target, dir.join("hijack.exe")).is_err());
                assert!(fs::remove_file(target).is_err());
                assert_eq!(fs::read(target).unwrap(), b"VERIFIED-PAYLOAD");
                checked_lock.set(true);
                Ok(())
            },
            None,
            &signer.public_key_b64,
        )
        .unwrap();
        assert!(checked_lock.get());

        let _ = fs::remove_dir_all(dir);
    }

    #[cfg(windows)]
    #[test]
    fn windows_object_bound_cleanup_deletes_verified_and_rejects_tampered_replaced_or_reparse() {
        let signer = test_signer();
        let dir = unique_temp_dir("win-cleanup-obj");
        let updates = dir.join("updates");
        fs::create_dir_all(&updates).unwrap();
        let tx = "33333333-4444-5555-6666-777777777777";
        let handoff = make_handoff(
            &signer,
            &dir,
            tx,
            b"NEW-EXE",
            "HearthLens-v0.9.1.exe",
            "HearthLens-v0.9.2.exe",
        );
        let target = dir.join("HearthLens-v0.9.2.exe");
        let old_bak = PathBuf::from(handoff.old_backup_path.as_deref().unwrap());
        let target_bak = PathBuf::from(handoff.target_backup_path.as_deref().unwrap());
        let staged = PathBuf::from(&handoff.staged_path);
        let decoy = dir.join("decoy-keep.txt");
        fs::write(&target, b"NEW-EXE").unwrap();
        fs::write(&old_bak, b"OLD-BAK").unwrap();
        fs::write(&target_bak, b"TARGET-BAK").unwrap();
        fs::write(&decoy, b"DO-NOT-DELETE").unwrap();

        let (receipt_name, auth) = issue_cleanup(&updates, &handoff).unwrap();

        // 1. Tampered content on old_backup must be rejected and preserved.
        fs::write(&old_bak, b"TAMPERED-BAK").unwrap();
        assert!(
            cleanup_handoff_internal(&updates, &receipt_name, &signer.public_key_b64, &auth, &target)
                .is_err()
        );
        assert_eq!(fs::read(&old_bak).unwrap(), b"TAMPERED-BAK");
        assert!(updates.join(&receipt_name).exists());

        // 2. Replaced with a brand-new file containing identical bytes (different NTFS file index)
        // must also be rejected and preserved.
        fs::remove_file(&old_bak).unwrap();
        fs::write(&old_bak, b"OLD-BAK").unwrap();
        assert!(
            cleanup_handoff_internal(&updates, &receipt_name, &signer.public_key_b64, &auth, &target)
                .is_err()
        );
        assert_eq!(fs::read(&old_bak).unwrap(), b"OLD-BAK");

        // 3. Replaced with a Windows reparse point (NTFS junction, plus file symlink when allowed)
        // must be rejected without deleting the link or its target.
        let junction_target = dir.join("junction-target");
        fs::create_dir_all(&junction_target).unwrap();
        fs::write(junction_target.join("keep.txt"), b"SAFE").unwrap();
        fs::remove_file(&old_bak).unwrap();
        let mklink = Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &old_bak.to_string_lossy(),
                &junction_target.to_string_lossy(),
            ])
            .output()
            .unwrap();
        assert!(mklink.status.success());
        assert!(
            cleanup_handoff_internal(&updates, &receipt_name, &signer.public_key_b64, &auth, &target)
                .is_err()
        );
        assert!(fs::symlink_metadata(&old_bak).is_ok());
        assert_eq!(fs::read(junction_target.join("keep.txt")).unwrap(), b"SAFE");
        fs::remove_dir(&old_bak).unwrap();

        if std::os::windows::fs::symlink_file(&decoy, &old_bak).is_ok() {
            assert!(cleanup_handoff_internal(
                &updates,
                &receipt_name,
                &signer.public_key_b64,
                &auth,
                &target
            )
            .is_err());
            assert!(fs::symlink_metadata(&old_bak).is_ok());
            assert_eq!(fs::read(&decoy).unwrap(), b"DO-NOT-DELETE");
            fs::remove_file(&old_bak).unwrap();
        }

        // 4. Fresh receipt + mid-step tamper callback between verification and object-bound dispose:
        // concurrent write/rename/delete attempts must fail while handle is locked, then dispose
        // removes all verified files and the receipt, leaving decoy untouched.
        fs::remove_file(updates.join(&receipt_name)).unwrap();
        fs::write(&old_bak, b"OLD-BAK").unwrap();
        fs::write(&target_bak, b"TARGET-BAK").unwrap();
        fs::write(&staged, b"NEW-EXE").unwrap();
        let (receipt_name2, auth2) = issue_cleanup(&updates, &handoff).unwrap();
        let mut hook_hits = 0usize;
        cleanup_handoff_with_hook(
            &updates,
            &receipt_name2,
            &signer.public_key_b64,
            &auth2,
            &target,
            |locked_file| {
                hook_hits += 1;
                assert!(OpenOptions::new().write(true).open(locked_file).is_err());
                assert!(fs::rename(locked_file, dir.join("swap-attempt.bin")).is_err());
                assert!(fs::remove_file(locked_file).is_err());
                assert!(fs::read(locked_file).is_ok());
            },
        )
        .unwrap();
        assert_eq!(hook_hits, 3);
        assert!(!staged.exists());
        assert!(!old_bak.exists());
        assert!(!target_bak.exists());
        assert!(!updates.join(&receipt_name2).exists());
        assert_eq!(fs::read(&decoy).unwrap(), b"DO-NOT-DELETE");

        let _ = fs::remove_dir_all(dir);
    }
}
