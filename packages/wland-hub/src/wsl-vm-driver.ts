import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { createAbortError, isAbortError } from '@hi0/managed-agent';
import {
  decodeWslOutput,
  getDefaultGuestArch,
  killProcessTree,
  normalizeWindowsDrivePath,
  resolveWindowsSystem32Path,
} from './platform.js';
import {
  defaultExecWsl,
  detectWindowsWslRuntime,
  evaluateWslWorkspacePerformanceAdvisory,
  type WindowsWslRuntimePrecheck,
  type WslRuntimePrecheckFn,
  type WslWorkspacePerformanceAdvisory,
} from './wsl-runtime-probe.js';
import {
  createZstdDecompressorStream,
  detectArchiveCompression,
  streamCompressedArchiveToChildStdin,
} from './archive-stream.js';
import {
  BaseHttpGuestVmDriver,
  VmLifecycleError,
  type EngineDiagnostics,
  type GuestExecSpec,
  type GuestPythonSpawnOptions,
  type GuestRootSpawnOptions,
  type RuntimeImageImportTransaction,
  type RuntimeSnapshotRestoreTransaction,
  type VmDriverOptions,
  type VmSnapshotArtifactType,
  type VmSnapshotInfo,
  type VmStatus,
} from './vm-driver.js';
import {
  getRuntimeProxyConfig,
  redactProxyCredentials,
  resolveProxyUrlForTarget,
  type RuntimeProxyMode,
} from './proxy-fetch.js';
import {
  buildWslCgroupCapLockedUserExecArgs,
  DEFAULT_WSL_CGROUP_PATH,
} from './vm-exec-security.js';

export type WslExecFn = (
  args: string[],
  timeoutMs?: number,
  signal?: AbortSignal,
) => Promise<{ stdout: string; stderr: string }>;

export {
  defaultExecWsl,
  detectWindowsWslRuntime,
  evaluateWslWorkspacePerformanceAdvisory,
  type WindowsWslRuntimePrecheck,
  type WslWorkspacePerformanceAdvisory,
};

/**
 * Heavy package/build cache directories kept on native WSL2 ext4 inside the distro
 * VHDX so builds in `/workspace` (drvfs) avoid ~8.4x 9P I/O stalls.
 */
export const WSL_EXT4_CACHE_ENV: Readonly<Record<string, string>> = Object.freeze({
  NPM_CONFIG_CACHE: '/var/cache/hi0-ext4/npm',
  PNPM_STORE_DIR: '/var/cache/hi0-ext4/pnpm-store',
  UV_CACHE_DIR: '/var/cache/hi0-ext4/uv',
  PIP_CACHE_DIR: '/var/cache/hi0-ext4/pip',
  CARGO_HOME: '/var/cache/hi0-ext4/cargo',
  TMPDIR: '/var/cache/hi0-ext4/tmp',
  HI0_FAST_WORK_DIR: '/home/agent/work',
});

export function buildWslExt4CacheEnvEntries(): string[] {
  return Object.entries(WSL_EXT4_CACHE_ENV).map(([key, value]) => `${key}=${value}`);
}

export interface WslVmDriverOptions extends VmDriverOptions {
  /** WSL2 distro name (defaults to 'Hi0Computer'). */
  distroName?: string;
  /** Path to wsl.exe (defaults to 'wsl.exe'). */
  wslBin?: string;
  /** Directory storing the WSL2 ext4.vhdx disk image. */
  wslInstallDir?: string;
  /** Optional runner override for unit testing. */
  execWsl?: WslExecFn;
  /** Optional zero-popup Windows WSL runtime pre-check override for unit testing. */
  precheckWslRuntime?: WslRuntimePrecheckFn;
  /** Optional spawn override for launching the background guest entrypoint. */
  spawnWsl?: (command: string, args: string[], env: NodeJS.ProcessEnv) => ChildProcess;
}

export interface WslProjectMountSpec {
  winPath: string;
  mountName: string;
  readOnly: boolean;
}

function isVhdxGzipArchivePath(filePath: string): boolean {
  return /\.vhdx\.(?:gz|zst)(?:\.part)?$/i.test(filePath);
}

function isVhdxRawArchivePath(filePath: string): boolean {
  return /\.vhdx(?:\.part)?$/i.test(filePath);
}

export function buildWslElevationLauncherCommand(
  psExePath: string,
  encodedBootstrap: string,
): string {
  const psBin = escapePsSingleQuote(psExePath);
  return `try { $p = Start-Process -FilePath '${psBin}' -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-WindowStyle','Hidden','-EncodedCommand','${encodedBootstrap}' -WindowStyle Hidden -Verb RunAs -Wait -PassThru -ErrorAction Stop; exit $p.ExitCode } catch { [Console]::Error.WriteLine($_.Exception.Message); $nativeCode = $_.Exception.NativeErrorCode; if ($null -eq $nativeCode -and $null -ne $_.Exception.InnerException) { $nativeCode = $_.Exception.InnerException.NativeErrorCode }; if ($nativeCode -eq 1223) { exit 1223 }; exit 1 }`;
}

export function classifyWslElevationLaunchFailure(launchOutcome: {
  exitCode: number;
  stdout: string;
  stderr: string;
}): { ok: false; needsReboot: false; output: string } {
  const rawLaunchErr = launchOutcome.stderr || launchOutcome.stdout;
  if (
    launchOutcome.exitCode === 1223 ||
    /canceled by the user|cancelled by the user|被用户取消|1223/i.test(rawLaunchErr)
  ) {
    return {
      ok: false,
      needsReboot: false,
      output: '已取消管理员授权，请在弹出的系统授权框中点击「是」以完成配置。',
    };
  }
  return {
    ok: false,
    needsReboot: false,
    output: '未能获取管理员授权，请重新运行 Hi0 安装程序完成一键配置。',
  };
}
function parseWslDistroList(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.replace(/^\*\s*/, '').trim())
    .filter((line) => line.length > 0);
}

/** Minimum WSL2 release that supports `wsl.exe --import-in-place` for VHDX images. */
const MIN_WSL_VHDX_VERSION: readonly [number, number, number] = [0, 67, 6];

const WSL_VERSION_LABEL_RE = /(?:^|[^A-Za-z0-9_])WSL(?![A-Za-z0-9_])/i;
const WSL_COLON_VERSION_RE = /[:：]\s*v?(\d+)\.(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:\b|$)/i;
const WSL_STRICT_LINE_VERSION_RE = /[:：]\s*v?(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?\s*$/i;
const NON_WSL_VERSION_COMPONENT_RE = /\b(?:WSLg|Kernel|MSRDC|Direct3D|DXCore|Windows)\b/i;
const WSL_VERSION_ERROR_LINE_RE =
  /\b(?:error|invalid|unknown|usage|failed|unrecognized|not recognized)\b|0x[0-9a-f]+/i;

interface WslVersionTuple {
  major: number;
  minor: number;
  patch: number;
}

function parseWslVersionOutput(raw: string): WslVersionTuple | null {
  const lines = raw
    .replace(/[\uFEFF\0]/g, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (lines.length === 0) return null;

  // Pass 1: match any line carrying the standalone "WSL" token (not "WSLg") across Windows locales
  // (e.g. "WSL version: 2.3.26.0", "WSL 版本： 0.67.6.0", "WSL-Version: 0.67.6.0", "Version WSL : 2.1.5.0").
  for (const line of lines) {
    if (!WSL_VERSION_LABEL_RE.test(line)) continue;
    const match = line.match(WSL_COLON_VERSION_RE);
    if (!match) continue;
    const major = Number(match[1]);
    const minor = Number(match[2]);
    const patch = match[3] !== undefined ? Number(match[3]) : 0;
    if (Number.isInteger(major) && Number.isInteger(minor) && Number.isInteger(patch)) {
      return { major, minor, patch };
    }
  }

  // Pass 2: fallback for any hypothetical locale that translates "WSL" on the first line,
  // while rejecting other component lines (Windows/Kernel/WSLg/etc.) and error messages.
  const firstLine = lines[0]!;
  if (
    !NON_WSL_VERSION_COMPONENT_RE.test(firstLine) &&
    !WSL_VERSION_ERROR_LINE_RE.test(firstLine)
  ) {
    const match = firstLine.match(WSL_STRICT_LINE_VERSION_RE);
    if (match) {
      const major = Number(match[1]);
      const minor = Number(match[2]);
      const patch = Number(match[3]);
      if (Number.isInteger(major) && Number.isInteger(minor) && Number.isInteger(patch)) {
        return { major, minor, patch };
      }
    }
  }

  return null;
}

function isWslVersionAtLeast(
  version: WslVersionTuple,
  min: readonly [number, number, number],
): boolean {
  if (version.major !== min[0]) return version.major > min[0];
  if (version.minor !== min[1]) return version.minor > min[1];
  return version.patch >= min[2];
}

/**
 * Windows native WSL2 dedicated-distro VM driver (`wsl --import Hi0Computer ... --version 2`).
 *
 * Security model:
 * - Image ships `/etc/wsl.conf` with `[automount] enabled = false` and `[interop] enabled = false`,
 *   preventing access to unmounted host drives (`/mnt/c`) and blocking `cmd.exe`/`powershell.exe` escape.
 * - Entrypoint mounts ONLY the authorized Space directory (`/workspace`) and user-approved linked folders
 *   (`/projects/<name>`) via `mount -t drvfs`.
 * - `/opt/hi0-apps` and `/var/lib/hi0-browser-profile` remain on fast native WSL2 ext4 inside the distro VHDX.
 * - Egress firewall applies per-UID (`guiuser`) rules so other user WSL distros remain unaffected.
 */
/** Official Microsoft-signed WSL 2.7.14 x64 MSI (full modern WSL2 + kernel + WSLg + WslService). */
export const WSL2_MODERN_MSI_MIRROR_URL =
  'https://dl.hi0.dev/runtime/v1/wsl-2.7.14.0-x64.msi';
export const WSL2_MODERN_MSI_GITHUB_URL =
  'https://github.com/microsoft/WSL/releases/download/2.7.14/wsl.2.7.14.0.x64.msi';
export const WSL2_MODERN_MSI_SHA256 =
  'db084e536279a59e90a26ec598d8aa8a4dff8309f41d078fd06242953ac1ebcd';
export const WSL2_MODERN_MSI_SIZE_BYTES = 258_990_080;

/** Legacy Windows 10 (< build 19041) kernel-only update fallback (verified by pinned SHA-256 + Microsoft Authenticode). */
export const WSL2_KERNEL_UPDATE_MSI_URL =
  'https://wslstorestorage.blob.core.windows.net/wslblob/wsl_update_x64.msi';
export const WSL2_KERNEL_UPDATE_MSI_ALLOWED_SHA256: readonly string[] = [
  '4d09c776c8d45f70a202281d18e19be1118f53159b0c217a5274a31ce18525fe',
  'd0c19bcd99dca9d980ed7b3a55bec7098468ee2fab1d8a163cf4cbb5374f7f47',
];

export interface WslInstallScriptResult {
  ok: boolean;
  needsReboot: boolean;
  method?: string;
  exitCode?: number;
  output?: string;
}

function escapePsSingleQuote(value: string): string {
  return value.replace(/'/g, "''");
}

/**
 * Build a self-contained elevated PowerShell script for enabling/updating WSL2 globally
 * with ZERO interactive `wsl.exe` console popups:
 * 1. Always enables built-in Windows WSL + VirtualMachinePlatform offline via `dism.exe`
 *    (0 network required; exit code 3010 = success + reboot required).
 * 2. Downloads & SHA-256-verifies the official Microsoft-signed WSL 2.7.14 x64 MSI
 *    (primary mirror on `dl.hi0.dev` CDN for fast global + Mainland China downloads;
 *    automatic fallback to official Microsoft GitHub Releases), and installs it 100%
 *    silently via `msiexec.exe /i ... /qn /norestart` (works even BEFORE reboot on
 *    Windows 10 21H2+ and Windows 11 22H2–25H2!).
 * 3. Falls back to `wsl.exe --update --web-download` (only when `WslService` is already
 *    registered) and legacy `wsl_update_x64.msi` (older Windows 10 builds).
 * 4. Writes a UTF-8 JSON report to `resultPath` so the caller never sees opaque Start-Process errors.
 */
export interface WslInstallProxyConfig {
  mode: RuntimeProxyMode;
  proxyByUrl?: Record<string, string | null>;
  defaultProxyUrl?: string | null;
}

export function buildWslInstallPowerShellScript(options: {
  resultPath: string;
  msiTempPath: string;
  needsKernelUpdate?: boolean;
  preDownloadedMsiPath?: string;
  modernMsiUrls?: string[];
  modernMsiSha256?: string;
  kernelMsiUrl?: string;
  kernelMsiAllowedSha256?: readonly string[];
  proxyConfig?: WslInstallProxyConfig;
}): string {
  const resultPs = escapePsSingleQuote(options.resultPath);
  const msiPs = escapePsSingleQuote(options.msiTempPath);
  const preDownloadedPs = escapePsSingleQuote(options.preDownloadedMsiPath ?? '');
  const modernUrls = options.modernMsiUrls ?? [
    WSL2_MODERN_MSI_MIRROR_URL,
    WSL2_MODERN_MSI_GITHUB_URL,
  ];
  const modernUrlsPs = modernUrls.map((u) => `'${escapePsSingleQuote(u)}'`).join(', ');
  const modernShaPs = escapePsSingleQuote(options.modernMsiSha256 ?? WSL2_MODERN_MSI_SHA256);
  const msiUrlPs = escapePsSingleQuote(options.kernelMsiUrl ?? WSL2_KERNEL_UPDATE_MSI_URL);
  const allowedLegacyShas =
    options.kernelMsiAllowedSha256 && options.kernelMsiAllowedSha256.length > 0
      ? options.kernelMsiAllowedSha256
      : WSL2_KERNEL_UPDATE_MSI_ALLOWED_SHA256;
  const legacyShasPs = allowedLegacyShas
    .map((h) => `'${escapePsSingleQuote(h.trim().toLowerCase())}'`)
    .join(', ');
  const kernelOnly = options.needsKernelUpdate ? '$true' : '$false';
  const proxyMode: RuntimeProxyMode =
    options.proxyConfig?.mode === 'custom' ||
    options.proxyConfig?.mode === 'off' ||
    options.proxyConfig?.mode === 'system'
      ? options.proxyConfig.mode
      : 'system';
  const defaultProxyPs =
    proxyMode === 'off'
      ? ''
      : escapePsSingleQuote((options.proxyConfig?.defaultProxyUrl ?? '').trim());
  const proxyMapEntries: string[] = [];
  if (proxyMode !== 'off' && options.proxyConfig?.proxyByUrl) {
    for (const [targetUrl, resolvedProxy] of Object.entries(options.proxyConfig.proxyByUrl)) {
      if (typeof resolvedProxy === 'string' && resolvedProxy.trim()) {
        proxyMapEntries.push(
          `'${escapePsSingleQuote(targetUrl)}' = '${escapePsSingleQuote(resolvedProxy.trim())}'`,
        );
      }
    }
  }
  const proxyMapPs = proxyMapEntries.length > 0 ? `@{ ${proxyMapEntries.join('; ')} }` : '@{}';

  return [
    '$ErrorActionPreference = "Continue"',
    '$ProgressPreference = "SilentlyContinue"',
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    '$env:WSL_UTF8 = "1"',
    'try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch {}',
    `$resultPath = '${resultPs}'`,
    `$msiPath = '${msiPs}'`,
    `$preDownloadedMsi = '${preDownloadedPs}'`,
    `$modernMsiUrls = @(${modernUrlsPs})`,
    `$modernMsiSha256 = '${modernShaPs}'`,
    `$legacyMsiUrl = '${msiUrlPs}'`,
    `$legacyMsiAllowedSha256 = @(${legacyShasPs})`,
    `$kernelOnly = ${kernelOnly}`,
    `$proxyMode = '${proxyMode}'`,
    `$defaultProxyUrl = '${defaultProxyPs}'`,
    `$proxyByUrl = ${proxyMapPs}`,
    '$logLines = New-Object System.Collections.Generic.List[string]',
    '$needsReboot = $false',
    '$dismOk = $false',
    '$kernelOk = $false',
    '$preMsiVerified = $false',
    '$msiRetryDelays = @(5, 10, 20, 30)',
    '$method = ""',
    '$finalCode = 0',
    '',
    'function Test-MicrosoftAuthenticode([string]$filePath) {',
    '  try {',
    '    $sig = Get-AuthenticodeSignature -FilePath $filePath',
    '    if ($null -eq $sig -or $sig.Status -ne "Valid" -or $null -eq $sig.SignerCertificate) {',
    '      Add-Log ("Authenticode status invalid: " + ($sig.Status))',
    '      return $false',
    '    }',
    '    $subj = [string]$sig.SignerCertificate.Subject',
    '    if ($subj -notmatch "CN=Microsoft Corporation" -or $subj -notmatch "O=Microsoft Corporation") {',
    '      Add-Log ("Unexpected Authenticode publisher: " + $subj)',
    '      return $false',
    '    }',
    '    return $true',
    '  } catch {',
    '    Add-Log ("Authenticode check failed: " + $_.Exception.Message)',
    '    return $false',
    '  }',
    '}',
    '',
    'function Add-Log([string]$line) {',
    '  if (-not [string]::IsNullOrWhiteSpace($line)) {',
    '    $clean = ($line -replace "\\0", "").Trim()',
    '    $clean = [regex]::Replace($clean, \'([a-z][a-z0-9+.-]*://)([^\\s/@?#]+)@\', \'$1***@\', [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)',
    '    if ($clean.Length -gt 0) {',
    '      $logLines.Add($clean)',
    '      Write-Host $clean',
    '    }',
    '  }',
    '}',
    '',
    'function Invoke-Step([string]$label, [string]$exe, [string[]]$stepArgs) {',
    '  Add-Log ("==> " + $label)',
    '  $global:LASTEXITCODE = 0',
    '  try {',
    '    $raw = (& $exe @stepArgs 2>&1 | Out-String)',
    '    $code = if ($null -ne $LASTEXITCODE) { [int]$LASTEXITCODE } else { 0 }',
    '    Add-Log $raw',
    '    return @{ code = $code; text = ($raw -replace "\\0", "").Trim() }',
    '  } catch {',
    '    $errText = $_.Exception.Message',
    '    Add-Log $errText',
    '    return @{ code = 1; text = $errText }',
    '  }',
    '}',
    '',
    'function Test-RebootText([string]$text) {',
    '  return ($text -match "restart|reboot|重新启动|重启|3010")',
    '}',
    '',
    'function Test-ModernWslInstalled {',
    '  $svcBin = Join-Path $env:ProgramFiles "WSL\\wslservice.exe"',
    '  if (Test-Path $svcBin) { return $true }',
    '  return (Test-Path "HKLM:\\SYSTEM\\CurrentControlSet\\Services\\WslService")',
    '}',
    '',
    'function Resolve-ModernWslExe {',
    '  $modernExe = Join-Path $env:ProgramFiles "WSL\\wsl.exe"',
    '  if (Test-Path $modernExe) { return $modernExe }',
    '  return "wsl.exe"',
    '}',
    '',
    '$system32 = Join-Path $env:SystemRoot "System32"',
    '$dismBin = Join-Path $system32 "dism.exe"',
    '',
    'function Resolve-DownloadProxy([string]$url) {',
    '  if ($proxyMode -eq "off") { return "" }',
    '  if ($proxyByUrl.ContainsKey($url)) { return [string]$proxyByUrl[$url] }',
    '  return $defaultProxyUrl',
    '}',
    '',
    'function Download-FileFast([string]$url, [string]$dest) {',
    '  $resolvedProxy = Resolve-DownloadProxy $url',
    '  $curlBin = Join-Path $system32 "curl.exe"',
    '  if (Test-Path -LiteralPath $curlBin) {',
    '    $curlArgs = New-Object System.Collections.Generic.List[string]',
    '    $curlArgs.AddRange([string[]]@("-fsSL", "-C", "-", "--retry", "3", "--connect-timeout", "20", "--speed-limit", "10240", "--speed-time", "30"))',
    '    if ($proxyMode -eq "off") {',
    '      $curlArgs.Add("--noproxy")',
    '      $curlArgs.Add("*")',
    '    } elseif (-not [string]::IsNullOrWhiteSpace($resolvedProxy)) {',
    '      $curlArgs.Add("--proxy")',
    '      $curlArgs.Add($resolvedProxy)',
    '    }',
    '    $curlArgs.Add("-o")',
    '    $curlArgs.Add($dest)',
    '    $curlArgs.Add($url)',
    '    $c = Invoke-Step ("curl.exe " + $url) $curlBin ($curlArgs.ToArray())',
    '    if ($c.code -eq 0 -and (Test-Path $dest)) { return $true }',
    '  }',
    '  try {',
    '    if (Test-Path $dest) { Remove-Item -Force $dest -ErrorAction SilentlyContinue }',
    '    if ($proxyMode -eq "off") {',
    '      $prevWebProxy = [System.Net.WebRequest]::DefaultWebProxy',
    '      try {',
    '        [System.Net.WebRequest]::DefaultWebProxy = $null',
    '        Invoke-WebRequest -Uri $url -OutFile $dest -UseBasicParsing',
    '      } finally {',
    '        [System.Net.WebRequest]::DefaultWebProxy = $prevWebProxy',
    '      }',
    '    } elseif (-not [string]::IsNullOrWhiteSpace($resolvedProxy)) {',
    '      $proxyUriObj = [System.Uri]$resolvedProxy',
    '      $proxyBase = $proxyUriObj.Scheme + "://" + $proxyUriObj.Authority',
    '      if (-not [string]::IsNullOrEmpty($proxyUriObj.UserInfo)) {',
    '        $userInfoParts = $proxyUriObj.UserInfo.Split([char[]]@(\':\'), 2)',
    '        $proxyUser = [System.Uri]::UnescapeDataString($userInfoParts[0])',
    '        $proxyPass = if ($userInfoParts.Length -gt 1) { [System.Uri]::UnescapeDataString($userInfoParts[1]) } else { "" }',
    '        $secPass = ConvertTo-SecureString $proxyPass -AsPlainText -Force',
    '        $proxyCred = New-Object System.Management.Automation.PSCredential($proxyUser, $secPass)',
    '        Invoke-WebRequest -Uri $url -OutFile $dest -UseBasicParsing -Proxy $proxyBase -ProxyCredential $proxyCred',
    '      } else {',
    '        Invoke-WebRequest -Uri $url -OutFile $dest -UseBasicParsing -Proxy $proxyBase',
    '      }',
    '    } else {',
    '      Invoke-WebRequest -Uri $url -OutFile $dest -UseBasicParsing',
    '    }',
    '    return (Test-Path $dest)',
    '  } catch {',
    '    Add-Log ("Invoke-WebRequest failed: " + $_.Exception.Message)',
    '    return $false',
    '  }',
    '}',
    '',
    'try {',
    '  if (-not $kernelOnly) {',
    '    $pre = Invoke-Step "DISM check features" $dismBin @("/online", "/english", "/get-features", "/format:table")',
    '    $wslReady = $false',
    '    $vmpReady = $false',
    '    if ($pre.code -eq 0 -and $pre.text) {',
    '      foreach ($line in ($pre.text -split "`r?`n")) {',
    '        if ($line -match "^\\s*(Microsoft-Windows-Subsystem-Linux|VirtualMachinePlatform)\\s*\\|\\s*(.+)$") {',
    '          $fname = $Matches[1].Trim()',
    '          $fstate = $Matches[2].Trim()',
    '          if ($fstate -match "^(Enabled|Enable Pending)$") {',
    '            if ($fname -eq "Microsoft-Windows-Subsystem-Linux") { $wslReady = $true }',
    '            if ($fname -eq "VirtualMachinePlatform") { $vmpReady = $true }',
    '            if ($fstate -eq "Enable Pending") { $needsReboot = $true }',
    '          }',
    '        }',
    '      }',
    '    }',
    '    $wslOk = $wslReady',
    '    if (-not $wslOk) {',
    '      $r1 = Invoke-Step "DISM enable Microsoft-Windows-Subsystem-Linux" $dismBin @("/online", "/enable-feature", "/featurename:Microsoft-Windows-Subsystem-Linux", "/all", "/norestart")',
    '      if ($r1.code -eq 0 -or $r1.code -eq 3010) { $wslOk = $true }',
    '      if ($r1.code -eq 3010 -or (Test-RebootText $r1.text)) { $needsReboot = $true }',
    '    }',
    '    $vmpOk = $vmpReady',
    '    if (-not $vmpOk) {',
    '      $r2 = Invoke-Step "DISM enable VirtualMachinePlatform" $dismBin @("/online", "/enable-feature", "/featurename:VirtualMachinePlatform", "/all", "/norestart")',
    '      if ($r2.code -eq 0 -or $r2.code -eq 3010) { $vmpOk = $true }',
    '      if ($r2.code -eq 3010 -or (Test-RebootText $r2.text)) { $needsReboot = $true }',
    '    }',
    '    if ($wslOk -and $vmpOk) { $dismOk = $true }',
    '  } else {',
    '    $dismOk = $true',
    '  }',
    '',
    '  if (Test-ModernWslInstalled -and -not $kernelOnly) {',
    '    Add-Log "==> Modern WslService already installed"',
    '    $kernelOk = $true',
    '    $method = "existing-wsl-service"',
    '  }',
    '',
    '  if (-not $kernelOk -and $preDownloadedMsi.Length -gt 0 -and (Test-Path -LiteralPath $preDownloadedMsi)) {',
    '    try {',
    '      Add-Log ("==> Staging and verifying pre-downloaded WSL 2 MSI: " + $preDownloadedMsi)',
    '      Copy-Item -LiteralPath $preDownloadedMsi -Destination $msiPath -Force -ErrorAction Stop',
    '      $actualHash = (Get-FileHash -LiteralPath $msiPath -Algorithm SHA256).Hash.ToLowerInvariant()',
    '      if ($actualHash -ne $modernMsiSha256.ToLowerInvariant()) {',
    '        Add-Log ("Pre-downloaded MSI SHA-256 mismatch: " + $actualHash)',
    '      } else {',
    '        $preMsiVerified = $true',
    '        $msiExecBin = Join-Path $env:SystemRoot "System32\\msiexec.exe"',
    '        $mCode = 1',
    '        for ($msiAttempt = 0; $msiAttempt -le $msiRetryDelays.Length; $msiAttempt++) {',
    '          $mp = Start-Process -FilePath $msiExecBin -ArgumentList (\'/i "\' + $msiPath + \'" /qn /norestart\') -Wait -PassThru -WindowStyle Hidden',
    '          $mCode = if ($null -ne $mp.ExitCode) { [int]$mp.ExitCode } else { 1 }',
    '          Add-Log ("pre-downloaded WSL msiexec exit code: " + $mCode + " (attempt " + ($msiAttempt + 1) + ")")',
    '          if ($mCode -ne 1618 -or $msiAttempt -eq $msiRetryDelays.Length) { break }',
    '          $waitSec = $msiRetryDelays[$msiAttempt]',
    '          Add-Log ("Windows Installer busy (1618); retrying pre-downloaded WSL MSI in " + $waitSec + "s")',
    '          Start-Sleep -Seconds $waitSec',
    '        }',
    '        if ($mCode -eq 0 -or $mCode -eq 3010 -or $mCode -eq 1638) {',
    '          $kernelOk = $true',
    '          $method = "pre-downloaded-wsl-msi"',
    '          if ($mCode -eq 3010) { $needsReboot = $true }',
    '        } else {',
    '          $finalCode = $mCode',
    '        }',
    '      }',
    '    } catch {',
    '      Add-Log ("Pre-downloaded WSL MSI install failed: " + $_.Exception.Message)',
    '      $finalCode = 1',
    '    } finally {',
    '      if (Test-Path -LiteralPath $msiPath) { Remove-Item -LiteralPath $msiPath -Force -ErrorAction SilentlyContinue }',
    '    }',
    '  }',
    '',
    '  if (-not $kernelOk) {',
    '    foreach ($url in $modernMsiUrls) {',
    '      if ($preMsiVerified) {',
    '        Add-Log "==> Skipping modern MSI re-download: pre-downloaded MSI already passed SHA-256 verification"',
    '        break',
    '      }',
    '      Add-Log ("==> Downloading official Microsoft WSL 2 MSI: " + $url)',
    '      if (Download-FileFast $url $msiPath) {',
    '        try {',
    '          $actualHash = (Get-FileHash -LiteralPath $msiPath -Algorithm SHA256).Hash.ToLowerInvariant()',
    '          if ($actualHash -ne $modernMsiSha256.ToLowerInvariant()) {',
    '            Add-Log ("SHA-256 mismatch for " + $url + ": " + $actualHash)',
    '            Remove-Item -LiteralPath $msiPath -Force -ErrorAction SilentlyContinue',
    '            continue',
    '          }',
    '          $msiExecBin = Join-Path $env:SystemRoot "System32\\msiexec.exe"',
    '          $mCode = 1',
    '          for ($msiAttempt = 0; $msiAttempt -le $msiRetryDelays.Length; $msiAttempt++) {',
    '            $mp = Start-Process -FilePath $msiExecBin -ArgumentList (\'/i "\' + $msiPath + \'" /qn /norestart\') -Wait -PassThru -WindowStyle Hidden',
    '            $mCode = if ($null -ne $mp.ExitCode) { [int]$mp.ExitCode } else { 1 }',
    '            Add-Log ("modern WSL msiexec exit code: " + $mCode + " (attempt " + ($msiAttempt + 1) + ")")',
    '            if ($mCode -ne 1618 -or $msiAttempt -eq $msiRetryDelays.Length) { break }',
    '            $waitSec = $msiRetryDelays[$msiAttempt]',
    '            Add-Log ("Windows Installer busy (1618); retrying modern WSL MSI in " + $waitSec + "s")',
    '            Start-Sleep -Seconds $waitSec',
    '          }',
    '          if ($mCode -eq 0 -or $mCode -eq 3010 -or $mCode -eq 1638) {',
    '            $kernelOk = $true',
    '            $method = "microsoft-modern-wsl-msi"',
    '            if ($mCode -eq 3010) { $needsReboot = $true }',
    '            break',
    '          } else {',
    '            $finalCode = $mCode',
    '            break',
    '          }',
    '        } catch {',
    '          Add-Log ("Modern WSL MSI install failed: " + $_.Exception.Message)',
    '          $finalCode = 1',
    '        } finally {',
    '          if (Test-Path $msiPath) { Remove-Item -Force $msiPath -ErrorAction SilentlyContinue }',
    '        }',
    '      }',
    '    }',
    '  }',
    '',
    '  if (-not $kernelOk -and (Test-ModernWslInstalled)) {',
    '    $wslExe = Resolve-ModernWslExe',
    '    $w2 = Invoke-Step ($wslExe + " --update --web-download") $wslExe @("--update", "--web-download")',
    '    if ($w2.code -eq 0 -or $w2.code -eq 3010 -or (Test-RebootText $w2.text)) {',
    '      $kernelOk = $true',
    '      $method = "wsl-web-download"',
    '      if ($w2.code -eq 3010 -or (Test-RebootText $w2.text)) { $needsReboot = $true }',
    '    }',
    '  }',
    '',
    '  $osBuild = 0',
    '  try {',
    '    $osBuild = [int][System.Environment]::OSVersion.Version.Build',
    '  } catch {',
    '    $osBuild = 0',
    '  }',
    '  if (-not $kernelOk -and $osBuild -gt 0 -and $osBuild -lt 22000) {',
    '    Add-Log ("==> Fallback: downloading legacy Microsoft Azure CDN WSL2 kernel update: " + $legacyMsiUrl)',
    '    try {',
    '      if (Download-FileFast $legacyMsiUrl $msiPath) {',
    '        $actualHash = (Get-FileHash -Path $msiPath -Algorithm SHA256).Hash.ToLowerInvariant()',
    '        if ($legacyMsiAllowedSha256 -notcontains $actualHash) {',
    '          Add-Log ("Legacy MSI SHA-256 verification failed: " + $actualHash)',
    '          $finalCode = 1',
    '        } elseif (-not (Test-MicrosoftAuthenticode $msiPath)) {',
    '          Add-Log "Legacy MSI Microsoft Authenticode verification failed"',
    '          $finalCode = 1',
    '        } else {',
    '          $msiExecBin = Join-Path $env:SystemRoot "System32\\msiexec.exe"',
    '          $mCode = 1',
    '          for ($msiAttempt = 0; $msiAttempt -le $msiRetryDelays.Length; $msiAttempt++) {',
    '            $mp = Start-Process -FilePath $msiExecBin -ArgumentList (\'/i "\' + $msiPath + \'" /qn /norestart\') -Wait -PassThru -WindowStyle Hidden',
    '            $mCode = if ($null -ne $mp.ExitCode) { [int]$mp.ExitCode } else { 1 }',
    '            Add-Log ("legacy msiexec exit code: " + $mCode + " (attempt " + ($msiAttempt + 1) + ")")',
    '            if ($mCode -ne 1618 -or $msiAttempt -eq $msiRetryDelays.Length) { break }',
    '            $waitSec = $msiRetryDelays[$msiAttempt]',
    '            Add-Log ("Windows Installer busy (1618); retrying legacy WSL MSI in " + $waitSec + "s")',
    '            Start-Sleep -Seconds $waitSec',
    '          }',
    '          if ($mCode -eq 0 -or $mCode -eq 3010 -or $mCode -eq 1638) {',
    '            $kernelOk = $true',
    '            $method = "microsoft-cdn-msi"',
    '            if ($mCode -eq 3010) { $needsReboot = $true }',
    '          } else {',
    '            $finalCode = $mCode',
    '          }',
    '        }',
    '      }',
    '    } catch {',
    '      Add-Log ("Legacy MSI fallback failed: " + $_.Exception.Message)',
    '      $finalCode = 1',
    '    } finally {',
    '      if (Test-Path $msiPath) { Remove-Item -Force $msiPath -ErrorAction SilentlyContinue }',
    '    }',
    '  } elseif (-not $kernelOk) {',
    '    Add-Log ("Skipping legacy Windows 10 WSL2 kernel fallback on OS build " + $osBuild)',
    '  }',
    '',
    '  if ($kernelOk -and -not $needsReboot -and (Test-ModernWslInstalled)) {',
    '    $wslExe = Resolve-ModernWslExe',
    '    $sv = Invoke-Step ($wslExe + " --set-default-version 2") $wslExe @("--set-default-version", "2")',
    '    if (Test-RebootText $sv.text) { $needsReboot = $true }',
    '  }',
    '',
    '  $ok = ($dismOk -and $kernelOk)',
    '  if ($ok) { $finalCode = 0 } elseif ($finalCode -eq 0) { $finalCode = 1 }',
    '  $summary = ($logLines -join "`n")',
    '  if ($summary.Length -gt 4000) { $summary = $summary.Substring($summary.Length - 4000) }',
    '  $payload = @{',
    '    ok = $ok',
    '    needsReboot = $needsReboot',
    '    method = $method',
    '    exitCode = $finalCode',
    '    output = $summary',
    '  } | ConvertTo-Json -Depth 3',
    '  [System.IO.File]::WriteAllText($resultPath, $payload, [System.Text.UTF8Encoding]::new($false))',
    '  exit $finalCode',
    '} catch {',
    '  Add-Log $_.Exception.Message',
    '  $payload = @{',
    '    ok = $false',
    '    needsReboot = $needsReboot',
    '    method = $method',
    '    exitCode = 1',
    '    output = ($logLines -join "`n")',
    '  } | ConvertTo-Json -Depth 3',
    '  [System.IO.File]::WriteAllText($resultPath, $payload, [System.Text.UTF8Encoding]::new($false))',
    '  exit 1',
    '}',
  ].join('\r\n');
}

export function parseWslInstallScriptResult(rawJson: string): WslInstallScriptResult | null {
  try {
    const cleaned = rawJson.replace(/^\uFEFF/, '').trim();
    if (!cleaned) return null;
    const parsed = JSON.parse(cleaned) as Partial<WslInstallScriptResult>;
    return {
      ok: Boolean(parsed.ok),
      needsReboot: Boolean(parsed.needsReboot),
      method: typeof parsed.method === 'string' ? parsed.method : undefined,
      exitCode: typeof parsed.exitCode === 'number' ? parsed.exitCode : undefined,
      output: typeof parsed.output === 'string' ? redactProxyCredentials(parsed.output) : undefined,
    };
  } catch {
    return null;
  }
}

export function evaluateWslInstallOutcome(
  report: WslInstallScriptResult,
  postDiag: EngineDiagnostics,
): { ok: boolean; needsReboot: boolean; output: string } {
  if (postDiag.available) {
    return {
      ok: true,
      needsReboot: false,
      output: 'Windows 隔离沙盒已就绪。',
    };
  }

  const combinedText = [postDiag.message, report.output].filter(Boolean).join('\n');

  if (
    /0x80370102|HCS_E_HYPERV_NOT_INSTALLED|virtualization.*bios|BIOS.*虚拟化|BIOS/i.test(
      combinedText,
    )
  ) {
    return {
      ok: false,
      needsReboot: false,
      output: '当前电脑尚未开启硬件虚拟化，请在 BIOS 中启用虚拟化后重试。',
    };
  }

  const rebootTextPresent = /\brestart|\breboot|\b3010\b|重新启动|重启/i.test(combinedText);
  if (report.ok && (report.needsReboot || postDiag.needsReboot || rebootTextPresent)) {
    return {
      ok: true,
      needsReboot: true,
      output: '已开启 Windows 隔离沙盒，请重启电脑后重新打开 Hi0。',
    };
  }

  if (!report.ok) {
    const baseMsg =
      postDiag.message?.trim() ||
      '自动配置未完成，请重新运行 Hi0 安装程序或点击托盘「打开日志目录」查看详情。';
    const detailParts: string[] = [];
    if (typeof report.exitCode === 'number' && report.exitCode !== 0) {
      detailParts.push(`exitCode=${report.exitCode}`);
    }
    const outputLines = (report.output ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const lastOutputLine = outputLines.at(-1);
    if (lastOutputLine) {
      const snippet =
        lastOutputLine.length > 200 ? `${lastOutputLine.slice(0, 197)}...` : lastOutputLine;
      if (!baseMsg.includes(snippet)) {
        detailParts.push(snippet);
      }
    }
    return {
      ok: false,
      needsReboot: false,
      output: detailParts.length > 0 ? `${baseMsg} (${detailParts.join('; ')})` : baseMsg,
    };
  }

  return {
    ok: false,
    needsReboot: false,
    output:
      postDiag.message ||
      '自动配置未完成，请重新运行 Hi0 安装程序或点击托盘「打开日志目录」查看详情。',
  };
}

export const WSL_ACTIVE_DISTRO_FILENAME = 'wsl-active-distro.json';

interface ActiveWslDistroPointer {
  distroName: string;
  installDir: string;
  updatedAt: string;
}

interface StagedWslDistroImport {
  previousDistro: string;
  previousInstallDir?: string;
  stagedDistro: string;
  stagedInstallDir: string;
  stagingSlot?: { distroName: string; installDir: string };
  existingDistros: string[];
  listSucceeded: boolean;
}

export class WslVmDriver extends BaseHttpGuestVmDriver {
  readonly runtime = 'wsl2' as const;
  readonly supportsGzipArchive = true as const;
  readonly supportsZstdArchive = true as const;
  readonly swapsInstanceOnImport = true as const;
  readonly wslBin: string;

  private readonly baseDistroName: string;
  private readonly baseWslInstallDir: string;
  private readonly hasExplicitInstallDir: boolean;
  private _activeDistroName: string;
  private _activeInstallDir: string;
  private legacyWin10KernelOnly = false;
  private vhdxVersionSupported = true;
  private vhdxDisabledForSession = false;

  private readonly execWslFn: WslExecFn;
  private readonly usesCustomExecWsl: boolean;
  private readonly precheckWslRuntimeFn?: () => Promise<WindowsWslRuntimePrecheck>;
  private readonly spawnWslFn: (
    command: string,
    args: string[],
    env: NodeJS.ProcessEnv,
  ) => ChildProcess;
  private resolvedRuntimeWslBin: string | null = null;
  private guestEntryProc: ChildProcess | null = null;
  private activeMappedPorts: {
    displayPort: number;
    launcherPort: number;
    audioPort?: number;
  } | null = null;
  private lastEntryStderr = '';
  private lastImportedArchivePath: string | null = null;
  private pendingIsVmRunning: Promise<boolean> | null = null;
  private launcherKnownClosedUntil = 0;
  private retirementTail: Promise<void> = Promise.resolve();
  private startupOrphanCleanupDone = false;
  private startupListedDistros: string[] | null = null;
  private readonly activeStagingSlots = new Set<{ distroName: string; installDir: string }>();

  constructor(options: WslVmDriverOptions = {}) {
    super({
      ...options,
      guestArch: options.guestArch ?? getDefaultGuestArch(process.arch, 'win32'),
    });
    this.baseDistroName =
      options.distroName ?? (options.vmName ? toWslDistroName(options.vmName) : 'Hi0Computer');
    this.wslBin = options.wslBin ?? 'wsl.exe';
    this.hasExplicitInstallDir = Boolean(options.wslInstallDir);
    this.baseWslInstallDir =
      options.wslInstallDir ?? join(this.baseDataDir, 'wsl', this.baseDistroName);
    this._activeDistroName = this.baseDistroName;
    this._activeInstallDir = this.baseWslInstallDir;
    const persisted = this.readActiveDistroPointer();
    if (persisted) {
      this._activeDistroName = persisted.distroName;
      this._activeInstallDir = persisted.installDir;
    }
    this.usesCustomExecWsl = typeof options.execWsl === 'function';
    this.precheckWslRuntimeFn = options.precheckWslRuntime;
    this.execWslFn =
      options.execWsl ??
      ((args, timeoutMs, signal) =>
        defaultExecWsl(this.resolvedRuntimeWslBin ?? this.wslBin, args, timeoutMs, signal));
    this.spawnWslFn =
      options.spawnWsl ??
      ((command, args, env) =>
        spawn(command, args, {
          env,
          stdio: ['pipe', 'ignore', 'pipe'],
          windowsHide: true,
        }));
  }

  override get imageFormat(): 'wsl-vhdx' | 'wsl-rootfs' {
    return this.supportsVhdxImport() ? 'wsl-vhdx' : 'wsl-rootfs';
  }

  supportsVhdxImport(): boolean {
    return (
      !this.legacyWin10KernelOnly &&
      this.vhdxVersionSupported &&
      !this.vhdxDisabledForSession
    );
  }

  disableVhdxImportForSession(): void {
    this.vhdxDisabledForSession = true;
  }

  get distroName(): string {
    return this._activeDistroName;
  }

  get wslInstallDir(): string {
    return this._activeInstallDir;
  }

  getActiveDistroPointerPath(): string {
    return join(this.baseDataDir, WSL_ACTIVE_DISTRO_FILENAME);
  }

  private isManagedDistroName(name: string): boolean {
    const lower = name.trim().toLowerCase();
    if (!lower) return false;
    const baseLower = this.baseDistroName.toLowerCase();
    if (lower === baseLower || lower.startsWith(`${baseLower}-`)) {
      return true;
    }
    if (baseLower === 'hi0computer') {
      return (
        lower === 'hi0-computer' ||
        lower === 'hi0-space' ||
        lower.startsWith('hi0computer-')
      );
    }
    return false;
  }

  private isManagedInstallDirName(dirName: string): boolean {
    const lower = dirName.trim().toLowerCase();
    if (!lower) return false;
    const baseLower = this.baseDistroName.toLowerCase();
    return lower === baseLower || lower.startsWith(`${baseLower}-`);
  }

  private samePath(a: string, b: string): boolean {
    return process.platform === 'win32'
      ? a.toLowerCase() === b.toLowerCase()
      : a === b;
  }

  private readActiveDistroPointer(): ActiveWslDistroPointer | null {
    const pointerPath = this.getActiveDistroPointerPath();
    if (!existsSync(pointerPath)) return null;
    try {
      const parsed = JSON.parse(readFileSync(pointerPath, 'utf8')) as Partial<ActiveWslDistroPointer>;
      if (
        typeof parsed.distroName !== 'string' ||
        !parsed.distroName.trim() ||
        typeof parsed.installDir !== 'string' ||
        !parsed.installDir.trim()
      ) {
        return null;
      }
      const distroName = parsed.distroName.trim();
      const installDir = parsed.installDir.trim();
      if (!this.isManagedDistroName(distroName)) {
        return null;
      }
      if (
        this.hasExplicitInstallDir &&
        !this.samePath(dirname(installDir), dirname(this.baseWslInstallDir))
      ) {
        return null;
      }
      return {
        distroName,
        installDir,
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date(0).toISOString(),
      };
    } catch {
      return null;
    }
  }

  private writeActiveDistroPointer(distroName: string, installDir: string): void {
    mkdirSync(this.baseDataDir, { recursive: true });
    const pointerPath = this.getActiveDistroPointerPath();
    const tmpPath = `${pointerPath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
    const payload: ActiveWslDistroPointer = {
      distroName,
      installDir,
      updatedAt: new Date().toISOString(),
    };
    writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    renameSync(tmpPath, pointerPath);
  }

  private portStateFilePath(): string {
    return join(this.baseDataDir, `wsl-ports-${this.distroName}.json`);
  }

  private readPersistedPorts(): {
    displayPort: number;
    launcherPort: number;
    audioPort?: number;
  } | null {
    try {
      const raw = readFileSync(this.portStateFilePath(), 'utf8');
      const parsed = JSON.parse(raw) as {
        displayPort?: unknown;
        launcherPort?: unknown;
        audioPort?: unknown;
      };
      if (
        typeof parsed.displayPort === 'number' &&
        typeof parsed.launcherPort === 'number' &&
        parsed.displayPort > 1024 &&
        parsed.launcherPort > 1024
      ) {
        const audioPort =
          typeof parsed.audioPort === 'number' && parsed.audioPort > 1024
            ? parsed.audioPort
            : undefined;
        return {
          displayPort: parsed.displayPort,
          launcherPort: parsed.launcherPort,
          ...(audioPort !== undefined ? { audioPort } : {}),
        };
      }
    } catch {
      // Ignore missing or unreadable cache
    }
    return null;
  }

  private writePersistedPorts(displayPort: number, launcherPort: number, audioPort?: number): void {
    try {
      mkdirSync(this.baseDataDir, { recursive: true });
      writeFileSync(
        this.portStateFilePath(),
        `${JSON.stringify({
          displayPort,
          launcherPort,
          ...(audioPort !== undefined ? { audioPort } : {}),
          updatedAt: Date.now(),
        })}\n`,
        'utf8',
      );
    } catch {
      // Best-effort
    }
  }

  private async probeLauncherPort(port: number): Promise<boolean> {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health?view=live`, {
        headers: this.getLauncherAuthHeaders(),
        signal: AbortSignal.timeout(1_500),
      });
      if (!res.ok) return false;
      const body = (await res.json()) as { ok?: boolean };
      return Boolean(body?.ok);
    } catch {
      return false;
    }
  }

  private activeWslBin(): string {
    return this.resolvedRuntimeWslBin ?? this.wslBin;
  }

  private wslEnv(): NodeJS.ProcessEnv {
    return {
      ...this.env(),
      WSL_UTF8: '1',
    };
  }

  protected override async probeEngineDiagnostics(): Promise<EngineDiagnostics> {
    if (this.localMode) return { available: true };

    // Zero-popup pre-check on real Windows (or when a precheck mock is injected):
    // NEVER invoke `wsl.exe --status` or `wsl.exe --version` on Windows 11 24H2/25H2 before
    // modern WslService is installed, because the inbox `C:\Windows\System32\wsl.exe` stub pops
    // up an elevated Windows Terminal window asking "Press any key to install Windows Subsystem
    // for Linux".
    let hasModernWsl = true;
    if (this.precheckWslRuntimeFn || (process.platform === 'win32' && !this.usesCustomExecWsl)) {
      const precheck = await (this.precheckWslRuntimeFn
        ? this.precheckWslRuntimeFn()
        : detectWindowsWslRuntime());
      if (precheck.modernWslExePath && this.wslBin === 'wsl.exe') {
        this.resolvedRuntimeWslBin = precheck.modernWslExePath;
      }
      hasModernWsl = precheck.hasModernWsl;
      this.legacyWin10KernelOnly = !precheck.hasModernWsl && precheck.hasLegacyWin10Kernel;
      if (!precheck.hasModernWsl) {
        this.vhdxVersionSupported = false;
      }
      if (!precheck.hasModernWsl && !precheck.hasLegacyWin10Kernel) {
        return {
          available: false,
          message: '未检测到 WSL2 运行组件，点击“一键启用 WSL2”将在后台静默安装，无需手动操作黑框。',
        };
      }
    }

    const classify = (text: string): EngineDiagnostics | null => {
      if (/0x80370102|HCS_E_HYPERV_NOT_INSTALLED|virtualization.*bios|BIOS.*虚拟化|请启用虚拟机平台|Virtual Machine Platform/i.test(text)) {
        return {
          available: false,
          needsReboot: /restart|reboot|重新启动|重启/i.test(text),
          message:
            'WSL2 虚拟化未启用（0x80370102）：请在 BIOS/UEFI 中开启虚拟化（Intel VT-x / AMD-V），并在 Windows 功能中启用“虚拟机平台”后重启电脑。',
        };
      }
      if (/restart|reboot|重新启动|重启/i.test(text)) {
        return {
          available: false,
          needsReboot: true,
          message: 'WSL2 已安装，请重启 Windows 后重新打开 Hi0。',
        };
      }
      if (
        /0x800701bc|0x8000ffff|catastrophic failure|requires an update to its kernel|must be updated to the latest version|press any key to install|wsl(?:\.exe)?\s+--update|需要更新其内核组件|必须更新到最新版本|aka\.ms\/wsl2kernel/i.test(
          text,
        )
      ) {
        return {
          available: false,
          needsKernelUpdate: true,
          message: 'WSL2 内核组件需要更新，点击“一键启用 WSL2”将在后台静默更新后重试。',
        };
      }
      if (
        /not enabled|not installed|未安装适用于\s*Linux|尚未安装|is not recognized|无法将.*wsl.*识别|0x8007019e/i.test(
          text,
        )
      ) {
        return {
          available: false,
          message: '未检测到已启用的 WSL2，请点击“一键启用 WSL2”完成安装。',
        };
      }
      return null;
    };

    const updateVhdxSupportFromVersionOutput = (output: string): void => {
      const parsed = parseWslVersionOutput(output);
      this.vhdxVersionSupported =
        parsed !== null && isWslVersionAtLeast(parsed, MIN_WSL_VHDX_VERSION);
    };

    try {
      const { stdout, stderr } = await this.execWslFn(['--status'], 10_000);
      const combined = `${stdout}\n${stderr}`;
      const issue = classify(combined);
      if (issue) return issue;
      if (hasModernWsl) {
        try {
          const ver = await this.execWslFn(['--version'], 8_000);
          updateVhdxSupportFromVersionOutput(`${ver.stdout}\n${ver.stderr}`);
        } catch {
          this.vhdxVersionSupported = false;
        }
      } else {
        this.vhdxVersionSupported = false;
      }
      return { available: true };
    } catch (err) {
      const msg = (err as Error)?.message ?? '';
      const issue = classify(msg);
      if (issue) return issue;
      if (!hasModernWsl) {
        this.vhdxVersionSupported = false;
        return {
          available: false,
          message: msg || '未检测到 WSL2，请先启用 Windows 子系统 Linux (WSL2)。',
        };
      }
      // Fallback: check `--version` in case `--status` returns non-zero when no default distro exists yet
      try {
        const ver = await this.execWslFn(['--version'], 8_000);
        const verCombined = `${ver.stdout}\n${ver.stderr}`;
        const verIssue = classify(verCombined);
        if (verIssue) return verIssue;
        updateVhdxSupportFromVersionOutput(verCombined);
        return { available: true };
      } catch (verErr) {
        const verMsg = (verErr as Error)?.message || msg;
        const verIssue = classify(verMsg);
        if (verIssue) return verIssue;
        return {
          available: false,
          message: verMsg || '未检测到 WSL2，请先启用 Windows 子系统 Linux (WSL2)。',
        };
      }
    }
  }

  async checkContainerCli(): Promise<boolean> {
    if (this.localMode) return true;
    const diag = await this.getEngineDiagnostics();
    return diag.available;
  }

  protected override async ensureSystemStartedUncached(signal?: AbortSignal): Promise<void> {
    if (this.localMode) return;
    if (signal?.aborted) {
      throw createAbortError(signal.reason);
    }
    const diag = await this.getEngineDiagnostics();
    if (signal?.aborted) {
      throw createAbortError(signal.reason);
    }
    if (!diag.available) {
      throw new Error(diag.message || 'WSL2 尚未就绪，请先启用 WSL2 后重试。');
    }
  }

  /**
   * Enable or update WSL2 globally with automatic offline + CDN fallback:
   * - Runs one single UAC-elevated PowerShell helper script that:
   *   1. Enables built-in Windows WSL + VirtualMachinePlatform features offline via `dism.exe`
   *   2. Tries `wsl --install --no-distribution` (Store, latest WSL 2.x/3.x overseas)
   *   3. Falls back to `--web-download` (GitHub, Store-less/LTSC)
   *   4. Falls back to Microsoft Azure global CDN `wsl_update_x64.msi` (Mainland China DNS-safe)
   * - Writes a structured UTF-8 JSON report so real errors & reboot requirements are surfaced clearly.
   */
  async installWslEngine(
    opts?: { preDownloadedMsiPath?: string },
  ): Promise<{ ok: boolean; needsReboot: boolean; output: string }> {
    const diag = await this.getEngineDiagnostics().catch(
      (): EngineDiagnostics => ({ available: false }),
    );
    const wslArgs = diag.needsKernelUpdate ? ['--update'] : ['--install', '--no-distribution'];

    if (process.platform === 'win32' && !this.usesCustomExecWsl) {
      const nonce = randomBytes(16).toString('hex');
      const sysRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
      const scriptPath = join(tmpdir(), `hi0-wsl-setup-${nonce}.ps1`);
      const resultPath = join(tmpdir(), `hi0-wsl-setup-${nonce}.json`);
      // Stage downloaded MSI inside non-user-writable `%SystemRoot%\Temp` during elevated execution
      const msiTempPath = join(sysRoot, 'Temp', `hi0-wsl-update-${nonce}.msi`);
      try {
        const modernMsiUrls = [WSL2_MODERN_MSI_MIRROR_URL, WSL2_MODERN_MSI_GITHUB_URL];
        const kernelMsiUrl = WSL2_KERNEL_UPDATE_MSI_URL;
        const runtimeProxy = getRuntimeProxyConfig();
        const proxyByUrl: Record<string, string | null> = {};
        if (runtimeProxy.mode !== 'off') {
          for (const targetUrl of [...modernMsiUrls, kernelMsiUrl]) {
            proxyByUrl[targetUrl] = resolveProxyUrlForTarget(targetUrl, process.env, runtimeProxy);
          }
        }
        const scriptContent = buildWslInstallPowerShellScript({
          resultPath,
          msiTempPath,
          needsKernelUpdate: Boolean(diag.needsKernelUpdate),
          preDownloadedMsiPath: opts?.preDownloadedMsiPath,
          modernMsiUrls,
          kernelMsiUrl,
          proxyConfig: {
            mode: runtimeProxy.mode,
            proxyByUrl,
          },
        });
        // UTF-8 with BOM ensures Windows PowerShell 5.1 parses UTF-8 script text reliably
        const scriptBuf = Buffer.from(`\uFEFF${scriptContent}`, 'utf8');
        const expectedScriptSha256 = createHash('sha256').update(scriptBuf).digest('hex');
        writeFileSync(scriptPath, scriptBuf, { flag: 'wx', mode: 0o600 });

        // Elevated bootstrapper verifies SHA-256 of the staged script BEFORE copying it into
        // Administrators-only `%SystemRoot%\Temp` and executing it (eliminates %TEMP% UAC TOCTOU).
        const escapedSrc = escapePsSingleQuote(scriptPath);
        const elevatedDir = join(sysRoot, 'Temp', `hi0-wsl-run-${nonce}`);
        const escapedElevDir = escapePsSingleQuote(elevatedDir);
        const elevatedPs = [
          '$ErrorActionPreference = "Stop"',
          `$src = '${escapedSrc}'`,
          `$dir = '${escapedElevDir}'`,
          `$dst = Join-Path $dir 'setup.ps1'`,
          'New-Item -ItemType Directory -Path $dir -Force | Out-Null',
          'try {',
          '  Copy-Item -LiteralPath $src -Destination $dst -Force',
          `  $h = (Get-FileHash -LiteralPath $dst -Algorithm SHA256).Hash.ToLowerInvariant()`,
          `  if ($h -ne '${expectedScriptSha256}') { throw 'WSL setup script SHA-256 mismatch' }`,
          '  & $dst',
          '  exit $LASTEXITCODE',
          '} finally {',
          '  Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue',
          '}',
        ].join('; ');
        const encodedBootstrap = Buffer.from(elevatedPs, 'utf16le').toString('base64');
        const psExePath = resolveWindowsSystem32Path(['WindowsPowerShell', 'v1.0', 'powershell.exe']);
        const launcherCmd = buildWslElevationLauncherCommand(psExePath, encodedBootstrap);

        const launchOutcome = await new Promise<{ exitCode: number; stdout: string; stderr: string }>(
          (resolvePromise) => {
            execFile(
              psExePath,
              ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', launcherCmd],
              {
                encoding: 'utf8',
                timeout: 600_000,
                windowsHide: true,
              },
              (err, out, errOut) => {
                const code =
                  err && typeof (err as { code?: unknown }).code === 'number'
                    ? ((err as { code: number }).code as number)
                    : err
                      ? 1
                      : 0;
                resolvePromise({
                  exitCode: code,
                  stdout: (out ?? '').trim(),
                  stderr: (errOut ?? '').trim() || (err ? err.message : ''),
                });
              },
            );
          },
        );

        const report = existsSync(resultPath)
          ? parseWslInstallScriptResult(readFileSync(resultPath, 'utf8'))
          : null;

        if (report) {
          if (report.output) {
            console.log(`[hi0-wsl] setup (${report.method ?? 'auto'}, ok=${report.ok}, reboot=${report.needsReboot}):\n${report.output}`);
          }
          this.invalidateProbeCache();
          const postDiag = await this.getEngineDiagnostics().catch(
            (): EngineDiagnostics => ({ available: false, needsReboot: report.needsReboot }),
          );
          return evaluateWslInstallOutcome(report, postDiag);
        }

        const rawLaunchErr = launchOutcome.stderr || launchOutcome.stdout;
        if (rawLaunchErr) {
          console.error(`[hi0-wsl] elevation launcher error (code=${launchOutcome.exitCode}): ${rawLaunchErr}`);
        }
        return classifyWslElevationLaunchFailure(launchOutcome);
      } catch (err) {
        const msg = (err as Error)?.message ?? String(err);
        return {
          ok: false,
          needsReboot: /restart|reboot|重新启动|重启/i.test(msg),
          output: msg,
        };
      } finally {
        for (const tempPath of [scriptPath, resultPath, msiTempPath]) {
          try {
            rmSync(tempPath, { force: true });
          } catch {
            // Best-effort cleanup: ignore EPERM on Administrators-only %SystemRoot%\Temp
          }
        }
      }
    }

    try {
      const { stdout, stderr } = await this.execWslFn(wslArgs, 180_000);
      this.invalidateProbeCache();
      const output = `${stdout}\n${stderr}`.trim();
      const needsReboot = /restart|reboot|重新启动|重启/i.test(output);
      return { ok: true, needsReboot, output };
    } catch (err) {
      const msg = (err as Error)?.message ?? String(err);
      return {
        ok: false,
        needsReboot: /restart|reboot|重新启动|重启/i.test(msg),
        output: msg,
      };
    }
  }

  async hasImage(_imageRef = this.image): Promise<boolean> {
    if (this.localMode) return true;
    try {
      const { stdout } = await this.execWslFn(['--list', '--quiet'], 10_000);
      const distros = parseWslDistroList(stdout);
      this.startupListedDistros = distros;
      return distros.some((name) => name.toLowerCase() === this.distroName.toLowerCase());
    } catch {
      return false;
    }
  }

  private isStagingDistro(name: string): boolean {
    const lower = name.toLowerCase();
    for (const slot of this.activeStagingSlots) {
      if (slot.distroName.toLowerCase() === lower) return true;
    }
    return false;
  }

  private isStagingDir(dirPath: string): boolean {
    for (const slot of this.activeStagingSlots) {
      if (this.samePath(slot.installDir, dirPath)) return true;
    }
    return false;
  }

  private isProtectedInstallDir(dirPath: string, activeDir: string): boolean {
    if (activeDir) {
      if (this.samePath(dirPath, activeDir)) return true;
      if (this.samePath(dirPath, this._activeInstallDir)) return true;
      const persisted = this.readActiveDistroPointer();
      if (persisted && this.samePath(dirPath, persisted.installDir)) return true;
    }
    return this.isStagingDir(dirPath);
  }

  private allocateStagedSlot(
    existingDistroNamesLower: ReadonlySet<string>,
  ): { distroName: string; installDir: string } {
    const parentDir = dirname(this.baseWslInstallDir);
    mkdirSync(parentDir, { recursive: true });
    let suffix = Date.now();
    let candidateName = `${this.baseDistroName}-${suffix}`;
    let candidateDir = join(parentDir, candidateName);
    while (
      existsSync(candidateDir) ||
      existingDistroNamesLower.has(candidateName.toLowerCase()) ||
      candidateName.toLowerCase() === this._activeDistroName.toLowerCase() ||
      this.isStagingDistro(candidateName) ||
      this.isStagingDir(candidateDir)
    ) {
      suffix += 1;
      candidateName = `${this.baseDistroName}-${suffix}`;
      candidateDir = join(parentDir, candidateName);
    }
    mkdirSync(candidateDir, { recursive: true });
    return { distroName: candidateName, installDir: candidateDir };
  }

  override invalidateProbeCache(opts?: { keepEngine?: boolean }): void {
    super.invalidateProbeCache(opts);
    this.pendingIsVmRunning = null;
    this.launcherKnownClosedUntil = 0;
  }

  private async terminateAndUnregisterDistro(distro: string): Promise<void> {
    const isActiveDistro = () => distro.toLowerCase() === this._activeDistroName.toLowerCase();
    if (isActiveDistro()) {
      this.invalidateProbeCache({ keepEngine: true });
    }
    try {
      await this.execWslFn(['--terminate', distro], 15_000);
    } catch {
      // Ignore
    }
    let unregOk = false;
    try {
      await this.execWslFn(['--unregister', distro], 30_000);
      unregOk = true;
    } catch {
      // Retry once after a short settle delay
    }
    if (!unregOk) {
      await new Promise((r) => setTimeout(r, 500));
      try {
        await this.execWslFn(['--unregister', distro], 30_000);
      } catch {
        // Ignore
      }
    }
    if (isActiveDistro()) {
      this.invalidateProbeCache({ keepEngine: true });
    }
  }

  private async removeDirBestEffort(dirPath: string): Promise<void> {
    try {
      await rm(dirPath, {
        recursive: true,
        force: true,
        maxRetries: 6,
        retryDelay: 300,
      });
    } catch {
      // Best-effort cleanup
    }
  }

  private async cleanupFailedStagedImport(stagedDistro: string, stagedDir: string): Promise<void> {
    await this.terminateAndUnregisterDistro(stagedDistro);
    await this.removeDirBestEffort(stagedDir);
  }

  private async cleanupOrphanedInstallDirs(
    activeDir: string,
    previousInstallDir?: string,
  ): Promise<void> {
    const parentDir = dirname(this.baseWslInstallDir);
    if (existsSync(parentDir)) {
      try {
        const entries = await readdir(parentDir, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          if (!this.isManagedInstallDirName(entry.name)) continue;
          const fullPath = join(parentDir, entry.name);
          if (this.isProtectedInstallDir(fullPath, activeDir)) continue;
          await this.removeDirBestEffort(fullPath);
        }
      } catch {
        // Best-effort cleanup
      }
    }
    if (previousInstallDir && !this.isProtectedInstallDir(previousInstallDir, activeDir)) {
      await this.removeDirBestEffort(previousInstallDir);
    }
  }

  private async prepareStagedVhdx(
    archivePath: string,
    targetVhdxPath: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const compression = detectArchiveCompression(archivePath);
    if (compression === 'zstd') {
      await pipeline(
        createReadStream(archivePath, { highWaterMark: 1024 * 1024 }),
        createZstdDecompressorStream(),
        createWriteStream(targetVhdxPath, { highWaterMark: 1024 * 1024 }),
        { signal },
      );
      return;
    }
    if (compression === 'gzip' || isVhdxGzipArchivePath(archivePath)) {
      await pipeline(
        createReadStream(archivePath, { highWaterMark: 1024 * 1024 }),
        createGunzip({ chunkSize: 1024 * 1024 }),
        createWriteStream(targetVhdxPath, { highWaterMark: 1024 * 1024 }),
        { signal },
      );
      return;
    }
    await pipeline(
      createReadStream(archivePath, { highWaterMark: 1024 * 1024 }),
      createWriteStream(targetVhdxPath, { highWaterMark: 1024 * 1024 }),
      { signal },
    );
  }

  private async importStagedArchive(
    distroName: string,
    installDir: string,
    archivePath: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if (detectArchiveCompression(archivePath) !== 'zstd') {
      await this.execWslFn(
        ['--import', distroName, installDir, archivePath, '--version', '2'],
        300_000,
        signal,
      );
      return;
    }

    // Stream decompressed rootfs tar bytes directly into `wsl.exe --import <distro> <dir> - --version 2` stdin
    // so `.tar.zst` archives never write an intermediate uncompressed `.tar` file to disk.
    await streamCompressedArchiveToChildStdin({
      archivePath,
      compression: 'zstd',
      spawnChild: () =>
        this.spawnWslFn(
          this.activeWslBin(),
          ['--import', distroName, installDir, '-', '--version', '2'],
          this.wslEnv(),
        ),
      operationLabel: 'wsl.exe --import',
      timeoutMs: 300_000,
      signal,
      maxStderrBytes: 32_768,
      decodeStderr: decodeWslOutput,
    });
  }

  private async stageImportImageArchive(
    archivePath: string,
    signal?: AbortSignal,
    options?: { deferActivation?: boolean },
  ): Promise<
    StagedWslDistroImport & {
      previousInstallDir: string;
      stagingSlot: { distroName: string; installDir: string };
    }
  > {
    if (signal?.aborted) {
      throw createAbortError(signal.reason);
    }
    this.lastImportedArchivePath = archivePath;
    this.startupListedDistros = null;

    const previousDistro = this._activeDistroName;
    const previousInstallDir = this._activeInstallDir;

    let existingDistros: string[] = [];
    let listSucceeded = false;
    try {
      const { stdout } = await this.execWslFn(['--list', '--quiet'], 10_000, signal);
      existingDistros = parseWslDistroList(stdout);
      listSucceeded = true;
    } catch (err) {
      if (signal?.aborted || isAbortError(err)) {
        throw err;
      }
      // Ignore if WSL list fails
    }

    if (signal?.aborted) {
      throw createAbortError(signal.reason);
    }

    const existingDistrosLower = new Set(existingDistros.map((d) => d.toLowerCase()));
    let staged = this.allocateStagedSlot(existingDistrosLower);
    this.activeStagingSlots.add(staged);
    const isVhdxImport = isVhdxGzipArchivePath(archivePath) || isVhdxRawArchivePath(archivePath);

    const runImport = async (
      slot: { distroName: string; installDir: string },
      preStagedVhdxPath?: string,
    ): Promise<void> => {
      if (!isVhdxImport) {
        await this.importStagedArchive(slot.distroName, slot.installDir, archivePath, signal);
        return;
      }
      const targetVhdxPath = join(slot.installDir, 'ext4.vhdx');
      if (!preStagedVhdxPath || !existsSync(targetVhdxPath)) {
        await this.prepareStagedVhdx(archivePath, targetVhdxPath, signal);
      }
      if (signal?.aborted) {
        throw createAbortError(signal.reason);
      }
      await this.execWslFn(
        ['--import-in-place', slot.distroName, targetVhdxPath],
        300_000,
        signal,
      );
    };

    try {
      try {
        await runImport(staged);
      } catch (err) {
        const msg = (err as Error)?.message ?? String(err);
        if (signal?.aborted || isAbortError(err)) {
          await this.cleanupFailedStagedImport(staged.distroName, staged.installDir);
          throw err;
        }
        if (!/ERROR_FILE_EXISTS|install location is already in use/i.test(msg)) {
          await this.cleanupFailedStagedImport(staged.distroName, staged.installDir);
          throw err;
        }
        existingDistrosLower.add(staged.distroName.toLowerCase());
        const failedStaged = staged;
        staged = this.allocateStagedSlot(existingDistrosLower);
        this.activeStagingSlots.add(staged);
        let movedVhdxPath: string | undefined;
        if (isVhdxImport) {
          const oldVhdx = join(failedStaged.installDir, 'ext4.vhdx');
          const nextVhdx = join(staged.installDir, 'ext4.vhdx');
          if (existsSync(oldVhdx)) {
            try {
              renameSync(oldVhdx, nextVhdx);
              movedVhdxPath = nextVhdx;
            } catch {
              // Fall back to re-decompressing into the new slot
            }
          }
        }
        this.activeStagingSlots.delete(failedStaged);
        await this.cleanupFailedStagedImport(failedStaged.distroName, failedStaged.installDir);
        try {
          await runImport(staged, movedVhdxPath);
        } catch (retryErr) {
          await this.cleanupFailedStagedImport(staged.distroName, staged.installDir);
          throw retryErr;
        }
      }

      if (signal?.aborted) {
        await this.cleanupFailedStagedImport(staged.distroName, staged.installDir);
        throw createAbortError(signal.reason);
      }

      if (!options?.deferActivation) {
        // Atomically swap active distro pointer before retiring the old distro
        this.writeActiveDistroPointer(staged.distroName, staged.installDir);
        this._activeDistroName = staged.distroName;
        this._activeInstallDir = staged.installDir;
        this.invalidateProbeCache({ keepEngine: true });
      }

      return {
        previousDistro,
        previousInstallDir,
        stagedDistro: staged.distroName,
        stagedInstallDir: staged.installDir,
        stagingSlot: staged,
        existingDistros,
        listSucceeded,
      };
    } catch (err) {
      this.activeStagingSlots.delete(staged);
      throw err;
    } finally {
      if (!options?.deferActivation) {
        this.activeStagingSlots.delete(staged);
      }
    }
  }

  private async retireOldDistrosAfterSwap(staged: StagedWslDistroImport): Promise<void> {
    const persisted = this.readActiveDistroPointer();
    const isProtectedDistro = (name: string): boolean => {
      const lower = name.toLowerCase();
      return (
        lower === staged.stagedDistro.toLowerCase() ||
        lower === this._activeDistroName.toLowerCase() ||
        (persisted !== null && lower === persisted.distroName.toLowerCase()) ||
        this.isStagingDistro(name)
      );
    };

    let existingDistros = staged.existingDistros;
    let listSucceeded = staged.listSucceeded;
    if (!listSucceeded) {
      try {
        const { stdout } = await this.execWslFn(['--list', '--quiet'], 10_000);
        existingDistros = parseWslDistroList(stdout);
        listSucceeded = true;
      } catch {
        // Best-effort list
      }
    }

    // Best-effort retire old managed distros and orphaned timestamped directories
    const toRetireMap = new Map<string, string>();
    for (const d of existingDistros) {
      const lower = d.toLowerCase();
      if (!isProtectedDistro(d) && this.isManagedDistroName(d) && !toRetireMap.has(lower)) {
        toRetireMap.set(lower, d);
      }
    }
    if (
      !listSucceeded &&
      staged.previousDistro &&
      !isProtectedDistro(staged.previousDistro) &&
      this.isManagedDistroName(staged.previousDistro) &&
      !toRetireMap.has(staged.previousDistro.toLowerCase())
    ) {
      toRetireMap.set(staged.previousDistro.toLowerCase(), staged.previousDistro);
    }

    for (const distro of toRetireMap.values()) {
      if (isProtectedDistro(distro)) continue;
      await this.terminateAndUnregisterDistro(distro);
    }

    await this.cleanupOrphanedInstallDirs(staged.stagedInstallDir, staged.previousInstallDir);
  }

  async cleanupOrphanedStagedDistros(knownDistros?: string[]): Promise<void> {
    if (this.localMode) return;
    await this.retireOldDistrosAfterSwap({
      previousDistro: '',
      stagedDistro: this._activeDistroName,
      stagedInstallDir: this._activeInstallDir,
      existingDistros: knownDistros ?? [],
      listSucceeded: knownDistros !== undefined,
    });
  }

  private enqueueRetirementTask(task: () => Promise<void>): void {
    this.retirementTail = this.retirementTail.then(() => task().catch(() => undefined));
  }

  private enqueueStartupOrphanCleanup(): void {
    if (this.startupOrphanCleanupDone || this.localMode || this.activeStagingSlots.size > 0) return;
    this.startupOrphanCleanupDone = true;
    const knownDistros = this.startupListedDistros ?? undefined;
    this.startupListedDistros = null;
    this.enqueueRetirementTask(() => this.cleanupOrphanedStagedDistros(knownDistros));
  }

  private enqueueOldDistroRetirement(staged: StagedWslDistroImport): void {
    this.enqueueRetirementTask(() => this.retireOldDistrosAfterSwap(staged));
  }

  async waitForPendingRetirement(): Promise<void> {
    let pending = this.retirementTail;
    while (true) {
      await pending;
      if (this.retirementTail === pending) break;
      pending = this.retirementTail;
    }
  }

  private clearGuestRuntimeState(): void {
    this.invalidateVerifiedEgressPolicy();
    this.invalidateStatusCache();
    this.resetShellDispatcher();
    if (this.guestEntryProc && this.guestEntryProc.exitCode === null) {
      killProcessTree(this.guestEntryProc);
      this.guestEntryProc = null;
    }
    this.activeMappedPorts = null;
  }

  private async rollbackStagedDistroUnlocked(
    staged: StagedWslDistroImport & { previousInstallDir: string },
    rollbackSlot: { distroName: string; installDir: string },
    wasRunning: boolean,
  ): Promise<void> {
    try {
      if (this._activeDistroName === staged.stagedDistro) {
        await this.stopAndRemoveGuestUnlocked().catch(() => undefined);
      }
      await this.cleanupFailedStagedImport(staged.stagedDistro, staged.stagedInstallDir);
      this.writeActiveDistroPointer(staged.previousDistro, staged.previousInstallDir);
      this._activeDistroName = staged.previousDistro;
      this._activeInstallDir = staged.previousInstallDir;
      this.invalidateProbeCache({ keepEngine: true });
      if (wasRunning) {
        await this.ensureGuestStartedUnlocked().catch(() => undefined);
      }
    } finally {
      this.activeStagingSlots.delete(rollbackSlot);
      if (staged.stagingSlot) this.activeStagingSlots.delete(staged.stagingSlot);
    }
  }

  async stageImageArchive(
    archivePath: string,
    signal?: AbortSignal,
  ): Promise<RuntimeImageImportTransaction> {
    if (this.localMode) return { commit: async () => {}, rollback: async () => {} };
    if (signal?.aborted) throw createAbortError(signal.reason);

    const wasRunning = await this.isVmRunning();
    if (signal?.aborted) throw createAbortError(signal.reason);

    // Wait for any prior background retirement before starting a new two-phase import.
    await this.waitForPendingRetirement();
    if (signal?.aborted) throw createAbortError(signal.reason);

    // Stage import into a fresh WSL2 distro slot without persisting wsl-active-distro.json until commit().
    const staged = await this.stageImportImageArchive(archivePath, signal, { deferActivation: true });
    const rollbackSlot = { distroName: staged.previousDistro, installDir: staged.previousInstallDir };

    let finalized: 'commit' | 'rollback' | null = null;
    let finalizePromise: Promise<void> | null = null;

    const performRollback = async (): Promise<void> => {
      if (finalized !== null) {
        if (finalized === 'rollback' && finalizePromise) await finalizePromise;
        return;
      }
      finalized = 'rollback';
      finalizePromise = this.runSerializedLifecycle(() =>
        this.rollbackStagedDistroUnlocked(staged, rollbackSlot, wasRunning),
      );
      await finalizePromise;
    };

    // Serialize guest teardown, previousDistro termination, and in-memory activation under the lifecycle lock
    // while keeping wsl-active-distro.json on previousDistro until commit().
    await this.runSerializedLifecycle(async () => {
      if (signal?.aborted) {
        await this.cleanupFailedStagedImport(staged.stagedDistro, staged.stagedInstallDir);
        this.activeStagingSlots.delete(staged.stagingSlot);
        throw createAbortError(signal.reason);
      }
      staged.previousDistro = this._activeDistroName;
      staged.previousInstallDir = this._activeInstallDir;
      rollbackSlot.distroName = staged.previousDistro;
      rollbackSlot.installDir = staged.previousInstallDir;
      this.clearGuestRuntimeState();
      const previousDistroExisted =
        !staged.listSucceeded ||
        staged.existingDistros.some((d) => d.toLowerCase() === staged.previousDistro.toLowerCase());
      if (
        previousDistroExisted &&
        staged.previousDistro.toLowerCase() !== staged.stagedDistro.toLowerCase() &&
        this.isManagedDistroName(staged.previousDistro)
      ) {
        await this.execWslFn(['--terminate', staged.previousDistro], 20_000, signal).catch(() => undefined);
      }
      this.activeStagingSlots.add(rollbackSlot);
      this._activeDistroName = staged.stagedDistro;
      this._activeInstallDir = staged.stagedInstallDir;
      this.activeStagingSlots.delete(staged.stagingSlot);
      this.invalidateProbeCache({ keepEngine: true });
    });

    if (signal?.aborted) {
      await performRollback();
      throw createAbortError(signal.reason);
    }

    return {
      commit: async () => {
        if (finalized !== null) {
          if (finalized === 'commit' && finalizePromise) await finalizePromise;
          return;
        }
        finalized = 'commit';
        finalizePromise = this.runSerializedLifecycle(async () => {
          this.writeActiveDistroPointer(staged.stagedDistro, staged.stagedInstallDir);
          this._activeDistroName = staged.stagedDistro;
          this._activeInstallDir = staged.stagedInstallDir;
          this.activeStagingSlots.delete(rollbackSlot);
          await this.retireOldDistrosAfterSwap(staged);
        });
        await finalizePromise;
      },
      rollback: async () => performRollback(),
    };
  }

  async loadImageArchive(archivePath: string, signal?: AbortSignal): Promise<void> {
    if (this.localMode) return;
    const staged = await this.stageImportImageArchive(archivePath, signal);
    this.clearGuestRuntimeState();
    this.enqueueOldDistroRetirement(staged);
  }

  private hasActiveGuestEntryProcess(): boolean {
    return Boolean(this.guestEntryProc && this.guestEntryProc.exitCode === null);
  }

  async isVmRunning(opts?: { bypassCache?: boolean }): Promise<boolean> {
    if (this.localMode) {
      return await this.probeGuestLive();
    }
    if (!opts?.bypassCache) {
      const cached = this.getCachedVmRunning();
      if (cached !== undefined) {
        return cached;
      }
      if (this.pendingIsVmRunning) {
        return this.pendingIsVmRunning;
      }
    }
    const runProbe = async (): Promise<boolean> => {
      try {
        const { stdout } = await this.execWslFn(['--list', '--running', '--quiet'], 10_000);
        const running = parseWslDistroList(stdout);
        const isRunning = running.some(
          (name) => name.toLowerCase() === this.distroName.toLowerCase(),
        );
        if (this.pendingIsVmRunning === job) {
          this.setCachedVmRunning(isRunning);
        }
        return isRunning;
      } catch {
        return false;
      }
    };
    const job = runProbe().finally(() => {
      if (this.pendingIsVmRunning === job) {
        this.pendingIsVmRunning = null;
      }
    });
    this.pendingIsVmRunning = job;
    return job;
  }

  async inspectRunningMappedPorts(): Promise<{
    displayPort: number;
    launcherPort: number;
    audioPort?: number;
  } | null> {
    if (this.localMode) {
      return {
        displayPort: this.displayPort,
        launcherPort: this.launcherPort,
        audioPort: this.audioPort,
      };
    }
    let probedCurrentPort = false;
    if (this.activeMappedPorts) {
      probedCurrentPort = true;
      const live = await this.probeGuestLive();
      if (live) {
        this.launcherKnownClosedUntil = 0;
        this.setCachedVmRunning(true);
        return this.activeMappedPorts;
      }
    }
    const persisted = this.readPersistedPorts();
    if (persisted && persisted.launcherPort === this.launcherPort) {
      if (!probedCurrentPort && (await this.probeLauncherPort(persisted.launcherPort))) {
        this.launcherKnownClosedUntil = 0;
        this.setCachedVmRunning(true);
        return persisted;
      }
    } else if (persisted) {
      const [persistedOk, currentOk] = await Promise.all([
        this.probeLauncherPort(persisted.launcherPort),
        probedCurrentPort ? Promise.resolve(false) : this.probeLauncherPort(this.launcherPort),
      ]);
      if (persistedOk) {
        this.launcherKnownClosedUntil = 0;
        this.setCachedVmRunning(true);
        return persisted;
      }
      if (currentOk) {
        this.launcherKnownClosedUntil = 0;
        this.setCachedVmRunning(true);
        return {
          displayPort: this.displayPort,
          launcherPort: this.launcherPort,
          audioPort: this.audioPort,
        };
      }
    } else if (!probedCurrentPort) {
      if (await this.probeLauncherPort(this.launcherPort)) {
        this.launcherKnownClosedUntil = 0;
        this.setCachedVmRunning(true);
        return {
          displayPort: this.displayPort,
          launcherPort: this.launcherPort,
          audioPort: this.audioPort,
        };
      }
    }
    if (!this.hasActiveGuestEntryProcess() && this.probeCacheTtlMs > 0) {
      this.launcherKnownClosedUntil = Date.now() + this.probeCacheTtlMs;
    }
    return null;
  }

  buildEntrypointCommandArgs(): string[] {
    const projects: WslProjectMountSpec[] = [];
    for (const folder of this.linkedFolders) {
      if (!folder.hostPath || !folder.mountName || !existsSync(folder.hostPath)) continue;
      projects.push({
        winPath: normalizeWindowsDrivePath(folder.hostPath),
        mountName: folder.mountName,
        readOnly: Boolean(folder.readOnly),
      });
    }
    const workspaceWin = normalizeWindowsDrivePath(this.workspaceDir);
    const workspaceB64 = Buffer.from(workspaceWin, 'utf8').toString('base64');
    const projectsB64 = Buffer.from(JSON.stringify(projects), 'utf8').toString('base64');

    const gpuMode = (process.env.HI0_GPU || 'auto').trim() || 'auto';
    const chromiumGpu = (process.env.HI0_CHROMIUM_GPU || '1').trim() || '1';
    const chromiumLodpi = (process.env.HI0_CHROMIUM_LODPI || 'auto').trim() || 'auto';

    // Pass all host-to-guest runtime parameters via `env` argv + UTF-8 base64 for paths
    // (immune to Chinese/non-ASCII Windows ACP codepages and spaces in usernames).
    return [
      '-d',
      this.distroName,
      '-u',
      'root',
      '--',
      'env',
      'HI0_WSL_MODE=1',
      `HI0_WSL_CGROUP_PATH=${DEFAULT_WSL_CGROUP_PATH}`,
      `HI0_GPU=${gpuMode}`,
      `HI0_CHROMIUM_GPU=${chromiumGpu}`,
      `HI0_CHROMIUM_LODPI=${chromiumLodpi}`,
      `HI0_DISPLAY_PORT=${this.displayPort}`,
      `HI0_LAUNCHER_PORT=${this.launcherPort}`,
      `HI0_AUDIO_PORT=${this.audioPort}`,
      ...(this.launcherToken ? ['HI0_LAUNCHER_TOKEN_STDIN=1'] : []),
      `HI0_SHM_SIZE=${this.shmSize}`,
      ...(this.egressPolicy
        ? [
            `HI0_EGRESS_MODE=${this.egressPolicy.mode}`,
            `HI0_EGRESS_ALLOWED_DOMAINS=${this.egressPolicy.allowedDomains.join(',')}`,
          ]
        : []),
      ...this.buildEgressProxyEnvEntries(),
      ...buildWslExt4CacheEnvEntries(),
      `HI0_MOUNT_WORKSPACE_WIN=${workspaceWin}`,
      `HI0_MOUNT_WORKSPACE_B64=${workspaceB64}`,
      `HI0_MOUNT_PROJECTS_B64=${projectsB64}`,
      '/usr/local/bin/hi0-entrypoint.sh',
    ];
  }

  protected async ensureGuestStartedUnlocked(): Promise<{ recreated: boolean }> {
    const cachedRunning = this.getCachedVmRunning();
    const skipPreLaunchHealthProbe =
      (cachedRunning === false || this.isProbeCacheFresh(this.launcherKnownClosedUntil)) &&
      this.activeMappedPorts === null;

    if (!skipPreLaunchHealthProbe) {
      const ready = await this.probeGuestReady();
      if (ready?.waylandReady) {
        this.launcherKnownClosedUntil = 0;
        this.setCachedVmRunning(true);
        this.activeMappedPorts = {
          displayPort: this.displayPort,
          launcherPort: this.launcherPort,
          audioPort: this.audioPort,
        };
        this.writePersistedPorts(this.displayPort, this.launcherPort, this.audioPort);
        this.enqueueStartupOrphanCleanup();
        return { recreated: false };
      }
    }

    // Ensure any stale instance of our distro is terminated cleanly before starting fresh mounts
    this.invalidateVerifiedEgressPolicy();
    if (cachedRunning !== false && (await this.isVmRunning())) {
      this.invalidateProbeCache({ keepEngine: true });
      try {
        await this.execWslFn(['--terminate', this.distroName], 15_000);
      } catch {
        // Ignore
      }
    }

    this.invalidateProbeCache({ keepEngine: true });

    if (this.guestEntryProc && this.guestEntryProc.exitCode === null) {
      killProcessTree(this.guestEntryProc);
      this.guestEntryProc = null;
    }

    this.lastEntryStderr = '';
    this.rotateLauncherToken();
    await this.refreshEgressProxyEndpoint();
    const args = this.buildEntrypointCommandArgs();
    const proc = this.spawnWslFn(this.activeWslBin(), args, this.wslEnv());
    let spawnSettled = false;
    let settleSpawnResolve: (() => void) | null = null;
    let settleSpawnReject: ((err: Error) => void) | null = null;
    const shouldAwaitSpawn = 'pid' in proc && proc.pid === undefined;
    const spawnPromise = shouldAwaitSpawn
      ? new Promise<void>((resolve, reject) => {
          settleSpawnResolve = () => {
            if (spawnSettled) return;
            spawnSettled = true;
            resolve();
          };
          settleSpawnReject = (err: Error) => {
            if (spawnSettled) return;
            spawnSettled = true;
            reject(err);
          };
        })
      : null;

    proc.on('error', (err: Error) => {
      const spawnErr = err instanceof Error ? err : new Error(String(err));
      const message = spawnErr.message || String(err);
      this.lastEntryStderr = `${this.lastEntryStderr}${this.lastEntryStderr ? '\n' : ''}${message}`.slice(-8192);
      if (this.guestEntryProc === null || this.guestEntryProc === proc) {
        this.guestEntryProc = null;
        this.activeMappedPorts = null;
        this.invalidateVerifiedEgressPolicy();
        this.clearCachedStatus();
        this.invalidateProbeCache({ keepEngine: true });
        this.resetShellDispatcher();
      }
      console.error(`[hi0-wsl] distro ${this.distroName} spawn error: ${message.slice(0, 600)}`);
      settleSpawnReject?.(spawnErr);
    });

    if (this.launcherToken && proc.stdin) {
      proc.stdin.on('error', () => {
        // Ignore EPIPE if WSL exits before reading stdin
      });
    }

    // Continuously drain stderr so the 64 KB Windows OS pipe can never backpressure/deadlock the guest entrypoint.
    proc.stderr?.on('data', (chunk: Buffer | string) => {
      const text = decodeWslOutput(chunk);
      if (!text) return;
      this.lastEntryStderr = `${this.lastEntryStderr}${text}`.slice(-8192);
    });

    proc.on('exit', (code) => {
      if (this.guestEntryProc === proc) {
        this.guestEntryProc = null;
        this.invalidateVerifiedEgressPolicy();
        this.clearCachedStatus();
        this.invalidateProbeCache({ keepEngine: true });
        this.resetShellDispatcher();
      }
      if (typeof code === 'number' && code !== 0 && this.lastEntryStderr.trim()) {
        console.error(
          `[hi0-wsl] distro ${this.distroName} exited (code ${code}): ${this.lastEntryStderr.trim().slice(-600)}`,
        );
      }
    });

    if (spawnPromise) {
      const onSpawn = () => {
        settleSpawnResolve?.();
      };
      proc.once('spawn', onSpawn);
      try {
        await spawnPromise;
      } finally {
        proc.off('spawn', onSpawn);
      }
    }

    if (this.launcherToken && proc.stdin) {
      proc.stdin.end(`${this.launcherToken}\n`);
    }
    this.guestEntryProc = proc;
    this.invalidateProbeCache({ keepEngine: true });
    this.activeMappedPorts = {
      displayPort: this.displayPort,
      launcherPort: this.launcherPort,
      audioPort: this.audioPort,
    };
    this.writePersistedPorts(this.displayPort, this.launcherPort, this.audioPort);
    this.enqueueStartupOrphanCleanup();
    return { recreated: true };
  }

  protected async pauseGuestUnlocked(): Promise<void> {
    await this.stopAndRemoveGuestUnlocked();
  }

  protected async resumeGuestUnlocked(): Promise<void> {
    await this.ensureGuestStartedUnlocked();
  }

  protected async createRuntimeSnapshotUnlocked(
    _snapshotId: string,
    snapshotDir: string,
  ): Promise<{ artifactType: VmSnapshotArtifactType; artifactRef: string; runtimeBytes: number }> {
    const archiveFilename = 'distro.tar';
    const archivePath = join(snapshotDir, archiveFilename);
    const wasRunning = await this.isVmRunning();
    if (wasRunning) {
      await this.pauseGuestUnlocked();
    }
    try {
      await this.execWslFn(['--export', this.distroName, archivePath], 300_000);
    } finally {
      if (wasRunning) {
        try {
          await this.ensureGuestStartedUnlocked();
        } catch {
          // Best-effort restart if export failed or finished
        }
      }
    }
    let runtimeBytes = 0;
    try {
      runtimeBytes = statSync(archivePath).size;
    } catch {
      runtimeBytes = 0;
    }
    return {
      artifactType: 'wsl-tar',
      artifactRef: archiveFilename,
      runtimeBytes,
    };
  }

  protected async restoreRuntimeSnapshotUnlocked(
    manifest: VmSnapshotInfo,
    snapshotDir: string,
  ): Promise<RuntimeSnapshotRestoreTransaction> {
    const archivePath = join(snapshotDir, manifest.artifactRef);
    if (!existsSync(archivePath)) {
      throw new VmLifecycleError(
        `Checkpoint archive missing for "${manifest.name}"`,
        'SNAPSHOT_ARCHIVE_MISSING',
        404,
      );
    }
    await this.waitForPendingRetirement();
    const wasRunning = await this.isVmRunning();
    // Stage import into a fresh WSL2 distro slot without unregistering the previous distro until commit().
    const staged = await this.stageImportImageArchive(archivePath);
    const rollbackSlot = {
      distroName: staged.previousDistro,
      installDir: staged.previousInstallDir,
    };
    this.activeStagingSlots.add(rollbackSlot);

    let finalized = false;
    const performRollback = async (): Promise<void> => {
      if (finalized) return;
      finalized = true;
      await this.rollbackStagedDistroUnlocked(staged, rollbackSlot, wasRunning);
    };

    try {
      // Stop (do not unregister) the previous distro so the restored distro binds launcher ports cleanly.
      if (this.guestEntryProc && this.guestEntryProc.exitCode === null) {
        killProcessTree(this.guestEntryProc);
        this.guestEntryProc = null;
      }
      this.activeMappedPorts = null;
      try {
        await this.execWslFn(['--terminate', staged.previousDistro], 20_000);
      } catch {
        // Ignore if previous distro was already stopped
      }
      await this.ensureGuestStartedUnlocked();
    } catch (err) {
      await performRollback();
      throw err;
    }

    return {
      commit: async () => {
        if (finalized) return;
        finalized = true;
        this.activeStagingSlots.delete(rollbackSlot);
        this.enqueueOldDistroRetirement(staged);
      },
      rollback: async () => {
        await performRollback();
      },
    };
  }

  protected async deleteRuntimeSnapshotUnlocked(
    manifest: VmSnapshotInfo,
    snapshotDir: string,
  ): Promise<void> {
    const archivePath = join(snapshotDir, manifest.artifactRef);
    try {
      rmSync(archivePath, { force: true });
    } catch {
      // Ignore cleanup errors
    }
  }

  protected async restartGuestUnlocked(): Promise<void> {
    await this.stopAndRemoveGuestUnlocked();
    await this.ensureGuestStartedUnlocked();
  }

  protected override async resetUnlocked(): Promise<VmStatus> {
    if (this.localMode) {
      throw new Error('Container reset is disabled in cloud local mode');
    }
    this.invalidateVerifiedEgressPolicy();
    this.invalidateStatusCache();
    this.resetShellDispatcher();
    this.invalidateProbeCache({ keepEngine: true });
    await this.unregisterDistro();
    this.appliedCpus = this.cpus;
    this.appliedMemory = this.memory;
    if (this.lastImportedArchivePath && existsSync(this.lastImportedArchivePath)) {
      await this.loadImageArchive(this.lastImportedArchivePath);
      return this.ensureRunningUnlocked();
    }
    return this.status();
  }

  protected async stopAndRemoveGuestUnlocked(): Promise<void> {
    this.clearGuestRuntimeState();
    this.invalidateProbeCache({ keepEngine: true });
    try {
      await this.execWslFn(['--terminate', this.distroName], 20_000);
    } catch {
      // Ignore if already stopped
    } finally {
      this.invalidateProbeCache({ keepEngine: true });
    }
  }

  protected async removeStoppedGuestUnlocked(): Promise<void> {
    // Terminating WSL2 distro is enough so next start re-applies updated drvfs mounts
    // without wiping the imported ext4 rootfs image.
    await this.stopAndRemoveGuestUnlocked();
  }

  /**
   * Hard factory reset: unregister all Hi0-managed WSL2 distros and remove their VHDX directories so bootstrap can re-import cleanly.
   */
  async unregisterDistro(): Promise<void> {
    await this.waitForPendingRetirement();
    this.startupListedDistros = null;
    this.invalidateProbeCache();
    await this.stopAndRemoveGuestUnlocked();

    const toRemoveMap = new Map<string, string>();
    toRemoveMap.set(this.distroName.toLowerCase(), this.distroName);
    try {
      const { stdout } = await this.execWslFn(['--list', '--quiet'], 10_000);
      for (const d of parseWslDistroList(stdout)) {
        if (this.isManagedDistroName(d) && !toRemoveMap.has(d.toLowerCase())) {
          toRemoveMap.set(d.toLowerCase(), d);
        }
      }
    } catch {
      // Best-effort list
    }

    for (const distro of toRemoveMap.values()) {
      await this.terminateAndUnregisterDistro(distro);
    }

    await this.removeDirBestEffort(this.wslInstallDir);
    await this.cleanupOrphanedInstallDirs('', this.baseWslInstallDir);
    const parentDir = dirname(this.baseWslInstallDir);
    if (basename(parentDir).toLowerCase() === 'wsl') {
      try {
        rmSync(parentDir, { recursive: true, force: true });
      } catch {
        // Ignore
      }
    }
    try {
      rmSync(this.getActiveDistroPointerPath(), { force: true });
    } catch {
      // Ignore
    }
    this._activeDistroName = this.baseDistroName;
    this._activeInstallDir = this.baseWslInstallDir;
  }

  protected override canUsePersistentShellDispatcher(): boolean {
    return this.buildShellExecSpec === WslVmDriver.prototype.buildShellExecSpec;
  }

  protected buildShellExecSpec(command: string, resolvedCwd: string): GuestExecSpec {
    return {
      command: this.activeWslBin(),
      args: [
        '-d',
        this.distroName,
        '-u',
        'root',
        '--cd',
        resolvedCwd,
        '--',
        ...buildWslCgroupCapLockedUserExecArgs(['/bin/bash', '-lc', command]),
      ],
      env: this.wslEnv(),
    };
  }

  protected buildGuestPythonExecSpec(pyScript: string, arg: string): GuestExecSpec {
    return {
      command: this.activeWslBin(),
      args: [
        '-d',
        this.distroName,
        '-u',
        'root',
        '--',
        ...buildWslCgroupCapLockedUserExecArgs(['python3', '-c', pyScript, arg]),
      ],
      env: this.wslEnv(),
    };
  }

  buildGuestPythonSpawnSpec(
    pythonArgs: readonly string[],
    options?: GuestPythonSpawnOptions,
  ): GuestExecSpec {
    const targetUser = options?.user ?? 'root';
    const defaultCwd = targetUser === 'root' ? '/' : '/workspace';
    const args = [
      '-d',
      this.distroName,
      '-u',
      'root',
      '--cd',
      options?.cwd || defaultCwd,
      '--',
    ];
    if (targetUser === 'root') {
      args.push('python3', '-I', ...pythonArgs);
    } else {
      args.push(...buildWslCgroupCapLockedUserExecArgs(['python3', ...pythonArgs]));
    }
    return {
      command: this.activeWslBin(),
      args,
      env: this.wslEnv(),
    };
  }

  override async getEnvironment(): Promise<Record<string, unknown>> {
    const base = await super.getEnvironment();
    return {
      ...base,
      workspacePerformanceAdvisory: evaluateWslWorkspacePerformanceAdvisory(this.workspaceDir),
      ext4CacheEnv: { ...WSL_EXT4_CACHE_ENV },
    };
  }

  buildGuestRootSpawnSpec(
    argv: readonly string[],
    options?: GuestRootSpawnOptions,
  ): GuestExecSpec {
    return {
      command: this.activeWslBin(),
      args: [
        '-d',
        this.distroName,
        '-u',
        'root',
        '--cd',
        options?.cwd || '/',
        '--',
        ...argv,
      ],
      env: this.wslEnv(),
    };
  }
}

export function toWslDistroName(vmName: string): string {
  const cleaned = vmName
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!cleaned || cleaned.toLowerCase() === 'hi0-computer') return 'Hi0Computer';
  return cleaned;
}
