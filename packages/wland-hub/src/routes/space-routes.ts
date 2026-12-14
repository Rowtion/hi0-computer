import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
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
import {
  resolveSafeSpacePath,
  safeOpenRegularFileNoFollow,
  safeReadFileNoFollow,
  validateAndPrepareSpaceDir,
  type LinkedHostFolder,
  type SpaceConfigManager,
  type SpaceState,
} from '../space-config.js';
import { normalizeSpaceRelPath, readSafeSpaceText } from '../space-fs.js';
import type { OsUserManager } from '../users.js';
import type { VmStatus } from '../vm-driver.js';

const execFileAsync = promisify(execFile);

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
  pipeline(createReadStream('', { fd: openFd, autoClose: true }), res, () => {});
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
  demoMode: boolean;
  baseDataDir?: string;
  workspaceDir?: string;
  frameAncestorsHeader: string | null;
  spaceConfig: SpaceConfigManager | null;
  arbiter: InputArbiter;
  osUsers: OsUserManager;
  bootstrap?: RuntimeBootstrapManager;
  vm?: {
    setWorkspaceDir?: (dir: string) => Promise<{ changed: boolean; recreated: boolean } | void>;
    status: () => Promise<VmStatus>;
  };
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
  onSpaceSelected: (spaceDir: string) => void;
  openInFinder: (args: string[]) => Promise<void>;
  makeStateEvent: () => HubServerEvent;
  broadcastControlEvent: (ev: HubServerEvent) => void;
  broadcastActivityEvent: (ev: ActivityStreamEvent) => void;
  readJsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  sendJson: (res: ServerResponse, status: number, payload: unknown) => void;
  sendDemoModeLocked: (res: ServerResponse) => void;
}) {
  return async function handleSpaceRoute(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<boolean> {
    if (!url.pathname.startsWith('/api/space')) {
      return false;
    }

    const currentSpaceState = deps.getCurrentSpaceState();

    if (req.method === 'GET' && url.pathname === '/api/space') {
      deps.sendJson(res, 200, {
        ok: true,
        initialized: currentSpaceState.initialized,
        spaceDir: currentSpaceState.spaceDir,
        defaultSpaceDir: currentSpaceState.defaultSpaceDir,
        linkedFolders: currentSpaceState.linkedFolders,
        pendingFolderLinkRequests: deps.listPendingFolderLinkRequests(),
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
      if (deps.demoMode) {
        deps.sendDemoModeLocked(res);
        return true;
      }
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
      if (deps.demoMode) {
        deps.sendDemoModeLocked(res);
        return true;
      }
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
      if (deps.demoMode) {
        deps.sendDemoModeLocked(res);
        return true;
      }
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
                deps.arbiter.takeover(clientId, { locked: false });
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
            deps.arbiter.takeover(clientId, { locked: false });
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
      if (deps.demoMode) {
        deps.sendDemoModeLocked(res);
        return true;
      }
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
          };
        } else {
          const resolved = validateAndPrepareSpaceDir(requestedDir);
          nextState = {
            initialized: true,
            spaceDir: resolved,
            defaultSpaceDir: currentSpaceState.defaultSpaceDir || resolved,
            linkedFolders: currentSpaceState.linkedFolders ?? [],
          };
        }

        deps.setCurrentSpaceState(nextState);
        deps.onSpaceSelected(nextState.spaceDir);
        deps.osUsers.setWorkspaceDir(nextState.spaceDir);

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
      if (deps.demoMode) {
        deps.sendDemoModeLocked(res);
        return true;
      }
      if (!currentSpaceState.spaceDir) {
        deps.sendJson(res, 400, { ok: false, error: 'Space directory is not configured' });
        return true;
      }
      try {
        const body = await deps.readJsonBody(req);
        const rel = typeof body.path === 'string' ? body.path.trim() : '';
        const target = resolveSafeSpacePath(
          currentSpaceState.spaceDir,
          rel,
          deps.getEffectiveSpaceRoots(),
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
            process.platform === 'darwin' &&
            st.size > 48 * 1024 &&
            ['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.tiff', '.tif'].includes(ext);

          let servePath = target;
          let serveMime = lookupMimeType(target);
          let serveStats = st;
          let serveFd = targetFd;
          if (thumbCapable) {
            const thumbDir = deps.baseDataDir
              ? join(resolve(deps.baseDataDir), 'thumb-cache')
              : join(osTmpdir(), 'hi0-thumb-cache');
            mkdirSync(thumbDir, { recursive: true });
            const hash = createHash('sha1')
              .update(`${target}:${Math.round(st.mtimeMs)}:${st.size}:${maxDim}`)
              .digest('hex');
            const outExt = ext === '.jpg' || ext === '.jpeg' ? 'jpg' : 'png';
            const cachedPath = join(thumbDir, `${hash}.${outExt}`);
            if (!existsSync(cachedPath)) {
              try {
                await execFileAsync('sips', ['-Z', String(maxDim), target, '--out', cachedPath], {
                  timeout: 4_000,
                });
              } catch {
                // Fall back to original file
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
          const pdfFrameAncestors = deps.frameAncestorsHeader ?? "frame-ancestors 'self'";
          const cspHeader = wantDownload
            ? undefined
            : isInteractiveHtml
              ? 'sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox'
              : isStaticMarkup
                ? "default-src 'none'; sandbox"
                : isPdf
                  ? `default-src 'none'; object-src 'self'; script-src 'none'; base-uri 'none'; form-action 'none'; ${pdfFrameAncestors}`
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

    if (req.method === 'GET' && url.pathname.startsWith('/api/space/preview/')) {
      const rawPreviewPath = url.pathname.slice('/api/space/preview/'.length);
      let rel = '';
      try {
        rel = rawPreviewPath
          .split('/')
          .map((seg) => decodeURIComponent(seg))
          .join('/');
      } catch {
        deps.sendJson(res, 400, { ok: false, error: 'Malformed preview path' });
        return true;
      }
      if (!rel.trim()) {
        deps.sendJson(res, 400, { ok: false, error: 'Preview path is required' });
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
        let previewFd: number | null = opened.fd;
        try {
          const st = opened.stats;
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
          const pdfFrameAncestors = deps.frameAncestorsHeader ?? "frame-ancestors 'self'";
          const cspHeader = isInteractiveHtml
            ? 'sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox'
            : isStaticMarkup
              ? "default-src 'none'; sandbox"
              : isPdf
                ? `default-src 'none'; object-src 'self'; script-src 'none'; base-uri 'none'; form-action 'none'; ${pdfFrameAncestors}`
                : undefined;
          const canInjectLinkHelper =
            (fileExt === '.html' || fileExt === '.htm' || contentType.startsWith('text/html')) &&
            st.size <= 15 * 1024 * 1024 &&
            !req.headers.range;
          if (canInjectLinkHelper) {
            closeSync(previewFd);
            previewFd = null;
            const linkScript =
              "<script>(function(){if(window.__hi0PreviewLinks)return;window.__hi0PreviewLinks=true;document.addEventListener('click',function(e){var a=e.target&&e.target.closest?e.target.closest('a[href]'):null;if(!a)return;var raw=(a.getAttribute('href')||'').trim();if(!raw||raw.charAt(0)==='#')return;try{var base=new URL(window.location.href);var u=new URL(raw,base);if((u.protocol==='http:'||u.protocol==='https:')&&u.host!==base.host){e.preventDefault();window.open(u.href,'_blank','noopener,noreferrer');}}catch(_){}},true);})();</script>";
            const { data: htmlBuf } = safeReadFileNoFollow(target, { maxBytes: 15 * 1024 * 1024 });
            let html = htmlBuf.toString('utf8');
            if (/<\/body>/i.test(html)) {
              html = html.replace(/<\/body>/i, `${linkScript}</body>`);
            } else if (/<head[^>]*>/i.test(html)) {
              html = html.replace(/<head[^>]*>/i, (m) => `${m}${linkScript}`);
            } else {
              html = `${linkScript}${html}`;
            }
            const body = Buffer.from(html, 'utf8');
            res.writeHead(200, {
              'Content-Type': contentType,
              'Content-Length': body.length,
              'Accept-Ranges': 'bytes',
              'X-Content-Type-Options': 'nosniff',
              ...(cspHeader ? { 'Content-Security-Policy': cspHeader } : {}),
              'Cache-Control': 'no-store',
            });
            res.end(body);
            return true;
          }
          const fdToStream = previewFd;
          previewFd = null;
          streamFileWithPipeline(
            req,
            res,
            target,
            st,
            {
              'Content-Type': contentType,
              'X-Content-Type-Options': 'nosniff',
              ...(cspHeader ? { 'Content-Security-Policy': cspHeader } : {}),
              'Cache-Control': 'no-store',
            },
            { supportRange: true, fd: fdToStream },
          );
        } finally {
          if (previewFd !== null) {
            try {
              closeSync(previewFd);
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

    // All retired legacy /api/space/* routes fall through to 404
    return false;
  };
}
