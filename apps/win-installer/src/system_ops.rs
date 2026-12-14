use std::env;
use std::fs::{self, File, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};
use std::process::Command;
#[cfg(windows)]
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[cfg(windows)]
use std::io::Write;
#[cfg(windows)]
use std::os::windows::process::CommandExt;

use crate::payload::{
    ensure_no_reparse_ancestors, is_reparse_or_symlink, safe_create_dir_all_no_reparse,
    safe_remove_dir_all_no_reparse, safe_remove_file_no_reparse,
};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Protected DACL allowing ONLY LocalSystem (SY) and BUILTIN\Administrators (BA) full control,
/// blocking inheritance so non-admin medium-integrity processes cannot write or swap staged files.
pub const ADMIN_ONLY_SDDL: &str = "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)";

static TEMP_NONCE: AtomicU64 = AtomicU64::new(1);

fn escape_ps(s: &str) -> String {
    s.replace('\'', "''")
}

/// Resolve `%SystemRoot%` (`C:\Windows`) so elevated operations never rely on PATH/CWD search.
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
pub fn system32_exe(name: &str) -> PathBuf {
    system_root_dir().join("System32").join(name)
}

/// Resolve absolute `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`.
pub fn powershell_exe() -> PathBuf {
    system_root_dir()
        .join("System32")
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("powershell.exe")
}

/// Resolve absolute `%SystemRoot%\explorer.exe`.
pub fn explorer_exe() -> PathBuf {
    system_root_dir().join("explorer.exe")
}

/// Resolve `%SystemRoot%\Temp` on Windows (never user-writable `%TEMP%`).
pub fn system_temp_root() -> PathBuf {
    #[cfg(windows)]
    {
        system_root_dir().join("Temp")
    }
    #[cfg(not(windows))]
    {
        env::temp_dir()
    }
}

/// Prefer `%ProgramFiles%\WSL\wsl.exe` (verified non-reparse) when modern MSI WSL is installed,
/// otherwise fall back to absolute `%SystemRoot%\System32\wsl.exe`.
#[cfg(windows)]
fn resolve_wsl_exe() -> PathBuf {
    let pf = env::var("ProgramFiles").unwrap_or_else(|_| r"C:\Program Files".to_string());
    let modern_wsl = Path::new(&pf).join("WSL").join("wsl.exe");
    let modern_svc = Path::new(&pf).join("WSL").join("wslservice.exe");
    if modern_wsl.is_file()
        && modern_svc.is_file()
        && ensure_no_reparse_ancestors(&modern_wsl).is_ok()
        && ensure_no_reparse_ancestors(&modern_svc).is_ok()
    {
        return modern_wsl;
    }
    system32_exe("wsl.exe")
}

#[cfg(windows)]
fn run_ps_hidden(script: &str) -> (i32, String) {
    let ps = powershell_exe();
    match Command::new(&ps)
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            script,
        ])
        .stdin(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .output()
    {
        Ok(out) => {
            let code = out.status.code().unwrap_or(1);
            let combined = format!(
                "{}\n{}",
                String::from_utf8_lossy(&out.stdout),
                String::from_utf8_lossy(&out.stderr)
            )
            .trim()
            .to_string();
            (code, combined)
        }
        Err(err) => (1, err.to_string()),
    }
}

/// Atomically create a fresh unique subdirectory under `%SystemRoot%\Temp` protected by
/// `ADMIN_ONLY_SDDL` (`SYSTEM` + `BUILTIN\Administrators` only, protected DACL).
/// Never reuses an existing directory (eliminating predictable-path / pre-planted junction LPE).
pub fn create_admin_only_unique_dir(prefix: &str) -> Result<PathBuf, String> {
    let base = system_temp_root();
    ensure_no_reparse_ancestors(&base)
        .map_err(|e| format!("Unsafe system temp root {}: {e}", base.display()))?;
    if !base.exists() {
        safe_create_dir_all_no_reparse(&base)
            .map_err(|e| format!("Failed to prepare system temp root {}: {e}", base.display()))?;
    }

    let pid = std::process::id();
    for attempt in 0..32u32 {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let nonce = TEMP_NONCE.fetch_add(1, Ordering::Relaxed);
        let candidate = base.join(format!("{prefix}-{pid}-{nanos:x}-{nonce}-{attempt}"));

        #[cfg(windows)]
        {
            use std::ffi::OsStr;
            use std::os::windows::ffi::OsStrExt;
            use windows_sys::Win32::Foundation::{
                GetLastError, LocalFree, ERROR_ALREADY_EXISTS, HLOCAL,
            };
            use windows_sys::Win32::Security::Authorization::{
                ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
            };
            use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;
            use windows_sys::Win32::Storage::FileSystem::CreateDirectoryW;

            let sddl_w: Vec<u16> = OsStr::new(ADMIN_ONLY_SDDL)
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();
            let dir_w: Vec<u16> = candidate
                .as_os_str()
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();

            let mut sd: *mut std::ffi::c_void = std::ptr::null_mut();
            let converted = unsafe {
                ConvertStringSecurityDescriptorToSecurityDescriptorW(
                    sddl_w.as_ptr(),
                    SDDL_REVISION_1,
                    &mut sd,
                    std::ptr::null_mut(),
                )
            };
            if converted == 0 || sd.is_null() {
                let err = unsafe { GetLastError() };
                return Err(format!(
                    "Failed to build Administrators-only security descriptor (win32={err})"
                ));
            }

            let sa = SECURITY_ATTRIBUTES {
                nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: sd,
                bInheritHandle: 0,
            };

            let created = unsafe { CreateDirectoryW(dir_w.as_ptr(), &sa) };
            let last_err = if created == 0 {
                unsafe { GetLastError() }
            } else {
                0
            };
            unsafe {
                LocalFree(sd as HLOCAL);
            }

            if created != 0 {
                return Ok(candidate);
            }
            if last_err == ERROR_ALREADY_EXISTS {
                continue;
            }
            return Err(format!(
                "Failed to create Administrators-only directory {} (win32={last_err})",
                candidate.display()
            ));
        }

        #[cfg(not(windows))]
        {
            match fs::create_dir(&candidate) {
                Ok(()) => {
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::PermissionsExt;
                        let _ = fs::set_permissions(&candidate, fs::Permissions::from_mode(0o700));
                    }
                    return Ok(candidate);
                }
                Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(err) => {
                    return Err(format!(
                        "Failed to create staging directory {}: {err}",
                        candidate.display()
                    ))
                }
            }
        }
    }

    Err(format!(
        "Exhausted attempts to allocate unique staging directory for {prefix}"
    ))
}

pub fn detect_system_locale() -> String {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Globalization::GetUserDefaultLocaleName;
        let mut buf = [0u16; 85];
        let len = unsafe { GetUserDefaultLocaleName(buf.as_mut_ptr(), buf.len() as i32) };
        if len > 1 {
            return String::from_utf16_lossy(&buf[..(len as usize - 1)]);
        }
        "en-US".to_string()
    }
    #[cfg(not(windows))]
    {
        env::var("LANG").unwrap_or_else(|_| "en-US".to_string())
    }
}

#[cfg(windows)]
pub fn apply_frameless_chrome(hwnd: isize) {
    use windows_sys::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND,
    };
    unsafe {
        let pref: u32 = DWMWCP_ROUND as u32;
        let _ = DwmSetWindowAttribute(
            hwnd as *mut std::ffi::c_void,
            DWMWA_WINDOW_CORNER_PREFERENCE as u32,
            (&pref as *const u32).cast(),
            std::mem::size_of::<u32>() as u32,
        );
    }
}

pub fn show_yes_no_dialog(title: &str, message: &str) -> bool {
    #[cfg(windows)]
    {
        use std::ffi::OsStr;
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            MessageBoxW, IDYES, MB_ICONINFORMATION, MB_YESNO,
        };
        let wt: Vec<u16> = OsStr::new(title)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let wm: Vec<u16> = OsStr::new(message)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let res = unsafe {
            MessageBoxW(
                std::ptr::null_mut(),
                wm.as_ptr(),
                wt.as_ptr(),
                MB_ICONINFORMATION | MB_YESNO,
            )
        };
        res == IDYES
    }
    #[cfg(not(windows))]
    {
        let _ = (title, message);
        false
    }
}

/// Allocate an Administrators-only ACL'd WebView2 user-data directory under `%SystemRoot%\Temp`.
pub fn webview_temp_dir() -> Result<PathBuf, String> {
    create_admin_only_unique_dir("hi0-setup-wv2")
}

pub fn default_install_dir() -> PathBuf {
    #[cfg(windows)]
    {
        let (code, out) = run_ps_hidden(
            "$p = (Get-ItemProperty -Path 'HKLM:\\Software\\Hi0Computer' -Name 'InstallDir' -ErrorAction SilentlyContinue).InstallDir; if ($p) { Write-Output $p }",
        );
        if code == 0 {
            let trimmed = out.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed);
            }
        }
        if let Ok(pf) = env::var("ProgramFiles") {
            if !pf.trim().is_empty() {
                return PathBuf::from(pf).join("Hi0");
            }
        }
        PathBuf::from(r"C:\Program Files\Hi0")
    }
    #[cfg(not(windows))]
    {
        env::temp_dir().join("Hi0")
    }
}

pub fn stop_running_hi0() {
    #[cfg(windows)]
    {
        let script = r#"
Get-Process -Name 'Hi0' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.ExecutablePath -like '*\Hi0\*' -or $_.CommandLine -like '*wland-hub*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
for ($i = 0; $i -lt 20; $i++) {
  $alive = @(Get-Process -Name 'Hi0' -ErrorAction SilentlyContinue)
  if ($alive.Count -eq 0) { break }
  Start-Sleep -Milliseconds 150
}
Start-Sleep -Milliseconds 450
"#;
        let _ = run_ps_hidden(script);
    }
}

/// Remove legacy per-user installs WITHOUT ever following NTFS junctions or reparse points.
/// Filesystem deletions run in pure Rust with `safe_remove_*_no_reparse`; only HKCU registry
/// cleanup invokes PowerShell via its absolute `%SystemRoot%` path.
pub fn cleanup_legacy_per_user_install() {
    #[cfg(windows)]
    {
        if let Ok(local_app_data) = env::var("LOCALAPPDATA") {
            let trimmed = local_app_data.trim();
            if !trimmed.is_empty() {
                let legacy_dir = PathBuf::from(trimmed).join("Programs").join("Hi0");
                let _ = safe_remove_dir_all_no_reparse(&legacy_dir);
            }
        }
        if let Ok(profile) = env::var("USERPROFILE") {
            let trimmed = profile.trim();
            if !trimmed.is_empty() {
                let user_desktop_lnk = PathBuf::from(trimmed)
                    .join("Desktop")
                    .join("Hi0 Computer.lnk");
                let _ = safe_remove_file_no_reparse(&user_desktop_lnk);
            }
        }
        if let Ok(app_data) = env::var("APPDATA") {
            let trimmed = app_data.trim();
            if !trimmed.is_empty() {
                let user_start = PathBuf::from(trimmed)
                    .join("Microsoft")
                    .join("Windows")
                    .join("Start Menu")
                    .join("Programs")
                    .join("Hi0 Computer");
                let _ = safe_remove_dir_all_no_reparse(&user_start);
            }
        }
        let reg_script = r#"
$ErrorActionPreference = 'SilentlyContinue'
Remove-Item -Recurse -Force 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Hi0Computer'
Remove-Item -Recurse -Force 'HKCU:\Software\Hi0Computer'
"#;
        let _ = run_ps_hidden(reg_script);
    }
}

#[cfg(windows)]
pub fn dir_size_kb(dir: &Path) -> u64 {
    fn walk(p: &Path) -> u64 {
        let mut total = 0u64;
        if let Ok(entries) = fs::read_dir(p) {
            for entry in entries.flatten() {
                let path = entry.path();
                if let Ok(meta) = fs::symlink_metadata(&path) {
                    if crate::payload::is_reparse_or_symlink_meta(&meta) {
                        continue;
                    }
                    if meta.is_dir() {
                        total += walk(&path);
                    } else {
                        total += meta.len();
                    }
                }
            }
        }
        total
    }
    walk(dir) / 1024
}

pub fn write_install_metadata_and_shortcuts(
    install_dir: &Path,
    version: &str,
    create_desktop_shortcut: bool,
) -> Result<(), String> {
    ensure_no_reparse_ancestors(install_dir)
        .map_err(|e| format!("Refusing install metadata for unsafe path: {e}"))?;

    #[cfg(windows)]
    {
        let dir_str = escape_ps(&install_dir.to_string_lossy());
        let ver_str = escape_ps(version);
        let size_kb = dir_size_kb(install_dir);
        let desktop_flag = if create_desktop_shortcut {
            "$true"
        } else {
            "$false"
        };

        let script = format!(
            r#"
$ErrorActionPreference = 'Stop'
$instDir = '{dir_str}'
$ver = '{ver_str}'
$hi0Exe = Join-Path $instDir 'Hi0.exe'
$uninstExe = Join-Path $instDir 'Uninstall.exe'

New-Item -Path 'HKLM:\Software\Hi0Computer' -Force | Out-Null
Set-ItemProperty -Path 'HKLM:\Software\Hi0Computer' -Name 'InstallDir' -Value $instDir

$uninstKey = 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Hi0Computer'
New-Item -Path $uninstKey -Force | Out-Null
Set-ItemProperty -Path $uninstKey -Name 'DisplayName' -Value 'Hi0 Computer'
Set-ItemProperty -Path $uninstKey -Name 'DisplayVersion' -Value $ver
Set-ItemProperty -Path $uninstKey -Name 'Publisher' -Value 'Hi0'
Set-ItemProperty -Path $uninstKey -Name 'DisplayIcon' -Value $hi0Exe
Set-ItemProperty -Path $uninstKey -Name 'UninstallString' -Value ('"' + $uninstExe + '" --uninstall')
Set-ItemProperty -Path $uninstKey -Name 'QuietUninstallString' -Value ('"' + $uninstExe + '" --uninstall /S')
Set-ItemProperty -Path $uninstKey -Name 'NoModify' -Value 1 -Type DWord
Set-ItemProperty -Path $uninstKey -Name 'NoRepair' -Value 1 -Type DWord
Set-ItemProperty -Path $uninstKey -Name 'EstimatedSize' -Value {size_kb} -Type DWord

$ws = New-Object -ComObject WScript.Shell
$commonStart = Join-Path ([Environment]::GetFolderPath('CommonPrograms')) 'Hi0 Computer'
New-Item -ItemType Directory -Path $commonStart -Force | Out-Null

$scApp = $ws.CreateShortcut((Join-Path $commonStart 'Hi0 Computer.lnk'))
$scApp.TargetPath = $hi0Exe
$scApp.WorkingDirectory = $instDir
$scApp.IconLocation = ($hi0Exe + ',0')
$scApp.Save()

$scUn = $ws.CreateShortcut((Join-Path $commonStart 'Uninstall Hi0 Computer.lnk'))
$scUn.TargetPath = $uninstExe
$scUn.Arguments = '--uninstall'
$scUn.IconLocation = ($uninstExe + ',0')
$scUn.Save()

if ({desktop_flag}) {{
  $commonDesktop = [Environment]::GetFolderPath('CommonDesktopDirectory')
  $scDesk = $ws.CreateShortcut((Join-Path $commonDesktop 'Hi0 Computer.lnk'))
  $scDesk.TargetPath = $hi0Exe
  $scDesk.WorkingDirectory = $instDir
  $scDesk.IconLocation = ($hi0Exe + ',0')
  $scDesk.Save()
}}
"#
        );
        let (code, out) = run_ps_hidden(&script);
        if code != 0 {
            return Err(format!("Failed to write registry/shortcuts (code={code}): {out}"));
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (version, create_desktop_shortcut);
    }
    Ok(())
}

/// Pre-check result from `dism.exe /online /english /get-features /format:table`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DismFeaturePrecheck {
    pub wsl_enabled: bool,
    pub vmp_enabled: bool,
    pub reboot_pending: bool,
}

#[cfg_attr(not(windows), allow(dead_code))]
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

#[cfg_attr(not(windows), allow(dead_code))]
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

#[cfg_attr(not(windows), allow(dead_code))]
pub fn text_indicates_reboot(text: &str) -> bool {
    let lower = text.to_lowercase();
    lower.contains("restart")
        || lower.contains("reboot")
        || text.contains("重新启动")
        || text.contains("重启")
        || lower.contains("3010")
}

#[cfg_attr(not(windows), allow(dead_code))]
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
fn run_system_cli_hidden(exe: &Path, args: &[&str]) -> (i32, String) {
    let mut cmd = Command::new(exe);
    cmd.args(args)
        .env("WSL_UTF8", "1")
        .stdin(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW);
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

#[cfg(windows)]
fn append_sandbox_setup_log(line: &str) {
    let Ok(local_app_data) = env::var("LOCALAPPDATA") else {
        return;
    };
    let trimmed = local_app_data.trim();
    if trimmed.is_empty() {
        return;
    }
    let dir = PathBuf::from(trimmed).join("Hi0").join("logs");
    if safe_create_dir_all_no_reparse(&dir).is_err() {
        return;
    }
    let path = dir.join("hi0-sandbox-setup.log");
    if is_reparse_or_symlink(&path).unwrap_or(true) {
        return;
    }
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(f, "[{ts}] {line}");
    }
}

#[cfg(windows)]
fn has_modern_wsl_runtime() -> bool {
    let pf = env::var("ProgramFiles").unwrap_or_else(|_| r"C:\Program Files".to_string());
    let wsl_service_bin = Path::new(&pf).join("WSL").join("wslservice.exe");
    if wsl_service_bin.is_file() && ensure_no_reparse_ancestors(&wsl_service_bin).is_ok() {
        return true;
    }
    let reg_exe = system32_exe("reg.exe");
    let (reg_code, _) = run_system_cli_hidden(
        &reg_exe,
        &["query", r"HKLM\SYSTEM\CurrentControlSet\Services\WslService"],
    );
    reg_code == 0
}

/// Run offline Windows sandbox feature pre-enablement DIRECTLY inside `Hi0Setup.exe`
/// using absolute `%SystemRoot%\System32\*.exe` paths.
/// NEVER executes `<install_dir>\Hi0.exe --setup-sandbox` elevated!
/// Returns `3010` if Windows reboot is required, `0` if ready, or `1` otherwise.
pub fn run_sandbox_setup() -> i32 {
    #[cfg(not(windows))]
    {
        0
    }

    #[cfg(windows)]
    {
        append_sandbox_setup_log(
            "==> Hi0Setup checking existing WSL2 & virtualization features (in-process, 100% offline)",
        );
        let modern_present = has_modern_wsl_runtime();
        append_sandbox_setup_log(&format!("has_modern_wsl_runtime={modern_present}"));

        if modern_present {
            let wsl_exe = resolve_wsl_exe();
            let (st_code, st_out) = run_system_cli_hidden(&wsl_exe, &["--status"]);
            append_sandbox_setup_log(&format!(
                "{} --status (code={st_code}): {st_out}",
                wsl_exe.display()
            ));
            if st_code == 0 && !text_indicates_wsl_issue(&st_out) {
                append_sandbox_setup_log("Modern WSL2 already ready; skipping DISM.");
                return 0;
            }
            if st_code != 0 && !text_indicates_wsl_issue(&st_out) {
                let (ver_code, ver_out) = run_system_cli_hidden(&wsl_exe, &["--version"]);
                append_sandbox_setup_log(&format!(
                    "{} --version (code={ver_code}): {ver_out}",
                    wsl_exe.display()
                ));
                if ver_code == 0 && !text_indicates_wsl_issue(&ver_out) {
                    append_sandbox_setup_log("Modern WSL2 ready via --version; skipping DISM.");
                    return 0;
                }
            }
        }

        let dism_exe = system32_exe("dism.exe");
        let (gf_code, gf_out) = run_system_cli_hidden(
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
        append_sandbox_setup_log(&format!(
            "DISM precheck (code={gf_code}): wsl_enabled={}, vmp_enabled={}, reboot_pending={}",
            pre.wsl_enabled, pre.vmp_enabled, pre.reboot_pending
        ));

        let mut needs_reboot = pre.reboot_pending;
        let mut wsl_ok = pre.wsl_enabled;
        if !wsl_ok {
            let (d1_code, d1_out) = run_system_cli_hidden(
                &dism_exe,
                &[
                    "/online",
                    "/enable-feature",
                    "/featurename:Microsoft-Windows-Subsystem-Linux",
                    "/all",
                    "/norestart",
                ],
            );
            append_sandbox_setup_log(&format!("DISM WSL (code={d1_code}): {d1_out}"));
            wsl_ok = d1_code == 0 || d1_code == 3010;
            if d1_code == 3010 || text_indicates_reboot(&d1_out) {
                needs_reboot = true;
            }
        }

        let mut vmp_ok = pre.vmp_enabled;
        if !vmp_ok {
            let (d2_code, d2_out) = run_system_cli_hidden(
                &dism_exe,
                &[
                    "/online",
                    "/enable-feature",
                    "/featurename:VirtualMachinePlatform",
                    "/all",
                    "/norestart",
                ],
            );
            append_sandbox_setup_log(&format!(
                "DISM VirtualMachinePlatform (code={d2_code}): {d2_out}"
            ));
            vmp_ok = d2_code == 0 || d2_code == 3010;
            if d2_code == 3010 || text_indicates_reboot(&d2_out) {
                needs_reboot = true;
            }
        }

        if wsl_ok && vmp_ok && !needs_reboot && modern_present {
            let wsl_exe = resolve_wsl_exe();
            let (sv_code, sv_out) =
                run_system_cli_hidden(&wsl_exe, &["--set-default-version", "2"]);
            append_sandbox_setup_log(&format!(
                "{} --set-default-version 2 (code={sv_code}): {sv_out}",
                wsl_exe.display()
            ));
            if text_indicates_reboot(&sv_out) {
                needs_reboot = true;
            }
        }

        if wsl_ok && vmp_ok {
            if needs_reboot {
                append_sandbox_setup_log(
                    "Offline sandbox features enabled; reboot required (exit 3010).",
                );
                3010
            } else {
                append_sandbox_setup_log("Offline sandbox features ready (exit 0).");
                0
            }
        } else {
            append_sandbox_setup_log(&format!(
                "Offline sandbox setup incomplete (wsl_ok={wsl_ok}, vmp_ok={vmp_ok}, needs_reboot={needs_reboot}); exit 1."
            ));
            1
        }
    }
}

/// Build PowerShell snippet that creates a temporary shortcut pointing to
/// `<install_dir>\Hi0.exe --show-window` so de-elevated launch via `explorer.exe`
/// passes `--show-window` and reveals the window after install or self-update.
pub fn build_relaunch_hi0_ps_script(install_dir: &Path, shortcut_path: &Path) -> String {
    let inst_str = escape_ps(&install_dir.to_string_lossy());
    let lnk_str = escape_ps(&shortcut_path.to_string_lossy());
    format!(
        r#"$ErrorActionPreference = 'Stop'
$instDir = '{inst_str}'
$hi0Exe = Join-Path $instDir 'Hi0.exe'
$lnkPath = '{lnk_str}'
$lnkDir = Split-Path -Parent $lnkPath
if ($lnkDir) {{ New-Item -ItemType Directory -Path $lnkDir -Force | Out-Null }}
$ws = New-Object -ComObject WScript.Shell
$sc = $ws.CreateShortcut($lnkPath)
$sc.TargetPath = $hi0Exe
$sc.Arguments = '--show-window'
$sc.WorkingDirectory = $instDir
$sc.Save()
"#
    )
}

/// Launch Hi0.exe de-elevated as normal user via `%SystemRoot%\explorer.exe` with `--show-window`
/// so post-install and post-upgrade relaunches always reveal the main window.
pub fn launch_hi0_de_elevated(install_dir: &Path) {
    #[cfg(windows)]
    {
        if ensure_no_reparse_ancestors(install_dir).is_err() {
            return;
        }
        let hi0_exe = install_dir.join("Hi0.exe");
        if !hi0_exe.is_file() || is_reparse_or_symlink(&hi0_exe).unwrap_or(true) {
            return;
        }

        // Best-effort one-shot show-window marker as fallback if explorer launches Hi0.exe directly
        if let Ok(local_app_data) = env::var("LOCALAPPDATA") {
            let trimmed = local_app_data.trim();
            if !trimmed.is_empty() {
                let marker_dir = PathBuf::from(trimmed).join("Hi0");
                if safe_create_dir_all_no_reparse(&marker_dir).is_ok() {
                    let marker = marker_dir.join("show-window-once");
                    if !is_reparse_or_symlink(&marker).unwrap_or(true) {
                        let _ = fs::write(&marker, b"1");
                    }
                }
            }
        }

        // Stage temporary .lnk shortcut in %ProgramData%\Hi0 (readable by interactive users
        // even under split-account UAC; never falls back to user-writable %TEMP%).
        if let Ok(program_data) = env::var("ProgramData") {
            let trimmed = program_data.trim();
            if !trimmed.is_empty() {
                let shortcut_base = PathBuf::from(trimmed).join("Hi0");
                if safe_create_dir_all_no_reparse(&shortcut_base).is_ok() {
                    let lnk_path =
                        shortcut_base.join(format!("hi0-relaunch-{}.lnk", std::process::id()));
                    if !is_reparse_or_symlink(&lnk_path).unwrap_or(true) {
                        let ps_script = build_relaunch_hi0_ps_script(install_dir, &lnk_path);
                        let (code, _) = run_ps_hidden(&ps_script);
                        if code == 0 && lnk_path.is_file() {
                            let _ = Command::new(explorer_exe()).arg(&lnk_path).spawn();
                            let escaped_lnk = escape_ps(&lnk_path.to_string_lossy());
                            let _ = Command::new(powershell_exe())
                                .args([
                                    "-NoProfile",
                                    "-NonInteractive",
                                    "-Command",
                                    &format!(
                                        "Start-Sleep -Seconds 10; Remove-Item -Force '{}' -ErrorAction SilentlyContinue",
                                        escaped_lnk
                                    ),
                                ])
                                .stdin(Stdio::null())
                                .creation_flags(CREATE_NO_WINDOW)
                                .spawn();
                            return;
                        }
                    }
                }
            }
        }

        let _ = Command::new(explorer_exe()).arg(hi0_exe).spawn();
    }
    #[cfg(not(windows))]
    {
        let _ = install_dir;
    }
}

pub fn reboot_windows_now() {
    #[cfg(windows)]
    {
        let _ = Command::new(system32_exe("shutdown.exe"))
            .args(["/r", "/t", "0"])
            .stdin(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .spawn();
    }
}

/// Spawn a temporary copy of this executable inside a freshly created Administrators-only
/// ACL'd directory (`%SystemRoot%\Temp\hi0-setup-uninst-...`) so `<install_dir>\Uninstall.exe`
/// and `<install_dir>` can be deleted without file locks or `%TEMP%` TOCTOU binary-swap LPE.
pub fn spawn_uninstall_worker(
    install_dir: &Path,
    purge_cache: bool,
    silent: bool,
) -> Result<(), String> {
    let cur = env::current_exe().map_err(|e| e.to_string())?;
    let worker_dir = create_admin_only_unique_dir("hi0-setup-uninst")?;
    let worker_exe = worker_dir.join("hi0-uninstall-worker.exe");

    let mut src = File::open(&cur)
        .map_err(|e| format!("Failed to read installer binary for uninstall worker: {e}"))?;
    let mut dst = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&worker_exe)
        .map_err(|e| format!("Failed to stage uninstall worker: {e}"))?;
    io::copy(&mut src, &mut dst)
        .map_err(|e| format!("Failed to copy uninstall worker binary: {e}"))?;
    drop(dst);

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&worker_exe, fs::Permissions::from_mode(0o700));
    }

    let mut cmd = Command::new(&worker_exe);
    cmd.arg("--uninstall-worker").arg(install_dir);
    if purge_cache {
        cmd.arg("--purge");
    }
    if silent {
        cmd.arg("/S");
    }
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd.spawn()
        .map_err(|e| format!("Failed to spawn uninstall worker: {e}"))?;
    Ok(())
}

fn retry_safe_remove_dir(path: &Path, attempts: usize) -> Result<(), String> {
    let mut last_err: Option<io::Error> = None;
    for i in 0..attempts {
        match safe_remove_dir_all_no_reparse(path) {
            Ok(()) => return Ok(()),
            Err(err) if err.kind() == io::ErrorKind::PermissionDenied => {
                // Reparse point / symlink refusal or hard permission failure: abort immediately if reparse
                if is_reparse_or_symlink(path).unwrap_or(false)
                    || err.to_string().contains("reparse")
                    || err.to_string().contains("symlink")
                {
                    return Err(format!("Refused unsafe path {}: {err}", path.display()));
                }
                last_err = Some(err);
            }
            Err(err) => {
                last_err = Some(err);
            }
        }
        if i + 1 < attempts {
            std::thread::sleep(Duration::from_millis(250));
        }
    }
    Err(format!(
        "Failed to remove directory {}: {}",
        path.display(),
        last_err
            .map(|e| e.to_string())
            .unwrap_or_else(|| "unknown error".to_string())
    ))
}

#[cfg_attr(not(windows), allow(dead_code))]
fn retry_safe_remove_file(path: &Path, attempts: usize) -> Result<(), String> {
    let mut last_err: Option<io::Error> = None;
    for i in 0..attempts {
        match safe_remove_file_no_reparse(path) {
            Ok(()) => return Ok(()),
            Err(err) if err.kind() == io::ErrorKind::PermissionDenied => {
                if is_reparse_or_symlink(path).unwrap_or(false)
                    || err.to_string().contains("reparse")
                    || err.to_string().contains("symlink")
                {
                    return Err(format!("Refused unsafe file {}: {err}", path.display()));
                }
                last_err = Some(err);
            }
            Err(err) => {
                last_err = Some(err);
            }
        }
        if i + 1 < attempts {
            std::thread::sleep(Duration::from_millis(250));
        }
    }
    Err(format!(
        "Failed to remove file {}: {}",
        path.display(),
        last_err
            .map(|e| e.to_string())
            .unwrap_or_else(|| "unknown error".to_string())
    ))
}

pub fn perform_uninstall_in_place(
    install_dir: &Path,
    purge_cache: bool,
    is_temp_worker: bool,
) -> Result<(), String> {
    ensure_no_reparse_ancestors(install_dir)
        .map_err(|e| format!("Refusing to uninstall from unsafe path: {e}"))?;
    stop_running_hi0();

    let mut errors: Vec<String> = Vec::new();

    #[cfg(windows)]
    {
        // Remove Start Menu & Desktop shortcuts safely (never following junctions)
        if let Ok(public_dir) = env::var("PUBLIC") {
            let trimmed = public_dir.trim();
            if !trimmed.is_empty() {
                let common_desktop_lnk = PathBuf::from(trimmed)
                    .join("Desktop")
                    .join("Hi0 Computer.lnk");
                if let Err(e) = safe_remove_file_no_reparse(&common_desktop_lnk) {
                    errors.push(e.to_string());
                }
            }
        }
        if let Ok(program_data) = env::var("ProgramData") {
            let trimmed = program_data.trim();
            if !trimmed.is_empty() {
                let common_start = PathBuf::from(trimmed)
                    .join("Microsoft")
                    .join("Windows")
                    .join("Start Menu")
                    .join("Programs")
                    .join("Hi0 Computer");
                if let Err(e) = safe_remove_dir_all_no_reparse(&common_start) {
                    errors.push(e.to_string());
                }
            }
        }
        if let Ok(profile) = env::var("USERPROFILE") {
            let trimmed = profile.trim();
            if !trimmed.is_empty() {
                let user_desktop_lnk = PathBuf::from(trimmed)
                    .join("Desktop")
                    .join("Hi0 Computer.lnk");
                let _ = safe_remove_file_no_reparse(&user_desktop_lnk);
            }
        }
        if let Ok(app_data) = env::var("APPDATA") {
            let trimmed = app_data.trim();
            if !trimmed.is_empty() {
                let user_start = PathBuf::from(trimmed)
                    .join("Microsoft")
                    .join("Windows")
                    .join("Start Menu")
                    .join("Programs")
                    .join("Hi0 Computer");
                let _ = safe_remove_dir_all_no_reparse(&user_start);
            }
        }

        // Remove uninstall/install registry entries via absolute PowerShell
        let reg_script = r#"
$ErrorActionPreference = 'SilentlyContinue'
Remove-Item -Recurse -Force 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Hi0Computer'
Remove-Item -Recurse -Force 'HKLM:\Software\Hi0Computer'
Remove-Item -Recurse -Force 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Hi0Computer'
Remove-Item -Recurse -Force 'HKCU:\Software\Hi0Computer'
"#;
        let _ = run_ps_hidden(reg_script);

        if purge_cache {
            let wsl_exe = resolve_wsl_exe();
            let _ = run_system_cli_hidden(&wsl_exe, &["--terminate", "Hi0Computer"]);
            let _ = run_system_cli_hidden(&wsl_exe, &["--unregister", "Hi0Computer"]);
            let _ = run_system_cli_hidden(&wsl_exe, &["--terminate", "hi0-computer"]);
            let _ = run_system_cli_hidden(&wsl_exe, &["--unregister", "hi0-computer"]);

            if let Ok(local_app_data) = env::var("LOCALAPPDATA") {
                let trimmed = local_app_data.trim();
                if !trimmed.is_empty() {
                    let app_data = PathBuf::from(trimmed).join("Hi0");
                    if let Err(e) = retry_safe_remove_dir(&app_data, 10) {
                        errors.push(e);
                    }
                }
            }
            if let Ok(profile) = env::var("USERPROFILE") {
                let trimmed = profile.trim();
                if !trimmed.is_empty() {
                    let home = PathBuf::from(trimmed);
                    let _ = safe_remove_dir_all_no_reparse(
                        &home.join(".agents").join("skills").join("hi0-computer"),
                    );
                    let _ = safe_remove_dir_all_no_reparse(
                        &home.join(".claude").join("skills").join("hi0-computer"),
                    );
                }
            }
        }

        if install_dir.exists() {
            if let Err(e) = retry_safe_remove_dir(&install_dir.join("runtime"), 10) {
                errors.push(e);
            }
            if let Err(e) = retry_safe_remove_file(&install_dir.join("Hi0.exe"), 10) {
                errors.push(e);
            }
            if let Err(e) = retry_safe_remove_file(&install_dir.join("THIRD_PARTY_NOTICES.md"), 4) {
                errors.push(e);
            }
            if is_temp_worker {
                if let Err(e) = retry_safe_remove_file(&install_dir.join("Uninstall.exe"), 10) {
                    errors.push(e);
                }
                for i in 0..10 {
                    match fs::remove_dir(install_dir) {
                        Ok(()) => break,
                        Err(err) if err.kind() == io::ErrorKind::NotFound => break,
                        Err(_) if i < 9 => std::thread::sleep(Duration::from_millis(250)),
                        Err(_) => break,
                    }
                }
            }
        }

        // Schedule delayed cleanup of the worker's own Administrators-only staging directory
        if is_temp_worker {
            if let Ok(self_exe) = env::current_exe() {
                if let Some(worker_dir) = self_exe.parent() {
                    let is_our_staging_dir = worker_dir
                        .file_name()
                        .and_then(|n| n.to_str())
                        .map(|n| n.starts_with("hi0-setup-uninst-"))
                        .unwrap_or(false);
                    let target_to_clean = if is_our_staging_dir {
                        worker_dir.to_path_buf()
                    } else {
                        self_exe
                    };
                    let escaped = escape_ps(&target_to_clean.to_string_lossy());
                    let _ = Command::new(powershell_exe())
                        .args([
                            "-NoProfile",
                            "-NonInteractive",
                            "-Command",
                            &format!(
                                "Start-Sleep -Seconds 2; Remove-Item -Recurse -Force '{}' -ErrorAction SilentlyContinue",
                                escaped
                            ),
                        ])
                        .stdin(Stdio::null())
                        .creation_flags(CREATE_NO_WINDOW)
                        .spawn();
                }
            }
        }
    }

    #[cfg(not(windows))]
    {
        let _ = (purge_cache, is_temp_worker);
        if install_dir.exists() {
            if let Err(e) = retry_safe_remove_dir(install_dir, 2) {
                errors.push(e);
            }
        }
    }

    if !errors.is_empty() {
        return Err(errors.join("; "));
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn relaunch_shortcut_script_passes_show_window_and_escapes_quotes() {
        let script = build_relaunch_hi0_ps_script(
            Path::new(r"C:\Program Files\O'Brien\Hi0"),
            Path::new(r"C:\ProgramData\Hi0\hi0-relaunch-123.lnk"),
        );
        assert!(script.contains("$sc.Arguments = '--show-window'"));
        assert!(script.contains("O''Brien"));
        assert!(script.contains("Join-Path $instDir 'Hi0.exe'"));
        assert!(script.contains("hi0-relaunch-123.lnk"));
    }

    #[test]
    fn resolves_absolute_system_tools_and_admin_only_sddl() {
        assert_eq!(ADMIN_ONLY_SDDL, "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)");
        let dism = system32_exe("dism.exe");
        let ps = powershell_exe();
        let exp = explorer_exe();
        assert!(dism.to_string_lossy().contains("System32"));
        assert!(dism.to_string_lossy().ends_with("dism.exe"));
        assert!(ps.to_string_lossy().ends_with("powershell.exe"));
        assert!(exp.to_string_lossy().ends_with("explorer.exe"));
    }

    #[test]
    fn allocates_unique_admin_temp_directories() {
        let a = create_admin_only_unique_dir("hi0-setup-test").unwrap();
        let b = create_admin_only_unique_dir("hi0-setup-test").unwrap();
        assert_ne!(a, b);
        assert!(a.is_dir());
        assert!(b.is_dir());
        let _ = fs::remove_dir_all(&a);
        let _ = fs::remove_dir_all(&b);
    }

    #[test]
    fn parses_dism_and_reboot_signals_in_installer() {
        let table = "Microsoft-Windows-Subsystem-Linux | Enabled\nVirtualMachinePlatform | Enable Pending\n";
        assert_eq!(
            parse_dism_feature_precheck(table),
            DismFeaturePrecheck {
                wsl_enabled: true,
                vmp_enabled: true,
                reboot_pending: true,
            }
        );
        assert!(text_indicates_reboot("需要重新启动计算机"));
        assert!(text_indicates_wsl_issue("0x80370102"));
        assert!(!text_indicates_wsl_issue("WSL version: 2.7.14.0"));

        let mut utf16 = vec![0xffu8, 0xfe];
        for u in "WSL 2\r\n".encode_utf16() {
            utf16.extend_from_slice(&u.to_le_bytes());
        }
        assert_eq!(decode_windows_cli_bytes(&utf16), "WSL 2\n");
    }

    #[cfg(unix)]
    #[test]
    fn uninstall_returns_error_on_reparse_target() {
        use std::os::unix::fs::symlink;

        let dir = env::temp_dir().join(format!("hi0-uninst-sec-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let victim = dir.join("victim");
        fs::create_dir_all(&victim).unwrap();
        fs::write(victim.join("important.txt"), b"SAFE").unwrap();

        let link = dir.join("Hi0-link");
        symlink(&victim, &link).unwrap();

        let err = perform_uninstall_in_place(&link, false, false).unwrap_err();
        assert!(err.contains("unsafe") || err.contains("reparse") || err.contains("symlink"));
        assert_eq!(fs::read(victim.join("important.txt")).unwrap(), b"SAFE");

        let _ = fs::remove_dir_all(&dir);
    }
}
