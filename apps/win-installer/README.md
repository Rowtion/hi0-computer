# Hi0 Computer Windows Installer (Inno Setup 6)

Standard Windows installer for Hi0 Computer built with **Inno Setup 6** (`ISCC.exe`).

## Why Inno Setup 6

- **Authenticode-safe**: Produces a standard signed PE installer (`Hi0-<ver>-win-<arch>-setup.exe`) and standard uninstaller (`unins000.exe`) with zero PE-truncation or custom SFX trailer conflicts. When signing credentials (`HI0_WIN_SIGN_PFX` or `HI0_WIN_SIGN_CERT_SHA1`) are configured, `scripts/build-win.ps1` passes `/DMySignTool=hi0sign` and `/Shi0sign=...` to `ISCC.exe` so Inno Setup enables `SignTool` + `SignedUninstaller=yes` and signs both `unins000.exe` and the setup executable with SHA-256 + RFC 3161 timestamping.
- **Bilingual**: Supports `English` and `ChineseSimplified` (`$0804`) out of the box (uses Inno Setup's bundled `ChineseSimplified.isl` when available, with a built-in fallback overlay in `Languages/ChineseSimplified.isl`).
- **Cooperative Restart Manager shutdown & upgrade cleanup**: Installs to `%ProgramFiles%\Hi0` (`AppId=Hi0Computer`) without a startup `AppMutex` blocker so `CloseApplications=yes` and Windows Restart Manager run cleanly during interactive upgrades and uninstalls. `Hi0.exe` handles `WM_QUERYENDSESSION`/`WM_ENDSESSION` (`ENDSESSION_CLOSEAPP`) to gracefully shut down its local Hub, release `Local\Hi0ComputerSingleInstanceMutex`, and exit (while normal window close clicks still hide to the system tray). Silent runs retain automatic `Hi0.exe` teardown and wait for `Local\Hi0ComputerSingleInstanceMutex` to clear. Before deleting or extracting files in both interactive and silent runs, the installer stops only `node.exe` processes whose executable path starts with `{app}\runtime\` (such as external MCP clients) while leaving unrelated `node.exe` processes untouched, and `[InstallDelete]` clears `{app}\runtime` on in-place upgrades (alongside legacy `%LOCALAPPDATA%\Programs\Hi0` cleanup) so stale hoisted `node_modules` and obsolete hashed console assets never accumulate. Interactive installs launch `Hi0.exe --show-window` de-elevated after setup.
- **Single uninstaller source of truth**: `[UninstallRun]` invokes the bundled Node runtime with `runtime\packages\wland-hub\dist\hi0-cli.js uninstall --yes` (backed by `packages/wland-hub/src/uninstaller.ts`) before files are deleted, and `[UninstallDelete]` cleans `%ProgramData%\Hi0` and legacy `%LOCALAPPDATA%\Programs\Hi0`.

## Building

Run from the repository root on Windows (with Inno Setup 6 installed, preinstalled on GitHub `windows-latest` runners):

```powershell
pwsh -File scripts/build-win.ps1 -Arch x64
```

To compile the `.iss` script manually after staging `dist\Hi0-win-x64`:

```powershell
iscc /DMyAppVersion=0.3.0 /DMyAppFileVersion=0.3.0.0 /DMyAppArch=x64 `
     /DMySourceDir=..\..\dist\Hi0-win-x64 /DMyOutputDir=..\..\dist `
     apps\win-installer\hi0-setup.iss
```

## Silent Install & Uninstall Flags

- Silent install: `Hi0-0.3.0-win-x64-setup.exe /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP-`
- Silent upgrade + de-elevated relaunch: `Hi0-0.3.0-win-x64-setup.exe /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP- /DIR="C:\Program Files\Hi0" /RELAUNCH`
- Silent uninstall: `"C:\Program Files\Hi0\unins000.exe" /VERYSILENT /SUPPRESSMSGBOXES /NORESTART`
