use crate::app_log;
use crate::card_db::CardDb;
use crate::external_url;
use crate::models::{AppSettings, Deck};
use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const BRIDGE_SCRIPT_SOURCE: &str = include_str!("../assets/hearthpilot_bridge.py");
pub const HEARTHPILOT_GITHUB_PREFIX: &str = "https://github.com/AmazingAmbudance/HearthPilot";

/// Core HearthPilot `client/` modules that the headless bridge imports at startup.
const BRIDGE_REQUIRED_MODULES: &[&str] = &[
    "power_log_parser.py",
    "decision_client.py",
    "hs_config.py",
    "menu_tracker.py",
    "profiles.py",
];

/// Maximum consecutive bridge failures before automatic restart is suspended.
const HEARTHPILOT_MAX_CONSECUTIVE_FAILURES: u32 = 5;
/// Base delay for the exponential restart backoff (1s, 2s, 4s, 8s, 16s, capped at 30s).
const HEARTHPILOT_BACKOFF_BASE_MS: u64 = 1_000;
const HEARTHPILOT_BACKOFF_MAX_MS: u64 = 30_000;
/// A bridge that stays alive this long is considered healthy and clears old failure counts.
const HEARTHPILOT_HEALTHY_RESET_AFTER: Duration = Duration::from_secs(10);

fn bridge_retry_delay(failures: u32) -> Duration {
    let exp = failures.saturating_sub(1).min(10);
    let ms = (HEARTHPILOT_BACKOFF_BASE_MS << exp).min(HEARTHPILOT_BACKOFF_MAX_MS);
    Duration::from_millis(ms)
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum BackoffOutcome {
    RetryAfter { delay: Duration, failures: u32 },
    CircuitOpen { failures: u32 },
}

#[derive(Debug, Default, Clone)]
struct RestartBackoff {
    consecutive_failures: u32,
    next_retry_at: Option<Instant>,
}

impl RestartBackoff {
    fn reset(&mut self) {
        self.consecutive_failures = 0;
        self.next_retry_at = None;
    }

    fn is_circuit_open(&self) -> bool {
        self.consecutive_failures >= HEARTHPILOT_MAX_CONSECUTIVE_FAILURES
    }

    fn record_failure(&mut self, now: Instant) -> BackoffOutcome {
        self.consecutive_failures = self.consecutive_failures.saturating_add(1);
        if self.is_circuit_open() {
            self.next_retry_at = None;
            return BackoffOutcome::CircuitOpen {
                failures: self.consecutive_failures,
            };
        }
        let delay = bridge_retry_delay(self.consecutive_failures);
        self.next_retry_at = Some(now + delay);
        BackoffOutcome::RetryAfter {
            delay,
            failures: self.consecutive_failures,
        }
    }

    fn can_retry_at(&self, now: Instant) -> bool {
        !self.is_circuit_open()
            && self.next_retry_at.map_or(true, |retry_at| now >= retry_at)
    }
}

/// Classify a single third-party stderr line without retaining any of its text.
fn classify_stderr_line(line: &str) -> &'static str {
    let lower = line.to_ascii_lowercase();
    if lower.contains("traceback") {
        "traceback"
    } else if lower.contains("modulenotfounderror")
        || lower.contains("importerror")
        || lower.contains("no module named")
    {
        "import_error"
    } else if lower.contains("error") || lower.contains("exception") || lower.contains("fatal") {
        "error"
    } else {
        "other"
    }
}

/// Privacy-safe aggregate summary of bridge stderr. Never stores raw text.
#[derive(Debug, Default, Clone)]
pub(crate) struct BridgeStderrSummary {
    total_lines: u64,
    traceback_lines: u64,
    import_error_lines: u64,
    error_lines: u64,
    other_lines: u64,
}

impl BridgeStderrSummary {
    pub(crate) fn observe(&mut self, line: &str) {
        if line.trim().is_empty() {
            return;
        }
        self.total_lines += 1;
        match classify_stderr_line(line) {
            "traceback" => self.traceback_lines += 1,
            "import_error" => self.import_error_lines += 1,
            "error" => self.error_lines += 1,
            _ => self.other_lines += 1,
        }
    }

    pub(crate) fn format_summary(&self) -> String {
        format!(
            "bridge stderr summary: lines={}, traceback={}, import_error={}, error={}, other={}",
            self.total_lines,
            self.traceback_lines,
            self.import_error_lines,
            self.error_lines,
            self.other_lines
        )
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HearthPilotEnvCheckItem {
    pub id: String,
    pub label: String,
    pub ok: bool,
    pub detail: String,
    pub hint_command: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HearthPilotEnvCheck {
    pub ready: bool,
    pub resolved_root: Option<String>,
    pub resolved_python: Option<String>,
    pub resolved_dotnet: Option<String>,
    pub resolved_checkpoint: Option<String>,
    pub cuda_available: bool,
    pub mps_available: bool,
    pub items: Vec<HearthPilotEnvCheckItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HearthPilotProfileEntry {
    pub id: String,
    pub label: String,
    pub deck_name: String,
    pub has_model: bool,
    pub is_auto: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HearthPilotWinrate {
    pub text: String,
    pub win_prob: Option<f64>,
    pub neural_win_prob: Option<f64>,
    pub tone: String, // "muted" | "good" | "mid" | "bad"
}

impl Default for HearthPilotWinrate {
    fn default() -> Self {
        Self {
            text: "预估胜率：--".to_string(),
            win_prob: None,
            neural_win_prob: None,
            tone: "muted".to_string(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HearthPilotCardChoice {
    pub card_id: String,
    pub name: String,
    pub cost: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HearthPilotMulliganView {
    pub keep: Vec<HearthPilotCardChoice>,
    pub replace: Vec<HearthPilotCardChoice>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HearthPilotChooseOption {
    pub index: usize,
    pub card_id: String,
    pub name: String,
    pub cost: i32,
    pub score_text: String,
    pub lethal: bool,
    pub is_best: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HearthPilotChooseView {
    pub source_name: String,
    pub options: Vec<HearthPilotChooseOption>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HearthPilotFollowUp {
    pub index: usize,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HearthPilotCandidate {
    pub text: String,
    pub score_text: String,
    pub is_best: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HearthPilotAdviseView {
    pub meta_line: Option<String>,
    pub reranker_changed: bool,
    pub next_step: Option<String>,
    pub follow_ups: Vec<HearthPilotFollowUp>,
    pub candidates: Vec<HearthPilotCandidate>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HearthPilotState {
    pub running: bool,
    pub model_ready: bool,
    pub phase: String, // "stopped" | "booting" | "ready" | "evaluating" | "error"
    pub dot_color: String, // "amber" | "emerald" | "rose"
    pub title: String,
    pub active_profile: String,
    pub active_profile_label: String,
    pub profiles: Vec<HearthPilotProfileEntry>,
    pub in_game: bool,
    pub paused_reason: Option<String>,
    pub posterior_text: String,
    pub winrate: HearthPilotWinrate,
    pub lethal_banner: Option<String>,
    pub response_kind: String, // "none" | "mulligan" | "choose" | "advise"
    pub mulligan: Option<HearthPilotMulliganView>,
    pub choose: Option<HearthPilotChooseView>,
    pub advise: Option<HearthPilotAdviseView>,
    pub footer: String,
    pub last_error: Option<String>,
    pub updated_at: i64,
}

impl Default for HearthPilotState {
    fn default() -> Self {
        Self {
            running: false,
            model_ready: false,
            phase: "stopped".to_string(),
            dot_color: "amber".to_string(),
            title: "HearthPilot 助手".to_string(),
            active_profile: "__hearthlens_active__".to_string(),
            active_profile_label: "跟随 HearthLens 卡组".to_string(),
            profiles: Vec::new(),
            in_game: false,
            paused_reason: None,
            posterior_text: "等待炉石对局".to_string(),
            winrate: HearthPilotWinrate::default(),
            lethal_banner: None,
            response_kind: "none".to_string(),
            mulligan: None,
            choose: None,
            advise: None,
            footer: "未启动（开启开关并启动炉石后自动预热）".to_string(),
            last_error: None,
            updated_at: now_ms(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveDeckPayload {
    pub name: String,
    pub deck_code: String,
    pub own_deck_cards: Vec<String>,
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(target_os = "windows")]
mod win_job {
    use std::ffi::c_void;
    use std::os::windows::io::AsRawHandle;
    use std::process::Child;

    #[repr(C)]
    struct JobObjectBasicLimitInformation {
        per_process_user_time_limit: i64,
        per_job_user_time_limit: i64,
        limit_flags: u32,
        minimum_working_set_size: usize,
        maximum_working_set_size: usize,
        active_process_limit: u32,
        affinity: usize,
        priority_class: u32,
        scheduling_class: u32,
    }

    #[repr(C)]
    struct IoCounters {
        read_operation_count: u64,
        write_operation_count: u64,
        other_operation_count: u64,
        read_transfer_count: u64,
        write_transfer_count: u64,
        other_transfer_count: u64,
    }

    #[repr(C)]
    struct JobObjectExtendedLimitInformation {
        basic_limit_information: JobObjectBasicLimitInformation,
        io_info: IoCounters,
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory_used: usize,
        peak_job_memory_used: usize,
    }

    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;
    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: i32 = 9;

    extern "system" {
        fn CreateJobObjectW(lp_job_attributes: *mut c_void, lp_name: *const u16) -> *mut c_void;
        fn SetInformationJobObject(
            h_job: *mut c_void,
            job_object_information_class: i32,
            lp_job_object_information: *const c_void,
            cb_job_object_information_length: u32,
        ) -> i32;
        fn AssignProcessToJobObject(h_job: *mut c_void, h_process: *mut c_void) -> i32;
        fn CloseHandle(h_object: *mut c_void) -> i32;
    }

    #[derive(Clone, Copy)]
    pub(super) struct JobOps {
        pub create: unsafe fn() -> *mut c_void,
        pub set_info: unsafe fn(*mut c_void, i32, *const c_void, u32) -> i32,
        pub assign: unsafe fn(*mut c_void, *mut c_void) -> i32,
        pub close: unsafe fn(*mut c_void) -> i32,
    }

    pub(super) const REAL_JOB_OPS: JobOps = JobOps {
        create: || unsafe { CreateJobObjectW(std::ptr::null_mut(), std::ptr::null()) },
        set_info: |job, class, info, len| unsafe {
            SetInformationJobObject(job, class, info, len)
        },
        assign: |job, proc_handle| unsafe { AssignProcessToJobObject(job, proc_handle) },
        close: |handle| unsafe { CloseHandle(handle) },
    };

    pub struct JobGuard {
        handle: *mut c_void,
        ops: JobOps,
    }

    unsafe impl Send for JobGuard {}
    unsafe impl Sync for JobGuard {}

    impl JobGuard {
        /// Create/configure the job and assign the child process to it.
        /// Returns an error on any failure (the caller must terminate the child).
        pub fn attach(child: &Child) -> Result<Self, String> {
            let proc_handle = child.as_raw_handle() as *mut c_void;
            Self::attach_with(proc_handle, REAL_JOB_OPS)
        }

        pub(super) fn attach_with(proc_handle: *mut c_void, ops: JobOps) -> Result<Self, String> {
            unsafe {
                let job = (ops.create)();
                if job.is_null() {
                    return Err("CreateJobObjectW 失败".to_string());
                }
                let guard = Self { handle: job, ops };
                let mut info: JobObjectExtendedLimitInformation = std::mem::zeroed();
                info.basic_limit_information.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let ok_set = (ops.set_info)(
                    guard.handle,
                    JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                    (&info as *const JobObjectExtendedLimitInformation).cast(),
                    std::mem::size_of::<JobObjectExtendedLimitInformation>() as u32,
                );
                if ok_set == 0 {
                    // `guard` drops here, closing the job handle.
                    return Err("SetInformationJobObject 失败".to_string());
                }
                let ok_assign = (ops.assign)(guard.handle, proc_handle);
                if ok_assign == 0 {
                    // `guard` drops here, closing the job handle and killing any process in it.
                    return Err("AssignProcessToJobObject 失败".to_string());
                }
                Ok(guard)
            }
        }
    }

    impl Drop for JobGuard {
        fn drop(&mut self) {
            if !self.handle.is_null() {
                unsafe {
                    (self.ops.close)(self.handle);
                }
                self.handle = std::ptr::null_mut();
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::sync::atomic::{AtomicUsize, Ordering};

        static CLOSED: AtomicUsize = AtomicUsize::new(0);

        unsafe fn fake_create() -> *mut c_void {
            0x1234 as *mut c_void
        }
        unsafe fn fake_create_fail() -> *mut c_void {
            std::ptr::null_mut()
        }
        unsafe fn fake_set_fail(_: *mut c_void, _: i32, _: *const c_void, _: u32) -> i32 {
            0
        }
        unsafe fn fake_set_ok(_: *mut c_void, _: i32, _: *const c_void, _: u32) -> i32 {
            1
        }
        unsafe fn fake_assign_fail(_: *mut c_void, _: *mut c_void) -> i32 {
            0
        }
        unsafe fn fake_assign_ok(_: *mut c_void, _: *mut c_void) -> i32 {
            1
        }
        unsafe fn fake_close(_: *mut c_void) -> i32 {
            CLOSED.fetch_add(1, Ordering::SeqCst);
            1
        }

        fn ops(
            create: unsafe fn() -> *mut c_void,
            set_info: unsafe fn(*mut c_void, i32, *const c_void, u32) -> i32,
            assign: unsafe fn(*mut c_void, *mut c_void) -> i32,
        ) -> JobOps {
            JobOps { create, set_info, assign, close: fake_close }
        }

        #[test]
        fn job_attach_fails_loudly_and_closes_handle_at_each_step() {
            CLOSED.store(0, Ordering::SeqCst);
            let proc_handle = 0x10 as *mut c_void;
            assert!(JobGuard::attach_with(proc_handle, ops(fake_create_fail, fake_set_ok, fake_assign_ok)).is_err());
            assert_eq!(CLOSED.load(Ordering::SeqCst), 0);

            assert!(JobGuard::attach_with(proc_handle, ops(fake_create, fake_set_fail, fake_assign_ok)).is_err());
            assert_eq!(CLOSED.load(Ordering::SeqCst), 1, "job handle must be closed after SetInformationJobObject failure");

            assert!(JobGuard::attach_with(proc_handle, ops(fake_create, fake_set_ok, fake_assign_fail)).is_err());
            assert_eq!(CLOSED.load(Ordering::SeqCst), 2, "job handle must be closed after AssignProcessToJobObject failure");
        }

        #[test]
        fn job_attach_succeeds_and_drop_closes_once() {
            CLOSED.store(0, Ordering::SeqCst);
            let guard = JobGuard::attach_with(0x10 as *mut c_void, ops(fake_create, fake_set_ok, fake_assign_ok))
                .expect("attach should succeed");
            assert_eq!(CLOSED.load(Ordering::SeqCst), 0);
            drop(guard);
            assert_eq!(CLOSED.load(Ordering::SeqCst), 1);
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct LaunchSignature {
    root: String,
    python_path: String,
    device: String,
    logs_root: String,
}

struct RunningBridge {
    signature: LaunchSignature,
    child: Child,
    stdin: Arc<Mutex<Option<ChildStdin>>>,
    started_at: Instant,
    #[cfg(target_os = "windows")]
    _job: win_job::JobGuard,
}

pub struct HearthPilotManager {
    generation: u64,
    running: Option<RunningBridge>,
    state: Arc<Mutex<HearthPilotState>>,
    manual_keepalive_until: Option<Instant>,
    last_synced_deck: Option<Option<ActiveDeckPayload>>,
    last_paused: Option<(bool, Option<String>)>,
    last_plugin_config: Option<(bool, String, String, String)>,
    backoff: RestartBackoff,
}

impl Default for HearthPilotManager {
    fn default() -> Self {
        Self {
            generation: 0,
            running: None,
            state: Arc::new(Mutex::new(HearthPilotState::default())),
            manual_keepalive_until: None,
            last_synced_deck: None,
            last_paused: None,
            last_plugin_config: None,
            backoff: RestartBackoff::default(),
        }
    }
}

pub fn build_active_deck_payload(deck: Option<&Deck>, db: &CardDb) -> Option<ActiveDeckPayload> {
    let deck = deck?;
    let mut own_deck_cards = Vec::new();
    for entry in &deck.cards {
        if entry.sideboard_owner.is_some() {
            continue;
        }
        if let Some(info) = db.get_by_dbf(entry.dbf_id) {
            for _ in 0..entry.count {
                own_deck_cards.push(info.card_id.clone());
            }
        }
    }
    Some(ActiveDeckPayload {
        name: deck.name.clone(),
        deck_code: deck.deck_code.clone(),
        own_deck_cards,
    })
}

pub fn resolve_python_executable(root: &Path, custom_python: &str) -> Option<PathBuf> {
    let custom = custom_python.trim().trim_matches('"');
    if !custom.is_empty() {
        let p = PathBuf::from(custom);
        if p.is_file() {
            return Some(p);
        }
        if p.is_dir() {
            for rel in ["python.exe", "Scripts/python.exe", "bin/python3", "bin/python"] {
                let cand = p.join(rel);
                if cand.is_file() {
                    return Some(cand);
                }
            }
        }
        return None;
    }

    for rel in [
        ".venv/Scripts/python.exe",
        "venv/Scripts/python.exe",
        ".venv/bin/python",
        "venv/bin/python",
    ] {
        let cand = root.join(rel);
        if cand.is_file() {
            return Some(cand);
        }
    }

    find_in_path(&["python.exe", "python", "python3"])
}

fn find_in_path(names: &[&str]) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        for name in names {
            let cand = dir.join(name);
            if cand.is_file() {
                return Some(cand);
            }
        }
    }
    None
}

const DOTNET_MACOS_CANDIDATES: &[&str] = &[
    "/usr/local/share/dotnet/dotnet",
    "/opt/homebrew/bin/dotnet",
    "/opt/homebrew/opt/dotnet/libexec/dotnet",
];

fn dotnet_install_hint_for_os(os: &str) -> &'static str {
    if os == "macos" {
        "brew install --cask dotnet-sdk"
    } else {
        "winget install Microsoft.DotNet.SDK.10"
    }
}

fn dotnet_install_hint() -> &'static str {
    if cfg!(target_os = "macos") {
        dotnet_install_hint_for_os("macos")
    } else if cfg!(target_os = "windows") {
        dotnet_install_hint_for_os("windows")
    } else {
        dotnet_install_hint_for_os("linux")
    }
}

pub fn resolve_dotnet_executable() -> Option<PathBuf> {
    let binary = if cfg!(windows) { "dotnet.exe" } else { "dotnet" };
    if let Ok(root) = std::env::var("DOTNET_ROOT") {
        let cand = PathBuf::from(root).join(binary);
        if cand.is_file() {
            return Some(cand);
        }
    }
    if let Some(home) = dirs::home_dir() {
        let cand = home.join(".dotnet").join(binary);
        if cand.is_file() {
            return Some(cand);
        }
    }
    if cfg!(windows) {
        let prog = PathBuf::from(r"C:\Program Files\dotnet\dotnet.exe");
        if prog.is_file() {
            return Some(prog);
        }
    } else {
        for candidate in DOTNET_MACOS_CANDIDATES {
            let cand = PathBuf::from(candidate);
            if cand.is_file() {
                return Some(cand);
            }
        }
    }
    find_in_path(&[binary, "dotnet"])
}

const V71_CHECKPOINTS: &[&str] = &[
    "checkpoints/v7.1/v62_cardid_val/best_mw.pt",
    "checkpoints/v7.1/autonet_v4_pol/best.pt",
    "checkpoints/v7.1/autonet_v4_val/best.pt",
];
const V7_BASELINE_PATH: &str = "exp/v62/v7_baseline.json";

#[derive(Debug, Clone, PartialEq, Eq)]
enum CheckpointResult {
    Ready { primary: PathBuf, detail: String },
    Incomplete { detail: String, hint: Option<String> },
    NotFound,
}

impl CheckpointResult {
    fn primary(&self) -> Option<PathBuf> {
        match self {
            CheckpointResult::Ready { primary, .. } => Some(primary.clone()),
            _ => None,
        }
    }
}

fn client_config(root: &Path) -> Option<serde_json::Value> {
    // Only the user's own config.json counts as explicit configuration.
    // config.example.json is upstream template data and must never mask
    // automatic v7.1/v7 checkpoint detection.
    let cfg_path = root.join("client").join("config.json");
    let text = std::fs::read_to_string(&cfg_path).ok()?;
    let clean = text.strip_prefix('\u{feff}').unwrap_or(&text);
    serde_json::from_str::<serde_json::Value>(clean).ok()
}

fn config_backend_args(val: &serde_json::Value) -> Vec<String> {
    match val.get("backend_command") {
        Some(serde_json::Value::Array(items)) => items
            .iter()
            .filter_map(|item| item.as_str().map(|s| s.to_string()))
            .collect(),
        Some(serde_json::Value::String(raw)) => {
            raw.split_whitespace().map(|s| s.to_string()).collect()
        }
        _ => Vec::new(),
    }
}

fn checkpoint_size_label(paths: &[PathBuf]) -> String {
    let total: u64 = paths
        .iter()
        .filter_map(|path| std::fs::metadata(path).ok())
        .map(|meta| meta.len())
        .sum();
    format!("{:.2}M", total as f64 / (1024.0 * 1024.0))
}

fn v71_checkpoint_result(root: &Path) -> Option<CheckpointResult> {
    let dir = root.join("checkpoints").join("v7.1");
    let paths: Vec<PathBuf> = V71_CHECKPOINTS.iter().map(|rel| root.join(rel)).collect();
    if paths.iter().all(|path| path.is_file()) {
        return Some(CheckpointResult::Ready {
            primary: paths[0].clone(),
            detail: format!(
                "已检测到 v7.1 三网集成权重（{}）",
                checkpoint_size_label(&paths)
            ),
        });
    }
    if dir.is_dir() || paths.iter().any(|path| path.exists()) {
        let missing: Vec<&str> = V71_CHECKPOINTS
            .iter()
            .zip(paths.iter())
            .filter(|(_, path)| !path.is_file())
            .map(|(rel, _)| *rel)
            .collect();
        return Some(CheckpointResult::Incomplete {
            detail: format!(
                "v7.1 三网集成权重不完整，缺少：{}；请完整解压 hearthpilot-v7.1-checkpoints.zip 至 checkpoints/v7.1/",
                missing.join("、")
            ),
            hint: Some(
                "请在 HearthPilot 根目录完整解压 hearthpilot-v7.1-checkpoints.zip".to_string(),
            ),
        });
    }
    None
}

fn v71_missing_result() -> CheckpointResult {
    CheckpointResult::Incomplete {
        detail: format!(
            "v7.1 三网集成权重不完整，缺少：{}；请完整解压 hearthpilot-v7.1-checkpoints.zip 至 checkpoints/v7.1/",
            V71_CHECKPOINTS.join("、")
        ),
        hint: Some("请在 HearthPilot 根目录完整解压 hearthpilot-v7.1-checkpoints.zip".to_string()),
    }
}

fn v7_expected_from_baseline(root: &Path, baseline_path: &Path) -> Option<Vec<(String, PathBuf)>> {
    let text = std::fs::read_to_string(baseline_path).ok()?;
    let clean = text.strip_prefix('\u{feff}').unwrap_or(&text);
    let val = serde_json::from_str::<serde_json::Value>(clean).ok()?;
    let checkpoints = val.get("checkpoints")?;
    let mut raw_paths = Vec::new();
    fn collect(value: &serde_json::Value, out: &mut Vec<String>) {
        match value {
            serde_json::Value::String(text) => {
                let trimmed = text.trim();
                if trimmed.to_ascii_lowercase().ends_with(".pt") {
                    out.push(trimmed.to_string());
                }
            }
            serde_json::Value::Array(items) => {
                for item in items {
                    collect(item, out);
                }
            }
            serde_json::Value::Object(map) => {
                for item in map.values() {
                    collect(item, out);
                }
            }
            _ => {}
        }
    }
    collect(checkpoints, &mut raw_paths);
    let baseline_dir = baseline_path.parent().unwrap_or(root);
    let expected = raw_paths
        .into_iter()
        .map(|rel| {
            let path = PathBuf::from(&rel);
            let resolved = if path.is_absolute() {
                path.clone()
            } else if root.join(&path).exists() {
                root.join(&path)
            } else {
                baseline_dir.join(&path)
            };
            (rel, resolved)
        })
        .collect::<Vec<_>>();
    Some(expected)
}

fn v7_incomplete_result(missing: &[String]) -> CheckpointResult {
    let missing_text = if missing.is_empty() {
        "checkpoints/v7/**/*.pt".to_string()
    } else {
        missing.join("、")
    };
    CheckpointResult::Incomplete {
        detail: format!(
            "v7 权重不完整，缺少：{missing_text}；请补齐 v7 权重文件后重试"
        ),
        hint: Some(
            "请确认 exp/v62/v7_baseline.json 映射的 .pt 权重已完整下载到 checkpoints/v7/"
                .to_string(),
        ),
    }
}

fn v7_checkpoint_result(root: &Path) -> Option<CheckpointResult> {
    let baseline_path = root.join(V7_BASELINE_PATH);
    let v7_dir = root.join("checkpoints").join("v7");
    let baseline_exists = baseline_path.is_file();
    let expected = if baseline_exists {
        v7_expected_from_baseline(root, &baseline_path).unwrap_or_default()
    } else {
        Vec::new()
    };
    if !expected.is_empty() {
        let missing: Vec<String> = expected
            .iter()
            .filter(|(_, path)| !path.is_file())
            .map(|(display, _)| display.clone())
            .collect();
        if missing.is_empty() {
            let existing: Vec<PathBuf> = expected.into_iter().map(|(_, path)| path).collect();
            return Some(CheckpointResult::Ready {
                primary: existing[0].clone(),
                detail: format!("已检测到 v7 权重（{}）", checkpoint_size_label(&existing)),
            });
        }
        // Upstream ships exp/v62/v7_baseline.json by default. If no local
        // checkpoints/v7/ directory or mapped weight exists yet, treat the
        // baseline as an unpopulated template and let legacy *.pt fallback run.
        let any_local_v7 = v7_dir.is_dir() || expected.iter().any(|(_, path)| path.exists());
        if !any_local_v7 {
            return None;
        }
        return Some(v7_incomplete_result(&missing));
    }
    if v7_dir.is_dir() {
        // Without a baseline mapping the complete v7 file set is unknown; never
        // report an arbitrary fragment as Ready.
        if baseline_exists {
            return Some(CheckpointResult::Incomplete {
                detail: "v7 权重不完整，缺少：exp/v62/v7_baseline.json 中有效的 checkpoints .pt 清单或完整 v7 权重文件；请补齐完整 V7 权重后重试".to_string(),
                hint: Some(
                    "请确认 exp/v62/v7_baseline.json 提供完整 checkpoints 映射，且对应 .pt 权重已完整下载到 checkpoints/v7/"
                        .to_string(),
                ),
            });
        }
        return Some(CheckpointResult::Incomplete {
            detail: "v7 权重不完整，缺少：exp/v62/v7_baseline.json（完整权重清单）与完整 v7 权重文件；仅检测到未知残片，无法确认完整性".to_string(),
            hint: Some(
                "请补齐 exp/v62/v7_baseline.json 与完整 V7 权重文件后再试".to_string(),
            ),
        });
    }
    None
}

fn v7_explicit_result(root: &Path) -> CheckpointResult {
    if let Some(result) = v7_checkpoint_result(root) {
        return result;
    }
    let baseline = root.join(V7_BASELINE_PATH);
    if baseline.is_file() {
        if let Some(expected) = v7_expected_from_baseline(root, &baseline) {
            let missing: Vec<String> = expected
                .iter()
                .filter(|(_, path)| !path.is_file())
                .map(|(display, _)| display.clone())
                .collect();
            if !missing.is_empty() {
                return v7_incomplete_result(&missing);
            }
        }
    }
    v7_incomplete_result(&[])
}

fn resolve_checkpoint_details(root: &Path) -> CheckpointResult {
    if let Some(cfg) = client_config(root) {
        if let Some(model_str) = cfg.get("model").and_then(|value| value.as_str()) {
            let trimmed = model_str.trim();
            if !trimmed.is_empty() {
                let candidate = PathBuf::from(trimmed);
                let cand = if candidate.is_absolute() {
                    candidate
                } else {
                    root.join("client").join(candidate)
                };
                if cand.is_file() {
                    let name = cand
                        .file_name()
                        .and_then(|name| name.to_str())
                        .unwrap_or(trimmed)
                        .to_string();
                    return CheckpointResult::Ready {
                        primary: cand,
                        detail: format!("已检测到配置指定权重：{name}"),
                    };
                }
            }
        }
        let args = config_backend_args(&cfg);
        if args.iter().any(|arg| arg == "--v71" || arg == "--v7.1") {
            return v71_checkpoint_result(root).unwrap_or_else(v71_missing_result);
        }
        if args.iter().any(|arg| arg == "--v7") {
            return v7_explicit_result(root);
        }
    }

    if let Some(result) = v71_checkpoint_result(root) {
        return result;
    }
    if let Some(result) = v7_checkpoint_result(root) {
        return result;
    }

    let ckpt_dir = root.join("checkpoints");
    if let Ok(entries) = std::fs::read_dir(&ckpt_dir) {
        let mut pts: Vec<PathBuf> = entries
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| {
                path.is_file()
                    && path
                        .extension()
                        .and_then(|ext| ext.to_str())
                        .map(|ext| ext.eq_ignore_ascii_case("pt"))
                        .unwrap_or(false)
            })
            .collect();
        pts.sort();
        if let Some(first) = pts.into_iter().next() {
            let name = first
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or("weights.pt")
                .to_string();
            return CheckpointResult::Ready {
                primary: first,
                detail: format!("已检测到旧版单文件权重：{name}"),
            };
        }
    }
    CheckpointResult::NotFound
}

#[cfg(test)]
fn resolve_checkpoint_path(root: &Path) -> Option<PathBuf> {
    resolve_checkpoint_details(root).primary()
}

fn selected_device_available(cuda_available: bool, mps_available: bool, device: &str) -> bool {
    match device.trim().to_ascii_lowercase().as_str() {
        "cuda" => cuda_available,
        "mps" => mps_available,
        _ => true,
    }
}

fn accelerator_note(cuda_available: bool, mps_available: bool, device: &str) -> &'static str {
    match device.trim().to_ascii_lowercase().as_str() {
        "cuda" => {
            if cuda_available {
                "CUDA 可用"
            } else {
                "当前未检测到 CUDA（建议切回 auto 或 cpu）"
            }
        }
        "mps" => {
            if mps_available {
                "MPS 可用"
            } else {
                "当前未检测到 MPS（建议切回 auto 或 cpu）"
            }
        }
        "cpu" => "CPU 模式",
        _ => {
            if cuda_available {
                "CUDA 可用"
            } else if mps_available {
                "MPS 可用"
            } else {
                "CPU 模式"
            }
        }
    }
}

pub fn validate_bridge_dependencies(root: &Path) -> Result<(), String> {
    if !root.is_dir() {
        return Err("HearthPilot 根目录不存在，请先完成环境体检".to_string());
    }
    let client_dir = root.join("client");
    let missing: Vec<&str> = BRIDGE_REQUIRED_MODULES
        .iter()
        .copied()
        .filter(|name| !client_dir.join(name).is_file())
        .collect();
    if missing.is_empty() {
        Ok(())
    } else {
        Err(format!(
            "HearthPilot 缺少核心依赖模块：{}",
            missing
                .iter()
                .map(|name| format!("client/{name}"))
                .collect::<Vec<_>>()
                .join("、")
        ))
    }
}

fn run_command_capture(exe: &Path, args: &[&str]) -> Result<String, String> {
    let mut cmd = Command::new(exe);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let out = cmd.output().map_err(|e| e.to_string())?;
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
    if out.status.success() {
        Ok(stdout)
    } else {
        Err(if !stderr.is_empty() { stderr } else { stdout })
    }
}

pub fn check_environment(
    root_dir: &str,
    custom_python: &str,
    device: &str,
) -> HearthPilotEnvCheck {
    let trimmed_root = root_dir.trim().trim_matches('"');
    let root_path = PathBuf::from(trimmed_root);
    let mut items = Vec::new();

    // 1. Repository root & core scripts
    let repo_ok = !trimmed_root.is_empty()
        && root_path.is_dir()
        && root_path.join("client").join("power_log_parser.py").is_file()
        && root_path.join("client").join("decision_client.py").is_file()
        && root_path.join("exp").join("autostone_advisor_bridge.py").is_file();

    items.push(HearthPilotEnvCheckItem {
        id: "repo".to_string(),
        label: "HearthPilot 项目目录".to_string(),
        ok: repo_ok,
        detail: if repo_ok {
            "已识别 client/ 与 exp/ 核心脚本".to_string()
        } else if trimmed_root.is_empty() {
            "请先填写或选择本地 HearthPilot 根目录".to_string()
        } else {
            "目录缺少 client/power_log_parser.py 或 exp/autostone_advisor_bridge.py".to_string()
        },
        hint_command: if repo_ok {
            None
        } else {
            Some("git clone https://github.com/AmazingAmbudance/HearthPilot.git".to_string())
        },
    });

    // 2. Python + PyTorch + numpy
    let resolved_py = resolve_python_executable(&root_path, custom_python);
    let mut cuda_available = false;
    let mut mps_available = false;
    let python_binary_hint = if cfg!(windows) { "python.exe" } else { "python" };
    let (py_ok, py_detail, py_hint) = match &resolved_py {
        None => (
            false,
            if custom_python.trim().is_empty() {
                format!("未找到 Python（可在高级设置中指定 venv / conda 的 {python_binary_hint}）")
            } else {
                "指定的 Python 路径不存在".to_string()
            },
            Some("python -m pip install -r requirements.txt".to_string()),
        ),
        Some(py_exe) => {
            let probe = "import json, sys; import torch, numpy; print(json.dumps({'py': sys.version.split()[0], 'torch': torch.__version__, 'cuda': bool(torch.cuda.is_available()), 'mps': bool(getattr(torch.backends, 'mps', None) and torch.backends.mps.is_available())}))";
            match run_command_capture(py_exe, &["-c", probe]) {
                Ok(out) => {
                    if let Ok(val) = serde_json::from_str::<serde_json::Value>(&out) {
                        let py_ver = val["py"].as_str().unwrap_or("?");
                        let torch_ver = val["torch"].as_str().unwrap_or("?");
                        cuda_available = val["cuda"].as_bool().unwrap_or(false);
                        mps_available = val["mps"].as_bool().unwrap_or(false);
                        let accel_note = accelerator_note(cuda_available, mps_available, device);
                        (
                            true,
                            format!("Python {py_ver} · PyTorch {torch_ver} · {accel_note}"),
                            None,
                        )
                    } else {
                        (true, "Python 与 PyTorch 可正常导入".to_string(), None)
                    }
                }
                Err(_) => (
                    false,
                    "已找到 Python，但缺少 torch 或 numpy 依赖".to_string(),
                    Some("python -m pip install -r requirements.txt".to_string()),
                ),
            }
        }
    };
    let py_ok = py_ok && selected_device_available(cuda_available, mps_available, device);
    items.push(HearthPilotEnvCheckItem {
        id: "python".to_string(),
        label: "Python 与 PyTorch 依赖".to_string(),
        ok: py_ok,
        detail: py_detail,
        hint_command: py_hint,
    });

    // 3. .NET 10 runtime / SDK
    let resolved_dotnet = resolve_dotnet_executable();
    let (dotnet_ok, dotnet_detail, dotnet_hint) = match &resolved_dotnet {
        None => (
            false,
            "未检测到 dotnet（需要 .NET 10 SDK）".to_string(),
            Some(dotnet_install_hint().to_string()),
        ),
        Some(dn) => match run_command_capture(dn, &["--version"]) {
            Ok(ver) => {
                let is_v10 = ver.starts_with("10.");
                (
                    is_v10,
                    if is_v10 {
                        format!("已检测到 .NET SDK {ver}")
                    } else {
                        format!("检测到 .NET {ver}，HearthPilot 需要 .NET 10 SDK")
                    },
                    if is_v10 {
                        None
                    } else {
                        Some(dotnet_install_hint().to_string())
                    },
                )
            }
            Err(_) => (
                false,
                "找到 dotnet 但执行 --version 失败".to_string(),
                Some(dotnet_install_hint().to_string()),
            ),
        },
    };
    items.push(HearthPilotEnvCheckItem {
        id: "dotnet".to_string(),
        label: ".NET 10 运行环境".to_string(),
        ok: dotnet_ok,
        detail: dotnet_detail,
        hint_command: dotnet_hint,
    });

    // 4. Built Experiment.dll
    let dll_path = root_path
        .join("exp")
        .join("bin")
        .join("Release")
        .join("net10.0")
        .join("Experiment.dll");
    let dll_ok = repo_ok && dll_path.is_file();
    items.push(HearthPilotEnvCheckItem {
        id: "dll".to_string(),
        label: "FasterStone 模拟器（Experiment.dll）".to_string(),
        ok: dll_ok,
        detail: if dll_ok {
            "已编译 Release/net10.0/Experiment.dll".to_string()
        } else {
            "尚未构建 Experiment.dll，请在 HearthPilot 根目录执行编译命令".to_string()
        },
        hint_command: if dll_ok {
            None
        } else {
            Some("dotnet build exp/Experiment.csproj -c Release".to_string())
        },
    });

    // 5. Model checkpoint (v7.1 three-network / v7 / legacy single .pt)
    let checkpoint = if repo_ok {
        resolve_checkpoint_details(&root_path)
    } else {
        CheckpointResult::NotFound
    };
    let resolved_ckpt = checkpoint.primary();
    let (ckpt_ok, ckpt_detail, ckpt_hint) = match checkpoint {
        CheckpointResult::Ready { detail, .. } => (true, detail, None),
        CheckpointResult::Incomplete { detail, hint } => (false, detail, hint),
        CheckpointResult::NotFound => (
            false,
            "未在 checkpoints/ 下找到可用模型权重，请从 GitHub Releases 下载 V7.1（hearthpilot-v7.1-checkpoints.zip）、V7 或旧版单文件 .pt"
                .to_string(),
            None,
        ),
    };
    items.push(HearthPilotEnvCheckItem {
        id: "checkpoint".to_string(),
        label: "模型权重文件（V7.1 / V7 / .pt）".to_string(),
        ok: ckpt_ok,
        detail: ckpt_detail,
        hint_command: ckpt_hint,
    });

    let ready = items.iter().all(|i| i.ok);
    HearthPilotEnvCheck {
        ready,
        resolved_root: if repo_ok {
            Some(root_path.to_string_lossy().to_string())
        } else {
            None
        },
        resolved_python: resolved_py.map(|p| p.to_string_lossy().to_string()),
        resolved_dotnet: resolved_dotnet.map(|p| p.to_string_lossy().to_string()),
        resolved_checkpoint: resolved_ckpt.map(|p| p.to_string_lossy().to_string()),
        cuda_available,
        mps_available,
        items,
    }
}

/// Strictly validate a HearthPilot repository URL.
///
/// Checks the exact HTTPS scheme, exact `github.com` host, and a repository
/// path boundary (`/AmazingAmbudance/HearthPilot` or a sub-path of it), so
/// lookalike repositories such as `HearthPilot-Fork` are rejected.
pub fn validate_plugin_url(raw: &str) -> Result<String, String> {
    if raw.is_empty() || raw.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("仅允许打开 HearthPilot 官方 GitHub 页面".to_string());
    }
    let trimmed = raw;
    let parsed = tauri::Url::parse(trimmed)
        .map_err(|_| "仅允许打开 HearthPilot 官方 GitHub 页面".to_string())?;
    if parsed.scheme() != "https"
        || parsed.host_str().map(|h| h.eq_ignore_ascii_case("github.com")) != Some(true)
        || parsed.port().is_some()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return Err("仅允许打开 HearthPilot 官方 GitHub 页面".to_string());
    }
    let path = parsed.path();
    let allowed = path == "/AmazingAmbudance/HearthPilot"
        || path.starts_with("/AmazingAmbudance/HearthPilot/");
    if !allowed {
        return Err("仅允许打开 HearthPilot 官方 GitHub 页面".to_string());
    }
    external_url::validate_external_url(trimmed)
}

pub fn open_plugin_url(url: &str) -> Result<(), String> {
    let validated = validate_plugin_url(url)?;
    external_url::open_external_url(&validated)
}

pub fn pick_local_path(mode: &str, initial_dir: Option<&str>) -> Result<Option<String>, String> {
    #[cfg(target_os = "macos")]
    {
        return pick_local_path_macos(mode, initial_dir);
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = (mode, initial_dir);
        return Err("当前平台不支持原生文件选择框".to_string());
    }

    #[cfg(target_os = "windows")]
    {
        let init_clean = initial_dir
            .map(|s| s.trim().trim_matches('"'))
            .filter(|s| !s.is_empty() && Path::new(s).exists())
            .unwrap_or("");
        let ps_init = init_clean.replace('\'', "''");

        let script = match mode {
            "folder" => format!(
                "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); \
                 Add-Type -AssemblyName System.Windows.Forms; \
                 $d = New-Object System.Windows.Forms.FolderBrowserDialog; \
                 $d.Description = '选择 HearthPilot 仓库根目录'; \
                 $d.UseDescriptionForTitle = $true; \
                 if ('{ps_init}' -ne '') {{ $d.SelectedPath = '{ps_init}' }}; \
                 if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {{ [Console]::Write($d.SelectedPath) }}"
            ),
            "python" => format!(
                "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); \
                 Add-Type -AssemblyName System.Windows.Forms; \
                 $d = New-Object System.Windows.Forms.OpenFileDialog; \
                 $d.Title = '选择 Python 可执行文件 (python.exe)'; \
                 $d.Filter = 'Python (python.exe)|python.exe|Executable (*.exe)|*.exe|All files (*.*)|*.*'; \
                 if ('{ps_init}' -ne '') {{ $d.InitialDirectory = '{ps_init}' }}; \
                 if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {{ [Console]::Write($d.FileName) }}"
            ),
            "log_file" => format!(
                "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); \
                 Add-Type -AssemblyName System.Windows.Forms; \
                 $d = New-Object System.Windows.Forms.OpenFileDialog; \
                 $d.Title = '选择炉石 Power.log 进行离线回放测试'; \
                 $d.Filter = 'Power.log (*.log)|*.log|All files (*.*)|*.*'; \
                 if ('{ps_init}' -ne '') {{ $d.InitialDirectory = '{ps_init}' }}; \
                 if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {{ [Console]::Write($d.FileName) }}"
            ),
            _ => return Err("不支持的路径选择模式".to_string()),
        };

        let out = Command::new("powershell.exe")
            .args(["-NoProfile", "-STA", "-Command", &script])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|e| format!("无法打开选择窗口: {e}"))?;

        if !out.status.success() {
            return Err("文件选择框未能正常完成".to_string());
        }
        let chosen = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if chosen.is_empty() {
            Ok(None)
        } else {
            Ok(Some(chosen))
        }
    }
}

/// macOS native picker via AppleScript (fixed script, shell-free).
/// The initial directory is passed as an `osascript` argv item and never
/// interpolated into script source, preventing AppleScript injection.
#[cfg(target_os = "macos")]
fn pick_local_path_macos(mode: &str, initial_dir: Option<&str>) -> Result<Option<String>, String> {
    let init_arg = initial_dir
        .map(|s| s.trim().trim_matches('"'))
        .filter(|s| !s.is_empty() && Path::new(s).exists())
        .unwrap_or("");
    let (chooser, prompt) = match mode {
        "folder" => ("choose folder", "选择 HearthPilot 仓库根目录"),
        "python" => ("choose file", "选择 Python 可执行文件"),
        "log_file" => ("choose file", "选择炉石 Power.log 进行离线回放测试"),
        _ => return Err("不支持的路径选择模式".to_string()),
    };
    let script = format!(
        "on run argv\nset startPath to item 1 of argv\nif startPath is not \"\" then\nset picked to {chooser} with prompt \"{prompt}\" default location (POSIX file startPath)\nelse\nset picked to {chooser} with prompt \"{prompt}\"\nend if\nreturn POSIX path of picked\nend run"
    );
    let output = std::process::Command::new("/usr/bin/osascript")
        .arg("-e")
        .arg(&script)
        .arg(init_arg)
        .output()
        .map_err(|e| format!("无法打开 macOS 选择窗口: {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        if stderr.contains("-128") || stderr.to_ascii_lowercase().contains("user canceled") {
            return Ok(None);
        }
        return Err(format!("文件选择框未能正常完成: {}", stderr.trim()));
    }
    let chosen = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if chosen.is_empty() {
        Ok(None)
    } else {
        Ok(Some(chosen))
    }
}

fn ensure_bridge_script(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = crate::app_data_root(app).join("plugins");
    std::fs::create_dir_all(&dir).map_err(|e| format!("无法创建插件脚本目录: {e}"))?;
    let script_path = dir.join("hearthpilot_bridge.py");
    let needs_write = match std::fs::read_to_string(&script_path) {
        Ok(existing) => existing != BRIDGE_SCRIPT_SOURCE,
        Err(_) => true,
    };
    if needs_write {
        std::fs::write(&script_path, BRIDGE_SCRIPT_SOURCE)
            .map_err(|e| format!("无法写入桥接脚本: {e}"))?;
    }
    Ok(script_path)
}

fn terminate_child_process(child: &mut Child) {
    let _ = child.kill();
    let _ = child.wait();
}

#[cfg(target_os = "windows")]
fn cleanup_child_on_job_failure<F>(
    child: &mut Child,
    attach: F,
) -> Result<win_job::JobGuard, String>
where
    F: FnOnce(&Child) -> Result<win_job::JobGuard, String>,
{
    match attach(child) {
        Ok(guard) => Ok(guard),
        Err(err) => {
            terminate_child_process(child);
            Err(format!("无法为 HearthPilot 桥接进程绑定 Win32 Job Object: {err}"))
        }
    }
}

impl HearthPilotManager {
    pub fn snapshot(&self) -> HearthPilotState {
        self.state.lock().unwrap().clone()
    }

    pub fn touch_manual_keepalive(&mut self, duration: Duration) {
        self.manual_keepalive_until = Some(Instant::now() + duration);
    }

    fn is_manual_keepalive_active(&mut self) -> bool {
        if let Some(until) = self.manual_keepalive_until {
            if Instant::now() < until {
                return true;
            }
            self.manual_keepalive_until = None;
        }
        false
    }

    /// Explicit manual retry/reset entry point: clears backoff delay and the
    /// consecutive failure counter so the next lifecycle tick may spawn again.
    pub fn reset_retry_state(&mut self) {
        self.backoff.reset();
    }

    /// Reset crash backoff/circuit when the user edits plugin path/device or
    /// toggles the plugin, so fixing a misconfigured path retries immediately.
    fn reset_backoff_if_plugin_config_changed(&mut self, settings: &AppSettings) -> bool {
        let key = (
            settings.hearthpilot_enabled,
            settings.hearthpilot_root.trim().to_string(),
            settings.hearthpilot_python_path.trim().to_string(),
            settings.hearthpilot_device.trim().to_lowercase(),
        );
        if self.last_plugin_config.as_ref() == Some(&key) {
            return false;
        }
        let had_failures = self.backoff.consecutive_failures > 0 || self.backoff.is_circuit_open();
        self.last_plugin_config = Some(key);
        if had_failures {
            self.backoff.reset();
        }
        true
    }

    pub fn paused_reason(&self) -> Option<String> {
        if let Some(reason) = self.state.lock().unwrap().paused_reason.clone() {
            return Some(reason);
        }
        self.last_paused.as_ref().and_then(|(paused, reason)| {
            if *paused {
                Some(
                    reason
                        .clone()
                        .unwrap_or_else(|| "当前模式已暂停".to_string()),
                )
            } else {
                None
            }
        })
    }

    pub fn is_paused(&self) -> bool {
        self.paused_reason().is_some()
    }

    fn record_bridge_failure(&mut self, now: Instant, cause: &str) -> BackoffOutcome {
        let outcome = self.backoff.record_failure(now);
        let (footer, last_error) = match &outcome {
            BackoffOutcome::RetryAfter { delay, failures } => {
                let secs = ((delay.as_millis() + 999) / 1000).max(1);
                (
                    format!(
                        "桥接进程异常（{cause}），{secs} 秒后自动重试（第 {failures}/{HEARTHPILOT_MAX_CONSECUTIVE_FAILURES} 次）"
                    ),
                    format!("{cause}（连续失败 {failures} 次）"),
                )
            }
            BackoffOutcome::CircuitOpen { failures } => (
                format!(
                    "HearthPilot 桥接进程连续失败 {failures} 次，已暂停自动重启，请点击「重启引擎」手动重试"
                ),
                format!("自动重启已熔断：{cause}（连续失败 {failures} 次）"),
            ),
        };
        {
            let mut st = self.state.lock().unwrap();
            st.running = false;
            st.model_ready = false;
            st.phase = "error".to_string();
            st.dot_color = "rose".to_string();
            st.last_error = Some(last_error);
            st.footer = footer;
            st.updated_at = now_ms();
        }
        outcome
    }

    pub fn stop(&mut self, app: Option<&AppHandle>) {
        self.manual_keepalive_until = None;
        self.last_synced_deck = None;
        self.last_paused = None;
        self.backoff.reset();
        if let Some(mut running) = self.running.take() {
            app_log::info("hearthpilot", "Stopping HearthPilot bridge process");
            if let Ok(mut guard) = running.stdin.lock() {
                if let Some(mut stdin) = guard.take() {
                    let _ = writeln!(stdin, r#"{{"cmd":"shutdown"}}"#);
                    let _ = stdin.flush();
                }
            }
            let _ = running.child.kill();
            let _ = running.child.wait();
            // Explicitly drop the process/job handles after reaping.
            drop(running);
        }

        let next = HearthPilotState::default();
        *self.state.lock().unwrap() = next.clone();
        if let Some(app) = app {
            let _ = app.emit("hearthpilot-state-updated", &next);
        }
    }

    pub fn sync_lifecycle(
        &mut self,
        app: &AppHandle,
        settings: &AppSettings,
        hs_running: bool,
        in_game: bool,
        is_standard_match: bool,
        active_deck: Option<ActiveDeckPayload>,
    ) {
        let now = Instant::now();
        let _ = self.reset_backoff_if_plugin_config_changed(settings);

        // A bridge that stayed healthy long enough clears old crash counters.
        if let Some(running) = self.running.as_ref() {
            if self.backoff.consecutive_failures > 0
                && running.started_at.elapsed() >= HEARTHPILOT_HEALTHY_RESET_AFTER
            {
                self.backoff.reset();
            }
        }

        // Reap unexpectedly exited child process
        let exited_status = match self.running.as_mut() {
            Some(running) => match running.child.try_wait() {
                Ok(Some(status)) => Some(status),
                _ => None,
            },
            None => None,
        };
        if let Some(status) = exited_status {
            // Dropping the RunningBridge releases the job handle and kills stragglers.
            self.running = None;
            self.last_synced_deck = None;
            self.last_paused = None;
            let cause = match status.code() {
                Some(code) => format!("退出码 {code}"),
                None => "进程被终止".to_string(),
            };
            let outcome = self.record_bridge_failure(now, &cause);
            match outcome {
                BackoffOutcome::RetryAfter { failures, .. } => app_log::warn(
                    "hearthpilot",
                    format!(
                        "bridge exited unexpectedly: exit_code={:?}, consecutive_failures={failures}",
                        status.code()
                    ),
                ),
                BackoffOutcome::CircuitOpen { failures } => app_log::warn(
                    "hearthpilot",
                    format!(
                        "bridge exit circuit open: exit_code={:?}, consecutive_failures={failures}",
                        status.code()
                    ),
                ),
            }
            let snap = self.snapshot();
            let _ = app.emit("hearthpilot-state-updated", &snap);
        }

        let enabled = settings.hearthpilot_enabled;
        let root_trimmed = settings.hearthpilot_root.trim().trim_matches('"').to_string();
        let manual_active = self.is_manual_keepalive_active();
        let should_run = !root_trimmed.is_empty() && ((enabled && hs_running) || manual_active);

        if !should_run {
            if self.running.is_some() {
                self.stop(Some(app));
            } else {
                // Keep idle footer informative when enabled & waiting for game
                let expected_footer = if !enabled {
                    "未启用"
                } else if root_trimmed.is_empty() {
                    "请先填写 HearthPilot 根目录"
                } else {
                    "已就绪待机（启动《炉石传说》后自动预热引擎）"
                };
                let mut changed = false;
                let snap = {
                    let mut st = self.state.lock().unwrap();
                    if st.phase == "stopped" && st.footer != expected_footer {
                        st.footer = expected_footer.to_string();
                        st.updated_at = now_ms();
                        changed = true;
                    }
                    st.clone()
                };
                if changed {
                    let _ = app.emit("hearthpilot-state-updated", &snap);
                }
            }
            return;
        }

        let logs_root = crate::log_watcher::find_latest_session_dir()
            .0
            .to_string_lossy()
            .to_string();
        let target_sig = LaunchSignature {
            root: root_trimmed.clone(),
            python_path: settings.hearthpilot_python_path.trim().to_string(),
            device: settings.hearthpilot_device.trim().to_lowercase(),
            logs_root: logs_root.clone(),
        };

        let need_spawn = match &self.running {
            Some(r) => r.signature != target_sig,
            None => true,
        };

        if need_spawn {
            if self.running.is_some() {
                self.stop(None);
            }
            let now = Instant::now();
            if !self.backoff.can_retry_at(now) {
                // Either waiting for the exponential backoff window or the
                // circuit breaker is open awaiting an explicit manual retry.
                return;
            }
            if let Err(err) = self.spawn_bridge(app, target_sig, active_deck.clone()) {
                app_log::warn("hearthpilot", format!("bridge spawn preflight failed: {err}"));
                let _outcome = self.record_bridge_failure(now, &err);
                let snap = self.snapshot();
                let _ = app.emit("hearthpilot-state-updated", &snap);
                return;
            }
            self.last_synced_deck = Some(active_deck.clone());
            self.last_paused = None;
        }

        // Sync active deck when changed
        if self.last_synced_deck.as_ref() != Some(&active_deck) {
            let cmd = serde_json::json!({
                "cmd": "sync_active_deck",
                "deck": active_deck,
            });
            if self.send_json(&cmd).is_ok() {
                self.last_synced_deck = Some(active_deck);
            }
        }

        // Sync non-Standard format pause state
        let paused = in_game && !is_standard_match;
        let reason = if paused {
            Some("仅支持标准模式，当前非标准对局已暂停".to_string())
        } else {
            None
        };
        let target_pause = (paused, reason.clone());
        if self.last_paused.as_ref() != Some(&target_pause) {
            let cmd = serde_json::json!({
                "cmd": "set_paused",
                "paused": paused,
                "reason": reason,
            });
            if self.send_json(&cmd).is_ok() {
                self.last_paused = Some(target_pause);
            }
        }
    }

    fn spawn_bridge(
        &mut self,
        app: &AppHandle,
        sig: LaunchSignature,
        initial_deck: Option<ActiveDeckPayload>,
    ) -> Result<(), String> {
        let root_path = PathBuf::from(&sig.root);
        validate_bridge_dependencies(&root_path)?;
        let python_exe = resolve_python_executable(&root_path, &sig.python_path)
            .ok_or_else(|| "未找到 Python 可执行文件，请在高级设置中指定路径".to_string())?;
        let script_path = ensure_bridge_script(app)?;

        let mut cmd = Command::new(&python_exe);
        cmd.arg("-u")
            .arg(&script_path)
            .arg("--hp-root")
            .arg(&root_path)
            .arg("--logs-root")
            .arg(&sig.logs_root)
            .arg("--device")
            .arg(if sig.device.is_empty() {
                "auto"
            } else {
                &sig.device
            })
            .env("PYTHONIOENCODING", "utf-8")
            .env("PYTHONUTF8", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        if let Some(dotnet_exe) = resolve_dotnet_executable() {
            if let Some(dotnet_dir) = dotnet_exe.parent() {
                cmd.env("DOTNET_ROOT", dotnet_dir);
            }
        }

        if let Some(deck) = initial_deck {
            if let Ok(json) = serde_json::to_string(&deck) {
                cmd.arg("--active-deck-json").arg(json);
            }
        }

        #[cfg(target_os = "windows")]
        cmd.creation_flags(CREATE_NO_WINDOW);

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("无法启动 HearthPilot 桥接进程: {e}"))?;

        #[cfg(target_os = "windows")]
        let job = cleanup_child_on_job_failure(&mut child, win_job::JobGuard::attach)?;

        let stdin = match child.stdin.take() {
            Some(stdin) => stdin,
            None => {
                terminate_child_process(&mut child);
                return Err("无法打开桥接进程标准输入".to_string());
            }
        };
        let stdout = match child.stdout.take() {
            Some(stdout) => stdout,
            None => {
                terminate_child_process(&mut child);
                return Err("无法打开桥接进程标准输出".to_string());
            }
        };
        let stderr = child.stderr.take();
        let started_at = Instant::now();

        self.generation = self.generation.wrapping_add(1);
        let gen = self.generation;
        app_log::info(
            "hearthpilot",
            format!("Started HearthPilot bridge (gen={gen}, device={})", sig.device),
        );

        let booting_state = {
            let mut st = self.state.lock().unwrap();
            *st = HearthPilotState {
                running: true,
                model_ready: false,
                phase: "booting".to_string(),
                dot_color: "amber".to_string(),
                footer: "正在启动 HearthPilot 引擎…".to_string(),
                updated_at: now_ms(),
                ..HearthPilotState::default()
            };
            st.clone()
        };
        let _ = app.emit("hearthpilot-state-updated", &booting_state);

        let state_arc = Arc::clone(&self.state);
        let app_clone = app.clone();
        std::thread::Builder::new()
            .name(format!("hearthpilot-stdout-{gen}"))
            .spawn(move || {
                let reader = BufReader::new(stdout);
                for line in reader.lines().map_while(Result::ok) {
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) else {
                        continue;
                    };
                    if val.get("event").and_then(|v| v.as_str()) == Some("state") {
                        if let Some(st_val) = val.get("state") {
                            if let Ok(parsed) =
                                serde_json::from_value::<HearthPilotState>(st_val.clone())
                            {
                                *state_arc.lock().unwrap() = parsed.clone();
                                let _ = app_clone.emit("hearthpilot-state-updated", &parsed);
                            }
                        }
                    }
                }
            })
            .ok();

        if let Some(stderr) = stderr {
            std::thread::Builder::new()
                .name(format!("hearthpilot-stderr-{gen}"))
                .spawn(move || {
                    let reader = BufReader::new(stderr);
                    let mut summary = BridgeStderrSummary::default();
                    for line in reader.lines().map_while(Result::ok) {
                        summary.observe(&line);
                    }
                    if summary.total_lines > 0 {
                        app_log::warn("hearthpilot", summary.format_summary());
                    }
                })
                .ok();
        }

        self.running = Some(RunningBridge {
            signature: sig,
            child,
            stdin: Arc::new(Mutex::new(Some(stdin))),
            started_at,
            #[cfg(target_os = "windows")]
            _job: job,
        });
        Ok(())
    }

    pub fn send_json(&self, value: &serde_json::Value) -> Result<(), String> {
        let Some(running) = &self.running else {
            return Err("HearthPilot 引擎尚未启动".to_string());
        };
        let line = serde_json::to_string(value).map_err(|e| e.to_string())?;
        let mut guard = running.stdin.lock().unwrap();
        let Some(stdin) = guard.as_mut() else {
            return Err("HearthPilot 通信管道已关闭".to_string());
        };
        writeln!(stdin, "{line}").map_err(|e| format!("写入桥接命令失败: {e}"))?;
        stdin.flush().map_err(|e| format!("刷新桥接命令失败: {e}"))?;
        Ok(())
    }

    pub fn is_running(&self) -> bool {
        self.running.is_some()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn open_plugin_url_rejects_untrusted_origins() {
        assert!(open_plugin_url("https://evil.example.com/HearthPilot").is_err());
        assert!(open_plugin_url("https://github.com/AmazingAmbudance/HearthPilot && calc").is_err());
        assert!(open_plugin_url("file:///C:/Windows/notepad.exe").is_err());
    }

    #[test]
    fn validate_plugin_url_enforces_exact_host_and_path_boundary() {
        for ok in [
            "https://github.com/AmazingAmbudance/HearthPilot",
            "https://github.com/AmazingAmbudance/HearthPilot/releases",
            "https://github.com/AmazingAmbudance/HearthPilot?tab=readme",
        ] {
            assert!(validate_plugin_url(ok).is_ok(), "must allow {ok}");
        }
        for bad in [
            "https://github.com/AmazingAmbudance/HearthPilot-Fork",
            "https://github.com/AmazingAmbudance/HearthPilotFork/releases",
            "https://github.com/AmazingAmbudance/HearthPilot.evil",
            "http://github.com/AmazingAmbudance/HearthPilot",
            "https://evil.example.com/AmazingAmbudance/HearthPilot",
            "https://github.com/AmazingAmbudance/Other/releases",
            "https://github.com/AmazingAmbudance/HearthPilot/../../evil",
            "https://github.com:444/AmazingAmbudance/HearthPilot",
            "https://github.com/AmazingAmbudance/HearthPilot && calc",
        ] {
            assert!(validate_plugin_url(bad).is_err(), "must reject {bad}");
        }
    }

    #[test]
    fn validate_bridge_dependencies_requires_all_core_modules() {
        let tmp = std::env::temp_dir().join(format!("hearthlens-hp-deps-{}", now_ms()));
        let _ = std::fs::create_dir_all(tmp.join("client"));
        let _ = std::fs::write(tmp.join("client/power_log_parser.py"), "");

        let missing = validate_bridge_dependencies(&tmp).unwrap_err();
        assert!(missing.contains("decision_client.py"), "got: {missing}");

        for name in BRIDGE_REQUIRED_MODULES {
            let _ = std::fs::write(tmp.join("client").join(name), "");
        }
        assert!(validate_bridge_dependencies(&tmp).is_ok());
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn bridge_retry_backoff_grows_and_caps() {
        assert_eq!(bridge_retry_delay(1), Duration::from_secs(1));
        assert_eq!(bridge_retry_delay(2), Duration::from_secs(2));
        assert_eq!(bridge_retry_delay(3), Duration::from_secs(4));
        assert_eq!(bridge_retry_delay(4), Duration::from_secs(8));
        assert_eq!(bridge_retry_delay(5), Duration::from_secs(16));
        assert_eq!(bridge_retry_delay(6), Duration::from_secs(30));
        assert_eq!(bridge_retry_delay(64), Duration::from_secs(30));
    }

    #[test]
    fn circuit_breaker_opens_after_limit_and_manual_retry_resets() {
        let mut mgr = HearthPilotManager::default();
        let now = Instant::now();
        for attempt in 1..HEARTHPILOT_MAX_CONSECUTIVE_FAILURES {
            let outcome = mgr.record_bridge_failure(now, "退出码 1");
            assert_eq!(
                outcome,
                BackoffOutcome::RetryAfter {
                    delay: bridge_retry_delay(attempt),
                    failures: attempt,
                }
            );
            assert!(!mgr.backoff.is_circuit_open());
            assert!(!mgr.backoff.can_retry_at(now));
            assert!(mgr.backoff.can_retry_at(now + bridge_retry_delay(attempt)));
        }
        let outcome = mgr.record_bridge_failure(now, "退出码 1");
        assert_eq!(
            outcome,
            BackoffOutcome::CircuitOpen {
                failures: HEARTHPILOT_MAX_CONSECUTIVE_FAILURES,
            }
        );
        assert!(mgr.backoff.is_circuit_open());
        assert!(!mgr.backoff.can_retry_at(now + Duration::from_secs(3600)));
        let snap = mgr.snapshot();
        assert_eq!(snap.phase, "error");
        assert!(snap.footer.contains("暂停自动重启"));
        assert!(snap.last_error.as_deref().unwrap_or("").contains("熔断"));

        mgr.reset_retry_state();
        assert!(!mgr.backoff.is_circuit_open());
        assert_eq!(mgr.backoff.consecutive_failures, 0);
        assert!(mgr.backoff.can_retry_at(now));
    }

    #[test]
    fn paused_reason_is_exposed_for_manual_action_gate() {
        let mgr = HearthPilotManager::default();
        assert!(!mgr.is_paused());
        mgr.state.lock().unwrap().paused_reason =
            Some("仅支持标准模式，当前非标准对局已暂停".to_string());
        assert!(mgr.is_paused());
        assert!(mgr
            .paused_reason()
            .unwrap()
            .contains("仅支持标准模式"));
    }

    #[test]
    fn plugin_config_change_resets_circuit_breaker_and_backoff() {
        let mut mgr = HearthPilotManager::default();
        let mut settings = AppSettings::default();
        settings.hearthpilot_enabled = true;
        settings.hearthpilot_root = "C:/old/HearthPilot".to_string();
        assert!(mgr.reset_backoff_if_plugin_config_changed(&settings));

        let now = Instant::now();
        for _ in 0..HEARTHPILOT_MAX_CONSECUTIVE_FAILURES {
            mgr.record_bridge_failure(now, "退出码 1");
        }
        assert!(mgr.backoff.is_circuit_open());
        assert!(!mgr.reset_backoff_if_plugin_config_changed(&settings));
        assert!(mgr.backoff.is_circuit_open());

        settings.hearthpilot_root = "C:/fixed/HearthPilot".to_string();
        assert!(mgr.reset_backoff_if_plugin_config_changed(&settings));
        assert!(!mgr.backoff.is_circuit_open());
        assert_eq!(mgr.backoff.consecutive_failures, 0);
        assert!(mgr.backoff.can_retry_at(now));
    }

    #[test]
    fn stderr_summary_drops_sensitive_raw_text() {
        let mut summary = BridgeStderrSummary::default();
        summary.observe("PlayerName=SampleNick email=someone@example.invalid");
        summary.observe("ModuleNotFoundError: No module named 'decision_client'");
        summary.observe("Traceback (most recent call last):");
        summary.observe("RuntimeError: boom");
        let line = summary.format_summary();
        assert!(!line.contains("SampleNick"));
        assert!(!line.contains("someone@example.invalid"));
        assert!(!line.contains("decision_client"));
        assert!(line.contains("lines=4"));
        assert!(line.contains("import_error=1"));
        assert!(line.contains("traceback=1"));
        assert!(line.contains("error=1"));
        assert!(line.contains("other=1"));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn job_attach_failure_terminates_and_reaps_spawned_child() {
        let mut child = Command::new("cmd")
            .args(["/C", "ping", "-n", "30", "127.0.0.1"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .expect("spawn helper child");
        let result = cleanup_child_on_job_failure(&mut child, |_| Err("模拟绑定失败".to_string()));
        let err = result.err().expect("job failure must surface as error");
        assert!(err.contains("Job Object"));
        assert!(
            child.try_wait().expect("wait status").is_some(),
            "child must be terminated and reaped when job binding fails"
        );
    }

    fn temp_checkpoint_root(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "hearthlens-hp-ckpt-{tag}-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_test_file(root: &Path, rel: &str, bytes: usize) {
        let path = root.join(rel);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(path, vec![0u8; bytes]).unwrap();
    }

    fn prepare_repo(root: &Path) {
        write_test_file(root, "client/power_log_parser.py", 1);
        write_test_file(root, "client/decision_client.py", 1);
        write_test_file(root, "exp/autostone_advisor_bridge.py", 1);
    }

    #[test]
    fn checkpoint_detection_prefers_complete_v71_three_network_weights() {
        let root = temp_checkpoint_root("v71-ok");
        prepare_repo(&root);
        for rel in V71_CHECKPOINTS {
            write_test_file(&root, rel, 100_000);
        }
        let result = resolve_checkpoint_details(&root);
        match &result {
            CheckpointResult::Ready { primary, detail } => {
                assert_eq!(primary, &root.join(V71_CHECKPOINTS[0]));
                assert!(detail.contains("已检测到 v7.1 三网集成权重"));
                assert!(detail.contains('M'));
            }
            other => panic!("expected v7.1 ready, got {other:?}"),
        }
        assert_eq!(
            resolve_checkpoint_path(&root),
            Some(root.join(V71_CHECKPOINTS[0]))
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn checkpoint_detection_reports_missing_v71_files_in_detail() {
        let root = temp_checkpoint_root("v71-missing");
        prepare_repo(&root);
        write_test_file(&root, V71_CHECKPOINTS[0], 10_000);
        let result = resolve_checkpoint_details(&root);
        match &result {
            CheckpointResult::Incomplete { detail, hint } => {
                assert!(detail.contains(V71_CHECKPOINTS[1]), "missing path 1: {detail}");
                assert!(detail.contains(V71_CHECKPOINTS[2]), "missing path 2: {detail}");
                assert!(detail.contains("hearthpilot-v7.1-checkpoints.zip"));
                assert!(!detail.contains(V71_CHECKPOINTS[0]));
                assert!(hint.as_deref().unwrap_or("").contains("hearthpilot-v7.1-checkpoints.zip"));
            }
            other => panic!("expected v7.1 incomplete, got {other:?}"),
        }
        let check = check_environment(
            &root.to_string_lossy(),
            &root.join("missing-python").to_string_lossy(),
            "auto",
        );
        let item = check
            .items
            .iter()
            .find(|item| item.id == "checkpoint")
            .unwrap();
        assert!(!item.ok);
        assert!(item.detail.contains(V71_CHECKPOINTS[1]));
        assert!(item.detail.contains("hearthpilot-v7.1-checkpoints.zip"));
        let serialized = serde_json::to_value(&check).unwrap();
        assert!(serialized.get("mpsAvailable").is_some());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn checkpoint_detection_v7_baseline_complete_and_missing() {
        let root = temp_checkpoint_root("v7");
        prepare_repo(&root);
        std::fs::create_dir_all(root.join("exp/v62")).unwrap();
        std::fs::write(
            root.join(V7_BASELINE_PATH),
            r#"{"checkpoints":{"policy":"checkpoints/v7/policy.pt","value":"checkpoints/v7/value.pt"}}"#,
        )
        .unwrap();
        write_test_file(&root, "checkpoints/v7/policy.pt", 2048);
        let missing = resolve_checkpoint_details(&root);
        match &missing {
            CheckpointResult::Incomplete { detail, .. } => {
                assert!(detail.contains("checkpoints/v7/value.pt"), "{detail}");
                assert!(detail.contains("v7 权重不完整"));
            }
            other => panic!("expected incomplete v7, got {other:?}"),
        }
        write_test_file(&root, "checkpoints/v7/value.pt", 2048);
        let ready = resolve_checkpoint_details(&root);
        match &ready {
            CheckpointResult::Ready { detail, .. } => {
                assert!(detail.contains("已检测到 v7 权重"), "{detail}");
            }
            other => panic!("expected ready v7, got {other:?}"),
        }
        let _ = std::fs::remove_dir_all(&root);

        // Without a baseline mapping a lone fragment must never be reported Ready.
        let dir_only = temp_checkpoint_root("v7-dir");
        write_test_file(&dir_only, "checkpoints/v7/model.pt", 1024);
        let orphan = resolve_checkpoint_details(&dir_only);
        match &orphan {
            CheckpointResult::Incomplete { detail, .. } => {
                assert!(detail.contains("v7_baseline.json"), "{detail}");
                assert!(detail.contains("不完整"), "{detail}");
            }
            other => panic!("expected incomplete orphan v7, got {other:?}"),
        }
        assert_eq!(resolve_checkpoint_path(&dir_only), None);
        let _ = std::fs::remove_dir_all(&dir_only);
    }

    #[test]
    fn checkpoint_detection_falls_back_to_legacy_single_pt() {
        let root = temp_checkpoint_root("legacy");
        prepare_repo(&root);
        write_test_file(&root, "checkpoints/old-r12a.pt", 4096);
        let result = resolve_checkpoint_details(&root);
        match &result {
            CheckpointResult::Ready { primary, detail } => {
                assert!(primary.ends_with("old-r12a.pt"));
                assert_eq!(detail, "已检测到旧版单文件权重：old-r12a.pt");
            }
            other => panic!("expected legacy ready, got {other:?}"),
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn checkpoint_detection_ignores_config_example_and_prefers_v71() {
        let root = temp_checkpoint_root("example-v71");
        prepare_repo(&root);
        write_test_file(&root, "client/old-default.pt", 2048);
        std::fs::write(
            root.join("client/config.example.json"),
            r#"{"model":"old-default.pt"}"#,
        )
        .unwrap();
        write_test_file(&root, "checkpoints/legacy.pt", 1024);
        for rel in V71_CHECKPOINTS {
            write_test_file(&root, rel, 4096);
        }
        let result = resolve_checkpoint_details(&root);
        match &result {
            CheckpointResult::Ready { primary, detail } => {
                assert!(detail.contains("已检测到 v7.1 三网集成权重"), "{detail}");
                assert_eq!(primary, &root.join(V71_CHECKPOINTS[0]));
                assert!(!detail.contains("旧版单文件"));
            }
            other => panic!("config.example.json must not mask v7.1, got {other:?}"),
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn checkpoint_detection_baseline_only_falls_back_to_legacy_pt() {
        let root = temp_checkpoint_root("baseline-template");
        prepare_repo(&root);
        write_test_file(&root, "checkpoints/legacy.pt", 2048);
        std::fs::create_dir_all(root.join("exp/v62")).unwrap();
        std::fs::write(
            root.join(V7_BASELINE_PATH),
            r#"{"checkpoints":{"policy":"checkpoints/v7/policy.pt","value":"checkpoints/v7/value.pt"}}"#,
        )
        .unwrap();
        let result = resolve_checkpoint_details(&root);
        match &result {
            CheckpointResult::Ready { primary, detail } => {
                assert!(primary.ends_with("legacy.pt"));
                assert_eq!(detail, "已检测到旧版单文件权重：legacy.pt");
            }
            other => panic!("upstream baseline template alone must fall back to legacy .pt, got {other:?}"),
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn checkpoint_detection_orphan_v7_fragment_without_baseline_never_ready() {
        let root = temp_checkpoint_root("orphan-fragment");
        prepare_repo(&root);
        write_test_file(&root, "checkpoints/v7/base/best.pt", 2048);
        let result = resolve_checkpoint_details(&root);
        match &result {
            CheckpointResult::Incomplete { detail, .. } => {
                assert!(detail.contains("v7_baseline.json"), "{detail}");
                assert!(detail.contains("不完整"), "{detail}");
            }
            other => panic!("orphan fragment must be incomplete, got {other:?}"),
        }
        assert_eq!(resolve_checkpoint_path(&root), None);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn checkpoint_detection_prefers_explicit_config_model_or_backend_flag() {
        let root = temp_checkpoint_root("config-priority");
        prepare_repo(&root);
        for rel in V71_CHECKPOINTS {
            write_test_file(&root, rel, 2048);
        }
        write_test_file(&root, "client/my-custom.pt", 4096);
        std::fs::write(
            root.join("client/config.json"),
            r#"{"model":"my-custom.pt"}"#,
        )
        .unwrap();
        let configured = resolve_checkpoint_details(&root);
        match &configured {
            CheckpointResult::Ready { primary, detail } => {
                assert!(primary.ends_with("my-custom.pt"));
                assert!(detail.contains("配置指定权重：my-custom.pt"));
            }
            other => panic!("expected configured model, got {other:?}"),
        }

        // Explicit backend flag chooses that mode even if legacy weights exist.
        let flagged = temp_checkpoint_root("config-flag");
        prepare_repo(&flagged);
        write_test_file(&flagged, "checkpoints/legacy.pt", 1024);
        std::fs::write(
            flagged.join("client/config.json"),
            r#"{"backend_command":["python","autostone_advisor_bridge.py","--v71"]}"#,
        )
        .unwrap();
        let incomplete = resolve_checkpoint_details(&flagged);
        match &incomplete {
            CheckpointResult::Incomplete { detail, .. } => {
                assert!(detail.contains("v7.1 三网集成权重不完整"), "{detail}");
                assert!(detail.contains(V71_CHECKPOINTS[0]));
            }
            other => panic!("expected explicit v71 to validate v71 files, got {other:?}"),
        }
        // Switching the explicit flag to --v7 validates v7 instead.
        std::fs::write(
            flagged.join("client/config.json"),
            r#"{"backend_command":["python","autostone_advisor_bridge.py","--v7"]}"#,
        )
        .unwrap();
        let v7_missing = resolve_checkpoint_details(&flagged);
        match &v7_missing {
            CheckpointResult::Incomplete { detail, .. } => {
                assert!(detail.contains("v7 权重不完整"), "{detail}");
            }
            other => panic!("expected explicit v7 to validate v7 files, got {other:?}"),
        }
        // Explicit --v7 with a baseline mapping reports the exact missing files.
        std::fs::create_dir_all(flagged.join("exp/v62")).unwrap();
        std::fs::write(
            flagged.join(V7_BASELINE_PATH),
            r#"{"checkpoints":{"policy":"checkpoints/v7/policy.pt"}}"#,
        )
        .unwrap();
        let v7_precise = resolve_checkpoint_details(&flagged);
        match &v7_precise {
            CheckpointResult::Incomplete { detail, .. } => {
                assert!(detail.contains("checkpoints/v7/policy.pt"), "{detail}");
            }
            other => panic!("expected precise explicit v7 missing list, got {other:?}"),
        }
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&flagged);
    }

    #[test]
    fn accelerator_note_handles_cuda_mps_and_device_choices() {
        assert_eq!(accelerator_note(true, false, "auto"), "CUDA 可用");
        assert_eq!(accelerator_note(false, true, "auto"), "MPS 可用");
        assert_eq!(accelerator_note(false, false, "auto"), "CPU 模式");
        assert_eq!(accelerator_note(true, false, "cpu"), "CPU 模式");
        assert_eq!(accelerator_note(false, true, "mps"), "MPS 可用");
        assert!(accelerator_note(false, false, "mps").contains("未检测到 MPS"));
        assert!(accelerator_note(false, false, "mps").contains("auto"));
        assert!(accelerator_note(false, false, "mps").contains("cpu"));
        assert!(accelerator_note(false, false, "cuda").contains("未检测到 CUDA"));
        assert_eq!(accelerator_note(true, false, "cuda"), "CUDA 可用");
        assert!(selected_device_available(true, false, "auto"));
        assert!(selected_device_available(false, false, "cpu"));
        assert!(!selected_device_available(false, false, "mps"));
        assert!(selected_device_available(false, true, "mps"));
        assert!(!selected_device_available(false, false, "cuda"));
        assert!(selected_device_available(true, false, "cuda"));
    }

    #[test]
    fn macos_dotnet_fallback_candidates_and_install_hint() {
        assert_eq!(
            DOTNET_MACOS_CANDIDATES,
            &[
                "/usr/local/share/dotnet/dotnet",
                "/opt/homebrew/bin/dotnet",
                "/opt/homebrew/opt/dotnet/libexec/dotnet",
            ]
        );
        assert_eq!(
            dotnet_install_hint_for_os("macos"),
            "brew install --cask dotnet-sdk"
        );
        assert_eq!(
            dotnet_install_hint_for_os("windows"),
            "winget install Microsoft.DotNet.SDK.10"
        );
    }

    #[test]
    fn check_environment_reports_missing_files_cleanly() {
        let tmp = std::env::temp_dir().join(format!("hearthlens-hp-test-{}", now_ms()));
        let _ = std::fs::create_dir_all(tmp.join("client"));
        let _ = std::fs::create_dir_all(tmp.join("exp"));
        let _ = std::fs::write(tmp.join("client/power_log_parser.py"), "");
        let _ = std::fs::write(tmp.join("client/decision_client.py"), "");
        let _ = std::fs::write(tmp.join("exp/autostone_advisor_bridge.py"), "");

        let check = check_environment(&tmp.to_string_lossy(), "", "auto");
        assert!(!check.ready);
        assert!(check.items.iter().any(|i| i.id == "repo" && i.ok));
        assert!(check.items.iter().any(|i| i.id == "dll" && !i.ok));
        assert!(check.items.iter().any(|i| i.id == "checkpoint" && !i.ok));

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn hearthpilot_state_default_serializes_with_camel_case() {
        let st = HearthPilotState::default();
        let val = serde_json::to_value(&st).unwrap();
        assert_eq!(val["modelReady"], false);
        assert_eq!(val["dotColor"], "amber");
        assert_eq!(val["responseKind"], "none");
        assert_eq!(val["winrate"]["tone"], "muted");
    }
}
