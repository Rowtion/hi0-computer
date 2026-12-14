use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

fn escape_ps(s: &str) -> String {
    s.replace('\'', "''")
}

#[cfg(windows)]
fn run_ps_hidden(script: &str) -> (i32, String) {
    match Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script])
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
        let wt: Vec<u16> = OsStr::new(title).encode_wide().chain(std::iter::once(0)).collect();
        let wm: Vec<u16> = OsStr::new(message).encode_wide().chain(std::iter::once(0)).collect();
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

pub fn webview_temp_dir() -> PathBuf {
    let dir = env::temp_dir().join("hi0-setup-webview2");
    let _ = fs::create_dir_all(&dir);
    dir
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

pub fn cleanup_legacy_per_user_install() {
    #[cfg(windows)]
    {
        let script = r#"
$ErrorActionPreference = 'SilentlyContinue'
$legacyDir = Join-Path $env:LOCALAPPDATA 'Programs\Hi0'
if (Test-Path $legacyDir) { Remove-Item -Recurse -Force $legacyDir }
$userDesktop = [Environment]::GetFolderPath('Desktop')
Remove-Item -Force (Join-Path $userDesktop 'Hi0 Computer.lnk')
$userStart = Join-Path ([Environment]::GetFolderPath('Programs')) 'Hi0 Computer'
if (Test-Path $userStart) { Remove-Item -Recurse -Force $userStart }
Remove-Item -Recurse -Force 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Hi0Computer'
Remove-Item -Recurse -Force 'HKCU:\Software\Hi0Computer'
"#;
        let _ = run_ps_hidden(script);
    }
}

#[cfg(windows)]
pub fn dir_size_kb(dir: &Path) -> u64 {
    fn walk(p: &Path) -> u64 {
        let mut total = 0u64;
        if let Ok(entries) = fs::read_dir(p) {
            for entry in entries.flatten() {
                let path = entry.path();
                if let Ok(meta) = entry.metadata() {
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
    #[cfg(windows)]
    {
        let dir_str = escape_ps(&install_dir.to_string_lossy());
        let ver_str = escape_ps(version);
        let size_kb = dir_size_kb(install_dir);
        let desktop_flag = if create_desktop_shortcut { "$true" } else { "$false" };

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
        let _ = (install_dir, version, create_desktop_shortcut);
    }
    Ok(())
}

/// Run `"<install_dir>\Hi0.exe" --setup-sandbox` completely hidden (`CREATE_NO_WINDOW`).
/// Returns `3010` if Windows reboot is required, `0` if ready, or non-zero otherwise.
pub fn run_sandbox_setup(install_dir: &Path) -> i32 {
    #[cfg(windows)]
    {
        let hi0_exe = install_dir.join("Hi0.exe");
        if !hi0_exe.is_file() {
            return 1;
        }
        match Command::new(&hi0_exe)
            .arg("--setup-sandbox")
            .creation_flags(CREATE_NO_WINDOW)
            .status()
        {
            Ok(status) => status.code().unwrap_or(1),
            Err(_) => 1,
        }
    }
    #[cfg(not(windows))]
    {
        let _ = install_dir;
        0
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

/// Launch Hi0.exe de-elevated as normal user via explorer.exe with `--show-window`
/// so post-install and post-upgrade relaunches always reveal the main window.
pub fn launch_hi0_de_elevated(install_dir: &Path) {
    #[cfg(windows)]
    {
        // Best-effort one-shot show-window marker as fallback if explorer launches Hi0.exe directly
        if let Ok(local_app_data) = env::var("LOCALAPPDATA") {
            let trimmed = local_app_data.trim();
            if !trimmed.is_empty() {
                let marker_dir = PathBuf::from(trimmed).join("Hi0");
                let _ = fs::create_dir_all(&marker_dir);
                let _ = fs::write(marker_dir.join("show-window-once"), b"1");
            }
        }

        // Prefer a temporary .lnk shortcut in %ProgramData%\Hi0 (readable by all interactive users
        // even under split-account UAC) so explorer.exe passes `--show-window` de-elevated.
        let shortcut_base = env::var("ProgramData")
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
            .map(|v| PathBuf::from(v).join("Hi0"))
            .unwrap_or_else(env::temp_dir);
        let lnk_path = shortcut_base.join(format!("hi0-relaunch-{}.lnk", std::process::id()));
        let ps_script = build_relaunch_hi0_ps_script(install_dir, &lnk_path);
        let (code, _) = run_ps_hidden(&ps_script);
        if code == 0 && lnk_path.is_file() {
            let _ = Command::new("explorer.exe").arg(&lnk_path).spawn();
            let escaped_lnk = escape_ps(&lnk_path.to_string_lossy());
            let _ = Command::new("powershell.exe")
                .args([
                    "-NoProfile",
                    "-NonInteractive",
                    "-Command",
                    &format!(
                        "Start-Sleep -Seconds 10; Remove-Item -Force '{}' -ErrorAction SilentlyContinue",
                        escaped_lnk
                    ),
                ])
                .creation_flags(CREATE_NO_WINDOW)
                .spawn();
            return;
        }

        let hi0_exe = install_dir.join("Hi0.exe");
        let _ = Command::new("explorer.exe").arg(hi0_exe).spawn();
    }
    #[cfg(not(windows))]
    {
        let _ = install_dir;
    }
}

pub fn reboot_windows_now() {
    #[cfg(windows)]
    {
        let _ = Command::new("shutdown.exe")
            .args(["/r", "/t", "0"])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn();
    }
}

/// Spawn a temporary copy of this executable to execute uninstall cleanly so
/// `<install_dir>\Uninstall.exe` and `<install_dir>` can be deleted without file locks.
pub fn spawn_uninstall_worker(install_dir: &Path, purge_cache: bool, silent: bool) -> Result<(), String> {
    let cur = env::current_exe().map_err(|e| e.to_string())?;
    let temp_worker = env::temp_dir().join(format!("hi0-uninstall-worker-{}.exe", std::process::id()));
    fs::copy(&cur, &temp_worker).map_err(|e| format!("Failed to stage uninstall worker: {e}"))?;

    let mut cmd = Command::new(&temp_worker);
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

pub fn perform_uninstall_in_place(
    install_dir: &Path,
    purge_cache: bool,
    is_temp_worker: bool,
) -> Result<(), String> {
    stop_running_hi0();

    #[cfg(windows)]
    {
        let dir_str = escape_ps(&install_dir.to_string_lossy());
        let purge_flag = if purge_cache { "$true" } else { "$false" };
        let script = format!(
            r#"
$ErrorActionPreference = 'SilentlyContinue'
$instDir = '{dir_str}'

$commonDesktop = [Environment]::GetFolderPath('CommonDesktopDirectory')
Remove-Item -Force (Join-Path $commonDesktop 'Hi0 Computer.lnk')
$commonStart = Join-Path ([Environment]::GetFolderPath('CommonPrograms')) 'Hi0 Computer'
if (Test-Path $commonStart) {{ Remove-Item -Recurse -Force $commonStart }}

$userDesktop = [Environment]::GetFolderPath('Desktop')
Remove-Item -Force (Join-Path $userDesktop 'Hi0 Computer.lnk')
$userStart = Join-Path ([Environment]::GetFolderPath('Programs')) 'Hi0 Computer'
if (Test-Path $userStart) {{ Remove-Item -Recurse -Force $userStart }}

Remove-Item -Recurse -Force 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Hi0Computer'
Remove-Item -Recurse -Force 'HKLM:\Software\Hi0Computer'
Remove-Item -Recurse -Force 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Hi0Computer'
Remove-Item -Recurse -Force 'HKCU:\Software\Hi0Computer'

if ({purge_flag}) {{
  $wslExe = Join-Path $env:ProgramFiles 'WSL\wsl.exe'
  if (-not (Test-Path $wslExe)) {{ $wslExe = 'wsl.exe' }}
  & $wslExe --terminate Hi0Computer 2>$null
  & $wslExe --unregister Hi0Computer 2>$null
  & $wslExe --terminate hi0-computer 2>$null
  & $wslExe --unregister hi0-computer 2>$null

  $appData = Join-Path $env:LOCALAPPDATA 'Hi0'
  if (Test-Path $appData) {{
    for ($i = 0; $i -lt 10; $i++) {{
      Remove-Item -Recurse -Force $appData
      if (-not (Test-Path $appData)) {{ break }}
      Start-Sleep -Milliseconds 250
    }}
  }}

  $userHome = [Environment]::GetFolderPath('UserProfile')
  if ($userHome) {{
    Remove-Item -Recurse -Force (Join-Path $userHome '.agents\skills\hi0-computer')
    Remove-Item -Recurse -Force (Join-Path $userHome '.claude\skills\hi0-computer')
  }}
}}

if (Test-Path $instDir) {{
  for ($i = 0; $i -lt 10; $i++) {{
    Remove-Item -Recurse -Force (Join-Path $instDir 'runtime')
    Remove-Item -Force (Join-Path $instDir 'Hi0.exe')
    Remove-Item -Force (Join-Path $instDir 'THIRD_PARTY_NOTICES.md')
    Remove-Item -Force (Join-Path $instDir 'Uninstall.exe')
    Remove-Item -Force $instDir
    if (-not (Test-Path $instDir)) {{ break }}
    Start-Sleep -Milliseconds 250
  }}
}}
"#
        );
        let _ = run_ps_hidden(&script);

        // Schedule delayed cleanup of the temporary uninstall worker binary itself
        if is_temp_worker {
            if let Ok(self_exe) = env::current_exe() {
                let self_str = escape_ps(&self_exe.to_string_lossy());
                let _ = Command::new("powershell.exe")
                    .args([
                        "-NoProfile",
                        "-NonInteractive",
                        "-Command",
                        &format!(
                            "Start-Sleep -Seconds 2; Remove-Item -Force '{}' -ErrorAction SilentlyContinue",
                            self_str
                        ),
                    ])
                    .creation_flags(CREATE_NO_WINDOW)
                    .spawn();
            }
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (purge_cache, is_temp_worker);
        let _ = fs::remove_dir_all(install_dir);
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::build_relaunch_hi0_ps_script;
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
}
