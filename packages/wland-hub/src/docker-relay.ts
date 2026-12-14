import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import * as net from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, posix, resolve, win32 } from 'node:path';
import type { HarnessRootEntry } from './hostfs-relay.js';
import { isPathEqualOrInside } from './platform.js';
import type { LinkedHostFolder } from './space-config.js';
import type { GuestExecSpec } from './vm-driver.js';

export interface DetectedHostDocker {
  available: boolean;
  provider: 'orbstack' | 'docker-desktop' | 'colima' | 'rancher-desktop' | 'docker' | 'custom' | null;
  socketPath: string | null;
}

export interface DockerRelayStatus {
  enabled: boolean;
  running: boolean;
  hostDocker: DetectedHostDocker;
  guestSocketPath: string;
  rewrittenCreates: number;
  activeConnections: number;
  lastError: string | null;
}

export interface DockerPathMappingContext {
  workspaceDir: string;
  linkedFolders: readonly LinkedHostFolder[];
  harnessRoots?: readonly HarnessRootEntry[];
}

function isAccessibleSocket(p: string): boolean {
  if (!p) return false;
  if (process.platform === 'win32' && p.startsWith('\\\\.\\pipe\\')) {
    return true;
  }
  try {
    return existsSync(p) && statSync(p).isSocket();
  } catch {
    return false;
  }
}

/**
 * Auto-detect the host machine's Docker daemon socket across macOS (OrbStack,
 * Docker Desktop, Colima, Rancher Desktop), Linux, and Windows.
 */
export function detectHostDockerSocket(
  opts?: { homeDir?: string; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; socketCheck?: (p: string) => boolean },
): DetectedHostDocker {
  const home = opts?.homeDir ?? homedir();
  const env = opts?.env ?? process.env;
  const platform = opts?.platform ?? process.platform;
  const check = opts?.socketCheck ?? isAccessibleSocket;

  const envHost = env.DOCKER_HOST?.trim();
  if (envHost && envHost.startsWith('unix://')) {
    const p = envHost.slice('unix://'.length);
    if (check(p)) {
      return { available: true, provider: 'custom', socketPath: p };
    }
  }

  if (platform === 'win32') {
    const pipe = '\\\\.\\pipe\\docker_engine';
    if (check(pipe)) {
      return { available: true, provider: 'docker-desktop', socketPath: pipe };
    }
    return { available: false, provider: null, socketPath: null };
  }

  const candidates: Array<{ provider: DetectedHostDocker['provider']; path: string }> = [
    { provider: 'orbstack', path: posix.join(home, '.orbstack', 'run', 'docker.sock') },
    { provider: 'docker-desktop', path: posix.join(home, '.docker', 'run', 'docker.sock') },
    { provider: 'colima', path: posix.join(home, '.colima', 'default', 'docker.sock') },
    { provider: 'rancher-desktop', path: posix.join(home, '.rd', 'docker.sock') },
    { provider: 'docker', path: '/var/run/docker.sock' },
  ];

  for (const cand of candidates) {
    if (check(cand.path)) {
      return { available: true, provider: cand.provider, socketPath: cand.path };
    }
  }

  return { available: false, provider: null, socketPath: null };
}

/**
 * Translate a container path (`/workspace/...` or `/projects/<mountName>/...`) into
 * the corresponding host filesystem path so `docker run -v` / `docker compose` bind mounts
 * work seamlessly against the host Docker daemon.
 */
function joinHostSubpath(base: string, rel: string): string {
  if (!rel) return base;
  const isWin = /^[a-zA-Z]:[\\/]/.test(base) || base.startsWith('\\\\') || base.includes('\\');
  return isWin ? win32.join(base, ...rel.split('/')) : posix.join(base, ...rel.split('/'));
}

function realpathCanonical(p: string): string {
  return typeof realpathSync.native === 'function' ? realpathSync.native(p) : realpathSync(p);
}

/**
 * Resolve and confine a container relative path inside `baseRoot`.
 * - Rejects any lexical traversal outside `baseRoot`.
 * - When `baseRoot` exists on disk, walks every existing component with `lstatSync` + `realpathSync`,
 *   rejecting any symlink that is dangling or resolves outside `realpathSync(baseRoot)`.
 */
function resolveConfinedHostMountTarget(baseRoot: string, rel: string): string | null {
  const isWinBase = /^[a-zA-Z]:[\\/]/.test(baseRoot) || baseRoot.startsWith('\\\\') || baseRoot.includes('\\');
  const targetPlatform: NodeJS.Platform = isWinBase ? 'win32' : process.platform;
  const joined = joinHostSubpath(baseRoot, rel);
  if (!isPathEqualOrInside(joined, baseRoot, targetPlatform)) {
    return null;
  }
  const matchesHostFs = isWinBase ? process.platform === 'win32' : process.platform !== 'win32';
  if (matchesHostFs && existsSync(baseRoot)) {
    let realRoot: string;
    try {
      realRoot = realpathCanonical(baseRoot);
    } catch {
      return null;
    }
    const parts = rel.split('/').filter(Boolean);
    let cur = realRoot;
    let traversedSymlink = false;
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i]!;
      if (part === '.' || part === '..') return null;
      const nextCandidate = join(cur, part);
      let lst;
      try {
        lst = lstatSync(nextCandidate);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
          // Remaining tail does not exist yet (Docker will mkdir on bind); verify cur is confined inside realRoot
          if (!isPathEqualOrInside(cur, realRoot, targetPlatform)) return null;
          const tail = parts.slice(i).join('/');
          return traversedSymlink ? joinHostSubpath(cur, tail) : joined;
        }
        return null;
      }
      if (lst.isSymbolicLink()) {
        traversedSymlink = true;
        // Reject dangling symlinks (Docker daemon would follow/create as host root) and escaping symlinks
        try {
          const rawLink = readlinkSync(nextCandidate).replace(/^\\\\\?\\/, '');
          const lexicalLink = resolve(dirname(nextCandidate), rawLink);
          if (
            !isPathEqualOrInside(lexicalLink, realRoot, targetPlatform) &&
            !isPathEqualOrInside(lexicalLink, baseRoot, targetPlatform)
          ) {
            return null;
          }
          const realTarget = realpathCanonical(nextCandidate);
          if (!isPathEqualOrInside(realTarget, realRoot, targetPlatform)) return null;
          cur = realTarget;
        } catch {
          return null;
        }
      } else {
        try {
          const realNext = realpathCanonical(nextCandidate);
          if (!isPathEqualOrInside(realNext, realRoot, targetPlatform)) return null;
          cur = realNext;
        } catch {
          return null;
        }
      }
    }
    if (!isPathEqualOrInside(cur, realRoot, targetPlatform)) return null;
    return traversedSymlink ? cur : joined;
  }
  return joined;
}

interface TranslatedDockerMount {
  hostPath: string;
  readOnly: boolean;
}

function translateContainerBindTarget(
  containerPath: string,
  ctx: DockerPathMappingContext,
): TranslatedDockerMount | null {
  const raw = containerPath.trim();
  if (!raw.startsWith('/')) return null;
  const normalized = posix.normalize(raw);

  if (normalized === '/workspace' || normalized.startsWith('/workspace/')) {
    const rel = normalized === '/workspace' ? '' : normalized.slice('/workspace/'.length);
    const hostPath = resolveConfinedHostMountTarget(ctx.workspaceDir, rel);
    return hostPath ? { hostPath, readOnly: false } : null;
  }

  if (normalized.startsWith('/projects/')) {
    const rest = normalized.slice('/projects/'.length);
    const slashIdx = rest.indexOf('/');
    const mountName = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
    const subRel = slashIdx === -1 ? '' : rest.slice(slashIdx + 1);
    const folder = ctx.linkedFolders.find((f) => f.mountName === mountName);
    if (folder?.hostPath) {
      const hostPath = resolveConfinedHostMountTarget(folder.hostPath, subRel);
      return hostPath ? { hostPath, readOnly: Boolean(folder.readOnly) } : null;
    }
  }

  if (normalized.startsWith('/host/') && ctx.harnessRoots?.length) {
    const rest = normalized.slice('/host/'.length);
    const slashIdx = rest.indexOf('/');
    const mountName = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
    const subRel = slashIdx === -1 ? '' : rest.slice(slashIdx + 1);
    const root = ctx.harnessRoots.find((r) => r.mountName === mountName);
    if (root?.hostPath) {
      const hostPath = resolveConfinedHostMountTarget(root.hostPath, subRel);
      return hostPath ? { hostPath, readOnly: Boolean(root.readOnly) } : null;
    }
  }

  return null;
}

export function translateContainerPathToHost(
  containerPath: string,
  ctx: DockerPathMappingContext,
): string | null {
  return translateContainerBindTarget(containerPath, ctx)?.hostPath ?? null;
}

function getCaseInsensitiveProp(
  obj: Record<string, unknown>,
  targetLower: string,
): { key: string; value: unknown } | null {
  for (const [k, v] of Object.entries(obj)) {
    if (k.toLowerCase() === targetLower) return { key: k, value: v };
  }
  return null;
}

function isRawHostPathSource(src: string): boolean {
  const s = src.trim();
  return s.startsWith('/') || s.startsWith('\\\\') || /^[a-zA-Z]:[\\/]/.test(s) || s.startsWith('~');
}

const DISALLOWED_DOCKER_CAPS = new Set([
  'ALL',
  'SYS_ADMIN',
  'NET_ADMIN',
  'BPF',
  'PERFMON',
  'SYS_PTRACE',
  'SYS_MODULE',
  'SYS_RAWIO',
  'SYS_BOOT',
  'SYS_TIME',
  'SYS_CHROOT',
  'SYS_RESOURCE',
  'SYS_NICE',
  'SYS_PACCT',
  'SYS_TTY_CONFIG',
  'DAC_READ_SEARCH',
  'DAC_OVERRIDE',
  'FOWNER',
  'LINUX_IMMUTABLE',
  'MAC_ADMIN',
  'MAC_OVERRIDE',
  'MKNOD',
  'SYSLOG',
  'WAKE_ALARM',
  'AUDIT_CONTROL',
  'AUDIT_READ',
  'AUDIT_WRITE',
  'BLOCK_SUSPEND',
  'IPC_LOCK',
  'IPC_OWNER',
  'LEASE',
  'SETFCAP',
]);

function isDangerousDockerCap(rawCap: string): boolean {
  const normalized = rawCap.trim().toUpperCase().replace(/^CAP_/, '');
  return !normalized || DISALLOWED_DOCKER_CAPS.has(normalized);
}

function enforceReadOnlyBindRest(rest: string): string {
  // rest begins with `:<target>` or `:<target>:<opts>`
  const secondColon = rest.indexOf(':', 1);
  if (secondColon === -1) {
    return `${rest}:ro`;
  }
  const targetPart = rest.slice(0, secondColon);
  const rawOpts = rest
    .slice(secondColon + 1)
    .split(',')
    .map((o) => o.trim())
    .filter((o) => Boolean(o) && o.toLowerCase() !== 'rw');
  if (!rawOpts.some((o) => o.toLowerCase() === 'ro')) {
    rawOpts.unshift('ro');
  }
  return `${targetPart}:${rawOpts.join(',')}`;
}

/**
 * Rewrite `HostConfig.Binds` and `HostConfig.Mounts` (type=bind) in a Docker
 * `POST /containers/create` JSON payload from Hi0 container paths to host paths,
 * and fail-closed on host-escape configurations (unmapped host binds, privileged,
 * host namespaces, dangerous capabilities, devices, unconfined seccomp/apparmor).
 */
export function rewriteDockerCreatePayload(
  rawJson: string,
  ctx: DockerPathMappingContext,
): { rewritten: boolean; body: string; translatedCount: number; blocked?: boolean; blockReason?: string } {
  let parsed: Record<string, unknown>;
  try {
    const loaded = JSON.parse(rawJson);
    if (!loaded || typeof loaded !== 'object' || Array.isArray(loaded)) {
      return { rewritten: false, body: rawJson, translatedCount: 0, blocked: true, blockReason: 'Invalid container create JSON payload' };
    }
    parsed = loaded as Record<string, unknown>;
  } catch {
    return { rewritten: false, body: rawJson, translatedCount: 0, blocked: true, blockReason: 'Malformed container create JSON payload' };
  }

  // Also guard top-level legacy VolumesFrom / CapAdd before HostConfig check
  const topVolFrom = getCaseInsensitiveProp(parsed, 'volumesfrom');
  if (topVolFrom?.value !== undefined && topVolFrom?.value !== null) {
    if (!Array.isArray(topVolFrom.value) || topVolFrom.value.length > 0) {
      return {
        rewritten: false,
        body: rawJson,
        translatedCount: 0,
        blocked: true,
        blockReason: 'VolumesFrom is blocked by Hi0 sandbox policy',
      };
    }
  }

  // Case-insensitive match (Go's encoding/json matches struct fields case-insensitively)
  const hcProp = getCaseInsensitiveProp(parsed, 'hostconfig');
  const hostConfig =
    hcProp?.value && typeof hcProp.value === 'object' && !Array.isArray(hcProp.value)
      ? (hcProp.value as Record<string, unknown>)
      : null;
  if (!hostConfig) {
    return { rewritten: false, body: rawJson, translatedCount: 0 };
  }

  // Security policy: reject host-escape container privileges, VolumesFrom, MaskedPaths/ReadonlyPaths & namespaces
  const privProp = getCaseInsensitiveProp(hostConfig, 'privileged');
  if (privProp?.value === true) {
    return { rewritten: false, body: rawJson, translatedCount: 0, blocked: true, blockReason: 'Privileged containers are blocked by Hi0 sandbox policy' };
  }
  const volFromProp = getCaseInsensitiveProp(hostConfig, 'volumesfrom');
  if (volFromProp?.value !== undefined && volFromProp?.value !== null) {
    if (!Array.isArray(volFromProp.value) || volFromProp.value.length > 0) {
      return {
        rewritten: false,
        body: rawJson,
        translatedCount: 0,
        blocked: true,
        blockReason: 'VolumesFrom is blocked by Hi0 sandbox policy',
      };
    }
  }
  for (const maskKey of ['maskedpaths', 'readonlypaths']) {
    const maskProp = getCaseInsensitiveProp(hostConfig, maskKey);
    if (maskProp?.value !== undefined && maskProp?.value !== null) {
      return {
        rewritten: false,
        body: rawJson,
        translatedCount: 0,
        blocked: true,
        blockReason: `Custom ${maskProp.key} override is blocked by Hi0 sandbox policy`,
      };
    }
  }
  for (const nsKey of ['pidmode', 'networkmode', 'ipcmode', 'utsmode', 'cgroupnsmode', 'usernsmode']) {
    const nsProp = getCaseInsensitiveProp(hostConfig, nsKey);
    if (typeof nsProp?.value === 'string') {
      const lowerVal = nsProp.value.trim().toLowerCase();
      if (lowerVal === 'host' || lowerVal.startsWith('container:')) {
        return {
          rewritten: false,
          body: rawJson,
          translatedCount: 0,
          blocked: true,
          blockReason: `Host/shared namespace (${nsKey}=${nsProp.value}) is blocked by Hi0 sandbox policy`,
        };
      }
    }
  }
  const capAddProp = getCaseInsensitiveProp(hostConfig, 'capadd');
  if (Array.isArray(capAddProp?.value)) {
    for (const cap of capAddProp.value) {
      if (typeof cap !== 'string' || isDangerousDockerCap(cap)) {
        return {
          rewritten: false,
          body: rawJson,
          translatedCount: 0,
          blocked: true,
          blockReason: `Capability ${String(cap)} is blocked by Hi0 sandbox policy`,
        };
      }
    }
  }
  const devicesProp = getCaseInsensitiveProp(hostConfig, 'devices');
  if (Array.isArray(devicesProp?.value) && devicesProp.value.length > 0) {
    return { rewritten: false, body: rawJson, translatedCount: 0, blocked: true, blockReason: 'Host device passthrough is blocked by Hi0 sandbox policy' };
  }
  const secOptProp = getCaseInsensitiveProp(hostConfig, 'securityopt');
  if (Array.isArray(secOptProp?.value)) {
    for (const opt of secOptProp.value) {
      if (typeof opt === 'string' && /(?:seccomp|apparmor|label)[:=]\s*(?:unconfined|disable)/i.test(opt)) {
        return {
          rewritten: false,
          body: rawJson,
          translatedCount: 0,
          blocked: true,
          blockReason: `Unsafe SecurityOpt (${opt}) is blocked by Hi0 sandbox policy`,
        };
      }
    }
  }

  let translatedCount = 0;

  // 1. HostConfig.Binds: ["source:target[:mode]", ...]
  const bindsProp = getCaseInsensitiveProp(hostConfig, 'binds');
  if (bindsProp && Array.isArray(bindsProp.value)) {
    const nextBinds: unknown[] = [];
    for (const entry of bindsProp.value) {
      if (typeof entry !== 'string') {
        nextBinds.push(entry);
        continue;
      }
      const firstColon = entry.indexOf(':');
      if (firstColon <= 0) {
        nextBinds.push(entry);
        continue;
      }
      const src = entry.slice(0, firstColon);
      const rest = entry.slice(firstColon);
      const mapped = translateContainerBindTarget(src, ctx);
      if (mapped) {
        translatedCount += 1;
        const effectiveRest = mapped.readOnly ? enforceReadOnlyBindRest(rest) : rest;
        nextBinds.push(`${mapped.hostPath}${effectiveRest}`);
      } else if (isRawHostPathSource(src)) {
        return {
          rewritten: false,
          body: rawJson,
          translatedCount: 0,
          blocked: true,
          blockReason: `Unmapped host bind mount (${src}) is blocked; only /workspace, /projects/*, and /host/* may be mounted`,
        };
      } else {
        // Named Docker volume (e.g. "named_vol:/data")
        nextBinds.push(entry);
      }
    }
    hostConfig[bindsProp.key] = nextBinds;
  }

  // 2. HostConfig.Mounts: [{ Type: "bind", Source: "/workspace/...", Target: "..." }, ...]
  const mountsProp = getCaseInsensitiveProp(hostConfig, 'mounts');
  if (mountsProp && Array.isArray(mountsProp.value)) {
    const nextMounts: unknown[] = [];
    for (const item of mountsProp.value) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        nextMounts.push(item);
        continue;
      }
      const mount = item as Record<string, unknown>;
      const typeProp = getCaseInsensitiveProp(mount, 'type');
      const srcProp = getCaseInsensitiveProp(mount, 'source');
      const type = typeof typeProp?.value === 'string' ? typeProp.value.toLowerCase() : '';
      const src = typeof srcProp?.value === 'string' ? srcProp.value : '';
      if (type !== 'bind' || !src) {
        nextMounts.push(item);
        continue;
      }
      const mapped = translateContainerBindTarget(src, ctx);
      if (!mapped) {
        return {
          rewritten: false,
          body: rawJson,
          translatedCount: 0,
          blocked: true,
          blockReason: `Unmapped host bind mount (${src}) is blocked; only /workspace, /projects/*, and /host/* may be mounted`,
        };
      }
      translatedCount += 1;
      const rewrittenMount: Record<string, unknown> = { ...mount, [srcProp!.key]: mapped.hostPath };
      if (mapped.readOnly) {
        for (const k of Object.keys(rewrittenMount)) {
          if (k.toLowerCase() === 'readonly') {
            delete rewrittenMount[k];
          }
        }
        rewrittenMount.ReadOnly = true;
      }
      nextMounts.push(rewrittenMount);
    }
    hostConfig[mountsProp.key] = nextMounts;
  }

  if (translatedCount === 0) {
    return { rewritten: false, body: rawJson, translatedCount: 0 };
  }
  return {
    rewritten: true,
    body: JSON.stringify(parsed),
    translatedCount,
  };
}

const DOCKER_CREATE_PATH_RE = /^(?:\/v\d+(?:\.\d+)?)?\/containers\/create$/i;
const DOCKER_ARCHIVE_PATH_RE = /^(?:\/v\d+(?:\.\d+)?)?\/containers\/[^/]+\/archive$/i;
const DOCKER_GRPC_PATH_RE = /^(?:\/v\d+(?:\.\d+)?)?\/grpc(?:\/|$)/i;
const STRICT_CHUNK_SIZE_LINE_RE = /^([0-9a-fA-F]{1,8})(?:;[ !#$%&'*+\-.^_`|~0-9A-Za-z=]*)?$/;

function parseDockerRequestTarget(
  reqLine: string,
): { method: string; collapsedPath: string } | { blockedReason: string } {
  const m = /^([A-Z]+)\s+(\S+)\s+HTTP\/1\.[01]$/i.exec(reqLine.trim());
  if (!m) {
    return { blockedReason: 'Malformed HTTP request line on Docker relay' };
  }
  const method = m[1]!.toUpperCase();
  const rawTarget = m[2]!;
  if (rawTarget === '*') {
    return { method, collapsedPath: '*' };
  }
  let parsedUrl: URL;
  try {
    // Reject malformed percent-encoding before URL normalization
    decodeURIComponent(rawTarget.split('?', 1)[0] ?? '');
    parsedUrl = new URL(rawTarget, 'http://docker');
  } catch {
    return { blockedReason: 'Malformed URL or percent-encoding in Docker API request' };
  }
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(parsedUrl.pathname);
  } catch {
    return { blockedReason: 'Malformed percent-encoding in Docker API pathname' };
  }
  const collapsedPath = decodedPath.replace(/\/+/g, '/').replace(/\/$/, '') || '/';
  if (collapsedPath.split('/').includes('..')) {
    return { blockedReason: 'Path traversal in Docker API pathname is blocked' };
  }
  return { method, collapsedPath };
}

function isDockerCreateRequestLine(reqLine: string): boolean {
  const parsed = parseDockerRequestTarget(reqLine);
  if ('blockedReason' in parsed) return true;
  return parsed.method === 'POST' && DOCKER_CREATE_PATH_RE.test(parsed.collapsedPath);
}

/**
 * Stateful per-connection HTTP/1.1 Keep-Alive transformer:
 * - Correctly tracks request boundaries across Keep-Alive connections (including chunked requests).
 * - Fails CLOSED (blocks request instead of entering passthrough) if a `POST .../containers/create`
 *   request uses chunked encoding, Upgrade, oversized headers/body, or disallowed host mounts/privileges.
 */
export class DockerRequestPathRewriter {
  private readonly getMapping: () => DockerPathMappingContext;
  private readonly onRewrite?: (count: number) => void;
  private readonly onBlocked?: (reason: string) => void;
  private mode:
    | 'inspect_head'
    | 'buffer_create_body'
    | 'skip_body'
    | 'skip_chunked_body'
    | 'passthrough'
    | 'blocked' = 'inspect_head';
  private chunkSubState: 'read_size' | 'read_data' | 'read_data_crlf' | 'read_trailers' = 'read_size';
  private chunkTrailerBytes = 0;
  private buf: Buffer = Buffer.alloc(0);
  private headText = '';
  private expectedBodyBytes = 0;
  private remainingSkipBytes = 0;
  public blockedReason: string | null = null;

  constructor(
    getMapping: () => DockerPathMappingContext,
    onRewrite?: (count: number) => void,
    onBlocked?: (reason: string) => void,
  ) {
    this.getMapping = getMapping;
    this.onRewrite = onRewrite;
    this.onBlocked = onBlocked;
  }

  private block(reason: string): null {
    this.mode = 'blocked';
    this.blockedReason = reason;
    this.buf = Buffer.alloc(0);
    this.onBlocked?.(reason);
    return null;
  }

  push(chunk: Buffer): Buffer | null {
    if (this.mode === 'blocked') {
      return null;
    }
    if (this.mode === 'passthrough') {
      return chunk;
    }

    this.buf = this.buf.length > 0 ? Buffer.concat([this.buf, chunk]) : chunk;
    const emitted: Buffer[] = [];

    while (this.buf.length > 0) {
      if (this.mode === 'skip_body') {
        if (this.buf.length <= this.remainingSkipBytes) {
          emitted.push(this.buf);
          this.remainingSkipBytes -= this.buf.length;
          this.buf = Buffer.alloc(0);
          if (this.remainingSkipBytes === 0) {
            this.mode = 'inspect_head';
          }
          break;
        }
        emitted.push(this.buf.subarray(0, this.remainingSkipBytes));
        this.buf = this.buf.subarray(this.remainingSkipBytes);
        this.remainingSkipBytes = 0;
        this.mode = 'inspect_head';
        continue;
      }

      if (this.mode === 'skip_chunked_body') {
        if (this.chunkSubState === 'read_size') {
          const rnIdx = this.buf.indexOf('\r\n');
          if (rnIdx === -1) {
            if (this.buf.length > 256) {
              return this.block('Malformed Docker chunked transfer size header');
            }
            break;
          }
          const sizeLine = this.buf.subarray(0, rnIdx).toString('latin1');
          const sizeMatch = STRICT_CHUNK_SIZE_LINE_RE.exec(sizeLine);
          if (!sizeMatch) {
            return this.block('Invalid chunk size line in Docker chunked request');
          }
          const chunkSize = Number.parseInt(sizeMatch[1]!, 16);
          if (!Number.isFinite(chunkSize) || chunkSize < 0 || chunkSize > 128 * 1024 * 1024) {
            return this.block('Chunk size out of bounds in Docker chunked request');
          }
          emitted.push(this.buf.subarray(0, rnIdx + 2));
          this.buf = this.buf.subarray(rnIdx + 2);
          if (chunkSize === 0) {
            this.chunkTrailerBytes = 0;
            this.chunkSubState = 'read_trailers';
          } else {
            this.remainingSkipBytes = chunkSize;
            this.chunkSubState = 'read_data';
          }
          continue;
        }

        if (this.chunkSubState === 'read_data') {
          if (this.buf.length <= this.remainingSkipBytes) {
            emitted.push(this.buf);
            this.remainingSkipBytes -= this.buf.length;
            this.buf = Buffer.alloc(0);
            if (this.remainingSkipBytes === 0) {
              this.chunkSubState = 'read_data_crlf';
            }
            break;
          }
          emitted.push(this.buf.subarray(0, this.remainingSkipBytes));
          this.buf = this.buf.subarray(this.remainingSkipBytes);
          this.remainingSkipBytes = 0;
          this.chunkSubState = 'read_data_crlf';
          continue;
        }

        if (this.chunkSubState === 'read_data_crlf') {
          if (this.buf.length < 2) {
            break;
          }
          if (this.buf[0] !== 0x0d || this.buf[1] !== 0x0a) {
            return this.block('Malformed CRLF after chunk payload in Docker chunked request');
          }
          emitted.push(this.buf.subarray(0, 2));
          this.buf = this.buf.subarray(2);
          this.chunkSubState = 'read_size';
          continue;
        }

        if (this.chunkSubState === 'read_trailers') {
          const rnIdx = this.buf.indexOf('\r\n');
          if (rnIdx === -1) {
            if (this.chunkTrailerBytes + this.buf.length > 8192) {
              return this.block('Oversized chunk trailers in Docker chunked request');
            }
            break;
          }
          if (rnIdx === 0) {
            emitted.push(this.buf.subarray(0, 2));
            this.buf = this.buf.subarray(2);
            this.chunkTrailerBytes = 0;
            this.chunkSubState = 'read_size';
            this.mode = 'inspect_head';
            continue;
          }
          this.chunkTrailerBytes += rnIdx + 2;
          if (this.chunkTrailerBytes > 8192) {
            return this.block('Oversized chunk trailers in Docker chunked request');
          }
          emitted.push(this.buf.subarray(0, rnIdx + 2));
          this.buf = this.buf.subarray(rnIdx + 2);
          continue;
        }
      }

      if (this.mode === 'inspect_head') {
        const sepIdx = this.buf.indexOf('\r\n\r\n');
        if (sepIdx === -1) {
          if (this.buf.length > 32 * 1024) {
            return this.block('Docker API request headers exceeded 32 KB safety limit');
          }
          break;
        }

        const headRaw = this.buf.subarray(0, sepIdx + 4);
        const head = this.buf.subarray(0, sepIdx).toString('latin1');
        const reqLine = head.split('\r\n', 1)[0] ?? '';
        const parsedTarget = parseDockerRequestTarget(reqLine);
        if ('blockedReason' in parsedTarget) {
          return this.block(parsedTarget.blockedReason);
        }

        if (
          parsedTarget.method === 'PUT' &&
          DOCKER_ARCHIVE_PATH_RE.test(parsedTarget.collapsedPath)
        ) {
          return this.block('PUT /containers/{id}/archive is blocked by Hi0 sandbox policy');
        }
        if (DOCKER_GRPC_PATH_RE.test(parsedTarget.collapsedPath)) {
          return this.block('Docker /grpc endpoint is blocked by Hi0 sandbox policy');
        }

        const isCreate = isDockerCreateRequestLine(reqLine);
        const hasUpgrade = /^upgrade:/im.test(head);
        const teHeaders = head.match(/^transfer-encoding:[ \t]*([^\r\n]*)/gim) ?? [];
        const clHeaders = head.match(/^content-length:[ \t]*([^\r\n]*)/gim) ?? [];

        if (teHeaders.length > 0 && clHeaders.length > 0) {
          return this.block('Conflicting Content-Length and Transfer-Encoding headers blocked');
        }
        if (clHeaders.length > 1 || teHeaders.length > 1) {
          return this.block('Duplicate framing headers blocked');
        }

        if (hasUpgrade) {
          if (isCreate || teHeaders.length > 0) {
            return this.block('Upgraded /containers/create requests are blocked by Hi0 sandbox policy');
          }
          this.mode = 'passthrough';
          emitted.push(this.buf);
          this.buf = Buffer.alloc(0);
          break;
        }

        if (teHeaders.length > 0) {
          if (isCreate) {
            return this.block('Chunked /containers/create requests are blocked by Hi0 sandbox policy');
          }
          const teVal = teHeaders[0]!.replace(/^transfer-encoding:[ \t]*/i, '').trim();
          if (!/^chunked$/i.test(teVal)) {
            return this.block(`Unsupported Transfer-Encoding (${teVal}) blocked on Docker relay`);
          }
          emitted.push(headRaw);
          this.buf = this.buf.subarray(sepIdx + 4);
          this.mode = 'skip_chunked_body';
          this.chunkSubState = 'read_size';
          this.chunkTrailerBytes = 0;
          continue;
        }

        const clMatch = head.match(/^content-length:[ \t]*(\d+)[ \t]*\r?$/im);
        if (clHeaders.length > 0 && !clMatch) {
          return this.block('Malformed Content-Length header on Docker relay');
        }
        const cl = clMatch ? Number(clMatch[1]) : 0;

        if (isCreate) {
          if (!Number.isFinite(cl) || cl <= 0 || cl > 2 * 1024 * 1024) {
            return this.block('Container create request must provide a valid Content-Length <= 2 MB');
          }
          this.headText = head;
          this.expectedBodyBytes = cl;
          this.buf = this.buf.subarray(sepIdx + 4);
          this.mode = 'buffer_create_body';
          continue;
        }

        // Non-create HTTP/1.1 request: forward head immediately and skip exact body length
        emitted.push(headRaw);
        this.buf = this.buf.subarray(sepIdx + 4);
        if (Number.isFinite(cl) && cl > 0) {
          this.remainingSkipBytes = cl;
          this.mode = 'skip_body';
        }
        continue;
      }

      if (this.mode === 'buffer_create_body') {
        if (this.buf.length < this.expectedBodyBytes) {
          break;
        }
        const bodyRaw = this.buf.subarray(0, this.expectedBodyBytes).toString('utf8');
        this.buf = this.buf.subarray(this.expectedBodyBytes);
        const res = rewriteDockerCreatePayload(bodyRaw, this.getMapping());
        if (res.blocked) {
          return this.block(res.blockReason || 'Container create blocked by Hi0 sandbox policy');
        }
        if (res.rewritten) {
          this.onRewrite?.(res.translatedCount);
        }
        const outBodyBuf = Buffer.from(res.body, 'utf8');
        const updatedHead = this.headText.replace(
          /^content-length:[ \t]*\d+/im,
          `Content-Length: ${outBodyBuf.length}`,
        );
        this.headText = '';
        this.expectedBodyBytes = 0;
        this.mode = 'inspect_head';
        emitted.push(Buffer.from(`${updatedHead}\r\n\r\n`, 'latin1'), outBodyBuf);
        continue;
      }
    }

    if (emitted.length === 0) return null;
    return emitted.length === 1 ? emitted[0] : Buffer.concat(emitted);
  }
}

export interface HostDockerRelayManagerOptions {
  configFilePath: string;
  getPathMapping: () => DockerPathMappingContext;
  buildRelaySpawnSpec?: () => GuestExecSpec | null;
  detectSocket?: () => DetectedHostDocker;
  onDiagnostic?: (line: string) => void;
  maxStdinBufferBytes?: number;
}

const DEFAULT_MAX_STDIN_BUFFER_BYTES = 2 * 1024 * 1024;

export class HostDockerRelayManager {
  private readonly configFilePath: string;
  private readonly getPathMapping: () => DockerPathMappingContext;
  private readonly buildRelaySpawnSpec?: () => GuestExecSpec | null;
  private readonly detectSocket: () => DetectedHostDocker;
  private readonly onDiagnostic?: (line: string) => void;
  private readonly maxStdinBufferBytes: number;

  private enabled = false;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private ready = false;
  private stdinBackpressured = false;
  private guestSocketPath = '/run/hi0-docker/docker.sock';
  private stdoutBuf = '';
  private lastError: string | null = null;
  private rewrittenCreates = 0;
  private readonly upstreamConns = new Map<
    string,
    { socket: net.Socket; rewriter: DockerRequestPathRewriter }
  >();

  constructor(options: HostDockerRelayManagerOptions) {
    this.configFilePath = options.configFilePath;
    this.getPathMapping = options.getPathMapping;
    this.buildRelaySpawnSpec = options.buildRelaySpawnSpec;
    this.detectSocket = options.detectSocket ?? (() => detectHostDockerSocket());
    this.onDiagnostic = options.onDiagnostic;
    this.maxStdinBufferBytes = Math.max(16 * 1024, options.maxStdinBufferBytes ?? DEFAULT_MAX_STDIN_BUFFER_BYTES);
    this.loadConfig();
  }

  private loadConfig(): void {
    if (process.env.HI0_DOCKER_RELAY === '1') {
      this.enabled = true;
      return;
    }
    if (!existsSync(this.configFilePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.configFilePath, 'utf8')) as {
        enabled?: unknown;
      };
      this.enabled = Boolean(parsed.enabled);
    } catch {
      this.enabled = false;
    }
  }

  private saveConfig(): void {
    try {
      mkdirSync(dirname(this.configFilePath), { recursive: true });
      writeFileSync(
        this.configFilePath,
        `${JSON.stringify({ enabled: this.enabled }, null, 2)}\n`,
        'utf8',
      );
    } catch {
      // Non-fatal
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  getStatus(): DockerRelayStatus {
    return {
      enabled: this.enabled,
      running: Boolean(this.proc && this.proc.exitCode === null && this.ready),
      hostDocker: this.detectSocket(),
      guestSocketPath: this.guestSocketPath,
      rewrittenCreates: this.rewrittenCreates,
      activeConnections: this.upstreamConns.size,
      lastError: this.lastError,
    };
  }

  async setEnabled(next: boolean): Promise<DockerRelayStatus> {
    this.enabled = next;
    this.saveConfig();
    if (!next) {
      await this.stop();
      this.lastError = null;
      return this.getStatus();
    }
    await this.ensureStarted();
    return this.getStatus();
  }

  async ensureStarted(): Promise<boolean> {
    if (!this.enabled) return false;
    if (this.proc && this.proc.exitCode === null && this.ready) {
      return true;
    }

    const hostDocker = this.detectSocket();
    if (!hostDocker.available || !hostDocker.socketPath) {
      this.lastError = 'No host Docker daemon socket detected (Docker Desktop / OrbStack / Colima).';
      return false;
    }

    const spec = this.buildRelaySpawnSpec?.();
    if (!spec) {
      this.lastError = 'Guest container exec spec is not available.';
      return false;
    }

    await this.stop();
    this.lastError = null;

    const proc = spawn(spec.command, spec.args, {
      env: spec.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.proc = proc;
    this.stdinBackpressured = false;
    this.stdoutBuf = '';

    proc.stdin.on('drain', () => {
      this.resumeUpstreamSockets();
    });
    proc.stdin.on('error', () => {
      // Ignore broken stdin pipe during shutdown
    });

    const started = await new Promise<boolean>((resolveStart) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.lastError = 'Timed out waiting for hi0_docker_proxy ready signal';
          resolveStart(false);
        }
      }, 10_000);

      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolveStart(ok);
      };

      proc.once('error', (err) => {
        this.lastError = err.message;
        this.ready = false;
        this.cleanupConnections();
        finish(false);
      });

      proc.once('exit', (code) => {
        if (!this.ready) {
          this.lastError = `hi0_docker_proxy exited early (code=${String(code)})`;
        }
        this.ready = false;
        if (this.proc === proc) this.proc = null;
        this.cleanupConnections();
        finish(false);
      });

      proc.stderr.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8').trim();
        if (text) this.onDiagnostic?.(`[docker-relay] ${text}`);
      });

      proc.stdout.on('data', (chunk: Buffer) => {
        this.stdoutBuf += chunk.toString('utf8');
        let nl: number;
        while ((nl = this.stdoutBuf.indexOf('\n')) !== -1) {
          const line = this.stdoutBuf.slice(0, nl).trim();
          this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
          if (!line) continue;
          let frame: Record<string, unknown>;
          try {
            frame = JSON.parse(line) as Record<string, unknown>;
          } catch {
            continue;
          }
          const op = frame.op;
          if (op === 'ready') {
            this.ready = true;
            if (typeof frame.socketPath === 'string' && frame.socketPath) {
              this.guestSocketPath = frame.socketPath;
            }
            finish(true);
          } else if (op === 'error') {
            this.lastError = String(frame.message ?? 'Docker proxy error');
            finish(false);
          } else if (op === 'open' && typeof frame.id === 'string') {
            this.handleGuestOpen(frame.id, hostDocker.socketPath!);
          } else if (op === 'data' && typeof frame.id === 'string' && typeof frame.b64 === 'string') {
            const entry = this.upstreamConns.get(frame.id);
            if (entry) {
              const raw = Buffer.from(frame.b64, 'base64');
              const out = entry.rewriter.push(raw);
              if (out && out.length > 0 && !entry.socket.destroyed) {
                entry.socket.write(out);
              }
            }
          } else if (op === 'eof' && typeof frame.id === 'string') {
            const entry = this.upstreamConns.get(frame.id);
            if (entry && !entry.socket.destroyed) {
              entry.socket.end();
            }
          } else if (op === 'close' && typeof frame.id === 'string') {
            this.closeUpstreamConn(frame.id, false);
          }
        }
      });
    });

    if (!started) {
      await this.stop();
    }
    return started;
  }

  private pauseUpstreamSockets(): void {
    this.stdinBackpressured = true;
    for (const entry of this.upstreamConns.values()) {
      if (!entry.socket.destroyed && !entry.socket.isPaused()) {
        entry.socket.pause();
      }
    }
  }

  private resumeUpstreamSockets(): void {
    this.stdinBackpressured = false;
    for (const entry of this.upstreamConns.values()) {
      if (!entry.socket.destroyed && entry.socket.isPaused()) {
        entry.socket.resume();
      }
    }
  }

  private sendFrame(frame: Record<string, unknown>): void {
    const proc = this.proc;
    if (!proc || proc.exitCode !== null) return;
    try {
      const ok = proc.stdin.write(`${JSON.stringify(frame)}\n`, () => {
        if (
          this.stdinBackpressured &&
          (!this.proc || this.proc.stdin.writableLength <= (this.maxStdinBufferBytes >> 1))
        ) {
          this.resumeUpstreamSockets();
        }
      });
      if (!ok || proc.stdin.writableLength > this.maxStdinBufferBytes) {
        this.pauseUpstreamSockets();
      }
    } catch {
      // Ignore write error if closing
    }
  }

  private handleGuestOpen(connId: string, hostSocketPath: string): void {
    if (this.upstreamConns.size >= 64) {
      const errBody = JSON.stringify({ message: 'Too many concurrent Docker relay connections' });
      const errHttp = `HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(errBody)}\r\nConnection: close\r\n\r\n${errBody}`;
      this.sendFrame({ op: 'data', id: connId, b64: Buffer.from(errHttp, 'utf8').toString('base64') });
      this.sendFrame({ op: 'close', id: connId });
      return;
    }
    const sock = net.createConnection({ path: hostSocketPath });
    const rewriter = new DockerRequestPathRewriter(
      () => this.getPathMapping(),
      () => {
        this.rewrittenCreates += 1;
      },
      (reason) => {
        const errBody = JSON.stringify({ message: reason });
        const errHttp = `HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(errBody)}\r\nConnection: close\r\n\r\n${errBody}`;
        this.sendFrame({ op: 'data', id: connId, b64: Buffer.from(errHttp, 'utf8').toString('base64') });
        this.closeUpstreamConn(connId, true);
      },
    );
    this.upstreamConns.set(connId, { socket: sock, rewriter });
    if (this.stdinBackpressured) {
      sock.pause();
    }

    sock.on('data', (chunk: Buffer) => {
      this.sendFrame({ op: 'data', id: connId, b64: chunk.toString('base64') });
    });
    sock.on('end', () => {
      this.sendFrame({ op: 'eof', id: connId });
    });
    sock.on('error', () => {
      this.closeUpstreamConn(connId, true);
    });
    sock.on('close', () => {
      this.closeUpstreamConn(connId, true);
    });
  }

  private closeUpstreamConn(connId: string, notifyGuest: boolean): void {
    const entry = this.upstreamConns.get(connId);
    if (!entry) return;
    this.upstreamConns.delete(connId);
    try {
      entry.socket.destroy();
    } catch {
      // Ignore
    }
    if (notifyGuest) {
      this.sendFrame({ op: 'close', id: connId });
    }
  }

  private cleanupConnections(): void {
    for (const [id, entry] of this.upstreamConns.entries()) {
      this.upstreamConns.delete(id);
      try {
        entry.socket.destroy();
      } catch {
        // Ignore
      }
    }
  }

  async stop(): Promise<void> {
    this.ready = false;
    this.cleanupConnections();
    const proc = this.proc;
    this.proc = null;
    if (proc && proc.exitCode === null) {
      try {
        proc.stdin.write('{"op":"shutdown"}\n');
      } catch {
        // Ignore
      }
      try {
        proc.kill('SIGTERM');
      } catch {
        // Ignore
      }
    }
  }
}

export function resolveDockerRelayConfigPath(baseDataDir: string): string {
  return join(baseDataDir, 'docker-relay.json');
}
