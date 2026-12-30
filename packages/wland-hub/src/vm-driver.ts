import { spawn, type ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import * as fsp from 'node:fs/promises';
import { cpus as osCpus, totalmem as osTotalmem } from 'node:os';
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { createAbortError } from '@hi0/managed-agent';
import {
  createZstdDecompressorStream,
  detectArchiveCompression,
  streamCompressedArchiveToChildStdin,
} from './archive-stream.js';
export { createZstdDecompressorStream, detectArchiveCompression };
import {
  buildHostToolEnv,
  execHostCommand,
  getDefaultBaseDataDir,
  getDefaultGuestArch,
  killProcessTree,
  trimIncompleteUtf8Tail,
  type GuestArch,
  type VmRuntimeKind,
} from './platform.js';
export const MAX_GUEST_CLIPBOARD_TEXT_BYTES = 1024 * 1024;
export const MAX_GUEST_CLIPBOARD_IMAGE_BYTES = 16 * 1024 * 1024;
const PNG_SIGNATURE_BYTES = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

export function isValidPngBuffer(data: Uint8Array): boolean {
  if (data.byteLength < PNG_SIGNATURE_BYTES.length) return false;
  for (let i = 0; i < PNG_SIGNATURE_BYTES.length; i += 1) {
    if (data[i] !== PNG_SIGNATURE_BYTES[i]) return false;
  }
  return true;
}

async function readResponseBytesBounded(
  res: Response,
  maxBytes: number,
  tooLargeMessage: string,
): Promise<Buffer> {
  const contentLength = Number(res.headers.get('content-length') || '');
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    try {
      await res.body?.cancel();
    } catch {
      // ignore cancel errors
    }
    throw new GuestClipboardPayloadTooLargeError(tooLargeMessage);
  }
  if (!res.body || typeof res.body.getReader !== 'function') {
    const data = Buffer.from(await res.arrayBuffer());
    if (data.byteLength > maxBytes) {
      throw new GuestClipboardPayloadTooLargeError(tooLargeMessage);
    }
    return data;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // ignore cancel errors
        }
        throw new GuestClipboardPayloadTooLargeError(tooLargeMessage);
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore release errors
    }
  }
  return Buffer.concat(chunks, total);
}

export type GuestClipboardPayload =
  | { kind: 'text'; text: string; sha256?: string; etag?: string }
  | { kind: 'image'; mimeType: 'image/png'; data: Buffer; sha256?: string; etag?: string };

export type GuestClipboardReadResult =
  | GuestClipboardPayload
  | { kind: 'not-modified'; etag?: string; sha256?: string }
  | {
      kind: 'head';
      mimeType: 'image/png' | 'application/json';
      etag?: string;
      sha256?: string;
      contentLength?: number;
    };

export class GuestClipboardPayloadTooLargeError extends Error {
  readonly statusCode = 413;
  constructor(message: string) {
    super(message);
    this.name = 'GuestClipboardPayloadTooLargeError';
  }
}

export { trimIncompleteUtf8Tail };
import {
  ensureSpaceSubdirs,
  isSafeNewOrExistingSpaceDir,
  type LinkedHostFolder,
} from './space-config.js';
import { ensureAppleContainerKernelFromMirror } from './apple-container-installer.js';
import type { ContainerEgressProxyEndpoint } from './egress-proxy.js';
import {
  DEFAULT_NETWORK_EGRESS_POLICY,
  loadFirewallScript,
  normalizeNetworkEgressPolicy,
  type NetworkEgressApplyOptions,
  type NetworkEgressApplyStatus,
  type NetworkEgressPolicy,
} from './network-egress.js';
import {
  buildGuestCapLockedUserExecArgs,
  buildGuestShellKillArgv,
  buildGuestTrackedShellArgv,
  DEFAULT_WSL_CGROUP_PATH,
  GUEST_SETPRIV_ARGS,
  GUEST_USER_HOME,
  GUEST_USER_NAME,
  resolveLocalSetprivBin,
} from './vm-exec-security.js';
import {
  SHELL_DISPATCHER_PY,
  ShellDispatcher,
  ShellDispatcherBootError,
  type ShellDispatcherStats,
} from './shell-dispatcher.js';
export { SHELL_DISPATCHER_PY, ShellDispatcher, ShellDispatcherBootError, type ShellDispatcherStats };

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

const HI0_CLEAN_SHELL_PROMPT_SH = [
  '# Minimal Pure/Starship-style interactive Bash prompt (~ ❯) & color aliases for Foot',
  'if [ "${_HI0_PROMPT_LOADED-}" = "1" ]; then return 0; fi',
  '_HI0_PROMPT_LOADED=1',
  'if [ -n "${PS1-}" ] && [ -n "${BASH_VERSION-}" ]; then',
  "  alias ls='ls --color=auto'",
  "  alias ll='ls -alF --color=auto'",
  "  alias la='ls -A --color=auto'",
  "  alias grep='grep --color=auto'",
  '  __hi0_update_ps1() {',
  '    __hi0_ec=$?',
  '    if [ "$PWD" = "/workspace" ] || [ "$PWD" = "${HOME-}" ]; then __hi0_dir="~"; else __hi0_dir=\'\\W\'; fi',
  '    __hi0_git=""; __hi0_gdir=""; __hi0_walk="$PWD"; __hi0_br=""',
  '    while :; do',
  '      if [ -e "${__hi0_walk%/}/.git" ]; then __hi0_gdir="${__hi0_walk%/}/.git"; break; fi',
  '      case "$__hi0_walk" in ""|"/") break ;; esac',
  '      __hi0_walk="${__hi0_walk%/*}"; [ -n "$__hi0_walk" ] || __hi0_walk="/"',
  '    done',
  '    if [ -n "$__hi0_gdir" ]; then',
  '      if [ -f "$__hi0_gdir" ] && [ -r "$__hi0_gdir" ]; then',
  '        __hi0_gd=""; IFS= read -r __hi0_gd < "$__hi0_gdir" || true',
  '        case "$__hi0_gd" in "gitdir: "*) __hi0_gd="${__hi0_gd#gitdir: }"; case "$__hi0_gd" in /*) __hi0_gdir="$__hi0_gd" ;; *) __hi0_gdir="${__hi0_walk%/}/${__hi0_gd}" ;; esac ;; *) __hi0_gdir="" ;; esac',
  '      fi',
  '      if [ -n "$__hi0_gdir" ] && [ -r "${__hi0_gdir}/HEAD" ]; then',
  '        __hi0_head=""; IFS= read -r __hi0_head < "${__hi0_gdir}/HEAD" || true',
  '        case "$__hi0_head" in',
  '          "ref: refs/heads/"*) __hi0_br="${__hi0_head#ref: refs/heads/}" ;;',
  '          [0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]*) __hi0_tail="${__hi0_head#???????}"; __hi0_br="${__hi0_head%"$__hi0_tail"}" ;;',
  '        esac',
  '      fi',
  '      if [ -z "$__hi0_br" ] && command -v git >/dev/null 2>&1; then __hi0_br=$(git rev-parse --short HEAD 2>/dev/null || true); fi',
  '      case "$__hi0_br" in ""|*[!A-Za-z0-9._/-]*) ;; *) __hi0_git=" \\[\\033[90m\\]${__hi0_br}\\[\\033[0m\\]" ;; esac',
  '    fi',
  '    if [ "$__hi0_ec" -ne 0 ]; then __hi0_arr=\'\\[\\033[31m\\]\'; else __hi0_arr=\'\\[\\033[35m\\]\'; fi',
  '    PS1="\\[\\033[36m\\]${__hi0_dir}\\[\\033[0m\\]${__hi0_git} ${__hi0_arr}❯\\[\\033[0m\\] "',
  '    unset __hi0_ec __hi0_dir __hi0_git __hi0_arr __hi0_gdir __hi0_walk __hi0_gd __hi0_head __hi0_tail __hi0_br',
  '  }',
  '  case ";${PROMPT_COMMAND-};" in',
  '    *";__hi0_update_ps1;"*) ;;',
  '    *) PROMPT_COMMAND="__hi0_update_ps1${PROMPT_COMMAND:+;$PROMPT_COMMAND}" ;;',
  '  esac',
  'fi',
  '',
].join('\n');

const ENSURE_CLEAN_SHELL_PROMPT_PY = [
  'import os',
  'p = "/etc/profile.d/hi0-prompt.sh"',
  `content = ${JSON.stringify(HI0_CLEAN_SHELL_PROMPT_SH)}`,
  'if os.path.isdir("/etc/profile.d"):',
  '    existing = open(p, "r", encoding="utf-8").read() if os.path.exists(p) else ""',
  '    if existing != content:',
  '        with open(p, "w", encoding="utf-8") as f: f.write(content)',
  '        os.chmod(p, 0o644)',
  'hook = "[ -f /etc/profile.d/hi0-prompt.sh ] && . /etc/profile.d/hi0-prompt.sh"',
  'for rc in ("/etc/bash.bashrc", "/etc/skel/.bashrc", "/home/guiuser/.bashrc"):',
  '    if os.path.isfile(rc) and not os.path.islink(rc):',
  '        txt = open(rc, "r", encoding="utf-8", errors="ignore").read()',
  '        if hook not in txt:',
  '            with open(rc, "a", encoding="utf-8") as f: f.write("\\n" + hook + "\\n")',
].join('\n');

const APP_ID_SAFE_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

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

export interface GuestRootExecOptions {
  timeoutMs?: number;
  stdin?: string;
  maxBufferBytes?: number;
}

export interface CdpCallOptions {
  timeoutMs?: number;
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
  user: 'guiuser';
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

/**
 * Computes an OrbStack/WSL2-style demand-paged & Virtio-ballooned dynamic resource ceiling
 * from host hardware so users never have to manually tune CPU/RAM sliders:
 * - Idle footprint stays ~100 MB RAM and ~0% CPU regardless of ceiling.
 * - Heavy builds/workloads burst elastically up to ~65% of host RAM while always reserving
 *   at least 4 GB of physical RAM (and 2 CPU cores on >4-core hosts) for host OS responsiveness.
 */
export function computeDynamicResourceQuota(
  hostCpuCores: number,
  hostMemoryGb: number,
): { cpuCores: number; memoryGb: number } {
  const safeHostCpus =
    Number.isFinite(hostCpuCores) && hostCpuCores >= 1 ? Math.round(hostCpuCores) : 4;
  const cpuCores =
    safeHostCpus <= 4 ? safeHostCpus : Math.min(32, Math.max(4, safeHostCpus - 2));

  const safeHostMemGb =
    Number.isFinite(hostMemoryGb) && hostMemoryGb >= 2 ? Math.round(hostMemoryGb) : 8;
  const memoryGb =
    safeHostMemGb <= 4
      ? Math.max(2, safeHostMemGb - 1)
      : Math.min(48, Math.max(4, Math.min(Math.round(safeHostMemGb * 0.65), safeHostMemGb - 4)));

  return { cpuCores, memoryGb };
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

export interface LaunchAppResult {
  ok: boolean;
  app?: string;
  pid?: number | null;
  alreadyRunning?: boolean;
  forwardedArgs?: string[];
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

export interface GuestPythonSpawnOptions {
  cwd?: string;
  user?: 'root' | 'guiuser';
  interactive?: boolean;
}

export interface GuestRootSpawnOptions {
  cwd?: string;
  interactive?: boolean;
}

export type VmLifecycleState = 'running' | 'paused' | 'stopped';

export type VmSnapshotArtifactType = 'oci-image' | 'oci-rootfs' | 'wsl-tar';

export interface VmSnapshotInfo {
  id: string;
  name: string;
  runtime: VmRuntimeKind;
  vmName: string;
  createdAt: string;
  sizeBytes: number;
  includesWorkspace: boolean;
  artifactType: VmSnapshotArtifactType;
  artifactRef: string;
  stateDir?: string;
  workspaceDir?: string;
}

export interface VmSnapshotLimits {
  count: number;
  maxCount: number;
  totalBytes: number;
  maxTotalBytes: number;
  localMode: boolean;
}

export interface CreateVmSnapshotOptions {
  name: string;
  includeWorkspace?: boolean;
}

const DEFAULT_MAX_VM_SNAPSHOTS = 10;
const DEFAULT_MAX_VM_SNAPSHOT_TOTAL_BYTES = 10 * 1024 * 1024 * 1024;
const SAFE_SNAPSHOT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/;
const VM_PAUSED_MARKER_FILENAME = '.vm-paused';
const ACTIVE_IMAGE_OVERRIDE_FILENAME = '.active-image-override';

export class VmLifecycleError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(message: string, code: string, statusCode = 400) {
    super(message);
    this.name = 'VmLifecycleError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export function sanitizeSnapshotName(rawName: string): string {
  const cleaned = rawName
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/[\\/]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return cleaned || 'Checkpoint';
}

function buildSnapshotId(name: string): string {
  const slug = sanitizeSnapshotName(name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'checkpoint';
  const ts = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');
  const suffix = randomBytes(3).toString('hex');
  return `snap-${ts}-${slug}-${suffix}`;
}

export function assertSafeSnapshotId(rawId: string): string {
  const id = rawId.trim();
  if (
    !id ||
    id === '.' ||
    id === '..' ||
    id.includes('..') ||
    id.includes('/') ||
    id.includes('\\') ||
    !SAFE_SNAPSHOT_ID_RE.test(id)
  ) {
    throw new VmLifecycleError('Invalid snapshot identifier', 'INVALID_SNAPSHOT_ID', 400);
  }
  return id;
}

function isPathInsideOrEqual(candidate: string, root: string): boolean {
  const normCandidate = resolve(candidate);
  const normRoot = resolve(root);
  if (normCandidate === normRoot) return true;
  const rel = relative(normRoot, normCandidate);
  return rel !== '' && !rel.startsWith('..') && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

const REFLINK_FALLBACK_ERROR_CODES = new Set(['ENOTSUP', 'EXDEV', 'ENOSYS', 'EPERM', 'EINVAL']);
const DEFAULT_COPY_CONCURRENCY = 16;

async function copyFileWithReflink(
  srcPath: string,
  destPath: string,
  copyFileImpl: typeof fsp.copyFile = fsp.copyFile,
): Promise<void> {
  try {
    await copyFileImpl(srcPath, destPath, fsConstants.COPYFILE_FICLONE);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code && REFLINK_FALLBACK_ERROR_CODES.has(code)) {
      await copyFileImpl(srcPath, destPath);
      return;
    }
    throw err;
  }
}

export async function copyDirectoryTreeSafe(
  srcDir: string,
  destDir: string,
  options: {
    skipPaths?: readonly string[];
    maxBytes?: number;
    usedBytesRef?: { total: number };
    concurrency?: number;
    copyFile?: typeof fsp.copyFile;
  } = {},
): Promise<void> {
  await fsp.mkdir(destDir, { recursive: true });
  try {
    await fsp.lstat(srcDir);
  } catch {
    return;
  }
  const resolvedSrcRoot = resolve(srcDir);
  const skipResolved = (options.skipPaths ?? []).map((p) => resolve(p));
  const usedBytesRef = options.usedBytesRef ?? { total: 0 };
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? DEFAULT_COPY_CONCURRENCY));
  const copyFileImpl = options.copyFile ?? fsp.copyFile;
  const inFlight = new Set<Promise<void>>();
  let firstError: unknown = null;

  const scheduleFileCopy = async (srcPath: string, destPath: string): Promise<void> => {
    while (inFlight.size >= concurrency && !firstError) {
      await Promise.race(inFlight);
    }
    if (firstError) return;
    const task = (async () => {
      await fsp.mkdir(dirname(destPath), { recursive: true });
      await copyFileWithReflink(srcPath, destPath, copyFileImpl);
    })()
      .catch((err) => {
        if (!firstError) {
          firstError = err;
        }
      })
      .finally(() => {
        inFlight.delete(task);
      });
    inFlight.add(task);
  };

  const walk = async (currentSrc: string, currentDest: string): Promise<void> => {
    if (firstError) return;
    let entries: string[];
    try {
      entries = await fsp.readdir(currentSrc);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (firstError) return;
      const srcPath = join(currentSrc, entry);
      const resolvedSrc = resolve(srcPath);
      if (skipResolved.some((skip) => resolvedSrc === skip || isPathInsideOrEqual(resolvedSrc, skip))) {
        continue;
      }
      let lst: Awaited<ReturnType<typeof fsp.lstat>>;
      try {
        lst = await fsp.lstat(srcPath);
      } catch {
        continue;
      }
      const destPath = join(currentDest, entry);
      if (lst.isSymbolicLink()) {
        // Preserve relative symlinks whose target remains strictly within `srcDir`
        // (e.g. `node_modules/.bin/*`, `pnpm`, Python `venv`), while stripping any
        // absolute or outside-root symlinks to prevent host path exfiltration / loops.
        let linkTarget: string;
        try {
          linkTarget = await fsp.readlink(srcPath);
        } catch {
          continue;
        }
        if (!linkTarget || isAbsolute(linkTarget)) {
          continue;
        }
        const resolvedTarget = resolve(dirname(srcPath), linkTarget);
        if (!isPathInsideOrEqual(resolvedTarget, resolvedSrcRoot)) {
          continue;
        }
        await fsp.mkdir(dirname(destPath), { recursive: true });
        try {
          await fsp.symlink(linkTarget, destPath);
        } catch {
          // Best-effort symlink copy on filesystems without symlink permissions
        }
        continue;
      }
      if (lst.isDirectory()) {
        await fsp.mkdir(destPath, { recursive: true });
        await walk(srcPath, destPath);
      } else if (lst.isFile()) {
        usedBytesRef.total += lst.size;
        if (options.maxBytes !== undefined && usedBytesRef.total > options.maxBytes) {
          throw new VmLifecycleError(
            'Checkpoint storage budget reached while copying host directories. Delete older checkpoints or exclude workspace files.',
            'SNAPSHOT_STORAGE_LIMIT_REACHED',
            400,
          );
        }
        await scheduleFileCopy(srcPath, destPath);
      }
    }
  };

  try {
    await walk(srcDir, destDir);
  } catch (err) {
    if (!firstError) {
      firstError = err;
    }
  } finally {
    if (inFlight.size > 0) {
      await Promise.allSettled(inFlight);
    }
  }
  if (firstError) {
    throw firstError;
  }
}

interface StagedDirectoryRestore {
  commit: () => Promise<void>;
  rollback: () => Promise<void>;
}

export interface RuntimeSnapshotRestoreTransaction {
  commitSync?: () => void;
  commit: () => Promise<void>;
  rollback: () => Promise<void>;
}

export interface RuntimeImageImportTransaction {
  commit: () => Promise<void>;
  rollback: () => Promise<void>;
}

export async function restoreDirectoryTreeStaged(
  snapshotSourceDir: string,
  targetDir: string,
  options?: {
    concurrency?: number;
    copyFile?: typeof fsp.copyFile;
  },
): Promise<StagedDirectoryRestore> {
  const resolvedTarget = resolve(targetDir);
  const parent = dirname(resolvedTarget);
  await fsp.mkdir(parent, { recursive: true });
  const token = `${Date.now()}-${randomBytes(4).toString('hex')}`;
  const stagedDir = join(parent, `.hi0-restore-stage-${token}`);
  const backupDir = join(parent, `.hi0-restore-backup-${token}`);
  let swapped = false;
  let hadExisting = false;
  let committed = false;
  let rolledBack = false;

  try {
    await copyDirectoryTreeSafe(snapshotSourceDir, stagedDir, options);
    if (existsSync(resolvedTarget)) {
      hadExisting = true;
      renameSync(resolvedTarget, backupDir);
    }
    renameSync(stagedDir, resolvedTarget);
    swapped = true;
  } catch (err) {
    try {
      await fsp.rm(stagedDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
    if (hadExisting && !existsSync(resolvedTarget) && existsSync(backupDir)) {
      try {
        renameSync(backupDir, resolvedTarget);
      } catch {
        // Ignore rollback failure
      }
    }
    throw err;
  }

  return {
    commit: async () => {
      if (!swapped || committed || rolledBack) return;
      committed = true;
      if (existsSync(backupDir)) {
        try {
          await fsp.rm(backupDir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup
        }
      }
    },
    rollback: async () => {
      if (!swapped || committed || rolledBack) return;
      if (hadExisting && !existsSync(backupDir)) {
        return;
      }
      rolledBack = true;
      try {
        await fsp.rm(resolvedTarget, { recursive: true, force: true });
      } catch {
        // Ignore
      }
      if (hadExisting && existsSync(backupDir)) {
        try {
          renameSync(backupDir, resolvedTarget);
        } catch {
          // Ignore
        }
      }
    },
  };
}

export interface VmStatus {
  runtime: VmRuntimeKind;
  vmName: string;
  image: string;
  guestArch?: GuestArch;
  vmRunning: boolean;
  waylandReady: boolean;
  lifecycleState?: VmLifecycleState;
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
  audioPort?: number;
  memory?: string;
  shmSize?: string;
  cpus?: number;
  baseDataDir?: string;
  workspaceDir?: string;
  linkedFolders?: LinkedHostFolder[];
  egressPolicy?: NetworkEgressPolicy;
  /** Optional container-reachable HostEgressProxy endpoint (`http://<hostGatewayIp>:<port>`). */
  egressProxyEndpoint?: ContainerEgressProxyEndpoint | null;
  /** Optional async resolver invoked before container launch / firewall push to bind/discover the live container proxy endpoint. */
  resolveEgressProxyEndpoint?: () => Promise<ContainerEgressProxyEndpoint | null>;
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
  /**
   * Short-TTL cache duration in ms for healthy `vmRunning` status responses (default: 3000ms).
   * Set to `0` to disable caching.
   */
  statusCacheTtlMs?: number;
  /**
   * Idle timeout in ms before reaping the persistent guest shell dispatcher (default: 30 minutes).
   */
  shellDispatcherIdleTimeoutMs?: number;
  /**
   * Optional override for `/run/hi0-proxy.env` path read by the guest shell dispatcher (for tests).
   */
  shellDispatcherProxyEnvPath?: string;
  /** Short-lived TTL (ms) for per-boot readiness and running-state probe caching (default: 5000ms). */
  probeCacheTtlMs?: number;
  /** Maximum number of retained VM checkpoints (default: 10). */
  maxSnapshots?: number;
  /** Maximum total bytes allowed across all retained VM checkpoints (default: 10 GiB). */
  maxSnapshotTotalBytes?: number;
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
    id: 'foot',
    title: 'Terminal',
    kind: 'builtin',
    installed: true,
    preinstalled: true,
    running: false,
    pid: null,
    pinnedInDock: true,
  },
];

const APP_ICON_PY_SCRIPT = `
import base64, glob, json, os, sys

app_id = sys.argv[1].strip()
aliases = {
    "eog": ["org.gnome.eog", "eog", "image-x-generic"],
    "loupe": ["org.gnome.Loupe", "loupe", "image-x-generic"],
    "gnome-text-editor": ["org.gnome.TextEditor", "gnome-text-editor", "accessories-text-editor"],
    "papers": ["org.gnome.Papers", "papers", "org.gnome.Evince", "accessories-document-viewer"],
    "celluloid": ["io.github.celluloid_player.Celluloid", "celluloid", "multimedia-video-player"],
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
  if (resolvedCwd === '/projects') {
    return resolvedCwd;
  }
  if (resolvedCwd.startsWith('/projects/')) {
    const rest = resolvedCwd.slice('/projects/'.length);
    const mountName = rest.split('/')[0] ?? '';
    if (/^[A-Za-z0-9._-]+$/.test(mountName) && mountName !== '.' && mountName !== '..') {
      return resolvedCwd;
    }
  }
  throw new Error(`Working directory must stay inside /workspace or /projects: ${resolvedCwd}`);
}

const DEFAULT_STATUS_CACHE_TTL_MS = 15_000;

export type RuntimeImageFormat = 'oci' | 'wsl-rootfs' | 'wsl-vhdx';

export abstract class BaseHttpGuestVmDriver {
  abstract readonly runtime: VmRuntimeKind;
  get imageFormat(): RuntimeImageFormat {
    return 'oci';
  }
  readonly guestArch: GuestArch;
  readonly vmName: string;
  readonly image: string;
  displayPort: number;
  launcherPort: number;
  audioPort: number;
  memory: string;
  readonly shmSize: string;
  cpus: number;
  readonly baseDataDir: string;
  workspaceDir: string;
  linkedFolders: LinkedHostFolder[];
  egressPolicy: NetworkEgressPolicy | null;
  egressProxyEndpoint: ContainerEgressProxyEndpoint | null;
  private resolveEgressProxyEndpointFn: (() => Promise<ContainerEgressProxyEndpoint | null>) | null;
  readonly appsDir: string;
  readonly userStateDir: string;
  readonly localMode: boolean;

  private static readonly DEFAULT_PROBE_CACHE_TTL_MS = 5_000;
  protected readonly probeCacheTtlMs: number;
  private engineDiagnosticsCache: { value: EngineDiagnostics; expiresAt: number } | null = null;
  private pendingEngineDiagnostics: Promise<EngineDiagnostics> | null = null;
  private systemStartedCache: { expiresAt: number } | null = null;
  private pendingSystemStarted: {
    promise: Promise<void>;
    controller: AbortController;
    activeWaiters: number;
  } | null = null;
  private vmRunningCache: { value: boolean; expiresAt: number } | null = null;
  protected probeCacheGeneration = 0;
  protected engineProbeCacheGeneration = 0;
  private cdpTargetsUnsupported = false;
  private cdpTargetsCacheGeneration = 0;

  protected appliedCpus: number;
  protected appliedMemory: string;
  protected launcherToken: string;
  protected hasPersistedLauncherToken = false;
  protected legacyLauncherTokenMissing = false;
  private readonly statusCacheTtlMs: number;
  private readonly shellDispatcherIdleTimeoutMs: number;
  private readonly shellDispatcherProxyEnvPath?: string;
  private cachedHealthyStatus: { status: VmStatus; expiresAt: number } | null = null;
  private statusCacheGeneration = 0;
  private pendingStatus: Promise<VmStatus> | null = null;
  private cachedStatus: VmStatus | null = null;
  private cachedStatusAt = 0;
  private static readonly VERIFIED_EGRESS_REUSE_TTL_MS = 30_000;
  private egressVerificationEpoch = 0;
  private lastVerifiedEgressState: {
    fingerprint: string;
    firewallActive: boolean;
    blockedCidrs?: string[];
    verifiedAt: number;
  } | null = null;
  private readonly statusListeners = new Set<(status: VmStatus) => void>();
  private shellDispatcher: ShellDispatcher | null = null;
  private lifecycleTail: Promise<unknown> = Promise.resolve();
  private readonly pendingBackgroundCleanups = new Set<Promise<void>>();
  protected paused = false;
  protected activeImageOverride: string | null = null;
  readonly maxSnapshots: number;
  readonly maxSnapshotTotalBytes: number;

  constructor(options: VmDriverOptions = {}) {
    const dynamicQuota = computeDynamicResourceQuota(
      osCpus().length || 4,
      Math.round(osTotalmem() / 1024 ** 3) || 8,
    );
    this.probeCacheTtlMs =
      typeof options.probeCacheTtlMs === 'number' && Number.isFinite(options.probeCacheTtlMs)
        ? Math.max(0, options.probeCacheTtlMs)
        : BaseHttpGuestVmDriver.DEFAULT_PROBE_CACHE_TTL_MS;
    this.vmName = options.vmName ?? 'hi0-computer';
    this.image = options.image ?? 'hi0-runtime:v1';
    this.guestArch = options.guestArch ?? getDefaultGuestArch();
    this.displayPort = options.displayPort ?? 18080;
    this.launcherPort = options.launcherPort ?? 18081;
    this.audioPort = options.audioPort ?? (options.localMode ? 48082 : 18082);
    this.memory = options.memory ?? `${dynamicQuota.memoryGb}G`;
    this.shmSize = options.shmSize ?? '512M';
    this.cpus = options.cpus ?? dynamicQuota.cpuCores;
    this.baseDataDir = options.baseDataDir ?? getDefaultBaseDataDir();
    this.workspaceDir = options.workspaceDir
      ? resolve(options.workspaceDir)
      : join(this.baseDataDir, 'workspace');
    this.linkedFolders = Array.isArray(options.linkedFolders) ? [...options.linkedFolders] : [];
    this.egressPolicy = options.egressPolicy
      ? normalizeNetworkEgressPolicy(options.egressPolicy)
      : null;
    this.egressProxyEndpoint = options.egressProxyEndpoint ?? null;
    this.resolveEgressProxyEndpointFn = options.resolveEgressProxyEndpoint ?? null;
    this.appsDir = join(this.baseDataDir, 'apps');
    this.userStateDir = join(this.baseDataDir, 'user-state');
    this.localMode = Boolean(options.localMode);
    this.statusCacheTtlMs =
      typeof options.statusCacheTtlMs === 'number' && Number.isFinite(options.statusCacheTtlMs)
        ? Math.max(0, options.statusCacheTtlMs)
        : 3_000;
    this.shellDispatcherIdleTimeoutMs =
      typeof options.shellDispatcherIdleTimeoutMs === 'number' &&
      Number.isFinite(options.shellDispatcherIdleTimeoutMs)
        ? Math.max(0, options.shellDispatcherIdleTimeoutMs)
        : 30 * 60_000;
    this.shellDispatcherProxyEnvPath = options.shellDispatcherProxyEnvPath;
    this.maxSnapshots =
      typeof options.maxSnapshots === 'number' &&
      Number.isInteger(options.maxSnapshots) &&
      options.maxSnapshots > 0
        ? options.maxSnapshots
        : DEFAULT_MAX_VM_SNAPSHOTS;
    this.maxSnapshotTotalBytes =
      typeof options.maxSnapshotTotalBytes === 'number' &&
      Number.isFinite(options.maxSnapshotTotalBytes) &&
      options.maxSnapshotTotalBytes > 0
        ? Math.floor(options.maxSnapshotTotalBytes)
        : DEFAULT_MAX_VM_SNAPSHOT_TOTAL_BYTES;
    this.paused = this.readPausedMarker();
    this.activeImageOverride = this.readActiveImageOverride();
    this.appliedCpus = this.cpus;
    this.appliedMemory = this.memory;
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

  protected getLauncherSecretDirPath(): string {
    return join(this.baseDataDir, '.launcher-secrets');
  }

  protected getLauncherSecretFilePath(): string {
    return join(this.getLauncherSecretDirPath(), 'token');
  }

  protected ensureLauncherSecretDir(): string {
    const secretDir = this.getLauncherSecretDirPath();
    mkdirSync(secretDir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') {
      try {
        chmodSync(secretDir, 0o700);
      } catch {
        // Non-fatal on filesystems that disallow chmod
      }
    }
    return secretDir;
  }

  protected writeLauncherSecretFile(): string {
    const secretDir = this.ensureLauncherSecretDir();
    const secretFile = this.getLauncherSecretFilePath();
    if (this.launcherToken) {
      writeFileSync(secretFile, `${this.launcherToken}\n`, { encoding: 'utf8', mode: 0o600 });
      if (process.platform !== 'win32') {
        try {
          chmodSync(secretFile, 0o600);
        } catch {
          // Non-fatal on filesystems that disallow chmod
        }
      }
    } else {
      this.cleanupLauncherSecretFile();
    }
    return secretDir;
  }

  protected cleanupLauncherSecretFile(): void {
    try {
      rmSync(this.getLauncherSecretFilePath(), { force: true });
    } catch {
      // Ignore cleanup errors
    }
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
    if (!existsSync(this.appsDir)) {
      mkdirSync(this.appsDir, { recursive: true });
    }
    if (!existsSync(this.userStateDir)) {
      mkdirSync(this.userStateDir, { recursive: true });
    }
    if (process.platform !== 'win32') {
      try {
        chmodSync(this.appsDir, 0o755);
      } catch {
        // Non-fatal
      }
      try {
        chmodSync(this.userStateDir, 0o755);
      } catch {
        // Non-fatal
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
    const workspaceMetaDir = join(this.workspaceDir, '.hi0');
    const workspaceMountIdPath = join(workspaceMetaDir, '.hi0-mount-id');
    if (!existsSync(workspaceMountIdPath)) {
      try {
        mkdirSync(workspaceMetaDir, { recursive: true });
        writeFileSync(workspaceMountIdPath, `${randomBytes(8).toString('hex')}\n`, 'utf8');
      } catch {
        // Non-fatal in read-only test contexts
      }
    }
  }

  setMappedPorts(displayPort: number, launcherPort: number, audioPort?: number): void {
    if (Number.isInteger(displayPort) && displayPort > 0) {
      this.displayPort = displayPort;
    }
    if (Number.isInteger(launcherPort) && launcherPort > 0) {
      this.launcherPort = launcherPort;
    }
    if (audioPort !== undefined && Number.isInteger(audioPort) && audioPort > 0) {
      this.audioPort = audioPort;
    }
  }

  protected isProbeCacheFresh(expiresAt: number): boolean {
    return this.probeCacheTtlMs > 0 && Date.now() < expiresAt;
  }

  protected markEngineReady(): void {
    if (this.probeCacheTtlMs <= 0) return;
    const expiresAt = Date.now() + this.probeCacheTtlMs;
    this.engineDiagnosticsCache = { value: { available: true }, expiresAt };
    this.systemStartedCache = { expiresAt };
  }

  protected setCachedVmRunning(running: boolean): void {
    if (this.probeCacheTtlMs <= 0) return;
    this.vmRunningCache = { value: running, expiresAt: Date.now() + this.probeCacheTtlMs };
  }

  getCachedVmRunning(): boolean | undefined {
    if (this.vmRunningCache && this.isProbeCacheFresh(this.vmRunningCache.expiresAt)) {
      return this.vmRunningCache.value;
    }
    return undefined;
  }

  isEngineKnownActive(): boolean {
    return Boolean(this.systemStartedCache && this.isProbeCacheFresh(this.systemStartedCache.expiresAt));
  }

  isCdpTargetsKnownUnsupported(): boolean {
    return this.cdpTargetsUnsupported;
  }

  invalidateProbeCache(opts?: { keepEngine?: boolean }): void {
    this.probeCacheGeneration += 1;
    this.vmRunningCache = null;
    this.cdpTargetsUnsupported = false;
    this.cdpTargetsCacheGeneration += 1;
    if (!opts?.keepEngine) {
      this.engineProbeCacheGeneration += 1;
      this.engineDiagnosticsCache = null;
      this.pendingEngineDiagnostics = null;
      this.systemStartedCache = null;
      this.pendingSystemStarted = null;
    }
  }

  abstract checkContainerCli(): Promise<boolean>;
  protected abstract ensureSystemStartedUncached(signal?: AbortSignal): Promise<void>;
  abstract hasImage(imageRef?: string): Promise<boolean>;
  abstract loadImageArchive(tarPath: string, signal?: AbortSignal): Promise<void>;
  abstract isVmRunning(): Promise<boolean>;
  abstract inspectRunningMappedPorts(): Promise<{
    displayPort: number;
    launcherPort: number;
    audioPort?: number;
  } | null>;
  protected abstract ensureGuestStartedUnlocked(): Promise<{ recreated: boolean }>;
  protected abstract restartGuestUnlocked(): Promise<void>;
  protected abstract stopAndRemoveGuestUnlocked(): Promise<void>;
  protected abstract removeStoppedGuestUnlocked(): Promise<void>;
  protected abstract pauseGuestUnlocked(): Promise<void>;
  protected abstract resumeGuestUnlocked(): Promise<void>;
  protected abstract createRuntimeSnapshotUnlocked(
    snapshotId: string,
    snapshotDir: string,
  ): Promise<{ artifactType: VmSnapshotArtifactType; artifactRef: string; runtimeBytes: number }>;
  protected abstract restoreRuntimeSnapshotUnlocked(
    manifest: VmSnapshotInfo,
    snapshotDir: string,
  ): Promise<RuntimeSnapshotRestoreTransaction>;
  protected abstract deleteRuntimeSnapshotUnlocked(
    manifest: VmSnapshotInfo,
    snapshotDir: string,
  ): Promise<void>;
  protected async pruneOrphanSnapshotImagesUnlocked(): Promise<string[]> {
    await this.pruneOrphanRestoreDirsUnlocked();
    return [];
  }
  protected async pruneOrphanRestoreDirsUnlocked(): Promise<string[]> {
    if (this.localMode) return [];
    const parents = new Set([
      dirname(resolve(this.userStateDir)),
      dirname(resolve(this.workspaceDir)),
    ]);
    const removed: string[] = [];
    for (const parent of parents) {
      let entries: string[];
      try {
        entries = await fsp.readdir(parent);
      } catch {
        continue;
      }
      for (const name of entries) {
        if (
          !name.startsWith('.hi0-restore-backup-') &&
          !name.startsWith('.hi0-restore-stage-')
        ) {
          continue;
        }
        const fullPath = join(parent, name);
        try {
          await fsp.rm(fullPath, { recursive: true, force: true });
          removed.push(fullPath);
        } catch {
          // Best-effort cleanup of stale restore backup/stage directories
        }
      }
    }
    return removed;
  }
  protected async pruneStartupOrphansUnlocked(): Promise<void> {
    try {
      await this.pruneOrphanRestoreDirsUnlocked();
    } catch {
      // Best-effort startup cleanup of stale restore directories
    }
  }
  protected scheduleBackgroundCleanup(task: () => Promise<void>): void {
    const job = Promise.resolve()
      .then(task)
      .catch(() => {
        // Best-effort background cleanup
      })
      .finally(() => {
        this.pendingBackgroundCleanups.delete(job);
      });
    this.pendingBackgroundCleanups.add(job);
  }
  async flushBackgroundCleanups(): Promise<void> {
    while (this.pendingBackgroundCleanups.size > 0) {
      await Promise.allSettled([...this.pendingBackgroundCleanups]);
    }
  }
  protected abstract buildShellExecSpec(
    command: string,
    resolvedCwd: string,
    execToken?: string,
  ): GuestExecSpec;
  protected buildShellKillExecSpec(_execToken: string): GuestExecSpec | null {
    return null;
  }
  protected canUsePersistentShellDispatcher(): boolean {
    return false;
  }
  protected shellPostKillGraceMs = 2_000;
  protected abstract buildGuestPythonExecSpec(pyScript: string, arg: string): GuestExecSpec;
  abstract buildGuestPythonSpawnSpec(
    pythonArgs: readonly string[],
    options?: GuestPythonSpawnOptions,
  ): GuestExecSpec;
  abstract buildGuestRootSpawnSpec(
    argv: readonly string[],
    options?: GuestRootSpawnOptions,
  ): GuestExecSpec;

  private static sameEgressProxyEndpoint(
    a: ContainerEgressProxyEndpoint | null,
    b: ContainerEgressProxyEndpoint | null,
  ): boolean {
    if (a === b) return true;
    if (!a || !b) return false;
    return a.url === b.url && a.hostGatewayIp === b.hostGatewayIp && a.port === b.port;
  }

  protected computeEgressPolicyFingerprint(
    policy: NetworkEgressPolicy | null = this.egressPolicy,
    endpoint: ContainerEgressProxyEndpoint | null = this.egressProxyEndpoint,
  ): string {
    const normalized = normalizeNetworkEgressPolicy(policy ?? DEFAULT_NETWORK_EGRESS_POLICY);
    return JSON.stringify({
      runtime: this.runtime,
      mode: normalized.mode,
      allowedDomains: normalized.allowedDomains,
      egressProxyUrl: endpoint?.url ?? '',
      hostGatewayIp: endpoint?.hostGatewayIp ?? '',
      egressProxyPort: endpoint?.port ?? 0,
      ...(this.runtime === 'wsl2'
        ? {
            displayPort: this.displayPort,
            launcherPort: this.launcherPort,
            audioPort: this.audioPort,
          }
        : {}),
    });
  }

  protected invalidateVerifiedEgressPolicy(): void {
    this.lastVerifiedEgressState = null;
    this.egressVerificationEpoch += 1;
  }

  protected getReusableVerifiedEgressStatus(): {
    firewallActive: boolean;
    blockedCidrs?: string[];
  } | null {
    if (this.localMode || !this.lastVerifiedEgressState) {
      return null;
    }
    const { fingerprint, firewallActive, blockedCidrs, verifiedAt } = this.lastVerifiedEgressState;
    if (!firewallActive) {
      return null;
    }
    if (Date.now() - verifiedAt > BaseHttpGuestVmDriver.VERIFIED_EGRESS_REUSE_TTL_MS) {
      this.lastVerifiedEgressState = null;
      return null;
    }
    if (fingerprint !== this.computeEgressPolicyFingerprint()) {
      return null;
    }
    return {
      firewallActive,
      ...(blockedCidrs && blockedCidrs.length > 0 ? { blockedCidrs: [...blockedCidrs] } : {}),
    };
  }

  setEgressProxyEndpoint(endpoint: ContainerEgressProxyEndpoint | null): void {
    if (!BaseHttpGuestVmDriver.sameEgressProxyEndpoint(this.egressProxyEndpoint, endpoint)) {
      this.invalidateVerifiedEgressPolicy();
    }
    this.egressProxyEndpoint = endpoint;
  }

  setEgressProxyEndpointResolver(
    resolver: (() => Promise<ContainerEgressProxyEndpoint | null>) | null,
  ): void {
    this.resolveEgressProxyEndpointFn = resolver;
  }

  protected async refreshEgressProxyEndpoint(): Promise<ContainerEgressProxyEndpoint | null> {
    if (this.resolveEgressProxyEndpointFn) {
      try {
        const resolved = await this.resolveEgressProxyEndpointFn();
        if (resolved) {
          if (!BaseHttpGuestVmDriver.sameEgressProxyEndpoint(this.egressProxyEndpoint, resolved)) {
            this.invalidateVerifiedEgressPolicy();
          }
          this.egressProxyEndpoint = resolved;
        }
      } catch {
        // Keep last known endpoint if gateway detection transiently fails
      }
    }
    return this.egressProxyEndpoint;
  }

  protected buildEgressProxyEnvEntries(): string[] {
    const ep = this.egressProxyEndpoint;
    if (!ep || !ep.url) return [];
    const noProxy = 'localhost,127.0.0.1,::1,.localhost';
    const entries = [
      `HI0_EGRESS_PROXY_URL=${ep.url}`,
      `HI0_EGRESS_PROXY_PORT=${ep.port}`,
      `HTTP_PROXY=${ep.url}`,
      `HTTPS_PROXY=${ep.url}`,
      `http_proxy=${ep.url}`,
      `https_proxy=${ep.url}`,
      `ALL_PROXY=${ep.url}`,
      `all_proxy=${ep.url}`,
      `NO_PROXY=${noProxy}`,
      `no_proxy=${noProxy}`,
    ];
    if (ep.hostGatewayIp) {
      entries.push(`HI0_HOST_GATEWAY_IP=${ep.hostGatewayIp}`);
    }
    return entries;
  }

  /**
   * Spawn the Hi0 Code Mode supervisor inside the existing isolated Linux guest as unprivileged
   * `guiuser` using stdin/stdout framing — works identically across Apple Container, Docker,
   * and WSL.
   */
  buildCodeModeSpawnSpec(runnerPyCode: string, cwd: string): GuestExecSpec {
    if (this.localMode) {
      const localEnv: NodeJS.ProcessEnv = {
        ...this.env(),
        HOME: GUEST_USER_HOME,
        USER: GUEST_USER_NAME,
        LOGNAME: GUEST_USER_NAME,
        PATH: '/opt/hi0-apps/user/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
      };
      delete localEnv.HI0_LAUNCHER_TOKEN;
      const setprivBin = resolveLocalSetprivBin();
      if (setprivBin) {
        return {
          command: setprivBin,
          args: [...GUEST_SETPRIV_ARGS.slice(1), 'python3', '-u', '-c', runnerPyCode],
          env: localEnv,
        };
      }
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
          args: ['-u', GUEST_USER_NAME, '--', 'python3', '-u', '-c', runnerPyCode],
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
      user: 'guiuser',
      interactive: true,
    });
  }

  /**
   * Execute a trusted host-initiated root command inside the guest container
   * (`container exec -u root` / `docker exec -u root` / `wsl -u root`), e.g.
   * pushing host-authoritative firewall rules over stdin.
   */
  async execGuestRootCommand(
    argv: readonly string[],
    timeoutOrOptions: number | GuestRootExecOptions = 360_000,
  ): Promise<{ ok: boolean; exitCode: number; stdout: string; stderr: string }> {
    if (argv.length === 0) {
      return { ok: false, exitCode: 1, stdout: '', stderr: 'Missing root command' };
    }
    const opts: GuestRootExecOptions =
      typeof timeoutOrOptions === 'number' ? { timeoutMs: timeoutOrOptions } : timeoutOrOptions;
    const timeoutMs = opts.timeoutMs ?? 360_000;
    const maxBufferBytes = opts.maxBufferBytes ?? 4 * 1024 * 1024;
    const hasStdin = opts.stdin !== undefined;
    try {
      if (this.localMode) {
        const { stdout, stderr } = await execHostCommand(argv[0]!, argv.slice(1), {
          env: this.env(),
          timeout: timeoutMs,
          maxBuffer: maxBufferBytes,
          ...(hasStdin ? { stdin: opts.stdin } : {}),
        });
        return { ok: true, exitCode: 0, stdout, stderr };
      }
      const rootArgv =
        argv[0] === 'python3' && argv[1] !== '-I'
          ? ['python3', '-I', ...argv.slice(1)]
          : argv;
      const spec = this.buildGuestRootSpawnSpec(rootArgv, {
        cwd: '/',
        interactive: hasStdin,
      });
      const { stdout, stderr } = await execHostCommand(spec.command, spec.args, {
        env: spec.env ?? this.env(),
        timeout: timeoutMs,
        maxBuffer: maxBufferBytes,
        windowsHide: true,
        ...(hasStdin ? { stdin: opts.stdin } : {}),
      });
      return { ok: true, exitCode: 0, stdout, stderr };
    } catch (err) {
      const e = err as { code?: number | string; stdout?: string; stderr?: string; message?: string };
      return {
        ok: false,
        exitCode: typeof e.code === 'number' ? e.code : 1,
        stdout: String(e.stdout ?? ''),
        stderr: String(e.stderr ?? e.message ?? err),
      };
    }
  }

  protected async probeEngineDiagnostics(): Promise<EngineDiagnostics> {
    const available = await this.checkContainerCli();
    return { available };
  }

  async getEngineDiagnostics(): Promise<EngineDiagnostics> {
    if (this.localMode) return { available: true };
    if (this.engineDiagnosticsCache && this.isProbeCacheFresh(this.engineDiagnosticsCache.expiresAt)) {
      return this.engineDiagnosticsCache.value;
    }
    if (this.pendingEngineDiagnostics) {
      return this.pendingEngineDiagnostics;
    }
    const engineGen = this.engineProbeCacheGeneration;
    const job = this.probeEngineDiagnostics()
      .then((diag) => {
        if (this.engineProbeCacheGeneration === engineGen) {
          if (diag.available && this.probeCacheTtlMs > 0) {
            this.engineDiagnosticsCache = {
              value: diag,
              expiresAt: Date.now() + this.probeCacheTtlMs,
            };
          } else {
            this.engineDiagnosticsCache = null;
          }
        }
        return diag;
      })
      .catch((err) => {
        if (this.engineProbeCacheGeneration === engineGen) {
          this.invalidateProbeCache();
        }
        throw err;
      })
      .finally(() => {
        if (this.pendingEngineDiagnostics === job) {
          this.pendingEngineDiagnostics = null;
        }
      });
    this.pendingEngineDiagnostics = job;
    return job;
  }

  private waitForPendingSystemStarted(
    pending: {
      promise: Promise<void>;
      controller: AbortController;
      activeWaiters: number;
    },
    signal?: AbortSignal,
  ): Promise<void> {
    pending.activeWaiters += 1;
    let settled = false;

    const releaseWaiter = (aborted: boolean, abortReason?: unknown) => {
      if (settled) return;
      settled = true;
      pending.activeWaiters -= 1;
      if (aborted && pending.activeWaiters === 0) {
        if (this.pendingSystemStarted === pending) {
          this.pendingSystemStarted = null;
        }
        if (!pending.controller.signal.aborted) {
          pending.controller.abort(abortReason);
        }
      }
    };

    return new Promise<void>((resolvePromise, rejectPromise) => {
      const onAbort = () => {
        if (settled) return;
        const err = createAbortError(signal!.reason);
        releaseWaiter(true, signal!.reason);
        rejectPromise(err);
      };

      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      pending.promise.then(
        () => {
          if (signal) {
            signal.removeEventListener('abort', onAbort);
          }
          if (settled) return;
          releaseWaiter(false);
          resolvePromise();
        },
        (err) => {
          if (signal) {
            signal.removeEventListener('abort', onAbort);
          }
          if (settled) return;
          releaseWaiter(false);
          rejectPromise(err);
        },
      );
    });
  }

  async ensureSystemStarted(signal?: AbortSignal): Promise<void> {
    if (this.localMode) return;
    if (signal?.aborted) {
      throw createAbortError(signal.reason);
    }
    if (this.systemStartedCache && this.isProbeCacheFresh(this.systemStartedCache.expiresAt)) {
      return;
    }
    let pending = this.pendingSystemStarted;
    if (!pending) {
      const engineGen = this.engineProbeCacheGeneration;
      const controller = new AbortController();
      const jobState: {
        promise: Promise<void>;
        controller: AbortController;
        activeWaiters: number;
      } = {
        promise: Promise.resolve(),
        controller,
        activeWaiters: 0,
      };
      const promise = this.ensureSystemStartedUncached(controller.signal)
        .then(() => {
          if (
            !controller.signal.aborted &&
            this.engineProbeCacheGeneration === engineGen &&
            this.probeCacheTtlMs > 0
          ) {
            this.systemStartedCache = { expiresAt: Date.now() + this.probeCacheTtlMs };
          }
        })
        .catch((err) => {
          if (!controller.signal.aborted && this.engineProbeCacheGeneration === engineGen) {
            this.invalidateProbeCache();
          }
          throw err;
        })
        .finally(() => {
          if (this.pendingSystemStarted === jobState) {
            this.pendingSystemStarted = null;
          }
        });
      promise.catch(() => {});
      jobState.promise = promise;
      this.pendingSystemStarted = jobState;
      pending = jobState;
    }
    return this.waitForPendingSystemStarted(pending, signal);
  }

  async setLinkedFolders(
    folders: readonly LinkedHostFolder[],
  ): Promise<{ changed: boolean; recreated: boolean }> {
    return this.runSerializedLifecycle(async () => {
      const normalizeSig = (list: readonly LinkedHostFolder[]) =>
        list.map((f) => `${f.mountName}:${f.hostPath}:${f.readOnly ? 'ro' : 'rw'}`).join('|');
      const prevLinkedFolders = this.linkedFolders.map((f) => ({ ...f }));
      const changed = normalizeSig(prevLinkedFolders) !== normalizeSig(folders);
      this.linkedFolders = folders.map((f) => ({ ...f }));
      if (!changed) {
        return { changed: false, recreated: false };
      }
      try {
        this.invalidateProbeCache();
        const running = await this.isVmRunning();
        if (running) {
          await this.recreateGuestUnlocked();
          return { changed: true, recreated: true };
        }
        await this.removeStoppedGuestUnlocked();
        return { changed: true, recreated: false };
      } catch (err) {
        this.linkedFolders = prevLinkedFolders;
        this.invalidateProbeCache();
        throw err;
      }
    });
  }

  async setWorkspaceDir(dir: string): Promise<{ changed: boolean; recreated: boolean }> {
    return this.runSerializedLifecycle(async () => {
      const prevDir = this.workspaceDir;
      const nextDir = resolve(dir);
      const changed = nextDir !== prevDir;
      this.workspaceDir = nextDir;
      try {
        this.ensureHostDirs();
        if (!changed) {
          return { changed: false, recreated: false };
        }
        this.invalidateProbeCache();
        const running = await this.isVmRunning();
        if (running) {
          await this.recreateGuestUnlocked();
          return { changed: true, recreated: true };
        }
        await this.removeStoppedGuestUnlocked();
        return { changed: true, recreated: false };
      } catch (err) {
        this.workspaceDir = prevDir;
        this.invalidateProbeCache();
        throw err;
      }
    });
  }

  private static parseGuestMountIds(
    raw: unknown,
  ): { apps?: string; workspace?: string } | undefined {
    const rawMountIds = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
    if (!rawMountIds) return undefined;
    const mountIds: { apps?: string; workspace?: string } = {
      ...(typeof rawMountIds.apps === 'string' && rawMountIds.apps.trim()
        ? { apps: rawMountIds.apps.trim() }
        : {}),
      ...(typeof rawMountIds.workspace === 'string' && rawMountIds.workspace.trim()
        ? { workspace: rawMountIds.workspace.trim() }
        : {}),
    };
    return mountIds.apps || mountIds.workspace ? mountIds : undefined;
  }

  private async fetchGuestHealthJson(
    view?: 'live' | 'ready' | 'mounts',
  ): Promise<Record<string, unknown> | null> {
    try {
      const url = view
        ? `http://127.0.0.1:${this.launcherPort}/health?view=${view}`
        : `http://127.0.0.1:${this.launcherPort}/health`;
      const res = await fetch(url, {
        headers: this.launcherHeaders(),
        signal: AbortSignal.timeout(4_000),
      });
      if (!res.ok) {
        if (res.status === 403 && !this.localMode && this.launcherToken) {
          const errText = await res.text().catch(() => '');
          if (errText.includes('HI0_LAUNCHER_TOKEN is not configured')) {
            this.legacyLauncherTokenMissing = true;
          }
        }
        return null;
      }
      this.legacyLauncherTokenMissing = false;
      const body = (await res.json()) as Record<string, unknown> | null;
      if (!body || typeof body !== 'object' || !body.ok) return null;
      return body;
    } catch {
      return null;
    }
  }

  protected async probeGuestLive(): Promise<boolean> {
    if (this.fetchGuestHealth !== BaseHttpGuestVmDriver.prototype.fetchGuestHealth) {
      return (await this.fetchGuestHealth()) !== null;
    }
    return (await this.fetchGuestHealthJson('live')) !== null;
  }

  protected async probeGuestReady(): Promise<{ waylandReady: boolean } | null> {
    if (this.fetchGuestHealth !== BaseHttpGuestVmDriver.prototype.fetchGuestHealth) {
      const health = await this.fetchGuestHealth();
      return health ? { waylandReady: Boolean(health.waylandReady) } : null;
    }
    const body = await this.fetchGuestHealthJson('ready');
    if (!body) return null;
    return { waylandReady: Boolean(body.waylandReady) };
  }

  protected async fetchGuestMountIds(): Promise<{
    mountIds?: { apps?: string; workspace?: string };
  } | null> {
    if (this.fetchGuestHealth !== BaseHttpGuestVmDriver.prototype.fetchGuestHealth) {
      const health = await this.fetchGuestHealth();
      if (!health) return null;
      return health.mountIds ? { mountIds: health.mountIds } : {};
    }
    const body = await this.fetchGuestHealthJson('mounts');
    if (!body) return null;
    const mountIds = BaseHttpGuestVmDriver.parseGuestMountIds(body.mountIds);
    return mountIds ? { mountIds } : {};
  }

  protected async fetchGuestHealth(): Promise<{
    waylandReady: boolean;
    firewallActive: boolean;
    blockedCidrs: string[];
    mountIds?: { apps?: string; workspace?: string };
    resources?: RuntimeResources;
    gpu?: GpuAccelerationStatus;
    apps: GuestAppInfo[];
    recentLaunchIssues?: LaunchCompatibilityIssue[];
  } | null> {
    const raw = await this.fetchGuestHealthJson();
    if (!raw) return null;
    const body = raw as {
      ok?: boolean;
      waylandReady?: boolean;
      firewallActive?: boolean;
      blockedCidrs?: unknown;
      mountIds?: Record<string, unknown>;
      resources?: RuntimeResources;
      gpu?: GpuAccelerationStatus;
      apps?: GuestAppInfo[];
      recentLaunchIssues?: LaunchCompatibilityIssue[];
    };
    const mountIds = BaseHttpGuestVmDriver.parseGuestMountIds(body.mountIds);
    return {
      waylandReady: Boolean(body.waylandReady),
      firewallActive: Boolean(body.firewallActive),
      blockedCidrs: Array.isArray(body.blockedCidrs)
        ? body.blockedCidrs.filter((c): c is string => typeof c === 'string' && c.length > 0)
        : [],
      ...(mountIds ? { mountIds } : {}),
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
  }

  invalidateStatusCache(): void {
    this.cachedHealthyStatus = null;
    this.statusCacheGeneration += 1;
    this.pendingStatus = null;
    this.cachedStatus = null;
    this.cachedStatusAt = 0;
  }

  getShellDispatcherStats(): ShellDispatcherStats {
    if (!this.shellDispatcher) {
      return { spawns: 0, executions: 0, alive: false };
    }
    return this.shellDispatcher.stats();
  }

  resetShellDispatcher(): void {
    this.shellDispatcher?.reset();
  }

  async warmupShellDispatcher(options?: { keepAlive?: boolean }): Promise<void> {
    if (
      this.localMode ||
      !this.canUsePersistentShellDispatcher() ||
      this.isPaused() ||
      this.getCachedVmRunning() === false
    ) {
      return;
    }
    await this.getOrCreateShellDispatcher().warmup(options);
  }

  closeShellDispatcher(): void {
    this.shellDispatcher?.close();
    this.shellDispatcher = null;
  }

  private getOrCreateShellDispatcher(): ShellDispatcher {
    if (!this.shellDispatcher) {
      this.shellDispatcher = new ShellDispatcher(
        (runnerPyCode) =>
          this.buildGuestPythonSpawnSpec(['-u', '-c', runnerPyCode], {
            cwd: '/workspace',
            user: 'guiuser',
            interactive: true,
          }),
        {
          idleTimeoutMs: this.shellDispatcherIdleTimeoutMs,
          ...(this.shellDispatcherProxyEnvPath
            ? { proxyEnvPath: this.shellDispatcherProxyEnvPath }
            : {}),
          onFailure: () => {
            this.invalidateStatusCache();
          },
        },
      );
    }
    return this.shellDispatcher;
  }

  async ensureRunning(): Promise<VmStatus> {
    return this.runSerializedLifecycle(() => this.ensureRunningUnlocked());
  }

  protected async ensureRunningUnlocked(): Promise<VmStatus> {
    this.invalidateStatusCache();
    try {
      if (!this.localMode) {
        this.shellPromptApplied = false;
        this.ensureHostDirs();
        await this.ensureSystemStarted();
        const startRes = await this.ensureGuestStartedUnlocked();
        if (startRes?.recreated) {
          this.invalidateVerifiedEgressPolicy();
          this.appliedCpus = this.cpus;
          this.appliedMemory = this.memory;
        }
        await this.pruneStartupOrphansUnlocked();
      }

      return await this.waitForGuestReadyUnlocked();
    } catch (err) {
      this.invalidateProbeCache();
      throw err;
    }
  }

  protected sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
  }

  protected sleepFirewallRetry(ms: number, signal?: AbortSignal): Promise<void> {
    if (ms <= 0 || signal?.aborted) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  protected async upgradeAndRestartLegacyGuestRuntime(): Promise<boolean> {
    return false;
  }

  private startOverlappedFirewallPush(deadline: number): {
    promise: Promise<NetworkEgressApplyStatus>;
    markWaylandReady: () => void;
    cancel: () => void;
  } {
    let cancelled = false;
    let waylandReadyObserved = false;
    let sleepAbortController: AbortController | null = null;

    const wakeSleep = () => {
      if (sleepAbortController) {
        sleepAbortController.abort();
        sleepAbortController = null;
      }
    };

    const run = async (): Promise<NetworkEgressApplyStatus> => {
      let attemptDelayMs = 100;
      let finalAttemptAfterWaylandReady = false;
      let lastResult: NetworkEgressApplyStatus = {
        ok: false,
        firewallActive: false,
        mode: (this.egressPolicy ?? DEFAULT_NETWORK_EGRESS_POLICY).mode,
        allowedDomains: [...(this.egressPolicy ?? DEFAULT_NETWORK_EGRESS_POLICY).allowedDomains],
        error: 'Firewall push cancelled',
        appliedAt: Date.now(),
      };

      while (!cancelled) {
        const startedAfterWaylandReady = waylandReadyObserved;
        const policy = this.egressPolicy ?? DEFAULT_NETWORK_EGRESS_POLICY;
        let result: NetworkEgressApplyStatus;
        try {
          result = await this.applyNetworkEgressPolicy(policy, {
            refreshIfChanged: true,
            skipRunningCheck: true,
          });
        } catch (err) {
          result = {
            ok: false,
            firewallActive: false,
            mode: policy.mode,
            allowedDomains: [...policy.allowedDomains],
            error: err instanceof Error ? err.message : String(err),
            appliedAt: Date.now(),
          };
        }
        lastResult = result;
        if (cancelled || result.ok) {
          return result;
        }
        if (startedAfterWaylandReady || finalAttemptAfterWaylandReady) {
          return result;
        }
        if (waylandReadyObserved) {
          // Wayland became ready while an early-boot exec attempt was in flight;
          // run one final host-authoritative push against the ready guest.
          finalAttemptAfterWaylandReady = true;
          continue;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          return result;
        }
        const controller = new AbortController();
        sleepAbortController = controller;
        await this.sleepFirewallRetry(Math.min(attemptDelayMs, remaining), controller.signal);
        if (sleepAbortController === controller) {
          sleepAbortController = null;
        }
        attemptDelayMs = Math.min(500, attemptDelayMs * 2);
        if (cancelled) {
          return result;
        }
        if (waylandReadyObserved) {
          finalAttemptAfterWaylandReady = true;
        }
      }

      return lastResult;
    };

    const promise = run();
    // Prevent unhandled rejection warnings if this push is cancelled or superseded.
    void promise.catch(() => undefined);

    return {
      promise,
      markWaylandReady: () => {
        waylandReadyObserved = true;
        wakeSleep();
      },
      cancel: () => {
        cancelled = true;
        wakeSleep();
      },
    };
  }

  protected async waitForGuestReadyUnlocked(): Promise<VmStatus> {
    const deadline = Date.now() + 30_000;
    let pollDelayMs = 50;
    let attemptedLegacyUpgrade = false;
    this.legacyLauncherTokenMissing = false;

    let reusableVerifiedEgress = !this.localMode ? this.getReusableVerifiedEgressStatus() : null;
    if (reusableVerifiedEgress) {
      this.lastVerifiedEgressState = null;
    }
    let activeFirewallPush =
      !this.localMode && !reusableVerifiedEgress
        ? this.startOverlappedFirewallPush(deadline)
        : null;

    try {
      while (Date.now() < deadline) {
        const readyProbe = await this.probeGuestReady();
        if (
          !readyProbe &&
          this.legacyLauncherTokenMissing &&
          !attemptedLegacyUpgrade &&
          !this.localMode
        ) {
          attemptedLegacyUpgrade = true;
          this.legacyLauncherTokenMissing = false;
          const upgraded = await this.upgradeAndRestartLegacyGuestRuntime().catch(() => false);
          if (upgraded) {
            this.invalidateVerifiedEgressPolicy();
            reusableVerifiedEgress = null;
            activeFirewallPush?.cancel();
            activeFirewallPush = this.startOverlappedFirewallPush(deadline);
            pollDelayMs = 100;
            continue;
          }
        }
        if (readyProbe?.waylandReady) {
          const health = await this.fetchGuestHealth();
          if (health) {
            if (!this.localMode) {
              this.cleanupLauncherSecretFile();
            }
            let firewallActive = health.firewallActive;
            let blockedCidrs = health.blockedCidrs;
            if (!this.localMode) {
              if (reusableVerifiedEgress && !activeFirewallPush) {
                firewallActive = reusableVerifiedEgress.firewallActive;
                if (
                  reusableVerifiedEgress.blockedCidrs &&
                  reusableVerifiedEgress.blockedCidrs.length > 0
                ) {
                  blockedCidrs = reusableVerifiedEgress.blockedCidrs;
                }
              } else {
                // Host-authoritative firewall push was started concurrently with health polling;
                // await its completion before reporting ready (fail-closed if verification fails).
                if (!activeFirewallPush) {
                  activeFirewallPush = this.startOverlappedFirewallPush(deadline);
                }
                activeFirewallPush.markWaylandReady();
                const fwStatus = await activeFirewallPush.promise;
                this.lastVerifiedEgressState = null;
                if (fwStatus.ok) {
                  firewallActive = fwStatus.firewallActive;
                  if (fwStatus.blockedCidrs && fwStatus.blockedCidrs.length > 0) {
                    blockedCidrs = fwStatus.blockedCidrs;
                  }
                } else {
                  firewallActive = false;
                  console.warn(
                    `[hi0-vm] host-authoritative firewall push failed: ${fwStatus.error || 'unknown error'}`,
                  );
                }
              }
            }
            this.setPausedState(false);
            void this.warmupShellDispatcher({ keepAlive: false });
            return this.recordCachedStatus({
              runtime: this.runtime,
              vmName: this.vmName,
              image: this.image,
              guestArch: this.guestArch,
              vmRunning: true,
              waylandReady: true,
              lifecycleState: 'running',
              firewallActive,
              blockedCidrs,
              ...(health.resources ? { resources: health.resources } : {}),
              ...(health.gpu ? { gpu: health.gpu } : {}),
              workspaceDir: this.workspaceDir,
              linkedFolders: this.linkedFolders,
              apps: health.apps,
            });
          }
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await this.sleep(Math.min(pollDelayMs, remaining));
        pollDelayMs = Math.min(250, pollDelayMs * 2);
      }
    } finally {
      activeFirewallPush?.cancel();
      if (!this.localMode) {
        this.cleanupLauncherSecretFile();
      }
    }

    return this.status();
  }

  protected hasPendingQuotaChange(): boolean {
    return this.appliedCpus !== this.cpus || this.appliedMemory !== this.memory;
  }

  protected async recreateGuestUnlocked(): Promise<VmStatus> {
    if (this.localMode) {
      throw new Error('Container restart is disabled in cloud local mode');
    }
    this.invalidateVerifiedEgressPolicy();
    this.invalidateStatusCache();
    this.resetShellDispatcher();
    this.invalidateProbeCache();
    await this.stopAndRemoveGuestUnlocked();
    return this.ensureRunningUnlocked();
  }

  onStatusChange(listener: (status: VmStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  peekCachedStatus(): VmStatus | null {
    return this.cachedStatus;
  }

  protected recordCachedStatus(status: VmStatus): VmStatus {
    this.cachedStatus = status;
    this.cachedStatusAt = Date.now();
    for (const listener of this.statusListeners) {
      try {
        listener(status);
      } catch {
        // Isolate subscriber errors from VM lifecycle operations
      }
    }
    return status;
  }

  protected clearCachedStatus(): void {
    this.invalidateStatusCache();
  }

  getCachedStatus(maxAgeMs = DEFAULT_STATUS_CACHE_TTL_MS): VmStatus | null {
    if (
      this.cachedStatus !== null &&
      maxAgeMs > 0 &&
      Date.now() - this.cachedStatusAt <= maxAgeMs
    ) {
      return this.cachedStatus;
    }
    if (!this.pendingStatus) {
      void this.refreshStatus().catch(() => undefined);
    }
    return null;
  }

  async status(): Promise<VmStatus> {
    if (this.cachedHealthyStatus && Date.now() < this.cachedHealthyStatus.expiresAt) {
      return { ...this.cachedHealthyStatus.status };
    }
    return this.refreshStatus();
  }

  protected async probeVmLifecycleState(): Promise<{ running: boolean; paused: boolean }> {
    const running = await this.isVmRunning();
    return { running, paused: false };
  }

  private async refreshStatus(): Promise<VmStatus> {
    if (this.pendingStatus) {
      return this.pendingStatus;
    }

    const cacheGen = this.statusCacheGeneration;
    const job = (async (): Promise<VmStatus> => {
      const health = await this.fetchGuestHealth();
      if (health !== null) {
        this.setPausedState(false);
        const healthyStatus: VmStatus = {
          runtime: this.runtime,
          vmName: this.vmName,
          image: this.image,
          guestArch: this.guestArch,
          vmRunning: true,
          waylandReady: Boolean(health.waylandReady),
          lifecycleState: 'running',
          firewallActive: health.firewallActive,
          blockedCidrs: health.blockedCidrs,
          ...(health.resources ? { resources: health.resources } : {}),
          ...(health.gpu ? { gpu: health.gpu } : {}),
          workspaceDir: this.workspaceDir,
          linkedFolders: this.linkedFolders,
          apps: health.apps,
          ...(health.recentLaunchIssues?.length ? { recentLaunchIssues: health.recentLaunchIssues } : {}),
        };
        if (this.statusCacheGeneration === cacheGen) {
          this.recordCachedStatus(healthyStatus);
          if (this.statusCacheTtlMs > 0 && healthyStatus.waylandReady) {
            this.cachedHealthyStatus = {
              status: healthyStatus,
              expiresAt: Date.now() + this.statusCacheTtlMs,
            };
          } else {
            this.cachedHealthyStatus = null;
          }
        }
        return { ...healthyStatus };
      }

      if (this.statusCacheGeneration === cacheGen) {
        this.cachedHealthyStatus = null;
      }
      const { running, paused: runtimePaused } = await this.probeVmLifecycleState();
      if (running) {
        this.setPausedState(false);
      } else if (runtimePaused && !this.paused) {
        this.setPausedState(true);
      }
      const lifecycleState: VmLifecycleState = running
        ? 'running'
        : runtimePaused || this.paused
          ? 'paused'
          : 'stopped';
      const result: VmStatus = {
        runtime: this.runtime,
        vmName: this.vmName,
        image: this.image,
        guestArch: this.guestArch,
        vmRunning: running,
        waylandReady: false,
        lifecycleState,
        firewallActive: false,
        blockedCidrs: [],
        workspaceDir: this.workspaceDir,
        linkedFolders: this.linkedFolders,
        apps: DEFAULT_APPS,
      };
      if (this.statusCacheGeneration === cacheGen) {
        this.recordCachedStatus(result);
      }
      return result;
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
  private shellPromptApplied = false;

  private async ensureLibreOfficeNoAlienWarning(): Promise<void> {
    if (this.libreOfficeDefaultsApplied) return;
    this.libreOfficeDefaultsApplied = true;
    try {
      const spec = this.buildGuestPythonSpawnSpec(['-c', ENSURE_LIBREOFFICE_DEFAULTS_PY], {
        cwd: '/',
        user: 'root',
        interactive: false,
      });
      await execHostCommand(spec.command, spec.args, { env: spec.env, timeout: 4_000 }).catch(() => undefined);
    } catch {
      // Non-fatal
    }
  }

  private async ensureCleanShellPrompt(): Promise<void> {
    if (this.shellPromptApplied || this.localMode) return;
    try {
      const spec = this.buildGuestPythonSpawnSpec(['-c', ENSURE_CLEAN_SHELL_PROMPT_PY], {
        cwd: '/',
        user: 'root',
        interactive: false,
      });
      await execHostCommand(spec.command, spec.args, { env: spec.env, timeout: 4_000 });
      this.shellPromptApplied = true;
    } catch {
      // Non-fatal; retry on next terminal launch
    }
  }

  async launchApp(app: string, args?: string[]): Promise<LaunchAppResult> {
    const trimmedApp = app.trim();
    if (/^(?:libreoffice|soffice|scalc|swriter|simpress)/i.test(trimmedApp)) {
      await this.ensureLibreOfficeNoAlienWarning();
    } else if (/^(?:foot|alacritty|kitty|wezterm|xterm|.*terminal)/i.test(trimmedApp)) {
      await this.ensureCleanShellPrompt();
    }
    const res = await fetch(`http://127.0.0.1:${this.launcherPort}/launch`, {
      method: 'POST',
      headers: this.launcherHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ app, ...(args && args.length > 0 ? { args } : {}) }),
      signal: AbortSignal.timeout(10_000),
    });
    const out = (await res.json()) as LaunchAppResult;
    this.invalidateStatusCache();
    return out;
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

  async uninstallApp(
    id: string,
  ): Promise<{ ok: boolean; uninstalled?: string; apps?: GuestAppInfo[]; error?: string }> {
    const cleanId = (id || '').trim();
    if (!cleanId || !APP_ID_SAFE_RE.test(cleanId)) {
      return { ok: false, error: `Invalid app id: ${cleanId}` };
    }
    try {
      const res = await fetch(
        `http://127.0.0.1:${this.launcherPort}/apps/uninstall?id=${encodeURIComponent(cleanId)}`,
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

  private resolveCdpTimeoutMs(timeoutMs: number | undefined, fallbackMs: number): number {
    if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      return Math.max(1, Math.floor(timeoutMs));
    }
    return fallbackMs;
  }

  async cdpTargets(cdpPort?: number, options?: CdpCallOptions): Promise<CdpTarget[]> {
    const validPort = this.validateOptionalCdpPort(cdpPort);
    if (this.cdpTargetsUnsupported) {
      return [];
    }
    const generation = this.cdpTargetsCacheGeneration;
    const timeoutMs = this.resolveCdpTimeoutMs(options?.timeoutMs, 5_000);
    const query = validPort !== undefined ? `?port=${encodeURIComponent(String(validPort))}` : '';
    const res = await fetch(`http://127.0.0.1:${this.launcherPort}/cdp/targets${query}`, {
      headers: this.launcherHeaders(),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      if (
        (res.status === 404 || res.status === 405 || res.status === 501) &&
        generation === this.cdpTargetsCacheGeneration
      ) {
        this.cdpTargetsUnsupported = true;
      }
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
    options?: CdpCallOptions,
  ): Promise<CdpCommandResult<T>> {
    const validPort = this.validateOptionalCdpPort(cdpPort);
    const timeoutMs = this.resolveCdpTimeoutMs(options?.timeoutMs, 20_000);
    const res = await fetch(`http://127.0.0.1:${this.launcherPort}/cdp/command`, {
      method: 'POST',
      headers: this.launcherHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        method,
        params,
        targetId,
        ...(validPort !== undefined ? { cdpPort: validPort } : {}),
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return (await res.json()) as CdpCommandResult<T>;
  }

  async cdpBatch(
    commands: readonly CdpBatchCommand[],
    targetId?: string,
    cdpPort?: number,
    options?: CdpCallOptions,
  ): Promise<CdpBatchResult> {
    const validPort = this.validateOptionalCdpPort(cdpPort);
    const timeoutMs = this.resolveCdpTimeoutMs(options?.timeoutMs, 20_000);
    const res = await fetch(`http://127.0.0.1:${this.launcherPort}/cdp/batch`, {
      method: 'POST',
      headers: this.launcherHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        commands,
        targetId,
        ...(validPort !== undefined ? { cdpPort: validPort } : {}),
      }),
      signal: AbortSignal.timeout(timeoutMs),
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

    if (!this.localMode && this.canUsePersistentShellDispatcher()) {
      try {
        return await this.getOrCreateShellDispatcher().execute(command, {
          cwd: resolvedCwd,
          timeoutMs,
          maxBytes,
          stdin: options.stdin,
          signal: options.signal,
          onChunk: options.onChunk,
        });
      } catch (err) {
        if (!(err instanceof ShellDispatcherBootError)) {
          throw err;
        }
        this.invalidateStatusCache();
        // Fall back cleanly to direct guest shell exec (still strictly inside container/WSL, never host).
      }
    }

    const hasStdin = options.stdin !== undefined;
    const stdioMode: ['pipe' | 'ignore', 'pipe', 'pipe'] = [
      hasStdin ? 'pipe' : 'ignore',
      'pipe',
      'pipe',
    ];
    const usePosixProcessGroup = this.localMode && process.platform !== 'win32';
    const execToken = this.localMode ? null : randomBytes(12).toString('hex');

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
              HOME: GUEST_USER_HOME,
              USER: GUEST_USER_NAME,
              LOGNAME: GUEST_USER_NAME,
              PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
            };
            delete localEnv.HI0_LAUNCHER_TOKEN;
            const setprivBin = resolveLocalSetprivBin();
            if (setprivBin) {
              return spawn(setprivBin, [...GUEST_SETPRIV_ARGS.slice(1), '/bin/bash', '-lc', command], {
                cwd: safeCwd,
                env: localEnv,
                stdio: stdioMode,
                detached: usePosixProcessGroup,
              });
            }
            if (runuserBin) {
              return spawn(runuserBin, ['-u', GUEST_USER_NAME, '--', '/bin/bash', '-lc', command], {
                cwd: safeCwd,
                env: localEnv,
                stdio: stdioMode,
                detached: usePosixProcessGroup,
              });
            }
            const suBin = existsSync('/usr/bin/su') ? '/usr/bin/su' : '/bin/su';
            return spawn(suBin, ['-s', '/bin/bash', GUEST_USER_NAME, '-c', command], {
              cwd: safeCwd,
              env: localEnv,
              stdio: stdioMode,
              detached: usePosixProcessGroup,
            });
          })()
        : (() => {
            const spec = this.buildShellExecSpec(command, resolvedCwd, execToken ?? undefined);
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
      let killStarted = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let postKillTimer: ReturnType<typeof setTimeout> | null = null;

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

      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (postKillTimer) {
          clearTimeout(postKillTimer);
          postKillTimer = null;
        }
        if (options.signal) {
          options.signal.removeEventListener('abort', onAbort);
        }
      };

      const settleClosed = (code: number | null) => {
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
          user: 'guiuser',
        });
      };

      const spawnGuestGroupKill = () => {
        if (this.localMode || !execToken) return;
        let killSpec: GuestExecSpec | null = null;
        try {
          killSpec = this.buildShellKillExecSpec(execToken);
        } catch {
          return;
        }
        if (!killSpec) return;
        try {
          const killer = spawn(killSpec.command, killSpec.args, {
            env: killSpec.env ?? this.env(),
            stdio: 'ignore',
            windowsHide: true,
          });
          killer.on('error', () => {
            // Ignore missing binary or transient container exec errors during best-effort cleanup
          });
          const killerTimeout = setTimeout(() => {
            try {
              killer.kill('SIGKILL');
            } catch {
              // Ignore
            }
          }, 5_000);
          killerTimeout.unref();
          killer.on('exit', () => {
            clearTimeout(killerTimeout);
          });
          killer.unref();
        } catch {
          // Best-effort guest PGID cleanup
        }
      };

      const killChild = () => {
        if (killStarted) return;
        killStarted = true;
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
        } else {
          spawnGuestGroupKill();
        }
        killProcessTree(child);

        const graceMs = Math.max(50, this.shellPostKillGraceMs);
        postKillTimer = setTimeout(() => {
          if (settled) return;
          try {
            child.kill('SIGKILL');
          } catch {
            // Ignore already exited child
          }
          try {
            child.stdin?.destroy();
          } catch {
            // Ignore
          }
          try {
            child.stdout?.destroy();
          } catch {
            // Ignore
          }
          try {
            child.stderr?.destroy();
          } catch {
            // Ignore
          }
          settleClosed(null);
        }, graceMs);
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

      timer = setTimeout(() => {
        timedOut = true;
        killChild();
      }, timeoutMs);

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
          user: 'guiuser',
        });
      });

      child.on('close', (code) => {
        settleClosed(code);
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
    if (res.status === 413) {
      throw new GuestClipboardPayloadTooLargeError('Guest clipboard payload exceeds 1 MiB limit');
    }
    if (!res.ok) {
      throw new Error(`Failed to read guest clipboard (${res.status})`);
    }
    const body = (await res.json()) as { text?: string };
    const text = typeof body.text === 'string' ? body.text : '';
    if (Buffer.byteLength(text, 'utf8') > MAX_GUEST_CLIPBOARD_TEXT_BYTES) {
      throw new GuestClipboardPayloadTooLargeError('Guest clipboard payload exceeds 1 MiB limit');
    }
    return text;
  }

  async getGuestClipboardPayload(options?: {
    acceptImage?: boolean;
    ifNoneMatch?: string;
    method?: 'GET' | 'HEAD';
  }): Promise<GuestClipboardReadResult> {
    const acceptImage = options?.acceptImage !== false;
    const method = options?.method === 'HEAD' ? 'HEAD' : 'GET';
    const extraHeaders: Record<string, string> = {
      Accept: acceptImage ? 'image/png, application/json' : 'application/json',
    };
    const ifNoneMatch = options?.ifNoneMatch?.trim();
    if (ifNoneMatch) {
      extraHeaders['If-None-Match'] = ifNoneMatch;
    }
    const res = await fetch(`http://127.0.0.1:${this.launcherPort}/clipboard`, {
      method,
      headers: this.launcherHeaders(extraHeaders),
      signal: AbortSignal.timeout(8_000),
    });
    const sha256 = (res.headers.get('x-hi0-clipboard-sha256') || '').trim() || undefined;
    const etag = (res.headers.get('etag') || '').trim() || undefined;
    if (res.status === 304) {
      return {
        kind: 'not-modified',
        ...(etag ? { etag } : {}),
        ...(sha256 ? { sha256 } : {}),
      };
    }
    if (res.status === 413) {
      throw new GuestClipboardPayloadTooLargeError(
        acceptImage
          ? 'Guest clipboard payload exceeds size limit'
          : 'Guest clipboard payload exceeds 1 MiB limit',
      );
    }
    if (!res.ok) {
      throw new Error(`Failed to read guest clipboard (${res.status})`);
    }
    const contentType = (res.headers.get('content-type') || '')
      .split(';', 1)[0]
      .trim()
      .toLowerCase();
    if (method === 'HEAD') {
      const rawContentLength = res.headers.get('content-length');
      const parsedLen = rawContentLength !== null ? Number(rawContentLength) : Number.NaN;
      const contentLength = Number.isFinite(parsedLen) && parsedLen >= 0 ? parsedLen : undefined;
      return {
        kind: 'head',
        mimeType: contentType === 'image/png' ? 'image/png' : 'application/json',
        ...(etag ? { etag } : {}),
        ...(sha256 ? { sha256 } : {}),
        ...(contentLength !== undefined ? { contentLength } : {}),
      };
    }
    if (contentType === 'image/png') {
      const data = await readResponseBytesBounded(
        res,
        MAX_GUEST_CLIPBOARD_IMAGE_BYTES,
        'Guest clipboard image exceeds 16 MiB limit',
      );
      if (!isValidPngBuffer(data)) {
        throw new Error('Guest clipboard returned invalid PNG data');
      }
      return { kind: 'image', mimeType: 'image/png', data, sha256, ...(etag ? { etag } : {}) };
    }
    const rawJson = await readResponseBytesBounded(
      res,
      MAX_GUEST_CLIPBOARD_TEXT_BYTES * 2,
      'Guest clipboard payload exceeds 1 MiB limit',
    );
    const body = JSON.parse(rawJson.toString('utf8')) as { text?: string };
    const text = typeof body.text === 'string' ? body.text : '';
    if (Buffer.byteLength(text, 'utf8') > MAX_GUEST_CLIPBOARD_TEXT_BYTES) {
      throw new GuestClipboardPayloadTooLargeError('Guest clipboard payload exceeds 1 MiB limit');
    }
    return { kind: 'text', text, sha256, ...(etag ? { etag } : {}) };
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
    if (Buffer.byteLength(text, 'utf8') > MAX_GUEST_CLIPBOARD_TEXT_BYTES) {
      throw new GuestClipboardPayloadTooLargeError('Guest clipboard payload exceeds 1 MiB limit');
    }
    const res = await fetch(`http://127.0.0.1:${this.launcherPort}/clipboard`, {
      method: 'POST',
      headers: this.launcherHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(4_000),
    });
    if (res.status === 413) {
      throw new GuestClipboardPayloadTooLargeError('Guest clipboard payload exceeds 1 MiB limit');
    }
    if (!res.ok) {
      throw new Error(`Failed to set guest clipboard (${res.status})`);
    }
  }

  async setGuestClipboardPayload(payload: GuestClipboardPayload): Promise<void> {
    if (payload.kind === 'image') {
      if (payload.mimeType !== 'image/png') {
        throw new Error(`Unsupported guest clipboard image MIME type: ${String(payload.mimeType)}`);
      }
      if (payload.data.byteLength > MAX_GUEST_CLIPBOARD_IMAGE_BYTES) {
        throw new GuestClipboardPayloadTooLargeError(
          'Guest clipboard image exceeds 16 MiB limit',
        );
      }
      if (!isValidPngBuffer(payload.data)) {
        throw new Error('Invalid image/png signature');
      }
      const res = await fetch(`http://127.0.0.1:${this.launcherPort}/clipboard`, {
        method: 'POST',
        headers: this.launcherHeaders({ 'Content-Type': 'image/png' }),
        body: new Uint8Array(payload.data),
        signal: AbortSignal.timeout(8_000),
      });
      if (res.status === 413) {
        throw new GuestClipboardPayloadTooLargeError(
          'Guest clipboard image exceeds 16 MiB limit',
        );
      }
      if (!res.ok) {
        throw new Error(`Failed to set guest clipboard (${res.status})`);
      }
      return;
    }
    await this.setGuestClipboard(payload.text);
  }

  private async readAppIconViaExec(
    cleanId: string,
  ): Promise<{ data: Buffer; contentType: string; ext: string } | null> {
    try {
      const { stdout } = this.localMode
        ? await execHostCommand('python3', ['-c', APP_ICON_PY_SCRIPT, cleanId], {
            env: this.env(),
            timeout: 8_000,
            maxBuffer: 2 * 1024 * 1024,
          })
        : await (async () => {
            const spec = this.buildGuestPythonExecSpec(APP_ICON_PY_SCRIPT, cleanId);
            return execHostCommand(spec.command, spec.args, {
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
      if (data.length === 0 || data.length > 512 * 1024) return null;
      return { data, contentType: parsed.mime, ext: parsed.ext };
    } catch {
      return null;
    }
  }

  async readAppIcon(
    appId: string,
  ): Promise<{ data: Buffer; contentType: string; ext: string } | null> {
    const cleanId = appId.trim();
    if (!/^[a-zA-Z0-9._-]{1,64}$/.test(cleanId) || cleanId.includes('..')) return null;

    if (this.localMode) {
      return this.readAppIconViaExec(cleanId);
    }

    try {
      const res = await fetch(
        `http://127.0.0.1:${this.launcherPort}/apps/${encodeURIComponent(cleanId)}/icon`,
        {
          method: 'GET',
          headers: this.launcherHeaders(),
          signal: AbortSignal.timeout(4_000),
        },
      );
      if (res.status === 200) {
        const contentType = (res.headers.get('content-type') ?? '')
          .split(';')[0]
          .trim()
          .toLowerCase();
        const ext =
          contentType === 'image/svg+xml'
            ? 'svg'
            : contentType === 'image/png'
              ? 'png'
              : contentType === 'image/webp'
                ? 'webp'
                : contentType === 'image/jpeg'
                  ? 'jpg'
                  : null;
        if (!ext) return null;
        const data = Buffer.from(await res.arrayBuffer());
        if (data.length === 0 || data.length > 512 * 1024) return null;
        return { data, contentType, ext };
      }
      if (res.status === 204) {
        return null;
      }
      if (res.status === 404) {
        return this.readAppIconViaExec(cleanId);
      }
      return null;
    } catch {
      return null;
    }
  }

  setResourceQuota(quota: { cpus?: number; memoryGb?: number }): void {
    let changed = false;
    if (typeof quota.cpus === 'number' && Number.isFinite(quota.cpus) && quota.cpus >= 1) {
      const nextCpus = Math.max(1, Math.min(32, Math.round(quota.cpus)));
      if (nextCpus !== this.cpus) {
        this.cpus = nextCpus;
        changed = true;
      }
    }
    if (typeof quota.memoryGb === 'number' && Number.isFinite(quota.memoryGb) && quota.memoryGb >= 1) {
      const clampedGb = Math.max(2, Math.min(64, Math.round(quota.memoryGb)));
      const nextMemory = `${clampedGb}G`;
      if (nextMemory !== this.memory) {
        this.memory = nextMemory;
        changed = true;
      }
    }
    if (changed) {
      this.invalidateProbeCache({ keepEngine: true });
    }
  }

  setEgressPolicy(policy: NetworkEgressPolicy): void {
    const normalized = normalizeNetworkEgressPolicy(policy);
    const prev = this.egressPolicy;
    const changed =
      prev !== null &&
      (prev.mode !== normalized.mode ||
        prev.allowedDomains.length !== normalized.allowedDomains.length ||
        prev.allowedDomains.some((d, i) => d !== normalized.allowedDomains[i]));
    this.egressPolicy = normalized;
    if (changed) {
      this.invalidateVerifiedEgressPolicy();
    }
  }

  async applyNetworkEgressPolicy(
    policy: NetworkEgressPolicy,
    applyOptions?: NetworkEgressApplyOptions,
  ): Promise<NetworkEgressApplyStatus> {
    const normalized = normalizeNetworkEgressPolicy(policy);
    this.setEgressPolicy(normalized);
    if (this.localMode) {
      return {
        ok: true,
        firewallActive: false,
        mode: normalized.mode,
        allowedDomains: normalized.allowedDomains,
        appliedAt: Date.now(),
      };
    }
    if (!applyOptions?.skipRunningCheck) {
      const running = await this.isVmRunning().catch(() => false);
      if (!running) {
        this.invalidateVerifiedEgressPolicy();
        return {
          ok: true,
          firewallActive: false,
          mode: normalized.mode,
          allowedDomains: normalized.allowedDomains,
          appliedAt: Date.now(),
        };
      }
    }
    try {
      await this.refreshEgressProxyEndpoint();
      const verificationEpoch = this.egressVerificationEpoch;
      const fingerprint = this.computeEgressPolicyFingerprint(normalized, this.egressProxyEndpoint);
      const payloadObj: Record<string, unknown> = {
        mode: normalized.mode,
        allowedDomains: normalized.allowedDomains,
        ...(this.egressProxyEndpoint
          ? {
              egressProxyUrl: this.egressProxyEndpoint.url,
              hostGatewayIp: this.egressProxyEndpoint.hostGatewayIp,
              egressProxyPort: this.egressProxyEndpoint.port,
            }
          : {}),
        ...(this.runtime === 'wsl2'
          ? {
              wslCgroupPath: DEFAULT_WSL_CGROUP_PATH,
              displayPort: this.displayPort,
              launcherPort: this.launcherPort,
              audioPort: this.audioPort,
            }
          : {
              displayPort: 48080,
              launcherPort: 48081,
              audioPort: 48082,
            }),
        ...(applyOptions?.refreshIfChanged ? { refreshIfChanged: true } : {}),
      };
      const payloadArg = JSON.stringify(payloadObj);
      const firewallScript = loadFirewallScript();
      // Pipe the single-source `container/firewall.py` over stdin (`python3 -I - <payload>`)
      // via root exec so container-disk firewall files cannot be tampered with and Windows WSL 2
      // never hits Win32's 32,767-char CreateProcessW command-line limit.
      const execResult = await this.execGuestRootCommand(['python3', '-I', '-', payloadArg], {
        timeoutMs: 15_000,
        stdin: firewallScript,
        maxBufferBytes: 1024 * 1024,
      });
      if (!execResult.ok) {
        this.invalidateVerifiedEgressPolicy();
        return {
          ok: false,
          firewallActive: false,
          mode: normalized.mode,
          allowedDomains: normalized.allowedDomains,
          error: (execResult.stderr || execResult.stdout).trim() || `Firewall push exited with code ${execResult.exitCode}`,
          appliedAt: Date.now(),
        };
      }
      const stdout = execResult.stdout;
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
      const blockedCidrs = Array.isArray(parsed.blockedCidrs)
        ? parsed.blockedCidrs.filter((c): c is string => typeof c === 'string')
        : undefined;
      const resultStatus: NetworkEgressApplyStatus = {
        ok: Boolean(parsed.ok ?? parsed.firewallActive),
        firewallActive: Boolean(parsed.firewallActive),
        mode: normalized.mode,
        allowedDomains: normalized.allowedDomains,
        ...(typeof parsed.egressProxyHost === 'string' || parsed.egressProxyHost === null
          ? { egressProxyHost: parsed.egressProxyHost as string | null }
          : {}),
        ...(typeof parsed.egressProxyPort === 'number' || parsed.egressProxyPort === null
          ? { egressProxyPort: parsed.egressProxyPort as number | null }
          : {}),
        ...(typeof parsed.ipv6Active === 'boolean' ? { ipv6Active: parsed.ipv6Active } : {}),
        ...(typeof parsed.ipv6Error === 'string' && parsed.ipv6Error ? { ipv6Error: parsed.ipv6Error } : {}),
        ...(blockedCidrs ? { blockedCidrs } : {}),
        ...(applyMethod ? { applyMethod } : {}),
        ...(typeof parsed.unchanged === 'boolean' ? { unchanged: parsed.unchanged } : {}),
        ...(typeof parsed.wslConfinement === 'string' && parsed.wslConfinement
          ? { wslConfinement: parsed.wslConfinement }
          : {}),
        ...(typeof parsed.wslCgroupPath === 'string' && parsed.wslCgroupPath
          ? { wslCgroupPath: parsed.wslCgroupPath }
          : {}),
        ...(typeof parsed.warning === 'string' && parsed.warning ? { warning: parsed.warning } : {}),
        ...(typeof parsed.error === 'string' && parsed.error ? { error: parsed.error } : {}),
        appliedAt: Date.now(),
      };
      if (resultStatus.ok && resultStatus.firewallActive) {
        if (this.egressVerificationEpoch === verificationEpoch) {
          this.lastVerifiedEgressState = {
            fingerprint,
            firewallActive: true,
            ...(blockedCidrs && blockedCidrs.length > 0 ? { blockedCidrs: [...blockedCidrs] } : {}),
            verifiedAt: Date.now(),
          };
        }
      } else {
        this.invalidateVerifiedEgressPolicy();
      }
      return resultStatus;
    } catch (err) {
      this.invalidateVerifiedEgressPolicy();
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

  async restart(): Promise<VmStatus> {
    return this.runSerializedLifecycle(() => this.restartUnlocked());
  }

  protected async restartUnlocked(): Promise<VmStatus> {
    if (this.localMode) {
      throw new Error('Container restart is disabled in cloud local mode');
    }
    this.invalidateVerifiedEgressPolicy();
    this.invalidateStatusCache();
    this.resetShellDispatcher();
    this.invalidateProbeCache();
    try {
      this.setPausedState(false);
      this.shellPromptApplied = false;
      this.ensureHostDirs();
      await this.ensureSystemStarted();
      await this.restartGuestUnlocked();
      this.appliedCpus = this.cpus;
      this.appliedMemory = this.memory;
      return await this.waitForGuestReadyUnlocked();
    } catch (err) {
      this.invalidateStatusCache();
      this.resetShellDispatcher();
      this.invalidateProbeCache();
      throw err;
    }
  }

  async reset(): Promise<VmStatus> {
    return this.runSerializedLifecycle(() => this.resetUnlocked());
  }

  protected async resetUnlocked(): Promise<VmStatus> {
    if (this.localMode) {
      throw new Error('Container reset is disabled in cloud local mode');
    }
    this.invalidateVerifiedEgressPolicy();
    this.invalidateStatusCache();
    this.resetShellDispatcher();
    this.invalidateProbeCache();
    try {
      this.setPausedState(false);
      this.setActiveImageOverride(null);
      await this.stopAndRemoveGuestUnlocked();
      return await this.ensureRunningUnlocked();
    } catch (err) {
      this.invalidateStatusCache();
      this.resetShellDispatcher();
      this.invalidateProbeCache();
      throw err;
    }
  }

  protected getPausedMarkerPath(): string {
    return join(this.baseDataDir, VM_PAUSED_MARKER_FILENAME);
  }

  protected getActiveImageOverridePath(): string {
    return join(this.baseDataDir, ACTIVE_IMAGE_OVERRIDE_FILENAME);
  }

  protected getEffectiveImage(): string {
    return this.activeImageOverride ?? this.image;
  }

  protected normalizeImageRef(ref: string): string {
    return ref.trim().replace(/^localhost\//i, '').toLowerCase();
  }

  protected isActiveImageRef(imageRef: string): boolean {
    if (!this.activeImageOverride) return false;
    return this.normalizeImageRef(this.activeImageOverride) === this.normalizeImageRef(imageRef);
  }

  protected readActiveImageOverride(): string | null {
    if (this.localMode) return null;
    try {
      const markerPath = this.getActiveImageOverridePath();
      if (!existsSync(markerPath)) return null;
      const raw = readFileSync(markerPath, 'utf8').trim();
      if (!raw) return null;
      const parsed = JSON.parse(raw) as { version?: unknown; image?: unknown };
      if (parsed.version !== 1 || typeof parsed.image !== 'string') return null;
      const image = parsed.image.trim();
      return image ? image : null;
    } catch {
      return null;
    }
  }

  protected setActiveImageOverride(imageRef: string | null): void {
    const normalized = typeof imageRef === 'string' ? imageRef.trim() : '';
    this.activeImageOverride = normalized || null;
    if (this.localMode) return;
    const markerPath = this.getActiveImageOverridePath();
    try {
      if (this.activeImageOverride) {
        mkdirSync(this.baseDataDir, { recursive: true });
        writeFileSync(
          markerPath,
          `${JSON.stringify({
            version: 1,
            vmName: this.vmName,
            image: this.activeImageOverride,
            updatedAt: new Date().toISOString(),
          })}\n`,
          { encoding: 'utf8', mode: 0o600 },
        );
        if (process.platform !== 'win32') {
          try {
            chmodSync(markerPath, 0o600);
          } catch {
            // Non-fatal on filesystems that disallow chmod
          }
        }
      } else {
        rmSync(markerPath, { force: true });
      }
    } catch {
      // Non-fatal in ephemeral or read-only test dirs
    }
  }

  protected readPausedMarker(): boolean {
    if (this.localMode) return false;
    try {
      return existsSync(this.getPausedMarkerPath());
    } catch {
      return false;
    }
  }

  isPaused(): boolean {
    return this.paused && !this.localMode;
  }

  protected setPausedState(paused: boolean): void {
    this.paused = paused;
    if (this.localMode) return;
    const markerPath = this.getPausedMarkerPath();
    try {
      if (paused) {
        mkdirSync(this.baseDataDir, { recursive: true });
        writeFileSync(
          markerPath,
          `${JSON.stringify({ pausedAt: new Date().toISOString(), vmName: this.vmName })}\n`,
          { encoding: 'utf8', mode: 0o600 },
        );
      } else {
        rmSync(markerPath, { force: true });
      }
    } catch {
      // Non-fatal in ephemeral or read-only test dirs
    }
  }

  getSnapshotsRootDir(): string {
    return resolve(join(this.baseDataDir, 'snapshots'));
  }

  protected resolveSnapshotDir(rawId: string): { id: string; dir: string } {
    const id = assertSafeSnapshotId(rawId);
    const root = this.getSnapshotsRootDir();
    const dir = resolve(join(root, id));
    const rel = relative(root, dir);
    if (!rel || rel.startsWith('..') || rel.includes('/') || rel.includes('\\')) {
      throw new VmLifecycleError('Snapshot path escapes snapshot storage directory', 'INVALID_SNAPSHOT_ID', 400);
    }
    return { id, dir };
  }

  protected readSnapshotManifest(snapshotDir: string): VmSnapshotInfo | null {
    const manifestPath = join(snapshotDir, 'manifest.json');
    if (!existsSync(manifestPath)) return null;
    try {
      const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as Partial<VmSnapshotInfo>;
      if (
        !parsed ||
        typeof parsed.id !== 'string' ||
        typeof parsed.name !== 'string' ||
        typeof parsed.runtime !== 'string' ||
        typeof parsed.createdAt !== 'string' ||
        typeof parsed.artifactType !== 'string' ||
        typeof parsed.artifactRef !== 'string'
      ) {
        return null;
      }
      assertSafeSnapshotId(parsed.id);
      return {
        id: parsed.id,
        name: parsed.name,
        runtime: parsed.runtime as VmRuntimeKind,
        vmName: typeof parsed.vmName === 'string' ? parsed.vmName : this.vmName,
        createdAt: parsed.createdAt,
        sizeBytes: typeof parsed.sizeBytes === 'number' && Number.isFinite(parsed.sizeBytes) ? parsed.sizeBytes : 0,
        includesWorkspace: Boolean(parsed.includesWorkspace),
        artifactType: parsed.artifactType as VmSnapshotArtifactType,
        artifactRef: parsed.artifactRef,
        ...(typeof parsed.stateDir === 'string' ? { stateDir: parsed.stateDir } : {}),
        ...(typeof parsed.workspaceDir === 'string' ? { workspaceDir: parsed.workspaceDir } : {}),
      };
    } catch {
      return null;
    }
  }

  async pause(): Promise<VmStatus> {
    return this.runSerializedLifecycle(() => this.pauseUnlocked());
  }

  protected async pauseUnlocked(): Promise<VmStatus> {
    if (this.localMode) {
      throw new VmLifecycleError(
        'VM pause is disabled in cloud local mode',
        'LOCAL_MODE_UNSUPPORTED',
        400,
      );
    }
    this.invalidateVerifiedEgressPolicy();
    this.invalidateStatusCache();
    this.resetShellDispatcher();
    this.invalidateProbeCache({ keepEngine: true });
    try {
      await this.ensureSystemStarted();
      await this.pauseGuestUnlocked();
      this.setPausedState(true);
      this.setCachedVmRunning(false);
      const pausedStatus: VmStatus = {
        runtime: this.runtime,
        vmName: this.vmName,
        image: this.image,
        guestArch: this.guestArch,
        vmRunning: false,
        waylandReady: false,
        lifecycleState: 'paused',
        firewallActive: false,
        blockedCidrs: [],
        workspaceDir: this.workspaceDir,
        linkedFolders: this.linkedFolders,
        apps: DEFAULT_APPS,
      };
      return this.recordCachedStatus(pausedStatus);
    } catch (err) {
      this.invalidateStatusCache();
      this.resetShellDispatcher();
      this.invalidateProbeCache({ keepEngine: true });
      throw err;
    }
  }

  async resume(): Promise<VmStatus> {
    return this.runSerializedLifecycle(() => this.resumeUnlocked());
  }

  protected async resumeUnlocked(): Promise<VmStatus> {
    if (this.localMode) {
      throw new VmLifecycleError(
        'VM resume is disabled in cloud local mode',
        'LOCAL_MODE_UNSUPPORTED',
        400,
      );
    }
    this.invalidateVerifiedEgressPolicy();
    this.invalidateStatusCache();
    this.resetShellDispatcher();
    this.invalidateProbeCache({ keepEngine: true });
    try {
      this.shellPromptApplied = false;
      this.ensureHostDirs();
      await this.ensureSystemStarted();
      await this.resumeGuestUnlocked();
      this.setPausedState(false);
      return await this.waitForGuestReadyUnlocked();
    } catch (err) {
      this.invalidateStatusCache();
      this.resetShellDispatcher();
      this.invalidateProbeCache({ keepEngine: true });
      throw err;
    }
  }

  async listSnapshots(): Promise<VmSnapshotInfo[]> {
    const root = this.getSnapshotsRootDir();
    if (!existsSync(root)) return [];
    let entries: string[];
    try {
      entries = readdirSync(root);
    } catch {
      return [];
    }
    const items: VmSnapshotInfo[] = [];
    for (const entry of entries) {
      if (!SAFE_SNAPSHOT_ID_RE.test(entry)) continue;
      const snapDir = join(root, entry);
      const manifest = this.readSnapshotManifest(snapDir);
      if (manifest) {
        items.push(manifest);
      }
    }
    items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return items;
  }

  async getSnapshotLimits(): Promise<VmSnapshotLimits> {
    const snapshots = await this.listSnapshots();
    const totalBytes = snapshots.reduce((sum, item) => sum + Math.max(0, item.sizeBytes), 0);
    return {
      count: snapshots.length,
      maxCount: this.maxSnapshots,
      totalBytes,
      maxTotalBytes: this.maxSnapshotTotalBytes,
      localMode: this.localMode,
    };
  }

  async createSnapshot(options: CreateVmSnapshotOptions): Promise<VmSnapshotInfo> {
    return this.runSerializedLifecycle(() => this.createSnapshotUnlocked(options));
  }

  protected async createSnapshotUnlocked(
    options: CreateVmSnapshotOptions,
  ): Promise<VmSnapshotInfo> {
    if (this.localMode) {
      throw new VmLifecycleError(
        'Checkpoints are disabled in cloud local mode',
        'LOCAL_MODE_UNSUPPORTED',
        400,
      );
    }
    const limits = await this.getSnapshotLimits();
    if (limits.count >= limits.maxCount) {
      throw new VmLifecycleError(
        `Checkpoint limit reached (${limits.count}/${limits.maxCount}). Delete an older checkpoint before creating a new one.`,
        'SNAPSHOT_LIMIT_REACHED',
        400,
      );
    }
    if (limits.totalBytes >= limits.maxTotalBytes) {
      throw new VmLifecycleError(
        'Checkpoint storage budget reached. Delete older checkpoints before creating a new one.',
        'SNAPSHOT_STORAGE_LIMIT_REACHED',
        400,
      );
    }

    const name = sanitizeSnapshotName(options.name ?? '');
    const includeWorkspace = Boolean(options.includeWorkspace);
    const id = buildSnapshotId(name);
    const { dir: snapshotDir } = this.resolveSnapshotDir(id);
    const snapshotsRoot = this.getSnapshotsRootDir();

    this.ensureHostDirs();
    await this.ensureSystemStarted();
    try {
      await this.pruneOrphanSnapshotImagesUnlocked();
    } catch {
      // Best-effort orphan image sweep
    }
    mkdirSync(snapshotDir, { recursive: true });

    let createdRuntimeSnap: {
      artifactType: VmSnapshotArtifactType;
      artifactRef: string;
      runtimeBytes: number;
    } | null = null;
    try {
      const runtimeSnap = await this.createRuntimeSnapshotUnlocked(id, snapshotDir);
      createdRuntimeSnap = runtimeSnap;
      const remainingHostBudgetBytes = Math.max(
        0,
        limits.maxTotalBytes - limits.totalBytes - Math.max(0, runtimeSnap.runtimeBytes),
      );
      const usedBytesRef = { total: 0 };

      // Snapshot userStateDir
      const stateRelDir = 'user-state';
      await copyDirectoryTreeSafe(this.userStateDir, join(snapshotDir, stateRelDir), {
        skipPaths: [snapshotsRoot],
        maxBytes: remainingHostBudgetBytes,
        usedBytesRef,
      });

      // Optionally snapshot workspaceDir
      let workspaceRelDir: string | undefined;
      if (includeWorkspace) {
        workspaceRelDir = 'workspace';
        await copyDirectoryTreeSafe(this.workspaceDir, join(snapshotDir, workspaceRelDir), {
          skipPaths: [snapshotsRoot],
          maxBytes: remainingHostBudgetBytes,
          usedBytesRef,
        });
      }

      const sizeBytes = usedBytesRef.total + Math.max(0, runtimeSnap.runtimeBytes);

      const manifest: VmSnapshotInfo = {
        id,
        name,
        runtime: this.runtime,
        vmName: this.vmName,
        createdAt: new Date().toISOString(),
        sizeBytes,
        includesWorkspace: includeWorkspace,
        artifactType: runtimeSnap.artifactType,
        artifactRef: runtimeSnap.artifactRef,
        stateDir: stateRelDir,
        ...(workspaceRelDir ? { workspaceDir: workspaceRelDir } : {}),
      };

      const tmpManifest = join(snapshotDir, 'manifest.json.tmp');
      const finalManifest = join(snapshotDir, 'manifest.json');
      writeFileSync(tmpManifest, `${JSON.stringify(manifest, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
      renameSync(tmpManifest, finalManifest);
      return manifest;
    } catch (err) {
      if (createdRuntimeSnap) {
        const partialManifest: VmSnapshotInfo = {
          id,
          name,
          runtime: this.runtime,
          vmName: this.vmName,
          createdAt: new Date().toISOString(),
          sizeBytes: Math.max(0, createdRuntimeSnap.runtimeBytes),
          includesWorkspace: includeWorkspace,
          artifactType: createdRuntimeSnap.artifactType,
          artifactRef: createdRuntimeSnap.artifactRef,
        };
        try {
          await this.deleteRuntimeSnapshotUnlocked(partialManifest, snapshotDir);
        } catch {
          // Best-effort cleanup of created runtime artifact; never mask primary error
        }
      }
      try {
        await fsp.rm(snapshotDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors
      }
      throw err;
    }
  }

  async pruneOrphanSnapshotImages(): Promise<string[]> {
    return this.runSerializedLifecycle(() => this.pruneOrphanSnapshotImagesUnlocked());
  }

  protected stageDirectoryRestore(
    snapshotSourceDir: string,
    targetDir: string,
  ): Promise<StagedDirectoryRestore> {
    return restoreDirectoryTreeStaged(snapshotSourceDir, targetDir);
  }

  async restoreSnapshot(snapshotId: string): Promise<VmStatus> {
    return this.runSerializedLifecycle(() => this.restoreSnapshotUnlocked(snapshotId));
  }

  protected async restoreSnapshotUnlocked(snapshotId: string): Promise<VmStatus> {
    if (this.localMode) {
      throw new VmLifecycleError(
        'Checkpoint restore is disabled in cloud local mode',
        'LOCAL_MODE_UNSUPPORTED',
        400,
      );
    }
    const { dir: snapshotDir } = this.resolveSnapshotDir(snapshotId);
    const manifest = this.readSnapshotManifest(snapshotDir);
    if (!manifest) {
      throw new VmLifecycleError(`Checkpoint "${snapshotId}" not found`, 'SNAPSHOT_NOT_FOUND', 404);
    }
    if (manifest.runtime !== this.runtime) {
      throw new VmLifecycleError(
        `Checkpoint "${manifest.name}" was created for ${manifest.runtime} and cannot be restored on ${this.runtime}`,
        'SNAPSHOT_RUNTIME_MISMATCH',
        400,
      );
    }

    this.invalidateVerifiedEgressPolicy();
    this.invalidateStatusCache();
    this.resetShellDispatcher();
    this.invalidateProbeCache({ keepEngine: true });
    await this.ensureSystemStarted();

    const prevPaused = this.paused;
    const rollbacks: StagedDirectoryRestore[] = [];
    let runtimeTx: RuntimeSnapshotRestoreTransaction | null = null;
    try {
      // Stage host state and optional workspace directories concurrently with rollback backups first
      const stageTasks: Array<Promise<StagedDirectoryRestore>> = [];
      if (manifest.stateDir) {
        const srcState = join(snapshotDir, manifest.stateDir);
        if (existsSync(srcState)) {
          stageTasks.push(this.stageDirectoryRestore(srcState, this.userStateDir));
        }
      }
      if (manifest.includesWorkspace && manifest.workspaceDir) {
        const srcWorkspace = join(snapshotDir, manifest.workspaceDir);
        if (existsSync(srcWorkspace)) {
          stageTasks.push(this.stageDirectoryRestore(srcWorkspace, this.workspaceDir));
        }
      }
      if (stageTasks.length > 0) {
        const settled = await Promise.allSettled(stageTasks);
        let firstError: unknown = null;
        for (const result of settled) {
          if (result.status === 'fulfilled') {
            rollbacks.push(result.value);
          } else if (firstError === null) {
            firstError = result.reason;
          }
        }
        if (firstError !== null) {
          throw firstError;
        }
      }

      this.ensureHostDirs();
      runtimeTx = await this.restoreRuntimeSnapshotUnlocked(manifest, snapshotDir);

      this.setPausedState(false);
      this.shellPromptApplied = false;
      this.appliedCpus = this.cpus;
      this.appliedMemory = this.memory;
      const status = await this.waitForGuestReadyUnlocked();
      if (!status.vmRunning || !status.waylandReady) {
        throw new VmLifecycleError(
          `Restored checkpoint "${manifest.name}" failed to reach Wayland readiness`,
          'SNAPSHOT_RESTORE_UNHEALTHY',
          500,
        );
      }

      // Persist committed transactional state synchronously, then defer slow cleanup off the return path.
      try {
        runtimeTx.commitSync?.();
      } catch {
        // Best-effort synchronous runtime commit persistence
      }
      const committedRuntimeTx = runtimeTx;
      const committedRollbacks = [...rollbacks];
      this.scheduleBackgroundCleanup(async () => {
        try {
          await committedRuntimeTx.commit();
        } catch {
          // Best-effort runtime commit cleanup
        }
        await Promise.allSettled(
          committedRollbacks.map(async (tx) => {
            try {
              await tx.commit();
            } catch {
              // Best-effort directory backup cleanup
            }
          }),
        );
      });
      return status;
    } catch (err) {
      if (runtimeTx) {
        try {
          await runtimeTx.rollback();
        } catch {
          // Best-effort runtime rollback; never mask primary error
        }
      }
      for (const tx of [...rollbacks].reverse()) {
        try {
          await tx.rollback();
        } catch {
          // Best-effort directory rollback; never mask primary error
        }
      }
      this.setPausedState(prevPaused);
      this.invalidateStatusCache();
      this.resetShellDispatcher();
      this.invalidateProbeCache({ keepEngine: true });
      throw err;
    }
  }

  async deleteSnapshot(snapshotId: string): Promise<{ deleted: boolean; id: string }> {
    return this.runSerializedLifecycle(() => this.deleteSnapshotUnlocked(snapshotId));
  }

  protected async deleteSnapshotUnlocked(
    snapshotId: string,
  ): Promise<{ deleted: boolean; id: string }> {
    if (this.localMode) {
      throw new VmLifecycleError(
        'Checkpoint deletion is disabled in cloud local mode',
        'LOCAL_MODE_UNSUPPORTED',
        400,
      );
    }
    const { id, dir: snapshotDir } = this.resolveSnapshotDir(snapshotId);
    const manifest = this.readSnapshotManifest(snapshotDir);
    if (!manifest) {
      throw new VmLifecycleError(`Checkpoint "${id}" not found`, 'SNAPSHOT_NOT_FOUND', 404);
    }
    try {
      await this.deleteRuntimeSnapshotUnlocked(manifest, snapshotDir);
    } finally {
      await fsp.rm(snapshotDir, { recursive: true, force: true });
    }
    return { deleted: true, id };
  }
}

export function extractContainerCliErrorText(err: unknown): string {
  if (!err || typeof err !== 'object') {
    return String(err ?? '');
  }
  const record = err as { message?: unknown; stderr?: unknown; stdout?: unknown };
  const parts: string[] = [];
  if (typeof record.message === 'string' && record.message.trim()) {
    parts.push(record.message.trim());
  }
  if (typeof record.stderr === 'string' && record.stderr.trim()) {
    parts.push(record.stderr.trim());
  } else if (Buffer.isBuffer(record.stderr) && record.stderr.length > 0) {
    parts.push(record.stderr.toString('utf8').trim());
  }
  if (typeof record.stdout === 'string' && record.stdout.trim()) {
    parts.push(record.stdout.trim());
  } else if (Buffer.isBuffer(record.stdout) && record.stdout.length > 0) {
    parts.push(record.stdout.toString('utf8').trim());
  }
  return parts.join('\n') || String(err);
}

export function isContainerNotFoundError(err: unknown): boolean {
  if (err && typeof err === 'object' && (err as { code?: unknown }).code === 'ENOENT') {
    return false;
  }
  const text = extractContainerCliErrorText(err);
  if (/\b(?:command not found|executable file not found|no such file or directory)\b/i.test(text)) {
    return false;
  }
  return /\b(?:no such container|not\s*found|does not exist|no container with name or id|cannot find|could(?:n't| not) find)\b/i.test(
    text,
  );
}

export interface OciContainerState {
  exists: boolean;
  running: boolean;
  paused: boolean;
  mappedPorts: { displayPort: number; launcherPort: number; audioPort?: number } | null;
}

export interface OciContainerProbeResult {
  state: OciContainerState;
  cacheable: boolean;
  engineActive?: boolean;
}

const CONTAINER_CONFIG_FINGERPRINT_FILENAME = '.container-config-fingerprint.json';
const ACTIVE_CONTAINER_SLOT_FILENAME = '.active-container-slot.json';
/**
 * Shared intermediate base class for OCI container CLI drivers
 * (`AppleContainerVmDriver` and `DockerVmDriver`).
 */
export abstract class BaseOciContainerVmDriver extends BaseHttpGuestVmDriver {
  protected abstract readonly stopCommandArgs: readonly string[];
  protected abstract readonly removeCommandArgs: readonly string[];
  private containerStateCache: { value: OciContainerState; expiresAt: number } | null = null;
  private pendingContainerState: Promise<OciContainerState> | null = null;
  private activeContainerName: string | null = null;
  private activeContainerNameLoaded = false;

  protected abstract getContainerCliBin(): string;
  protected abstract execContainerCli(args: string[], timeoutMs?: number): Promise<string>;
  protected abstract inspectContainerStateUncached(): Promise<OciContainerProbeResult>;
  protected abstract getContainerEnvArgs(): string[];
  protected abstract getEffectiveLinkedFolders(): Array<{
    mountName: string;
    hostPath: string;
    readOnly: boolean;
  }>;
  protected abstract listManagedSnapshotImagesUnlocked(): Promise<string[]>;
  protected abstract removeSnapshotImageUnlocked(imageRef: string): Promise<void>;
  abstract buildContainerRunArgs(imageOverride?: string): string[];

  protected getActiveContainerSlotPath(): string {
    return join(this.baseDataDir, ACTIVE_CONTAINER_SLOT_FILENAME);
  }

  protected isValidContainerSlotName(name: string): boolean {
    if (!name || !/^[a-zA-Z0-9._-]+$/.test(name)) return false;
    return name === this.vmName || name.startsWith(`${this.vmName}-slot-`);
  }

  protected readPersistedActiveContainerName(): string | null {
    if (this.localMode) return null;
    try {
      const slotPath = this.getActiveContainerSlotPath();
      if (!existsSync(slotPath)) return null;
      const raw = JSON.parse(readFileSync(slotPath, 'utf8')) as {
        version?: unknown;
        vmName?: unknown;
        containerName?: unknown;
      };
      if (raw.version !== 1 || typeof raw.containerName !== 'string') return null;
      if (typeof raw.vmName === 'string' && raw.vmName !== this.vmName) return null;
      const trimmed = raw.containerName.trim();
      return this.isValidContainerSlotName(trimmed) ? trimmed : null;
    } catch {
      return null;
    }
  }

  getActiveContainerName(): string {
    if (this.localMode) return this.vmName;
    if (!this.activeContainerNameLoaded) {
      this.activeContainerNameLoaded = true;
      this.activeContainerName = this.readPersistedActiveContainerName();
    }
    return this.activeContainerName ?? this.vmName;
  }

  protected setActiveContainerName(
    containerName: string | null,
    opts?: { persist?: boolean },
  ): void {
    const trimmed = typeof containerName === 'string' ? containerName.trim() : '';
    const next =
      trimmed && this.isValidContainerSlotName(trimmed) && trimmed !== this.vmName ? trimmed : null;
    this.activeContainerNameLoaded = true;
    this.activeContainerName = next;
    if (this.localMode || opts?.persist === false) return;
    const slotPath = this.getActiveContainerSlotPath();
    try {
      if (next) {
        mkdirSync(this.baseDataDir, { recursive: true });
        writeFileSync(
          slotPath,
          `${JSON.stringify({
            version: 1,
            runtime: this.runtime,
            vmName: this.vmName,
            containerName: next,
            updatedAt: new Date().toISOString(),
          })}\n`,
          { encoding: 'utf8', mode: 0o600 },
        );
        if (process.platform !== 'win32') {
          try {
            chmodSync(slotPath, 0o600);
          } catch {
            // Non-fatal
          }
        }
      } else {
        rmSync(slotPath, { force: true });
      }
    } catch {
      // Non-fatal in read-only or ephemeral test contexts
    }
  }

  protected async pruneOrphanContainerSlotsUnlocked(): Promise<string[]> {
    return [];
  }

  protected async pruneObservedOrphanContainerSlotsUnlocked(): Promise<string[]> {
    return [];
  }

  protected override async pruneStartupOrphansUnlocked(): Promise<void> {
    await super.pruneStartupOrphansUnlocked();
    try {
      await this.pruneObservedOrphanContainerSlotsUnlocked();
    } catch {
      // Best-effort startup cleanup of stopped orphan container slots
    }
  }

  protected override async pruneOrphanSnapshotImagesUnlocked(): Promise<string[]> {
    if (this.localMode) return [];
    try {
      await this.pruneOrphanContainerSlotsUnlocked();
    } catch {
      // Best-effort cleanup of orphaned container slots
    }
    try {
      await this.pruneOrphanRestoreDirsUnlocked();
    } catch {
      // Best-effort cleanup of stale restore backup/stage directories
    }
    let candidates: string[];
    try {
      candidates = await this.listManagedSnapshotImagesUnlocked();
    } catch {
      return [];
    }
    if (candidates.length === 0) return [];

    const keepNormalized = new Set<string>();
    if (this.activeImageOverride) {
      keepNormalized.add(this.normalizeImageRef(this.activeImageOverride));
    }
    const snapshots = await this.listSnapshots();
    for (const manifest of snapshots) {
      if (manifest.artifactType !== 'oci-image') continue;
      if (manifest.artifactRef.startsWith('hi0-snapshot:')) {
        keepNormalized.add(this.normalizeImageRef(manifest.artifactRef));
      }
      keepNormalized.add(`hi0-snapshot:${manifest.id.toLowerCase()}`);
    }

    const removed: string[] = [];
    for (const ref of candidates) {
      const normalized = this.normalizeImageRef(ref);
      if (!normalized.startsWith('hi0-snapshot:') && !normalized.startsWith('hi0-rollback:')) {
        continue;
      }
      if (keepNormalized.has(normalized)) {
        continue;
      }
      try {
        await this.removeSnapshotImageUnlocked(ref);
        removed.push(ref);
      } catch {
        // Best-effort cleanup of orphaned OCI snapshot/rollback images
      }
    }
    return removed;
  }

  override invalidateProbeCache(opts?: { keepEngine?: boolean }): void {
    super.invalidateProbeCache(opts);
    this.containerStateCache = null;
    this.pendingContainerState = null;
  }

  protected invalidateContainerStateCache(): void {
    this.invalidateProbeCache({ keepEngine: true });
  }

  async inspectContainerState(opts?: { bypassCache?: boolean }): Promise<OciContainerState> {
    if (this.localMode) {
      const running = await this.probeGuestLive();
      return {
        exists: running,
        running,
        paused: false,
        mappedPorts: {
          displayPort: this.displayPort,
          launcherPort: this.launcherPort,
          audioPort: this.audioPort,
        },
      };
    }
    if (
      !opts?.bypassCache &&
      this.containerStateCache &&
      this.isProbeCacheFresh(this.containerStateCache.expiresAt)
    ) {
      return this.containerStateCache.value;
    }
    if (!opts?.bypassCache && this.pendingContainerState) {
      return this.pendingContainerState;
    }
    const probeGen = this.probeCacheGeneration;
    const engineGen = this.engineProbeCacheGeneration;
    const job = this.inspectContainerStateUncached()
      .then((probe) => {
        if (probe.engineActive && this.engineProbeCacheGeneration === engineGen) {
          this.markEngineReady();
        }
        if (
          probe.cacheable &&
          this.probeCacheTtlMs > 0 &&
          this.probeCacheGeneration === probeGen
        ) {
          this.containerStateCache = {
            value: probe.state,
            expiresAt: Date.now() + this.probeCacheTtlMs,
          };
          this.setCachedVmRunning(probe.state.running);
        }
        return probe.state;
      })
      .finally(() => {
        if (this.pendingContainerState === job) {
          this.pendingContainerState = null;
        }
      });
    this.pendingContainerState = job;
    return job;
  }

  async isVmRunning(): Promise<boolean> {
    const state = await this.inspectContainerState();
    return state.running;
  }

  protected override async probeVmLifecycleState(): Promise<{ running: boolean; paused: boolean }> {
    if (this.isVmRunning !== BaseOciContainerVmDriver.prototype.isVmRunning) {
      const running = await this.isVmRunning();
      return { running, paused: false };
    }
    const state = await this.inspectContainerState();
    return { running: state.running, paused: state.paused };
  }

  protected async unpauseIfPausedUnlocked(): Promise<void> {
    // Overridden by drivers that support native cgroup freezer pause (e.g. DockerVmDriver).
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
    const state = await this.inspectContainerState();
    return state.running ? state.mappedPorts : null;
  }

  protected getContainerConfigFingerprintPath(): string {
    return join(this.baseDataDir, CONTAINER_CONFIG_FINGERPRINT_FILENAME);
  }

  computeContainerConfigFingerprint(): string {
    const payload = {
      version: 1,
      runtime: this.runtime,
      vmName: this.vmName,
      image: this.getEffectiveImage(),
      cpus: this.cpus,
      memory: this.memory,
      shmSize: this.shmSize,
      displayPort: this.displayPort,
      launcherPort: this.launcherPort,
      audioPort: this.audioPort,
      workspaceDir: this.workspaceDir,
      appsDir: this.appsDir,
      userStateDir: this.userStateDir,
      launcherSecretDir: this.getLauncherSecretDirPath(),
      linkedFolders: this.getEffectiveLinkedFolders().map((f) => ({
        mountName: f.mountName,
        hostPath: f.hostPath,
        readOnly: Boolean(f.readOnly),
      })),
      env: this.getContainerEnvArgs(),
    };
    return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  }

  protected readPersistedContainerConfigFingerprint(): string | null {
    try {
      const fpPath = this.getContainerConfigFingerprintPath();
      if (!existsSync(fpPath)) return null;
      const raw = JSON.parse(readFileSync(fpPath, 'utf8')) as {
        version?: number;
        fingerprint?: unknown;
      };
      if (raw.version !== 1 || typeof raw.fingerprint !== 'string') return null;
      return /^[a-f0-9]{64}$/i.test(raw.fingerprint) ? raw.fingerprint : null;
    } catch {
      return null;
    }
  }

  protected writePersistedContainerConfigFingerprint(fingerprint: string): void {
    try {
      mkdirSync(this.baseDataDir, { recursive: true });
      const fpPath = this.getContainerConfigFingerprintPath();
      writeFileSync(
        fpPath,
        `${JSON.stringify({
          version: 1,
          runtime: this.runtime,
          vmName: this.vmName,
          fingerprint,
          updatedAt: new Date().toISOString(),
        })}\n`,
        { encoding: 'utf8', mode: 0o600 },
      );
      if (process.platform !== 'win32') {
        try {
          chmodSync(fpPath, 0o600);
        } catch {
          // Non-fatal
        }
      }
    } catch {
      // Non-fatal in read-only or ephemeral test contexts
    }
  }

  protected clearPersistedContainerConfigFingerprint(): void {
    try {
      rmSync(this.getContainerConfigFingerprintPath(), { force: true });
    } catch {
      // Ignore cleanup errors
    }
  }

  protected buildSharedContainerEnvArgs(options: {
    fallbackUid?: number;
    fallbackGid?: number;
    defaultChromiumLodpi: string;
  }): string[] {
    const args: string[] = [];
    const hostUid =
      typeof process.getuid === 'function' ? process.getuid() : options.fallbackUid;
    const hostGid =
      typeof process.getgid === 'function' ? process.getgid() : options.fallbackGid;
    if (hostUid !== undefined) {
      args.push('-e', `HI0_HOST_UID=${hostUid}`);
    }
    if (hostGid !== undefined) {
      args.push('-e', `HI0_HOST_GID=${hostGid}`);
    }
    const lodpi =
      (process.env.HI0_CHROMIUM_LODPI || options.defaultChromiumLodpi).trim() ||
      options.defaultChromiumLodpi;
    args.push('-e', `HI0_CHROMIUM_LODPI=${lodpi}`);
    if (this.egressPolicy) {
      args.push(
        '-e',
        `HI0_EGRESS_MODE=${this.egressPolicy.mode}`,
        '-e',
        `HI0_EGRESS_ALLOWED_DOMAINS=${this.egressPolicy.allowedDomains.join(',')}`,
      );
    }
    for (const entry of this.buildEgressProxyEnvEntries()) {
      args.push('-e', entry);
    }
    return args;
  }

  async checkContainerCli(): Promise<boolean> {
    if (this.localMode) return true;
    try {
      await this.execContainerCli(['--version'], 8_000);
      return true;
    } catch {
      return false;
    }
  }

  async hasImage(imageRef = this.image): Promise<boolean> {
    if (this.localMode) return true;
    try {
      const out = await this.execContainerCli(['image', 'inspect', imageRef], 10_000);
      const parsed = JSON.parse(out) as unknown[];
      return Array.isArray(parsed) && parsed.length > 0;
    } catch {
      return false;
    }
  }

  protected async removeContainerUnlocked(): Promise<void> {
    const containerName = this.getActiveContainerName();
    try {
      await this.execContainerCli([...this.removeCommandArgs, containerName], 15_000);
    } catch (err) {
      if (isContainerNotFoundError(err)) {
        return;
      }
      const detail = extractContainerCliErrorText(err);
      throw new Error(
        `Failed to remove ${this.runtime} container "${containerName}" (${this.getContainerCliBin()} ${this.removeCommandArgs.join(' ')}): ${detail}`,
        { cause: err },
      );
    }
  }

  protected hasMatchingMappedPorts(
    mappedPorts: { displayPort: number; launcherPort: number; audioPort?: number } | null,
  ): boolean {
    return (
      mappedPorts !== null &&
      mappedPorts.displayPort === this.displayPort &&
      mappedPorts.launcherPort === this.launcherPort &&
      mappedPorts.audioPort === this.audioPort
    );
  }

  protected async verifyRunningCoreMountMarkersUnlocked(): Promise<boolean> {
    const existingMounts = await this.fetchGuestMountIds();
    if (existingMounts === null) {
      return false;
    }
    const mountChecks: Array<['apps' | 'workspace', string, string]> = [
      ['apps', join(this.appsDir, '.hi0-mount-id'), '/opt/hi0-apps/.hi0-mount-id'],
      [
        'workspace',
        join(this.workspaceDir, '.hi0', '.hi0-mount-id'),
        '/workspace/.hi0/.hi0-mount-id',
      ],
    ];
    for (const [mountKey, hostMountIdPath, guestMountIdPath] of mountChecks) {
      if (!existsSync(hostMountIdPath)) continue;
      try {
        const expectedId = readFileSync(hostMountIdPath, 'utf8').trim();
        if (!expectedId) continue;
        // Fast path: verify mount ID directly from `/health?view=mounts` JSON without spawning `container exec cat`!
        const healthId = existingMounts.mountIds?.[mountKey];
        if (healthId !== undefined) {
          if (healthId !== expectedId) {
            return false;
          }
          continue;
        }
        const guestId = (
          await this.execContainerCli(
            ['exec', this.getActiveContainerName(), 'cat', guestMountIdPath],
            8_000,
          )
        ).trim();
        if (guestId !== expectedId) {
          return false;
        }
      } catch {
        return false;
      }
    }
    return true;
  }

  protected async evaluateContainerReuseUnlocked(
    containerState: OciContainerState,
    options: { checkCoreMounts?: boolean } = {},
  ): Promise<{
    eligible: boolean;
    currentFingerprint: string;
    persistedFingerprint: string | null;
  }> {
    await this.refreshEgressProxyEndpoint();
    const currentFingerprint = this.computeContainerConfigFingerprint();
    const persistedFingerprint = this.readPersistedContainerConfigFingerprint();

    if (
      !containerState.exists ||
      this.hasPendingQuotaChange() ||
      persistedFingerprint === null ||
      persistedFingerprint !== currentFingerprint
    ) {
      return { eligible: false, currentFingerprint, persistedFingerprint };
    }

    if (
      (containerState.running || containerState.paused) &&
      !this.hasMatchingMappedPorts(containerState.mappedPorts)
    ) {
      return { eligible: false, currentFingerprint, persistedFingerprint };
    }

    if (options.checkCoreMounts && containerState.running) {
      const mountsValid = await this.verifyRunningCoreMountMarkersUnlocked();
      if (!mountsValid) {
        return { eligible: false, currentFingerprint, persistedFingerprint };
      }
    }

    return { eligible: true, currentFingerprint, persistedFingerprint };
  }

  protected async createContainerUnlocked(): Promise<void> {
    this.rotateLauncherToken();
    this.writeLauncherSecretFile();
    const createdFingerprint = this.computeContainerConfigFingerprint();
    try {
      await this.execContainerCli(this.buildContainerRunArgs(), 60_000);
      this.writePersistedContainerConfigFingerprint(createdFingerprint);
      this.invalidateContainerStateCache();
    } catch (err) {
      this.cleanupLauncherSecretFile();
      this.clearPersistedContainerConfigFingerprint();
      this.invalidateProbeCache();
      throw err;
    }
  }

  protected async recreateContainerUnlocked(): Promise<void> {
    this.clearPersistedContainerConfigFingerprint();
    try {
      await this.removeContainerUnlocked();
    } catch (err) {
      this.clearPersistedContainerConfigFingerprint();
      throw err;
    }
    await this.createContainerUnlocked();
  }

  protected async ensureGuestStartedUnlocked(): Promise<{ recreated: boolean }> {
    const containerState = await this.inspectContainerState({ bypassCache: true });
    const reuse = await this.evaluateContainerReuseUnlocked(containerState, {
      checkCoreMounts: containerState.running,
    });

    if (containerState.running) {
      if (reuse.eligible) {
        return { recreated: false };
      }
      this.invalidateVerifiedEgressPolicy();
      try {
        await this.execContainerCli(
          [...this.stopCommandArgs, this.getActiveContainerName()],
          15_000,
        );
      } catch {
        // Proceed to forced remove even if stop fails on a wedged or already-stopped container
      }
      this.invalidateContainerStateCache();
      await this.recreateContainerUnlocked();
      return { recreated: true };
    }

    this.invalidateVerifiedEgressPolicy();
    if (reuse.eligible) {
      const containerName = this.getActiveContainerName();
      if (containerState.paused) {
        try {
          await this.execContainerCli(['unpause', containerName], 15_000);
          this.appliedCpus = this.cpus;
          this.appliedMemory = this.memory;
          this.invalidateContainerStateCache();
          return { recreated: false };
        } catch (err) {
          console.warn(
            `[hi0-vm] ${this.getContainerCliBin()} unpause failed for ${containerName}, falling back to cold restart: ${extractContainerCliErrorText(err)}`,
          );
          this.clearPersistedContainerConfigFingerprint();
          this.invalidateContainerStateCache();
        }
      } else {
        this.rotateLauncherToken();
        this.writeLauncherSecretFile();
        try {
          await this.execContainerCli(['start', containerName], 60_000);
          this.appliedCpus = this.cpus;
          this.appliedMemory = this.memory;
          this.invalidateContainerStateCache();
          return { recreated: false };
        } catch {
          this.cleanupLauncherSecretFile();
          this.clearPersistedContainerConfigFingerprint();
          this.invalidateContainerStateCache();
        }
      }
    }

    await this.recreateContainerUnlocked();
    return { recreated: true };
  }

  protected override async upgradeAndRestartLegacyGuestRuntime(): Promise<boolean> {
    if (this.localMode) return false;
    const containerName = this.getActiveContainerName();
    console.log(
      `[hi0-vm] patching legacy v1.1.0 entrypoint in ${containerName} for /run/hi0-launcher-secrets/token support`,
    );
    const patchScript = [
      'set -eu',
      'EP="/usr/local/bin/hi0-entrypoint.sh"',
      '[ -f "$EP" ] || exit 1',
      'if ! grep -q "/run/hi0-launcher-secrets/token" "$EP"; then',
      '  TMP="/usr/local/bin/.hi0-entrypoint.patched"',
      '  {',
      '    echo "#!/bin/sh"',
      '    echo "if [ -z \\"\\${HI0_LAUNCHER_TOKEN:-}\\" ] && [ -r /run/hi0-launcher-secrets/token ]; then"',
      '    echo "  IFS= read -r HI0_LAUNCHER_TOKEN < /run/hi0-launcher-secrets/token || true"',
      '    echo "  export HI0_LAUNCHER_TOKEN"',
      '    echo "fi"',
      '    tail -n +2 "$EP"',
      '  } > "$TMP"',
      '  chmod 0755 "$TMP"',
      '  mv "$TMP" "$EP"',
      'fi',
    ].join('\n');

    const epRes = await this.execGuestRootCommand(['/bin/sh', '-s'], {
      timeoutMs: 10_000,
      stdin: patchScript,
      maxBufferBytes: 64 * 1024,
    });
    if (!epRes.ok) return false;

    // Restart in-place (preserving the patched rootfs overlay) with fresh secret file staged
    this.invalidateVerifiedEgressPolicy();
    this.clearCachedStatus();
    try {
      await this.execContainerCli([...this.stopCommandArgs, containerName], 20_000);
    } catch {
      // Ignore if already stopped
    }
    this.invalidateContainerStateCache();
    this.writeLauncherSecretFile();
    await this.execContainerCli(['start', containerName], 60_000);
    this.invalidateContainerStateCache();
    return true;
  }

  protected async pauseGuestUnlocked(): Promise<void> {
    this.clearCachedStatus();
    this.resetShellDispatcher();
    this.cleanupLauncherSecretFile();
    this.invalidateContainerStateCache();
    try {
      await this.execContainerCli(
        [...this.stopCommandArgs, this.getActiveContainerName()],
        20_000,
      );
      if (this.readPersistedContainerConfigFingerprint() === null) {
        await this.refreshEgressProxyEndpoint();
        this.writePersistedContainerConfigFingerprint(this.computeContainerConfigFingerprint());
      }
    } catch (err) {
      if (!isContainerNotFoundError(err)) {
        throw err;
      }
    }
    this.invalidateContainerStateCache();
  }

  protected async resumeGuestUnlocked(): Promise<void> {
    this.clearCachedStatus();
    await this.ensureGuestStartedUnlocked();
    this.appliedCpus = this.cpus;
    this.appliedMemory = this.memory;
  }

  protected async restartGuestUnlocked(): Promise<void> {
    this.clearCachedStatus();
    const containerState = await this.inspectContainerState({ bypassCache: true });
    const reuse = await this.evaluateContainerReuseUnlocked(containerState, {
      checkCoreMounts: false,
    });
    if (!reuse.eligible) {
      await this.stopAndRemoveGuestUnlocked();
      await this.createContainerUnlocked();
      return;
    }
    if (containerState.paused) {
      await this.unpauseIfPausedUnlocked();
    }
    const containerName = this.getActiveContainerName();
    try {
      await this.execContainerCli([...this.stopCommandArgs, containerName], 20_000);
    } catch {
      // Ignore if already stopped
    }
    this.invalidateContainerStateCache();
    this.rotateLauncherToken();
    this.writeLauncherSecretFile();
    try {
      await this.execContainerCli(['start', containerName], 60_000);
      this.invalidateContainerStateCache();
    } catch {
      this.cleanupLauncherSecretFile();
      this.clearPersistedContainerConfigFingerprint();
      this.invalidateContainerStateCache();
      // Existing container missing or cannot be started in-place; recreate cleanly while preserving mounts
      await this.recreateContainerUnlocked();
    }
  }

  protected async stopAndRemoveGuestUnlocked(): Promise<void> {
    this.invalidateVerifiedEgressPolicy();
    this.invalidateStatusCache();
    this.resetShellDispatcher();
    this.cleanupLauncherSecretFile();
    this.clearPersistedContainerConfigFingerprint();
    this.invalidateContainerStateCache();
    try {
      await this.execContainerCli(
        [...this.stopCommandArgs, this.getActiveContainerName()],
        20_000,
      );
    } catch {
      // Proceed to forced remove even if stop fails on a wedged or already-stopped container
    }
    await this.removeContainerUnlocked();
    await this.flushBackgroundCleanups();
    this.setActiveContainerName(this.vmName);
  }

  protected async removeStoppedGuestUnlocked(): Promise<void> {
    this.invalidateStatusCache();
    this.resetShellDispatcher();
    this.clearPersistedContainerConfigFingerprint();
    this.invalidateContainerStateCache();
    if (this.localMode) {
      return;
    }
    const probe = await this.inspectContainerStateUncached();
    if (!probe.engineActive) {
      return;
    }
    await this.removeContainerUnlocked();
    await this.flushBackgroundCleanups();
    this.setActiveContainerName(this.vmName);
  }

  protected override canUsePersistentShellDispatcher(): boolean {
    return this.buildShellExecSpec === BaseOciContainerVmDriver.prototype.buildShellExecSpec;
  }

  protected buildShellExecSpec(
    command: string,
    resolvedCwd: string,
    execToken?: string,
  ): GuestExecSpec {
    const shellArgv = execToken
      ? buildGuestTrackedShellArgv(command, execToken)
      : ['/bin/bash', '-lc', command];
    return {
      command: this.getContainerCliBin(),
      args: [
        'exec',
        '-u',
        'root',
        '-w',
        resolvedCwd,
        this.getActiveContainerName(),
        ...buildGuestCapLockedUserExecArgs(shellArgv),
      ],
      env: this.env(),
    };
  }

  protected override buildShellKillExecSpec(execToken: string): GuestExecSpec {
    return {
      command: this.getContainerCliBin(),
      args: [
        'exec',
        '-u',
        'root',
        this.getActiveContainerName(),
        ...buildGuestCapLockedUserExecArgs(buildGuestShellKillArgv(execToken)),
      ],
      env: this.env(),
    };
  }

  protected buildGuestPythonExecSpec(pyScript: string, arg: string): GuestExecSpec {
    return {
      command: this.getContainerCliBin(),
      args: [
        'exec',
        '-u',
        'root',
        this.getActiveContainerName(),
        ...buildGuestCapLockedUserExecArgs(['python3', '-c', pyScript, arg]),
      ],
      env: this.env(),
    };
  }

  buildGuestPythonSpawnSpec(
    pythonArgs: readonly string[],
    options?: GuestPythonSpawnOptions,
  ): GuestExecSpec {
    const args = ['exec'];
    if (options?.interactive !== false) {
      args.push('-i');
    }
    const targetUser = options?.user ?? 'root';
    const defaultCwd = targetUser === 'root' ? '/' : '/workspace';
    args.push('-u', 'root', '-w', options?.cwd || defaultCwd, this.getActiveContainerName());
    if (targetUser === 'root') {
      args.push('python3', '-I', ...pythonArgs);
    } else {
      args.push(...buildGuestCapLockedUserExecArgs(['python3', ...pythonArgs]));
    }
    return {
      command: this.getContainerCliBin(),
      args,
      env: this.env(),
    };
  }

  buildGuestRootSpawnSpec(
    argv: readonly string[],
    options?: GuestRootSpawnOptions,
  ): GuestExecSpec {
    const args = ['exec'];
    if (options?.interactive) {
      args.push('-i');
    }
    args.push('-u', 'root', '-w', options?.cwd || '/', this.getActiveContainerName(), ...argv);
    return {
      command: this.getContainerCliBin(),
      args,
      env: this.env(),
    };
  }
}

export type AppleContainerExecFn = (
  args: string[],
  timeoutMs?: number,
  signal?: AbortSignal,
) => Promise<string>;
export type AppleContainerSpawnFn = (args: string[], env: NodeJS.ProcessEnv) => ChildProcess;

export interface AppleContainerVmDriverOptions extends VmDriverOptions {
  /** Optional runner override for unit testing. */
  execContainer?: AppleContainerExecFn;
  /** Optional spawn override for unit testing streaming image loads. */
  spawnContainer?: AppleContainerSpawnFn;
}

export class AppleContainerVmDriver extends BaseOciContainerVmDriver {
  readonly runtime = 'apple-container' as const;
  readonly supportsGzipArchive = true as const;
  readonly supportsZstdArchive = true as const;
  protected readonly stopCommandArgs = ['stop', '-t', '5'] as const;
  protected readonly removeCommandArgs = ['delete', '--force'] as const;
  private readonly execContainerFn: AppleContainerExecFn;
  private readonly spawnContainerFn: AppleContainerSpawnFn;
  private lastObservedStoppedOrphanSlots: string[] = [];

  constructor(options: AppleContainerVmDriverOptions = {}) {
    super({
      ...options,
      guestArch: options.guestArch ?? 'arm64',
    });
    this.execContainerFn =
      options.execContainer ??
      (async (args, timeoutMs = 60_000, signal) => {
        const { stdout } = await execHostCommand('container', args, {
          env: this.env(),
          timeout: timeoutMs,
          maxBuffer: 4 * 1024 * 1024,
          signal,
        });
        return stdout;
      });
    this.spawnContainerFn =
      options.spawnContainer ??
      ((args, env) =>
        spawn(this.getContainerCliBin(), args, {
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
        }));
  }

  protected getContainerCliBin(): string {
    return 'container';
  }

  protected execContainerCli(
    args: string[],
    timeoutMs = 60_000,
    signal?: AbortSignal,
  ): Promise<string> {
    return this.execContainerFn(args, timeoutMs, signal);
  }

  protected getContainerEnvArgs(): string[] {
    return this.buildSharedContainerEnvArgs({
      fallbackUid: 501,
      fallbackGid: 20,
      defaultChromiumLodpi: '1',
    });
  }

  protected getEffectiveLinkedFolders(): Array<{
    mountName: string;
    hostPath: string;
    readOnly: boolean;
  }> {
    const result: Array<{ mountName: string; hostPath: string; readOnly: boolean }> = [];
    for (const folder of this.linkedFolders) {
      if (!folder.hostPath || !folder.mountName) continue;
      // Reject characters that could inject options into Apple Container `--mount` CSV syntax
      if (
        /[,;\r\n\0]/.test(folder.hostPath) ||
        folder.mountName === '.' ||
        folder.mountName === '..' ||
        !/^[a-zA-Z0-9._-]+$/.test(folder.mountName)
      ) {
        continue;
      }
      try {
        if (!statSync(folder.hostPath).isDirectory()) {
          continue;
        }
      } catch {
        continue;
      }
      result.push({
        mountName: folder.mountName,
        hostPath: folder.hostPath,
        readOnly: Boolean(folder.readOnly),
      });
    }
    return result;
  }

  private buildContainerCreationArgs(
    subcommand: readonly string[],
    imageOverride?: string,
    containerNameOverride?: string,
  ): string[] {
    const launcherSecretDir = this.launcherToken ? this.getLauncherSecretDirPath() : null;
    const coreMountPaths: Array<[string, string]> = [
      ['workspaceDir', this.workspaceDir],
      ['appsDir', this.appsDir],
      ['userStateDir', this.userStateDir],
    ];
    if (launcherSecretDir) {
      coreMountPaths.push(['launcherSecretDir', launcherSecretDir]);
    }
    for (const [label, hostPath] of coreMountPaths) {
      if (/[,;\r\n\0]/.test(hostPath)) {
        throw new Error(
          `Invalid Apple Container mount path for ${label}: contains unsupported delimiter or control characters`,
        );
      }
    }

    const args = [
      ...subcommand,
      '--name',
      containerNameOverride ?? this.getActiveContainerName(),
      '--cap-add',
      'CAP_NET_ADMIN',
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
      '-p',
      `127.0.0.1:${this.audioPort}:48082`,
      ...this.getContainerEnvArgs(),
      '--mount',
      `type=virtiofs,source=${this.workspaceDir},target=/workspace`,
      '--mount',
      `type=virtiofs,source=${this.appsDir},target=/opt/hi0-apps`,
      '--mount',
      `type=virtiofs,source=${this.userStateDir},target=/var/lib/hi0-state`,
      ...(launcherSecretDir
        ? [
            '--mount',
            `type=virtiofs,source=${launcherSecretDir},target=/run/hi0-launcher-secrets,readonly`,
          ]
        : []),
    ];
    for (const folder of this.getEffectiveLinkedFolders()) {
      args.push(
        '--mount',
        `type=virtiofs,source=${folder.hostPath},target=/projects/${folder.mountName}${folder.readOnly ? ',readonly' : ''}`,
      );
    }
    args.push(imageOverride ?? this.getEffectiveImage());
    return args;
  }

  buildContainerRunArgs(imageOverride?: string, containerNameOverride?: string): string[] {
    return this.buildContainerCreationArgs(['run', '-d'], imageOverride, containerNameOverride);
  }

  buildContainerCreateArgs(imageOverride?: string, containerNameOverride?: string): string[] {
    return this.buildContainerCreationArgs(['create'], imageOverride, containerNameOverride);
  }

  private getSnapshotImageRef(snapshotId: string): string {
    return `hi0-snapshot:${snapshotId.toLowerCase()}`;
  }

  private parseInspectedImageSizeBytes(raw: string): number {
    const trimmed = raw.trim();
    if (!trimmed) return 0;
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number.parseInt(trimmed, 10);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
    }
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const entry = (Array.isArray(parsed) ? parsed[0] : parsed) as Record<string, unknown> | undefined;
      if (!entry || typeof entry !== 'object') return 0;
      const directSize =
        typeof entry.size === 'number'
          ? entry.size
          : typeof entry.Size === 'number'
            ? entry.Size
            : undefined;
      if (directSize !== undefined && Number.isFinite(directSize) && directSize > 0) {
        return directSize;
      }
      const indexObj = entry.index as Record<string, unknown> | undefined;
      if (indexObj && typeof indexObj.size === 'number' && Number.isFinite(indexObj.size) && indexObj.size > 0) {
        return indexObj.size;
      }
      if (Array.isArray(entry.variants)) {
        let variantTotal = 0;
        for (const variant of entry.variants) {
          if (variant && typeof variant === 'object') {
            const v = variant as Record<string, unknown>;
            const vSize = typeof v.size === 'number' ? v.size : typeof v.Size === 'number' ? v.Size : 0;
            if (Number.isFinite(vSize) && vSize > 0) {
              variantTotal += vSize;
            }
          }
        }
        if (variantTotal > 0) return variantTotal;
      }
    } catch {
      return 0;
    }
    return 0;
  }

  protected async createRuntimeSnapshotUnlocked(
    snapshotId: string,
    _snapshotDir: string,
  ): Promise<{ artifactType: VmSnapshotArtifactType; artifactRef: string; runtimeBytes: number }> {
    const imageRef = this.getSnapshotImageRef(snapshotId);
    await this.execContainerCli(['commit', this.getActiveContainerName(), imageRef], 180_000);
    let runtimeBytes = 0;
    try {
      const inspectOut = await this.execContainerCli(['image', 'inspect', imageRef], 10_000);
      runtimeBytes = this.parseInspectedImageSizeBytes(inspectOut);
    } catch {
      runtimeBytes = 0;
    }
    return {
      artifactType: 'oci-image',
      artifactRef: imageRef,
      runtimeBytes,
    };
  }

  protected async restoreRuntimeSnapshotUnlocked(
    manifest: VmSnapshotInfo,
    snapshotDir: string,
  ): Promise<RuntimeSnapshotRestoreTransaction> {
    const isLocalImageRef =
      manifest.artifactType === 'oci-image' && manifest.artifactRef.startsWith('hi0-snapshot:');
    const imageRef = isLocalImageRef
      ? manifest.artifactRef
      : this.getSnapshotImageRef(manifest.id);

    const imagePresent = await this.hasImage(imageRef);
    if (!imagePresent) {
      const archivePath = isLocalImageRef
        ? join(snapshotDir, 'image.oci.tar')
        : join(snapshotDir, manifest.artifactRef);
      if (existsSync(archivePath)) {
        // Legacy fallback: load the OCI snapshot archive before modifying the active container so a failed load leaves the current VM intact.
        await this.loadImageArchive(archivePath);
      } else if (isLocalImageRef) {
        throw new VmLifecycleError(
          `Checkpoint image "${imageRef}" not found`,
          'SNAPSHOT_IMAGE_MISSING',
          404,
        );
      } else {
        throw new VmLifecycleError(
          `Checkpoint archive missing for "${manifest.name}"`,
          'SNAPSHOT_ARCHIVE_MISSING',
          404,
        );
      }
    }

    const currentState = await this.inspectContainerState({ bypassCache: true });
    const wasRunning = currentState.running;
    const hadPrevContainer = currentState.exists;
    const prevSlotName = this.getActiveContainerName();
    const prevOverride = this.activeImageOverride;
    const prevFingerprint = this.readPersistedContainerConfigFingerprint();
    const token = `${Date.now()}-${randomBytes(4).toString('hex')}`;
    const nextSlotName = `${this.vmName}-slot-${token}`;

    let finalized = false;
    const performRollback = async (): Promise<void> => {
      if (finalized) return;
      finalized = true;
      this.setActiveImageOverride(prevOverride);
      this.cleanupLauncherSecretFile();
      this.invalidateContainerStateCache();
      try {
        await this.execContainerCli([...this.removeCommandArgs, nextSlotName], 15_000);
      } catch {
        // Best-effort removal of failed new slot container
      }
      this.setActiveContainerName(prevSlotName, { persist: true });
      if (prevFingerprint) {
        this.writePersistedContainerConfigFingerprint(prevFingerprint);
      } else {
        this.clearPersistedContainerConfigFingerprint();
      }
      this.invalidateContainerStateCache();
      if (hadPrevContainer && wasRunning) {
        this.rotateLauncherToken();
        this.writeLauncherSecretFile();
        try {
          await this.execContainerCli(['start', prevSlotName], 60_000);
          this.invalidateContainerStateCache();
        } catch {
          this.cleanupLauncherSecretFile();
          this.invalidateProbeCache();
        }
      }
    };

    let createdFingerprint = '';
    try {
      // Stop (without committing or deleting) the previous container slot so the new slot can bind ports cleanly.
      if (hadPrevContainer && wasRunning) {
        try {
          await this.execContainerCli([...this.stopCommandArgs, prevSlotName], 20_000);
        } catch {
          // Proceed even if previous slot was already stopped
        }
      }
      this.invalidateContainerStateCache();
      this.rotateLauncherToken();
      this.writeLauncherSecretFile();
      await this.refreshEgressProxyEndpoint();
      this.activeImageOverride = imageRef;
      createdFingerprint = this.computeContainerConfigFingerprint();
      this.setActiveContainerName(nextSlotName, { persist: false });
      await this.execContainerCli(this.buildContainerRunArgs(imageRef, nextSlotName), 60_000);
      this.invalidateContainerStateCache();
    } catch (err) {
      await performRollback();
      throw err;
    }

    return {
      commitSync: () => {
        if (finalized) return;
        this.setActiveContainerName(nextSlotName, { persist: true });
        this.setActiveImageOverride(imageRef);
        this.writePersistedContainerConfigFingerprint(createdFingerprint);
      },
      commit: async () => {
        if (finalized) return;
        finalized = true;
        // Ensure committed state is persisted even if commit() is called directly without commitSync().
        this.setActiveContainerName(nextSlotName, { persist: true });
        this.setActiveImageOverride(imageRef);
        this.writePersistedContainerConfigFingerprint(createdFingerprint);
        if (
          hadPrevContainer &&
          prevSlotName !== nextSlotName &&
          prevSlotName !== this.getActiveContainerName()
        ) {
          try {
            await this.execContainerCli([...this.removeCommandArgs, prevSlotName], 15_000);
          } catch {
            // Best-effort removal of retired container slot
          }
        }
      },
      rollback: async () => {
        await performRollback();
      },
    };
  }

  private collectStoppedOrphanSlots(
    entries: Array<{
      id?: string;
      status?: string | { state?: string };
      configuration?: { id?: string };
    }>,
    activeName: string,
    activeExists: boolean,
  ): string[] {
    const slotPrefix = `${this.vmName}-slot-`;
    const orphans: string[] = [];
    for (const item of entries) {
      const id = item.id ?? item.configuration?.id;
      if (!id || id === activeName) continue;
      const stateStr = typeof item.status === 'string' ? item.status : item.status?.state;
      if (stateStr === 'running') continue;
      if (id.startsWith(slotPrefix) || (activeExists && id === this.vmName)) {
        orphans.push(id);
      }
    }
    return orphans;
  }

  protected override async pruneObservedOrphanContainerSlotsUnlocked(): Promise<string[]> {
    if (this.localMode || this.lastObservedStoppedOrphanSlots.length === 0) return [];
    const activeName = this.getActiveContainerName();
    const candidates = this.lastObservedStoppedOrphanSlots.filter((id) => id !== activeName);
    this.lastObservedStoppedOrphanSlots = [];
    const removed: string[] = [];
    for (const id of candidates) {
      try {
        await this.execContainerCli([...this.removeCommandArgs, id], 15_000);
        removed.push(id);
      } catch {
        // Best-effort cleanup of stopped orphan container slot
      }
    }
    return removed;
  }

  protected override async pruneOrphanContainerSlotsUnlocked(): Promise<string[]> {
    if (this.localMode) return [];
    let parsed: Array<{
      id?: string;
      status?: string | { state?: string };
      configuration?: { id?: string };
    }>;
    try {
      const out = await this.execContainerCli(['list', '-a', '--format', 'json'], 10_000);
      const raw = JSON.parse(out) as unknown;
      if (!Array.isArray(raw)) return [];
      parsed = raw as typeof parsed;
    } catch {
      return [];
    }
    const activeName = this.getActiveContainerName();
    const activeExists = parsed.some((item) => (item.id ?? item.configuration?.id) === activeName);
    const orphans = this.collectStoppedOrphanSlots(parsed, activeName, activeExists);
    this.lastObservedStoppedOrphanSlots = [];
    const removed: string[] = [];
    for (const id of orphans) {
      try {
        await this.execContainerCli([...this.removeCommandArgs, id], 15_000);
        removed.push(id);
      } catch {
        // Best-effort cleanup of stopped orphan container slot
      }
    }
    return removed;
  }

  protected async listManagedSnapshotImagesUnlocked(): Promise<string[]> {
    const out = await this.execContainerCli(['image', 'ls'], 10_000);
    const refs = new Set<string>();
    for (const line of out.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || /^NAME\s+/i.test(trimmed)) continue;
      const cols = trimmed.split(/\s+/);
      const name = cols[0] ?? '';
      const tag = cols[1] ?? '';
      const ref = name.includes(':')
        ? name
        : tag && tag !== '<none>'
          ? `${name}:${tag}`
          : name;
      const lower = ref.toLowerCase();
      if (lower.startsWith('hi0-snapshot:') || lower.startsWith('hi0-rollback:')) {
        refs.add(ref);
      }
    }
    return Array.from(refs);
  }

  protected async removeSnapshotImageUnlocked(imageRef: string): Promise<void> {
    if (this.isActiveImageRef(imageRef)) {
      return;
    }
    await this.execContainerCli(['image', 'rm', '--force', imageRef], 30_000);
  }

  protected async deleteRuntimeSnapshotUnlocked(
    manifest: VmSnapshotInfo,
    snapshotDir: string,
  ): Promise<void> {
    const isLocalImageRef =
      manifest.artifactType === 'oci-image' && manifest.artifactRef.startsWith('hi0-snapshot:');
    const imageRef = isLocalImageRef
      ? manifest.artifactRef
      : this.getSnapshotImageRef(manifest.id);
    if (!isLocalImageRef) {
      const archivePath = join(snapshotDir, manifest.artifactRef);
      try {
        await fsp.rm(archivePath, { force: true });
      } catch {
        // Ignore cleanup errors
      }
    }
    if (!this.isActiveImageRef(imageRef)) {
      try {
        await this.execContainerCli(['image', 'rm', '--force', imageRef], 30_000);
      } catch {
        // Ignore if committed image tag was already pruned
      }
    }
  }

  protected async ensureSystemStartedUncached(signal?: AbortSignal): Promise<void> {
    if (this.localMode) return;
    signal?.throwIfAborted();
    try {
      await this.execContainerCli(['system', 'status'], 10_000, signal);
      return;
    } catch (err) {
      if (signal?.aborted) throw err;
      // System service is not running yet
    }
    let kernelPreinstalled = false;
    try {
      await ensureAppleContainerKernelFromMirror({
        signal,
        runContainer: (args, timeoutMs, runSignal) =>
          this.execContainerCli(args, timeoutMs, runSignal ?? signal),
      });
      kernelPreinstalled = true;
    } catch (err) {
      if (signal?.aborted) throw err;
      // Fall back to Apple container's built-in upstream kernel download below
    }
    signal?.throwIfAborted();
    const startFlag = kernelPreinstalled ? '--disable-kernel-install' : '--enable-kernel-install';
    await this.execContainerCli(['system', 'start', startFlag], 180_000, signal);
  }

  async loadImageArchive(tarPath: string, signal?: AbortSignal): Promise<void> {
    if (this.localMode) return;
    if (signal?.aborted) {
      throw createAbortError(signal.reason);
    }
    const compression = detectArchiveCompression(tarPath);
    if (compression === 'none') {
      await this.execContainerCli(['image', 'load', '-i', tarPath], 300_000, signal);
      return;
    }

    // Stream decompressed OCI tar bytes directly into `container image load` stdin
    // so compressed `.tar.gz` and `.tar.zst` archives never write a second uncompressed `.tar` file to disk.
    await streamCompressedArchiveToChildStdin({
      archivePath: tarPath,
      compression,
      spawnChild: () => this.spawnContainerFn(['image', 'load'], this.env()),
      operationLabel: 'container image load',
      timeoutMs: 300_000,
      signal,
    });
  }

  protected async inspectContainerStateUncached(): Promise<OciContainerProbeResult> {
    try {
      const out = await this.execContainerCli(['list', '-a', '--format', 'json'], 10_000);
      const parsed = JSON.parse(out) as Array<{
        id?: string;
        status?: string | { state?: string };
        configuration?: {
          id?: string;
          publishedPorts?: Array<{ hostPort?: number; containerPort?: number }>;
        };
      }>;
      if (!Array.isArray(parsed)) {
        return {
          state: { exists: false, running: false, paused: false, mappedPorts: null },
          cacheable: false,
        };
      }
      let activeName = this.getActiveContainerName();
      let entry = parsed.find((item) => (item.id ?? item.configuration?.id) === activeName);
      if (!entry && activeName !== this.vmName) {
        const fallbackEntry = parsed.find(
          (item) => (item.id ?? item.configuration?.id) === this.vmName,
        );
        if (fallbackEntry) {
          entry = fallbackEntry;
          activeName = this.vmName;
          this.setActiveContainerName(this.vmName, { persist: true });
        }
      }
      this.lastObservedStoppedOrphanSlots = this.collectStoppedOrphanSlots(
        parsed,
        activeName,
        Boolean(entry),
      );
      if (!entry) {
        return {
          state: { exists: false, running: false, paused: false, mappedPorts: null },
          cacheable: true,
          engineActive: true,
        };
      }
      const stateStr = typeof entry.status === 'string' ? entry.status : entry.status?.state;
      const running = stateStr === 'running';
      let mappedPorts: { displayPort: number; launcherPort: number; audioPort?: number } | null =
        null;
      if (running) {
        const ports = entry.configuration?.publishedPorts;
        if (Array.isArray(ports)) {
          const displayEntry = ports.find(
            (p) => p.containerPort === 48080 && typeof p.hostPort === 'number' && p.hostPort > 0,
          );
          const launcherEntry = ports.find(
            (p) => p.containerPort === 48081 && typeof p.hostPort === 'number' && p.hostPort > 0,
          );
          const audioEntry = ports.find(
            (p) => p.containerPort === 48082 && typeof p.hostPort === 'number' && p.hostPort > 0,
          );
          if (displayEntry?.hostPort && launcherEntry?.hostPort) {
            mappedPorts = {
              displayPort: displayEntry.hostPort,
              launcherPort: launcherEntry.hostPort,
              ...(audioEntry?.hostPort ? { audioPort: audioEntry.hostPort } : {}),
            };
          }
        }
      }
      return {
        state: { exists: true, running, paused: false, mappedPorts },
        cacheable: true,
        engineActive: true,
      };
    } catch {
      return {
        state: { exists: false, running: false, paused: false, mappedPorts: null },
        cacheable: false,
      };
    }
  }
}
