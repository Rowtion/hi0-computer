#[cfg(windows)]
use std::fs::{self, OpenOptions};
#[cfg(windows)]
use std::io::Write;
#[cfg(windows)]
use std::os::windows::fs::MetadataExt;
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
#[cfg(windows)]
use std::path::Path;
#[cfg(windows)]
use std::process::{Command, Stdio};
#[cfg(windows)]
use std::time::{SystemTime, UNIX_EPOCH};

#[cfg(windows)]
use crate::runtime::log_dir;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[cfg(windows)]
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;

/// Resolve `%SystemRoot%` (`C:\Windows`) so system tools are never searched via PATH/CWD.
pub fn system_root_dir() -> PathBuf {
    for key in ["SystemRoot", "WINDIR"] {
        if let Ok(val) = std::env::var(key) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed);
            }
        }
    }
    PathBuf::from(r"C:\Windows")
}

/// Resolve an absolute executable path inside `%SystemRoot%\System32`.
pub fn system32_exe(exe_name: &str) -> PathBuf {
    system_root_dir().join("System32").join(exe_name)
}

/// Resolve absolute `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`.
pub fn system_powershell_exe() -> PathBuf {
    system_root_dir()
        .join("System32")
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("powershell.exe")
}

/// Pre-check result from `dism.exe /online /english /get-features /format:table`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DismFeaturePrecheck {
    pub wsl_enabled: bool,
    pub vmp_enabled: bool,
    pub reboot_pending: bool,
}

/// Parse `dism.exe /online /english /get-features /format:table` output for
/// `Microsoft-Windows-Subsystem-Linux` and `VirtualMachinePlatform`.
pub fn parse_dism_feature_precheck(output: &str) -> DismFeaturePrecheck {
    let mut wsl_enabled = false;
    let mut vmp_enabled = false;
    let mut reboot_pending = false;
    for line in output.lines() {
        let parts: Vec<&str> = line.split('|').map(|s| s.trim()).collect();
        if parts.len() >= 2 {
            let name = parts[0];
            let state = parts[1];
            let is_wsl = name.eq_ignore_ascii_case("Microsoft-Windows-Subsystem-Linux");
            let is_vmp = name.eq_ignore_ascii_case("VirtualMachinePlatform");
            if is_wsl || is_vmp {
                if state.eq_ignore_ascii_case("Enabled") {
                    if is_wsl {
                        wsl_enabled = true;
                    } else {
                        vmp_enabled = true;
                    }
                } else if state.eq_ignore_ascii_case("Enable Pending") {
                    reboot_pending = true;
                    if is_wsl {
                        wsl_enabled = true;
                    } else {
                        vmp_enabled = true;
                    }
                }
            }
        }
    }
    DismFeaturePrecheck {
        wsl_enabled,
        vmp_enabled,
        reboot_pending,
    }
}

#[cfg(windows)]
fn append_sandbox_log(line: &str) {
    let dir = log_dir();
    let _ = fs::create_dir_all(&dir);
    let path = dir.join("hi0-sandbox-setup.log");
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(f, "[{ts}] {line}");
    }
}

/// Decode `wsl.exe` / `dism.exe` output safely across UTF-16LE (with or without BOM) and UTF-8.
pub fn decode_windows_cli_bytes(bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return String::new();
    }
    if bytes.len() >= 2 && bytes[0] == 0xff && bytes[1] == 0xfe {
        let units: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        return String::from_utf16_lossy(&units)
            .replace('\0', "")
            .replace("\r\n", "\n");
    }
    if bytes.len() >= 3 && bytes[0] == 0xef && bytes[1] == 0xbb && bytes[2] == 0xbf {
        return String::from_utf8_lossy(&bytes[3..])
            .replace('\0', "")
            .replace("\r\n", "\n");
    }
    if bytes.len() % 2 == 0 {
        let sample = bytes.len().min(512);
        let mut odd_nul = 0usize;
        let mut even_nul = 0usize;
        for chunk in bytes[..sample].chunks_exact(2) {
            if chunk[0] == 0 {
                even_nul += 1;
            }
            if chunk[1] == 0 {
                odd_nul += 1;
            }
        }
        if odd_nul > 0 && even_nul == 0 {
            let units: Vec<u16> = bytes
                .chunks_exact(2)
                .map(|c| u16::from_le_bytes([c[0], c[1]]))
                .collect();
            return String::from_utf16_lossy(&units)
                .replace('\0', "")
                .replace("\r\n", "\n");
        }
        if std::str::from_utf8(bytes).is_err() {
            let units: Vec<u16> = bytes
                .chunks_exact(2)
                .map(|c| u16::from_le_bytes([c[0], c[1]]))
                .collect();
            return String::from_utf16_lossy(&units)
                .replace('\0', "")
                .replace("\r\n", "\n");
        }
    }
    String::from_utf8_lossy(bytes)
        .trim_start_matches('\u{feff}')
        .replace('\0', "")
        .replace("\r\n", "\n")
}

pub fn text_indicates_reboot(text: &str) -> bool {
    let lower = text.to_lowercase();
    lower.contains("restart")
        || lower.contains("reboot")
        || text.contains("重新启动")
        || text.contains("重启")
        || lower.contains("3010")
}

pub fn text_indicates_wsl_issue(text: &str) -> bool {
    let lower = text.to_lowercase();
    lower.contains("0x80370102")
        || lower.contains("hcs_e_hyperv_not_installed")
        || lower.contains("0x800701bc")
        || lower.contains("0x8007019e")
        || lower.contains("0x8000ffff")
        || lower.contains("catastrophic failure")
        || lower.contains("not enabled")
        || lower.contains("not installed")
        || lower.contains("requires an update to its kernel")
        || lower.contains("must be updated to the latest version")
        || lower.contains("press any key to install")
        || lower.contains("wsl --update")
        || lower.contains("wsl.exe --update")
        || lower.contains("is not recognized")
        || text.contains("未安装适用于")
        || text.contains("尚未安装")
        || text.contains("需要更新其内核组件")
        || text.contains("必须更新到最新版本")
        || text.contains("请启用虚拟机平台")
        || text_indicates_reboot(text)
}

#[cfg(windows)]
fn is_regular_non_reparse_file(path: &Path) -> bool {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            meta.is_file()
                && !meta.file_type().is_symlink()
                && (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) == 0
        }
        Err(_) => false,
    }
}

#[cfg(windows)]
fn has_modern_wsl_runtime() -> bool {
    let pf = std::env::var("ProgramFiles").unwrap_or_else(|_| r"C:\Program Files".to_string());
    let wsl_service_bin = Path::new(&pf).join("WSL").join("wslservice.exe");
    if is_regular_non_reparse_file(&wsl_service_bin) {
        return true;
    }
    let reg_exe = system32_exe("reg.exe");
    let (reg_code, _) = run_hidden(
        &reg_exe,
        &["query", r"HKLM\SYSTEM\CurrentControlSet\Services\WslService"],
    );
    reg_code == 0
}

/// Prefer `%ProgramFiles%\WSL\wsl.exe` when modern MSI WSL is installed so we never fall
/// back to the legacy `C:\Windows\System32\wsl.exe` inbox stub before PATH refreshes.
/// Always returns an absolute path (never relies on PATH/CWD search).
#[cfg(windows)]
fn resolve_wsl_exe() -> PathBuf {
    let pf = std::env::var("ProgramFiles").unwrap_or_else(|_| r"C:\Program Files".to_string());
    let modern_wsl = Path::new(&pf).join("WSL").join("wsl.exe");
    let modern_svc = Path::new(&pf).join("WSL").join("wslservice.exe");
    if is_regular_non_reparse_file(&modern_wsl) && is_regular_non_reparse_file(&modern_svc) {
        return modern_wsl;
    }
    system32_exe("wsl.exe")
}

/// Spawn a hidden Windows CLI process (`CREATE_NO_WINDOW`) using an explicit executable path
/// and decode UTF-8 / UTF-16LE output.
#[cfg(windows)]
fn run_hidden(exe: &Path, args: &[&str]) -> (i32, String) {
    let mut cmd = Command::new(exe);
    cmd.args(args)
        .env("WSL_UTF8", "1")
        .stdin(Stdio::null());
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    match cmd.output() {
        Ok(out) => {
            let code = out.status.code().unwrap_or(1);
            let stdout = decode_windows_cli_bytes(&out.stdout);
            let stderr = decode_windows_cli_bytes(&out.stderr);
            let combined = format!("{stdout}\n{stderr}").trim().to_string();
            (code, combined)
        }
        Err(err) => (1, format!("spawn {} failed: {err}", exe.display())),
    }
}

/// Stop any running Hi0.exe (other than self) and Hi0-bundled node.exe processes silently
/// with zero console flash, then wait until file handles are released.
pub fn run_stop_running() -> i32 {
    #[cfg(windows)]
    {
        let self_pid = std::process::id();
        let ps_cmd = format!(
            "$self = {self_pid}; \
             Get-Process -Name 'Hi0' -ErrorAction SilentlyContinue | Where-Object {{ $_.Id -ne $self }} | Stop-Process -Force -ErrorAction SilentlyContinue; \
             Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" -ErrorAction SilentlyContinue | Where-Object {{ $_.ExecutablePath -like '*\\Hi0\\*' -or $_.CommandLine -like '*wland-hub*' }} | ForEach-Object {{ Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }}; \
             for ($i = 0; $i -lt 20; $i++) {{ \
               $alive = @(Get-Process -Name 'Hi0' -ErrorAction SilentlyContinue | Where-Object {{ $_.Id -ne $self }}); \
               if ($alive.Count -eq 0) {{ break }}; \
               Start-Sleep -Milliseconds 150 \
             }}; \
             Start-Sleep -Milliseconds 500"
        );
        let ps_exe = system_powershell_exe();
        let _ = run_hidden(
            &ps_exe,
            &["-NoProfile", "-NonInteractive", "-Command", &ps_cmd],
        );
    }
    0
}

/// Offline-first Windows sandbox feature pre-enablement:
/// 100% network-free using absolute `%SystemRoot%\System32\*.exe` paths.
/// Returns:
/// - `0`    : Windows WSL + VirtualMachinePlatform features enabled (no reboot needed)
/// - `3010` : Features enabled; Windows reboot required
/// - `1`    : Setup could not complete (details logged to `%LOCALAPPDATA%\Hi0\logs\hi0-sandbox-setup.log`)
pub fn run_setup_sandbox() -> i32 {
    #[cfg(not(windows))]
    {
        0
    }

    #[cfg(windows)]
    {
        append_sandbox_log("==> Checking existing WSL2 & virtualization features (100% offline)");
        let modern_present = has_modern_wsl_runtime();
        append_sandbox_log(&format!("has_modern_wsl_runtime={modern_present}"));

        if modern_present {
            let wsl_exe = resolve_wsl_exe();
            let (st_code, st_out) = run_hidden(&wsl_exe, &["--status"]);
            append_sandbox_log(&format!(
                "{} --status (code={st_code}): {st_out}",
                wsl_exe.display()
            ));
            if st_code == 0 && !text_indicates_wsl_issue(&st_out) {
                append_sandbox_log("Modern WSL2 already ready; skipping DISM.");
                return 0;
            }
            if st_code != 0 && !text_indicates_wsl_issue(&st_out) {
                let (ver_code, ver_out) = run_hidden(&wsl_exe, &["--version"]);
                append_sandbox_log(&format!(
                    "{} --version (code={ver_code}): {ver_out}",
                    wsl_exe.display()
                ));
                if ver_code == 0 && !text_indicates_wsl_issue(&ver_out) {
                    append_sandbox_log("Modern WSL2 ready via --version; skipping DISM.");
                    return 0;
                }
            }
        }

        let dism_exe = system32_exe("dism.exe");
        let (gf_code, gf_out) = run_hidden(
            &dism_exe,
            &["/online", "/english", "/get-features", "/format:table"],
        );
        let pre = if gf_code == 0 {
            parse_dism_feature_precheck(&gf_out)
        } else {
            DismFeaturePrecheck {
                wsl_enabled: false,
                vmp_enabled: false,
                reboot_pending: false,
            }
        };
        append_sandbox_log(&format!(
            "DISM precheck (code={gf_code}): wsl_enabled={}, vmp_enabled={}, reboot_pending={}",
            pre.wsl_enabled, pre.vmp_enabled, pre.reboot_pending
        ));

        let mut needs_reboot = pre.reboot_pending;
        let mut wsl_ok = pre.wsl_enabled;
        if !wsl_ok {
            let (d1_code, d1_out) = run_hidden(
                &dism_exe,
                &[
                    "/online",
                    "/enable-feature",
                    "/featurename:Microsoft-Windows-Subsystem-Linux",
                    "/all",
                    "/norestart",
                ],
            );
            append_sandbox_log(&format!("DISM WSL (code={d1_code}): {d1_out}"));
            wsl_ok = d1_code == 0 || d1_code == 3010;
            if d1_code == 3010 || text_indicates_reboot(&d1_out) {
                needs_reboot = true;
            }
        }

        let mut vmp_ok = pre.vmp_enabled;
        if !vmp_ok {
            let (d2_code, d2_out) = run_hidden(
                &dism_exe,
                &[
                    "/online",
                    "/enable-feature",
                    "/featurename:VirtualMachinePlatform",
                    "/all",
                    "/norestart",
                ],
            );
            append_sandbox_log(&format!("DISM VirtualMachinePlatform (code={d2_code}): {d2_out}"));
            vmp_ok = d2_code == 0 || d2_code == 3010;
            if d2_code == 3010 || text_indicates_reboot(&d2_out) {
                needs_reboot = true;
            }
        }

        if wsl_ok && vmp_ok && !needs_reboot && modern_present {
            let wsl_exe = resolve_wsl_exe();
            let (sv_code, sv_out) = run_hidden(&wsl_exe, &["--set-default-version", "2"]);
            append_sandbox_log(&format!(
                "{} --set-default-version 2 (code={sv_code}): {sv_out}",
                wsl_exe.display()
            ));
            if text_indicates_reboot(&sv_out) {
                needs_reboot = true;
            }
        }

        if wsl_ok && vmp_ok {
            if needs_reboot {
                append_sandbox_log("Offline sandbox features enabled; reboot required (exit 3010).");
                3010
            } else {
                append_sandbox_log("Offline sandbox features ready (exit 0).");
                0
            }
        } else {
            append_sandbox_log(&format!(
                "Offline sandbox setup incomplete (wsl_ok={wsl_ok}, vmp_ok={vmp_ok}, needs_reboot={needs_reboot}); exit 1."
            ));
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_absolute_system32_executables() {
        let dism = system32_exe("dism.exe");
        let reg = system32_exe("reg.exe");
        let ps = system_powershell_exe();
        assert!(dism.to_string_lossy().ends_with("System32/dism.exe") || dism.to_string_lossy().ends_with(r"System32\dism.exe"));
        assert!(reg.to_string_lossy().ends_with("System32/reg.exe") || reg.to_string_lossy().ends_with(r"System32\reg.exe"));
        assert!(
            ps.to_string_lossy().ends_with("WindowsPowerShell/v1.0/powershell.exe")
                || ps.to_string_lossy().ends_with(r"WindowsPowerShell\v1.0\powershell.exe")
        );
    }

    #[test]
    fn decodes_utf16le_bom_and_bomless_cjk() {
        let mut with_bom = vec![0xffu8, 0xfe];
        for u in "默认版本: 2\r\n".encode_utf16() {
            with_bom.extend_from_slice(&u.to_le_bytes());
        }
        assert_eq!(decode_windows_cli_bytes(&with_bom), "默认版本: 2\n");

        let mut bomless_cjk = Vec::new();
        for u in "未安装适用于 Linux 的 Windows 子系统".encode_utf16() {
            bomless_cjk.extend_from_slice(&u.to_le_bytes());
        }
        assert_eq!(
            decode_windows_cli_bytes(&bomless_cjk),
            "未安装适用于 Linux 的 Windows 子系统"
        );
    }

    #[test]
    fn classifies_reboot_and_wsl_issues() {
        assert!(text_indicates_reboot("操作成功完成。需要重新启动计算机。"));
        assert!(text_indicates_reboot("exit code 3010"));
        assert!(text_indicates_wsl_issue("未安装适用于 Linux 的 Windows 子系统"));
        assert!(text_indicates_wsl_issue("WSL 2 需要更新其内核组件"));
        assert!(text_indicates_wsl_issue(
            "Windows Subsystem for Linux must be updated to the latest version to proceed. You can update by running 'wsl.exe --update'."
        ));
        assert!(text_indicates_wsl_issue(
            "Press any key to install Windows Subsystem for Linux."
        ));
        assert!(!text_indicates_wsl_issue("Default Version: 2\nWSL version: 2.7.14.0"));
    }

    #[test]
    fn parses_dism_feature_precheck() {
        let enabled_table = "Feature Name | State\n-------------------------- | ------\nMicrosoft-Windows-Subsystem-Linux | Enabled\nVirtualMachinePlatform | Enabled\n";
        assert_eq!(
            parse_dism_feature_precheck(enabled_table),
            DismFeaturePrecheck {
                wsl_enabled: true,
                vmp_enabled: true,
                reboot_pending: false,
            }
        );

        let mixed_table = "Microsoft-Windows-Subsystem-Linux | Enable Pending\nVirtualMachinePlatform | Disabled\n";
        assert_eq!(
            parse_dism_feature_precheck(mixed_table),
            DismFeaturePrecheck {
                wsl_enabled: true,
                vmp_enabled: false,
                reboot_pending: true,
            }
        );
    }
}
