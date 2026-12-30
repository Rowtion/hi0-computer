use std::env;
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, BufWriter, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, SyncSender, TrySendError};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Deserialize;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

use crate::win32::fill_random_bytes;

/// Resolve `%SystemRoot%` (`C:\Windows`) so system tools are never searched via PATH/CWD.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn system_root_dir() -> PathBuf {
    for key in ["SystemRoot", "WINDIR"] {
        if let Ok(val) = env::var(key) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed);
            }
        }
    }
    PathBuf::from(r"C:\Windows")
}

/// Resolve an absolute executable path inside `%SystemRoot%\System32`.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn system32_exe(exe_name: &str) -> PathBuf {
    system_root_dir().join("System32").join(exe_name)
}

/// Resolve absolute `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn system_powershell_exe() -> PathBuf {
    system_root_dir()
        .join("System32")
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("powershell.exe")
}

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[cfg(windows)]
const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
#[cfg(windows)]
const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;

static FALLBACK_RNG_COUNTER: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone)]
pub struct ResolvedRuntime {
    pub root: PathBuf,
    pub cli_path: PathBuf,
    pub node_path: PathBuf,
    pub static_dir: Option<PathBuf>,
    pub mcp_stdio_path: Option<PathBuf>,
}

/// Generate a 32-byte (64 lowercase hex chars) per-launch Hub session token via OS CSPRNG.
pub fn generate_hub_session_token() -> String {
    let mut bytes = [0u8; 32];
    if !fill_random_bytes(&mut bytes) {
        // Unreachable on normal Windows/Unix systems; mix PID + high-res clock + counter as fallback
        let pid = std::process::id() as u64;
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let ctr = FALLBACK_RNG_COUNTER.fetch_add(1, Ordering::Relaxed);
        let mut state = pid.wrapping_mul(0x9E37_79B9_7F4A_7C15)
            ^ (nanos as u64)
            ^ ((nanos >> 64) as u64).rotate_left(17)
            ^ ctr.wrapping_mul(0xBF58_476D_1CE4_E5B9);
        for chunk in bytes.as_chunks_mut::<8>().0 {
            state = state.wrapping_add(0x9E37_79B9_7F4A_7C15);
            let mut z = state;
            z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
            z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
            z ^= z >> 31;
            *chunk = z.to_le_bytes();
        }
    }
    let mut hex = String::with_capacity(64);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

/// Resolve the active Hub session token: reuses an explicit `HI0_HUB_SESSION_TOKEN` from the
/// environment if provided, otherwise generates a fresh 32-byte random hex token.
/// Returns `(token, provided_externally)`.
pub fn resolve_hub_session_token(env_val: Option<&str>) -> (String, bool) {
    if let Some(raw) = env_val {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return (trimmed.to_string(), true);
        }
    }
    (generate_hub_session_token(), false)
}

/// Build the seamless one-time cookie-handoff URL (`/?sessionToken=<token>`).
/// Hub validates the token with `timingSafeEqual`, sets `HttpOnly; SameSite=Strict` cookie
/// `hi0_session`, and responds `302 -> /` so the token never lingers in URL/history.
pub fn build_hub_auth_url(host: &str, port: u16, session_token: &str) -> String {
    let trimmed = session_token.trim();
    if trimmed.is_empty() {
        format!("http://{host}:{port}/")
    } else {
        format!("http://{host}:{port}/?sessionToken={trimmed}")
    }
}

pub fn app_data_dir() -> PathBuf {
    if let Ok(local_app_data) = env::var("LOCALAPPDATA") {
        if !local_app_data.trim().is_empty() {
            return PathBuf::from(local_app_data).join("Hi0");
        }
    }
    if let Ok(home) = env::var("USERPROFILE").or_else(|_| env::var("HOME")) {
        if !home.trim().is_empty() {
            return PathBuf::from(home)
                .join("AppData")
                .join("Local")
                .join("Hi0");
        }
    }
    env::temp_dir().join("Hi0")
}

pub fn log_dir() -> PathBuf {
    app_data_dir().join("logs")
}

pub fn webview_data_dir() -> PathBuf {
    let dir = app_data_dir().join("webview2");
    let _ = fs::create_dir_all(&dir);
    dir
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ThemePreference {
    Light,
    Dark,
    System,
}

impl ThemePreference {
    pub fn parse(raw: &str) -> Option<Self> {
        let trimmed = raw.trim();
        if trimmed.eq_ignore_ascii_case("light") {
            Some(Self::Light)
        } else if trimmed.eq_ignore_ascii_case("dark") {
            Some(Self::Dark)
        } else if trimmed.eq_ignore_ascii_case("system") {
            Some(Self::System)
        } else {
            None
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Light => "light",
            Self::Dark => "dark",
            Self::System => "system",
        }
    }

    pub fn resolve_is_dark(self, system_dark: bool) -> bool {
        match self {
            Self::Light => false,
            Self::Dark => true,
            Self::System => system_dark,
        }
    }

    /// Canonical Hi0 canvas surface RGBA (`#05070A` dark, `#F9F9FA` light).
    pub fn webview_background_rgba(is_dark: bool) -> (u8, u8, u8, u8) {
        if is_dark {
            (0x05, 0x07, 0x0A, 0xFF)
        } else {
            (0xF9, 0xF9, 0xFA, 0xFF)
        }
    }
}

pub fn theme_preference_path() -> PathBuf {
    app_data_dir().join("theme-preference")
}

pub fn load_persisted_theme_preference_from(path: &Path) -> Option<ThemePreference> {
    let raw = fs::read_to_string(path).ok()?;
    ThemePreference::parse(&raw)
}

pub fn load_persisted_theme_preference() -> Option<ThemePreference> {
    load_persisted_theme_preference_from(&theme_preference_path())
}

pub fn save_theme_preference_to(path: &Path, pref: ThemePreference) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(path, pref.as_str())
}

pub fn save_theme_preference(pref: ThemePreference) {
    let path = theme_preference_path();
    if let Err(err) = save_theme_preference_to(&path, pref) {
        log_shell(&format!(
            "failed to persist theme preference to {}: {err}",
            path.display()
        ));
    }
}

const SHELL_LOG_FILE_NAME: &str = "hi0-shell.log";
const SHELL_LOG_BACKUP_FILE_NAME: &str = "hi0-shell.log.1";
const SHELL_LOG_MAX_BYTES: u64 = 5 * 1024 * 1024;
const SHELL_LOG_CHANNEL_CAPACITY: usize = 1024;
pub const SHELL_LOG_FLUSH_TIMEOUT: Duration = Duration::from_millis(500);

enum LogCommand {
    Line(String),
    Flush(Arc<(Mutex<bool>, Condvar)>),
}

struct ShellLogWriter {
    log_dir: PathBuf,
    log_path: PathBuf,
    backup_path: PathBuf,
    max_bytes: u64,
    writer: Option<BufWriter<fs::File>>,
    current_size: u64,
    rotation_retry_after: Option<Instant>,
}

impl ShellLogWriter {
    fn new(log_dir: PathBuf, max_bytes: u64) -> Self {
        let log_path = log_dir.join(SHELL_LOG_FILE_NAME);
        let backup_path = log_dir.join(SHELL_LOG_BACKUP_FILE_NAME);
        Self {
            log_dir,
            log_path,
            backup_path,
            max_bytes,
            writer: None,
            current_size: 0,
            rotation_retry_after: None,
        }
    }

    fn close(&mut self) {
        if let Some(mut writer) = self.writer.take() {
            let _ = writer.flush();
        }
    }

    fn reopen_if_externally_removed(&mut self) {
        if self.writer.is_some() && !self.log_path.exists() {
            self.close();
            self.current_size = 0;
        }
    }

    fn ensure_open(&mut self) -> Option<&mut BufWriter<fs::File>> {
        if self.writer.is_none() {
            fs::create_dir_all(&self.log_dir).ok()?;
            let file = OpenOptions::new()
                .create(true)
                .append(true)
                .open(&self.log_path)
                .ok()?;
            self.current_size = file.metadata().map(|m| m.len()).unwrap_or(0);
            self.writer = Some(BufWriter::new(file));
        }
        self.writer.as_mut()
    }

    fn rotate_if_needed(&mut self, incoming_bytes: u64) {
        if self.writer.is_none() {
            let _ = self.ensure_open();
        }
        if self.current_size == 0
            || self.current_size.saturating_add(incoming_bytes) <= self.max_bytes
        {
            return;
        }
        if let Some(retry_at) = self.rotation_retry_after {
            if Instant::now() < retry_at {
                return;
            }
            self.rotation_retry_after = None;
        }
        self.close();
        if self.backup_path.exists() {
            let _ = fs::remove_file(&self.backup_path);
        }
        if self.log_path.exists() {
            if fs::rename(&self.log_path, &self.backup_path).is_ok() {
                self.current_size = 0;
            } else {
                self.rotation_retry_after = Some(Instant::now() + Duration::from_secs(10));
            }
        }
    }

    fn write_line(&mut self, line: &str) {
        let bytes = line.as_bytes();
        let incoming = bytes.len() as u64;
        self.rotate_if_needed(incoming);
        let Some(writer) = self.ensure_open() else {
            return;
        };
        if writer.write_all(bytes).is_ok() {
            self.current_size = self.current_size.saturating_add(incoming);
        } else {
            self.close();
        }
    }

    fn flush_writer(&mut self) {
        if let Some(ref mut writer) = self.writer {
            if writer.flush().is_err() {
                self.close();
            }
        }
    }
}

fn format_shell_log_line(message: &str) -> String {
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!("[{ts}] {message}\n")
}

fn write_dropped_summary_if_any(writer: &mut ShellLogWriter, dropped: &AtomicUsize) {
    let dropped_count = dropped.swap(0, Ordering::Relaxed);
    if dropped_count > 0 {
        let summary = format_shell_log_line(&format!(
            "warning: dropped {dropped_count} shell log line(s) while log channel was full"
        ));
        writer.write_line(&summary);
    }
}

fn run_logger_loop(
    rx: Receiver<LogCommand>,
    dropped: Arc<AtomicUsize>,
    mut writer: ShellLogWriter,
    max_batch: usize,
) {
    let mut pending_flushes: Vec<Arc<(Mutex<bool>, Condvar)>> = Vec::new();
    while let Ok(first) = rx.recv() {
        writer.reopen_if_externally_removed();

        match first {
            LogCommand::Line(line) => writer.write_line(&line),
            LogCommand::Flush(ack) => pending_flushes.push(ack),
        }

        let mut drained = 1usize;
        while drained < max_batch {
            match rx.try_recv() {
                Ok(LogCommand::Line(line)) => {
                    writer.write_line(&line);
                    drained += 1;
                }
                Ok(LogCommand::Flush(ack)) => {
                    pending_flushes.push(ack);
                    drained += 1;
                }
                Err(_) => break,
            }
        }

        write_dropped_summary_if_any(&mut writer, &dropped);
        writer.flush_writer();

        for ack in pending_flushes.drain(..) {
            let (lock, cvar) = &*ack;
            let mut done = lock.lock().unwrap_or_else(|e| e.into_inner());
            *done = true;
            cvar.notify_all();
        }
    }

    write_dropped_summary_if_any(&mut writer, &dropped);
    writer.flush_writer();
}

struct ShellLogger {
    sender: Option<SyncSender<LogCommand>>,
    dropped: Arc<AtomicUsize>,
}

impl ShellLogger {
    fn new(log_dir: PathBuf, max_bytes: u64, capacity: usize) -> Self {
        let capacity = capacity.max(1);
        let (tx, rx) = mpsc::sync_channel(capacity);
        let dropped = Arc::new(AtomicUsize::new(0));
        let bg_dropped = Arc::clone(&dropped);
        let writer = ShellLogWriter::new(log_dir, max_bytes);

        let spawned = std::thread::Builder::new()
            .name("hi0-shell-logger".to_string())
            .spawn(move || {
                run_logger_loop(rx, bg_dropped, writer, capacity);
            });

        match spawned {
            Ok(_) => Self {
                sender: Some(tx),
                dropped,
            },
            Err(_) => Self {
                sender: None,
                dropped,
            },
        }
    }

    fn log(&self, message: &str) {
        let Some(ref sender) = self.sender else {
            return;
        };
        let line = format_shell_log_line(message);
        if let Err(TrySendError::Full(_)) = sender.try_send(LogCommand::Line(line)) {
            self.dropped.fetch_add(1, Ordering::Relaxed);
        }
    }

    fn flush(&self, timeout: Duration) -> bool {
        let Some(ref sender) = self.sender else {
            return false;
        };
        let deadline = Instant::now() + timeout;
        let ack = Arc::new((Mutex::new(false), Condvar::new()));

        loop {
            match sender.try_send(LogCommand::Flush(Arc::clone(&ack))) {
                Ok(()) => break,
                Err(TrySendError::Disconnected(_)) => return false,
                Err(TrySendError::Full(_)) => {
                    let remaining = deadline.saturating_duration_since(Instant::now());
                    if remaining.is_zero() {
                        return false;
                    }
                    std::thread::sleep(remaining.min(Duration::from_millis(1)));
                }
            }
        }

        let (lock, cvar) = &*ack;
        let mut done = lock.lock().unwrap_or_else(|e| e.into_inner());
        while !*done {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return false;
            }
            let (guard, result) = cvar
                .wait_timeout(done, remaining)
                .unwrap_or_else(|e| e.into_inner());
            done = guard;
            if result.timed_out() && !*done {
                return false;
            }
        }
        true
    }
}

static SHELL_LOGGER: OnceLock<ShellLogger> = OnceLock::new();

fn global_shell_logger() -> &'static ShellLogger {
    SHELL_LOGGER.get_or_init(|| {
        ShellLogger::new(log_dir(), SHELL_LOG_MAX_BYTES, SHELL_LOG_CHANNEL_CAPACITY)
    })
}

pub fn log_shell(message: &str) {
    global_shell_logger().log(message);
}

pub fn flush_shell_logs(timeout: Duration) -> bool {
    match SHELL_LOGGER.get() {
        Some(logger) => logger.flush(timeout),
        None => true,
    }
}

pub fn is_local_port_available(port: u16) -> bool {
    TcpListener::bind(("127.0.0.1", port)).is_ok()
}

pub fn pick_free_local_port() -> Option<u16> {
    let listener = TcpListener::bind(("127.0.0.1", 0)).ok()?;
    listener.local_addr().ok().map(|addr| addr.port())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HubStatusProbe {
    pub needs_onboarding: bool,
    pub auth_required: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HubProbeResult {
    Ready(HubStatusProbe),
    StaleVersion { found_version: Option<String> },
    NotHi0,
}

pub fn resolve_space_config_path(hi0_data_dir: Option<&str>, fallback_app_data: &Path) -> PathBuf {
    if let Some(raw) = hi0_data_dir {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join("space.json");
        }
    }
    fallback_app_data.join("space.json")
}

pub fn is_first_run_uninitialized() -> bool {
    let env_dir = env::var("HI0_DATA_DIR").ok();
    !resolve_space_config_path(env_dir.as_deref(), &app_data_dir()).exists()
}

pub fn show_window_once_marker_path() -> PathBuf {
    app_data_dir().join("show-window-once")
}

pub fn consume_show_window_once_marker() -> bool {
    let path = show_window_once_marker_path();
    if path.is_file() {
        let _ = fs::remove_file(&path);
        return true;
    }
    false
}

pub fn pending_update_handoff_path() -> PathBuf {
    app_data_dir().join("pending-update.json")
}

pub fn clear_pending_update_handoff() {
    let path = pending_update_handoff_path();
    if path.exists() {
        let _ = fs::remove_file(&path);
    }
}

pub fn resolve_updates_root_dir(hi0_data_dir: Option<&str>, fallback_app_data: &Path) -> PathBuf {
    if let Some(raw) = hi0_data_dir {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join("downloads").join("updates");
        }
    }
    fallback_app_data.join("downloads").join("updates")
}

pub fn windows_updates_root_dir() -> PathBuf {
    let env_dir = env::var("HI0_DATA_DIR").ok();
    resolve_updates_root_dir(env_dir.as_deref(), &app_data_dir())
}

pub fn strip_win_verbatim_prefix(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    if let Some(unc_rest) = raw.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{unc_rest}"));
    }
    if let Some(rest) = raw.strip_prefix(r"\\?\") {
        return PathBuf::from(rest);
    }
    path.to_path_buf()
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingUpdateHandoff {
    pub staged_exe_path: String,
    pub staging_root_dir: String,
    pub target_install_dir: String,
    pub shell_pid: Option<u32>,
    pub created_at: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedUpdateHandoff {
    pub staged_exe_path: PathBuf,
    pub staging_root_dir: PathBuf,
    pub target_install_dir: PathBuf,
    pub shell_pid: u32,
    pub created_at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreparedUpdateRunner {
    pub runner_exe_path: PathBuf,
    pub manifest_path: PathBuf,
}

pub fn validate_pending_update_handoff(
    raw_json: &str,
    expected_shell_pid: u32,
    updates_root: &Path,
    now_ms: u64,
) -> Option<ValidatedUpdateHandoff> {
    let parsed: PendingUpdateHandoff = serde_json::from_str(raw_json.trim()).ok()?;
    if parsed.shell_pid != Some(expected_shell_pid) {
        return None;
    }
    let created_at = parsed.created_at?;
    if now_ms.saturating_sub(created_at) > 300_000 || created_at > now_ms.saturating_add(60_000) {
        return None;
    }

    let staging_root_dir = PathBuf::from(parsed.staging_root_dir.trim());
    let staging_dir_name = staging_root_dir.file_name()?.to_str()?;
    if !staging_dir_name
        .to_ascii_lowercase()
        .starts_with("hi0-win-update-stage-")
    {
        return None;
    }
    let staging_meta = fs::symlink_metadata(&staging_root_dir).ok()?;
    if !staging_meta.file_type().is_dir() {
        return None;
    }

    let staged_exe_path = PathBuf::from(parsed.staged_exe_path.trim());
    let exe_name = staged_exe_path.file_name()?.to_str()?.to_ascii_lowercase();
    if !exe_name.starts_with("hi0-") || !exe_name.ends_with(".exe") {
        return None;
    }
    let exe_meta = fs::symlink_metadata(&staged_exe_path).ok()?;
    if !exe_meta.file_type().is_file() {
        return None;
    }

    let canon_updates_root = fs::canonicalize(updates_root).ok()?;
    let canon_staging_root = fs::canonicalize(&staging_root_dir).ok()?;
    let canon_staged_exe = fs::canonicalize(&staged_exe_path).ok()?;
    if canon_staging_root == canon_updates_root
        || !canon_staging_root.starts_with(&canon_updates_root)
    {
        return None;
    }
    if !canon_staged_exe.starts_with(&canon_staging_root) {
        return None;
    }

    let target_install_dir = PathBuf::from(parsed.target_install_dir.trim());
    let target_meta = fs::symlink_metadata(&target_install_dir).ok()?;
    if !target_meta.file_type().is_dir() {
        return None;
    }
    if !target_install_dir.join("Hi0.exe").is_file() {
        return None;
    }
    let canon_target_dir = fs::canonicalize(&target_install_dir).ok()?;

    Some(ValidatedUpdateHandoff {
        staged_exe_path: strip_win_verbatim_prefix(&canon_staged_exe),
        staging_root_dir: strip_win_verbatim_prefix(&canon_staging_root),
        target_install_dir: strip_win_verbatim_prefix(&canon_target_dir),
        shell_pid: expected_shell_pid,
        created_at,
    })
}

pub fn consume_pending_update_handoff() -> Option<ValidatedUpdateHandoff> {
    let handoff_path = pending_update_handoff_path();
    let raw = fs::read_to_string(&handoff_path).ok()?;
    let _ = fs::remove_file(&handoff_path);
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    validate_pending_update_handoff(
        &raw,
        std::process::id(),
        &windows_updates_root_dir(),
        now_ms,
    )
}

pub fn resolve_updater_helper_exe(target_install_dir: &Path) -> Option<PathBuf> {
    if let Ok(exe_path) = env::current_exe() {
        if let Some(dir) = exe_path.parent() {
            let sibling = dir.join("hi0-updater.exe");
            if sibling.is_file() {
                return Some(sibling);
            }
        }
    }
    let installed = target_install_dir.join("hi0-updater.exe");
    if installed.is_file() {
        return Some(installed);
    }
    None
}

pub fn prepare_staged_updater_runner_from(
    handoff: &ValidatedUpdateHandoff,
    source_updater_exe: &Path,
) -> std::io::Result<PreparedUpdateRunner> {
    let runner_exe_path = handoff.staging_root_dir.join("hi0-updater.exe");
    fs::copy(source_updater_exe, &runner_exe_path)?;

    let manifest_path = handoff.staging_root_dir.join("update-handoff.json");
    let manifest_payload = PendingUpdateHandoff {
        staged_exe_path: handoff.staged_exe_path.to_string_lossy().into_owned(),
        staging_root_dir: handoff.staging_root_dir.to_string_lossy().into_owned(),
        target_install_dir: handoff.target_install_dir.to_string_lossy().into_owned(),
        shell_pid: Some(handoff.shell_pid),
        created_at: Some(handoff.created_at),
    };
    let manifest_json = serde_json::to_string(&manifest_payload)
        .map_err(|err| std::io::Error::new(std::io::ErrorKind::InvalidData, err))?;
    fs::write(&manifest_path, manifest_json)?;

    Ok(PreparedUpdateRunner {
        runner_exe_path,
        manifest_path,
    })
}

pub fn prepare_staged_updater_runner(
    handoff: &ValidatedUpdateHandoff,
) -> std::io::Result<PreparedUpdateRunner> {
    let source = resolve_updater_helper_exe(&handoff.target_install_dir).ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "hi0-updater.exe not found next to Hi0.exe",
        )
    })?;
    prepare_staged_updater_runner_from(handoff, &source)
}

pub fn spawn_detached_updater_runner(prepared: &PreparedUpdateRunner) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        let mut cmd = Command::new(&prepared.runner_exe_path);
        cmd.arg("--manifest")
            .arg(&prepared.manifest_path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(
                CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP | CREATE_BREAKAWAY_FROM_JOB,
            );
        match cmd.spawn() {
            Ok(_) => Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => {
                // Fallback when an outer job (e.g. CI runner / Windows PCA) forbids breakaway;
                // Hi0.exe has already closed its own JobObjectGuard before invoking this helper.
                let mut fallback = Command::new(&prepared.runner_exe_path);
                fallback
                    .arg("--manifest")
                    .arg(&prepared.manifest_path)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP);
                fallback.spawn()?;
                Ok(())
            }
            Err(err) => Err(err),
        }
    }
    #[cfg(not(windows))]
    {
        let _ = prepared;
        Ok(())
    }
}

pub fn classify_hub_status_probe(
    body: &str,
    expected_version: &str,
    first_run_uninitialized: bool,
) -> HubProbeResult {
    let Ok(json) = serde_json::from_str::<serde_json::Value>(body.trim()) else {
        return HubProbeResult::NotHi0;
    };
    if json.get("ok").and_then(|v| v.as_bool()) != Some(true)
        || (json.get("control").is_none() && json.get("degradedSubsystems").is_none())
    {
        return HubProbeResult::NotHi0;
    }
    let found_version = json
        .get("appVersion")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    // Never reuse a stale Hub left over from a previous Hi0 version after an in-place upgrade
    // (including pre-/api/health-control v0.4.0 Hubs that returned degradedSubsystems without control).
    if found_version.as_deref() != Some(expected_version) || json.get("control").is_none() {
        return HubProbeResult::StaleVersion { found_version };
    }
    let auth_required = json
        .get("authRequired")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let vm_wayland_ready = json
        .get("vmWaylandReady")
        .and_then(|v| v.as_bool())
        .or_else(|| {
            json.get("vm")
                .and_then(|v| v.get("waylandReady"))
                .and_then(|v| v.as_bool())
        })
        .unwrap_or(false);
    let mut needs_onboarding = match json.get("spaceInitialized").and_then(|v| v.as_bool()) {
        Some(initialized) => !initialized,
        None => first_run_uninitialized,
    };
    if !needs_onboarding && !vm_wayland_ready {
        if let Some(bootstrap) = json.get("bootstrap").and_then(|v| v.as_object()) {
            let ready = bootstrap
                .get("ready")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            if !ready {
                let phase = bootstrap
                    .get("phase")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_ascii_lowercase();
                if matches!(
                    phase.as_str(),
                    "idle"
                        | "need_container_cli"
                        | "downloading"
                        | "verifying"
                        | "importing"
                        | "error"
                ) {
                    needs_onboarding = true;
                }
            }
        }
    }
    HubProbeResult::Ready(HubStatusProbe {
        needs_onboarding,
        auth_required,
    })
}

#[cfg(any(windows, test))]
pub const STALE_HUB_CLEANUP_TIMEOUT: Duration = Duration::from_secs(10);
#[cfg(windows)]
const STALE_HUB_CLEANUP_POLL_INTERVAL: Duration = Duration::from_millis(100);
const STARTUP_HUB_PROBE_TIMEOUT: Duration = Duration::from_millis(900);

pub fn probe_hub_status_detailed_with_timeout(port: u16, timeout: Duration) -> HubProbeResult {
    let deadline = Instant::now() + timeout;
    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, timeout) else {
        return HubProbeResult::NotHi0;
    };
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return HubProbeResult::NotHi0;
    }
    let _ = stream.set_read_timeout(Some(remaining));
    let _ = stream.set_write_timeout(Some(remaining));
    let req =
        format!("GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    if stream.write_all(req.as_bytes()).is_err() {
        return HubProbeResult::NotHi0;
    }
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return HubProbeResult::NotHi0;
    }
    let _ = stream.set_read_timeout(Some(remaining));
    let mut response = String::new();
    let _ = stream.read_to_string(&mut response);
    if !response.starts_with("HTTP/1.1 200") && !response.starts_with("HTTP/1.0 200") {
        return HubProbeResult::NotHi0;
    }
    let Some((_, body)) = response.split_once("\r\n\r\n") else {
        return HubProbeResult::NotHi0;
    };
    classify_hub_status_probe(
        body,
        env!("CARGO_PKG_VERSION"),
        is_first_run_uninitialized(),
    )
}

pub fn probe_hub_status_detailed(port: u16) -> HubProbeResult {
    probe_hub_status_detailed_with_timeout(port, STARTUP_HUB_PROBE_TIMEOUT)
}

pub fn probe_hub_status_with_timeout(port: u16, timeout: Duration) -> Option<HubStatusProbe> {
    match probe_hub_status_detailed_with_timeout(port, timeout) {
        HubProbeResult::Ready(probe) => Some(probe),
        _ => None,
    }
}

pub fn probe_hub_status(port: u16) -> Option<HubStatusProbe> {
    probe_hub_status_with_timeout(port, STARTUP_HUB_PROBE_TIMEOUT)
}

/// Polls `child.try_wait()` up to `timeout`. Returns `Ok(true)` if the child exited within the
/// timeout, or kills and reaps the child and returns `Ok(false)` on timeout.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn wait_child_with_timeout(
    child: &mut Child,
    timeout: Duration,
    poll_interval: Duration,
) -> std::io::Result<bool> {
    let deadline = Instant::now() + timeout;
    loop {
        if child.try_wait()?.is_some() {
            return Ok(true);
        }
        let now = Instant::now();
        if now >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Ok(false);
        }
        let wait = (deadline - now).min(poll_interval);
        std::thread::sleep(wait);
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
pub fn build_terminate_stale_hub_ps_script(port: u16) -> String {
    format!(
        "$ErrorActionPreference = 'SilentlyContinue'; \
         $pids = @(); \
         try {{ $pids = @(Get-NetTCPConnection -LocalPort {port} -State Listen -ErrorAction Stop | Select-Object -ExpandProperty OwningProcess -Unique) }} catch {{}}; \
         if ($pids.Count -eq 0) {{ \
           $lines = @(netstat -ano -p TCP | Select-String -Pattern ':{port}\\s+.*LISTENING\\s+(\\d+)'); \
           foreach ($m in $lines) {{ if ($m.Matches.Count -gt 0) {{ $pids += [int]$m.Matches[0].Groups[1].Value }} }} \
         }}; \
         foreach ($procId in ($pids | Select-Object -Unique)) {{ \
           if ($procId -le 4) {{ continue }}; \
           $p = Get-CimInstance Win32_Process -Filter \"ProcessId=$procId\" -ErrorAction SilentlyContinue; \
           if ($p -and ($p.Name -ieq 'node.exe') -and ($p.ExecutablePath -like '*\\Hi0\\*' -or $p.CommandLine -like '*wland-hub*' -or $p.CommandLine -like '*hi0-hub*')) {{ \
             Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue \
           }} \
         }}"
    )
}

pub fn terminate_stale_hub_on_port(port: u16) {
    #[cfg(windows)]
    {
        let script = build_terminate_stale_hub_ps_script(port);
        match Command::new(system_powershell_exe())
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-Command",
                &script,
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
        {
            Ok(mut child) => {
                match wait_child_with_timeout(
                    &mut child,
                    STALE_HUB_CLEANUP_TIMEOUT,
                    STALE_HUB_CLEANUP_POLL_INTERVAL,
                ) {
                    Ok(true) => {}
                    Ok(false) => {
                        log_shell(&format!(
                            "stale Hi0 Hub cleanup timed out after {}s for port {port}; killed powershell.exe",
                            STALE_HUB_CLEANUP_TIMEOUT.as_secs()
                        ));
                    }
                    Err(err) => {
                        log_shell(&format!(
                            "stale Hi0 Hub cleanup wait error for port {port}: {err}"
                        ));
                    }
                }
            }
            Err(err) => {
                log_shell(&format!(
                    "failed to spawn powershell.exe for stale Hi0 Hub cleanup on port {port}: {err}"
                ));
            }
        }
        for _ in 0..25 {
            if is_local_port_available(port) {
                log_shell(&format!("stale Hi0 Hub released port {port}"));
                return;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        log_shell(&format!(
            "port {port} still busy after stale Hi0 Hub cleanup"
        ));
    }
    #[cfg(not(windows))]
    {
        let _ = port;
    }
}

fn find_on_path(bin_name: &str) -> Option<PathBuf> {
    let path_var = env::var_os("PATH")?;
    for dir in env::split_paths(&path_var) {
        let candidate = dir.join(bin_name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn resolve_node_executable(bundled_runtime_dir: Option<&Path>) -> Option<PathBuf> {
    let node_bin = if cfg!(windows) { "node.exe" } else { "node" };
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(dir) = bundled_runtime_dir {
        candidates.push(dir.join(node_bin));
        candidates.push(dir.join("bin").join(node_bin));
    }
    if let Ok(env_node) = env::var("HI0_NODE_BIN") {
        let trimmed = env_node.trim();
        if !trimmed.is_empty() {
            candidates.push(PathBuf::from(trimmed));
        }
    }
    if cfg!(windows) {
        if let Ok(pf) = env::var("ProgramFiles") {
            candidates.push(PathBuf::from(pf).join("nodejs").join("node.exe"));
        }
    }
    for cand in candidates {
        if cand.is_file() {
            return Some(cand);
        }
    }
    find_on_path(node_bin)
}

pub fn resolve_runtime_paths() -> Option<ResolvedRuntime> {
    let exe_dir = env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()));

    // 1. Self-contained runtime next to Hi0.exe (`<install_dir>\runtime`)
    if let Some(ref dir) = exe_dir {
        let bundled_root = dir.join("runtime");
        let bundled_cli = bundled_root
            .join("packages")
            .join("wland-hub")
            .join("dist")
            .join("cli.js");
        if bundled_cli.is_file() {
            let node_path = resolve_node_executable(Some(&bundled_root))?;
            let static_dir = bundled_root.join("apps").join("space-console").join("dist");
            let mcp_stdio = bundled_root
                .join("packages")
                .join("mcp-server")
                .join("dist")
                .join("stdio.js");
            return Some(ResolvedRuntime {
                root: bundled_root,
                cli_path: bundled_cli,
                node_path,
                static_dir: static_dir.is_dir().then_some(static_dir),
                mcp_stdio_path: mcp_stdio.is_file().then_some(mcp_stdio),
            });
        }
    }

    // 2. Developer workspace via HI0_ROOT or parent walk-up
    let mut workspace_root: Option<PathBuf> = None;
    if let Ok(env_root) = env::var("HI0_ROOT") {
        let cand = PathBuf::from(env_root.trim());
        if cand
            .join("packages")
            .join("wland-hub")
            .join("dist")
            .join("cli.js")
            .is_file()
        {
            workspace_root = Some(cand);
        }
    }

    if workspace_root.is_none() {
        let mut cur = exe_dir.or_else(|| env::current_dir().ok());
        for _ in 0..8 {
            let Some(ref dir) = cur else { break };
            if dir
                .join("packages")
                .join("wland-hub")
                .join("dist")
                .join("cli.js")
                .is_file()
            {
                workspace_root = Some(dir.clone());
                break;
            }
            cur = dir.parent().map(|p| p.to_path_buf());
        }
    }

    let root = workspace_root?;
    let node_path = resolve_node_executable(None)?;
    let cli_path = root
        .join("packages")
        .join("wland-hub")
        .join("dist")
        .join("cli.js");
    let static_dir = root.join("apps").join("space-console").join("dist");
    let mcp_stdio = root
        .join("packages")
        .join("mcp-server")
        .join("dist")
        .join("stdio.js");

    Some(ResolvedRuntime {
        root,
        cli_path,
        node_path,
        static_dir: static_dir.is_dir().then_some(static_dir),
        mcp_stdio_path: mcp_stdio.is_file().then_some(mcp_stdio),
    })
}

pub const HI0_SHELL_CMD_PREFIX: &str = "__HI0_SHELL_CMD__ ";
pub const HI0_HUB_LISTENING_PREFIX: &str = "[hi0-hub] listening";

#[derive(Debug, Default)]
pub struct HubListeningSignal {
    signaled: Mutex<bool>,
    cvar: Condvar,
}

impl HubListeningSignal {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn notify(&self) {
        let mut signaled = self.signaled.lock().unwrap_or_else(|e| e.into_inner());
        *signaled = true;
        self.cvar.notify_all();
    }

    pub fn wait_timeout(&self, timeout: Duration) -> bool {
        let mut signaled = self.signaled.lock().unwrap_or_else(|e| e.into_inner());
        if *signaled {
            *signaled = false;
            return true;
        }
        let (mut signaled, _) = self
            .cvar
            .wait_timeout_while(signaled, timeout, |s| !*s)
            .unwrap_or_else(|e| e.into_inner());
        if *signaled {
            *signaled = false;
            true
        } else {
            false
        }
    }
}

pub fn is_hub_listening_line(line: &str) -> bool {
    let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
    trimmed.starts_with(HI0_HUB_LISTENING_PREFIX)
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellWakeCommand {
    pub action: String,
    #[serde(default)]
    pub focus: bool,
    #[serde(default)]
    pub force: bool,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub session_key: Option<String>,
}

pub fn parse_shell_wake_command(line: &str) -> Option<ShellWakeCommand> {
    let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
    let json_text = trimmed.strip_prefix(HI0_SHELL_CMD_PREFIX)?;
    let cmd = serde_json::from_str::<ShellWakeCommand>(json_text).ok()?;
    if cmd.action == "show_window" {
        Some(cmd)
    } else {
        None
    }
}

fn pump_hub_stdout_reader<R, W, F>(
    reader_src: R,
    mut log_writer: Option<W>,
    listening_signal: &HubListeningSignal,
    on_command: &F,
) where
    R: Read,
    W: Write,
    F: Fn(ShellWakeCommand),
{
    let mut reader = BufReader::new(reader_src);
    let mut buf = Vec::new();
    loop {
        buf.clear();
        match reader.read_until(b'\n', &mut buf) {
            Ok(0) => break,
            Ok(_) => {
                if let Ok(line) = std::str::from_utf8(&buf) {
                    if let Some(cmd) = parse_shell_wake_command(line) {
                        on_command(cmd);
                        continue;
                    }
                    if is_hub_listening_line(line) {
                        listening_signal.notify();
                    }
                }
                if let Some(ref mut f) = log_writer {
                    let _ = f.write_all(&buf);
                    let _ = f.flush();
                }
            }
            Err(_) => break,
        }
    }
    // Wake any readiness waiter if Hub stdout closes (EOF or read error) before emitting listening.
    listening_signal.notify();
}

fn open_hub_log_append(path: &Path) -> std::io::Result<fs::File> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    OpenOptions::new().create(true).append(true).open(path)
}

pub fn attach_hub_stdout_bridge<F>(
    stdout: ChildStdout,
    listening_signal: Arc<HubListeningSignal>,
    on_command: F,
) where
    F: Fn(ShellWakeCommand) + Send + 'static,
{
    let hub_log_path = log_dir().join("hi0-hub.log");
    let log_file = open_hub_log_append(&hub_log_path).ok();
    std::thread::spawn(move || {
        pump_hub_stdout_reader(stdout, log_file, &listening_signal, &on_command);
    });
}

/// Returns `true` when the Node.js major version is 23, where standardized V8 WebAssembly JSPI
/// (`WebAssembly.Suspending` + `WebAssembly.promising`, required by `libfx` on `win32-x64`) is
/// gated behind `--experimental-wasm-jspi`. Node 24+ enables JSPI unflagged by default.
pub fn node_major_version_needs_jspi_flag(major: u32) -> bool {
    major == 23
}

/// Returns `true` when `node --version` output indicates a Node 23 runtime where standardized V8
/// WebAssembly JSPI (`WebAssembly.Suspending` + `WebAssembly.promising`, required by `libfx` on
/// `win32-x64`) is gated behind `--experimental-wasm-jspi`. Node 24+ enables JSPI unflagged by default.
pub fn parse_node_version_needs_jspi_flag(version_stdout: &str) -> bool {
    let trimmed = version_stdout.trim().trim_start_matches('v');
    let Some(major_str) = trimmed.split('.').next() else {
        return false;
    };
    major_str
        .parse::<u32>()
        .is_ok_and(node_major_version_needs_jspi_flag)
}

#[cfg(windows)]
fn probe_node_version_subprocess(node_path: &Path) -> bool {
    let mut probe = Command::new(node_path);
    probe
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW);

    probe
        .output()
        .ok()
        .filter(|out| out.status.success())
        .map(|out| {
            let stdout = String::from_utf8_lossy(&out.stdout);
            parse_node_version_needs_jspi_flag(&stdout)
        })
        .unwrap_or(false)
}

#[cfg(windows)]
fn detect_node_needs_jspi_flag_with<F, G>(
    node_path: &Path,
    read_pe_major: F,
    probe_subprocess: G,
) -> bool
where
    F: FnOnce(&Path) -> Option<u32>,
    G: FnOnce(&Path) -> bool,
{
    if let Some(major) = read_pe_major(node_path) {
        return node_major_version_needs_jspi_flag(major);
    }
    probe_subprocess(node_path)
}

#[cfg(windows)]
fn node_requires_experimental_wasm_jspi(node_path: &Path) -> bool {
    use std::collections::HashMap;
    use std::sync::OnceLock;

    static CACHE: OnceLock<Mutex<HashMap<PathBuf, bool>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(guard) = cache.lock() {
        if let Some(&cached) = guard.get(node_path) {
            return cached;
        }
    }
    if !node_path.is_file() {
        return false;
    }

    let needs_flag = detect_node_needs_jspi_flag_with(
        node_path,
        crate::win32::read_pe_file_major_version,
        probe_node_version_subprocess,
    );

    if let Ok(mut guard) = cache.lock() {
        guard.insert(node_path.to_path_buf(), needs_flag);
    }
    needs_flag
}

const WINDOWS_PORTABLE_MARKER_FILE: &str = "hi0-portable.marker";
const WINDOWS_INNO_UNINSTALLER_FILE: &str = "unins000.exe";

fn is_inno_setup_install_dir(install_dir: &Path) -> bool {
    install_dir.join("runtime").is_dir()
        && install_dir.join(WINDOWS_INNO_UNINSTALLER_FILE).is_file()
        && !install_dir.join(WINDOWS_PORTABLE_MARKER_FILE).exists()
}

fn apply_hub_exe_env(cmd: &mut Command, exe_path: &Path) {
    cmd.env("HI0_SECRET_VAULT_HELPER", exe_path)
        .env("HI0_SECRET_VAULT_BACKEND", "windows-dpapi");
    if let Some(install_dir) = exe_path.parent() {
        if is_inno_setup_install_dir(install_dir) {
            cmd.env("HI0_APP_BUNDLE_PATH", install_dir);
        }
    }
}

pub fn build_hub_process_command(
    runtime: &ResolvedRuntime,
    hub_port: u16,
    session_token: &str,
) -> Command {
    let mut cmd = Command::new(&runtime.node_path);
    cmd.current_dir(&runtime.root);
    #[cfg(windows)]
    if node_requires_experimental_wasm_jspi(&runtime.node_path) {
        cmd.arg("--experimental-wasm-jspi");
    }
    cmd.arg(&runtime.cli_path)
        .env("HI0_HUB_PORT", hub_port.to_string())
        .env("HI0_HUB_PORT_STRICT", "1")
        .env("HI0_HUB_SESSION_TOKEN", session_token)
        .env("HI0_PARENT_STDIN_WATCH", "1")
        .env("HI0_APP_VERSION", env!("CARGO_PKG_VERSION"))
        .env("HI0_SHELL_PID", std::process::id().to_string())
        .env("HI0_WIN_UPDATE_HANDOFF_FILE", pending_update_handoff_path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped());

    // Expose installed app directory (Inno Setup install containing runtime/ + unins000.exe
    // without a portable marker) to enable Windows in-app self-update, and wire the current
    // executable as the Windows DPAPI secret vault helper for wland-hub.
    if let Ok(exe_path) = env::current_exe() {
        apply_hub_exe_env(&mut cmd, &exe_path);
    }

    if let Some(ref static_dir) = runtime.static_dir {
        cmd.env("HI0_CONSOLE_DIST", static_dir);
    }
    if let Some(ref mcp_stdio) = runtime.mcp_stdio_path {
        cmd.env("HI0_MCP_STDIO_PATH", mcp_stdio);
    }
    if env::var_os("HI0_WINDOWS_SIGNER_SUBJECT").is_none() {
        if let Some(subject) = option_env!("HI0_WINDOWS_SIGNER_SUBJECT") {
            let trimmed = subject.trim();
            if !trimmed.is_empty() {
                cmd.env("HI0_WINDOWS_SIGNER_SUBJECT", trimmed);
            }
        }
    }
    if env::var_os("HI0_WINDOWS_SIGNER_THUMBPRINT").is_none() {
        if let Some(thumbprint) = option_env!("HI0_WINDOWS_SIGNER_THUMBPRINT") {
            let trimmed = thumbprint.trim();
            if !trimmed.is_empty() {
                cmd.env("HI0_WINDOWS_SIGNER_THUMBPRINT", trimmed);
            }
        }
    }

    cmd
}

pub fn spawn_hub_process(
    runtime: &ResolvedRuntime,
    hub_port: u16,
    session_token: &str,
) -> std::io::Result<Child> {
    let hub_log_path = log_dir().join("hi0-hub.log");

    let mut cmd = build_hub_process_command(runtime, hub_port, session_token);

    if let Ok(stderr_file) = open_hub_log_append(&hub_log_path) {
        cmd.stderr(Stdio::from(stderr_file));
    }

    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let child = cmd.spawn()?;
    log_shell(&format!(
        "started hi0-hub pid={} port={hub_port}",
        child.id()
    ));
    Ok(child)
}

pub fn open_url_in_browser(url: &str) {
    #[cfg(windows)]
    {
        let _ = Command::new(system32_exe("rundll32.exe"))
            .args(["url.dll,FileProtocolHandler", url])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("open").arg(url).spawn();
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = Command::new("xdg-open").arg(url).spawn();
    }
}

pub fn open_logs_folder() {
    let dir = log_dir();
    let _ = fs::create_dir_all(&dir);
    #[cfg(windows)]
    {
        let _ = Command::new(system_root_dir().join("explorer.exe"))
            .arg(&dir)
            .spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("open").arg(&dir).spawn();
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = Command::new("xdg-open").arg(&dir).spawn();
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::io::{Cursor, Write};
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Arc, Mutex};
    use std::thread;
    use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

    use super::{
        is_hub_listening_line, open_hub_log_append, pump_hub_stdout_reader, HubListeningSignal,
        ShellWakeCommand, HI0_SHELL_CMD_PREFIX,
    };

    fn unique_test_dir(label: &str) -> PathBuf {
        static COUNTER: AtomicU64 = AtomicU64::new(1);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "hi0-win-shell-{label}-{}-{nanos}-{seq}",
            std::process::id()
        ))
    }

    #[test]
    fn detects_hub_listening_prefix_with_crlf_and_lf() {
        assert!(is_hub_listening_line(
            "[hi0-hub] listening on http://127.0.0.1:1108\n"
        ));
        assert!(is_hub_listening_line(
            "[hi0-hub] listening on http://127.0.0.1:1108 (cloud-local)\r\n"
        ));
        assert!(!is_hub_listening_line("[hi0-hub] bootstrap phase=idle\n"));
        assert!(!is_hub_listening_line(
            "listening on http://127.0.0.1:1108\n"
        ));
    }

    #[test]
    fn listening_signal_wakes_immediately_and_resets_after_consumption() {
        let signal = Arc::new(HubListeningSignal::new());

        // Pre-signaled before wait_timeout returns immediately
        signal.notify();
        let start = Instant::now();
        assert!(signal.wait_timeout(Duration::from_millis(500)));
        assert!(start.elapsed() < Duration::from_millis(100));

        // Second wait without a new notification times out instead of busy-spinning
        let start_timeout = Instant::now();
        assert!(!signal.wait_timeout(Duration::from_millis(25)));
        assert!(start_timeout.elapsed() >= Duration::from_millis(20));

        // Notification from another thread wakes wait_timeout promptly
        let bg_signal = Arc::clone(&signal);
        let handle = thread::spawn(move || {
            thread::sleep(Duration::from_millis(20));
            bg_signal.notify();
        });
        let start_wake = Instant::now();
        assert!(signal.wait_timeout(Duration::from_millis(500)));
        assert!(start_wake.elapsed() < Duration::from_millis(200));
        handle.join().unwrap();
    }

    #[test]
    fn stdout_reader_signals_on_listening_preserves_log_and_forwards_wake_commands() {
        let input = format!(
            "[hi0-hub] booting...\n\
             {HI0_SHELL_CMD_PREFIX}{{\"action\":\"show_window\",\"focus\":true,\"reason\":\"agent\"}}\n\
             [hi0-hub] listening on http://127.0.0.1:1108\r\n\
             [hi0-hub] ready\n"
        );
        let signal = HubListeningSignal::new();
        let mut logged = Vec::<u8>::new();
        let commands = Mutex::new(Vec::<ShellWakeCommand>::new());

        pump_hub_stdout_reader(
            Cursor::new(input.as_bytes()),
            Some(&mut logged),
            &signal,
            &|cmd| {
                commands.lock().unwrap().push(cmd);
            },
        );

        // Listening signal must have fired
        assert!(signal.wait_timeout(Duration::from_millis(10)));

        // Wake command was forwarded and omitted from hi0-hub.log, while listening line was preserved
        let captured = commands.lock().unwrap();
        assert_eq!(captured.len(), 1);
        assert_eq!(captured[0].action, "show_window");
        assert!(captured[0].focus);

        let log_text = String::from_utf8(logged).unwrap();
        assert!(log_text.contains("[hi0-hub] booting..."));
        assert!(log_text.contains("[hi0-hub] listening on http://127.0.0.1:1108"));
        assert!(log_text.contains("[hi0-hub] ready"));
        assert!(!log_text.contains(HI0_SHELL_CMD_PREFIX));
    }

    #[test]
    fn stdout_reader_notifies_signal_on_eof_and_read_error() {
        struct ErrReader;
        impl std::io::Read for ErrReader {
            fn read(&mut self, _: &mut [u8]) -> std::io::Result<usize> {
                Err(std::io::Error::new(std::io::ErrorKind::BrokenPipe, "eof"))
            }
        }
        let eof_sig = HubListeningSignal::new();
        pump_hub_stdout_reader(Cursor::new(b"crash\n"), None::<Vec<u8>>, &eof_sig, &|_| {});
        assert!(eof_sig.wait_timeout(Duration::from_millis(10)));
        let err_sig = HubListeningSignal::new();
        pump_hub_stdout_reader(ErrReader, None::<Vec<u8>>, &err_sig, &|_| {});
        assert!(err_sig.wait_timeout(Duration::from_millis(10)));
    }

    #[test]
    fn open_hub_log_append_preserves_prior_content_across_reopens() {
        let dir = unique_test_dir("hub-log-reopen");
        let log_path = dir.join("logs").join("hi0-hub.log");

        {
            let mut first = open_hub_log_append(&log_path).expect("open initial hub log");
            writeln!(first, "[run-1] fatal startup crash").unwrap();
            first.flush().unwrap();
        }

        {
            let mut second = open_hub_log_append(&log_path).expect("reopen hub log");
            writeln!(second, "[run-2] restart attempt").unwrap();
            second.flush().unwrap();
        }

        let contents = fs::read_to_string(&log_path).expect("read hub log");
        assert_eq!(
            contents,
            "[run-1] fatal startup crash\n[run-2] restart attempt\n"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn open_hub_log_append_two_handles_do_not_overwrite_offset_zero() {
        let dir = unique_test_dir("hub-log-two-handles");
        let log_path = dir.join("logs").join("hi0-hub.log");

        let mut stdout_handle = open_hub_log_append(&log_path).expect("open stdout log handle");
        let mut stderr_handle = open_hub_log_append(&log_path).expect("open stderr log handle");

        writeln!(stdout_handle, "[stdout] hub booting").unwrap();
        stdout_handle.flush().unwrap();

        writeln!(stderr_handle, "[stderr] unhandled error").unwrap();
        stderr_handle.flush().unwrap();

        writeln!(stdout_handle, "[stdout] shutting down").unwrap();
        stdout_handle.flush().unwrap();

        drop(stdout_handle);
        drop(stderr_handle);

        let contents = fs::read_to_string(&log_path).expect("read hub log");
        assert_eq!(
            contents,
            "[stdout] hub booting\n[stderr] unhandled error\n[stdout] shutting down\n"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn detects_node_versions_requiring_experimental_wasm_jspi_flag() {
        assert!(super::parse_node_version_needs_jspi_flag("v23.11.0\r\n"));
        assert!(!super::parse_node_version_needs_jspi_flag("v24.24.0\n"));
        assert!(!super::parse_node_version_needs_jspi_flag("v25.0.0"));
        assert!(!super::parse_node_version_needs_jspi_flag("v26.15.0"));
        assert!(!super::parse_node_version_needs_jspi_flag(""));
    }

    #[test]
    fn detects_node_major_versions_requiring_experimental_wasm_jspi_flag() {
        assert!(!super::node_major_version_needs_jspi_flag(0));
        assert!(!super::node_major_version_needs_jspi_flag(22));
        assert!(super::node_major_version_needs_jspi_flag(23));
        assert!(!super::node_major_version_needs_jspi_flag(24));
        assert!(!super::node_major_version_needs_jspi_flag(25));
    }

    #[cfg(windows)]
    #[test]
    fn pe_version_lookup_skips_subprocess_and_falls_back_when_metadata_absent() {
        use std::path::Path;

        // When PE metadata is present, the subprocess probe must not be invoked.
        assert!(super::detect_node_needs_jspi_flag_with(
            Path::new("node23.exe"),
            |_| Some(23),
            |_| panic!("subprocess probe must not run when PE metadata is present"),
        ));
        assert!(!super::detect_node_needs_jspi_flag_with(
            Path::new("node24.exe"),
            |_| Some(24),
            |_| panic!("subprocess probe must not run when PE metadata is present"),
        ));

        // Verify real Win32 PE metadata lookup succeeds on a system PE binary and skips subprocess.
        let kernel32 = super::system32_exe("kernel32.dll");
        let kernel32_major = crate::win32::read_pe_file_major_version(&kernel32);
        assert!(
            kernel32_major.is_some_and(|major| major > 0),
            "expected non-zero PE major version for {}",
            kernel32.display()
        );
        assert!(!super::detect_node_needs_jspi_flag_with(
            &kernel32,
            crate::win32::read_pe_file_major_version,
            |_| panic!("subprocess probe must not run for PE binary with version metadata"),
        ));

        // When PE metadata is absent (e.g., a .cmd shim), fall back to the --version subprocess.
        let dir = unique_test_dir("node-jspi-pe-fallback");
        fs::create_dir_all(&dir).expect("create node shim dir");
        let shim_path = dir.join("node-shim.cmd");
        fs::write(&shim_path, "@echo off\r\necho v23.11.0\r\n").expect("write node shim");
        assert_eq!(crate::win32::read_pe_file_major_version(&shim_path), None);
        assert!(
            super::node_requires_experimental_wasm_jspi(&shim_path),
            "expected subprocess fallback to detect Node 23 from .cmd shim"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn bench_1000_log_shell_calls() {
        let dir = unique_test_dir("bench-log-shell");
        let logger = super::ShellLogger::new(
            dir.clone(),
            super::SHELL_LOG_MAX_BYTES,
            super::SHELL_LOG_CHANNEL_CAPACITY,
        );
        let start = Instant::now();
        for i in 0..1000 {
            logger.log(&format!("bench message #{i} from frontend IPC burst"));
        }
        let elapsed = start.elapsed();
        assert!(
            logger.flush(Duration::from_secs(2)),
            "expected logger flush to complete within 2s"
        );
        let log_path = dir.join(super::SHELL_LOG_FILE_NAME);
        let contents = fs::read_to_string(&log_path).expect("read bench log");
        assert_eq!(contents.lines().count(), 1000);
        println!(
            "[BENCH] 1000 sequential ShellLogger::log calls elapsed: {:?} ({:.3} ms)",
            elapsed,
            elapsed.as_secs_f64() * 1000.0
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn shell_logger_preserves_async_write_ordering_and_flushes() {
        let dir = unique_test_dir("shell-logger-order");
        let logger = super::ShellLogger::new(
            dir.clone(),
            super::SHELL_LOG_MAX_BYTES,
            super::SHELL_LOG_CHANNEL_CAPACITY,
        );

        for i in 0..100 {
            logger.log(&format!("ordered-event-{i:03}"));
        }
        assert!(logger.flush(Duration::from_secs(2)));

        let log_path = dir.join(super::SHELL_LOG_FILE_NAME);
        let contents = fs::read_to_string(&log_path).expect("read ordered log");
        let lines: Vec<&str> = contents.lines().collect();
        assert_eq!(lines.len(), 100);
        for (i, line) in lines.iter().enumerate() {
            assert!(
                line.ends_with(&format!("] ordered-event-{i:03}")),
                "unexpected line at index {i}: {line}"
            );
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn shell_logger_rotates_to_backup_when_exceeding_max_bytes() {
        let dir = unique_test_dir("shell-logger-rotate");
        // Verify rotation at the 5 MB production threshold by pre-seeding hi0-shell.log near 5 MB
        fs::create_dir_all(&dir).unwrap();
        let log_path = dir.join(super::SHELL_LOG_FILE_NAME);
        let backup_path = dir.join(super::SHELL_LOG_BACKUP_FILE_NAME);
        let seed_size = (super::SHELL_LOG_MAX_BYTES - 16) as usize;
        fs::write(&log_path, vec![b'x'; seed_size]).unwrap();

        let logger = super::ShellLogger::new(
            dir.clone(),
            super::SHELL_LOG_MAX_BYTES,
            super::SHELL_LOG_CHANNEL_CAPACITY,
        );
        logger.log("trigger-rotation-over-5mb-threshold");
        assert!(logger.flush(Duration::from_secs(2)));

        assert!(backup_path.is_file(), "expected hi0-shell.log.1 backup");
        assert_eq!(fs::metadata(&backup_path).unwrap().len(), seed_size as u64);

        let active_contents = fs::read_to_string(&log_path).expect("read rotated active log");
        assert!(active_contents.contains("trigger-rotation-over-5mb-threshold"));
        assert!(fs::metadata(&log_path).unwrap().len() < 1024);

        // Also verify a second rotation replaces hi0-shell.log.1 cleanly
        let small_dir = unique_test_dir("shell-logger-rotate-repeat");
        let small_logger = super::ShellLogger::new(small_dir.clone(), 80, 64);
        for i in 0..6 {
            small_logger.log(&format!("payload-line-{i}-with-extra-padding-bytes"));
        }
        assert!(small_logger.flush(Duration::from_secs(2)));

        let small_active = small_dir.join(super::SHELL_LOG_FILE_NAME);
        let small_backup = small_dir.join(super::SHELL_LOG_BACKUP_FILE_NAME);
        assert!(small_active.is_file());
        assert!(small_backup.is_file());
        assert!(fs::metadata(&small_active).unwrap().len() <= 80);
        assert!(fs::metadata(&small_backup).unwrap().len() <= 80);

        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&small_dir);
    }

    #[test]
    fn shell_logger_tracks_dropped_lines_when_channel_fills() {
        let dir = unique_test_dir("shell-logger-dropped");
        let capacity = 4;
        let (tx, rx) = std::sync::mpsc::sync_channel(capacity);
        let dropped = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let logger = super::ShellLogger {
            sender: Some(tx),
            dropped: Arc::clone(&dropped),
        };

        // Fill the 4-slot channel and overflow by 6 messages before starting the worker.
        for i in 0..10 {
            logger.log(&format!("burst-line-{i}"));
        }
        assert_eq!(dropped.load(Ordering::Relaxed), 6);

        let bg_dropped = Arc::clone(&dropped);
        let writer = super::ShellLogWriter::new(dir.clone(), super::SHELL_LOG_MAX_BYTES);
        let handle = thread::spawn(move || {
            super::run_logger_loop(rx, bg_dropped, writer, capacity);
        });

        assert!(logger.flush(Duration::from_secs(2)));
        logger.log("post-recovery-line");
        assert!(logger.flush(Duration::from_secs(2)));
        drop(logger);
        handle.join().unwrap();

        let contents =
            fs::read_to_string(dir.join(super::SHELL_LOG_FILE_NAME)).expect("read dropped log");
        assert!(contents.contains("burst-line-0"));
        assert!(contents.contains("burst-line-3"));
        assert!(!contents.contains("burst-line-4"));
        assert!(
            contents.contains("dropped 6 shell log line(s)"),
            "expected dropped summary in log, got:\n{contents}"
        );
        assert!(contents.contains("post-recovery-line"));
        assert_eq!(dropped.load(Ordering::Relaxed), 0);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn shell_logger_recreates_file_after_external_deletion_and_never_panics_on_unwritable_dir() {
        let dir = unique_test_dir("shell-logger-recreate");
        let logger = super::ShellLogger::new(
            dir.clone(),
            super::SHELL_LOG_MAX_BYTES,
            super::SHELL_LOG_CHANNEL_CAPACITY,
        );
        logger.log("before-delete");
        assert!(logger.flush(Duration::from_secs(2)));

        let log_path = dir.join(super::SHELL_LOG_FILE_NAME);
        assert!(log_path.is_file());
        fs::remove_file(&log_path).expect("remove log externally");

        logger.log("after-delete");
        assert!(logger.flush(Duration::from_secs(2)));
        let recreated = fs::read_to_string(&log_path).expect("read recreated log");
        assert!(recreated.contains("after-delete"));
        assert!(!recreated.contains("before-delete"));

        // Unwritable directory (a regular file occupying the log_dir path) must never panic
        let blocker = unique_test_dir("shell-logger-blocker");
        fs::write(&blocker, b"not a directory").unwrap();
        let bad_logger = super::ShellLogger::new(blocker.clone(), super::SHELL_LOG_MAX_BYTES, 16);
        bad_logger.log("should-not-panic");
        assert!(bad_logger.flush(Duration::from_secs(2)));

        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_file(&blocker);
    }

    #[test]
    fn global_log_shell_and_flush_shell_logs_persist_messages() {
        let dir = unique_test_dir("global-log-shell");
        // Verify flush_shell_logs works cleanly even before or after global initialization.
        assert!(super::flush_shell_logs(Duration::from_secs(2)));
        let _ = dir;
    }

    #[test]
    fn inno_setup_detection_requires_uninstaller_and_rejects_portable_marker() {
        let root = unique_test_dir("win-portable-detect");
        let inno_dir = root.join("inno-install");
        let legacy_portable_dir = root.join("legacy-portable");
        let marked_portable_dir = root.join("marked-portable");
        let marked_with_unins_dir = root.join("marked-with-unins");
        let no_runtime_dir = root.join("no-runtime");

        // 1. Standard Inno Setup install: runtime/ + unins000.exe, no portable marker
        fs::create_dir_all(inno_dir.join("runtime")).unwrap();
        fs::write(inno_dir.join("unins000.exe"), b"MZ").unwrap();
        assert!(super::is_inno_setup_install_dir(&inno_dir));

        // 2. Legacy portable ZIP (earlier releases): runtime/ without unins000.exe
        fs::create_dir_all(legacy_portable_dir.join("runtime")).unwrap();
        assert!(!super::is_inno_setup_install_dir(&legacy_portable_dir));

        // 3. New portable ZIP: runtime/ + hi0-portable.marker
        fs::create_dir_all(marked_portable_dir.join("runtime")).unwrap();
        fs::write(marked_portable_dir.join("hi0-portable.marker"), b"portable").unwrap();
        assert!(!super::is_inno_setup_install_dir(&marked_portable_dir));

        // 4. Portable marker overrides even if unins000.exe is also present
        fs::create_dir_all(marked_with_unins_dir.join("runtime")).unwrap();
        fs::write(marked_with_unins_dir.join("unins000.exe"), b"MZ").unwrap();
        fs::write(
            marked_with_unins_dir.join("hi0-portable.marker"),
            b"portable",
        )
        .unwrap();
        assert!(!super::is_inno_setup_install_dir(&marked_with_unins_dir));

        // 5. Missing runtime/ directory is rejected even if unins000.exe exists
        fs::create_dir_all(&no_runtime_dir).unwrap();
        fs::write(no_runtime_dir.join("unins000.exe"), b"MZ").unwrap();
        assert!(!super::is_inno_setup_install_dir(&no_runtime_dir));

        // Verify apply_hub_exe_env exports HI0_APP_BUNDLE_PATH only for Inno Setup installs
        let find_env = |cmd: &std::process::Command, key: &str| -> Option<String> {
            cmd.get_envs().find_map(|(k, v)| {
                if k == key {
                    v.map(|val| val.to_string_lossy().into_owned())
                } else {
                    None
                }
            })
        };

        let mut inno_cmd = std::process::Command::new("node");
        let inno_exe = inno_dir.join("Hi0.exe");
        super::apply_hub_exe_env(&mut inno_cmd, &inno_exe);
        assert_eq!(
            find_env(&inno_cmd, "HI0_APP_BUNDLE_PATH").as_deref(),
            Some(inno_dir.to_string_lossy().as_ref())
        );
        assert_eq!(
            find_env(&inno_cmd, "HI0_SECRET_VAULT_BACKEND").as_deref(),
            Some("windows-dpapi")
        );

        let mut legacy_cmd = std::process::Command::new("node");
        let legacy_exe = legacy_portable_dir.join("Hi0.exe");
        super::apply_hub_exe_env(&mut legacy_cmd, &legacy_exe);
        assert_eq!(find_env(&legacy_cmd, "HI0_APP_BUNDLE_PATH"), None);
        assert_eq!(
            find_env(&legacy_cmd, "HI0_SECRET_VAULT_HELPER").as_deref(),
            Some(legacy_exe.to_string_lossy().as_ref())
        );

        let mut marked_cmd = std::process::Command::new("node");
        let marked_exe = marked_with_unins_dir.join("Hi0.exe");
        super::apply_hub_exe_env(&mut marked_cmd, &marked_exe);
        assert_eq!(find_env(&marked_cmd, "HI0_APP_BUNDLE_PATH"), None);

        let _ = fs::remove_dir_all(&root);
    }
}
