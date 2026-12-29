import { randomBytes } from 'node:crypto';
import {
  constants as fsConstants,
  type Dirent,
  type Stats,
} from 'node:fs';
import fsPromises from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { basename, dirname, extname, join, posix, relative, resolve, sep } from 'node:path';
import type { ControlState, ErrorCode } from '@hi0/protocol';
import type { FxAgentHostTool, FxToolContext, FxToolImage, FxToolResult } from 'libfx';

export const DEFAULT_READ_LINE_COUNT = 250;
export const MAX_READ_LINE_COUNT = 1_000;
export const MAX_READ_FILE_BYTES = 128 * 1024;
/** 3.75 MiB raw image cap -> <= 5 MiB base64 inside libfx's out-of-band SHA-256 image store. */
export const MAX_IMAGE_FILE_BYTES = Math.floor(3.75 * 1024 * 1024); // 3,932,160 bytes
export const MAX_GLOB_LISTED_MATCHES = 200;
export const DEFAULT_GREP_HEAD_LIMIT = 100;
export const MAX_GREP_HEAD_LIMIT = 500;
export const MAX_GREP_CONTEXT_LINES = 10;
export const MAX_GREP_SCAN_FILE_BYTES = 4 * 1024 * 1024;
export const MAX_WRITE_FILE_BYTES = 8 * 1024 * 1024;
export const DEFAULT_SHELL_TIMEOUT_MS = 60_000;
export const MAX_SHELL_TIMEOUT_MS = 180_000;
export const MAX_TOOL_RESULT_BYTES = 48 * 1024;
const WALK_DIR_CONCURRENCY = 8;
const GREP_FILE_CONCURRENCY = 8;
const SANDBOX_ROOT_CACHE_TTL_MS = 1_500;

export const SANDBOX_KERNEL_TOOL_NAMES = [
  'read_file',
  'glob_files',
  'grep_files',
  'edit_file',
  'write_file',
  'shell',
] as const;

export type SandboxKernelToolName = (typeof SANDBOX_KERNEL_TOOL_NAMES)[number];

export interface SandboxLinkedRoot {
  /** Mount name exposed inside container at `/projects/<mountName>`. */
  mountName: string;
  /** Host directory backing `/projects/<mountName>`. */
  hostPath: string;
  /** When true, `edit_file` and `write_file` refuse mutations inside this root. */
  readOnly?: boolean;
}

export type SandboxControlGateResult =
  | {
      allowed: true;
      controlState: 'AGENT_CONTROL';
    }
  | {
      allowed: false;
      controlState: ControlState;
      code?: 'HUMAN_IN_CONTROL';
      message?: string;
    };

export interface SandboxShellExecOptions {
  cwd: string;
  timeoutMs: number;
  signal?: AbortSignal;
  onChunk?: (stream: 'stdout' | 'stderr', chunk: string) => void;
}

export interface SandboxShellExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  aborted?: boolean;
}

export interface SandboxToolActivityEvent {
  phase: 'start' | 'chunk' | 'done' | 'blocked';
  toolName: SandboxKernelToolName;
  callId: string;
  sessionId: string;
  input?: Record<string, unknown>;
  summary?: string;
  stream?: 'stdout' | 'stderr';
  chunk?: string;
  ok?: boolean;
  isError?: boolean;
  errorCode?: ErrorCode;
  outputPreview?: string;
  elapsedMs?: number;
}

/**
 * Strict sandbox isolation boundary for the 6 `fx` coding primitives.
 *
 * - Filesystem tools operate EXCLUSIVELY on the mapped Space `/workspace` root
 *   (plus optional explicitly linked `/projects/<mountName>` roots), verifying
 *   `realpath` and rejecting any `..` traversal or symlink escape.
 * - `shell` executes EXCLUSIVELY through `execInContainer` inside the isolated
 *   Hi0 container VM and NEVER falls back to host `child_process`.
 */
export interface SandboxExecutionBackend {
  checkControlGate: () =>
    | ControlState
    | SandboxControlGateResult
    | Promise<ControlState | SandboxControlGateResult>;
  getWorkspaceRoot: () => string | null | undefined | Promise<string | null | undefined>;
  getLinkedRoots?: () => readonly SandboxLinkedRoot[] | Promise<readonly SandboxLinkedRoot[]>;
  isContainerAvailable?: () => boolean | Promise<boolean>;
  execInContainer?: (
    command: string,
    options: SandboxShellExecOptions,
  ) => Promise<SandboxShellExecResult>;
  onActivity?: (event: SandboxToolActivityEvent) => void;
}

export type SandboxImageAttachment = FxToolImage & {
  mediaType?: string;
};

class SandboxJailError extends Error {
  readonly code:
    | 'HUMAN_IN_CONTROL'
    | 'SANDBOX_UNINITIALIZED'
    | 'SANDBOX_PATH_ESCAPED'
    | 'SANDBOX_SYMLINK_ESCAPED'
    | 'READ_ONLY_ROOT'
    | 'NOT_FOUND'
    | 'IS_DIRECTORY'
    | 'NOT_DIRECTORY'
    | 'BINARY_FILE'
    | 'IMAGE_TOO_LARGE'
    | 'FILE_TOO_LARGE'
    | 'EDIT_CONFLICT'
    | 'INVALID_INPUT'
    | 'CONTAINER_OFFLINE'
    | 'CANCELLED';

  constructor(code: SandboxJailError['code'], message: string) {
    super(message);
    this.name = 'SandboxJailError';
    this.code = code;
  }
}

interface AllowedSandboxRoot {
  kind: 'workspace' | 'project';
  virtualPrefix: string; // '/workspace' or '/projects/<mountName>'
  mountName?: string;
  resolvedHostPath: string;
  hostRealPath: string;
  readOnly: boolean;
}

interface ResolvedSandboxTarget {
  root: AllowedSandboxRoot;
  allRoots: readonly AllowedSandboxRoot[];
  getAllRoots: () => Promise<readonly AllowedSandboxRoot[]>;
  relSegments: string[];
  virtualPath: string;
  hostPath: string;
}

const SUPPORTED_IMAGE_EXTENSIONS: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

function makeToolErrorResult(code: string, message: string): FxToolResult {
  return {
    type: 'libfx.tool-result',
    text: `[${code}] ${message}`,
    images: [],
    isError: true,
  };
}

function normalizeComparableHostPath(p: string): string {
  const resolved = resolve(p);
  if (process.platform === 'win32') {
    return resolved.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  }
  return resolved === '/' ? '/' : resolved.replace(/\/+$/, '');
}

function isHostPathEqualOrInside(candidatePath: string, rootRealPath: string): boolean {
  const normCandidate = normalizeComparableHostPath(candidatePath);
  const normRoot = normalizeComparableHostPath(rootRealPath);
  if (normCandidate === normRoot) return true;
  const rel = relative(normRoot, normCandidate);
  return Boolean(rel) && !rel.startsWith('..') && !rel.startsWith(sep) && !/^[A-Za-z]:/.test(rel);
}

async function lstatOrNull(targetPath: string): Promise<Stats | null> {
  try {
    return await fsPromises.lstat(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

function isMissingOrNotDirError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function isValidMountName(mountName: string): boolean {
  return Boolean(mountName) && mountName !== '.' && mountName !== '..' && /^[A-Za-z0-9._-]+$/.test(mountName);
}

interface ResolvedRootLookup {
  root: AllowedSandboxRoot;
  fromCache: boolean;
}

interface SandboxRootResolver {
  requireWorkspaceRootRaw: () => Promise<string>;
  resolveWorkspaceRoot: (trimmedWs: string) => Promise<ResolvedRootLookup>;
  resolveProjectRoot: (mountName: string) => Promise<ResolvedRootLookup | null>;
  resolveAllRoots: (trimmedWs: string) => Promise<{
    workspace: AllowedSandboxRoot;
    projects: Map<string, AllowedSandboxRoot>;
    all: AllowedSandboxRoot[];
  }>;
  invalidateHostPath: (resolvedHostPath: string) => void;
}

function createSandboxRootResolver(
  backend: SandboxExecutionBackend,
  ttlMs: number = SANDBOX_ROOT_CACHE_TTL_MS,
): SandboxRootResolver {
  const canonicalCache = new Map<string, { realPath: string; expiresAt: number }>();
  const inflight = new Map<string, Promise<string | null>>();
  const invalidationVersions = new Map<string, number>();

  const getVersion = (resolvedHostPath: string): number =>
    invalidationVersions.get(resolvedHostPath) ?? 0;

  const invalidateHostPath = (resolvedHostPath: string): void => {
    canonicalCache.delete(resolvedHostPath);
    invalidationVersions.set(resolvedHostPath, getVersion(resolvedHostPath) + 1);
  };

  const resolveCanonicalDir = async (
    resolvedHostPath: string,
    createIfMissing: boolean,
  ): Promise<{ realPath: string | null; fromCache: boolean }> => {
    const now = Date.now();
    const cached = canonicalCache.get(resolvedHostPath);
    if (cached && cached.expiresAt > now) {
      return { realPath: cached.realPath, fromCache: true };
    }
    if (cached) {
      canonicalCache.delete(resolvedHostPath);
    }

    const inflightKey = `${createIfMissing ? 'ws:' : 'proj:'}${resolvedHostPath}`;
    const existingPromise = inflight.get(inflightKey);
    if (existingPromise) {
      const realPath = await existingPromise;
      return { realPath, fromCache: false };
    }

    const startVersion = getVersion(resolvedHostPath);
    const pending = (async (): Promise<string | null> => {
      if (createIfMissing) {
        let wsStat: Stats;
        try {
          wsStat = await fsPromises.stat(resolvedHostPath);
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
            await fsPromises.mkdir(resolvedHostPath, { recursive: true });
            wsStat = await fsPromises.stat(resolvedHostPath);
          } else {
            throw err;
          }
        }
        if (!wsStat.isDirectory()) {
          throw new SandboxJailError(
            'SANDBOX_UNINITIALIZED',
            'Configured Hi0 Space /workspace path is not a directory.',
          );
        }
        const wsReal = await fsPromises.realpath(resolvedHostPath);
        if (getVersion(resolvedHostPath) === startVersion) {
          canonicalCache.set(resolvedHostPath, {
            realPath: wsReal,
            expiresAt: Date.now() + ttlMs,
          });
        }
        return wsReal;
      }

      try {
        const st = await fsPromises.stat(resolvedHostPath);
        if (!st.isDirectory()) return null;
        const real = await fsPromises.realpath(resolvedHostPath);
        if (getVersion(resolvedHostPath) === startVersion) {
          canonicalCache.set(resolvedHostPath, {
            realPath: real,
            expiresAt: Date.now() + ttlMs,
          });
        }
        return real;
      } catch {
        return null;
      }
    })();

    inflight.set(inflightKey, pending);
    try {
      const realPath = await pending;
      return { realPath, fromCache: false };
    } finally {
      if (inflight.get(inflightKey) === pending) {
        inflight.delete(inflightKey);
      }
    }
  };

  const requireWorkspaceRootRaw = async (): Promise<string> => {
    const rawWs = await backend.getWorkspaceRoot();
    const trimmedWs = typeof rawWs === 'string' ? rawWs.trim() : '';
    if (!trimmedWs) {
      throw new SandboxJailError(
        'SANDBOX_UNINITIALIZED',
        'Hi0 Space /workspace directory is not initialized.',
      );
    }
    return trimmedWs;
  };

  const resolveWorkspaceRoot = async (trimmedWs: string): Promise<ResolvedRootLookup> => {
    const resolvedWs = resolve(trimmedWs);
    const { realPath, fromCache } = await resolveCanonicalDir(resolvedWs, true);
    if (!realPath) {
      throw new SandboxJailError(
        'SANDBOX_UNINITIALIZED',
        'Configured Hi0 Space /workspace path is not a directory.',
      );
    }
    return {
      root: {
        kind: 'workspace',
        virtualPrefix: '/workspace',
        resolvedHostPath: resolvedWs,
        hostRealPath: realPath,
        readOnly: false,
      },
      fromCache,
    };
  };

  const resolveProjectRoot = async (mountName: string): Promise<ResolvedRootLookup | null> => {
    if (!isValidMountName(mountName)) {
      return null;
    }
    const linkedList = (await backend.getLinkedRoots?.()) ?? [];
    // Scan from the end so duplicate mountName entries preserve last-valid-entry-wins semantics.
    for (let i = linkedList.length - 1; i >= 0; i -= 1) {
      const item = linkedList[i];
      if (!item || typeof item.mountName !== 'string' || typeof item.hostPath !== 'string') {
        continue;
      }
      if (item.mountName.trim() !== mountName) continue;
      const hostAbs = resolve(item.hostPath);
      const { realPath, fromCache } = await resolveCanonicalDir(hostAbs, false);
      if (!realPath) continue;
      return {
        root: {
          kind: 'project',
          virtualPrefix: `/projects/${mountName}`,
          mountName,
          resolvedHostPath: hostAbs,
          hostRealPath: realPath,
          readOnly: Boolean(item.readOnly),
        },
        fromCache,
      };
    }
    return null;
  };

  const resolveAllRoots = async (
    trimmedWs: string,
  ): Promise<{
    workspace: AllowedSandboxRoot;
    projects: Map<string, AllowedSandboxRoot>;
    all: AllowedSandboxRoot[];
  }> => {
    const [wsResult, linkedList] = await Promise.all([
      resolveWorkspaceRoot(trimmedWs),
      Promise.resolve(backend.getLinkedRoots?.() ?? []),
    ]);
    const workspace = wsResult.root;

    const validItems: Array<{ mountName: string; hostAbs: string; readOnly: boolean }> = [];
    for (const item of linkedList) {
      if (!item || typeof item.mountName !== 'string' || typeof item.hostPath !== 'string') {
        continue;
      }
      const mountName = item.mountName.trim();
      if (!isValidMountName(mountName)) continue;
      validItems.push({
        mountName,
        hostAbs: resolve(item.hostPath),
        readOnly: Boolean(item.readOnly),
      });
    }

    const resolvedLinked = await Promise.all(
      validItems.map(async (item): Promise<AllowedSandboxRoot | null> => {
        const { realPath } = await resolveCanonicalDir(item.hostAbs, false);
        if (!realPath) return null;
        return {
          kind: 'project',
          virtualPrefix: `/projects/${item.mountName}`,
          mountName: item.mountName,
          resolvedHostPath: item.hostAbs,
          hostRealPath: realPath,
          readOnly: item.readOnly,
        };
      }),
    );

    const projects = new Map<string, AllowedSandboxRoot>();
    const all: AllowedSandboxRoot[] = [workspace];
    for (const root of resolvedLinked) {
      if (!root || !root.mountName) continue;
      projects.set(root.mountName, root);
      all.push(root);
    }

    return { workspace, projects, all };
  };

  return {
    requireWorkspaceRootRaw,
    resolveWorkspaceRoot,
    resolveProjectRoot,
    resolveAllRoots,
    invalidateHostPath,
  };
}

async function enforceControlGate(backend: SandboxExecutionBackend): Promise<void> {
  const raw = await backend.checkControlGate();
  if (typeof raw === 'string') {
    if (raw !== 'AGENT_CONTROL') {
      throw new SandboxJailError(
        'HUMAN_IN_CONTROL',
        `Tool execution blocked because Hi0 controlState is "${raw}" (HUMAN_IN_CONTROL). Wait for control to return to AGENT_CONTROL.`,
      );
    }
    return;
  }
  if (!raw || raw.allowed !== true || raw.controlState !== 'AGENT_CONTROL') {
    const state = raw?.controlState ?? 'HUMAN_TAKEOVER';
    const customMsg = raw && 'message' in raw && typeof raw.message === 'string' ? raw.message : '';
    throw new SandboxJailError(
      'HUMAN_IN_CONTROL',
      customMsg ||
        `Tool execution blocked because Hi0 controlState is "${state}" (HUMAN_IN_CONTROL). Wait for control to return to AGENT_CONTROL.`,
    );
  }
}

function isInsideAllowedRoots(
  realCandidate: string,
  roots: readonly AllowedSandboxRoot[],
  requireWritable: boolean,
): boolean {
  for (const root of roots) {
    if (requireWritable && root.readOnly) continue;
    if (isHostPathEqualOrInside(realCandidate, root.hostRealPath)) {
      return true;
    }
  }
  return false;
}

async function resolveSandboxedPath(
  rootResolver: SandboxRootResolver,
  rawInputPath: string | undefined,
  options: {
    allowRootDir: boolean;
    allowMissingParents: boolean;
    allowMissingLeaf: boolean;
    requireWritable: boolean;
    rejectLeafSymlink: boolean;
  },
): Promise<ResolvedSandboxTarget> {
  const trimmedWs = await rootResolver.requireWorkspaceRootRaw();
  const raw = typeof rawInputPath === 'string' ? rawInputPath.trim() : '';

  if (raw.includes('\0')) {
    throw new SandboxJailError('SANDBOX_PATH_ESCAPED', 'Null byte in path is forbidden.');
  }
  if (/^[A-Za-z]:[\\/]/.test(raw) || /^[A-Za-z]:$/.test(raw) || raw.startsWith('\\\\') || raw.startsWith('//')) {
    throw new SandboxJailError(
      'SANDBOX_PATH_ESCAPED',
      `Host OS path "${raw}" is forbidden; paths must stay within /workspace or linked /projects/<name>.`,
    );
  }
  if (raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\')) {
    throw new SandboxJailError(
      'SANDBOX_PATH_ESCAPED',
      `Home path "${raw}" is forbidden; paths must stay within /workspace or linked /projects/<name>.`,
    );
  }

  const normalized = raw.replace(/\\/g, '/');
  let targetKind: 'workspace' | 'project' = 'workspace';
  let targetMountName: string | undefined;
  let virtualPrefix = '/workspace';
  let relPart = normalized;

  if (!normalized || normalized === '.') {
    targetKind = 'workspace';
    virtualPrefix = '/workspace';
    relPart = '';
  } else if (normalized.startsWith('/')) {
    if (normalized === '/workspace') {
      targetKind = 'workspace';
      virtualPrefix = '/workspace';
      relPart = '';
    } else if (normalized.startsWith('/workspace/')) {
      targetKind = 'workspace';
      virtualPrefix = '/workspace';
      relPart = normalized.slice('/workspace/'.length);
    } else if (normalized === '/projects' || normalized === '/projects/') {
      throw new SandboxJailError(
        'SANDBOX_PATH_ESCAPED',
        'Path "/projects" requires an explicitly linked project folder name (/projects/<name>).',
      );
    } else if (normalized.startsWith('/projects/')) {
      const afterProjects = normalized.slice('/projects/'.length);
      const slashIdx = afterProjects.indexOf('/');
      const mountName = slashIdx === -1 ? afterProjects : afterProjects.slice(0, slashIdx);
      if (!mountName || mountName === '.' || mountName === '..') {
        throw new SandboxJailError(
          'SANDBOX_PATH_ESCAPED',
          `Path "${raw}" escapes sandbox roots.`,
        );
      }
      targetKind = 'project';
      targetMountName = mountName;
      virtualPrefix = `/projects/${mountName}`;
      relPart = slashIdx === -1 ? '' : afterProjects.slice(slashIdx + 1);
    } else {
      throw new SandboxJailError(
        'SANDBOX_PATH_ESCAPED',
        `Absolute path "${raw}" is outside sandbox /workspace and linked /projects/<name> roots.`,
      );
    }
  }

  const rawSegments = relPart.split('/');
  const cleanSegments: string[] = [];
  for (const seg of rawSegments) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (cleanSegments.length === 0) {
        throw new SandboxJailError(
          'SANDBOX_PATH_ESCAPED',
          `Path traversal "${raw}" escapes sandbox root "${virtualPrefix}".`,
        );
      }
      cleanSegments.pop();
      continue;
    }
    cleanSegments.push(seg);
  }

  if (cleanSegments.length === 0 && !options.allowRootDir) {
    throw new SandboxJailError(
      'INVALID_INPUT',
      `Path "${raw || virtualPrefix}" points to a root directory; expected a file path.`,
    );
  }

  const resolveTargetRoot = async (): Promise<ResolvedRootLookup> => {
    if (targetKind === 'workspace') {
      return rootResolver.resolveWorkspaceRoot(trimmedWs);
    }
    const linked = await rootResolver.resolveProjectRoot(targetMountName!);
    if (!linked) {
      throw new SandboxJailError(
        'SANDBOX_PATH_ESCAPED',
        `Project root "/projects/${targetMountName}" is not linked to this Hi0 Space.`,
      );
    }
    return linked;
  };

  let { root: selectedRoot, fromCache: rootFromCache } = await resolveTargetRoot();

  if (options.requireWritable && selectedRoot.readOnly) {
    throw new SandboxJailError(
      'READ_ONLY_ROOT',
      `Linked root "${selectedRoot.virtualPrefix}" is read-only; writes and edits are not permitted.`,
    );
  }

  const virtualPath =
    cleanSegments.length === 0
      ? selectedRoot.virtualPrefix
      : `${selectedRoot.virtualPrefix}/${cleanSegments.join('/')}`;

  let loadedAllRoots: readonly AllowedSandboxRoot[] | null = null;
  const ensureAllRoots = async (): Promise<readonly AllowedSandboxRoot[]> => {
    if (!loadedAllRoots) {
      loadedAllRoots = (await rootResolver.resolveAllRoots(trimmedWs)).all;
    }
    return loadedAllRoots;
  };

  const checkInsideAllowedRoots = async (
    realCandidate: string,
    requireWritable: boolean,
  ): Promise<boolean> => {
    if (isInsideAllowedRoots(realCandidate, [selectedRoot], requireWritable)) {
      return true;
    }
    const allRoots = await ensureAllRoots();
    return isInsideAllowedRoots(realCandidate, allRoots, requireWritable);
  };

  const revalidateCachedRoot = async (): Promise<boolean> => {
    if (!rootFromCache) return false;
    rootResolver.invalidateHostPath(selectedRoot.resolvedHostPath);
    rootFromCache = false;
    const refreshed = await resolveTargetRoot();
    selectedRoot = refreshed.root;
    if (options.requireWritable && selectedRoot.readOnly) {
      throw new SandboxJailError(
        'READ_ONLY_ROOT',
        `Linked root "${selectedRoot.virtualPrefix}" is read-only; writes and edits are not permitted.`,
      );
    }
    return true;
  };

  // Fast path for existing non-symlink paths whose canonical realpath equals the exact joined path.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const joinedCandidate =
      cleanSegments.length === 0
        ? selectedRoot.hostRealPath
        : join(selectedRoot.hostRealPath, ...cleanSegments);

    let fastLst: Stats | null = null;
    let fastErr: unknown = null;
    try {
      fastLst = await fsPromises.lstat(joinedCandidate);
    } catch (err) {
      fastErr = err;
    }

    if (fastErr) {
      if (isMissingOrNotDirError(fastErr)) {
        if (await revalidateCachedRoot()) {
          const nextCandidate =
            cleanSegments.length === 0
              ? selectedRoot.hostRealPath
              : join(selectedRoot.hostRealPath, ...cleanSegments);
          if (nextCandidate !== joinedCandidate) {
            continue;
          }
        }
        break;
      }
      throw fastErr;
    }

    if (fastLst && !fastLst.isSymbolicLink()) {
      if (cleanSegments.length === 0 && !fastLst.isDirectory()) {
        if (await revalidateCachedRoot()) {
          continue;
        }
      } else {
        let fastReal: string | null = null;
        let realErr: unknown = null;
        try {
          fastReal = await fsPromises.realpath(joinedCandidate);
        } catch (err) {
          realErr = err;
        }

        if (realErr) {
          if (isMissingOrNotDirError(realErr)) {
            if (await revalidateCachedRoot()) {
              continue;
            }
          }
          break;
        }

        if (
          fastReal === joinedCandidate &&
          isInsideAllowedRoots(fastReal, [selectedRoot], options.requireWritable)
        ) {
          return {
            root: selectedRoot,
            allRoots: [selectedRoot],
            getAllRoots: ensureAllRoots,
            relSegments: cleanSegments,
            virtualPath,
            hostPath: fastReal,
          };
        }
      }
    }
    break;
  }

  // Fallback: walk every component from selectedRoot.hostRealPath to enforce symlink & realpath confinement.
  let curHost = selectedRoot.hostRealPath;
  let deepestExisting = selectedRoot.hostRealPath;
  for (let i = 0; i < cleanSegments.length; i += 1) {
    const seg = cleanSegments[i]!;
    const isLeaf = i === cleanSegments.length - 1;
    const candidate = join(curHost, seg);
    const lst = await lstatOrNull(candidate);

    if (!lst) {
      if (isLeaf && options.allowMissingLeaf) {
        curHost = candidate;
        break;
      }
      if (!isLeaf && options.allowMissingParents) {
        curHost = join(curHost, ...cleanSegments.slice(i));
        break;
      }
      throw new SandboxJailError('NOT_FOUND', `Path does not exist: ${virtualPath}`);
    }

    if (lst.isSymbolicLink()) {
      if (isLeaf && options.rejectLeafSymlink) {
        throw new SandboxJailError(
          'SANDBOX_SYMLINK_ESCAPED',
          `Refusing to write or edit through symbolic link: ${virtualPath}`,
        );
      }
      let realTarget: string;
      try {
        realTarget = await fsPromises.realpath(candidate);
      } catch {
        throw new SandboxJailError(
          'SANDBOX_SYMLINK_ESCAPED',
          `Dangling or cyclic symbolic link rejected in sandbox: ${virtualPath}`,
        );
      }
      if (!(await checkInsideAllowedRoots(realTarget, options.requireWritable))) {
        throw new SandboxJailError(
          'SANDBOX_SYMLINK_ESCAPED',
          `Symbolic link escapes allowed sandbox roots: ${virtualPath}`,
        );
      }
      if (!isLeaf) {
        const targetStat = await fsPromises.stat(realTarget);
        if (!targetStat.isDirectory()) {
          throw new SandboxJailError(
            'NOT_DIRECTORY',
            `Ancestor segment "${seg}" is not a directory in ${virtualPath}`,
          );
        }
      }
      curHost = realTarget;
      deepestExisting = realTarget;
      continue;
    }

    if (!isLeaf && !lst.isDirectory()) {
      throw new SandboxJailError(
        'NOT_DIRECTORY',
        `Ancestor segment "${seg}" is not a directory in ${virtualPath}`,
      );
    }
    curHost = candidate;
    deepestExisting = candidate;
  }

  // Final realpath check on the deepest existing path tracked during the walk.
  let checkReal: string;
  try {
    checkReal = await fsPromises.realpath(deepestExisting);
  } catch (err) {
    if (isMissingOrNotDirError(err)) {
      rootResolver.invalidateHostPath(selectedRoot.resolvedHostPath);
    }
    throw err;
  }
  if (!(await checkInsideAllowedRoots(checkReal, options.requireWritable))) {
    throw new SandboxJailError(
      'SANDBOX_PATH_ESCAPED',
      `Resolved path escapes allowed sandbox roots: ${virtualPath}`,
    );
  }

  return {
    root: selectedRoot,
    allRoots: loadedAllRoots ?? [selectedRoot],
    getAllRoots: ensureAllRoots,
    relSegments: cleanSegments,
    virtualPath,
    hostPath: curHost,
  };
}

async function resolveSandboxedContainerCwd(
  rootResolver: SandboxRootResolver,
  rawCwd: string | undefined,
): Promise<string> {
  const trimmedWs = await rootResolver.requireWorkspaceRootRaw();
  const trimmed = typeof rawCwd === 'string' ? rawCwd.trim() : '';
  if (!trimmed || trimmed === '.') {
    await rootResolver.resolveWorkspaceRoot(trimmedWs);
    return '/workspace';
  }
  if (trimmed.includes('\0') || /^[A-Za-z]:/.test(trimmed) || trimmed.startsWith('~')) {
    throw new SandboxJailError(
      'SANDBOX_PATH_ESCAPED',
      `Shell cwd "${trimmed}" is outside container /workspace and linked /projects/<name> roots.`,
    );
  }

  const normalized = trimmed.replace(/\\/g, '/');
  let targetKind: 'workspace' | 'project' = 'workspace';
  let mountName: string | undefined;
  let prefix = '/workspace';
  let relPart = normalized;

  if (normalized.startsWith('/')) {
    if (normalized === '/workspace') {
      await rootResolver.resolveWorkspaceRoot(trimmedWs);
      return '/workspace';
    }
    if (normalized.startsWith('/workspace/')) {
      targetKind = 'workspace';
      prefix = '/workspace';
      relPart = normalized.slice('/workspace/'.length);
    } else if (normalized.startsWith('/projects/')) {
      const after = normalized.slice('/projects/'.length);
      const slashIdx = after.indexOf('/');
      const parsedMount = slashIdx === -1 ? after : after.slice(0, slashIdx);
      if (!parsedMount) {
        throw new SandboxJailError(
          'SANDBOX_PATH_ESCAPED',
          `Shell cwd "${trimmed}" references unlinked project "/projects/${parsedMount}".`,
        );
      }
      targetKind = 'project';
      mountName = parsedMount;
      prefix = `/projects/${parsedMount}`;
      relPart = slashIdx === -1 ? '' : after.slice(slashIdx + 1);
    } else {
      throw new SandboxJailError(
        'SANDBOX_PATH_ESCAPED',
        `Shell cwd "${trimmed}" must stay inside /workspace or linked /projects/<name>.`,
      );
    }
  }

  const cleanSegments: string[] = [];
  for (const seg of relPart.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (cleanSegments.length === 0) {
        throw new SandboxJailError(
          'SANDBOX_PATH_ESCAPED',
          `Shell cwd "${trimmed}" escapes "${prefix}".`,
        );
      }
      cleanSegments.pop();
      continue;
    }
    cleanSegments.push(seg);
  }

  if (targetKind === 'workspace') {
    await rootResolver.resolveWorkspaceRoot(trimmedWs);
  } else {
    const linked = await rootResolver.resolveProjectRoot(mountName!);
    if (!linked) {
      throw new SandboxJailError(
        'SANDBOX_PATH_ESCAPED',
        `Shell cwd "${trimmed}" references unlinked project "/projects/${mountName}".`,
      );
    }
  }

  return cleanSegments.length === 0 ? prefix : `${prefix}/${cleanSegments.join('/')}`;
}

function detectImageMimeType(filePath: string, headerBuf: Buffer): string | null {
  if (
    headerBuf.length >= 8 &&
    headerBuf[0] === 0x89 &&
    headerBuf[1] === 0x50 &&
    headerBuf[2] === 0x4e &&
    headerBuf[3] === 0x47 &&
    headerBuf[4] === 0x0d &&
    headerBuf[5] === 0x0a &&
    headerBuf[6] === 0x1a &&
    headerBuf[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (headerBuf.length >= 3 && headerBuf[0] === 0xff && headerBuf[1] === 0xd8 && headerBuf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    headerBuf.length >= 6 &&
    headerBuf[0] === 0x47 &&
    headerBuf[1] === 0x49 &&
    headerBuf[2] === 0x46 &&
    headerBuf[3] === 0x38 &&
    (headerBuf[4] === 0x37 || headerBuf[4] === 0x39) &&
    headerBuf[5] === 0x61
  ) {
    return 'image/gif';
  }
  if (
    headerBuf.length >= 12 &&
    headerBuf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    headerBuf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  const ext = extname(filePath).toLowerCase();
  return SUPPORTED_IMAGE_EXTENSIONS[ext] ?? null;
}

function isProbablyBinary(buf: Buffer): boolean {
  if (buf.length === 0) return false;
  if (
    buf.length >= 2 &&
    ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))
  ) {
    return false;
  }
  const sampleLen = Math.min(buf.length, 8_192);
  let suspicious = 0;
  for (let i = 0; i < sampleLen; i += 1) {
    const b = buf[i]!;
    if (b === 0x00) return true;
    if (b < 0x07 || (b > 0x0d && b < 0x20 && b !== 0x1b)) {
      suspicious += 1;
    }
  }
  return suspicious / sampleLen > 0.25;
}

function isAsciiString(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}

function bufferIndexOfAsciiCaseInsensitive(haystack: Buffer, needleLower: Buffer): number {
  const nLen = needleLower.length;
  if (nLen === 0) return 0;
  const maxStart = haystack.length - nLen;
  if (maxStart < 0) return -1;

  const firstLower = needleLower[0]!;
  const firstUpper = firstLower >= 0x61 && firstLower <= 0x7a ? firstLower - 32 : firstLower;

  if (nLen === 1) {
    if (firstLower === firstUpper) {
      return haystack.indexOf(firstLower);
    }
    const idxLower = haystack.indexOf(firstLower);
    const idxUpper = haystack.indexOf(firstUpper);
    if (idxLower === -1) return idxUpper;
    if (idxUpper === -1) return idxLower;
    return idxLower < idxUpper ? idxLower : idxUpper;
  }

  for (let i = 0; i <= maxStart; i += 1) {
    const b0 = haystack[i]!;
    if (b0 !== firstLower && b0 !== firstUpper) continue;
    let j = 1;
    for (; j < nLen; j += 1) {
      let b = haystack[i + j]!;
      if (b >= 0x41 && b <= 0x5a) b += 32;
      if (b !== needleLower[j]) break;
    }
    if (j === nLen) return i;
  }
  return -1;
}

function extractGrepLineText(content: string, lineStart: number, lineEnd: number): string {
  const textEnd =
    lineEnd < content.length && lineEnd > lineStart && content.charCodeAt(lineEnd - 1) === 0x0d
      ? lineEnd - 1
      : lineEnd;
  return content.slice(lineStart, Math.min(textEnd, lineStart + 500));
}

async function openConfinedReadHandle(
  filePath: string,
  directoryMessage = 'Target path is a directory, not a file.',
): Promise<{ handle: FileHandle; stat: Stats }> {
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let handle: FileHandle;
  try {
    handle = await fsPromises.open(filePath, openFlags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EISDIR') {
      throw new SandboxJailError('IS_DIRECTORY', directoryMessage);
    }
    if (code === 'ELOOP') {
      throw new SandboxJailError(
        'SANDBOX_SYMLINK_ESCAPED',
        `Refusing to open symbolic link directly: ${filePath}`,
      );
    }
    throw err;
  }
  try {
    const fst = await handle.stat();
    if (fst.isDirectory()) {
      throw new SandboxJailError('IS_DIRECTORY', directoryMessage);
    }
    if (!fst.isFile()) {
      throw new SandboxJailError('INVALID_INPUT', 'Target path is not a regular file.');
    }
    return { handle, stat: fst };
  } catch (err) {
    await handle.close().catch(() => {});
    throw err;
  }
}

async function readBytesFromHandle(
  handle: FileHandle,
  startOffset: number,
  length: number,
): Promise<Buffer> {
  const toRead = Math.max(0, length);
  if (toRead === 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(toRead);
  let offset = 0;
  while (offset < toRead) {
    const { bytesRead } = await handle.read(buf, offset, toRead - offset, startOffset + offset);
    if (bytesRead <= 0) break;
    offset += bytesRead;
  }
  return offset === toRead ? buf : buf.subarray(0, offset);
}

async function readRegularFileBytes(
  filePath: string,
  options?: { maxBytes?: number; failIfLargerThan?: number },
): Promise<{ data: Buffer; size: number }> {
  const { handle, stat: fst } = await openConfinedReadHandle(filePath);
  try {
    if (options?.failIfLargerThan !== undefined && fst.size > options.failIfLargerThan) {
      throw new SandboxJailError(
        'FILE_TOO_LARGE',
        `File size (${fst.size} bytes) exceeds limit (${options.failIfLargerThan} bytes).`,
      );
    }
    const toRead =
      options?.maxBytes !== undefined ? Math.min(fst.size, Math.max(0, options.maxBytes)) : fst.size;
    const data = await readBytesFromHandle(handle, 0, toRead);
    return {
      data,
      size: fst.size,
    };
  } finally {
    await handle.close();
  }
}

async function ensureConfinedParentDirectory(
  targetHostPath: string,
  allowedRoots: readonly AllowedSandboxRoot[],
): Promise<string> {
  const parentDir = dirname(targetHostPath);
  const missing: string[] = [];
  let cur = parentDir;

  let existingLst = await lstatOrNull(cur);
  while (!existingLst) {
    const nextParent = dirname(cur);
    if (nextParent === cur) break;
    missing.unshift(basename(cur));
    cur = nextParent;
    existingLst = await lstatOrNull(cur);
  }

  if (!existingLst) {
    existingLst = await fsPromises.lstat(cur);
  }
  let curReal: string;
  try {
    curReal = await fsPromises.realpath(cur);
  } catch (err) {
    if (existingLst.isSymbolicLink() && (err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      throw new SandboxJailError(
        'SANDBOX_SYMLINK_ESCAPED',
        `Broken symlink parent directory rejected: ${basename(cur)}`,
      );
    }
    throw err;
  }
  if (!isInsideAllowedRoots(curReal, allowedRoots, true)) {
    throw new SandboxJailError(
      'SANDBOX_PATH_ESCAPED',
      'Parent directory resolves outside writable sandbox roots.',
    );
  }

  for (const part of missing) {
    curReal = join(curReal, part);
    try {
      await fsPromises.mkdir(curReal, { mode: 0o755 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') {
        throw err;
      }
    }
    const createdLst = await fsPromises.lstat(curReal);
    if (createdLst.isSymbolicLink()) {
      throw new SandboxJailError(
        'SANDBOX_SYMLINK_ESCAPED',
        `Symlink directory component rejected during parent mkdir: ${part}`,
      );
    }
    if (!createdLst.isDirectory()) {
      throw new SandboxJailError('NOT_DIRECTORY', `Parent segment "${part}" is not a directory.`);
    }
  }

  const finalParentReal = await fsPromises.realpath(parentDir);
  if (!isInsideAllowedRoots(finalParentReal, allowedRoots, true)) {
    throw new SandboxJailError(
      'SANDBOX_PATH_ESCAPED',
      'Parent directory resolves outside writable sandbox roots.',
    );
  }
  return finalParentReal;
}

async function atomicWriteSandboxFile(
  resolved: ResolvedSandboxTarget,
  content: string,
): Promise<{ bytes: number; lines: number }> {
  const buf = Buffer.from(content, 'utf8');
  if (buf.length > MAX_WRITE_FILE_BYTES) {
    throw new SandboxJailError(
      'FILE_TOO_LARGE',
      `Content (${buf.length} bytes) exceeds maximum single-file write size (${MAX_WRITE_FILE_BYTES} bytes).`,
    );
  }

  const parentReal = await ensureConfinedParentDirectory(resolved.hostPath, resolved.allRoots);
  const leafName = basename(resolved.hostPath);
  const finalTarget = join(parentReal, leafName);

  let mode = 0o644;
  const existing = await lstatOrNull(finalTarget);
  if (existing) {
    if (existing.isSymbolicLink()) {
      throw new SandboxJailError(
        'SANDBOX_SYMLINK_ESCAPED',
        `Refusing to write through symbolic link: ${resolved.virtualPath}`,
      );
    }
    if (existing.isDirectory()) {
      throw new SandboxJailError(
        'IS_DIRECTORY',
        `Refusing to overwrite directory: ${resolved.virtualPath}`,
      );
    }
    mode = existing.mode & 0o777 || 0o644;
  }

  const tmpPath = join(
    parentReal,
    `.${leafName}.hi0tmp.${process.pid}.${randomBytes(6).toString('hex')}`,
  );
  const openFlags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (fsConstants.O_NOFOLLOW ?? 0);

  const handle = await fsPromises.open(tmpPath, openFlags, mode);
  let closed = false;
  try {
    let offset = 0;
    while (offset < buf.length) {
      const { bytesWritten } = await handle.write(buf, offset, buf.length - offset);
      offset += bytesWritten;
    }
    await handle.close();
    closed = true;

    const recheck = await lstatOrNull(finalTarget);
    if (recheck) {
      if (recheck.isSymbolicLink()) {
        throw new SandboxJailError(
          'SANDBOX_SYMLINK_ESCAPED',
          `Refusing to write through symbolic link: ${resolved.virtualPath}`,
        );
      }
      if (recheck.isDirectory()) {
        throw new SandboxJailError(
          'IS_DIRECTORY',
          `Refusing to overwrite directory: ${resolved.virtualPath}`,
        );
      }
    }

    let recheckParentReal: string;
    try {
      recheckParentReal = await fsPromises.realpath(dirname(resolved.hostPath));
    } catch {
      throw new SandboxJailError(
        'SANDBOX_SYMLINK_ESCAPED',
        `Parent directory changed during write: ${resolved.virtualPath}`,
      );
    }
    if (recheckParentReal !== parentReal) {
      throw new SandboxJailError(
        'SANDBOX_SYMLINK_ESCAPED',
        `Parent directory replaced during write: ${resolved.virtualPath}`,
      );
    }

    await fsPromises.rename(tmpPath, finalTarget);
  } catch (err) {
    if (!closed) {
      try {
        await handle.close();
      } catch {
        // Ignore close failure
      }
    }
    try {
      await fsPromises.rm(tmpPath, { force: true });
    } catch {
      // Ignore temp cleanup failure
    }
    throw err;
  }

  const lines = content.length === 0 ? 0 : content.split(/\r?\n/).length;
  return { bytes: buf.length, lines };
}

/**
 * Trim incomplete trailing UTF-8 sequence from a head slice.
 */
export function trimUtf8HeadBuffer(buf: Buffer, maxBytes: number): string {
  if (maxBytes <= 0 || buf.length === 0) return '';
  if (buf.length <= maxBytes) return buf.toString('utf8');
  let end = maxBytes;
  // Walk back at most 3 continuation bytes to see if a multi-byte sequence was split at `end`
  let i = end - 1;
  let contCount = 0;
  while (i >= 0 && contCount < 3 && (buf[i]! & 0xc0) === 0x80) {
    i -= 1;
    contCount += 1;
  }
  if (i >= 0) {
    const lead = buf[i]!;
    let expectedLen = 1;
    if ((lead & 0x80) === 0x00) expectedLen = 1;
    else if ((lead & 0xe0) === 0xc0) expectedLen = 2;
    else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
    else if ((lead & 0xf8) === 0xf0) expectedLen = 4;
    else {
      // Orphan continuation byte
      end = i;
    }
    if (i + expectedLen > end) {
      end = i;
    }
  }
  return buf.subarray(0, Math.max(0, end)).toString('utf8');
}

/**
 * Trim incomplete leading UTF-8 continuation bytes from a tail slice.
 */
export function trimUtf8TailBuffer(buf: Buffer, maxBytes: number): string {
  if (maxBytes <= 0 || buf.length === 0) return '';
  if (buf.length <= maxBytes) return buf.toString('utf8');
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) {
    start += 1;
  }
  return buf.subarray(start).toString('utf8');
}

/**
 * Head + tail UTF-8 byte-budget formatter guaranteeing `Buffer.byteLength(output, 'utf8') <= maxBytes`.
 */
export function truncateHeadTailUtf8(text: string, maxBytes: number): {
  text: string;
  truncated: boolean;
  originalBytes: number;
  omittedBytes: number;
} {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) {
    return { text, truncated: false, originalBytes: buf.length, omittedBytes: 0 };
  }
  // Reserve space for truncation notice
  const estimatedNotice = `\n... [truncated ${buf.length} bytes (head + tail preserved)] ...\n`;
  const noticeReserve = Buffer.byteLength(estimatedNotice, 'utf8') + 24;
  if (maxBytes <= noticeReserve + 16) {
    const clipped = trimUtf8HeadBuffer(buf, maxBytes);
    return {
      text: clipped,
      truncated: true,
      originalBytes: buf.length,
      omittedBytes: Math.max(0, buf.length - Buffer.byteLength(clipped, 'utf8')),
    };
  }
  const payloadBudget = maxBytes - noticeReserve;
  const headBudget = Math.ceil(payloadBudget * 0.5);
  const tailBudget = payloadBudget - headBudget;
  const head = trimUtf8HeadBuffer(buf, headBudget);
  const tail = trimUtf8TailBuffer(buf, tailBudget);
  const keptBytes = Buffer.byteLength(head, 'utf8') + Buffer.byteLength(tail, 'utf8');
  const omittedBytes = Math.max(0, buf.length - keptBytes);
  const marker = `\n... [truncated ${omittedBytes} bytes (head + tail preserved)] ...\n`;
  const combined = `${head}${marker}${tail}`;
  if (Buffer.byteLength(combined, 'utf8') > maxBytes) {
    return {
      text: trimUtf8HeadBuffer(Buffer.from(combined, 'utf8'), maxBytes),
      truncated: true,
      originalBytes: buf.length,
      omittedBytes,
    };
  }
  return {
    text: combined,
    truncated: true,
    originalBytes: buf.length,
    omittedBytes,
  };
}

/**
 * Bounded head + tail ring buffer used while streaming large container stdout/stderr
 * so memory never grows unbounded even if a command emits hundreds of megabytes.
 */
export class HeadTailByteRing {
  private readonly headCap: number;
  private readonly tailCap: number;
  private headChunks: Buffer[] = [];
  private headBytes = 0;
  private tailRing: Buffer | null = null;
  private tailWritePos = 0;
  private tailLen = 0;
  private totalBytes = 0;

  constructor(maxKeptBytes: number) {
    this.headCap = Math.ceil(maxKeptBytes * 0.5);
    this.tailCap = Math.max(1024, maxKeptBytes - this.headCap);
  }

  append(chunk: string): void {
    if (!chunk) return;
    const buf = Buffer.from(chunk, 'utf8');
    if (buf.length === 0) return;
    this.totalBytes += buf.length;

    if (this.headBytes < this.headCap) {
      const need = this.headCap - this.headBytes;
      if (buf.length <= need) {
        this.headChunks.push(buf);
        this.headBytes += buf.length;
        return;
      }
      this.headChunks.push(buf.subarray(0, need));
      this.headBytes += need;
      const overflow = buf.subarray(need);
      this.appendToTail(overflow);
      return;
    }
    this.appendToTail(buf);
  }

  private appendToTail(buf: Buffer): void {
    if (buf.length === 0) return;
    if (this.tailRing === null) {
      this.tailRing = Buffer.allocUnsafe(this.tailCap);
    }
    const ring = this.tailRing;
    if (buf.length >= this.tailCap) {
      buf.copy(ring, 0, buf.length - this.tailCap, buf.length);
      this.tailWritePos = 0;
      this.tailLen = this.tailCap;
      return;
    }
    const firstPart = Math.min(buf.length, this.tailCap - this.tailWritePos);
    buf.copy(ring, this.tailWritePos, 0, firstPart);
    const secondPart = buf.length - firstPart;
    if (secondPart > 0) {
      buf.copy(ring, 0, firstPart, buf.length);
      this.tailWritePos = secondPart;
    } else {
      this.tailWritePos += firstPart;
      if (this.tailWritePos === this.tailCap) {
        this.tailWritePos = 0;
      }
    }
    this.tailLen = Math.min(this.tailCap, this.tailLen + buf.length);
  }

  private getTailBuffer(): Buffer {
    if (this.tailRing === null || this.tailLen === 0) {
      return Buffer.alloc(0);
    }
    if (this.tailLen < this.tailCap) {
      return this.tailRing.subarray(0, this.tailLen);
    }
    if (this.tailWritePos === 0) {
      return this.tailRing;
    }
    const linearized = Buffer.allocUnsafe(this.tailCap);
    const firstLen = this.tailCap - this.tailWritePos;
    this.tailRing.copy(linearized, 0, this.tailWritePos, this.tailCap);
    this.tailRing.copy(linearized, firstLen, 0, this.tailWritePos);
    return linearized;
  }

  getTotalBytes(): number {
    return this.totalBytes;
  }

  render(budgetBytes: number): string {
    const headRaw = Buffer.concat(this.headChunks, this.headBytes);
    if (this.tailLen === 0 && headRaw.length <= budgetBytes) {
      return headRaw.toString('utf8');
    }
    const tailRaw = this.getTailBuffer();
    if (this.totalBytes <= this.headBytes + tailRaw.length) {
      const full = Buffer.concat([headRaw, tailRaw], headRaw.length + tailRaw.length);
      return truncateHeadTailUtf8(full.toString('utf8'), budgetBytes).text;
    }
    const reserve = 88;
    if (budgetBytes <= reserve + 16) {
      return trimUtf8HeadBuffer(headRaw, budgetBytes);
    }
    const payloadBudget = budgetBytes - reserve;
    const hBudget = Math.min(headRaw.length, Math.ceil(payloadBudget * 0.5));
    const tBudget = Math.min(tailRaw.length, payloadBudget - hBudget);
    const headStr = trimUtf8HeadBuffer(headRaw, hBudget);
    const tailStr = trimUtf8TailBuffer(tailRaw, tBudget);
    const omitted = Math.max(
      0,
      this.totalBytes - Buffer.byteLength(headStr, 'utf8') - Buffer.byteLength(tailStr, 'utf8'),
    );
    const notice = `\n... [truncated ${omitted} bytes (head + tail preserved)] ...\n`;
    const combined = `${headStr}${notice}${tailStr}`;
    if (Buffer.byteLength(combined, 'utf8') > budgetBytes) {
      return trimUtf8HeadBuffer(Buffer.from(combined, 'utf8'), budgetBytes);
    }
    return combined;
  }
}

function expandSimpleBraces(pattern: string): string[] {
  const open = pattern.indexOf('{');
  if (open === -1) return [pattern];
  const close = pattern.indexOf('}', open + 1);
  if (close === -1) return [pattern];
  const prefix = pattern.slice(0, open);
  const suffix = pattern.slice(close + 1);
  const alts = pattern
    .slice(open + 1, close)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (alts.length === 0) return [pattern];
  const results: string[] = [];
  for (const alt of alts.slice(0, 16)) {
    for (const expanded of expandSimpleBraces(`${prefix}${alt}${suffix}`)) {
      results.push(expanded);
      if (results.length >= 32) return results;
    }
  }
  return results;
}

function globToSingleRegExp(rawPattern: string): RegExp {
  const pat = rawPattern
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+/, '');
  let regex = '^';
  let i = 0;
  while (i < pat.length) {
    const ch = pat[i]!;
    if (ch === '*') {
      if (pat[i + 1] === '*') {
        if (pat[i + 2] === '/') {
          // Zero or more directory levels
          regex += '(?:[^/]+/)*';
          i += 3;
          continue;
        }
        regex += '.*';
        i += 2;
        continue;
      }
      regex += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      regex += '[^/]';
      i += 1;
      continue;
    }
    if (ch === '[') {
      const closeIdx = pat.indexOf(']', i + 1);
      if (closeIdx !== -1) {
        let cls = pat.slice(i + 1, closeIdx);
        if (cls.startsWith('!')) {
          cls = `^${cls.slice(1)}`;
        }
        cls = cls.replace(/\\/g, '\\\\');
        regex += `[${cls}]`;
        i = closeIdx + 1;
        continue;
      }
    }
    if ('+.^$|()\\{}'.includes(ch)) {
      regex += `\\${ch}`;
    } else {
      regex += ch;
    }
    i += 1;
  }
  regex += '$';
  return new RegExp(regex);
}

export function compileGlobMatcher(rawPattern: string): (relPosixPath: string) => boolean {
  const trimmed = rawPattern.trim().replace(/\\/g, '/');
  const variants = expandSimpleBraces(trimmed || '*');
  const regexes = variants.map((v) => globToSingleRegExp(v));
  return (relPosixPath: string) => {
    const normalized = relPosixPath.replace(/\\/g, '/').replace(/^\/+/, '');
    return regexes.some((re) => re.test(normalized));
  };
}

function hasSlashInCharClass(pattern: string): boolean {
  for (let i = 0; i < pattern.length; i += 1) {
    if (pattern[i] !== '[') continue;
    const closeIdx = pattern.indexOf(']', i + 1);
    if (closeIdx === -1) break;
    if (pattern.slice(i + 1, closeIdx).includes('/')) {
      return true;
    }
    i = closeIdx;
  }
  return false;
}

interface CompiledDirPruneVariant {
  prefixRegexes: RegExp[];
  hasGlobstar: boolean;
  maxDirDepth: number;
}

function compileGlobDirPruner(
  rawPattern: string,
): ((relDirPosix: string) => boolean) | undefined {
  const trimmed = rawPattern.trim().replace(/\\/g, '/');
  const variants = expandSimpleBraces(trimmed || '*');
  const compiled: CompiledDirPruneVariant[] = [];

  for (const variant of variants) {
    const pat = variant
      .replace(/\\/g, '/')
      .replace(/^(?:\.\/)+/, '')
      .replace(/^\/+/, '');
    if (hasSlashInCharClass(pat)) {
      return undefined;
    }
    const segments = pat.split('/');
    const firstGlobstarIdx = segments.findIndex((seg) => seg.includes('**'));
    if (firstGlobstarIdx === 0) {
      return undefined;
    }
    if (firstGlobstarIdx > 0) {
      compiled.push({
        prefixRegexes: segments.slice(0, firstGlobstarIdx).map((seg) => globToSingleRegExp(seg)),
        hasGlobstar: true,
        maxDirDepth: Number.POSITIVE_INFINITY,
      });
    } else {
      const maxDirDepth = Math.max(0, segments.length - 1);
      compiled.push({
        prefixRegexes: segments.slice(0, maxDirDepth).map((seg) => globToSingleRegExp(seg)),
        hasGlobstar: false,
        maxDirDepth,
      });
    }
  }

  if (compiled.every((v) => !v.hasGlobstar && v.maxDirDepth === 0)) {
    return () => false;
  }

  return (relDirPosix: string): boolean => {
    const dirSegments = relDirPosix.split('/');
    const depth = dirSegments.length;
    for (const variant of compiled) {
      if (depth > variant.maxDirDepth) continue;
      const checkLen = Math.min(depth, variant.prefixRegexes.length);
      let matched = true;
      for (let i = 0; i < checkLen; i += 1) {
        if (!variant.prefixRegexes[i]!.test(dirSegments[i]!)) {
          matched = false;
          break;
        }
      }
      if (matched) return true;
    }
    return false;
  };
}

function patternExplicitlyNamesDir(rawPattern: string | undefined, dirName: string): boolean {
  if (!rawPattern) return false;
  const norm = rawPattern.replace(/\\/g, '/');
  const escaped = dirName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|/)${escaped}(?:/|$)`).test(norm);
}

interface WalkedSandboxFile {
  relPosixPath: string;
  virtualPath: string;
  hostRealPath: string;
}

async function walkConfinedFiles(params: {
  baseHostPath: string;
  baseVirtualPath: string;
  allowedRoots: readonly AllowedSandboxRoot[];
  includeGit: boolean;
  includeNodeModules: boolean;
  signal?: AbortSignal;
  maxFiles?: number;
  shouldDescendDir?: (relDirPosix: string) => boolean;
  fileFilter?: (relPosixPath: string) => boolean;
}): Promise<WalkedSandboxFile[]> {
  const {
    baseHostPath,
    baseVirtualPath,
    allowedRoots,
    includeGit,
    includeNodeModules,
    signal,
    maxFiles = 25_000,
    shouldDescendDir,
    fileFilter,
  } = params;

  if (signal?.aborted) return [];
  const baseReal = await fsPromises.realpath(baseHostPath);
  if (signal?.aborted) return [];
  if (!isInsideAllowedRoots(baseReal, allowedRoots, false)) return [];

  const visitedDirs = new Set<string>([normalizeComparableHostPath(baseReal)]);
  const files: WalkedSandboxFile[] = [];
  const queue: Array<{ hostDir: string; relPrefix: string }> = [
    { hostDir: baseReal, relPrefix: '' },
  ];
  let activeWorkers = 0;
  const waiters: Array<() => void> = [];

  const wakeAll = () => {
    while (waiters.length > 0) {
      waiters.shift()?.();
    }
  };

  const wakeOne = () => {
    waiters.shift()?.();
  };

  const onAbort = () => {
    wakeAll();
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  const processDir = async (hostDir: string, relPrefix: string): Promise<void> => {
    if (signal?.aborted || files.length >= maxFiles) return;
    let entries: Dirent[];
    try {
      entries = await fsPromises.readdir(hostDir, { withFileTypes: true });
    } catch {
      return;
    }
    if (signal?.aborted || files.length >= maxFiles) return;
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      if (signal?.aborted || files.length >= maxFiles) return;
      const name = entry.name;
      if (name === '.git' && !includeGit) continue;
      if (name === 'node_modules' && !includeNodeModules) continue;

      const relPosix = relPrefix ? `${relPrefix}/${name}` : name;
      const childPath = join(hostDir, name);

      if (entry.isSymbolicLink()) {
        let targetReal: string;
        try {
          targetReal = await fsPromises.realpath(childPath);
        } catch {
          // Skip dangling/cyclic symlinks
          continue;
        }
        if (signal?.aborted || files.length >= maxFiles) return;
        if (!isInsideAllowedRoots(targetReal, allowedRoots, false)) {
          // Never expose or traverse symlinks escaping sandbox roots
          continue;
        }
        let targetStat: Stats;
        try {
          targetStat = await fsPromises.stat(targetReal);
        } catch {
          continue;
        }
        if (signal?.aborted || files.length >= maxFiles) return;
        if (targetStat.isDirectory()) {
          if (shouldDescendDir && !shouldDescendDir(relPosix)) continue;
          const normKey = normalizeComparableHostPath(targetReal);
          if (visitedDirs.has(normKey)) continue;
          visitedDirs.add(normKey);
          queue.push({ hostDir: targetReal, relPrefix: relPosix });
          wakeOne();
        } else if (targetStat.isFile()) {
          if (fileFilter && !fileFilter(relPosix)) continue;
          if (files.length >= maxFiles) return;
          files.push({
            relPosixPath: relPosix,
            virtualPath: posix.join(baseVirtualPath, relPosix),
            hostRealPath: targetReal,
          });
        }
        continue;
      }

      if (entry.isDirectory()) {
        if (shouldDescendDir && !shouldDescendDir(relPosix)) continue;
        const normKey = normalizeComparableHostPath(childPath);
        if (visitedDirs.has(normKey)) continue;
        visitedDirs.add(normKey);
        queue.push({ hostDir: childPath, relPrefix: relPosix });
        wakeOne();
      } else if (entry.isFile()) {
        if (fileFilter && !fileFilter(relPosix)) continue;
        if (files.length >= maxFiles) return;
        files.push({
          relPosixPath: relPosix,
          virtualPath: posix.join(baseVirtualPath, relPosix),
          hostRealPath: childPath,
        });
      }
    }
  };

  const worker = async (): Promise<void> => {
    while (true) {
      if (signal?.aborted || files.length >= maxFiles) {
        wakeAll();
        return;
      }
      const next = queue.shift();
      if (!next) {
        if (activeWorkers === 0) {
          wakeAll();
          return;
        }
        await new Promise<void>((resolveWait) => {
          waiters.push(resolveWait);
        });
        continue;
      }
      activeWorkers += 1;
      try {
        await processDir(next.hostDir, next.relPrefix);
      } finally {
        activeWorkers -= 1;
        if (activeWorkers === 0 && queue.length === 0) {
          wakeAll();
        }
      }
    }
  };

  try {
    await Promise.all(Array.from({ length: WALK_DIR_CONCURRENCY }, () => worker()));
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }

  files.sort((a, b) =>
    a.relPosixPath < b.relPosixPath ? -1 : a.relPosixPath > b.relPosixPath ? 1 : 0,
  );
  return files;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

function emitActivity(
  backend: SandboxExecutionBackend,
  event: SandboxToolActivityEvent,
): void {
  try {
    backend.onActivity?.(event);
  } catch {
    // Telemetry hooks must never break tool execution
  }
}

function mapErrorCode(err: unknown): ErrorCode {
  if (err instanceof SandboxJailError) {
    if (err.code === 'HUMAN_IN_CONTROL') return 'HUMAN_IN_CONTROL';
    if (err.code === 'CONTAINER_OFFLINE') return 'EXEC_FAILED';
    if (err.code === 'CANCELLED') return 'TIMEOUT';
    return 'ACTION_BLOCKED';
  }
  return 'EXEC_FAILED';
}

function formatBoundedShellOutput(
  res: {
    exitCode: number;
    cwd: string;
    timedOut?: boolean;
    aborted?: boolean;
    stdoutRing: HeadTailByteRing;
    stderrRing: HeadTailByteRing;
  },
  maxTotalBytes: number = MAX_TOOL_RESULT_BYTES,
): string {
  const statusNotes: string[] = [`exit_code: ${res.exitCode}`, `cwd: ${res.cwd}`];
  if (res.timedOut) statusNotes.push('timed_out: true');
  if (res.aborted) statusNotes.push('cancelled: true');
  const header = `${statusNotes.join(' | ')}\n`;

  const stdoutBytes = res.stdoutRing.getTotalBytes();
  const stderrBytes = res.stderrRing.getTotalBytes();
  if (stdoutBytes === 0 && stderrBytes === 0) {
    return `${header}(no output)`;
  }

  const labelOverhead = 48;
  const remaining = Math.max(256, maxTotalBytes - Buffer.byteLength(header, 'utf8') - labelOverhead);

  let stdoutBudget = remaining;
  let stderrBudget = 0;
  if (stdoutBytes > 0 && stderrBytes > 0) {
    if (stdoutBytes + stderrBytes <= remaining) {
      stdoutBudget = stdoutBytes;
      stderrBudget = stderrBytes;
    } else if (stderrBytes <= Math.floor(remaining * 0.25)) {
      stderrBudget = stderrBytes;
      stdoutBudget = remaining - stderrBudget;
    } else if (stdoutBytes <= Math.floor(remaining * 0.5)) {
      stdoutBudget = stdoutBytes;
      stderrBudget = remaining - stdoutBudget;
    } else {
      stdoutBudget = Math.floor(remaining * 0.7);
      stderrBudget = remaining - stdoutBudget;
    }
  } else if (stderrBytes > 0) {
    stdoutBudget = 0;
    stderrBudget = remaining;
  }

  const parts: string[] = [header];
  if (stdoutBytes > 0 && stdoutBudget > 0) {
    parts.push(`stdout:\n${res.stdoutRing.render(stdoutBudget)}`);
  }
  if (stderrBytes > 0 && stderrBudget > 0) {
    parts.push(`${stdoutBytes > 0 ? '\n' : ''}stderr:\n${res.stderrRing.render(stderrBudget)}`);
  }

  const joined = parts.join('');
  if (Buffer.byteLength(joined, 'utf8') <= maxTotalBytes) {
    return joined;
  }
  return truncateHeadTailUtf8(joined, maxTotalBytes).text;
}

/**
 * Create the 6 Sandboxed `fx` Kernel Coding Primitives (`FxAgentHostTool[]`).
 *
 * Read-only tools (`read_file`, `glob_files`, `grep_files`) declare
 * `{ idempotent: true, writes: false }` so `libfx` parallelizes up to 16 reads,
 * while mutating/execution tools (`edit_file`, `write_file`, `shell`) declare
 * `{ idempotent: false, writes: true }` so `libfx` serializes them safely.
 */
export function createSandboxKernelTools(backend: SandboxExecutionBackend): FxAgentHostTool[] {
  const rootResolver = createSandboxRootResolver(backend);
  const wrapTool = <TInput extends Record<string, unknown>>(
    toolName: SandboxKernelToolName,
    summarize: (input: TInput) => string,
    fn: (input: TInput, context: FxToolContext) => Promise<string | FxToolResult>,
  ) => {
    return async (rawInput: TInput, context: FxToolContext): Promise<string | FxToolResult> => {
      const input = (rawInput && typeof rawInput === 'object' ? rawInput : {}) as TInput;
      const startedAt = Date.now();
      const callId = context?.executionId || `${toolName}_${startedAt}`;
      const sessionId = context?.sessionId || 'managed';
      const summary = summarize(input);

      try {
        await enforceControlGate(backend);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        emitActivity(backend, {
          phase: 'blocked',
          toolName,
          callId,
          sessionId,
          input,
          summary,
          ok: false,
          isError: true,
          errorCode: 'HUMAN_IN_CONTROL',
          outputPreview: msg,
          elapsedMs: Date.now() - startedAt,
        });
        return makeToolErrorResult('HUMAN_IN_CONTROL', msg);
      }

      emitActivity(backend, {
        phase: 'start',
        toolName,
        callId,
        sessionId,
        input,
        summary,
      });

      try {
        const out = await fn(input, context);
        const isErr = typeof out !== 'string' && out.isError === true;
        const textPreview = (typeof out === 'string' ? out : out.text).slice(0, 400);
        emitActivity(backend, {
          phase: 'done',
          toolName,
          callId,
          sessionId,
          input,
          summary,
          ok: !isErr,
          isError: isErr,
          ...(isErr ? { errorCode: 'EXEC_FAILED' as const } : {}),
          outputPreview: textPreview,
          elapsedMs: Date.now() - startedAt,
        });
        return out;
      } catch (err) {
        const code = err instanceof SandboxJailError ? err.code : 'EXEC_FAILED';
        const msg = err instanceof Error ? err.message : String(err);
        emitActivity(backend, {
          phase: code === 'HUMAN_IN_CONTROL' ? 'blocked' : 'done',
          toolName,
          callId,
          sessionId,
          input,
          summary,
          ok: false,
          isError: true,
          errorCode: mapErrorCode(err),
          outputPreview: `[${code}] ${msg}`.slice(0, 400),
          elapsedMs: Date.now() - startedAt,
        });
        return makeToolErrorResult(code, msg);
      }
    };
  };

  const readFileTool: FxAgentHostTool<{
    path: string;
    start_line?: number;
    line_count?: number;
  }> = {
    name: 'read_file',
    description:
      'Read a UTF-8 text file as numbered lines, or view an image file (PNG/JPEG/GIF/WebP <= 3.75 MiB) inside the Hi0 /workspace sandbox (or linked /projects/<name>). For part of a large file, pass 1-based start_line and line_count (default 250, max 1000, 128 KiB cap).',
    idempotent: true,
    writes: false,
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'File path relative to /workspace (or /workspace/... or /projects/<name>/...).',
        },
        start_line: {
          type: 'integer',
          minimum: 1,
          description: '1-based starting line number (default 1).',
        },
        line_count: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_READ_LINE_COUNT,
          description: `Number of lines to read (default ${DEFAULT_READ_LINE_COUNT}, max ${MAX_READ_LINE_COUNT}).`,
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
    execute: wrapTool(
      'read_file',
      (input) => `read_file ${typeof input.path === 'string' ? input.path : ''}`.trim(),
      async (input) => {
        if (typeof input.path !== 'string' || !input.path.trim()) {
          throw new SandboxJailError('INVALID_INPUT', '`path` is required for read_file.');
        }
        const resolved = await resolveSandboxedPath(rootResolver, input.path, {
          allowRootDir: false,
          allowMissingParents: false,
          allowMissingLeaf: false,
          requireWritable: false,
          rejectLeafSymlink: false,
        });

        const { handle, stat: fst } = await openConfinedReadHandle(
          resolved.hostPath,
          `"${resolved.virtualPath}" is a directory. Use glob_files to list files inside a directory.`,
        );

        let rawBuf: Buffer;
        let totalFileBytes: number;
        try {
          const headerBuf = await readBytesFromHandle(handle, 0, Math.min(fst.size, 32));
          const imageMime = detectImageMimeType(resolved.hostPath, headerBuf);
          if (imageMime) {
            if (fst.size > MAX_IMAGE_FILE_BYTES) {
              throw new SandboxJailError(
                'IMAGE_TOO_LARGE',
                `Image "${resolved.virtualPath}" is ${fst.size} bytes, exceeding the 3.75 MiB (${MAX_IMAGE_FILE_BYTES} bytes) multimodal attachment limit.`,
              );
            }
            const remainingLen = Math.max(0, fst.size - headerBuf.length);
            const restBuf =
              remainingLen > 0
                ? await readBytesFromHandle(handle, headerBuf.length, remainingLen)
                : Buffer.alloc(0);
            const data =
              restBuf.length > 0
                ? Buffer.concat([headerBuf, restBuf], headerBuf.length + restBuf.length)
                : headerBuf;
            const base64 = data.toString('base64');
            const img: SandboxImageAttachment = {
              type: 'image',
              mimeType: imageMime,
              mediaType: imageMime,
              data: base64,
            };
            return {
              type: 'libfx.tool-result',
              text: `Read image ${resolved.virtualPath} (${imageMime}, ${data.length} bytes)`,
              images: [img],
            };
          }

          // Read text file (cap raw disk read so multi-GB files never exhaust memory)
          const MAX_RAW_TEXT_SCAN_BYTES = 16 * 1024 * 1024;
          const targetReadBytes = Math.min(fst.size, MAX_RAW_TEXT_SCAN_BYTES);
          const remainingLen = Math.max(0, targetReadBytes - headerBuf.length);
          const restBuf =
            remainingLen > 0
              ? await readBytesFromHandle(handle, headerBuf.length, remainingLen)
              : Buffer.alloc(0);
          rawBuf =
            restBuf.length > 0
              ? Buffer.concat([headerBuf, restBuf], headerBuf.length + restBuf.length)
              : headerBuf;
          totalFileBytes = fst.size;
        } finally {
          await handle.close();
        }
        if (isProbablyBinary(rawBuf)) {
          throw new SandboxJailError(
            'BINARY_FILE',
            `"${resolved.virtualPath}" (${totalFileBytes} bytes) is a binary file and cannot be read as UTF-8 text.`,
          );
        }

        const text =
          rawBuf.length < totalFileBytes
            ? trimUtf8HeadBuffer(rawBuf, rawBuf.length)
            : rawBuf.toString('utf8');

        if (text.length === 0 && totalFileBytes === 0) {
          return `${resolved.virtualPath} (empty file, 0 lines)`;
        }

        const allLines = text.split(/\r?\n/);
        const totalLines = allLines.length;
        const startLine = clampInt(input.start_line, 1, 1, Math.max(1, totalLines + 1));
        const lineCount = clampInt(
          input.line_count,
          DEFAULT_READ_LINE_COUNT,
          1,
          MAX_READ_LINE_COUNT,
        );

        if (startLine > totalLines) {
          return `${resolved.virtualPath}: start_line ${startLine} is past end of file (${totalLines} total lines).`;
        }

        const maxEndLine = Math.min(totalLines, startLine + lineCount - 1);
        const padWidth = String(maxEndLine).length;
        const outputLines: string[] = [];
        const footerReserveBytes = 192;
        const contentBudget = MAX_READ_FILE_BYTES - footerReserveBytes;
        let usedBytes = 0;
        let lastIncludedLine = startLine - 1;
        let hitByteCap = false;

        for (let lineNo = startLine; lineNo <= maxEndLine; lineNo += 1) {
          const rawLine = allLines[lineNo - 1] ?? '';
          const prefix = `${String(lineNo).padStart(padWidth, ' ')}| `;
          const formatted = `${prefix}${rawLine}`;
          const lineBytes = Buffer.byteLength(formatted, 'utf8') + 1;

          if (usedBytes + lineBytes > contentBudget) {
            if (outputLines.length === 0) {
              // Single ultra-long line (e.g. minified bundle): clip cleanly within byte budget
              const remain = Math.max(64, contentBudget - Buffer.byteLength(prefix, 'utf8') - 32);
              const clipped = trimUtf8HeadBuffer(Buffer.from(rawLine, 'utf8'), remain);
              outputLines.push(`${prefix}${clipped} ... [line truncated at 128 KiB cap]`);
              lastIncludedLine = lineNo;
            }
            hitByteCap = true;
            break;
          }

          outputLines.push(formatted);
          usedBytes += lineBytes;
          lastIncludedLine = lineNo;
        }

        const moreLinesRemain = lastIncludedLine < totalLines || rawBuf.length < totalFileBytes;
        const footerParts = [
          `[${resolved.virtualPath}: lines ${startLine}-${lastIncludedLine} of ${totalLines}${rawBuf.length < totalFileBytes ? '+' : ''}]`,
        ];
        if (hitByteCap) {
          footerParts.push(
            `[Output capped at 128 KiB; pass start_line=${lastIncludedLine + 1} to continue]`,
          );
        } else if (moreLinesRemain) {
          footerParts.push(`[Pass start_line=${lastIncludedLine + 1} to read further]`);
        }

        return `${outputLines.join('\n')}\n${footerParts.join(' ')}`;
      },
    ),
  };

  const globFilesTool: FxAgentHostTool<{
    pattern: string;
    path?: string;
    mode?: 'matches' | 'count';
  }> = {
    name: 'glob_files',
    description:
      'Find files whose paths match a glob pattern inside the Hi0 /workspace sandbox (or linked /projects/<name>). mode="count" returns only the number of matches; skips .git and node_modules by default unless named in pattern (max 200 listed paths).',
    idempotent: true,
    writes: false,
    inputSchema: {
      type: 'object',
      properties: {
        pattern: {
          type: 'string',
          description: 'Glob pattern such as "**/*.ts", "src/*.tsx", or "*.json".',
        },
        path: {
          type: 'string',
          description: 'Optional directory inside /workspace or /projects/<name> (defaults to /workspace).',
        },
        mode: {
          type: 'string',
          enum: ['matches', 'count'],
          description: 'Return listed file paths ("matches", default, max 200) or total match count ("count").',
        },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
    execute: wrapTool(
      'glob_files',
      (input) => `glob_files ${typeof input.pattern === 'string' ? input.pattern : ''}`.trim(),
      async (input, context) => {
        if (typeof input.pattern !== 'string' || !input.pattern.trim()) {
          throw new SandboxJailError('INVALID_INPUT', '`pattern` is required for glob_files.');
        }
        if (input.pattern.includes('..')) {
          throw new SandboxJailError(
            'SANDBOX_PATH_ESCAPED',
            '`..` segments are not permitted in glob_files pattern.',
          );
        }

        const resolved = await resolveSandboxedPath(rootResolver, input.path, {
          allowRootDir: true,
          allowMissingParents: false,
          allowMissingLeaf: false,
          requireWritable: false,
          rejectLeafSymlink: false,
        });

        const st = await fsPromises.stat(resolved.hostPath);
        if (!st.isDirectory()) {
          throw new SandboxJailError(
            'NOT_DIRECTORY',
            `"${resolved.virtualPath}" is not a directory.`,
          );
        }

        const includeGit =
          patternExplicitlyNamesDir(input.pattern, '.git') ||
          patternExplicitlyNamesDir(resolved.virtualPath, '.git');
        const includeNodeModules =
          patternExplicitlyNamesDir(input.pattern, 'node_modules') ||
          patternExplicitlyNamesDir(resolved.virtualPath, 'node_modules');

        const matcher = compileGlobMatcher(input.pattern);
        const shouldDescendDir = compileGlobDirPruner(input.pattern);
        const allowedRoots = await resolved.getAllRoots();
        const candidates = await walkConfinedFiles({
          baseHostPath: resolved.hostPath,
          baseVirtualPath: resolved.virtualPath,
          allowedRoots,
          includeGit,
          includeNodeModules,
          signal: context.signal,
          shouldDescendDir,
          fileFilter: matcher,
        });

        const matched = candidates.map((file) => file.virtualPath);

        const mode = input.mode === 'count' ? 'count' : 'matches';
        if (mode === 'count') {
          return `${matched.length} matching files in ${resolved.virtualPath} for pattern "${input.pattern}".`;
        }

        if (matched.length === 0) {
          return `No files matched "${input.pattern}" in ${resolved.virtualPath}.`;
        }

        const listed = matched.slice(0, MAX_GLOB_LISTED_MATCHES);
        if (matched.length > MAX_GLOB_LISTED_MATCHES) {
          return `${listed.join('\n')}\n... [Showing ${MAX_GLOB_LISTED_MATCHES} of ${matched.length} total matching files; narrow pattern or path to view more]`;
        }
        return `${listed.join('\n')}\n[${matched.length} matching file${matched.length === 1 ? '' : 's'}]`;
      },
    ),
  };

  const grepFilesTool: FxAgentHostTool<{
    pattern: string;
    path?: string;
    include?: string;
    case_insensitive?: boolean;
    mode?: 'matches' | 'files_with_matches' | 'count';
    head_limit?: number;
    offset?: number;
    context_lines?: number;
  }> = {
    name: 'grep_files',
    description:
      'Search file contents for literal plain text (not a regex) inside the Hi0 /workspace sandbox (or linked /projects/<name>). Supports include glob, case_insensitive, mode ("matches" | "files_with_matches" | "count"), head_limit, offset, and context_lines.',
    idempotent: true,
    writes: false,
    inputSchema: {
      type: 'object',
      properties: {
        pattern: {
          type: 'string',
          description: 'Non-empty literal plain-text string to search for.',
        },
        path: {
          type: 'string',
          description: 'Optional directory or single file path inside /workspace or /projects/<name>.',
        },
        include: {
          type: 'string',
          description: 'Optional file glob filter (e.g. "*.ts" or "src/**/*.tsx").',
        },
        case_insensitive: {
          type: 'boolean',
          description: 'Case-insensitive literal search when true (default false).',
        },
        mode: {
          type: 'string',
          enum: ['matches', 'files_with_matches', 'count'],
          description: 'Output mode (default "matches").',
        },
        head_limit: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_GREP_HEAD_LIMIT,
          description: `Maximum items to return after offset (default ${DEFAULT_GREP_HEAD_LIMIT}, max ${MAX_GREP_HEAD_LIMIT}).`,
        },
        offset: {
          type: 'integer',
          minimum: 0,
          description: '0-based result offset for pagination (default 0).',
        },
        context_lines: {
          type: 'integer',
          minimum: 0,
          maximum: MAX_GREP_CONTEXT_LINES,
          description: 'Number of surrounding context lines around each match (0-10, default 0).',
        },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
    execute: wrapTool(
      'grep_files',
      (input) => `grep_files "${typeof input.pattern === 'string' ? input.pattern.slice(0, 48) : ''}"`,
      async (input, context) => {
        if (typeof input.pattern !== 'string' || input.pattern.length === 0) {
          throw new SandboxJailError(
            'INVALID_INPUT',
            '`pattern` must be a non-empty literal string for grep_files.',
          );
        }

        const resolved = await resolveSandboxedPath(rootResolver, input.path, {
          allowRootDir: true,
          allowMissingParents: false,
          allowMissingLeaf: false,
          requireWritable: false,
          rejectLeafSymlink: false,
        });

        const includeRaw = typeof input.include === 'string' ? input.include.trim() : '';
        if (includeRaw.includes('..')) {
          throw new SandboxJailError(
            'SANDBOX_PATH_ESCAPED',
            '`..` segments are not permitted in grep_files include glob.',
          );
        }
        const includeHasSlash = includeRaw.replace(/\\/g, '/').includes('/');
        const includeMatcher = includeRaw ? compileGlobMatcher(includeRaw) : null;
        const includeFileFilter = includeMatcher
          ? (relPosixPath: string) =>
              includeMatcher(includeHasSlash ? relPosixPath : basename(relPosixPath))
          : undefined;
        const includeDirPruner =
          includeMatcher && includeHasSlash ? compileGlobDirPruner(includeRaw) : undefined;

        const st = await fsPromises.stat(resolved.hostPath);
        let filesToScan: WalkedSandboxFile[];
        if (st.isFile()) {
          const singleRel = basename(resolved.virtualPath);
          filesToScan =
            !includeFileFilter || includeFileFilter(singleRel)
              ? [
                  {
                    relPosixPath: singleRel,
                    virtualPath: resolved.virtualPath,
                    hostRealPath: await fsPromises.realpath(resolved.hostPath),
                  },
                ]
              : [];
        } else if (st.isDirectory()) {
          const includeGit =
            patternExplicitlyNamesDir(includeRaw, '.git') ||
            patternExplicitlyNamesDir(resolved.virtualPath, '.git');
          const includeNodeModules =
            patternExplicitlyNamesDir(includeRaw, 'node_modules') ||
            patternExplicitlyNamesDir(resolved.virtualPath, 'node_modules');
          const allowedRoots = await resolved.getAllRoots();
          filesToScan = await walkConfinedFiles({
            baseHostPath: resolved.hostPath,
            baseVirtualPath: resolved.virtualPath,
            allowedRoots,
            includeGit,
            includeNodeModules,
            signal: context.signal,
            shouldDescendDir: includeDirPruner,
            fileFilter: includeFileFilter,
          });
        } else {
          throw new SandboxJailError(
            'INVALID_INPUT',
            `"${resolved.virtualPath}" is neither a regular file nor a directory.`,
          );
        }

        const caseInsensitive = input.case_insensitive === true;
        const needle = caseInsensitive ? input.pattern.toLowerCase() : input.pattern;
        const mode =
          input.mode === 'files_with_matches' || input.mode === 'count' ? input.mode : 'matches';
        const headLimit = clampInt(input.head_limit, DEFAULT_GREP_HEAD_LIMIT, 1, MAX_GREP_HEAD_LIMIT);
        const offset = clampInt(input.offset, 0, 0, 1_000_000);
        const contextLines = clampInt(input.context_lines, 0, 0, MAX_GREP_CONTEXT_LINES);

        if (input.pattern.includes('\n') || input.pattern.includes('\r')) {
          return `No matches found for "${input.pattern}" in ${resolved.virtualPath}.`;
        }

        const filteredCandidates = filesToScan;

        const isAsciiNeedle = isAsciiString(needle);
        const needleBuf =
          !caseInsensitive && !input.pattern.includes('\uFFFD')
            ? Buffer.from(input.pattern, 'utf8')
            : null;
        const asciiLowerNeedleBuf =
          caseInsensitive && isAsciiNeedle ? Buffer.from(needle, 'ascii') : null;

        const earlyExitEnabled = mode === 'matches' || mode === 'files_with_matches';
        const targetItems = earlyExitEnabled ? offset + headLimit + 1 : Number.POSITIVE_INFINITY;
        const step = Math.max(1, needle.length);

        const perFileResults: Array<{
          virtualPath: string;
          count: number;
          blocks: string[];
          truncated: boolean;
        } | null> = new Array(filteredCandidates.length).fill(null);
        const completed = new Uint8Array(filteredCandidates.length);
        let nextCandidateIdx = 0;
        let completedPrefix = 0;
        let prefixItems = 0;
        let prefixTruncated = false;
        let stopEarly = false;

        const markCompleted = (idx: number): void => {
          completed[idx] = 1;
          while (completedPrefix < filteredCandidates.length && completed[completedPrefix] === 1) {
            const item = perFileResults[completedPrefix];
            if (item) {
              if (mode === 'files_with_matches') {
                prefixItems += 1;
              } else if (mode === 'matches') {
                prefixItems += item.blocks.length;
                if (item.truncated) {
                  prefixTruncated = true;
                }
              }
            }
            completedPrefix += 1;
            if (earlyExitEnabled && (prefixItems >= targetItems || prefixTruncated)) {
              stopEarly = true;
              break;
            }
          }
        };

        const scanWorker = async (): Promise<void> => {
          while (true) {
            if (context.signal?.aborted || stopEarly) return;
            const currentIdx = nextCandidateIdx;
            nextCandidateIdx += 1;
            if (currentIdx >= filteredCandidates.length) return;
            const candidate = filteredCandidates[currentIdx]!;

            let rawBuf: Buffer;
            try {
              const res = await readRegularFileBytes(candidate.hostRealPath, {
                failIfLargerThan: MAX_GREP_SCAN_FILE_BYTES,
              });
              rawBuf = res.data;
            } catch {
              if (context.signal?.aborted || stopEarly) return;
              markCompleted(currentIdx);
              continue;
            }
            if (context.signal?.aborted || stopEarly) return;
            if (isProbablyBinary(rawBuf)) {
              markCompleted(currentIdx);
              continue;
            }

            if (needleBuf !== null) {
              if (rawBuf.indexOf(needleBuf) === -1) {
                markCompleted(currentIdx);
                continue;
              }
              if (mode === 'files_with_matches') {
                perFileResults[currentIdx] = {
                  virtualPath: candidate.virtualPath,
                  count: 1,
                  blocks: [],
                  truncated: false,
                };
                markCompleted(currentIdx);
                continue;
              }
            } else if (asciiLowerNeedleBuf !== null) {
              if (bufferIndexOfAsciiCaseInsensitive(rawBuf, asciiLowerNeedleBuf) === -1) {
                markCompleted(currentIdx);
                continue;
              }
              if (mode === 'files_with_matches') {
                perFileResults[currentIdx] = {
                  virtualPath: candidate.virtualPath,
                  count: 1,
                  blocks: [],
                  truncated: false,
                };
                markCompleted(currentIdx);
                continue;
              }
            }

            const content = rawBuf.toString('utf8');
            const haystack = caseInsensitive ? content.toLowerCase() : content;
            let hit = haystack.indexOf(needle, 0);
            if (hit === -1) {
              markCompleted(currentIdx);
              continue;
            }

            if (mode === 'files_with_matches') {
              perFileResults[currentIdx] = {
                virtualPath: candidate.virtualPath,
                count: 1,
                blocks: [],
                truncated: false,
              };
              markCompleted(currentIdx);
              continue;
            }

            if (mode === 'count') {
              let fileMatchCount = 0;
              while (hit !== -1) {
                fileMatchCount += 1;
                hit = haystack.indexOf(needle, hit + step);
              }
              perFileResults[currentIdx] = {
                virtualPath: candidate.virtualPath,
                count: fileMatchCount,
                blocks: [],
                truncated: false,
              };
              markCompleted(currentIdx);
              continue;
            }

            const matchedLines: Array<{ lineIdx: number; lineStart: number; lineEnd: number }> = [];
            let lineNum = 0;
            let lastLineStart = 0;
            let fileMatchCount = 0;
            let fileTruncated = false;

            while (hit !== -1) {
              if (matchedLines.length >= targetItems) {
                fileTruncated = true;
                break;
              }
              let nlIdx = haystack.indexOf('\n', lastLineStart);
              while (nlIdx !== -1 && nlIdx < hit) {
                lineNum += 1;
                lastLineStart = nlIdx + 1;
                nlIdx = haystack.indexOf('\n', lastLineStart);
              }
              const lineStart = lastLineStart;
              const lineEnd = nlIdx === -1 ? haystack.length : nlIdx;
              fileMatchCount += 1;
              let nextHit = haystack.indexOf(needle, hit + step);
              while (nextHit !== -1 && nextHit < lineEnd) {
                fileMatchCount += 1;
                nextHit = haystack.indexOf(needle, nextHit + step);
              }
              matchedLines.push({ lineIdx: lineNum, lineStart, lineEnd });
              if (nlIdx === -1) break;
              lineNum += 1;
              lastLineStart = nlIdx + 1;
              hit = nextHit;
            }

            if (matchedLines.length === 0) {
              markCompleted(currentIdx);
              continue;
            }

            const aligned = haystack.length === content.length;
            if (!aligned) {
              let cLineNum = 0;
              let cLineStart = 0;
              for (const entry of matchedLines) {
                let cNl = content.indexOf('\n', cLineStart);
                while (cLineNum < entry.lineIdx && cNl !== -1) {
                  cLineNum += 1;
                  cLineStart = cNl + 1;
                  cNl = content.indexOf('\n', cLineStart);
                }
                entry.lineStart = cLineStart;
                entry.lineEnd = cNl === -1 ? content.length : cNl;
              }
            }

            const blocks: string[] = [];
            if (contextLines === 0) {
              for (const entry of matchedLines) {
                const textLine = extractGrepLineText(content, entry.lineStart, entry.lineEnd);
                blocks.push(`${candidate.virtualPath}:${entry.lineIdx + 1}: ${textLine}`);
              }
            } else {
              const hitSet = new Set(matchedLines.map((m) => m.lineIdx));
              const lastMatchedLineIdx = matchedLines[matchedLines.length - 1]!.lineIdx;
              for (const entry of matchedLines) {
                const beforeLines: Array<{ lineIdx: number; text: string }> = [];
                let curStart = entry.lineStart;
                let curIdx = entry.lineIdx;
                for (let k = 0; k < contextLines && curStart > 0; k += 1) {
                  const prevEnd = curStart - 1;
                  const prevNl = prevEnd > 0 ? content.lastIndexOf('\n', prevEnd - 1) : -1;
                  const prevStart = prevNl === -1 ? 0 : prevNl + 1;
                  curIdx -= 1;
                  beforeLines.push({
                    lineIdx: curIdx,
                    text: extractGrepLineText(content, prevStart, prevEnd),
                  });
                  curStart = prevStart;
                }
                beforeLines.reverse();

                const blockLines: string[] = [];
                for (const b of beforeLines) {
                  const sepChar = hitSet.has(b.lineIdx) ? ':' : '-';
                  blockLines.push(`${candidate.virtualPath}${sepChar}${b.lineIdx + 1}${sepChar} ${b.text}`);
                }

                const matchedText = extractGrepLineText(content, entry.lineStart, entry.lineEnd);
                blockLines.push(`${candidate.virtualPath}:${entry.lineIdx + 1}: ${matchedText}`);

                let curEnd = entry.lineEnd;
                let curAfterIdx = entry.lineIdx;
                for (let k = 0; k < contextLines && curEnd < content.length; k += 1) {
                  const nextStart = curEnd + 1;
                  const nextNl = content.indexOf('\n', nextStart);
                  const nextEnd = nextNl === -1 ? content.length : nextNl;
                  curAfterIdx += 1;
                  const isHit =
                    hitSet.has(curAfterIdx) ||
                    (fileTruncated &&
                      curAfterIdx > lastMatchedLineIdx &&
                      (aligned
                        ? haystack.slice(nextStart, nextEnd).includes(needle)
                        : content.slice(nextStart, nextEnd).toLowerCase().includes(needle)));
                  const sepChar = isHit ? ':' : '-';
                  const afterText = extractGrepLineText(content, nextStart, nextEnd);
                  blockLines.push(`${candidate.virtualPath}${sepChar}${curAfterIdx + 1}${sepChar} ${afterText}`);
                  curEnd = nextEnd;
                }

                blocks.push(blockLines.join('\n'));
              }
            }

            perFileResults[currentIdx] = {
              virtualPath: candidate.virtualPath,
              count: fileMatchCount,
              blocks,
              truncated: fileTruncated,
            };
            markCompleted(currentIdx);
          }
        };

        const workerCount = Math.min(GREP_FILE_CONCURRENCY, filteredCandidates.length);
        if (workerCount > 0) {
          await Promise.all(Array.from({ length: workerCount }, () => scanWorker()));
        }

        const assembleLimit = stopEarly ? completedPrefix : filteredCandidates.length;
        const matchedFiles: Array<{ virtualPath: string; count: number }> = [];
        const matchBlocks: string[] = [];
        let totalOccurrences = 0;
        for (let i = 0; i < assembleLimit; i += 1) {
          const item = perFileResults[i];
          if (!item) continue;
          totalOccurrences += item.count;
          matchedFiles.push({ virtualPath: item.virtualPath, count: item.count });
          if (mode === 'matches') {
            for (const block of item.blocks) {
              matchBlocks.push(block);
            }
          }
        }

        if (matchedFiles.length === 0) {
          return `No matches found for "${input.pattern}" in ${resolved.virtualPath}.`;
        }

        const truncated =
          earlyExitEnabled &&
          !context.signal?.aborted &&
          (prefixTruncated || completedPrefix < filteredCandidates.length);

        if (mode === 'files_with_matches') {
          const page = matchedFiles.slice(offset, offset + headLimit).map((f) => f.virtualPath);
          const footer = truncated
            ? `[Showing ${page.length} of ${matchedFiles.length}+ matching files (truncated; increase head_limit or offset to view more)]`
            : `[Showing ${page.length} of ${matchedFiles.length} matching files]`;
          return truncateHeadTailUtf8(`${page.join('\n')}\n${footer}`, MAX_TOOL_RESULT_BYTES).text;
        }

        if (mode === 'count') {
          const page = matchedFiles
            .slice(offset, offset + headLimit)
            .map((f) => `${f.virtualPath}: ${f.count}`);
          const footer = `[Total: ${totalOccurrences} matches across ${matchedFiles.length} files]`;
          return truncateHeadTailUtf8(`${page.join('\n')}\n${footer}`, MAX_TOOL_RESULT_BYTES).text;
        }

        const page = matchBlocks.slice(offset, offset + headLimit);
        const joiner = contextLines > 0 ? '\n--\n' : '\n';
        const footer = truncated
          ? `[Showing ${page.length} of ${matchBlocks.length}+ matching lines (truncated; increase head_limit or offset to view more)]`
          : `[Showing ${page.length} of ${matchBlocks.length} matching lines (${totalOccurrences} occurrences across ${matchedFiles.length} files)]`;
        return truncateHeadTailUtf8(`${page.join(joiner)}\n${footer}`, MAX_TOOL_RESULT_BYTES).text;
      },
    ),
  };

  const editFileTool: FxAgentHostTool<{
    path: string;
    old_string: string;
    new_string: string;
    replace_all?: boolean;
  }> = {
    name: 'edit_file',
    description:
      'Replace old_string with new_string in an existing UTF-8 file inside /workspace (or writable /projects/<name>). old_string must match the file exactly, including whitespace, and appear uniquely unless replace_all is true. One reply has a limited number of output tokens: make at most a few edits in each reply, and split a large change across several replies.',
    idempotent: false,
    writes: true,
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Target file path inside /workspace or writable /projects/<name>.',
        },
        old_string: {
          type: 'string',
          description: 'Exact existing text to replace (must be non-empty and match uniquely unless replace_all is true).',
        },
        new_string: {
          type: 'string',
          description: 'Replacement text.',
        },
        replace_all: {
          type: 'boolean',
          description: 'Replace every occurrence of old_string when true (default false).',
        },
      },
      required: ['path', 'old_string', 'new_string'],
      additionalProperties: false,
    },
    execute: wrapTool(
      'edit_file',
      (input) => `edit_file ${typeof input.path === 'string' ? input.path : ''}`.trim(),
      async (input) => {
        if (typeof input.path !== 'string' || !input.path.trim()) {
          throw new SandboxJailError('INVALID_INPUT', '`path` is required for edit_file.');
        }
        if (typeof input.old_string !== 'string' || input.old_string.length === 0) {
          throw new SandboxJailError(
            'INVALID_INPUT',
            '`old_string` must be a non-empty string for edit_file. Use write_file to create or overwrite an entire file.',
          );
        }
        if (typeof input.new_string !== 'string') {
          throw new SandboxJailError('INVALID_INPUT', '`new_string` must be a string for edit_file.');
        }
        if (input.old_string === input.new_string) {
          throw new SandboxJailError(
            'EDIT_CONFLICT',
            '`old_string` and `new_string` are identical; provide a modified `new_string`.',
          );
        }

        const resolved = await resolveSandboxedPath(rootResolver, input.path, {
          allowRootDir: false,
          allowMissingParents: false,
          allowMissingLeaf: false,
          requireWritable: true,
          rejectLeafSymlink: true,
        });

        const { data: rawBuf } = await readRegularFileBytes(resolved.hostPath, {
          failIfLargerThan: MAX_WRITE_FILE_BYTES,
        });
        if (isProbablyBinary(rawBuf)) {
          throw new SandboxJailError(
            'BINARY_FILE',
            `Cannot apply text edit_file to binary file "${resolved.virtualPath}".`,
          );
        }

        const original = rawBuf.toString('utf8');
        const matchOffsets: number[] = [];
        let cursor = 0;
        while (cursor <= original.length) {
          const hit = original.indexOf(input.old_string, cursor);
          if (hit === -1) break;
          matchOffsets.push(hit);
          cursor = hit + input.old_string.length;
        }

        if (matchOffsets.length === 0) {
          throw new SandboxJailError(
            'EDIT_CONFLICT',
            `0 matches found for \`old_string\` in ${resolved.virtualPath}. Recovery: call \`read_file\` on ${resolved.virtualPath} around the target section to inspect exact current lines, whitespace, and indentation before retrying \`edit_file\`.`,
          );
        }

        const replaceAll = input.replace_all === true;
        if (!replaceAll && matchOffsets.length > 1) {
          const lineNumbers = matchOffsets.slice(0, 10).map((offset) => {
            let line = 1;
            for (let i = 0; i < offset; i += 1) {
              if (original.charCodeAt(i) === 10) line += 1;
            }
            return line;
          });
          const extra = matchOffsets.length > 10 ? ', ...' : '';
          throw new SandboxJailError(
            'EDIT_CONFLICT',
            `Ambiguous edit: \`old_string\` matched ${matchOffsets.length} locations in ${resolved.virtualPath} (at lines ${lineNumbers.join(', ')}${extra}). Recovery: include more surrounding lines in \`old_string\` to uniquely identify the target block, or pass \`replace_all: true\` to replace all ${matchOffsets.length} occurrences.`,
          );
        }

        let updated: string;
        if (replaceAll) {
          updated = original.split(input.old_string).join(input.new_string);
        } else {
          const first = matchOffsets[0]!;
          updated =
            original.slice(0, first) +
            input.new_string +
            original.slice(first + input.old_string.length);
        }

        const { bytes } = await atomicWriteSandboxFile(resolved, updated);
        return `Edited ${resolved.virtualPath} (${matchOffsets.length} replacement${matchOffsets.length === 1 ? '' : 's'}, ${bytes} bytes).`;
      },
    ),
  };

  const writeFileTool: FxAgentHostTool<{
    path: string;
    content: string;
  }> = {
    name: 'write_file',
    description:
      'Create a file, or overwrite one, with the complete UTF-8 content given inside /workspace (or writable /projects/<name>). One reply has a limited number of output tokens: write a large file in parts, the first with write_file and the rest with edit_file in later replies.',
    idempotent: false,
    writes: true,
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Target file path inside /workspace or writable /projects/<name>.',
        },
        content: {
          type: 'string',
          description: 'Full UTF-8 file content to write atomically.',
        },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
    execute: wrapTool(
      'write_file',
      (input) => `write_file ${typeof input.path === 'string' ? input.path : ''}`.trim(),
      async (input) => {
        if (typeof input.path !== 'string' || !input.path.trim()) {
          throw new SandboxJailError('INVALID_INPUT', '`path` is required for write_file.');
        }
        if (typeof input.content !== 'string') {
          throw new SandboxJailError('INVALID_INPUT', '`content` string is required for write_file.');
        }

        const resolved = await resolveSandboxedPath(rootResolver, input.path, {
          allowRootDir: false,
          allowMissingParents: true,
          allowMissingLeaf: true,
          requireWritable: true,
          rejectLeafSymlink: true,
        });

        const { bytes, lines } = await atomicWriteSandboxFile(resolved, input.content);
        return `Wrote ${resolved.virtualPath} (${bytes} bytes, ${lines} lines).`;
      },
    ),
  };

  const shellTool: FxAgentHostTool<{
    command: string;
    description?: string;
    cwd?: string;
    timeout_ms?: number;
  }> = {
    name: 'shell',
    description:
      'Run a concise CLI command strictly inside the isolated Hi0 Linux container VM (/workspace or linked /projects/<name>; never on the host OS). Best for package/env installs (uv/pip/npm/apt), git, compilers, and quick CLI checks; always pass a brief `description` (2-6 words in the user’s language) for the task timeline. For multi-step Python workflows, data analysis scripts, or browser/GUI automation, prefer `hi0_execute` (Code Mode with `hi0.phase(...)`) to batch steps cleanly. Never use `cat << EOF` or shell redirection to write/edit files—use `write_file`, `edit_file`, `read_file`, `glob_files`, and `grep_files`. Each call starts a new shell, so `cd` and `export` do not carry over. Enforces a 48 KiB head+tail output cap.',
    idempotent: false,
    writes: true,
    inputSchema: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: 'Shell command to execute inside the Hi0 container.',
        },
        description: {
          type: 'string',
          description:
            'Brief 2-6 word human-readable summary of this step in the user’s language (e.g. "Install Python packages", "检查 Python/R 环境").',
        },
        cwd: {
          type: 'string',
          description: 'Optional working directory inside container (defaults to "/workspace").',
        },
        timeout_ms: {
          type: 'integer',
          minimum: 100,
          maximum: MAX_SHELL_TIMEOUT_MS,
          description: `Execution timeout in milliseconds (default ${DEFAULT_SHELL_TIMEOUT_MS}, max ${MAX_SHELL_TIMEOUT_MS}).`,
        },
      },
      required: ['command'],
      additionalProperties: false,
    },
    execute: wrapTool(
      'shell',
      (input) => {
        const desc = typeof input.description === 'string' ? input.description.trim() : '';
        if (desc) return desc.slice(0, 80);
        return `shell ${typeof input.command === 'string' ? input.command.slice(0, 64) : ''}`.trim();
      },
      async (input, context) => {
        if (typeof input.command !== 'string' || !input.command.trim()) {
          throw new SandboxJailError('INVALID_INPUT', '`command` must be a non-empty string for shell.');
        }
        if (context.signal?.aborted) {
          throw new SandboxJailError('CANCELLED', 'Shell command cancelled before execution.');
        }

        const containerCwd = await resolveSandboxedContainerCwd(rootResolver, input.cwd);
        const timeoutMs = clampInt(
          input.timeout_ms,
          DEFAULT_SHELL_TIMEOUT_MS,
          100,
          MAX_SHELL_TIMEOUT_MS,
        );

        const available = backend.execInContainer
          ? backend.isContainerAvailable
            ? await backend.isContainerAvailable()
            : true
          : false;
        if (!available || !backend.execInContainer) {
          throw new SandboxJailError(
            'CONTAINER_OFFLINE',
            'Hi0 container runtime is offline or unavailable. For host safety, `shell` executes exclusively inside the isolated Hi0 Linux container VM and never falls back to the host OS. Ensure the Hi0 container runtime is running first (or use read_file/glob_files/grep_files/edit_file/write_file on /workspace).',
          );
        }

        const stdoutRing = new HeadTailByteRing(MAX_TOOL_RESULT_BYTES);
        const stderrRing = new HeadTailByteRing(MAX_TOOL_RESULT_BYTES);
        let streamedStdout = false;
        let streamedStderr = false;

        const execController = new AbortController();
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          execController.abort(new Error(`Shell command timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();

        const onCallerAbort = () => {
          execController.abort(context.signal?.reason ?? new Error('Cancelled'));
        };
        if (context.signal) {
          if (context.signal.aborted) {
            clearTimeout(timer);
            throw new SandboxJailError('CANCELLED', 'Shell command cancelled.');
          }
          context.signal.addEventListener('abort', onCallerAbort, { once: true });
        }

        const callId = context.executionId || `shell_${Date.now()}`;
        const sessionId = context.sessionId || 'managed';

        let settled = false;
        const abortWait = new Promise<SandboxShellExecResult>((resolveAbort) => {
          execController.signal.addEventListener(
            'abort',
            () => {
              settled = true;
              resolveAbort({
                exitCode: timedOut ? 124 : 130,
                stdout: '',
                stderr: timedOut
                  ? `Command timed out after ${timeoutMs}ms`
                  : 'Command cancelled via AbortSignal',
                timedOut,
                aborted: !timedOut,
              });
            },
            { once: true },
          );
        });

        let execRes: SandboxShellExecResult;
        try {
          const execPromise = backend.execInContainer(input.command, {
            cwd: containerCwd,
            timeoutMs,
            signal: execController.signal,
            onChunk: (stream, chunk) => {
              if (settled || !chunk) return;
              if (stream === 'stdout') {
                streamedStdout = true;
                stdoutRing.append(chunk);
              } else {
                streamedStderr = true;
                stderrRing.append(chunk);
              }
              emitActivity(backend, {
                phase: 'chunk',
                toolName: 'shell',
                callId,
                sessionId,
                stream,
                chunk,
              });
            },
          });
          void execPromise.catch(() => undefined);
          execRes = await Promise.race([execPromise, abortWait]);
        } finally {
          settled = true;
          clearTimeout(timer);
          context.signal?.removeEventListener('abort', onCallerAbort);
        }

        if (!streamedStdout && execRes.stdout) {
          stdoutRing.append(execRes.stdout);
        }
        if (!streamedStderr && execRes.stderr) {
          stderrRing.append(execRes.stderr);
        }

        const wasAborted = Boolean(execRes.aborted || context.signal?.aborted);
        const wasTimedOut = Boolean(execRes.timedOut || timedOut);
        const formatted = formatBoundedShellOutput(
          {
            exitCode: execRes.exitCode,
            cwd: containerCwd,
            timedOut: wasTimedOut,
            aborted: wasAborted,
            stdoutRing,
            stderrRing,
          },
          MAX_TOOL_RESULT_BYTES,
        );

        if (wasAborted || wasTimedOut || execRes.exitCode !== 0) {
          return {
            type: 'libfx.tool-result',
            text: formatted,
            images: [],
            isError: true,
          };
        }
        return formatted;
      },
    ),
  };

  return [
    readFileTool,
    globFilesTool,
    grepFilesTool,
    editFileTool,
    writeFileTool,
    shellTool,
  ];
}
