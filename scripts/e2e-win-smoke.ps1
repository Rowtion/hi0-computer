#requires -Version 5.1
<#
.SYNOPSIS
  End-to-end Windows installer & runtime smoke test for Hi0 Computer.
  Verifies:
    1. Silent Inno Setup installation (/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP-) + installed layout + HKLM registry metadata
    2. Launching installed Hi0.exe -> bundled node.exe Hub readiness -> /api/status, /, /api/system/bootstrap
    3. Single-instance Named Mutex guard (second Hi0.exe exits cleanly without disrupting first)
    4. Bundled MCP stdio JSON-RPC (initialize + tools/list -> 4 Code Mode tools)
    5. Win32 Job Object cleanup (hard-killing Hi0.exe immediately tears down child node.exe Hub)
    6. Live-process Inno Setup uninstallation (relaunch Hi0.exe -> unins000.exe /VERYSILENT /SUPPRESSMSGBOXES /NORESTART) + clean file & registry removal
#>
[CmdletBinding()]
param(
  [string]$SetupExe = '',
  [int]$TestPort = 17742
)

$ErrorActionPreference = 'Stop'
$InformationPreference = 'Continue'

$RootDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
if (-not $SetupExe) {
  $found = Get-ChildItem -Path (Join-Path $RootDir 'dist') -Filter 'Hi0-*-win-*-setup.exe' | Sort-Object LastWriteTime -Descending | Select-Object -First 1
  if (-not $found) {
    throw "No Hi0-*-win-*-setup.exe found in $(Join-Path $RootDir 'dist')"
  }
  $SetupExe = $found.FullName
}
Write-Information "E2E Smoke Test using installer: $SetupExe"

$InstallDir = Join-Path $env:ProgramFiles 'Hi0'
$RegKey = 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Hi0Computer_is1'
$InstallDirRegKey = 'HKLM:\Software\Hi0Computer'
$Hi0Exe = Join-Path $InstallDir 'Hi0.exe'
$UpdaterExe = Join-Path $InstallDir 'hi0-updater.exe'
$UninstallExe = Join-Path $InstallDir 'unins000.exe'
$BundledNode = Join-Path $InstallDir 'runtime\node.exe'
$BundledCli = Join-Path $InstallDir 'runtime\packages\wland-hub\dist\cli.js'
$BundledHi0Cli = Join-Path $InstallDir 'runtime\packages\wland-hub\dist\hi0-cli.js'
$BundledMcp = Join-Path $InstallDir 'runtime\packages\mcp-server\dist\stdio.js'
$BundledConsole = Join-Path $InstallDir 'runtime\apps\space-console\dist\index.html'
$LogsDir = Join-Path $env:LOCALAPPDATA 'Hi0\logs'

function Show-Hi0Log {
  foreach ($name in @('hi0-shell.log', 'hi0-hub.log')) {
    $p = Join-Path $LogsDir $name
    if (Test-Path $p) {
      Write-Information "=== $name ==="
      Get-Content -Path $p -Tail 80 | Out-Host
    }
  }
}

# 1. Silent Inno Setup Install
Write-Information '[1/6] Running silent Inno Setup install...'
$installProc = Start-Process -FilePath $SetupExe -ArgumentList '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/SP-' -Wait -PassThru
if ($installProc.ExitCode -ne 0) {
  throw "Inno Setup silent install failed with exit code $($installProc.ExitCode)"
}

foreach ($required in @($Hi0Exe, $UpdaterExe, $UninstallExe, $BundledNode, $BundledCli, $BundledHi0Cli, $BundledMcp, $BundledConsole)) {
  if (-not (Test-Path $required)) {
    throw "Expected installed file missing: $required"
  }
}
foreach ($forbidden in @(
  (Join-Path $InstallDir 'runtime\packages\wland-hub\dist\dist'),
  (Join-Path $InstallDir 'runtime\packages\mcp-server\dist\dist')
)) {
  if (Test-Path $forbidden) {
    throw "Unexpected nested dist directory found after install: $forbidden"
  }
}
$reg = Get-ItemProperty -Path $RegKey -ErrorAction Stop
if ($reg.DisplayName -ne 'Hi0 Computer') {
  throw "Unexpected Uninstall DisplayName: $($reg.DisplayName)"
}
$installReg = Get-ItemProperty -Path $InstallDirRegKey -ErrorAction Stop
if (-not $installReg.InstallDir) {
  throw "Expected InstallDir value missing in $InstallDirRegKey"
}
Write-Information "  OK: Installed to $InstallDir (version $($reg.DisplayVersion))"

# 2. Launch installed Hi0.exe on isolated port & wait for Hub readiness
Write-Information "[2/6] Launching installed Hi0.exe on port $TestPort..."
$prevPort = $env:HI0_HUB_PORT
$prevSessionToken = $env:HI0_HUB_SESSION_TOKEN
$prevVault = $env:HI0_VAULT_KEYFILE_ONLY
$prevDisableUpdate = $env:HI0_DISABLE_UPDATE_CHECK
$TestSessionToken = ([guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N'))
$env:HI0_HUB_PORT = "$TestPort"
$env:HI0_HUB_SESSION_TOKEN = $TestSessionToken
$env:HI0_VAULT_KEYFILE_ONLY = '0'
$env:HI0_DISABLE_UPDATE_CHECK = '1'

$hi0Proc = $null
try {
  $hi0Proc = Start-Process -FilePath $Hi0Exe -PassThru
  $statusUrl = "http://127.0.0.1:$TestPort/api/status"
  $status = $null
  $deadline = (Get-Date).AddSeconds(35)
  while ((Get-Date) -lt $deadline) {
    if ($hi0Proc.HasExited) {
      Show-Hi0Log
      throw "Hi0.exe exited prematurely with code $($hi0Proc.ExitCode)"
    }
    try {
      $resp = Invoke-RestMethod -Uri $statusUrl -TimeoutSec 2
      if ($resp.ok -eq $true -and $resp.control) {
        $status = $resp
        break
      }
    } catch {
      Start-Sleep -Milliseconds 300
    }
  }
  if (-not $status) {
    Show-Hi0Log
    throw "Timed out waiting for Hi0 Hub at $statusUrl"
  }
  if ($status.vm.runtime -ne 'wsl2') {
    throw "Expected vm.runtime='wsl2' on Windows, got '$($status.vm.runtime)'"
  }
  if ($status.vm.guestArch -ne 'amd64') {
    throw "Expected vm.guestArch='amd64' on Windows x64, got '$($status.vm.guestArch)'"
  }
  Write-Information "  OK: /api/status healthy (runtime=$($status.vm.runtime), guestArch=$($status.vm.guestArch), control=$($status.control.state))"

  # Verify Console static HTML & bootstrap snapshot
  $htmlResp = Invoke-WebRequest -Uri "http://127.0.0.1:$TestPort/" -UseBasicParsing -TimeoutSec 5
  if ($htmlResp.StatusCode -ne 200 -or $htmlResp.Content -notmatch '<div id="root"') {
    throw "Unexpected console HTML response (status $($htmlResp.StatusCode))"
  }
  $sessionHeaders = @{ 'X-Hi0-Session-Token' = $TestSessionToken }
  $unauthBlocked = $false
  try {
    Invoke-WebRequest -Uri "http://127.0.0.1:$TestPort/api/system/bootstrap" -UseBasicParsing -TimeoutSec 5 | Out-Null
  } catch {
    if ($_.Exception.Response -and [int]$_.Exception.Response.StatusCode -eq 401) {
      $unauthBlocked = $true
    }
  }
  if (-not $unauthBlocked) {
    throw 'Expected unauthenticated /api/system/bootstrap to return HTTP 401 AUTH_REQUIRED'
  }
  $bootResp = Invoke-RestMethod -Uri "http://127.0.0.1:$TestPort/api/system/bootstrap" -Headers $sessionHeaders -TimeoutSec 5
  $boot = if ($bootResp.bootstrap) { $bootResp.bootstrap } else { $bootResp }
  if ($bootResp.ok -ne $true -or $boot.runtimeEngine -ne 'wsl2' -or $boot.guestArch -ne 'amd64' -or $boot.runtimeImageFormat -ne 'wsl-rootfs') {
    throw "Unexpected bootstrap payload: $($bootResp | ConvertTo-Json -Compress)"
  }
  Write-Information "  OK: Console HTML (200) + /api/system/bootstrap auth & payload (engine=$($boot.runtimeEngine), format=$($boot.runtimeImageFormat), phase=$($boot.phase))"

  $updResp = Invoke-RestMethod -Uri "http://127.0.0.1:$TestPort/api/system/update-status" -Headers $sessionHeaders -TimeoutSec 5
  $hasWinSignerPin = [bool]($env:HI0_WINDOWS_SIGNER_SUBJECT -or $env:HI0_WINDOWS_SIGNER_THUMBPRINT)
  if ($updResp.ok -ne $true -or $updResp.canSelfUpdate -ne $hasWinSignerPin) {
    throw "Unexpected Windows update-status (expected canSelfUpdate=$hasWinSignerPin): $($updResp | ConvertTo-Json -Compress)"
  }
  Write-Information "  OK: /api/system/update-status reports canSelfUpdate=$($updResp.canSelfUpdate) (signerPin=$hasWinSignerPin)"

  # 3. Single-instance Named Mutex verification
  Write-Information '[3/6] Verifying single-instance Named Mutex...'
  $second = Start-Process -FilePath $Hi0Exe -PassThru
  $exited = $second.WaitForExit(8000)
  if (-not $exited) {
    Stop-Process -Id $second.Id -Force -ErrorAction SilentlyContinue
    throw 'Second Hi0.exe instance did not exit under SingleInstanceGuard'
  }
  if ($hi0Proc.HasExited) {
    throw 'First Hi0.exe instance died while testing second instance'
  }
  Write-Information '  OK: Second instance exited cleanly; primary instance stayed alive'

  # 4. Bundled MCP stdio JSON-RPC verification against live Hub
  Write-Information '[4/6] Verifying bundled MCP stdio server (initialize + tools/list)...'
  $mcpCheckJs = @"
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const child = spawn(process.execPath, [process.argv[1]], {
  env: { ...process.env, HI0_HUB_URL: process.argv[2] },
  stdio: ['pipe', 'pipe', 'pipe'],
});
const rl = createInterface({ input: child.stdout });
const pending = new Map();
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (typeof msg.id === 'number' && pending.has(msg.id)) {
    const fn = pending.get(msg.id);
    pending.delete(msg.id);
    fn(msg);
  }
});
const rpc = (id, method, params) => new Promise((resolve, reject) => {
  pending.set(id, resolve);
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  setTimeout(() => { if (pending.delete(id)) reject(new Error('Timeout waiting for ' + method)); }, 6000);
});
(async () => {
  try {
    const init = await rpc(1, 'initialize', { protocolVersion: '2024-11-05' });
    if (init?.result?.serverInfo?.name !== 'hi0-computer') throw new Error('Bad serverInfo: ' + JSON.stringify(init));
    const list = await rpc(2, 'tools/list');
    const count = list?.result?.tools?.length ?? 0;
    if (count !== 4) throw new Error('Expected 4 Code Mode MCP tools, got ' + count);
    console.log('MCP_E2E_OK tools=' + count);
  } finally {
    rl.close();
    child.kill();
  }
})().catch((err) => { console.error(err); process.exit(1); });
"@
  $mcpOut = & $BundledNode -e $mcpCheckJs $BundledMcp "http://127.0.0.1:$TestPort"
  if ($LASTEXITCODE -ne 0 -or ($mcpOut -join "`n") -notmatch 'MCP_E2E_OK tools=4') {
    throw "Bundled MCP stdio smoke test failed: $mcpOut"
  }
  Write-Information "  OK: $($mcpOut -join ' ')"

  # 5. Win32 Job Object hard-kill teardown check
  Write-Information '[5/6] Verifying Win32 Job Object kills child node.exe on Hi0.exe termination...'
  Stop-Process -Id $hi0Proc.Id -Force
  $hi0Proc.WaitForExit(5000) | Out-Null
  $hi0Proc = $null

  $portClosed = $false
  for ($i = 0; $i -lt 20; $i++) {
    try {
      Invoke-RestMethod -Uri $statusUrl -TimeoutSec 1 | Out-Null
      Start-Sleep -Milliseconds 250
    } catch {
      $portClosed = $true
      break
    }
  }
  if (-not $portClosed) {
    throw "Child Hub on port $TestPort survived after Hi0.exe was terminated!"
  }
  Write-Information '  OK: Child node.exe Hub terminated automatically via Job Object'

  # 6. Relaunch Hi0.exe and verify live-process Inno Setup Uninstall
  Write-Information '[6/6] Relaunching Hi0.exe and verifying live-process Inno Setup uninstall...'
  $issPath = Join-Path $RootDir 'apps\win-installer\hi0-setup.iss'
  if (-not (Test-Path $issPath)) {
    throw "Expected Inno Setup script missing: $issPath"
  }
  $issContent = Get-Content -Path $issPath -Raw
  $uninstallStepMatch = [regex]::Match(
    $issContent,
    'procedure\s+CurUninstallStepChanged\(CurUninstallStep:\s*TUninstallStep\);([\s\S]*?)\r?\nend;'
  )
  if (-not $uninstallStepMatch.Success) {
    throw "Could not locate CurUninstallStepChanged in $issPath"
  }
  $uninstallStepBody = $uninstallStepMatch.Groups[1].Value
  if ($uninstallStepBody -notmatch '\bStopRunningHi0Processes\b') {
    throw "Expected CurUninstallStepChanged in $issPath to call StopRunningHi0Processes"
  }
  if ($uninstallStepBody -match '\bUninstallSilent\b') {
    throw "CurUninstallStepChanged in $issPath must not gate StopRunningHi0Processes on UninstallSilent"
  }
  Write-Information '  OK: Verified hi0-setup.iss calls StopRunningHi0Processes unconditionally in CurUninstallStepChanged'

  $hi0Proc = Start-Process -FilePath $Hi0Exe -PassThru
  $liveStatus = $null
  $relaunchDeadline = (Get-Date).AddSeconds(35)
  while ((Get-Date) -lt $relaunchDeadline) {
    if ($hi0Proc.HasExited) {
      Show-Hi0Log
      throw "Relaunched Hi0.exe exited prematurely with code $($hi0Proc.ExitCode)"
    }
    try {
      $resp = Invoke-RestMethod -Uri $statusUrl -TimeoutSec 2
      if ($resp.ok -eq $true -and $resp.control) {
        $liveStatus = $resp
        break
      }
    } catch {
      Start-Sleep -Milliseconds 300
    }
  }
  if (-not $liveStatus) {
    Show-Hi0Log
    throw "Timed out waiting for relaunched Hi0 Hub at $statusUrl before uninstall"
  }
  Write-Information "  OK: Relaunched Hi0.exe (PID $($hi0Proc.Id)) is live and healthy before uninstall"

  $uninstProc = Start-Process -FilePath $UninstallExe -ArgumentList '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART' -Wait -PassThru
  if ($uninstProc.ExitCode -ne 0) {
    throw "Inno Setup silent uninstall failed with exit code $($uninstProc.ExitCode)"
  }
  if (-not $hi0Proc.WaitForExit(10000)) {
    throw "Live Hi0.exe (PID $($hi0Proc.Id)) was not stopped by unins000.exe"
  }
  $hi0Proc = $null
  Write-Information '  OK: unins000.exe stopped live Hi0.exe process cleanly'
} finally {
  if ($hi0Proc -and -not $hi0Proc.HasExited) {
    Stop-Process -Id $hi0Proc.Id -Force -ErrorAction SilentlyContinue
  }
  $env:HI0_HUB_PORT = $prevPort
  $env:HI0_HUB_SESSION_TOKEN = $prevSessionToken
  $env:HI0_VAULT_KEYFILE_ONLY = $prevVault
  $env:HI0_DISABLE_UPDATE_CHECK = $prevDisableUpdate
}

$LocalAppDataHi0 = Join-Path $env:LOCALAPPDATA 'Hi0'
# Inno Setup uninstaller stages a temporary copy to remove unins000.exe cleanly; wait briefly for files to clear
for ($i = 0; $i -lt 25; $i++) {
  if (-not (Test-Path $Hi0Exe) -and -not (Test-Path $RegKey) -and -not (Test-Path $InstallDirRegKey) -and -not (Test-Path $LocalAppDataHi0)) {
    break
  }
  Start-Sleep -Milliseconds 300
}
if (Test-Path $Hi0Exe) {
  throw "Hi0.exe still exists after uninstall: $Hi0Exe"
}
if (Test-Path $UpdaterExe) {
  throw "hi0-updater.exe still exists after uninstall: $UpdaterExe"
}
if (Test-Path (Join-Path $InstallDir 'runtime')) {
  throw "runtime directory still exists after uninstall"
}
if (Test-Path $RegKey) {
  throw "Uninstall registry key still exists after uninstall: $RegKey"
}
if (Test-Path $InstallDirRegKey) {
  throw "InstallDir registry key still exists after uninstall: $InstallDirRegKey"
}
$ProgramDataHi0 = Join-Path $env:ProgramData 'Hi0'
if (Test-Path $ProgramDataHi0) {
  throw "ProgramData Hi0 directory still exists after uninstall: $ProgramDataHi0"
}
if (Test-Path $LocalAppDataHi0) {
  throw "LocalAppData Hi0 directory still exists after uninstall: $LocalAppDataHi0"
}
Write-Information '  OK: Cleanly uninstalled files, LocalAppData, ProgramData, and registry metadata'
Write-Information 'ALL WINDOWS E2E SMOKE CHECKS PASSED!'
