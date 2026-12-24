import { execFile, spawn, type ChildProcess } from 'node:child_process';
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, posix, resolve, win32 } from 'node:path';
import { resolveInstalledCftBinary } from './cft-installer.js';
import { findExecutableOnPath, realpathCanonical } from './platform.js';

export type HostBrowserKind = 'cft' | 'chrome' | 'edge' | 'brave' | 'chromium' | 'arc' | 'custom';

export interface HostBrowserBinary {
  path: string;
  name: string;
  kind: HostBrowserKind;
  source: 'env' | 'cft' | 'platform';
}

export interface DetectHostBrowserOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  cftCacheDir?: string;
  /** Skip checking installed Chrome for Testing cache (e.g. when falling back explicitly to system browsers). */
  skipCft?: boolean;
  /** Override file existence check (primarily for cross-platform unit tests). */
  existsSyncImpl?: (candidatePath: string) => boolean;
}

export interface HostBrowserLaunchArgsOptions {
  profileDir: string;
  egressBrowserPort: number;
  width?: number;
  height?: number;
  deviceScaleFactor?: number;
  platform?: NodeJS.Platform;
  extraArgs?: readonly string[];
}

export const HOST_BROWSER_PID_FILENAME = 'hi0-host-browser.pid';

export interface HostBrowserPidRecord {
  pid: number;
  startedAt: string;
  profileDir: string;
}

export interface ReapOrphanedHostBrowserOptions {
  platform?: NodeJS.Platform;
  graceMs?: number;
  /** Injectable command-line lookup for unit testing. */
  readProcessCommandLine?: (pid: number, platform: NodeJS.Platform) => Promise<string | null>;
  /** Injectable process-liveness probe for unit testing. */
  isPidAlive?: (pid: number) => boolean;
  /** Injectable signal sender for unit testing. */
  signalProcessGroup?: (pid: number, signal: NodeJS.Signals) => void;
  /** Injectable Windows taskkill runner for unit testing. */
  runTaskkill?: (pid: number, force: boolean) => Promise<void>;
}

export interface ReapOrphanedHostBrowserResult {
  foundPidFile: boolean;
  reapedPid: number | null;
  removedLocks: string[];
  /** True when an alive PID could not be verified or killed, so SingletonLock/lockfile deletion was safely skipped. */
  skippedLockCleanup?: boolean;
}

export interface LaunchHostBrowserOptions {
  profileDir: string;
  egressBrowserPort: number;
  width?: number;
  height?: number;
  deviceScaleFactor?: number;
  binary?: HostBrowserBinary;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  startupTimeoutMs?: number;
  extraArgs?: readonly string[];
}

export interface LaunchedHostBrowser {
  binary: HostBrowserBinary;
  pid: number;
  wsUrl: string;
  debugPort: number;
  profileDir: string;
  process: ChildProcess;
  isAlive: () => boolean;
  stop: (graceMs?: number) => Promise<void>;
  onExit: (cb: (code: number | null, signal: NodeJS.Signals | null) => void) => () => void;
}

const DISABLED_ENV_VALUES = new Set(['0', 'false', 'off', 'no']);

export const HOST_BROWSER_DISABLED_FEATURES = [
  'OptimizationHints',
  'Translate',
  'MediaRouter',
  'DialMediaRouteProvider',
  'CertificateTransparencyComponentUpdater',
  'InterestFeedContentSuggestions',
  'AutofillServerCommunication',
  // Prevent macOS Chromium from cloning /Applications/*.app into temp bundles on boot
  'MacAppCodeSignClone',
  // Prevent Windows Microsoft Edge Startup Boost / Sidebar / Hub / Sleeping Tabs background interference
  'EdgeStartupBoost',
  'msEdgeSidebarV2',
  'msEdgeWorkspaces',
  'msEdgeHubApp',
  'msEdgeSleepingTabs',
  'CalculateNativeWinOcclusion',
].join(',');

const DEVTOOLS_LISTENING_RE =
  /DevTools listening on (ws:\/\/127\.0\.0\.1:(\d+)\/devtools\/browser\/[^\s]+)/;

const PROXY_ENV_KEYS = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
];

export function isHostBrowserDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.HI0_HOST_BROWSER;
  if (typeof raw !== 'string') return false;
  return DISABLED_ENV_VALUES.has(raw.trim().toLowerCase());
}

function inferBrowserKind(binPath: string): HostBrowserKind {
  const lower = binPath.toLowerCase();
  if (lower.includes('chrome for testing') || /chrome-(?:mac|win|linux)/.test(lower)) return 'cft';
  if (lower.includes('edge') || lower.includes('msedge')) return 'edge';
  if (lower.includes('brave')) return 'brave';
  if (lower.includes('arc.app') || basename(lower) === 'arc') return 'arc';
  if (lower.includes('chromium')) return 'chromium';
  if (lower.includes('chrome')) return 'chrome';
  return 'custom';
}

function defaultExecutableCheck(candidatePath: string, platform: NodeJS.Platform): boolean {
  try {
    if (!existsSync(candidatePath)) return false;
    const st = statSync(candidatePath);
    if (!st.isFile()) return false;
    if (platform !== 'win32') {
      accessSync(candidatePath, constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function buildMacCandidates(
  homeDir: string,
): Array<{ path: string; name: string; kind: HostBrowserKind }> {
  const bundles: Array<{ app: string; bin: string; name: string; kind: HostBrowserKind }> = [
    { app: 'Google Chrome.app', bin: 'Google Chrome', name: 'Google Chrome', kind: 'chrome' },
    { app: 'Microsoft Edge.app', bin: 'Microsoft Edge', name: 'Microsoft Edge', kind: 'edge' },
    { app: 'Brave Browser.app', bin: 'Brave Browser', name: 'Brave Browser', kind: 'brave' },
    { app: 'Chromium.app', bin: 'Chromium', name: 'Chromium', kind: 'chromium' },
  ];
  const out: Array<{ path: string; name: string; kind: HostBrowserKind }> = [];
  for (const item of bundles) {
    out.push({
      path: posix.join('/Applications', item.app, 'Contents', 'MacOS', item.bin),
      name: item.name,
      kind: item.kind,
    });
    if (homeDir) {
      out.push({
        path: posix.join(homeDir, 'Applications', item.app, 'Contents', 'MacOS', item.bin),
        name: item.name,
        kind: item.kind,
      });
    }
  }
  out.push(
    { path: '/opt/homebrew/bin/chromium', name: 'Chromium', kind: 'chromium' },
    { path: '/usr/local/bin/chromium', name: 'Chromium', kind: 'chromium' },
  );
  return out;
}

function buildWindowsCandidates(
  env: NodeJS.ProcessEnv,
  homeDir: string,
): Array<{ path: string; name: string; kind: HostBrowserKind }> {
  const pf = env.PROGRAMFILES || env.ProgramFiles || 'C:\\Program Files';
  const pf86 = env['PROGRAMFILES(X86)'] || env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const localAppData =
    env.LOCALAPPDATA ||
    env.LocalAppData ||
    (homeDir ? win32.join(homeDir, 'AppData', 'Local') : 'C:\\Users\\Default\\AppData\\Local');

  const specs: Array<{ roots: string[]; rel: string[]; name: string; kind: HostBrowserKind }> = [
    {
      roots: [pf, pf86, localAppData],
      rel: ['Google', 'Chrome', 'Application', 'chrome.exe'],
      name: 'Google Chrome',
      kind: 'chrome',
    },
    {
      roots: [pf86, pf, localAppData],
      rel: ['Microsoft', 'Edge', 'Application', 'msedge.exe'],
      name: 'Microsoft Edge',
      kind: 'edge',
    },
    {
      roots: [pf, pf86, localAppData],
      rel: ['BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'],
      name: 'Brave Browser',
      kind: 'brave',
    },
  ];

  const out: Array<{ path: string; name: string; kind: HostBrowserKind }> = [];
  const seen = new Set<string>();
  for (const spec of specs) {
    for (const root of spec.roots) {
      if (!root) continue;
      const full = win32.join(root, ...spec.rel);
      const key = full.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ path: full, name: spec.name, kind: spec.kind });
    }
  }
  return out;
}

function buildLinuxCandidateGroups(): Array<{
  names: string[];
  fixedPaths: string[];
  displayName: string;
  kind: HostBrowserKind;
}> {
  return [
    {
      names: ['chromium', 'chromium-browser'],
      fixedPaths: ['/usr/bin/chromium', '/usr/bin/chromium-browser'],
      displayName: 'Chromium',
      kind: 'chromium',
    },
    {
      names: ['google-chrome', 'google-chrome-stable'],
      fixedPaths: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable'],
      displayName: 'Google Chrome',
      kind: 'chrome',
    },
    {
      names: ['microsoft-edge', 'microsoft-edge-stable'],
      fixedPaths: ['/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable'],
      displayName: 'Microsoft Edge',
      kind: 'edge',
    },
    {
      names: ['brave-browser', 'brave-browser-stable'],
      fixedPaths: ['/usr/bin/brave-browser', '/usr/bin/brave-browser-stable'],
      displayName: 'Brave Browser',
      kind: 'brave',
    },
  ];
}

/**
 * Discover an installed Chromium-family browser on the host OS.
 *
 * Priority:
 * 1. `HI0_HOST_BROWSER=0` (or false/off/no) -> returns `null` (disabled)
 * 2. `HI0_HOST_BROWSER_BIN` explicit env override
 * 3. Pinned Chrome for Testing (CfT) binary in Hi0 runtime cache (unless `skipCft` or `HI0_HOST_BROWSER_PREFER_SYSTEM=1`)
 * 4. Platform fallback order:
 *    - macOS: Google Chrome -> Microsoft Edge -> Brave Browser -> Chromium
 *    - Windows: Google Chrome -> Microsoft Edge -> Brave Browser
 *    - Linux: chromium -> google-chrome -> microsoft-edge -> brave-browser (excluding Snap sandboxed Chromium)
 */
export function detectHostBrowser(options?: DetectHostBrowserOptions): HostBrowserBinary | null {
  const platform = options?.platform ?? process.platform;
  const arch = options?.arch ?? process.arch;
  const env = options?.env ?? process.env;
  const home = options?.homeDir ?? homedir();
  const check = options?.existsSyncImpl ?? ((p: string) => defaultExecutableCheck(p, platform));

  if (isHostBrowserDisabled(env)) {
    return null;
  }

  const envBin = env.HI0_HOST_BROWSER_BIN?.trim();
  if (envBin) {
    if (check(envBin)) {
      return {
        path: envBin,
        name: basename(envBin),
        kind: inferBrowserKind(envBin),
        source: 'env',
      };
    }
    const onPath = findExecutableOnPath([envBin], env, platform, check);
    if (onPath) {
      return {
        path: onPath,
        name: basename(onPath),
        kind: inferBrowserKind(onPath),
        source: 'env',
      };
    }
    // Fail closed when user explicitly overrides HI0_HOST_BROWSER_BIN to an invalid binary
    return null;
  }

  if (!options?.skipCft && env.HI0_HOST_BROWSER_PREFER_SYSTEM !== '1') {
    const installedCft = resolveInstalledCftBinary({
      cacheDir: options?.cftCacheDir,
      platform,
      arch,
      env,
      homeDir: home,
      existsSyncImpl: check,
    });
    if (installedCft) {
      return {
        path: installedCft.path,
        name: `Chrome for Testing (${installedCft.version})`,
        kind: 'cft',
        source: 'cft',
      };
    }
  }

  if (platform === 'darwin') {
    for (const cand of buildMacCandidates(home)) {
      if (check(cand.path)) {
        return {
          path: cand.path,
          name: cand.name,
          kind: cand.kind,
          source: 'platform',
        };
      }
    }
    return null;
  }

  if (platform === 'win32') {
    for (const cand of buildWindowsCandidates(env, home)) {
      if (check(cand.path)) {
        return {
          path: cand.path,
          name: cand.name,
          kind: cand.kind,
          source: 'platform',
        };
      }
    }
    const pathCandidates: Array<{ names: string[]; name: string; kind: HostBrowserKind }> = [
      { names: ['chrome.exe'], name: 'Google Chrome', kind: 'chrome' },
      { names: ['msedge.exe'], name: 'Microsoft Edge', kind: 'edge' },
      { names: ['brave.exe'], name: 'Brave Browser', kind: 'brave' },
    ];
    for (const entry of pathCandidates) {
      const found = findExecutableOnPath(entry.names, env, platform, check);
      if (found) {
        return { path: found, name: entry.name, kind: entry.kind, source: 'platform' };
      }
    }
    return null;
  }

  // Linux & other POSIX (skip Snap-confined binaries which break --headless=new / --user-data-dir)
  const linuxCheck = (p: string) => !p.startsWith('/snap/bin/') && check(p);
  for (const group of buildLinuxCandidateGroups()) {
    const foundOnPath = findExecutableOnPath(group.names, env, platform, linuxCheck);
    if (foundOnPath) {
      return {
        path: foundOnPath,
        name: group.displayName,
        kind: group.kind,
        source: 'platform',
      };
    }
    for (const fixed of group.fixedPaths) {
      if (linuxCheck(fixed)) {
        return {
          path: fixed,
          name: group.displayName,
          kind: group.kind,
          source: 'platform',
        };
      }
    }
  }
  return null;
}

/**
 * Build hardened headless-new Chromium launch arguments enforcing:
 * - Loopback-only CDP (`--remote-debugging-port=0`, `--remote-debugging-address=127.0.0.1`)
 * - Isolated per-space profile directory (`--user-data-dir`)
 * - Mandatory egress proxy routing including loopback subtraction (`--proxy-bypass-list=<-loopback>`)
 * - Non-proxied WebRTC UDP disabled (`--force-webrtc-ip-handling-policy=disable_non_proxied_udp`)
 * - Background networking, updates, sync, extensions, and telemetry features disabled
 */
export function buildHostBrowserLaunchArgs(options: HostBrowserLaunchArgsOptions): string[] {
  const { profileDir, egressBrowserPort } = options;
  if (!profileDir || !profileDir.trim()) {
    throw new Error('Host browser launch requires a non-empty isolated profileDir');
  }
  if (!Number.isInteger(egressBrowserPort) || egressBrowserPort < 1 || egressBrowserPort > 65535) {
    throw new Error(`Invalid egressBrowserPort: ${String(egressBrowserPort)}`);
  }
  const width = Math.max(320, Math.min(4096, Math.round(options.width ?? 1280)));
  const height = Math.max(240, Math.min(4096, Math.round(options.height ?? 800)));
  const rawDpr =
    typeof options.deviceScaleFactor === 'number' && Number.isFinite(options.deviceScaleFactor)
      ? options.deviceScaleFactor
      : Number.parseFloat(process.env.HI0_HOST_BROWSER_DPR ?? '');
  const dpr =
    Number.isFinite(rawDpr) && rawDpr > 0
      ? Math.max(1, Math.min(3, Math.round(rawDpr * 100) / 100))
      : 2;

  const args: string[] = [
    '--headless=new',
    // Force full native 2x Retina backing store on headless displays so CDP screencast
    // renders crisp HiDPI pixels instead of downscaling to 1x.
    `--force-device-scale-factor=${dpr}`,
    '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${profileDir}`,
    `--proxy-server=http://127.0.0.1:${egressBrowserPort}`,
    // Keep ALL loopback traffic routed through HostEgressProxy (never host-bypass 127.0.0.1):
    // controlled read-only `/api/space-preview/<token>/...` previews are selectively permitted
    // at L7 inside HostEgressProxy while all other loopback/Hub endpoints remain 403-blocked.
    '--proxy-bypass-list=<-loopback>',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    // Prevent QUIC / HTTP3 over UDP from bypassing --proxy-server
    '--disable-quic',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-mode',
    '--disable-background-networking',
    // Prevent background Agent tabs from throttling JS timers or freezing while occluded
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--disable-component-update',
    '--disable-component-extensions-with-background-pages',
    // Prevent Chromium's 19s SchedulePeriodicTasks from spawning GoogleUpdater (--wake-all),
    // which otherwise bypasses HostEgressProxy and triggers macOS TCC App Management alerts
    // ("Hi0 was prevented from modifying apps on your Mac").
    '--disable-updater-scheduler',
    '--no-service-autorun',
    '--disable-default-apps',
    '--disable-domain-reliability',
    '--disable-sync',
    '--disable-extensions',
    '--disable-client-side-phishing-detection',
    `--disable-features=${HOST_BROWSER_DISABLED_FEATURES}`,
    `--window-size=${width},${height}`,
  ];

  const platform = options.platform ?? process.platform;
  if (platform === 'darwin') {
    args.push('--use-mock-keychain');
  } else if (platform === 'linux') {
    args.push('--password-store=basic');
  }

  if (options.extraArgs && options.extraArgs.length > 0) {
    for (const arg of options.extraArgs) {
      if (typeof arg === 'string' && arg.trim()) {
        args.push(arg);
      }
    }
  }

  args.push('about:blank');
  return args;
}

function buildSanitizedBrowserEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of PROXY_ENV_KEYS) {
    delete out[key];
  }
  return out;
}

function readDevToolsActivePort(profileDir: string): { wsUrl: string; debugPort: number } | null {
  const activePortPath = join(profileDir, 'DevToolsActivePort');
  try {
    if (!existsSync(activePortPath)) return null;
    const raw = readFileSync(activePortPath, 'utf8');
    const lines = raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length < 2) return null;
    const port = Number.parseInt(lines[0]!, 10);
    const wsPath = lines[1]!;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    if (!wsPath.startsWith('/devtools/browser/')) return null;
    return {
      debugPort: port,
      wsUrl: `ws://127.0.0.1:${port}${wsPath}`,
    };
  } catch {
    return null;
  }
}

async function runWindowsTaskkill(pid: number, force: boolean): Promise<void> {
  await new Promise<void>((resolve) => {
    try {
      const args = force ? ['/PID', String(pid), '/T', '/F'] : ['/PID', String(pid), '/T'];
      const killer = spawn('taskkill', args, {
        stdio: 'ignore',
        windowsHide: true,
      });
      const timer = setTimeout(() => {
        try {
          killer.kill();
        } catch {
          // Ignore
        }
        resolve();
      }, 3_000);
      timer.unref?.();
      killer.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
      killer.once('error', () => {
        clearTimeout(timer);
        resolve();
      });
    } catch {
      resolve();
    }
  });
}

function signalPosixProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (typeof pid === 'number' && pid > 0) {
    try {
      // Negative PID signals the entire detached process group (browser + GPU + renderer helpers)
      process.kill(-pid, signal);
      return;
    } catch {
      // Fall back to direct child signal if process group already exited
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Ignore ESRCH
  }
}

export async function terminateHostBrowserProcess(
  child: ChildProcess,
  options?: { platform?: NodeJS.Platform; graceMs?: number },
): Promise<void> {
  const platform = options?.platform ?? process.platform;
  const graceMs = Math.max(100, Math.min(10_000, options?.graceMs ?? 2_500));

  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  const exitedPromise = new Promise<void>((resolve) => {
    const onDone = () => resolve();
    child.once('exit', onDone);
    child.once('close', onDone);
  });

  if (platform === 'win32') {
    const pid = child.pid;
    if (typeof pid === 'number' && pid > 0) {
      await runWindowsTaskkill(pid, false);
    } else {
      try {
        child.kill();
      } catch {
        // Ignore
      }
    }
    const graceful = await Promise.race([
      exitedPromise.then(() => true),
      new Promise<boolean>((resolve) => {
        const t = setTimeout(() => resolve(false), graceMs);
        t.unref?.();
      }),
    ]);
    if (!graceful) {
      if (typeof pid === 'number' && pid > 0) {
        await runWindowsTaskkill(pid, true);
      }
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore
      }
      await Promise.race([
        exitedPromise,
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 1_500);
          t.unref?.();
        }),
      ]);
    }
    return;
  }

  // POSIX process-group SIGTERM -> SIGKILL fallback
  signalPosixProcessGroup(child, 'SIGTERM');
  const graceful = await Promise.race([
    exitedPromise.then(() => true),
    new Promise<boolean>((resolve) => {
      const t = setTimeout(() => resolve(false), graceMs);
      t.unref?.();
    }),
  ]);
  if (!graceful) {
    signalPosixProcessGroup(child, 'SIGKILL');
    await Promise.race([
      exitedPromise,
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 1_500);
        t.unref?.();
      }),
    ]);
  }
}

function safeRealpath(p: string): string {
  try {
    return realpathCanonical(p);
  } catch {
    return resolve(p);
  }
}

export function getHostBrowserPidFilePath(profileDir: string): string {
  return join(profileDir, HOST_BROWSER_PID_FILENAME);
}

export function writeHostBrowserPidFile(
  profileDir: string,
  pid: number,
  startedAt: string = new Date().toISOString(),
): HostBrowserPidRecord {
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  const record: HostBrowserPidRecord = {
    pid,
    startedAt,
    profileDir,
  };
  const pidPath = getHostBrowserPidFilePath(profileDir);
  try {
    const st = lstatSync(pidPath);
    if (st.isSymbolicLink()) {
      unlinkSync(pidPath);
    }
  } catch {
    // ENOENT is normal
  }
  writeFileSync(pidPath, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') {
    try {
      chmodSync(pidPath, 0o600);
    } catch {
      // Ignore chmod failures on restricted filesystems
    }
  }
  return record;
}

export function readHostBrowserPidFile(profileDir: string): HostBrowserPidRecord | null {
  const pidPath = getHostBrowserPidFilePath(profileDir);
  try {
    const st = lstatSync(pidPath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const raw = readFileSync(pidPath, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      typeof parsed.pid !== 'number' ||
      !Number.isInteger(parsed.pid) ||
      parsed.pid <= 0 ||
      typeof parsed.startedAt !== 'string' ||
      typeof parsed.profileDir !== 'string' ||
      !parsed.profileDir.trim()
    ) {
      return null;
    }
    return {
      pid: parsed.pid,
      startedAt: parsed.startedAt,
      profileDir: parsed.profileDir,
    };
  } catch {
    return null;
  }
}

export function removeHostBrowserPidFile(profileDir: string, expectedPid?: number): void {
  const pidPath = getHostBrowserPidFilePath(profileDir);
  try {
    if (expectedPid !== undefined) {
      const existing = readHostBrowserPidFile(profileDir);
      if (existing && existing.pid !== expectedPid) {
        return;
      }
    }
    unlinkSync(pidPath);
  } catch {
    // Ignore ENOENT / best-effort cleanup
  }
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // ESRCH means dead; EPERM means owned by another user (treat as not ours / do not reap)
    return (
      (err as NodeJS.ErrnoException)?.code !== 'ESRCH' &&
      (err as NodeJS.ErrnoException)?.code !== 'EPERM'
    );
  }
}

async function defaultReadProcessCommandLine(
  pid: number,
  platform: NodeJS.Platform,
): Promise<string | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (platform === 'linux') {
    try {
      const raw = readFileSync(`/proc/${pid}/cmdline`);
      if (raw.length > 0) {
        return raw.toString('utf8').replace(/\0+/g, ' ').trim();
      }
    } catch {
      // Fall back to ps
    }
  }
  if (platform === 'win32') {
    // Try fast wmic lookup first (~100ms when available on Windows 10/11 <=23H2),
    // then fall back to PowerShell CIM with an 8s timeout (cold PowerShell often exceeds 2.5s).
    const wmicResult = await new Promise<string | null>((resolveCmd) => {
      try {
        execFile(
          'wmic',
          ['process', 'where', `ProcessId=${pid}`, 'get', 'CommandLine', '/VALUE'],
          { timeout: 2_500, windowsHide: true },
          (err, stdout) => {
            if (err) {
              resolveCmd(null);
              return;
            }
            const lines = String(stdout ?? '')
              .split(/\r?\n/)
              .map((l) => l.trim())
              .filter(Boolean);
            for (const line of lines) {
              if (line.toLowerCase().startsWith('commandline=')) {
                const val = line.slice('commandline='.length).trim();
                resolveCmd(val || null);
                return;
              }
            }
            resolveCmd(null);
          },
        );
      } catch {
        resolveCmd(null);
      }
    });
    if (wmicResult) return wmicResult;

    return new Promise<string | null>((resolveCmd) => {
      try {
        execFile(
          'powershell.exe',
          [
            '-NoLogo',
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            `(Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}').CommandLine`,
          ],
          { timeout: 8_000, windowsHide: true },
          (err, stdout) => {
            if (err) {
              resolveCmd(null);
              return;
            }
            const out = String(stdout ?? '').trim();
            resolveCmd(out || null);
          },
        );
      } catch {
        resolveCmd(null);
      }
    });
  }
  return new Promise<string | null>((resolveCmd) => {
    try {
      execFile('ps', ['-p', String(pid), '-o', 'command='], { timeout: 2_500 }, (err, stdout) => {
        if (err) {
          resolveCmd(null);
          return;
        }
        const out = String(stdout ?? '').trim();
        resolveCmd(out || null);
      });
    } catch {
      resolveCmd(null);
    }
  });
}

function defaultSignalPosixPidGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
    return;
  } catch {
    // Fall back to direct PID if process is not a process-group leader
  }
  try {
    process.kill(pid, signal);
  } catch {
    // Ignore ESRCH
  }
}

function commandLineMatchesProfileDir(
  cmdline: string,
  profileDir: string,
  recordedProfileDir: string,
  platform: NodeJS.Platform,
): boolean {
  const candidates = Array.from(
    new Set(
      [
        profileDir,
        resolve(profileDir),
        safeRealpath(profileDir),
        recordedProfileDir,
        resolve(recordedProfileDir),
        safeRealpath(recordedProfileDir),
      ].filter(Boolean),
    ),
  );
  const haystack = platform === 'win32' ? cmdline.toLowerCase() : cmdline;
  for (const cand of candidates) {
    const needle = platform === 'win32' ? cand.toLowerCase() : cand;
    if (
      haystack.includes(`--user-data-dir=${needle}`) ||
      haystack.includes(`--user-data-dir="${needle}"`) ||
      haystack.includes(`--user-data-dir='${needle}'`)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Remove stale Chromium `Singleton*` locks (including dangling POSIX symlinks)
 * and `lockfile` / `DevToolsActivePort` inside `profileDir`.
 */
export function clearStaleBrowserSingletonLocks(profileDir: string): string[] {
  const removed: string[] = [];
  const targets = new Set<string>([
    'SingletonLock',
    'SingletonSocket',
    'SingletonCookie',
    'lockfile',
    'DevToolsActivePort',
  ]);
  try {
    for (const entry of readdirSync(profileDir)) {
      if (entry.startsWith('Singleton')) {
        targets.add(entry);
      }
    }
  } catch {
    // Directory may not exist yet
  }
  for (const name of targets) {
    const full = join(profileDir, name);
    try {
      // Check lstatSync so dangling symlinks (Chromium's SingletonLock/Socket/Cookie) are detected and unlinked
      lstatSync(full);
      unlinkSync(full);
      removed.push(name);
    } catch {
      // ENOENT or already cleaned
    }
  }
  return removed;
}

/**
 * Verify and reap any orphaned host browser process group recorded in
 * `<profileDir>/hi0-host-browser.pid`, then remove the PID file and stale
 * `Singleton*` profile locks before spawning a new browser instance.
 */
export async function reapOrphanedHostBrowser(
  profileDir: string,
  options?: ReapOrphanedHostBrowserOptions,
): Promise<ReapOrphanedHostBrowserResult> {
  const platform = options?.platform ?? process.platform;
  const graceMs = Math.max(50, Math.min(5_000, options?.graceMs ?? 1_500));
  const readCmd = options?.readProcessCommandLine ?? defaultReadProcessCommandLine;
  const checkAlive = options?.isPidAlive ?? defaultIsPidAlive;
  const sendSignal = options?.signalProcessGroup ?? defaultSignalPosixPidGroup;
  const taskkillFn = options?.runTaskkill ?? runWindowsTaskkill;

  const pidPath = getHostBrowserPidFilePath(profileDir);
  let foundPidFile = false;
  try {
    lstatSync(pidPath);
    foundPidFile = true;
  } catch {
    foundPidFile = false;
  }

  let reapedPid: number | null = null;
  let skippedLockCleanup = false;
  if (foundPidFile) {
    const record = readHostBrowserPidFile(profileDir);
    if (record && record.pid !== process.pid) {
      const targetReal = safeRealpath(profileDir);
      const recordReal = safeRealpath(record.profileDir);
      const profileMatches =
        platform === 'win32'
          ? targetReal.toLowerCase() === recordReal.toLowerCase() ||
            resolve(profileDir).toLowerCase() === resolve(record.profileDir).toLowerCase()
          : targetReal === recordReal || resolve(profileDir) === resolve(record.profileDir);

      if (profileMatches && checkAlive(record.pid)) {
        const cmdline = await readCmd(record.pid, platform).catch(() => null);
        if (cmdline === null) {
          // Process is alive, but command-line verification timed out or failed (e.g. slow WMI/PowerShell).
          // NEVER delete SingletonLock/lockfile or PID file while an unverified live process may still own the profile!
          skippedLockCleanup = true;
        } else if (commandLineMatchesProfileDir(cmdline, profileDir, record.profileDir, platform)) {
          reapedPid = record.pid;
          if (platform === 'win32') {
            await taskkillFn(record.pid, false);
            const deadline = Date.now() + graceMs;
            while (Date.now() < deadline && checkAlive(record.pid)) {
              await new Promise((r) => setTimeout(r, 50));
            }
            if (checkAlive(record.pid)) {
              await taskkillFn(record.pid, true);
              const killDeadline = Date.now() + 1_000;
              while (Date.now() < killDeadline && checkAlive(record.pid)) {
                await new Promise((r) => setTimeout(r, 50));
              }
            }
          } else {
            sendSignal(record.pid, 'SIGTERM');
            const deadline = Date.now() + graceMs;
            while (Date.now() < deadline && checkAlive(record.pid)) {
              await new Promise((r) => setTimeout(r, 50));
            }
            if (checkAlive(record.pid)) {
              sendSignal(record.pid, 'SIGKILL');
              const killDeadline = Date.now() + 1_000;
              while (Date.now() < killDeadline && checkAlive(record.pid)) {
                await new Promise((r) => setTimeout(r, 50));
              }
            }
          }
          if (checkAlive(record.pid)) {
            skippedLockCleanup = true;
          }
        }
      }
    }
    if (!skippedLockCleanup) {
      removeHostBrowserPidFile(profileDir);
    }
  }

  if (skippedLockCleanup) {
    return { foundPidFile, reapedPid, removedLocks: [], skippedLockCleanup: true };
  }

  const removedLocks = clearStaleBrowserSingletonLocks(profileDir);
  return { foundPidFile, reapedPid, removedLocks };
}

async function spawnAndDiscoverHostBrowser(
  binary: HostBrowserBinary,
  args: string[],
  options: {
    profileDir: string;
    platform: NodeJS.Platform;
    env: NodeJS.ProcessEnv;
    startupTimeoutMs: number;
    skipLockCleanup?: boolean;
  },
): Promise<LaunchedHostBrowser> {
  const { profileDir, platform, env, startupTimeoutMs, skipLockCleanup } = options;
  if (!skipLockCleanup) {
    clearStaleBrowserSingletonLocks(profileDir);
  }

  const child = spawn(binary.path, args, {
    env: buildSanitizedBrowserEnv(env),
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: platform !== 'win32',
    windowsHide: true,
  });

  if (typeof child.pid !== 'number' || child.pid <= 0) {
    throw new Error(`Failed to spawn host browser process: ${binary.path}`);
  }
  const pid = child.pid;
  try {
    writeHostBrowserPidFile(profileDir, pid);
  } catch {
    // Non-fatal if profileDir temporarily unwritable
  }

  let alive = true;
  const exitListeners = new Set<(code: number | null, signal: NodeJS.Signals | null) => void>();
  child.once('exit', (code, signal) => {
    alive = false;
    removeHostBrowserPidFile(profileDir, pid);
    for (const listener of exitListeners) {
      try {
        listener(code, signal);
      } catch {
        // Ignore listener errors
      }
    }
    exitListeners.clear();
  });

  const recentStderr: string[] = [];

  const discovered = await new Promise<{ wsUrl: string; debugPort: number }>((resolve, reject) => {
    let settled = false;
    let stderrAcc = '';

    const cleanupStartup = () => {
      clearTimeout(timer);
      clearInterval(pollTimer);
      child.off('error', onError);
      child.off('exit', onEarlyExit);
    };

    const finishOk = (info: { wsUrl: string; debugPort: number }) => {
      if (settled) return;
      settled = true;
      cleanupStartup();
      resolve(info);
    };

    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanupStartup();
      reject(err);
    };

    const onError = (err: Error) => {
      finishErr(new Error(`Host browser spawn error (${binary.path}): ${err.message}`));
    };

    const onEarlyExit = (code: number | null, signal: NodeJS.Signals | null) => {
      const tail = recentStderr.slice(-8).join(' | ');
      finishErr(
        new Error(
          `Host browser exited before CDP became ready (code=${String(code)}, signal=${String(signal)})${tail ? `: ${tail}` : ''}`,
        ),
      );
    };

    child.on('error', onError);
    child.on('exit', onEarlyExit);

    // Always drain stdout so the pipe never blocks
    child.stdout?.on('data', () => {
      // Drain
    });

    child.stderr?.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        recentStderr.push(trimmed);
        if (recentStderr.length > 32) recentStderr.shift();
      }
      if (!settled) {
        stderrAcc += text;
        if (stderrAcc.length > 32_768) {
          stderrAcc = stderrAcc.slice(-16_384);
        }
        const m = DEVTOOLS_LISTENING_RE.exec(stderrAcc);
        if (m && m[1] && m[2]) {
          const debugPort = Number.parseInt(m[2], 10);
          if (Number.isInteger(debugPort) && debugPort > 0 && debugPort <= 65535) {
            finishOk({ wsUrl: m[1], debugPort });
          }
        }
      }
    });

    const pollTimer = setInterval(() => {
      if (settled) return;
      const fromFile = readDevToolsActivePort(profileDir);
      if (fromFile) {
        finishOk(fromFile);
      }
    }, 60);
    pollTimer.unref?.();

    const timer = setTimeout(() => {
      const tail = recentStderr.slice(-8).join(' | ');
      finishErr(
        new Error(
          `Timed out waiting for host browser CDP endpoint after ${startupTimeoutMs}ms${tail ? `: ${tail}` : ''}`,
        ),
      );
    }, startupTimeoutMs);
    timer.unref?.();
  }).catch(async (err) => {
    await terminateHostBrowserProcess(child, { platform, graceMs: 1_500 }).catch(() => undefined);
    removeHostBrowserPidFile(profileDir, pid);
    throw err;
  });

  let stopPromise: Promise<void> | null = null;
  const stop = (graceMs?: number): Promise<void> => {
    if (!stopPromise) {
      stopPromise = terminateHostBrowserProcess(child, { platform, graceMs }).finally(() => {
        alive = false;
        removeHostBrowserPidFile(profileDir, pid);
      });
    }
    return stopPromise;
  };

  return {
    binary,
    pid,
    wsUrl: discovered.wsUrl,
    debugPort: discovered.debugPort,
    profileDir,
    process: child,
    isAlive: () => alive && child.exitCode === null && child.signalCode === null,
    stop,
    onExit: (cb) => {
      if (!alive || child.exitCode !== null || child.signalCode !== null) {
        cb(child.exitCode, child.signalCode);
        return () => undefined;
      }
      exitListeners.add(cb);
      return () => {
        exitListeners.delete(cb);
      };
    },
  };
}

/**
 * Spawn an isolated headless Chromium-family browser instance routed exclusively
 * through `HostEgressProxy`'s loopback browser listener and return its CDP endpoint.
 */
export async function launchHostBrowser(
  options: LaunchHostBrowserOptions,
): Promise<LaunchedHostBrowser> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const binary = options.binary ?? detectHostBrowser({ platform, env });
  if (!binary) {
    throw new Error(
      isHostBrowserDisabled(env)
        ? 'Host browser is disabled via HI0_HOST_BROWSER'
        : 'No supported Chromium-family host browser binary found',
    );
  }

  mkdirSync(options.profileDir, { recursive: true, mode: 0o700 });
  if (platform !== 'win32') {
    try {
      chmodSync(options.profileDir, 0o700);
    } catch {
      // Best-effort owner-only profile permissions
    }
  }
  const reapRes = await reapOrphanedHostBrowser(options.profileDir, { platform });
  const startupTimeoutMs = Math.max(2_000, Math.min(60_000, options.startupTimeoutMs ?? 30_000));

  // On headless Linux hosts without an X11/Wayland display (e.g. remote servers, CI runners),
  // Chromium's hardware GPU compositor and small /dev/shm can crash-loop in `--headless=new`,
  // stalling screencast frames and navigations. Use software rendering + disk-backed /tmp shm
  // while keeping Chromium's full OS sandbox intact.
  const baseExtraArgs = [...(options.extraArgs ?? [])];
  if (platform === 'linux' && !env.DISPLAY?.trim() && !env.WAYLAND_DISPLAY?.trim()) {
    if (!baseExtraArgs.includes('--disable-gpu')) {
      baseExtraArgs.push('--disable-gpu');
    }
    if (!baseExtraArgs.includes('--disable-dev-shm-usage')) {
      baseExtraArgs.push('--disable-dev-shm-usage');
    }
  }

  const args = buildHostBrowserLaunchArgs({
    profileDir: options.profileDir,
    egressBrowserPort: options.egressBrowserPort,
    width: options.width,
    height: options.height,
    deviceScaleFactor: options.deviceScaleFactor,
    platform,
    extraArgs: baseExtraArgs,
  });

  try {
    return await spawnAndDiscoverHostBrowser(binary, args, {
      profileDir: options.profileDir,
      platform,
      env,
      startupTimeoutMs,
      skipLockCleanup: reapRes.skippedLockCleanup,
    });
  } catch (err) {
    // On headless Windows VMs / RDP sessions or GPU-less Linux hosts, Chromium's GPU process
    // can exit or crash-loop before CDP comes up. Retry once with --disable-gpu before failing over.
    const errMsg = err instanceof Error ? err.message : String(err);
    const canRetrySoftwareGpu =
      (platform === 'win32' || platform === 'linux') &&
      !args.includes('--disable-gpu') &&
      (/exited before CDP became ready/i.test(errMsg) || /\[end of stack trace\]/i.test(errMsg));
    if (!canRetrySoftwareGpu) {
      throw err;
    }
    const fallbackArgs = buildHostBrowserLaunchArgs({
      profileDir: options.profileDir,
      egressBrowserPort: options.egressBrowserPort,
      width: options.width,
      height: options.height,
      deviceScaleFactor: options.deviceScaleFactor,
      platform,
      extraArgs: [
        ...baseExtraArgs,
        '--disable-gpu',
        ...(platform === 'linux' && !baseExtraArgs.includes('--disable-dev-shm-usage')
          ? ['--disable-dev-shm-usage']
          : []),
      ],
    });
    return await spawnAndDiscoverHostBrowser(binary, fallbackArgs, {
      profileDir: options.profileDir,
      platform,
      env,
      startupTimeoutMs,
      skipLockCleanup: reapRes.skippedLockCleanup,
    });
  }
}
