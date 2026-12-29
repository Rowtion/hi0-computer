import { existsSync } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import type { ErrorCode, ToolResponse } from '@hi0/protocol';
import {
  applyTargetedFileEdits,
  validateEditedFileSyntax,
  type FileEditOperation,
} from '../file-edit.js';
import type { McpAppHostProfile } from '../mcp-app.js';
import {
  isPathEqualOrInside,
  realpathCanonical,
  realpathCanonicalAsync,
  trimIncompleteUtf8Tail,
} from '../platform.js';
import {
  resolveHostPathMapping,
  resolveSafeSpacePathWithRoot,
  safeCopyNoFollowAsync,
  safeMkdirNoFollowAsync,
  safeReadFileNoFollowAsync,
  safeWriteFileNoFollowAsync,
  type LinkedHostFolder,
} from '../space-config.js';

const MAX_CACHED_WORKSPACE_ROOTS = 1_024;
const ensuredWorkspaceRoots = new Set<string>();

async function ensureWorkspaceRootAsync(wsRoot: string): Promise<void> {
  const resolvedRoot = resolve(wsRoot);
  if (ensuredWorkspaceRoots.has(resolvedRoot)) return;
  await fsPromises.mkdir(resolvedRoot, { recursive: true });
  if (ensuredWorkspaceRoots.size >= MAX_CACHED_WORKSPACE_ROOTS) {
    ensuredWorkspaceRoots.clear();
  }
  ensuredWorkspaceRoots.add(resolvedRoot);
}

async function pathExistsAsync(p: string): Promise<boolean> {
  try {
    await fsPromises.access(p);
    return true;
  } catch {
    return false;
  }
}

function createActionBlockedError(message: string): Error & { code: 'ACTION_BLOCKED' } {
  const err = new Error(message) as Error & { code: 'ACTION_BLOCKED' };
  err.code = 'ACTION_BLOCKED';
  return err;
}

function canonicalizeForMountCompareSync(p: string): string {
  const abs = resolve(p);
  let cur = abs;
  const suffix: string[] = [];
  for (let i = 0; i < 64; i += 1) {
    if (existsSync(cur)) {
      try {
        const real = realpathCanonical(cur);
        return suffix.length > 0 ? join(real, ...suffix.reverse()) : real;
      } catch {
        break;
      }
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    suffix.push(basename(cur));
    cur = parent;
  }
  return abs;
}

function assertMountWritableSync(
  resolvedTarget: string,
  rawPath: string,
  linkedFolders: readonly LinkedHostFolder[],
): void {
  const readOnlyFolders = linkedFolders.filter((f) => f.readOnly);
  if (readOnlyFolders.length === 0) return;
  const canonTarget = canonicalizeForMountCompareSync(resolvedTarget);
  for (const folder of readOnlyFolders) {
    const canonFolder = canonicalizeForMountCompareSync(folder.hostPath);
    if (
      isPathEqualOrInside(resolvedTarget, folder.hostPath) ||
      isPathEqualOrInside(canonTarget, canonFolder)
    ) {
      throw createActionBlockedError(
        `Cannot modify read-only linked folder "${folder.name}" (${rawPath})`,
      );
    }
  }
}

async function canonicalizeForMountCompare(p: string): Promise<string> {
  const abs = resolve(p);
  let cur = abs;
  const suffix: string[] = [];
  for (let i = 0; i < 64; i += 1) {
    try {
      await fsPromises.lstat(cur);
      try {
        const real = await realpathCanonicalAsync(cur);
        return suffix.length > 0 ? join(real, ...suffix.reverse()) : real;
      } catch (realErr) {
        if ((realErr as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          break;
        }
      }
    } catch (statErr) {
      if ((statErr as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        break;
      }
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    suffix.push(basename(cur));
    cur = parent;
  }
  return abs;
}

async function assertMountWritable(
  resolvedTarget: string,
  rawPath: string,
  linkedFolders: readonly LinkedHostFolder[],
): Promise<void> {
  const readOnlyFolders = linkedFolders.filter((f) => f.readOnly);
  if (readOnlyFolders.length === 0) return;
  const canonTarget = await canonicalizeForMountCompare(resolvedTarget);
  for (const folder of readOnlyFolders) {
    const canonFolder = await canonicalizeForMountCompare(folder.hostPath);
    if (
      isPathEqualOrInside(resolvedTarget, folder.hostPath) ||
      isPathEqualOrInside(canonTarget, canonFolder)
    ) {
      throw createActionBlockedError(
        `Cannot modify read-only linked folder "${folder.name}" (${rawPath})`,
      );
    }
  }
}

function resolveWorkspaceTargetRaw(
  baseDir: string,
  relPath: string,
  linkedFolders: readonly LinkedHostFolder[] = [],
): { target: string; boundaryRoot: string; trimmed: string } {
  const trimmed = relPath.trim();
  let resolved: { target: string; boundaryRoot: string };

  if (trimmed.startsWith('~/') || /^\/(Users|home|Volumes|private|tmp)\//.test(trimmed)) {
    const mapped = resolveHostPathMapping(trimmed, baseDir, linkedFolders);
    if (mapped.linked && mapped.containerPath) {
      resolved = resolveSafeSpacePathWithRoot(baseDir, mapped.containerPath, linkedFolders);
    } else {
      throw new Error(
        `Host folder is not shared with Hi0 yet (${trimmed}). Call workspace_files with action="link_host_folder" and path="${trimmed}" to request user approval.`,
      );
    }
  } else {
    resolved = resolveSafeSpacePathWithRoot(baseDir, relPath, linkedFolders);
  }
  return { ...resolved, trimmed };
}

function resolveSafeWorkspaceTargetSync(
  baseDir: string,
  relPath: string,
  linkedFolders: readonly LinkedHostFolder[] = [],
  options?: { requireWritable?: boolean },
): { target: string; boundaryRoot: string } {
  const { target, boundaryRoot, trimmed } = resolveWorkspaceTargetRaw(
    baseDir,
    relPath,
    linkedFolders,
  );
  if (options?.requireWritable) {
    assertMountWritableSync(target, trimmed || relPath, linkedFolders);
  }
  return { target, boundaryRoot };
}

async function resolveSafeWorkspaceTargetAsync(
  baseDir: string,
  relPath: string,
  linkedFolders: readonly LinkedHostFolder[] = [],
  options?: { requireWritable?: boolean },
): Promise<{ target: string; boundaryRoot: string }> {
  const { target, boundaryRoot, trimmed } = resolveWorkspaceTargetRaw(
    baseDir,
    relPath,
    linkedFolders,
  );
  if (options?.requireWritable) {
    await assertMountWritable(target, trimmed || relPath, linkedFolders);
  }
  return { target, boundaryRoot };
}

export function resolveSafeWorkspacePath(
  baseDir: string,
  relPath: string,
  linkedFolders: readonly LinkedHostFolder[] = [],
  options?: { requireWritable?: boolean },
): string {
  return resolveSafeWorkspaceTargetSync(baseDir, relPath, linkedFolders, options).target;
}

export async function executeWorkspaceFilesTool(params: {
  wsRoot: string;
  input: Record<string, unknown>;
  linkedFolders: readonly LinkedHostFolder[];
  requestHostFolderLink?: (req: {
    hostPath: string;
    name?: string;
    reason?: string;
    client?: string;
    hostProfile?: McpAppHostProfile;
    sessionKey?: string;
  }) => Promise<{
    approved: boolean;
    status?: 'approved' | 'declined' | 'denied' | 'still_waiting';
    requestId?: string;
    name?: string;
    elapsedMs?: number;
    alreadyInSpace?: boolean;
    alreadyLinked?: boolean;
    reloaded?: boolean;
    hostPath?: string;
    containerPath?: string;
    spaceRelPath?: string;
    folder?: LinkedHostFolder;
    error?: string;
  }>;
  makeOk: <T>(data: T) => ToolResponse<T>;
  makeFail: (
    code: ErrorCode,
    message: string,
    retry?: 'safe' | 'reobserve_first',
    delivery?: 'not_delivered' | 'dispatched',
    extra?: { hint?: string; details?: Record<string, unknown> },
  ) => ToolResponse<never>;
}): Promise<ToolResponse<unknown>> {
  const { wsRoot, input, linkedFolders, requestHostFolderLink, makeOk, makeFail } = params;
  await ensureWorkspaceRootAsync(wsRoot);
  const action = typeof input.action === 'string' ? input.action : 'list';
  const rel = typeof input.path === 'string' ? input.path : '';

  try {
    if (action === 'resolve_host_path') {
      if (!rel.trim()) {
        return makeFail('ACTION_BLOCKED', 'path is required for workspace_files resolve_host_path');
      }
      const mapped = resolveHostPathMapping(rel, wsRoot, linkedFolders);
      return makeOk({
        ...mapped,
        mainSpaceHostPath: wsRoot,
        linkedFolders: linkedFolders.map((f) => ({
          id: f.id,
          name: f.name,
          hostPath: f.hostPath,
          containerPath: `/projects/${f.mountName}`,
        })),
      });
    }

    if (action === 'link_host_folder') {
      if (!rel.trim()) {
        return makeFail('ACTION_BLOCKED', 'path is required for workspace_files link_host_folder');
      }
      const mapped = resolveHostPathMapping(rel, wsRoot, linkedFolders);
      if (mapped.linked && mapped.containerPath) {
        return makeOk({
          linked: true,
          alreadyInSpace: Boolean(mapped.alreadyInSpace),
          alreadyLinked: !mapped.alreadyInSpace,
          reloaded: false,
          hostPath: mapped.hostPath,
          containerPath: mapped.containerPath,
          spaceRelPath: mapped.spaceRelPath ?? '',
          ...(mapped.folder ? { folder: mapped.folder } : {}),
        });
      }
      if (!requestHostFolderLink) {
        return makeFail(
          'ACTION_BLOCKED',
          'Host folder linking is not enabled in this runtime.',
        );
      }
      const rawHostProfile = typeof input._hostProfile === 'string' ? input._hostProfile : '';
      const hostProfile: McpAppHostProfile | undefined =
        rawHostProfile === 'antigravity' ||
        rawHostProfile === 'openai' ||
        rawHostProfile === 'inline' ||
        rawHostProfile === 'none'
          ? rawHostProfile
          : undefined;
      const approval = await requestHostFolderLink({
        hostPath: rel.trim(),
        name: typeof input.name === 'string' ? input.name.trim() || undefined : undefined,
        reason: typeof input.reason === 'string' ? input.reason.trim() || undefined : undefined,
        client: typeof input._client === 'string' ? input._client : undefined,
        hostProfile,
        sessionKey: typeof input._sessionKey === 'string' ? input._sessionKey : undefined,
      });
      if (approval.status === 'still_waiting') {
        return makeOk({
          linked: false,
          state: 'AWAITING_HUMAN',
          status: 'still_waiting',
          requestId: approval.requestId,
          hostPath: approval.hostPath,
          name: approval.name,
          elapsedMs: approval.elapsedMs ?? 0,
          nextAction: `Waiting for human to click Allow on the top capsule in Hi0 for host folder "${approval.name ?? rel.trim()}". Call human_takeover({ action: "wait", reason: "Approve host folder access in Hi0" }) to continue waiting, or proceed in /workspace/out without linking if host files are not required.`,
        });
      }
      if (!approval.approved) {
        return makeFail(
          'ACTION_BLOCKED',
          approval.error || 'User declined sharing this host folder with Hi0.',
        );
      }
      return makeOk({
        linked: true,
        alreadyInSpace: Boolean(approval.alreadyInSpace),
        alreadyLinked: Boolean(approval.alreadyLinked),
        reloaded: Boolean(approval.reloaded),
        hostPath: approval.hostPath,
        containerPath: approval.containerPath,
        spaceRelPath: approval.spaceRelPath ?? '',
        ...(approval.folder ? { folder: approval.folder } : {}),
      });
    }

    const requiresWriteOnTarget =
      action === 'write' || action === 'edit' || action === 'mkdir';
    const { target, boundaryRoot } = await resolveSafeWorkspaceTargetAsync(
      wsRoot,
      rel,
      linkedFolders,
      {
        requireWritable: requiresWriteOnTarget,
      },
    );

    if (action === 'list') {
      const entries = (await fsPromises.readdir(target, { withFileTypes: true })).map((d) => ({
        name: d.name,
        type: d.isDirectory() ? 'directory' : 'file',
      }));
      return makeOk({ path: rel || '/workspace', entries });
    }
    if (action === 'stat') {
      const st = await fsPromises.stat(target);
      return makeOk({
        path: rel,
        size: st.size,
        isDirectory: st.isDirectory(),
        mtimeMs: Math.round(st.mtimeMs),
      });
    }
    if (action === 'read') {
      const IMAGE_MIMES: Record<string, string> = {
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.webp': 'image/webp',
        '.gif': 'image/gif',
      };
      const imgMime = IMAGE_MIMES[extname(target).toLowerCase()];
      if (imgMime) {
        const lst = await fsPromises.lstat(target);
        if (lst.isSymbolicLink()) {
          throw createActionBlockedError(`Refusing to read symbolic link: ${rel}`);
        }
        if (lst.isFile() && lst.size <= 4 * 1024 * 1024) {
          const { data: raw } = await safeReadFileNoFollowAsync(target, {
            maxBytes: 4 * 1024 * 1024,
          });
          return makeOk({
            path: rel,
            kind: 'image',
            mimeType: imgMime,
            size: raw.length,
            dataBase64: raw.toString('base64'),
          });
        }
      }
      const maxBytes = Math.max(1, Math.min(Number(input.maxBytes ?? 65536), 512_000));
      const { data: sliced, stats: st, truncated } = await safeReadFileNoFollowAsync(target, {
        maxBytes,
      });
      const safeUtf8 = truncated ? trimIncompleteUtf8Tail(sliced) : sliced;
      return makeOk({
        path: rel,
        size: st.size,
        truncated,
        content: safeUtf8.toString('utf8'),
      });
    }
    if (action === 'write') {
      if (!rel.trim()) {
        return makeFail('ACTION_BLOCKED', 'path is required for workspace_files write');
      }
      if (typeof input.content !== 'string') {
        return makeFail('ACTION_BLOCKED', 'content string is required for workspace_files write');
      }
      const buf = Buffer.from(input.content, 'utf8');
      const MAX_WRITE_BYTES = 2 * 1024 * 1024;
      if (buf.length > MAX_WRITE_BYTES) {
        return makeFail(
          'ACTION_BLOCKED',
          `File content exceeds 2MB limit (${buf.length} bytes)`,
        );
      }
      const append = input.append === true;
      const LARGE_FILE_GUARD_BYTES = 8 * 1024;
      let overwroteLargeFile = false;
      if (!append) {
        try {
          const existingStat = await fsPromises.lstat(target);
          if (existingStat.isSymbolicLink()) {
            return makeFail('ACTION_BLOCKED', `Refusing to write through symbolic link: ${rel}`);
          }
          if (existingStat.isFile() && existingStat.size >= LARGE_FILE_GUARD_BYTES) {
            if (input.forceOverwrite !== true) {
              return makeFail(
                'ACTION_BLOCKED',
                `Blocked full overwrite of existing ${Math.round(existingStat.size / 1024)}KB file "${rel}". Full rewrites waste output tokens and latency.`,
                'safe',
                'not_delivered',
                {
                  hint: `Use workspace_files({ action: "edit", path: ${JSON.stringify(rel)}, edits: [{ oldText: "...", newText: "..." }] }) for targeted changes, or pass forceOverwrite: true if a full rewrite is genuinely required.`,
                  details: {
                    reasonCode: 'FULL_REWRITE_GUARD',
                    existingBytes: existingStat.size,
                  },
                },
              );
            }
            overwroteLargeFile = true;
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
            throw err;
          }
        }
      }
      await safeMkdirNoFollowAsync(dirname(target), boundaryRoot);
      await safeWriteFileNoFollowAsync(target, buf, { append, boundaryRoot });
      return makeOk({
        path: rel,
        bytes: buf.length,
        appended: append,
        ...(overwroteLargeFile ? { overwroteLargeFile: true } : {}),
      });
    }
    if (action === 'edit') {
      if (!rel.trim()) {
        return makeFail('ACTION_BLOCKED', 'path is required for workspace_files edit');
      }
      if (!(await pathExistsAsync(target))) {
        return makeFail('ACTION_BLOCKED', `Target file does not exist: ${rel}`);
      }
      const rawEdits: FileEditOperation[] = [];
      if (Array.isArray(input.edits) && input.edits.length > 0) {
        for (const item of input.edits) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
          const obj = item as Record<string, unknown>;
          rawEdits.push({
            oldText: String(obj.oldText ?? obj.old_str ?? obj.target ?? ''),
            newText: String(obj.newText ?? obj.new_str ?? obj.replacement ?? ''),
            ...(obj.replaceAll === true ? { replaceAll: true } : {}),
          });
        }
      } else if (typeof input.oldText === 'string' || typeof input.old_str === 'string') {
        rawEdits.push({
          oldText: String(input.oldText ?? input.old_str ?? ''),
          newText: String(input.newText ?? input.new_str ?? ''),
          ...(input.replaceAll === true ? { replaceAll: true } : {}),
        });
      }
      if (rawEdits.length === 0) {
        return makeFail(
          'ACTION_BLOCKED',
          'workspace_files edit requires edits: [{ oldText, newText }] or oldText/newText.',
        );
      }
      const { data: originalBuf } = await safeReadFileNoFollowAsync(target);
      const original = originalBuf.toString('utf8');
      const applied = applyTargetedFileEdits(original, rawEdits);
      if (!applied.ok || applied.content === undefined) {
        return makeFail('ACTION_BLOCKED', applied.error ?? 'Failed to apply file edits');
      }
      const syntaxErr = validateEditedFileSyntax(rel, applied.content);
      if (syntaxErr) {
        return makeFail('ACTION_BLOCKED', syntaxErr);
      }
      const outBuf = Buffer.from(applied.content, 'utf8');
      await safeWriteFileNoFollowAsync(target, outBuf, { boundaryRoot });
      return makeOk({
        path: rel,
        edited: true,
        appliedEdits: applied.appliedCount,
        ...(applied.fuzzyMatches > 0 ? { fuzzyMatches: applied.fuzzyMatches } : {}),
        bytes: outBuf.length,
      });
    }
    if (action === 'mkdir') {
      if (!rel.trim()) {
        return makeFail('ACTION_BLOCKED', 'path is required for workspace_files mkdir');
      }
      await safeMkdirNoFollowAsync(target, boundaryRoot);
      return makeOk({
        path: rel,
        created: true,
      });
    }
    if (action === 'copy') {
      const destRel = typeof input.destPath === 'string' ? input.destPath.trim() : '';
      if (!rel.trim() || !destRel) {
        return makeFail('ACTION_BLOCKED', 'path and destPath are required for workspace_files copy');
      }
      if (!(await pathExistsAsync(target))) {
        return makeFail('ACTION_BLOCKED', `Source path does not exist: ${rel}`);
      }
      const { target: destTarget, boundaryRoot: destBoundaryRoot } =
        await resolveSafeWorkspaceTargetAsync(wsRoot, destRel, linkedFolders, {
          requireWritable: true,
        });
      await safeCopyNoFollowAsync(target, destTarget, { destBoundaryRoot });
      return makeOk({
        path: rel,
        destPath: destRel,
        copied: true,
      });
    }
    return makeFail('ACTION_BLOCKED', `Unsupported workspace_files action: ${action}`);
  } catch (err) {
    if ((err as { code?: string })?.code === 'ACTION_BLOCKED') {
      return makeFail('ACTION_BLOCKED', (err as Error).message, 'safe', 'not_delivered');
    }
    throw err;
  }
}
