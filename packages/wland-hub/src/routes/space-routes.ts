import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  read,
  readdirSync,
  renameSync,
  unlinkSync,
  utimesSync,
  write,
  type Stats,
} from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir as osTmpdir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream';
import { promisify } from 'node:util';
import type { HubServerEvent } from '@hi0/protocol';
import type { ActivityStreamEvent, PendingHostFolderLinkRequest } from '../activity.js';
import type { InputArbiter } from '../arbiter.js';
import type { HandbackWaitResolution } from '../control-coordinator.js';
import type { HostFolderLinkApprovalResult } from '../mcp-runtime.js';
import { isUnsafeDirectOpenTarget } from '../platform.js';
import type { RuntimeBootstrapManager } from '../runtime-bootstrap.js';
import type { NetworkEgressPolicy } from '../network-egress.js';
import {
  DEFAULT_MAX_SPACE_UPLOAD_BYTES,
  resolveSafeSpacePath,
  safeOpenRegularFileNoFollow,
  safeStreamWriteSpaceUpload,
  SpaceProfileError,
  validateAndPrepareSpaceDir,
  validateExistingSpaceDirForSwitch,
  type LinkedHostFolder,
  type SpaceConfigManager,
  type SpaceProfile,
  type SpaceState,
} from '../space-config.js';
import { normalizeSpaceRelPath, readSafeSpaceText } from '../space-fs.js';
import { readSafeSpaceSpreadsheet } from '../spreadsheet-preview.js';
import type { VmStatus } from '../vm-driver.js';

const execFileAsync = promisify(execFile);
const readAsync = promisify(read);
const writeAsync = promisify(write);

export const THUMB_CACHE_MAX_FILES = 200;
export const THUMB_CACHE_MAX_BYTES = 64 * 1024 * 1024;
const MAX_THUMB_SOURCE_BYTES = 64 * 1024 * 1024;
const THUMB_STAGING_DIR_NAME = '.staging';
const THUMB_COPY_CHUNK_BYTES = 64 * 1024;

function ensurePrivateThumbDir(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const st = lstatSync(dirPath);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error('Thumbnail directory is not a regular directory');
  }
  if (process.platform !== 'win32') {
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
      throw new Error('Thumbnail directory is not owned by current user');
    }
    chmodSync(dirPath, 0o700);
  }
}

async function copyFdToPrivateTempFile(
  sourceFd: number,
  destPath: string,
  maxBytes: number,
): Promise<void> {
  const openFlags =
    constants.O_CREAT |
    constants.O_EXCL |
    constants.O_WRONLY |
    (constants.O_NOFOLLOW ?? 0);
  const destFd = openSync(destPath, openFlags, 0o600);
  try {
    const chunk = Buffer.allocUnsafe(Math.min(THUMB_COPY_CHUNK_BYTES, Math.max(1, maxBytes)));
    let bytesCopied = 0;
    while (bytesCopied < maxBytes) {
      const toRead = Math.min(chunk.length, maxBytes - bytesCopied);
      const { bytesRead } = await readAsync(sourceFd, chunk, 0, toRead, bytesCopied);
      if (bytesRead <= 0) break;
      let offset = 0;
      while (offset < bytesRead) {
        const { bytesWritten } = await writeAsync(destFd, chunk, offset, bytesRead - offset);
        if (bytesWritten <= 0) {
          throw new Error('Short write while staging thumbnail source');
        }
        offset += bytesWritten;
      }
      bytesCopied += bytesRead;
    }
  } finally {
    try {
      closeSync(destFd);
    } catch {
      // Ignore close error
    }
  }
}

const DISALLOWED_UPLOAD_CSRF_CONTENT_TYPE_RE =
  /^(?:text\/plain|application\/x-www-form-urlencoded|multipart\/form-data)(?:\s*;|$)/i;

function resolveConfiguredMaxUploadBytes(override?: number): number {
  if (typeof override === 'number' && Number.isFinite(override) && override > 0) {
    return Math.floor(override);
  }
  const envVal = Number(process.env.HI0_MAX_UPLOAD_BYTES);
  if (Number.isFinite(envVal) && envVal > 0) {
    return Math.floor(envVal);
  }
  return DEFAULT_MAX_SPACE_UPLOAD_BYTES;
}

function formatUploadLimitLabel(maxBytes: number): string {
  if (maxBytes >= 1024 * 1024) {
    const mb = maxBytes / (1024 * 1024);
    return Number.isInteger(mb) ? `${mb} MB` : `${mb.toFixed(1)} MB`;
  }
  if (maxBytes >= 1024) {
    const kb = maxBytes / 1024;
    return Number.isInteger(kb) ? `${kb} KB` : `${kb.toFixed(1)} KB`;
  }
  return `${maxBytes} bytes`;
}

function extractUploadFilename(req: IncomingMessage, url: URL): string {
  const fromQuery = url.searchParams.get('filename') ?? url.searchParams.get('name');
  if (fromQuery && fromQuery.trim()) {
    return fromQuery.trim();
  }
  const headerRaw =
    (typeof req.headers['x-hi0-filename'] === 'string' ? req.headers['x-hi0-filename'] : '') ||
    (typeof req.headers['x-filename'] === 'string' ? req.headers['x-filename'] : '');
  const trimmed = headerRaw.trim();
  if (!trimmed) return '';
  try {
    return decodeURIComponent(trimmed);
  } catch {
    return trimmed;
  }
}

/**
 * Enforce an LRU cap (max file count & total byte budget) on `thumb-cache/`
 * by evicting the oldest-mtime files first. Never follows symbolic links.
 */
export function pruneThumbCacheDir(
  thumbDir: string,
  maxFiles = THUMB_CACHE_MAX_FILES,
  maxBytes = THUMB_CACHE_MAX_BYTES,
): { removed: number; remainingFiles: number; remainingBytes: number } {
  let names: string[];
  try {
    names = readdirSync(thumbDir);
  } catch {
    return { removed: 0, remainingFiles: 0, remainingBytes: 0 };
  }
  const items: Array<{ fullPath: string; mtimeMs: number; size: number }> = [];
  let totalBytes = 0;
  for (const name of names) {
    if (name === THUMB_STAGING_DIR_NAME || name.startsWith('.') || name.endsWith('.tmp')) {
      continue;
    }
    const fullPath = join(thumbDir, name);
    try {
      const st = lstatSync(fullPath);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      items.push({ fullPath, mtimeMs: st.mtimeMs, size: st.size });
      totalBytes += st.size;
    } catch {
      // Ignore concurrently removed entries
    }
  }
  if (items.length <= maxFiles && totalBytes <= maxBytes) {
    return { removed: 0, remainingFiles: items.length, remainingBytes: totalBytes };
  }
  // Oldest first (LRU via mtime bumped on cache hits)
  items.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let removed = 0;
  let remainingFiles = items.length;
  for (const item of items) {
    if (remainingFiles <= maxFiles && totalBytes <= maxBytes) break;
    try {
      unlinkSync(item.fullPath);
      removed += 1;
      remainingFiles -= 1;
      totalBytes = Math.max(0, totalBytes - item.size);
    } catch {
      // Ignore unlink race
    }
  }
  return { removed, remainingFiles, remainingBytes: totalBytes };
}

export const SPACE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.pdf': 'application/pdf',
  '.csv': 'text/csv; charset=utf-8',
  '.tsv': 'text/tab-separated-values; charset=utf-8',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.ts': 'text/typescript; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.zip': 'application/zip',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
};

export function lookupMimeType(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  return SPACE_MIME_BY_EXT[ext] ?? 'application/octet-stream';
}

function parseSingleByteRange(
  rangeHeader: string,
  totalSize: number,
): { ok: true; start: number; end: number } | { ok: false } {
  const m = rangeHeader.trim().match(/^bytes=(\d*)-(\d*)$/i);
  if (!m) return { ok: false };
  const rawStart = m[1];
  const rawEnd = m[2];
  if (!rawStart && !rawEnd) return { ok: false };
  if (totalSize <= 0) return { ok: false };

  if (!rawStart) {
    const suffixLen = Number(rawEnd);
    if (!Number.isInteger(suffixLen) || suffixLen <= 0) return { ok: false };
    const start = Math.max(0, totalSize - suffixLen);
    return { ok: true, start, end: totalSize - 1 };
  }

  const start = Number(rawStart);
  if (!Number.isInteger(start) || start < 0 || start >= totalSize) {
    return { ok: false };
  }
  if (!rawEnd) {
    return { ok: true, start, end: totalSize - 1 };
  }
  const parsedEnd = Number(rawEnd);
  if (!Number.isInteger(parsedEnd) || parsedEnd < start) {
    return { ok: false };
  }
  return { ok: true, start, end: Math.min(parsedEnd, totalSize - 1) };
}

export function streamFileWithPipeline(
  req: IncomingMessage,
  res: ServerResponse,
  filePath: string,
  st: Stats,
  baseHeaders: Record<string, string | number>,
  options?: { supportRange?: boolean; fd?: number },
): void {
  const openFd = options?.fd !== undefined ? options.fd : safeOpenRegularFileNoFollow(filePath).fd;
  const effectiveSize = st.size;
  const closeOpenedFd = () => {
    try {
      closeSync(openFd);
    } catch {
      // Ignore already closed fd
    }
  };
  if (options?.supportRange) {
    const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range.trim() : '';
    if (rangeHeader && /^bytes=/i.test(rangeHeader)) {
      const parsed = parseSingleByteRange(rangeHeader, effectiveSize);
      if (!parsed.ok) {
        closeOpenedFd();
        res.writeHead(416, {
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes */${effectiveSize}`,
          'Content-Length': 0,
        });
        res.end();
        return;
      }
      const chunkLen = parsed.end - parsed.start + 1;
      res.writeHead(206, {
        ...baseHeaders,
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes ${parsed.start}-${parsed.end}/${effectiveSize}`,
        'Content-Length': chunkLen,
      });
      pipeline(
        createReadStream('', { fd: openFd, autoClose: true, start: parsed.start, end: parsed.end }),
        res,
        () => {},
      );
      return;
    }
    res.writeHead(200, {
      ...baseHeaders,
      'Accept-Ranges': 'bytes',
      'Content-Length': effectiveSize,
    });
    pipeline(createReadStream('', { fd: openFd, autoClose: true }), res, () => {});
    return;
  }

  res.writeHead(200, {
    ...baseHeaders,
    'Content-Length': effectiveSize,
  });
  pipeline(createReadStream('', { fd: openFd, autoClose: true, start: 0 }), res, () => {});
}

export interface PendingFolderLinkItem {
  request: PendingHostFolderLinkRequest;
  waiters: Set<{
    resolve: (res: HostFolderLinkApprovalResult) => void;
    timer: ReturnType<typeof setTimeout>;
  }>;
  ttlTimer: ReturnType<typeof setTimeout>;
}

export function createSpaceRouteHandler(deps: {
  baseDataDir?: string;
  workspaceDir?: string;
  frameAncestorsHeader: string | null;
  spaceConfig: SpaceConfigManager | null;
  arbiter: InputArbiter;
  bootstrap?: RuntimeBootstrapManager;
  vm?: {
    setWorkspaceDir?: (dir: string) => Promise<{ changed: boolean; recreated: boolean } | void>;
    setLinkedFolders?: (
      folders: readonly LinkedHostFolder[],
    ) => Promise<{ changed: boolean; recreated: boolean } | void>;
    stop?: () => Promise<VmStatus>;
    start?: () => Promise<VmStatus>;
    ensureRunning?: () => Promise<VmStatus>;
    switchSpaceProfile?: (target: {
      workspaceDir: string;
      linkedFolders: readonly LinkedHostFolder[];
      userStateDir?: string;
      egressPolicy?: NetworkEgressPolicy;
      startAfterSwitch?: boolean;
    }) => Promise<VmStatus>;
    status: () => Promise<VmStatus>;
  };
  issueFilePreviewUrl: (spaceDir: string, relPath: string) => string | null;
  pendingFolderLinkRequests: Map<string, PendingFolderLinkItem>;
  getCurrentSpaceState: () => SpaceState;
  setCurrentSpaceState: (next: SpaceState) => void;
  getEffectiveSpaceRoots: () => LinkedHostFolder[];
  listPendingFolderLinkRequests: () => PendingHostFolderLinkRequest[];
  linkHostFolderAndSync: (
    rawHostPath: string,
    opts?: { name?: string; readOnly?: boolean; addedBy?: string },
  ) => Promise<{
    folder?: LinkedHostFolder;
    alreadyInSpace: boolean;
    alreadyLinked: boolean;
    changed: boolean;
    reloaded: boolean;
    hostPath: string;
    containerPath: string;
    spaceRelPath: string;
    linkedFolders: LinkedHostFolder[];
  }>;
  unlinkHostFolderAndSync: (idOrPath: string) => Promise<{
    removed: LinkedHostFolder | null;
    changed: boolean;
    reloaded: boolean;
    linkedFolders: LinkedHostFolder[];
  }>;
  isFolderApprovalTakeoverActive: () => boolean;
  setFolderApprovalTakeoverActive: (active: boolean) => void;
  hasWaitingExternalTakeover: () => boolean;
  resolveHandbackWaiters: (res: HandbackWaitResolution) => void;
  performHumanHandback: (
    clientId: string,
    clearClipboard?: boolean,
    note?: string,
  ) => Promise<{ clipboardCleared: boolean }>;
  getLastHumanClientId: () => string;
  onSpaceSelected: (spaceDir: string, profile?: SpaceProfile) => Promise<void> | void;
  onActiveSpaceEgressChanged?: (policy: NetworkEgressPolicy) => Promise<void> | void;
  getSpaceBusyReasons?: () => string[];
  openInFinder: (args: string[]) => Promise<void>;
  runSips?: (args: string[], options: { timeout: number }) => Promise<void>;
  makeStateEvent: () => HubServerEvent;
  broadcastControlEvent: (ev: HubServerEvent) => void;
  broadcastActivityEvent: (ev: ActivityStreamEvent) => void;
  declaredOutputs?: { remove: (rawPath: string) => boolean };
  broadcastOutputsSnapshot?: () => Promise<unknown[]> | unknown[];
  readJsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  sendJson: (res: ServerResponse, status: number, payload: unknown) => void;
  maxUploadBytes?: number;
}) {
  let activeSpaceUploads = 0;
  let spaceLifecycleInFlight = false;
  let spaceLifecycleQueue: Promise<unknown> = Promise.resolve();

  function runSerializedSpaceLifecycle<T>(task: () => Promise<T>): Promise<T> {
    const next = spaceLifecycleQueue.then(async () => {
      spaceLifecycleInFlight = true;
      try {
        return await task();
      } finally {
        spaceLifecycleInFlight = false;
      }
    });
    spaceLifecycleQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  function collectBusyReasons(): string[] {
    const reasons: string[] = [];
    if (activeSpaceUploads > 0) {
      reasons.push('file_transfer');
    }
    const external = deps.getSpaceBusyReasons?.() ?? [];
    for (const r of external) {
      if (r && !reasons.includes(r)) {
        reasons.push(r);
      }
    }
    return reasons;
  }

  function sendSpaceError(res: ServerResponse, err: unknown): void {
    if (err instanceof SpaceProfileError) {
      deps.sendJson(res, err.statusCode, {
        ok: false,
        code: err.code,
        error: err.message,
      });
      return;
    }
    const statusCode =
      typeof (err as { statusCode?: unknown })?.statusCode === 'number'
        ? (err as { statusCode: number }).statusCode
        : 400;
    const code =
      typeof (err as { code?: unknown })?.code === 'string'
        ? (err as { code: string }).code
        : undefined;
    deps.sendJson(res, statusCode, {
      ok: false,
      ...(code ? { code } : {}),
      error: err instanceof Error ? err.message : String(err),
    });
  }

  return async function handleSpaceRoute(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<boolean> {
    if (!url.pathname.startsWith('/api/space')) {
      return false;
    }

    const currentSpaceState = deps.getCurrentSpaceState();

    if (req.method === 'GET' && url.pathname === '/api/spaces') {
      deps.sendJson(res, 200, {
        ok: true,
        activeSpaceId: currentSpaceState.activeSpaceId,
        activeSpace: currentSpaceState.activeSpace,
        spaces: currentSpaceState.spaces,
        switching: spaceLifecycleInFlight,
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/spaces') {
      if (!deps.spaceConfig) {
        deps.sendJson(res, 400, {
          ok: false,
          code: 'SPACE_PROFILES_UNAVAILABLE',
          error: 'Named Space profiles are not available in this mode',
        });
        return true;
      }
      try {
        const body = await deps.readJsonBody(req);
        const name = typeof body.name === 'string' ? body.name : '';
        const spaceDir = typeof body.spaceDir === 'string' ? body.spaceDir : '';
        const networkEgress =
          body.networkEgress && typeof body.networkEgress === 'object'
            ? (body.networkEgress as Partial<NetworkEgressPolicy>)
            : undefined;
        const preferredModelProvider =
          typeof body.preferredModelProvider === 'string'
            ? body.preferredModelProvider
            : body.preferredModelProvider === null
              ? null
              : undefined;
        const linkedFolders = Array.isArray(body.linkedFolders)
          ? (body.linkedFolders as LinkedHostFolder[])
          : undefined;

        const created = deps.spaceConfig.createSpace({
          name,
          spaceDir,
          linkedFolders,
          networkEgress,
          preferredModelProvider,
        });
        deps.setCurrentSpaceState(created.state);
        deps.sendJson(res, 201, {
          ok: true,
          space: created.space,
          activeSpaceId: created.state.activeSpaceId,
          activeSpace: created.state.activeSpace,
          spaces: created.state.spaces,
        });
      } catch (err) {
        sendSpaceError(res, err);
      }
      return true;
    }

    if (req.method === 'POST' && (url.pathname === '/api/spaces/stop' || /^\/api\/spaces\/[^/]+\/stop$/.test(url.pathname))) {
      try {
        const body = await deps.readJsonBody(req).catch(() => ({}) as Record<string, unknown>);
        const force = body.force === true;
        const busyReasons = collectBusyReasons();
        if (busyReasons.length > 0 && !force) {
          deps.sendJson(res, 409, {
            ok: false,
            code: 'SPACE_BUSY',
            busyReasons,
            error:
              'A file transfer or agent command is currently running. Confirm to stop the active Space.',
          });
          return true;
        }
        const vmStatus = await runSerializedSpaceLifecycle(async () => {
          if (!deps.vm?.stop) {
            return deps.vm ? await deps.vm.status().catch(() => null) : null;
          }
          deps.bootstrap?.setVmReconfiguring?.(true);
          try {
            const stopped = await deps.vm.stop();
            deps.bootstrap?.reconcileVmStatus?.(stopped);
            return stopped;
          } finally {
            deps.bootstrap?.setVmReconfiguring?.(false);
          }
        });
        const latestState = deps.getCurrentSpaceState();
        deps.sendJson(res, 200, {
          ok: true,
          activeSpaceId: latestState.activeSpaceId,
          activeSpace: latestState.activeSpace,
          spaces: latestState.spaces,
          ...(vmStatus ? { vm: vmStatus } : {}),
        });
      } catch (err) {
        sendSpaceError(res, err);
      }
      return true;
    }

    if (req.method === 'POST' && (url.pathname === '/api/spaces/start' || /^\/api\/spaces\/[^/]+\/start$/.test(url.pathname))) {
      try {
        const vmStatus = await runSerializedSpaceLifecycle(async () => {
          const latestState = deps.getCurrentSpaceState();
          validateExistingSpaceDirForSwitch(latestState.spaceDir);
          if (!deps.vm) return null;
          deps.bootstrap?.setVmReconfiguring?.(true);
          try {
            const started = deps.vm.start
              ? await deps.vm.start()
              : deps.vm.ensureRunning
                ? await deps.vm.ensureRunning()
                : await deps.vm.status();
            if (latestState.activeSpace?.networkEgress) {
              await Promise.resolve(
                deps.onActiveSpaceEgressChanged?.(latestState.activeSpace.networkEgress),
              );
            }
            deps.bootstrap?.reconcileVmStatus?.(started);
            return started;
          } finally {
            deps.bootstrap?.setVmReconfiguring?.(false);
          }
        });
        const latestState = deps.getCurrentSpaceState();
        deps.sendJson(res, 200, {
          ok: true,
          activeSpaceId: latestState.activeSpaceId,
          activeSpace: latestState.activeSpace,
          spaces: latestState.spaces,
          ...(vmStatus ? { vm: vmStatus } : {}),
        });
      } catch (err) {
        sendSpaceError(res, err);
      }
      return true;
    }

    const switchMatch = /^\/api\/spaces\/([^/]+)\/switch$/.exec(url.pathname);
    if (req.method === 'POST' && switchMatch) {
      if (!deps.spaceConfig) {
        deps.sendJson(res, 400, {
          ok: false,
          code: 'SPACE_PROFILES_UNAVAILABLE',
          error: 'Named Space profiles are not available in this mode',
        });
        return true;
      }
      const targetId = decodeURIComponent(switchMatch[1]);
      try {
        const body = await deps.readJsonBody(req).catch(() => ({}) as Record<string, unknown>);
        const force = body.force === true;
        const target = deps.spaceConfig.getSpaceById(targetId);
        if (!target) {
          throw new SpaceProfileError(`Space "${targetId}" not found`, 'SPACE_NOT_FOUND', 404);
        }
        // Pre-flight directory check BEFORE stopping the active VM
        validateExistingSpaceDirForSwitch(target.spaceDir);

        const busyReasons = collectBusyReasons();
        if (busyReasons.length > 0 && !force) {
          deps.sendJson(res, 409, {
            ok: false,
            code: 'SPACE_BUSY',
            busyReasons,
            error:
              'A file transfer or agent command is currently running. Confirm to stop the current Space and switch.',
          });
          return true;
        }

        const result = await runSerializedSpaceLifecycle(async () => {
          const freshTarget = deps.spaceConfig!.getSpaceById(targetId);
          if (!freshTarget) {
            throw new SpaceProfileError(`Space "${targetId}" not found`, 'SPACE_NOT_FOUND', 404);
          }
          validateExistingSpaceDirForSwitch(freshTarget.spaceDir);

          let latestVm: VmStatus | null = null;
          if (deps.vm) {
            deps.bootstrap?.setVmReconfiguring?.(true);
            try {
              if (deps.vm.switchSpaceProfile) {
                latestVm = await deps.vm.switchSpaceProfile({
                  workspaceDir: freshTarget.spaceDir,
                  linkedFolders: freshTarget.linkedFolders,
                  userStateDir: deps.spaceConfig!.getUserStateDirForSpace(freshTarget.id),
                  egressPolicy: freshTarget.networkEgress,
                  startAfterSwitch: true,
                });
              } else {
                if (deps.vm.stop) {
                  await deps.vm.stop();
                }
                if (deps.vm.setWorkspaceDir) {
                  await deps.vm.setWorkspaceDir(freshTarget.spaceDir);
                }
                if (deps.vm.setLinkedFolders) {
                  await deps.vm.setLinkedFolders(freshTarget.linkedFolders);
                }
                latestVm = deps.vm.start
                  ? await deps.vm.start()
                  : deps.vm.ensureRunning
                    ? await deps.vm.ensureRunning()
                    : await deps.vm.status();
              }
            } finally {
              deps.bootstrap?.setVmReconfiguring?.(false);
            }
          }

          const activated = deps.spaceConfig!.setActiveSpace(freshTarget.id);
          deps.setCurrentSpaceState(activated.state);
          await Promise.resolve(deps.onSpaceSelected(activated.state.spaceDir, activated.state.activeSpace));
          if (activated.state.activeSpace) {
            await Promise.resolve(
              deps.onActiveSpaceEgressChanged?.(activated.state.activeSpace.networkEgress),
            );
          }
          if (latestVm) {
            deps.bootstrap?.reconcileVmStatus?.(latestVm);
          }
          return { state: activated.state, vm: latestVm };
        });

        deps.sendJson(res, 200, {
          ok: true,
          activeSpaceId: result.state.activeSpaceId,
          activeSpace: result.state.activeSpace,
          spaces: result.state.spaces,
          ...(result.vm ? { vm: result.vm } : {}),
        });
      } catch (err) {
        sendSpaceError(res, err);
      }
      return true;
    }

    const spaceItemMatch = /^\/api\/spaces\/([^/]+)$/.exec(url.pathname);
    if (spaceItemMatch && (req.method === 'PATCH' || req.method === 'PUT')) {
      if (!deps.spaceConfig) {
        deps.sendJson(res, 400, {
          ok: false,
          code: 'SPACE_PROFILES_UNAVAILABLE',
          error: 'Named Space profiles are not available in this mode',
        });
        return true;
      }
      const targetId = decodeURIComponent(spaceItemMatch[1]);
      try {
        const body = await deps.readJsonBody(req);
        const updated = deps.spaceConfig.updateSpace(targetId, {
          ...(typeof body.name === 'string' ? { name: body.name } : {}),
          ...(typeof body.spaceDir === 'string' ? { spaceDir: body.spaceDir } : {}),
          ...(Array.isArray(body.linkedFolders)
            ? { linkedFolders: body.linkedFolders as LinkedHostFolder[] }
            : {}),
          ...(body.networkEgress && typeof body.networkEgress === 'object'
            ? { networkEgress: body.networkEgress as Partial<NetworkEgressPolicy> }
            : {}),
          ...(body.preferredModelProvider !== undefined
            ? {
                preferredModelProvider:
                  typeof body.preferredModelProvider === 'string'
                    ? body.preferredModelProvider
                    : null,
              }
            : {}),
        });
        deps.setCurrentSpaceState(updated.state);
        const isActive = updated.space.id === updated.state.activeSpaceId;
        if (isActive && updated.spaceDirChanged) {
          await Promise.resolve(deps.onSpaceSelected(updated.space.spaceDir, updated.space));
          if (deps.vm?.setWorkspaceDir) {
            deps.bootstrap?.setVmReconfiguring?.(true);
            try {
              await deps.vm.setWorkspaceDir(updated.space.spaceDir);
            } finally {
              deps.bootstrap?.setVmReconfiguring?.(false);
            }
          }
        }
        if (isActive && updated.egressChanged) {
          await Promise.resolve(deps.onActiveSpaceEgressChanged?.(updated.space.networkEgress));
        }
        deps.sendJson(res, 200, {
          ok: true,
          space: updated.space,
          activeSpaceId: updated.state.activeSpaceId,
          activeSpace: updated.state.activeSpace,
          spaces: updated.state.spaces,
        });
      } catch (err) {
        sendSpaceError(res, err);
      }
      return true;
    }

    if (spaceItemMatch && req.method === 'DELETE') {
      if (!deps.spaceConfig) {
        deps.sendJson(res, 400, {
          ok: false,
          code: 'SPACE_PROFILES_UNAVAILABLE',
          error: 'Named Space profiles are not available in this mode',
        });
        return true;
      }
      const targetId = decodeURIComponent(spaceItemMatch[1]);
      try {
        const deleted = deps.spaceConfig.deleteSpace(targetId);
        deps.setCurrentSpaceState(deleted.state);
        deps.sendJson(res, 200, {
          ok: true,
          deletedId: deleted.deleted.id,
          activeSpaceId: deleted.state.activeSpaceId,
          activeSpace: deleted.state.activeSpace,
          spaces: deleted.state.spaces,
        });
      } catch (err) {
        sendSpaceError(res, err);
      }
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/space') {
      deps.sendJson(res, 200, {
        ok: true,
        initialized: currentSpaceState.initialized,
        spaceDir: currentSpaceState.spaceDir,
        defaultSpaceDir: currentSpaceState.defaultSpaceDir,
        linkedFolders: currentSpaceState.linkedFolders,
        activeSpaceId: currentSpaceState.activeSpaceId,
        activeSpace: currentSpaceState.activeSpace,
        spaces: currentSpaceState.spaces,
        voiceBootstrapCompletedAt: currentSpaceState.voiceBootstrapCompletedAt ?? null,
        pendingFolderLinkRequests: deps.listPendingFolderLinkRequests(),
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/space/voice-bootstrap/complete') {
      const body = await deps.readJsonBody(req).catch(() => ({}) as Record<string, unknown>);
      const ts =
        typeof body.completedAt === 'string' && body.completedAt.trim()
          ? body.completedAt.trim()
          : new Date().toISOString();
      const next = deps.spaceConfig
        ? deps.spaceConfig.setVoiceBootstrapCompletedAt(ts)
        : { ...currentSpaceState, voiceBootstrapCompletedAt: ts };
      deps.setCurrentSpaceState(next);
      deps.sendJson(res, 200, {
        ok: true,
        voiceBootstrapCompletedAt: next.voiceBootstrapCompletedAt ?? ts,
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/space/voice-bootstrap/reset') {
      const next = deps.spaceConfig
        ? deps.spaceConfig.setVoiceBootstrapCompletedAt(null)
        : { ...currentSpaceState, voiceBootstrapCompletedAt: null };
      deps.setCurrentSpaceState(next);
      deps.sendJson(res, 200, {
        ok: true,
        voiceBootstrapCompletedAt: null,
      });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/space/linked-folders') {
      deps.sendJson(res, 200, {
        ok: true,
        spaceDir: currentSpaceState.spaceDir,
        linkedFolders: currentSpaceState.linkedFolders,
        pendingRequests: deps.listPendingFolderLinkRequests(),
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/space/linked-folders') {
      try {
        const body = await deps.readJsonBody(req);
        const hostPath = typeof body.hostPath === 'string' ? body.hostPath : '';
        const name = typeof body.name === 'string' ? body.name : undefined;
        const readOnly = body.readOnly === true;
        const linked = await deps.linkHostFolderAndSync(hostPath, {
          name,
          readOnly,
          addedBy: 'user',
        });
        deps.sendJson(res, 200, {
          ok: true,
          ...linked,
        });
      } catch (err) {
        deps.sendJson(res, 400, { ok: false, error: (err as Error).message });
      }
      return true;
    }

    if (
      req.method === 'DELETE' &&
      (url.pathname === '/api/space/linked-folders' ||
        url.pathname.startsWith('/api/space/linked-folders/'))
    ) {
      try {
        const rawId = url.pathname.startsWith('/api/space/linked-folders/')
          ? decodeURIComponent(url.pathname.slice('/api/space/linked-folders/'.length))
          : (url.searchParams.get('id') ?? '');
        if (!rawId.trim()) {
          deps.sendJson(res, 400, { ok: false, error: 'Linked folder id is required' });
          return true;
        }
        const removed = await deps.unlinkHostFolderAndSync(rawId);
        if (!removed.removed) {
          deps.sendJson(res, 404, { ok: false, error: 'Linked folder not found' });
          return true;
        }
        deps.sendJson(res, 200, {
          ok: true,
          ...removed,
        });
      } catch (err) {
        deps.sendJson(res, 400, { ok: false, error: (err as Error).message });
      }
      return true;
    }

    if (
      req.method === 'POST' &&
      url.pathname.startsWith('/api/space/linked-folders/requests/') &&
      url.pathname.endsWith('/resolve')
    ) {
      const reqId = decodeURIComponent(
        url.pathname.slice('/api/space/linked-folders/requests/'.length, -'/resolve'.length),
      );
      const pending = deps.pendingFolderLinkRequests.get(reqId);
      if (!pending) {
        deps.sendJson(res, 404, {
          ok: false,
          error: 'Folder link request not found or already resolved',
        });
        return true;
      }
      const resolveAllWaiters = (payload: HostFolderLinkApprovalResult) => {
        for (const waiter of [...pending.waiters]) {
          pending.waiters.delete(waiter);
          clearTimeout(waiter.timer);
          waiter.resolve(payload);
        }
      };
      try {
        const body = await deps.readJsonBody(req);
        const decision = body.decision === 'allow' ? 'allow' : 'deny';
        deps.pendingFolderLinkRequests.delete(reqId);
        clearTimeout(pending.ttlTimer);
        for (const waiter of pending.waiters) {
          clearTimeout(waiter.timer);
        }

        const hadFolderWaiters = pending.waiters.size > 0;
        const hadHandbackWaiters = deps.hasWaitingExternalTakeover();
        const hadActiveWaiters = hadFolderWaiters || hadHandbackWaiters;

        if (decision === 'deny') {
          deps.broadcastActivityEvent({
            type: 'space.folder_link.resolved',
            id: reqId,
            decision: 'deny',
          });
          resolveAllWaiters({
            status: 'denied',
            approved: false,
            error: `User denied sharing host folder "${pending.request.name}". Omit workspacePath to run in /workspace/out instead.`,
          });
          if (
            deps.pendingFolderLinkRequests.size === 0 &&
            deps.isFolderApprovalTakeoverActive()
          ) {
            deps.setFolderApprovalTakeoverActive(false);
            const snap = deps.arbiter.getSnapshot();
            const clientId = snap.controllerClientId ?? deps.getLastHumanClientId();
            if (snap.state === 'AWAITING_HUMAN') {
              if (hadFolderWaiters && !hadHandbackWaiters) {
                deps.arbiter.handback(clientId, { clearClipboard: false });
              } else {
                deps.arbiter.takeover(clientId, { locked: false, idleYield: true, bumpEpoch: true });
              }
              deps.broadcastControlEvent(deps.makeStateEvent());
            }
            if (hadHandbackWaiters) {
              deps.resolveHandbackWaiters({
                handedBack: false,
                cancelled: true,
                clipboardCleared: false,
                note: `User denied host folder "${pending.request.name}"; omit workspacePath to run in /workspace/out.`,
              });
            }
          }
          deps.sendJson(res, 200, {
            ok: true,
            id: reqId,
            decision: 'deny',
            mode: hadActiveWaiters ? 'external_resumed' : 'external_ready',
          });
          return true;
        }

        const linked = await deps.linkHostFolderAndSync(pending.request.hostPath, {
          name: pending.request.name,
          addedBy: pending.request.client,
        });
        deps.broadcastActivityEvent({
          type: 'space.folder_link.resolved',
          id: reqId,
          decision: 'allow',
          containerPath: linked.containerPath,
        });
        if (
          deps.pendingFolderLinkRequests.size === 0 &&
          deps.isFolderApprovalTakeoverActive()
        ) {
          deps.setFolderApprovalTakeoverActive(false);
          const snap = deps.arbiter.getSnapshot();
          const clientId = snap.controllerClientId ?? deps.getLastHumanClientId();
          if (hadActiveWaiters) {
            await deps.performHumanHandback(
              clientId,
              false,
              `Host folder "${pending.request.name}" approved and mounted.`,
            );
          } else if (snap.state === 'AWAITING_HUMAN') {
            deps.arbiter.takeover(clientId, { locked: false, idleYield: true, bumpEpoch: true });
            deps.broadcastControlEvent(deps.makeStateEvent());
          }
        }
        resolveAllWaiters({
          status: 'approved',
          approved: true,
          alreadyInSpace: linked.alreadyInSpace,
          alreadyLinked: linked.alreadyLinked,
          reloaded: linked.reloaded,
          hostPath: linked.hostPath,
          containerPath: linked.containerPath,
          spaceRelPath: linked.spaceRelPath,
          folder: linked.folder,
        });
        deps.sendJson(res, 200, {
          ok: true,
          id: reqId,
          decision: 'allow',
          mode: hadActiveWaiters ? 'external_resumed' : 'external_ready',
          ...linked,
        });
      } catch (err) {
        resolveAllWaiters({ status: 'denied', approved: false, error: (err as Error).message });
        deps.sendJson(res, 400, { ok: false, error: (err as Error).message });
      }
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/space/select') {
      try {
        const body = await deps.readJsonBody(req);
        const requestedDir = typeof body.spaceDir === 'string' ? body.spaceDir : '';
        const prevSpaceDir = currentSpaceState.spaceDir;
        let nextState: SpaceState;

        if (deps.spaceConfig) {
          const selected = deps.spaceConfig.selectSpace(requestedDir);
          nextState = {
            initialized: selected.initialized,
            spaceDir: selected.spaceDir,
            defaultSpaceDir: selected.defaultSpaceDir,
            linkedFolders: selected.linkedFolders ?? [],
            voiceBootstrapCompletedAt: selected.voiceBootstrapCompletedAt ?? null,
            activeSpaceId: selected.activeSpaceId,
            activeSpace: selected.activeSpace,
            spaces: selected.spaces,
          };
        } else {
          const resolved = validateAndPrepareSpaceDir(requestedDir);
          const updatedActive = currentSpaceState.activeSpace
            ? {
                ...currentSpaceState.activeSpace,
                spaceDir: resolved,
              }
            : undefined;
          nextState = {
            initialized: true,
            spaceDir: resolved,
            defaultSpaceDir: currentSpaceState.defaultSpaceDir || resolved,
            linkedFolders: currentSpaceState.linkedFolders ?? [],
            voiceBootstrapCompletedAt: currentSpaceState.voiceBootstrapCompletedAt ?? null,
            ...(currentSpaceState.activeSpaceId
              ? { activeSpaceId: currentSpaceState.activeSpaceId }
              : {}),
            ...(updatedActive ? { activeSpace: updatedActive } : {}),
            ...(currentSpaceState.spaces && updatedActive
              ? {
                  spaces: currentSpaceState.spaces.map((s) =>
                    s.id === currentSpaceState.activeSpaceId ? updatedActive : s,
                  ),
                }
              : {}),
          };
        }

        deps.setCurrentSpaceState(nextState);
        await Promise.resolve(deps.onSpaceSelected(nextState.spaceDir, nextState.activeSpace));

        if (deps.vm?.setWorkspaceDir && prevSpaceDir !== nextState.spaceDir) {
          deps.bootstrap?.setVmReconfiguring?.(true);
          try {
            await deps.vm.setWorkspaceDir(nextState.spaceDir);
          } finally {
            deps.bootstrap?.setVmReconfiguring?.(false);
          }
          const latestVm = await deps.vm.status().catch(() => null);
          if (latestVm) {
            deps.bootstrap?.reconcileVmStatus?.(latestVm);
          }
        }

        deps.sendJson(res, 200, {
          ok: true,
          initialized: true,
          spaceDir: nextState.spaceDir,
        });
      } catch (err) {
        deps.sendJson(res, 400, { ok: false, error: (err as Error).message });
      }
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/space/open-finder') {
      try {
        const body = await deps.readJsonBody(req);
        const requestedSpaceId = typeof body.spaceId === 'string' ? body.spaceId.trim() : '';
        const targetSpace = requestedSpaceId
          ? currentSpaceState.spaces?.find((s) => s.id === requestedSpaceId)
          : currentSpaceState.activeSpace;
        const effectiveSpaceDir = targetSpace?.spaceDir || currentSpaceState.spaceDir;
        if (!effectiveSpaceDir) {
          deps.sendJson(res, 400, { ok: false, error: 'Space directory is not configured' });
          return true;
        }
        const rel = typeof body.path === 'string' ? body.path.trim() : '';
        const target = resolveSafeSpacePath(
          effectiveSpaceDir,
          rel,
          requestedSpaceId ? (targetSpace?.linkedFolders ?? []) : deps.getEffectiveSpaceRoots(),
        );
        let lst: Stats;
        try {
          lst = lstatSync(target);
        } catch {
          deps.sendJson(res, 404, { ok: false, error: 'Path does not exist in Space' });
          return true;
        }
        if (lst.isSymbolicLink()) {
          deps.sendJson(res, 403, { ok: false, error: 'Refusing to open symbolic link in Space' });
          return true;
        }
        const mode = body.mode === 'open' ? 'open' : 'reveal';
        const isFile = lst.isFile();
        const isUnsafeDirectOpen = isUnsafeDirectOpenTarget(target, isFile);
        const shouldReveal = isUnsafeDirectOpen || (isFile && mode === 'reveal');
        const openArgs = shouldReveal ? ['-R', target] : [target];
        await deps.openInFinder(openArgs);
        deps.sendJson(res, 200, {
          ok: true,
          path: target,
          mode: openArgs[0] === '-R' ? 'reveal' : 'open',
        });
      } catch (err) {
        const msg = (err as Error).message;
        deps.sendJson(res, msg.includes('escapes') ? 403 : 400, { ok: false, error: msg });
      }
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/space/text') {
      const spaceRoot = currentSpaceState.spaceDir || deps.workspaceDir || '';
      if (!spaceRoot) {
        deps.sendJson(res, 404, { ok: false, error: 'Space directory is not configured' });
        return true;
      }
      const rel = normalizeSpaceRelPath(url.searchParams.get('path') ?? '');
      if (!rel) {
        deps.sendJson(res, 400, { ok: false, error: 'path query parameter is required' });
        return true;
      }
      const result = readSafeSpaceText(spaceRoot, rel, deps.getEffectiveSpaceRoots());
      if (!result.ok) {
        deps.sendJson(res, result.status, {
          ok: false,
          code: result.code,
          size: result.size,
          limitBytes: result.limitBytes,
          error: result.error,
        });
        return true;
      }
      deps.sendJson(res, 200, result);
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/space/spreadsheet') {
      const spaceRoot = currentSpaceState.spaceDir || deps.workspaceDir || '';
      if (!spaceRoot) {
        deps.sendJson(res, 404, { ok: false, error: 'Space directory is not configured' });
        return true;
      }
      const rel = normalizeSpaceRelPath(url.searchParams.get('path') ?? '');
      if (!rel) {
        deps.sendJson(res, 400, { ok: false, error: 'path query parameter is required' });
        return true;
      }
      const result = readSafeSpaceSpreadsheet(spaceRoot, rel, deps.getEffectiveSpaceRoots());
      if (!result.ok) {
        deps.sendJson(res, result.status, {
          ok: false,
          code: result.code,
          size: result.size,
          limitBytes: result.limitBytes,
          error: result.error,
        });
        return true;
      }
      deps.sendJson(res, 200, result);
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/space/thumb') {
      if (!currentSpaceState.spaceDir) {
        deps.sendJson(res, 404, { ok: false, error: 'Space directory is not configured' });
        return true;
      }
      const rel = url.searchParams.get('path') ?? '';
      if (!rel.trim()) {
        deps.sendJson(res, 400, { ok: false, error: 'path query parameter is required' });
        return true;
      }
      const rawW = Number(url.searchParams.get('w') ?? 360);
      const maxDim = Number.isFinite(rawW) ? Math.max(120, Math.min(720, Math.round(rawW))) : 360;
      try {
        const target = resolveSafeSpacePath(
          currentSpaceState.spaceDir,
          rel,
          deps.getEffectiveSpaceRoots(),
        );
        let opened: { fd: number; stats: Stats };
        try {
          opened = safeOpenRegularFileNoFollow(target);
        } catch (openErr) {
          const code = (openErr as NodeJS.ErrnoException)?.code;
          if (code === 'ENOENT' || code === 'EISDIR') {
            deps.sendJson(res, 404, { ok: false, error: 'File not found' });
            return true;
          }
          throw openErr;
        }
        let targetFd: number | null = opened.fd;
        try {
          const st = opened.stats;
          const etag = `"thumb-${Math.round(st.mtimeMs)}-${st.size}-${maxDim}"`;
          if (req.headers['if-none-match'] === etag) {
            res.writeHead(304, { ETag: etag, 'Cache-Control': 'public, max-age=31536000, immutable' });
            res.end();
            return true;
          }
          const ext = extname(target).toLowerCase();
          const SAFE_THUMB_EXTS = new Set([
            '.png',
            '.jpg',
            '.jpeg',
            '.webp',
            '.gif',
            '.bmp',
            '.tiff',
            '.tif',
            '.avif',
            '.ico',
          ]);
          if (!SAFE_THUMB_EXTS.has(ext)) {
            deps.sendJson(res, 415, { ok: false, error: 'Unsupported thumbnail file type' });
            return true;
          }
          const thumbCapable =
            (process.platform === 'darwin' || Boolean(deps.runSips)) &&
            st.size > 48 * 1024 &&
            st.size <= MAX_THUMB_SOURCE_BYTES &&
            ['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.tiff', '.tif'].includes(ext);

          let servePath = target;
          let serveMime = lookupMimeType(target);
          let serveStats = st;
          let serveFd = targetFd;
          if (thumbCapable) {
            try {
              const thumbDir = deps.baseDataDir
                ? join(resolve(deps.baseDataDir), 'thumb-cache')
                : join(osTmpdir(), 'hi0-thumb-cache');
              ensurePrivateThumbDir(thumbDir);
              const hash = createHash('sha1')
                .update(`${target}:${Math.round(st.mtimeMs)}:${st.size}:${maxDim}`)
                .digest('hex');
              const outExt = ext === '.jpg' || ext === '.jpeg' ? 'jpg' : 'png';
              const cachedPath = join(thumbDir, `${hash}.${outExt}`);
              if (!existsSync(cachedPath)) {
                const stagingDir = join(thumbDir, THUMB_STAGING_DIR_NAME);
                ensurePrivateThumbDir(stagingDir);
                const nonce = randomBytes(12).toString('hex');
                const stagingInputPath = join(stagingDir, `in-${nonce}${ext}`);
                const stagingOutputPath = join(stagingDir, `out-${nonce}.${outExt}`);
                try {
                  await copyFdToPrivateTempFile(
                    targetFd,
                    stagingInputPath,
                    Math.min(st.size, MAX_THUMB_SOURCE_BYTES),
                  );
                  const sipsArgs = ['-Z', String(maxDim), stagingInputPath, '--out', stagingOutputPath];
                  if (deps.runSips) {
                    await deps.runSips(sipsArgs, { timeout: 4_000 });
                  } else {
                    await execFileAsync('sips', sipsArgs, { timeout: 4_000 });
                  }
                  const outStat = lstatSync(stagingOutputPath);
                  if (!outStat.isSymbolicLink() && outStat.isFile() && outStat.size > 0) {
                    if (process.platform !== 'win32') {
                      try {
                        chmodSync(stagingOutputPath, 0o600);
                      } catch {
                        // Non-fatal
                      }
                    }
                    renameSync(stagingOutputPath, cachedPath);
                    pruneThumbCacheDir(thumbDir);
                  }
                } catch {
                  // Fall back to original safely opened fd
                } finally {
                  try {
                    unlinkSync(stagingInputPath);
                  } catch {
                    // Ignore cleanup race
                  }
                  try {
                    unlinkSync(stagingOutputPath);
                  } catch {
                    // Already renamed or never created
                  }
                }
              } else {
                try {
                  const now = new Date();
                  utimesSync(cachedPath, now, now);
                } catch {
                  // Non-fatal LRU mtime touch
                }
              }
              if (existsSync(cachedPath)) {
                try {
                  const cachedOpen = safeOpenRegularFileNoFollow(cachedPath);
                  closeSync(targetFd);
                  targetFd = cachedOpen.fd;
                  serveFd = cachedOpen.fd;
                  serveStats = cachedOpen.stats;
                  servePath = cachedPath;
                  serveMime = outExt === 'jpg' ? 'image/jpeg' : 'image/png';
                } catch {
                  // Keep original safely opened fd
                }
              }
            } catch {
              // Fall back to original safely opened fd if thumbDir setup fails
            }
          }
          targetFd = null; // Ownership transferred to streamFileWithPipeline
          streamFileWithPipeline(
            req,
            res,
            servePath,
            serveStats,
            {
              'Content-Type': serveMime,
              'X-Content-Type-Options': 'nosniff',
              'Content-Security-Policy': "default-src 'none'; sandbox",
              ETag: etag,
              'Cache-Control': url.searchParams.has('t')
                ? 'public, max-age=31536000, immutable'
                : 'private, max-age=60',
            },
            { fd: serveFd },
          );
        } finally {
          if (targetFd !== null) {
            try {
              closeSync(targetFd);
            } catch {
              // Ignore
            }
          }
        }
      } catch (err) {
        deps.sendJson(res, 403, { ok: false, error: (err as Error).message });
      }
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/space/file') {
      if (!currentSpaceState.spaceDir) {
        deps.sendJson(res, 404, { ok: false, error: 'Space directory is not configured' });
        return true;
      }
      const rel = url.searchParams.get('path') ?? '';
      if (!rel.trim()) {
        deps.sendJson(res, 400, { ok: false, error: 'path query parameter is required' });
        return true;
      }
      try {
        const target = resolveSafeSpacePath(
          currentSpaceState.spaceDir,
          rel,
          deps.getEffectiveSpaceRoots(),
        );
        let opened: { fd: number; stats: Stats };
        try {
          opened = safeOpenRegularFileNoFollow(target);
        } catch (openErr) {
          const code = (openErr as NodeJS.ErrnoException)?.code;
          if (code === 'ENOENT' || code === 'EISDIR') {
            deps.sendJson(res, 404, { ok: false, error: 'File not found' });
            return true;
          }
          throw openErr;
        }
        let fileFd: number | null = opened.fd;
        try {
          const st = opened.stats;
          const wantDownload = url.searchParams.get('download') === '1';
          const etag = `"file-${Math.round(st.mtimeMs)}-${st.size}"`;
          if (!wantDownload && req.headers['if-none-match'] === etag && !req.headers.range) {
            res.writeHead(304, { ETag: etag, 'Cache-Control': 'private, max-age=30' });
            res.end();
            return true;
          }
          const contentType = lookupMimeType(target);
          const fileExt = extname(target).toLowerCase();
          const isInteractiveHtml =
            fileExt === '.html' ||
            fileExt === '.htm' ||
            fileExt === '.xhtml' ||
            fileExt === '.mhtml' ||
            fileExt === '.mht' ||
            contentType.startsWith('text/html') ||
            contentType.startsWith('application/xhtml+xml');
          const isStaticMarkup =
            fileExt === '.svg' ||
            fileExt === '.svgz' ||
            fileExt === '.xml' ||
            fileExt === '.xsl' ||
            fileExt === '.xslt' ||
            contentType.startsWith('image/svg+xml') ||
            contentType.startsWith('application/xml') ||
            contentType.startsWith('text/xml');
          const isPdf = fileExt === '.pdf' || contentType.startsWith('application/pdf');
          const hasEmbedViewerToken = Boolean(
            url.searchParams.get('viewerToken')?.trim() ||
              (typeof req.headers['x-hi0-viewer-token'] === 'string' &&
                req.headers['x-hi0-viewer-token'].trim()),
          );
          const pdfFrameAncestors = hasEmbedViewerToken
            ? deps.frameAncestorsHeader
            : (deps.frameAncestorsHeader ?? "frame-ancestors 'self'");
          const cspHeader = wantDownload
            ? undefined
            : isInteractiveHtml
              ? "default-src 'none'; sandbox allow-scripts"
              : isStaticMarkup
                ? "default-src 'none'; sandbox"
                : isPdf
                  ? `default-src 'none'; object-src 'self'; script-src 'none'; base-uri 'none'; form-action 'none'${pdfFrameAncestors ? `; ${pdfFrameAncestors}` : ''}`
                  : undefined;
          const safeDownloadName = basename(target).replace(/[\r\n"\\]/g, '_') || 'download';
          const asciiDownloadName = safeDownloadName.replace(/[^\x20-\x7e]/g, '_') || 'download';
          const fdToStream = fileFd;
          fileFd = null;
          streamFileWithPipeline(
            req,
            res,
            target,
            st,
            {
              'Content-Type': contentType,
              'X-Content-Type-Options': 'nosniff',
              'Referrer-Policy': 'no-referrer',
              ...(wantDownload
                ? {
                    'Content-Disposition': `attachment; filename="${asciiDownloadName}"; filename*=UTF-8''${encodeURIComponent(safeDownloadName)}`,
                  }
                : {}),
              ...(cspHeader ? { 'Content-Security-Policy': cspHeader } : {}),
              ETag: etag,
              'Cache-Control':
                !wantDownload && url.searchParams.has('t') ? 'private, max-age=300' : 'no-store',
            },
            { supportRange: true, fd: fdToStream },
          );
        } finally {
          if (fileFd !== null) {
            try {
              closeSync(fileFd);
            } catch {
              // Ignore
            }
          }
        }
      } catch (err) {
        deps.sendJson(res, 403, { ok: false, error: (err as Error).message });
      }
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/space/upload') {
      const rawContentType =
        typeof req.headers['content-type'] === 'string' ? req.headers['content-type'].trim() : '';
      const mimeType = rawContentType.split(';')[0]?.trim().toLowerCase() ?? '';
      if (
        !mimeType ||
        DISALLOWED_UPLOAD_CSRF_CONTENT_TYPE_RE.test(rawContentType) ||
        mimeType !== 'application/octet-stream'
      ) {
        deps.sendJson(res, 415, {
          ok: false,
          code: 'UNSUPPORTED_MEDIA_TYPE',
          error: 'Content-Type must be application/octet-stream',
        });
        return true;
      }

      const spaceRoot = currentSpaceState.spaceDir || deps.workspaceDir || '';
      if (!spaceRoot) {
        deps.sendJson(res, 404, { ok: false, error: 'Space directory is not configured' });
        return true;
      }

      const rawFilename = extractUploadFilename(req, url);
      if (!rawFilename) {
        deps.sendJson(res, 400, {
          ok: false,
          error: 'filename query parameter or X-Hi0-Filename header is required',
        });
        return true;
      }

      const maxBytes = resolveConfiguredMaxUploadBytes(deps.maxUploadBytes);
      const declaredLength = Number(req.headers['content-length']);
      if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
        const body = JSON.stringify({
          ok: false,
          code: 'PAYLOAD_TOO_LARGE',
          error: `File exceeds maximum allowed size of ${formatUploadLimitLabel(maxBytes)}`,
          maxBytes,
        });
        res.writeHead(413, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(body),
          Connection: 'close',
        });
        res.end(body, () => {
          if (!req.readableEnded) req.destroy();
        });
        return true;
      }

      activeSpaceUploads += 1;
      try {
        const saved = await safeStreamWriteSpaceUpload({
          spaceDir: spaceRoot,
          rawFilename,
          stream: req,
          maxBytes,
        });
        deps.sendJson(res, 200, {
          ok: true,
          name: saved.name,
          relPath: saved.relPath,
          path: saved.path,
          size: saved.size,
          byteLength: saved.size,
        });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'EFBIG') {
          const body = JSON.stringify({
            ok: false,
            code: 'PAYLOAD_TOO_LARGE',
            error: `File exceeds maximum allowed size of ${formatUploadLimitLabel(maxBytes)}`,
            maxBytes,
          });
          res.writeHead(413, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': Buffer.byteLength(body),
            Connection: 'close',
          });
          res.end(body, () => {
            if (!req.readableEnded) req.destroy();
          });
          return true;
        }
        if (code === 'ELOOP' || code === 'EACCES' || code === 'ENOTDIR') {
          deps.sendJson(res, 403, {
            ok: false,
            code: 'FORBIDDEN_UPLOAD_TARGET',
            error: (err as Error).message,
          });
          return true;
        }
        deps.sendJson(res, 400, {
          ok: false,
          error: (err as Error).message || 'Upload failed',
        });
      } finally {
        activeSpaceUploads = Math.max(0, activeSpaceUploads - 1);
      }
      return true;
    }

    if (req.method === 'DELETE' && url.pathname === '/api/space/file') {
      if (!currentSpaceState.spaceDir) {
        deps.sendJson(res, 404, { ok: false, error: 'Space directory is not configured' });
        return true;
      }
      const rel = url.searchParams.get('path') ?? '';
      if (!rel.trim()) {
        deps.sendJson(res, 400, { ok: false, error: 'path query parameter is required' });
        return true;
      }
      try {
        const effectiveRoots = deps.getEffectiveSpaceRoots();
        const normalizedInput = rel.replace(/\\/g, '/').trim();
        const externalMatch = normalizedInput.match(/^\/?(?:projects|host)\/([^/]+)(?:\/(.*))?$/);
        if (externalMatch) {
          const mountName = externalMatch[1];
          const linked = effectiveRoots.find(
            (f) => f.mountName === mountName || f.id === mountName,
          );
          if (linked?.readOnly) {
            deps.sendJson(res, 403, {
              ok: false,
              error: 'Cannot delete file inside read-only linked folder',
            });
            return true;
          }
        } else {
          const cleanRel = normalizeSpaceRelPath(rel);
          if (!cleanRel || cleanRel === '.hi0' || cleanRel.startsWith('.hi0/')) {
            deps.sendJson(res, 403, {
              ok: false,
              error: 'Cannot delete internal Space metadata',
            });
            return true;
          }
        }

        const target = resolveSafeSpacePath(
          currentSpaceState.spaceDir,
          rel,
          effectiveRoots,
        );

        let st: ReturnType<typeof lstatSync>;
        try {
          st = lstatSync(target);
        } catch (statErr) {
          const code = (statErr as NodeJS.ErrnoException)?.code;
          if (code === 'ENOENT') {
            deps.sendJson(res, 404, { ok: false, error: 'File not found' });
            return true;
          }
          throw statErr;
        }

        if (st.isSymbolicLink()) {
          deps.sendJson(res, 403, { ok: false, error: 'Refusing to delete symbolic link' });
          return true;
        }
        if (!st.isFile()) {
          deps.sendJson(res, 403, { ok: false, error: 'Refusing to delete directory or non-regular file' });
          return true;
        }

        // Verify regular file identity with O_NOFOLLOW before unlinking to guard against symlink TOCTOU
        let verifyFd: number | null = null;
        let verifiedStat: Stats;
        try {
          const verified = safeOpenRegularFileNoFollow(target);
          verifyFd = verified.fd;
          verifiedStat = verified.stats;
        } catch (openErr) {
          const code = (openErr as NodeJS.ErrnoException)?.code;
          if (code === 'ENOENT') {
            deps.sendJson(res, 404, { ok: false, error: 'File not found' });
            return true;
          }
          if (code === 'ELOOP' || code === 'EISDIR' || code === 'EACCES') {
            deps.sendJson(res, 403, { ok: false, error: (openErr as Error).message });
            return true;
          }
          throw openErr;
        } finally {
          if (verifyFd !== null) {
            try {
              closeSync(verifyFd);
            } catch {
              // Ignore close error
            }
          }
        }

        const preUnlinkStat = lstatSync(target);
        if (
          preUnlinkStat.isSymbolicLink() ||
          !preUnlinkStat.isFile() ||
          preUnlinkStat.ino !== verifiedStat.ino ||
          preUnlinkStat.dev !== verifiedStat.dev
        ) {
          deps.sendJson(res, 403, { ok: false, error: 'Refusing to delete non-regular file or symlink' });
          return true;
        }

        unlinkSync(target);
        const removedFromRegistry = deps.declaredOutputs?.remove(rel) ?? false;
        const recentOutputs = await deps.broadcastOutputsSnapshot?.();
        deps.sendJson(res, 200, {
          ok: true,
          deleted: true,
          removedFromRegistry,
          path: normalizeSpaceRelPath(rel),
          ...(recentOutputs ? { recentOutputs } : {}),
        });
      } catch (err) {
        deps.sendJson(res, 403, { ok: false, error: (err as Error).message });
      }
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/space/preview-url') {
      const spaceRoot = currentSpaceState.spaceDir || deps.workspaceDir || '';
      if (!spaceRoot) {
        deps.sendJson(res, 404, { ok: false, error: 'Space directory is not configured' });
        return true;
      }
      try {
        const body = await deps.readJsonBody(req);
        const rel = typeof body.path === 'string' ? body.path.trim() : '';
        if (!rel) {
          deps.sendJson(res, 400, { ok: false, error: 'path is required' });
          return true;
        }
        const previewUrl = deps.issueFilePreviewUrl(spaceRoot, rel);
        if (!previewUrl) {
          deps.sendJson(res, 403, {
            ok: false,
            error: 'Preview URL denied: file is missing, outside Space, or not an allowlisted preview type',
          });
          return true;
        }
        deps.sendJson(res, 200, { ok: true, url: previewUrl });
      } catch (err) {
        deps.sendJson(res, 400, { ok: false, error: (err as Error).message });
      }
      return true;
    }

    // Same-origin `/api/space/preview/*` is permanently retired in favor of isolated-origin
    // tokenized previews issued by `POST /api/space/preview-url`.
    if (url.pathname.startsWith('/api/space/preview/')) {
      deps.sendJson(res, 410, {
        ok: false,
        code: 'MOVED_TO_DEDICATED_PREVIEW_ORIGIN',
        error: 'Same-origin /api/space/preview/ is retired. Request an isolated preview URL via POST /api/space/preview-url.',
      });
      return true;
    }

    // All retired legacy /api/space/* routes fall through to 404
    return false;
  };
}
