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
  Standalone Node.js version to embed (default: 24.24.0).

.PARAMETER SignFile
  Internal helper mode used by Inno Setup SignTool (/S) to Authenticode-sign a single file using
  HI0_WIN_SIGN_* environment variables without exposing credentials on the ISCC.exe command line.
#>
[CmdletBinding()]
param(
  [ValidateSet('x64', 'arm64')]
  [string]$Arch = 'x64',
  [switch]$SkipInstaller,
  [string]$NodeVersion = $(if ($env:HI0_NODE_VERSION) { $env:HI0_NODE_VERSION } else { '24.24.0' }),
  [string]$SignFile = ''
)

$ErrorActionPreference = 'Stop'
$InformationPreference = 'Continue'
if ($PSVersionTable.PSVersion.Major -ge 7) {
  $PSNativeCommandUseErrorActionPreference = $true
}

$PinnedNodeSha256 = @{
  '24.24.0' = @{
    'x64'   = '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc'
    'arm64' = 'e182bd1026a6811c5ef22d8380dcc0bbb78006f752ee911f830f9b418e0da22f'
  }
  '22.15.0' = @{
    'x64'   = '06067d4f0d463f90ed803d5eca5b039a05dec5d70fc7b7cc254803a59bd0e27c'
    'arm64' = '737cd7046d96575c2d6cd36e0355afba54b79296b0f403ef4b3b1b5852b10ab6'
  }
  '22.14.0' = @{
    'x64'   = '55b639295920b219bb2acbcfa00f90393a2789095b7323f79475c9f34795f217'
    'arm64' = '2d71f5f9b2fffa33baa108c07d74b0d24e0c3dd8f441d567772ae0e3dd4b1a22'
  }
}

function Invoke-NativeCommand {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory = $true)]
    [string]$FilePath,
    [string[]]$ArgumentList = @(),
    [string]$Description = ''
  )

  $label = if ($Description) { $Description } else { "$FilePath $($ArgumentList -join ' ')".Trim() }
  $global:LASTEXITCODE = 0
  & $FilePath @ArgumentList
  $exitCode = $LASTEXITCODE
  if ($exitCode -ne 0) {
    throw "$label failed with exit code $exitCode"
  }
}

function Test-AuthenticodeSigningConfigured {
  return (
    -not [string]::IsNullOrWhiteSpace($env:HI0_WIN_SIGN_PFX) -or
    -not [string]::IsNullOrWhiteSpace($env:HI0_WIN_SIGN_CERT_SHA1)
  )
}

function Resolve-SignToolPath {
  if (-not [string]::IsNullOrWhiteSpace($env:HI0_SIGNTOOL_BIN)) {
    if (Test-Path $env:HI0_SIGNTOOL_BIN) {
      return $env:HI0_SIGNTOOL_BIN
    }
    throw "HI0_SIGNTOOL_BIN was set to '$($env:HI0_SIGNTOOL_BIN)' but the file does not exist."
  }

  $cmd = Get-Command signtool.exe -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source) {
    return $cmd.Source
  }

  $kitRoots = @()
  if (${env:ProgramFiles(x86)}) {
    $kitRoots += (Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10\bin')
  }
  if ($env:ProgramFiles) {
    $kitRoots += (Join-Path $env:ProgramFiles 'Windows Kits\10\bin')
  }

  $archOrder = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { @('arm64', 'x64', 'x86') } else { @('x64', 'x86', 'arm64') }
  foreach ($kitRoot in $kitRoots) {
    if (-not (Test-Path $kitRoot)) {
      continue
    }
    $versionDirs = Get-ChildItem -Path $kitRoot -Directory -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -match '^\d+\.\d+\.\d+\.\d+$' } |
      Sort-Object { [version]$_.Name } -Descending
    foreach ($verDir in $versionDirs) {
      foreach ($sdkArch in $archOrder) {
        $cand = Join-Path $verDir.FullName "$sdkArch\signtool.exe"
        if (Test-Path $cand) {
          return $cand
        }
      }
    }
    foreach ($sdkArch in $archOrder) {
      $cand = Join-Path $kitRoot "$sdkArch\signtool.exe"
      if (Test-Path $cand) {
        return $cand
      }
    }
  }

  throw "Authenticode signing requested but signtool.exe was not found. Set HI0_SIGNTOOL_BIN or add Windows SDK bin directory to PATH."
}

function Invoke-AuthenticodeSign {
  param(
    [Parameter(Mandatory = $true)]
    [string]$FilePath
  )

  if (-not (Test-AuthenticodeSigningConfigured)) {
    return
  }

  $pfxPath = $env:HI0_WIN_SIGN_PFX
  $certSha1 = $env:HI0_WIN_SIGN_CERT_SHA1
  if ($pfxPath -and -not (Test-Path $pfxPath)) {
    throw "Authenticode signing requested but HI0_WIN_SIGN_PFX file does not exist at $pfxPath"
  }

  $signtool = Resolve-SignToolPath
  $timestampUrl = if (-not [string]::IsNullOrWhiteSpace($env:HI0_WIN_SIGN_TIMESTAMP_URL)) {
    $env:HI0_WIN_SIGN_TIMESTAMP_URL.Trim()
  } else {
    'http://timestamp.digicert.com'
  }

  $signArgs = @('sign', '/fd', 'SHA256', '/tr', $timestampUrl, '/td', 'SHA256')
  if ($pfxPath) {
    $signArgs += @('/f', $pfxPath)
    if (-not [string]::IsNullOrEmpty($env:HI0_WIN_SIGN_PFX_PASSWORD)) {
      $signArgs += @('/p', $env:HI0_WIN_SIGN_PFX_PASSWORD)
    }
  } else {
    $signArgs += @('/sha1', $certSha1.Trim())
  }
  $signArgs += $FilePath

  $maxAttempts = 3
  for ($attempt = 1; $attempt -le $maxAttempts; $attempt++) {
    Write-Information "Authenticode signing $FilePath..."
    $global:LASTEXITCODE = 0
    $prevNativeErr = if ($PSVersionTable.PSVersion.Major -ge 7) { $PSNativeCommandUseErrorActionPreference } else { $false }
    try {
      if ($PSVersionTable.PSVersion.Major -ge 7) {
        $PSNativeCommandUseErrorActionPreference = $false
      }
      & $signtool @signArgs
      $signExit = $LASTEXITCODE
    } finally {
      if ($PSVersionTable.PSVersion.Major -ge 7) {
        $PSNativeCommandUseErrorActionPreference = $prevNativeErr
      }
    }
    if ($signExit -eq 0) {
      return
    }
    if ($attempt -lt $maxAttempts) {
      Write-Warning "signtool.exe exited with code $signExit for $FilePath (attempt $attempt/$maxAttempts); retrying..."
      Start-Sleep -Seconds 3
    } else {
      throw "signtool.exe failed for $FilePath with exit code $signExit"
    }
  }
}

if (-not [string]::IsNullOrWhiteSpace($SignFile)) {
  if (-not (Test-AuthenticodeSigningConfigured)) {
    throw "SignFile mode requires HI0_WIN_SIGN_PFX or HI0_WIN_SIGN_CERT_SHA1 to be configured."
  }
  Invoke-AuthenticodeSign -FilePath $SignFile
  exit 0
}

function Resolve-ExpectedNodeSha256 {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory = $true)]
    [string]$NodeVersion,
    [Parameter(Mandatory = $true)]
    [string]$Arch,
    [Parameter(Mandatory = $true)]
    [string]$ZipName,
    [Parameter(Mandatory = $true)]
    [string]$NodeUrl
  )

  if (-not [string]::IsNullOrWhiteSpace($env:HI0_NODE_SHA256)) {
    $override = $env:HI0_NODE_SHA256.Trim().ToLowerInvariant()
    if ($override -notmatch '^[0-9a-f]{64}$') {
      throw "Invalid HI0_NODE_SHA256 value '$($env:HI0_NODE_SHA256)': expected a 64-character hexadecimal SHA-256 digest"
    }
    return $override
  }

  if ($PinnedNodeSha256.ContainsKey($NodeVersion) -and $PinnedNodeSha256[$NodeVersion].ContainsKey($Arch)) {
    return $PinnedNodeSha256[$NodeVersion][$Arch]
  }

  $shasumsCandidates = @()
  if ($env:HI0_NODE_URL -and ($NodeUrl -match '^(https?://.+)/[^/]+$')) {
    $shasumsCandidates += "$($Matches[1])/SHASUMS256.txt"
  }
  $officialShasums = "https://nodejs.org/dist/v$NodeVersion/SHASUMS256.txt"
  if ($shasumsCandidates -notcontains $officialShasums) {
    $shasumsCandidates += $officialShasums
  }

  $lastError = $null
  foreach ($shasumsUrl in $shasumsCandidates) {
    try {
      Write-Information "Fetching Node.js SHA-256 checksums from $shasumsUrl..."
      $resp = Invoke-WebRequest -Uri $shasumsUrl -UseBasicParsing
      $content = if ($resp.Content -is [byte[]]) {
        [System.Text.Encoding]::UTF8.GetString($resp.Content)
      } else {
        [string]$resp.Content
      }
      $pattern = '^\s*([0-9a-fA-F]{64})\s+\*?' + [regex]::Escape($ZipName) + '\s*$'
      foreach ($line in ($content -split "`r?`n")) {
        if ($line -match $pattern) {
          return $Matches[1].ToLowerInvariant()
        }
      }
      $lastError = "No SHA-256 entry found for $ZipName in $shasumsUrl"
    } catch {
      $lastError = "Failed to fetch $shasumsUrl`: $($_.Exception.Message)"
    }
  }

  throw "Unable to determine expected SHA-256 for $ZipName. $lastError. Set HI0_NODE_SHA256 to provide an explicit digest."
}
$RootDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$PkgJson = Get-Content -Raw (Join-Path $RootDir 'package.json') | ConvertFrom-Json
$Version = if ($env:HI0_VERSION) { $env:HI0_VERSION } else { [string]$PkgJson.version }
$RustTarget = if ($Arch -eq 'arm64') { 'aarch64-pc-windows-msvc' } else { 'x86_64-pc-windows-msvc' }

$StageDir = Join-Path $RootDir "dist\Hi0-win-$Arch"
$RuntimeDir = Join-Path $StageDir 'runtime'

Write-Information "==> Building Hi0 for Windows ($Arch) v$Version"

# 0. Verify cross-manifest version parity before building
$VersionParityScript = Join-Path $RootDir 'scripts\check-version-parity.mjs'
Invoke-NativeCommand -FilePath 'node' -ArgumentList @($VersionParityScript, '--expected', $Version) -Description 'Cross-manifest version parity check'

# 1. Ensure workspace JS/TS packages & console frontend are built
Push-Location $RootDir
try {
  Invoke-NativeCommand -FilePath 'pnpm' -ArgumentList @('build') -Description 'pnpm build'
} finally {
  Pop-Location
}

# 2. Build Rust WebView2 native shell
$WinShellDir = Join-Path $RootDir 'apps\win-shell'
Push-Location $WinShellDir
try {
  Invoke-NativeCommand -FilePath 'cargo' -ArgumentList @('build', '--release', '--locked', '--target', $RustTarget) -Description "cargo build --release --locked --target $RustTarget"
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

# 4. Fetch, verify (SHA-256) & embed official standalone Windows Node.js binary
$CacheDir = if ($env:HI0_BUILD_CACHE_DIR) { $env:HI0_BUILD_CACHE_DIR } else { Join-Path $env:LOCALAPPDATA 'Hi0-build-cache' }
New-Item -ItemType Directory -Force -Path $CacheDir | Out-Null
$NodeFolder = "node-v$NodeVersion-win-$Arch"
$ZipName = "$NodeFolder.zip"
$NodeUrl = if ($env:HI0_NODE_URL) { $env:HI0_NODE_URL } else { "https://nodejs.org/dist/v$NodeVersion/$ZipName" }
$ExpectedNodeSha256 = Resolve-ExpectedNodeSha256 -NodeVersion $NodeVersion -Arch $Arch -ZipName $ZipName -NodeUrl $NodeUrl

$NodeCacheDir = Join-Path $CacheDir $NodeFolder
$CachedNodeExe = Join-Path $NodeCacheDir 'node.exe'
$DigestMarkerPath = Join-Path $NodeCacheDir '.sha256'
$CacheValid = $false
if ((Test-Path $CachedNodeExe) -and (Test-Path $DigestMarkerPath)) {
  $cachedDigestRaw = Get-Content -Raw -Path $DigestMarkerPath -ErrorAction SilentlyContinue
  $cachedDigest = if ($null -ne $cachedDigestRaw) { $cachedDigestRaw.Trim().ToLowerInvariant() } else { '' }
  if ($cachedDigest -eq $ExpectedNodeSha256) {
    $CacheValid = $true
  }
}

if (-not $CacheValid) {
  if (Test-Path $NodeCacheDir) {
    Write-Information "Cached Node.js at $NodeCacheDir is missing or has a mismatched SHA-256 marker; re-downloading..."
  }
  $RunId = [guid]::NewGuid().ToString('N')
  $ZipPath = Join-Path $CacheDir "$NodeFolder.$RunId.tmp.zip"
  $ExtractTempDir = Join-Path $CacheDir "$NodeFolder.tmp.$RunId"
  $BackupDir = Join-Path $CacheDir "$NodeFolder.old.$RunId"
  try {
    Write-Information "Fetching official standalone Node.js v$NodeVersion (win-$Arch)..."
    Invoke-WebRequest -Uri $NodeUrl -OutFile $ZipPath -UseBasicParsing
    $ActualNodeSha256 = (Get-FileHash -Path $ZipPath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($ActualNodeSha256 -ne $ExpectedNodeSha256) {
      throw "SHA-256 verification failed for $ZipName from $NodeUrl (expected $ExpectedNodeSha256, got $ActualNodeSha256)"
    }
    Write-Information "Verified Node.js SHA-256 ($ActualNodeSha256)"

    New-Item -ItemType Directory -Force -Path $ExtractTempDir | Out-Null
    Expand-Archive -Path $ZipPath -DestinationPath $ExtractTempDir -Force
    $ExtractedNodeDir = Join-Path $ExtractTempDir $NodeFolder
    if (-not (Test-Path (Join-Path $ExtractedNodeDir 'node.exe'))) {
      throw "Extracted Node.js archive did not contain expected binary at $ExtractedNodeDir\node.exe"
    }
    Set-Content -Path (Join-Path $ExtractedNodeDir '.sha256') -Value $ExpectedNodeSha256 -NoNewline -Encoding ASCII

    if (Test-Path $NodeCacheDir) {
      Move-Item -Path $NodeCacheDir -Destination $BackupDir -Force
    }
    Move-Item -Path $ExtractedNodeDir -Destination $NodeCacheDir -Force
  } finally {
    if (Test-Path $ZipPath) {
      Remove-Item -Force $ZipPath -ErrorAction SilentlyContinue
    }
    if (Test-Path $ExtractTempDir) {
      Remove-Item -Recurse -Force $ExtractTempDir -ErrorAction SilentlyContinue
    }
    if (Test-Path $BackupDir) {
      Remove-Item -Recurse -Force $BackupDir -ErrorAction SilentlyContinue
    }
  }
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
  Invoke-NativeCommand -FilePath 'pnpm' -ArgumentList @('--filter', '@hi0/wland-hub', '--prod', '--legacy', '--config.node-linker=hoisted', 'deploy', $HubDest) -Description 'pnpm deploy @hi0/wland-hub' | Out-Null
  $HubDistDest = Join-Path $HubDest 'dist'
  if (Test-Path $HubDistDest) {
    Remove-Item -Recurse -Force $HubDistDest
  }
  Copy-Item -Recurse -Force (Join-Path $RootDir 'packages\wland-hub\dist') $HubDistDest

  Invoke-NativeCommand -FilePath 'pnpm' -ArgumentList @('--filter', '@hi0/mcp-server', '--prod', '--legacy', '--config.node-linker=hoisted', 'deploy', $McpDest) -Description 'pnpm deploy @hi0/mcp-server' | Out-Null
  $McpDistDest = Join-Path $McpDest 'dist'
  if (Test-Path $McpDistDest) {
    Remove-Item -Recurse -Force $McpDistDest
  }
  Copy-Item -Recurse -Force (Join-Path $RootDir 'packages\mcp-server\dist') $McpDistDest
  # Strip pnpm package-manager metadata (.modules.yaml embeds builder machine's local storeDir path)
  # and TypeScript declaration/sourcemap dev artifacts not used at Node runtime
  Get-ChildItem -Path $RuntimeDir -Filter '.modules.yaml' -Recurse -Force -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
  $RuntimePackagesDir = Join-Path $RuntimeDir 'packages'
  if (Test-Path $RuntimePackagesDir) {
    Get-ChildItem -Path $RuntimePackagesDir -Include '*.d.ts', '*.d.mts', '*.d.cts', '*.js.map', '*.mjs.map', '*.cjs.map', '*.d.ts.map', '*.tsbuildinfo' -File -Recurse -Force -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
  }
} finally {
  Pop-Location
}

foreach ($nestedDist in @(
  (Join-Path $HubDest 'dist\dist'),
  (Join-Path $McpDest 'dist\dist')
)) {
  if (Test-Path $nestedDist) {
    throw "Unexpected nested dist directory detected in staged runtime: $nestedDist"
  }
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

  # Materialize ${ProgramFiles}\Hi0 placeholders to the concrete default Windows install path
  # (C:\Program Files\Hi0) with JSON-escaped backslashes so staged/portable manifests are valid.
  # Inno Setup rewrites this prefix to the actual {app} directory at install time.
  $Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  $DefaultInstallPrefixJson = 'C:\\Program Files\\Hi0'
  $PluginManifestsToMaterialize = @(
    (Join-Path $PluginsDest 'antigravity\mcp.json'),
    (Join-Path $PluginsDest 'codex\.mcp.json'),
    (Join-Path $PluginsDest 'claude-desktop\manifest.json')
  )
  foreach ($manifestPath in $PluginManifestsToMaterialize) {
    if (Test-Path $manifestPath) {
      $rawManifest = [System.IO.File]::ReadAllText($manifestPath, $Utf8NoBom)
      $materialized = $rawManifest.Replace('${ProgramFiles}\\Hi0', $DefaultInstallPrefixJson)
      [System.IO.File]::WriteAllText($manifestPath, $materialized, $Utf8NoBom)
    }
  }
}

# Embed offline WSL2 rootfs runtime image into runtime\images\ so first boot needs zero CDN download
$GuestArch = if ($Arch -eq 'arm64') { 'arm64' } else { 'amd64' }
$BundledImgSrcDir = if ($env:HI0_BUNDLED_RUNTIME_IMAGE_DIR) { $env:HI0_BUNDLED_RUNTIME_IMAGE_DIR } else { Join-Path $RootDir 'dist\release\runtime\v1' }
$BundledImgFile = $env:HI0_BUNDLED_RUNTIME_IMAGE_PATH
$BundledImgOutDir = Join-Path $RuntimeDir 'images'
$ResolvedWinArchive = $null
if ($BundledImgFile -and (Test-Path $BundledImgFile)) {
  $ResolvedWinArchive = $BundledImgFile
} elseif (Test-Path $BundledImgSrcDir) {
  foreach ($candName in @(
    "hi0-runtime-v1-$GuestArch.vhdx.zst",
    "hi0-runtime-v1-$GuestArch.vhdx.gz",
    "hi0-runtime-v1-$GuestArch.vhdx",
    "hi0-runtime-v1-$GuestArch-rootfs.tar.zst",
    "hi0-runtime-v1-$GuestArch-rootfs.tar.gz",
    "hi0-runtime-v1-$GuestArch-rootfs.tar"
  )) {
    $candPath = Join-Path $BundledImgSrcDir $candName
    if (Test-Path $candPath) {
      $ResolvedWinArchive = $candPath
      break
    }
  }
}
if ($ResolvedWinArchive) {
  New-Item -ItemType Directory -Force -Path $BundledImgOutDir | Out-Null
  $ArchiveLeaf = Split-Path -Leaf $ResolvedWinArchive
  Copy-Item -Force $ResolvedWinArchive (Join-Path $BundledImgOutDir $ArchiveLeaf)
  if (Test-Path "$ResolvedWinArchive.sha256") {
    Copy-Item -Force "$ResolvedWinArchive.sha256" (Join-Path $BundledImgOutDir "$ArchiveLeaf.sha256")
  }
  $ArchiveDir = Split-Path -Parent $ResolvedWinArchive
  $ManifestSrc = Join-Path $ArchiveDir 'manifest.json'
  if (Test-Path $ManifestSrc) {
    Copy-Item -Force $ManifestSrc (Join-Path $BundledImgOutDir 'manifest.json')
  }
  Write-Information "Bundled offline WSL2 runtime image into $BundledImgOutDir\$ArchiveLeaf"
} elseif ($env:HI0_REQUIRE_BUNDLED_IMAGE -eq '1') {
  throw "HI0_REQUIRE_BUNDLED_IMAGE=1 but no WSL2 rootfs archive was found in $BundledImgSrcDir. Export hi0-runtime-v1-$GuestArch-rootfs.tar.zst (or .tar.gz) first."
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
$RuntimeNode = Join-Path $RuntimeDir 'node.exe'
Invoke-NativeCommand -FilePath $RuntimeNode -ArgumentList @('-e', $PruneScript, $RuntimeDir) -Description 'Prune external pnpm links'

# Verify embedded node.exe, staged cli.js/hi0-cli.js/stdio.js syntax, and real ESM dependency loading
Invoke-NativeCommand -FilePath $RuntimeNode -ArgumentList @('--version') -Description 'Bundled node.exe --version'
$NodeRuntimeFlags = @()
if ($NodeVersion -match '^23\.') {
  $NodeRuntimeFlags += '--experimental-wasm-jspi'
}
Invoke-NativeCommand -FilePath $RuntimeNode -ArgumentList @('--check', (Join-Path $HubDest 'dist\cli.js')) -Description 'Syntax check wland-hub/dist/cli.js'
Invoke-NativeCommand -FilePath $RuntimeNode -ArgumentList @('--check', (Join-Path $HubDest 'dist\hi0-cli.js')) -Description 'Syntax check wland-hub/dist/hi0-cli.js'
Invoke-NativeCommand -FilePath $RuntimeNode -ArgumentList @('--check', (Join-Path $McpDest 'dist\stdio.js')) -Description 'Syntax check mcp-server/dist/stdio.js'
$EsmVerifyScript = "const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path'); const { pathToFileURL } = require('node:url'); (async () => { if (typeof WebAssembly.Suspending !== 'function') throw new Error('WebAssembly JSPI (WebAssembly.Suspending) is not enabled for libfx on Windows'); const [srv, , managed] = await Promise.all([import(pathToFileURL(process.argv[1]).href), import(pathToFileURL(process.argv[2]).href), import(pathToFileURL(process.argv[3]).href)]); const ok = await managed.smokeTestInteractiveHtmlApp('<!doctype html><html><body><canvas></canvas><script>1+1</script></body></html>'); if (!ok || !ok.ok) throw new Error('bundled smoke test failed'); const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hi0-bundle-boot-')); try { const hub = await srv.createHubServer({ port: 0, workspaceDir: path.join(tmpRoot, 'workspace'), baseDataDir: path.join(tmpRoot, 'data'), consoleDistDir: process.argv[4] }); try { const res = await fetch(hub.url + '/api/health'); if (!res.ok) throw new Error('bundled Hub health ' + res.status); } finally { await hub.close(); } } finally { fs.rmSync(tmpRoot, { recursive: true, force: true }); } console.log('Runtime ESM imports, JSPI, sandbox smoke & real Hub boot verified'); })().catch((e) => { console.error(e); process.exit(1); });"
Invoke-NativeCommand -FilePath $RuntimeNode -ArgumentList ($NodeRuntimeFlags + @('-e', $EsmVerifyScript, (Join-Path $HubDest 'dist\server.js'), (Join-Path $McpDest 'dist\index.js'), (Join-Path $HubDest 'node_modules\@hi0\managed-agent\dist\index.js'), (Join-Path $ConsoleParent 'dist'))) -Description 'Bundled runtime ESM dependency verification'
Write-Information "Bundled self-contained runtime (v$NodeVersion) into $StageDir"

# 6. Build Portable ZIP archive (prefer Windows built-in bsdtar for fast, junction-safe zipping)
$DistDir = Join-Path $RootDir 'dist'
$PortableZip = Join-Path $DistDir "Hi0-$Version-win-$Arch-portable.zip"
if (Test-Path $PortableZip) {
  Remove-Item -Force $PortableZip
}
$PortableMarker = Join-Path $StageDir 'hi0-portable.marker'
Set-Content -Path $PortableMarker -Value 'portable' -NoNewline -Encoding ASCII
try {
  $TarExe = Get-Command tar.exe -ErrorAction SilentlyContinue
  if ($TarExe -and $TarExe.Source) {
    Invoke-NativeCommand -FilePath $TarExe.Source -ArgumentList @('-a', '-c', '-f', $PortableZip, '-C', $StageDir, '.') -Description 'tar.exe portable ZIP creation'
  } else {
    Compress-Archive -Path (Join-Path $StageDir '*') -DestinationPath $PortableZip -CompressionLevel Optimal
  }
} finally {
  if (Test-Path $PortableMarker) {
    Remove-Item -Force $PortableMarker
  }
}
Write-Information "Built portable archive: $PortableZip"
$ProducedArtifacts = @($PortableZip)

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

  $IssFile = Join-Path $RootDir 'apps\win-installer\hi0-setup.iss'
  if (-not (Test-Path $IssFile)) {
    throw "Inno Setup script not found at $IssFile"
  }

  $SetupBaseName = "Hi0-$Version-win-$Arch-setup"
  $SetupOut = Join-Path $DistDir "$SetupBaseName.exe"
  if (Test-Path $SetupOut) {
    Remove-Item -Force $SetupOut
  }

  $isccArgs = @(
    "/DMyAppVersion=$Version",
    "/DMyAppFileVersion=$FileVersion",
    "/DMyAppArch=$Arch",
    "/DMySourceDir=$StageDir",
    "/DMyOutputDir=$DistDir",
    "/DMyOutputBaseFilename=$SetupBaseName"
  )
  if (Test-AuthenticodeSigningConfigured) {
    # Validate signtool availability upfront; invoke this script via -SignFile so ISCC.exe
    # never receives or logs PFX credentials in its Sign Tool command line.
    $null = Resolve-SignToolPath
    $PwshExe = (Get-Process -Id $PID).Path
    if (-not $PwshExe -or -not (Test-Path $PwshExe)) {
      $cmdPwsh = Get-Command pwsh -ErrorAction SilentlyContinue
      $PwshExe = if ($cmdPwsh -and $cmdPwsh.Source) { $cmdPwsh.Source } else { 'pwsh.exe' }
    }
    $pwshEscaped = $PwshExe.Replace('$', '$$')
    $scriptEscaped = $PSCommandPath.Replace('$', '$$')
    $signToolCmd = "`$q$pwshEscaped`$q -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `$q$scriptEscaped`$q -SignFile `$f"
    $isccArgs += "/Shi0sign=$signToolCmd"
    $isccArgs += '/DMySignTool=hi0sign'
  }
  $isccArgs += $IssFile

  Write-Information "Compiling Inno Setup 6 installer via $IsccExe..."
  Invoke-NativeCommand -FilePath $IsccExe -ArgumentList $isccArgs -Description 'Inno Setup compilation'
  if (-not (Test-Path $SetupOut)) {
    throw "Expected Inno Setup output not found at $SetupOut"
  }

  $setupMb = [math]::Round((Get-Item $SetupOut).Length / 1MB, 1)
  Write-Information "Built Inno Setup installer: $SetupOut (${setupMb} MB)"
  $ProducedArtifacts += $SetupOut
}

# 8. Generate SHA256SUMS.txt in lowercase two-space GNU format for produced artifacts
$ChecksumPath = Join-Path $DistDir 'SHA256SUMS.txt'
$ChecksumLines = foreach ($artifact in $ProducedArtifacts) {
  $hash = (Get-FileHash -Path $artifact -Algorithm SHA256).Hash.ToLowerInvariant()
  $fileName = [System.IO.Path]::GetFileName($artifact)
  "$hash  $fileName"
}
$ChecksumContent = ($ChecksumLines -join "`n") + "`n"
[System.IO.File]::WriteAllText($ChecksumPath, $ChecksumContent, (New-Object System.Text.UTF8Encoding($false)))
Write-Information "Wrote SHA-256 checksums: $ChecksumPath"
