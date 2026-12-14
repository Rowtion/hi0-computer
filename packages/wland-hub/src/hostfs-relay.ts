import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  renameSync,
  rmdirSync,
  statSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  utimesSync,
  writeSync,
  type Stats,
} from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPathEqualOrInside, normalizeComparablePath, realpathCanonical } from './platform.js';
import { expandUserPath, isSensitiveHostRoot, sanitizeMountName } from './space-config.js';
import type { GuestExecSpec } from './vm-driver.js';

const MAX_OPEN_HANDLES = 512;

function nearestExistingRealpath(candidate: string): string | null {
  let cur = resolve(candidate);
  for (let i = 0; i < 64; i += 1) {
    let lst: Stats | null = null;
    try {
      lst = lstatSync(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        return null;
      }
    }
    if (lst) {
      try {
        // If `cur` is a dangling symlink, realpathCanonical throws ENOENT -> fail closed (null)
        // rather than skipping past the dangling symlink to its parent directory.
        return realpathCanonical(cur);
      } catch {
        return null;
      }
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

/**
 * Kernel-accurate component-by-component symlink target confinement verifier.
 * Follows every existing intermediate symlink (up to 32 hops) BEFORE applying `..` segments,
 * blocking multi-hop lexical-cancellation jailbreaks (e.g. `a/b/up -> ../..` + `a/b/esc -> up/../outside`)
 * as well as post-rename depth shifts (`movedTree`).
 */
function verifySymlinkTargetConfinement(
  linkDirHostPath: string,
  rawTarget: string,
  realRoot: string,
  options?: {
    movedTree?: { srcRoot: string; dstRoot: string };
    virtualMountPrefix?: string;
  },
): boolean {
  if (!rawTarget || rawTarget.includes('\0') || /^[a-zA-Z]:/.test(rawTarget)) {
    return false;
  }

  const mapToDiskPath = (virtualPath: string): string | null => {
    const mt = options?.movedTree;
    if (!mt) return virtualPath;
    if (isPathEqualOrInside(virtualPath, mt.dstRoot)) {
      const rel = relative(mt.dstRoot, virtualPath);
      return rel ? resolve(mt.srcRoot, rel) : mt.srcRoot;
    }
    if (isPathEqualOrInside(virtualPath, mt.srcRoot)) {
      return null;
    }
    return virtualPath;
  };

  // Resolve linkDirHostPath into canonical segments inside realRoot
  if (!isPathEqualOrInside(linkDirHostPath, realRoot)) {
    return false;
  }
  const startRel = relative(realRoot, resolve(linkDirHostPath));
  const initParts = startRel && startRel !== '.' ? startRel.split(sep).filter(Boolean) : [];
  let relSegs: string[] = [];
  for (const part of initParts) {
    if (part === '.') continue;
    if (part === '..') {
      if (relSegs.length === 0) return false;
      relSegs.pop();
      continue;
    }
    const cand = join(realRoot, ...relSegs, part);
    const diskCand = mapToDiskPath(cand);
    if (diskCand && existsSync(diskCand)) {
      try {
        const lst = lstatSync(diskCand);
        if (lst.isSymbolicLink()) {
          const realCand = realpathCanonical(diskCand);
          if (!isPathEqualOrInside(realCand, realRoot)) return false;
          const r = relative(realRoot, realCand);
          relSegs = r && r !== '.' ? r.split(sep).filter(Boolean) : [];
          continue;
        }
        const realCand = realpathCanonical(diskCand);
        if (!isPathEqualOrInside(realCand, realRoot)) return false;
      } catch {
        return false;
      }
    }
    relSegs.push(part);
  }

  let normalizedTarget = rawTarget.replace(/\\/g, '/');
  if (normalizedTarget.startsWith('/')) {
    const vPrefix = options?.virtualMountPrefix;
    if (!vPrefix || !normalizedTarget.startsWith(vPrefix)) {
      return false;
    }
    relSegs = [];
    normalizedTarget = normalizedTarget.slice(vPrefix.length);
  }

  const queue = normalizedTarget.split('/');
  let hopsRemaining = 32;
  let stepsRemaining = 512;

  while (queue.length > 0) {
    stepsRemaining -= 1;
    if (stepsRemaining < 0) return false;
    const tok = queue.shift()!;
    if (!tok || tok === '.') continue;
    if (tok === '..') {
      if (relSegs.length === 0) {
        return false;
      }
      relSegs.pop();
      continue;
    }

    const candVirtual = join(realRoot, ...relSegs, tok);
    if (!isPathEqualOrInside(candVirtual, realRoot)) {
      return false;
    }
    const diskPath = mapToDiskPath(candVirtual);
    if (diskPath === null) {
      relSegs.push(tok);
      continue;
    }

    let lst: Stats | null = null;
    try {
      lst = lstatSync(diskPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        const ancestorReal = nearestExistingRealpath(dirname(diskPath));
        if (ancestorReal && !isPathEqualOrInside(ancestorReal, realRoot)) {
          return false;
        }
        relSegs.push(tok);
        continue;
      }
      return false;
    }

    if (lst.isSymbolicLink()) {
      hopsRemaining -= 1;
      if (hopsRemaining < 0) return false;
      let nestedRaw: string;
      try {
        nestedRaw = readlinkSync(diskPath);
      } catch {
        return false;
      }
      if (!nestedRaw || nestedRaw.includes('\0')) return false;
      const nestedClean = nestedRaw.replace(/\\/g, '/');
      if (nestedClean.startsWith('/')) {
        const vPrefix = options?.virtualMountPrefix;
        if (!vPrefix || !nestedClean.startsWith(vPrefix)) {
          return false;
        }
        relSegs = [];
        queue.unshift(...nestedClean.slice(vPrefix.length).split('/'));
      } else {
        queue.unshift(...nestedClean.split('/'));
      }
      continue;
    }

    try {
      const realCand = realpathCanonical(diskPath);
      if (!isPathEqualOrInside(realCand, realRoot)) {
        return false;
      }
      if (!options?.movedTree) {
        const r = relative(realRoot, realCand);
        relSegs = r && r !== '.' ? r.split(sep).filter(Boolean) : [];
      } else {
        relSegs.push(tok);
      }
    } catch {
      return false;
    }
  }

  const finalPath = resolve(realRoot, ...relSegs);
  if (!isPathEqualOrInside(finalPath, realRoot)) return false;
  if (!options?.movedTree) {
    const ancestor = nearestExistingRealpath(finalPath);
    if (ancestor && !isPathEqualOrInside(ancestor, realRoot)) return false;
  }
  return true;
}

/**
 * Prevent symlink + rename depth-shift jailbreak: verify that moving `srcHostPath`
 * to `dstHostPath` does not cause any symlink (either `srcHostPath` itself or any
 * symlink nested inside a moved directory) to resolve outside `rootHostPath`.
 */
function verifyRenameSymlinkSafety(
  srcHostPath: string,
  dstHostPath: string,
  rootHostPath: string,
): boolean {
  const realRoot = existsSync(rootHostPath) ? realpathCanonical(rootHostPath) : resolve(rootHostPath);
  const movedTree = { srcRoot: resolve(srcHostPath), dstRoot: resolve(dstHostPath) };
  const checkOneSymlink = (currentPath: string, futurePath: string): boolean => {
    try {
      const rawTarget = readlinkSync(currentPath);
      return verifySymlinkTargetConfinement(dirname(futurePath), rawTarget, realRoot, { movedTree });
    } catch {
      return false;
    }
  };
  try {
    const st = lstatSync(srcHostPath);
    if (st.isSymbolicLink()) {
      return checkOneSymlink(srcHostPath, dstHostPath);
    }
    if (!st.isDirectory()) return true;
    let budget = 4096;
    const walk = (curSrc: string, curDst: string): boolean => {
      if (budget <= 0) return false; // Fail closed on deeply nested huge trees
      const entries = readdirSync(curSrc, { withFileTypes: true });
      for (const entry of entries) {
        budget -= 1;
        if (budget < 0) return false;
        const s = join(curSrc, entry.name);
        const d = join(curDst, entry.name);
        if (entry.isSymbolicLink()) {
          if (!checkOneSymlink(s, d)) return false;
        } else if (entry.isDirectory()) {
          if (!walk(s, d)) return false;
        }
      }
      return true;
    };
    return walk(srcHostPath, dstHostPath);
  } catch {
    return false;
  }
}

export type HarnessRootSource = 'mcp_roots' | 'stdio_cwd' | 'http_header' | 'explicit';

export interface HarnessRootInput {
  uri?: string;
  path?: string;
  name?: string;
  readOnly?: boolean;
}

export interface HarnessRootEntry {
  mountName: string;
  hostPath: string;
  containerPath: string;
  name: string;
  source: HarnessRootSource;
  readOnly: boolean;
}

export interface HostFsSessionRecord {
  sessionId: string;
  client: string;
  userId: string;
  roots: HarnessRootEntry[];
  updatedAt: number;
}

export interface HostFsRelayStatus {
  running: boolean;
  mountpoint: string;
  activeRoots: HarnessRootEntry[];
  sessionCount: number;
  opCount: number;
  lastError: string | null;
}

// Linux <asm-generic/fcntl.h> flags (identical on x86_64 and arm64)
const LINUX_O_ACCMODE = 0x3;
const LINUX_O_WRONLY = 0x1;
const LINUX_O_RDWR = 0x2;
const LINUX_O_CREAT = 0o100;
const LINUX_O_EXCL = 0o200;
const LINUX_O_TRUNC = 0o1000;
const LINUX_O_APPEND = 0o2000;

const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;
const S_IFREG = 0o100000;
const S_IFLNK = 0o120000;

const ROOT_INO = 1;
const DEFAULT_GUEST_UID = 1000;
const DEFAULT_GUEST_GID = 1000;

/**
 * Convert an MCP `file://` root URI or raw path string into a host filesystem path.
 */
export function parseMcpRootUriToHostPath(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^file:\/\//i.test(trimmed)) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return null;
    }
  }
  return expandUserPath(trimmed);
}

/**
 * Validate a candidate harness root directory against existence and Hi0's
 * non-negotiable sensitive root guardrails (`~/.ssh`, `~/Library/Keychains`, `~`, `/`, etc.).
 */
export function validateHarnessRootPath(
  rawPathOrUri: string,
  options?: { platform?: NodeJS.Platform; homeDir?: string; env?: NodeJS.ProcessEnv },
): string | null {
  const hostPath = parseMcpRootUriToHostPath(rawPathOrUri);
  if (!hostPath) return null;
  const resolved = resolve(hostPath);
  if (isSensitiveHostRoot(resolved, options)) return null;
  if (!existsSync(resolved)) return null;
  let real: string;
  try {
    real = realpathCanonical(resolved);
    if (!statSync(real).isDirectory()) return null;
  } catch {
    return null;
  }
  if (isSensitiveHostRoot(real, options)) return null;
  return real;
}

function translateLinuxOpenFlags(linuxFlags: number, readOnly: boolean): number {
  const acc = linuxFlags & LINUX_O_ACCMODE;
  if (readOnly && (acc === LINUX_O_WRONLY || acc === LINUX_O_RDWR || (linuxFlags & (LINUX_O_CREAT | LINUX_O_TRUNC | LINUX_O_APPEND)))) {
    throw Object.assign(new Error('Read-only root'), { code: 'EROFS' });
  }
  let flags =
    acc === LINUX_O_WRONLY
      ? fsConstants.O_WRONLY
      : acc === LINUX_O_RDWR
        ? fsConstants.O_RDWR
        : fsConstants.O_RDONLY;
  if (linuxFlags & LINUX_O_CREAT) flags |= fsConstants.O_CREAT;
  if (linuxFlags & LINUX_O_EXCL) flags |= fsConstants.O_EXCL;
  if (linuxFlags & LINUX_O_TRUNC) flags |= fsConstants.O_TRUNC;
  if (linuxFlags & LINUX_O_APPEND) flags |= fsConstants.O_APPEND;
  return flags;
}

function mapNodeErrorToErrno(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (typeof code === 'string' && code) return code;
  return 'EIO';
}

function formatGuestMode(st: Stats, readOnly: boolean): number {
  const ftype = st.mode & S_IFMT;
  let perms = st.mode & 0o777;
  if (ftype === S_IFLNK) {
    return S_IFLNK | 0o777;
  }
  // Unified guiuser (uid 1000, gid 1000) shares owner rwx semantics
  const ownerRwx = (perms >> 6) & 0o7;
  perms = (ownerRwx << 6) | (ownerRwx << 3) | (ownerRwx & 0o5);
  if (readOnly) {
    perms &= ~0o222;
  }
  return ftype | perms;
}

function statsToFuseAttr(ino: number, st: Stats, readOnly: boolean): Record<string, number> {
  return {
    ino,
    size: st.size,
    blocks: Math.ceil(st.size / 512),
    atimeMs: Math.floor(st.atimeMs),
    mtimeMs: Math.floor(st.mtimeMs),
    ctimeMs: Math.floor(st.ctimeMs),
    mode: formatGuestMode(st, readOnly),
    nlink: Math.max(1, st.nlink || 1),
    uid: DEFAULT_GUEST_UID,
    gid: DEFAULT_GUEST_GID,
    rdev: 0,
    blksize: 4096,
  };
}

interface InodeNode {
  ino: number;
  rootMountName: string;
  rootHostPath: string;
  relPath: string; // POSIX relative path inside rootHostPath ("" for root dir itself)
}

interface OpenFileHandle {
  fh: number;
  fd: number;
  ino: number;
  rootHostPath: string;
  readOnly: boolean;
}

export interface HostFsRelayManagerOptions {
  mountpoint?: string;
  platform?: NodeJS.Platform;
  buildRelaySpawnSpec?: () => GuestExecSpec | null;
  log?: (msg: string) => void;
  maxSessions?: number;
  maxRootsPerSession?: number;
  sessionTtlMs?: number;
  maxCachedInodes?: number;
}

/**
 * Hub-side Scoped HostFS Relay.
 *
 * Maintains per-MCP-session workspace roots declared by external Agent Harnesses
 * (`roots/list` or stdio `cwd`), and serves ONLY those active roots over stdin/stdout
 * NDJSON RPC to the container's `hi0_hostfs_fuse.py` FUSE daemon.
 *
 * Guarantees:
 * - Zero container restart when switching or connecting projects.
 * - Strict anti-jailbreak: container `shell_exec` and GUI apps physically cannot
 *   access or symlink-escape outside the connecting harness's declared roots.
 */
export class HostFsRelayManager {
  readonly mountpoint: string;
  private readonly hostPlatform: NodeJS.Platform;
  private readonly buildRelaySpawnSpec?: () => GuestExecSpec | null;
  private readonly log: (msg: string) => void;
  private readonly maxSessions: number;
  private readonly maxRootsPerSession: number;
  private readonly sessionTtlMs: number;
  private readonly maxCachedInodes: number;

  private sessions = new Map<string, HostFsSessionRecord>();
  private activeRootsByMount = new Map<string, HarnessRootEntry>();
  private activeRootsByHost = new Map<string, HarnessRootEntry>();

  private nextIno = 2;
  private inodes = new Map<number, InodeNode>();
  private pathToIno = new Map<string, number>();
  private nextFh = 1;
  private openHandles = new Map<number, OpenFileHandle>();

  private child: ChildProcessWithoutNullStreams | null = null;
  private startPromise: Promise<boolean> | null = null;
  private running = false;
  private stdoutBuf = '';
  private opCount = 0;
  private lastError: string | null = null;
  private generation = 1;

  constructor(options: HostFsRelayManagerOptions = {}) {
    this.mountpoint = options.mountpoint?.trim() || '/host';
    this.hostPlatform = options.platform ?? process.platform;
    this.buildRelaySpawnSpec = options.buildRelaySpawnSpec;
    this.log = options.log ?? (() => {});
    this.maxSessions = Math.max(1, options.maxSessions ?? 64);
    this.maxRootsPerSession = Math.max(1, options.maxRootsPerSession ?? 16);
    this.sessionTtlMs = Math.max(1_000, options.sessionTtlMs ?? 6 * 60 * 60 * 1000);
    this.maxCachedInodes = Math.max(256, options.maxCachedInodes ?? 20_000);
  }

  touchSession(sessionId: string): void {
    const rec = this.sessions.get(sessionId.trim());
    if (rec) {
      rec.updatedAt = Date.now();
    }
  }

  pruneExpiredSessions(now = Date.now()): number {
    let removed = 0;
    for (const [sid, rec] of Array.from(this.sessions.entries())) {
      if (now - rec.updatedAt > this.sessionTtlMs) {
        this.sessions.delete(sid);
        removed += 1;
      }
    }
    if (removed > 0) {
      this.rebuildActiveRoots();
    }
    return removed;
  }

  getStatus(): HostFsRelayStatus {
    this.pruneExpiredSessions();
    return {
      running: this.running,
      mountpoint: this.mountpoint,
      activeRoots: this.getActiveRoots(),
      sessionCount: this.sessions.size,
      opCount: this.opCount,
      lastError: this.lastError,
    };
  }

  getActiveRoots(): HarnessRootEntry[] {
    this.pruneExpiredSessions();
    return Array.from(this.activeRootsByMount.values()).map((r) => ({ ...r }));
  }

  getSessionRoots(sessionId: string): HarnessRootEntry[] {
    this.pruneExpiredSessions();
    const rec = this.sessions.get(sessionId);
    return rec ? rec.roots.map((r) => ({ ...r })) : [];
  }

  listSessions(): HostFsSessionRecord[] {
    this.pruneExpiredSessions();
    return Array.from(this.sessions.values()).map((s) => ({
      ...s,
      roots: s.roots.map((r) => ({ ...r })),
    }));
  }

  /**
   * Register or replace the declared workspace roots for an external MCP session.
   * Immediately updates the live FUSE namespace (0ms, zero container restart).
   */
  setSessionRoots(
    sessionId: string,
    inputs: readonly HarnessRootInput[],
    meta?: { client?: string; userId?: string; source?: HarnessRootSource },
  ): HarnessRootEntry[] {
    this.pruneExpiredSessions();
    const cleanSid = sessionId.trim();
    if (!cleanSid) return [];
    const source: HarnessRootSource = meta?.source ?? 'mcp_roots';
    const seenReal = new Set<string>();
    const validated: Array<{ hostPath: string; name: string; readOnly: boolean; source: HarnessRootSource }> = [];

    for (const item of inputs) {
      if (validated.length >= this.maxRootsPerSession) break;
      const raw = (item.uri ?? item.path ?? '').trim();
      if (!raw) continue;
      const realHost = validateHarnessRootPath(raw);
      if (!realHost) continue;
      const norm = normalizeComparablePath(realHost);
      if (seenReal.has(norm)) continue;
      seenReal.add(norm);
      validated.push({
        hostPath: realHost,
        name: (item.name ?? '').trim() || basename(realHost) || 'workspace',
        readOnly: Boolean(item.readOnly),
        source,
      });
    }

    if (validated.length === 0) {
      this.clearSessionRoots(cleanSid);
      return [];
    }

    // Evict oldest session if over cap
    if (!this.sessions.has(cleanSid) && this.sessions.size >= this.maxSessions) {
      let oldestSid: string | null = null;
      let oldestAt = Infinity;
      for (const [sid, rec] of this.sessions.entries()) {
        if (rec.updatedAt < oldestAt) {
          oldestAt = rec.updatedAt;
          oldestSid = sid;
        }
      }
      if (oldestSid) this.sessions.delete(oldestSid);
    }

    const prevRecord = this.sessions.get(cleanSid);
    // Preserve stable mountNames across sessions for identical host paths
    const tempEntries: HarnessRootEntry[] = validated.map((v) => {
      const existing = this.activeRootsByHost.get(normalizeComparablePath(v.hostPath));
      const mountName = existing?.mountName ?? this.allocateMountName(v.name, v.hostPath);
      return {
        mountName,
        hostPath: v.hostPath,
        containerPath: `${this.mountpoint}/${mountName}`,
        name: v.name,
        source: v.source,
        readOnly: v.readOnly,
      };
    });

    this.sessions.set(cleanSid, {
      sessionId: cleanSid,
      client: meta?.client || prevRecord?.client || 'mcp-client',
      userId: meta?.userId || prevRecord?.userId || 'agent',
      roots: tempEntries,
      updatedAt: Date.now(),
    });

    this.rebuildActiveRoots();

    if (this.activeRootsByMount.size > 0 && this.buildRelaySpawnSpec && !this.running && !this.startPromise) {
      void this.ensureStarted().catch(() => false);
    }

    return tempEntries.map((e) => ({ ...e }));
  }

  clearSessionRoots(sessionId: string): boolean {
    const existed = this.sessions.delete(sessionId.trim());
    if (existed) {
      this.rebuildActiveRoots();
    }
    return existed;
  }

  private allocateMountName(preferredName: string, hostPath: string): string {
    const base = sanitizeMountName(preferredName || basename(hostPath) || 'project');
    const normHost = normalizeComparablePath(hostPath);
    const existing = this.activeRootsByMount.get(base);
    if (!existing || normalizeComparablePath(existing.hostPath) === normHost) {
      return base;
    }
    for (let i = 2; i <= 99; i += 1) {
      const candidate = `${base}-${i}`;
      const cur = this.activeRootsByMount.get(candidate);
      if (!cur || normalizeComparablePath(cur.hostPath) === normHost) {
        return candidate;
      }
    }
    return `${base}-${Date.now().toString(36).slice(-4)}`;
  }

  private rebuildActiveRoots(): void {
    const nextByMount = new Map<string, HarnessRootEntry>();
    const nextByHost = new Map<string, HarnessRootEntry>();
    const mountOwners = new Map<string, string>(); // mountName -> normHost

    for (const session of this.sessions.values()) {
      for (const r of session.roots) {
        const normHost = normalizeComparablePath(r.hostPath);
        const existingHost = nextByHost.get(normHost);
        if (existingHost) {
          // If ANY active session grants rw, or keep readOnly only if ALL sessions are readOnly
          if (!r.readOnly) {
            existingHost.readOnly = false;
          }
          continue;
        }
        let mountName = r.mountName;
        const owner = mountOwners.get(mountName);
        if (owner && owner !== normHost) {
          let i = 2;
          while (mountOwners.has(`${r.mountName}-${i}`)) i += 1;
          mountName = `${r.mountName}-${i}`;
        }
        mountOwners.set(mountName, normHost);
        const entry: HarnessRootEntry = {
          ...r,
          mountName,
          containerPath: `${this.mountpoint}/${mountName}`,
        };
        nextByMount.set(mountName, entry);
        nextByHost.set(normHost, entry);
      }
    }

    // Revoke open handles & inodes belonging to roots that are no longer active
    for (const [fh, handle] of Array.from(this.openHandles.entries())) {
      if (!nextByHost.has(normalizeComparablePath(handle.rootHostPath))) {
        try {
          closeSync(handle.fd);
        } catch {
          // Ignore
        }
        this.openHandles.delete(fh);
      }
    }
    for (const [ino, node] of Array.from(this.inodes.entries())) {
      if (!nextByHost.has(normalizeComparablePath(node.rootHostPath))) {
        this.inodes.delete(ino);
        this.pathToIno.delete(this.inodeKey(node.rootMountName, node.relPath));
      }
    }

    this.activeRootsByMount = nextByMount;
    this.activeRootsByHost = nextByHost;
    this.generation += 1;
  }

  private isCaseInsensitiveHost(): boolean {
    return this.hostPlatform === 'darwin' || this.hostPlatform === 'win32';
  }

  private foldRelForKey(value: string): string {
    const nfc = value.normalize('NFC');
    return this.isCaseInsensitiveHost() ? nfc.toLowerCase() : nfc;
  }

  private inodeKey(rootMountName: string, relPath: string): string {
    return `${this.foldRelForKey(rootMountName)}\0${this.foldRelForKey(relPath)}`;
  }

  private getOrCreateInode(root: HarnessRootEntry, relPath: string): number {
    const cleanRel = relPath.replace(/^\/+|\/+$/g, '');
    const key = this.inodeKey(root.mountName, cleanRel);
    const existing = this.pathToIno.get(key);
    if (existing !== undefined) {
      const node = this.inodes.get(existing);
      if (node && normalizeComparablePath(node.rootHostPath) === normalizeComparablePath(root.hostPath)) {
        return existing;
      }
    }
    const ino = this.nextIno++;
    this.inodes.set(ino, {
      ino,
      rootMountName: root.mountName,
      rootHostPath: root.hostPath,
      relPath: cleanRel,
    });
    this.pathToIno.set(key, ino);
    if (this.inodes.size > this.maxCachedInodes) {
      const pinnedInos = new Set<number>();
      for (const h of this.openHandles.values()) pinnedInos.add(h.ino);
      const targetSize = Math.floor(this.maxCachedInodes * 0.8);
      for (const [oldIno, oldNode] of this.inodes.entries()) {
        if (this.inodes.size <= targetSize) break;
        if (oldNode.relPath === '' || pinnedInos.has(oldIno)) continue;
        this.inodes.delete(oldIno);
        this.pathToIno.delete(this.inodeKey(oldNode.rootMountName, oldNode.relPath));
      }
    }
    return ino;
  }

  /**
   * Resolve an inode to its real, jail-checked host path.
   * Rejects any path or symlink whose resolved location escapes the active root.
   */
  private resolveActiveNode(
    ino: number,
    options: { followFinalSymlink?: boolean } = {},
  ): { root: HarnessRootEntry; node: InodeNode; hostPath: string } | null {
    const node = this.inodes.get(ino);
    if (!node) return null;
    const root = this.activeRootsByMount.get(node.rootMountName);
    if (!root || normalizeComparablePath(root.hostPath) !== normalizeComparablePath(node.rootHostPath)) {
      return null;
    }
    const candidate = node.relPath ? resolve(root.hostPath, node.relPath) : root.hostPath;
    if (!isPathEqualOrInside(candidate, root.hostPath)) {
      return null;
    }
    if (node.relPath) {
      const ancestor = nearestExistingRealpath(dirname(candidate));
      if (!ancestor || !isPathEqualOrInside(ancestor, root.hostPath)) {
        return null;
      }
    }
    if (options.followFinalSymlink) {
      let lst: Stats;
      try {
        lst = lstatSync(candidate);
      } catch {
        return null;
      }
      if (lst.isSymbolicLink()) {
        try {
          const rawLink = readlinkSync(candidate);
          const vPrefix = `${this.mountpoint}/${root.mountName}/`;
          if (
            !verifySymlinkTargetConfinement(dirname(candidate), rawLink, root.hostPath, {
              virtualMountPrefix: vPrefix,
            })
          ) {
            return null;
          }
          const realTarget = realpathCanonical(candidate);
          if (!isPathEqualOrInside(realTarget, root.hostPath)) {
            return null;
          }
          return { root, node, hostPath: realTarget };
        } catch {
          // Dangling or unreadable symlink MUST fail closed instead of falling through
          return null;
        }
      }
      try {
        const realTarget = realpathCanonical(candidate);
        if (!isPathEqualOrInside(realTarget, root.hostPath)) {
          return null;
        }
      } catch {
        return null;
      }
    }
    return { root, node, hostPath: candidate };
  }

  private resolveChildPath(
    parentIno: number,
    name: string,
  ): { root: HarnessRootEntry; relPath: string; hostPath: string } | { errno: string } {
    if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\0')) {
      return { errno: 'EINVAL' };
    }
    if (parentIno === ROOT_INO) {
      const root = this.activeRootsByMount.get(name);
      if (!root) return { errno: 'ENOENT' };
      return { root, relPath: '', hostPath: root.hostPath };
    }
    const parent = this.resolveActiveNode(parentIno, { followFinalSymlink: true });
    if (!parent) return { errno: 'ENOENT' };
    const relPath = parent.node.relPath ? `${parent.node.relPath}/${name}` : name;
    const hostPath = resolve(parent.root.hostPath, relPath);
    if (!isPathEqualOrInside(hostPath, parent.root.hostPath)) {
      return { errno: 'EACCES' };
    }
    try {
      const realParent = realpathCanonical(dirname(hostPath));
      if (!isPathEqualOrInside(realParent, parent.root.hostPath)) {
        return { errno: 'EACCES' };
      }
    } catch (err) {
      return { errno: mapNodeErrorToErrno(err) };
    }
    return { root: parent.root, relPath, hostPath };
  }

  /**
   * Handle a single FUSE RPC request from `hi0_hostfs_fuse.py`.
   * Exposed publicly so unit tests can exercise every syscall & anti-jailbreak check directly.
   */
  handleRpcRequest(op: string, params: Record<string, unknown>): Record<string, unknown> {
    this.opCount += 1;
    try {
      if (op === 'getattr') {
        const ino = Number(params.ino);
        if (ino === ROOT_INO) {
          const now = Date.now();
          return {
            ok: true,
            attr: {
              ino: ROOT_INO,
              size: 0,
              blocks: 0,
              atimeMs: now,
              mtimeMs: now,
              ctimeMs: now,
              mode: S_IFDIR | 0o555,
              nlink: 2 + this.activeRootsByMount.size,
              uid: DEFAULT_GUEST_UID,
              gid: DEFAULT_GUEST_GID,
              rdev: 0,
              blksize: 4096,
            },
          };
        }
        const resolved = this.resolveActiveNode(ino);
        if (!resolved) return { ok: false, errno: 'ENOENT' };
        const st = lstatSync(resolved.hostPath);
        return { ok: true, attr: statsToFuseAttr(ino, st, resolved.root.readOnly) };
      }

      if (op === 'lookup') {
        const parent = Number(params.parent);
        const name = String(params.name ?? '');
        const child = this.resolveChildPath(parent, name);
        if ('errno' in child) return { ok: false, errno: child.errno };
        const st = lstatSync(child.hostPath);
        const ino = this.getOrCreateInode(child.root, child.relPath);
        return {
          ok: true,
          generation: this.generation,
          attr: statsToFuseAttr(ino, st, child.root.readOnly),
        };
      }

      if (op === 'readdir') {
        const ino = Number(params.ino);
        if (ino === ROOT_INO) {
          const entries: Array<{ ino: number; mode: number; name: string }> = [
            { ino: ROOT_INO, mode: S_IFDIR | 0o555, name: '.' },
            { ino: ROOT_INO, mode: S_IFDIR | 0o555, name: '..' },
          ];
          for (const root of this.activeRootsByMount.values()) {
            const childIno = this.getOrCreateInode(root, '');
            entries.push({
              ino: childIno,
              mode: S_IFDIR | (root.readOnly ? 0o555 : 0o775),
              name: root.mountName,
            });
          }
          return { ok: true, entries };
        }
        const resolved = this.resolveActiveNode(ino, { followFinalSymlink: true });
        if (!resolved) return { ok: false, errno: 'ENOENT' };
        const dirEntries = readdirSync(resolved.hostPath, { withFileTypes: true });
        const entries: Array<{ ino: number; mode: number; name: string }> = [
          { ino, mode: S_IFDIR | 0o775, name: '.' },
          { ino: ROOT_INO, mode: S_IFDIR | 0o775, name: '..' },
        ];
        for (const d of dirEntries) {
          const childRel = resolved.node.relPath ? `${resolved.node.relPath}/${d.name}` : d.name;
          const childIno = this.getOrCreateInode(resolved.root, childRel);
          const mode = d.isDirectory()
            ? S_IFDIR | 0o775
            : d.isSymbolicLink()
              ? S_IFLNK | 0o777
              : S_IFREG | 0o664;
          entries.push({ ino: childIno, mode, name: d.name });
        }
        return { ok: true, entries };
      }

      if (op === 'open') {
        if (this.openHandles.size >= MAX_OPEN_HANDLES) {
          return { ok: false, errno: 'EMFILE' };
        }
        const ino = Number(params.ino);
        const flags = Number(params.flags ?? 0);
        const resolved = this.resolveActiveNode(ino, { followFinalSymlink: true });
        if (!resolved) return { ok: false, errno: 'EACCES' };
        // Explicitly reject dangling or escaping symlinks before opening
        let openPath = resolved.hostPath;
        try {
          const lst = lstatSync(resolved.hostPath);
          if (lst.isSymbolicLink()) {
            const realTarget = realpathCanonical(resolved.hostPath);
            if (!isPathEqualOrInside(realTarget, resolved.root.hostPath)) {
              return { ok: false, errno: 'EACCES' };
            }
            openPath = realTarget;
          }
          if (fsConstants.O_NOFOLLOW === undefined && lstatSync(openPath).isSymbolicLink()) {
            return { ok: false, errno: 'ELOOP' };
          }
        } catch (err) {
          return { ok: false, errno: mapNodeErrorToErrno(err) };
        }
        const nodeFlags =
          translateLinuxOpenFlags(flags, resolved.root.readOnly) | (fsConstants.O_NOFOLLOW ?? 0);
        const fd = openSync(openPath, nodeFlags);
        const fh = this.nextFh++;
        this.openHandles.set(fh, {
          fh,
          fd,
          ino,
          rootHostPath: resolved.root.hostPath,
          readOnly: resolved.root.readOnly || (flags & 3) === 0,
        });
        return { ok: true, fh };
      }

      if (op === 'create') {
        if (this.openHandles.size >= MAX_OPEN_HANDLES) {
          return { ok: false, errno: 'EMFILE' };
        }
        const parent = Number(params.parent);
        if (parent === ROOT_INO) return { ok: false, errno: 'EROFS' };
        const name = String(params.name ?? '');
        const flags = Number(params.flags ?? 0);
        const mode = Number(params.mode ?? 0o664) & 0o777;
        const child = this.resolveChildPath(parent, name);
        if ('errno' in child) return { ok: false, errno: child.errno };
        if (child.root.readOnly) return { ok: false, errno: 'EROFS' };
        // Anti-jailbreak: NEVER follow a symlink on O_CREAT that points outside the root OR is dangling
        let existingStat: Stats | null = null;
        try {
          existingStat = lstatSync(child.hostPath);
        } catch (err) {
          const code = mapNodeErrorToErrno(err);
          if (code !== 'ENOENT') {
            return { ok: false, errno: 'EACCES' };
          }
        }
        let targetPath = child.hostPath;
        if (existingStat?.isSymbolicLink()) {
          // If realpath fails (e.g. dangling symlink), ALWAYS fail closed with EACCES!
          let realTarget: string;
          try {
            realTarget = realpathCanonical(child.hostPath);
          } catch {
            return { ok: false, errno: 'EACCES' };
          }
          if (!isPathEqualOrInside(realTarget, child.root.hostPath)) {
            return { ok: false, errno: 'EACCES' };
          }
          targetPath = realTarget;
          if (fsConstants.O_NOFOLLOW === undefined && lstatSync(targetPath).isSymbolicLink()) {
            return { ok: false, errno: 'ELOOP' };
          }
        }
        const nodeFlags =
          translateLinuxOpenFlags(flags | LINUX_O_CREAT, false) | (fsConstants.O_NOFOLLOW ?? 0);
        const fd = openSync(targetPath, nodeFlags, mode || 0o664);
        const st = fstatSync(fd);
        const ino = this.getOrCreateInode(child.root, child.relPath);
        const fh = this.nextFh++;
        this.openHandles.set(fh, {
          fh,
          fd,
          ino,
          rootHostPath: child.root.hostPath,
          readOnly: false,
        });
        return {
          ok: true,
          fh,
          generation: this.generation,
          attr: statsToFuseAttr(ino, st, false),
        };
      }

      if (op === 'read') {
        const fh = Number(params.fh);
        const offset = Math.max(0, Number(params.offset ?? 0));
        const size = Math.max(0, Math.min(Number(params.size ?? 0), 262_144));
        const handle = this.openHandles.get(fh);
        if (!handle) return { ok: false, errno: 'EBADF' };
        const buf = Buffer.allocUnsafe(size);
        const bytesRead = readSync(handle.fd, buf, 0, size, offset);
        return { ok: true, dataB64: buf.subarray(0, bytesRead).toString('base64') };
      }

      if (op === 'write') {
        const fh = Number(params.fh);
        const offset = Math.max(0, Number(params.offset ?? 0));
        const dataB64 = String(params.dataB64 ?? '');
        const handle = this.openHandles.get(fh);
        if (!handle) return { ok: false, errno: 'EBADF' };
        if (handle.readOnly) return { ok: false, errno: 'EROFS' };
        const buf = Buffer.from(dataB64, 'base64');
        const written = writeSync(handle.fd, buf, 0, buf.length, offset);
        return { ok: true, written };
      }

      if (op === 'release') {
        const fh = Number(params.fh);
        const handle = this.openHandles.get(fh);
        if (handle) {
          this.openHandles.delete(fh);
          try {
            closeSync(handle.fd);
          } catch {
            // Ignore
          }
        }
        return { ok: true };
      }

      if (op === 'setattr') {
        const ino = Number(params.ino);
        if (ino === ROOT_INO) return { ok: false, errno: 'EROFS' };
        const baseNode = this.resolveActiveNode(ino, { followFinalSymlink: false });
        if (!baseNode) return { ok: false, errno: 'EACCES' };
        if (baseNode.root.readOnly) return { ok: false, errno: 'EROFS' };
        let targetHostPath = baseNode.hostPath;
        try {
          const lst = lstatSync(baseNode.hostPath);
          if (lst.isSymbolicLink()) {
            const resolved = this.resolveActiveNode(ino, { followFinalSymlink: true });
            if (!resolved || lstatSync(resolved.hostPath).isSymbolicLink()) {
              return { ok: false, errno: 'EACCES' };
            }
            targetHostPath = resolved.hostPath;
          }
        } catch {
          return { ok: false, errno: 'ENOENT' };
        }
        if (typeof params.size === 'number') {
          if (typeof params.fh === 'number') {
            const fh = this.openHandles.get(params.fh);
            if (!fh || fh.ino !== ino) {
              return { ok: false, errno: 'EBADF' };
            }
            if (fh.readOnly) {
              return { ok: false, errno: 'EROFS' };
            }
            ftruncateSync(fh.fd, Math.max(0, params.size));
          } else {
            truncateSync(targetHostPath, Math.max(0, params.size));
          }
        }
        if (typeof params.mode === 'number') {
          chmodSync(targetHostPath, params.mode & 0o777);
        }
        if (
          typeof params.atimeMs === 'number' ||
          typeof params.mtimeMs === 'number' ||
          params.atimeNow === true ||
          params.mtimeNow === true
        ) {
          const cur = statSync(targetHostPath);
          const nowSec = Date.now() / 1000;
          const atime = params.atimeNow === true
            ? nowSec
            : typeof params.atimeMs === 'number'
              ? params.atimeMs / 1000
              : cur.atimeMs / 1000;
          const mtime = params.mtimeNow === true
            ? nowSec
            : typeof params.mtimeMs === 'number'
              ? params.mtimeMs / 1000
              : cur.mtimeMs / 1000;
          utimesSync(targetHostPath, atime, mtime);
        }
        const st = lstatSync(targetHostPath);
        return { ok: true, attr: statsToFuseAttr(ino, st, baseNode.root.readOnly) };
      }

      if (op === 'mkdir') {
        const parent = Number(params.parent);
        if (parent === ROOT_INO) return { ok: false, errno: 'EROFS' };
        const name = String(params.name ?? '');
        const mode = Number(params.mode ?? 0o775) & 0o777;
        const child = this.resolveChildPath(parent, name);
        if ('errno' in child) return { ok: false, errno: child.errno };
        if (child.root.readOnly) return { ok: false, errno: 'EROFS' };
        mkdirSync(child.hostPath, { mode: mode || 0o775 });
        const st = lstatSync(child.hostPath);
        const ino = this.getOrCreateInode(child.root, child.relPath);
        return {
          ok: true,
          generation: this.generation,
          attr: statsToFuseAttr(ino, st, false),
        };
      }

      if (op === 'unlink') {
        const parent = Number(params.parent);
        if (parent === ROOT_INO) return { ok: false, errno: 'EROFS' };
        const name = String(params.name ?? '');
        const child = this.resolveChildPath(parent, name);
        if ('errno' in child) return { ok: false, errno: child.errno };
        if (child.root.readOnly) return { ok: false, errno: 'EROFS' };
        unlinkSync(child.hostPath);
        return { ok: true };
      }

      if (op === 'rmdir') {
        const parent = Number(params.parent);
        if (parent === ROOT_INO) return { ok: false, errno: 'EROFS' };
        const name = String(params.name ?? '');
        const child = this.resolveChildPath(parent, name);
        if ('errno' in child) return { ok: false, errno: child.errno };
        if (child.root.readOnly) return { ok: false, errno: 'EROFS' };
        rmdirSync(child.hostPath);
        return { ok: true };
      }

      if (op === 'rename') {
        const parent = Number(params.parent);
        const newParent = Number(params.newParent);
        if (parent === ROOT_INO || newParent === ROOT_INO) return { ok: false, errno: 'EROFS' };
        const src = this.resolveChildPath(parent, String(params.name ?? ''));
        if ('errno' in src) return { ok: false, errno: src.errno };
        const dst = this.resolveChildPath(newParent, String(params.newName ?? ''));
        if ('errno' in dst) return { ok: false, errno: dst.errno };
        if (src.root.readOnly || dst.root.readOnly) return { ok: false, errno: 'EROFS' };
        if (normalizeComparablePath(src.root.hostPath) !== normalizeComparablePath(dst.root.hostPath)) {
          return { ok: false, errno: 'EXDEV' };
        }
        if (!verifyRenameSymlinkSafety(src.hostPath, dst.hostPath, dst.root.hostPath)) {
          return { ok: false, errno: 'EACCES' };
        }
        renameSync(src.hostPath, dst.hostPath);
        // Evict any overwritten destination inode, then cascade-update src and all nested child inodes
        const dstKey = this.inodeKey(dst.root.mountName, dst.relPath);
        const overwrittenIno = this.pathToIno.get(dstKey);
        if (overwrittenIno !== undefined) {
          this.pathToIno.delete(dstKey);
          this.inodes.delete(overwrittenIno);
        }
        const srcFolded = this.foldRelForKey(src.relPath);
        const srcPrefixFolded = `${srcFolded}/`;
        const mountFolded = this.foldRelForKey(src.root.mountName);
        const updates: Array<{ ino: number; oldKey: string; newRel: string }> = [];
        for (const [ino, node] of this.inodes.entries()) {
          if (this.foldRelForKey(node.rootMountName) !== mountFolded) continue;
          const nodeFolded = this.foldRelForKey(node.relPath);
          if (nodeFolded === srcFolded) {
            updates.push({
              ino,
              oldKey: this.inodeKey(node.rootMountName, node.relPath),
              newRel: dst.relPath,
            });
          } else if (nodeFolded.startsWith(srcPrefixFolded)) {
            const slashIdx = node.relPath.indexOf('/', Math.max(0, src.relPath.length - 1));
            const tail = slashIdx !== -1 ? node.relPath.slice(slashIdx + 1) : node.relPath.slice(src.relPath.length + 1);
            updates.push({
              ino,
              oldKey: this.inodeKey(node.rootMountName, node.relPath),
              newRel: `${dst.relPath}/${tail}`,
            });
          }
        }
        for (const u of updates) {
          this.pathToIno.delete(u.oldKey);
        }
        for (const u of updates) {
          const node = this.inodes.get(u.ino);
          if (node) {
            node.relPath = u.newRel;
            this.pathToIno.set(this.inodeKey(node.rootMountName, u.newRel), u.ino);
          }
        }
        return { ok: true };
      }

      if (op === 'readlink') {
        const ino = Number(params.ino);
        const resolved = this.resolveActiveNode(ino);
        if (!resolved) return { ok: false, errno: 'ENOENT' };
        const rawTarget = readlinkSync(resolved.hostPath);
        const vPrefix = `${this.mountpoint}/${resolved.root.mountName}/`;
        if (
          !verifySymlinkTargetConfinement(dirname(resolved.hostPath), rawTarget, resolved.root.hostPath, {
            virtualMountPrefix: vPrefix,
          })
        ) {
          return { ok: false, errno: 'EACCES' };
        }
        // Never leak absolute host paths outside the root
        const resolvedTarget = resolve(dirname(resolved.hostPath), rawTarget);
        if (!isPathEqualOrInside(resolvedTarget, resolved.root.hostPath)) {
          return { ok: false, errno: 'EACCES' };
        }
        const safeRel = relative(dirname(resolved.hostPath), resolvedTarget).split(sep).join('/');
        return { ok: true, target: safeRel || '.' };
      }

      if (op === 'symlink') {
        const parent = Number(params.parent);
        if (parent === ROOT_INO) return { ok: false, errno: 'EROFS' };
        const name = String(params.name ?? '');
        const target = String(params.target ?? '');
        const child = this.resolveChildPath(parent, name);
        if ('errno' in child) return { ok: false, errno: child.errno };
        if (child.root.readOnly) return { ok: false, errno: 'EROFS' };
        const vPrefix = `${this.mountpoint}/${child.root.mountName}/`;
        // Strictly block symlinks (including multi-hop lexical-cancellation symlinks) that point outside the root boundary
        if (
          !verifySymlinkTargetConfinement(dirname(child.hostPath), target, child.root.hostPath, {
            virtualMountPrefix: vPrefix,
          })
        ) {
          return { ok: false, errno: 'EACCES' };
        }
        if (target.startsWith('/')) {
          if (!target.startsWith(vPrefix)) {
            return { ok: false, errno: 'EACCES' };
          }
          const targetHost = resolve(child.root.hostPath, target.slice(vPrefix.length));
          if (!isPathEqualOrInside(targetHost, child.root.hostPath)) {
            return { ok: false, errno: 'EACCES' };
          }
          const relLink = relative(dirname(child.hostPath), targetHost).split(sep).join('/');
          const isDirTarget = existsSync(targetHost) && statSync(targetHost).isDirectory();
          symlinkSync(relLink || '.', child.hostPath, isDirTarget ? 'dir' : 'file');
        } else {
          const targetHost = resolve(dirname(child.hostPath), target);
          if (!isPathEqualOrInside(targetHost, child.root.hostPath)) {
            return { ok: false, errno: 'EACCES' };
          }
          const isDirTarget = existsSync(targetHost) && statSync(targetHost).isDirectory();
          symlinkSync(target, child.hostPath, isDirTarget ? 'dir' : 'file');
        }
        const st = lstatSync(child.hostPath);
        const ino = this.getOrCreateInode(child.root, child.relPath);
        return {
          ok: true,
          generation: this.generation,
          attr: statsToFuseAttr(ino, st, false),
        };
      }

      return { ok: false, errno: 'ENOSYS' };
    } catch (err) {
      return { ok: false, errno: mapNodeErrorToErrno(err) };
    }
  }

  /**
   * Ensure the container-side `hi0_hostfs_fuse.py` process is spawned and mounted.
   */
  async ensureStarted(): Promise<boolean> {
    if (this.running && this.child && !this.child.killed) {
      return true;
    }
    if (this.startPromise) {
      return this.startPromise;
    }
    const spec = this.buildRelaySpawnSpec?.();
    if (!spec) {
      this.lastError = 'Guest HostFS relay spawn spec unavailable';
      return false;
    }

    this.startPromise = new Promise<boolean>((resolveStart) => {
      let settled = false;
      const finish = (ok: boolean, err?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(readyTimer);
        if (err) this.lastError = err;
        else if (ok) this.lastError = null;
        this.running = ok;
        resolveStart(ok);
      };

      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(spec.command, spec.args, {
          env: {
            ...(spec.env ?? process.env),
            HI0_HOSTFS_MOUNT: this.mountpoint,
          },
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } catch (err) {
        finish(false, err instanceof Error ? err.message : String(err));
        return;
      }

      this.child = child;
      this.stdoutBuf = '';

      const readyTimer = setTimeout(() => {
        if (!settled) {
          this.log('[hi0-hostfs] timed out waiting for guest FUSE daemon ready event');
          try {
            child.kill('SIGTERM');
          } catch {
            // Ignore
          }
          finish(false, 'Timed out waiting for guest FUSE mount');
        }
      }, 10_000);
      readyTimer.unref?.();

      const handleLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          return;
        }
        if (msg.event === 'ready') {
          finish(true);
          return;
        }
        if (msg.event === 'error') {
          finish(false, typeof msg.error === 'string' ? msg.error : 'Guest FUSE mount failed');
          return;
        }
        if (typeof msg.id === 'number' && typeof msg.op === 'string') {
          const reqParams =
            msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params)
              ? (msg.params as Record<string, unknown>)
              : {};
          const res = this.handleRpcRequest(msg.op, reqParams);
          if (child.stdin.writable) {
            try {
              child.stdin.write(`${JSON.stringify({ id: msg.id, ...res })}\n`);
            } catch {
              // Ignore broken pipe on shutdown
            }
          }
        }
      };

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        this.stdoutBuf += chunk;
        let nl = this.stdoutBuf.indexOf('\n');
        while (nl !== -1) {
          const line = this.stdoutBuf.slice(0, nl);
          this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
          handleLine(line);
          nl = this.stdoutBuf.indexOf('\n');
        }
      });

      let stderrTail = '';
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        stderrTail = (stderrTail + chunk).slice(-1024);
      });

      child.on('error', (err) => {
        if (this.child === child) this.child = null;
        finish(false, err.message);
      });

      child.on('exit', (code) => {
        if (this.child === child) {
          this.child = null;
          this.running = false;
        }
        this.closeAllHandles();
        if (!settled) {
          finish(false, stderrTail.trim() || `Guest FUSE daemon exited with code ${code ?? 'unknown'}`);
        }
      });
    }).finally(() => {
      this.startPromise = null;
    });

    return this.startPromise;
  }

  private closeAllHandles(): void {
    for (const handle of this.openHandles.values()) {
      try {
        closeSync(handle.fd);
      } catch {
        // Ignore
      }
    }
    this.openHandles.clear();
  }

  async stop(): Promise<void> {
    this.closeAllHandles();
    const child = this.child;
    this.child = null;
    this.running = false;
    if (!child) return;
    await new Promise<void>((resolveStop) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(t);
        resolveStop();
      };
      const t = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore
        }
        finish();
      }, 2000);
      child.once('exit', finish);
      try {
        child.stdin.end();
        child.kill('SIGTERM');
      } catch {
        finish();
      }
    });
  }
}

/**
 * Helper to translate `/host/<mountName>/...` paths to their real host path
 * using a given list of harness roots (strictly jailed to those roots).
 */
export function resolveHarnessHostPath(
  containerPath: string,
  roots: readonly HarnessRootEntry[],
  mountpoint = '/host',
): string | null {
  const normalized = containerPath.replace(/\\/g, '/').trim();
  const prefix = `${mountpoint.replace(/\/+$/, '')}/`;
  const barePrefix = prefix.replace(/^\/+/, '');
  let rest: string | null = null;
  if (normalized.startsWith(prefix)) {
    rest = normalized.slice(prefix.length);
  } else if (normalized.startsWith(barePrefix)) {
    rest = normalized.slice(barePrefix.length);
  }
  if (rest === null) return null;
  const slashIdx = rest.indexOf('/');
  const mountName = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
  const subRel = slashIdx === -1 ? '' : rest.slice(slashIdx + 1).replace(/^\/+/, '');
  const root = roots.find((r) => r.mountName === mountName);
  if (!root) return null;
  const candidate = subRel ? resolve(root.hostPath, subRel) : root.hostPath;
  if (!isPathEqualOrInside(candidate, root.hostPath)) {
    throw new Error(`Path escapes harness root boundary: ${containerPath}`);
  }
  // Reject dangling symlinks at candidate pointing outside the root
  try {
    const lst = lstatSync(candidate);
    if (lst.isSymbolicLink()) {
      const rawTarget = readlinkSync(candidate);
      const resolvedLinkTarget = resolve(dirname(candidate), rawTarget);
      if (!isPathEqualOrInside(resolvedLinkTarget, root.hostPath)) {
        throw new Error(`Symlink escapes harness root boundary: ${containerPath}`);
      }
      const realLinkTarget = nearestExistingRealpath(resolvedLinkTarget);
      if (!realLinkTarget || !isPathEqualOrInside(realLinkTarget, root.hostPath)) {
        throw new Error(`Symlink escapes harness root boundary: ${containerPath}`);
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err;
    }
  }
  const nearestReal = nearestExistingRealpath(candidate);
  if (!nearestReal || !isPathEqualOrInside(nearestReal, root.hostPath)) {
    throw new Error(`Symlink escapes harness root boundary: ${containerPath}`);
  }
  return candidate;
}

/**
 * Map a host path (e.g. `/Users/alice/work/repo-A/src/app.ts`) to its dynamic
 * `/host/<mountName>/...` container path if it falls inside the session's active harness roots.
 */
export function mapHostPathToHarnessRoot(
  rawHostPath: string,
  roots: readonly HarnessRootEntry[],
): { containerPath: string; hostPath: string; root: HarnessRootEntry } | null {
  if (roots.length === 0) return null;
  const expanded = expandUserPath(rawHostPath);
  const resolved = resolve(expanded);
  // Check dangling symlink at leaf first
  let candidate = resolved;
  try {
    const lst = lstatSync(resolved);
    if (lst.isSymbolicLink()) {
      const rawTarget = readlinkSync(resolved);
      const resolvedLink = resolve(dirname(resolved), rawTarget);
      candidate = existsSync(resolvedLink) ? realpathCanonical(resolvedLink) : resolvedLink;
    } else {
      candidate = realpathCanonical(resolved);
    }
  } catch {
    // Non-existent path: resolve nearest existing ancestor to prevent symlink-parent bypass
    const nearest = nearestExistingRealpath(resolved);
    if (nearest) {
      let existingCur = resolved;
      const tailParts: string[] = [];
      for (let i = 0; i < 64; i += 1) {
        let curExists = false;
        try {
          lstatSync(existingCur);
          curExists = true;
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
            return null;
          }
        }
        if (curExists) break;
        tailParts.unshift(basename(existingCur));
        const parent = dirname(existingCur);
        if (parent === existingCur) break;
        existingCur = parent;
      }
      candidate = tailParts.length > 0 ? resolve(nearest, ...tailParts) : nearest;
    }
  }
  const sorted = [...roots].sort((a, b) => b.hostPath.length - a.hostPath.length);
  for (const root of sorted) {
    if (normalizeComparablePath(candidate) === normalizeComparablePath(root.hostPath)) {
      return { containerPath: root.containerPath, hostPath: candidate, root };
    }
    if (isPathEqualOrInside(candidate, root.hostPath)) {
      const rel = relative(root.hostPath, candidate).split(sep).join('/');
      return { containerPath: `${root.containerPath}/${rel}`, hostPath: candidate, root };
    }
  }
  return null;
}
