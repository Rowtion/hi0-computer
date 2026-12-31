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
english.UninstallDelegationFailed=Hi0 Computer was uninstalled, but user-scoped data (WSL 2 distro and app data) could not be cleaned automatically under the interactive user account.%n%nTo remove leftover user data, sign in to that user account, open Command Prompt, and run:%nwsl --unregister hi0-computer%nrmdir /s /q "%LOCALAPPDATA%\Hi0"
chinesesimplified.UninstallDelegationFailed=Hi0 Computer 已卸载，但无法在交互用户账户下自动清理用户级数据（WSL 2 发行版和应用数据）。%n%n如需清理残留的用户数据，请登录该用户账户，打开命令提示符并运行：%nwsl --unregister hi0-computer%nrmdir /s /q "%LOCALAPPDATA%\Hi0"
english.UninstallCleanupTimedOut=Hi0 Computer was uninstalled, but automatic cleanup of user-scoped data (WSL 2 distro and app data) timed out.%n%nTo remove any leftover user data, open Command Prompt under your user account and run:%nwsl --unregister hi0-computer%nrmdir /s /q "%LOCALAPPDATA%\Hi0"
chinesesimplified.UninstallCleanupTimedOut=Hi0 Computer 已卸载，但自动清理用户级数据（WSL 2 发行版和应用数据）超时。%n%n如需清理残留的用户数据，请在您的用户账户下打开命令提示符并运行：%nwsl --unregister hi0-computer%nrmdir /s /q "%LOCALAPPDATA%\Hi0"
english.UninstallCleanupFailed=Hi0 Computer was uninstalled, but automatic cleanup of user-scoped data (WSL 2 distro and app data) did not complete cleanly.%n%nTo remove any leftover user data, open Command Prompt under your user account and run:%nwsl --unregister hi0-computer%nrmdir /s /q "%LOCALAPPDATA%\Hi0"
chinesesimplified.UninstallCleanupFailed=Hi0 Computer 已卸载，但用户级数据（WSL 2 发行版和应用数据）的自动清理未能顺利完成。%n%n如需清理残留的用户数据，请在您的用户账户下打开命令提示符并运行：%nwsl --unregister hi0-computer%nrmdir /s /q "%LOCALAPPDATA%\Hi0"

[Tasks]
Name: "desktopicon"; Description: "{cm:DesktopShortcut}"; GroupDescription: "{cm:AdditionalShortcuts}"; Flags: unchecked

[Files]
Source: "{#MySourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[InstallDelete]
; Remove pre-Inno legacy custom uninstaller and previous bundled runtime on upgrade
; (legacy per-user %LOCALAPPDATA%\Programs\Hi0 is removed for the interactive user in [Code])
Type: files; Name: "{app}\Uninstall.exe"
Type: filesandordirs; Name: "{app}\runtime"

[Icons]
Name: "{group}\Hi0 Computer"; Filename: "{app}\Hi0.exe"; WorkingDir: "{app}"
Name: "{group}\{cm:UninstallHi0}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\Hi0 Computer"; Filename: "{app}\Hi0.exe"; WorkingDir: "{app}"; Tasks: desktopicon

[Registry]
Root: HKLM; Subkey: "Software\Hi0Computer"; ValueType: string; ValueName: "InstallDir"; ValueData: "{app}"; Flags: uninsdeletekey
; Remove legacy pre-Inno machine-wide uninstall key if upgrading from an older install
; (legacy per-user keys under Software\...\Hi0Computer are removed from HKEY_USERS\<SID> in [Code])
Root: HKLM; Subkey: "Software\Microsoft\Windows\CurrentVersion\Uninstall\Hi0Computer"; Flags: deletekey dontcreatekey

[Run]
; Inno Setup natively launches postinstall entries de-elevated as the original interactive user
Filename: "{app}\Hi0.exe"; Parameters: "--show-window"; Description: "{cm:LaunchHi0}"; Flags: nowait postinstall skipifsilent
; Support silent in-app self-update relaunch when explicitly invoked with /RELAUNCH or --relaunch
Filename: "{app}\Hi0.exe"; Parameters: "--show-window"; Flags: nowait runasoriginaluser skipifnotsilent; Check: ShouldRelaunchAfterSilentInstall

[UninstallDelete]
Type: filesandordirs; Name: "{commonappdata}\Hi0"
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
  INVALID_FILE_ATTRIBUTES = $FFFFFFFF;
  UNINSTALL_CLI_TIMEOUT_MS = 120000;

type
  TInteractiveRunResult = (
    SameUser,
    Delegated,
    DelegationFailed,
    DelegatedTimedOut,
    DelegatedFailed
  );

  TBoundedRunResult = (
    BoundedSucceeded,
    BoundedLaunchFailed,
    BoundedTimedOut,
    BoundedFailed
  );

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
function CreateProcessW(lpApplicationName: String; lpCommandLine: String; lpProcessAttributes: DWORD; lpThreadAttributes: DWORD; bInheritHandles: BOOL; dwCreationFlags: DWORD; lpEnvironment: DWORD; lpCurrentDirectory: String; var lpStartupInfo: TStartupInfo; var lpProcessInformation: TProcessInformation): BOOL;
  external 'CreateProcessW@kernel32.dll stdcall';
function GetFileAttributesW(lpFileName: String): DWORD;
  external 'GetFileAttributesW@kernel32.dll stdcall';
function OpenProcessToken(ProcessHandle: THandle; DesiredAccess: DWORD; var TokenHandle: THandle): BOOL;
  external 'OpenProcessToken@advapi32.dll stdcall';
function GetTokenInformation(TokenHandle: THandle; TokenInformationClass: DWORD; var TokenInformation: TTokenUserBuf; TokenInformationLength: DWORD; var ReturnLength: DWORD): BOOL;
  external 'GetTokenInformation@advapi32.dll stdcall';
function EqualSid(pSid1, pSid2: DWORD): BOOL;
  external 'EqualSid@advapi32.dll stdcall';
function ConvertSidToStringSidW(Sid: DWORD; var StringSid: DWORD): BOOL;
  external 'ConvertSidToStringSidW@advapi32.dll stdcall';
function lstrcpynW(lpString1: String; lpString2: DWORD; iMaxLength: Integer): DWORD;
  external 'lstrcpynW@kernel32.dll stdcall';
function LocalFree(hMem: DWORD): DWORD;
  external 'LocalFree@kernel32.dll stdcall';
function DuplicateTokenEx(hExistingToken: THandle; dwDesiredAccess: DWORD; lpTokenAttributes: DWORD; ImpersonationLevel: DWORD; TokenType: DWORD; var phNewToken: THandle): BOOL;
  external 'DuplicateTokenEx@advapi32.dll stdcall';
function CreateEnvironmentBlock(var lpEnvironment: DWORD; hToken: THandle; bInherit: BOOL): BOOL;
  external 'CreateEnvironmentBlock@userenv.dll stdcall';
function DestroyEnvironmentBlock(lpEnvironment: DWORD): BOOL;
  external 'DestroyEnvironmentBlock@userenv.dll stdcall';
function GetUserProfileDirectoryW(hToken: THandle; lpProfileDir: String; var lpcchSize: DWORD): BOOL;
  external 'GetUserProfileDirectoryW@userenv.dll stdcall';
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

procedure InitHiddenStartupInfo(var StartupInfo: TStartupInfo);
begin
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
end;

function TryConvertSidToString(SidPtr: DWORD; var SidStr: String): Boolean;
var
  RawSidPtr: DWORD;
  NullPos: Integer;
begin
  Result := False;
  SidStr := '';
  RawSidPtr := 0;
  if not ConvertSidToStringSidW(SidPtr, RawSidPtr) then
    Exit;

  try
    if RawSidPtr = 0 then
      Exit;
    SetLength(SidStr, 256);
    if lstrcpynW(SidStr, RawSidPtr, Length(SidStr)) = 0 then
    begin
      SidStr := '';
      Exit;
    end;
    NullPos := Pos(#0, SidStr);
    if NullPos > 0 then
      SidStr := Copy(SidStr, 1, NullPos - 1);
    SidStr := Trim(SidStr);
    Result := SidStr <> '';
  finally
    if RawSidPtr <> 0 then
      LocalFree(RawSidPtr);
  end;
end;

function RunBoundedProcess(const ExePath, Params, WorkDir: String; TimeoutMs: DWORD; var ExitCode: DWORD): TBoundedRunResult;
var
  StartupInfo: TStartupInfo;
  ProcInfo: TProcessInformation;
  CmdLine: String;
  WaitRes: DWORD;
begin
  Result := BoundedLaunchFailed;
  ExitCode := 0;
  ProcInfo.hProcess := 0;
  ProcInfo.hThread := 0;
  ProcInfo.dwProcessId := 0;
  ProcInfo.dwThreadId := 0;

  InitHiddenStartupInfo(StartupInfo);
  CmdLine := '"' + ExePath + '" ' + Params;
  try
    if not CreateProcessW(
      ExePath,
      CmdLine,
      0,
      0,
      False,
      CREATE_NO_WINDOW,
      0,
      WorkDir,
      StartupInfo,
      ProcInfo
    ) then
    begin
      Log('CreateProcessW failed under current process token (error ' + IntToStr(DLLGetLastError) + ').');
      Exit;
    end;

    WaitRes := WaitForSingleObject(ProcInfo.hProcess, TimeoutMs);
    if WaitRes = WAIT_TIMEOUT then
    begin
      Log('Hi0 unified uninstall timed out under current process token after ' + IntToStr(TimeoutMs) + ' ms; terminating child process.');
      TerminateProcess(ProcInfo.hProcess, 1);
      WaitForSingleObject(ProcInfo.hProcess, 5000);
      ExitCode := 1;
      Result := BoundedTimedOut;
    end
    else if WaitRes = WAIT_OBJECT_0 then
    begin
      if GetExitCodeProcess(ProcInfo.hProcess, ExitCode) then
      begin
        if ExitCode = 0 then
          Result := BoundedSucceeded
        else
          Result := BoundedFailed;
      end
      else
      begin
        Log('GetExitCodeProcess failed under current process token (error ' + IntToStr(DLLGetLastError) + ').');
        ExitCode := 1;
        Result := BoundedFailed;
      end;
    end
    else
    begin
      Log('WaitForSingleObject returned unexpected status under current process token: ' + IntToStr(WaitRes));
      ExitCode := 1;
      Result := BoundedFailed;
    end;
  finally
    if ProcInfo.hThread <> 0 then CloseHandle(ProcInfo.hThread);
    if ProcInfo.hProcess <> 0 then CloseHandle(ProcInfo.hProcess);
  end;
end;

function TryRunAsInteractiveUser(const ExePath, Params, WorkDir: String; var ExitCode: DWORD): TInteractiveRunResult;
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
begin
  Result := DelegationFailed;
  ExitCode := 0;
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
      Log('No interactive desktop shell window found; skipping elevated uninstall cleanup to avoid targeting the administrator profile.');
      Exit;
    end;

    ShellPid := 0;
    GetWindowThreadProcessId(ShellWnd, ShellPid);
    if ShellPid = 0 then
    begin
      Log('Could not resolve interactive shell PID; skipping elevated uninstall cleanup.');
      Exit;
    end;

    ShellProc := OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, ShellPid);
    if ShellProc = 0 then
    begin
      Log('OpenProcess failed for interactive shell (error ' + IntToStr(DLLGetLastError) + '); skipping elevated uninstall cleanup.');
      Exit;
    end;

    if not OpenProcessToken(ShellProc, TOKEN_DUPLICATE or TOKEN_QUERY, ShellToken) then
    begin
      Log('OpenProcessToken failed for interactive shell (error ' + IntToStr(DLLGetLastError) + '); skipping elevated uninstall cleanup.');
      Exit;
    end;

    if not OpenProcessToken(GetCurrentProcess, TOKEN_QUERY, SelfToken) then
    begin
      Log('OpenProcessToken failed for current process (error ' + IntToStr(DLLGetLastError) + '); skipping elevated uninstall cleanup.');
      Exit;
    end;

    RetLen := 0;
    if (not GetTokenInformation(ShellToken, TOKEN_USER_INFO_CLASS, ShellUser, SizeOf(ShellUser), RetLen)) or
       (not GetTokenInformation(SelfToken, TOKEN_USER_INFO_CLASS, SelfUser, SizeOf(SelfUser), RetLen)) then
    begin
      Log('GetTokenInformation(TokenUser) failed (error ' + IntToStr(DLLGetLastError) + '); skipping elevated uninstall cleanup.');
      Exit;
    end;

    if EqualSid(SelfUser.SidPtr, ShellUser.SidPtr) then
    begin
      Log('Elevated account matches interactive desktop user; running bounded uninstall cleanup under current process token.');
      Result := SameUser;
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
      Log('DuplicateTokenEx failed (error ' + IntToStr(DLLGetLastError) + '); skipping elevated uninstall cleanup.');
      Exit;
    end;

    if not CreateEnvironmentBlock(EnvBlock, PrimaryToken, False) then
    begin
      Log('CreateEnvironmentBlock failed (error ' + IntToStr(DLLGetLastError) + '); skipping elevated uninstall cleanup.');
      Exit;
    end;

    InitHiddenStartupInfo(StartupInfo);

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
      Log('CreateProcessWithTokenW failed (error ' + IntToStr(DLLGetLastError) + '); skipping elevated uninstall cleanup.');
      Exit;
    end;

    WaitRes := WaitForSingleObject(ProcInfo.hProcess, UNINSTALL_CLI_TIMEOUT_MS);
    if WaitRes = WAIT_TIMEOUT then
    begin
      Log('Hi0 unified uninstall timed out under interactive user context after ' + IntToStr(UNINSTALL_CLI_TIMEOUT_MS) + ' ms; terminating child process.');
      TerminateProcess(ProcInfo.hProcess, 1);
      WaitForSingleObject(ProcInfo.hProcess, 5000);
      ExitCode := 1;
      Result := DelegatedTimedOut;
    end
    else if WaitRes = WAIT_OBJECT_0 then
    begin
      if GetExitCodeProcess(ProcInfo.hProcess, ExitCode) then
      begin
        if ExitCode = 0 then
          Result := Delegated
        else
        begin
          Log('Hi0 unified uninstall exited with non-zero code under interactive user context: ' + IntToStr(ExitCode));
          Result := DelegatedFailed;
        end;
      end
      else
      begin
        Log('GetExitCodeProcess failed under interactive user context (error ' + IntToStr(DLLGetLastError) + ').');
        ExitCode := 1;
        Result := DelegatedFailed;
      end;
    end
    else
    begin
      Log('WaitForSingleObject returned unexpected status under interactive user context: ' + IntToStr(WaitRes));
      ExitCode := 1;
      Result := DelegatedFailed;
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

procedure RemoveInteractiveUserLegacyProgramsDir;
var
  ShellWnd: HWND;
  ShellPid: DWORD;
  ShellProc: THandle;
  ShellToken: THandle;
  SelfToken: THandle;
  ShellUser: TTokenUserBuf;
  SelfUser: TTokenUserBuf;
  RetLen: DWORD;
  BufLen: DWORD;
  ProfileDir: String;
  NullPos: Integer;
  LegacyProgramsDir: String;
  Attrs: DWORD;
begin
  ShellProc := 0;
  ShellToken := 0;
  SelfToken := 0;
  LegacyProgramsDir := '';

  try
    ShellWnd := GetShellWindow;
    if ShellWnd = 0 then
    begin
      Log('No interactive desktop shell window found; skipping legacy per-user Programs\Hi0 cleanup.');
      Exit;
    end;

    ShellPid := 0;
    GetWindowThreadProcessId(ShellWnd, ShellPid);
    if ShellPid = 0 then
    begin
      Log('Could not resolve interactive shell PID; skipping legacy per-user Programs\Hi0 cleanup.');
      Exit;
    end;

    ShellProc := OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, ShellPid);
    if ShellProc = 0 then
    begin
      Log('OpenProcess failed while resolving interactive user profile (error ' + IntToStr(DLLGetLastError) + '); skipping legacy Programs\Hi0 cleanup.');
      Exit;
    end;

    if not OpenProcessToken(ShellProc, TOKEN_QUERY, ShellToken) then
    begin
      Log('OpenProcessToken failed for interactive shell while resolving profile (error ' + IntToStr(DLLGetLastError) + '); skipping legacy Programs\Hi0 cleanup.');
      Exit;
    end;

    if not OpenProcessToken(GetCurrentProcess, TOKEN_QUERY, SelfToken) then
    begin
      Log('OpenProcessToken failed for current process while resolving profile (error ' + IntToStr(DLLGetLastError) + '); skipping legacy Programs\Hi0 cleanup.');
      Exit;
    end;

    RetLen := 0;
    if (not GetTokenInformation(ShellToken, TOKEN_USER_INFO_CLASS, ShellUser, SizeOf(ShellUser), RetLen)) or
       (not GetTokenInformation(SelfToken, TOKEN_USER_INFO_CLASS, SelfUser, SizeOf(SelfUser), RetLen)) then
    begin
      Log('GetTokenInformation(TokenUser) failed while resolving profile (error ' + IntToStr(DLLGetLastError) + '); skipping legacy Programs\Hi0 cleanup.');
      Exit;
    end;

    if EqualSid(SelfUser.SidPtr, ShellUser.SidPtr) then
    begin
      LegacyProgramsDir := ExpandConstant('{localappdata}\Programs\Hi0');
    end
    else
    begin
      BufLen := 1024;
      SetLength(ProfileDir, BufLen);
      if not GetUserProfileDirectoryW(ShellToken, ProfileDir, BufLen) then
      begin
        Log('GetUserProfileDirectoryW failed for interactive user (error ' + IntToStr(DLLGetLastError) + '); skipping legacy Programs\Hi0 cleanup.');
        Exit;
      end;
      NullPos := Pos(#0, ProfileDir);
      if NullPos > 0 then
        ProfileDir := Copy(ProfileDir, 1, NullPos - 1)
      else if BufLen > 0 then
        SetLength(ProfileDir, BufLen - 1);
      ProfileDir := Trim(ProfileDir);
      if ProfileDir = '' then
        Exit;
      LegacyProgramsDir := AddBackslash(ProfileDir) + 'AppData\Local\Programs\Hi0';
    end;

    if (LegacyProgramsDir = '') or (not DirExists(LegacyProgramsDir)) then
      Exit;

    Attrs := GetFileAttributesW(LegacyProgramsDir);
    if (Attrs <> INVALID_FILE_ATTRIBUTES) and ((Attrs and FILE_ATTRIBUTE_REPARSE_POINT) <> 0) then
    begin
      Log('Skipping legacy per-user install directory because it is a reparse point: ' + LegacyProgramsDir);
      Exit;
    end;

    Log('Removing legacy per-user install directory: ' + LegacyProgramsDir);
    if not DelTree(LegacyProgramsDir, True, True, True) then
      Log('Warning: Could not completely remove legacy per-user install directory: ' + LegacyProgramsDir);
  finally
    if SelfToken <> 0 then CloseHandle(SelfToken);
    if ShellToken <> 0 then CloseHandle(ShellToken);
    if ShellProc <> 0 then CloseHandle(ShellProc);
  end;
end;

procedure RemoveInteractiveUserLegacyRegistryKeys;
var
  ShellWnd: HWND;
  ShellPid: DWORD;
  ShellProc: THandle;
  ShellToken: THandle;
  ShellUser: TTokenUserBuf;
  RetLen: DWORD;
  UserSid: String;
  UninstallSubkey: String;
  AppSubkey: String;
begin
  ShellProc := 0;
  ShellToken := 0;
  UserSid := '';

  try
    ShellWnd := GetShellWindow;
    if ShellWnd = 0 then
    begin
      Log('Warning: No interactive desktop shell window found; skipping legacy HKEY_USERS registry cleanup.');
      Exit;
    end;

    ShellPid := 0;
    GetWindowThreadProcessId(ShellWnd, ShellPid);
    if ShellPid = 0 then
    begin
      Log('Warning: Could not resolve interactive shell PID; skipping legacy HKEY_USERS registry cleanup.');
      Exit;
    end;

    ShellProc := OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, ShellPid);
    if ShellProc = 0 then
    begin
      Log('Warning: OpenProcess failed while resolving interactive user SID (error ' + IntToStr(DLLGetLastError) + '); skipping legacy HKEY_USERS registry cleanup.');
      Exit;
    end;

    if not OpenProcessToken(ShellProc, TOKEN_QUERY, ShellToken) then
    begin
      Log('Warning: OpenProcessToken failed for interactive shell while resolving SID (error ' + IntToStr(DLLGetLastError) + '); skipping legacy HKEY_USERS registry cleanup.');
      Exit;
    end;

    RetLen := 0;
    if not GetTokenInformation(ShellToken, TOKEN_USER_INFO_CLASS, ShellUser, SizeOf(ShellUser), RetLen) then
    begin
      Log('Warning: GetTokenInformation(TokenUser) failed while resolving SID (error ' + IntToStr(DLLGetLastError) + '); skipping legacy HKEY_USERS registry cleanup.');
      Exit;
    end;

    if not TryConvertSidToString(ShellUser.SidPtr, UserSid) then
    begin
      Log('Warning: ConvertSidToStringSidW failed for interactive user (error ' + IntToStr(DLLGetLastError) + '); skipping legacy HKEY_USERS registry cleanup.');
      Exit;
    end;

    if not RegKeyExists(HKEY_USERS, UserSid) then
    begin
      Log('Warning: Interactive user registry hive HKEY_USERS\' + UserSid + ' is not loaded; skipping legacy registry cleanup.');
      Exit;
    end;

    UninstallSubkey := UserSid + '\Software\Microsoft\Windows\CurrentVersion\Uninstall\Hi0Computer';
    if RegKeyExists(HKEY_USERS, UninstallSubkey) then
    begin
      if RegDeleteKeyIncludingSubkeys(HKEY_USERS, UninstallSubkey) then
        Log('Removed legacy interactive user registry key: HKEY_USERS\' + UninstallSubkey)
      else
        Log('Warning: Failed to remove legacy interactive user registry key: HKEY_USERS\' + UninstallSubkey);
    end;

    AppSubkey := UserSid + '\Software\Hi0Computer';
    if RegKeyExists(HKEY_USERS, AppSubkey) then
    begin
      if RegDeleteKeyIncludingSubkeys(HKEY_USERS, AppSubkey) then
        Log('Removed legacy interactive user registry key: HKEY_USERS\' + AppSubkey)
      else
        Log('Warning: Failed to remove legacy interactive user registry key: HKEY_USERS\' + AppSubkey);
    end;
  finally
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
  RunResult: TInteractiveRunResult;
  BoundedResult: TBoundedRunResult;
  ExitCode: DWORD;
begin
  NodeExe := ExpandConstant('{app}\runtime\node.exe');
  CliScript := ExpandConstant('{app}\runtime\packages\wland-hub\dist\hi0-cli.js');
  WorkDir := ExpandConstant('{app}\runtime');

  if (not FileExists(NodeExe)) or (not FileExists(CliScript)) then
  begin
    Log('Skipping Hi0 unified uninstall cleanup because runtime CLI files are missing.');
    if not UninstallSilent then
      SuppressibleMsgBox(CustomMessage('UninstallCleanupFailed'), mbError, MB_OK, IDOK);
    Exit;
  end;

  Params := '"' + CliScript + '" uninstall --yes --external-uninstall';

  ExitCode := 0;
  RunResult := TryRunAsInteractiveUser(NodeExe, Params, WorkDir, ExitCode);
  if RunResult = Delegated then
    Exit;

  if RunResult = DelegationFailed then
  begin
    Log('Delegation to interactive user failed; skipping elevated administrator cleanup. Run "wsl --unregister hi0-computer" and remove "%LOCALAPPDATA%\Hi0" inside the interactive user session.');
    if not UninstallSilent then
      SuppressibleMsgBox(CustomMessage('UninstallDelegationFailed'), mbError, MB_OK, IDOK);
    Exit;
  end;

  if RunResult = DelegatedTimedOut then
  begin
    Log('Delegated Hi0 unified uninstall cleanup timed out under interactive user context.');
    if not UninstallSilent then
      SuppressibleMsgBox(CustomMessage('UninstallCleanupTimedOut'), mbError, MB_OK, IDOK);
    Exit;
  end;

  if RunResult = DelegatedFailed then
  begin
    Log('Delegated Hi0 unified uninstall cleanup failed under interactive user context (exit code ' + IntToStr(ExitCode) + ').');
    if not UninstallSilent then
      SuppressibleMsgBox(CustomMessage('UninstallCleanupFailed'), mbError, MB_OK, IDOK);
    Exit;
  end;

  { RunResult = SameUser }
  ExitCode := 0;
  BoundedResult := RunBoundedProcess(NodeExe, Params, WorkDir, UNINSTALL_CLI_TIMEOUT_MS, ExitCode);
  if BoundedResult = BoundedSucceeded then
    Exit;

  if BoundedResult = BoundedTimedOut then
  begin
    Log('Hi0 unified uninstall cleanup timed out under current process token.');
    if not UninstallSilent then
      SuppressibleMsgBox(CustomMessage('UninstallCleanupTimedOut'), mbError, MB_OK, IDOK);
  end
  else if BoundedResult = BoundedLaunchFailed then
  begin
    Log('Failed to launch Hi0 unified uninstall under current process token.');
    if not UninstallSilent then
      SuppressibleMsgBox(CustomMessage('UninstallCleanupFailed'), mbError, MB_OK, IDOK);
  end
  else
  begin
    Log('Hi0 unified uninstall exited with non-zero code under current process token: ' + IntToStr(ExitCode));
    if not UninstallSilent then
      SuppressibleMsgBox(CustomMessage('UninstallCleanupFailed'), mbError, MB_OK, IDOK);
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
    RemoveInteractiveUserLegacyProgramsDir;
    RemoveInteractiveUserLegacyRegistryKeys;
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
    RemoveInteractiveUserLegacyProgramsDir;
    RemoveInteractiveUserLegacyRegistryKeys;
  end;
end;
