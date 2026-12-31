#requires -Version 5.1
<#
.SYNOPSIS
  End-to-end Windows installer & runtime smoke test for Hi0 Computer.
  Verifies:
    1. SHA256SUMS.txt checksum validation for setup.exe and portable.zip
    2. Silent Inno Setup installation (/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP-) + installed layout + HKLM registry metadata
    3. Launching installed Hi0.exe -> bundled node.exe Hub readiness -> /api/status, /, /api/system/bootstrap
    4. Single-instance Named Mutex guard (second Hi0.exe exits cleanly without disrupting first)
    5. Bundled MCP stdio JSON-RPC (initialize + tools/list -> 8 MCP tools: 4 Code Mode + 4 Artifact)
    6. Silent in-place upgrade over a running Hi0.exe (sentinel file in runtime removed, old process closed, upgraded Hub healthy)
    7. Win32 Job Object cleanup (hard-killing Hi0.exe immediately tears down child node.exe Hub)
    8. Portable ZIP extraction, Hub startup & bundled plugin manifest path verification (with guaranteed temp & process cleanup)
    9. Live-process Inno Setup uninstallation (relaunch Hi0.exe -> unins000.exe /VERYSILENT /SUPPRESSMSGBOXES /NORESTART) + clean file & registry removal
   10. Custom /DIR= Inno Setup install bundled plugin manifest path verification + clean uninstall
#>
[CmdletBinding()]
param(
  [string]$SetupExe = '',
  [string]$PortableZip = '',
  [string]$ChecksumsFile = '',
  [string]$VhdxArchive = '',
  [int]$TestPort = 17742,
  [switch]$RequireSigned
)

$ErrorActionPreference = 'Stop'
$InformationPreference = 'Continue'

$RootDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$DistDir = Join-Path $RootDir 'dist'
if (-not $SetupExe) {
  $found = Get-ChildItem -Path $DistDir -Filter 'Hi0-*-win-*-setup.exe' | Sort-Object LastWriteTime -Descending | Select-Object -First 1
  if (-not $found) {
    throw "No Hi0-*-win-*-setup.exe found in $DistDir"
  }
  $SetupExe = $found.FullName
}
if (-not (Test-Path $SetupExe)) {
  throw "Installer not found: $SetupExe"
}

$ArtifactDir = Split-Path -Parent $SetupExe
if (-not $PortableZip) {
  $derivedZip = $SetupExe -ireplace '-setup\.exe$', '-portable.zip'
  if ($derivedZip -ne $SetupExe -and (Test-Path $derivedZip)) {
    $PortableZip = $derivedZip
  } else {
    $foundZip = Get-ChildItem -Path $ArtifactDir -Filter 'Hi0-*-win-*-portable.zip' | Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if ($foundZip) {
      $PortableZip = $foundZip.FullName
    }
  }
}
if (-not $PortableZip -or -not (Test-Path $PortableZip)) {
  throw "Portable ZIP archive not found in $ArtifactDir"
}

if (-not $ChecksumsFile) {
  $ChecksumsFile = Join-Path $ArtifactDir 'SHA256SUMS.txt'
}
if (-not (Test-Path $ChecksumsFile)) {
  throw "Checksum manifest not found: $ChecksumsFile"
}

Write-Information "E2E Smoke Test using installer: $SetupExe"
Write-Information "E2E Smoke Test using portable ZIP: $PortableZip"
Write-Information "E2E Smoke Test using checksums: $ChecksumsFile"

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

function Assert-AuthenticodeSignature {
  param(
    [Parameter(Mandatory = $true)]
    [string]$FilePath
  )

  $sig = Get-AuthenticodeSignature -FilePath $FilePath
  if ($sig.Status -ne 'Valid' -or -not $sig.SignerCertificate) {
    throw "Expected valid Authenticode signature on $FilePath, got Status=$($sig.Status) ($($sig.StatusMessage))"
  }
  if (-not $sig.TimeStamperCertificate) {
    throw "Expected RFC 3161 timestamped Authenticode signature on $FilePath, but TimeStamperCertificate is missing"
  }
  $expectedSubject = if ($env:HI0_WINDOWS_SIGNER_SUBJECT) { $env:HI0_WINDOWS_SIGNER_SUBJECT.Trim() } else { '' }
  if ($expectedSubject -and ($sig.SignerCertificate.Subject.IndexOf($expectedSubject, [System.StringComparison]::OrdinalIgnoreCase) -lt 0)) {
    throw "Authenticode signer subject mismatch on ${FilePath}: expected substring '$expectedSubject', got '$($sig.SignerCertificate.Subject)'"
  }
  $expectedThumbprint = if ($env:HI0_WINDOWS_SIGNER_THUMBPRINT) { $env:HI0_WINDOWS_SIGNER_THUMBPRINT.Trim().ToUpperInvariant() } else { '' }
  if ($expectedThumbprint -and ($sig.SignerCertificate.Thumbprint.Trim().ToUpperInvariant() -ne $expectedThumbprint)) {
    throw "Authenticode signer thumbprint mismatch on ${FilePath}: expected '$expectedThumbprint', got '$($sig.SignerCertificate.Thumbprint)'"
  }
  Write-Information "  OK: Valid timestamped Authenticode signature on $(Split-Path -Leaf $FilePath) (Subject=$($sig.SignerCertificate.Subject))"
}

function Wait-Hi0HubStatus {
  param(
    [Parameter(Mandatory = $true)]
    [System.Diagnostics.Process]$Process,
    [Parameter(Mandatory = $true)]
    [int]$Port,
    [int]$TimeoutSec = 35
  )

  $statusUrl = "http://127.0.0.1:$Port/api/status"
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  while ((Get-Date) -lt $deadline) {
    if ($Process.HasExited) {
      Show-Hi0Log
      throw "Hi0.exe exited prematurely with code $($Process.ExitCode)"
    }
    try {
      $resp = Invoke-RestMethod -Uri $statusUrl -TimeoutSec 2
      if ($resp.ok -eq $true -and $resp.control) {
        return $resp
      }
    } catch {
      Start-Sleep -Milliseconds 300
    }
  }
  Show-Hi0Log
  throw "Timed out waiting for Hi0 Hub at $statusUrl"
}

function Wait-PortClosed {
  param(
    [Parameter(Mandatory = $true)]
    [int]$Port,
    [int]$Attempts = 20
  )

  $statusUrl = "http://127.0.0.1:$Port/api/status"
  for ($i = 0; $i -lt $Attempts; $i++) {
    try {
      Invoke-RestMethod -Uri $statusUrl -TimeoutSec 1 | Out-Null
      Start-Sleep -Milliseconds 250
    } catch {
      return $true
    }
  }
  return $false
}

function Invoke-RuntimeNodeCleanup {
  param(
    [Parameter(Mandatory = $true)]
    [string]$RootPath
  )

  $prefix = $RootPath.TrimEnd('\') + '\'
  $procs = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase) })
  foreach ($p in $procs) {
    Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
  }
  if ($procs.Count -gt 0) {
    Wait-Process -Id ($procs | ForEach-Object { $_.ProcessId }) -Timeout 5 -ErrorAction SilentlyContinue
  }
}

function Assert-BundledPluginManifests {
  param(
    [Parameter(Mandatory = $true)]
    [string]$InstallRoot,
    [Parameter(Mandatory = $true)]
    [string]$Label
  )

  $normalizedRoot = $InstallRoot.TrimEnd('\')
  $expectedNode = Join-Path $normalizedRoot 'runtime\node.exe'
  $expectedStdio = Join-Path $normalizedRoot 'runtime\packages\mcp-server\dist\stdio.js'

  $antigravityPath = Join-Path $normalizedRoot 'runtime\plugins\antigravity\mcp.json'
  $codexPath = Join-Path $normalizedRoot 'runtime\plugins\codex\.mcp.json'
  $claudePath = Join-Path $normalizedRoot 'runtime\plugins\claude-desktop\manifest.json'

  foreach ($manifestPath in @($antigravityPath, $codexPath, $claudePath)) {
    if (-not (Test-Path -LiteralPath $manifestPath)) {
      throw "[$Label] Expected bundled plugin manifest missing: $manifestPath"
    }
  }

  $antigravity = Get-Content -LiteralPath $antigravityPath -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($antigravity.mcpServers.hi0.command -ne $expectedNode) {
    throw "[$Label] antigravity mcp.json command mismatch: expected '$expectedNode', got '$($antigravity.mcpServers.hi0.command)'"
  }
  if ($antigravity.mcpServers.hi0.args[0] -ne $expectedStdio) {
    throw "[$Label] antigravity mcp.json args[0] mismatch: expected '$expectedStdio', got '$($antigravity.mcpServers.hi0.args[0])'"
  }

  $codex = Get-Content -LiteralPath $codexPath -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($codex.mcpServers.hi0.command -ne $expectedNode) {
    throw "[$Label] codex .mcp.json command mismatch: expected '$expectedNode', got '$($codex.mcpServers.hi0.command)'"
  }
  if ($codex.mcpServers.hi0.args[0] -ne $expectedStdio) {
    throw "[$Label] codex .mcp.json args[0] mismatch: expected '$expectedStdio', got '$($codex.mcpServers.hi0.args[0])'"
  }

  $claude = Get-Content -LiteralPath $claudePath -Raw -Encoding UTF8 | ConvertFrom-Json
  $winOverride = $claude.server.mcp_config.platform_overrides.win32
  if ($winOverride.command -ne $expectedNode) {
    throw "[$Label] claude-desktop manifest.json win32 command mismatch: expected '$expectedNode', got '$($winOverride.command)'"
  }
  if ($winOverride.args[0] -ne $expectedStdio) {
    throw "[$Label] claude-desktop manifest.json win32 args[0] mismatch: expected '$expectedStdio', got '$($winOverride.args[0])'"
  }
  if ($claude.server.mcp_config.command -ne '/Applications/Hi0.app/Contents/Resources/runtime/node') {
    throw "[$Label] claude-desktop manifest.json macOS command unexpectedly changed: '$($claude.server.mcp_config.command)'"
  }

  Write-Information "  OK: [$Label] All 3 bundled plugin manifests point to $normalizedRoot"
}

# 1. Verify dist/SHA256SUMS.txt against setup.exe and portable.zip
Write-Information '[1/10] Verifying SHA256SUMS.txt checksums...'
$checksumMap = @{}
foreach ($rawLine in (Get-Content -Path $ChecksumsFile)) {
  $line = $rawLine.Trim()
  if (-not $line) { continue }
  if ($line -notmatch '^([0-9a-fA-F]{64})\s+\*?(.+)$') {
    throw "Malformed entry in $ChecksumsFile`: $line"
  }
  $digest = $Matches[1].ToLowerInvariant()
  $name = $Matches[2].Trim()
  if ($checksumMap.ContainsKey($name)) {
    throw "Duplicate entry in $ChecksumsFile for $name"
  }
  $checksumMap[$name] = $digest
}
foreach ($artifact in @($SetupExe, $PortableZip)) {
  $leaf = Split-Path -Leaf $artifact
  if (-not $checksumMap.ContainsKey($leaf)) {
    throw "$ChecksumsFile is missing an entry for $leaf"
  }
  $actualHash = (Get-FileHash -Path $artifact -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actualHash -ne $checksumMap[$leaf]) {
    throw "SHA-256 mismatch for $leaf`: expected $($checksumMap[$leaf]), actual $actualHash"
  }
  Write-Information "  OK: $leaf ($actualHash)"
}

# 2. Silent Inno Setup Install
Write-Information '[2/10] Running silent Inno Setup install...'
$installProc = Start-Process -FilePath $SetupExe -ArgumentList '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/SP-' -Wait -PassThru
if ($installProc.ExitCode -ne 0) {
  throw "Inno Setup silent install failed with exit code $($installProc.ExitCode)"
}

$RequiredInstalledFiles = @($Hi0Exe, $UpdaterExe, $UninstallExe, $BundledNode, $BundledCli, $BundledHi0Cli, $BundledMcp, $BundledConsole)
foreach ($required in $RequiredInstalledFiles) {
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

$signingExpected = [bool](
  $RequireSigned -or
  -not [string]::IsNullOrWhiteSpace($env:HI0_WIN_SIGN_PFX) -or
  -not [string]::IsNullOrWhiteSpace($env:HI0_WIN_SIGN_CERT_SHA1) -or
  -not [string]::IsNullOrWhiteSpace($env:HI0_WINDOWS_SIGNER_SUBJECT) -or
  -not [string]::IsNullOrWhiteSpace($env:HI0_WINDOWS_SIGNER_THUMBPRINT)
)
if ($signingExpected) {
  foreach ($signedBinary in @($SetupExe, $Hi0Exe, $UpdaterExe, $UninstallExe)) {
    Assert-AuthenticodeSignature -FilePath $signedBinary
  }
} else {
  Write-Information '  SKIP: Authenticode signature verification (unsigned build)'
}

# 3. Launch installed Hi0.exe on isolated port & wait for Hub readiness
Write-Information "[3/10] Launching installed Hi0.exe on port $TestPort..."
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
$portableProc = $null
$PortableExtractDir = $null
try {
  $hi0Proc = Start-Process -FilePath $Hi0Exe -PassThru
  $status = Wait-Hi0HubStatus -Process $hi0Proc -Port $TestPort -TimeoutSec 35
  if ($status.vm.runtime -ne 'wsl2') {
    throw "Expected vm.runtime='wsl2' on Windows, got '$($status.vm.runtime)'"
  }
  if ($status.vm.guestArch -ne 'amd64') {
    throw "Expected vm.guestArch='amd64' on Windows x64, got '$($status.vm.guestArch)'"
  }
  if ($reg.DisplayVersion -and $status.appVersion -ne $reg.DisplayVersion) {
    throw "Expected /api/status appVersion='$($reg.DisplayVersion)', got '$($status.appVersion)'"
  }
  Write-Information "  OK: /api/status healthy (version=$($status.appVersion), runtime=$($status.vm.runtime), guestArch=$($status.vm.guestArch), control=$($status.control.state))"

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
  if ($bootResp.ok -ne $true -or $boot.runtimeEngine -ne 'wsl2' -or $boot.guestArch -ne 'amd64' -or ($boot.runtimeImageFormat -notin @('wsl-vhdx', 'wsl-rootfs'))) {
    throw "Unexpected bootstrap payload: $($bootResp | ConvertTo-Json -Compress)"
  }
  Write-Information "  OK: Console HTML (200) + /api/system/bootstrap auth & payload (engine=$($boot.runtimeEngine), format=$($boot.runtimeImageFormat), phase=$($boot.phase))"

  # Optional WSL2 VHDX in-place registration & /etc/wsl.conf hardening smoke test
  $resolvedVhdxArchive = if ($VhdxArchive) { $VhdxArchive } elseif ($env:HI0_E2E_VHDX_ARCHIVE) { $env:HI0_E2E_VHDX_ARCHIVE } else { '' }
  if ($resolvedVhdxArchive) {
    if (-not (Test-Path $resolvedVhdxArchive)) {
      throw "Specified VHDX archive not found: $resolvedVhdxArchive"
    }
    Write-Information "  Verifying WSL2 VHDX in-place import & /etc/wsl.conf hardening using $resolvedVhdxArchive..."
    $vhdxTempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("hi0-vhdx-smoke-" + [guid]::NewGuid().ToString('N'))
    $vhdxDistroName = "Hi0VhdxSmoke-" + [guid]::NewGuid().ToString('N').Substring(0, 8)
    New-Item -ItemType Directory -Force -Path $vhdxTempDir | Out-Null
    try {
      $stagedVhdxPath = Join-Path $vhdxTempDir 'ext4.vhdx'
      $stageVhdxScript = @'
const fs = require('node:fs');
const zlib = require('node:zlib');
const { pipeline } = require('node:stream/promises');

function detectArchiveCompression(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const header = Buffer.alloc(4);
    const bytesRead = fs.readSync(fd, header, 0, 4, 0);
    if (bytesRead >= 4 && header[0] === 0x28 && header[1] === 0xb5 && header[2] === 0x2f && header[3] === 0xfd) {
      return 'zstd';
    }
    if (bytesRead >= 2 && header[0] === 0x1f && header[1] === 0x8b) {
      return 'gzip';
    }
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error
      }
    }
  }
  if (/\.(?:vhdx\.zst|zst)(?:\.part)?$/i.test(filePath)) {
    return 'zstd';
  }
  if (/\.(?:vhdx\.gz|gz)(?:\.part)?$/i.test(filePath)) {
    return 'gzip';
  }
  return 'none';
}

(async () => {
  const inputPath = process.argv[1];
  const outputPath = process.argv[2];
  const compression = detectArchiveCompression(inputPath);
  if (compression === 'zstd') {
    if (typeof zlib.createZstdDecompress !== 'function') {
      throw new Error('Bundled Node.js runtime does not support zlib.createZstdDecompress (requires Node.js >= 22.15.0)');
    }
    await pipeline(
      fs.createReadStream(inputPath, { highWaterMark: 1024 * 1024 }),
      zlib.createZstdDecompress({ chunkSize: 1024 * 1024 }),
      fs.createWriteStream(outputPath, { highWaterMark: 1024 * 1024 }),
    );
  } else if (compression === 'gzip') {
    await pipeline(
      fs.createReadStream(inputPath, { highWaterMark: 1024 * 1024 }),
      zlib.createGunzip({ chunkSize: 1024 * 1024 }),
      fs.createWriteStream(outputPath, { highWaterMark: 1024 * 1024 }),
    );
  } else {
    await fs.promises.copyFile(inputPath, outputPath);
  }
  const stat = fs.statSync(outputPath);
  if (!stat.isFile() || stat.size <= 0) {
    throw new Error(`Staged VHDX file is empty: ${outputPath}`);
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
'@
      & $BundledNode -e $stageVhdxScript $resolvedVhdxArchive $stagedVhdxPath
      if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $stagedVhdxPath)) {
        throw "Failed to stage VHDX archive $resolvedVhdxArchive (exit code $LASTEXITCODE)"
      }
      $stagedVhdxItem = Get-Item -LiteralPath $stagedVhdxPath
      if ($stagedVhdxItem.Length -le 0) {
        throw "Staged VHDX archive $resolvedVhdxArchive produced an empty file: $stagedVhdxPath"
      }

      & wsl.exe --import-in-place $vhdxDistroName $stagedVhdxPath
      if ($LASTEXITCODE -ne 0) {
        throw "wsl.exe --import-in-place failed for $vhdxDistroName (exit code $LASTEXITCODE)"
      }

      $wslConfLines = & wsl.exe -d $vhdxDistroName -u root -- cat /etc/wsl.conf
      if ($LASTEXITCODE -ne 0) {
        throw "Failed to read /etc/wsl.conf from VHDX-registered distro $vhdxDistroName"
      }
      $wslConfText = ($wslConfLines -join "`n")
      if ($wslConfText -notmatch '(?ms)\[automount\][^\[]*enabled\s*=\s*false') {
        throw "/etc/wsl.conf inside $vhdxDistroName does not disable automount:`n$wslConfText"
      }
      if ($wslConfText -notmatch '(?ms)\[interop\][^\[]*enabled\s*=\s*false') {
        throw "/etc/wsl.conf inside $vhdxDistroName does not disable interop:`n$wslConfText"
      }
      if ($wslConfText -notmatch '(?ms)\[interop\][^\[]*appendWindowsPath\s*=\s*false') {
        throw "/etc/wsl.conf inside $vhdxDistroName does not disable appendWindowsPath:`n$wslConfText"
      }
      Write-Information "  OK: Booted VHDX-registered distro $vhdxDistroName and verified /etc/wsl.conf disables automount and interop"
    } finally {
      & wsl.exe --terminate $vhdxDistroName 2>$null | Out-Null
      & wsl.exe --unregister $vhdxDistroName 2>$null | Out-Null
      Remove-Item -LiteralPath $vhdxTempDir -Recurse -Force -ErrorAction SilentlyContinue
    }
  } else {
    Write-Information '  SKIP: WSL2 VHDX in-place import smoke (no -VhdxArchive / HI0_E2E_VHDX_ARCHIVE provided)'
  }

  $updResp = Invoke-RestMethod -Uri "http://127.0.0.1:$TestPort/api/system/update-status" -Headers $sessionHeaders -TimeoutSec 5
  $hasWinSignerPin = [bool]($env:HI0_WINDOWS_SIGNER_SUBJECT -or $env:HI0_WINDOWS_SIGNER_THUMBPRINT)
  if ($updResp.ok -ne $true -or $updResp.canSelfUpdate -ne $hasWinSignerPin) {
    throw "Unexpected Windows update-status (expected canSelfUpdate=$hasWinSignerPin): $($updResp | ConvertTo-Json -Compress)"
  }
  Write-Information "  OK: /api/system/update-status reports canSelfUpdate=$($updResp.canSelfUpdate) (signerPin=$hasWinSignerPin)"

  # 4. Single-instance Named Mutex verification
  Write-Information '[4/10] Verifying single-instance Named Mutex...'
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

  # 5. Bundled MCP stdio JSON-RPC verification against live Hub
  Write-Information '[5/10] Verifying bundled MCP stdio server (initialize + tools/list)...'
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
    const expectedTools = [
      'hi0_search',
      'hi0_execute',
      'hi0_screenshot',
      'human_takeover',
      'hi0_artifact_publish',
      'hi0_artifact_read',
      'hi0_artifact_check',
      'hi0_artifact_data',
    ];
    const list = await rpc(2, 'tools/list');
    const actualTools = (list?.result?.tools ?? []).map((t) => t?.name);
    const missing = expectedTools.filter((name) => !actualTools.includes(name));
    const extra = actualTools.filter((name) => !expectedTools.includes(name));
    if (actualTools.length !== expectedTools.length || missing.length > 0 || extra.length > 0) {
      throw new Error(
        'Expected ' + expectedTools.length + ' external MCP tools (' + expectedTools.join(', ') + '), got ' +
        actualTools.length + ' (' + actualTools.join(', ') + ')' +
        (missing.length > 0 ? '; missing: ' + missing.join(', ') : '') +
        (extra.length > 0 ? '; unexpected: ' + extra.join(', ') : ''),
      );
    }
    console.log('MCP_E2E_OK tools=' + actualTools.length);
  } finally {
    rl.close();
    child.kill();
  }
})().catch((err) => { console.error(err); process.exit(1); });
"@
  $mcpOut = & $BundledNode -e $mcpCheckJs $BundledMcp "http://127.0.0.1:$TestPort"
  if ($LASTEXITCODE -ne 0 -or ($mcpOut -join "`n") -notmatch 'MCP_E2E_OK tools=8') {
    throw "Bundled MCP stdio smoke test failed: $mcpOut"
  }
  Write-Information "  OK: $($mcpOut -join ' ')"

  # 6. Silent in-place upgrade over running Hi0.exe with runtime sentinel file
  Write-Information '[6/10] Verifying silent in-place upgrade over running Hi0.exe...'
  $SentinelFile = Join-Path $InstallDir 'runtime\stale-upgrade-sentinel.txt'
  Set-Content -Path $SentinelFile -Value 'stale-runtime-sentinel' -Encoding ASCII
  if (-not (Test-Path $SentinelFile)) {
    throw "Failed to write runtime sentinel file at $SentinelFile"
  }
  $upgradeProc = Start-Process -FilePath $SetupExe -ArgumentList '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/SP-' -Wait -PassThru
  if ($upgradeProc.ExitCode -ne 0) {
    throw "Inno Setup silent in-place upgrade failed with exit code $($upgradeProc.ExitCode)"
  }
  $hi0Proc.WaitForExit(5000) | Out-Null
  $hi0Proc.Refresh()
  if (-not $hi0Proc.HasExited) {
    throw 'Previous Hi0.exe process was not terminated during silent in-place upgrade'
  }
  $hi0Proc = $null
  if (Test-Path $SentinelFile) {
    throw "Stale runtime sentinel file survived in-place upgrade: $SentinelFile"
  }
  foreach ($required in $RequiredInstalledFiles) {
    if (-not (Test-Path $required)) {
      throw "Expected installed file missing after in-place upgrade: $required"
    }
  }
  $hi0Proc = Start-Process -FilePath $Hi0Exe -PassThru
  $upgradedStatus = Wait-Hi0HubStatus -Process $hi0Proc -Port $TestPort -TimeoutSec 35
  if ($upgradedStatus.vm.runtime -ne 'wsl2') {
    throw "Expected upgraded vm.runtime='wsl2', got '$($upgradedStatus.vm.runtime)'"
  }
  if ($reg.DisplayVersion -and $upgradedStatus.appVersion -ne $reg.DisplayVersion) {
    throw "Expected upgraded /api/status appVersion='$($reg.DisplayVersion)', got '$($upgradedStatus.appVersion)'"
  }
  Write-Information "  OK: Silent in-place upgrade closed live Hi0.exe, purged stale runtime sentinel, and booted upgraded Hub (v$($upgradedStatus.appVersion))"

  # 7. Win32 Job Object hard-kill teardown check
  Write-Information '[7/10] Verifying Win32 Job Object kills child node.exe on Hi0.exe termination...'
  Stop-Process -Id $hi0Proc.Id -Force
  $hi0Proc.WaitForExit(5000) | Out-Null
  $hi0Proc = $null

  if (-not (Wait-PortClosed -Port $TestPort -Attempts 20)) {
    throw "Child Hub on port $TestPort survived after Hi0.exe was terminated!"
  }
  Write-Information '  OK: Child node.exe Hub terminated automatically via Job Object'

  # 8. Portable ZIP extraction & Hub startup verification
  Write-Information '[8/10] Verifying portable ZIP extraction and Hi0.exe Hub startup...'
  $PortableExtractDir = Join-Path ([System.IO.Path]::GetTempPath()) ("hi0-portable-smoke-" + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Force -Path $PortableExtractDir | Out-Null
  $tarExe = Get-Command tar.exe -ErrorAction SilentlyContinue
  if ($tarExe -and $tarExe.Source) {
    & $tarExe.Source -xf $PortableZip -C $PortableExtractDir
    if ($LASTEXITCODE -ne 0) {
      throw "tar.exe failed to extract portable ZIP $PortableZip (exit code $LASTEXITCODE)"
    }
  } else {
    Expand-Archive -Path $PortableZip -DestinationPath $PortableExtractDir -Force
  }

  $PortableHi0Exe = Join-Path $PortableExtractDir 'Hi0.exe'
  $PortableMarkerFile = Join-Path $PortableExtractDir 'hi0-portable.marker'
  $PortableNodeExe = Join-Path $PortableExtractDir 'runtime\node.exe'
  $PortableCliJs = Join-Path $PortableExtractDir 'runtime\packages\wland-hub\dist\cli.js'
  $PortableConsoleHtml = Join-Path $PortableExtractDir 'runtime\apps\space-console\dist\index.html'
  foreach ($reqPortable in @($PortableHi0Exe, $PortableMarkerFile, $PortableNodeExe, $PortableCliJs, $PortableConsoleHtml)) {
    if (-not (Test-Path $reqPortable)) {
      throw "Expected file missing from extracted portable ZIP: $reqPortable"
    }
  }

  $PortablePort = $TestPort + 1
  $env:HI0_HUB_PORT = "$PortablePort"
  $portableProc = Start-Process -FilePath $PortableHi0Exe -WorkingDirectory $PortableExtractDir -PassThru
  $portableStatus = Wait-Hi0HubStatus -Process $portableProc -Port $PortablePort -TimeoutSec 35
  if ($portableStatus.vm.runtime -ne 'wsl2') {
    throw "Expected portable vm.runtime='wsl2', got '$($portableStatus.vm.runtime)'"
  }
  if ($portableStatus.vm.guestArch -ne 'amd64') {
    throw "Expected portable vm.guestArch='amd64', got '$($portableStatus.vm.guestArch)'"
  }
  if ($reg.DisplayVersion -and $portableStatus.appVersion -ne $reg.DisplayVersion) {
    throw "Expected portable /api/status appVersion='$($reg.DisplayVersion)', got '$($portableStatus.appVersion)'"
  }
  Assert-BundledPluginManifests -InstallRoot $PortableExtractDir -Label 'portable'

  Stop-Process -Id $portableProc.Id -Force
  $portableProc.WaitForExit(5000) | Out-Null
  $portableProc = $null
  if (-not (Wait-PortClosed -Port $PortablePort -Attempts 20)) {
    throw "Portable Hub on port $PortablePort survived after portable Hi0.exe was terminated!"
  }
  Write-Information "  OK: Portable ZIP extracted and booted Hub cleanly on port $PortablePort (v$($portableStatus.appVersion))"

  # 9. Relaunch Hi0.exe and verify live-process Inno Setup Uninstall
  Write-Information '[9/10] Relaunching Hi0.exe and verifying live-process Inno Setup uninstall...'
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

  $env:HI0_HUB_PORT = "$TestPort"
  $hi0Proc = Start-Process -FilePath $Hi0Exe -PassThru
  $liveStatus = Wait-Hi0HubStatus -Process $hi0Proc -Port $TestPort -TimeoutSec 35
  Write-Information "  OK: Relaunched Hi0.exe (PID $($hi0Proc.Id)) is live and healthy before uninstall (v$($liveStatus.appVersion))"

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
    $hi0Proc.WaitForExit(5000) | Out-Null
  }
  if ($portableProc -and -not $portableProc.HasExited) {
    Stop-Process -Id $portableProc.Id -Force -ErrorAction SilentlyContinue
    $portableProc.WaitForExit(5000) | Out-Null
  }
  if ($PortableExtractDir -and (Test-Path $PortableExtractDir)) {
    Invoke-RuntimeNodeCleanup -RootPath $PortableExtractDir
    for ($attempt = 0; $attempt -lt 5; $attempt++) {
      try {
        Remove-Item -Recurse -Force $PortableExtractDir -ErrorAction Stop
        break
      } catch {
        Start-Sleep -Milliseconds 300
      }
    }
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

# 10. Custom /DIR= Inno Setup install & bundled plugin manifest rewrite verification
Write-Information '[10/10] Verifying custom /DIR= Inno Setup install rewrites bundled plugin manifests...'
$CustomInstallDir = Join-Path ([System.IO.Path]::GetTempPath()) ("hi0-custom-dir-smoke-" + [guid]::NewGuid().ToString('N'))
$CustomHi0Exe = Join-Path $CustomInstallDir 'Hi0.exe'
$CustomUninstallExe = Join-Path $CustomInstallDir 'unins000.exe'
try {
  $customInstallProc = Start-Process -FilePath $SetupExe -ArgumentList '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/SP-', "/DIR=`"$CustomInstallDir`"" -Wait -PassThru
  if ($customInstallProc.ExitCode -ne 0) {
    throw "Inno Setup custom /DIR= install failed with exit code $($customInstallProc.ExitCode)"
  }
  if (-not (Test-Path -LiteralPath $CustomHi0Exe)) {
    throw "Expected Hi0.exe missing after custom /DIR= install: $CustomHi0Exe"
  }
  Assert-BundledPluginManifests -InstallRoot $CustomInstallDir -Label 'custom-dir-install'
} finally {
  if (Test-Path -LiteralPath $CustomUninstallExe) {
    $customUninstProc = Start-Process -FilePath $CustomUninstallExe -ArgumentList '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART' -Wait -PassThru
    if ($customUninstProc.ExitCode -ne 0) {
      throw "Inno Setup custom /DIR= uninstall failed with exit code $($customUninstProc.ExitCode)"
    }
    for ($i = 0; $i -lt 25; $i++) {
      if (-not (Test-Path -LiteralPath $CustomHi0Exe) -and -not (Test-Path $RegKey) -and -not (Test-Path $InstallDirRegKey)) {
        break
      }
      Start-Sleep -Milliseconds 300
    }
  }
  if (Test-Path -LiteralPath $CustomInstallDir) {
    Remove-Item -LiteralPath $CustomInstallDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}
if (Test-Path -LiteralPath $CustomHi0Exe) {
  throw "Custom /DIR= Hi0.exe still exists after uninstall: $CustomHi0Exe"
}
if (Test-Path $RegKey) {
  throw "Uninstall registry key still exists after custom /DIR= uninstall: $RegKey"
}
if (Test-Path $InstallDirRegKey) {
  throw "InstallDir registry key still exists after custom /DIR= uninstall: $InstallDirRegKey"
}
Write-Information "  OK: Custom /DIR= install rewrote bundled plugin manifests and uninstalled cleanly ($CustomInstallDir)"
Write-Information 'ALL WINDOWS E2E SMOKE CHECKS PASSED!'
