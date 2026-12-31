import { execFile } from 'node:child_process';
import {
  accessSync,
  chmodSync,
  closeSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { computeFileSha256, downloadSingleStream } from './download-manager.js';
import { spawnDetachedSafely } from './emitter-lifecycle.js';
import { resolveWindowsSystem32Path } from './platform.js';
import { proxyFetch } from './proxy-fetch.js';

const execFileAsync = promisify(execFile);

const EXPECTED_APPLE_TEAM_ID = 'DCPB7FM7QK';
export const EXPECTED_BUNDLE_IDENTIFIER = 'app.hi0.space';
const EXPECTED_WINDOWS_SIGNER_SUBJECT_PATTERNS: readonly RegExp[] = [
  /\bCN=Hi0\b/i,
  /\bO=Rowtion\b/i,
  /\bCN=Rowtion\b/i,
];
export const HI0_GITHUB_RELEASES_URL = 'https://github.com/Rowtion/hi0-computer/releases';
const WINDOWS_PORTABLE_MARKER_FILE = 'hi0-portable.marker';
const WINDOWS_INNO_UNINSTALLER_FILE = 'unins000.exe';

const ALLOWED_UPDATE_INITIAL_HOSTS = new Set(['dl.hi0.dev']);
const ALLOWED_UPDATE_REDIRECT_HOSTS = new Set([
  'dl.hi0.dev',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

type AppUpdatePhase =
  | 'idle'
  | 'downloading'
  | 'verifying'
  | 'ready_to_restart'
  | 'applying'
  | 'error';

export interface AppUpdateSnapshot {
  phase: AppUpdatePhase;
  targetVersion: string | null;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  speedBps: number;
  stagedAppPath: string | null;
  error: string | null;
  updatedAt: number;
}

export interface StartAppUpdateOptions {
  version: string;
  url: string;
  sha256?: string | null;
  sizeBytes?: number | null;
  /** Whether the release manifest signature was verified (used to enforce signed manifests on Linux/mirrors). */
  signatureVerified?: boolean;
}

export interface MacAppUpdaterOptions {
  cacheDir: string;
  targetAppPath?: string | null;
  shellPid?: number | null;
  platform?: NodeJS.Platform;
  expectedTeamId?: string;
  expectedBundleId?: string;
  fetchFn?: typeof fetch;
  execFileFn?: (
    file: string,
    args: string[],
    opts?: { timeout?: number },
  ) => Promise<{ stdout: string; stderr: string }>;
  spawnDetachedFn?: (scriptPath: string) => void;
  stallTimeoutMs?: number;
  /** Verify Windows Authenticode signature before staging installer (default: true on win32). */
  verifyWindowsAuthenticode?: boolean;
  /** Optional pinned Windows Authenticode SignerCertificate.Subject substring or RegExp. */
  expectedWindowsSignerSubject?: string | RegExp | null;
  /** Optional pinned Windows Authenticode SignerCertificate.Thumbprint (SHA-1 hex). */
  expectedWindowsSignerThumbprint?: string | null;
  /** Optional handoff manifest path written for win-shell to spawn hi0-updater.exe outside its Job Object on QuitForUpdate. */
  windowsUpdateHandoffFile?: string | null;
  /** Deprecated: Hub fallback timer is disabled when windowsUpdateHandoffFile is set so win-shell exclusively owns the handoff. */
  windowsUpdateHandoffFallbackMs?: number;
  /** Require signed release manifest verification on Linux self-updates (default: true). */
  requireLinuxManifestSignature?: boolean;
}

export interface WindowsUpdateHandoffManifest {
  stagedExePath: string;
  stagingRootDir: string;
  targetInstallDir: string;
  shellPid: number | null;
  createdAt: number;
}

export function moveFileSyncWithCrossDeviceFallback(
  srcPath: string,
  destPath: string,
  fsOps?: {
    rename?: (oldPath: string, newPath: string) => void;
    copyFile?: (src: string, dest: string) => void;
    rm?: (path: string, options?: { force?: boolean }) => void;
  },
): void {
  const doRename = fsOps?.rename ?? renameSync;
  const doCopy = fsOps?.copyFile ?? copyFileSync;
  const doRm = fsOps?.rm ?? rmSync;
  try {
    doRename(srcPath, destPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'EXDEV') {
      doCopy(srcPath, destPath);
      doRm(srcPath, { force: true });
      return;
    }
    throw err;
  }
}

const LINUX_DISTRO_MANAGED_PREFIXES = [
  '/usr',
  '/lib',
  '/lib64',
  '/bin',
  '/sbin',
  '/snap',
  '/var/lib/flatpak',
];

const LINUX_TARBALL_EXECUTABLE_CANDIDATES = [
  'hi0',
  'Hi0',
  'hi0-computer',
  'bin/hi0',
  'bin/hi0-computer',
];

function isUnderLinuxDistroManagedPath(normalizedPath: string): boolean {
  for (const prefix of LINUX_DISTRO_MANAGED_PREFIXES) {
    if (normalizedPath === prefix || normalizedPath.startsWith(`${prefix}/`)) {
      return true;
    }
  }
  return false;
}

function isWritablePath(pathToCheck: string): boolean {
  try {
    accessSync(pathToCheck, fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function findLinuxTarballExecutable(dirPath: string): string | null {
  let rootReal: string;
  try {
    rootReal = realpathSync(dirPath);
  } catch {
    return null;
  }
  const rootPrefix = rootReal.endsWith(sep) ? rootReal : `${rootReal}${sep}`;
  for (const rel of LINUX_TARBALL_EXECUTABLE_CANDIDATES) {
    const candidate = join(dirPath, rel);
    try {
      const lst = lstatSync(candidate);
      if (lst.isSymbolicLink() || !lst.isFile()) continue;
      const realCandidate = realpathSync(candidate);
      if (realCandidate !== rootReal && !realCandidate.startsWith(rootPrefix)) continue;
      return candidate;
    } catch {
      // Ignore inaccessible candidate
    }
  }
  return null;
}

function parseConfiguredHttpsMirrorUrl(rawMirror?: string | null): URL | null {
  const trimmed = (rawMirror ?? process.env.HI0_UPDATE_MIRROR_URL ?? '').trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  // Require HTTPS and disallow embedded credentials for custom update mirrors
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    return null;
  }
  return parsed;
}

function matchesMirrorUrl(candidate: URL, mirror: URL): boolean {
  if (candidate.protocol !== 'https:') return false;
  if (candidate.hostname.toLowerCase() !== mirror.hostname.toLowerCase()) return false;
  const candidatePort = candidate.port || '443';
  const mirrorPort = mirror.port || '443';
  if (candidatePort !== mirrorPort) return false;
  const normalizedPrefix = mirror.pathname.replace(/\/+$/, '');
  if (!normalizedPrefix || normalizedPrefix === '/') {
    return true;
  }
  return (
    candidate.pathname === normalizedPrefix ||
    candidate.pathname.startsWith(`${normalizedPrefix}/`)
  );
}

export function isAllowedUpdateDownloadUrl(
  rawUrl: string,
  options?: { allowRedirectHosts?: boolean; mirrorUrl?: string | null },
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  if (ALLOWED_UPDATE_INITIAL_HOSTS.has(host)) return true;
  if (options?.allowRedirectHosts && ALLOWED_UPDATE_REDIRECT_HOSTS.has(host)) return true;
  if (
    host === 'github.com' &&
    /^\/rowtion\/hi0(?:-computer)?\/releases\/download\//i.test(parsed.pathname)
  ) {
    return true;
  }
  const configuredMirror = parseConfiguredHttpsMirrorUrl(
    options?.mirrorUrl !== undefined ? options.mirrorUrl : process.env.HI0_UPDATE_MIRROR_URL,
  );
  if (configuredMirror && matchesMirrorUrl(parsed, configuredMirror)) {
    return true;
  }
  return false;
}

export function isValidSelfUpdateTargetApp(
  targetPath: string | null | undefined,
  platform: NodeJS.Platform = process.platform,
): targetPath is string {
  if (!targetPath) return false;
  const normalized = resolve(targetPath);
  if (platform === 'darwin') {
    if (!normalized.endsWith('.app')) return false;
    // Never try to overwrite a read-only DMG mount or macOS App Translocation mount
    if (normalized.startsWith('/Volumes/') || normalized.includes('/AppTranslocation/')) {
      return false;
    }
    return existsSync(join(normalized, 'Contents', 'Info.plist'));
  }
  if (platform === 'win32') {
    return (
      existsSync(join(normalized, 'Hi0.exe')) &&
      existsSync(join(normalized, 'runtime')) &&
      existsSync(join(normalized, WINDOWS_INNO_UNINSTALLER_FILE)) &&
      !existsSync(join(normalized, WINDOWS_PORTABLE_MARKER_FILE))
    );
  }
  if (platform === 'linux') {
    // Reject distribution-managed or system-owned locations rather than prompting for root elevation
    if (isUnderLinuxDistroManagedPath(normalized)) {
      return false;
    }
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(normalized);
    } catch {
      return false;
    }
    const parentDir = dirname(normalized);
    if (!isWritablePath(normalized) || !isWritablePath(parentDir)) {
      return false;
    }
    if (st.isFile()) {
      return /\.appimage$/i.test(normalized);
    }
    if (st.isDirectory()) {
      return findLinuxTarballExecutable(normalized) !== null;
    }
    return false;
  }
  return false;
}

function verifyLinuxAppImageElf(filePath: string): void {
  const size = statSync(filePath).size;
  if (size < 4) {
    throw new Error('Downloaded Linux AppImage is truncated');
  }
  const fd = openSync(filePath, 'r');
  try {
    const header = Buffer.alloc(4);
    readSync(fd, header, 0, 4, 0);
    if (
      header[0] !== 0x7f ||
      header[1] !== 0x45 ||
      header[2] !== 0x4c ||
      header[3] !== 0x46
    ) {
      throw new Error('Downloaded Linux AppImage is not a valid ELF executable');
    }
  } finally {
    closeSync(fd);
  }
}

export function verifyWindowsInstallerPe(exePath: string): void {
  const size = statSync(exePath).size;
  if (size < 64) {
    throw new Error('Downloaded Windows installer is truncated');
  }
  const fd = openSync(exePath, 'r');
  try {
    const header = Buffer.alloc(2);
    readSync(fd, header, 0, 2, 0);
    if (header[0] !== 0x4d || header[1] !== 0x5a) {
      throw new Error('Downloaded Windows installer is not a valid PE executable');
    }
  } finally {
    closeSync(fd);
  }
}

function escapePsSingle(value: string): string {
  return value.replace(/'/g, "''");
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

const APPLE_TEAM_ID_RE = /^[A-Z0-9]{10}$/;
const BUNDLE_IDENTIFIER_RE = /^[A-Za-z0-9.-]+$/;

const DEFAULT_MAC_GRACE_WAIT_ITERATIONS = 50;
const DEFAULT_MAC_TERM_WAIT_ITERATIONS = 100;

export function buildMacAtomicSwapScript(params: {
  stagedAppPath: string;
  targetAppPath: string;
  stagingRootDir: string;
  shellPid: number | null;
  expectedTeamId?: string;
  expectedBundleId?: string;
  graceWaitIterations?: number;
  termWaitIterations?: number;
}): string {
  const expectedTeamId = params.expectedTeamId ?? EXPECTED_APPLE_TEAM_ID;
  const expectedBundleId = params.expectedBundleId ?? EXPECTED_BUNDLE_IDENTIFIER;
  if (!APPLE_TEAM_ID_RE.test(expectedTeamId)) {
    throw new Error(`Invalid Apple Team ID for macOS update script: ${expectedTeamId}`);
  }
  if (!BUNDLE_IDENTIFIER_RE.test(expectedBundleId)) {
    throw new Error(`Invalid Bundle Identifier for macOS update script: ${expectedBundleId}`);
  }
  const graceWaitIterations = params.graceWaitIterations ?? DEFAULT_MAC_GRACE_WAIT_ITERATIONS;
  const termWaitIterations = params.termWaitIterations ?? DEFAULT_MAC_TERM_WAIT_ITERATIONS;
  if (!Number.isInteger(graceWaitIterations) || graceWaitIterations < 1) {
    throw new Error(`Invalid graceWaitIterations for macOS update script: ${graceWaitIterations}`);
  }
  if (!Number.isInteger(termWaitIterations) || termWaitIterations < 1) {
    throw new Error(`Invalid termWaitIterations for macOS update script: ${termWaitIterations}`);
  }

  const staged = shellQuote(params.stagedAppPath);
  const target = shellQuote(params.targetAppPath);
  const backup = shellQuote(`${params.targetAppPath}.hi0-prev`);
  const targetDir = shellQuote(dirname(params.targetAppPath));
  const stagingRoot = shellQuote(params.stagingRootDir);
  const teamId = shellQuote(expectedTeamId);
  const bundleId = shellQuote(expectedBundleId);
  const pid =
    typeof params.shellPid === 'number' && Number.isInteger(params.shellPid) && params.shellPid > 1
      ? String(params.shellPid)
      : '';

  return `#!/bin/sh
set -u
SHELL_PID=${shellQuote(pid)}
STAGED=${staged}
TARGET=${target}
BACKUP=${backup}
TARGET_DIR=${targetDir}
STAGING_ROOT=${stagingRoot}
EXPECTED_TEAM_ID=${teamId}
EXPECTED_BUNDLE_ID=${bundleId}
SCRIPT_PATH=$0
SCRIPT_DIR=$(dirname "$SCRIPT_PATH")

is_shell_running() {
  [ -n "$SHELL_PID" ] && kill -0 "$SHELL_PID" 2>/dev/null
}

wait_for_shell_exit() {
  max_iter=$1
  i=0
  while [ "$i" -lt "$max_iter" ]; do
    if ! is_shell_running; then
      return 0
    fi
    sleep 0.1
    i=$((i + 1))
  done
  ! is_shell_running
}

cleanup_and_recover() {
  exit_code=$?
  trap - EXIT HUP INT TERM

  if [ "$exit_code" -ne 0 ] && [ ! -e "$TARGET" ] && [ -e "$BACKUP" ]; then
    mv "$BACKUP" "$TARGET" 2>/dev/null || true
  fi

  rm -rf "$STAGING_ROOT" 2>/dev/null || true

  if [ -d "$TARGET" ] && ! is_shell_running; then
    /usr/bin/open -n "$TARGET" --args --show-window >/dev/null 2>&1 || true
  fi

  rm -f "$SCRIPT_PATH" 2>/dev/null || true
  case "$(basename "$SCRIPT_DIR")" in
    hi0-apply-*)
      rm -rf "$SCRIPT_DIR" 2>/dev/null || true
      ;;
  esac

  exit "$exit_code"
}

trap cleanup_and_recover EXIT
trap 'exit 1' HUP INT TERM

# Stage 1: Grace wait for hi0QuitForUpdate to terminate Hi0.app cleanly
if is_shell_running; then
  wait_for_shell_exit ${graceWaitIterations} || true
fi

# Stage 2: Escalate with SIGTERM and wait a second bounded window
if is_shell_running; then
  kill -TERM "$SHELL_PID" 2>/dev/null || true
  wait_for_shell_exit ${termWaitIterations} || true
fi

# Abort before mutating TARGET or prompting for administrator privileges if shell is still alive
if is_shell_running; then
  exit 1
fi

if [ ! -d "$STAGED" ]; then
  exit 1
fi

if [ -w "$TARGET_DIR" ] && [ -w "$TARGET" ]; then
  rm -rf "$BACKUP" || exit 1
  if mv "$TARGET" "$BACKUP"; then
    if mv "$STAGED" "$TARGET"; then
      rm -rf "$BACKUP"
    else
      mv "$BACKUP" "$TARGET" 2>/dev/null || true
      exit 1
    fi
  else
    exit 1
  fi
else
  /usr/bin/osascript - "$STAGED" "$TARGET" "$BACKUP" "$TARGET_DIR" "$EXPECTED_TEAM_ID" "$EXPECTED_BUNDLE_ID" <<'APPLESCRIPT' || exit 1
on run argv
  set qStaged to quoted form of (item 1 of argv)
  set qTarget to quoted form of (item 2 of argv)
  set qBackup to quoted form of (item 3 of argv)
  set qTargetDir to quoted form of (item 4 of argv)
  set qTeamId to quoted form of (item 5 of argv)
  set qBundleId to quoted form of (item 6 of argv)
  set swapCmd to "set -e" & linefeed
  set swapCmd to swapCmd & "umask 077" & linefeed
  set swapCmd to swapCmd & "STAGED=" & qStaged & linefeed
  set swapCmd to swapCmd & "TARGET=" & qTarget & linefeed
  set swapCmd to swapCmd & "BACKUP=" & qBackup & linefeed
  set swapCmd to swapCmd & "TARGET_DIR=" & qTargetDir & linefeed
  set swapCmd to swapCmd & "EXPECTED_TEAM_ID=" & qTeamId & linefeed
  set swapCmd to swapCmd & "EXPECTED_BUNDLE_ID=" & qBundleId & linefeed
  set swapCmd to swapCmd & "[ ! -L \\"$STAGED\\" ] && [ -d \\"$STAGED\\" ]" & linefeed
  set swapCmd to swapCmd & "ROOT_STAGE=$(/usr/bin/mktemp -d \\"$TARGET_DIR/.hi0-root-stage.XXXXXX\\")" & linefeed
  set swapCmd to swapCmd & "trap 'rm -rf \\"$ROOT_STAGE\\"' EXIT" & linefeed
  set swapCmd to swapCmd & "trap 'exit 1' HUP INT TERM" & linefeed
  set swapCmd to swapCmd & "chmod 700 \\"$ROOT_STAGE\\"" & linefeed
  set swapCmd to swapCmd & "chown root:wheel \\"$ROOT_STAGE\\"" & linefeed
  set swapCmd to swapCmd & "ROOT_APP=\\"$ROOT_STAGE/Hi0.app\\"" & linefeed
  set swapCmd to swapCmd & "/usr/bin/ditto \\"$STAGED\\" \\"$ROOT_APP\\"" & linefeed
  set swapCmd to swapCmd & "chown -R root:wheel \\"$ROOT_APP\\"" & linefeed
  set swapCmd to swapCmd & "[ -f \\"$ROOT_APP/Contents/Info.plist\\" ]" & linefeed
  set swapCmd to swapCmd & "/usr/bin/codesign --verify --deep --strict \\"$ROOT_APP\\"" & linefeed
  set swapCmd to swapCmd & "CS_INFO=$(/usr/bin/codesign -dvv \\"$ROOT_APP\\" 2>&1)" & linefeed
  set swapCmd to swapCmd & "printf '%s\\\\n' \\"$CS_INFO\\" | /usr/bin/grep -Fqx -- \\"Identifier=$EXPECTED_BUNDLE_ID\\"" & linefeed
  set swapCmd to swapCmd & "printf '%s\\\\n' \\"$CS_INFO\\" | /usr/bin/grep -Fqx -- \\"TeamIdentifier=$EXPECTED_TEAM_ID\\"" & linefeed
  set swapCmd to swapCmd & "/usr/sbin/spctl -a -vvv -t exec \\"$ROOT_APP\\"" & linefeed
  set swapCmd to swapCmd & "rm -rf \\"$BACKUP\\"" & linefeed
  set swapCmd to swapCmd & "mv \\"$TARGET\\" \\"$BACKUP\\"" & linefeed
  set swapCmd to swapCmd & "if mv \\"$ROOT_APP\\" \\"$TARGET\\"; then" & linefeed
  set swapCmd to swapCmd & "  rm -rf \\"$BACKUP\\"" & linefeed
  set swapCmd to swapCmd & "else" & linefeed
  set swapCmd to swapCmd & "  mv \\"$BACKUP\\" \\"$TARGET\\" 2>/dev/null || true" & linefeed
  set swapCmd to swapCmd & "  exit 1" & linefeed
  set swapCmd to swapCmd & "fi"
  do shell script swapCmd with administrator privileges
end run
APPLESCRIPT
fi

exit 0
`;
}

export function buildLinuxAtomicSwapScript(params: {
  stagedAppPath: string;
  targetAppPath: string;
  stagingRootDir: string;
  shellPid: number | null;
  targetKind: 'appimage' | 'directory';
  launchRelPath?: string | null;
}): string {
  const staged = shellQuote(params.stagedAppPath);
  const target = shellQuote(params.targetAppPath);
  const backup = shellQuote(`${params.targetAppPath}.hi0-prev`);
  const targetDir = shellQuote(dirname(params.targetAppPath));
  const stagingRoot = shellQuote(params.stagingRootDir);
  const launchTarget =
    params.targetKind === 'appimage'
      ? params.targetAppPath
      : join(params.targetAppPath, params.launchRelPath || 'hi0');
  const launchBin = shellQuote(launchTarget);
  const targetKind = shellQuote(params.targetKind);
  const pid =
    typeof params.shellPid === 'number' && Number.isInteger(params.shellPid) && params.shellPid > 1
      ? String(params.shellPid)
      : '';

  return `#!/bin/sh
set -u
SHELL_PID=${shellQuote(pid)}
STAGED=${staged}
TARGET=${target}
BACKUP=${backup}
TARGET_DIR=${targetDir}
STAGING_ROOT=${stagingRoot}
TARGET_KIND=${targetKind}
LAUNCH_BIN=${launchBin}

# Wait up to 15 seconds for the running Hi0 app to exit cleanly
if [ -n "$SHELL_PID" ]; then
  i=0
  while [ "$i" -lt 150 ]; do
    if ! kill -0 "$SHELL_PID" 2>/dev/null; then
      break
    fi
    sleep 0.1
    i=$((i + 1))
  done
fi

if [ "$TARGET_KIND" = "directory" ]; then
  if [ ! -d "$STAGED" ]; then
    exit 1
  fi
else
  if [ ! -f "$STAGED" ]; then
    exit 1
  fi
fi

# Never prompt for root elevation on Linux; require user-writable target and parent directory
if [ ! -w "$TARGET_DIR" ] || [ ! -w "$TARGET" ]; then
  exit 1
fi

rm -rf "$BACKUP"
if mv "$TARGET" "$BACKUP"; then
  if mv "$STAGED" "$TARGET"; then
    rm -rf "$BACKUP"
  else
    rm -rf "$TARGET" 2>/dev/null || true
    mv "$BACKUP" "$TARGET" 2>/dev/null || true
    exit 1
  fi
else
  exit 1
fi

if [ -f "$LAUNCH_BIN" ]; then
  chmod +x "$LAUNCH_BIN" 2>/dev/null || true
fi

rm -rf "$STAGING_ROOT" 2>/dev/null || true
if [ "\${HI0_SKIP_RELAUNCH:-0}" != "1" ] && [ -x "$LAUNCH_BIN" ]; then
  nohup "$LAUNCH_BIN" --show-window >/dev/null 2>&1 &
fi
rm -f "$0" 2>/dev/null || true
`;
}

async function defaultExecFile(
  file: string,
  args: string[],
  opts?: { timeout?: number },
): Promise<{ stdout: string; stderr: string }> {
  const res = await execFileAsync(file, args, {
    timeout: opts?.timeout ?? 60_000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  });
  return { stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
}

function defaultSpawnDetached(scriptPath: string, platform: NodeJS.Platform = process.platform): void {
  if (platform === 'win32') {
    throw new Error('Windows in-app updates must use the Rust hi0-updater.exe handoff runner');
  }
  spawnDetachedSafely(
    '/bin/sh',
    [scriptPath],
    {
      detached: true,
      stdio: 'ignore',
    },
    {
      subsystem: 'app-updater',
      operation: 'spawn-mac-update-script',
    },
  );
}

export class MacAppUpdater {
  private readonly cacheDir: string;
  private readonly targetAppPath: string | null;
  private shellPid: number | null;
  private readonly platform: NodeJS.Platform;
  private readonly expectedTeamId: string;
  private readonly expectedBundleId: string;
  private readonly fetchFn: typeof fetch;
  private readonly execFileFn: NonNullable<MacAppUpdaterOptions['execFileFn']>;
  private readonly hasCustomExecFileFn: boolean;
  private readonly spawnDetachedFn: NonNullable<MacAppUpdaterOptions['spawnDetachedFn']>;
  private readonly hasCustomSpawnDetachedFn: boolean;
  private readonly stallTimeoutMs: number;
  private readonly verifyWindowsAuthenticode: boolean;
  private readonly expectedWindowsSignerSubject: string | RegExp | null;
  private readonly expectedWindowsSignerThumbprint: string | null;
  private readonly windowsUpdateHandoffFile: string | null;
  private readonly requireLinuxManifestSignature: boolean;
  private inFlight: Promise<AppUpdateSnapshot> | null = null;
  private stagingRootDir: string | null = null;
  private stagedLinuxLaunchRelPath: string | null = null;
  private snapshot: AppUpdateSnapshot;

  constructor(options: MacAppUpdaterOptions) {
    this.cacheDir = options.cacheDir;
    this.platform = options.platform ?? process.platform;
    this.targetAppPath =
      options.targetAppPath !== undefined
        ? options.targetAppPath
        : process.env.HI0_APP_BUNDLE_PATH?.trim() ||
          (this.platform === 'linux' ? process.env.APPIMAGE?.trim() || null : null);
    const rawPid =
      options.shellPid !== undefined
        ? options.shellPid
        : process.env.HI0_SHELL_PID
          ? Number(process.env.HI0_SHELL_PID)
          : null;
    this.shellPid =
      typeof rawPid === 'number' && Number.isInteger(rawPid) && rawPid > 1 ? rawPid : null;
    this.expectedTeamId = options.expectedTeamId ?? EXPECTED_APPLE_TEAM_ID;
    this.expectedBundleId = options.expectedBundleId ?? EXPECTED_BUNDLE_IDENTIFIER;
    this.fetchFn = options.fetchFn ?? proxyFetch;
    this.execFileFn = options.execFileFn ?? defaultExecFile;
    this.hasCustomExecFileFn = Boolean(options.execFileFn);
    this.hasCustomSpawnDetachedFn = Boolean(options.spawnDetachedFn);
    this.spawnDetachedFn =
      options.spawnDetachedFn ?? ((scriptPath) => defaultSpawnDetached(scriptPath, this.platform));
    this.stallTimeoutMs = options.stallTimeoutMs ?? 30_000;
    this.verifyWindowsAuthenticode = options.verifyWindowsAuthenticode ?? this.platform === 'win32';
    this.expectedWindowsSignerSubject =
      options.expectedWindowsSignerSubject !== undefined
        ? options.expectedWindowsSignerSubject
        : (process.env.HI0_WINDOWS_SIGNER_SUBJECT?.trim() || null);
    this.expectedWindowsSignerThumbprint =
      options.expectedWindowsSignerThumbprint !== undefined
        ? (options.expectedWindowsSignerThumbprint?.trim().toUpperCase() || null)
        : (process.env.HI0_WINDOWS_SIGNER_THUMBPRINT?.trim().toUpperCase() || null);
    this.windowsUpdateHandoffFile =
      options.windowsUpdateHandoffFile !== undefined
        ? options.windowsUpdateHandoffFile?.trim() || null
        : this.platform === 'win32'
          ? process.env.HI0_WIN_UPDATE_HANDOFF_FILE?.trim() || null
          : null;
    this.requireLinuxManifestSignature = options.requireLinuxManifestSignature ?? true;
    this.snapshot = {
      phase: 'idle',
      targetVersion: null,
      downloadedBytes: 0,
      totalBytes: 0,
      percent: 0,
      speedBps: 0,
      stagedAppPath: null,
      error: null,
      updatedAt: Date.now(),
    };
  }

  setShellPid(pid: number): number {
    if (!Number.isInteger(pid) || pid <= 1) {
      throw new Error('shellPid must be an integer greater than 1');
    }
    this.shellPid = pid;
    process.env.HI0_SHELL_PID = String(pid);
    return pid;
  }

  getLinuxTargetFormat(): 'appimage' | 'tarball' | undefined {
    if (this.platform !== 'linux' || !this.targetAppPath) return undefined;
    try {
      const normalized = resolve(this.targetAppPath);
      if (!existsSync(normalized)) return undefined;
      const st = statSync(normalized);
      if (st.isFile() && /\.appimage$/i.test(normalized)) return 'appimage';
      if (st.isDirectory()) return 'tarball';
    } catch {
      // Ignore stat errors
    }
    return undefined;
  }

  getWindowsTargetFormat(): 'installer' | 'portable' | undefined {
    if (this.platform !== 'win32') return undefined;
    return isValidSelfUpdateTargetApp(this.targetAppPath, 'win32') ? 'installer' : 'portable';
  }

  canSelfUpdate(): boolean {
    if (!isValidSelfUpdateTargetApp(this.targetAppPath, this.platform)) {
      return false;
    }
    // On Windows, fail fast before downloading 100+ MB when Authenticode signing is
    // not configured (unsigned builds direct users to the GitHub Releases page).
    if (
      this.platform === 'win32' &&
      this.verifyWindowsAuthenticode &&
      !this.expectedWindowsSignerSubject &&
      !this.expectedWindowsSignerThumbprint
    ) {
      return false;
    }
    return true;
  }

  getSnapshot(): AppUpdateSnapshot {
    return { ...this.snapshot };
  }

  private update(patch: Partial<AppUpdateSnapshot>): void {
    this.snapshot = {
      ...this.snapshot,
      ...patch,
      updatedAt: Date.now(),
    };
  }

  startDownload(opts: StartAppUpdateOptions): AppUpdateSnapshot {
    if (this.inFlight) {
      return this.getSnapshot();
    }
    if (
      this.snapshot.phase === 'ready_to_restart' &&
      this.snapshot.targetVersion === opts.version &&
      this.snapshot.stagedAppPath &&
      existsSync(this.snapshot.stagedAppPath)
    ) {
      return this.getSnapshot();
    }
    this.update({
      phase: 'downloading',
      targetVersion: opts.version,
      downloadedBytes: 0,
      totalBytes: opts.sizeBytes ?? 0,
      percent: 0,
      speedBps: 0,
      stagedAppPath: null,
      error: null,
    });
    this.inFlight = this.runDownloadAndVerify(opts).finally(() => {
      this.inFlight = null;
    });
    return this.getSnapshot();
  }

  async downloadAndStage(opts: StartAppUpdateOptions): Promise<AppUpdateSnapshot> {
    if (!this.inFlight) {
      this.startDownload(opts);
    }
    return this.inFlight ?? this.getSnapshot();
  }

  private async downloadFile(url: string, destPath: string, expectedSize: number): Promise<void> {
    await downloadSingleStream({
      url,
      destPath,
      fetchFn: this.fetchFn,
      stallTimeoutMs: this.stallTimeoutMs,
      expectedSizeBytes: expectedSize,
      validateRedirectUrl: (nextUrl) =>
        isAllowedUpdateDownloadUrl(nextUrl, { allowRedirectHosts: true }),
      maxRedirects: 5,
      onProgress: ({ downloadedBytes, totalBytes, speedBps }) => {
        const effectiveTotal = totalBytes > 0 ? totalBytes : expectedSize;
        const percent =
          effectiveTotal > 0 ? Math.min(99, Math.floor((downloadedBytes / effectiveTotal) * 100)) : 0;
        this.update({
          phase: 'downloading',
          downloadedBytes,
          totalBytes: effectiveTotal,
          percent,
          speedBps,
        });
      },
    });
  }

  private async verifyWindowsInstallerSignature(exePath: string): Promise<void> {
    const escaped = escapePsSingle(exePath);
    let stdout = '';
    let stderr = '';
    let execErr: unknown = null;
    try {
      const res = await this.execFileFn(
        resolveWindowsSystem32Path(['WindowsPowerShell', 'v1.0', 'powershell.exe']),
        [
          '-NoProfile',
          '-NonInteractive',
          '-WindowStyle',
          'Hidden',
          '-Command',
          `$sig = Get-AuthenticodeSignature -FilePath '${escaped}'; if ($sig.Status -ne 'Valid' -or -not $sig.SignerCertificate) { Write-Output ('INVALID:' + $sig.Status); exit 1 }; Write-Output ('VALID:' + $sig.SignerCertificate.Thumbprint + '|' + $sig.SignerCertificate.Subject)`,
        ],
        { timeout: 30_000 },
      );
      stdout = res.stdout;
      stderr = res.stderr;
    } catch (err) {
      execErr = err;
      const errObj = err as { stdout?: unknown; stderr?: unknown; message?: unknown };
      stdout = typeof errObj?.stdout === 'string' ? errObj.stdout : '';
      stderr = typeof errObj?.stderr === 'string' ? errObj.stderr : '';
    }

    const trimmed = stdout.trim();
    if (!execErr && trimmed.startsWith('VALID:')) {
      const payload = trimmed.slice('VALID:'.length).trim();
      const pipeIdx = payload.indexOf('|');
      const thumbprint = pipeIdx >= 0 ? payload.slice(0, pipeIdx).trim().toUpperCase() : '';
      const subject = (pipeIdx >= 0 ? payload.slice(pipeIdx + 1) : payload).trim();

      const subjectMatches = this.expectedWindowsSignerSubject
        ? typeof this.expectedWindowsSignerSubject === 'string'
          ? subject.toLowerCase().includes(this.expectedWindowsSignerSubject.toLowerCase())
          : this.expectedWindowsSignerSubject.test(subject)
        : EXPECTED_WINDOWS_SIGNER_SUBJECT_PATTERNS.some((re) => re.test(subject));
      if (!subject || !subjectMatches) {
        throw new Error(
          `Windows installer Authenticode signer subject is untrusted (${subject || 'empty'}). Automatic in-app installation was blocked for security.`,
        );
      }

      if (this.expectedWindowsSignerThumbprint) {
        if (!thumbprint || thumbprint !== this.expectedWindowsSignerThumbprint) {
          throw new Error(
            `Windows installer Authenticode signer thumbprint mismatch (got ${thumbprint || 'none'}). Automatic in-app installation was blocked for security.`,
          );
        }
      }
      return;
    }

    const combined = `${trimmed}\n${stderr.trim()}\n${execErr instanceof Error ? execErr.message : ''}`;
    const invalidMatch = combined.match(/INVALID:([A-Za-z0-9_ -]+)/);
    const status = invalidMatch?.[1]?.trim() || trimmed || 'Unknown';
    if (/NotSigned/i.test(status)) {
      throw new Error(
        `Windows installer is not Authenticode-signed (NotSigned), so automatic in-app installation is blocked for security. Please download and run the installer manually from GitHub Releases (${HI0_GITHUB_RELEASES_URL}).`,
      );
    }
    throw new Error(
      `Windows installer Authenticode signature verification failed (${status}). Automatic in-app installation was blocked; please download and run the installer manually from GitHub Releases (${HI0_GITHUB_RELEASES_URL}).`,
    );
  }

  private async verifyStagedBundle(stagedAppPath: string): Promise<void> {
    if (!existsSync(join(stagedAppPath, 'Contents', 'Info.plist'))) {
      throw new Error('Staged update is missing Contents/Info.plist');
    }

    // 1. Strict deep Apple code signature verification
    await this.execFileFn('codesign', ['--verify', '--deep', '--strict', stagedAppPath], {
      timeout: 60_000,
    });

    // 2. Pin exact Bundle Identifier and Apple Developer Team Identifier (anchored per-line)
    const { stdout, stderr } = await this.execFileFn('codesign', ['-dvv', stagedAppPath], {
      timeout: 20_000,
    });
    const combined = `${stdout}\n${stderr}`;
    const expectedIdRe = new RegExp(`^Identifier=${escapeRegExp(this.expectedBundleId)}$`, 'm');
    const expectedTeamRe = new RegExp(`^TeamIdentifier=${escapeRegExp(this.expectedTeamId)}$`, 'm');
    if (!expectedIdRe.test(combined)) {
      throw new Error(`Unexpected update bundle identifier (expected ${this.expectedBundleId})`);
    }
    if (!expectedTeamRe.test(combined)) {
      throw new Error(`Unexpected update Apple Team ID (expected ${this.expectedTeamId})`);
    }

    // 3. Verify Apple Gatekeeper / Notarization acceptance
    await this.execFileFn('spctl', ['-a', '-vvv', '-t', 'exec', stagedAppPath], {
      timeout: 30_000,
    });
  }

  private async runDownloadAndVerify(opts: StartAppUpdateOptions): Promise<AppUpdateSnapshot> {
    if (!this.canSelfUpdate()) {
      this.update({
        phase: 'error',
        error: 'In-app self-update is only available from an installed Hi0 Computer app.',
      });
      return this.getSnapshot();
    }
    if (!isAllowedUpdateDownloadUrl(opts.url)) {
      this.update({
        phase: 'error',
        error: 'Update download URL is not on an allowed Hi0 release host.',
      });
      return this.getSnapshot();
    }

    if (this.platform === 'win32') {
      return this.runWindowsDownloadAndVerify(opts);
    }
    if (this.platform === 'linux') {
      return this.runLinuxDownloadAndVerify(opts);
    }

    const updatesDir = join(this.cacheDir, 'updates');
    mkdirSync(updatesDir, { recursive: true });
    const safeVersion = opts.version.replace(/[^a-zA-Z0-9._-]+/g, '_') || 'latest';
    const dmgPath = join(updatesDir, `Hi0-${safeVersion}.dmg`);
    const partPath = `${dmgPath}.part`;

    let mountDir: string | null = null;
    let stagingDir: string | null = null;

    try {
      // Reuse cached DMG if exact expected SHA-256 already matches
      let needDownload = true;
      if (opts.sha256 && existsSync(dmgPath)) {
        const existingSha = await computeFileSha256(dmgPath);
        if (existingSha === opts.sha256.toLowerCase()) {
          needDownload = false;
          const size = statSync(dmgPath).size;
          this.update({
            phase: 'verifying',
            downloadedBytes: size,
            totalBytes: size,
            percent: 100,
            speedBps: 0,
          });
        } else {
          rmSync(dmgPath, { force: true });
        }
      }

      if (needDownload) {
        rmSync(partPath, { force: true });
        await this.downloadFile(opts.url, partPath, opts.sizeBytes ?? 0);
        const finalSize = statSync(partPath).size;
        this.update({
          phase: 'verifying',
          downloadedBytes: finalSize,
          totalBytes: finalSize,
          percent: 100,
          speedBps: 0,
        });

        if (opts.sha256) {
          const actualSha = await computeFileSha256(partPath);
          if (actualSha !== opts.sha256.toLowerCase()) {
            rmSync(partPath, { force: true });
            throw new Error(
              `Update checksum mismatch (expected ${opts.sha256.slice(0, 12)}, got ${actualSha.slice(0, 12)})`,
            );
          }
        }
        renameSync(partPath, dmgPath);
      }

      // Mount DMG read-only and copy Hi0.app to clean staging directory
      mountDir = mkdtempSync(join(tmpdir(), 'hi0-dmg-mount-'));
      stagingDir = mkdtempSync(join(tmpdir(), 'hi0-app-stage-'));
      const stagedAppPath = join(stagingDir, 'Hi0.app');

      await this.execFileFn(
        'hdiutil',
        ['attach', '-nobrowse', '-readonly', '-mountpoint', mountDir, dmgPath],
        { timeout: 60_000 },
      );

      try {
        const mountedAppPath = join(mountDir, 'Hi0.app');
        if (!existsSync(mountedAppPath)) {
          throw new Error('Downloaded DMG does not contain Hi0.app');
        }
        await this.execFileFn('ditto', [mountedAppPath, stagedAppPath], { timeout: 60_000 });
      } finally {
        await this.execFileFn('hdiutil', ['detach', mountDir, '-force'], { timeout: 20_000 }).catch(
          () => null,
        );
        rmSync(mountDir, { recursive: true, force: true });
        mountDir = null;
      }

      // Verify Apple Developer ID signature, Team ID, Bundle ID, and Notarization
      await this.verifyStagedBundle(stagedAppPath);

      // Clean any previous unused staging folder
      if (this.stagingRootDir && this.stagingRootDir !== stagingDir) {
        rmSync(this.stagingRootDir, { recursive: true, force: true });
      }
      this.stagingRootDir = stagingDir;
      // Remove downloaded DMG archive once app bundle is verified and staged
      rmSync(dmgPath, { force: true });

      this.update({
        phase: 'ready_to_restart',
        stagedAppPath,
        percent: 100,
        speedBps: 0,
        error: null,
      });
      return this.getSnapshot();
    } catch (err) {
      rmSync(partPath, { force: true });
      if (mountDir) {
        await this.execFileFn('hdiutil', ['detach', mountDir, '-force'], { timeout: 15_000 }).catch(
          () => null,
        );
        rmSync(mountDir, { recursive: true, force: true });
      }
      if (stagingDir) {
        rmSync(stagingDir, { recursive: true, force: true });
      }
      const message = err instanceof Error ? err.message : String(err);
      this.update({
        phase: 'error',
        speedBps: 0,
        stagedAppPath: null,
        error: message,
      });
      return this.getSnapshot();
    }
  }

  private async runWindowsDownloadAndVerify(opts: StartAppUpdateOptions): Promise<AppUpdateSnapshot> {
    const expectedSha = opts.sha256?.trim().toLowerCase() ?? '';
    if (!/^[a-f0-9]{64}$/.test(expectedSha)) {
      this.update({
        phase: 'error',
        speedBps: 0,
        stagedAppPath: null,
        error: 'Windows self-update requires a verified SHA-256 digest in release manifest.',
      });
      return this.getSnapshot();
    }

    const updatesDir = join(this.cacheDir, 'updates');
    mkdirSync(updatesDir, { recursive: true });
    const safeVersion = opts.version.replace(/[^a-zA-Z0-9._-]+/g, '_') || 'latest';
    const cachedExePath = join(updatesDir, `Hi0-${safeVersion}-win-setup.exe`);
    const partPath = `${cachedExePath}.part`;
    let stagingDir: string | null = null;

    try {
      let needDownload = true;
      if (existsSync(cachedExePath)) {
        const existingSha = await computeFileSha256(cachedExePath);
        if (existingSha === expectedSha) {
          needDownload = false;
          const size = statSync(cachedExePath).size;
          this.update({
            phase: 'verifying',
            downloadedBytes: size,
            totalBytes: size,
            percent: 100,
            speedBps: 0,
          });
        } else {
          rmSync(cachedExePath, { force: true });
        }
      }

      if (needDownload) {
        rmSync(partPath, { force: true });
        await this.downloadFile(opts.url, partPath, opts.sizeBytes ?? 0);
        const finalSize = statSync(partPath).size;
        this.update({
          phase: 'verifying',
          downloadedBytes: finalSize,
          totalBytes: finalSize,
          percent: 100,
          speedBps: 0,
        });
        const actualSha = await computeFileSha256(partPath);
        if (actualSha !== expectedSha) {
          rmSync(partPath, { force: true });
          throw new Error(
            `Update checksum mismatch (expected ${expectedSha.slice(0, 12)}, got ${actualSha.slice(0, 12)})`,
          );
        }
        renameSync(partPath, cachedExePath);
      }

      verifyWindowsInstallerPe(cachedExePath);
      if (this.verifyWindowsAuthenticode && (process.platform === 'win32' || this.hasCustomExecFileFn)) {
        await this.verifyWindowsInstallerSignature(cachedExePath);
      }

      stagingDir = mkdtempSync(join(updatesDir, 'hi0-win-update-stage-'));
      const stagedExePath = join(stagingDir, `Hi0-${safeVersion}-setup.exe`);
      moveFileSyncWithCrossDeviceFallback(cachedExePath, stagedExePath);

      if (this.stagingRootDir && this.stagingRootDir !== stagingDir) {
        rmSync(this.stagingRootDir, { recursive: true, force: true });
      }
      this.stagingRootDir = stagingDir;

      this.update({
        phase: 'ready_to_restart',
        stagedAppPath: stagedExePath,
        percent: 100,
        speedBps: 0,
        error: null,
      });
      return this.getSnapshot();
    } catch (err) {
      rmSync(partPath, { force: true });
      if (stagingDir) {
        rmSync(stagingDir, { recursive: true, force: true });
      }
      const message = err instanceof Error ? err.message : String(err);
      this.update({
        phase: 'error',
        speedBps: 0,
        stagedAppPath: null,
        error: message,
      });
      return this.getSnapshot();
    }
  }

  private async runLinuxDownloadAndVerify(opts: StartAppUpdateOptions): Promise<AppUpdateSnapshot> {
    if (this.requireLinuxManifestSignature && opts.signatureVerified !== true) {
      this.update({
        phase: 'error',
        speedBps: 0,
        stagedAppPath: null,
        error:
          'Linux self-update requires a verified signed release manifest. Automatic installation was blocked for security.',
      });
      return this.getSnapshot();
    }

    const expectedSha = opts.sha256?.trim().toLowerCase() ?? '';
    if (!/^[a-f0-9]{64}$/.test(expectedSha)) {
      this.update({
        phase: 'error',
        speedBps: 0,
        stagedAppPath: null,
        error: 'Linux self-update requires a verified SHA-256 digest in release manifest.',
      });
      return this.getSnapshot();
    }

    const normalizedTarget = resolve(this.targetAppPath!);
    const targetIsAppImage = statSync(normalizedTarget).isFile() && /\.appimage$/i.test(normalizedTarget);

    const updatesDir = join(this.cacheDir, 'updates');
    mkdirSync(updatesDir, { recursive: true });
    const safeVersion = opts.version.replace(/[^a-zA-Z0-9._-]+/g, '_') || 'latest';
    const urlPathLower = (() => {
      try {
        return new URL(opts.url).pathname.toLowerCase();
      } catch {
        return opts.url.toLowerCase();
      }
    })();
    const isTarGz = urlPathLower.endsWith('.tar.gz') || urlPathLower.endsWith('.tgz');
    const isTar = isTarGz || urlPathLower.endsWith('.tar');
    const cachedFilename = targetIsAppImage
      ? `Hi0-${safeVersion}.AppImage`
      : isTarGz
        ? `Hi0-${safeVersion}-linux.tar.gz`
        : `Hi0-${safeVersion}-linux.tar`;
    const cachedPath = join(updatesDir, cachedFilename);
    const partPath = `${cachedPath}.part`;
    let stagingDir: string | null = null;

    try {
      let needDownload = true;
      if (existsSync(cachedPath)) {
        const existingSha = await computeFileSha256(cachedPath);
        if (existingSha === expectedSha) {
          needDownload = false;
          const size = statSync(cachedPath).size;
          this.update({
            phase: 'verifying',
            downloadedBytes: size,
            totalBytes: size,
            percent: 100,
            speedBps: 0,
          });
        } else {
          rmSync(cachedPath, { force: true });
        }
      }

      if (needDownload) {
        rmSync(partPath, { force: true });
        await this.downloadFile(opts.url, partPath, opts.sizeBytes ?? 0);
        const finalSize = statSync(partPath).size;
        this.update({
          phase: 'verifying',
          downloadedBytes: finalSize,
          totalBytes: finalSize,
          percent: 100,
          speedBps: 0,
        });
        const actualSha = await computeFileSha256(partPath);
        if (actualSha !== expectedSha) {
          rmSync(partPath, { force: true });
          throw new Error(
            `Update checksum mismatch (expected ${expectedSha.slice(0, 12)}, got ${actualSha.slice(0, 12)})`,
          );
        }
        renameSync(partPath, cachedPath);
      }

      const targetParentDir = dirname(normalizedTarget);
      try {
        stagingDir = mkdtempSync(join(targetParentDir, `.hi0-linux-update-stage-${safeVersion}-`));
      } catch {
        stagingDir = mkdtempSync(join(updatesDir, 'hi0-linux-update-stage-'));
      }
      let stagedPath: string;
      let launchRelPath: string | null = null;

      if (targetIsAppImage) {
        verifyLinuxAppImageElf(cachedPath);
        stagedPath = join(stagingDir, basename(normalizedTarget));
        moveFileSyncWithCrossDeviceFallback(cachedPath, stagedPath);
        chmodSync(stagedPath, 0o755);
      } else {
        if (!isTar) {
          throw new Error(
            'Linux directory self-update requires a .tar.gz, .tgz, or .tar release archive.',
          );
        }
        const extractDir = join(stagingDir, 'extracted');
        mkdirSync(extractDir, { recursive: true });
        const tarArgs = isTarGz
          ? ['--no-same-owner', '-xzf', cachedPath, '-C', extractDir]
          : ['--no-same-owner', '-xf', cachedPath, '-C', extractDir];
        await this.execFileFn('tar', tarArgs, { timeout: 60_000 });

        let candidateRoot = extractDir;
        if (!findLinuxTarballExecutable(candidateRoot)) {
          const entries = readdirSync(extractDir);
          if (entries.length === 1) {
            const singleChild = join(extractDir, entries[0]!);
            const childLstat = lstatSync(singleChild);
            if (!childLstat.isSymbolicLink() && childLstat.isDirectory()) {
              candidateRoot = singleChild;
            }
          }
        }
        const foundBin = findLinuxTarballExecutable(candidateRoot);
        if (!foundBin) {
          throw new Error('Extracted Linux update archive does not contain a Hi0 executable');
        }
        chmodSync(foundBin, 0o755);
        launchRelPath = foundBin.slice(candidateRoot.length + 1);
        stagedPath = candidateRoot;
        rmSync(cachedPath, { force: true });
      }

      if (this.stagingRootDir && this.stagingRootDir !== stagingDir) {
        rmSync(this.stagingRootDir, { recursive: true, force: true });
      }
      this.stagingRootDir = stagingDir;
      this.stagedLinuxLaunchRelPath = launchRelPath;

      this.update({
        phase: 'ready_to_restart',
        stagedAppPath: stagedPath,
        percent: 100,
        speedBps: 0,
        error: null,
      });
      return this.getSnapshot();
    } catch (err) {
      rmSync(partPath, { force: true });
      if (stagingDir) {
        rmSync(stagingDir, { recursive: true, force: true });
      }
      const message = err instanceof Error ? err.message : String(err);
      this.update({
        phase: 'error',
        speedBps: 0,
        stagedAppPath: null,
        error: message,
      });
      return this.getSnapshot();
    }
  }

  applyUpdateAndRestart(): AppUpdateSnapshot {
    if (!this.canSelfUpdate() || !this.targetAppPath) {
      throw new Error('In-app self-update is not available for this runtime');
    }
    if (
      this.snapshot.phase !== 'ready_to_restart' ||
      !this.snapshot.stagedAppPath ||
      !existsSync(this.snapshot.stagedAppPath) ||
      !this.stagingRootDir
    ) {
      throw new Error('No verified staged update is ready to apply');
    }

    if (this.platform === 'win32') {
      const manifest: WindowsUpdateHandoffManifest = {
        stagedExePath: this.snapshot.stagedAppPath,
        stagingRootDir: this.stagingRootDir,
        targetInstallDir: this.targetAppPath,
        shellPid: this.shellPid,
        createdAt: Date.now(),
      };
      if (this.windowsUpdateHandoffFile) {
        const handoffPath = this.windowsUpdateHandoffFile;
        mkdirSync(dirname(handoffPath), { recursive: true });
        const tmpHandoff = `${handoffPath}.tmp.${process.pid}`;
        writeFileSync(tmpHandoff, JSON.stringify(manifest), 'utf8');
        renameSync(tmpHandoff, handoffPath);
        // win-shell exclusively consumes pending-update.json on QuitForUpdate and spawns
        // hi0-updater.exe outside its Job Object; no Hub fallback timer is armed.
      } else {
        const manifestPath = join(this.stagingRootDir, 'update-handoff.json');
        writeFileSync(manifestPath, JSON.stringify(manifest), 'utf8');
        if (this.hasCustomSpawnDetachedFn) {
          this.spawnDetachedFn(manifestPath);
        } else {
          const sourceUpdater = join(this.targetAppPath, 'hi0-updater.exe');
          if (!existsSync(sourceUpdater)) {
            throw new Error(
              'Windows updater helper binary (hi0-updater.exe) is missing from the installation directory',
            );
          }
          const stagedUpdater = join(this.stagingRootDir, 'hi0-updater.exe');
          copyFileSync(sourceUpdater, stagedUpdater);
          spawnDetachedSafely(
            stagedUpdater,
            ['--manifest', manifestPath],
            {
              detached: true,
              stdio: 'ignore',
              windowsHide: true,
            },
            {
              subsystem: 'app-updater',
              operation: 'spawn-win-updater',
            },
          );
        }
      }
    } else if (this.platform === 'linux') {
      const normalizedTarget = resolve(this.targetAppPath);
      const targetKind =
        statSync(normalizedTarget).isFile() && /\.appimage$/i.test(normalizedTarget)
          ? 'appimage'
          : 'directory';
      const scriptDir = mkdtempSync(join(tmpdir(), 'hi0-apply-'));
      const scriptPath = join(scriptDir, 'apply-update.sh');
      const script = buildLinuxAtomicSwapScript({
        stagedAppPath: this.snapshot.stagedAppPath,
        targetAppPath: normalizedTarget,
        stagingRootDir: this.stagingRootDir,
        shellPid: this.shellPid,
        targetKind,
        launchRelPath: this.stagedLinuxLaunchRelPath,
      });
      writeFileSync(scriptPath, script, 'utf8');
      chmodSync(scriptPath, 0o700);
      this.spawnDetachedFn(scriptPath);
    } else {
      const scriptDir = mkdtempSync(join(tmpdir(), 'hi0-apply-'));
      const scriptPath = join(scriptDir, 'apply-update.sh');
      const script = buildMacAtomicSwapScript({
        stagedAppPath: this.snapshot.stagedAppPath,
        targetAppPath: this.targetAppPath,
        stagingRootDir: this.stagingRootDir,
        shellPid: this.shellPid,
        expectedTeamId: this.expectedTeamId,
        expectedBundleId: this.expectedBundleId,
      });
      writeFileSync(scriptPath, script, 'utf8');
      chmodSync(scriptPath, 0o700);
      this.spawnDetachedFn(scriptPath);
    }
    this.update({
      phase: 'applying',
      error: null,
    });
    return this.getSnapshot();
  }
}
