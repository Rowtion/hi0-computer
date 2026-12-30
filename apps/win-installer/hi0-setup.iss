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
AppPublisherURL=https://hi0.dev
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
#ifdef MySignTool
  #if MySignTool != ""
SignTool={#MySignTool}
SignedUninstaller=yes
  #endif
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

[UninstallDelete]
Type: filesandordirs; Name: "{commonappdata}\Hi0"
Type: filesandordirs; Name: "{localappdata}\Programs\Hi0"
Type: filesandordirs; Name: "{app}\runtime"
Type: dirifempty; Name: "{app}"

[Code]
const
  Hi0SingleInstanceMutex = 'Local\Hi0ComputerSingleInstanceMutex';
  PROCESS_QUERY_LIMITED_INFORMATION = $1000;
  TOKEN_ASSIGN_PRIMARY = $0001;
  TOKEN_DUPLICATE = $0002;
  TOKEN_QUERY = $0008;
  TOKEN_ADJUST_DEFAULT = $0080;
  TOKEN_ADJUST_SESSIONID = $0100;
  TOKEN_USER_INFO_CLASS = 1;
  SECURITY_IMPERSONATION = 2;
  TOKEN_PRIMARY = 1;
  LOGON_WITH_PROFILE = $00000001;
  CREATE_UNICODE_ENVIRONMENT = $00000400;
  CREATE_NO_WINDOW = $08000000;
  STARTF_USESHOWWINDOW = $00000001;
  WAIT_OBJECT_0 = $00000000;
  WAIT_TIMEOUT = $00000102;
  UNINSTALL_CLI_TIMEOUT_MS = 120000;

type
  TTokenUserBuf = record
    SidPtr: DWORD;
    Attributes: DWORD;
    SidBytes: array[0..127] of Byte;
  end;

  TStartupInfo = record
    cb: DWORD;
    lpReserved: DWORD;
    lpDesktop: DWORD;
    lpTitle: DWORD;
    dwX: DWORD;
    dwY: DWORD;
    dwXSize: DWORD;
    dwYSize: DWORD;
    dwXCountChars: DWORD;
    dwYCountChars: DWORD;
    dwFillAttribute: DWORD;
    dwFlags: DWORD;
    wShowWindow: Word;
    cbReserved2: Word;
    lpReserved2: DWORD;
    hStdInput: THandle;
    hStdOutput: THandle;
    hStdError: THandle;
  end;

  TProcessInformation = record
    hProcess: THandle;
    hThread: THandle;
    dwProcessId: DWORD;
    dwThreadId: DWORD;
  end;

function GetShellWindow: HWND;
  external 'GetShellWindow@user32.dll stdcall';
function GetWindowThreadProcessId(hWnd: HWND; var lpdwProcessId: DWORD): DWORD;
  external 'GetWindowThreadProcessId@user32.dll stdcall';
function GetCurrentProcess: THandle;
  external 'GetCurrentProcess@kernel32.dll stdcall';
function OpenProcess(dwDesiredAccess: DWORD; bInheritHandle: BOOL; dwProcessId: DWORD): THandle;
  external 'OpenProcess@kernel32.dll stdcall';
function CloseHandle(hObject: THandle): BOOL;
  external 'CloseHandle@kernel32.dll stdcall';
function WaitForSingleObject(hHandle: THandle; dwMilliseconds: DWORD): DWORD;
  external 'WaitForSingleObject@kernel32.dll stdcall';
function TerminateProcess(hProcess: THandle; uExitCode: UINT): BOOL;
  external 'TerminateProcess@kernel32.dll stdcall';
function GetExitCodeProcess(hProcess: THandle; var lpExitCode: DWORD): BOOL;
  external 'GetExitCodeProcess@kernel32.dll stdcall';
function OpenProcessToken(ProcessHandle: THandle; DesiredAccess: DWORD; var TokenHandle: THandle): BOOL;
  external 'OpenProcessToken@advapi32.dll stdcall';
function GetTokenInformation(TokenHandle: THandle; TokenInformationClass: DWORD; var TokenInformation: TTokenUserBuf; TokenInformationLength: DWORD; var ReturnLength: DWORD): BOOL;
  external 'GetTokenInformation@advapi32.dll stdcall';
function EqualSid(pSid1, pSid2: DWORD): BOOL;
  external 'EqualSid@advapi32.dll stdcall';
function DuplicateTokenEx(hExistingToken: THandle; dwDesiredAccess: DWORD; lpTokenAttributes: DWORD; ImpersonationLevel: DWORD; TokenType: DWORD; var phNewToken: THandle): BOOL;
  external 'DuplicateTokenEx@advapi32.dll stdcall';
function CreateEnvironmentBlock(var lpEnvironment: DWORD; hToken: THandle; bInherit: BOOL): BOOL;
  external 'CreateEnvironmentBlock@userenv.dll stdcall';
function DestroyEnvironmentBlock(lpEnvironment: DWORD): BOOL;
  external 'DestroyEnvironmentBlock@userenv.dll stdcall';
function CreateProcessWithTokenW(hToken: THandle; dwLogonFlags: DWORD; lpApplicationName: String; lpCommandLine: String; dwCreationFlags: DWORD; lpEnvironment: DWORD; lpCurrentDirectory: String; var lpStartupInfo: TStartupInfo; var lpProcessInformation: TProcessInformation): BOOL;
  external 'CreateProcessWithTokenW@advapi32.dll stdcall';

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

function TryRunAsInteractiveUser(const ExePath, Params, WorkDir: String): Boolean;
var
  ShellWnd: HWND;
  ShellPid: DWORD;
  ShellProc: THandle;
  ShellToken: THandle;
  SelfToken: THandle;
  PrimaryToken: THandle;
  ShellUser: TTokenUserBuf;
  SelfUser: TTokenUserBuf;
  RetLen: DWORD;
  EnvBlock: DWORD;
  StartupInfo: TStartupInfo;
  ProcInfo: TProcessInformation;
  CmdLine: String;
  WaitRes: DWORD;
  ExitCode: DWORD;
begin
  Result := False;
  ShellProc := 0;
  ShellToken := 0;
  SelfToken := 0;
  PrimaryToken := 0;
  EnvBlock := 0;
  ProcInfo.hProcess := 0;
  ProcInfo.hThread := 0;
  ProcInfo.dwProcessId := 0;
  ProcInfo.dwThreadId := 0;

  try
    ShellWnd := GetShellWindow;
    if ShellWnd = 0 then
    begin
      Log('No interactive desktop shell window found; using current process token for uninstall cleanup.');
      Exit;
    end;

    ShellPid := 0;
    GetWindowThreadProcessId(ShellWnd, ShellPid);
    if ShellPid = 0 then
    begin
      Log('Could not resolve interactive shell PID; using current process token for uninstall cleanup.');
      Exit;
    end;

    ShellProc := OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, ShellPid);
    if ShellProc = 0 then
    begin
      Log('OpenProcess failed for interactive shell (error ' + IntToStr(DLLGetLastError) + '); falling back to current process token.');
      Exit;
    end;

    if not OpenProcessToken(ShellProc, TOKEN_DUPLICATE or TOKEN_QUERY, ShellToken) then
    begin
      Log('OpenProcessToken failed for interactive shell (error ' + IntToStr(DLLGetLastError) + '); falling back to current process token.');
      Exit;
    end;

    if not OpenProcessToken(GetCurrentProcess, TOKEN_QUERY, SelfToken) then
    begin
      Log('OpenProcessToken failed for current process (error ' + IntToStr(DLLGetLastError) + '); falling back to current process token.');
      Exit;
    end;

    RetLen := 0;
    if (not GetTokenInformation(ShellToken, TOKEN_USER_INFO_CLASS, ShellUser, SizeOf(ShellUser), RetLen)) or
       (not GetTokenInformation(SelfToken, TOKEN_USER_INFO_CLASS, SelfUser, SizeOf(SelfUser), RetLen)) then
    begin
      Log('GetTokenInformation(TokenUser) failed (error ' + IntToStr(DLLGetLastError) + '); falling back to current process token.');
      Exit;
    end;

    if EqualSid(SelfUser.SidPtr, ShellUser.SidPtr) then
    begin
      Log('Elevated account matches interactive desktop user; running uninstall cleanup under current process token.');
      Exit;
    end;

    if not DuplicateTokenEx(
      ShellToken,
      TOKEN_ASSIGN_PRIMARY or TOKEN_DUPLICATE or TOKEN_QUERY or TOKEN_ADJUST_DEFAULT or TOKEN_ADJUST_SESSIONID,
      0,
      SECURITY_IMPERSONATION,
      TOKEN_PRIMARY,
      PrimaryToken
    ) then
    begin
      Log('DuplicateTokenEx failed (error ' + IntToStr(DLLGetLastError) + '); falling back to current process token.');
      Exit;
    end;

    if not CreateEnvironmentBlock(EnvBlock, PrimaryToken, False) then
    begin
      Log('CreateEnvironmentBlock failed (error ' + IntToStr(DLLGetLastError) + '); falling back to current process token.');
      Exit;
    end;

    StartupInfo.cb := SizeOf(StartupInfo);
    StartupInfo.lpReserved := 0;
    StartupInfo.lpDesktop := 0;
    StartupInfo.lpTitle := 0;
    StartupInfo.dwX := 0;
    StartupInfo.dwY := 0;
    StartupInfo.dwXSize := 0;
    StartupInfo.dwYSize := 0;
    StartupInfo.dwXCountChars := 0;
    StartupInfo.dwYCountChars := 0;
    StartupInfo.dwFillAttribute := 0;
    StartupInfo.dwFlags := STARTF_USESHOWWINDOW;
    StartupInfo.wShowWindow := SW_HIDE;
    StartupInfo.cbReserved2 := 0;
    StartupInfo.lpReserved2 := 0;
    StartupInfo.hStdInput := 0;
    StartupInfo.hStdOutput := 0;
    StartupInfo.hStdError := 0;

    CmdLine := '"' + ExePath + '" ' + Params;
    Log('Delegating Hi0 unified uninstall cleanup to interactive desktop user.');
    if not CreateProcessWithTokenW(
      PrimaryToken,
      LOGON_WITH_PROFILE,
      ExePath,
      CmdLine,
      CREATE_NO_WINDOW or CREATE_UNICODE_ENVIRONMENT,
      EnvBlock,
      WorkDir,
      StartupInfo,
      ProcInfo
    ) then
    begin
      Log('CreateProcessWithTokenW failed (error ' + IntToStr(DLLGetLastError) + '); falling back to current process token.');
      Exit;
    end;

    Result := True;
    WaitRes := WaitForSingleObject(ProcInfo.hProcess, UNINSTALL_CLI_TIMEOUT_MS);
    if WaitRes = WAIT_TIMEOUT then
    begin
      Log('Hi0 unified uninstall timed out under interactive user context; terminating child process.');
      TerminateProcess(ProcInfo.hProcess, 1);
    end
    else if WaitRes = WAIT_OBJECT_0 then
    begin
      ExitCode := 0;
      if GetExitCodeProcess(ProcInfo.hProcess, ExitCode) then
      begin
        if ExitCode <> 0 then
          Log('Hi0 unified uninstall exited with non-zero code under interactive user context: ' + IntToStr(ExitCode));
      end;
    end
    else
    begin
      Log('WaitForSingleObject returned unexpected status: ' + IntToStr(WaitRes));
    end;
  finally
    if ProcInfo.hThread <> 0 then CloseHandle(ProcInfo.hThread);
    if ProcInfo.hProcess <> 0 then CloseHandle(ProcInfo.hProcess);
    if EnvBlock <> 0 then DestroyEnvironmentBlock(EnvBlock);
    if PrimaryToken <> 0 then CloseHandle(PrimaryToken);
    if SelfToken <> 0 then CloseHandle(SelfToken);
    if ShellToken <> 0 then CloseHandle(ShellToken);
    if ShellProc <> 0 then CloseHandle(ShellProc);
  end;
end;

procedure RunUnifiedUninstallCleanup;
var
  NodeExe: String;
  CliScript: String;
  WorkDir: String;
  Params: String;
  ResultCode: Integer;
begin
  NodeExe := ExpandConstant('{app}\runtime\node.exe');
  CliScript := ExpandConstant('{app}\runtime\packages\wland-hub\dist\hi0-cli.js');
  WorkDir := ExpandConstant('{app}\runtime');

  if (not FileExists(NodeExe)) or (not FileExists(CliScript)) then
  begin
    Log('Skipping Hi0 unified uninstall cleanup because runtime CLI files are missing.');
    Exit;
  end;

  Params := '"' + CliScript + '" uninstall --yes --external-uninstall';

  if TryRunAsInteractiveUser(NodeExe, Params, WorkDir) then
    Exit;

  if not Exec(NodeExe, Params, WorkDir, SW_HIDE, ewWaitUntilTerminated, ResultCode) then
  begin
    Log('Failed to launch Hi0 unified uninstall under current process token: ' + SysErrorMessage(ResultCode));
  end
  else if ResultCode <> 0 then
  begin
    Log('Hi0 unified uninstall exited with non-zero code under current process token: ' + IntToStr(ResultCode));
  end;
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

function EscapeJsonStringValue(const Value: String): String;
begin
  Result := Value;
  StringChangeEx(Result, '\', '\\', True);
  StringChangeEx(Result, '"', '\"', True);
end;

procedure RewritePluginManifestPath(const ManifestPath, EscapedAppDir: String);
var
  RawBytes: AnsiString;
  HadBom: Boolean;
  Content: String;
  Updated: String;
begin
  if not FileExists(ManifestPath) then
    Exit;

  if not LoadStringFromFile(ManifestPath, RawBytes) then
  begin
    Log('Warning: Failed to read plugin manifest for path rewrite: ' + ManifestPath);
    Exit;
  end;

  HadBom := (Length(RawBytes) >= 3) and (Copy(RawBytes, 1, 3) = #$EF#$BB#$BF);
  if HadBom then
    Delete(RawBytes, 1, 3);

  Content := Utf8Decode(RawBytes);
  Updated := Content;
  StringChangeEx(Updated, 'C:\\Program Files\\Hi0', EscapedAppDir, True);
  StringChangeEx(Updated, '${ProgramFiles}\\Hi0', EscapedAppDir, True);

  if (Updated <> Content) or HadBom then
  begin
    if not SaveStringToFile(ManifestPath, Utf8Encode(Updated), False) then
      Log('Warning: Failed to write rewritten plugin manifest: ' + ManifestPath)
    else
      Log('Rewrote plugin manifest install path: ' + ManifestPath);
  end;
end;

procedure RewriteBundledPluginManifests;
var
  AppDir: String;
  EscapedAppDir: String;
begin
  AppDir := RemoveBackslash(ExpandConstant('{app}'));
  EscapedAppDir := EscapeJsonStringValue(AppDir);
  RewritePluginManifestPath(AppDir + '\runtime\plugins\antigravity\mcp.json', EscapedAppDir);
  RewritePluginManifestPath(AppDir + '\runtime\plugins\codex\.mcp.json', EscapedAppDir);
  RewritePluginManifestPath(AppDir + '\runtime\plugins\claude-desktop\manifest.json', EscapedAppDir);
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssInstall then
  begin
    WaitForHi0MutexRelease(5000);
    if CheckForMutexes(Hi0SingleInstanceMutex) then
    begin
      Log('Hi0 single-instance mutex is still held after waiting for graceful shutdown; forcing process teardown.');
      StopRunningHi0Processes;
      if not WaitForHi0MutexRelease(5000) then
        Log('Warning: Hi0 single-instance mutex is still held after forced teardown; continuing installation.');
    end;
    StopBundledRuntimeNodeProcesses;
  end
  else if CurStep = ssPostInstall then
  begin
    RewriteBundledPluginManifests;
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
    StopRunningHi0Processes;
    if not WaitForHi0MutexRelease(5000) then
    begin
      Log('Hi0 single-instance mutex was still held after initial stop during uninstall; retrying process teardown.');
      StopRunningHi0Processes;
      if not WaitForHi0MutexRelease(5000) then
        Log('Warning: Hi0 single-instance mutex is still held after retry; continuing uninstall cleanup.');
    end;
    StopBundledRuntimeNodeProcesses;
    RunUnifiedUninstallCleanup;
  end;
end;
