#![cfg_attr(windows, windows_subsystem = "windows")]

//! Dedicated Windows in-app update handoff runner (`hi0-updater.exe`).
//!
//! Lifecycle:
//! 1. `Hi0.exe` validates `pending-update.json`, copies `hi0-updater.exe` into the
//!    staging folder, shuts down Hub (dropping `JobObjectGuard`), and spawns the
//!    staged `hi0-updater.exe --manifest <path>` with `CREATE_BREAKAWAY_FROM_JOB`.
//! 2. `hi0-updater.exe` waits for `shellPid` (`Hi0.exe`) to exit cleanly.
//! 3. `hi0-updater.exe` launches the verified Inno Setup installer via
//!    `ShellExecuteExW` with verb `"open"` (never `"runas"`) and
//!    `SEE_MASK_NOCLOSEPROCESS`, allowing Windows to show a single UAC prompt while
//!    preserving the non-elevated caller token for Inno Setup's `runasoriginaluser`.
//! 4. `hi0-updater.exe` waits on the installer process handle and inspects both
//!    `ShellExecuteExW` errors (including `ERROR_CANCELLED`) and `GetExitCodeProcess`.
//! 5. On UAC cancel, launch failure, or non-zero exit code, it appends timestamped
//!    details to `%LOCALAPPDATA%\Hi0\logs\update.log` and relaunches
//!    `{targetInstallDir}\Hi0.exe --show-window` as the current non-elevated user.
//! 6. It removes staged files and schedules detached self-cleanup of the copied
//!    `hi0-updater.exe` and staging directory.

use std::env;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Deserialize;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[cfg(windows)]
const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;

/// Win32 `ERROR_CANCELLED` (1223): returned by `ShellExecuteExW` when the user cancels UAC.
pub const WIN32_ERROR_CANCELLED: u32 = 1223;
/// Maximum time (5 minutes) `hi0-updater.exe` waits for the silent Inno Setup installer before
/// timing out and exiting without relaunching `Hi0.exe` or deleting staging files (allowing a slow
/// elevated installer to finish cleanly and relaunch via `/RELAUNCH`).
pub const INSTALLER_WAIT_TIMEOUT_MS: u32 = 300_000;
/// Win32 `WAIT_OBJECT_0` (0x00000000): waited process exited before timeout.
pub const WIN32_WAIT_OBJECT_0: u32 = 0x0000_0000;
/// Win32 `WAIT_TIMEOUT` (0x00000102): waited process did not exit within timeout.
pub const WIN32_WAIT_TIMEOUT: u32 = 0x0000_0102;

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateHandoffManifest {
    pub staged_exe_path: String,
    pub staging_root_dir: String,
    pub target_install_dir: String,
    #[serde(default)]
    pub shell_pid: Option<u32>,
    #[serde(default)]
    pub created_at: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InstallerOutcome {
    Succeeded,
    UserCancelled { win32_error: u32 },
    LaunchFailed { win32_error: u32 },
    MissingInstaller,
    NonZeroExit { exit_code: u32 },
    TimedOut { timeout_ms: u32 },
}

impl InstallerOutcome {
    pub fn needs_recovery_relaunch(&self) -> bool {
        !matches!(
            self,
            InstallerOutcome::Succeeded | InstallerOutcome::TimedOut { .. }
        )
    }

    pub fn should_cleanup_staging(&self) -> bool {
        !matches!(self, InstallerOutcome::TimedOut { .. })
    }

    pub fn format_log_message(&self, staged_exe: &Path) -> String {
        match self {
            InstallerOutcome::Succeeded => format!(
                "Update installer completed successfully (exit_code=0): {}",
                staged_exe.display()
            ),
            InstallerOutcome::UserCancelled { win32_error } => format!(
                "Update cancelled at UAC prompt (ERROR_CANCELLED, win32={win32_error}) for {}; relaunching previous Hi0.exe",
                staged_exe.display()
            ),
            InstallerOutcome::LaunchFailed { win32_error } => format!(
                "Failed to launch update installer via ShellExecuteExW (win32={win32_error}) for {}; relaunching previous Hi0.exe",
                staged_exe.display()
            ),
            InstallerOutcome::MissingInstaller => format!(
                "Staged update installer missing at {}; relaunching previous Hi0.exe",
                staged_exe.display()
            ),
            InstallerOutcome::NonZeroExit { exit_code } => format!(
                "Update installer exited with non-zero code {exit_code} for {}; relaunching previous Hi0.exe",
                staged_exe.display()
            ),
            InstallerOutcome::TimedOut { timeout_ms } => format!(
                "Update installer timed out after {}s ({timeout_ms}ms) for {}; installer may still be running, skipping recovery relaunch and staging cleanup",
                timeout_ms / 1000,
                staged_exe.display()
            ),
        }
    }
}

pub fn classify_installer_wait_result(
    wait_result: u32,
    exit_code: Option<u32>,
    last_error: u32,
    timeout_ms: u32,
) -> InstallerOutcome {
    if wait_result == WIN32_WAIT_TIMEOUT {
        return InstallerOutcome::TimedOut { timeout_ms };
    }
    if wait_result != WIN32_WAIT_OBJECT_0 {
        return InstallerOutcome::LaunchFailed {
            win32_error: last_error,
        };
    }
    match exit_code {
        Some(0) => InstallerOutcome::Succeeded,
        Some(code) => InstallerOutcome::NonZeroExit { exit_code: code },
        None => InstallerOutcome::LaunchFailed {
            win32_error: last_error,
        },
    }
}

/// Strip Windows verbatim prefix (`\\?\` or `\\?\UNC\`) so paths are accepted by
/// `ShellExecuteExW`, Inno Setup `/DIR="..."`, and `cmd.exe`.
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

/// Build Inno Setup silent command-line parameters without pre-elevation.
pub fn build_inno_setup_parameters(target_install_dir: &str) -> String {
    let normalized = strip_win_verbatim_prefix(Path::new(target_install_dir.trim()));
    let clean_dir = normalized
        .to_string_lossy()
        .trim_end_matches(['\\', '/'])
        .replace('"', "");
    format!("/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP- /DIR=\"{clean_dir}\" /RELAUNCH")
}

/// Resolve `%LOCALAPPDATA%\Hi0\logs\update.log` with sensible fallbacks.
pub fn resolve_update_log_path() -> PathBuf {
    if let Ok(local_app_data) = env::var("LOCALAPPDATA") {
        let trimmed = local_app_data.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed)
                .join("Hi0")
                .join("logs")
                .join("update.log");
        }
    }
    if let Ok(home) = env::var("USERPROFILE").or_else(|_| env::var("HOME")) {
        let trimmed = home.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed)
                .join("AppData")
                .join("Local")
                .join("Hi0")
                .join("logs")
                .join("update.log");
        }
    }
    env::temp_dir().join("Hi0").join("logs").join("update.log")
}

/// Format a Unix timestamp in seconds as an ISO-8601 UTC string (`YYYY-MM-DDTHH:MM:SSZ`).
pub fn format_utc_timestamp(unix_secs: u64) -> String {
    let days = (unix_secs / 86_400) as i64;
    let secs_of_day = unix_secs % 86_400;
    let hour = secs_of_day / 3_600;
    let minute = (secs_of_day % 3_600) / 60;
    let second = secs_of_day % 60;

    // Howard Hinnant's civil_from_days algorithm (epoch 1970-01-01)
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };

    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}Z")
}

pub fn append_update_log_at(log_path: &Path, message: &str) {
    if let Some(parent) = log_path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let ts_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let ts = format_utc_timestamp(ts_secs);
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(log_path) {
        let _ = writeln!(file, "[{ts}] {message}");
    }
}

fn append_update_log(message: &str) {
    append_update_log_at(&resolve_update_log_path(), message);
}

pub fn parse_manifest_arg(args: &[String]) -> Option<PathBuf> {
    let mut iter = args.iter().skip(1);
    while let Some(arg) = iter.next() {
        if arg == "--manifest" {
            return iter.next().map(PathBuf::from);
        }
        if let Some(val) = arg.strip_prefix("--manifest=") {
            if !val.trim().is_empty() {
                return Some(PathBuf::from(val));
            }
        }
    }
    None
}

#[cfg(windows)]
fn system_root_dir() -> PathBuf {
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

#[cfg(windows)]
fn to_wide_null(s: &str) -> Vec<u16> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    OsStr::new(s)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

#[cfg(windows)]
fn wait_for_shell_exit(shell_pid: Option<u32>) {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{
        OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE,
    };

    let Some(pid) = shell_pid.filter(|&p| p > 1) else {
        return;
    };
    unsafe {
        let handle = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
        if handle.is_null() {
            return;
        }
        // Wait up to 30 seconds for Hi0.exe to release its mutex and exit cleanly
        let _ = WaitForSingleObject(handle, 30_000);
        CloseHandle(handle);
    }
}

#[cfg(not(windows))]
fn wait_for_shell_exit(_shell_pid: Option<u32>) {}

#[cfg(windows)]
fn run_staged_installer(
    staged_exe_path: &Path,
    staging_root_dir: &Path,
    target_install_dir: &str,
) -> InstallerOutcome {
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_CANCELLED, INVALID_HANDLE_VALUE, WAIT_OBJECT_0,
        WAIT_TIMEOUT,
    };
    use windows_sys::Win32::System::Threading::{GetExitCodeProcess, WaitForSingleObject};
    use windows_sys::Win32::UI::Shell::{
        ShellExecuteExW, SEE_MASK_FLAG_NO_UI, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_HIDE;

    if !staged_exe_path.is_file() {
        return InstallerOutcome::MissingInstaller;
    }

    let clean_exe = strip_win_verbatim_prefix(staged_exe_path);
    let clean_dir = strip_win_verbatim_prefix(staging_root_dir);
    let params = build_inno_setup_parameters(target_install_dir);

    // IMPORTANT: Verb MUST be "open" (never "runas"). Inno Setup declares
    // PrivilegesRequired=admin, so Windows triggers a single UAC prompt while
    // preserving our non-elevated token for `runasoriginaluser` relaunch.
    let wide_verb = to_wide_null("open");
    let wide_file = to_wide_null(&clean_exe.to_string_lossy());
    let wide_params = to_wide_null(&params);
    let wide_dir = to_wide_null(&clean_dir.to_string_lossy());

    let mut sei: SHELLEXECUTEINFOW = unsafe { std::mem::zeroed() };
    sei.cbSize = std::mem::size_of::<SHELLEXECUTEINFOW>() as u32;
    sei.fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_FLAG_NO_UI;
    sei.lpVerb = wide_verb.as_ptr();
    sei.lpFile = wide_file.as_ptr();
    sei.lpParameters = wide_params.as_ptr();
    sei.lpDirectory = wide_dir.as_ptr();
    sei.nShow = SW_HIDE;

    let ok = unsafe { ShellExecuteExW(&mut sei) };
    if ok == 0 {
        let err = unsafe { GetLastError() };
        if err == ERROR_CANCELLED {
            return InstallerOutcome::UserCancelled { win32_error: err };
        }
        return InstallerOutcome::LaunchFailed { win32_error: err };
    }

    if sei.hProcess.is_null() || sei.hProcess == INVALID_HANDLE_VALUE {
        return InstallerOutcome::LaunchFailed { win32_error: 0 };
    }

    let wait_result = unsafe { WaitForSingleObject(sei.hProcess, INSTALLER_WAIT_TIMEOUT_MS) };
    let (exit_code_opt, last_error) = if wait_result == WAIT_OBJECT_0 {
        let mut exit_code: u32 = 1;
        let got_code = unsafe { GetExitCodeProcess(sei.hProcess, &mut exit_code) };
        if got_code == 0 {
            (None, unsafe { GetLastError() })
        } else {
            (Some(exit_code), 0)
        }
    } else if wait_result == WAIT_TIMEOUT {
        (None, 0)
    } else {
        (None, unsafe { GetLastError() })
    };
    unsafe {
        CloseHandle(sei.hProcess);
    }
    classify_installer_wait_result(
        wait_result,
        exit_code_opt,
        last_error,
        INSTALLER_WAIT_TIMEOUT_MS,
    )
}

#[cfg(not(windows))]
fn run_staged_installer(
    staged_exe_path: &Path,
    _staging_root_dir: &Path,
    _target_install_dir: &str,
) -> InstallerOutcome {
    if !staged_exe_path.is_file() {
        return InstallerOutcome::MissingInstaller;
    }
    InstallerOutcome::Succeeded
}

fn relaunch_hi0_non_elevated(target_install_dir: &Path) -> std::io::Result<()> {
    let clean_dir = strip_win_verbatim_prefix(target_install_dir);
    let hi0_exe = clean_dir.join("Hi0.exe");
    let mut cmd = Command::new(&hi0_exe);
    cmd.arg("--show-window")
        .current_dir(&clean_dir)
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

/// Build the raw command-line argument passed to `cmd.exe /D /S /C` for detached
/// self-cleanup of `hi0-updater.exe` and its staging directory.
///
/// Wrapped in outer double quotes so `cmd.exe /S /C` strips the outer pair and
/// preserves the inner quotes around `%HI0_CLEANUP_EXE%` and `%HI0_CLEANUP_DIR%`
/// without Rust's Windows argument escaping turning them into literal `\"`.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn build_self_delete_cmd_raw_arg() -> &'static str {
    "\"ping -n 3 127.0.0.1 >nul & del /F /Q \"%HI0_CLEANUP_EXE%\" >nul 2>&1 & rmdir /S /Q \"%HI0_CLEANUP_DIR%\" >nul 2>&1\""
}

#[cfg(windows)]
fn spawn_self_delete_command(
    cleanup_exe: &Path,
    cleanup_dir: &Path,
) -> std::io::Result<std::process::Child> {
    let system_root = system_root_dir();
    let cmd_exe = system_root.join("System32").join("cmd.exe");
    Command::new(cmd_exe)
        .args(["/D", "/S", "/C"])
        .raw_arg(build_self_delete_cmd_raw_arg())
        .current_dir(&system_root)
        .env("HI0_CLEANUP_EXE", cleanup_exe)
        .env("HI0_CLEANUP_DIR", cleanup_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP)
        .spawn()
}

/// Remove staged installer and manifest immediately, and schedule self-cleanup
/// of the copied `hi0-updater.exe` and `staging_root_dir` if we are running from
/// inside `staging_root_dir`.
fn cleanup_staging_and_schedule_self_delete(
    staged_exe_path: &Path,
    manifest_path: &Path,
    staging_root_dir: &Path,
) {
    let _ = fs::remove_file(staged_exe_path);
    let _ = fs::remove_file(manifest_path);

    // Best-effort removal of any remaining files inside staging_root_dir
    if let Ok(entries) = fs::read_dir(staging_root_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() {
                let _ = fs::remove_dir_all(&p);
            } else {
                let _ = fs::remove_file(&p);
            }
        }
    }
    let _ = fs::remove_dir_all(staging_root_dir);

    #[cfg(windows)]
    {
        if let Ok(current_exe) = env::current_exe() {
            let canon_cur = fs::canonicalize(&current_exe).ok();
            let canon_stage = fs::canonicalize(staging_root_dir).ok();
            if let (Some(cur), Some(stage)) = (canon_cur, canon_stage) {
                // Only schedule self-delete when running from inside the staging directory
                // so we never delete an installed copy of hi0-updater.exe.
                if cur.starts_with(&stage) {
                    let clean_cur = strip_win_verbatim_prefix(&cur);
                    let clean_stage = strip_win_verbatim_prefix(&stage);
                    let _ = spawn_self_delete_command(&clean_cur, &clean_stage);
                }
            }
        }
    }
}

fn main() {
    let args: Vec<String> = env::args().collect();
    let Some(manifest_path) = parse_manifest_arg(&args) else {
        append_update_log("hi0-updater invoked without --manifest argument");
        return;
    };

    let raw = match fs::read_to_string(&manifest_path) {
        Ok(content) => content,
        Err(err) => {
            append_update_log(&format!(
                "Failed to read update handoff manifest {}: {err}",
                manifest_path.display()
            ));
            return;
        }
    };

    let manifest: UpdateHandoffManifest = match serde_json::from_str(raw.trim()) {
        Ok(parsed) => parsed,
        Err(err) => {
            append_update_log(&format!(
                "Failed to parse update handoff manifest {}: {err}",
                manifest_path.display()
            ));
            return;
        }
    };

    let staged_exe_path = PathBuf::from(manifest.staged_exe_path.trim());
    let staging_root_dir = PathBuf::from(manifest.staging_root_dir.trim());
    let target_install_dir = PathBuf::from(manifest.target_install_dir.trim());

    wait_for_shell_exit(manifest.shell_pid);

    let outcome = run_staged_installer(
        &staged_exe_path,
        &staging_root_dir,
        &manifest.target_install_dir,
    );

    append_update_log(&outcome.format_log_message(&staged_exe_path));

    if outcome.needs_recovery_relaunch() {
        if let Err(err) = relaunch_hi0_non_elevated(&target_install_dir) {
            append_update_log(&format!(
                "Failed to relaunch previous Hi0.exe at {}: {err}",
                target_install_dir.join("Hi0.exe").display()
            ));
        }
    }

    if outcome.should_cleanup_staging() {
        cleanup_staging_and_schedule_self_delete(
            &staged_exe_path,
            &manifest_path,
            &staging_root_dir,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Win32 `WAIT_FAILED` (0xFFFFFFFF): `WaitForSingleObject` failed.
    const WIN32_WAIT_FAILED: u32 = 0xFFFF_FFFF;

    #[test]
    fn builds_inno_setup_parameters_without_trailing_slash_or_runas() {
        let params = build_inno_setup_parameters(r"C:\Program Files\Hi0\");
        assert_eq!(
            params,
            r#"/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP- /DIR="C:\Program Files\Hi0" /RELAUNCH"#
        );

        let verbatim = build_inno_setup_parameters(r"\\?\C:\Program Files\Hi0\");
        assert_eq!(
            verbatim,
            r#"/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP- /DIR="C:\Program Files\Hi0" /RELAUNCH"#
        );
    }

    #[test]
    fn strips_windows_verbatim_prefixes() {
        assert_eq!(
            strip_win_verbatim_prefix(Path::new(r"\\?\C:\Users\alice\AppData\Local\Hi0")),
            PathBuf::from(r"C:\Users\alice\AppData\Local\Hi0")
        );
        assert_eq!(
            strip_win_verbatim_prefix(Path::new(r"\\?\UNC\server\share\Hi0")),
            PathBuf::from(r"\\server\share\Hi0")
        );
        assert_eq!(
            strip_win_verbatim_prefix(Path::new(r"C:\Program Files\Hi0")),
            PathBuf::from(r"C:\Program Files\Hi0")
        );
    }

    #[test]
    fn parses_manifest_argument_forms() {
        assert_eq!(
            parse_manifest_arg(&[
                "hi0-updater.exe".into(),
                "--manifest".into(),
                r"C:\stage\update-handoff.json".into()
            ]),
            Some(PathBuf::from(r"C:\stage\update-handoff.json"))
        );
        assert_eq!(
            parse_manifest_arg(&[
                "hi0-updater.exe".into(),
                r"--manifest=C:\stage\update-handoff.json".into()
            ]),
            Some(PathBuf::from(r"C:\stage\update-handoff.json"))
        );
        assert_eq!(parse_manifest_arg(&["hi0-updater.exe".into()]), None);
    }

    #[test]
    fn classifies_installer_outcomes_and_formats_update_log_entries() {
        let exe = Path::new(r"C:\stage\Hi0-0.4.1-setup.exe");
        assert!(!InstallerOutcome::Succeeded.needs_recovery_relaunch());
        assert!(InstallerOutcome::Succeeded.should_cleanup_staging());

        let cancelled = InstallerOutcome::UserCancelled {
            win32_error: WIN32_ERROR_CANCELLED,
        };
        assert!(cancelled.needs_recovery_relaunch());
        assert!(cancelled.should_cleanup_staging());
        let msg = cancelled.format_log_message(exe);
        assert!(msg.contains("ERROR_CANCELLED"));
        assert!(msg.contains("1223"));
        assert!(msg.contains("relaunching previous Hi0.exe"));

        let launch_failed = InstallerOutcome::LaunchFailed { win32_error: 5 };
        assert!(launch_failed.needs_recovery_relaunch());
        assert!(launch_failed.should_cleanup_staging());

        assert!(InstallerOutcome::MissingInstaller.needs_recovery_relaunch());
        assert!(InstallerOutcome::MissingInstaller.should_cleanup_staging());

        let non_zero = InstallerOutcome::NonZeroExit { exit_code: 5 };
        assert!(non_zero.needs_recovery_relaunch());
        assert!(non_zero.should_cleanup_staging());
        let msg = non_zero.format_log_message(exe);
        assert!(msg.contains("non-zero code 5"));
        assert!(msg.contains("relaunching previous Hi0.exe"));

        let timed_out = InstallerOutcome::TimedOut {
            timeout_ms: INSTALLER_WAIT_TIMEOUT_MS,
        };
        assert_eq!(INSTALLER_WAIT_TIMEOUT_MS, 300_000);
        assert!(!timed_out.needs_recovery_relaunch());
        assert!(!timed_out.should_cleanup_staging());
        let timeout_msg = timed_out.format_log_message(exe);
        assert!(timeout_msg.contains("timed out after 300s (300000ms)"));
        assert!(timeout_msg.contains("installer may still be running"));
        assert!(timeout_msg.contains("skipping recovery relaunch and staging cleanup"));
        assert!(!timeout_msg.contains("relaunching previous Hi0.exe"));

        assert_eq!(
            classify_installer_wait_result(WIN32_WAIT_TIMEOUT, None, 0, INSTALLER_WAIT_TIMEOUT_MS,),
            InstallerOutcome::TimedOut {
                timeout_ms: INSTALLER_WAIT_TIMEOUT_MS,
            }
        );
        assert_eq!(
            classify_installer_wait_result(
                WIN32_WAIT_OBJECT_0,
                Some(0),
                0,
                INSTALLER_WAIT_TIMEOUT_MS,
            ),
            InstallerOutcome::Succeeded
        );
        assert_eq!(
            classify_installer_wait_result(
                WIN32_WAIT_OBJECT_0,
                Some(5),
                0,
                INSTALLER_WAIT_TIMEOUT_MS,
            ),
            InstallerOutcome::NonZeroExit { exit_code: 5 }
        );
        assert_eq!(
            classify_installer_wait_result(
                WIN32_WAIT_OBJECT_0,
                None,
                42,
                INSTALLER_WAIT_TIMEOUT_MS,
            ),
            InstallerOutcome::LaunchFailed { win32_error: 42 }
        );
        assert_eq!(
            classify_installer_wait_result(WIN32_WAIT_FAILED, None, 6, INSTALLER_WAIT_TIMEOUT_MS,),
            InstallerOutcome::LaunchFailed { win32_error: 6 }
        );

        assert_eq!(format_utc_timestamp(0), "1970-01-01T00:00:00Z");
        assert_eq!(format_utc_timestamp(1_700_000_000), "2023-11-14T22:13:20Z");
    }

    #[test]
    fn appends_timestamped_lines_to_update_log_and_cleans_staged_files() {
        let base = env::temp_dir().join(format!("hi0-updater-unit-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();

        let log_path = base.join("logs").join("update.log");
        append_update_log_at(&log_path, "test cancellation error");
        let content = fs::read_to_string(&log_path).unwrap();
        assert!(content.contains("test cancellation error"));
        assert!(content.starts_with('[') && content.contains("Z] "));

        let stage_dir = base.join("hi0-win-update-stage-abc");
        fs::create_dir_all(&stage_dir).unwrap();
        let staged_exe = stage_dir.join("Hi0-0.4.1-setup.exe");
        let manifest = stage_dir.join("update-handoff.json");
        fs::write(&staged_exe, b"MZ_STUB").unwrap();
        fs::write(&manifest, b"{}").unwrap();

        cleanup_staging_and_schedule_self_delete(&staged_exe, &manifest, &stage_dir);
        assert!(!staged_exe.exists());
        assert!(!manifest.exists());
        assert!(!stage_dir.exists());

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn builds_outer_quoted_self_delete_raw_arg_with_unescaped_env_quotes() {
        let raw_arg = build_self_delete_cmd_raw_arg();
        assert!(
            raw_arg.starts_with('"') && raw_arg.ends_with('"'),
            "cmd.exe /S /C raw_arg must be wrapped in outer double quotes: {raw_arg}"
        );
        assert!(
            !raw_arg.contains(r#"\""#),
            "raw_arg must not contain backslash-escaped quotes: {raw_arg}"
        );
        assert_eq!(
            raw_arg,
            "\"ping -n 3 127.0.0.1 >nul & del /F /Q \"%HI0_CLEANUP_EXE%\" >nul 2>&1 & rmdir /S /Q \"%HI0_CLEANUP_DIR%\" >nul 2>&1\""
        );
    }

    #[cfg(windows)]
    #[test]
    fn self_delete_cmd_removes_temp_file_and_dir_with_spaces() {
        let base = env::temp_dir().join(format!(
            "hi0 updater self delete test {}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&base);
        let stage_dir = base.join("stage dir with spaces");
        fs::create_dir_all(&stage_dir).unwrap();

        let dummy_exe = stage_dir.join("hi0-updater.exe");
        fs::write(&dummy_exe, b"MZ_STUB").unwrap();

        let clean_exe = strip_win_verbatim_prefix(&dummy_exe);
        let clean_stage = strip_win_verbatim_prefix(&stage_dir);
        let mut child = spawn_self_delete_command(&clean_exe, &clean_stage).unwrap();
        let status = child.wait().unwrap();
        assert!(
            status.success(),
            "cmd.exe self-delete exited unsuccessfully: {status}"
        );
        assert!(
            !dummy_exe.exists(),
            "expected dummy updater executable to be removed"
        );
        assert!(
            !stage_dir.exists(),
            "expected staging directory with spaces to be removed"
        );

        let _ = fs::remove_dir_all(&base);
    }
}
