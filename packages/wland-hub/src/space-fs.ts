import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  cpSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, posix, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { isPathEqualOrInside, normalizeComparablePath } from './platform.js';
import { resolveSafeSpacePath, safeReadFileNoFollow, type LinkedHostFolder } from './space-config.js';

const execFileAsync = promisify(execFile);

const MAX_EDITOR_TEXT_BYTES = 2 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES = 20_000;
const MAX_ARCHIVE_UNCOMPRESSED_BYTES = 512 * 1024 * 1024;
const TRASH_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/;

const PROTECTED_SPACE_ROOTS = new Set([
  '.hi0',
  'downloads',
  'global',
  'input',
  'notes',
  'out',
  'users',
]);

const EXTRACTABLE_ARCHIVE_SUFFIXES = [
  '.tar.gz',
  '.tgz',
  '.tar.xz',
  '.txz',
  '.tar.bz2',
  '.tbz2',
  '.tar.zst',
  '.tzst',
  '.tar',
  '.zip',
] as const;

export interface SpaceTrashItem {
  id: string;
  name: string;
  originalPath: string;
  isDirectory: boolean;
  size: number;
  ext: string;
  deletedAt: string;
}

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

export function isProtectedSpacePath(relPath: string): boolean {
  const clean = normalizeSpaceRelPath(relPath);
  if (!clean) return true;
  const lower = clean.normalize('NFC').toLowerCase();
  if (lower === '.hi0' || lower.startsWith('.hi0/')) return true;
  if (lower === 'projects' || /^projects\/[^/]+$/.test(lower)) return true;
  if (lower === 'host' || /^host\/[^/]+$/.test(lower)) return true;
  if (!lower.includes('/') && PROTECTED_SPACE_ROOTS.has(lower)) return true;
  return false;
}

function splitCompoundFilename(filename: string): { stem: string; ext: string } {
  const lower = filename.toLowerCase();
  for (const suffix of EXTRACTABLE_ARCHIVE_SUFFIXES) {
    if (suffix.includes('.', 1) && lower.endsWith(suffix)) {
      return {
        stem: filename.slice(0, filename.length - suffix.length),
        ext: filename.slice(filename.length - suffix.length),
      };
    }
  }
  const ext = extname(filename);
  if (!ext || ext === filename) {
    return { stem: filename, ext: '' };
  }
  return {
    stem: filename.slice(0, filename.length - ext.length),
    ext,
  };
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

function assertNotSymlinkIfExists(p: string): void {
  try {
    if (lstatSync(p).isSymbolicLink()) {
      throw Object.assign(new Error('Refusing symlink in protected Space metadata directory'), {
        status: 403,
      });
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw err;
  }
}

function isSafeSingleTrashFilename(name: string): boolean {
  if (!name || name === '.' || name === '..') return false;
  if (name.includes('/') || name.includes('\\') || name.includes('\0')) return false;
  return basename(name) === name;
}

function trashDirs(spaceRoot: string) {
  const hi0Dir = join(resolve(spaceRoot), '.hi0');
  const base = join(hi0Dir, 'trash');
  const itemsDir = join(base, 'items');
  const indexPath = join(base, 'index.json');
  assertNotSymlinkIfExists(hi0Dir);
  assertNotSymlinkIfExists(base);
  assertNotSymlinkIfExists(itemsDir);
  assertNotSymlinkIfExists(indexPath);
  return {
    base,
    itemsDir,
    indexPath,
  };
}

function readTrashIndex(spaceRoot: string): SpaceTrashItem[] {
  const { indexPath, itemsDir } = trashDirs(spaceRoot);
  if (!existsSync(indexPath)) return [];
  try {
    const raw = JSON.parse(readFileSync(indexPath, 'utf8'));
    if (!Array.isArray(raw)) return [];
    const realItemsDir = existsSync(itemsDir) ? realpathSync(itemsDir) : resolve(itemsDir);
    return raw.filter((item): item is SpaceTrashItem => {
      if (!item || typeof item !== 'object') return false;
      const rec = item as Partial<SpaceTrashItem>;
      if (typeof rec.id !== 'string' || !TRASH_ID_RE.test(rec.id)) return false;
      if (typeof rec.name !== 'string' || !isSafeSingleTrashFilename(rec.name)) return false;
      if (typeof rec.originalPath !== 'string' || !rec.originalPath) return false;
      const payloadDir = join(itemsDir, rec.id);
      const payloadPath = join(payloadDir, rec.name);
      if (!isPathEqualOrInside(resolve(payloadPath), resolve(payloadDir))) return false;
      try {
        if (lstatSync(payloadDir).isSymbolicLink()) return false;
        const st = lstatSync(payloadPath);
        if (st.isSymbolicLink()) {
          const realPayload = realpathSync(payloadPath);
          if (!isPathEqualOrInside(realPayload, realItemsDir)) return false;
        }
        return true;
      } catch {
        return false;
      }
    });
  } catch {
    return [];
  }
}

function writeTrashIndex(spaceRoot: string, items: SpaceTrashItem[]): void {
  const { base, indexPath } = trashDirs(spaceRoot);
  mkdirSync(base, { recursive: true });
  assertNotSymlinkIfExists(base);
  assertNotSymlinkIfExists(indexPath);
  const tmpPath = `${indexPath}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(items, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
  renameSync(tmpPath, indexPath);
}

function computeBoundedSize(absPath: string, budget = { remaining: 1500 }): number {
  try {
    const st = lstatSync(absPath);
    if (!st.isDirectory()) return st.size;
    let total = 0;
    const entries = readdirSync(absPath);
    for (const name of entries) {
      if (budget.remaining <= 0) break;
      budget.remaining -= 1;
      total += computeBoundedSize(join(absPath, name), budget);
    }
    return total;
  } catch {
    return 0;
  }
}

function movePathSync(src: string, dest: string): void {
  mkdirSync(dirname(dest), { recursive: true });
  try {
    renameSync(src, dest);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EXDEV') {
      cpSync(src, dest, { recursive: true, force: false });
      rmSync(src, { recursive: true, force: true });
      return;
    }
    throw err;
  }
}

export function listSpaceTrash(spaceRoot: string): SpaceTrashItem[] {
  const items = readTrashIndex(spaceRoot);
  items.sort((a, b) => Date.parse(b.deletedAt) - Date.parse(a.deletedAt));
  return items;
}

function assertLinkedFolderMutationAllowed(
  targetAbs: string,
  linkedFolders: readonly LinkedHostFolder[],
): void {
  const normTarget = normalizeComparablePath(resolve(targetAbs));
  for (const lf of linkedFolders) {
    const normRoot = normalizeComparablePath(resolve(lf.hostPath));
    if (normTarget === normRoot) {
      throw Object.assign(new Error('Cannot delete or rename linked folder mount root'), {
        status: 403,
      });
    }
    if (lf.readOnly && isPathEqualOrInside(resolve(targetAbs), resolve(lf.hostPath))) {
      throw Object.assign(new Error('Linked folder is mounted read-only'), { status: 403 });
    }
  }
}

export function moveEntryToTrash(
  spaceRoot: string,
  relPath: string,
  linkedFolders: readonly LinkedHostFolder[] = [],
): SpaceTrashItem {
  const clean = normalizeSpaceRelPath(relPath);
  if (!clean) {
    throw Object.assign(new Error('Cannot delete workspace root'), { status: 400 });
  }
  if (isProtectedSpacePath(clean)) {
    throw Object.assign(new Error('Cannot delete protected system directory'), { status: 403 });
  }
  const target = resolveSafeSpacePath(spaceRoot, clean, linkedFolders);
  if (normalizeComparablePath(resolve(target)) === normalizeComparablePath(resolve(spaceRoot))) {
    throw Object.assign(new Error('Cannot delete workspace root'), { status: 403 });
  }
  assertLinkedFolderMutationAllowed(target, linkedFolders);
  if (!existsSync(target)) {
    throw Object.assign(new Error('Entry not found'), { status: 404 });
  }

  const st = lstatSync(target);
  const name = basename(target);
  const isDirectory = st.isDirectory();
  const size = isDirectory ? computeBoundedSize(target) : st.size;
  const id = randomUUID().replace(/-/g, '').slice(0, 16);
  const { itemsDir } = trashDirs(spaceRoot);
  const payloadDir = join(itemsDir, id);
  mkdirSync(payloadDir, { recursive: true });
  movePathSync(target, join(payloadDir, name));

  const item: SpaceTrashItem = {
    id,
    name,
    originalPath: clean,
    isDirectory,
    size,
    ext: isDirectory ? '' : extname(name).toLowerCase(),
    deletedAt: new Date().toISOString(),
  };

  const existing = readTrashIndex(spaceRoot);
  existing.unshift(item);
  writeTrashIndex(spaceRoot, existing);
  return item;
}

function resolveUniqueRestoreDest(spaceRoot: string, originalRel: string): { abs: string; rel: string } {
  const clean = normalizeSpaceRelPath(originalRel);
  const candidate = resolveSafeSpacePath(spaceRoot, clean);
  if (!existsSync(candidate)) {
    return { abs: candidate, rel: clean };
  }

  const parentRel = posix.dirname(clean) === '.' ? '' : posix.dirname(clean);
  const baseName = posix.basename(clean);
  const { stem, ext } = splitCompoundFilename(baseName);

  for (let i = 1; i <= 500; i++) {
    const suffix = i === 1 ? ' (恢复)' : ` (恢复 ${i})`;
    const nextName = `${stem}${suffix}${ext}`;
    const nextRel = parentRel ? `${parentRel}/${nextName}` : nextName;
    const nextAbs = resolveSafeSpacePath(spaceRoot, nextRel);
    if (!existsSync(nextAbs)) {
      return { abs: nextAbs, rel: nextRel };
    }
  }
  throw new Error('Could not find available filename to restore item');
}

export function restoreSpaceTrashItem(
  spaceRoot: string,
  id: string,
): { item: SpaceTrashItem; restoredPath: string } {
  if (!TRASH_ID_RE.test(id)) {
    throw Object.assign(new Error('Invalid trash item id'), { status: 400 });
  }
  const items = readTrashIndex(spaceRoot);
  const idx = items.findIndex((item) => item.id === id);
  if (idx === -1) {
    throw Object.assign(new Error('Trash item not found'), { status: 404 });
  }
  const item = items[idx];
  const { itemsDir } = trashDirs(spaceRoot);
  const payloadDir = join(itemsDir, item.id);
  const payloadPath = join(payloadDir, item.name);
  if (!existsSync(payloadPath)) {
    items.splice(idx, 1);
    writeTrashIndex(spaceRoot, items);
    throw Object.assign(new Error('Trash item payload is missing'), { status: 404 });
  }

  const dest = resolveUniqueRestoreDest(spaceRoot, item.originalPath);
  movePathSync(payloadPath, dest.abs);
  rmSync(payloadDir, { recursive: true, force: true });
  items.splice(idx, 1);
  writeTrashIndex(spaceRoot, items);
  return { item, restoredPath: dest.rel };
}

export function permanentlyDeleteTrashItem(spaceRoot: string, id: string): SpaceTrashItem {
  if (!TRASH_ID_RE.test(id)) {
    throw Object.assign(new Error('Invalid trash item id'), { status: 400 });
  }
  const items = readTrashIndex(spaceRoot);
  const idx = items.findIndex((item) => item.id === id);
  if (idx === -1) {
    throw Object.assign(new Error('Trash item not found'), { status: 404 });
  }
  const [removed] = items.splice(idx, 1);
  const { itemsDir } = trashDirs(spaceRoot);
  rmSync(join(itemsDir, removed.id), { recursive: true, force: true });
  writeTrashIndex(spaceRoot, items);
  return removed;
}

export function emptySpaceTrash(spaceRoot: string): { deletedCount: number } {
  const items = readTrashIndex(spaceRoot);
  const { itemsDir } = trashDirs(spaceRoot);
  if (existsSync(itemsDir)) {
    rmSync(itemsDir, { recursive: true, force: true });
  }
  writeTrashIndex(spaceRoot, []);
  return { deletedCount: items.length };
}

function isSafeArchiveMemberPath(rawEntry: string): boolean {
  const normalized = rawEntry.replace(/\\/g, '/').trim();
  if (!normalized || normalized === '.' || normalized === './') return true;
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) return false;
  const parts = normalized.split('/').filter(Boolean);
  if (parts.some((p) => p === '..')) return false;
  return true;
}

function findUniqueExtractDir(spaceRoot: string, archiveRel: string): { abs: string; rel: string } {
  const clean = normalizeSpaceRelPath(archiveRel);
  const parentRel = posix.dirname(clean) === '.' ? '' : posix.dirname(clean);
  const fileName = posix.basename(clean);
  const { stem } = splitCompoundFilename(fileName);
  const baseFolder = stem || `${fileName}-extracted`;

  for (let i = 1; i <= 200; i++) {
    const folderName = i === 1 ? baseFolder : `${baseFolder} (${i})`;
    const candidateRel = parentRel ? `${parentRel}/${folderName}` : folderName;
    const candidateAbs = resolveSafeSpacePath(spaceRoot, candidateRel);
    if (!existsSync(candidateAbs)) {
      return { abs: candidateAbs, rel: candidateRel };
    }
  }
  throw new Error('Could not determine output directory for archive extraction');
}

function stripEscapingSymlinks(rootDir: string): void {
  const realRoot = resolve(rootDir);
  const walk = (dir: string) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name);
      if (ent.isSymbolicLink()) {
        try {
          resolveSafeSpacePath(realRoot, relative(realRoot, full));
        } catch {
          rmSync(full, { force: true });
        }
      } else if (ent.isDirectory()) {
        walk(full);
      }
    }
  };
  walk(realRoot);
}

export async function extractSpaceArchive(
  spaceRoot: string,
  relPath: string,
): Promise<{ extractedPath: string; entryCount: number }> {
  const clean = normalizeSpaceRelPath(relPath);
  if (!clean) {
    throw Object.assign(new Error('Archive path is required'), { status: 400 });
  }
  const lower = clean.toLowerCase();
  const isZip = lower.endsWith('.zip');
  const isTar = EXTRACTABLE_ARCHIVE_SUFFIXES.some((s) => s !== '.zip' && lower.endsWith(s));
  if (!isZip && !isTar) {
    throw Object.assign(new Error('不支持解压该格式'), { status: 400 });
  }

  const archiveAbs = resolveSafeSpacePath(spaceRoot, clean);
  let archiveLst;
  try {
    archiveLst = lstatSync(archiveAbs, { bigint: true });
  } catch {
    throw Object.assign(new Error('归档文件不存在'), { status: 404 });
  }
  if (archiveLst.isSymbolicLink()) {
    throw Object.assign(new Error('拒绝解压符号链接归档文件'), { status: 403 });
  }
  if (!archiveLst.isFile()) {
    throw Object.assign(new Error('归档文件不存在'), { status: 404 });
  }

  // Copy archive via O_NOFOLLOW into an isolated host temp directory BEFORE inspection and extraction
  // so guest processes cannot swap the archive file between metadata check and unpack (TOCTOU guard).
  const stageTmpDir = mkdtempSync(join(tmpdir(), 'hi0-extract-stage-'));
  const stagedArchive = join(stageTmpDir, basename(archiveAbs));
  try {
    const srcFd = openSync(archiveAbs, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    try {
      const fst = fstatSync(srcFd, { bigint: true });
      const sameIdentity =
        process.platform === 'win32'
          ? (archiveLst.ino === 0n || fst.ino === 0n || fst.ino === archiveLst.ino) &&
            !lstatSync(archiveAbs).isSymbolicLink()
          : fst.ino === archiveLst.ino && fst.dev === archiveLst.dev;
      if (!fst.isFile() || !sameIdentity) {
        throw Object.assign(new Error('归档文件校验失败'), { status: 403 });
      }
      const archiveSize = Number(fst.size);
      if (archiveSize > MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
        throw Object.assign(new Error('归档文件体积超过安全上限（512 MB）'), { status: 400 });
      }
      const dstFd = openSync(
        stagedArchive,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
        0o600,
      );
      try {
        const chunkBuf = Buffer.allocUnsafe(64 * 1024);
        let pos = 0;
        while (pos < archiveSize) {
          const n = readSync(srcFd, chunkBuf, 0, chunkBuf.length, pos);
          if (n <= 0) break;
          writeSync(dstFd, chunkBuf, 0, n);
          pos += n;
        }
      } finally {
        closeSync(dstFd);
      }
    } finally {
      closeSync(srcFd);
    }

    // Inspect entries AND metadata BEFORE extraction to prevent zip-slip, symlink-then-write,
    // hardlink escape, device nodes, and zip-bomb decompression DoS.
    let entryCount = 0;
    let totalUncompressedBytes = 0;
    const useBsdtarForZip = process.platform === 'win32';
    const tarCmd = process.platform === 'win32' ? 'tar.exe' : 'tar';
    try {
      if (isZip && !useBsdtarForZip) {
        const [namesRes, detailRes] = await Promise.all([
          execFileAsync('unzip', ['-Z1', stagedArchive], {
            maxBuffer: 16 * 1024 * 1024,
            timeout: 30_000,
          }),
          execFileAsync('unzip', ['-Zl', stagedArchive], {
            maxBuffer: 16 * 1024 * 1024,
            timeout: 30_000,
          }),
        ]);
        const members = namesRes.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean);
        entryCount = members.length;
        if (entryCount > MAX_ARCHIVE_ENTRIES) {
          throw Object.assign(new Error(`归档内文件数量过多（超过 ${MAX_ARCHIVE_ENTRIES} 项）`), {
            status: 400,
          });
        }
        for (const member of members) {
          if (!isSafeArchiveMemberPath(member)) {
            throw Object.assign(new Error(`归档包含非法路径：${member}`), { status: 400 });
          }
        }
        for (const line of detailRes.stdout.split(/\r?\n/)) {
          const trimmed = line.trim();
          // Match both 7-char MS-DOS/FAT modes (`-rw-a--`, `drw-a--`) and 10-char Unix modes (`-rw-r--r--`)
          const m = /^([ldrwxstbcphav?-]{7,10})\s+\S+\s+\S+\s+(\d+)\s+/i.exec(trimmed);
          if (!m) continue;
          const modeChar = m[1]![0]!.toLowerCase();
          if (modeChar === 'l' || modeChar === 'b' || modeChar === 'c' || modeChar === 'p') {
            throw Object.assign(new Error('归档包含不允许的符号链接或特殊设备条目'), { status: 400 });
          }
          const sz = Number(m[2]);
          if (Number.isFinite(sz) && sz > 0) {
            totalUncompressedBytes += sz;
            if (totalUncompressedBytes > MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
              throw Object.assign(new Error('归档解压后体积超过安全上限（512 MB）'), { status: 400 });
            }
          }
        }
      } else {
        const [namesRes, detailRes] = await Promise.all([
          execFileAsync(tarCmd, ['-tf', stagedArchive], {
            maxBuffer: 16 * 1024 * 1024,
            timeout: 30_000,
            windowsHide: true,
          }),
          execFileAsync(tarCmd, ['-tvf', stagedArchive], {
            maxBuffer: 16 * 1024 * 1024,
            timeout: 30_000,
            windowsHide: true,
          }),
        ]);
        const members = namesRes.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean);
        entryCount = members.length;
        if (entryCount > MAX_ARCHIVE_ENTRIES) {
          throw Object.assign(new Error(`归档内文件数量过多（超过 ${MAX_ARCHIVE_ENTRIES} 项）`), {
            status: 400,
          });
        }
        for (const member of members) {
          if (!isSafeArchiveMemberPath(member)) {
            throw Object.assign(new Error(`归档包含非法路径：${member}`), { status: 400 });
          }
        }
        for (const line of detailRes.stdout.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          const modeChar = trimmed[0]!.toLowerCase();
          if (
            modeChar === 'l' ||
            modeChar === 'h' ||
            modeChar === 'b' ||
            modeChar === 'c' ||
            modeChar === 'p' ||
            modeChar === 's'
          ) {
            throw Object.assign(new Error('归档包含不允许的符号链接、硬链接或特殊设备条目'), {
              status: 400,
            });
          }
          const cols = trimmed.split(/\s+/);
          const sizeCandidate = cols.find((c, idx) => idx >= 2 && idx <= 5 && /^\d+$/.test(c));
          const sz = sizeCandidate ? Number(sizeCandidate) : 0;
          if (Number.isFinite(sz) && sz > 0) {
            totalUncompressedBytes += sz;
            if (totalUncompressedBytes > MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
              throw Object.assign(new Error('归档解压后体积超过安全上限（512 MB）'), { status: 400 });
            }
          }
        }
      }
    } catch (err) {
      if ((err as { status?: number })?.status) throw err;
      throw Object.assign(
        new Error(`无法读取归档内容：${(err as Error).message}`),
        { status: 400 },
      );
    }

    const dest = findUniqueExtractDir(spaceRoot, clean);
    assertNotSymlinkIfExists(dirname(dest.abs));
    assertNotSymlinkIfExists(dest.abs);
    mkdirSync(dest.abs, { recursive: true });
    try {
      if (isZip && !useBsdtarForZip) {
        await execFileAsync('unzip', ['-q', stagedArchive, '-d', dest.abs], {
          maxBuffer: 8 * 1024 * 1024,
          timeout: 120_000,
        });
      } else {
        await execFileAsync(tarCmd, ['-xf', stagedArchive, '-C', dest.abs], {
          maxBuffer: 8 * 1024 * 1024,
          timeout: 120_000,
          windowsHide: true,
        });
      }
      stripEscapingSymlinks(dest.abs);
    } catch (err) {
      rmSync(dest.abs, { recursive: true, force: true });
      throw Object.assign(
        new Error(`解压失败：${(err as Error).message}`),
        { status: 500 },
      );
    }

    return {
      extractedPath: dest.rel.split(sep).join('/'),
      entryCount,
    };
  } finally {
    rmSync(stageTmpDir, { recursive: true, force: true });
  }
}
