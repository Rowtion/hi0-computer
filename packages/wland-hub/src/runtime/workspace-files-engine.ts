import {
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  statSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import type { ErrorCode, ToolResponse } from '@hi0/protocol';
import {
  applyTargetedFileEdits,
  validateEditedFileSyntax,
  type FileEditOperation,
} from '../file-edit.js';
import {
  mapHostPathToHarnessRoot,
  resolveHarnessHostPath,
  type HarnessRootEntry,
} from '../hostfs-relay.js';
import { isPathEqualOrInside, realpathCanonical, trimIncompleteUtf8Tail } from '../platform.js';
import {
  resolveHostPathMapping,
  resolveSafeSpacePath,
  safeCopyNoFollow,
  safeMkdirNoFollow,
  safeReadFileNoFollow,
  safeWriteFileNoFollow,
  type LinkedHostFolder,
} from '../space-config.js';

export { trimIncompleteUtf8Tail };

function createActionBlockedError(message: string): Error & { code: 'ACTION_BLOCKED' } {
  const err = new Error(message) as Error & { code: 'ACTION_BLOCKED' };
  err.code = 'ACTION_BLOCKED';
  return err;
}

function canonicalizeForMountCompare(p: string): string {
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

function assertMountWritable(
  resolvedTarget: string,
  rawPath: string,
  linkedFolders: readonly LinkedHostFolder[],
  harnessRoots: readonly HarnessRootEntry[],
): void {
  const canonTarget = canonicalizeForMountCompare(resolvedTarget);
  for (const folder of linkedFolders) {
    if (!folder.readOnly) continue;
    const canonFolder = canonicalizeForMountCompare(folder.hostPath);
    if (
      isPathEqualOrInside(resolvedTarget, folder.hostPath) ||
      isPathEqualOrInside(canonTarget, canonFolder)
    ) {
      throw createActionBlockedError(
        `Cannot modify read-only linked folder "${folder.name}" (${rawPath})`,
      );
    }
  }
  for (const root of harnessRoots) {
    if (!root.readOnly) continue;
    const canonRoot = canonicalizeForMountCompare(root.hostPath);
    if (
      isPathEqualOrInside(resolvedTarget, root.hostPath) ||
      isPathEqualOrInside(canonTarget, canonRoot)
    ) {
      throw createActionBlockedError(
        `Cannot modify read-only harness root "${root.name}" (${rawPath})`,
      );
    }
  }
}

export function resolveSafeWorkspacePath(
  baseDir: string,
  relPath: string,
  linkedFolders: readonly LinkedHostFolder[] = [],
  harnessRoots: readonly HarnessRootEntry[] = [],
  options?: { requireWritable?: boolean },
): string {
  const trimmed = relPath.trim();
  const normalized = trimmed.replace(/\\/g, '/');
  const canonicalHarnessRoots = harnessRoots.map((r) => ({
    ...r,
    hostPath: canonicalizeForMountCompare(r.hostPath),
  }));
  let resolvedTarget: string;

  if (normalized === '/host' || normalized.startsWith('/host/') || normalized.startsWith('host/')) {
    const resolvedHost = resolveHarnessHostPath(normalized, canonicalHarnessRoots);
    if (!resolvedHost) {
      throw new Error(`Dynamic harness root not found for path: ${trimmed}`);
    }
    resolvedTarget = resolvedHost;
  } else if (
    canonicalHarnessRoots.length > 0 &&
    !normalized.startsWith('/workspace') &&
    !normalized.startsWith('/projects') &&
    (trimmed.startsWith('~/') || trimmed.startsWith('/') || /^[A-Za-z]:[\\/]/.test(trimmed))
  ) {
    const harnessHit = mapHostPathToHarnessRoot(trimmed, canonicalHarnessRoots);
    if (harnessHit) {
      resolvedTarget = harnessHit.hostPath;
    } else if (trimmed.startsWith('~/') || /^\/(Users|home|Volumes|private|tmp)\//.test(trimmed)) {
      const mapped = resolveHostPathMapping(trimmed, baseDir, linkedFolders);
      if (mapped.linked && mapped.containerPath) {
        resolvedTarget = resolveSafeSpacePath(baseDir, mapped.containerPath, linkedFolders);
      } else {
        throw new Error(
          `Host folder is not shared with Hi0 yet (${trimmed}). Call workspace_files with action="link_host_folder" and path="${trimmed}" to request user approval.`,
        );
      }
    } else {
      resolvedTarget = resolveSafeSpacePath(baseDir, relPath, linkedFolders);
    }
  } else if (trimmed.startsWith('~/') || /^\/(Users|home|Volumes|private|tmp)\//.test(trimmed)) {
    const mapped = resolveHostPathMapping(trimmed, baseDir, linkedFolders);
    if (mapped.linked && mapped.containerPath) {
      resolvedTarget = resolveSafeSpacePath(baseDir, mapped.containerPath, linkedFolders);
    } else {
      throw new Error(
        `Host folder is not shared with Hi0 yet (${trimmed}). Call workspace_files with action="link_host_folder" and path="${trimmed}" to request user approval.`,
      );
    }
  } else {
    resolvedTarget = resolveSafeSpacePath(baseDir, relPath, linkedFolders);
  }

  if (options?.requireWritable) {
    assertMountWritable(resolvedTarget, trimmed || relPath, linkedFolders, harnessRoots);
  }
  return resolvedTarget;
}

function lstatOrNull(targetPath: string) {
  try {
    return lstatSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Create/verify intermediate directory segments under `rootDir` while refusing any symlink component.
 */
export function ensureSubdirNoSymlink(rootDir: string, relDirSegments: readonly string[]): string {
  const root = resolve(rootDir);
  const rootStat = lstatOrNull(root);
  if (rootStat) {
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new Error(`ELOOP: Workspace root is a symlink or non-directory: ${root}`);
    }
  } else {
    mkdirSync(root, { recursive: true });
  }

  let cur = root;
  for (const seg of relDirSegments) {
    if (!seg || seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\')) {
      throw new Error(`Invalid workspace subpath segment: ${seg}`);
    }
    cur = join(cur, seg);
    const st = lstatOrNull(cur);
    if (st) {
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(`ELOOP: Refusing symlink or non-directory in workspace subpath: ${cur}`);
      }
    } else {
      mkdirSync(cur, { mode: 0o755 });
      const created = lstatOrNull(cur);
      if (!created || created.isSymbolicLink() || !created.isDirectory()) {
        throw new Error(`ELOOP: Workspace directory check failed after mkdir: ${cur}`);
      }
    }
  }
  return cur;
}

/**
 * Open a file inside `rootDir` (`relSegments`) for truncated write while verifying every ancestor
 * directory and the target file itself are NOT symbolic links (`lstatSync` + `O_NOFOLLOW`).
 */
export function openWorkspaceSubpathForWriteNoSymlink(
  rootDir: string,
  relSegments: readonly string[],
  options?: { exclusiveIfMissingOnly?: boolean },
): { fd: number; filePath: string; alreadyExisted?: boolean } {
  if (relSegments.length === 0) {
    throw new Error('relSegments must not be empty');
  }
  const parentDir = ensureSubdirNoSymlink(rootDir, relSegments.slice(0, -1));
  const leaf = relSegments[relSegments.length - 1];
  if (!leaf || leaf === '.' || leaf === '..' || leaf.includes('/') || leaf.includes('\\')) {
    throw new Error(`Invalid workspace filename: ${leaf}`);
  }
  const filePath = join(parentDir, leaf);
  const st = lstatOrNull(filePath);
  if (st) {
    if (st.isSymbolicLink() || st.isDirectory()) {
      throw new Error(`ELOOP: Refusing to write through symlink or directory: ${filePath}`);
    }
    if (options?.exclusiveIfMissingOnly) {
      return { fd: -1, filePath, alreadyExisted: true };
    }
  }
  const noFollowFlag = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
  const exclFlag = options?.exclusiveIfMissingOnly ? fsConstants.O_EXCL : fsConstants.O_TRUNC;
  const fd = openSync(
    filePath,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | exclFlag | noFollowFlag,
    0o644,
  );
  return { fd, filePath };
}

export function writeWorkspaceSubpathNoSymlink(
  rootDir: string,
  relSegments: readonly string[],
  content: string | Buffer,
  options?: { ifMissingOnly?: boolean },
): string {
  const opened = openWorkspaceSubpathForWriteNoSymlink(rootDir, relSegments, {
    exclusiveIfMissingOnly: options?.ifMissingOnly,
  });
  if (opened.alreadyExisted || opened.fd < 0) {
    return opened.filePath;
  }
  try {
    const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
    let written = 0;
    while (written < buf.length) {
      written += writeSync(opened.fd, buf, written, buf.length - written);
    }
    return opened.filePath;
  } finally {
    closeSync(opened.fd);
  }
}

export async function executeWorkspaceFilesTool(params: {
  wsRoot: string;
  input: Record<string, unknown>;
  linkedFolders: readonly LinkedHostFolder[];
  harnessRoots: readonly HarnessRootEntry[];
  requestHostFolderLink?: (req: {
    hostPath: string;
    name?: string;
    reason?: string;
    client?: string;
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
  const { wsRoot, input, linkedFolders, harnessRoots, requestHostFolderLink, makeOk, makeFail } =
    params;
  mkdirSync(wsRoot, { recursive: true });
  const action = typeof input.action === 'string' ? input.action : 'list';
  const rel = typeof input.path === 'string' ? input.path : '';

  try {
    if (action === 'resolve_host_path') {
      if (!rel.trim()) {
        return makeFail('ACTION_BLOCKED', 'path is required for workspace_files resolve_host_path');
      }
      const harnessHit = mapHostPathToHarnessRoot(rel, harnessRoots);
      if (harnessHit) {
        return makeOk({
          linked: true,
          alreadyInSpace: false,
          dynamicHarnessRoot: true,
          hostPath: harnessHit.hostPath,
          containerPath: harnessHit.containerPath,
          mainSpaceHostPath: wsRoot,
          harnessRoots: harnessRoots.map((r) => ({
            name: r.name,
            mountName: r.mountName,
            hostPath: r.hostPath,
            containerPath: r.containerPath,
          })),
        });
      }
      const mapped = resolveHostPathMapping(rel, wsRoot, linkedFolders);
      return makeOk({
        ...mapped,
        mainSpaceHostPath: wsRoot,
        ...(harnessRoots.length > 0
          ? {
              harnessRoots: harnessRoots.map((r) => ({
                name: r.name,
                mountName: r.mountName,
                hostPath: r.hostPath,
                containerPath: r.containerPath,
              })),
            }
          : {}),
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
      const harnessHit = mapHostPathToHarnessRoot(rel, harnessRoots);
      if (harnessHit) {
        return makeOk({
          linked: true,
          alreadyInSpace: false,
          alreadyLinked: true,
          dynamicHarnessRoot: true,
          reloaded: false,
          hostPath: harnessHit.hostPath,
          containerPath: harnessHit.containerPath,
          spaceRelPath: '',
        });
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
      const approval = await requestHostFolderLink({
        hostPath: rel.trim(),
        name: typeof input.name === 'string' ? input.name.trim() || undefined : undefined,
        reason: typeof input.reason === 'string' ? input.reason.trim() || undefined : undefined,
        client: typeof input._client === 'string' ? input._client : undefined,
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
    const target = resolveSafeWorkspacePath(wsRoot, rel, linkedFolders, harnessRoots, {
      requireWritable: requiresWriteOnTarget,
    });

    if (action === 'list') {
      const entries = readdirSync(target, { withFileTypes: true }).map((d) => ({
        name: d.name,
        type: d.isDirectory() ? 'directory' : 'file',
      }));
      return makeOk({ path: rel || '/workspace', entries });
    }
    if (action === 'stat') {
      const st = statSync(target);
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
        const lst = lstatSync(target);
        if (lst.isSymbolicLink()) {
          throw createActionBlockedError(`Refusing to read symbolic link: ${rel}`);
        }
        if (lst.isFile() && lst.size <= 4 * 1024 * 1024) {
          const { data: raw } = safeReadFileNoFollow(target, { maxBytes: 4 * 1024 * 1024 });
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
      const { data: sliced, stats: st, truncated } = safeReadFileNoFollow(target, { maxBytes });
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
          const existingStat = lstatSync(target);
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
      safeMkdirNoFollow(dirname(target));
      safeWriteFileNoFollow(target, buf, { append });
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
      if (!existsSync(target)) {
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
      const { data: originalBuf } = safeReadFileNoFollow(target);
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
      safeWriteFileNoFollow(target, outBuf);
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
      safeMkdirNoFollow(target);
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
      if (!existsSync(target)) {
        return makeFail('ACTION_BLOCKED', `Source path does not exist: ${rel}`);
      }
      const destTarget = resolveSafeWorkspacePath(wsRoot, destRel, linkedFolders, harnessRoots, {
        requireWritable: true,
      });
      safeCopyNoFollow(target, destTarget);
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
