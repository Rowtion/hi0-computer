import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, statSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import * as net from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, posix, resolve, win32 } from 'node:path';
import type { HarnessRootEntry } from './hostfs-relay.js';
import { isPathEqualOrInside, realpathCanonical } from './platform.js';
import type { LinkedHostFolder } from './space-config.js';
import type { GuestExecSpec } from './vm-driver.js';

export const HI0_DOCKER_MANAGED_LABEL_KEY = 'hi0.managed';
export const HI0_DOCKER_MANAGED_LABEL_VALUE = 'true';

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
  /** Optional policy predicate verifying that a referenced Docker named volume is Hi0-managed. */
  isManagedVolume?: (volumeName: string) => boolean;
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

function goFoldLower(s: string): string {
  // Match Go's encoding/json (strings.EqualFold) ASCII + Kelvin (\u212a) / Long S (\u017f) folding
  return s.toLowerCase().replace(/\u017f/g, 's').replace(/\u212a/g, 'k');
}

function getCaseInsensitiveProp(
  obj: Record<string, unknown>,
  targetLower: string,
): { key: string; value: unknown } | null {
  const foldedTarget = goFoldLower(targetLower);
  for (const [k, v] of Object.entries(obj)) {
    if (goFoldLower(k) === foldedTarget) return { key: k, value: v };
  }
  return null;
}

const MAX_JSON_NESTING_DEPTH = 64;

/**
 * Scan raw RFC 8259 JSON text and return the first key whose case-folded form
 * (including Go's strings.EqualFold Kelvin/Long-S rules) appears more than once
 * within the same JSON object. Fails closed on excessive nesting or parse errors.
 */
function findDuplicateFoldedJsonKey(rawJson: string): string | null {
  let i = 0;
  const n = rawJson.length;

  const skipWs = () => {
    while (i < n) {
      const c = rawJson.charCodeAt(i);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) {
        i += 1;
      } else {
        break;
      }
    }
  };

  const readString = (): string => {
    const start = i;
    i += 1; // opening '"'
    while (i < n) {
      const ch = rawJson.charCodeAt(i);
      if (ch === 0x5c) {
        i += 2;
        continue;
      }
      if (ch === 0x22) {
        i += 1;
        return JSON.parse(rawJson.slice(start, i)) as string;
      }
      i += 1;
    }
    throw new Error('Unterminated JSON string');
  };

  const scanValue = (depth: number): string | null => {
    if (depth > MAX_JSON_NESTING_DEPTH) {
      throw new Error('JSON nesting depth exceeded');
    }
    skipWs();
    if (i >= n) throw new Error('Unexpected end of JSON');
    const ch = rawJson[i];
    if (ch === '{') {
      i += 1;
      skipWs();
      if (rawJson[i] === '}') {
        i += 1;
        return null;
      }
      const seen = new Set<string>();
      while (i < n) {
        skipWs();
        if (rawJson[i] !== '"') throw new Error('Expected string key');
        const key = readString();
        const folded = goFoldLower(key);
        if (seen.has(folded)) {
          return key;
        }
        seen.add(folded);
        skipWs();
        if (rawJson[i] !== ':') throw new Error('Expected colon');
        i += 1;
        const dup = scanValue(depth + 1);
        if (dup !== null) return dup;
        skipWs();
        if (rawJson[i] === ',') {
          i += 1;
          continue;
        }
        if (rawJson[i] === '}') {
          i += 1;
          return null;
        }
        throw new Error('Expected comma or closing brace');
      }
      throw new Error('Unterminated JSON object');
    }
    if (ch === '[') {
      i += 1;
      skipWs();
      if (rawJson[i] === ']') {
        i += 1;
        return null;
      }
      while (i < n) {
        const dup = scanValue(depth + 1);
        if (dup !== null) return dup;
        skipWs();
        if (rawJson[i] === ',') {
          i += 1;
          continue;
        }
        if (rawJson[i] === ']') {
          i += 1;
          return null;
        }
        throw new Error('Expected comma or closing bracket');
      }
      throw new Error('Unterminated JSON array');
    }
    if (ch === '"') {
      readString();
      return null;
    }
    while (i < n) {
      const c = rawJson.charCodeAt(i);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d || c === 0x2c || c === 0x5d || c === 0x7d) {
        break;
      }
      i += 1;
    }
    return null;
  };

  const dup = scanValue(0);
  if (dup !== null) return dup;
  skipWs();
  if (i !== n) {
    throw new Error('Trailing data after JSON payload');
  }
  return null;
}

function parseStrictDockerJsonObject(
  rawJson: string,
  label: string,
): { ok: true; value: Record<string, unknown> } | { ok: false; reason: string } {
  let loaded: unknown;
  try {
    loaded = JSON.parse(rawJson);
  } catch {
    return { ok: false, reason: `Malformed ${label} JSON payload` };
  }
  if (!loaded || typeof loaded !== 'object' || Array.isArray(loaded)) {
    return { ok: false, reason: `Invalid ${label} JSON payload` };
  }
  try {
    const dupKey = findDuplicateFoldedJsonKey(rawJson);
    if (dupKey !== null) {
      return {
        ok: false,
        reason: `Duplicate case-variant JSON key (${dupKey}) in ${label} payload is blocked by Hi0 sandbox policy`,
      };
    }
  } catch {
    return { ok: false, reason: `Malformed or deeply nested ${label} JSON payload` };
  }
  return { ok: true, value: loaded as Record<string, unknown> };
}

const DOCKER_NAMED_VOLUME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/;
const WINDOWS_DRIVE_PREFIX_RE = /^[a-zA-Z]:[\\/]/;

function isRawHostPathSource(src: string): boolean {
  const s = src.trim();
  return s.startsWith('/') || s.startsWith('\\\\') || WINDOWS_DRIVE_PREFIX_RE.test(s) || s.startsWith('~');
}

function isDisallowedSecurityOpt(opt: unknown): boolean {
  if (typeof opt !== 'string') return true;
  const trimmed = opt.trim();
  if (!trimmed) return true;
  if (/(?:seccomp|apparmor|label|systempaths)[:=]\s*(?:unconfined|disable)/i.test(trimmed)) {
    return true;
  }
  const seccompMatch = /^seccomp[:=](.*)$/i.exec(trimmed);
  if (seccompMatch) {
    const profile = seccompMatch[1]!.trim().toLowerCase();
    // Reject custom inline seccomp JSON profiles, file paths, and anything other than default/builtin
    return profile !== 'default' && profile !== 'builtin';
  }
  const apparmorMatch = /^apparmor[:=](.*)$/i.exec(trimmed);
  if (apparmorMatch) {
    const profile = apparmorMatch[1]!.trim().toLowerCase();
    return profile !== 'default' && profile !== 'docker-default';
  }
  const labelMatch = /^label[:=](.*)$/i.exec(trimmed);
  if (labelMatch) {
    // Reject non-default SELinux labels (e.g. `label=type:spc_t`, `label=user:...`, `label=disable`)
    const val = labelMatch[1]!.trim().toLowerCase();
    return val !== 'default';
  }
  const sysPathsMatch = /^systempaths[:=](.*)$/i.exec(trimmed);
  if (sysPathsMatch) {
    const val = sysPathsMatch[1]!.trim().toLowerCase();
    return val !== 'default';
  }
  return false;
}

const DISALLOWED_DOCKER_CAPS = new Set([
  'ALL',
  'SYS_ADMIN',
  'NET_ADMIN',
  'BPF',
  'PERFMON',
  'CHECKPOINT_RESTORE',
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

function stampHi0ManagedLabel(
  obj: Record<string, unknown>,
  rawJson: string,
): { ok: true } | { ok: false; blockReason: string; body: string } {
  const labelsProp = getCaseInsensitiveProp(obj, 'labels');
  if (labelsProp && labelsProp.value !== null && labelsProp.value !== undefined) {
    if (typeof labelsProp.value !== 'object' || Array.isArray(labelsProp.value)) {
      return {
        ok: false,
        body: rawJson,
        blockReason: 'Invalid Labels field in Docker create payload',
      };
    }
    const labelsObj = { ...(labelsProp.value as Record<string, unknown>) };
    labelsObj[HI0_DOCKER_MANAGED_LABEL_KEY] = HI0_DOCKER_MANAGED_LABEL_VALUE;
    obj[labelsProp.key] = labelsObj;
  } else {
    obj.Labels = { [HI0_DOCKER_MANAGED_LABEL_KEY]: HI0_DOCKER_MANAGED_LABEL_VALUE };
  }
  return { ok: true };
}

/**
 * Rewrite `HostConfig.Binds` and `HostConfig.Mounts` (type=bind) in a Docker
 * `POST /containers/create` JSON payload from Hi0 container paths to host paths,
 * stamp `Labels['hi0.managed'] = 'true'`, and fail-closed on host-escape configurations
 * (unmapped host binds, unmanaged named volumes, privileged, host namespaces, dangerous
 * capabilities, DeviceRequests, Runtime, CgroupParent, devices, unconfined seccomp/apparmor/SELinux).
 */
export function rewriteDockerCreatePayload(
  rawJson: string,
  ctx: DockerPathMappingContext,
): {
  rewritten: boolean;
  body: string;
  translatedCount: number;
  namedVolumes?: string[];
  blocked?: boolean;
  blockReason?: string;
} {
  const strict = parseStrictDockerJsonObject(rawJson, 'container create');
  if (!strict.ok) {
    return { rewritten: false, body: rawJson, translatedCount: 0, blocked: true, blockReason: strict.reason };
  }
  const parsed = strict.value;

  const labelRes = stampHi0ManagedLabel(parsed, rawJson);
  if (!labelRes.ok) {
    return { rewritten: false, body: rawJson, translatedCount: 0, blocked: true, blockReason: labelRes.blockReason };
  }

  // Also guard top-level legacy VolumesFrom before HostConfig check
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
  if (hcProp && hcProp.value !== null && hcProp.value !== undefined && (typeof hcProp.value !== 'object' || Array.isArray(hcProp.value))) {
    return { rewritten: false, body: rawJson, translatedCount: 0, blocked: true, blockReason: 'Invalid HostConfig in container create payload' };
  }
  const hostConfig =
    hcProp?.value && typeof hcProp.value === 'object' && !Array.isArray(hcProp.value)
      ? (hcProp.value as Record<string, unknown>)
      : null;
  if (!hostConfig) {
    return { rewritten: false, body: JSON.stringify(parsed), translatedCount: 0, namedVolumes: [] };
  }

  // Security policy: reject host-escape container privileges, DeviceRequests, Runtime, CgroupParent, VolumesFrom, MaskedPaths/ReadonlyPaths & namespaces
  const privProp = getCaseInsensitiveProp(hostConfig, 'privileged');
  if (privProp?.value === true) {
    return { rewritten: false, body: rawJson, translatedCount: 0, blocked: true, blockReason: 'Privileged containers are blocked by Hi0 sandbox policy' };
  }
  const devReqsProp = getCaseInsensitiveProp(hostConfig, 'devicerequests');
  if (devReqsProp?.value !== undefined && devReqsProp?.value !== null) {
    if (!Array.isArray(devReqsProp.value) || devReqsProp.value.length > 0) {
      return { rewritten: false, body: rawJson, translatedCount: 0, blocked: true, blockReason: 'DeviceRequests is blocked by Hi0 sandbox policy' };
    }
  }
  const runtimeProp = getCaseInsensitiveProp(hostConfig, 'runtime');
  if (runtimeProp?.value !== undefined && runtimeProp?.value !== null && runtimeProp?.value !== '') {
    return { rewritten: false, body: rawJson, translatedCount: 0, blocked: true, blockReason: 'Custom HostConfig.Runtime is blocked by Hi0 sandbox policy' };
  }
  const cgroupParentProp = getCaseInsensitiveProp(hostConfig, 'cgroupparent');
  if (cgroupParentProp?.value !== undefined && cgroupParentProp?.value !== null && cgroupParentProp?.value !== '') {
    return { rewritten: false, body: rawJson, translatedCount: 0, blocked: true, blockReason: 'HostConfig.CgroupParent is blocked by Hi0 sandbox policy' };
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
  if (capAddProp?.value !== undefined && capAddProp?.value !== null) {
    if (!Array.isArray(capAddProp.value)) {
      return { rewritten: false, body: rawJson, translatedCount: 0, blocked: true, blockReason: 'Invalid CapAdd in container create payload' };
    }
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
  if (devicesProp?.value !== undefined && devicesProp?.value !== null) {
    if (!Array.isArray(devicesProp.value) || devicesProp.value.length > 0) {
      return { rewritten: false, body: rawJson, translatedCount: 0, blocked: true, blockReason: 'Host device passthrough is blocked by Hi0 sandbox policy' };
    }
  }
  const devCgroupProp = getCaseInsensitiveProp(hostConfig, 'devicecgrouprules');
  if (devCgroupProp?.value !== undefined && devCgroupProp?.value !== null) {
    if (!Array.isArray(devCgroupProp.value) || devCgroupProp.value.length > 0) {
      return { rewritten: false, body: rawJson, translatedCount: 0, blocked: true, blockReason: 'DeviceCgroupRules is blocked by Hi0 sandbox policy' };
    }
  }
  const secOptProp = getCaseInsensitiveProp(hostConfig, 'securityopt');
  if (secOptProp?.value !== undefined && secOptProp?.value !== null) {
    if (!Array.isArray(secOptProp.value)) {
      return { rewritten: false, body: rawJson, translatedCount: 0, blocked: true, blockReason: 'Invalid SecurityOpt in container create payload' };
    }
    for (const opt of secOptProp.value) {
      if (isDisallowedSecurityOpt(opt)) {
        return {
          rewritten: false,
          body: rawJson,
          translatedCount: 0,
          blocked: true,
          blockReason: `Unsafe SecurityOpt (${String(opt)}) is blocked by Hi0 sandbox policy`,
        };
      }
    }
  }

  let translatedCount = 0;
  const namedVolumes: string[] = [];

  // 1. HostConfig.Binds: ["source:target[:mode]", ...]
  const bindsProp = getCaseInsensitiveProp(hostConfig, 'binds');
  if (bindsProp?.value !== undefined && bindsProp?.value !== null) {
    if (!Array.isArray(bindsProp.value)) {
      return { rewritten: false, body: rawJson, translatedCount: 0, blocked: true, blockReason: 'Invalid Binds in container create payload' };
    }
    const nextBinds: unknown[] = [];
    for (const entry of bindsProp.value) {
      if (typeof entry !== 'string') {
        return { rewritten: false, body: rawJson, translatedCount: 0, blocked: true, blockReason: 'Non-string entry in Binds is blocked' };
      }
      const trimmedEntry = entry.trim();
      // Detect Windows drive paths (e.g. C:\Users\victim:/host) or UNC paths BEFORE splitting on ':'
      if (WINDOWS_DRIVE_PREFIX_RE.test(trimmedEntry) || trimmedEntry.startsWith('\\\\')) {
        return {
          rewritten: false,
          body: rawJson,
          translatedCount: 0,
          blocked: true,
          blockReason: `Unmapped host bind mount (${entry}) is blocked; only /workspace, /projects/*, and /host/* may be mounted`,
        };
      }
      const firstColon = entry.indexOf(':');
      if (firstColon <= 0) {
        return {
          rewritten: false,
          body: rawJson,
          translatedCount: 0,
          blocked: true,
          blockReason: `Malformed bind mount (${entry}) is blocked by Hi0 sandbox policy`,
        };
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
      } else if (DOCKER_NAMED_VOLUME_RE.test(src)) {
        if (ctx.isManagedVolume && !ctx.isManagedVolume(src)) {
          return {
            rewritten: false,
            body: rawJson,
            translatedCount: 0,
            blocked: true,
            blockReason: `Non-managed host Docker volume (${src}) is blocked by Hi0 sandbox policy`,
          };
        }
        namedVolumes.push(src);
        nextBinds.push(entry);
      } else {
        return {
          rewritten: false,
          body: rawJson,
          translatedCount: 0,
          blocked: true,
          blockReason: `Invalid bind mount source (${src}) is blocked; must be a mapped container path or valid named volume`,
        };
      }
    }
    hostConfig[bindsProp.key] = nextBinds;
  }

  // 2. HostConfig.Mounts: [{ Type: "bind"|"volume"|"tmpfs", Source: "...", Target: "..." }, ...]
  const mountsProp = getCaseInsensitiveProp(hostConfig, 'mounts');
  if (mountsProp?.value !== undefined && mountsProp?.value !== null) {
    if (!Array.isArray(mountsProp.value)) {
      return { rewritten: false, body: rawJson, translatedCount: 0, blocked: true, blockReason: 'Invalid Mounts in container create payload' };
    }
    const nextMounts: unknown[] = [];
    for (const item of mountsProp.value) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        return { rewritten: false, body: rawJson, translatedCount: 0, blocked: true, blockReason: 'Invalid mount entry in container create payload' };
      }
      const mount = item as Record<string, unknown>;
      // Always block Mounts[].VolumeOptions.DriverConfig (inline local bind-mount escape)
      const volOptsProp = getCaseInsensitiveProp(mount, 'volumeoptions');
      if (volOptsProp?.value !== undefined && volOptsProp?.value !== null) {
        if (typeof volOptsProp.value !== 'object' || Array.isArray(volOptsProp.value)) {
          return { rewritten: false, body: rawJson, translatedCount: 0, blocked: true, blockReason: 'Invalid VolumeOptions in mount' };
        }
        const driverCfgProp = getCaseInsensitiveProp(volOptsProp.value as Record<string, unknown>, 'driverconfig');
        if (driverCfgProp?.value !== undefined && driverCfgProp?.value !== null) {
          return {
            rewritten: false,
            body: rawJson,
            translatedCount: 0,
            blocked: true,
            blockReason: 'Mounts[].VolumeOptions.DriverConfig is blocked by Hi0 sandbox policy',
          };
        }
      }

      const typeProp = getCaseInsensitiveProp(mount, 'type');
      const srcProp = getCaseInsensitiveProp(mount, 'source');
      const type = typeof typeProp?.value === 'string' ? typeProp.value.trim().toLowerCase() : '';
      const src = typeof srcProp?.value === 'string' ? srcProp.value : '';

      if (type === 'tmpfs') {
        nextMounts.push(item);
        continue;
      }

      if (type === 'volume') {
        if (src && !DOCKER_NAMED_VOLUME_RE.test(src)) {
          return {
            rewritten: false,
            body: rawJson,
            translatedCount: 0,
            blocked: true,
            blockReason: `Invalid named volume source (${src}) in Mounts is blocked by Hi0 sandbox policy`,
          };
        }
        if (src) {
          if (ctx.isManagedVolume && !ctx.isManagedVolume(src)) {
            return {
              rewritten: false,
              body: rawJson,
              translatedCount: 0,
              blocked: true,
              blockReason: `Non-managed host Docker volume (${src}) is blocked by Hi0 sandbox policy`,
            };
          }
          namedVolumes.push(src);
        }
        nextMounts.push(item);
        continue;
      }

      if (type !== 'bind') {
        return {
          rewritten: false,
          body: rawJson,
          translatedCount: 0,
          blocked: true,
          blockReason: `Mount type (${type || 'unknown'}) is blocked by Hi0 sandbox policy`,
        };
      }

      if (!src) {
        return {
          rewritten: false,
          body: rawJson,
          translatedCount: 0,
          blocked: true,
          blockReason: 'Bind mount without Source is blocked by Hi0 sandbox policy',
        };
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
          if (goFoldLower(k) === 'readonly') {
            delete rewrittenMount[k];
          }
        }
        rewrittenMount.ReadOnly = true;
      }
      nextMounts.push(rewrittenMount);
    }
    hostConfig[mountsProp.key] = nextMounts;
  }

  // Always re-serialize the validated JSON object (never forward untouched rawJson)
  return {
    rewritten: translatedCount > 0,
    body: JSON.stringify(parsed),
    translatedCount,
    namedVolumes,
  };
}

/**
 * Validate a Docker `POST /volumes/create` JSON payload.
 * Blocks host-path/bind `DriverOpts`, `ClusterVolumeSpec`, invalid volume names,
 * and duplicate case-folded JSON keys, and always re-serializes the validated object.
 */
export function validateDockerVolumeCreatePayload(
  rawJson: string,
): { body: string; blocked?: boolean; blockReason?: string } {
  const strict = parseStrictDockerJsonObject(rawJson, 'volume create');
  if (!strict.ok) {
    return { body: rawJson, blocked: true, blockReason: strict.reason };
  }
  const parsed = strict.value;

  const nameProp = getCaseInsensitiveProp(parsed, 'name');
  if (nameProp?.value !== undefined && nameProp?.value !== null && nameProp?.value !== '') {
    if (typeof nameProp.value !== 'string' || !DOCKER_NAMED_VOLUME_RE.test(nameProp.value)) {
      return {
        body: rawJson,
        blocked: true,
        blockReason: `Invalid Docker volume name (${String(nameProp.value)}) is blocked by Hi0 sandbox policy`,
      };
    }
  }

  const driverProp = getCaseInsensitiveProp(parsed, 'driver');
  if (driverProp?.value !== undefined && driverProp?.value !== null && driverProp?.value !== '') {
    if (typeof driverProp.value !== 'string' || driverProp.value.trim().toLowerCase() !== 'local') {
      return {
        body: rawJson,
        blocked: true,
        blockReason: `Custom Docker volume driver (${String(driverProp.value)}) is blocked by Hi0 sandbox policy`,
      };
    }
  }

  const driverOptsProp = getCaseInsensitiveProp(parsed, 'driveropts');
  if (driverOptsProp?.value !== undefined && driverOptsProp?.value !== null) {
    if (typeof driverOptsProp.value !== 'object' || Array.isArray(driverOptsProp.value)) {
      return { body: rawJson, blocked: true, blockReason: 'Invalid DriverOpts in volume create payload' };
    }
    if (Object.keys(driverOptsProp.value as Record<string, unknown>).length > 0) {
      return {
        body: rawJson,
        blocked: true,
        blockReason: 'DriverOpts on POST /volumes/create is blocked by Hi0 sandbox policy',
      };
    }
  }

  const clusterSpecProp = getCaseInsensitiveProp(parsed, 'clustervolumespec');
  if (clusterSpecProp?.value !== undefined && clusterSpecProp?.value !== null) {
    return {
      body: rawJson,
      blocked: true,
      blockReason: 'ClusterVolumeSpec on POST /volumes/create is blocked by Hi0 sandbox policy',
    };
  }

  const labelRes = stampHi0ManagedLabel(parsed, rawJson);
  if (!labelRes.ok) {
    return { body: rawJson, blocked: true, blockReason: labelRes.blockReason };
  }

  return { body: JSON.stringify(parsed) };
}

/**
 * Validate a Docker `POST /networks/create` JSON payload.
 * Blocks host/macvlan/ipvlan drivers and always stamps `Labels['hi0.managed'] = 'true'`.
 */
export function validateDockerNetworkCreatePayload(
  rawJson: string,
): { body: string; blocked?: boolean; blockReason?: string } {
  const strict = parseStrictDockerJsonObject(rawJson, 'network create');
  if (!strict.ok) {
    return { body: rawJson, blocked: true, blockReason: strict.reason };
  }
  const parsed = strict.value;

  const driverProp = getCaseInsensitiveProp(parsed, 'driver');
  if (driverProp?.value !== undefined && driverProp?.value !== null && driverProp?.value !== '') {
    const cleanDriver =
      typeof driverProp.value === 'string' ? driverProp.value.trim().toLowerCase() : '';
    if (cleanDriver !== 'bridge' && cleanDriver !== 'overlay') {
      return {
        body: rawJson,
        blocked: true,
        blockReason: `Docker network driver (${String(driverProp.value)}) is blocked by Hi0 sandbox policy`,
      };
    }
  }

  const labelRes = stampHi0ManagedLabel(parsed, rawJson);
  if (!labelRes.ok) {
    return { body: rawJson, blocked: true, blockReason: labelRes.blockReason };
  }

  return { body: JSON.stringify(parsed) };
}

/**
 * Validate a Docker `POST /containers/{id}/exec` JSON payload.
 * Blocks `Privileged: true` and duplicate case-folded JSON keys, and always
 * re-serializes the validated object.
 */
export function validateDockerExecCreatePayload(
  rawJson: string,
): { body: string; blocked?: boolean; blockReason?: string } {
  const strict = parseStrictDockerJsonObject(rawJson, 'exec create');
  if (!strict.ok) {
    return { body: rawJson, blocked: true, blockReason: strict.reason };
  }
  const parsed = strict.value;

  const privProp = getCaseInsensitiveProp(parsed, 'privileged');
  if (privProp?.value === true) {
    return {
      body: rawJson,
      blocked: true,
      blockReason: 'Privileged exec (POST /containers/{id}/exec with Privileged: true) is blocked by Hi0 sandbox policy',
    };
  }

  return { body: JSON.stringify(parsed) };
}

const DOCKER_CREATE_PATH_RE = /^(?:\/v\d+(?:\.\d+)?)?\/containers\/create$/i;
const DOCKER_ARCHIVE_PATH_RE = /^(?:\/v\d+(?:\.\d+)?)?\/containers\/[^/]+\/archive$/i;
const DOCKER_GRPC_PATH_RE = /^(?:\/v\d+(?:\.\d+)?)?\/grpc(?:\/|$)/i;
const DOCKER_SESSION_PATH_RE = /^(?:\/v\d+(?:\.\d+)?)?\/session(?:\/|$)/i;
const DOCKER_BUILD_PATH_RE = /^(?:\/v\d+(?:\.\d+)?)?\/build$/i;
const DOCKER_SERVICES_PATH_RE = /^(?:\/v\d+(?:\.\d+)?)?\/services(?:\/|$)/i;
const DOCKER_PLUGINS_PATH_RE = /^(?:\/v\d+(?:\.\d+)?)?\/plugins(?:\/|$)/i;
const DOCKER_VOLUMES_CREATE_PATH_RE = /^(?:\/v\d+(?:\.\d+)?)?\/volumes\/create$/i;
const DOCKER_NETWORKS_CREATE_PATH_RE = /^(?:\/v\d+(?:\.\d+)?)?\/networks\/create$/i;
const DOCKER_EXEC_CREATE_PATH_RE = /^(?:\/v\d+(?:\.\d+)?)?\/containers\/[^/]+\/exec$/i;
const DOCKER_HIJACK_PATH_RE =
  /^(?:\/v\d+(?:\.\d+)?)?(?:\/containers\/[^/]+\/attach|\/exec\/[^/]+\/start)$/i;
const DOCKER_EXEC_START_PATH_RE = /^(?:\/v\d+(?:\.\d+)?)?\/exec\/[^/]+\/start$/i;
const DOCKER_CONTAINERS_LIST_PATH_RE = /^(?:\/v\d+(?:\.\d+)?)?\/containers\/json$/i;
const DOCKER_VOLUMES_LIST_PATH_RE = /^(?:\/v\d+(?:\.\d+)?)?\/volumes$/i;
const DOCKER_NETWORKS_LIST_PATH_RE = /^(?:\/v\d+(?:\.\d+)?)?\/networks$/i;
const DOCKER_PRUNE_PATH_RE = /^(?:\/v\d+(?:\.\d+)?)?\/(?:containers|volumes|networks)\/prune$/i;
const DOCKER_CONTAINER_OBJ_PATH_RE = /^(?:\/v\d+(?:\.\d+)?)?\/containers\/([^/]+)(?:\/(.*))?$/i;
const DOCKER_VOLUME_OBJ_PATH_RE = /^(?:\/v\d+(?:\.\d+)?)?\/volumes\/([^/]+)$/i;
const DOCKER_NETWORK_OBJ_PATH_RE = /^(?:\/v\d+(?:\.\d+)?)?\/networks\/([^/]+)(?:\/(.*))?$/i;
const DOCKER_EXEC_OBJ_PATH_RE = /^(?:\/v\d+(?:\.\d+)?)?\/exec\/([^/]+)(?:\/(.*))?$/i;
const STRICT_CHUNK_SIZE_LINE_RE = /^([0-9a-fA-F]{1,8})(?:;[ !#$%&'*+\-.^_`|~0-9A-Za-z=]*)?$/;
const UPSTREAM_101_LINE_RE = /^HTTP\/1\.1[ \t]+101(?:[ \t]|$)/i;
const MAX_UPSTREAM_UPGRADE_HEADER_BYTES = 16 * 1024;

export type ManagedDockerObjectKind = 'container' | 'volume' | 'network' | 'exec';

export function extractManagedDockerObjectRef(
  method: string,
  collapsedPath: string,
): { kind: ManagedDockerObjectKind; id: string } | null {
  const cMatch = DOCKER_CONTAINER_OBJ_PATH_RE.exec(collapsedPath);
  if (cMatch) {
    const id = cMatch[1]!;
    if (id !== 'create' && id !== 'json' && id !== 'prune') {
      return { kind: 'container', id };
    }
  }
  const vMatch = DOCKER_VOLUME_OBJ_PATH_RE.exec(collapsedPath);
  if (vMatch) {
    const id = vMatch[1]!;
    if (id !== 'create' && id !== 'prune') {
      return { kind: 'volume', id };
    }
  }
  const nMatch = DOCKER_NETWORK_OBJ_PATH_RE.exec(collapsedPath);
  if (nMatch) {
    const id = nMatch[1]!;
    if (id !== 'create' && id !== 'prune') {
      return { kind: 'network', id };
    }
  }
  const eMatch = DOCKER_EXEC_OBJ_PATH_RE.exec(collapsedPath);
  if (eMatch && (method === 'GET' || method === 'POST')) {
    return { kind: 'exec', id: eMatch[1]! };
  }
  return null;
}

export function injectManagedLabelFilterIntoRequestLine(reqLine: string): string {
  const m = /^([A-Z]+)\s+(\S+)\s+(HTTP\/1\.[01])$/i.exec(reqLine.trim());
  if (!m) return reqLine;
  const method = m[1]!.toUpperCase();
  const rawTarget = m[2]!;
  const proto = m[3]!;
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawTarget, 'http://docker');
  } catch {
    return reqLine;
  }
  let filtersObj: Record<string, unknown> = {};
  const existingFilters = parsedUrl.searchParams.get('filters');
  if (existingFilters) {
    try {
      const loaded = JSON.parse(existingFilters) as unknown;
      if (loaded && typeof loaded === 'object' && !Array.isArray(loaded)) {
        filtersObj = { ...(loaded as Record<string, unknown>) };
      }
    } catch {
      filtersObj = {};
    }
  }
  const requiredLabel = `${HI0_DOCKER_MANAGED_LABEL_KEY}=${HI0_DOCKER_MANAGED_LABEL_VALUE}`;
  const existingLabels = filtersObj.label;
  if (Array.isArray(existingLabels)) {
    if (!existingLabels.includes(requiredLabel)) {
      filtersObj.label = [...existingLabels, requiredLabel];
    }
  } else if (existingLabels && typeof existingLabels === 'object') {
    filtersObj.label = {
      ...(existingLabels as Record<string, unknown>),
      [requiredLabel]: true,
    };
  } else {
    filtersObj.label = [requiredLabel];
  }
  parsedUrl.searchParams.set('filters', JSON.stringify(filtersObj));
  return `${method} ${parsedUrl.pathname}${parsedUrl.search} ${proto}`;
}

export function validateDockerBuildRequestTarget(
  rawTarget: string,
): { ok: true } | { ok: false; reason: string } {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawTarget, 'http://docker');
  } catch {
    return { ok: false, reason: 'Malformed /build request URL' };
  }
  for (const [k, v] of parsedUrl.searchParams.entries()) {
    const lk = k.toLowerCase();
    const lv = v.trim().toLowerCase();
    if (lk === 'networkmode' && (lv === 'host' || lv.startsWith('container:'))) {
      return {
        ok: false,
        reason: `Docker /build with networkmode=${v} is blocked by Hi0 sandbox policy`,
      };
    }
    if (lk === 'session' || (lk === 'version' && lv === '2')) {
      return {
        ok: false,
        reason: 'Docker BuildKit /session streaming build is blocked by Hi0 sandbox policy',
      };
    }
    if (lk === 'securityopt' && isDisallowedSecurityOpt(v)) {
      return {
        ok: false,
        reason: `Unsafe /build securityopt (${v}) is blocked by Hi0 sandbox policy`,
      };
    }
  }
  return { ok: true };
}

function parseDockerRequestTarget(
  reqLine: string,
): { method: string; rawTarget: string; collapsedPath: string } | { blockedReason: string } {
  const m = /^([A-Z]+)\s+(\S+)\s+HTTP\/1\.[01]$/i.exec(reqLine.trim());
  if (!m) {
    return { blockedReason: 'Malformed HTTP request line on Docker relay' };
  }
  const method = m[1]!.toUpperCase();
  const rawTarget = m[2]!;
  if (rawTarget === '*') {
    return { method, rawTarget, collapsedPath: '*' };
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
  return { method, rawTarget, collapsedPath };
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
  private readonly isManagedObject?: (kind: ManagedDockerObjectKind, id: string) => boolean;
  private mode:
    | 'inspect_head'
    | 'buffer_json_body'
    | 'skip_body'
    | 'skip_chunked_body'
    | 'awaiting_upgrade_101'
    | 'passthrough'
    | 'blocked' = 'inspect_head';
  private bufferedKind: 'container_create' | 'volume_create' | 'network_create' | 'exec_create' | null = null;
  private chunkSubState: 'read_size' | 'read_data' | 'read_data_crlf' | 'read_trailers' = 'read_size';
  private chunkTrailerBytes = 0;
  private buf: Buffer = Buffer.alloc(0);
  private headText = '';
  private expectedBodyBytes = 0;
  private remainingSkipBytes = 0;
  private remainingUpgradeBodyBytes = 0;
  private upstreamUpgradeBuf: Buffer = Buffer.alloc(0);
  public blockedReason: string | null = null;

  constructor(
    getMapping: () => DockerPathMappingContext,
    onRewrite?: (count: number) => void,
    onBlocked?: (reason: string) => void,
    options?: {
      isManagedObject?: (kind: ManagedDockerObjectKind, id: string) => boolean;
    },
  ) {
    this.getMapping = getMapping;
    this.onRewrite = onRewrite;
    this.onBlocked = onBlocked;
    this.isManagedObject = options?.isManagedObject;
  }

  getMode(): string {
    return this.mode;
  }

  private block(reason: string): null {
    this.mode = 'blocked';
    this.blockedReason = reason;
    this.buf = Buffer.alloc(0);
    this.upstreamUpgradeBuf = Buffer.alloc(0);
    this.onBlocked?.(reason);
    return null;
  }

  /**
   * Inspect upstream Docker daemon bytes when an HTTP Upgrade request is awaiting
   * `HTTP/1.1 101` confirmation. Transitions to `passthrough` ONLY after confirming
   * upstream `HTTP/1.1 101` headers; returns `'reject'` on any non-101 response so
   * the caller closes the socket immediately.
   */
  inspectUpstreamResponse(chunk: Buffer): 'ok' | 'pending' | 'passthrough' | 'reject' {
    if (this.mode !== 'awaiting_upgrade_101') {
      return 'ok';
    }
    this.upstreamUpgradeBuf =
      this.upstreamUpgradeBuf.length > 0 ? Buffer.concat([this.upstreamUpgradeBuf, chunk]) : chunk;

    const firstLineEnd = this.upstreamUpgradeBuf.indexOf('\r\n');
    if (firstLineEnd !== -1) {
      const statusLine = this.upstreamUpgradeBuf.subarray(0, firstLineEnd).toString('latin1');
      if (!UPSTREAM_101_LINE_RE.test(statusLine)) {
        this.mode = 'blocked';
        this.blockedReason = `Docker Upgrade rejected by upstream (${statusLine})`;
        this.upstreamUpgradeBuf = Buffer.alloc(0);
        return 'reject';
      }
    }

    const headEnd = this.upstreamUpgradeBuf.indexOf('\r\n\r\n');
    if (headEnd === -1) {
      if (this.upstreamUpgradeBuf.length > MAX_UPSTREAM_UPGRADE_HEADER_BYTES) {
        this.mode = 'blocked';
        this.blockedReason = 'Oversized upstream Upgrade response headers';
        this.upstreamUpgradeBuf = Buffer.alloc(0);
        return 'reject';
      }
      return 'pending';
    }

    const statusLine = this.upstreamUpgradeBuf
      .subarray(0, this.upstreamUpgradeBuf.indexOf('\r\n'))
      .toString('latin1');
    this.upstreamUpgradeBuf = Buffer.alloc(0);
    if (!UPSTREAM_101_LINE_RE.test(statusLine)) {
      this.mode = 'blocked';
      this.blockedReason = `Docker Upgrade rejected by upstream (${statusLine})`;
      return 'reject';
    }
    this.mode = 'passthrough';
    return 'passthrough';
  }

  push(chunk: Buffer): Buffer | null {
    if (this.mode === 'blocked') {
      return null;
    }
    if (this.mode === 'passthrough') {
      return chunk;
    }
    if (this.mode === 'awaiting_upgrade_101') {
      if (this.remainingUpgradeBodyBytes > 0) {
        if (chunk.length > this.remainingUpgradeBodyBytes) {
          return this.block('Pipelined bytes after HTTP Upgrade request are blocked by Hi0 sandbox policy');
        }
        this.remainingUpgradeBodyBytes -= chunk.length;
        return chunk;
      }
      return this.block('Pipelined bytes before HTTP/1.1 101 Upgrade confirmation are blocked by Hi0 sandbox policy');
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

        let headRaw = this.buf.subarray(0, sepIdx + 4);
        const head = this.buf.subarray(0, sepIdx).toString('latin1');
        const headLines = head.split('\r\n');
        const reqLine = headLines[0] ?? '';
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
        if (DOCKER_SESSION_PATH_RE.test(parsedTarget.collapsedPath)) {
          return this.block('Docker /session h2c BuildKit passthrough is blocked by Hi0 sandbox policy');
        }
        if (DOCKER_SERVICES_PATH_RE.test(parsedTarget.collapsedPath)) {
          return this.block('Docker /services endpoint is blocked by Hi0 sandbox policy');
        }
        if (DOCKER_PLUGINS_PATH_RE.test(parsedTarget.collapsedPath)) {
          return this.block('Docker /plugins endpoint is blocked by Hi0 sandbox policy');
        }
        if (
          parsedTarget.method === 'POST' &&
          DOCKER_BUILD_PATH_RE.test(parsedTarget.collapsedPath)
        ) {
          const buildCheck = validateDockerBuildRequestTarget(parsedTarget.rawTarget);
          if (!buildCheck.ok) {
            return this.block(buildCheck.reason);
          }
        }

        const objRef = extractManagedDockerObjectRef(
          parsedTarget.method,
          parsedTarget.collapsedPath,
        );
        if (objRef && this.isManagedObject && !this.isManagedObject(objRef.kind, objRef.id)) {
          return this.block(
            `Access to non-managed host Docker ${objRef.kind} (${objRef.id}) is blocked by Hi0 sandbox policy`,
          );
        }

        const isListOrPruneToFilter =
          (parsedTarget.method === 'GET' &&
            (DOCKER_CONTAINERS_LIST_PATH_RE.test(parsedTarget.collapsedPath) ||
              DOCKER_VOLUMES_LIST_PATH_RE.test(parsedTarget.collapsedPath) ||
              DOCKER_NETWORKS_LIST_PATH_RE.test(parsedTarget.collapsedPath))) ||
          (parsedTarget.method === 'POST' &&
            DOCKER_PRUNE_PATH_RE.test(parsedTarget.collapsedPath));
        if (isListOrPruneToFilter) {
          const filteredReqLine = injectManagedLabelFilterIntoRequestLine(reqLine);
          if (filteredReqLine !== reqLine) {
            const rebuiltHead = [filteredReqLine, ...headLines.slice(1)].join('\r\n');
            headRaw = Buffer.from(`${rebuiltHead}\r\n\r\n`, 'latin1');
          }
        }

        const clHeaders: string[] = [];
        const teHeaders: string[] = [];
        const upgradeHeaders: string[] = [];
        const connectionTokens: string[] = [];
        for (let li = 1; li < headLines.length; li += 1) {
          const line = headLines[li]!;
          if (!line || /^[ \t]/.test(line)) {
            return this.block('Malformed HTTP header line on Docker relay');
          }
          const colon = line.indexOf(':');
          if (colon <= 0) {
            return this.block('Malformed HTTP header syntax on Docker relay');
          }
          const rawName = line.slice(0, colon);
          if (/\s/.test(rawName)) {
            return this.block('Whitespace in HTTP header name blocked on Docker relay');
          }
          const lowerName = rawName.toLowerCase();
          const val = line.slice(colon + 1).trim();
          if (lowerName === 'content-length') clHeaders.push(val);
          else if (lowerName === 'transfer-encoding') teHeaders.push(val);
          else if (lowerName === 'upgrade') upgradeHeaders.push(val);
          else if (lowerName === 'connection') {
            for (const tok of val.split(',')) {
              const t = tok.trim().toLowerCase();
              if (t) connectionTokens.push(t);
            }
          }
        }

        if (teHeaders.length > 0 && clHeaders.length > 0) {
          return this.block('Conflicting Content-Length and Transfer-Encoding headers blocked');
        }
        if (clHeaders.length > 1 || teHeaders.length > 1) {
          return this.block('Duplicate framing headers blocked');
        }

        const isCreate = isDockerCreateRequestLine(reqLine);
        const isVolumeCreate =
          parsedTarget.method === 'POST' && DOCKER_VOLUMES_CREATE_PATH_RE.test(parsedTarget.collapsedPath);
        const isNetworkCreate =
          parsedTarget.method === 'POST' && DOCKER_NETWORKS_CREATE_PATH_RE.test(parsedTarget.collapsedPath);
        const isExecCreate =
          parsedTarget.method === 'POST' && DOCKER_EXEC_CREATE_PATH_RE.test(parsedTarget.collapsedPath);
        const isHijackEndpoint =
          parsedTarget.method === 'POST' && DOCKER_HIJACK_PATH_RE.test(parsedTarget.collapsedPath);
        const isExecStart =
          parsedTarget.method === 'POST' && DOCKER_EXEC_START_PATH_RE.test(parsedTarget.collapsedPath);
        const hasUpgrade = upgradeHeaders.length > 0;
        const hasConnectionUpgrade = connectionTokens.includes('upgrade');

        let cl = 0;
        if (clHeaders.length > 0) {
          if (!/^\d+$/.test(clHeaders[0]!)) {
            return this.block('Malformed Content-Length header on Docker relay');
          }
          cl = Number(clHeaders[0]!);
          if (!Number.isSafeInteger(cl) || cl < 0) {
            return this.block('Invalid Content-Length header on Docker relay');
          }
        }

        if (hasUpgrade) {
          if (!hasConnectionUpgrade) {
            return this.block('HTTP Upgrade without Connection: Upgrade is blocked by Hi0 sandbox policy');
          }
          if (!isHijackEndpoint || teHeaders.length > 0) {
            return this.block('HTTP Upgrade is only permitted on Docker attach and exec/start hijack endpoints');
          }
          const maxUpgradeBody = isExecStart ? 64 * 1024 : 0;
          if (cl > maxUpgradeBody) {
            return this.block('Oversized or unexpected body on HTTP Upgrade hijack request blocked');
          }
          const trailing = this.buf.subarray(sepIdx + 4);
          if (trailing.length > cl) {
            return this.block('Pipelined bytes after HTTP Upgrade request are blocked by Hi0 sandbox policy');
          }
          this.mode = 'awaiting_upgrade_101';
          this.remainingUpgradeBodyBytes = cl - trailing.length;
          this.upstreamUpgradeBuf = Buffer.alloc(0);
          emitted.push(this.buf);
          this.buf = Buffer.alloc(0);
          break;
        }

        if (teHeaders.length > 0) {
          if (isCreate || isVolumeCreate || isNetworkCreate || isExecCreate) {
            return this.block('Chunked requests on policy-inspected Docker create/exec endpoints are blocked by Hi0 sandbox policy');
          }
          const teVal = teHeaders[0]!;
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

        if (isCreate) {
          if (!Number.isFinite(cl) || cl <= 0 || cl > 2 * 1024 * 1024) {
            return this.block('Container create request must provide a valid Content-Length <= 2 MB');
          }
          this.headText = head;
          this.expectedBodyBytes = cl;
          this.bufferedKind = 'container_create';
          this.buf = this.buf.subarray(sepIdx + 4);
          this.mode = 'buffer_json_body';
          continue;
        }

        if (isVolumeCreate) {
          if (cl > 256 * 1024) {
            return this.block('Volume create request exceeded 256 KB safety limit');
          }
          if (cl > 0) {
            this.headText = head;
            this.expectedBodyBytes = cl;
            this.bufferedKind = 'volume_create';
            this.buf = this.buf.subarray(sepIdx + 4);
            this.mode = 'buffer_json_body';
            continue;
          }
          // Empty-body volume create: still inject `hi0.managed=true` label body
          const stampedBody = Buffer.from(
            JSON.stringify({
              Labels: { [HI0_DOCKER_MANAGED_LABEL_KEY]: HI0_DOCKER_MANAGED_LABEL_VALUE },
            }),
            'utf8',
          );
          const nextHead = clHeaders.length > 0
            ? head.replace(
                /^content-length:[ \t]*\d+[ \t]*(?=\r?$)/im,
                `Content-Length: ${stampedBody.length}`,
              )
            : `${head}\r\nContent-Type: application/json\r\nContent-Length: ${stampedBody.length}`;
          emitted.push(Buffer.from(`${nextHead}\r\n\r\n`, 'latin1'), stampedBody);
          this.buf = this.buf.subarray(sepIdx + 4);
          continue;
        }

        if (isNetworkCreate) {
          if (cl <= 0 || cl > 256 * 1024) {
            return this.block('Network create request must provide a valid Content-Length <= 256 KB');
          }
          this.headText = head;
          this.expectedBodyBytes = cl;
          this.bufferedKind = 'network_create';
          this.buf = this.buf.subarray(sepIdx + 4);
          this.mode = 'buffer_json_body';
          continue;
        }

        if (isExecCreate) {
          if (cl <= 0 || cl > 256 * 1024) {
            return this.block('Exec create request must provide a valid Content-Length <= 256 KB');
          }
          this.headText = head;
          this.expectedBodyBytes = cl;
          this.bufferedKind = 'exec_create';
          this.buf = this.buf.subarray(sepIdx + 4);
          this.mode = 'buffer_json_body';
          continue;
        }

        // Non-inspected HTTP/1.1 request: forward head immediately and skip exact body length
        emitted.push(headRaw);
        this.buf = this.buf.subarray(sepIdx + 4);
        if (Number.isFinite(cl) && cl > 0) {
          this.remainingSkipBytes = cl;
          this.mode = 'skip_body';
        }
        continue;
      }

      if (this.mode === 'buffer_json_body') {
        if (this.buf.length < this.expectedBodyBytes) {
          break;
        }
        const bodyRaw = this.buf.subarray(0, this.expectedBodyBytes).toString('utf8');
        this.buf = this.buf.subarray(this.expectedBodyBytes);
        const kind = this.bufferedKind;
        this.bufferedKind = null;

        let outBodyStr: string;
        if (kind === 'container_create') {
          const res = rewriteDockerCreatePayload(bodyRaw, this.getMapping());
          if (res.blocked) {
            return this.block(res.blockReason || 'Container create blocked by Hi0 sandbox policy');
          }
          if (res.rewritten) {
            this.onRewrite?.(res.translatedCount);
          }
          outBodyStr = res.body;
        } else if (kind === 'volume_create') {
          const res = validateDockerVolumeCreatePayload(bodyRaw);
          if (res.blocked) {
            return this.block(res.blockReason || 'Volume create blocked by Hi0 sandbox policy');
          }
          outBodyStr = res.body;
        } else if (kind === 'network_create') {
          const res = validateDockerNetworkCreatePayload(bodyRaw);
          if (res.blocked) {
            return this.block(res.blockReason || 'Network create blocked by Hi0 sandbox policy');
          }
          outBodyStr = res.body;
        } else {
          const res = validateDockerExecCreatePayload(bodyRaw);
          if (res.blocked) {
            return this.block(res.blockReason || 'Exec create blocked by Hi0 sandbox policy');
          }
          outBodyStr = res.body;
        }

        const outBodyBuf = Buffer.from(outBodyStr, 'utf8');
        const updatedHead = this.headText.replace(
          /^content-length:[ \t]*\d+[ \t]*(?=\r?$)/im,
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

export async function queryHostDockerManagedObject(
  hostSocketPath: string,
  kind: ManagedDockerObjectKind,
  id: string,
): Promise<'managed' | 'unmanaged' | 'not_found'> {
  const fetchJson = (apiPath: string): Promise<{ status: number; body: Record<string, unknown> | null }> =>
    new Promise((resolveReq) => {
      const req = httpRequest(
        {
          socketPath: hostSocketPath,
          method: 'GET',
          path: apiPath,
          timeout: 4_000,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let total = 0;
          res.on('data', (c: Buffer) => {
            total += c.length;
            if (total <= 512 * 1024) chunks.push(c);
          });
          res.on('end', () => {
            const status = res.statusCode ?? 500;
            try {
              const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
              resolveReq({ status, body: parsed });
            } catch {
              resolveReq({ status, body: null });
            }
          });
        },
      );
      req.once('error', () => resolveReq({ status: 502, body: null }));
      req.once('timeout', () => {
        req.destroy();
        resolveReq({ status: 504, body: null });
      });
      req.end();
    });

  const encId = encodeURIComponent(id);
  if (kind === 'exec') {
    const execRes = await fetchJson(`/exec/${encId}/json`);
    if (execRes.status === 404) return 'not_found';
    const cid = typeof execRes.body?.ContainerID === 'string' ? execRes.body.ContainerID : '';
    if (!cid) return 'unmanaged';
    return await queryHostDockerManagedObject(hostSocketPath, 'container', cid);
  }
  const apiPath =
    kind === 'container'
      ? `/containers/${encId}/json`
      : kind === 'volume'
        ? `/volumes/${encId}`
        : `/networks/${encId}`;
  const res = await fetchJson(apiPath);
  if (res.status === 404) return 'not_found';
  if (res.status < 200 || res.status >= 300 || !res.body) return 'unmanaged';
  const labels =
    kind === 'container'
      ? ((res.body.Config as Record<string, unknown> | undefined)?.Labels as Record<string, unknown> | undefined)
      : (res.body.Labels as Record<string, unknown> | undefined);
  return labels?.[HI0_DOCKER_MANAGED_LABEL_KEY] === HI0_DOCKER_MANAGED_LABEL_VALUE
    ? 'managed'
    : 'unmanaged';
}

export interface HostDockerRelayManagerOptions {
  configFilePath: string;
  getPathMapping: () => DockerPathMappingContext;
  buildRelaySpawnSpec?: () => GuestExecSpec | null;
  detectSocket?: () => DetectedHostDocker;
  verifyManagedObject?: (
    hostSocketPath: string,
    kind: ManagedDockerObjectKind,
    id: string,
  ) => Promise<'managed' | 'unmanaged' | 'not_found'>;
  onDiagnostic?: (line: string) => void;
  maxStdinBufferBytes?: number;
}

const DEFAULT_MAX_STDIN_BUFFER_BYTES = 2 * 1024 * 1024;

export class HostDockerRelayManager {
  private readonly configFilePath: string;
  private readonly getPathMapping: () => DockerPathMappingContext;
  private readonly buildRelaySpawnSpec?: () => GuestExecSpec | null;
  private readonly detectSocket: () => DetectedHostDocker;
  private readonly verifyManagedObjectFn: (
    hostSocketPath: string,
    kind: ManagedDockerObjectKind,
    id: string,
  ) => Promise<'managed' | 'unmanaged' | 'not_found'>;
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
    {
      socket: net.Socket;
      hostSocketPath: string;
      rewriter: DockerRequestPathRewriter;
      verifiedObjects: Map<string, boolean>;
      verifiedVolumes: Map<string, boolean>;
      queue: Promise<void>;
      peekBuf: Buffer;
    }
  >();

  constructor(options: HostDockerRelayManagerOptions) {
    this.configFilePath = options.configFilePath;
    this.getPathMapping = options.getPathMapping;
    this.buildRelaySpawnSpec = options.buildRelaySpawnSpec;
    this.detectSocket = options.detectSocket ?? (() => detectHostDockerSocket());
    this.verifyManagedObjectFn = options.verifyManagedObject ?? queryHostDockerManagedObject;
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
            const connId = frame.id;
            const entry = this.upstreamConns.get(connId);
            if (entry) {
              const raw = Buffer.from(frame.b64, 'base64');
              entry.queue = entry.queue
                .then(async () => {
                  if (entry.socket.destroyed || !this.upstreamConns.has(connId)) return;
                  await this.precheckManagedAccess(entry, raw);
                  if (entry.socket.destroyed || !this.upstreamConns.has(connId)) return;
                  const out = entry.rewriter.push(raw);
                  if (out && out.length > 0 && !entry.socket.destroyed) {
                    entry.socket.write(out);
                  }
                })
                .catch(() => {
                  this.closeUpstreamConn(connId, true);
                });
            }
          } else if (op === 'eof' && typeof frame.id === 'string') {
            const connId = frame.id;
            const entry = this.upstreamConns.get(connId);
            if (entry) {
              entry.queue = entry.queue.then(() => {
                if (!entry.socket.destroyed) entry.socket.end();
              });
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

  private async precheckManagedAccess(
    entry: {
      hostSocketPath: string;
      rewriter: DockerRequestPathRewriter;
      verifiedObjects: Map<string, boolean>;
      verifiedVolumes: Map<string, boolean>;
      peekBuf: Buffer;
    },
    chunk: Buffer,
  ): Promise<void> {
    if (entry.rewriter.getMode() !== 'inspect_head' && entry.rewriter.getMode() !== 'buffer_json_body') {
      entry.peekBuf = Buffer.alloc(0);
      return;
    }
    entry.peekBuf =
      entry.peekBuf.length > 0 ? Buffer.concat([entry.peekBuf, chunk]) : Buffer.from(chunk);
    if (entry.peekBuf.length > 2 * 1024 * 1024 + 64 * 1024) {
      entry.peekBuf = Buffer.alloc(0);
      return;
    }
    const sepIdx = entry.peekBuf.indexOf('\r\n\r\n');
    if (sepIdx === -1) return;
    const headStr = entry.peekBuf.subarray(0, sepIdx).toString('latin1');
    const firstLine = headStr.split('\r\n', 1)[0] ?? '';
    const parsedTarget = parseDockerRequestTarget(firstLine);
    if ('blockedReason' in parsedTarget) {
      entry.peekBuf = Buffer.alloc(0);
      return;
    }

    const objRef = extractManagedDockerObjectRef(parsedTarget.method, parsedTarget.collapsedPath);
    if (objRef) {
      const cacheKey = `${objRef.kind}:${objRef.id}`;
      const status = await this.verifyManagedObjectFn(
        entry.hostSocketPath,
        objRef.kind,
        objRef.id,
      );
      entry.verifiedObjects.set(cacheKey, status === 'managed');
      entry.peekBuf = Buffer.alloc(0);
      return;
    }

    if (parsedTarget.method === 'POST' && DOCKER_CREATE_PATH_RE.test(parsedTarget.collapsedPath)) {
      const clMatch = /^content-length:[ \t]*(\d+)[ \t]*$/im.exec(headStr);
      const cl = clMatch ? Number(clMatch[1]) : 0;
      if (cl > 0 && entry.peekBuf.length >= sepIdx + 4 + cl) {
        const bodyRaw = entry.peekBuf.subarray(sepIdx + 4, sepIdx + 4 + cl).toString('utf8');
        const preview = rewriteDockerCreatePayload(bodyRaw, this.getPathMapping());
        for (const volName of preview.namedVolumes ?? []) {
          const status = await this.verifyManagedObjectFn(entry.hostSocketPath, 'volume', volName);
          // Block any pre-existing host volume that is NOT hi0.managed=true;
          // allow already-managed volumes and non-existent volumes (after stamping them below).
          if (status === 'unmanaged') {
            entry.verifiedVolumes.set(volName, false);
          } else if (status === 'not_found') {
            await this.ensureManagedHostVolume(entry.hostSocketPath, volName);
            entry.verifiedVolumes.set(volName, true);
          } else {
            entry.verifiedVolumes.set(volName, true);
          }
        }
        entry.peekBuf = Buffer.alloc(0);
      }
      return;
    }

    entry.peekBuf = Buffer.alloc(0);
  }

  private async ensureManagedHostVolume(hostSocketPath: string, name: string): Promise<void> {
    const payload = Buffer.from(
      JSON.stringify({
        Name: name,
        Labels: { [HI0_DOCKER_MANAGED_LABEL_KEY]: HI0_DOCKER_MANAGED_LABEL_VALUE },
      }),
      'utf8',
    );
    await new Promise<void>((resolveCreate) => {
      const req = httpRequest(
        {
          socketPath: hostSocketPath,
          method: 'POST',
          path: '/volumes/create',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': String(payload.length),
          },
          timeout: 4_000,
        },
        (res) => {
          res.resume();
          res.once('end', () => resolveCreate());
        },
      );
      req.once('error', () => resolveCreate());
      req.once('timeout', () => {
        req.destroy();
        resolveCreate();
      });
      req.write(payload);
      req.end();
    });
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
    const verifiedObjects = new Map<string, boolean>();
    const verifiedVolumes = new Map<string, boolean>();
    const rewriter = new DockerRequestPathRewriter(
      () => ({
        ...this.getPathMapping(),
        isManagedVolume: (volName) => verifiedVolumes.get(volName) === true,
      }),
      () => {
        this.rewrittenCreates += 1;
      },
      (reason) => {
        const errBody = JSON.stringify({ message: reason });
        const errHttp = `HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(errBody)}\r\nConnection: close\r\n\r\n${errBody}`;
        this.sendFrame({ op: 'data', id: connId, b64: Buffer.from(errHttp, 'utf8').toString('base64') });
        this.closeUpstreamConn(connId, true);
      },
      {
        isManagedObject: (kind, id) => verifiedObjects.get(`${kind}:${id}`) === true,
      },
    );
    this.upstreamConns.set(connId, {
      socket: sock,
      hostSocketPath,
      rewriter,
      verifiedObjects,
      verifiedVolumes,
      queue: Promise.resolve(),
      peekBuf: Buffer.alloc(0),
    });
    if (this.stdinBackpressured) {
      sock.pause();
    }

    sock.on('data', (chunk: Buffer) => {
      const verdict = rewriter.inspectUpstreamResponse(chunk);
      this.sendFrame({ op: 'data', id: connId, b64: chunk.toString('base64') });
      if (verdict === 'reject') {
        this.closeUpstreamConn(connId, true);
      }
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
