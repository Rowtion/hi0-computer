import { randomBytes } from 'node:crypto';
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  promises as fsPromises,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
  type Stats,
} from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, posix, relative, resolve, sep } from 'node:path';
import type { Readable } from 'node:stream';
import {
  getDefaultBaseDataDir,
  isPathEqualOrInside,
  isWindowsDriveRoot,
  normalizeComparablePath,
  realpathCanonical,
  realpathCanonicalAsync,
} from './platform.js';

export interface LinkedHostFolder {
  id: string;
  name: string;
  hostPath: string;
  mountName: string;
  readOnly?: boolean;
  addedAt: string;
  addedBy?: string;
}

export interface SpaceConfigFile {
  initialized: boolean;
  spaceDir: string;
  linkedFolders?: LinkedHostFolder[];
  voiceBootstrapCompletedAt?: string | null;
}

export interface SpaceState {
  initialized: boolean;
  spaceDir: string;
  defaultSpaceDir: string;
  linkedFolders: LinkedHostFolder[];
  voiceBootstrapCompletedAt?: string | null;
}

export interface ResolvedHostPathMatch {
  linked: boolean;
  alreadyInSpace?: boolean;
  containerPath?: string;
  spaceRelPath?: string;
  folder?: LinkedHostFolder;
  hostPath: string;
}

function defaultBaseDataDir(): string {
  return getDefaultBaseDataDir();
}

const SPACE_MARKER_REL = join('.hi0', 'space-marker.json');

const IGNORED_EMPTY_DIR_FILES = new Set(['.ds_store', 'desktop.ini', 'thumbs.db']);

export function isDirectoryEmpty(dirPath: string): boolean {
  if (!existsSync(dirPath)) return true;
  try {
    const entries = readdirSync(dirPath).filter(
      (name) => !IGNORED_EMPTY_DIR_FILES.has(name.toLowerCase()),
    );
    return entries.length === 0;
  } catch {
    return false;
  }
}

function isExistingHi0SpaceDir(dirPath: string): boolean {
  const root = resolve(dirPath);
  if (!existsSync(root)) return false;
  // Never treat a git repository as an already-initialized Hi0
  if (existsSync(join(root, '.git'))) return false;
  if (existsSync(join(root, SPACE_MARKER_REL))) return true;
  // Also recognize pre-marker Hi0 directories seeded by earlier builds
  return (
    existsSync(join(root, '.hi0', 'IDENTITY.md')) &&
    existsSync(join(root, 'input')) &&
    existsSync(join(root, 'out')) &&
    existsSync(join(root, 'downloads'))
  );
}

export function isSafeNewOrExistingSpaceDir(dirPath: string): boolean {
  const root = resolve(dirPath);
  if (isSensitiveHostRoot(root)) return false;
  if (!existsSync(root)) return true;
  try {
    if (!statSync(root).isDirectory()) return false;
  } catch {
    return false;
  }
  return isDirectoryEmpty(root) || isExistingHi0SpaceDir(root);
}

/**
 * Visible user-facing default Space directory (`~/Hi0-Computer`), analogous to iCloud Drive / Dropbox,
 * with two-pass lookup:
 * 1. Reconnect an existing, marker-verified Hi0 Space (`~/Hi0-Computer` or legacy `~/Hi0`) on
 *    reinstall / app-data reset (strictly requiring `isExistingHi0SpaceDir` which rejects `.git`
 *    repositories such as `~/hi0` on case-insensitive macOS APFS).
 * 2. For fresh installs, pick the first non-existent or empty candidate starting at `~/Hi0-Computer`.
 */
export function defaultVisibleSpaceDir(homeDir = homedir()): string {
  const home = resolve(homeDir);
  const reconnectCandidates = [join(home, 'Hi0-Computer'), join(home, 'Hi0')];
  for (const candidate of reconnectCandidates) {
    const resolved = resolve(candidate);
    if (isSensitiveHostRoot(resolved, { homeDir: home })) continue;
    if (!existsSync(resolved)) continue;
    try {
      const lst = lstatSync(resolved);
      if (lst.isSymbolicLink() || !lst.isDirectory()) continue;
      if (isExistingHi0SpaceDir(resolved)) {
        return candidate;
      }
    } catch {
      continue;
    }
  }

  const freshCandidates = [
    join(home, 'Hi0-Computer'),
    ...Array.from({ length: 18 }, (_, i) => join(home, `Hi0-Computer-${i + 2}`)),
  ];
  for (const candidate of freshCandidates) {
    const resolved = resolve(candidate);
    if (isSensitiveHostRoot(resolved, { homeDir: home })) continue;
    if (!existsSync(resolved)) {
      return candidate;
    }
    try {
      const lst = lstatSync(resolved);
      if (!lst.isSymbolicLink() && lst.isDirectory() && isDirectoryEmpty(resolved)) {
        return candidate;
      }
    } catch {
      continue;
    }
  }
  return join(home, `Hi0-Computer-${Date.now()}`);
}

function expandUserPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === '~') return homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return join(homedir(), trimmed.slice(2));
  }
  return trimmed;
}

export function ensureSpaceSubdirs(spaceDir: string): void {
  const root = resolve(spaceDir);
  for (const dir of [
    root,
    join(root, 'input'),
    join(root, 'downloads'),
    join(root, 'out'),
    join(root, '.hi0'),
    join(root, '.hi0', 'skills'),
  ]) {
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
  }
  const markerPath = join(root, SPACE_MARKER_REL);
  if (!existsSync(markerPath)) {
    try {
      writeFileSync(
        markerPath,
        `${JSON.stringify({ hi0Space: true, version: 1, createdAt: new Date().toISOString() }, null, 2)}\n`,
        'utf8',
      );
    } catch {
      // Non-fatal if read-only in unit test mocks
    }
  }
}

function sanitizeMountName(rawName: string): string {
  const cleaned = rawName
    .trim()
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return 'folder';
  }
  return cleaned;
}

export function isSensitiveHostRoot(
  resolvedPath: string,
  options?: { platform?: NodeJS.Platform; homeDir?: string; env?: NodeJS.ProcessEnv },
): boolean {
  const platform = options?.platform ?? process.platform;
  const home = options?.homeDir ? options.homeDir : resolve(homedir());
  const env = options?.env ?? process.env;
  const normalized = normalizeComparablePath(resolvedPath, platform);
  const normHome = normalizeComparablePath(home, platform);

  if (platform === 'win32') {
    if (isWindowsDriveRoot(resolvedPath)) return true;
    const winDir = env.WINDIR || env.SystemRoot || 'C:\\Windows';
    const programFiles = env.ProgramFiles || 'C:\\Program Files';
    const programFilesX86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const programData = env.ProgramData || 'C:\\ProgramData';
    const systemDrive = env.SystemDrive || 'C:';
    const appData = env.APPDATA || `${home}\\AppData\\Roaming`;
    const localAppData = env.LOCALAPPDATA || `${home}\\AppData\\Local`;

    const forbiddenExact = new Set(
      [
        normHome,
        `${systemDrive}\\Users`,
        `${home}\\AppData`,
        appData,
        localAppData,
      ].map((p) => normalizeComparablePath(p, 'win32')),
    );
    if (forbiddenExact.has(normalized)) return true;

    const forbiddenPrefixes = [
      winDir,
      programFiles,
      programFilesX86,
      programData,
      `${home}\\.ssh`,
      `${home}\\.gnupg`,
      `${home}\\.aws`,
      `${home}\\.kube`,
      `${home}\\.config`,
      `${home}\\.docker`,
      `${home}\\.claude`,
      `${home}\\.codex`,
      `${home}\\.cursor`,
      `${home}\\.gemini`,
      `${home}\\.vscode`,
      `${home}\\.local`,
      `${home}\\.agents`,
      `${home}\\.orbstack`,
      `${home}\\.colima`,
      `${home}\\.rd`,
      `${home}\\.oh-my-zsh`,
      `${appData}\\Hi0`,
      `${localAppData}\\Hi0`,
      `${appData}\\Microsoft\\Protect`,
      `${appData}\\Microsoft\\Credentials`,
      `${localAppData}\\Microsoft\\Credentials`,
      `${localAppData}\\Microsoft\\Vault`,
      `${localAppData}\\Google\\Chrome\\User Data`,
      `${localAppData}\\Microsoft\\Edge\\User Data`,
    ];
    return forbiddenPrefixes.some((prefix) => isPathEqualOrInside(resolvedPath, prefix, 'win32'));
  }

  const forbiddenExact = new Set(
    [
      '/',
      '/System',
      '/Library',
      '/Applications',
      '/Users',
      '/usr',
      '/bin',
      '/sbin',
      '/etc',
      '/var',
      '/private',
      '/Volumes',
      normHome,
      posix.join(home, 'Library'),
    ].map((p) => normalizeComparablePath(p, platform)),
  );
  if (forbiddenExact.has(normalized)) return true;

  const forbiddenPrefixes = [
    '/System',
    '/etc',
    '/private/etc',
    '/private/var/db',
    '/private/var/root',
    '/private/var/vm',
    posix.join(home, 'Library'),
    posix.join(home, '.ssh'),
    posix.join(home, '.gnupg'),
    posix.join(home, '.aws'),
    posix.join(home, '.kube'),
    posix.join(home, '.config'),
    posix.join(home, '.docker'),
    posix.join(home, '.claude'),
    posix.join(home, '.codex'),
    posix.join(home, '.cursor'),
    posix.join(home, '.gemini'),
    posix.join(home, '.vscode'),
    posix.join(home, '.local'),
    posix.join(home, '.agents'),
    posix.join(home, '.orbstack'),
    posix.join(home, '.colima'),
    posix.join(home, '.rd'),
    posix.join(home, '.oh-my-zsh'),
    posix.join(home, '.npmrc'),
    posix.join(home, '.netrc'),
    posix.join(home, '.pypirc'),
    posix.join(home, '.git-credentials'),
  ];
  return forbiddenPrefixes.some((prefix) => isPathEqualOrInside(resolvedPath, prefix, platform));
}

function assertSafeSharedAncestors(
  rootReal: string,
  parentDir: string,
  createParents: boolean,
): void {
  if (!isPathEqualOrInside(parentDir, rootReal)) {
    throw Object.assign(new Error('Shared file parent escapes root directory'), { code: 'EACCES' });
  }
  const relParent = relative(rootReal, parentDir);
  if (relParent && relParent !== '.') {
    const parts = relParent.split(sep).filter(Boolean);
    let cur = rootReal;
    for (const part of parts) {
      if (part === '..' || part === '.') {
        throw Object.assign(new Error('Invalid relative segment in shared path'), { code: 'EACCES' });
      }
      cur = join(cur, part);
      let lst;
      try {
        lst = lstatSync(cur);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT' && createParents) {
          try {
            mkdirSync(cur, { mode: 0o755 });
          } catch (mkdirErr) {
            if ((mkdirErr as NodeJS.ErrnoException)?.code !== 'EEXIST') {
              throw mkdirErr;
            }
          }
          lst = lstatSync(cur);
          if (parts.length > 1 && !lst.isSymbolicLink() && lst.isDirectory()) {
            const realCur = realpathCanonical(cur);
            if (!isPathEqualOrInside(realCur, rootReal)) {
              throw Object.assign(new Error('Shared file parent resolves outside root directory'), {
                code: 'EACCES',
              });
            }
          }
        } else {
          throw err;
        }
      }
      if (lst.isSymbolicLink()) {
        throw Object.assign(new Error(`Symlink directory component rejected: ${cur}`), { code: 'ELOOP' });
      }
      if (!lst.isDirectory()) {
        throw Object.assign(new Error(`Ancestor is not a directory: ${cur}`), { code: 'ENOTDIR' });
      }
    }
  }
  const realParent = realpathCanonical(parentDir);
  if (!isPathEqualOrInside(realParent, rootReal)) {
    throw Object.assign(new Error('Shared file parent resolves outside root directory'), { code: 'EACCES' });
  }
}

function resolveSharedTargetPath(rootDir: string, targetPath: string): { rootReal: string; full: string } {
  const rootResolved = resolve(rootDir);
  const rootReal = realpathCanonical(rootResolved);
  const candidateAbs = resolve(rootResolved, targetPath);
  // Re-anchor absolute targetPath built from an uncanonicalized rootDir (e.g. Windows 8.3
  // RUNNER~1 short paths or macOS /var -> /private/var) onto rootReal before confinement checks.
  const full = isPathEqualOrInside(candidateAbs, rootResolved)
    ? resolve(rootReal, relative(rootResolved, candidateAbs))
    : resolve(rootReal, targetPath);
  return { rootReal, full };
}

/**
 * Safely and atomically write a regular file inside a guest-shared host directory:
 * verifies every ancestor via `lstatSync` + `realpathSync`, rejects target symlinks
 * (including dangling symlinks!), writes to an exclusive random temp sibling (`O_EXCL | O_NOFOLLOW`),
 * and atomically renames over the target.
 */
function safeWriteSharedFile(
  rootDir: string,
  targetPath: string,
  data: string | Uint8Array,
  options?: { mode?: number; createParents?: boolean },
): void {
  const { rootReal, full } = resolveSharedTargetPath(rootDir, targetPath);
  if (
    !isPathEqualOrInside(full, rootReal) ||
    normalizeComparablePath(full) === normalizeComparablePath(rootReal)
  ) {
    throw Object.assign(new Error('Target path escapes shared root directory'), { code: 'EACCES' });
  }
  const parentDir = dirname(full);
  assertSafeSharedAncestors(rootReal, parentDir, Boolean(options?.createParents));

  const checkTargetNotSymlinkOrDir = (): void => {
    try {
      const lst = lstatSync(full);
      if (lst.isSymbolicLink()) {
        throw Object.assign(new Error('Refusing to write through symbolic link in shared directory'), {
          code: 'ELOOP',
        });
      }
      if (lst.isDirectory()) {
        throw Object.assign(new Error('Refusing to overwrite directory in shared directory'), {
          code: 'EISDIR',
        });
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err;
      }
    }
  };

  checkTargetNotSymlinkOrDir();

  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const tmpPath = join(
    parentDir,
    `.${basename(full)}.hi0tmp.${process.pid}.${randomBytes(6).toString('hex')}`,
  );
  const createFlags =
    constants.O_WRONLY |
    constants.O_CREAT |
    constants.O_EXCL |
    (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(tmpPath, createFlags, options?.mode ?? 0o600);
  let closed = false;
  try {
    let offset = 0;
    while (offset < buf.length) {
      offset += writeSync(fd, buf, offset, buf.length - offset);
    }
    closeSync(fd);
    closed = true;
    assertSafeSharedAncestors(rootReal, parentDir, false);
    checkTargetNotSymlinkOrDir();
    renameSync(tmpPath, full);
  } catch (err) {
    if (!closed) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close failure
      }
    }
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Ignore temp cleanup failure
    }
    throw err;
  }
}

async function assertSafeSharedAncestorsAsync(
  rootReal: string,
  parentDir: string,
  createParents: boolean,
): Promise<void> {
  if (!isPathEqualOrInside(parentDir, rootReal)) {
    throw Object.assign(new Error('Shared file parent escapes root directory'), { code: 'EACCES' });
  }
  const relParent = relative(rootReal, parentDir);
  if (relParent && relParent !== '.') {
    const parts = relParent.split(sep).filter(Boolean);
    let cur = rootReal;
    for (const part of parts) {
      if (part === '..' || part === '.') {
        throw Object.assign(new Error('Invalid relative segment in shared path'), { code: 'EACCES' });
      }
      cur = join(cur, part);
      let lst: Stats;
      try {
        lst = await fsPromises.lstat(cur);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT' && createParents) {
          try {
            await fsPromises.mkdir(cur, { mode: 0o755 });
          } catch (mkdirErr) {
            if ((mkdirErr as NodeJS.ErrnoException)?.code !== 'EEXIST') {
              throw mkdirErr;
            }
          }
          lst = await fsPromises.lstat(cur);
          if (parts.length > 1 && !lst.isSymbolicLink() && lst.isDirectory()) {
            const realCur = await realpathCanonicalAsync(cur);
            if (!isPathEqualOrInside(realCur, rootReal)) {
              throw Object.assign(new Error('Shared file parent resolves outside root directory'), {
                code: 'EACCES',
              });
            }
          }
        } else {
          throw err;
        }
      }
      if (lst.isSymbolicLink()) {
        throw Object.assign(new Error(`Symlink directory component rejected: ${cur}`), { code: 'ELOOP' });
      }
      if (!lst.isDirectory()) {
        throw Object.assign(new Error(`Ancestor is not a directory: ${cur}`), { code: 'ENOTDIR' });
      }
    }
  }
  const realParent = await realpathCanonicalAsync(parentDir);
  if (!isPathEqualOrInside(realParent, rootReal)) {
    throw Object.assign(new Error('Shared file parent resolves outside root directory'), { code: 'EACCES' });
  }
}

async function resolveSharedTargetPathAsync(
  rootDir: string,
  targetPath: string,
): Promise<{ rootReal: string; full: string }> {
  const rootResolved = resolve(rootDir);
  const rootReal = await realpathCanonicalAsync(rootResolved);
  const candidateAbs = resolve(rootResolved, targetPath);
  const full = isPathEqualOrInside(candidateAbs, rootResolved)
    ? resolve(rootReal, relative(rootResolved, candidateAbs))
    : resolve(rootReal, targetPath);
  return { rootReal, full };
}

/**
 * Async counterpart of `safeWriteSharedFile`: verifies every ancestor via `lstat` + `realpath`,
 * rejects target symlinks (including dangling symlinks), writes to an exclusive random temp
 * sibling (`O_EXCL | O_NOFOLLOW`), and atomically renames over the target.
 */
async function safeWriteSharedFileAsync(
  rootDir: string,
  targetPath: string,
  data: string | Uint8Array,
  options?: { mode?: number; createParents?: boolean },
): Promise<void> {
  const { rootReal, full } = await resolveSharedTargetPathAsync(rootDir, targetPath);
  if (
    !isPathEqualOrInside(full, rootReal) ||
    normalizeComparablePath(full) === normalizeComparablePath(rootReal)
  ) {
    throw Object.assign(new Error('Target path escapes shared root directory'), { code: 'EACCES' });
  }
  const parentDir = dirname(full);
  await assertSafeSharedAncestorsAsync(rootReal, parentDir, Boolean(options?.createParents));

  const checkTargetNotSymlinkOrDirAsync = async (): Promise<void> => {
    try {
      const lst = await fsPromises.lstat(full);
      if (lst.isSymbolicLink()) {
        throw Object.assign(new Error('Refusing to write through symbolic link in shared directory'), {
          code: 'ELOOP',
        });
      }
      if (lst.isDirectory()) {
        throw Object.assign(new Error('Refusing to overwrite directory in shared directory'), {
          code: 'EISDIR',
        });
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err;
      }
    }
  };

  await checkTargetNotSymlinkOrDirAsync();

  const buf =
    typeof data === 'string'
      ? Buffer.from(data, 'utf8')
      : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const tmpPath = join(
    parentDir,
    `.${basename(full)}.hi0tmp.${process.pid}.${randomBytes(6).toString('hex')}`,
  );
  const createFlags =
    constants.O_WRONLY |
    constants.O_CREAT |
    constants.O_EXCL |
    (constants.O_NOFOLLOW ?? 0);
  const handle = await fsPromises.open(tmpPath, createFlags, options?.mode ?? 0o600);
  let closed = false;
  try {
    let offset = 0;
    while (offset < buf.length) {
      const { bytesWritten } = await handle.write(buf, offset, buf.length - offset);
      offset += bytesWritten;
    }
    await handle.close();
    closed = true;
    await assertSafeSharedAncestorsAsync(rootReal, parentDir, false);
    await checkTargetNotSymlinkOrDirAsync();
    await fsPromises.rename(tmpPath, full);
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
}

export const DEFAULT_MAX_SPACE_UPLOAD_BYTES = 50 * 1024 * 1024;

const WINDOWS_RESERVED_BASENAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;

/**
 * Sanitize an untrusted upload filename by stripping directory separators,
 * control characters, illegal path characters, and leading dots.
 */
export function sanitizeUploadFilename(rawName: string): string {
  const leaf = rawName
    .replace(/\\/g, '/')
    .split('/')
    .filter((segment) => segment.length > 0)
    .pop() ?? '';
  let cleaned = leaf
    .replace(/[\x00-\x1f\x7f]+/g, '')
    .replace(/[<>:"/\\|?*]+/g, '-')
    .replace(/^\.+/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '');

  if (!cleaned) {
    return 'upload';
  }
  if (WINDOWS_RESERVED_BASENAME_RE.test(cleaned)) {
    cleaned = `_${cleaned}`;
  }

  const dotIdx = cleaned.lastIndexOf('.');
  if (dotIdx > 0 && dotIdx < cleaned.length - 1) {
    const stem = cleaned
      .slice(0, dotIdx)
      .trim()
      .replace(/[. ]+$/, '')
      .slice(0, 120) || 'upload';
    const ext = cleaned
      .slice(dotIdx + 1)
      .replace(/[^a-zA-Z0-9_-]+/g, '')
      .slice(0, 24);
    return ext ? `${stem}.${ext}` : stem;
  }
  return cleaned.slice(0, 120) || 'upload';
}

export interface SpaceUploadStreamResult {
  name: string;
  relPath: string;
  path: string;
  size: number;
}

/**
 * Stream an uploaded file safely and atomically into `<spaceDir>/input/<filename>`.
 * Enforces ancestor confinement, symlink rejection (`lstatSync` + `O_NOFOLLOW`),
 * streaming byte-cap abort without unbounded buffering, and non-clobbering numeric
 * collision suffixes (`report-2.csv`, `report-3.csv`, ...).
 */
export async function safeStreamWriteSpaceUpload(options: {
  spaceDir: string;
  rawFilename: string;
  stream: Readable;
  maxBytes?: number;
  mode?: number;
}): Promise<SpaceUploadStreamResult> {
  const maxBytes =
    typeof options.maxBytes === 'number' && Number.isFinite(options.maxBytes) && options.maxBytes > 0
      ? Math.floor(options.maxBytes)
      : DEFAULT_MAX_SPACE_UPLOAD_BYTES;

  const { rootReal, full: inputDir } = resolveSharedTargetPath(options.spaceDir, 'input');
  if (
    !isPathEqualOrInside(inputDir, rootReal) ||
    normalizeComparablePath(inputDir) === normalizeComparablePath(rootReal)
  ) {
    throw Object.assign(new Error('Target path escapes shared root directory'), { code: 'EACCES' });
  }
  assertSafeSharedAncestors(rootReal, inputDir, true);

  const sanitized = sanitizeUploadFilename(options.rawFilename);
  const initialCandidate = join(inputDir, sanitized);
  try {
    const lst = lstatSync(initialCandidate);
    if (lst.isSymbolicLink()) {
      throw Object.assign(new Error('Refusing to write through symbolic link in shared directory'), {
        code: 'ELOOP',
      });
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err;
    }
  }

  const tmpPath = join(
    inputDir,
    `.${sanitized}.hi0tmp.${process.pid}.${randomBytes(6).toString('hex')}`,
  );
  const createFlags =
    constants.O_WRONLY |
    constants.O_CREAT |
    constants.O_EXCL |
    (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(tmpPath, createFlags, options.mode ?? 0o600);
  let closed = false;

  const closeFdSafe = (): void => {
    if (closed) return;
    closed = true;
    try {
      closeSync(fd);
    } catch {
      // Ignore close failure
    }
  };

  try {
    let totalBytes = 0;
    await new Promise<void>((resolveStream, rejectStream) => {
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        options.stream.off('data', onData);
        options.stream.off('end', onEnd);
        options.stream.off('error', onError);
        options.stream.off('close', onClose);
        if (err) rejectStream(err);
        else resolveStream();
      };

      const onData = (chunk: Buffer | Uint8Array | string) => {
        const buf = Buffer.isBuffer(chunk)
          ? chunk
          : typeof chunk === 'string'
            ? Buffer.from(chunk, 'utf8')
            : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        totalBytes += buf.byteLength;
        if (totalBytes > maxBytes) {
          options.stream.pause();
          finish(
            Object.assign(new Error(`Upload exceeds maximum allowed size of ${maxBytes} bytes`), {
              code: 'EFBIG',
              maxBytes,
            }),
          );
          return;
        }
        try {
          let offset = 0;
          while (offset < buf.byteLength) {
            offset += writeSync(fd, buf, offset, buf.byteLength - offset);
          }
        } catch (writeErr) {
          options.stream.pause();
          finish(writeErr instanceof Error ? writeErr : new Error(String(writeErr)));
        }
      };

      const onEnd = () => finish();
      const onError = (err: Error) => finish(err);
      const onClose = () => {
        if (!settled) {
          finish(Object.assign(new Error('Upload stream closed prematurely'), { code: 'ECONNRESET' }));
        }
      };

      if (options.stream.destroyed && !options.stream.readableEnded) {
        finish(Object.assign(new Error('Upload stream closed prematurely'), { code: 'ECONNRESET' }));
        return;
      }

      options.stream.on('data', onData);
      options.stream.on('end', onEnd);
      options.stream.on('error', onError);
      options.stream.on('close', onClose);
    });

    closeFdSafe();
    assertSafeSharedAncestors(rootReal, inputDir, false);

    const dotIdx = sanitized.lastIndexOf('.');
    const stem = dotIdx > 0 ? sanitized.slice(0, dotIdx) : sanitized;
    const ext = dotIdx > 0 ? sanitized.slice(dotIdx) : '';

    let finalName = sanitized;
    let finalPath = join(inputDir, finalName);
    for (let suffix = 2; suffix <= 10_000; suffix += 1) {
      let exists = false;
      try {
        const lst = lstatSync(finalPath);
        if (lst.isSymbolicLink()) {
          throw Object.assign(
            new Error('Refusing to write through symbolic link in shared directory'),
            { code: 'ELOOP' },
          );
        }
        exists = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          throw err;
        }
      }
      if (!exists) break;
      finalName = `${stem}-${suffix}${ext}`;
      finalPath = join(inputDir, finalName);
      if (suffix === 10_000) {
        throw Object.assign(new Error('Too many filename collisions in /workspace/input'), {
          code: 'EEXIST',
        });
      }
    }

    if (
      !isPathEqualOrInside(finalPath, inputDir) ||
      normalizeComparablePath(dirname(finalPath)) !== normalizeComparablePath(inputDir)
    ) {
      throw Object.assign(new Error('Upload target escapes /workspace/input'), { code: 'EACCES' });
    }

    renameSync(tmpPath, finalPath);

    return {
      name: finalName,
      relPath: `input/${finalName}`,
      path: `/workspace/input/${finalName}`,
      size: totalBytes,
    };
  } catch (err) {
    closeFdSafe();
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Ignore temp cleanup failure
    }
    throw err;
  }
}

/**
 * Open a regular file using `O_NOFOLLOW` + `lstatSync`/`fstatSync` inode identity verification
 * to prevent container-to-host symlink TOCTOU races on shared directories.
 * Caller is responsible for closing the returned `fd` (or handing it to a stream with `autoClose: true`).
 */
export function safeOpenRegularFileNoFollow(
  filePath: string,
  options?: { flags?: number },
): { fd: number; stats: Stats } {
  const lst = lstatSync(filePath, { bigint: true });
  if (lst.isSymbolicLink()) {
    throw Object.assign(new Error('Refusing to open symbolic link'), { code: 'ELOOP' });
  }
  if (!lst.isFile()) {
    throw Object.assign(new Error('Target path is not a regular file'), { code: 'EISDIR' });
  }
  const openFlags = (options?.flags ?? constants.O_RDONLY) | (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(filePath, openFlags);
  try {
    const fstBig = fstatSync(fd, { bigint: true });
    const sameIdentity =
      process.platform === 'win32'
        ? (lst.ino === 0n || fstBig.ino === 0n || fstBig.ino === lst.ino) && !lstatSync(filePath).isSymbolicLink()
        : fstBig.ino === lst.ino && fstBig.dev === lst.dev;
    if (!fstBig.isFile() || !sameIdentity) {
      throw Object.assign(new Error('File changed type or inode during open'), { code: 'EACCES' });
    }
    return { fd, stats: fstatSync(fd) };
  } catch (err) {
    try {
      closeSync(fd);
    } catch {
      // Ignore close error
    }
    throw err;
  }
}

/**
 * Safely read up to `maxBytes` (or full file) from a regular file using `O_NOFOLLOW` + `fstatSync`.
 */
export function safeReadFileNoFollow(
  filePath: string,
  options?: { maxBytes?: number; failIfLargerThan?: number },
): { data: Buffer; stats: Stats; truncated: boolean } {
  const { fd, stats } = safeOpenRegularFileNoFollow(filePath);
  try {
    if (options?.failIfLargerThan !== undefined && stats.size > options.failIfLargerThan) {
      throw Object.assign(
        new Error(`File exceeds size limit (${options.failIfLargerThan} bytes)`),
        { code: 'EFBIG', size: stats.size },
      );
    }
    const maxBytes = options?.maxBytes !== undefined ? Math.max(0, options.maxBytes) : stats.size;
    const toRead = Math.min(stats.size, maxBytes);
    const buf = Buffer.allocUnsafe(toRead);
    let offset = 0;
    while (offset < toRead) {
      const n = readSync(fd, buf, offset, toRead - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return {
      data: offset === toRead ? buf : buf.subarray(0, offset),
      stats,
      truncated: stats.size > maxBytes,
    };
  } finally {
    closeSync(fd);
  }
}

const DARWIN_SYSTEM_ROOT_SYMLINKS = new Set(['/var', '/tmp', '/etc']);
const LINUX_SYSTEM_ROOT_SYMLINKS = new Set(['/home', '/var/home', '/var/run', '/var/tmp', '/tmp']);

function isPlatformSystemRootSymlink(absPath: string): boolean {
  if (process.platform === 'darwin') {
    return DARWIN_SYSTEM_ROOT_SYMLINKS.has(normalizeComparablePath(absPath, 'darwin'));
  }
  if (process.platform === 'linux') {
    return LINUX_SYSTEM_ROOT_SYMLINKS.has(normalizeComparablePath(absPath, 'linux'));
  }
  return false;
}

function assertNoSymlinkAncestors(absDir: string): void {
  let cur = resolve(absDir);
  for (let i = 0; i < 64; i += 1) {
    const lst = lstatSync(cur);
    if (lst.isSymbolicLink() && !isPlatformSystemRootSymlink(cur)) {
      throw Object.assign(new Error(`Symlink directory component rejected: ${cur}`), { code: 'ELOOP' });
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

/**
 * Safely write or append to a regular file using `O_NOFOLLOW` + `lstatSync`/`fstatSync`,
 * rejecting existing or dangling symlinks and directories. When `boundaryRoot` is provided,
 * enforces full ancestor confinement under `boundaryRoot` (using `safeWriteSharedFile` for
 * non-append writes and `assertSafeSharedAncestors` + inode identity verification for appends).
 */
export function safeWriteFileNoFollow(
  filePath: string,
  data: Buffer | string,
  options?: { append?: boolean; mode?: number; boundaryRoot?: string },
): void {
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  if (options?.boundaryRoot !== undefined) {
    if (!options.append) {
      safeWriteSharedFile(options.boundaryRoot, filePath, buf, {
        mode: options.mode ?? 0o644,
        createParents: false,
      });
      return;
    }
    const { rootReal, full } = resolveSharedTargetPath(options.boundaryRoot, filePath);
    if (
      !isPathEqualOrInside(full, rootReal) ||
      normalizeComparablePath(full) === normalizeComparablePath(rootReal)
    ) {
      throw Object.assign(new Error('Target path escapes shared root directory'), { code: 'EACCES' });
    }
    const parentDir = dirname(full);
    assertSafeSharedAncestors(rootReal, parentDir, false);
    try {
      const lst = lstatSync(full);
      if (lst.isSymbolicLink()) {
        throw Object.assign(new Error('Refusing to write through symbolic link'), { code: 'ELOOP' });
      }
      if (lst.isDirectory()) {
        throw Object.assign(new Error('Refusing to overwrite directory'), { code: 'EISDIR' });
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err;
      }
    }
    const flags =
      constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_APPEND |
      (constants.O_NOFOLLOW ?? 0);
    const fd = openSync(full, flags, options.mode ?? 0o644);
    try {
      const fst = fstatSync(fd, { bigint: true });
      if (!fst.isFile()) {
        throw Object.assign(new Error('Write target is not a regular file'), { code: 'EACCES' });
      }
      assertSafeSharedAncestors(rootReal, parentDir, false);
      const postLst = lstatSync(full, { bigint: true });
      const sameIdentity =
        process.platform === 'win32'
          ? (postLst.ino === 0n || fst.ino === 0n || fst.ino === postLst.ino) && !postLst.isSymbolicLink()
          : fst.ino === postLst.ino && fst.dev === postLst.dev && !postLst.isSymbolicLink();
      if (!sameIdentity) {
        throw Object.assign(new Error('Write target changed identity during open'), { code: 'EACCES' });
      }
      let offset = 0;
      while (offset < buf.length) {
        offset += writeSync(fd, buf, offset, buf.length - offset);
      }
    } finally {
      closeSync(fd);
    }
    return;
  }

  assertNoSymlinkAncestors(dirname(resolve(filePath)));
  try {
    const lst = lstatSync(filePath);
    if (lst.isSymbolicLink()) {
      throw Object.assign(new Error('Refusing to write through symbolic link'), { code: 'ELOOP' });
    }
    if (lst.isDirectory()) {
      throw Object.assign(new Error('Refusing to overwrite directory'), { code: 'EISDIR' });
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err;
    }
  }
  const flags =
    constants.O_WRONLY |
    constants.O_CREAT |
    (options?.append ? constants.O_APPEND : constants.O_TRUNC) |
    (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(filePath, flags, options?.mode ?? 0o644);
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile()) {
      throw Object.assign(new Error('Write target is not a regular file'), { code: 'EACCES' });
    }
    let offset = 0;
    while (offset < buf.length) {
      offset += writeSync(fd, buf, offset, buf.length - offset);
    }
  } finally {
    closeSync(fd);
  }
}

/**
 * Safely create directory components starting from an existing confined ancestor without
 * traversing any symlinked directory component.
 */
export function safeMkdirNoFollow(dirPath: string, boundaryRoot?: string): void {
  const absDir = resolve(dirPath);
  if (boundaryRoot !== undefined) {
    const { rootReal, full } = resolveSharedTargetPath(boundaryRoot, absDir);
    assertSafeSharedAncestors(rootReal, full, true);
    return;
  }
  // Walk up to nearest existing directory, unconditionally rejecting any symlink ancestor
  const missing: string[] = [];
  let cur = absDir;
  for (let i = 0; i < 64; i += 1) {
    try {
      const lst = lstatSync(cur);
      if (lst.isSymbolicLink()) {
        if (!isPlatformSystemRootSymlink(cur)) {
          throw Object.assign(new Error(`Symlink directory component rejected: ${cur}`), { code: 'ELOOP' });
        }
        cur = realpathCanonical(cur);
        break;
      }
      if (!lst.isDirectory()) {
        throw Object.assign(new Error(`Ancestor is not a directory: ${cur}`), { code: 'ENOTDIR' });
      }
      assertNoSymlinkAncestors(cur);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err;
      }
      const parent = dirname(cur);
      if (parent === cur) break;
      missing.unshift(basename(cur));
      cur = parent;
    }
  }
  for (const part of missing) {
    cur = join(cur, part);
    try {
      mkdirSync(cur, { mode: 0o755 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err;
    }
    const lst = lstatSync(cur);
    if (lst.isSymbolicLink()) {
      throw Object.assign(new Error(`Symlink directory component rejected: ${cur}`), { code: 'ELOOP' });
    }
    if (!lst.isDirectory()) {
      throw Object.assign(new Error(`Path component is not a directory: ${cur}`), { code: 'ENOTDIR' });
    }
  }
}

function lstatOrNull(targetPath: string): Stats | null {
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
  const noFollowFlag = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
  const exclFlag = options?.exclusiveIfMissingOnly ? constants.O_EXCL : constants.O_TRUNC;
  const fd = openSync(
    filePath,
    constants.O_WRONLY | constants.O_CREAT | exclFlag | noFollowFlag,
    0o644,
  );
  return { fd, filePath };
}

/**
 * Safely write a file at `rootDir/<relSegments>` without following any symlink ancestor or leaf.
 */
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

/**
 * Safely unlink a regular file at `rootDir/<relSegments>` without following any symlink
 * ancestor or leaf, and without creating missing directories. Returns `true` if a file was
 * removed, or `false` if any path component did not exist.
 */
export function unlinkWorkspaceSubpathNoSymlink(
  rootDir: string,
  relSegments: readonly string[],
): boolean {
  if (relSegments.length === 0) {
    throw new Error('relSegments must not be empty');
  }
  const root = resolve(rootDir);
  const rootStat = lstatOrNull(root);
  if (!rootStat) {
    return false;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`ELOOP: Workspace root is a symlink or non-directory: ${root}`);
  }

  let cur = root;
  for (const seg of relSegments.slice(0, -1)) {
    if (!seg || seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\')) {
      throw new Error(`Invalid workspace subpath segment: ${seg}`);
    }
    cur = join(cur, seg);
    const st = lstatOrNull(cur);
    if (!st) {
      return false;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`ELOOP: Refusing symlink or non-directory in workspace subpath: ${cur}`);
    }
  }

  const leaf = relSegments[relSegments.length - 1];
  if (!leaf || leaf === '.' || leaf === '..' || leaf.includes('/') || leaf.includes('\\')) {
    throw new Error(`Invalid workspace filename: ${leaf}`);
  }
  const filePath = join(cur, leaf);
  const leafStat = lstatOrNull(filePath);
  if (!leafStat) {
    return false;
  }
  if (leafStat.isSymbolicLink() || leafStat.isDirectory()) {
    throw new Error(`ELOOP: Refusing to unlink symlink or directory: ${filePath}`);
  }
  try {
    unlinkSync(filePath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return false;
    }
    throw err;
  }
}

function writeStagedFileSync(filePath: string, data: Buffer, mode: number): void {
  const flags =
    constants.O_WRONLY |
    constants.O_CREAT |
    constants.O_EXCL |
    (constants.O_NOFOLLOW ?? 0);
  const effectiveMode = process.platform === 'win32' ? 0o666 : (mode & 0o777) || 0o644;
  const fd = openSync(filePath, flags, effectiveMode);
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile()) {
      throw Object.assign(new Error('Staged copy target is not a regular file'), { code: 'EACCES' });
    }
    let offset = 0;
    while (offset < data.length) {
      offset += writeSync(fd, data, offset, data.length - offset);
    }
  } finally {
    closeSync(fd);
  }
}

function mergeClaimedDirIntoStageSync(
  claimDir: string,
  stageDir: string,
  depth: number,
  maxDepth: number,
): void {
  if (depth > maxDepth) {
    throw Object.assign(new Error('Directory copy exceeded maximum nesting depth'), { code: 'ELOOP' });
  }
  const entries = readdirSync(claimDir, { withFileTypes: true });
  for (const entry of entries) {
    const fromPath = join(claimDir, entry.name);
    const toPath = join(stageDir, entry.name);
    const existingStage = lstatOrNull(toPath);
    if (!existingStage) {
      renameSync(fromPath, toPath);
      continue;
    }
    const fromStat = lstatSync(fromPath);
    if (
      !fromStat.isSymbolicLink() &&
      fromStat.isDirectory() &&
      existingStage.isDirectory() &&
      !existingStage.isSymbolicLink()
    ) {
      mergeClaimedDirIntoStageSync(fromPath, toPath, depth + 1, maxDepth);
    }
  }
}

/**
 * Safely copy a file or directory tree without following symlinks (`O_NOFOLLOW` + `fstatSync`).
 * Directory copies stage into a private random sibling directory and publish via kernel-atomic
 * `rename` so a concurrent symlink swap on `destPath` can never redirect child creations outside
 * the confined root.
 */
export function safeCopyNoFollow(
  srcPath: string,
  destPath: string,
  options?: { destBoundaryRoot?: string; maxDepth?: number },
): void {
  const maxDepth = options?.maxDepth ?? 32;
  const rootLst = lstatSync(srcPath);
  if (rootLst.isSymbolicLink()) {
    throw Object.assign(new Error(`Refusing to copy symbolic link: ${srcPath}`), { code: 'ELOOP' });
  }
  if (rootLst.isFile()) {
    safeMkdirNoFollow(dirname(destPath), options?.destBoundaryRoot);
    const { data } = safeReadFileNoFollow(srcPath);
    safeWriteFileNoFollow(destPath, data, {
      mode: rootLst.mode & 0o777,
      ...(options?.destBoundaryRoot !== undefined ? { boundaryRoot: options.destBoundaryRoot } : {}),
    });
    return;
  }
  if (!rootLst.isDirectory()) {
    throw Object.assign(new Error(`Unsupported file type for copy: ${srcPath}`), { code: 'EACCES' });
  }

  let rootReal: string | undefined;
  let destFull: string;
  if (options?.destBoundaryRoot !== undefined) {
    const resolved = resolveSharedTargetPath(options.destBoundaryRoot, destPath);
    rootReal = resolved.rootReal;
    destFull = resolved.full;
    if (!isPathEqualOrInside(destFull, rootReal)) {
      throw Object.assign(new Error('Target path escapes shared root directory'), { code: 'EACCES' });
    }
  } else {
    destFull = resolve(destPath);
  }

  if (
    rootReal !== undefined &&
    normalizeComparablePath(destFull) === normalizeComparablePath(rootReal)
  ) {
    const entries = readdirSync(srcPath, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        throw Object.assign(
          new Error(`Refusing to copy symbolic link inside directory: ${entry.name}`),
          { code: 'ELOOP' },
        );
      }
      if (maxDepth < 1) {
        throw Object.assign(new Error('Directory copy exceeded maximum nesting depth'), {
          code: 'ELOOP',
        });
      }
      safeCopyNoFollow(join(srcPath, entry.name), join(destFull, entry.name), {
        destBoundaryRoot: rootReal,
        maxDepth: maxDepth - 1,
      });
    }
    return;
  }

  const destParent = dirname(destFull);
  safeMkdirNoFollow(destParent, rootReal);
  const destParentCanonical = realpathCanonical(destParent);
  if (rootReal !== undefined && !isPathEqualOrInside(destParentCanonical, rootReal)) {
    throw Object.assign(new Error('Target parent resolves outside shared root directory'), {
      code: 'EACCES',
    });
  }
  destFull = join(destParentCanonical, basename(destFull));

  const srcReal = realpathCanonical(srcPath);
  if (isPathEqualOrInside(destFull, srcReal)) {
    throw Object.assign(new Error('Refusing to copy directory into itself'), { code: 'EINVAL' });
  }

  const checkDestNotSymlinkOrNonDir = (): Stats | null => {
    const existing = lstatOrNull(destFull);
    if (!existing) return null;
    if (existing.isSymbolicLink()) {
      throw Object.assign(new Error(`Symlink directory component rejected: ${destFull}`), {
        code: 'ELOOP',
      });
    }
    if (!existing.isDirectory()) {
      throw Object.assign(new Error(`Path component is not a directory: ${destFull}`), {
        code: 'ENOTDIR',
      });
    }
    return existing;
  };

  checkDestNotSymlinkOrNonDir();

  const stageDir = join(
    destParentCanonical,
    `.hi0copy.${process.pid}.${randomBytes(8).toString('hex')}`,
  );
  mkdirSync(stageDir, { mode: 0o755 });
  let stageMoved = false;
  let claimDir: string | null = null;
  let claimMovedBack = false;

  const copyIntoStageRec = (src: string, stageDst: string, depth: number): void => {
    const entries = readdirSync(src, { withFileTypes: true });
    for (const entry of entries) {
      if (depth + 1 > maxDepth) {
        throw Object.assign(new Error('Directory copy exceeded maximum nesting depth'), {
          code: 'ELOOP',
        });
      }
      if (entry.isSymbolicLink()) {
        throw Object.assign(
          new Error(`Refusing to copy symbolic link inside directory: ${entry.name}`),
          { code: 'ELOOP' },
        );
      }
      const childSrc = join(src, entry.name);
      const childDst = join(stageDst, entry.name);
      const childLst = lstatSync(childSrc);
      if (childLst.isSymbolicLink()) {
        throw Object.assign(new Error(`Refusing to copy symbolic link: ${childSrc}`), {
          code: 'ELOOP',
        });
      }
      if (childLst.isFile()) {
        const { data } = safeReadFileNoFollow(childSrc);
        writeStagedFileSync(childDst, data, childLst.mode & 0o777);
      } else if (childLst.isDirectory()) {
        mkdirSync(childDst, { mode: 0o755 });
        copyIntoStageRec(childSrc, childDst, depth + 1);
      } else {
        throw Object.assign(new Error(`Unsupported file type for copy: ${childSrc}`), {
          code: 'EACCES',
        });
      }
    }
  };

  try {
    const stageStat = lstatSync(stageDir);
    if (stageStat.isSymbolicLink() || !stageStat.isDirectory()) {
      throw Object.assign(new Error(`Staging directory compromised: ${stageDir}`), {
        code: 'ELOOP',
      });
    }
    if (rootReal !== undefined && !isPathEqualOrInside(realpathCanonical(stageDir), rootReal)) {
      throw Object.assign(new Error('Staging directory resolves outside shared root directory'), {
        code: 'EACCES',
      });
    }

    copyIntoStageRec(srcPath, stageDir, 0);

    if (rootReal !== undefined) {
      assertSafeSharedAncestors(rootReal, destParentCanonical, false);
    } else {
      assertNoSymlinkAncestors(destParentCanonical);
    }
    checkDestNotSymlinkOrNonDir();

    try {
      renameSync(stageDir, destFull);
      stageMoved = true;
    } catch (renameErr) {
      const postDst = checkDestNotSymlinkOrNonDir();
      const code = (renameErr as NodeJS.ErrnoException)?.code;
      const canMergeExistingDir =
        postDst !== null &&
        postDst.isDirectory() &&
        (code === 'ENOTEMPTY' ||
          code === 'EEXIST' ||
          code === 'ENOTDIR' ||
          code === 'EPERM' ||
          code === 'EACCES');
      if (!canMergeExistingDir) {
        throw renameErr;
      }
      claimDir = join(
        destParentCanonical,
        `.hi0copy-prev.${process.pid}.${randomBytes(8).toString('hex')}`,
      );
      renameSync(destFull, claimDir);
      const claimStat = lstatSync(claimDir);
      if (claimStat.isSymbolicLink()) {
        try {
          if (!lstatOrNull(destFull)) {
            renameSync(claimDir, destFull);
            claimMovedBack = true;
          }
        } catch {
          // Ignore restore failure during symlink race
        }
        throw Object.assign(new Error(`Symlink directory component rejected: ${destFull}`), {
          code: 'ELOOP',
        });
      }
      if (!claimStat.isDirectory()) {
        try {
          if (!lstatOrNull(destFull)) {
            renameSync(claimDir, destFull);
            claimMovedBack = true;
          }
        } catch {
          // Ignore restore failure
        }
        throw Object.assign(new Error(`Path component is not a directory: ${destFull}`), {
          code: 'ENOTDIR',
        });
      }
      mergeClaimedDirIntoStageSync(claimDir, stageDir, 1, maxDepth);
      if (rootReal !== undefined) {
        assertSafeSharedAncestors(rootReal, destParentCanonical, false);
      } else {
        assertNoSymlinkAncestors(destParentCanonical);
      }
      checkDestNotSymlinkOrNonDir();
      try {
        renameSync(stageDir, destFull);
        stageMoved = true;
      } catch (finalRenameErr) {
        checkDestNotSymlinkOrNonDir();
        throw finalRenameErr;
      }
    }
  } finally {
    if (!stageMoved) {
      try {
        const st = lstatOrNull(stageDir);
        if (st && !st.isSymbolicLink()) {
          rmSync(stageDir, { recursive: true, force: true });
        }
      } catch {
        // Ignore temp cleanup failure
      }
    }
    if (claimDir && !claimMovedBack) {
      try {
        const st = lstatOrNull(claimDir);
        if (st) {
          if (st.isSymbolicLink()) {
            unlinkSync(claimDir);
          } else {
            rmSync(claimDir, { recursive: true, force: true });
          }
        }
      } catch {
        // Ignore temp cleanup failure
      }
    }
  }
}

/**
 * Async counterpart of `safeOpenRegularFileNoFollow`: opens a regular file using
 * `O_NOFOLLOW` + `lstat`/`fstat` inode identity verification to prevent symlink TOCTOU races.
 * Caller is responsible for closing the returned `handle`.
 */
export async function safeOpenRegularFileNoFollowAsync(
  filePath: string,
  options?: { flags?: number },
): Promise<{ handle: FileHandle; stats: Stats }> {
  const lst = await fsPromises.lstat(filePath, { bigint: true });
  if (lst.isSymbolicLink()) {
    throw Object.assign(new Error('Refusing to open symbolic link'), { code: 'ELOOP' });
  }
  if (!lst.isFile()) {
    throw Object.assign(new Error('Target path is not a regular file'), { code: 'EISDIR' });
  }
  const openFlags = (options?.flags ?? constants.O_RDONLY) | (constants.O_NOFOLLOW ?? 0);
  const handle = await fsPromises.open(filePath, openFlags);
  try {
    const fstBig = await handle.stat({ bigint: true });
    const sameIdentity =
      process.platform === 'win32'
        ? (lst.ino === 0n || fstBig.ino === 0n || fstBig.ino === lst.ino) &&
          !(await fsPromises.lstat(filePath)).isSymbolicLink()
        : fstBig.ino === lst.ino && fstBig.dev === lst.dev;
    if (!fstBig.isFile() || !sameIdentity) {
      throw Object.assign(new Error('File changed type or inode during open'), { code: 'EACCES' });
    }
    return { handle, stats: await handle.stat() };
  } catch (err) {
    try {
      await handle.close();
    } catch {
      // Ignore close error
    }
    throw err;
  }
}

/**
 * Async counterpart of `safeReadFileNoFollow`: safely read up to `maxBytes` (or full file)
 * from a regular file using `O_NOFOLLOW` + `fstat`.
 */
export async function safeReadFileNoFollowAsync(
  filePath: string,
  options?: { maxBytes?: number; failIfLargerThan?: number },
): Promise<{ data: Buffer; stats: Stats; truncated: boolean }> {
  const { handle, stats } = await safeOpenRegularFileNoFollowAsync(filePath);
  try {
    if (options?.failIfLargerThan !== undefined && stats.size > options.failIfLargerThan) {
      throw Object.assign(
        new Error(`File exceeds size limit (${options.failIfLargerThan} bytes)`),
        { code: 'EFBIG', size: stats.size },
      );
    }
    const maxBytes = options?.maxBytes !== undefined ? Math.max(0, options.maxBytes) : stats.size;
    const toRead = Math.min(stats.size, maxBytes);
    const buf = Buffer.allocUnsafe(toRead);
    let offset = 0;
    while (offset < toRead) {
      const { bytesRead } = await handle.read(buf, offset, toRead - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    return {
      data: offset === toRead ? buf : buf.subarray(0, offset),
      stats,
      truncated: stats.size > maxBytes,
    };
  } finally {
    await handle.close();
  }
}

async function assertNoSymlinkAncestorsAsync(absDir: string): Promise<void> {
  let cur = resolve(absDir);
  for (let i = 0; i < 64; i += 1) {
    const lst = await fsPromises.lstat(cur);
    if (lst.isSymbolicLink() && !isPlatformSystemRootSymlink(cur)) {
      throw Object.assign(new Error(`Symlink directory component rejected: ${cur}`), { code: 'ELOOP' });
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

/**
 * Async counterpart of `safeWriteFileNoFollow`: safely write or append to a regular file
 * using `O_NOFOLLOW` + `lstat`/`fstat`, preserving full ancestor confinement under `boundaryRoot`.
 */
export async function safeWriteFileNoFollowAsync(
  filePath: string,
  data: Buffer | string,
  options?: { append?: boolean; mode?: number; boundaryRoot?: string },
): Promise<void> {
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  if (options?.boundaryRoot !== undefined) {
    if (!options.append) {
      await safeWriteSharedFileAsync(options.boundaryRoot, filePath, buf, {
        mode: options.mode ?? 0o644,
        createParents: false,
      });
      return;
    }
    const { rootReal, full } = await resolveSharedTargetPathAsync(options.boundaryRoot, filePath);
    if (
      !isPathEqualOrInside(full, rootReal) ||
      normalizeComparablePath(full) === normalizeComparablePath(rootReal)
    ) {
      throw Object.assign(new Error('Target path escapes shared root directory'), { code: 'EACCES' });
    }
    const parentDir = dirname(full);
    await assertSafeSharedAncestorsAsync(rootReal, parentDir, false);
    try {
      const lst = await fsPromises.lstat(full);
      if (lst.isSymbolicLink()) {
        throw Object.assign(new Error('Refusing to write through symbolic link'), { code: 'ELOOP' });
      }
      if (lst.isDirectory()) {
        throw Object.assign(new Error('Refusing to overwrite directory'), { code: 'EISDIR' });
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err;
      }
    }
    const flags =
      constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_APPEND |
      (constants.O_NOFOLLOW ?? 0);
    const handle = await fsPromises.open(full, flags, options.mode ?? 0o644);
    try {
      const fst = await handle.stat({ bigint: true });
      if (!fst.isFile()) {
        throw Object.assign(new Error('Write target is not a regular file'), { code: 'EACCES' });
      }
      await assertSafeSharedAncestorsAsync(rootReal, parentDir, false);
      const postLst = await fsPromises.lstat(full, { bigint: true });
      const sameIdentity =
        process.platform === 'win32'
          ? (postLst.ino === 0n || fst.ino === 0n || fst.ino === postLst.ino) &&
            !postLst.isSymbolicLink()
          : fst.ino === postLst.ino && fst.dev === postLst.dev && !postLst.isSymbolicLink();
      if (!sameIdentity) {
        throw Object.assign(new Error('Write target changed identity during open'), { code: 'EACCES' });
      }
      let offset = 0;
      while (offset < buf.length) {
        const { bytesWritten } = await handle.write(buf, offset, buf.length - offset);
        offset += bytesWritten;
      }
    } finally {
      await handle.close();
    }
    return;
  }

  await assertNoSymlinkAncestorsAsync(dirname(resolve(filePath)));
  try {
    const lst = await fsPromises.lstat(filePath);
    if (lst.isSymbolicLink()) {
      throw Object.assign(new Error('Refusing to write through symbolic link'), { code: 'ELOOP' });
    }
    if (lst.isDirectory()) {
      throw Object.assign(new Error('Refusing to overwrite directory'), { code: 'EISDIR' });
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err;
    }
  }
  const flags =
    constants.O_WRONLY |
    constants.O_CREAT |
    (options?.append ? constants.O_APPEND : constants.O_TRUNC) |
    (constants.O_NOFOLLOW ?? 0);
  const handle = await fsPromises.open(filePath, flags, options?.mode ?? 0o644);
  try {
    const fst = await handle.stat();
    if (!fst.isFile()) {
      throw Object.assign(new Error('Write target is not a regular file'), { code: 'EACCES' });
    }
    let offset = 0;
    while (offset < buf.length) {
      const { bytesWritten } = await handle.write(buf, offset, buf.length - offset);
      offset += bytesWritten;
    }
  } finally {
    await handle.close();
  }
}

/**
 * Async counterpart of `safeMkdirNoFollow`: safely create directory components starting from
 * an existing confined ancestor without traversing any symlinked directory component.
 */
export async function safeMkdirNoFollowAsync(dirPath: string, boundaryRoot?: string): Promise<void> {
  const absDir = resolve(dirPath);
  if (boundaryRoot !== undefined) {
    const { rootReal, full } = await resolveSharedTargetPathAsync(boundaryRoot, absDir);
    await assertSafeSharedAncestorsAsync(rootReal, full, true);
    return;
  }
  const missing: string[] = [];
  let cur = absDir;
  for (let i = 0; i < 64; i += 1) {
    try {
      const lst = await fsPromises.lstat(cur);
      if (lst.isSymbolicLink()) {
        if (!isPlatformSystemRootSymlink(cur)) {
          throw Object.assign(new Error(`Symlink directory component rejected: ${cur}`), {
            code: 'ELOOP',
          });
        }
        cur = await realpathCanonicalAsync(cur);
        break;
      }
      if (!lst.isDirectory()) {
        throw Object.assign(new Error(`Ancestor is not a directory: ${cur}`), { code: 'ENOTDIR' });
      }
      await assertNoSymlinkAncestorsAsync(cur);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err;
      }
      const parent = dirname(cur);
      if (parent === cur) break;
      missing.unshift(basename(cur));
      cur = parent;
    }
  }
  for (const part of missing) {
    cur = join(cur, part);
    try {
      await fsPromises.mkdir(cur, { mode: 0o755 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err;
    }
    const lst = await fsPromises.lstat(cur);
    if (lst.isSymbolicLink()) {
      throw Object.assign(new Error(`Symlink directory component rejected: ${cur}`), {
        code: 'ELOOP',
      });
    }
    if (!lst.isDirectory()) {
      throw Object.assign(new Error(`Path component is not a directory: ${cur}`), {
        code: 'ENOTDIR',
      });
    }
  }
}

async function lstatOrNullAsync(targetPath: string): Promise<Stats | null> {
  try {
    return await fsPromises.lstat(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Async counterpart of `ensureSubdirNoSymlink`: create/verify intermediate directory segments
 * under `rootDir` while refusing any symlink component.
 */
export async function ensureSubdirNoSymlinkAsync(
  rootDir: string,
  relDirSegments: readonly string[],
): Promise<string> {
  const root = resolve(rootDir);
  const rootStat = await lstatOrNullAsync(root);
  if (rootStat) {
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new Error(`ELOOP: Workspace root is a symlink or non-directory: ${root}`);
    }
  } else {
    await fsPromises.mkdir(root, { recursive: true });
    const createdRoot = await lstatOrNullAsync(root);
    if (!createdRoot || createdRoot.isSymbolicLink() || !createdRoot.isDirectory()) {
      throw new Error(`ELOOP: Workspace root is a symlink or non-directory: ${root}`);
    }
  }

  let cur = root;
  for (const seg of relDirSegments) {
    if (!seg || seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\')) {
      throw new Error(`Invalid workspace subpath segment: ${seg}`);
    }
    cur = join(cur, seg);
    const st = await lstatOrNullAsync(cur);
    if (st) {
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(`ELOOP: Refusing symlink or non-directory in workspace subpath: ${cur}`);
      }
    } else {
      try {
        await fsPromises.mkdir(cur, { mode: 0o755 });
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err;
      }
      const created = await lstatOrNullAsync(cur);
      if (!created || created.isSymbolicLink() || !created.isDirectory()) {
        throw new Error(`ELOOP: Workspace directory check failed after mkdir: ${cur}`);
      }
    }
  }
  return cur;
}

/**
 * Async counterpart of `openWorkspaceSubpathForWriteNoSymlink`: open a file inside `rootDir`
 * (`relSegments`) for truncated write while verifying every ancestor directory and the target
 * file itself are NOT symbolic links (`lstat` + `O_NOFOLLOW`).
 */
export async function openWorkspaceSubpathForWriteNoSymlinkAsync(
  rootDir: string,
  relSegments: readonly string[],
  options?: { exclusiveIfMissingOnly?: boolean },
): Promise<{ handle: FileHandle | null; filePath: string; alreadyExisted?: boolean }> {
  if (relSegments.length === 0) {
    throw new Error('relSegments must not be empty');
  }
  const parentDir = await ensureSubdirNoSymlinkAsync(rootDir, relSegments.slice(0, -1));
  const leaf = relSegments[relSegments.length - 1];
  if (!leaf || leaf === '.' || leaf === '..' || leaf.includes('/') || leaf.includes('\\')) {
    throw new Error(`Invalid workspace filename: ${leaf}`);
  }
  const filePath = join(parentDir, leaf);
  const st = await lstatOrNullAsync(filePath);
  if (st) {
    if (st.isSymbolicLink() || st.isDirectory()) {
      throw new Error(`ELOOP: Refusing to write through symlink or directory: ${filePath}`);
    }
    if (options?.exclusiveIfMissingOnly) {
      return { handle: null, filePath, alreadyExisted: true };
    }
  }
  const noFollowFlag = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
  const exclFlag = options?.exclusiveIfMissingOnly ? constants.O_EXCL : constants.O_TRUNC;
  const handle = await fsPromises.open(
    filePath,
    constants.O_WRONLY | constants.O_CREAT | exclFlag | noFollowFlag,
    0o644,
  );
  try {
    const fst = await handle.stat();
    if (!fst.isFile()) {
      throw new Error(`ELOOP: Opened workspace target is not a regular file: ${filePath}`);
    }
    return { handle, filePath };
  } catch (err) {
    try {
      await handle.close();
    } catch {
      // Ignore close error
    }
    throw err;
  }
}

/**
 * Async counterpart of `writeWorkspaceSubpathNoSymlink`: safely write a file at
 * `rootDir/<relSegments>` without following any symlink ancestor or leaf.
 */
export async function writeWorkspaceSubpathNoSymlinkAsync(
  rootDir: string,
  relSegments: readonly string[],
  content: string | Buffer,
  options?: { ifMissingOnly?: boolean },
): Promise<string> {
  const opened = await openWorkspaceSubpathForWriteNoSymlinkAsync(rootDir, relSegments, {
    exclusiveIfMissingOnly: options?.ifMissingOnly,
  });
  if (opened.alreadyExisted || !opened.handle) {
    return opened.filePath;
  }
  try {
    const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
    let written = 0;
    while (written < buf.length) {
      const { bytesWritten } = await opened.handle.write(buf, written, buf.length - written);
      written += bytesWritten;
    }
    return opened.filePath;
  } finally {
    await opened.handle.close();
  }
}

/**
 * Async counterpart of `unlinkWorkspaceSubpathNoSymlink`: safely unlink a regular file at
 * `rootDir/<relSegments>` without following any symlink ancestor or leaf.
 */
export async function unlinkWorkspaceSubpathNoSymlinkAsync(
  rootDir: string,
  relSegments: readonly string[],
): Promise<boolean> {
  if (relSegments.length === 0) {
    throw new Error('relSegments must not be empty');
  }
  const root = resolve(rootDir);
  const rootStat = await lstatOrNullAsync(root);
  if (!rootStat) {
    return false;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`ELOOP: Workspace root is a symlink or non-directory: ${root}`);
  }

  let cur = root;
  for (const seg of relSegments.slice(0, -1)) {
    if (!seg || seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\')) {
      throw new Error(`Invalid workspace subpath segment: ${seg}`);
    }
    cur = join(cur, seg);
    const st = await lstatOrNullAsync(cur);
    if (!st) {
      return false;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`ELOOP: Refusing symlink or non-directory in workspace subpath: ${cur}`);
    }
  }

  const leaf = relSegments[relSegments.length - 1];
  if (!leaf || leaf === '.' || leaf === '..' || leaf.includes('/') || leaf.includes('\\')) {
    throw new Error(`Invalid workspace filename: ${leaf}`);
  }
  const filePath = join(cur, leaf);
  const leafStat = await lstatOrNullAsync(filePath);
  if (!leafStat) {
    return false;
  }
  if (leafStat.isSymbolicLink() || leafStat.isDirectory()) {
    throw new Error(`ELOOP: Refusing to unlink symlink or directory: ${filePath}`);
  }
  try {
    await fsPromises.unlink(filePath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return false;
    }
    throw err;
  }
}

async function writeStagedFileAsync(filePath: string, data: Buffer, mode: number): Promise<void> {
  const flags =
    constants.O_WRONLY |
    constants.O_CREAT |
    constants.O_EXCL |
    (constants.O_NOFOLLOW ?? 0);
  const effectiveMode = process.platform === 'win32' ? 0o666 : (mode & 0o777) || 0o644;
  const handle = await fsPromises.open(filePath, flags, effectiveMode);
  try {
    const fst = await handle.stat();
    if (!fst.isFile()) {
      throw Object.assign(new Error('Staged copy target is not a regular file'), { code: 'EACCES' });
    }
    let offset = 0;
    while (offset < data.length) {
      const { bytesWritten } = await handle.write(data, offset, data.length - offset);
      offset += bytesWritten;
    }
  } finally {
    await handle.close();
  }
}

async function mergeClaimedDirIntoStageAsync(
  claimDir: string,
  stageDir: string,
  depth: number,
  maxDepth: number,
): Promise<void> {
  if (depth > maxDepth) {
    throw Object.assign(new Error('Directory copy exceeded maximum nesting depth'), { code: 'ELOOP' });
  }
  const entries = await fsPromises.readdir(claimDir, { withFileTypes: true });
  for (const entry of entries) {
    const fromPath = join(claimDir, entry.name);
    const toPath = join(stageDir, entry.name);
    const existingStage = await lstatOrNullAsync(toPath);
    if (!existingStage) {
      await fsPromises.rename(fromPath, toPath);
      continue;
    }
    const fromStat = await fsPromises.lstat(fromPath);
    if (
      !fromStat.isSymbolicLink() &&
      fromStat.isDirectory() &&
      existingStage.isDirectory() &&
      !existingStage.isSymbolicLink()
    ) {
      await mergeClaimedDirIntoStageAsync(fromPath, toPath, depth + 1, maxDepth);
    }
  }
}

async function renameStageDirAsync(
  stageDir: string,
  destFull: string,
  checkDestNotSymlinkOrNonDir: () => Promise<Stats | null>,
): Promise<void> {
  const retryDelaysMs = process.platform === 'win32' ? [15, 35, 75] : [];
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fsPromises.rename(stageDir, destFull);
      return;
    } catch (err) {
      const postDst = await checkDestNotSymlinkOrNonDir();
      const code = (err as NodeJS.ErrnoException)?.code;
      // On Windows, AV/indexer may briefly lock a newly populated staging dir even when destFull
      // does not exist yet; retry only when destFull is still absent.
      if (
        postDst === null &&
        (code === 'EPERM' || code === 'EACCES') &&
        attempt < retryDelaysMs.length
      ) {
        await new Promise((r) => setTimeout(r, retryDelaysMs[attempt]));
        await checkDestNotSymlinkOrNonDir();
        continue;
      }
      throw err;
    }
  }
}

/**
 * Async counterpart of `safeCopyNoFollow`: safely copy a file or directory tree without
 * following symlinks (`O_NOFOLLOW` + `fstat`). Directory copies stage into a private random
 * sibling directory and publish via kernel-atomic `rename` so a concurrent symlink swap on
 * `destPath` can never redirect child creations outside the confined root.
 */
export async function safeCopyNoFollowAsync(
  srcPath: string,
  destPath: string,
  options?: { destBoundaryRoot?: string; maxDepth?: number },
): Promise<void> {
  const maxDepth = options?.maxDepth ?? 32;
  const rootLst = await fsPromises.lstat(srcPath);
  if (rootLst.isSymbolicLink()) {
    throw Object.assign(new Error(`Refusing to copy symbolic link: ${srcPath}`), { code: 'ELOOP' });
  }
  if (rootLst.isFile()) {
    await safeMkdirNoFollowAsync(dirname(destPath), options?.destBoundaryRoot);
    const { data } = await safeReadFileNoFollowAsync(srcPath);
    await safeWriteFileNoFollowAsync(destPath, data, {
      mode: rootLst.mode & 0o777,
      ...(options?.destBoundaryRoot !== undefined ? { boundaryRoot: options.destBoundaryRoot } : {}),
    });
    return;
  }
  if (!rootLst.isDirectory()) {
    throw Object.assign(new Error(`Unsupported file type for copy: ${srcPath}`), { code: 'EACCES' });
  }

  let rootReal: string | undefined;
  let destFull: string;
  if (options?.destBoundaryRoot !== undefined) {
    const resolved = await resolveSharedTargetPathAsync(options.destBoundaryRoot, destPath);
    rootReal = resolved.rootReal;
    destFull = resolved.full;
    if (!isPathEqualOrInside(destFull, rootReal)) {
      throw Object.assign(new Error('Target path escapes shared root directory'), { code: 'EACCES' });
    }
  } else {
    destFull = resolve(destPath);
  }

  if (
    rootReal !== undefined &&
    normalizeComparablePath(destFull) === normalizeComparablePath(rootReal)
  ) {
    const entries = await fsPromises.readdir(srcPath, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        throw Object.assign(
          new Error(`Refusing to copy symbolic link inside directory: ${entry.name}`),
          { code: 'ELOOP' },
        );
      }
      if (maxDepth < 1) {
        throw Object.assign(new Error('Directory copy exceeded maximum nesting depth'), {
          code: 'ELOOP',
        });
      }
      await safeCopyNoFollowAsync(join(srcPath, entry.name), join(destFull, entry.name), {
        destBoundaryRoot: rootReal,
        maxDepth: maxDepth - 1,
      });
    }
    return;
  }

  const destParent = dirname(destFull);
  await safeMkdirNoFollowAsync(destParent, rootReal);
  const destParentCanonical = await realpathCanonicalAsync(destParent);
  if (rootReal !== undefined && !isPathEqualOrInside(destParentCanonical, rootReal)) {
    throw Object.assign(new Error('Target parent resolves outside shared root directory'), {
      code: 'EACCES',
    });
  }
  destFull = join(destParentCanonical, basename(destFull));

  const srcReal = await realpathCanonicalAsync(srcPath);
  if (isPathEqualOrInside(destFull, srcReal)) {
    throw Object.assign(new Error('Refusing to copy directory into itself'), { code: 'EINVAL' });
  }

  const checkDestNotSymlinkOrNonDir = async (): Promise<Stats | null> => {
    const existing = await lstatOrNullAsync(destFull);
    if (!existing) return null;
    if (existing.isSymbolicLink()) {
      throw Object.assign(new Error(`Symlink directory component rejected: ${destFull}`), {
        code: 'ELOOP',
      });
    }
    if (!existing.isDirectory()) {
      throw Object.assign(new Error(`Path component is not a directory: ${destFull}`), {
        code: 'ENOTDIR',
      });
    }
    return existing;
  };

  await checkDestNotSymlinkOrNonDir();

  const stageDir = join(
    destParentCanonical,
    `.hi0copy.${process.pid}.${randomBytes(8).toString('hex')}`,
  );
  await fsPromises.mkdir(stageDir, { mode: 0o755 });
  let stageMoved = false;
  let claimDir: string | null = null;
  let claimMovedBack = false;

  const copyIntoStageRec = async (src: string, stageDst: string, depth: number): Promise<void> => {
    const entries = await fsPromises.readdir(src, { withFileTypes: true });
    for (const entry of entries) {
      if (depth + 1 > maxDepth) {
        throw Object.assign(new Error('Directory copy exceeded maximum nesting depth'), {
          code: 'ELOOP',
        });
      }
      if (entry.isSymbolicLink()) {
        throw Object.assign(
          new Error(`Refusing to copy symbolic link inside directory: ${entry.name}`),
          { code: 'ELOOP' },
        );
      }
      const childSrc = join(src, entry.name);
      const childDst = join(stageDst, entry.name);
      const childLst = await fsPromises.lstat(childSrc);
      if (childLst.isSymbolicLink()) {
        throw Object.assign(new Error(`Refusing to copy symbolic link: ${childSrc}`), {
          code: 'ELOOP',
        });
      }
      if (childLst.isFile()) {
        const { data } = await safeReadFileNoFollowAsync(childSrc);
        await writeStagedFileAsync(childDst, data, childLst.mode & 0o777);
      } else if (childLst.isDirectory()) {
        await fsPromises.mkdir(childDst, { mode: 0o755 });
        await copyIntoStageRec(childSrc, childDst, depth + 1);
      } else {
        throw Object.assign(new Error(`Unsupported file type for copy: ${childSrc}`), {
          code: 'EACCES',
        });
      }
    }
  };

  try {
    const stageStat = await fsPromises.lstat(stageDir);
    if (stageStat.isSymbolicLink() || !stageStat.isDirectory()) {
      throw Object.assign(new Error(`Staging directory compromised: ${stageDir}`), {
        code: 'ELOOP',
      });
    }
    if (
      rootReal !== undefined &&
      !isPathEqualOrInside(await realpathCanonicalAsync(stageDir), rootReal)
    ) {
      throw Object.assign(new Error('Staging directory resolves outside shared root directory'), {
        code: 'EACCES',
      });
    }

    await copyIntoStageRec(srcPath, stageDir, 0);

    if (rootReal !== undefined) {
      await assertSafeSharedAncestorsAsync(rootReal, destParentCanonical, false);
    } else {
      await assertNoSymlinkAncestorsAsync(destParentCanonical);
    }
    await checkDestNotSymlinkOrNonDir();

    try {
      await renameStageDirAsync(stageDir, destFull, checkDestNotSymlinkOrNonDir);
      stageMoved = true;
    } catch (renameErr) {
      const postDst = await checkDestNotSymlinkOrNonDir();
      const code = (renameErr as NodeJS.ErrnoException)?.code;
      const canMergeExistingDir =
        postDst !== null &&
        postDst.isDirectory() &&
        (code === 'ENOTEMPTY' ||
          code === 'EEXIST' ||
          code === 'ENOTDIR' ||
          code === 'EPERM' ||
          code === 'EACCES');
      if (!canMergeExistingDir) {
        throw renameErr;
      }
      claimDir = join(
        destParentCanonical,
        `.hi0copy-prev.${process.pid}.${randomBytes(8).toString('hex')}`,
      );
      await fsPromises.rename(destFull, claimDir);
      const claimStat = await fsPromises.lstat(claimDir);
      if (claimStat.isSymbolicLink()) {
        try {
          if (!(await lstatOrNullAsync(destFull))) {
            await fsPromises.rename(claimDir, destFull);
            claimMovedBack = true;
          }
        } catch {
          // Ignore restore failure during symlink race
        }
        throw Object.assign(new Error(`Symlink directory component rejected: ${destFull}`), {
          code: 'ELOOP',
        });
      }
      if (!claimStat.isDirectory()) {
        try {
          if (!(await lstatOrNullAsync(destFull))) {
            await fsPromises.rename(claimDir, destFull);
            claimMovedBack = true;
          }
        } catch {
          // Ignore restore failure
        }
        throw Object.assign(new Error(`Path component is not a directory: ${destFull}`), {
          code: 'ENOTDIR',
        });
      }
      await mergeClaimedDirIntoStageAsync(claimDir, stageDir, 1, maxDepth);
      if (rootReal !== undefined) {
        await assertSafeSharedAncestorsAsync(rootReal, destParentCanonical, false);
      } else {
        await assertNoSymlinkAncestorsAsync(destParentCanonical);
      }
      await checkDestNotSymlinkOrNonDir();
      try {
        await renameStageDirAsync(stageDir, destFull, checkDestNotSymlinkOrNonDir);
        stageMoved = true;
      } catch (finalRenameErr) {
        await checkDestNotSymlinkOrNonDir();
        throw finalRenameErr;
      }
    }
  } finally {
    if (!stageMoved) {
      try {
        const st = await lstatOrNullAsync(stageDir);
        if (st && !st.isSymbolicLink()) {
          await fsPromises.rm(stageDir, { recursive: true, force: true });
        }
      } catch {
        // Ignore temp cleanup failure
      }
    }
    if (claimDir && !claimMovedBack) {
      try {
        const st = await lstatOrNullAsync(claimDir);
        if (st) {
          if (st.isSymbolicLink()) {
            await fsPromises.unlink(claimDir);
          } else {
            await fsPromises.rm(claimDir, { recursive: true, force: true });
          }
        }
      } catch {
        // Ignore temp cleanup failure
      }
    }
  }
}

export function validateLinkedHostFolder(
  rawHostPath: string,
  spaceDir: string,
): { hostPath: string; name: string; alreadyInSpace: boolean; spaceRelPath?: string } {
  const expanded = expandUserPath(rawHostPath);
  if (!expanded) {
    throw new Error('请选择有效的本机文件夹路径');
  }
  const resolved = resolve(expanded);
  if (!existsSync(resolved)) {
    throw new Error(`本机文件夹不存在：${resolved}`);
  }
  const st = statSync(resolved);
  if (!st.isDirectory()) {
    throw new Error('只能共享文件夹，不能直接共享单个文件');
  }
  accessSync(resolved, constants.R_OK);
  const realPath = realpathCanonical(resolved);

  if (isSensitiveHostRoot(resolved) || isSensitiveHostRoot(realPath)) {
    throw new Error('为保护宿主机安全，不能共享系统目录、用户主目录根目录或敏感凭据目录');
  }

  const realSpaceRoot = existsSync(spaceDir) ? realpathCanonical(spaceDir) : resolve(spaceDir);
  if (normalizeComparablePath(realPath) === normalizeComparablePath(realSpaceRoot)) {
    return {
      hostPath: realPath,
      name: basename(realPath) || 'Hi0',
      alreadyInSpace: true,
      spaceRelPath: '',
    };
  }
  if (isPathEqualOrInside(realPath, realSpaceRoot)) {
    const rel = relative(realSpaceRoot, realPath).split(sep).join('/');
    return {
      hostPath: realPath,
      name: basename(realPath) || 'folder',
      alreadyInSpace: true,
      spaceRelPath: rel,
    };
  }

  return {
    hostPath: realPath,
    name: basename(realPath) || 'folder',
    alreadyInSpace: false,
  };
}

function resolveInsideRoot(root: string, rel: string, originalRef: string): string {
  const resolvedRoot = resolve(root);
  const full = resolve(resolvedRoot, rel);
  if (!isPathEqualOrInside(full, resolvedRoot)) {
    throw new Error(`Path escapes Space directory: ${originalRef}`);
  }
  if (existsSync(resolvedRoot)) {
    const realRoot = realpathCanonical(resolvedRoot);
    if (existsSync(full)) {
      const realFull = realpathCanonical(full);
      if (!isPathEqualOrInside(realFull, realRoot)) {
        throw new Error(`Path symlink escapes Space directory: ${originalRef}`);
      }
      return realFull;
    }
    // Reject dangling symlinks at the target itself
    try {
      const lst = lstatSync(full);
      if (lst.isSymbolicLink()) {
        throw new Error(`Path symlink escapes Space directory: ${originalRef}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err;
      }
    }
    // Walk up to nearest existing ancestor via lstatSync (so dangling intermediate symlinks
    // are caught instead of skipped by existsSync) and ensure it stays inside realRoot.
    let ancestor = dirname(full);
    const tailSegments: string[] = [basename(full)];
    let ancestorFound = false;
    while (ancestor && ancestor !== dirname(ancestor)) {
      let ancestorLst: Stats | null = null;
      try {
        ancestorLst = lstatSync(ancestor);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          throw err;
        }
      }
      if (ancestorLst) {
        if (ancestorLst.isSymbolicLink()) {
          let realLinkAncestor: string;
          try {
            realLinkAncestor = realpathCanonical(ancestor);
          } catch {
            // Dangling intermediate symlink: fail closed!
            throw new Error(`Path symlink escapes Space directory: ${originalRef}`);
          }
          if (!isPathEqualOrInside(realLinkAncestor, realRoot)) {
            throw new Error(`Path symlink escapes Space directory: ${originalRef}`);
          }
        }
        ancestorFound = true;
        break;
      }
      tailSegments.unshift(basename(ancestor));
      ancestor = dirname(ancestor);
    }
    if (ancestorFound || existsSync(ancestor)) {
      const realAncestor = realpathCanonical(ancestor);
      if (!isPathEqualOrInside(realAncestor, realRoot)) {
        throw new Error(`Path symlink escapes Space directory: ${originalRef}`);
      }
      const reconstructed = resolve(realAncestor, ...tailSegments);
      if (!isPathEqualOrInside(reconstructed, realRoot)) {
        throw new Error(`Path escapes Space directory: ${originalRef}`);
      }
      return reconstructed;
    }
  }
  return full;
}

function parseSpacePathTarget(
  spaceDir: string,
  relPath: string,
  linkedFolders: readonly LinkedHostFolder[] = [],
): { root: string; rel: string; missingMountName?: string } {
  const normalized = relPath.replace(/\\/g, '/').trim();
  const externalMatch = normalized.match(/^\/?(?:projects|host)\/([^/]+)(?:\/(.*))?$/);
  if (externalMatch) {
    const mountName = externalMatch[1];
    const subRel = (externalMatch[2] ?? '').replace(/^\/+/, '');
    const linked = linkedFolders.find(
      (f) => f.mountName === mountName || f.id === mountName,
    );
    if (!linked) {
      return { root: '', rel: subRel, missingMountName: mountName };
    }
    return { root: linked.hostPath, rel: subRel };
  }

  const clean = normalized.replace(/^\/workspace\/?/, '').replace(/^\/+/, '');
  return { root: spaceDir, rel: clean };
}

export function resolveSafeSpacePathWithRoot(
  spaceDir: string,
  relPath: string,
  linkedFolders: readonly LinkedHostFolder[] = [],
): { target: string; boundaryRoot: string } {
  const parsed = parseSpacePathTarget(spaceDir, relPath, linkedFolders);
  if (parsed.missingMountName) {
    throw new Error(`Host folder not found: ${parsed.missingMountName}`);
  }
  const resolvedRoot = resolve(parsed.root);
  const boundaryRoot = existsSync(resolvedRoot) ? realpathCanonical(resolvedRoot) : resolvedRoot;
  return {
    target: resolveInsideRoot(parsed.root, parsed.rel, relPath),
    boundaryRoot,
  };
}

export function resolveSafeSpacePath(
  spaceDir: string,
  relPath: string,
  linkedFolders: readonly LinkedHostFolder[] = [],
): string {
  return resolveSafeSpacePathWithRoot(spaceDir, relPath, linkedFolders).target;
}

async function resolveInsideRootAsync(
  root: string,
  rel: string,
  originalRef: string,
  canonicalRootCache?: Map<string, Promise<string | null>>,
): Promise<string> {
  const resolvedRoot = resolve(root);
  const full = resolve(resolvedRoot, rel);
  if (!isPathEqualOrInside(full, resolvedRoot)) {
    throw new Error(`Path escapes Space directory: ${originalRef}`);
  }
  const realRoot = await getCanonicalRootAsync(resolvedRoot, canonicalRootCache);
  if (realRoot) {
    try {
      const realFull = await realpathCanonicalAsync(full);
      if (!isPathEqualOrInside(realFull, realRoot)) {
        throw new Error(`Path symlink escapes Space directory: ${originalRef}`);
      }
      return realFull;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err;
      }
    }
    // Reject dangling symlinks at the target itself
    try {
      const lst = await fsPromises.lstat(full);
      if (lst.isSymbolicLink()) {
        throw new Error(`Path symlink escapes Space directory: ${originalRef}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err;
      }
    }
    // Walk up to nearest existing ancestor via lstat (so dangling intermediate symlinks
    // are caught) and ensure it stays inside realRoot.
    let ancestor = dirname(full);
    const tailSegments: string[] = [basename(full)];
    let ancestorFound = false;
    while (ancestor && ancestor !== dirname(ancestor)) {
      let ancestorLst: Stats | null = null;
      try {
        ancestorLst = await fsPromises.lstat(ancestor);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          throw err;
        }
      }
      if (ancestorLst) {
        if (ancestorLst.isSymbolicLink()) {
          let realLinkAncestor: string;
          try {
            realLinkAncestor = await realpathCanonicalAsync(ancestor);
          } catch {
            // Dangling intermediate symlink: fail closed!
            throw new Error(`Path symlink escapes Space directory: ${originalRef}`);
          }
          if (!isPathEqualOrInside(realLinkAncestor, realRoot)) {
            throw new Error(`Path symlink escapes Space directory: ${originalRef}`);
          }
        }
        ancestorFound = true;
        break;
      }
      tailSegments.unshift(basename(ancestor));
      ancestor = dirname(ancestor);
    }
    if (ancestorFound) {
      const realAncestor = await realpathCanonicalAsync(ancestor);
      if (!isPathEqualOrInside(realAncestor, realRoot)) {
        throw new Error(`Path symlink escapes Space directory: ${originalRef}`);
      }
      const reconstructed = resolve(realAncestor, ...tailSegments);
      if (!isPathEqualOrInside(reconstructed, realRoot)) {
        throw new Error(`Path escapes Space directory: ${originalRef}`);
      }
      return reconstructed;
    }
    try {
      const realAncestor = await realpathCanonicalAsync(ancestor);
      if (!isPathEqualOrInside(realAncestor, realRoot)) {
        throw new Error(`Path symlink escapes Space directory: ${originalRef}`);
      }
      const reconstructed = resolve(realAncestor, ...tailSegments);
      if (!isPathEqualOrInside(reconstructed, realRoot)) {
        throw new Error(`Path escapes Space directory: ${originalRef}`);
      }
      return reconstructed;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err;
      }
    }
  }
  return full;
}

/**
 * Asynchronously resolve a path (existing or not-yet-existing) inside `spaceDir` or a
 * linked host folder, rejecting traversal escapes and escaping/dangling symlinks.
 */
export async function resolveSafeSpacePathAsync(
  spaceDir: string,
  relPath: string,
  linkedFolders: readonly LinkedHostFolder[] = [],
  canonicalRootCache?: Map<string, Promise<string | null>>,
): Promise<string> {
  const parsed = parseSpacePathTarget(spaceDir, relPath, linkedFolders);
  if (parsed.missingMountName) {
    throw new Error(`Host folder not found: ${parsed.missingMountName}`);
  }
  return resolveInsideRootAsync(parsed.root, parsed.rel, relPath, canonicalRootCache);
}

function getCanonicalRootSync(
  resolvedRoot: string,
  canonicalRootCache?: Map<string, string | null>,
): string | null {
  if (canonicalRootCache?.has(resolvedRoot)) {
    return canonicalRootCache.get(resolvedRoot) ?? null;
  }
  let realRoot: string | null = null;
  try {
    realRoot = realpathCanonical(resolvedRoot);
  } catch {
    realRoot = null;
  }
  canonicalRootCache?.set(resolvedRoot, realRoot);
  return realRoot;
}

function getCanonicalRootAsync(
  resolvedRoot: string,
  canonicalRootCache?: Map<string, Promise<string | null>>,
): Promise<string | null> {
  const cached = canonicalRootCache?.get(resolvedRoot);
  if (cached) return cached;
  const pending = realpathCanonicalAsync(resolvedRoot).catch(() => null);
  canonicalRootCache?.set(resolvedRoot, pending);
  return pending;
}

/**
 * Synchronously resolve an existing path inside `spaceDir` or a linked host folder,
 * reusing a per-call canonical-root cache. Returns `null` on missing files/roots,
 * dangling symlinks, or confinement failures without walking missing ancestors.
 */
export function resolveExistingSafeSpacePathSync(
  spaceDir: string,
  relPath: string,
  linkedFolders: readonly LinkedHostFolder[] = [],
  canonicalRootCache?: Map<string, string | null>,
): string | null {
  const target = parseSpacePathTarget(spaceDir, relPath, linkedFolders);
  if (target.missingMountName) return null;

  const resolvedRoot = resolve(target.root);
  const full = resolve(resolvedRoot, target.rel);
  if (!isPathEqualOrInside(full, resolvedRoot)) {
    return null;
  }

  const realRoot = getCanonicalRootSync(resolvedRoot, canonicalRootCache);
  if (!realRoot) return null;

  let realFull: string;
  try {
    realFull = realpathCanonical(full);
  } catch {
    return null;
  }
  if (!isPathEqualOrInside(realFull, realRoot)) {
    return null;
  }
  return realFull;
}

/**
 * Asynchronously resolve an existing path inside `spaceDir` or a linked host folder,
 * reusing a per-call canonical-root cache. Returns `null` on missing files/roots,
 * dangling symlinks, or confinement failures without walking missing ancestors.
 */
export async function resolveExistingSafeSpacePathAsync(
  spaceDir: string,
  relPath: string,
  linkedFolders: readonly LinkedHostFolder[] = [],
  canonicalRootCache?: Map<string, Promise<string | null>>,
): Promise<string | null> {
  const target = parseSpacePathTarget(spaceDir, relPath, linkedFolders);
  if (target.missingMountName) return null;

  const resolvedRoot = resolve(target.root);
  const full = resolve(resolvedRoot, target.rel);
  if (!isPathEqualOrInside(full, resolvedRoot)) {
    return null;
  }

  const realRoot = await getCanonicalRootAsync(resolvedRoot, canonicalRootCache);
  if (!realRoot) return null;

  let realFull: string;
  try {
    realFull = await realpathCanonicalAsync(full);
  } catch {
    return null;
  }
  if (!isPathEqualOrInside(realFull, realRoot)) {
    return null;
  }
  return realFull;
}

export function resolveHostPathMapping(
  rawHostPath: string,
  spaceDir: string,
  linkedFolders: readonly LinkedHostFolder[],
): ResolvedHostPathMatch {
  const expanded = expandUserPath(rawHostPath);
  const resolved = resolve(expanded);
  const candidate = existsSync(resolved) ? realpathCanonical(resolved) : resolved;
  const realSpace = existsSync(spaceDir) ? realpathCanonical(spaceDir) : resolve(spaceDir);

  if (normalizeComparablePath(candidate) === normalizeComparablePath(realSpace)) {
    return {
      linked: true,
      alreadyInSpace: true,
      containerPath: '/workspace',
      spaceRelPath: '',
      hostPath: candidate,
    };
  }
  if (isPathEqualOrInside(candidate, realSpace)) {
    const rel = relative(realSpace, candidate).split(sep).join('/');
    return {
      linked: true,
      alreadyInSpace: true,
      containerPath: `/workspace/${rel}`,
      spaceRelPath: rel,
      hostPath: candidate,
    };
  }

  // Match the most specific linked folder first
  const sorted = [...linkedFolders].sort((a, b) => b.hostPath.length - a.hostPath.length);
  for (const folder of sorted) {
    const realLinked = existsSync(folder.hostPath)
      ? realpathCanonical(folder.hostPath)
      : resolve(folder.hostPath);
    if (normalizeComparablePath(candidate) === normalizeComparablePath(realLinked)) {
      return {
        linked: true,
        alreadyInSpace: false,
        containerPath: `/projects/${folder.mountName}`,
        spaceRelPath: `projects/${folder.mountName}`,
        folder,
        hostPath: candidate,
      };
    }
    if (isPathEqualOrInside(candidate, realLinked)) {
      const rel = relative(realLinked, candidate).split(sep).join('/');
      return {
        linked: true,
        alreadyInSpace: false,
        containerPath: `/projects/${folder.mountName}/${rel}`,
        spaceRelPath: `projects/${folder.mountName}/${rel}`,
        folder,
        hostPath: candidate,
      };
    }
  }

  return {
    linked: false,
    hostPath: candidate,
  };
}

export function validateAndPrepareSpaceDir(
  rawSpaceDir: string,
  options?: { allowExistingSpace?: boolean },
): string {
  const expanded = expandUserPath(rawSpaceDir);
  if (!expanded) {
    throw new Error('spaceDir is required');
  }
  const resolved = resolve(expanded);
  if (isSensitiveHostRoot(resolved)) {
    throw new Error('SPACE_DIR_FORBIDDEN: Cannot use a system or home root directory as a Hi0 workspace');
  }
  if (existsSync(resolved)) {
    const st = statSync(resolved);
    if (!st.isDirectory()) {
      throw new Error('Selected path exists and is not a directory');
    }
    const realPath = realpathCanonical(resolved);
    if (isSensitiveHostRoot(realPath)) {
      throw new Error('SPACE_DIR_FORBIDDEN: Cannot use a system or home root directory as a Hi0 workspace');
    }
    const allowExisting = options?.allowExistingSpace !== false;
    if (!isDirectoryEmpty(resolved) && !(allowExisting && isExistingHi0SpaceDir(resolved))) {
      throw new Error(
        'SPACE_DIR_NOT_EMPTY: Selected folder already exists and is not empty. Choose a new or empty folder.',
      );
    }
  } else {
    mkdirSync(resolved, { recursive: true });
  }
  accessSync(resolved, constants.R_OK | constants.W_OK);
  ensureSpaceSubdirs(resolved);
  return resolved;
}

function normalizeStoredLinkedFolders(raw: unknown): LinkedHostFolder[] {
  if (!Array.isArray(raw)) return [];
  const seenIds = new Set<string>();
  const seenPaths = new Set<string>();
  const out: LinkedHostFolder[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Partial<LinkedHostFolder>;
    if (typeof rec.hostPath !== 'string' || !rec.hostPath.trim()) continue;
    const hostPath = resolve(expandUserPath(rec.hostPath));
    if (seenPaths.has(hostPath)) continue;
    const mountName = sanitizeMountName(
      typeof rec.mountName === 'string' && rec.mountName.trim()
        ? rec.mountName
        : basename(hostPath) || 'folder',
    );
    const id =
      typeof rec.id === 'string' && rec.id.trim() && !seenIds.has(rec.id.trim())
        ? rec.id.trim()
        : mountName;
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    seenPaths.add(hostPath);
    out.push({
      id,
      name:
        typeof rec.name === 'string' && rec.name.trim()
          ? rec.name.trim()
          : basename(hostPath) || mountName,
      hostPath,
      mountName,
      ...(rec.readOnly ? { readOnly: true } : {}),
      addedAt:
        typeof rec.addedAt === 'string' && rec.addedAt.trim()
          ? rec.addedAt
          : new Date().toISOString(),
      ...(typeof rec.addedBy === 'string' && rec.addedBy.trim()
        ? { addedBy: rec.addedBy.trim() }
        : {}),
    });
  }
  return out;
}

export class SpaceConfigManager {
  readonly baseDataDir: string;
  readonly configPath: string;
  private readonly useDynamicDefaultSpaceDir: boolean;
  private readonly staticDefaultSpaceDir: string;

  constructor(baseDataDir = defaultBaseDataDir(), defaultSpaceDirOverride?: string) {
    this.baseDataDir = resolve(baseDataDir);
    this.configPath = join(this.baseDataDir, 'space.json');
    const isProductionDefaultBase = this.baseDataDir === resolve(defaultBaseDataDir());
    this.useDynamicDefaultSpaceDir = !defaultSpaceDirOverride && isProductionDefaultBase;
    this.staticDefaultSpaceDir = defaultSpaceDirOverride
      ? resolve(expandUserPath(defaultSpaceDirOverride))
      : isProductionDefaultBase
        ? defaultVisibleSpaceDir()
        : join(this.baseDataDir, 'workspace');
  }

  get defaultSpaceDir(): string {
    return this.useDynamicDefaultSpaceDir ? defaultVisibleSpaceDir() : this.staticDefaultSpaceDir;
  }

  getState(): SpaceState {
    const currentDefault = this.defaultSpaceDir;
    if (!existsSync(this.configPath)) {
      return {
        initialized: false,
        spaceDir: currentDefault,
        defaultSpaceDir: currentDefault,
        linkedFolders: [],
        voiceBootstrapCompletedAt: null,
      };
    }
    try {
      const parsed = JSON.parse(readFileSync(this.configPath, 'utf8')) as Partial<SpaceConfigFile>;
      const spaceDir =
        typeof parsed.spaceDir === 'string' && parsed.spaceDir.trim()
          ? resolve(expandUserPath(parsed.spaceDir))
          : currentDefault;
      const linkedFolders = normalizeStoredLinkedFolders(parsed.linkedFolders);
      const voiceBootstrapCompletedAt =
        typeof parsed.voiceBootstrapCompletedAt === 'string' &&
        parsed.voiceBootstrapCompletedAt.trim()
          ? parsed.voiceBootstrapCompletedAt.trim()
          : null;
      return {
        initialized: Boolean(parsed.initialized),
        spaceDir,
        defaultSpaceDir: currentDefault,
        linkedFolders,
        voiceBootstrapCompletedAt,
      };
    } catch {
      return {
        initialized: false,
        spaceDir: currentDefault,
        defaultSpaceDir: currentDefault,
        linkedFolders: [],
        voiceBootstrapCompletedAt: null,
      };
    }
  }

  private writeState(nextFile: SpaceConfigFile): void {
    mkdirSync(this.baseDataDir, { recursive: true });
    const tmp = `${this.configPath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
    try {
      writeFileSync(tmp, `${JSON.stringify(nextFile, null, 2)}\n`, 'utf8');
      renameSync(tmp, this.configPath);
    } catch (err) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        // Ignore cleanup errors
      }
      throw err;
    }
  }

  selectSpace(rawSpaceDir: string): SpaceState & { changed: boolean } {
    const prev = this.getState();
    const resolved = validateAndPrepareSpaceDir(rawSpaceDir);
    const nextFile: SpaceConfigFile = {
      initialized: true,
      spaceDir: resolved,
      ...(prev.linkedFolders.length > 0 ? { linkedFolders: prev.linkedFolders } : {}),
      ...(prev.voiceBootstrapCompletedAt !== undefined
        ? { voiceBootstrapCompletedAt: prev.voiceBootstrapCompletedAt }
        : {}),
    };
    this.writeState(nextFile);
    return {
      initialized: true,
      spaceDir: resolved,
      defaultSpaceDir: this.defaultSpaceDir,
      linkedFolders: prev.linkedFolders,
      voiceBootstrapCompletedAt: prev.voiceBootstrapCompletedAt ?? null,
      changed: prev.spaceDir !== resolved,
    };
  }

  setVoiceBootstrapCompletedAt(timestamp: string | null): SpaceState {
    const prev = this.getState();
    const normalized =
      typeof timestamp === 'string' && timestamp.trim() ? timestamp.trim() : null;
    const nextFile: SpaceConfigFile = {
      initialized: prev.initialized,
      spaceDir: prev.spaceDir,
      ...(prev.linkedFolders.length > 0 ? { linkedFolders: prev.linkedFolders } : {}),
      voiceBootstrapCompletedAt: normalized,
    };
    this.writeState(nextFile);
    return {
      ...prev,
      voiceBootstrapCompletedAt: normalized,
    };
  }

  listLinkedFolders(): LinkedHostFolder[] {
    return this.getState().linkedFolders;
  }

  resolveHostPath(rawHostPath: string): ResolvedHostPathMatch {
    const state = this.getState();
    return resolveHostPathMapping(rawHostPath, state.spaceDir, state.linkedFolders);
  }

  addLinkedFolder(
    rawHostPath: string,
    opts?: { name?: string; readOnly?: boolean; addedBy?: string },
  ): {
    state: SpaceState;
    folder?: LinkedHostFolder;
    alreadyInSpace: boolean;
    alreadyLinked: boolean;
    changed: boolean;
    containerPath: string;
    spaceRelPath: string;
  } {
    const prev = this.getState();
    const checked = validateLinkedHostFolder(rawHostPath, prev.spaceDir);
    if (checked.alreadyInSpace) {
      const rel = checked.spaceRelPath ?? '';
      return {
        state: prev,
        alreadyInSpace: true,
        alreadyLinked: true,
        changed: false,
        containerPath: rel ? `/workspace/${rel}` : '/workspace',
        spaceRelPath: rel,
      };
    }

    const existing = prev.linkedFolders.find((f) => {
      const realExisting = existsSync(f.hostPath) ? realpathCanonical(f.hostPath) : resolve(f.hostPath);
      return realExisting === checked.hostPath;
    });
    if (existing) {
      return {
        state: prev,
        folder: existing,
        alreadyInSpace: false,
        alreadyLinked: true,
        changed: false,
        containerPath: `/projects/${existing.mountName}`,
        spaceRelPath: `projects/${existing.mountName}`,
      };
    }

    const baseMount = sanitizeMountName(opts?.name?.trim() || checked.name);
    const usedMounts = new Set(prev.linkedFolders.map((f) => f.mountName.toLowerCase()));
    let mountName = baseMount;
    let suffix = 2;
    while (usedMounts.has(mountName.toLowerCase())) {
      mountName = `${baseMount}-${suffix}`;
      suffix += 1;
    }

    const folder: LinkedHostFolder = {
      id: mountName,
      name: opts?.name?.trim() || checked.name,
      hostPath: checked.hostPath,
      mountName,
      ...(opts?.readOnly ? { readOnly: true } : {}),
      addedAt: new Date().toISOString(),
      ...(opts?.addedBy ? { addedBy: opts.addedBy } : {}),
    };
    const nextLinked = [...prev.linkedFolders, folder];
    this.writeState({
      initialized: prev.initialized,
      spaceDir: prev.spaceDir,
      linkedFolders: nextLinked,
      ...(prev.voiceBootstrapCompletedAt !== undefined
        ? { voiceBootstrapCompletedAt: prev.voiceBootstrapCompletedAt }
        : {}),
    });
    const nextState: SpaceState = {
      ...prev,
      linkedFolders: nextLinked,
    };
    return {
      state: nextState,
      folder,
      alreadyInSpace: false,
      alreadyLinked: false,
      changed: true,
      containerPath: `/projects/${folder.mountName}`,
      spaceRelPath: `projects/${folder.mountName}`,
    };
  }

  removeLinkedFolder(idOrHostPath: string): {
    state: SpaceState;
    removed: LinkedHostFolder | null;
    changed: boolean;
  } {
    const prev = this.getState();
    const needle = idOrHostPath.trim();
    const resolvedNeedle = needle ? resolve(expandUserPath(needle)) : '';
    const idx = prev.linkedFolders.findIndex(
      (f) => f.id === needle || f.mountName === needle || f.hostPath === resolvedNeedle,
    );
    if (idx < 0) {
      return { state: prev, removed: null, changed: false };
    }
    const removed = prev.linkedFolders[idx];
    const nextLinked = prev.linkedFolders.filter((_, i) => i !== idx);
    this.writeState({
      initialized: prev.initialized,
      spaceDir: prev.spaceDir,
      ...(nextLinked.length > 0 ? { linkedFolders: nextLinked } : {}),
      ...(prev.voiceBootstrapCompletedAt !== undefined
        ? { voiceBootstrapCompletedAt: prev.voiceBootstrapCompletedAt }
        : {}),
    });
    return {
      state: { ...prev, linkedFolders: nextLinked },
      removed,
      changed: true,
    };
  }

  restoreLinkedFolders(linkedFolders: readonly LinkedHostFolder[]): SpaceState {
    const prev = this.getState();
    const nextLinked = linkedFolders.map((f) => ({ ...f }));
    this.writeState({
      initialized: prev.initialized,
      spaceDir: prev.spaceDir,
      ...(nextLinked.length > 0 ? { linkedFolders: nextLinked } : {}),
      ...(prev.voiceBootstrapCompletedAt !== undefined
        ? { voiceBootstrapCompletedAt: prev.voiceBootstrapCompletedAt }
        : {}),
    });
    return {
      ...prev,
      linkedFolders: nextLinked,
    };
  }
}
