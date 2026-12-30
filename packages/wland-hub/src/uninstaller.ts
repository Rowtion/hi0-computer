import { randomBytes } from 'node:crypto';
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { DEFAULT_HI0_HUB_URL } from '@hi0/protocol';
import { EXPECTED_BUNDLE_IDENTIFIER } from './app-updater.js';
import { spawnDetachedSafely } from './emitter-lifecycle.js';
import { HostMcpRegistry, type HostMcpClientId } from './host-mcp.js';
import {
  buildHostToolEnv,
  decodeWslOutput,
  execHostCommand,
  getDefaultBaseDataDir,
  isPathEqualOrInside,
  isWindowsDriveRoot,
  normalizeComparablePath,
  type HostCommandOptions,
  type VmRuntimeKind,
} from './platform.js';
import { resolveVmRuntimeKind } from './vm-driver-factory.js';
import {
  detectWindowsWslRuntime,
  execWslCommand,
  isWslBinaryPath,
  resolveModernWslBinary,
  type WslRuntimePrecheckFn,
} from './wsl-runtime-probe.js';

export interface UninstallExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  error?: string;
}

export interface UninstallPathEntry {
  path: string;
  exists: boolean;
  bytes: number;
}

export interface UninstallPlan {
  platform: NodeJS.Platform;
  runtimeKind: VmRuntimeKind;
  vmName: string;
  imageName: string;
  containers: string[];
  images: string[];
  connectedMcpClients: Array<{
    id: HostMcpClientId;
    name: string;
    configPath: string;
  }>;
  installedSkillDirs: string[];
  appDataPaths: UninstallPathEntry[];
  workspaceDir: string | null;
  workspaceExists: boolean;
  workspaceBytes: number;
  workspaceProtectedReason: string | null;
  appBundlePath: string | null;
  appleContainerInstalled: boolean;
  appleContainerUninstallCommand: string | null;
  estimatedAppDataBytes: number;
}

export interface UninstallOptions {
  /** Stop and delete Hi0 container(s) and hi0-runtime OCI images / WSL distro (default: true). */
  removeRuntime?: boolean;
  /** Remove `hi0` MCP entries from connected AI clients and delete installed hi0-computer skills (default: true). */
  removeMcpAndSkills?: boolean;
  /** Delete Hi0 application data, caches, WebKit state, and preferences (default: true). */
  removeAppData?: boolean;
  /** Delete user's Space workspace folder (default: false — protects user deliverables). */
  removeWorkspace?: boolean;
  /** Stop Apple `container` background daemon (`container system stop`) (default: false). */
  stopContainerEngine?: boolean;
  /** Move verified macOS Hi0.app bundle to Trash and quit shell (default: false). */
  removeAppBundle?: boolean;
  /**
   * Running from an external uninstaller (e.g. Windows Inno Setup) after Hi0.exe has already stopped.
   * On Windows, removes `webview2` and `%LOCALAPPDATA%\Hi0` completely instead of preserving live WebView2 handles (default: false).
   */
  externalUninstall?: boolean;
  /** Report planned operations without modifying anything (default: false). */
  dryRun?: boolean;
}

export interface UninstallStepResult {
  id: string;
  status: 'removed' | 'skipped' | 'dry_run' | 'error';
  detail: string;
}

export interface UninstallResult {
  ok: boolean;
  dryRun: boolean;
  willQuit: boolean;
  steps: UninstallStepResult[];
  errors: string[];
  appleContainerUninstallCommand: string | null;
}

export interface UninstallerRmOptions {
  recursive?: boolean;
  force?: boolean;
  maxRetries?: number;
  retryDelay?: number;
}

export type UninstallerRmFn = (path: string, options?: UninstallerRmOptions) => void;

export interface UninstallerDeps {
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  baseDataDir?: string;
  workspaceDir?: string | null;
  vmName?: string;
  imageName?: string;
  hubUrl?: string;
  stdioCommand?: string;
  stdioScriptPath?: string;
  appBundlePath?: string | null;
  shellPid?: number | null;
  rmFn?: UninstallerRmFn;
  isPathWritableFn?: (path: string) => boolean;
  execFn?: (file: string, args: string[], timeoutMs?: number) => Promise<UninstallExecResult>;
  precheckWslRuntimeFn?: WslRuntimePrecheckFn;
  spawnDetachedCleanupFn?: (args: {
    shellPid: number | null;
    appBundlePath: string | null;
    baseDataDir: string | null;
  }) => void;
}

const DEFAULT_VM_NAME = 'hi0-computer';
const DEFAULT_IMAGE_NAME = 'hi0-runtime:v1';
const REPO_SENTINEL_FILES = ['.git', 'package.json', 'Cargo.toml', 'pyproject.toml', 'go.mod'] as const;
const WIN_ACTIVE_LOCK_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']);
const MACOS_KEYCHAIN_VAULT_ACCOUNTS = ['gemini-api-key', 'provider-secrets-v1'] as const;
const MACOS_KEYCHAIN_DELETE_TIMEOUT_MS = 10_000;
const DEFAULT_DETACHED_INITIAL_DELAY_SEC = 0.7;
const DEFAULT_DETACHED_POLL_INTERVAL_SEC = 0.25;
const DEFAULT_DETACHED_GRACEFUL_ITERATIONS = 64; // 64 * 0.25s = 16s (> 9s mac-shell teardown)
const DEFAULT_DETACHED_KILL_WAIT_ITERATIONS = 20; // 20 * 0.25s = 5s post-SIGKILL wait

export function makeDefaultExecFn(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  execFileFn: (
    file: string,
    args: readonly string[],
    options?: HostCommandOptions,
  ) => Promise<{ stdout: string | Buffer; stderr: string | Buffer }> = execHostCommand,
): (file: string, args: string[], timeoutMs?: number) => Promise<UninstallExecResult> {
  const toolEnv = buildHostToolEnv(env, platform);
  return async (file, args, timeoutMs = 15_000): Promise<UninstallExecResult> => {
    const isWsl = platform === 'win32' && isWslBinaryPath(file);
    const resolvedFile =
      isWsl && file.trim().toLowerCase() === 'wsl.exe' ? resolveModernWslBinary(env) : file;

    if (isWsl) {
      try {
        const { stdout, stderr } = await execWslCommand(resolvedFile, args, {
          timeoutMs,
          env: toolEnv,
          execFileFn,
        });
        return {
          ok: true,
          stdout: stdout.trim(),
          stderr: stderr.trim(),
        };
      } catch (err: unknown) {
        const e = err as {
          stdout?: Buffer | string;
          stderr?: Buffer | string;
          message?: string;
          code?: string | number | null;
        };
        return {
          ok: false,
          stdout: decodeWslOutput(e?.stdout ?? '').trim(),
          stderr: decodeWslOutput(e?.stderr ?? '').trim(),
          error:
            e?.code === 'ENOENT'
              ? `${resolvedFile} not found`
              : decodeWslOutput(e?.message ?? String(err)).trim(),
        };
      }
    }

    try {
      const { stdout, stderr } = await execFileFn(resolvedFile, args, {
        timeout: timeoutMs,
        env: toolEnv,
        windowsHide: true,
      });
      return {
        ok: true,
        stdout: String(stdout ?? '').trim(),
        stderr: String(stderr ?? '').trim(),
      };
    } catch (err: unknown) {
      const e = err as {
        stdout?: Buffer | string;
        stderr?: Buffer | string;
        message?: string;
        code?: string;
      };
      return {
        ok: false,
        stdout: String(e?.stdout ?? '').trim(),
        stderr: String(e?.stderr ?? '').trim(),
        error: e?.code === 'ENOENT' ? `${resolvedFile} not found` : (e?.message ?? String(err)),
      };
    }
  };
}

function lstatSafe(p: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
}

function computeDirBytesBounded(targetPath: string, maxEntries = 4000): number {
  const st = lstatSafe(targetPath);
  if (!st || st.isSymbolicLink()) return 0;
  if (st.isFile()) return Number(st.size);
  if (!st.isDirectory()) return 0;

  let total = 0;
  let seen = 0;
  const stack = [targetPath];
  while (stack.length > 0 && seen < maxEntries) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      seen += 1;
      if (seen > maxEntries) break;
      if (entry.isSymbolicLink()) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        const fst = lstatSafe(full);
        if (fst) total += Number(fst.size);
      }
    }
  }
  return total;
}

function isWindowsLockError(err: unknown, platform: NodeJS.Platform): boolean {
  if ((platform !== 'win32' && process.platform !== 'win32') || !err || typeof err !== 'object') {
    return false;
  }
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' && WIN_ACTIVE_LOCK_CODES.has(code);
}

/**
 * Inspect an app data entry for uninstall accounting. On Windows, ignores the
 * live WebView2 profile folder (`webview2/`) inside primary `%LOCALAPPDATA%\Hi0`
 * while Hi0.exe is running (unless `externalUninstall` is active, where Inno Setup
 * has already stopped `Hi0.exe`).
 */
function inspectAppDataEntry(
  targetPath: string,
  options: { platform: NodeJS.Platform; isPrimaryBaseDataDir: boolean; externalUninstall?: boolean },
): UninstallPathEntry {
  const st = lstatSafe(targetPath);
  if (!st || st.isSymbolicLink()) {
    return { path: targetPath, exists: false, bytes: 0 };
  }
  if (
    options.platform === 'win32' &&
    options.isPrimaryBaseDataDir &&
    !options.externalUninstall &&
    st.isDirectory()
  ) {
    let entries;
    try {
      entries = readdirSync(targetPath, { withFileTypes: true });
    } catch {
      return { path: targetPath, exists: true, bytes: 0 };
    }
    let hasRemovable = false;
    let bytes = 0;
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.name.toLowerCase() === 'webview2') continue;
      hasRemovable = true;
      bytes += computeDirBytesBounded(join(targetPath, entry.name));
    }
    return { path: targetPath, exists: hasRemovable, bytes };
  }
  return {
    path: targetPath,
    exists: true,
    bytes: computeDirBytesBounded(targetPath),
  };
}

/**
 * Remove an app data directory tree cleanly while:
 * - Never following symlinks;
 * - Preserving active top-level directories listed in `preserveTopLevelNames`
 *   (e.g. `webview2` while `Hi0.exe` / Edge WebView2 is still open);
 * - On Windows (`EBUSY` / `EPERM` / `EACCES` / `ENOTEMPTY`), descending entry-by-entry
 *   so every unlocked file inside a directory is deleted and only active file handles skip safely.
 */
export function removeAppDataTree(
  targetPath: string,
  options?: {
    platform?: NodeJS.Platform;
    preserveTopLevelNames?: ReadonlySet<string>;
    rmFn?: UninstallerRmFn;
  },
): void {
  const platform = options?.platform ?? process.platform;
  const rmFn = options?.rmFn ?? rmSync;
  const preserve = options?.preserveTopLevelNames
    ? new Set(Array.from(options.preserveTopLevelNames, (s) => s.toLowerCase()))
    : null;

  const st = lstatSafe(targetPath);
  if (!st || st.isSymbolicLink()) return;

  const removeEntryResilient = (entryPath: string): void => {
    const est = lstatSafe(entryPath);
    if (!est || est.isSymbolicLink()) return;
    try {
      rmFn(entryPath, { recursive: true, force: true, maxRetries: 2, retryDelay: 60 });
      return;
    } catch (err) {
      if (!isWindowsLockError(err, platform)) {
        throw err;
      }
      if (!est.isDirectory()) {
        return; // Active file handle held by running Windows process (skip cleanly)
      }
      let children;
      try {
        children = readdirSync(entryPath, { withFileTypes: true });
      } catch {
        return;
      }
      for (const child of children) {
        if (child.isSymbolicLink()) continue;
        removeEntryResilient(join(entryPath, child.name));
      }
      try {
        rmFn(entryPath, { recursive: true, force: true });
      } catch (dirErr) {
        if (!isWindowsLockError(dirErr, platform)) {
          throw dirErr;
        }
      }
    }
  };

  if (!st.isDirectory() || !preserve || preserve.size === 0) {
    removeEntryResilient(targetPath);
    return;
  }

  let children;
  try {
    children = readdirSync(targetPath, { withFileTypes: true });
  } catch (err) {
    if (isWindowsLockError(err, platform)) return;
    throw err;
  }
  let preservedAny = false;
  for (const child of children) {
    if (child.isSymbolicLink()) continue;
    if (preserve.has(child.name.toLowerCase())) {
      preservedAny = true;
      continue;
    }
    removeEntryResilient(join(targetPath, child.name));
  }
  if (!preservedAny) {
    try {
      rmFn(targetPath, { recursive: true, force: true });
    } catch (err) {
      if (!isWindowsLockError(err, platform)) {
        throw err;
      }
    }
  }
}

/**
 * Guardrail preventing accidental deletion of home directories, filesystem roots,
 * symlinks, or source repositories (crucial on macOS case-insensitive APFS where
 * `$HOME/Hi0` aliases `$HOME/hi0`).
 */
export function getWorkspaceProtectionReason(
  workspaceDir: string | null | undefined,
  homeDir: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (!workspaceDir || !workspaceDir.trim()) return 'No workspace directory configured';
  const absTarget = resolve(workspaceDir);
  const absHome = resolve(homeDir);
  const normTarget = normalizeComparablePath(absTarget, platform);
  const normHome = normalizeComparablePath(absHome, platform);

  if (normTarget === '/' || isWindowsDriveRoot(absTarget)) {
    return 'Refusing to delete a filesystem root';
  }
  if (normTarget === normHome || isPathEqualOrInside(absHome, absTarget, platform)) {
    return 'Refusing to delete your home directory or a parent of it';
  }
  const forbiddenExact = new Set(
    [
      join(absHome, 'Desktop'),
      join(absHome, 'Documents'),
      join(absHome, 'Downloads'),
      join(absHome, 'Library'),
      '/Applications',
      '/Users',
      '/tmp',
    ].map((p) => normalizeComparablePath(p, platform)),
  );
  if (forbiddenExact.has(normTarget)) {
    return 'Refusing to delete a protected system or user directory';
  }

  const st = lstatSafe(absTarget);
  if (st?.isSymbolicLink()) {
    return 'Refusing to delete a symlinked workspace path';
  }
  if (st?.isDirectory()) {
    for (const sentinel of REPO_SENTINEL_FILES) {
      if (existsSync(join(absTarget, sentinel))) {
        return `Workspace contains source-repository marker (${sentinel}); delete manually if intended`;
      }
    }
  }
  return null;
}

export function resolveRemovableMacAppBundle(
  candidatePath: string | null | undefined,
  homeDir: string,
  platform: NodeJS.Platform = process.platform,
  options?: { searchSystemApplications?: boolean },
): string | null {
  if (platform !== 'darwin') return null;
  if (candidatePath === null) return null;
  const searchSystemApplications = options?.searchSystemApplications ?? true;
  const candidates = candidatePath?.trim()
    ? [candidatePath.trim()]
    : [
        ...(searchSystemApplications ? ['/Applications/Hi0.app'] : []),
        join(homeDir, 'Applications', 'Hi0.app'),
      ];

  for (const raw of candidates) {
    const abs = resolve(raw);
    if (!abs.endsWith('.app')) continue;
    if (abs.startsWith('/Volumes/') || abs.includes('/AppTranslocation/')) continue;
    // Never trash a build artifact inside a source checkout (e.g. .../dist/Hi0.app)
    const parentName = basename(dirname(abs)).toLowerCase();
    if (parentName === 'dist' || parentName === 'build') continue;

    const st = lstatSafe(abs);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
    const plistPath = join(abs, 'Contents', 'Info.plist');
    if (!existsSync(plistPath)) continue;
    try {
      const plist = readFileSync(plistPath, 'utf8');
      if (plist.includes(EXPECTED_BUNDLE_IDENTIFIER)) {
        return abs;
      }
    } catch {
      // Ignore unreadable plist
    }
  }
  return null;
}

export function resolveHostAppDataPaths(options: {
  platform: NodeJS.Platform;
  homeDir: string;
  baseDataDir: string;
  env?: NodeJS.ProcessEnv;
}): string[] {
  const { platform, homeDir, baseDataDir } = options;
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (p: string) => {
    const abs = resolve(p);
    const key = normalizeComparablePath(abs, platform);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(abs);
    }
  };

  push(baseDataDir);
  if (platform === 'darwin') {
    push(join(homeDir, 'Library', 'Logs', 'Hi0'));
    push(join(homeDir, 'Library', 'Caches', 'Hi0'));
    push(join(homeDir, 'Library', 'Caches', EXPECTED_BUNDLE_IDENTIFIER));
    push(join(homeDir, 'Library', 'WebKit', EXPECTED_BUNDLE_IDENTIFIER));
    push(join(homeDir, 'Library', 'HTTPStorages', EXPECTED_BUNDLE_IDENTIFIER));
    push(join(homeDir, 'Library', 'Preferences', `${EXPECTED_BUNDLE_IDENTIFIER}.plist`));
    push(join(homeDir, 'Library', 'Saved Application State', `${EXPECTED_BUNDLE_IDENTIFIER}.savedState`));
  } else if (platform === 'win32') {
    const localAppData = options.env?.LOCALAPPDATA?.trim() || join(homeDir, 'AppData', 'Local');
    push(join(localAppData, 'Hi0Computer'));
  } else if (platform === 'linux') {
    const xdgCache = options.env?.XDG_CACHE_HOME || join(homeDir, '.cache');
    push(join(xdgCache, 'hi0'));
  }
  return out;
}

function resolveInstalledSkillDirs(homeDir: string): string[] {
  const candidates = [
    join(homeDir, '.agents', 'skills', 'hi0-computer'),
    join(homeDir, '.claude', 'skills', 'hi0-computer'),
    join(homeDir, '.codex', 'skills', 'hi0-computer'),
  ];
  return candidates.filter((dir) => {
    const st = lstatSafe(dir);
    return Boolean(st && !st.isSymbolicLink() && st.isDirectory());
  });
}

function isManagedHi0Image(imageRef: string): boolean {
  const trimmed = imageRef.trim();
  if (!trimmed) return false;
  const lastSlash = trimmed.lastIndexOf('/');
  const leaf = lastSlash >= 0 ? trimmed.slice(lastSlash + 1) : trimmed;
  return /^(?:hi0-runtime|hi0-snapshot|hi0-rollback)(?:[:@]|$)/i.test(leaf);
}

function hasExplicitImageTagOrDigest(name: string): boolean {
  const lastSlash = name.lastIndexOf('/');
  const leaf = lastSlash >= 0 ? name.slice(lastSlash + 1) : name;
  return leaf.includes(':') || leaf.includes('@');
}

function parseAppleContainerIds(listStdout: string, vmName: string): string[] {
  const ids = new Set<string>();
  const targetLower = vmName.toLowerCase();
  const targetSlotPrefix = `${targetLower}-slot-`;
  const defaultSlotPrefix = 'hi0-computer-slot-';
  for (const line of listStdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^ID\s+/i.test(trimmed)) continue;
    const cols = trimmed.split(/\s+/);
    const id = cols[0] ?? '';
    const idLower = id.toLowerCase();
    const image = cols[1] ?? '';
    if (
      idLower === targetLower ||
      idLower.startsWith(targetSlotPrefix) ||
      idLower === 'hi0-computer' ||
      idLower.startsWith(defaultSlotPrefix) ||
      isManagedHi0Image(image)
    ) {
      ids.add(id);
    }
  }
  return Array.from(ids);
}

function parseAppleContainerImages(imageLsStdout: string): string[] {
  const refs = new Set<string>();
  for (const line of imageLsStdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^NAME(?:\s+|$)/i.test(trimmed)) continue;
    const cols = trimmed.split(/\s+/);
    const name = cols[0] ?? '';
    const tag = cols[1] ?? '';
    const ref = hasExplicitImageTagOrDigest(name)
      ? name.replace(/:<none>$/i, '')
      : tag && tag !== '<none>'
        ? `${name}:${tag}`
        : name;
    if (!isManagedHi0Image(ref)) continue;
    refs.add(ref);
  }
  return Array.from(refs);
}

function parseDockerContainerIds(stdout: string, vmName: string): string[] {
  const ids = new Set<string>();
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const [name, image] = trimmed.split('\t');
    if (
      name === vmName ||
      name === 'hi0-computer' ||
      (image && /hi0-runtime/i.test(image))
    ) {
      ids.add(name);
    }
  }
  return Array.from(ids);
}

function parseDockerImageRefs(stdout: string): string[] {
  const refs = new Set<string>();
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || !/hi0-runtime/i.test(trimmed)) continue;
    refs.add(trimmed);
  }
  return Array.from(refs);
}

interface DetachedMacCleanupScriptOptions {
  initialDelaySec?: number;
  pollIntervalSec?: number;
  gracefulIterations?: number;
  killWaitIterations?: number;
  osascriptPath?: string;
}

function shellToken(value: string): string {
  if (/^[A-Za-z0-9_./-]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function isMacAppBundleDirectlyWritable(
  appBundlePath: string,
  isPathWritableFn?: (path: string) => boolean,
): boolean {
  const check =
    isPathWritableFn ??
    ((targetPath: string) => {
      try {
        accessSync(targetPath, fsConstants.W_OK);
        return true;
      } catch {
        return false;
      }
    });
  return check(appBundlePath) && check(dirname(appBundlePath));
}

function resolveMacKeychainVaultHelperPath(
  env: NodeJS.ProcessEnv,
  appBundlePath: string | null,
): string | null {
  const candidates: string[] = [];
  const envHelper = env.HI0_SECRET_VAULT_HELPER?.trim();
  if (envHelper) {
    candidates.push(envHelper);
  }
  if (appBundlePath) {
    candidates.push(join(appBundlePath, 'Contents', 'MacOS', 'Hi0'));
  }
  for (const candidate of candidates) {
    const st = lstatSafe(candidate);
    if (st && !st.isSymbolicLink() && st.isFile()) {
      return candidate;
    }
  }
  return null;
}

export function buildDetachedMacCleanupScript(
  options: DetachedMacCleanupScriptOptions = {},
): string {
  const initialDelaySec =
    typeof options.initialDelaySec === 'number' &&
    Number.isFinite(options.initialDelaySec) &&
    options.initialDelaySec >= 0
      ? options.initialDelaySec
      : DEFAULT_DETACHED_INITIAL_DELAY_SEC;
  const pollIntervalSec =
    typeof options.pollIntervalSec === 'number' &&
    Number.isFinite(options.pollIntervalSec) &&
    options.pollIntervalSec > 0
      ? options.pollIntervalSec
      : DEFAULT_DETACHED_POLL_INTERVAL_SEC;
  const gracefulIterations =
    typeof options.gracefulIterations === 'number' &&
    Number.isInteger(options.gracefulIterations) &&
    options.gracefulIterations >= 1
      ? options.gracefulIterations
      : DEFAULT_DETACHED_GRACEFUL_ITERATIONS;
  const killWaitIterations =
    typeof options.killWaitIterations === 'number' &&
    Number.isInteger(options.killWaitIterations) &&
    options.killWaitIterations >= 0
      ? options.killWaitIterations
      : DEFAULT_DETACHED_KILL_WAIT_ITERATIONS;
  const osascriptBin = shellToken(options.osascriptPath?.trim() || '/usr/bin/osascript');

  return [
    '#!/bin/sh',
    'SHELL_PID="$1"',
    'APP_BUNDLE="$2"',
    'DATA_DIR="$3"',
    'SELF="$4"',
    `sleep ${initialDelaySec}`,
    'if [ -n "$SHELL_PID" ] && [ "$SHELL_PID" -gt 1 ] 2>/dev/null; then',
    '  kill -TERM "$SHELL_PID" 2>/dev/null || true',
    '  i=0',
    `  while [ "$i" -lt ${gracefulIterations} ]; do`,
    '    kill -0 "$SHELL_PID" 2>/dev/null || break',
    `    sleep ${pollIntervalSec}`,
    '    i=$((i + 1))',
    '  done',
    '  if kill -0 "$SHELL_PID" 2>/dev/null; then',
    '    kill -KILL "$SHELL_PID" 2>/dev/null || true',
    '    k=0',
    `    while [ "$k" -lt ${killWaitIterations} ]; do`,
    '      kill -0 "$SHELL_PID" 2>/dev/null || break',
    `      sleep ${pollIntervalSec}`,
    '      k=$((k + 1))',
    '    done',
    '  fi',
    '  if kill -0 "$SHELL_PID" 2>/dev/null; then',
    '    rm -f "$SELF" 2>/dev/null || true',
    '    exit 1',
    '  fi',
    'fi',
    'STATUS=0',
    'if [ -n "$DATA_DIR" ] && [ -d "$DATA_DIR" ] && [ ! -L "$DATA_DIR" ]; then',
    '  rm -rf "$DATA_DIR" || STATUS=1',
    'fi',
    'if [ -n "$APP_BUNDLE" ] && [ -d "$APP_BUNDLE" ] && [ ! -L "$APP_BUNDLE" ]; then',
    '  APP_PARENT=$(dirname "$APP_BUNDLE")',
    '  TRASH_DIR="$HOME/.Trash"',
    '  TRASH_DEST="$TRASH_DIR/Hi0-$(date +%s)-$$.app"',
    '  if [ ! -e "$TRASH_DIR" ] && [ ! -L "$TRASH_DIR" ]; then',
    '    mkdir -p "$TRASH_DIR" || STATUS=1',
    '  fi',
    '  if [ -w "$APP_PARENT" ] && [ -w "$APP_BUNDLE" ] && [ -d "$TRASH_DIR" ] && [ ! -L "$TRASH_DIR" ] && [ -w "$TRASH_DIR" ] && [ ! -e "$TRASH_DEST" ] && [ ! -L "$TRASH_DEST" ]; then',
    '    mv "$APP_BUNDLE" "$TRASH_DEST" || STATUS=1',
    '  else',
    `    ${osascriptBin} - "$APP_BUNDLE" "$TRASH_DIR" "$TRASH_DEST" <<'APPLESCRIPT' || STATUS=1`,
    'on run argv',
    '  set qApp to quoted form of (item 1 of argv)',
    '  set qTrashDir to quoted form of (item 2 of argv)',
    '  set qTrashDest to quoted form of (item 3 of argv)',
    '  set trashCmd to "set -e" & linefeed',
    '  set trashCmd to trashCmd & "APP_BUNDLE=" & qApp & linefeed',
    '  set trashCmd to trashCmd & "TRASH_DIR=" & qTrashDir & linefeed',
    '  set trashCmd to trashCmd & "TRASH_DEST=" & qTrashDest & linefeed',
    '  set trashCmd to trashCmd & "case \\"$APP_BUNDLE\\" in *.app) ;; *) exit 1 ;; esac" & linefeed',
    '  set trashCmd to trashCmd & "[ ! -L \\"$APP_BUNDLE\\" ] && [ -d \\"$APP_BUNDLE\\" ]" & linefeed',
    '  set trashCmd to trashCmd & "[ ! -L \\"$TRASH_DIR\\" ] && [ -d \\"$TRASH_DIR\\" ]" & linefeed',
    '  set trashCmd to trashCmd & "[ ! -e \\"$TRASH_DEST\\" ] && [ ! -L \\"$TRASH_DEST\\" ]" & linefeed',
    '  set trashCmd to trashCmd & "mv \\"$APP_BUNDLE\\" \\"$TRASH_DEST\\"" & linefeed',
    '  do shell script trashCmd with administrator privileges',
    'end run',
    'APPLESCRIPT',
    '  fi',
    'fi',
    'rm -f "$SELF" 2>/dev/null || true',
    'exit "$STATUS"',
    '',
  ].join('\n');
}

function defaultSpawnDetachedMacCleanup(args: {
  shellPid: number | null;
  appBundlePath: string | null;
  baseDataDir: string | null;
}): void {
  const scriptPath = join(
    tmpdir(),
    `hi0-uninstall-${process.pid}-${randomBytes(12).toString('hex')}.sh`,
  );
  const script = buildDetachedMacCleanupScript();
  writeFileSync(scriptPath, script, { flag: 'wx', mode: 0o700 });
  spawnDetachedSafely(
    '/bin/sh',
    [
      scriptPath,
      args.shellPid ? String(args.shellPid) : '',
      args.appBundlePath ?? '',
      args.baseDataDir ?? '',
      scriptPath,
    ],
    {
      detached: true,
      stdio: 'ignore',
    },
    {
      subsystem: 'uninstaller',
      operation: 'spawn-mac-uninstall-script',
    },
  );
}

async function inspectUninstallPlanInternal(
  deps: UninstallerDeps = {},
  options: Pick<UninstallOptions, 'externalUninstall'> = {},
): Promise<{ plan: UninstallPlan; wslBin: string }> {
  const externalUninstall = Boolean(options.externalUninstall);
  const platform = deps.platform ?? process.platform;
  const homeDir = deps.homeDir ?? homedir();
  const env = deps.env ?? process.env;
  const runtimeKind = resolveVmRuntimeKind({ runtime: env.HI0_VM_RUNTIME, platform });
  const vmName = deps.vmName ?? env.HI0_VM_NAME ?? DEFAULT_VM_NAME;
  const imageName = deps.imageName ?? env.HI0_VM_IMAGE ?? DEFAULT_IMAGE_NAME;
  const baseDataDir =
    deps.baseDataDir ??
    env.HI0_DATA_DIR ??
    getDefaultBaseDataDir({ platform, homeDir });
  const hubUrl = (deps.hubUrl ?? env.HI0_HUB_URL ?? DEFAULT_HI0_HUB_URL).replace(/\/+$/, '');
  const execFn = deps.execFn ?? makeDefaultExecFn(platform, env);

  let containers: string[] = [];
  let images: string[] = [];
  let appleContainerInstalled = false;
  let appleContainerUninstallCommand: string | null = null;
  let wslBin = 'wsl.exe';

  if (runtimeKind === 'apple-container') {
    const ver = await execFn('container', ['--version'], 5_000);
    appleContainerInstalled = ver.ok;
    if (ver.ok) {
      const [cRes, iRes] = await Promise.all([
        execFn('container', ['list', '-a'], 6_000),
        execFn('container', ['image', 'ls'], 6_000),
      ]);
      if (cRes.ok) containers = parseAppleContainerIds(cRes.stdout, vmName);
      if (iRes.ok) images = parseAppleContainerImages(iRes.stdout);
      appleContainerUninstallCommand = existsSync('/usr/local/bin/uninstall-container.sh')
        ? 'sudo /usr/local/bin/uninstall-container.sh -d'
        : 'brew uninstall --cask container';
    }
  } else if (runtimeKind === 'wsl2') {
    let canQueryWsl = true;
    if (deps.precheckWslRuntimeFn || (platform === 'win32' && !deps.execFn)) {
      const precheck = await (deps.precheckWslRuntimeFn
        ? deps.precheckWslRuntimeFn()
        : detectWindowsWslRuntime(env));
      if (!precheck.hasModernWsl && !precheck.hasLegacyWin10Kernel) {
        canQueryWsl = false;
      } else if (precheck.modernWslExePath) {
        wslBin = precheck.modernWslExePath;
      }
    }
    if (canQueryWsl) {
      const list = await execFn(wslBin, ['-l', '-q'], 6_000);
      if (list.ok) {
        const distros = decodeWslOutput(list.stdout)
          .split(/\r?\n/)
          .map((s) => s.replace(/^\uFEFF/, '').trim())
          .filter(Boolean);
        const vmLower = vmName.toLowerCase();
        containers = distros.filter((d) => {
          const lower = d.toLowerCase();
          return (
            lower === vmLower ||
            lower.startsWith(`${vmLower}-`) ||
            lower === 'hi0-computer' ||
            lower === 'hi0computer' ||
            lower.startsWith('hi0computer-') ||
            lower === 'hi0-space'
          );
        });
      }
    }
  } else {
    const bin = runtimeKind === 'podman' ? 'podman' : 'docker';
    const [cRes, iRes] = await Promise.all([
      execFn(bin, ['ps', '-a', '--format', '{{.Names}}\t{{.Image}}'], 6_000),
      execFn(bin, ['images', '--format', '{{.Repository}}:{{.Tag}}'], 6_000),
    ]);
    if (cRes.ok) containers = parseDockerContainerIds(cRes.stdout, vmName);
    if (iRes.ok) images = parseDockerImageRefs(iRes.stdout);
  }

  const registry = new HostMcpRegistry({
    homeDir,
    hubUrl,
    stdioCommand: deps.stdioCommand ?? process.execPath,
    stdioScriptPath: deps.stdioScriptPath ?? '',
  });
  const connectedMcpClients = registry
    .listClients()
    .filter((c) => c.connected || registry.hasAnyInstalledEntry(c.id))
    .map((c) => ({ id: c.id, name: c.name, configPath: c.configPath }));

  const installedSkillDirs = resolveInstalledSkillDirs(homeDir);
  const appDataPaths = resolveHostAppDataPaths({ platform, homeDir, baseDataDir, env }).map(
    (p, idx) =>
      inspectAppDataEntry(p, {
        platform,
        isPrimaryBaseDataDir: idx === 0,
        externalUninstall,
      }),
  );
  const estimatedAppDataBytes = appDataPaths.reduce((sum, item) => sum + item.bytes, 0);

  let configuredWorkspaceDir = deps.workspaceDir?.trim() || null;
  if (deps.workspaceDir === undefined) {
    const spaceConfigFile = join(baseDataDir, 'space.json');
    if (existsSync(spaceConfigFile)) {
      try {
        const parsed = JSON.parse(readFileSync(spaceConfigFile, 'utf8')) as { spaceDir?: unknown };
        if (typeof parsed.spaceDir === 'string' && parsed.spaceDir.trim()) {
          configuredWorkspaceDir = parsed.spaceDir.trim();
        }
      } catch {
        // Ignore unreadable space.json
      }
    }
  }
  const workspaceDir = configuredWorkspaceDir ? resolve(configuredWorkspaceDir) : null;
  const workspaceSt = workspaceDir ? lstatSafe(workspaceDir) : null;
  const workspaceExists = Boolean(workspaceSt && !workspaceSt.isSymbolicLink());
  const workspaceProtectedReason = workspaceDir
    ? getWorkspaceProtectionReason(workspaceDir, homeDir, platform)
    : 'No workspace directory configured';
  const workspaceBytes = workspaceExists && workspaceDir ? computeDirBytesBounded(workspaceDir) : 0;

  const explicitBundleCandidate =
    deps.appBundlePath !== undefined ? deps.appBundlePath : env.HI0_APP_BUNDLE_PATH;
  const appBundlePath = resolveRemovableMacAppBundle(
    explicitBundleCandidate,
    homeDir,
    platform,
    { searchSystemApplications: deps.homeDir === undefined },
  );

  return {
    plan: {
      platform,
      runtimeKind,
      vmName,
      imageName,
      containers,
      images,
      connectedMcpClients,
      installedSkillDirs,
      appDataPaths,
      workspaceDir,
      workspaceExists,
      workspaceBytes,
      workspaceProtectedReason,
      appBundlePath,
      appleContainerInstalled,
      appleContainerUninstallCommand,
      estimatedAppDataBytes,
    },
    wslBin,
  };
}

export async function inspectUninstallPlan(
  deps: UninstallerDeps = {},
  options: Pick<UninstallOptions, 'externalUninstall'> = {},
): Promise<UninstallPlan> {
  const { plan } = await inspectUninstallPlanInternal(deps, options);
  return plan;
}

export async function executeUninstall(
  options: UninstallOptions = {},
  deps: UninstallerDeps = {},
): Promise<UninstallResult> {
  const removeRuntime = options.removeRuntime ?? true;
  const removeMcpAndSkills = options.removeMcpAndSkills ?? true;
  const removeAppData = options.removeAppData ?? true;
  const removeWorkspace = options.removeWorkspace ?? false;
  const stopContainerEngine = options.stopContainerEngine ?? false;
  const removeAppBundle = options.removeAppBundle ?? false;
  const externalUninstall = Boolean(options.externalUninstall);
  const dryRun = Boolean(options.dryRun);

  const platform = deps.platform ?? process.platform;
  const homeDir = deps.homeDir ?? homedir();
  const env = deps.env ?? process.env;
  const hubUrl = (deps.hubUrl ?? env.HI0_HUB_URL ?? DEFAULT_HI0_HUB_URL).replace(/\/+$/, '');
  const execFn = deps.execFn ?? makeDefaultExecFn(platform, env);
  const { plan, wslBin } = await inspectUninstallPlanInternal(deps, { externalUninstall });

  const steps: UninstallStepResult[] = [];
  const errors: string[] = [];

  // 1. Containers & runtime images / WSL distro
  if (removeRuntime) {
    if (plan.runtimeKind === 'apple-container') {
      if (plan.containers.length === 0) {
        steps.push({ id: 'runtime-containers', status: 'skipped', detail: 'No Hi0 containers found' });
      } else if (dryRun) {
        steps.push({
          id: 'runtime-containers',
          status: 'dry_run',
          detail: `Would stop & delete containers: ${plan.containers.join(', ')}`,
        });
      } else {
        const containerErrors: string[] = [];
        for (const id of plan.containers) {
          await execFn('container', ['stop', '-t', '5', id], 15_000);
          const del = await execFn('container', ['delete', '--force', id], 15_000);
          if (!del.ok) {
            containerErrors.push(`Failed to delete container ${id}: ${del.error || del.stderr}`);
          }
        }
        if (containerErrors.length > 0) errors.push(...containerErrors);
        steps.push({
          id: 'runtime-containers',
          status: containerErrors.length > 0 ? 'error' : 'removed',
          detail:
            containerErrors.length > 0
              ? `Container removal errors: ${containerErrors.join('; ')}`
              : `Removed containers: ${plan.containers.join(', ')}`,
        });
      }

      if (plan.images.length === 0) {
        steps.push({ id: 'runtime-images', status: 'skipped', detail: 'No Hi0 images found' });
      } else if (dryRun) {
        steps.push({
          id: 'runtime-images',
          status: 'dry_run',
          detail: `Would delete images: ${plan.images.join(', ')}`,
        });
      } else {
        const imgErrors: string[] = [];
        for (const ref of plan.images) {
          const del = await execFn('container', ['image', 'delete', ref], 20_000);
          if (!del.ok) {
            imgErrors.push(`${ref}: ${del.error || del.stderr}`);
          }
        }
        if (imgErrors.length > 0) errors.push(...imgErrors);
        steps.push({
          id: 'runtime-images',
          status: imgErrors.length > 0 ? 'error' : 'removed',
          detail:
            imgErrors.length > 0
              ? `Image removal had errors: ${imgErrors.join('; ')}`
              : `Removed images: ${plan.images.join(', ')}`,
        });
      }
    } else if (plan.runtimeKind === 'wsl2') {
      if (plan.containers.length === 0) {
        steps.push({ id: 'runtime-wsl', status: 'skipped', detail: 'No Hi0 WSL 2 distro found' });
      } else if (dryRun) {
        steps.push({
          id: 'runtime-wsl',
          status: 'dry_run',
          detail: `Would unregister WSL 2 distro(s): ${plan.containers.join(', ')}`,
        });
      } else {
        const wslErrors: string[] = [];
        for (const distro of plan.containers) {
          await execFn(wslBin, ['--terminate', distro], 15_000);
          let unreg = await execFn(wslBin, ['--unregister', distro], 30_000);
          if (!unreg.ok) {
            await new Promise((r) => setTimeout(r, 600));
            unreg = await execFn(wslBin, ['--unregister', distro], 30_000);
          }
          if (!unreg.ok) wslErrors.push(`${distro}: ${unreg.error || unreg.stderr}`);
        }
        if (wslErrors.length > 0) errors.push(...wslErrors);
        steps.push({
          id: 'runtime-wsl',
          status: wslErrors.length > 0 ? 'error' : 'removed',
          detail:
            wslErrors.length > 0
              ? `WSL unregister failed: ${wslErrors.join('; ')}`
              : `Unregistered WSL 2 distro(s): ${plan.containers.join(', ')}`,
        });
      }
    } else {
      const bin = plan.runtimeKind === 'podman' ? 'podman' : 'docker';
      if (plan.containers.length === 0 && plan.images.length === 0) {
        steps.push({ id: 'runtime-oci', status: 'skipped', detail: `No Hi0 ${bin} containers or images found` });
      } else if (dryRun) {
        steps.push({
          id: 'runtime-oci',
          status: 'dry_run',
          detail: `Would remove ${bin} containers [${plan.containers.join(', ')}] and images [${plan.images.join(', ')}]`,
        });
      } else {
        const ociErrors: string[] = [];
        for (const id of plan.containers) {
          const r = await execFn(bin, ['rm', '-f', id], 15_000);
          if (!r.ok) ociErrors.push(`${id}: ${r.error || r.stderr}`);
        }
        for (const ref of plan.images) {
          const r = await execFn(bin, ['rmi', '-f', ref], 20_000);
          if (!r.ok) ociErrors.push(`${ref}: ${r.error || r.stderr}`);
        }
        if (ociErrors.length > 0) errors.push(...ociErrors);
        steps.push({
          id: 'runtime-oci',
          status: ociErrors.length > 0 ? 'error' : 'removed',
          detail:
            ociErrors.length > 0
              ? `OCI cleanup errors: ${ociErrors.join('; ')}`
              : `Removed ${plan.containers.length} container(s) and ${plan.images.length} image(s)`,
        });
      }
    }
  }

  // 1b. Optional: stop Apple container background engine
  if (stopContainerEngine && plan.runtimeKind === 'apple-container' && plan.appleContainerInstalled) {
    if (dryRun) {
      steps.push({
        id: 'container-engine',
        status: 'dry_run',
        detail: 'Would run `container system stop`',
      });
    } else {
      const stopRes = await execFn('container', ['system', 'stop'], 15_000);
      if (!stopRes.ok) {
        errors.push(`Failed to stop Apple container services: ${stopRes.error || stopRes.stderr}`);
      }
      steps.push({
        id: 'container-engine',
        status: stopRes.ok ? 'removed' : 'error',
        detail: stopRes.ok
          ? 'Stopped Apple container background services'
          : `Could not stop Apple container services: ${stopRes.error || stopRes.stderr}`,
      });
    }
  }

  // 2. Host MCP configs & Agent Skills
  if (removeMcpAndSkills) {
    if (!dryRun) {
      // Always clean up any legacy `.hi0.bak` config backup files left behind by older versions,
      // even when no active MCP client entries remain connected.
      const cleanupRegistry = new HostMcpRegistry({
        homeDir,
        hubUrl,
        stdioCommand: deps.stdioCommand ?? process.execPath,
        stdioScriptPath: deps.stdioScriptPath ?? '',
      });
      for (const c of cleanupRegistry.listClients()) {
        const bakPath = `${c.configPath}.hi0.bak`;
        const bakStat = lstatSafe(bakPath);
        if (bakStat && !bakStat.isSymbolicLink() && bakStat.isFile()) {
          try {
            rmSync(bakPath, { force: true });
          } catch {
            // Non-fatal legacy backup cleanup
          }
        }
      }
    }
    if (plan.connectedMcpClients.length === 0) {
      steps.push({ id: 'mcp-configs', status: 'skipped', detail: 'No connected MCP client entries found' });
    } else if (dryRun) {
      steps.push({
        id: 'mcp-configs',
        status: 'dry_run',
        detail: `Would remove Hi0 MCP config from: ${plan.connectedMcpClients.map((c) => c.name).join(', ')}`,
      });
    } else {
      const registry = new HostMcpRegistry({
        homeDir,
        hubUrl,
        stdioCommand: deps.stdioCommand ?? process.execPath,
        stdioScriptPath: deps.stdioScriptPath ?? '',
      });
      const mcpErrors: string[] = [];
      for (const c of plan.connectedMcpClients) {
        try {
          registry.uninstall(c.id, { confirmWrite: true });
        } catch (err) {
          mcpErrors.push(`${c.name}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (mcpErrors.length > 0) errors.push(...mcpErrors);
      steps.push({
        id: 'mcp-configs',
        status: mcpErrors.length > 0 ? 'error' : 'removed',
        detail:
          mcpErrors.length > 0
            ? `MCP cleanup errors: ${mcpErrors.join('; ')}`
            : `Removed Hi0 MCP config from ${plan.connectedMcpClients.length} client(s)`,
      });
    }

    if (plan.installedSkillDirs.length === 0) {
      steps.push({ id: 'agent-skills', status: 'skipped', detail: 'No installed hi0-computer skills found' });
    } else if (dryRun) {
      steps.push({
        id: 'agent-skills',
        status: 'dry_run',
        detail: `Would delete skill directories: ${plan.installedSkillDirs.join(', ')}`,
      });
    } else {
      const skillErrors: string[] = [];
      for (const dir of plan.installedSkillDirs) {
        const st = lstatSafe(dir);
        if (!st || st.isSymbolicLink()) continue;
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch (err) {
          skillErrors.push(`${dir}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (skillErrors.length > 0) errors.push(...skillErrors);
      steps.push({
        id: 'agent-skills',
        status: skillErrors.length > 0 ? 'error' : 'removed',
        detail:
          skillErrors.length > 0
            ? `Skill cleanup errors: ${skillErrors.join('; ')}`
            : `Removed skill directories: ${plan.installedSkillDirs.join(', ')}`,
      });
    }
  }

  // 3. Optional Space Workspace (protected against repos / home / roots)
  if (removeWorkspace && plan.workspaceDir) {
    if (plan.workspaceProtectedReason) {
      steps.push({
        id: 'workspace',
        status: 'skipped',
        detail: `Protected: ${plan.workspaceProtectedReason}`,
      });
    } else if (!plan.workspaceExists) {
      steps.push({ id: 'workspace', status: 'skipped', detail: 'Workspace folder does not exist' });
    } else if (dryRun) {
      steps.push({
        id: 'workspace',
        status: 'dry_run',
        detail: `Would delete workspace folder: ${plan.workspaceDir}`,
      });
    } else {
      try {
        rmSync(plan.workspaceDir, { recursive: true, force: true });
        steps.push({
          id: 'workspace',
          status: 'removed',
          detail: `Deleted workspace folder: ${plan.workspaceDir}`,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`Workspace removal failed: ${msg}`);
        steps.push({ id: 'workspace', status: 'error', detail: msg });
      }
    }
  }

  // 4. App data, caches & WebKit state
  const existingDataPaths = plan.appDataPaths.filter((item) => item.exists).map((item) => item.path);
  const deferBaseDataDir = removeAppBundle && Boolean(plan.appBundlePath);
  const primaryDataDir = plan.appDataPaths[0]?.path ?? null;

  if (removeAppData) {
    const cleanupStaleUpdateTempDirs = (): void => {
      // Clean up stale `$TMPDIR/hi0-apply-*` and `$TMPDIR/hi0-win-update-stage-*` self-update staging directories
      try {
        const tmpRoot = tmpdir();
        for (const entry of readdirSync(tmpRoot, { withFileTypes: true })) {
          if (
            !entry.name.startsWith('hi0-apply-') &&
            !entry.name.startsWith('hi0-win-update-stage-')
          ) {
            continue;
          }
          const full = join(tmpRoot, entry.name);
          const est = lstatSafe(full);
          if (!est || est.isSymbolicLink() || !est.isDirectory()) continue;
          try {
            rmSync(full, { recursive: true, force: true });
          } catch {
            // Best-effort cleanup of temp update dirs
          }
        }
      } catch {
        // Ignore inaccessible tmpdir
      }
    };

    if (existingDataPaths.length === 0) {
      if (!dryRun) {
        cleanupStaleUpdateTempDirs();
      }
      steps.push({ id: 'app-data', status: 'skipped', detail: 'No Hi0 app data or cache directories found' });
    } else if (dryRun) {
      steps.push({
        id: 'app-data',
        status: 'dry_run',
        detail: `Would remove ${existingDataPaths.length} app data/cache path(s)`,
      });
    } else {
      const dataErrors: string[] = [];
      for (const p of existingDataPaths) {
        if (deferBaseDataDir && primaryDataDir && p === primaryDataDir) {
          continue; // Deferred to detached cleanup after Hub exits cleanly
        }
        const st = lstatSafe(p);
        if (!st || st.isSymbolicLink()) continue;
        const preserveTopLevelNames =
          platform === 'win32' && !externalUninstall && primaryDataDir && p === primaryDataDir
            ? new Set(['webview2'])
            : undefined;
        try {
          removeAppDataTree(p, {
            platform,
            preserveTopLevelNames,
            rmFn: deps.rmFn,
          });
        } catch (err) {
          dataErrors.push(`${p}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      cleanupStaleUpdateTempDirs();
      if (dataErrors.length > 0) errors.push(...dataErrors);
      steps.push({
        id: 'app-data',
        status: dataErrors.length > 0 ? 'error' : 'removed',
        detail:
          dataErrors.length > 0
            ? `App data cleanup errors: ${dataErrors.join('; ')}`
            : `Removed Hi0 app data and caches (${existingDataPaths.length} location(s))`,
      });
    }
  }

  // 4b. macOS Keychain secrets (must run before scheduling bundle Trash, which moves the helper binary)
  if (removeAppData && platform === 'darwin') {
    const vaultHelperPath = resolveMacKeychainVaultHelperPath(env, plan.appBundlePath);
    if (!vaultHelperPath) {
      steps.push({
        id: 'keychain-secrets',
        status: 'skipped',
        detail: 'No macOS Keychain vault helper found',
      });
    } else if (dryRun) {
      steps.push({
        id: 'keychain-secrets',
        status: 'dry_run',
        detail: `Would delete macOS Keychain secrets (${MACOS_KEYCHAIN_VAULT_ACCOUNTS.join(', ')})`,
      });
    } else {
      const defaultDataDir = resolve(getDefaultBaseDataDir({ platform, homeDir }));
      const isCustomDataDir =
        Boolean(primaryDataDir) &&
        normalizeComparablePath(primaryDataDir, platform) !==
          normalizeComparablePath(defaultDataDir, platform);
      const dataDirArgs = isCustomDataDir && primaryDataDir ? ['--data-dir', primaryDataDir] : [];
      const keychainErrors: string[] = [];
      for (const account of MACOS_KEYCHAIN_VAULT_ACCOUNTS) {
        const delRes = await execFn(
          vaultHelperPath,
          ['--hi0-vault', 'delete', account, ...dataDirArgs],
          MACOS_KEYCHAIN_DELETE_TIMEOUT_MS,
        );
        if (!delRes.ok) {
          keychainErrors.push(
            `${account}: ${delRes.error || delRes.stderr || 'Keychain deletion failed'}`,
          );
        }
      }
      if (keychainErrors.length > 0) errors.push(...keychainErrors);
      steps.push({
        id: 'keychain-secrets',
        status: keychainErrors.length > 0 ? 'error' : 'removed',
        detail:
          keychainErrors.length > 0
            ? `Keychain cleanup errors: ${keychainErrors.join('; ')}`
            : `Removed macOS Keychain secrets (${MACOS_KEYCHAIN_VAULT_ACCOUNTS.join(', ')})`,
      });
    }
  }

  // 5. Move macOS Hi0.app bundle to Trash and quit shell
  let willQuit = false;
  if (removeAppBundle) {
    if (!plan.appBundlePath) {
      steps.push({
        id: 'app-bundle',
        status: 'skipped',
        detail:
          platform === 'darwin'
            ? 'No installed Hi0.app bundle found in /Applications'
            : 'Remove the app using Windows Settings -> Installed Apps or delete the portable folder',
      });
    } else {
      const bundleDirectlyWritable = isMacAppBundleDirectlyWritable(
        plan.appBundlePath,
        deps.isPathWritableFn,
      );
      if (dryRun) {
        steps.push({
          id: 'app-bundle',
          status: 'dry_run',
          detail: bundleDirectlyWritable
            ? `Would move ${plan.appBundlePath} to Trash and quit Hi0`
            : `Would move ${plan.appBundlePath} to Trash (administrator privileges required) and quit Hi0`,
        });
      } else {
        const parsedPid =
          deps.shellPid ??
          (env.HI0_SHELL_PID && /^\d+$/.test(env.HI0_SHELL_PID.trim())
            ? Number(env.HI0_SHELL_PID.trim())
            : null);
        const spawnCleanup = deps.spawnDetachedCleanupFn ?? defaultSpawnDetachedMacCleanup;
        spawnCleanup({
          shellPid: parsedPid,
          appBundlePath: plan.appBundlePath,
          baseDataDir: removeAppData ? primaryDataDir : null,
        });
        willQuit = true;
        steps.push({
          id: 'app-bundle',
          status: 'removed',
          detail: bundleDirectlyWritable
            ? `Scheduled moving ${plan.appBundlePath} to Trash and exiting Hi0`
            : `Scheduled moving ${plan.appBundlePath} to Trash (administrator privileges required; macOS will prompt for approval) and exiting Hi0`,
        });
      }
    }
  }

  return {
    ok: errors.length === 0,
    dryRun,
    willQuit,
    steps,
    errors,
    appleContainerUninstallCommand: plan.appleContainerUninstallCommand,
  };
}
