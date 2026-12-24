#!/usr/bin/env pwsh
<#
.SYNOPSIS
  Build self-contained Hi0 Computer Windows app (Hi0.exe + embedded Node.js + wland-hub + space-console)
  and package both portable ZIP and Inno Setup 6 installer.

.PARAMETER Arch
  Target Windows architecture: x64 (default) or arm64.

.PARAMETER SkipInstaller
  Skip Inno Setup installer build and only output dist\Hi0-win-<arch>\ + portable ZIP.

.PARAMETER NodeVersion
  Standalone Node.js version to embed (default: 22.14.0).
#>
[CmdletBinding()]
param(
  [ValidateSet('x64', 'arm64')]
  [string]$Arch = 'x64',
  [switch]$SkipInstaller,
  [string]$NodeVersion = $(if ($env:HI0_NODE_VERSION) { $env:HI0_NODE_VERSION } else { '22.14.0' })
)

$ErrorActionPreference = 'Stop'
$RootDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$PkgJson = Get-Content -Raw (Join-Path $RootDir 'package.json') | ConvertFrom-Json
$Version = if ($env:HI0_VERSION) { $env:HI0_VERSION } else { [string]$PkgJson.version }
$RustTarget = if ($Arch -eq 'arm64') { 'aarch64-pc-windows-msvc' } else { 'x86_64-pc-windows-msvc' }

$StageDir = Join-Path $RootDir "dist\Hi0-win-$Arch"
$RuntimeDir = Join-Path $StageDir 'runtime'

Write-Host "==> Building Hi0 for Windows ($Arch) v$Version"

# 1. Ensure workspace JS/TS packages & console frontend are built
Push-Location $RootDir
try {
  pnpm build
} finally {
  Pop-Location
}

# 2. Build Rust WebView2 native shell
$WinShellDir = Join-Path $RootDir 'apps\win-shell'
Push-Location $WinShellDir
try {
  cargo build --release --target $RustTarget
} finally {
  Pop-Location
}

$ShellExe = Join-Path $WinShellDir "target\$RustTarget\release\Hi0.exe"
if (-not (Test-Path $ShellExe)) {
  throw "Expected built shell binary not found at $ShellExe"
}
$UpdaterExe = Join-Path $WinShellDir "target\$RustTarget\release\hi0-updater.exe"
if (-not (Test-Path $UpdaterExe)) {
  throw "Expected built updater binary not found at $UpdaterExe"
}

function Invoke-AuthenticodeSign {
  param(
    [Parameter(Mandatory = $true)]
    [string]$FilePath
  )

  $pfxPath = $env:HI0_WIN_SIGN_PFX
  $certSha1 = $env:HI0_WIN_SIGN_CERT_SHA1
  if (-not $pfxPath -and -not $certSha1) {
    return
  }

  $signtool = $env:HI0_SIGNTOOL_BIN
  if (-not $signtool) {
    $cmd = Get-Command signtool.exe -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source) {
      $signtool = $cmd.Source
    }
  }
  if (-not $signtool -or -not (Test-Path $signtool)) {
    throw "Authenticode signing requested but signtool.exe was not found. Set HI0_SIGNTOOL_BIN or add Windows SDK bin directory to PATH."
  }

  $timestampUrl = if ($env:HI0_WIN_SIGN_TIMESTAMP_URL) { $env:HI0_WIN_SIGN_TIMESTAMP_URL } else { 'http://timestamp.digicert.com' }
  $signArgs = @('sign', '/fd', 'SHA256', '/tr', $timestampUrl, '/td', 'SHA256')
  if ($pfxPath) {
    $signArgs += @('/f', $pfxPath)
    if ($env:HI0_WIN_SIGN_PFX_PASSWORD) {
      $signArgs += @('/p', $env:HI0_WIN_SIGN_PFX_PASSWORD)
    }
  } else {
    $signArgs += @('/sha1', $certSha1)
  }
  $signArgs += $FilePath

  Write-Host "Authenticode signing $FilePath..."
  & $signtool @signArgs
  if ($LASTEXITCODE -ne 0) {
    throw "signtool.exe failed for $FilePath with exit code $LASTEXITCODE"
  }
}

# 3. Prepare staging layout
if (Test-Path $StageDir) {
  Remove-Item -Recurse -Force $StageDir
}
New-Item -ItemType Directory -Force -Path $StageDir, (Join-Path $RuntimeDir 'packages'), (Join-Path $RuntimeDir 'apps\space-console') | Out-Null

$StagedShellExe = Join-Path $StageDir 'Hi0.exe'
$StagedUpdaterExe = Join-Path $StageDir 'hi0-updater.exe'
Copy-Item -Force $ShellExe $StagedShellExe
Copy-Item -Force $UpdaterExe $StagedUpdaterExe
Invoke-AuthenticodeSign -FilePath $StagedShellExe
Invoke-AuthenticodeSign -FilePath $StagedUpdaterExe
$Notices = Join-Path $RootDir 'THIRD_PARTY_NOTICES.md'
if (Test-Path $Notices) {
  Copy-Item -Force $Notices (Join-Path $StageDir 'THIRD_PARTY_NOTICES.md')
}

# 4. Fetch & embed official standalone Windows Node.js binary
$CacheDir = if ($env:HI0_BUILD_CACHE_DIR) { $env:HI0_BUILD_CACHE_DIR } else { Join-Path $env:LOCALAPPDATA 'Hi0-build-cache' }
New-Item -ItemType Directory -Force -Path $CacheDir | Out-Null
$NodeFolder = "node-v$NodeVersion-win-$Arch"
$CachedNodeExe = Join-Path $CacheDir "$NodeFolder\node.exe"
if (-not (Test-Path $CachedNodeExe)) {
  $ZipName = "$NodeFolder.zip"
  $ZipPath = Join-Path $CacheDir $ZipName
  $NodeUrl = if ($env:HI0_NODE_URL) { $env:HI0_NODE_URL } else { "https://nodejs.org/dist/v$NodeVersion/$ZipName" }
  Write-Host "Fetching official standalone Node.js v$NodeVersion (win-$Arch)..."
  Invoke-WebRequest -Uri $NodeUrl -OutFile $ZipPath -UseBasicParsing
  Expand-Archive -Path $ZipPath -DestinationPath $CacheDir -Force
  Remove-Item -Force $ZipPath -ErrorAction SilentlyContinue
}
if (-not (Test-Path $CachedNodeExe)) {
  throw "Failed to obtain standalone Node.js binary at $CachedNodeExe"
}
Copy-Item -Force $CachedNodeExe (Join-Path $RuntimeDir 'node.exe')

# 5. Deploy production node_modules & built dist directly into runtime/ using flat hoisted layout
#    (node-linker=hoisted avoids NTFS junctions that ZIP/Inno Setup packaging flattens and breaks pnpm .pnpm resolution)
$HubDest = Join-Path $RuntimeDir 'packages\wland-hub'
$McpDest = Join-Path $RuntimeDir 'packages\mcp-server'
Push-Location $RootDir
try {
  pnpm --filter @hi0/wland-hub --prod --legacy --config.node-linker=hoisted deploy $HubDest | Out-Null
  Copy-Item -Recurse -Force (Join-Path $RootDir 'packages\wland-hub\dist') (Join-Path $HubDest 'dist')

  pnpm --filter @hi0/mcp-server --prod --legacy --config.node-linker=hoisted deploy $McpDest | Out-Null
  Copy-Item -Recurse -Force (Join-Path $RootDir 'packages\mcp-server\dist') (Join-Path $McpDest 'dist')
  # Strip pnpm package-manager metadata (.modules.yaml embeds builder machine's local storeDir path)
  Get-ChildItem -Path $RuntimeDir -Filter '.modules.yaml' -Recurse -Force -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
} finally {
  Pop-Location
}

$ConsoleParent = Join-Path $RuntimeDir 'apps\space-console'
New-Item -ItemType Directory -Force -Path $ConsoleParent | Out-Null
Copy-Item -Recurse -Force (Join-Path $RootDir 'apps\space-console\dist') (Join-Path $ConsoleParent 'dist')
$SkillsSource = Join-Path $RootDir 'skills'
if (Test-Path $SkillsSource) {
  Copy-Item -Recurse -Force $SkillsSource (Join-Path $RuntimeDir 'skills')
}
$PluginsSource = Join-Path $RootDir 'plugins'
if (Test-Path $PluginsSource) {
  $PluginsDest = Join-Path $RuntimeDir 'plugins'
  Copy-Item -Recurse -Force $PluginsSource $PluginsDest
  # Activate Windows-native MCP plugin manifests so Windows bundles have zero /Applications/Hi0.app paths
  $AntigravityWinMcp = Join-Path $PluginsDest 'antigravity\mcp.win32.json'
  if (Test-Path $AntigravityWinMcp) {
    Move-Item -Force $AntigravityWinMcp (Join-Path $PluginsDest 'antigravity\mcp.json')
  }
  $CodexWinMcp = Join-Path $PluginsDest 'codex\.mcp.win32.json'
  if (Test-Path $CodexWinMcp) {
    Move-Item -Force $CodexWinMcp (Join-Path $PluginsDest 'codex\.mcp.json')
  }
}

# Prune any pnpm symlinks/junctions escaping runtime/ so portable ZIP & Inno Setup stay self-contained
$PruneScript = @'
const fs = require("fs");
const path = require("path");
const root = fs.realpathSync(process.argv[1]);
const rootLower = root.toLowerCase();
let removed = 0;
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    let lst;
    try { lst = fs.lstatSync(full); } catch { continue; }
    if (lst.isSymbolicLink()) {
      let target = "";
      try { target = fs.realpathSync(full).toLowerCase(); } catch { target = ""; }
      if (!target || (target !== rootLower && !target.startsWith(rootLower + path.sep))) {
        fs.rmSync(full, { recursive: true, force: true });
        removed += 1;
      }
      continue;
    }
    if (lst.isDirectory()) walk(full);
  }
}
walk(root);
if (removed) console.log(`Pruned ${removed} external pnpm link(s)`);
'@
& (Join-Path $RuntimeDir 'node.exe') -e $PruneScript $RuntimeDir

# Verify embedded node.exe, staged cli.js/hi0-cli.js/stdio.js syntax, and real ESM dependency loading
$NodeVerOut = & (Join-Path $RuntimeDir 'node.exe') --version
& (Join-Path $RuntimeDir 'node.exe') --check (Join-Path $HubDest 'dist\cli.js')
& (Join-Path $RuntimeDir 'node.exe') --check (Join-Path $HubDest 'dist\hi0-cli.js')
& (Join-Path $RuntimeDir 'node.exe') --check (Join-Path $McpDest 'dist\stdio.js')
& (Join-Path $RuntimeDir 'node.exe') -e "const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path'); const { pathToFileURL } = require('node:url'); (async () => { const [srv, , managed] = await Promise.all([import(pathToFileURL(process.argv[1]).href), import(pathToFileURL(process.argv[2]).href), import(pathToFileURL(process.argv[3]).href)]); const ok = managed.smokeTestInteractiveHtmlApp('<!doctype html><html><body><canvas></canvas><script>1+1</script></body></html>'); if (!ok || !ok.ok) throw new Error('bundled smoke test failed'); const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hi0-bundle-boot-')); try { const hub = await srv.createHubServer({ port: 0, workspaceDir: path.join(tmpRoot, 'workspace'), baseDataDir: path.join(tmpRoot, 'data'), consoleDistDir: process.argv[4] }); try { const res = await fetch(hub.url + '/api/health'); if (!res.ok) throw new Error('bundled Hub health ' + res.status); } finally { await hub.close(); } } finally { fs.rmSync(tmpRoot, { recursive: true, force: true }); } console.log('Runtime ESM imports, sandbox smoke & real Hub boot verified'); })().catch((e) => { console.error(e); process.exit(1); });" (Join-Path $HubDest 'dist\server.js') (Join-Path $McpDest 'dist\index.js') (Join-Path $HubDest 'node_modules\@hi0\managed-agent\dist\index.js') (Join-Path $ConsoleParent 'dist')
if ($LASTEXITCODE -ne 0) {
  throw "Bundled runtime ESM dependency verification failed"
}
Write-Host "Bundled self-contained runtime ($NodeVerOut) into $StageDir"

# 6. Build Portable ZIP archive (prefer Windows built-in bsdtar for fast, junction-safe zipping)
$PortableZip = Join-Path $RootDir "dist\Hi0-$Version-win-$Arch-portable.zip"
if (Test-Path $PortableZip) {
  Remove-Item -Force $PortableZip
}
$TarExe = Get-Command tar.exe -ErrorAction SilentlyContinue
if ($TarExe -and $TarExe.Source) {
  & $TarExe.Source -a -c -f $PortableZip -C $StageDir .
  if ($LASTEXITCODE -ne 0) {
    throw "tar.exe portable ZIP creation failed with exit code $LASTEXITCODE"
  }
} else {
  Compress-Archive -Path (Join-Path $StageDir '*') -DestinationPath $PortableZip -CompressionLevel Optimal
}
Write-Host "Built portable archive: $PortableZip"

# 7. Build standard bilingual Inno Setup 6 installer (Hi0-<ver>-win-<arch>-setup.exe)
#    Produces a standard Authenticode-compatible installer & unins000.exe uninstaller.
if (-not $SkipInstaller) {
  $IsccExe = $null
  $isccCandidates = @()
  if ($env:HI0_ISCC_BIN) {
    $isccCandidates += $env:HI0_ISCC_BIN
  }
  $cmdIscc = Get-Command iscc.exe -ErrorAction SilentlyContinue
  if (-not $cmdIscc) {
    $cmdIscc = Get-Command iscc -ErrorAction SilentlyContinue
  }
  if ($cmdIscc -and $cmdIscc.Source) {
    $isccCandidates += $cmdIscc.Source
  }
  if (${env:ProgramFiles(x86)}) {
    $isccCandidates += (Join-Path ${env:ProgramFiles(x86)} 'Inno Setup 6\ISCC.exe')
  }
  if ($env:ProgramFiles) {
    $isccCandidates += (Join-Path $env:ProgramFiles 'Inno Setup 6\ISCC.exe')
  }
  if ($env:LOCALAPPDATA) {
    $isccCandidates += (Join-Path $env:LOCALAPPDATA 'Programs\Inno Setup 6\ISCC.exe')
  }
  foreach ($cand in $isccCandidates) {
    if ($cand -and (Test-Path $cand)) {
      $IsccExe = $cand
      break
    }
  }
  if (-not $IsccExe) {
    throw "Inno Setup 6 compiler (ISCC.exe) not found. Install Inno Setup 6 (e.g. 'winget install JRSoftware.InnoSetup' or 'choco install innosetup'), set HI0_ISCC_BIN, or pass -SkipInstaller."
  }

  $FileVersion = '0.4.0.0'
  if ($Version -match '^(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?') {
    $rev = if ($Matches[4]) { $Matches[4] } else { '0' }
    $FileVersion = "$($Matches[1]).$($Matches[2]).$($Matches[3]).$rev"
  }

  $DistDir = Join-Path $RootDir 'dist'
  $IssFile = Join-Path $RootDir 'apps\win-installer\hi0-setup.iss'
  if (-not (Test-Path $IssFile)) {
    throw "Inno Setup script not found at $IssFile"
  }

  $SetupBaseName = "Hi0-$Version-win-$Arch-setup"
  $SetupOut = Join-Path $DistDir "$SetupBaseName.exe"
  if (Test-Path $SetupOut) {
    Remove-Item -Force $SetupOut
  }

  Write-Host "Compiling Inno Setup 6 installer via $IsccExe..."
  & $IsccExe `
    "/DMyAppVersion=$Version" `
    "/DMyAppFileVersion=$FileVersion" `
    "/DMyAppArch=$Arch" `
    "/DMySourceDir=$StageDir" `
    "/DMyOutputDir=$DistDir" `
    "/DMyOutputBaseFilename=$SetupBaseName" `
    $IssFile
  if ($LASTEXITCODE -ne 0) {
    throw "Inno Setup compilation failed with exit code $LASTEXITCODE"
  }
  if (-not (Test-Path $SetupOut)) {
    throw "Expected Inno Setup output not found at $SetupOut"
  }
  Invoke-AuthenticodeSign -FilePath $SetupOut

  $setupMb = [math]::Round((Get-Item $SetupOut).Length / 1MB, 1)
  Write-Host "Built Inno Setup installer: $SetupOut (${setupMb} MB)"
}
