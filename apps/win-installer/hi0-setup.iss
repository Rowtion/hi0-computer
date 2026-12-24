; Hi0 Computer Windows Installer (Inno Setup 6)
; Standard, Authenticode-compatible setup & unins000.exe uninstaller.
;
; Build via scripts/build-win.ps1 or directly with ISCC:
;   iscc /DMyAppVersion=0.3.0 /DMyAppFileVersion=0.3.0.0 /DMyAppArch=x64 \
;        /DMySourceDir=..\..\dist\Hi0-win-x64 /DMyOutputDir=..\..\dist \
;        apps\win-installer\hi0-setup.iss

#ifndef MyAppVersion
  #define MyAppVersion "0.4.0"
#endif
#ifndef MyAppFileVersion
  #define MyAppFileVersion "0.4.0.0"
#endif
#ifndef MyAppArch
  #define MyAppArch "x64"
#endif
#ifndef MySourceDir
  #define MySourceDir "..\..\dist\Hi0-win-" + MyAppArch
#endif
#ifndef MyOutputDir
  #define MyOutputDir "..\..\dist"
#endif
#ifndef MyOutputBaseFilename
  #define MyOutputBaseFilename "Hi0-" + MyAppVersion + "-win-" + MyAppArch + "-setup"
#endif

[Setup]
AppId=Hi0Computer
AppName=Hi0 Computer
AppVersion={#MyAppVersion}
AppVerName=Hi0 Computer {#MyAppVersion}
AppPublisher=Hi0
AppPublisherURL=https://hi0.app
AppSupportURL=https://github.com/Rowtion/hi0-computer/issues
AppUpdatesURL=https://github.com/Rowtion/hi0-computer/releases
DefaultDirName={autopf}\Hi0
DefaultGroupName=Hi0 Computer
DisableProgramGroupPage=yes
PrivilegesRequired=admin
CloseApplications=yes
CloseApplicationsFilter=*.exe,*.dll,*.node
RestartApplications=no
OutputDir={#MyOutputDir}
OutputBaseFilename={#MyOutputBaseFilename}
SetupIconFile=..\win-shell\resources\AppIcon.ico
UninstallDisplayIcon={app}\Hi0.exe
UninstallDisplayName=Hi0 Computer
VersionInfoVersion={#MyAppFileVersion}
VersionInfoTextVersion={#MyAppVersion}
VersionInfoCompany=Hi0
VersionInfoDescription=Hi0 Computer Setup
VersionInfoProductName=Hi0 Computer
VersionInfoProductVersion={#MyAppFileVersion}
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
ShowLanguageDialog=auto
UsePreviousLanguage=no
#if MyAppArch == "arm64"
ArchitecturesAllowed=arm64
ArchitecturesInstallIn64BitMode=arm64
#elif VER >= EncodeVer(6, 3, 0, 0)
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
#else
ArchitecturesAllowed=x64
ArchitecturesInstallIn64BitMode=x64
#endif

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"
#if FileExists(AddBackslash(CompilerPath) + "Languages\ChineseSimplified.isl")
Name: "chinesesimplified"; MessagesFile: "compiler:Languages\ChineseSimplified.isl"
#else
Name: "chinesesimplified"; MessagesFile: "compiler:Default.isl,Languages\ChineseSimplified.isl"
#endif

[CustomMessages]
english.DesktopShortcut=Create a &desktop shortcut
chinesesimplified.DesktopShortcut=创建桌面快捷方式(&D)
english.AdditionalShortcuts=Additional shortcuts:
chinesesimplified.AdditionalShortcuts=附加快捷方式:
english.LaunchHi0=Launch Hi0 Computer
chinesesimplified.LaunchHi0=运行 Hi0 Computer
english.UninstallHi0=Uninstall Hi0 Computer
chinesesimplified.UninstallHi0=卸载 Hi0 Computer

[Tasks]
Name: "desktopicon"; Description: "{cm:DesktopShortcut}"; GroupDescription: "{cm:AdditionalShortcuts}"; Flags: unchecked

[Files]
Source: "{#MySourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[InstallDelete]
; Remove pre-Inno legacy custom uninstaller, legacy per-user install directory, and previous bundled runtime on upgrade
Type: files; Name: "{app}\Uninstall.exe"
Type: filesandordirs; Name: "{localappdata}\Programs\Hi0"
Type: filesandordirs; Name: "{app}\runtime"

[Icons]
Name: "{group}\Hi0 Computer"; Filename: "{app}\Hi0.exe"; WorkingDir: "{app}"
Name: "{group}\{cm:UninstallHi0}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\Hi0 Computer"; Filename: "{app}\Hi0.exe"; WorkingDir: "{app}"; Tasks: desktopicon

[Registry]
Root: HKLM; Subkey: "Software\Hi0Computer"; ValueType: string; ValueName: "InstallDir"; ValueData: "{app}"; Flags: uninsdeletekey
; Remove legacy pre-Inno uninstall/install registry keys if upgrading from an older install
Root: HKLM; Subkey: "Software\Microsoft\Windows\CurrentVersion\Uninstall\Hi0Computer"; Flags: deletekey dontcreatekey
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Uninstall\Hi0Computer"; Flags: deletekey dontcreatekey
Root: HKCU; Subkey: "Software\Hi0Computer"; Flags: deletekey dontcreatekey

[Run]
; Inno Setup natively launches postinstall entries de-elevated as the original interactive user
Filename: "{app}\Hi0.exe"; Parameters: "--show-window"; Description: "{cm:LaunchHi0}"; Flags: nowait postinstall skipifsilent
; Support silent in-app self-update relaunch when explicitly invoked with /RELAUNCH or --relaunch
Filename: "{app}\Hi0.exe"; Parameters: "--show-window"; Flags: nowait runasoriginaluser skipifnotsilent; Check: ShouldRelaunchAfterSilentInstall

[UninstallRun]
; Unified uninstaller source of truth (packages/wland-hub/src/uninstaller.ts via hi0-cli.js)
; Runs before Inno Setup removes {app}\runtime so WSL2 distro, MCP configs, skills, and app data are cleaned cleanly
Filename: "{app}\runtime\node.exe"; Parameters: """{app}\runtime\packages\wland-hub\dist\hi0-cli.js"" uninstall --yes"; WorkingDir: "{app}\runtime"; Flags: runhidden waituntilterminated skipifdoesntexist; RunOnceId: "Hi0UnifiedUninstall"

[UninstallDelete]
Type: filesandordirs; Name: "{commonappdata}\Hi0"
Type: filesandordirs; Name: "{localappdata}\Programs\Hi0"
Type: filesandordirs; Name: "{app}\runtime"
Type: dirifempty; Name: "{app}"

[Code]
const
  Hi0SingleInstanceMutex = 'Local\Hi0ComputerSingleInstanceMutex';

procedure StopRunningHi0Processes;
var
  ResultCode: Integer;
begin
  if Exec(ExpandConstant('{sys}\taskkill.exe'), '/F /T /IM Hi0.exe', '', SW_HIDE, ewWaitUntilTerminated, ResultCode) then
  begin
    if ResultCode = 0 then
      Sleep(500);
  end;
end;

function WaitForHi0MutexRelease(TimeoutMs: Integer): Boolean;
var
  Elapsed: Integer;
begin
  Elapsed := 0;
  while CheckForMutexes(Hi0SingleInstanceMutex) and (Elapsed < TimeoutMs) do
  begin
    Sleep(100);
    Elapsed := Elapsed + 100;
  end;
  Result := not CheckForMutexes(Hi0SingleInstanceMutex);
end;

procedure StopBundledRuntimeNodeProcesses;
var
  RuntimeDir: String;
  RuntimePrefix: String;
  EscapedPrefix: String;
  PsExe: String;
  Script: String;
  Params: String;
  ResultCode: Integer;
begin
  RuntimeDir := ExpandConstant('{app}\runtime');
  if not DirExists(RuntimeDir) then
    Exit;

  RuntimePrefix := AddBackslash(RuntimeDir);
  EscapedPrefix := RuntimePrefix;
  StringChangeEx(EscapedPrefix, '''', '''''', True);

  PsExe := ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe');
  Script :=
    '$prefix = ''' + EscapedPrefix + '''; ' +
    '$procs = @(Get-CimInstance Win32_Process -Filter ''Name=''''node.exe'''''' -ErrorAction SilentlyContinue | ' +
    'Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase) }); ' +
    'foreach ($p in $procs) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }; ' +
    'if ($procs.Count -gt 0) { Wait-Process -Id ($procs | ForEach-Object { $_.ProcessId }) -Timeout 5 -ErrorAction SilentlyContinue }';
  Params := '-NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "' + Script + '"';

  Exec(PsExe, Params, '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
end;

function HasRelaunchArg: Boolean;
var
  I: Integer;
  Arg: String;
begin
  Result := False;
  for I := 1 to ParamCount do
  begin
    Arg := ParamStr(I);
    if (CompareText(Arg, '/RELAUNCH') = 0) or (CompareText(Arg, '--relaunch') = 0) then
    begin
      Result := True;
      Exit;
    end;
  end;
end;

function ShouldRelaunchAfterSilentInstall: Boolean;
begin
  Result := HasRelaunchArg;
end;

function InitializeSetup: Boolean;
begin
  if WizardSilent then
  begin
    StopRunningHi0Processes;
    WaitForHi0MutexRelease(5000);
  end;
  Result := True;
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssInstall then
  begin
    if WizardSilent and CheckForMutexes(Hi0SingleInstanceMutex) then
      StopRunningHi0Processes;
    WaitForHi0MutexRelease(5000);
    StopBundledRuntimeNodeProcesses;
  end;
end;

function InitializeUninstall: Boolean;
begin
  if UninstallSilent then
  begin
    StopRunningHi0Processes;
    WaitForHi0MutexRelease(5000);
  end;
  Result := True;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if CurUninstallStep = usUninstall then
  begin
    if UninstallSilent and CheckForMutexes(Hi0SingleInstanceMutex) then
      StopRunningHi0Processes;
    WaitForHi0MutexRelease(5000);
    StopBundledRuntimeNodeProcesses;
  end;
end;
