use std::env;
use std::fmt;
use std::fs;
use std::io::{ErrorKind, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

use crate::runtime::{
    app_data_dir, log_shell, prepare_staged_updater_runner, strip_win_verbatim_prefix,
    windows_updates_root_dir,
};

#[cfg(windows)]
const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;

const SHELL_PID_SYNC_TIMEOUT: Duration = Duration::from_millis(1500);
const HANDOFF_MAX_AGE_MS: u64 = 300_000;
const HANDOFF_MAX_FUTURE_SKEW_MS: u64 = 60_000;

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

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreparedUpdateHandoff {
    pub handoff: ValidatedUpdateHandoff,
    pub runner: PreparedUpdateRunner,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UpdateHandoffError {
    MissingFile {
        path: PathBuf,
    },
    ReadFailed {
        path: PathBuf,
        reason: String,
    },
    MalformedJson {
        reason: String,
    },
    ShellPidMismatch {
        expected: u32,
        actual: Option<u32>,
    },
    MissingCreatedAt,
    Expired {
        created_at: u64,
        now_ms: u64,
    },
    FutureTimestamp {
        created_at: u64,
        now_ms: u64,
    },
    InvalidStagingDirName {
        path: PathBuf,
    },
    StagingDirNotDirectory {
        path: PathBuf,
    },
    InvalidStagedExeName {
        path: PathBuf,
    },
    StagedExeNotFile {
        path: PathBuf,
    },
    CanonicalizeFailed {
        label: &'static str,
        path: PathBuf,
        reason: String,
    },
    StagingDirOutsideUpdatesRoot {
        staging_root: PathBuf,
        updates_root: PathBuf,
    },
    StagedExeOutsideStagingDir {
        staged_exe: PathBuf,
        staging_root: PathBuf,
    },
    TargetInstallDirNotDirectory {
        path: PathBuf,
    },
    TargetInstallDirMissingShellExe {
        path: PathBuf,
    },
}

impl fmt::Display for UpdateHandoffError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingFile { path } => {
                write!(f, "pending update handoff file not found: {}", path.display())
            }
            Self::ReadFailed { path, reason } => {
                write!(
                    f,
                    "failed to read pending update handoff {}: {reason}",
                    path.display()
                )
            }
            Self::MalformedJson { reason } => {
                write!(f, "malformed pending update handoff JSON: {reason}")
            }
            Self::ShellPidMismatch { expected, actual } => {
                write!(
                    f,
                    "pending update handoff shell_pid mismatch (expected {expected}, got {actual:?})"
                )
            }
            Self::MissingCreatedAt => write!(f, "pending update handoff missing createdAt"),
            Self::Expired { created_at, now_ms } => write!(
                f,
                "pending update handoff expired (age {}ms > {HANDOFF_MAX_AGE_MS}ms)",
                now_ms.saturating_sub(*created_at)
            ),
            Self::FutureTimestamp { created_at, now_ms } => write!(
                f,
                "pending update handoff createdAt is too far in the future ({created_at} > {now_ms} + {HANDOFF_MAX_FUTURE_SKEW_MS})"
            ),
            Self::InvalidStagingDirName { path } => write!(
                f,
                "pending update staging directory has unexpected name: {}",
                path.display()
            ),
            Self::StagingDirNotDirectory { path } => write!(
                f,
                "pending update staging directory is missing or not a regular directory: {}",
                path.display()
            ),
            Self::InvalidStagedExeName { path } => write!(
                f,
                "pending update staged installer has unexpected filename: {}",
                path.display()
            ),
            Self::StagedExeNotFile { path } => write!(
                f,
                "pending update staged installer is missing or not a regular file: {}",
                path.display()
            ),
            Self::CanonicalizeFailed {
                label,
                path,
                reason,
            } => write!(
                f,
                "failed to canonicalize {label} ({}): {reason}",
                path.display()
            ),
            Self::StagingDirOutsideUpdatesRoot {
                staging_root,
                updates_root,
            } => write!(
                f,
                "staging directory {} is not contained under updates root {}",
                staging_root.display(),
                updates_root.display()
            ),
            Self::StagedExeOutsideStagingDir {
                staged_exe,
                staging_root,
            } => write!(
                f,
                "staged installer {} is not contained under staging directory {}",
                staged_exe.display(),
                staging_root.display()
            ),
            Self::TargetInstallDirNotDirectory { path } => write!(
                f,
                "target install directory is missing or not a regular directory: {}",
                path.display()
            ),
            Self::TargetInstallDirMissingShellExe { path } => write!(
                f,
                "target install directory does not contain Hi0.exe: {}",
                path.display()
            ),
        }
    }
}

impl std::error::Error for UpdateHandoffError {}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum QuitForUpdatePrepError {
    Handoff(UpdateHandoffError),
    PrepareRunner(String),
}

impl fmt::Display for QuitForUpdatePrepError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Handoff(err) => write!(f, "{err}"),
            Self::PrepareRunner(reason) => {
                write!(f, "failed to prepare staged updater runner: {reason}")
            }
        }
    }
}

pub fn resolve_pending_update_handoff_path(
    hi0_data_dir: Option<&str>,
    fallback_app_data: &Path,
) -> PathBuf {
    if let Some(raw) = hi0_data_dir {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join("pending-update.json");
        }
    }
    fallback_app_data.join("pending-update.json")
}

pub fn pending_update_handoff_path() -> PathBuf {
    let env_dir = env::var("HI0_DATA_DIR").ok();
    resolve_pending_update_handoff_path(env_dir.as_deref(), &app_data_dir())
}

pub fn validate_pending_update_handoff(
    raw_json: &str,
    expected_shell_pid: u32,
    updates_root: &Path,
    now_ms: u64,
) -> Result<ValidatedUpdateHandoff, UpdateHandoffError> {
    let parsed: PendingUpdateHandoff =
        serde_json::from_str(raw_json.trim()).map_err(|err| UpdateHandoffError::MalformedJson {
            reason: err.to_string(),
        })?;
    if parsed.shell_pid != Some(expected_shell_pid) {
        return Err(UpdateHandoffError::ShellPidMismatch {
            expected: expected_shell_pid,
            actual: parsed.shell_pid,
        });
    }
    let created_at = parsed
        .created_at
        .ok_or(UpdateHandoffError::MissingCreatedAt)?;
    if now_ms.saturating_sub(created_at) > HANDOFF_MAX_AGE_MS {
        return Err(UpdateHandoffError::Expired { created_at, now_ms });
    }
    if created_at > now_ms.saturating_add(HANDOFF_MAX_FUTURE_SKEW_MS) {
        return Err(UpdateHandoffError::FutureTimestamp { created_at, now_ms });
    }

    let staging_root_dir = PathBuf::from(parsed.staging_root_dir.trim());
    let staging_dir_name = staging_root_dir
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| UpdateHandoffError::InvalidStagingDirName {
            path: staging_root_dir.clone(),
        })?;
    if !staging_dir_name
        .to_ascii_lowercase()
        .starts_with("hi0-win-update-stage-")
    {
        return Err(UpdateHandoffError::InvalidStagingDirName {
            path: staging_root_dir,
        });
    }
    let staging_meta = fs::symlink_metadata(&staging_root_dir).map_err(|_| {
        UpdateHandoffError::StagingDirNotDirectory {
            path: staging_root_dir.clone(),
        }
    })?;
    if !staging_meta.file_type().is_dir() {
        return Err(UpdateHandoffError::StagingDirNotDirectory {
            path: staging_root_dir,
        });
    }

    let staged_exe_path = PathBuf::from(parsed.staged_exe_path.trim());
    let exe_name = staged_exe_path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| UpdateHandoffError::InvalidStagedExeName {
            path: staged_exe_path.clone(),
        })?
        .to_ascii_lowercase();
    if !exe_name.starts_with("hi0-") || !exe_name.ends_with(".exe") {
        return Err(UpdateHandoffError::InvalidStagedExeName {
            path: staged_exe_path,
        });
    }
    let exe_meta = fs::symlink_metadata(&staged_exe_path).map_err(|_| {
        UpdateHandoffError::StagedExeNotFile {
            path: staged_exe_path.clone(),
        }
    })?;
    if !exe_meta.file_type().is_file() {
        return Err(UpdateHandoffError::StagedExeNotFile {
            path: staged_exe_path,
        });
    }

    let canon_updates_root =
        fs::canonicalize(updates_root).map_err(|err| UpdateHandoffError::CanonicalizeFailed {
            label: "updates_root",
            path: updates_root.to_path_buf(),
            reason: err.to_string(),
        })?;
    let canon_staging_root = fs::canonicalize(&staging_root_dir).map_err(|err| {
        UpdateHandoffError::CanonicalizeFailed {
            label: "staging_root_dir",
            path: staging_root_dir.clone(),
            reason: err.to_string(),
        }
    })?;
    let canon_staged_exe = fs::canonicalize(&staged_exe_path).map_err(|err| {
        UpdateHandoffError::CanonicalizeFailed {
            label: "staged_exe_path",
            path: staged_exe_path.clone(),
            reason: err.to_string(),
        }
    })?;
    if canon_staging_root == canon_updates_root
        || !canon_staging_root.starts_with(&canon_updates_root)
    {
        return Err(UpdateHandoffError::StagingDirOutsideUpdatesRoot {
            staging_root: canon_staging_root,
            updates_root: canon_updates_root,
        });
    }
    if !canon_staged_exe.starts_with(&canon_staging_root) {
        return Err(UpdateHandoffError::StagedExeOutsideStagingDir {
            staged_exe: canon_staged_exe,
            staging_root: canon_staging_root,
        });
    }

    let target_install_dir = PathBuf::from(parsed.target_install_dir.trim());
    let target_meta = fs::symlink_metadata(&target_install_dir).map_err(|_| {
        UpdateHandoffError::TargetInstallDirNotDirectory {
            path: target_install_dir.clone(),
        }
    })?;
    if !target_meta.file_type().is_dir() {
        return Err(UpdateHandoffError::TargetInstallDirNotDirectory {
            path: target_install_dir,
        });
    }
    if !target_install_dir.join("Hi0.exe").is_file() {
        return Err(UpdateHandoffError::TargetInstallDirMissingShellExe {
            path: target_install_dir,
        });
    }
    let canon_target_dir = fs::canonicalize(&target_install_dir).map_err(|err| {
        UpdateHandoffError::CanonicalizeFailed {
            label: "target_install_dir",
            path: target_install_dir.clone(),
            reason: err.to_string(),
        }
    })?;

    Ok(ValidatedUpdateHandoff {
        staged_exe_path: strip_win_verbatim_prefix(&canon_staged_exe),
        staging_root_dir: strip_win_verbatim_prefix(&canon_staging_root),
        target_install_dir: strip_win_verbatim_prefix(&canon_target_dir),
        shell_pid: expected_shell_pid,
        created_at,
    })
}

pub fn consume_pending_update_handoff_from<L>(
    handoff_path: &Path,
    expected_shell_pid: u32,
    updates_root: &Path,
    now_ms: u64,
    mut log: L,
) -> Result<ValidatedUpdateHandoff, UpdateHandoffError>
where
    L: FnMut(&str),
{
    let raw = match fs::read_to_string(handoff_path) {
        Ok(content) => content,
        Err(err) if err.kind() == ErrorKind::NotFound => {
            let handoff_err = UpdateHandoffError::MissingFile {
                path: handoff_path.to_path_buf(),
            };
            log(&format!("update handoff rejected: {handoff_err}"));
            return Err(handoff_err);
        }
        Err(err) => {
            let handoff_err = UpdateHandoffError::ReadFailed {
                path: handoff_path.to_path_buf(),
                reason: err.to_string(),
            };
            log(&format!("update handoff rejected: {handoff_err}"));
            let _ = fs::remove_file(handoff_path);
            return Err(handoff_err);
        }
    };

    let result = validate_pending_update_handoff(&raw, expected_shell_pid, updates_root, now_ms);
    if let Err(ref err) = result {
        log(&format!("update handoff rejected: {err}"));
    }
    let _ = fs::remove_file(handoff_path);
    result
}

pub fn consume_pending_update_handoff() -> Result<ValidatedUpdateHandoff, UpdateHandoffError> {
    let handoff_path = pending_update_handoff_path();
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    consume_pending_update_handoff_from(
        &handoff_path,
        std::process::id(),
        &windows_updates_root_dir(),
        now_ms,
        log_shell,
    )
}

pub fn prepare_quit_for_update_with<C, P, L>(
    consume_fn: C,
    prepare_fn: P,
    mut log: L,
) -> Result<PreparedUpdateHandoff, QuitForUpdatePrepError>
where
    C: FnOnce() -> Result<ValidatedUpdateHandoff, UpdateHandoffError>,
    P: FnOnce(&ValidatedUpdateHandoff) -> std::io::Result<PreparedUpdateRunner>,
    L: FnMut(&str),
{
    let handoff = consume_fn().map_err(QuitForUpdatePrepError::Handoff)?;
    let runner = prepare_fn(&handoff).map_err(|err| {
        let reason = err.to_string();
        log(&format!(
            "failed to prepare staged updater runner: {reason}"
        ));
        QuitForUpdatePrepError::PrepareRunner(reason)
    })?;
    Ok(PreparedUpdateHandoff { handoff, runner })
}

pub fn prepare_quit_for_update() -> Result<PreparedUpdateHandoff, QuitForUpdatePrepError> {
    prepare_quit_for_update_with(
        consume_pending_update_handoff,
        prepare_staged_updater_runner,
        log_shell,
    )
}

pub fn format_pre_teardown_update_error_dialog(
    locale: &str,
    detail: &str,
) -> (&'static str, String) {
    if locale.starts_with("zh") {
        (
            "Hi0 Computer 无法应用更新",
            format!(
                "未能验证或准备更新程序，本次更新已取消，当前应用将继续运行。\n\n原因：{detail}\n\n请稍后重新检查并重试更新。"
            ),
        )
    } else {
        (
            "Hi0 Computer Could Not Apply Update",
            format!(
                "The pending update could not be validated or prepared, so Hi0 Computer stayed open.\n\nReason: {detail}\n\nPlease retry the update from Settings."
            ),
        )
    }
}

pub fn format_post_teardown_spawn_error_dialog(
    locale: &str,
    detail: &str,
) -> (&'static str, String) {
    if locale.starts_with("zh") {
        (
            "Hi0 Computer 更新启动失败",
            format!(
                "未能启动更新程序 hi0-updater.exe：\n{detail}\n\n可能是安全软件拦截了更新程序。\n\n是否立即重新启动 Hi0 Computer？"
            ),
        )
    } else {
        (
            "Hi0 Computer Update Failed to Start",
            format!(
                "Failed to launch hi0-updater.exe:\n{detail}\n\nSecurity software may have blocked the updater.\n\nRelaunch Hi0 Computer now?"
            ),
        )
    }
}

pub fn relaunch_hi0_non_elevated(target_install_dir: &Path) -> std::io::Result<()> {
    let clean_dir = strip_win_verbatim_prefix(target_install_dir);
    let candidate = clean_dir.join("Hi0.exe");
    let (hi0_exe, work_dir) = if candidate.is_file() {
        (candidate, clean_dir)
    } else if let Ok(current) = env::current_exe() {
        let dir = current
            .parent()
            .map(strip_win_verbatim_prefix)
            .unwrap_or(clean_dir);
        (strip_win_verbatim_prefix(&current), dir)
    } else {
        (candidate, clean_dir)
    };
    let mut cmd = Command::new(&hi0_exe);
    cmd.arg("--show-window")
        .current_dir(&work_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NEW_PROCESS_GROUP);
    }
    cmd.spawn()?;
    Ok(())
}

pub fn complete_quit_for_update_after_teardown_with<S, L, D, R>(
    prepared: &PreparedUpdateHandoff,
    locale: &str,
    spawn_fn: S,
    mut log: L,
    dialog_fn: D,
    relaunch_fn: R,
) where
    S: FnOnce(&PreparedUpdateRunner) -> std::io::Result<()>,
    L: FnMut(&str),
    D: FnOnce(&str, &str) -> bool,
    R: FnOnce(&Path) -> std::io::Result<()>,
{
    match spawn_fn(&prepared.runner) {
        Ok(()) => log(&format!(
            "spawned detached updater runner {}",
            prepared.runner.runner_exe_path.display()
        )),
        Err(err) => {
            let detail = err.to_string();
            log(&format!(
                "failed to spawn detached updater runner {}: {detail}",
                prepared.runner.runner_exe_path.display()
            ));
            let (title, msg) = format_post_teardown_spawn_error_dialog(locale, &detail);
            if dialog_fn(title, &msg) {
                if let Err(relaunch_err) = relaunch_fn(&prepared.handoff.target_install_dir) {
                    log(&format!(
                        "failed to relaunch Hi0.exe at {}: {relaunch_err}",
                        prepared
                            .handoff
                            .target_install_dir
                            .join("Hi0.exe")
                            .display()
                    ));
                } else {
                    log("relaunched Hi0.exe after updater spawn failure");
                }
            }
        }
    }
}

pub fn sync_shell_pid_with_hub(
    port: u16,
    session_token: &str,
    shell_pid: u32,
) -> Result<(), String> {
    let deadline = Instant::now() + SHELL_PID_SYNC_TIMEOUT;
    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    let mut stream = TcpStream::connect_timeout(&addr, SHELL_PID_SYNC_TIMEOUT)
        .map_err(|err| format!("connect failed: {err}"))?;
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Err("sync timed out".to_string());
    }
    let _ = stream.set_read_timeout(Some(remaining));
    let _ = stream.set_write_timeout(Some(remaining));

    let body = format!("{{\"shellPid\":{shell_pid}}}");
    let token_header = if session_token.trim().is_empty() {
        String::new()
    } else {
        format!("X-Hi0-Session-Token: {}\r\n", session_token.trim())
    };
    let req = format!(
        "POST /api/system/shell-pid HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n{token_header}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream
        .write_all(req.as_bytes())
        .map_err(|err| format!("write failed: {err}"))?;
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Err("sync timed out".to_string());
    }
    let _ = stream.set_read_timeout(Some(remaining));
    let mut response = String::new();
    let _ = stream.read_to_string(&mut response);
    if response.starts_with("HTTP/1.1 200") || response.starts_with("HTTP/1.0 200") {
        return Ok(());
    }
    let status_line = response.lines().next().unwrap_or("empty response");
    Err(format!("unexpected status: {status_line}"))
}

pub fn sync_reused_hub_shell_pid(port: u16, session_token: &str, shell_owns_hub: bool) -> bool {
    if shell_owns_hub {
        return true;
    }
    let pid = std::process::id();
    match sync_shell_pid_with_hub(port, session_token, pid) {
        Ok(()) => {
            log_shell(&format!(
                "synced shell_pid={pid} with reused Hub on port {port}"
            ));
            true
        }
        Err(err) => {
            log_shell(&format!(
                "reused Hi0 Hub on port {port} failed shell_pid sync ({err}); reclaiming port"
            ));
            crate::runtime::terminate_stale_hub_on_port(port);
            false
        }
    }
}

#[cfg(test)]
#[path = "update_handoff_tests.rs"]
mod tests;
