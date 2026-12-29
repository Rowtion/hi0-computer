import {
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  type Stats,
} from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';
import {
  assertSafeSharedAncestors,
  resolveSafeSpacePath,
  resolveSafeSpacePathWithRoot,
  safeOpenRegularFileNoFollow,
  safeReadFileNoFollow,
  type LinkedHostFolder,
} from './space-config.js';

const MAX_EDITOR_TEXT_BYTES = 2 * 1024 * 1024;

export type ReadSpaceTextResult =
  | {
      ok: true;
      path: string;
      size: number;
      mtimeMs: number;
      content: string;
    }
  | {
      ok: false;
      status: number;
      code: 'NOT_FOUND' | 'FILE_TOO_LARGE' | 'BINARY_FILE' | 'FORBIDDEN';
      size?: number;
      limitBytes?: number;
      error: string;
    };

export function normalizeSpaceRelPath(raw: string): string {
  return raw
    .replace(/\\/g, '/')
    .replace(/^\/workspace\/?/, '')
    .replace(/^\/+/, '')
    .replace(/\/+/g, '/')
    .replace(/(^|\/)(?:\.\/)+/g, '$1')
    .replace(/\/\.$/, '')
    .replace(/^\.$/, '')
    .replace(/\/+$/, '')
    .trim();
}

function isProbablyBinaryBuffer(buf: Buffer): boolean {
  if (buf.length === 0) return false;

  // UTF-16 BOM is text
  if (buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))) {
    return false;
  }

  // Known binary magic headers
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) return true; // gzip
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05)) return true; // zip
  if (buf.length >= 4 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) return true; // ELF
  if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true; // PNG
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true; // JPEG
  if (buf.length >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-') return true; // PDF
  if (buf.length >= 6 && buf[0] === 0xfd && buf[1] === 0x37 && buf[2] === 0x7a && buf[3] === 0x58 && buf[4] === 0x5a && buf[5] === 0x00) return true; // xz
  if (buf.length >= 3 && buf[0] === 0x42 && buf[1] === 0x5a && buf[2] === 0x68) return true; // bzip2
  if (buf.length >= 4 && buf[0] === 0x28 && buf[1] === 0xb5 && buf[2] === 0x2f && buf[3] === 0xfd) return true; // zstd
  if (buf.length >= 6 && buf[0] === 0x37 && buf[1] === 0x7a && buf[2] === 0xbc && buf[3] === 0xaf && buf[4] === 0x27 && buf[5] === 0x1c) return true; // 7z
  if (buf.length >= 262 && buf.subarray(257, 262).toString('ascii') === 'ustar') return true; // POSIX tar
  if (buf.length >= 16 && buf.subarray(0, 16).toString('ascii') === 'SQLite format 3\0') return true; // SQLite
  if (buf.length >= 4 && buf[0] === 0x00 && buf[1] === 0x61 && buf[2] === 0x73 && buf[3] === 0x6d) return true; // Wasm

  const sampleLen = Math.min(buf.length, 8192);
  let suspicious = 0;
  for (let i = 0; i < sampleLen; i++) {
    const byte = buf[i];
    if (byte === 0x00) return true;
    if ((byte < 0x07) || (byte > 0x0d && byte < 0x20 && byte !== 0x1b)) {
      suspicious += 1;
    }
  }
  return suspicious / sampleLen > 0.25;
}

export function readSafeSpaceText(
  spaceRoot: string,
  relPath: string,
  linkedFolders: readonly LinkedHostFolder[] = [],
): ReadSpaceTextResult {
  const clean = normalizeSpaceRelPath(relPath);
  if (!clean) {
    return { ok: false, status: 400, code: 'NOT_FOUND', error: '缺少文件路径' };
  }
  try {
    const target = resolveSafeSpacePath(spaceRoot, clean, linkedFolders);
    let raw: Buffer;
    let st: { size: number; mtimeMs: number };
    try {
      const readRes = safeReadFileNoFollow(target, { failIfLargerThan: MAX_EDITOR_TEXT_BYTES });
      raw = readRes.data;
      st = readRes.stats;
    } catch (readErr) {
      const errObj = readErr as NodeJS.ErrnoException & { size?: number };
      if (errObj?.code === 'ENOENT' || errObj?.code === 'EISDIR') {
        return { ok: false, status: 404, code: 'NOT_FOUND', error: 'File not found' };
      }
      if (errObj?.code === 'EFBIG') {
        return {
          ok: false,
          status: 413,
          code: 'FILE_TOO_LARGE',
          size: errObj.size,
          limitBytes: MAX_EDITOR_TEXT_BYTES,
          error: 'File exceeds the 2 MB text editor limit',
        };
      }
      throw readErr;
    }
    if (isProbablyBinaryBuffer(raw)) {
      return {
        ok: false,
        status: 415,
        code: 'BINARY_FILE',
        size: st.size,
        error: 'Binary file cannot be opened as plain text',
      };
    }
    return {
      ok: true,
      path: clean,
      size: st.size,
      mtimeMs: st.mtimeMs,
      content: raw.toString('utf8'),
    };
  } catch (err) {
    return {
      ok: false,
      status: 403,
      code: 'FORBIDDEN',
      error: (err as Error).message,
    };
  }
}

interface WorkspaceFsEntry {
  name: string;
  relPath: string;
  path: string;
  isDirectory: boolean;
  size: number;
  mtimeMs: number;
}

type WorkspaceFsErrorCode =
  | 'BAD_REQUEST'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'ALREADY_EXISTS'
  | 'DIR_NOT_EMPTY';

interface WorkspaceFsErrorResult {
  ok: false;
  status: number;
  code: WorkspaceFsErrorCode;
  error: string;
  itemCount?: number;
}

type ListSpaceDirResult =
  | {
      ok: true;
      path: string;
      displayPath: string;
      entries: WorkspaceFsEntry[];
    }
  | WorkspaceFsErrorResult;

type CreateSpaceDirResult =
  | {
      ok: true;
      entry: WorkspaceFsEntry;
    }
  | WorkspaceFsErrorResult;

type MoveSpaceEntryResult =
  | {
      ok: true;
      from: string;
      to: string;
      name: string;
      path: string;
      isDirectory: boolean;
    }
  | WorkspaceFsErrorResult;

type DeleteSpaceEntryResult =
  | {
      ok: true;
      deleted: true;
      path: string;
      isDirectory: boolean;
    }
  | WorkspaceFsErrorResult;

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const INTERNAL_TEMP_RE = /\.hi0tmp\.\d+\.[0-9a-f]+$/;

function hasParentTraversal(raw: string): boolean {
  const normalized = raw.replace(/\\/g, '/').trim();
  if (!normalized) return false;
  return normalized.split('/').some((seg) => seg === '..');
}

export function isProtectedSpaceMetaPath(relPath: string): boolean {
  const clean = normalizeSpaceRelPath(relPath);
  return clean === '.hi0' || clean.startsWith('.hi0/');
}

export function isReadOnlyLinkedFolderPath(
  rawPath: string,
  linkedFolders: readonly LinkedHostFolder[] = [],
): boolean {
  const normalizedInput = rawPath.replace(/\\/g, '/').trim();
  const externalMatch = normalizedInput.match(/^\/?(?:projects|host)\/([^/]+)(?:\/(.*))?$/);
  if (!externalMatch) return false;
  const mountName = externalMatch[1];
  const linked = linkedFolders.find((f) => f.mountName === mountName || f.id === mountName);
  return Boolean(linked?.readOnly);
}

function toWorkspaceDisplayPath(cleanRel: string): string {
  if (!cleanRel) return '/workspace';
  if (/^(?:projects|host)\//.test(cleanRel)) {
    return `/${cleanRel}`;
  }
  return `/workspace/${cleanRel}`;
}

function validateLeafSegmentName(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..') {
    return 'Invalid name';
  }
  if (trimmed === '.hi0') {
    return 'Cannot use reserved internal metadata name ".hi0"';
  }
  if (trimmed.includes('/') || trimmed.includes('\\') || CONTROL_CHARS_RE.test(trimmed)) {
    return 'Name contains illegal path or control characters';
  }
  return null;
}

function verifyDirectoryNoFollow(dirPath: string): Stats {
  const lst = lstatSync(dirPath);
  if (lst.isSymbolicLink()) {
    throw Object.assign(new Error('Refusing to access symbolic link in Space'), { code: 'ELOOP' });
  }
  if (!lst.isDirectory()) {
    throw Object.assign(new Error('Target path is not a directory'), { code: 'ENOTDIR' });
  }
  if (process.platform !== 'win32') {
    const dirFlags =
      constants.O_RDONLY |
      (constants.O_DIRECTORY ?? 0) |
      (constants.O_NOFOLLOW ?? 0);
    const fd = openSync(dirPath, dirFlags);
    try {
      // Verified non-symlink directory via O_NOFOLLOW | O_DIRECTORY
    } finally {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error
      }
    }
  }
  return lst;
}

function mapFsError(err: unknown, fallbackStatus = 403): WorkspaceFsErrorResult {
  const errObj = err as NodeJS.ErrnoException;
  const code = errObj?.code;
  const msg = errObj?.message || 'Filesystem operation failed';
  if (code === 'ENOENT') {
    return { ok: false, status: 404, code: 'NOT_FOUND', error: 'Path not found' };
  }
  if (code === 'EEXIST') {
    return { ok: false, status: 409, code: 'ALREADY_EXISTS', error: 'Target already exists' };
  }
  if (code === 'ENOTDIR') {
    return { ok: false, status: 400, code: 'BAD_REQUEST', error: msg };
  }
  if (code === 'ELOOP' || code === 'EACCES' || code === 'EPERM') {
    return { ok: false, status: 403, code: 'FORBIDDEN', error: msg };
  }
  return {
    ok: false,
    status: fallbackStatus,
    code: fallbackStatus === 403 ? 'FORBIDDEN' : 'BAD_REQUEST',
    error: msg,
  };
}

export function listSafeSpaceDirectory(
  spaceRoot: string,
  rawRelPath: string,
  linkedFolders: readonly LinkedHostFolder[] = [],
): ListSpaceDirResult {
  if (hasParentTraversal(rawRelPath)) {
    return {
      ok: false,
      status: 403,
      code: 'FORBIDDEN',
      error: 'Path traversal ("..") is not allowed',
    };
  }
  const cleanRel = normalizeSpaceRelPath(rawRelPath);
  if (isProtectedSpaceMetaPath(cleanRel)) {
    return {
      ok: false,
      status: 403,
      code: 'FORBIDDEN',
      error: 'Cannot access internal Space metadata',
    };
  }
  try {
    const { target, boundaryRoot } = resolveSafeSpacePathWithRoot(spaceRoot, cleanRel, linkedFolders);
    assertSafeSharedAncestors(boundaryRoot, target, false);
    verifyDirectoryNoFollow(target);

    const names = readdirSync(target);
    const entries: WorkspaceFsEntry[] = [];
    for (const name of names) {
      if (!name || name === '.hi0' || INTERNAL_TEMP_RE.test(name)) {
        continue;
      }
      const childFull = join(target, name);
      let lst: Stats;
      try {
        lst = lstatSync(childFull);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) {
        continue;
      }
      const isDir = lst.isDirectory();
      if (!isDir && !lst.isFile()) {
        continue;
      }
      const childRel = cleanRel ? `${cleanRel}/${name}` : name;
      entries.push({
        name,
        relPath: childRel,
        path: toWorkspaceDisplayPath(childRel),
        isDirectory: isDir,
        size: isDir ? 0 : lst.size,
        mtimeMs: lst.mtimeMs,
      });
    }

    entries.sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    });

    return {
      ok: true,
      path: cleanRel,
      displayPath: toWorkspaceDisplayPath(cleanRel),
      entries,
    };
  } catch (err) {
    return mapFsError(err, 403);
  }
}

export function createSafeSpaceDirectory(
  spaceRoot: string,
  rawRelPath: string,
  linkedFolders: readonly LinkedHostFolder[] = [],
): CreateSpaceDirResult {
  if (hasParentTraversal(rawRelPath)) {
    return {
      ok: false,
      status: 403,
      code: 'FORBIDDEN',
      error: 'Path traversal ("..") is not allowed',
    };
  }
  if (isReadOnlyLinkedFolderPath(rawRelPath, linkedFolders)) {
    return {
      ok: false,
      status: 403,
      code: 'FORBIDDEN',
      error: 'Cannot create folder inside read-only linked folder',
    };
  }
  const cleanRel = normalizeSpaceRelPath(rawRelPath);
  if (!cleanRel) {
    return {
      ok: false,
      status: 400,
      code: 'BAD_REQUEST',
      error: 'Folder path is required',
    };
  }
  if (isProtectedSpaceMetaPath(cleanRel)) {
    return {
      ok: false,
      status: 403,
      code: 'FORBIDDEN',
      error: 'Cannot create folder inside internal Space metadata',
    };
  }
  const leafName = cleanRel.split('/').pop() ?? '';
  const nameErr = validateLeafSegmentName(leafName);
  if (nameErr) {
    return {
      ok: false,
      status: 400,
      code: 'BAD_REQUEST',
      error: nameErr,
    };
  }

  try {
    const { target, boundaryRoot } = resolveSafeSpacePathWithRoot(spaceRoot, cleanRel, linkedFolders);
    if (target === boundaryRoot) {
      return {
        ok: false,
        status: 403,
        code: 'FORBIDDEN',
        error: 'Cannot recreate Space root directory',
      };
    }
    const parentDir = dirname(target);
    assertSafeSharedAncestors(boundaryRoot, parentDir, false);
    verifyDirectoryNoFollow(parentDir);

    try {
      const existing = lstatSync(target);
      if (existing.isSymbolicLink()) {
        return {
          ok: false,
          status: 403,
          code: 'FORBIDDEN',
          error: 'Refusing to create directory over symbolic link',
        };
      }
      return {
        ok: false,
        status: 409,
        code: 'ALREADY_EXISTS',
        error: `“${leafName}” already exists`,
      };
    } catch (statErr) {
      if ((statErr as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw statErr;
      }
    }

    mkdirSync(target, { mode: 0o755 });
    const createdStat = lstatSync(target);
    return {
      ok: true,
      entry: {
        name: leafName,
        relPath: cleanRel,
        path: toWorkspaceDisplayPath(cleanRel),
        isDirectory: true,
        size: 0,
        mtimeMs: createdStat.mtimeMs,
      },
    };
  } catch (err) {
    return mapFsError(err, 403);
  }
}

export function moveSafeSpaceEntry(
  spaceRoot: string,
  rawFrom: string,
  rawTo: string,
  linkedFolders: readonly LinkedHostFolder[] = [],
): MoveSpaceEntryResult {
  if (hasParentTraversal(rawFrom) || hasParentTraversal(rawTo)) {
    return {
      ok: false,
      status: 403,
      code: 'FORBIDDEN',
      error: 'Path traversal ("..") is not allowed',
    };
  }
  if (
    isReadOnlyLinkedFolderPath(rawFrom, linkedFolders) ||
    isReadOnlyLinkedFolderPath(rawTo, linkedFolders)
  ) {
    return {
      ok: false,
      status: 403,
      code: 'FORBIDDEN',
      error: 'Cannot rename or move items inside read-only linked folder',
    };
  }
  const cleanFrom = normalizeSpaceRelPath(rawFrom);
  const cleanTo = normalizeSpaceRelPath(rawTo);
  if (!cleanFrom || !cleanTo) {
    return {
      ok: false,
      status: 400,
      code: 'BAD_REQUEST',
      error: 'Both source and destination paths are required',
    };
  }
  if (isProtectedSpaceMetaPath(cleanFrom) || isProtectedSpaceMetaPath(cleanTo)) {
    return {
      ok: false,
      status: 403,
      code: 'FORBIDDEN',
      error: 'Cannot rename or move internal Space metadata',
    };
  }
  const destLeaf = cleanTo.split('/').pop() ?? '';
  const nameErr = validateLeafSegmentName(destLeaf);
  if (nameErr) {
    return {
      ok: false,
      status: 400,
      code: 'BAD_REQUEST',
      error: nameErr,
    };
  }
  if (cleanFrom === cleanTo) {
    return {
      ok: false,
      status: 400,
      code: 'BAD_REQUEST',
      error: 'Source and destination paths are identical',
    };
  }

  try {
    const src = resolveSafeSpacePathWithRoot(spaceRoot, cleanFrom, linkedFolders);
    const dst = resolveSafeSpacePathWithRoot(spaceRoot, cleanTo, linkedFolders);
    if (src.target === src.boundaryRoot || dst.target === dst.boundaryRoot) {
      return {
        ok: false,
        status: 403,
        code: 'FORBIDDEN',
        error: 'Cannot move Space root directory',
      };
    }

    assertSafeSharedAncestors(src.boundaryRoot, dirname(src.target), false);
    assertSafeSharedAncestors(dst.boundaryRoot, dirname(dst.target), false);
    verifyDirectoryNoFollow(dirname(dst.target));

    let srcStat: Stats;
    try {
      srcStat = lstatSync(src.target);
    } catch (statErr) {
      if ((statErr as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return { ok: false, status: 404, code: 'NOT_FOUND', error: 'Source path not found' };
      }
      throw statErr;
    }

    if (srcStat.isSymbolicLink()) {
      return {
        ok: false,
        status: 403,
        code: 'FORBIDDEN',
        error: 'Refusing to rename or move symbolic link',
      };
    }
    const isDirectory = srcStat.isDirectory();
    if (!isDirectory && !srcStat.isFile()) {
      return {
        ok: false,
        status: 403,
        code: 'FORBIDDEN',
        error: 'Refusing to move non-regular file',
      };
    }

    if (!isDirectory) {
      const opened = safeOpenRegularFileNoFollow(src.target);
      try {
        // Verified regular file with O_NOFOLLOW
      } finally {
        try {
          closeSync(opened.fd);
        } catch {
          // Ignore close error
        }
      }
    } else {
      verifyDirectoryNoFollow(src.target);
      const srcPrefix = src.target.endsWith(sep) ? src.target : `${src.target}${sep}`;
      if (dst.target.startsWith(srcPrefix)) {
        return {
          ok: false,
          status: 400,
          code: 'BAD_REQUEST',
          error: 'Cannot move a folder into itself',
        };
      }
    }

    try {
      const dstStat = lstatSync(dst.target);
      if (dstStat.isSymbolicLink()) {
        return {
          ok: false,
          status: 403,
          code: 'FORBIDDEN',
          error: 'Refusing to overwrite symbolic link',
        };
      }
      return {
        ok: false,
        status: 409,
        code: 'ALREADY_EXISTS',
        error: `“${destLeaf}” already exists`,
      };
    } catch (statErr) {
      if ((statErr as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw statErr;
      }
    }

    renameSync(src.target, dst.target);
    return {
      ok: true,
      from: cleanFrom,
      to: cleanTo,
      name: basename(dst.target),
      path: toWorkspaceDisplayPath(cleanTo),
      isDirectory,
    };
  } catch (err) {
    return mapFsError(err, 403);
  }
}

function assertSubtreeHasNoSymlinks(dirPath: string): void {
  const names = readdirSync(dirPath);
  for (const name of names) {
    const childPath = join(dirPath, name);
    const lst = lstatSync(childPath);
    if (lst.isSymbolicLink()) {
      throw Object.assign(
        new Error('Refusing to delete directory containing symbolic link'),
        { code: 'ELOOP' },
      );
    }
    if (lst.isDirectory()) {
      assertSubtreeHasNoSymlinks(childPath);
    } else if (!lst.isFile()) {
      throw Object.assign(
        new Error('Refusing to delete directory containing non-regular file'),
        { code: 'EACCES' },
      );
    }
  }
}

function safeRemoveDirectoryNoFollow(dirPath: string): void {
  const names = readdirSync(dirPath);
  for (const name of names) {
    const childPath = join(dirPath, name);
    const lst = lstatSync(childPath);
    if (lst.isSymbolicLink()) {
      throw Object.assign(
        new Error('Refusing to delete symbolic link'),
        { code: 'ELOOP' },
      );
    }
    if (lst.isDirectory()) {
      safeRemoveDirectoryNoFollow(childPath);
    } else if (lst.isFile()) {
      unlinkSync(childPath);
    } else {
      throw Object.assign(new Error('Refusing to delete non-regular file'), { code: 'EACCES' });
    }
  }
  const finalStat = lstatSync(dirPath);
  if (finalStat.isSymbolicLink() || !finalStat.isDirectory()) {
    throw Object.assign(new Error('Refusing to delete symbolic link'), { code: 'ELOOP' });
  }
  rmdirSync(dirPath);
}

export function deleteSafeSpaceEntry(
  spaceRoot: string,
  rawRelPath: string,
  linkedFolders: readonly LinkedHostFolder[] = [],
  recursive = false,
): DeleteSpaceEntryResult {
  if (hasParentTraversal(rawRelPath)) {
    return {
      ok: false,
      status: 403,
      code: 'FORBIDDEN',
      error: 'Path traversal ("..") is not allowed',
    };
  }
  if (isReadOnlyLinkedFolderPath(rawRelPath, linkedFolders)) {
    return {
      ok: false,
      status: 403,
      code: 'FORBIDDEN',
      error: 'Cannot delete items inside read-only linked folder',
    };
  }
  const cleanRel = normalizeSpaceRelPath(rawRelPath);
  if (!cleanRel) {
    return {
      ok: false,
      status: 403,
      code: 'FORBIDDEN',
      error: 'Cannot delete Space root directory',
    };
  }
  if (isProtectedSpaceMetaPath(cleanRel)) {
    return {
      ok: false,
      status: 403,
      code: 'FORBIDDEN',
      error: 'Cannot delete internal Space metadata',
    };
  }

  try {
    const { target, boundaryRoot } = resolveSafeSpacePathWithRoot(spaceRoot, cleanRel, linkedFolders);
    if (target === boundaryRoot) {
      return {
        ok: false,
        status: 403,
        code: 'FORBIDDEN',
        error: 'Cannot delete Space root directory',
      };
    }

    assertSafeSharedAncestors(boundaryRoot, dirname(target), false);

    let st: Stats;
    try {
      st = lstatSync(target);
    } catch (statErr) {
      if ((statErr as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return { ok: false, status: 404, code: 'NOT_FOUND', error: 'Path not found' };
      }
      throw statErr;
    }

    if (st.isSymbolicLink()) {
      return {
        ok: false,
        status: 403,
        code: 'FORBIDDEN',
        error: 'Refusing to delete symbolic link',
      };
    }

    if (st.isFile()) {
      let verifyFd: number | null = null;
      let verifiedStat: Stats;
      try {
        const verified = safeOpenRegularFileNoFollow(target);
        verifyFd = verified.fd;
        verifiedStat = verified.stats;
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
        return {
          ok: false,
          status: 403,
          code: 'FORBIDDEN',
          error: 'Refusing to delete non-regular file or symlink',
        };
      }
      unlinkSync(target);
      return { ok: true, deleted: true, path: cleanRel, isDirectory: false };
    }

    if (st.isDirectory()) {
      verifyDirectoryNoFollow(target);
      const children = readdirSync(target);
      if (children.length > 0 && !recursive) {
        return {
          ok: false,
          status: 409,
          code: 'DIR_NOT_EMPTY',
          itemCount: children.length,
          error: 'Folder is not empty. Confirm recursive deletion to remove all contents.',
        };
      }
      assertSubtreeHasNoSymlinks(target);
      safeRemoveDirectoryNoFollow(target);
      return { ok: true, deleted: true, path: cleanRel, isDirectory: true };
    }

    return {
      ok: false,
      status: 403,
      code: 'FORBIDDEN',
      error: 'Refusing to delete non-regular file',
    };
  } catch (err) {
    return mapFsError(err, 403);
  }
}
