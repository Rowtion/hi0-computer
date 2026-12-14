import { execFile, spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, posix, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  buildHostToolEnv,
  getDefaultBaseDataDir,
  getDefaultGuestArch,
  killProcessTree,
  type GuestArch,
  type VmRuntimeKind,
} from './platform.js';
import {
  ensureSpaceSubdirs,
  isSafeNewOrExistingSpaceDir,
  type LinkedHostFolder,
} from './space-config.js';
import { ensureAppleContainerKernelFromMirror } from './apple-container-installer.js';
import { HI0_HOSTFS_FUSE_BOOTSTRAP_PY } from './hostfs-fuse-bootstrap.js';
import {
  HI0_EGRESS_FIREWALL_APPLY_PY,
  normalizeNetworkEgressPolicy,
  type NetworkEgressApplyOptions,
  type NetworkEgressApplyStatus,
  type NetworkEgressPolicy,
} from './network-egress.js';

const LIBREOFFICE_DEFAULTS_XCD = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<oor:data xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:oor="http://openoffice.org/2001/registry">',
  '  <dependency file="main"/>',
  '  <oor:component-data oor:name="Common" oor:package="org.openoffice.Office">',
  '    <node oor:name="Save">',
  '      <node oor:name="Document">',
  '        <prop oor:name="WarnAlienFormat" oor:finalized="true">',
  '          <value>false</value>',
  '        </prop>',
  '      </node>',
  '    </node>',
  '  </oor:component-data>',
  '</oor:data>',
].join('\n');

const ENSURE_LIBREOFFICE_DEFAULTS_PY = [
  'import os',
  'd = "/usr/lib/libreoffice/share/registry"',
  'p = os.path.join(d, "zz-hi0-defaults.xcd")',
  `content = ${JSON.stringify(LIBREOFFICE_DEFAULTS_XCD)}`,
  'if os.path.isdir(d):',
  '    existing = open(p, "r", encoding="utf-8").read() if os.path.exists(p) else ""',
  '    if existing != content:',
  '        with open(p, "w", encoding="utf-8") as f: f.write(content)',
  '        os.chmod(p, 0o644)',
  'stale = "/etc/libreoffice/registry/hi0-defaults.xcd"',
  'if os.path.exists(stale):',
  '    try: os.remove(stale)',
  '    except OSError: pass',
].join('\n');

const FORCE_CLOSE_CHROMIUM_PY = [
  'import os, signal, subprocess, time',
  'profile = "/var/lib/hi0-browser-profile"',
  'def live_pids():',
  '    r = subprocess.run(["pgrep", "-f", f"--user-data-dir={profile}"], capture_output=True, text=True)',
  '    out = []',
  '    for tok in (r.stdout or "").split():',
  '        if not tok.isdigit(): continue',
  '        pid = int(tok)',
  '        if pid == os.getpid(): continue',
  '        try:',
  '            st = open(f"/proc/{pid}/stat", "r").read()',
  '            state = st[st.rfind(")") + 2:st.rfind(")") + 3]',
  '            if state != "Z": out.append(pid)',
  '        except OSError: pass',
  '    return out',
  'pids = live_pids()',
  'if pids:',
  '    for p in pids:',
  '        try: os.kill(p, signal.SIGTERM)',
  '        except OSError: pass',
  '    deadline = time.time() + 0.45',
  '    while time.time() < deadline and live_pids():',
  '        time.sleep(0.05)',
  '    for p in live_pids():',
  '        try: os.kill(p, signal.SIGKILL)',
  '        except OSError: pass',
  'for lock in ("SingletonLock", "SingletonSocket", "SingletonCookie"):',
  '    try: os.unlink(os.path.join(profile, lock))',
  '    except OSError: pass',
].join('\n');

const execFileAsync = promisify(execFile);

/**
 * Spawn a child process and pipe a UTF-8 script/payload via stdin so large
 * scripts (such as `HI0_EGRESS_FIREWALL_APPLY_PY`) never approach Windows
 * `CreateProcessW`'s 32,767-character command-line limit when invoking `wsl.exe`.
 */
function runProcessWithStdin(
  command: string,
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv; stdin: string; timeoutMs: number; maxBufferBytes: number },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, {
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let settled = false;
    let timedOut = false;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        rejectPromise(err);
      } else {
        resolvePromise({
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
        });
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
      finish(new Error(`Command timed out after ${options.timeoutMs}ms`));
    }, options.timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutBytes < options.maxBufferBytes) {
        const remaining = options.maxBufferBytes - stdoutBytes;
        stdoutChunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk);
      }
      stdoutBytes += chunk.length;
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBytes < options.maxBufferBytes) {
        const remaining = options.maxBufferBytes - stderrBytes;
        stderrChunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk);
      }
      stderrBytes += chunk.length;
    });
    child.on('error', (err) => finish(err));
    child.on('close', (code) => {
      if (timedOut) return;
      const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim();
      if (code !== 0) {
        finish(new Error(stderrText || `Command exited with code ${code ?? 'null'}`));
        return;
      }
      finish();
    });

    child.stdin?.on('error', () => {
      // Ignore async EPIPE if the child exits before draining all stdin
    });
    child.stdin?.end(options.stdin, 'utf8');
  });
}

export interface GuestAppInfo {
  id: string;
  title?: string;
  kind?: 'builtin' | 'catalog' | 'desktop' | 'cli' | 'apt' | 'deb-url' | 'tarball' | 'local-service';
  category?: string;
  description?: string;
  url?: string;
  wmAppIds?: string[];
  installedSizeMB?: number;
  installed: boolean;
  preinstalled: boolean;
  running: boolean;
  pid: number | null;
  pinnedInDock?: boolean;
}

export interface InstallAppOptions {
  extraPackages?: string[];
  kind?: string;
  artifactUrl?: string;
  artifactSha256?: string;
}

export interface CdpTarget {
  targetId: string;
  type: string;
  title: string;
  url: string;
  attached?: boolean;
  webSocketDebuggerUrl?: string;
  tabId?: string;
  appId?: string;
}

export interface CdpCommandResult<T = unknown> {
  ok: boolean;
  targetId?: string | null;
  sessionId?: string | null;
  result?: T;
  error?: string;
}

export interface CdpBatchCommand {
  method: string;
  params?: Record<string, unknown>;
}

export interface CdpBatchResult {
  ok: boolean;
  targetId?: string | null;
  sessionId?: string | null;
  results?: unknown[];
  error?: string;
}

export interface ShellExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  stdoutTruncated?: boolean;
  stderrTruncated?: boolean;
  cwd: string;
  user: 'shelluser';
}

export function trimIncompleteUtf8Tail(buf: Buffer): Buffer {
  if (buf.length === 0) return buf;
  let idx = buf.length - 1;
  let contBytes = 0;
  while (idx >= 0 && contBytes < 3 && (buf[idx]! & 0xc0) === 0x80) {
    contBytes += 1;
    idx -= 1;
  }
  if (idx < 0) {
    return buf.subarray(0, buf.length - contBytes);
  }
  const lead = buf[idx]!;
  let expectedLen = 1;
  if (lead < 0x80) {
    expectedLen = 1;
  } else if ((lead & 0xe0) === 0xc0) {
    expectedLen = 2;
  } else if ((lead & 0xf0) === 0xe0) {
    expectedLen = 3;
  } else if ((lead & 0xf8) === 0xf0) {
    expectedLen = 4;
  } else {
    return buf.subarray(0, idx);
  }
  if (expectedLen > 1 && contBytes + 1 < expectedLen) {
    return buf.subarray(0, idx);
  }
  return buf;
}

export interface AtspiAppInfo {
  index: number;
  name: string;
  pid: number | null;
  windows: Array<{
    index: number;
    name: string;
    role: string;
    bounds: { x: number; y: number; width: number; height: number } | null;
  }>;
}

export interface AtspiObservedNode {
  path: number[];
  role: string;
  name: string;
  description: string;
  text: string;
  value?: string | number;
  minValue?: number;
  maxValue?: number;
  actions: string[];
  states: string[];
  bounds: { x: number; y: number; width: number; height: number } | null;
  screenBounds: { x: number; y: number; width: number; height: number } | null;
}

export interface AtspiObserveResult {
  ok: boolean;
  appName: string;
  windowTitle: string;
  windowBounds: { x: number; y: number; width: number; height: number } | null;
  nodes: AtspiObservedNode[];
  complete?: boolean;
  truncated?: boolean;
  nodesObserved?: number;
  truncatedReasons?: string[];
  offscreenSkipped?: number;
  modalBlocking?: boolean;
  modalTitle?: string;
  error?: string;
}

export interface AtspiActResult {
  ok: boolean;
  method?: string;
  actionName?: string;
  value?: number;
  availableActions?: string[];
  fallbackNeeded?: boolean;
  stale?: boolean;
  errorCode?: string;
  expectedRole?: string;
  actualRole?: string;
  expectedName?: string;
  actualName?: string;
  error?: string;
  bounds?: { x: number; y: number; width: number; height: number } | null;
  screenBounds?: { x: number; y: number; width: number; height: number } | null;
}

export interface RuntimeResources {
  cpuCores: number;
  memoryTotalMb: number;
  memoryAvailableMb: number;
  diskTotalGb: number;
  diskFreeGb: number;
}

export interface GpuAccelerationStatus {
  mode: string;
  available: boolean;
  active: boolean;
  backend: 'd3d12' | 'software' | string;
  device?: string | null;
  wslLibDir?: string | null;
  cudaAvailable?: boolean;
  adapter?: string | null;
  chromiumGpu?: boolean;
  fallbackActive?: boolean;
  fallbackReason?: string;
  reason?: string;
}

export interface LaunchCompatibilityIssue {
  code: 'WAYLAND_INCOMPATIBLE' | string;
  app: string;
  title?: string;
  reason?: string;
  suggestion?: string;
  error?: string;
  message?: string;
  logSnippet?: string;
  exitCode?: number | null;
  detectedAt?: number;
}

export type GuestVaultEvent =
  | {
      type: 'login_form_detected';
      url: string;
      domain: string;
      title?: string;
      ts?: number;
    }
  | {
      type: 'credential_submitted';
      url: string;
      domain: string;
      title?: string;
      username: string;
      secret: string;
      ts?: number;
    }
  | {
      type: 'git_credential_request';
      reqId: string;
      protocol: string;
      host: string;
      ts?: number;
    };

export interface LaunchAppResult {
  ok: boolean;
  app?: string;
  pid?: number | null;
  alreadyRunning?: boolean;
  openedUrl?: string;
  targetId?: string;
  tabId?: string;
  cdp?: boolean;
  error?: string;
  code?: string;
  title?: string;
  reason?: string;
  suggestion?: string;
  logSnippet?: string;
  incompatible?: boolean;
}

export interface EngineDiagnostics {
  available: boolean;
  needsReboot?: boolean;
  needsKernelUpdate?: boolean;
  message?: string;
}

export interface GuestExecSpec {
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
}

export interface VmStatus {
  runtime: VmRuntimeKind;
  vmName: string;
  image: string;
  guestArch?: GuestArch;
  vmRunning: boolean;
  waylandReady: boolean;
  firewallActive?: boolean;
  blockedCidrs?: string[];
  resources?: RuntimeResources;
  gpu?: GpuAccelerationStatus;
  workspaceDir: string;
  linkedFolders?: LinkedHostFolder[];
  apps: GuestAppInfo[];
  recentLaunchIssues?: LaunchCompatibilityIssue[];
  error?: string;
}

export interface VmDriverOptions {
  vmName?: string;
  image?: string;
  guestArch?: GuestArch;
  displayPort?: number;
  launcherPort?: number;
  memory?: string;
  shmSize?: string;
  cpus?: number;
  baseDataDir?: string;
  workspaceDir?: string;
  linkedFolders?: LinkedHostFolder[];
  egressPolicy?: NetworkEgressPolicy;
  /**
   * Optional explicit per-boot `HI0_LAUNCHER_TOKEN` shared between Hub and `guest_launcher.py`.
   * When omitted in container modes, a fresh 256-bit random token is provisioned per boot.
   */
  launcherToken?: string;
  /**
   * When true, Hub runs directly inside the Linux guest container alongside
   * `wlandr` (:48080) and `guest_launcher.py` (:48081), skipping container CLI.
   */
  localMode?: boolean;
}

export const DEFAULT_APPS: GuestAppInfo[] = [
  {
    id: 'chromium',
    title: 'Chromium',
    kind: 'builtin',
    installed: true,
    preinstalled: true,
    running: false,
    pid: null,
    pinnedInDock: true,
  },
  {
    id: 'nautilus',
    title: 'Files',
    kind: 'builtin',
    installed: true,
    preinstalled: true,
    running: false,
    pid: null,
    pinnedInDock: false,
  },
  {
    id: 'foot',
    title: 'Terminal',
    kind: 'builtin',
    installed: true,
    preinstalled: true,
    running: false,
    pid: null,
    pinnedInDock: true,
  },
  {
    id: 'eog',
    title: 'Photos',
    kind: 'builtin',
    installed: true,
    preinstalled: true,
    running: false,
    pid: null,
    pinnedInDock: false,
  },
  {
    id: 'gnome-text-editor',
    title: 'Text Editor',
    kind: 'builtin',
    installed: true,
    preinstalled: true,
    running: false,
    pid: null,
    pinnedInDock: false,
  },
  {
    id: 'papers',
    title: 'Documents',
    kind: 'builtin',
    installed: true,
    preinstalled: true,
    running: false,
    pid: null,
    pinnedInDock: false,
  },
];

const APP_ICON_PY_SCRIPT = `
import base64, glob, json, os, sys

app_id = sys.argv[1].strip()
aliases = {
    "nautilus": ["org.gnome.Nautilus", "nautilus", "system-file-manager", "folder"],
    "eog": ["org.gnome.eog", "eog", "image-x-generic"],
    "loupe": ["org.gnome.Loupe", "loupe", "image-x-generic"],
    "gnome-text-editor": ["org.gnome.TextEditor", "gnome-text-editor", "accessories-text-editor"],
    "papers": ["org.gnome.Papers", "papers", "org.gnome.Evince", "accessories-document-viewer"],
    "celluloid": ["io.github.celluloid_player.Celluloid", "celluloid", "multimedia-video-player"],
    "pcmanfm": ["pcmanfm", "system-file-manager", "folder"],
    "l3afpad": ["l3afpad", "accessories-text-editor"],
    "mousepad": ["org.xfce.mousepad", "mousepad", "accessories-text-editor"],
    "galculator": ["galculator", "accessories-calculator"],
    "ristretto": ["org.xfce.ristretto", "ristretto", "image-x-generic"],
    "footclient": ["foot"],
}

names = []
desktop_dirs = [
    "/opt/hi0-apps/user/applications",
    "/home/guiuser/.local/share/applications",
    "/usr/share/applications",
    "/usr/local/share/applications",
]
desktop_candidates = [
    f"{d}/{app_id}.desktop" for d in desktop_dirs
]
for d in desktop_dirs:
    for dp in glob.glob(f"{d}/*.desktop"):
        base = os.path.basename(dp)[:-8].lower()
        if base == app_id.lower() or base.endswith("." + app_id.lower()):
            if dp not in desktop_candidates:
                desktop_candidates.append(dp)

for dp in desktop_candidates:
    if not os.path.isfile(dp):
        continue
    try:
        with open(dp, "r", encoding="utf-8", errors="ignore") as f:
            for line in f:
                s = line.strip()
                if s.startswith("Icon="):
                    val = s.split("=", 1)[1].strip()
                    if val and val not in names:
                        names.append(val)
                    break
    except Exception:
        pass

for extra in [app_id, *aliases.get(app_id, [])]:
    if extra and extra not in names:
        names.append(extra)

def pick_icon():
    search_dirs = [
        "/opt/hi0-apps/user/icons",
        "/home/guiuser/.local/share/icons",
        "/usr/share/icons/hicolor/scalable/apps",
        "/usr/share/icons/hicolor/256x256/apps",
        "/usr/share/icons/hicolor/128x128/apps",
        "/usr/share/icons/hicolor/96x96/apps",
        "/usr/share/icons/hicolor/64x64/apps",
        "/usr/share/icons/hicolor/48x48/apps",
        "/usr/share/icons/Adwaita/scalable/apps",
        "/usr/share/icons/Adwaita/scalable/places",
        "/usr/share/pixmaps",
    ]
    for name in names:
        if name.startswith("/") and os.path.isfile(name):
            ext = os.path.splitext(name)[1].lower().lstrip(".")
            if ext in ("svg", "png", "webp", "jpg", "jpeg"):
                return name, ("jpg" if ext == "jpeg" else ext)
        for d in search_dirs:
            if not os.path.isdir(d):
                continue
            for ext in ("svg", "png", "webp", "jpg"):
                cand = os.path.join(d, f"{name}.{ext}")
                if os.path.isfile(cand):
                    return cand, ext
    return None, None

path, ext = pick_icon()
if not path:
    sys.exit(0)
data = open(path, "rb").read()
if not data or len(data) > 512 * 1024:
    sys.exit(0)
mime_map = {"svg": "image/svg+xml", "png": "image/png", "webp": "image/webp", "jpg": "image/jpeg"}
print(json.dumps({"ext": ext, "mime": mime_map.get(ext, "application/octet-stream"), "b64": base64.b64encode(data).decode("ascii")}))
`;

/**
 * Shared HTTP guest-launcher + lifecycle base class for all Hi0 VM drivers
 * (Apple Container on macOS, WSL2 on Windows, Docker/Podman on Windows/Linux).
 */
export function resolveAllowedShellCwd(requestedCwd?: string): string {
  const requested = requestedCwd?.trim() ? requestedCwd.trim() : '/workspace';
  const resolvedCwd = posix.resolve('/workspace', requested);
  if (resolvedCwd === '/workspace' || resolvedCwd.startsWith('/workspace/')) {
    return resolvedCwd;
  }
  if (resolvedCwd === '/projects' || resolvedCwd === '/host') {
    return resolvedCwd;
  }
  for (const prefix of ['/projects/', '/host/'] as const) {
    if (resolvedCwd.startsWith(prefix)) {
      const rest = resolvedCwd.slice(prefix.length);
      const mountName = rest.split('/')[0] ?? '';
      if (/^[A-Za-z0-9._-]+$/.test(mountName) && mountName !== '.' && mountName !== '..') {
        return resolvedCwd;
      }
    }
  }
  throw new Error(`Working directory must stay inside /workspace, /projects, or /host: ${resolvedCwd}`);
}

export abstract class BaseHttpGuestVmDriver {
  abstract readonly runtime: VmRuntimeKind;
  readonly imageFormat: 'oci' | 'wsl-rootfs' = 'oci';
  readonly guestArch: GuestArch;
  readonly vmName: string;
  readonly image: string;
  readonly displayPort: number;
  readonly launcherPort: number;
  memory: string;
  readonly shmSize: string;
  cpus: number;
  readonly baseDataDir: string;
  workspaceDir: string;
  linkedFolders: LinkedHostFolder[];
  egressPolicy: NetworkEgressPolicy | null;
  readonly profileDir: string;
  readonly appsDir: string;
  readonly localMode: boolean;

  protected launcherToken: string;
  protected hasPersistedLauncherToken = false;
  private pendingStatus: Promise<VmStatus> | null = null;
  private lifecycleTail: Promise<unknown> = Promise.resolve();

  constructor(options: VmDriverOptions = {}) {
    this.vmName = options.vmName ?? 'hi0-computer';
    this.image = options.image ?? 'hi0-runtime:v1';
    this.guestArch = options.guestArch ?? getDefaultGuestArch();
    this.displayPort = options.displayPort ?? 18080;
    this.launcherPort = options.launcherPort ?? 18081;
    this.memory = options.memory ?? '4G';
    this.shmSize = options.shmSize ?? '512M';
    this.cpus = options.cpus ?? 4;
    this.baseDataDir = options.baseDataDir ?? getDefaultBaseDataDir();
    this.workspaceDir = options.workspaceDir
      ? resolve(options.workspaceDir)
      : join(this.baseDataDir, 'workspace');
    this.linkedFolders = Array.isArray(options.linkedFolders) ? [...options.linkedFolders] : [];
    this.egressPolicy = options.egressPolicy
      ? normalizeNetworkEgressPolicy(options.egressPolicy)
      : null;
    this.profileDir = join(this.baseDataDir, 'browser-profile');
    this.appsDir = join(this.baseDataDir, 'apps');
    this.localMode = Boolean(options.localMode);
    if (options.launcherToken !== undefined) {
      this.launcherToken = options.launcherToken.trim();
      this.hasPersistedLauncherToken = Boolean(this.launcherToken);
    } else if (this.localMode) {
      this.launcherToken = (process.env.HI0_LAUNCHER_TOKEN ?? '').trim();
      this.hasPersistedLauncherToken = Boolean(this.launcherToken);
    } else {
      const persisted = options.baseDataDir ? this.readPersistedLauncherToken() : null;
      if (persisted) {
        this.launcherToken = persisted;
        this.hasPersistedLauncherToken = true;
      } else {
        this.launcherToken = randomBytes(32).toString('hex');
        this.hasPersistedLauncherToken = false;
      }
    }
  }

  private getLauncherTokenFilePath(): string {
    return join(this.baseDataDir, '.launcher-token');
  }

  protected readPersistedLauncherToken(): string | null {
    try {
      const tokPath = this.getLauncherTokenFilePath();
      if (!existsSync(tokPath)) return null;
      const raw = readFileSync(tokPath, 'utf8').trim();
      return /^[a-f0-9]{32,128}$/i.test(raw) ? raw : null;
    } catch {
      return null;
    }
  }

  protected rotateLauncherToken(): string {
    const next = randomBytes(32).toString('hex');
    this.launcherToken = next;
    this.hasPersistedLauncherToken = true;
    try {
      mkdirSync(this.baseDataDir, { recursive: true });
      const tokPath = this.getLauncherTokenFilePath();
      writeFileSync(tokPath, `${next}\n`, { encoding: 'utf8', mode: 0o600 });
      if (process.platform !== 'win32') {
        chmodSync(tokPath, 0o600);
      }
    } catch {
      // Non-fatal in read-only or ephemeral test contexts
    }
    return next;
  }

  getLauncherToken(): string {
    return this.launcherToken;
  }

  getLauncherAuthHeaders(): Record<string, string> {
    return this.launcherToken ? { 'X-Hi0-Launcher-Token': this.launcherToken } : {};
  }

  protected launcherHeaders(extra?: Record<string, string>): Record<string, string> {
    return {
      ...this.getLauncherAuthHeaders(),
      ...extra,
    };
  }

  protected runSerializedLifecycle<T>(task: () => Promise<T>): Promise<T> {
    const next = this.lifecycleTail.then(task, task);
    this.lifecycleTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  protected env(): NodeJS.ProcessEnv {
    return buildHostToolEnv();
  }

  ensureHostDirs(): void {
    if (!isSafeNewOrExistingSpaceDir(this.workspaceDir)) {
      throw new Error(
        `SPACE_DIR_NOT_EMPTY: Refusing to initialize Hi0 Computer workspace inside non-empty directory ${this.workspaceDir}`,
      );
    }
    ensureSpaceSubdirs(this.workspaceDir);
    for (const internalDir of [this.profileDir, this.appsDir]) {
      if (!existsSync(internalDir)) {
        mkdirSync(internalDir, { recursive: true });
      }
      if (process.platform !== 'win32') {
        // Keep 0o777 strictly limited to internal Application Support directories, never user Space folders.
        try {
          chmodSync(internalDir, 0o777);
        } catch {
          // Non-fatal
        }
      }
    }
    const mountIdPath = join(this.appsDir, '.hi0-mount-id');
    if (!existsSync(mountIdPath)) {
      try {
        writeFileSync(mountIdPath, `${randomBytes(8).toString('hex')}\n`, 'utf8');
      } catch {
        // Non-fatal in read-only test contexts
      }
    }
  }

  abstract checkContainerCli(): Promise<boolean>;
  abstract ensureSystemStarted(): Promise<void>;
  abstract hasImage(imageRef?: string): Promise<boolean>;
  abstract loadImageArchive(tarPath: string): Promise<void>;
  abstract isVmRunning(): Promise<boolean>;
  abstract inspectRunningMappedPorts(): Promise<{ displayPort: number; launcherPort: number } | null>;
  protected abstract ensureGuestStartedUnlocked(): Promise<void>;
  protected abstract stopAndRemoveGuestUnlocked(): Promise<void>;
  protected abstract removeStoppedGuestUnlocked(): Promise<void>;
  protected abstract buildShellExecSpec(command: string, resolvedCwd: string): GuestExecSpec;
  protected abstract buildGuestPythonExecSpec(pyScript: string, arg: string): GuestExecSpec;
  abstract buildGuestPythonSpawnSpec(
    pythonArgs: readonly string[],
    options?: { cwd?: string; user?: 'root' | 'shelluser' | 'guiuser'; interactive?: boolean },
  ): GuestExecSpec;

  buildDockerRelaySpawnSpec(): GuestExecSpec {
    return this.buildGuestPythonSpawnSpec(['/usr/local/lib/hi0/hi0_docker_proxy.py'], {
      cwd: '/workspace',
      user: 'root',
      interactive: true,
    });
  }

  buildHostFsRelaySpawnSpec(): GuestExecSpec {
    return this.buildGuestPythonSpawnSpec(['-u', '-c', HI0_HOSTFS_FUSE_BOOTSTRAP_PY], {
      cwd: '/workspace',
      user: 'root',
      interactive: true,
    });
  }

  /**
   * Spawn the Hi0 Code Mode supervisor inside the existing isolated Linux guest as unprivileged
   * `shelluser` using stdin/stdout framing — works identically across Apple Container, Docker,
   * and WSL with zero container image rebuild required.
   */
  buildCodeModeSpawnSpec(runnerPyCode: string, cwd: string): GuestExecSpec {
    if (this.localMode) {
      const localEnv: NodeJS.ProcessEnv = {
        ...this.env(),
        HOME: '/home/shelluser',
        USER: 'shelluser',
        PATH: '/opt/hi0-apps/user/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
      };
      delete localEnv.HI0_LAUNCHER_TOKEN;
      const runuserBin = existsSync('/usr/sbin/runuser')
        ? '/usr/sbin/runuser'
        : existsSync('/sbin/runuser')
          ? '/sbin/runuser'
          : existsSync('/usr/bin/runuser')
            ? '/usr/bin/runuser'
            : null;
      if (runuserBin) {
        return {
          command: runuserBin,
          args: ['-u', 'shelluser', '--', 'python3', '-u', '-c', runnerPyCode],
          env: localEnv,
        };
      }
      return {
        command: 'python3',
        args: ['-u', '-c', runnerPyCode],
        env: localEnv,
      };
    }

    return this.buildGuestPythonSpawnSpec(['-u', '-c', runnerPyCode], {
      cwd: cwd || '/workspace',
      user: 'shelluser',
      interactive: true,
    });
  }

  async getEngineDiagnostics(): Promise<EngineDiagnostics> {
    const available = await this.checkContainerCli();
    return { available };
  }

  async setLinkedFolders(
    folders: readonly LinkedHostFolder[],
  ): Promise<{ changed: boolean; recreated: boolean }> {
    return this.runSerializedLifecycle(async () => {
      const normalizeSig = (list: readonly LinkedHostFolder[]) =>
        list.map((f) => `${f.mountName}:${f.hostPath}:${f.readOnly ? 'ro' : 'rw'}`).join('|');
      const changed = normalizeSig(this.linkedFolders) !== normalizeSig(folders);
      this.linkedFolders = folders.map((f) => ({ ...f }));
      if (!changed) {
        return { changed: false, recreated: false };
      }
      const running = await this.isVmRunning();
      if (running) {
        await this.resetUnlocked();
        return { changed: true, recreated: true };
      }
      await this.removeStoppedGuestUnlocked();
      return { changed: true, recreated: false };
    });
  }

  async setWorkspaceDir(dir: string): Promise<{ changed: boolean; recreated: boolean }> {
    return this.runSerializedLifecycle(async () => {
      const nextDir = resolve(dir);
      const changed = nextDir !== this.workspaceDir;
      this.workspaceDir = nextDir;
      this.ensureHostDirs();
      if (!changed) {
        return { changed: false, recreated: false };
      }
      const running = await this.isVmRunning();
      if (running) {
        await this.resetUnlocked();
        return { changed: true, recreated: true };
      }
      await this.removeStoppedGuestUnlocked();
      return { changed: true, recreated: false };
    });
  }

  protected async fetchGuestHealth(): Promise<{
    waylandReady: boolean;
    firewallActive: boolean;
    blockedCidrs: string[];
    resources?: RuntimeResources;
    gpu?: GpuAccelerationStatus;
    apps: GuestAppInfo[];
    recentLaunchIssues?: LaunchCompatibilityIssue[];
  } | null> {
    try {
      const res = await fetch(`http://127.0.0.1:${this.launcherPort}/health`, {
        headers: this.launcherHeaders(),
        signal: AbortSignal.timeout(4_000),
      });
      if (!res.ok) return null;
      const body = (await res.json()) as {
        ok?: boolean;
        waylandReady?: boolean;
        firewallActive?: boolean;
        blockedCidrs?: unknown;
        resources?: RuntimeResources;
        gpu?: GpuAccelerationStatus;
        apps?: GuestAppInfo[];
        recentLaunchIssues?: LaunchCompatibilityIssue[];
      };
      if (!body.ok) return null;
      return {
        waylandReady: Boolean(body.waylandReady),
        firewallActive: Boolean(body.firewallActive),
        blockedCidrs: Array.isArray(body.blockedCidrs)
          ? body.blockedCidrs.filter((c): c is string => typeof c === 'string' && c.length > 0)
          : [],
        resources:
          body.resources && typeof body.resources === 'object'
            ? {
                ...body.resources,
                cpuCores:
                  typeof body.resources.cpuCores === 'number' && body.resources.cpuCores > 0
                    ? Math.min(body.resources.cpuCores, this.cpus)
                    : this.cpus,
              }
            : undefined,
        ...(body.gpu && typeof body.gpu === 'object' ? { gpu: body.gpu } : {}),
        apps: Array.isArray(body.apps)
          ? body.apps.filter((a) => (a as { kind?: string }).kind !== 'webapp')
          : DEFAULT_APPS,
        ...(Array.isArray(body.recentLaunchIssues) && body.recentLaunchIssues.length > 0
          ? { recentLaunchIssues: body.recentLaunchIssues }
          : {}),
      };
    } catch {
      return null;
    }
  }

  async ensureRunning(): Promise<VmStatus> {
    return this.runSerializedLifecycle(() => this.ensureRunningUnlocked());
  }

  protected async ensureRunningUnlocked(): Promise<VmStatus> {
    if (!this.localMode) {
      this.ensureHostDirs();
      await this.ensureSystemStarted();
      await this.ensureGuestStartedUnlocked();
    }

    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const health = await this.fetchGuestHealth();
      if (health?.waylandReady) {
        return {
          runtime: this.runtime,
          vmName: this.vmName,
          image: this.image,
          guestArch: this.guestArch,
          vmRunning: true,
          waylandReady: true,
          firewallActive: health.firewallActive,
          blockedCidrs: health.blockedCidrs,
          ...(health.resources ? { resources: health.resources } : {}),
          ...(health.gpu ? { gpu: health.gpu } : {}),
          workspaceDir: this.workspaceDir,
          linkedFolders: this.linkedFolders,
          apps: health.apps,
        };
      }
      await new Promise((r) => setTimeout(r, 250));
    }

    return this.status();
  }

  async status(): Promise<VmStatus> {
    if (this.pendingStatus) {
      return this.pendingStatus;
    }

    const job = (async (): Promise<VmStatus> => {
      const health = await this.fetchGuestHealth();
      if (health !== null) {
        return {
          runtime: this.runtime,
          vmName: this.vmName,
          image: this.image,
          guestArch: this.guestArch,
          vmRunning: true,
          waylandReady: Boolean(health.waylandReady),
          firewallActive: health.firewallActive,
          blockedCidrs: health.blockedCidrs,
          ...(health.resources ? { resources: health.resources } : {}),
          ...(health.gpu ? { gpu: health.gpu } : {}),
          workspaceDir: this.workspaceDir,
          linkedFolders: this.linkedFolders,
          apps: health.apps,
          ...(health.recentLaunchIssues?.length ? { recentLaunchIssues: health.recentLaunchIssues } : {}),
        };
      }

      const running = await this.isVmRunning();
      return {
        runtime: this.runtime,
        vmName: this.vmName,
        image: this.image,
        guestArch: this.guestArch,
        vmRunning: running,
        waylandReady: false,
        firewallActive: false,
        blockedCidrs: [],
        workspaceDir: this.workspaceDir,
        linkedFolders: this.linkedFolders,
        apps: DEFAULT_APPS,
      };
    })();

    this.pendingStatus = job;
    try {
      return await job;
    } finally {
      if (this.pendingStatus === job) {
        this.pendingStatus = null;
      }
    }
  }

  private libreOfficeDefaultsApplied = false;

  private async ensureLibreOfficeNoAlienWarning(): Promise<void> {
    if (this.libreOfficeDefaultsApplied) return;
    this.libreOfficeDefaultsApplied = true;
    try {
      const spec = this.buildGuestPythonSpawnSpec(['-c', ENSURE_LIBREOFFICE_DEFAULTS_PY], {
        cwd: '/workspace',
        user: 'root',
        interactive: false,
      });
      await execFileAsync(spec.command, spec.args, { env: spec.env, timeout: 4_000 }).catch(() => undefined);
    } catch {
      // Non-fatal
    }
  }

  async launchApp(app: string, args?: string[]): Promise<LaunchAppResult> {
    const trimmedApp = app.trim();
    if (/^(?:libreoffice|soffice|scalc|swriter|simpress)/i.test(trimmedApp)) {
      await this.ensureLibreOfficeNoAlienWarning();
    }
    const browserTabUrl =
      /^https?:\/\//i.test(trimmedApp) && (!args || args.length === 0)
        ? trimmedApp
        : trimmedApp === 'chromium' &&
            args &&
            args.length === 1 &&
            typeof args[0] === 'string' &&
            args[0].trim().length > 0 &&
            !args[0].trim().startsWith('-')
          ? args[0].trim()
          : null;
    if (browserTabUrl) {
      try {
        const tabRes = await fetch(`http://127.0.0.1:${this.launcherPort}/browser/tabs/new`, {
          method: 'POST',
          headers: this.launcherHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ url: browserTabUrl }),
          signal: AbortSignal.timeout(10_000),
        });
        if (tabRes.ok) {
          const tabBody = (await tabRes.json()) as {
            ok?: boolean;
            tab?: { id?: string; url?: string; targetId?: string | null };
            tabs?: unknown[];
          };
          if (tabBody.ok) {
            return {
              ok: true,
              app: 'chromium',
              alreadyRunning: (tabBody.tabs?.length ?? 0) > 1,
              openedUrl: tabBody.tab?.url ?? browserTabUrl,
              ...(tabBody.tab?.targetId ? { targetId: tabBody.tab.targetId } : {}),
              ...(tabBody.tab?.id ? { tabId: tabBody.tab.id } : {}),
              cdp: true,
            };
          }
        }
      } catch {
        // Fall back to standard /launch endpoint if /browser/tabs/new is unavailable
      }
    }
    const res = await fetch(`http://127.0.0.1:${this.launcherPort}/launch`, {
      method: 'POST',
      headers: this.launcherHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ app, ...(args && args.length > 0 ? { args } : {}) }),
      signal: AbortSignal.timeout(10_000),
    });
    return (await res.json()) as LaunchAppResult;
  }

  async getLaunchIssues(app?: string): Promise<LaunchCompatibilityIssue[]> {
    try {
      const qs = app ? `?app=${encodeURIComponent(app)}` : '';
      const res = await fetch(`http://127.0.0.1:${this.launcherPort}/launch/issues${qs}`, {
        headers: this.launcherHeaders(),
        signal: AbortSignal.timeout(3_000),
      });
      if (!res.ok) return [];
      const body = (await res.json()) as { ok?: boolean; issues?: LaunchCompatibilityIssue[] };
      return body.ok && Array.isArray(body.issues) ? body.issues : [];
    } catch {
      return [];
    }
  }

  async pollVaultEvents(): Promise<GuestVaultEvent[]> {
    // Zero-custody password policy: password vault capture has been permanently removed.
    return [];
  }

  async replyGitCredential(
    _reqId: string,
    _reply: { found: boolean; username?: string; password?: string },
  ): Promise<void> {
    // Zero-custody password policy: no-op.
  }

  async installApp(
    appOrPkg: string,
    pkg?: string,
    options?: InstallAppOptions,
  ): Promise<{ ok: boolean; app?: string; pkg?: string; alreadyInstalled?: boolean; error?: string }> {
    try {
      const res = await fetch(`http://127.0.0.1:${this.launcherPort}/install`, {
        method: 'POST',
        headers: this.launcherHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          app: appOrPkg,
          ...(pkg ? { pkg } : {}),
          ...(options?.extraPackages?.length ? { extraPackages: options.extraPackages } : {}),
          ...(options?.kind ? { kind: options.kind } : {}),
          ...(options?.artifactUrl ? { artifactUrl: options.artifactUrl } : {}),
          ...(options?.artifactSha256 ? { artifactSha256: options.artifactSha256 } : {}),
        }),
        signal: AbortSignal.timeout(360_000),
      });
      return (await res.json()) as {
        ok: boolean;
        app?: string;
        pkg?: string;
        alreadyInstalled?: boolean;
        error?: string;
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async uninstallApp(
    id: string,
  ): Promise<{ ok: boolean; uninstalled?: string; apps?: GuestAppInfo[]; error?: string }> {
    try {
      const res = await fetch(
        `http://127.0.0.1:${this.launcherPort}/apps/uninstall?id=${encodeURIComponent(id)}`,
        {
          method: 'DELETE',
          headers: this.launcherHeaders(),
          signal: AbortSignal.timeout(120_000),
        },
      );
      return (await res.json()) as {
        ok: boolean;
        uninstalled?: string;
        apps?: GuestAppInfo[];
        error?: string;
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  private validateOptionalCdpPort(cdpPort?: number): number | undefined {
    if (cdpPort === undefined) return undefined;
    if (typeof cdpPort !== 'number' || !Number.isInteger(cdpPort) || cdpPort < 1024 || cdpPort > 65535) {
      throw new Error(`Invalid cdpPort: ${String(cdpPort)} (must be integer 1024..65535)`);
    }
    return cdpPort;
  }

  async cdpTargets(cdpPort?: number): Promise<CdpTarget[]> {
    const validPort = this.validateOptionalCdpPort(cdpPort);
    const query = validPort !== undefined ? `?port=${encodeURIComponent(String(validPort))}` : '';
    const res = await fetch(`http://127.0.0.1:${this.launcherPort}/cdp/targets${query}`, {
      headers: this.launcherHeaders(),
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) {
      return [];
    }
    const body = (await res.json()) as { ok?: boolean; targets?: CdpTarget[] };
    return Array.isArray(body.targets) ? body.targets : [];
  }

  async cdpCommand<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    targetId?: string,
    cdpPort?: number,
  ): Promise<CdpCommandResult<T>> {
    const validPort = this.validateOptionalCdpPort(cdpPort);
    const res = await fetch(`http://127.0.0.1:${this.launcherPort}/cdp/command`, {
      method: 'POST',
      headers: this.launcherHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        method,
        params,
        targetId,
        ...(validPort !== undefined ? { cdpPort: validPort } : {}),
      }),
      signal: AbortSignal.timeout(20_000),
    });
    return (await res.json()) as CdpCommandResult<T>;
  }

  async cdpBatch(
    commands: readonly CdpBatchCommand[],
    targetId?: string,
    cdpPort?: number,
  ): Promise<CdpBatchResult> {
    const validPort = this.validateOptionalCdpPort(cdpPort);
    const res = await fetch(`http://127.0.0.1:${this.launcherPort}/cdp/batch`, {
      method: 'POST',
      headers: this.launcherHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        commands,
        targetId,
        ...(validPort !== undefined ? { cdpPort: validPort } : {}),
      }),
      signal: AbortSignal.timeout(20_000),
    });
    return (await res.json()) as CdpBatchResult;
  }

  async execShell(
    command: string,
    options: {
      cwd?: string;
      timeoutMs?: number;
      maxBytes?: number;
      stdin?: string | Buffer;
      signal?: AbortSignal;
      onChunk?: (stream: 'stdout' | 'stderr', chunk: string) => void;
    } = {},
  ): Promise<ShellExecResult> {
    const resolvedCwd = resolveAllowedShellCwd(options.cwd);
    const timeoutMs = Math.max(500, Math.min(options.timeoutMs ?? 60_000, 3_600_000));
    const maxBytes =
      typeof options.maxBytes === 'number' && Number.isFinite(options.maxBytes) && options.maxBytes > 0
        ? Math.min(64 * 1024 * 1024, Math.floor(options.maxBytes))
        : 4 * 1024 * 1024;
    const hasStdin = options.stdin !== undefined;
    const stdioMode: ['pipe' | 'ignore', 'pipe', 'pipe'] = [
      hasStdin ? 'pipe' : 'ignore',
      'pipe',
      'pipe',
    ];
    const usePosixProcessGroup = this.localMode && process.platform !== 'win32';

    return new Promise<ShellExecResult>((resolveResult) => {
      const child = this.localMode
        ? (() => {
            const safeCwd = existsSync(resolvedCwd) ? resolvedCwd : '/workspace';
            const runuserBin = existsSync('/usr/sbin/runuser')
              ? '/usr/sbin/runuser'
              : existsSync('/sbin/runuser')
                ? '/sbin/runuser'
                : existsSync('/usr/bin/runuser')
                  ? '/usr/bin/runuser'
                  : null;
            const localEnv: NodeJS.ProcessEnv = {
              ...this.env(),
              HOME: '/home/shelluser',
              USER: 'shelluser',
              PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
            };
            delete localEnv.HI0_LAUNCHER_TOKEN;
            if (runuserBin) {
              return spawn(runuserBin, ['-u', 'shelluser', '--', '/bin/bash', '-lc', command], {
                cwd: safeCwd,
                env: localEnv,
                stdio: stdioMode,
                detached: usePosixProcessGroup,
              });
            }
            const suBin = existsSync('/usr/bin/su') ? '/usr/bin/su' : '/bin/su';
            return spawn(suBin, ['-s', '/bin/bash', 'shelluser', '-c', command], {
              cwd: safeCwd,
              env: localEnv,
              stdio: stdioMode,
              detached: usePosixProcessGroup,
            });
          })()
        : (() => {
            const spec = this.buildShellExecSpec(command, resolvedCwd);
            return spawn(spec.command, spec.args, {
              env: spec.env ?? this.env(),
              stdio: stdioMode,
              windowsHide: true,
            });
          })();

      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      let outBytes = 0;
      let errBytes = 0;
      let stdoutTruncated = false;
      let stderrTruncated = false;
      const outDecoder = options.onChunk ? new StringDecoder('utf8') : null;
      const errDecoder = options.onChunk ? new StringDecoder('utf8') : null;
      let timedOut = false;
      let cancelled = false;
      let settled = false;

      const killChild = () => {
        if (usePosixProcessGroup && child.pid) {
          const pgid = -child.pid;
          try {
            process.kill(pgid, 'SIGTERM');
          } catch {
            // Fall through to tree kill
          }
          setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) {
              try {
                process.kill(pgid, 'SIGKILL');
              } catch {
                // Ignore already exited group
              }
            }
          }, 400).unref();
        }
        killProcessTree(child);
      };

      const onAbort = () => {
        cancelled = true;
        killChild();
      };
      if (options.signal) {
        if (options.signal.aborted) {
          onAbort();
        } else {
          options.signal.addEventListener('abort', onAbort, { once: true });
        }
      }

      const timer = setTimeout(() => {
        timedOut = true;
        killChild();
      }, timeoutMs);

      const cleanup = () => {
        clearTimeout(timer);
        if (options.signal) {
          options.signal.removeEventListener('abort', onAbort);
        }
      };

      if (hasStdin && child.stdin) {
        child.stdin.on('error', () => {
          // Ignore async EPIPE if child exits before reading all stdin
        });
        if (Buffer.isBuffer(options.stdin)) {
          child.stdin.end(options.stdin);
        } else {
          child.stdin.end(String(options.stdin), 'utf8');
        }
      }

      child.stdout?.on('data', (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
        if (outBytes < maxBytes) {
          const remaining = maxBytes - outBytes;
          if (buf.length > remaining) {
            outChunks.push(buf.subarray(0, remaining));
            outBytes = maxBytes;
            stdoutTruncated = true;
          } else {
            outChunks.push(buf);
            outBytes += buf.length;
          }
        } else if (buf.length > 0) {
          stdoutTruncated = true;
        }
        if (outDecoder) {
          const text = outDecoder.write(buf);
          if (text) options.onChunk?.('stdout', text);
        }
      });

      child.stderr?.on('data', (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
        if (errBytes < maxBytes) {
          const remaining = maxBytes - errBytes;
          if (buf.length > remaining) {
            errChunks.push(buf.subarray(0, remaining));
            errBytes = maxBytes;
            stderrTruncated = true;
          } else {
            errChunks.push(buf);
            errBytes += buf.length;
          }
        } else if (buf.length > 0) {
          stderrTruncated = true;
        }
        if (errDecoder) {
          const text = errDecoder.write(buf);
          if (text) options.onChunk?.('stderr', text);
        }
      });

      const decodeCollected = () => {
        if (outDecoder) {
          const rem = outDecoder.end();
          if (rem) options.onChunk?.('stdout', rem);
        }
        if (errDecoder) {
          const rem = errDecoder.end();
          if (rem) options.onChunk?.('stderr', rem);
        }
        const rawOut = Buffer.concat(outChunks);
        const rawErr = Buffer.concat(errChunks);
        const safeOut = stdoutTruncated ? trimIncompleteUtf8Tail(rawOut) : rawOut;
        const safeErr = stderrTruncated ? trimIncompleteUtf8Tail(rawErr) : rawErr;
        return {
          stdout: safeOut.toString('utf8'),
          stderr: safeErr.toString('utf8'),
        };
      };

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        const { stdout, stderr } = decodeCollected();
        resolveResult({
          exitCode: 1,
          stdout,
          stderr: stderr || err.message || String(err),
          ...(stdoutTruncated ? { stdoutTruncated: true } : {}),
          ...(stderrTruncated ? { stderrTruncated: true } : {}),
          cwd: resolvedCwd,
          user: 'shelluser',
        });
      });

      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        cleanup();
        const { stdout, stderr } = decodeCollected();
        resolveResult({
          exitCode: cancelled ? 130 : timedOut ? 124 : typeof code === 'number' ? code : 1,
          stdout,
          stderr: cancelled
            ? `${stderr}${stderr ? '\n' : ''}Job cancelled`
            : timedOut
              ? `${stderr}${stderr ? '\n' : ''}Command timed out after ${timeoutMs}ms`
              : stderr,
          ...(stdoutTruncated ? { stdoutTruncated: true } : {}),
          ...(stderrTruncated ? { stderrTruncated: true } : {}),
          cwd: resolvedCwd,
          user: 'shelluser',
        });
      });
    });
  }

  async atspiApps(): Promise<AtspiAppInfo[]> {
    const res = await fetch(`http://127.0.0.1:${this.launcherPort}/atspi/apps`, {
      headers: this.launcherHeaders(),
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return [];
    const body = (await res.json()) as { ok?: boolean; apps?: AtspiAppInfo[] };
    return Array.isArray(body.apps) ? body.apps : [];
  }

  async atspiObserve(params: {
    app?: string;
    windowTitle?: string;
    maxNodes?: number;
    pid?: number;
    query?: string;
    includeOffscreen?: boolean;
  } = {}): Promise<AtspiObserveResult> {
    const res = await fetch(`http://127.0.0.1:${this.launcherPort}/atspi/observe`, {
      method: 'POST',
      headers: this.launcherHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(8_000),
    });
    return (await res.json()) as AtspiObserveResult;
  }

  async atspiAct(params: {
    path: number[];
    action: 'click' | 'activate' | 'focus' | 'set_text';
    text?: string;
    expectedRole?: string;
    expectedName?: string;
  }): Promise<AtspiActResult> {
    const res = await fetch(`http://127.0.0.1:${this.launcherPort}/atspi/act`, {
      method: 'POST',
      headers: this.launcherHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(8_000),
    });
    return (await res.json()) as AtspiActResult;
  }

  async getGuestClipboard(): Promise<string> {
    const res = await fetch(`http://127.0.0.1:${this.launcherPort}/clipboard`, {
      method: 'GET',
      headers: this.launcherHeaders(),
      signal: AbortSignal.timeout(4_000),
    });
    if (!res.ok) {
      throw new Error(`Failed to read guest clipboard (${res.status})`);
    }
    const body = (await res.json()) as { text?: string };
    return typeof body.text === 'string' ? body.text : '';
  }

  async getGuestSystemStatus(): Promise<Record<string, unknown>> {
    const res = await fetch(`http://127.0.0.1:${this.launcherPort}/system/status`, {
      method: 'GET',
      headers: this.launcherHeaders(),
      signal: AbortSignal.timeout(4_000),
    });
    if (!res.ok) {
      throw new Error(`Failed to inspect guest system (${res.status})`);
    }
    return (await res.json()) as Record<string, unknown>;
  }

  async setGuestClipboard(text: string): Promise<void> {
    const res = await fetch(`http://127.0.0.1:${this.launcherPort}/clipboard`, {
      method: 'POST',
      headers: this.launcherHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(4_000),
    });
    if (!res.ok) {
      throw new Error(`Failed to set guest clipboard (${res.status})`);
    }
  }

  async readAppIcon(
    appId: string,
  ): Promise<{ data: Buffer; contentType: string; ext: string } | null> {
    const cleanId = appId.trim();
    if (!/^[a-zA-Z0-9._-]{1,64}$/.test(cleanId)) return null;

    try {
      const { stdout } = this.localMode
        ? await execFileAsync('python3', ['-c', APP_ICON_PY_SCRIPT, cleanId], {
            env: this.env(),
            timeout: 8_000,
            maxBuffer: 2 * 1024 * 1024,
          })
        : await (async () => {
            const spec = this.buildGuestPythonExecSpec(APP_ICON_PY_SCRIPT, cleanId);
            return execFileAsync(spec.command, spec.args, {
              env: spec.env ?? this.env(),
              timeout: 8_000,
              maxBuffer: 2 * 1024 * 1024,
              windowsHide: true,
            });
          })();
      const trimmed = stdout.trim();
      if (!trimmed) return null;
      const parsed = JSON.parse(trimmed) as { ext?: string; mime?: string; b64?: string };
      if (!parsed.b64 || !parsed.ext || !parsed.mime) return null;
      const data = Buffer.from(parsed.b64, 'base64');
      if (data.length === 0) return null;
      return { data, contentType: parsed.mime, ext: parsed.ext };
    } catch {
      return null;
    }
  }

  setResourceQuota(quota: { cpus?: number; memoryGb?: number }): void {
    if (typeof quota.cpus === 'number' && Number.isFinite(quota.cpus) && quota.cpus >= 1) {
      this.cpus = Math.max(1, Math.min(32, Math.round(quota.cpus)));
    }
    if (typeof quota.memoryGb === 'number' && Number.isFinite(quota.memoryGb) && quota.memoryGb >= 1) {
      const clampedGb = Math.max(2, Math.min(64, Math.round(quota.memoryGb)));
      this.memory = `${clampedGb}G`;
    }
  }

  setEgressPolicy(policy: NetworkEgressPolicy): void {
    this.egressPolicy = normalizeNetworkEgressPolicy(policy);
  }

  async applyNetworkEgressPolicy(
    policy: NetworkEgressPolicy,
    applyOptions?: NetworkEgressApplyOptions,
  ): Promise<NetworkEgressApplyStatus> {
    const normalized = normalizeNetworkEgressPolicy(policy);
    this.egressPolicy = normalized;
    if (this.localMode) {
      return {
        ok: true,
        firewallActive: false,
        mode: normalized.mode,
        allowedDomains: normalized.allowedDomains,
        appliedAt: Date.now(),
      };
    }
    const running = await this.isVmRunning().catch(() => false);
    if (!running) {
      return {
        ok: true,
        firewallActive: false,
        mode: normalized.mode,
        allowedDomains: normalized.allowedDomains,
        appliedAt: Date.now(),
      };
    }
    try {
      const payloadArg = JSON.stringify({
        ...normalized,
        ...(applyOptions?.refreshIfChanged ? { refreshIfChanged: true } : {}),
      });
      // Pipe the Python firewall script over stdin (`python3 - <payload>`) rather than `-c <script>`
      // so Windows WSL 2 invocations never hit Win32's 32,767-char CreateProcessW command-line limit.
      const spec = this.buildGuestPythonSpawnSpec(['-', payloadArg], {
        cwd: '/workspace',
        user: 'root',
        interactive: true,
      });
      const { stdout } = await runProcessWithStdin(spec.command, spec.args, {
        env: spec.env,
        stdin: HI0_EGRESS_FIREWALL_APPLY_PY,
        timeoutMs: 15_000,
        maxBufferBytes: 1024 * 1024,
      });
      const lastLine = stdout
        .trim()
        .split(/\r?\n/)
        .filter((l) => l.trim().startsWith('{'))
        .pop();
      const parsed = lastLine ? (JSON.parse(lastLine) as Record<string, unknown>) : {};
      const applyMethod =
        parsed.applyMethod === 'restore' || parsed.applyMethod === 'staging' || parsed.applyMethod === 'unchanged'
          ? parsed.applyMethod
          : undefined;
      return {
        ok: Boolean(parsed.ok ?? parsed.firewallActive),
        firewallActive: Boolean(parsed.firewallActive),
        mode: normalized.mode,
        allowedDomains: normalized.allowedDomains,
        ...(typeof parsed.resolvedIpCount === 'number' ? { resolvedIpCount: parsed.resolvedIpCount } : {}),
        ...(typeof parsed.resolvedIpv4Count === 'number' ? { resolvedIpv4Count: parsed.resolvedIpv4Count } : {}),
        ...(typeof parsed.resolvedIpv6Count === 'number' ? { resolvedIpv6Count: parsed.resolvedIpv6Count } : {}),
        ...(Array.isArray(parsed.unresolvedDomains)
          ? {
              unresolvedDomains: parsed.unresolvedDomains.filter(
                (d): d is string => typeof d === 'string',
              ),
            }
          : {}),
        ...(typeof parsed.filteredNonGlobalCount === 'number'
          ? { filteredNonGlobalCount: parsed.filteredNonGlobalCount }
          : {}),
        ...(typeof parsed.ipv6Active === 'boolean' ? { ipv6Active: parsed.ipv6Active } : {}),
        ...(typeof parsed.ipv6Error === 'string' && parsed.ipv6Error ? { ipv6Error: parsed.ipv6Error } : {}),
        ...(Array.isArray(parsed.blockedCidrs)
          ? { blockedCidrs: parsed.blockedCidrs.filter((c): c is string => typeof c === 'string') }
          : {}),
        ...(applyMethod ? { applyMethod } : {}),
        ...(typeof parsed.unchanged === 'boolean' ? { unchanged: parsed.unchanged } : {}),
        ...(typeof parsed.warning === 'string' && parsed.warning ? { warning: parsed.warning } : {}),
        ...(typeof parsed.error === 'string' && parsed.error ? { error: parsed.error } : {}),
        appliedAt: Date.now(),
      };
    } catch (err) {
      return {
        ok: false,
        firewallActive: false,
        mode: normalized.mode,
        allowedDomains: normalized.allowedDomains,
        error: err instanceof Error ? err.message : String(err),
        appliedAt: Date.now(),
      };
    }
  }

  async setTheme(theme: 'light' | 'dark'): Promise<Record<string, unknown>> {
    try {
      const res = await fetch(`http://127.0.0.1:${this.launcherPort}/theme`, {
        method: 'POST',
        headers: this.launcherHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ theme }),
        signal: AbortSignal.timeout(4000),
      });
      const data = (await res.json()) as Record<string, unknown>;
      if (data.resources && typeof data.resources === 'object') {
        const r = data.resources as Record<string, unknown>;
        if (typeof r.cpuCores === 'number' && r.cpuCores > 0) {
          r.cpuCores = Math.min(r.cpuCores, this.cpus);
        }
      }
      return data;
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async getEnvironment(): Promise<Record<string, unknown>> {
    try {
      const res = await fetch(`http://127.0.0.1:${this.launcherPort}/env`, {
        headers: this.launcherHeaders(),
        signal: AbortSignal.timeout(8000),
      });
      const data = (await res.json()) as Record<string, unknown>;
      if (data.resources && typeof data.resources === 'object') {
        const r = data.resources as Record<string, unknown>;
        if (typeof r.cpuCores === 'number' && r.cpuCores > 0) {
          r.cpuCores = Math.min(r.cpuCores, this.cpus);
        }
      }
      return data;
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async getCapabilities(): Promise<{
    ok: boolean;
    packs?: Array<{ id: string; installed: boolean; enabled: boolean; verified?: boolean }>;
    enabledIds?: string[];
    error?: string;
  }> {
    try {
      const res = await fetch(`http://127.0.0.1:${this.launcherPort}/capabilities`, {
        headers: this.launcherHeaders(),
        signal: AbortSignal.timeout(8_000),
      });
      return (await res.json()) as {
        ok: boolean;
        packs?: Array<{ id: string; installed: boolean; enabled: boolean; verified?: boolean }>;
        enabledIds?: string[];
        error?: string;
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async installCapabilities(ids: string[]): Promise<{
    ok: boolean;
    installed?: string[];
    failedId?: string;
    packs?: Array<{ id: string; installed: boolean; enabled: boolean; verified?: boolean }>;
    enabledIds?: string[];
    error?: string;
  }> {
    try {
      const res = await fetch(`http://127.0.0.1:${this.launcherPort}/capabilities/install`, {
        method: 'POST',
        headers: this.launcherHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ ids }),
        signal: AbortSignal.timeout(360_000),
      });
      return (await res.json()) as {
        ok: boolean;
        installed?: string[];
        failedId?: string;
        packs?: Array<{ id: string; installed: boolean; enabled: boolean; verified?: boolean }>;
        enabledIds?: string[];
        error?: string;
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async uninstallCapability(id: string): Promise<{
    ok: boolean;
    removed?: string;
    packs?: Array<{ id: string; installed: boolean; enabled: boolean; verified?: boolean }>;
    enabledIds?: string[];
    error?: string;
  }> {
    try {
      const res = await fetch(`http://127.0.0.1:${this.launcherPort}/capabilities/uninstall`, {
        method: 'POST',
        headers: this.launcherHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ id }),
        signal: AbortSignal.timeout(120_000),
      });
      return (await res.json()) as {
        ok: boolean;
        removed?: string;
        packs?: Array<{ id: string; installed: boolean; enabled: boolean; verified?: boolean }>;
        enabledIds?: string[];
        error?: string;
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  private async forceTerminateChromiumInGuest(): Promise<void> {
    try {
      const spec = this.buildGuestPythonSpawnSpec(['-c', FORCE_CLOSE_CHROMIUM_PY], {
        cwd: '/workspace',
        user: 'root',
        interactive: false,
      });
      await execFileAsync(spec.command, spec.args, { env: spec.env, timeout: 4_000 }).catch(() => undefined);
    } catch {
      // Non-fatal fallback
    }
  }

  async closeAllBrowser(): Promise<Record<string, unknown>> {
    let handledByLauncher = false;
    try {
      const res = await fetch(`http://127.0.0.1:${this.launcherPort}/browser/close-all`, {
        method: 'POST',
        headers: this.launcherHeaders({ 'Content-Type': 'application/json' }),
        body: '{}',
        signal: AbortSignal.timeout(3_000),
      });
      if (res.ok) {
        handledByLauncher = true;
      }
    } catch {
      // Older guest_launcher without /browser/close-all or congested CDP pipe
    }
    if (!handledByLauncher) {
      try {
        const tabsRes = await this.browserRequest('GET', '/browser/tabs');
        const tabs = Array.isArray(tabsRes.tabs) ? tabsRes.tabs : [];
        await Promise.all(
          tabs.map((t) => {
            const id = typeof (t as { id?: unknown })?.id === 'string' ? (t as { id: string }).id : '';
            return id
              ? fetch(`http://127.0.0.1:${this.launcherPort}/browser/tabs/close`, {
                  method: 'POST',
                  headers: this.launcherHeaders({ 'Content-Type': 'application/json' }),
                  body: JSON.stringify({ id }),
                  signal: AbortSignal.timeout(2_500),
                }).catch(() => null)
              : Promise.resolve(null);
          }),
        );
      } catch {
        // Proceed straight to guaranteed process termination
      }
    }
    await new Promise((r) => setTimeout(r, 140));
    await this.forceTerminateChromiumInGuest();
    return { ok: true, activeTabId: null, tabs: [] };
  }

  async browserRequest(
    method: 'GET' | 'POST',
    subpath: string,
    body?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    try {
      const res = await fetch(`http://127.0.0.1:${this.launcherPort}${subpath}`, {
        method,
        headers:
          method === 'POST'
            ? this.launcherHeaders({ 'Content-Type': 'application/json' })
            : this.launcherHeaders(),
        body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
        signal: AbortSignal.timeout(10_000),
      });
      const json = (await res.json()) as Record<string, unknown>;
      // If closing the last tab, guarantee Chromium actually exits (prevents zombie window resurrection)
      if (
        method === 'POST' &&
        subpath === '/browser/tabs/close' &&
        Array.isArray(json.tabs) &&
        json.tabs.length === 0
      ) {
        await new Promise((r) => setTimeout(r, 140));
        await this.forceTerminateChromiumInGuest();
      }
      return json;
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async reset(): Promise<VmStatus> {
    return this.runSerializedLifecycle(() => this.resetUnlocked());
  }

  protected async resetUnlocked(): Promise<VmStatus> {
    if (this.localMode) {
      throw new Error('Container reset is disabled in cloud local mode');
    }
    await this.stopAndRemoveGuestUnlocked();
    return this.ensureRunningUnlocked();
  }
}

export class AppleContainerVmDriver extends BaseHttpGuestVmDriver {
  readonly runtime = 'apple-container' as const;

  constructor(options: VmDriverOptions = {}) {
    super({
      ...options,
      guestArch: options.guestArch ?? 'arm64',
    });
  }

  buildContainerRunArgs(): string[] {
    const hostUid = typeof process.getuid === 'function' ? process.getuid() : 501;
    const hostGid = typeof process.getgid === 'function' ? process.getgid() : 20;
    const args = [
      'run',
      '-d',
      '--name',
      this.vmName,
      '--cap-add',
      'CAP_NET_ADMIN',
      '--cap-add',
      'CAP_SYS_ADMIN',
      '-c',
      String(this.cpus),
      '-m',
      this.memory,
      '--shm-size',
      this.shmSize,
      '-p',
      `127.0.0.1:${this.displayPort}:48080`,
      '-p',
      `127.0.0.1:${this.launcherPort}:48081`,
      '-e',
      `HI0_HOST_UID=${hostUid}`,
      '-e',
      `HI0_HOST_GID=${hostGid}`,
      '-e',
      `HI0_CHROMIUM_LODPI=${(process.env.HI0_CHROMIUM_LODPI || '1').trim() || '1'}`,
      ...(this.launcherToken ? ['-e', `HI0_LAUNCHER_TOKEN=${this.launcherToken}`] : []),
      ...(this.egressPolicy
        ? [
            '-e',
            `HI0_EGRESS_MODE=${this.egressPolicy.mode}`,
            '-e',
            `HI0_EGRESS_ALLOWED_DOMAINS=${this.egressPolicy.allowedDomains.join(',')}`,
          ]
        : []),
      '--mount',
      `type=virtiofs,source=${this.workspaceDir},target=/workspace`,
      '--mount',
      `type=virtiofs,source=${this.profileDir},target=/var/lib/hi0-browser-profile`,
      '--mount',
      `type=virtiofs,source=${this.appsDir},target=/opt/hi0-apps`,
    ];
    for (const folder of this.linkedFolders) {
      if (!folder.hostPath || !folder.mountName || !existsSync(folder.hostPath)) continue;
      // Reject characters that could inject options into Apple Container `--mount` CSV syntax
      if (/[,;\r\n\0]/.test(folder.hostPath) || !/^[a-zA-Z0-9._-]+$/.test(folder.mountName)) {
        continue;
      }
      args.push(
        '--mount',
        `type=virtiofs,source=${folder.hostPath},target=/projects/${folder.mountName}${folder.readOnly ? ',readonly' : ''}`,
      );
    }
    args.push(this.image);
    return args;
  }

  private async runContainer(args: string[], timeoutMs = 60_000): Promise<string> {
    const { stdout } = await execFileAsync('container', args, {
      env: this.env(),
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
    });
    return stdout;
  }

  async checkContainerCli(): Promise<boolean> {
    if (this.localMode) return true;
    try {
      await this.runContainer(['--version'], 8_000);
      return true;
    } catch {
      return false;
    }
  }

  async ensureSystemStarted(): Promise<void> {
    if (this.localMode) return;
    try {
      await this.runContainer(['system', 'status'], 10_000);
      return;
    } catch {
      // System service is not running yet
    }
    let kernelPreinstalled = false;
    try {
      await ensureAppleContainerKernelFromMirror({
        runContainer: (args, timeoutMs) => this.runContainer(args, timeoutMs),
      });
      kernelPreinstalled = true;
    } catch {
      // Fall back to Apple container's built-in upstream kernel download below
    }
    const startFlag = kernelPreinstalled ? '--disable-kernel-install' : '--enable-kernel-install';
    await this.runContainer(['system', 'start', startFlag], 180_000);
  }

  async hasImage(imageRef = this.image): Promise<boolean> {
    if (this.localMode) return true;
    try {
      const out = await this.runContainer(['image', 'inspect', imageRef], 10_000);
      const parsed = JSON.parse(out) as unknown[];
      return Array.isArray(parsed) && parsed.length > 0;
    } catch {
      return false;
    }
  }

  async loadImageArchive(tarPath: string): Promise<void> {
    if (this.localMode) return;
    await this.runContainer(['image', 'load', '-i', tarPath], 300_000);
  }

  async isVmRunning(): Promise<boolean> {
    if (this.localMode) {
      return (await this.fetchGuestHealth()) !== null;
    }
    try {
      const out = await this.runContainer(['list', '--format', 'json'], 10_000);
      const parsed = JSON.parse(out) as Array<{
        id?: string;
        status?: string | { state?: string };
        configuration?: { id?: string };
      }>;
      return parsed.some((item) => {
        const id = item.id ?? item.configuration?.id;
        const state = typeof item.status === 'string' ? item.status : item.status?.state;
        return id === this.vmName && state === 'running';
      });
    } catch {
      return false;
    }
  }

  async inspectRunningMappedPorts(): Promise<{ displayPort: number; launcherPort: number } | null> {
    if (this.localMode) {
      return { displayPort: this.displayPort, launcherPort: this.launcherPort };
    }
    try {
      const out = await this.runContainer(['list', '--format', 'json'], 10_000);
      const parsed = JSON.parse(out) as Array<{
        id?: string;
        status?: string | { state?: string };
        configuration?: {
          id?: string;
          publishedPorts?: Array<{ hostPort?: number; containerPort?: number }>;
        };
      }>;
      const entry = parsed.find((item) => {
        const id = item.id ?? item.configuration?.id;
        const state = typeof item.status === 'string' ? item.status : item.status?.state;
        return id === this.vmName && state === 'running';
      });
      if (!entry) return null;
      const ports = entry.configuration?.publishedPorts;
      if (!Array.isArray(ports)) return null;
      const displayEntry = ports.find((p) => p.containerPort === 48080 && typeof p.hostPort === 'number' && p.hostPort > 0);
      const launcherEntry = ports.find((p) => p.containerPort === 48081 && typeof p.hostPort === 'number' && p.hostPort > 0);
      if (!displayEntry?.hostPort || !launcherEntry?.hostPort) return null;
      return {
        displayPort: displayEntry.hostPort,
        launcherPort: launcherEntry.hostPort,
      };
    } catch {
      return null;
    }
  }

  protected async ensureGuestStartedUnlocked(): Promise<void> {
    const wasRunning = await this.isVmRunning();
    let already = wasRunning;
    if (already) {
      const mapped = await this.inspectRunningMappedPorts();
      if (
        !mapped ||
        mapped.displayPort !== this.displayPort ||
        mapped.launcherPort !== this.launcherPort
      ) {
        already = false;
      }
    }
    if (already) {
      const hostMountIdPath = join(this.appsDir, '.hi0-mount-id');
      if (existsSync(hostMountIdPath)) {
        try {
          const expectedId = readFileSync(hostMountIdPath, 'utf8').trim();
          const guestId = (
            await this.runContainer(['exec', this.vmName, 'cat', '/opt/hi0-apps/.hi0-mount-id'], 8_000)
          ).trim();
          if (expectedId && guestId !== expectedId) {
            already = false;
          }
        } catch {
          already = false;
        }
      }
    }
    if (already && !this.hasPersistedLauncherToken) {
      const existingHealth = await this.fetchGuestHealth();
      if (existingHealth === null) {
        already = false;
      }
    }
    if (wasRunning && !already) {
      try {
        await this.runContainer(['stop', this.vmName], 15_000);
      } catch {
        // Ignore stop errors before forced delete
      }
    }
    if (!already) {
      try {
        await this.runContainer(['delete', this.vmName], 15_000);
      } catch {
        // Ignore if not found
      }
      this.rotateLauncherToken();
      await this.runContainer(this.buildContainerRunArgs(), 60_000);
    }
  }

  protected async stopAndRemoveGuestUnlocked(): Promise<void> {
    try {
      await this.runContainer(['stop', this.vmName], 20_000);
    } catch {
      // Ignore if already stopped
    }
    try {
      await this.runContainer(['delete', this.vmName], 15_000);
    } catch {
      // Ignore if already deleted
    }
  }

  protected async removeStoppedGuestUnlocked(): Promise<void> {
    try {
      await this.runContainer(['delete', this.vmName], 15_000);
    } catch {
      // Ignore if container does not exist yet
    }
  }

  protected buildShellExecSpec(command: string, resolvedCwd: string): GuestExecSpec {
    return {
      command: 'container',
      args: [
        'exec',
        '-u',
        'shelluser',
        '-w',
        resolvedCwd,
        this.vmName,
        '/usr/bin/env',
        '-u',
        'HI0_LAUNCHER_TOKEN',
        '/bin/bash',
        '-lc',
        command,
      ],
      env: this.env(),
    };
  }

  protected buildGuestPythonExecSpec(pyScript: string, arg: string): GuestExecSpec {
    return {
      command: 'container',
      args: ['exec', this.vmName, 'python3', '-c', pyScript, arg],
      env: this.env(),
    };
  }

  buildGuestPythonSpawnSpec(
    pythonArgs: readonly string[],
    options?: { cwd?: string; user?: 'root' | 'shelluser' | 'guiuser'; interactive?: boolean },
  ): GuestExecSpec {
    const args = ['exec'];
    if (options?.interactive !== false) {
      args.push('-i');
    }
    const targetUser = options?.user ?? 'root';
    args.push('-u', targetUser, '-w', options?.cwd || '/workspace', this.vmName);
    if (targetUser === 'shelluser') {
      args.push('/usr/bin/env', '-u', 'HI0_LAUNCHER_TOKEN');
    }
    args.push('python3', ...pythonArgs);
    return {
      command: 'container',
      args,
      env: this.env(),
    };
  }
}
