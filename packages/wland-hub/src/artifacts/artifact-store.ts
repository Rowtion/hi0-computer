import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  copyFileSync,
  createReadStream,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  type Stats,
  writeFileSync,
  writeSync,
} from 'node:fs';
import {
  access,
  chmod,
  copyFile,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
  type FileHandle,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, posix, resolve } from 'node:path';
import { runWithConcurrency } from '../concurrency.js';
import {
  getDefaultBaseDataDir,
  isPathEqualOrInside,
  normalizeComparablePath,
  realpathCanonical,
  realpathCanonicalAsync,
} from '../platform.js';
import {
  assertSafeSharedAncestors,
  assertSafeSharedAncestorsAsync,
  safeOpenRegularFileNoFollow,
  safeOpenRegularFileNoFollowAsync,
  safeReadFileNoFollow,
  safeReadFileNoFollowAsync,
} from '../space-config.js';
import {
  wrapStandaloneReactArtifact,
  wrapStandaloneReactArtifactAsync,
} from './artifact-jsx.js';
import {
  ARTIFACT_REFERENCE_FILE,
  sanitizeAgentReferenceMarkdown,
} from './artifact-reference.js';

export const ARTIFACT_PAGE_FILE = 'index.html';
const THUMB_FILENAME = 'thumb.jpg';
const MAX_ARTIFACT_THUMB_BYTES = 1024 * 1024;
const MAX_ARTIFACT_PAGE_BYTES = 16 * 1024 * 1024;
const MAX_ARTIFACT_FILE_BYTES = 128 * 1024 * 1024;
const MAX_ARTIFACT_VERSION_BYTES = 512 * 1024 * 1024;
const MAX_ARTIFACT_FILES = 512;
const MAX_META_CACHE_ENTRIES = 512;
const ASYNC_FS_CONCURRENCY = 16;
const DIR_PUBLISH_IGNORED_NAMES = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  '.DS_Store',
  'Thumbs.db',
  '__pycache__',
  '.venv',
  '.cache',
]);

export interface ArtifactBackendCapabilityConfig {
  entry: string;
  runtime?: 'python' | 'node';
  args?: string[];
  idleSleepSec?: number;
  healthPath?: string;
}

export type ArtifactCapabilities = Record<string, unknown>;

export interface ArtifactVersionRecord {
  n: number;
  at: number;
  label?: string;
  agent?: string;
  files: string[];
  size: number;
  capabilities?: ArtifactCapabilities;
  title?: string;
  /** Editable React TSX/JSX source filename retained alongside compiled `index.html`. */
  tsxSource?: string;
  /** True when this version contains an explicitly authored `agent.md` reference brief. */
  hasReference?: boolean;
}

export interface ArtifactMeta {
  id: string;
  title: string;
  description?: string;
  icon?: string;
  folder?: string;
  pinned?: boolean;
  archived?: boolean;
  /** Originating Managed Agent / Virtual Task Desktop session ID that created or last updated this Artifact. */
  sessionId?: string;
  createdAt: number;
  updatedAt: number;
  versions: ArtifactVersionRecord[];
}

export interface ArtifactFileEdit {
  path?: string;
  oldText: string;
  newText: string;
  replaceAll?: boolean;
}

export type ArtifactFileSpec =
  | string
  | { text: string }
  | { base64: string; contentType?: string }
  | { fromPath: string }
  | { artifact: string; path: string; version?: number }
  | { content: string; ifMatch?: string | null }
  | { delete: true }
  | null;

export interface PublishArtifactInput {
  id?: string;
  baseVersion?: number;
  title?: string;
  description?: string;
  label?: string;
  icon?: string;
  folder?: string;
  pinned?: boolean;
  archived?: boolean;
  agent?: string;
  sessionId?: string;
  html?: string;
  tsx?: string;
  tsxFilename?: string;
  pageFromPath?: string;
  /** Optional local directory inside workspace/linked roots containing `index.html` and supporting assets/modules. */
  dirPath?: string;
  files?: Record<string, ArtifactFileSpec>;
  edits?: ArtifactFileEdit[];
  capabilities?: ArtifactCapabilities | null;
  theme?: 'dark' | 'light';
  /** Optional Markdown reference brief for AI agents (`agent.md`), scrubbed of secrets & host paths. */
  reference?: string | null;
  /**
   * Whether external filesystem (`fromPath`, `pageFromPath`, `dirPath`) and cross-artifact
   * (`artifact`) references are permitted. Defaults to `true` for trusted callers and is always
   * disallowed when `agent === 'page'`.
   */
  allowExternalRefs?: boolean;
}

export interface PublishArtifactResult {
  artifact: ArtifactMeta;
  version: ArtifactVersionRecord;
  shas?: Record<string, string>;
}

interface ArtifactDiffLine {
  kind: 'context' | 'add' | 'del';
  oldLine?: number;
  newLine?: number;
  text: string;
}

export interface ArtifactFileDiff {
  path: string;
  status: 'added' | 'removed' | 'modified' | 'binary';
  lines: ArtifactDiffLine[];
  truncated?: boolean;
}

export class ArtifactStoreError extends Error {
  readonly code:
    | 'not_found'
    | 'conflict'
    | 'invalid_content'
    | 'too_large'
    | 'unavailable';

  constructor(code: ArtifactStoreError['code'], message: string) {
    super(message);
    this.name = 'ArtifactStoreError';
    this.code = code;
  }
}

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const VALID_ARTIFACT_ID_RE = /^[a-z2-7]{26}$/;
const META_FILENAME = 'meta.json';
const SECRET_FILENAME = '.secret';
const SHARE_OWNER_KEY_FILENAME = '.share-owner-key';
const MIGRATED_MARKER_FILENAME = '.migrated-v1';

/**
 * Compute the host-only per-Space artifact state directory:
 * `<baseDataDir>/artifact-state/<sha256(normalizedSpaceDir).slice(0,16)>`.
 * Never mounted inside guest VMs.
 */
export function computeHostArtifactStateDir(baseDataDir: string, spaceDir: string): string {
  const norm = normalizeComparablePath(resolve(spaceDir));
  const hash = createHash('sha256').update(norm).digest('hex').slice(0, 16);
  return join(resolve(baseDataDir), 'artifact-state', hash);
}

export function isValidArtifactId(id: string): boolean {
  return VALID_ARTIFACT_ID_RE.test(id);
}

function generateArtifactId(): string {
  const bytes = randomBytes(26);
  let out = '';
  for (let i = 0; i < 26; i += 1) {
    out += BASE32_ALPHABET[bytes[i]! & 31]!;
  }
  return out;
}

export function cleanArtifactRelPath(raw: string, allowIndexHtml = false): string | null {
  const normalized = raw.trim().replace(/\\/g, '/');
  if (!normalized || normalized.startsWith('/') || normalized.includes('\0')) return null;
  if (/^[a-zA-Z]:/.test(normalized)) return null;
  const cleaned = posix.normalize(normalized);
  if (
    !cleaned ||
    cleaned === '.' ||
    cleaned === '..' ||
    cleaned.startsWith('../') ||
    cleaned.startsWith('/')
  ) {
    return null;
  }
  const segs = cleaned.split('/');
  if (segs.some((s) => !s || s === '.' || s === '..' || s.startsWith('_api'))) {
    return null;
  }
  if (!allowIndexHtml && cleaned.toLowerCase() === ARTIFACT_PAGE_FILE) {
    return null;
  }
  return cleaned;
}

function extractHtmlTitle(html: string): string | null {
  const m = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (!m) return null;
  const decoded = m[1]!
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
  return decoded ? decoded.slice(0, 160) : null;
}

function ensureHtmlDocument(rawHtml: string, titleFallback?: string): string {
  const trimmed = rawHtml.trim();
  if (/<!doctype\s+html|<html\b/i.test(trimmed)) {
    return rawHtml;
  }
  const safeTitle = (titleFallback || 'Hi0 Artifact')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  return `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width,initial-scale=1">\n<title>${safeTitle}</title>\n</head>\n<body>\n${rawHtml}\n</body>\n</html>\n`;
}

function normalizeCapabilities(
  raw: ArtifactCapabilities | null | undefined,
  previous?: ArtifactCapabilities,
): ArtifactCapabilities | undefined {
  if (raw === undefined) {
    return previous ? structuredClone(previous) : undefined;
  }
  if (raw === null) {
    return undefined;
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ArtifactStoreError('invalid_content', 'capabilities must be a JSON object.');
  }
  const entries = Object.entries(raw);
  if (entries.length === 0) {
    return undefined;
  }
  const out: ArtifactCapabilities = {};
  for (const [key, val] of entries) {
    const cleanKey = key.trim().toLowerCase();
    if (!cleanKey) continue;
    if (cleanKey === 'permissions') {
      throw new ArtifactStoreError(
        'invalid_content',
        'permissions is built in and must not be declared in capabilities.',
      );
    }
    if (val === false || val === null || val === undefined) continue;
    if (cleanKey === 'backend') {
      if (typeof val !== 'object' || Array.isArray(val)) {
        throw new ArtifactStoreError(
          'invalid_content',
          'capabilities.backend must be an object with { entry, runtime? }.',
        );
      }
      const rec = val as Record<string, unknown>;
      const entry = typeof rec.entry === 'string' ? cleanArtifactRelPath(rec.entry) : null;
      if (!entry) {
        throw new ArtifactStoreError(
          'invalid_content',
          'capabilities.backend.entry must be a valid relative script path (e.g. "server.py").',
        );
      }
      const runtime =
        rec.runtime === 'node' || rec.runtime === 'python'
          ? rec.runtime
          : entry.endsWith('.js') || entry.endsWith('.mjs')
            ? 'node'
            : 'python';
      const idleSleepSec =
        typeof rec.idleSleepSec === 'number' && Number.isFinite(rec.idleSleepSec)
          ? Math.max(30, Math.min(1800, Math.round(rec.idleSleepSec)))
          : 180;
      out.backend = {
        entry,
        runtime,
        idleSleepSec,
        ...(typeof rec.healthPath === 'string' && rec.healthPath.startsWith('/')
          ? { healthPath: rec.healthPath.slice(0, 128) }
          : {}),
      };
      continue;
    }
    out[cleanKey] = val === true ? {} : val;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function atomicWriteFile(filePath: string, data: string | Buffer, mode?: number): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, data, { flag: 'wx', ...(mode ? { mode } : {}) });
    renameSync(tmp, filePath);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Ignore cleanup error
    }
    throw err;
  }
}

function linkOrCopyFile(src: string, dest: string): void {
  mkdirSync(dirname(dest), { recursive: true });
  try {
    linkSync(src, dest);
  } catch {
    copyFileSync(src, dest);
  }
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function sha256FileAsync(filePath: string): Promise<string> {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => {
      hash.update(chunk);
    });
    stream.on('end', () => {
      resolveHash(hash.digest('hex'));
    });
    stream.on('error', rejectHash);
  });
}

async function atomicWriteFileAsync(
  filePath: string,
  data: string | Buffer,
  mode?: number,
): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmp = `${filePath}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, data, { flag: 'wx', ...(mode ? { mode } : {}) });
    await rename(tmp, filePath);
  } catch (err) {
    try {
      await rm(tmp, { force: true });
    } catch {
      // Ignore cleanup error
    }
    throw err;
  }
}

async function linkOrCopyFileAsync(src: string, dest: string): Promise<void> {
  await mkdir(dirname(dest), { recursive: true });
  try {
    await link(src, dest);
  } catch {
    await copyFile(src, dest);
  }
}

const NOFOLLOW_READ_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);

function validateArtifactMetaFilesList(files: unknown): files is string[] {
  if (!Array.isArray(files)) return false;
  for (const entry of files) {
    if (typeof entry !== 'string') return false;
    if (entry.split(/[\\/]/).includes('..')) return false;
    const cleaned = cleanArtifactRelPath(entry, false);
    if (!cleaned || cleaned !== entry) return false;
  }
  return true;
}

function validateLoadedArtifactMeta(parsed: unknown, expectedId: string): parsed is ArtifactMeta {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const rec = parsed as Partial<ArtifactMeta>;
  if (rec.id !== expectedId || !Array.isArray(rec.versions)) return false;
  for (const ver of rec.versions) {
    if (!ver || typeof ver !== 'object' || Array.isArray(ver)) return false;
    if (!Number.isInteger(ver.n) || ver.n < 1) return false;
    if (!validateArtifactMetaFilesList(ver.files)) return false;
  }
  return true;
}

function copyRegularFileNoFollowSync(
  srcPath: string,
  destPath: string,
  maxBytes: number,
  label: string,
): number {
  let srcFd: number;
  let stats: Stats;
  try {
    const opened = safeOpenRegularFileNoFollow(srcPath);
    srcFd = opened.fd;
    stats = opened.stats;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      throw new ArtifactStoreError('not_found', `File "${label}" missing.`);
    }
    if (code === 'ELOOP' || code === 'EISDIR' || code === 'EACCES') {
      throw new ArtifactStoreError(
        'invalid_content',
        `Symbolic link or non-regular file rejected while restoring artifact file: ${label}`,
      );
    }
    throw err;
  }

  let dstFd: number | null = null;
  try {
    if (!stats.isFile()) {
      throw new ArtifactStoreError('invalid_content', `Source path is not a regular file: ${label}`);
    }
    if (stats.size > maxBytes) {
      throw new ArtifactStoreError('too_large', `File "${label}" exceeds ${maxBytes >> 20} MiB limit.`);
    }
    const createFlags =
      fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      fsConstants.O_EXCL |
      (fsConstants.O_NOFOLLOW ?? 0);
    dstFd = openSync(destPath, createFlags, 0o600);
    let total = 0;
    const buf = Buffer.allocUnsafe(64 * 1024);
    while (true) {
      const bytesRead = readSync(srcFd, buf, 0, buf.length, null);
      if (bytesRead <= 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw new ArtifactStoreError('too_large', `File "${label}" exceeds ${maxBytes >> 20} MiB limit.`);
      }
      let written = 0;
      while (written < bytesRead) {
        written += writeSync(dstFd, buf, written, bytesRead - written, null);
      }
    }
    return total;
  } finally {
    if (dstFd !== null) {
      try {
        closeSync(dstFd);
      } catch {
        // Ignore close failure
      }
    }
    try {
      closeSync(srcFd);
    } catch {
      // Ignore close failure
    }
  }
}

async function readRegularFileBoundedNoFollowAsync(
  srcPath: string,
  maxBytes: number,
  label: string,
): Promise<Buffer> {
  const fh = await open(srcPath, NOFOLLOW_READ_FLAGS);
  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      throw new ArtifactStoreError('invalid_content', `Source path is not a regular file: ${label}`);
    }
    if (st.size > maxBytes) {
      throw new ArtifactStoreError('too_large', `File "${label}" exceeds ${maxBytes >> 20} MiB limit.`);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(64 * 1024);
    while (true) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, null);
      if (bytesRead <= 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw new ArtifactStoreError('too_large', `File "${label}" exceeds ${maxBytes >> 20} MiB limit.`);
      }
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    }
    return Buffer.concat(chunks, total);
  } catch (err) {
    if (err instanceof ArtifactStoreError) throw err;
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ELOOP') {
      throw new ArtifactStoreError(
        'invalid_content',
        `Symbolic link rejected while reading artifact file: ${label}`,
      );
    }
    throw err;
  } finally {
    await fh.close();
  }
}

async function copyRegularFileBoundedNoFollowAsync(
  srcPath: string,
  destPath: string,
  maxBytes: number,
  label: string,
): Promise<number> {
  const srcFh = await open(srcPath, NOFOLLOW_READ_FLAGS);
  try {
    const st = await srcFh.stat();
    if (!st.isFile()) {
      throw new ArtifactStoreError('invalid_content', `Source path is not a regular file: ${label}`);
    }
    if (st.size > maxBytes) {
      throw new ArtifactStoreError('too_large', `File "${label}" exceeds ${maxBytes >> 20} MiB limit.`);
    }
    const dstFh = await open(destPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC, 0o600);
    try {
      let total = 0;
      const buf = Buffer.allocUnsafe(64 * 1024);
      while (true) {
        const { bytesRead } = await srcFh.read(buf, 0, buf.length, null);
        if (bytesRead <= 0) break;
        total += bytesRead;
        if (total > maxBytes) {
          throw new ArtifactStoreError('too_large', `File "${label}" exceeds ${maxBytes >> 20} MiB limit.`);
        }
        let written = 0;
        while (written < bytesRead) {
          const res = await dstFh.write(buf, written, bytesRead - written, null);
          written += res.bytesWritten;
        }
      }
      return total;
    } finally {
      await dstFh.close();
    }
  } catch (err) {
    if (err instanceof ArtifactStoreError) throw err;
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ELOOP') {
      throw new ArtifactStoreError(
        'invalid_content',
        `Symbolic link rejected while publishing directory: ${label}`,
      );
    }
    throw err;
  } finally {
    await srcFh.close();
  }
}

type StagedFileEntry =
  | { kind: 'buf'; data: Buffer }
  | { kind: 'link'; srcPath: string; size: number }
  | { kind: 'copy'; srcPath: string; size: number };

interface CachedMetaEntry {
  meta: ArtifactMeta;
  mtimeMs: number;
  size: number;
}

function isLikelyTextBuffer(buf: Buffer): boolean {
  const sample = Math.min(buf.byteLength, 4096);
  for (let i = 0; i < sample; i += 1) {
    if (buf[i] === 0) return false;
  }
  return true;
}

/**
 * Simple bounded Myers-like LCS line diff for version inspection in the Console Diff Drawer.
 */
function diffLines(oldText: string, newText: string): { lines: ArtifactDiffLine[]; truncated: boolean } {
  const a = oldText.replace(/\r\n/g, '\n').split('\n');
  const b = newText.replace(/\r\n/g, '\n').split('\n');
  const MAX_LINES = 600;
  const truncated = a.length > MAX_LINES || b.length > MAX_LINES;
  const aSlice = a.slice(0, MAX_LINES);
  const bSlice = b.slice(0, MAX_LINES);

  const m = aSlice.length;
  const n = bSlice.length;
  // Compact DP table for LCS
  const dp: Uint16Array[] = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      if (aSlice[i] === bSlice[j]) {
        dp[i]![j] = dp[i + 1]![j + 1]! + 1;
      } else {
        dp[i]![j] = dp[i + 1]![j]! >= dp[i]![j + 1]! ? dp[i + 1]![j]! : dp[i]![j + 1]!;
      }
    }
  }

  const out: ArtifactDiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (aSlice[i] === bSlice[j]) {
      out.push({ kind: 'context', oldLine: i + 1, newLine: j + 1, text: aSlice[i]! });
      i += 1;
      j += 1;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      out.push({ kind: 'del', oldLine: i + 1, text: aSlice[i]! });
      i += 1;
    } else {
      out.push({ kind: 'add', newLine: j + 1, text: bSlice[j]! });
      j += 1;
    }
  }
  while (i < m) {
    out.push({ kind: 'del', oldLine: i + 1, text: aSlice[i]! });
    i += 1;
  }
  while (j < n) {
    out.push({ kind: 'add', newLine: j + 1, text: bSlice[j]! });
    j += 1;
  }
  return { lines: out, truncated };
}

export interface ArtifactStoreOptions {
  getSpaceDir: () => string | undefined;
  /** Optional host-only state directory resolver (outside `<spaceDir>`) for `.secret`, `meta.json`, and share secrets. */
  getHostArtifactStateDir?: () => string | undefined;
  /** Optional explicit host-only state directory override (primarily for unit tests). */
  hostStateDir?: string;
  /** Optional safe local file resolver for `pageFromPath` / `{ fromPath }` reads inside workspace/linked roots. */
  resolveAllowedSourceFile?: (rawPath: string) => string | null;
}

/**
 * Immutable, versioned Artifact store whose version content files live under `<spaceDir>/.hi0/artifacts/`,
 * while host-trusted signing secrets (`.secret`) and authoritative manifests (`meta.json`) are persisted
 * exclusively in a host-only state directory outside `<spaceDir>`.
 */
export class ArtifactStore {
  private readonly getSpaceDir: () => string | undefined;
  private readonly getHostArtifactStateDirOption?: () => string | undefined;
  private readonly hostStateDirOverride?: string;
  private readonly resolveAllowedSourceFile?: (rawPath: string) => string | null;
  private lastStampMs = 0;

  constructor(options: ArtifactStoreOptions) {
    this.getSpaceDir = options.getSpaceDir;
    this.getHostArtifactStateDirOption = options.getHostArtifactStateDir;
    this.hostStateDirOverride = options.hostStateDir;
    this.resolveAllowedSourceFile = options.resolveAllowedSourceFile;
    // Perform one-time legacy migration eagerly if Space is already initialized
    // so guest processes cannot race to plant fake legacy files before first access.
    try {
      const hostRoot = this.getHostArtifactStateDir();
      if (hostRoot) {
        this.ensureMigrated(hostRoot);
      }
    } catch {
      // Deferred until first explicit access (e.g. if spaceDir is not ready yet)
    }
  }

  getArtifactsRootDir(): string | null {
    const spaceDir = this.getSpaceDir()?.trim();
    if (!spaceDir) return null;
    const root = resolve(spaceDir, '.hi0', 'artifacts');
    return root;
  }

  getHostArtifactStateDir(): string | null {
    const spaceDir = this.getSpaceDir()?.trim();
    let candidate: string | null = null;
    if (this.hostStateDirOverride?.trim()) {
      candidate = resolve(this.hostStateDirOverride.trim());
    } else if (this.getHostArtifactStateDirOption) {
      const resolvedOpt = this.getHostArtifactStateDirOption()?.trim();
      if (resolvedOpt) {
        candidate = resolve(resolvedOpt);
      }
    }
    if (!candidate) {
      if (!spaceDir) return null;
      const resolvedSpace = resolve(spaceDir);
      const envDataDir = process.env.HI0_DATA_DIR?.trim();
      if (envDataDir) {
        candidate = computeHostArtifactStateDir(envDataDir, resolvedSpace);
      } else if (isPathEqualOrInside(resolvedSpace, resolve(tmpdir()))) {
        candidate = computeHostArtifactStateDir(join(tmpdir(), 'hi0-artifact-state'), resolvedSpace);
      } else {
        candidate = computeHostArtifactStateDir(getDefaultBaseDataDir(), resolvedSpace);
      }
    }
    if (spaceDir && isPathEqualOrInside(candidate, resolve(spaceDir))) {
      throw new ArtifactStoreError(
        'unavailable',
        'Host artifact state directory must be outside the Space workspace directory.',
      );
    }
    return candidate;
  }

  getHostArtifactDir(id: string): string | null {
    if (!isValidArtifactId(id)) return null;
    const hostRoot = this.getHostArtifactStateDir();
    if (!hostRoot) return null;
    return join(hostRoot, id);
  }

  private ensureRootDir(): string {
    const root = this.getArtifactsRootDir();
    if (!root) {
      throw new ArtifactStoreError('unavailable', 'Active Space directory is not initialized.');
    }
    mkdirSync(root, { recursive: true });
    return root;
  }

  private async ensureRootDirAsync(): Promise<string> {
    const root = this.getArtifactsRootDir();
    if (!root) {
      throw new ArtifactStoreError('unavailable', 'Active Space directory is not initialized.');
    }
    await mkdir(root, { recursive: true });
    return root;
  }

  private ensureHostStateDir(): string {
    const hostRoot = this.getHostArtifactStateDir();
    if (!hostRoot) {
      throw new ArtifactStoreError('unavailable', 'Host artifact state directory is not initialized.');
    }
    mkdirSync(hostRoot, { recursive: true, mode: 0o700 });
    try {
      if (process.platform !== 'win32') chmodSync(hostRoot, 0o700);
    } catch {
      // Non-fatal
    }
    this.ensureMigrated(hostRoot);
    return hostRoot;
  }

  private async ensureHostStateDirAsync(): Promise<string> {
    const hostRoot = this.getHostArtifactStateDir();
    if (!hostRoot) {
      throw new ArtifactStoreError('unavailable', 'Host artifact state directory is not initialized.');
    }
    await mkdir(hostRoot, { recursive: true, mode: 0o700 });
    try {
      if (process.platform !== 'win32') await chmod(hostRoot, 0o700);
    } catch {
      // Non-fatal
    }
    await this.ensureMigratedAsync(hostRoot);
    return hostRoot;
  }

  private readonly secretCache = new Map<string, Buffer>();
  private readonly metaCache = new Map<string, CachedMetaEntry>();
  private readonly publishLocks = new Map<string, Promise<void>>();
  private readonly migratedRoots = new Set<string>();
  private metaMutationEpoch = 0;

  private ensureMigrated(hostRoot: string): void {
    if (this.migratedRoots.has(hostRoot)) return;
    const markerPath = join(hostRoot, MIGRATED_MARKER_FILENAME);
    if (existsSync(markerPath)) {
      this.migratedRoots.add(hostRoot);
      return;
    }
    mkdirSync(hostRoot, { recursive: true, mode: 0o700 });
    try {
      if (process.platform !== 'win32') chmodSync(hostRoot, 0o700);
    } catch {
      // Non-fatal
    }

    const legacyRoot = this.resolveSafeArtifactsRootSync();
    if (legacyRoot && existsSync(legacyRoot)) {
      // Rotate any legacy .secret found in <spaceDir>/.hi0/artifacts/.secret (never trust it)
      const legacySecretPath = join(legacyRoot, SECRET_FILENAME);
      if (existsSync(legacySecretPath)) {
        try {
          rmSync(legacySecretPath, { force: true });
        } catch {
          // Non-fatal
        }
        this.writeFreshSecretSync(hostRoot);
      }
      // Remove any legacy public-share owner key in <spaceDir>/.hi0/artifacts/
      const legacyOwnerKeyPath = join(legacyRoot, SHARE_OWNER_KEY_FILENAME);
      if (existsSync(legacyOwnerKeyPath)) {
        try {
          rmSync(legacyOwnerKeyPath, { force: true });
        } catch {
          // Non-fatal
        }
      }
      // Migrate legacy meta.json records into host-only state and remove from <spaceDir>
      try {
        for (const ent of readdirSync(legacyRoot, { withFileTypes: true })) {
          if (ent.isSymbolicLink() || !ent.isDirectory() || !isValidArtifactId(ent.name)) continue;
          const legacyMetaPath = join(legacyRoot, ent.name, META_FILENAME);
          if (!existsSync(legacyMetaPath)) continue;
          try {
            const st = lstatSync(legacyMetaPath);
            if (st.isSymbolicLink() || !st.isFile()) continue;
            const hostMetaPath = join(hostRoot, ent.name, META_FILENAME);
            if (!existsSync(hostMetaPath)) {
              const { data } = safeReadFileNoFollow(legacyMetaPath);
              const parsed: unknown = JSON.parse(data.toString('utf8'));
              if (validateLoadedArtifactMeta(parsed, ent.name)) {
                atomicWriteFile(hostMetaPath, `${JSON.stringify(parsed, null, 2)}\n`, 0o600);
              }
            }
            rmSync(legacyMetaPath, { force: true });
          } catch {
            // Skip malformed legacy meta.json
          }
        }
      } catch {
        // Non-fatal
      }
    }

    try {
      atomicWriteFile(markerPath, '1\n', 0o600);
    } catch {
      // Non-fatal
    }
    this.migratedRoots.add(hostRoot);
  }

  private async ensureMigratedAsync(hostRoot: string): Promise<void> {
    if (this.migratedRoots.has(hostRoot)) return;
    const markerPath = join(hostRoot, MIGRATED_MARKER_FILENAME);
    try {
      await access(markerPath);
      this.migratedRoots.add(hostRoot);
      return;
    } catch {
      // Not yet migrated
    }
    await mkdir(hostRoot, { recursive: true, mode: 0o700 });
    try {
      if (process.platform !== 'win32') await chmod(hostRoot, 0o700);
    } catch {
      // Non-fatal
    }

    const legacyRoot = await this.resolveSafeArtifactsRootAsync();
    if (legacyRoot) {
      let legacyExists = false;
      try {
        await access(legacyRoot);
        legacyExists = true;
      } catch {
        legacyExists = false;
      }
      if (legacyExists) {
        const legacySecretPath = join(legacyRoot, SECRET_FILENAME);
        try {
          await access(legacySecretPath);
          await rm(legacySecretPath, { force: true }).catch(() => undefined);
          await this.writeFreshSecretAsync(hostRoot);
        } catch {
          // No legacy secret
        }
        const legacyOwnerKeyPath = join(legacyRoot, SHARE_OWNER_KEY_FILENAME);
        await rm(legacyOwnerKeyPath, { force: true }).catch(() => undefined);

        try {
          const entries = await readdir(legacyRoot, { withFileTypes: true });
          for (const ent of entries) {
            if (ent.isSymbolicLink() || !ent.isDirectory() || !isValidArtifactId(ent.name)) continue;
            const legacyMetaPath = join(legacyRoot, ent.name, META_FILENAME);
            try {
              const st = await lstat(legacyMetaPath);
              if (st.isSymbolicLink() || !st.isFile()) continue;
              const hostMetaPath = join(hostRoot, ent.name, META_FILENAME);
              let hostMetaExists = false;
              try {
                await access(hostMetaPath);
                hostMetaExists = true;
              } catch {
                hostMetaExists = false;
              }
              if (!hostMetaExists) {
                const { data } = await safeReadFileNoFollowAsync(legacyMetaPath);
                const parsed: unknown = JSON.parse(data.toString('utf8'));
                if (validateLoadedArtifactMeta(parsed, ent.name)) {
                  await atomicWriteFileAsync(hostMetaPath, `${JSON.stringify(parsed, null, 2)}\n`, 0o600);
                }
              }
              await rm(legacyMetaPath, { force: true }).catch(() => undefined);
            } catch {
              // Skip missing or malformed legacy meta.json
            }
          }
        } catch {
          // Non-fatal
        }
      }
    }

    try {
      await atomicWriteFileAsync(markerPath, '1\n', 0o600);
    } catch {
      // Non-fatal
    }
    this.migratedRoots.add(hostRoot);
  }

  private writeFreshSecretSync(hostRoot: string): Buffer {
    const secretPath = join(hostRoot, SECRET_FILENAME);
    const fresh = randomBytes(32);
    atomicWriteFile(secretPath, fresh, 0o600);
    try {
      if (process.platform !== 'win32') chmodSync(secretPath, 0o600);
    } catch {
      // Non-fatal
    }
    this.secretCache.set(hostRoot, fresh);
    return fresh;
  }

  private async writeFreshSecretAsync(hostRoot: string): Promise<Buffer> {
    const secretPath = join(hostRoot, SECRET_FILENAME);
    const fresh = randomBytes(32);
    await atomicWriteFileAsync(secretPath, fresh, 0o600);
    try {
      if (process.platform !== 'win32') await chmod(secretPath, 0o600);
    } catch {
      // Non-fatal
    }
    this.secretCache.set(hostRoot, fresh);
    return fresh;
  }

  private async withArtifactLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.publishLocks.get(id) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate;
    });
    const tail = prev.then(
      () => gate,
      () => gate,
    );
    this.publishLocks.set(id, tail);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (this.publishLocks.get(id) === tail) {
        this.publishLocks.delete(id);
      }
    }
  }

  private getCachedMetaEntry(artDir: string): CachedMetaEntry | undefined {
    const cached = this.metaCache.get(artDir);
    if (!cached) return undefined;
    this.metaCache.delete(artDir);
    this.metaCache.set(artDir, cached);
    return cached;
  }

  private setCachedMeta(artDir: string, meta: ArtifactMeta, mtimeMs: number, size: number): void {
    if (this.metaCache.has(artDir)) {
      this.metaCache.delete(artDir);
    } else if (this.metaCache.size >= MAX_META_CACHE_ENTRIES) {
      const oldestKey = this.metaCache.keys().next().value;
      if (oldestKey !== undefined) this.metaCache.delete(oldestKey);
    }
    this.metaCache.set(artDir, { meta, mtimeMs, size });
  }

  private invalidateCachedMeta(artDir: string): void {
    this.metaCache.delete(artDir);
  }

  /** Clear all cached artifact metadata (e.g. after external bulk restore on disk). */
  invalidateCache(): void {
    this.metaMutationEpoch += 1;
    this.metaCache.clear();
    this.secretCache.clear();
    this.migratedRoots.clear();
  }

  /** Rotate the host-only HMAC signing secret (e.g. after workspace backup restore or migration). */
  rotateSecret(): Buffer {
    const hostRoot = this.ensureHostStateDir();
    const legacyRoot = this.getArtifactsRootDir();
    if (legacyRoot) {
      try {
        rmSync(join(legacyRoot, SECRET_FILENAME), { force: true });
      } catch {
        // Non-fatal
      }
    }
    return this.writeFreshSecretSync(hostRoot);
  }

  private nextTimestampMs(): number {
    const now = Date.now();
    this.lastStampMs = now > this.lastStampMs ? now : this.lastStampMs + 1;
    return this.lastStampMs;
  }

  private ensureSecret(): Buffer {
    const hostRoot = this.ensureHostStateDir();
    const cached = this.secretCache.get(hostRoot);
    if (cached && cached.byteLength >= 32) {
      return cached;
    }
    const secretPath = join(hostRoot, SECRET_FILENAME);
    if (existsSync(secretPath)) {
      const existing = readFileSync(secretPath);
      if (existing.byteLength >= 32) {
        this.secretCache.set(hostRoot, existing);
        return existing;
      }
    }
    return this.writeFreshSecretSync(hostRoot);
  }

  mintPageToken(artifactId: string): string {
    const secret = this.ensureSecret();
    return createHmac('sha256', secret).update(`page:${artifactId}`).digest('hex');
  }

  verifyPageToken(artifactId: string, candidate: string | null | undefined): boolean {
    if (!isValidArtifactId(artifactId) || typeof candidate !== 'string' || candidate.length !== 64) {
      return false;
    }
    const expected = Buffer.from(this.mintPageToken(artifactId), 'utf8');
    const actual = Buffer.from(candidate, 'utf8');
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  }

  mintShellToken(artifactId: string): string {
    const secret = this.ensureSecret();
    return createHmac('sha256', secret).update(`shell:${artifactId}`).digest('hex');
  }

  verifyShellToken(artifactId: string, candidate: string | null | undefined): boolean {
    if (!isValidArtifactId(artifactId) || typeof candidate !== 'string' || candidate.length !== 64) {
      return false;
    }
    const expected = Buffer.from(this.mintShellToken(artifactId), 'utf8');
    const actual = Buffer.from(candidate, 'utf8');
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  }

  getArtifactDir(id: string): string | null {
    if (!isValidArtifactId(id)) return null;
    const root = this.getArtifactsRootDir();
    if (!root) return null;
    return join(root, id);
  }

  getVersionDir(id: string, version: number): string | null {
    const artDir = this.getArtifactDir(id);
    if (!artDir || !Number.isInteger(version) || version < 1) return null;
    return join(artDir, `v${version}`);
  }

  private resolveSafeArtifactsRootSync(): string | null {
    const spaceDir = this.getSpaceDir()?.trim();
    if (!spaceDir) return null;
    try {
      const spaceReal = realpathCanonical(resolve(spaceDir));
      const artifactsRootFull = join(spaceReal, '.hi0', 'artifacts');
      assertSafeSharedAncestors(spaceReal, artifactsRootFull, false);
      return artifactsRootFull;
    } catch {
      return null;
    }
  }

  private async resolveSafeArtifactsRootAsync(): Promise<string | null> {
    const spaceDir = this.getSpaceDir()?.trim();
    if (!spaceDir) return null;
    try {
      const spaceReal = await realpathCanonicalAsync(resolve(spaceDir));
      const artifactsRootFull = join(spaceReal, '.hi0', 'artifacts');
      await assertSafeSharedAncestorsAsync(spaceReal, artifactsRootFull, false);
      return artifactsRootFull;
    } catch {
      return null;
    }
  }

  private resolveSafeArtifactDirSync(id: string): { rootReal: string; artDirReal: string } | null {
    if (!isValidArtifactId(id)) return null;
    const rootReal = this.resolveSafeArtifactsRootSync();
    if (!rootReal) return null;
    const artDirReal = resolve(rootReal, id);
    if (
      !isPathEqualOrInside(artDirReal, rootReal) ||
      normalizeComparablePath(artDirReal) === normalizeComparablePath(rootReal)
    ) {
      return null;
    }
    try {
      assertSafeSharedAncestors(rootReal, artDirReal, false);
      return { rootReal, artDirReal };
    } catch {
      return null;
    }
  }

  private async resolveSafeArtifactDirAsync(
    id: string,
  ): Promise<{ rootReal: string; artDirReal: string } | null> {
    if (!isValidArtifactId(id)) return null;
    const rootReal = await this.resolveSafeArtifactsRootAsync();
    if (!rootReal) return null;
    const artDirReal = resolve(rootReal, id);
    if (
      !isPathEqualOrInside(artDirReal, rootReal) ||
      normalizeComparablePath(artDirReal) === normalizeComparablePath(rootReal)
    ) {
      return null;
    }
    try {
      await assertSafeSharedAncestorsAsync(rootReal, artDirReal, false);
      return { rootReal, artDirReal };
    } catch {
      return null;
    }
  }

  hasThumbnail(id: string): boolean {
    const safe = this.resolveSafeArtifactDirSync(id);
    if (!safe) return false;
    try {
      const lst = lstatSync(join(safe.artDirReal, THUMB_FILENAME));
      return !lst.isSymbolicLink() && lst.isFile();
    } catch {
      return false;
    }
  }

  readThumbnail(id: string): { data: Buffer; mtimeMs: number } | null {
    const safe = this.resolveSafeArtifactDirSync(id);
    if (!safe) return null;
    const thumbPath = join(safe.artDirReal, THUMB_FILENAME);
    try {
      const { data, stats } = safeReadFileNoFollow(thumbPath, {
        failIfLargerThan: MAX_ARTIFACT_THUMB_BYTES,
      });
      if (!stats.isFile() || data.byteLength <= 0 || data.byteLength > MAX_ARTIFACT_THUMB_BYTES) {
        return null;
      }
      return { data, mtimeMs: stats.mtimeMs };
    } catch {
      return null;
    }
  }

  writeThumbnail(id: string, data: Buffer): boolean {
    const artDir = this.getArtifactDir(id);
    if (!artDir || !existsSync(artDir)) return false;
    if (!Buffer.isBuffer(data) || data.byteLength === 0 || data.byteLength > MAX_ARTIFACT_THUMB_BYTES) {
      return false;
    }
    try {
      atomicWriteFile(join(artDir, THUMB_FILENAME), data);
      return true;
    } catch {
      return false;
    }
  }

  async writeThumbnailAsync(id: string, data: Buffer): Promise<boolean> {
    const artDir = this.getArtifactDir(id);
    if (!artDir) return false;
    if (!Buffer.isBuffer(data) || data.byteLength === 0 || data.byteLength > MAX_ARTIFACT_THUMB_BYTES) {
      return false;
    }
    try {
      const st = await stat(artDir);
      if (!st.isDirectory()) return false;
      await atomicWriteFileAsync(join(artDir, THUMB_FILENAME), data);
      return true;
    } catch {
      return false;
    }
  }

  clearThumbnail(id: string): void {
    const artDir = this.getArtifactDir(id);
    if (!artDir) return;
    try {
      rmSync(join(artDir, THUMB_FILENAME), { force: true });
    } catch {
      // Non-fatal
    }
  }

  private async clearThumbnailAsync(id: string): Promise<void> {
    const artDir = this.getArtifactDir(id);
    if (!artDir) return;
    try {
      await rm(join(artDir, THUMB_FILENAME), { force: true });
    } catch {
      // Non-fatal
    }
  }

  get(id: string): ArtifactMeta | null {
    const hostRoot = this.getHostArtifactStateDir();
    if (!hostRoot || !isValidArtifactId(id)) return null;
    this.ensureMigrated(hostRoot);
    const hostArtDir = join(hostRoot, id);
    if (!this.resolveSafeArtifactDirSync(id)) {
      this.invalidateCachedMeta(hostArtDir);
      return null;
    }
    const metaPath = join(hostArtDir, META_FILENAME);
    let lst: Stats;
    try {
      lst = lstatSync(metaPath);
      if (lst.isSymbolicLink() || !lst.isFile()) {
        this.invalidateCachedMeta(hostArtDir);
        return null;
      }
    } catch {
      this.invalidateCachedMeta(hostArtDir);
      return null;
    }
    const cached = this.getCachedMetaEntry(hostArtDir);
    if (cached && cached.mtimeMs === lst.mtimeMs && cached.size === lst.size) {
      return cached.meta;
    }
    try {
      const { data, stats } = safeReadFileNoFollow(metaPath);
      const parsed: unknown = JSON.parse(data.toString('utf8'));
      if (!validateLoadedArtifactMeta(parsed, id)) {
        this.invalidateCachedMeta(hostArtDir);
        return null;
      }
      this.setCachedMeta(hostArtDir, parsed, stats.mtimeMs, stats.size);
      return parsed;
    } catch {
      this.invalidateCachedMeta(hostArtDir);
      return null;
    }
  }

  async getAsync(id: string): Promise<ArtifactMeta | null> {
    const hostRoot = this.getHostArtifactStateDir();
    if (!hostRoot || !isValidArtifactId(id)) return null;
    await this.ensureMigratedAsync(hostRoot);
    const hostArtDir = join(hostRoot, id);
    const epochBefore = this.metaMutationEpoch;
    const safe = await this.resolveSafeArtifactDirAsync(id);
    if (!safe) {
      if (this.metaMutationEpoch === epochBefore) {
        this.invalidateCachedMeta(hostArtDir);
      }
      return null;
    }
    const metaPath = join(hostArtDir, META_FILENAME);
    let lst: Stats;
    try {
      lst = await lstat(metaPath);
      if (lst.isSymbolicLink() || !lst.isFile()) {
        if (this.metaMutationEpoch === epochBefore) {
          this.invalidateCachedMeta(hostArtDir);
        }
        return null;
      }
    } catch {
      if (this.metaMutationEpoch === epochBefore) {
        this.invalidateCachedMeta(hostArtDir);
      }
      return null;
    }
    const cached = this.getCachedMetaEntry(hostArtDir);
    if (cached && cached.mtimeMs === lst.mtimeMs && cached.size === lst.size) {
      return cached.meta;
    }
    try {
      const { data, stats } = await safeReadFileNoFollowAsync(metaPath);
      const parsed: unknown = JSON.parse(data.toString('utf8'));
      if (!validateLoadedArtifactMeta(parsed, id)) {
        if (this.metaMutationEpoch === epochBefore) {
          this.invalidateCachedMeta(hostArtDir);
        }
        return null;
      }
      if (this.metaMutationEpoch === epochBefore) {
        this.setCachedMeta(hostArtDir, parsed, stats.mtimeMs, stats.size);
      }
      return parsed;
    } catch {
      if (this.metaMutationEpoch === epochBefore) {
        this.invalidateCachedMeta(hostArtDir);
      }
      return null;
    }
  }

  getLatestVersion(meta: ArtifactMeta): ArtifactVersionRecord | null {
    if (!meta.versions.length) return null;
    return meta.versions[meta.versions.length - 1] ?? null;
  }

  getVersion(meta: ArtifactMeta, n?: number): ArtifactVersionRecord | null {
    if (!n || n <= 0) return this.getLatestVersion(meta);
    return meta.versions.find((v) => v.n === n) ?? null;
  }

  listAllIds(): string[] {
    const hostRoot = this.getHostArtifactStateDir();
    if (!hostRoot) return [];
    this.ensureMigrated(hostRoot);
    if (!existsSync(hostRoot)) return [];
    const ids: string[] = [];
    for (const ent of readdirSync(hostRoot, { withFileTypes: true })) {
      if (ent.isDirectory() && isValidArtifactId(ent.name)) {
        ids.push(ent.name);
      }
    }
    return ids;
  }

  private filterAndSortList(
    items: ArtifactMeta[],
    options?: {
      query?: string;
      scope?: 'all' | 'pinned' | 'archived';
      folder?: string;
      limit?: number;
    },
  ): ArtifactMeta[] {
    const q = (options?.query ?? '').trim().toLowerCase();
    const scope = options?.scope ?? 'all';
    const folder = options?.folder?.trim();

    let filtered = items.filter((item) => {
      if (scope === 'archived') return Boolean(item.archived);
      if (scope === 'pinned') return Boolean(item.pinned) && !item.archived;
      if (item.archived) return false;
      return true;
    });

    if (folder) {
      filtered = filtered.filter((item) => (item.folder ?? '') === folder);
    }

    if (q) {
      filtered = filtered.filter((item) => {
        const hay = `${item.id} ${item.title} ${item.description ?? ''} ${item.folder ?? ''}`.toLowerCase();
        return hay.includes(q);
      });
    }

    filtered.sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
      return a.id.localeCompare(b.id);
    });

    const limit = Math.max(1, Math.min(200, options?.limit ?? 100));
    return filtered.slice(0, limit);
  }

  list(options?: {
    query?: string;
    scope?: 'all' | 'pinned' | 'archived';
    folder?: string;
    limit?: number;
  }): ArtifactMeta[] {
    const hostRoot = this.getHostArtifactStateDir();
    if (!hostRoot) return [];
    this.ensureMigrated(hostRoot);
    if (!existsSync(hostRoot)) return [];

    const items: ArtifactMeta[] = [];
    for (const ent of readdirSync(hostRoot, { withFileTypes: true })) {
      if (!ent.isDirectory() || !isValidArtifactId(ent.name)) continue;
      const meta = this.get(ent.name);
      if (meta) items.push(meta);
    }

    return this.filterAndSortList(items, options);
  }

  async listAsync(options?: {
    query?: string;
    scope?: 'all' | 'pinned' | 'archived';
    folder?: string;
    limit?: number;
  }): Promise<ArtifactMeta[]> {
    const hostRoot = this.getHostArtifactStateDir();
    if (!hostRoot) return [];
    await this.ensureMigratedAsync(hostRoot);

    let entries: import('node:fs').Dirent[];
    try {
      entries = await readdir(hostRoot, { withFileTypes: true });
    } catch {
      return [];
    }

    const ids: string[] = [];
    for (const ent of entries) {
      if (ent.isDirectory() && isValidArtifactId(ent.name)) {
        ids.push(ent.name);
      }
    }

    const metas = await Promise.all(ids.map((id) => this.getAsync(id)));
    const items: ArtifactMeta[] = [];
    for (const meta of metas) {
      if (meta) items.push(meta);
    }

    return this.filterAndSortList(items, options);
  }

  async openVersionFileAsync(
    id: string,
    versionNum: number | undefined,
    relPath: string,
    knownMeta?: ArtifactMeta,
  ): Promise<
    | { ok: true; handle: FileHandle; absPath: string; size: number; version: ArtifactVersionRecord }
    | { ok: false; error: string }
  > {
    const meta = knownMeta ?? (await this.getAsync(id));
    if (!meta) return { ok: false, error: 'Artifact not found' };
    const ver = this.getVersion(meta, versionNum);
    if (!ver) return { ok: false, error: 'Artifact version not found' };

    const clean = cleanArtifactRelPath(relPath, true);
    if (!clean) return { ok: false, error: 'Invalid artifact file path' };
    const vDir = this.getVersionDir(id, ver.n);
    if (!vDir) return { ok: false, error: 'Version directory unavailable' };

    const safe = await this.resolveSafeArtifactDirAsync(id);
    if (!safe) return { ok: false, error: 'Path escapes version directory' };

    const vDirReal = resolve(safe.artDirReal, `v${ver.n}`);
    const full = resolve(vDirReal, clean);
    if (
      !isPathEqualOrInside(full, vDirReal) ||
      normalizeComparablePath(full) === normalizeComparablePath(vDirReal)
    ) {
      return { ok: false, error: 'Path escapes version directory' };
    }

    const parentDir = dirname(full);
    try {
      await assertSafeSharedAncestorsAsync(safe.rootReal, parentDir, false);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        return { ok: false, error: `File not found in v${ver.n}: ${clean}` };
      }
      if (code === 'ELOOP' || code === 'ENOTDIR') {
        return { ok: false, error: 'Not a regular file' };
      }
      return { ok: false, error: 'Path escapes version directory' };
    }

    let handle: FileHandle;
    let stats: Stats;
    try {
      const opened = await safeOpenRegularFileNoFollowAsync(full);
      handle = opened.handle;
      stats = opened.stats;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        return { ok: false, error: `File not found in v${ver.n}: ${clean}` };
      }
      if (code === 'ELOOP' || code === 'EISDIR' || code === 'ENOTDIR') {
        return { ok: false, error: 'Not a regular file' };
      }
      return { ok: false, error: 'Path escapes version directory' };
    }

    try {
      await assertSafeSharedAncestorsAsync(safe.rootReal, parentDir, false);
      const realParent = await realpathCanonicalAsync(parentDir);
      if (!isPathEqualOrInside(realParent, vDirReal)) {
        throw Object.assign(new Error('Version file parent escapes version directory'), { code: 'EACCES' });
      }
    } catch (err) {
      try {
        await handle.close();
      } catch {
        // Ignore close failure
      }
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        return { ok: false, error: `File not found in v${ver.n}: ${clean}` };
      }
      if (code === 'ELOOP' || code === 'ENOTDIR') {
        return { ok: false, error: 'Not a regular file' };
      }
      return { ok: false, error: 'Path escapes version directory' };
    }

    const abs = resolve(vDir, clean);
    return { ok: true, handle, absPath: abs, size: stats.size, version: ver };
  }

  async resolveVersionFileAsync(
    id: string,
    versionNum: number | undefined,
    relPath: string,
    knownMeta?: ArtifactMeta,
  ): Promise<
    | { ok: true; absPath: string; size: number; version: ArtifactVersionRecord }
    | { ok: false; error: string }
  > {
    const opened = await this.openVersionFileAsync(id, versionNum, relPath, knownMeta);
    if (!opened.ok) return opened;
    try {
      return {
        ok: true,
        absPath: opened.absPath,
        size: opened.size,
        version: opened.version,
      };
    } finally {
      await opened.handle.close().catch(() => {});
    }
  }

  async readVersionFileAsync(
    id: string,
    versionNum: number | undefined,
    relPath: string,
    knownMeta?: ArtifactMeta,
  ): Promise<
    | { ok: true; data: Buffer; absPath: string; version: ArtifactVersionRecord }
    | { ok: false; error: string }
  > {
    const opened = await this.openVersionFileAsync(id, versionNum, relPath, knownMeta);
    if (!opened.ok) return opened;
    try {
      const data = await opened.handle.readFile();
      return { ok: true, data, absPath: opened.absPath, version: opened.version };
    } catch {
      return { ok: false, error: `File not found in v${opened.version.n}: ${relPath}` };
    } finally {
      await opened.handle.close().catch(() => {});
    }
  }

  readVersionFile(
    id: string,
    versionNum: number | undefined,
    relPath: string,
  ): { ok: true; data: Buffer; absPath: string; version: ArtifactVersionRecord } | { ok: false; error: string } {
    const meta = this.get(id);
    if (!meta) return { ok: false, error: 'Artifact not found' };
    const ver = this.getVersion(meta, versionNum);
    if (!ver) return { ok: false, error: 'Artifact version not found' };

    const clean = cleanArtifactRelPath(relPath, true);
    if (!clean) return { ok: false, error: 'Invalid artifact file path' };
    const vDir = this.getVersionDir(id, ver.n);
    if (!vDir) return { ok: false, error: 'Version directory unavailable' };

    const safe = this.resolveSafeArtifactDirSync(id);
    if (!safe) return { ok: false, error: 'Path escapes version directory' };

    const vDirReal = resolve(safe.artDirReal, `v${ver.n}`);
    const full = resolve(vDirReal, clean);
    if (
      !isPathEqualOrInside(full, vDirReal) ||
      normalizeComparablePath(full) === normalizeComparablePath(vDirReal)
    ) {
      return { ok: false, error: 'Path escapes version directory' };
    }

    const parentDir = dirname(full);
    try {
      assertSafeSharedAncestors(safe.rootReal, parentDir, false);
      const realParent = realpathCanonical(parentDir);
      if (!isPathEqualOrInside(realParent, vDirReal)) {
        return { ok: false, error: 'Path escapes version directory' };
      }
      const { data } = safeReadFileNoFollow(full);
      const abs = resolve(vDir, clean);
      return { ok: true, data, absPath: abs, version: ver };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        return { ok: false, error: `File not found in v${ver.n}: ${clean}` };
      }
      if (code === 'ELOOP' || code === 'EISDIR' || code === 'ENOTDIR') {
        return { ok: false, error: 'Not a regular file' };
      }
      return { ok: false, error: 'Path escapes version directory' };
    }
  }

  private resolveExternalFile(rawPath: string): Buffer {
    if (!this.resolveAllowedSourceFile) {
      throw new ArtifactStoreError('invalid_content', 'Local file reading is disabled.');
    }
    const resolved = this.resolveAllowedSourceFile(rawPath);
    if (!resolved || !existsSync(resolved)) {
      throw new ArtifactStoreError('not_found', `Source file not found or forbidden: ${rawPath}`);
    }
    const st = statSync(resolved);
    if (!st.isFile()) {
      throw new ArtifactStoreError('invalid_content', `Source path is not a regular file: ${rawPath}`);
    }
    if (st.size > MAX_ARTIFACT_FILE_BYTES) {
      throw new ArtifactStoreError('too_large', `Source file exceeds ${MAX_ARTIFACT_FILE_BYTES >> 20} MiB.`);
    }
    return readFileSync(resolved);
  }

  private resolveExternalDirectory(rawPath: string): Map<string, Buffer> {
    if (!this.resolveAllowedSourceFile) {
      throw new ArtifactStoreError('invalid_content', 'Local directory publishing is disabled.');
    }
    const resolved = this.resolveAllowedSourceFile(rawPath);
    if (!resolved || !existsSync(resolved)) {
      throw new ArtifactStoreError('not_found', `Source directory not found or forbidden: ${rawPath}`);
    }
    const rootLstat = lstatSync(resolved);
    if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
      throw new ArtifactStoreError('invalid_content', `Source path is not a regular directory: ${rawPath}`);
    }

    const collected = new Map<string, Buffer>();
    let totalBytes = 0;

    const walk = (absDir: string, relPrefix: string) => {
      for (const ent of readdirSync(absDir, { withFileTypes: true })) {
        if (DIR_PUBLISH_IGNORED_NAMES.has(ent.name)) continue;
        const absChild = join(absDir, ent.name);
        const st = lstatSync(absChild);
        if (st.isSymbolicLink()) {
          throw new ArtifactStoreError(
            'invalid_content',
            `Symbolic link rejected while publishing directory: ${relPrefix ? `${relPrefix}/${ent.name}` : ent.name}`,
          );
        }
        const relPath = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
        if (st.isDirectory()) {
          walk(absChild, relPath);
          continue;
        }
        if (!st.isFile()) continue;
        const allowIndex = relPath.toLowerCase() === ARTIFACT_PAGE_FILE;
        const clean = cleanArtifactRelPath(relPath, allowIndex);
        if (!clean) {
          throw new ArtifactStoreError('invalid_content', `Invalid file path in directory: "${relPath}".`);
        }
        if (collected.size > MAX_ARTIFACT_FILES) {
          throw new ArtifactStoreError(
            'invalid_content',
            `Directory exceeds maximum ${MAX_ARTIFACT_FILES} files.`,
          );
        }
        if (st.size > MAX_ARTIFACT_FILE_BYTES) {
          throw new ArtifactStoreError(
            'too_large',
            `File "${clean}" exceeds ${MAX_ARTIFACT_FILE_BYTES >> 20} MiB limit.`,
          );
        }
        totalBytes += st.size;
        if (totalBytes > MAX_ARTIFACT_VERSION_BYTES) {
          throw new ArtifactStoreError(
            'too_large',
            `Directory total size exceeds ${MAX_ARTIFACT_VERSION_BYTES >> 20} MiB limit.`,
          );
        }
        collected.set(clean, readFileSync(absChild));
      }
    };

    walk(resolved, '');
    if (!collected.has(ARTIFACT_PAGE_FILE)) {
      throw new ArtifactStoreError(
        'invalid_content',
        `Directory "${rawPath}" must contain a root "${ARTIFACT_PAGE_FILE}".`,
      );
    }
    return collected;
  }

  private async resolveExternalFileAsync(rawPath: string): Promise<Buffer> {
    if (!this.resolveAllowedSourceFile) {
      throw new ArtifactStoreError('invalid_content', 'Local file reading is disabled.');
    }
    const resolved = this.resolveAllowedSourceFile(rawPath);
    if (!resolved) {
      throw new ArtifactStoreError('not_found', `Source file not found or forbidden: ${rawPath}`);
    }
    let st: Stats;
    try {
      st = await stat(resolved);
    } catch {
      throw new ArtifactStoreError('not_found', `Source file not found or forbidden: ${rawPath}`);
    }
    if (!st.isFile()) {
      throw new ArtifactStoreError('invalid_content', `Source path is not a regular file: ${rawPath}`);
    }
    if (st.size > MAX_ARTIFACT_FILE_BYTES) {
      throw new ArtifactStoreError('too_large', `Source file exceeds ${MAX_ARTIFACT_FILE_BYTES >> 20} MiB.`);
    }
    return readFile(resolved);
  }

  private async resolveExternalDirectoryAsync(
    rawPath: string,
  ): Promise<Map<string, { srcPath: string; size: number }>> {
    if (!this.resolveAllowedSourceFile) {
      throw new ArtifactStoreError('invalid_content', 'Local directory publishing is disabled.');
    }
    const resolved = this.resolveAllowedSourceFile(rawPath);
    if (!resolved) {
      throw new ArtifactStoreError('not_found', `Source directory not found or forbidden: ${rawPath}`);
    }
    let rootLstat: Stats;
    try {
      rootLstat = await lstat(resolved);
    } catch {
      throw new ArtifactStoreError('not_found', `Source directory not found or forbidden: ${rawPath}`);
    }
    if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
      throw new ArtifactStoreError('invalid_content', `Source path is not a regular directory: ${rawPath}`);
    }

    const collected = new Map<string, { srcPath: string; size: number }>();
    let totalBytes = 0;

    // Breadth-first traversal with bounded concurrency (ASYNC_FS_CONCURRENCY = 16)
    let pendingDirs: Array<{ absDir: string; relPrefix: string }> = [
      { absDir: resolved, relPrefix: '' },
    ];

    while (pendingDirs.length > 0) {
      const currentBatch = pendingDirs;
      pendingDirs = [];
      const childChecks: Array<{ absChild: string; relPath: string }> = [];

      await runWithConcurrency(currentBatch, ASYNC_FS_CONCURRENCY, async ({ absDir, relPrefix }) => {
        const entries = await readdir(absDir, { withFileTypes: true });
        for (const ent of entries) {
          if (DIR_PUBLISH_IGNORED_NAMES.has(ent.name)) continue;
          const absChild = join(absDir, ent.name);
          const relPath = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
          childChecks.push({ absChild, relPath });
        }
      });

      await runWithConcurrency(childChecks, ASYNC_FS_CONCURRENCY, async ({ absChild, relPath }) => {
        const st = await lstat(absChild);
        if (st.isSymbolicLink()) {
          throw new ArtifactStoreError(
            'invalid_content',
            `Symbolic link rejected while publishing directory: ${relPath}`,
          );
        }
        if (st.isDirectory()) {
          pendingDirs.push({ absDir: absChild, relPrefix: relPath });
          return;
        }
        if (!st.isFile()) return;
        const allowIndex = relPath.toLowerCase() === ARTIFACT_PAGE_FILE;
        const clean = cleanArtifactRelPath(relPath, allowIndex);
        if (!clean) {
          throw new ArtifactStoreError('invalid_content', `Invalid file path in directory: "${relPath}".`);
        }
        if (collected.size > MAX_ARTIFACT_FILES) {
          throw new ArtifactStoreError(
            'invalid_content',
            `Directory exceeds maximum ${MAX_ARTIFACT_FILES} files.`,
          );
        }
        if (st.size > MAX_ARTIFACT_FILE_BYTES) {
          throw new ArtifactStoreError(
            'too_large',
            `File "${clean}" exceeds ${MAX_ARTIFACT_FILE_BYTES >> 20} MiB limit.`,
          );
        }
        totalBytes += st.size;
        if (totalBytes > MAX_ARTIFACT_VERSION_BYTES) {
          throw new ArtifactStoreError(
            'too_large',
            `Directory total size exceeds ${MAX_ARTIFACT_VERSION_BYTES >> 20} MiB limit.`,
          );
        }
        collected.set(clean, { srcPath: absChild, size: st.size });
      });
    }

    if (!collected.has(ARTIFACT_PAGE_FILE)) {
      throw new ArtifactStoreError(
        'invalid_content',
        `Directory "${rawPath}" must contain a root "${ARTIFACT_PAGE_FILE}".`,
      );
    }
    return collected;
  }

  updateMetadata(
    id: string,
    patch: {
      title?: string;
      description?: string;
      icon?: string;
      folder?: string | null;
      pinned?: boolean;
      archived?: boolean;
    },
  ): ArtifactMeta {
    const meta = this.get(id);
    if (!meta) {
      throw new ArtifactStoreError('not_found', `Artifact "${id}" not found.`);
    }
    const next: ArtifactMeta = {
      ...meta,
      ...(typeof patch.title === 'string' && patch.title.trim()
        ? { title: patch.title.trim().slice(0, 160) }
        : {}),
      ...(typeof patch.description === 'string'
        ? { description: patch.description.trim().slice(0, 1000) || undefined }
        : {}),
      ...(typeof patch.icon === 'string' ? { icon: patch.icon.trim().slice(0, 32) || undefined } : {}),
      ...(patch.folder === null
        ? { folder: undefined }
        : typeof patch.folder === 'string'
          ? { folder: patch.folder.trim().slice(0, 64) || undefined }
          : {}),
      ...(typeof patch.pinned === 'boolean' ? { pinned: patch.pinned } : {}),
      ...(typeof patch.archived === 'boolean' ? { archived: patch.archived } : {}),
      updatedAt: this.nextTimestampMs(),
    };
    const hostRoot = this.ensureHostStateDir();
    const hostArtDir = join(hostRoot, id);
    const metaPath = join(hostArtDir, META_FILENAME);
    atomicWriteFile(metaPath, `${JSON.stringify(next, null, 2)}\n`, 0o600);
    this.metaMutationEpoch += 1;
    try {
      const st = statSync(metaPath);
      this.setCachedMeta(hostArtDir, next, st.mtimeMs, st.size);
    } catch {
      this.invalidateCachedMeta(hostArtDir);
    }
    return next;
  }

  async updateMetadataAsync(
    id: string,
    patch: {
      title?: string;
      description?: string;
      icon?: string;
      folder?: string | null;
      pinned?: boolean;
      archived?: boolean;
    },
  ): Promise<ArtifactMeta> {
    return this.withArtifactLock(id, () => this.updateMetadataUnlockedAsync(id, patch));
  }

  private async updateMetadataUnlockedAsync(
    id: string,
    patch: {
      title?: string;
      description?: string;
      icon?: string;
      folder?: string | null;
      pinned?: boolean;
      archived?: boolean;
    },
    knownMeta?: ArtifactMeta,
  ): Promise<ArtifactMeta> {
    const meta = knownMeta ?? (await this.getAsync(id));
    if (!meta) {
      throw new ArtifactStoreError('not_found', `Artifact "${id}" not found.`);
    }
    const next: ArtifactMeta = {
      ...meta,
      ...(typeof patch.title === 'string' && patch.title.trim()
        ? { title: patch.title.trim().slice(0, 160) }
        : {}),
      ...(typeof patch.description === 'string'
        ? { description: patch.description.trim().slice(0, 1000) || undefined }
        : {}),
      ...(typeof patch.icon === 'string' ? { icon: patch.icon.trim().slice(0, 32) || undefined } : {}),
      ...(patch.folder === null
        ? { folder: undefined }
        : typeof patch.folder === 'string'
          ? { folder: patch.folder.trim().slice(0, 64) || undefined }
          : {}),
      ...(typeof patch.pinned === 'boolean' ? { pinned: patch.pinned } : {}),
      ...(typeof patch.archived === 'boolean' ? { archived: patch.archived } : {}),
      updatedAt: this.nextTimestampMs(),
    };
    const hostRoot = await this.ensureHostStateDirAsync();
    const hostArtDir = join(hostRoot, id);
    const metaPath = join(hostArtDir, META_FILENAME);
    await atomicWriteFileAsync(metaPath, `${JSON.stringify(next, null, 2)}\n`, 0o600);
    this.metaMutationEpoch += 1;
    try {
      const st = await stat(metaPath);
      this.setCachedMeta(hostArtDir, next, st.mtimeMs, st.size);
    } catch {
      this.invalidateCachedMeta(hostArtDir);
    }
    return next;
  }

  publish(input: PublishArtifactInput): PublishArtifactResult {
    const allowExternalRefs = input.allowExternalRefs !== false && input.agent !== 'page';
    if (!allowExternalRefs) {
      if (input.dirPath !== undefined) {
        throw new ArtifactStoreError(
          'invalid_content',
          'External directory references (dirPath) are not permitted for this publish request.',
        );
      }
      if (input.pageFromPath !== undefined) {
        throw new ArtifactStoreError(
          'invalid_content',
          'External file references (pageFromPath) are not permitted for this publish request.',
        );
      }
    }

    const root = this.ensureRootDir();
    const isUpdate = Boolean(input.id && input.id.trim());
    let existing: ArtifactMeta | null = null;
    let id: string;

    if (isUpdate) {
      id = input.id!.trim();
      if (!isValidArtifactId(id)) {
        throw new ArtifactStoreError('invalid_content', `Invalid artifact id: "${id}".`);
      }
      existing = this.get(id);
      if (!existing) {
        throw new ArtifactStoreError('not_found', `Artifact "${id}" not found.`);
      }
      const latest = this.getLatestVersion(existing);
      if (
        typeof input.baseVersion === 'number' &&
        latest &&
        input.baseVersion !== latest.n
      ) {
        throw new ArtifactStoreError(
          'conflict',
          `Artifact "${id}" is at v${latest.n}, not baseVersion v${input.baseVersion}. Read latest version before publishing.`,
        );
      }
    } else {
      id = generateArtifactId();
    }

    const prevVer = existing ? this.getLatestVersion(existing) : null;
    const prevDir = existing && prevVer ? this.getVersionDir(id, prevVer.n) : null;

    // Metadata-only update without creating a new version
    const hasContentChange =
      input.html !== undefined ||
      input.tsx !== undefined ||
      input.pageFromPath !== undefined ||
      input.dirPath !== undefined ||
      input.reference !== undefined ||
      (input.files && Object.keys(input.files).length > 0) ||
      (input.edits && input.edits.length > 0) ||
      input.capabilities !== undefined;

    if (existing && prevVer && !hasContentChange) {
      const updatedMeta = this.updateMetadata(id, {
        title: input.title,
        description: input.description,
        icon: input.icon,
        folder: input.folder,
        pinned: input.pinned,
        archived: input.archived,
      });
      return { artifact: updatedMeta, version: prevVer };
    }

    const nextCapabilities = normalizeCapabilities(
      input.capabilities,
      prevVer?.capabilities,
    );

    // Prepare file map for new version
    const nextFiles = new Map<string, { kind: 'buf'; data: Buffer } | { kind: 'link'; srcPath: string; size: number }>();

    // Carry forward previous version's files by default
    if (prevDir && prevVer) {
      const prevIndex = join(prevDir, ARTIFACT_PAGE_FILE);
      if (existsSync(prevIndex)) {
        nextFiles.set(ARTIFACT_PAGE_FILE, {
          kind: 'link',
          srcPath: prevIndex,
          size: statSync(prevIndex).size,
        });
      }
      for (const rel of prevVer.files) {
        const src = join(prevDir, rel);
        if (existsSync(src)) {
          nextFiles.set(rel, { kind: 'link', srcPath: src, size: statSync(src).size });
        }
      }
    }

    let activeTsxSource: string | undefined = prevVer?.tsxSource;
    let tsxSourceMutated = false;

    // Determine main index.html content (or whole built directory)
    if (typeof input.dirPath === 'string' && input.dirPath.trim()) {
      const dirFiles = this.resolveExternalDirectory(input.dirPath.trim());
      nextFiles.clear();
      activeTsxSource = undefined;
      for (const [rel, buf] of dirFiles.entries()) {
        if (rel === ARTIFACT_PAGE_FILE) {
          const doc = ensureHtmlDocument(buf.toString('utf8'), input.title ?? existing?.title);
          nextFiles.set(rel, { kind: 'buf', data: Buffer.from(doc, 'utf8') });
        } else {
          nextFiles.set(rel, { kind: 'buf', data: buf });
        }
      }
    } else if (typeof input.tsx === 'string' && input.tsx.trim()) {
      const tsxRel = cleanArtifactRelPath(input.tsxFilename || 'App.tsx') || 'App.tsx';
      const wrapped = wrapStandaloneReactArtifact({
        filename: tsxRel,
        source: input.tsx,
        title: input.title ?? existing?.title,
        theme: input.theme,
      });
      if (!wrapped.ok) {
        throw new ArtifactStoreError('invalid_content', wrapped.error);
      }
      nextFiles.set(tsxRel, {
        kind: 'buf',
        data: Buffer.from(input.tsx, 'utf8'),
      });
      nextFiles.set(ARTIFACT_PAGE_FILE, {
        kind: 'buf',
        data: Buffer.from(wrapped.html, 'utf8'),
      });
      activeTsxSource = tsxRel;
    } else if (typeof input.html === 'string' && input.html.trim()) {
      const doc = ensureHtmlDocument(input.html, input.title ?? existing?.title);
      nextFiles.set(ARTIFACT_PAGE_FILE, { kind: 'buf', data: Buffer.from(doc, 'utf8') });
      activeTsxSource = undefined;
    } else if (typeof input.pageFromPath === 'string' && input.pageFromPath.trim()) {
      const rawBuf = this.resolveExternalFile(input.pageFromPath);
      const ext = extname(input.pageFromPath).toLowerCase();
      if (ext === '.tsx' || ext === '.jsx') {
        const tsxRel =
          cleanArtifactRelPath(input.tsxFilename || basename(input.pageFromPath)) || 'App.tsx';
        const tsxStr = rawBuf.toString('utf8');
        const wrapped = wrapStandaloneReactArtifact({
          filename: tsxRel,
          source: tsxStr,
          title: input.title ?? existing?.title,
          theme: input.theme,
        });
        if (!wrapped.ok) {
          throw new ArtifactStoreError('invalid_content', wrapped.error);
        }
        nextFiles.set(tsxRel, { kind: 'buf', data: Buffer.from(tsxStr, 'utf8') });
        nextFiles.set(ARTIFACT_PAGE_FILE, { kind: 'buf', data: Buffer.from(wrapped.html, 'utf8') });
        activeTsxSource = tsxRel;
      } else {
        const doc = ensureHtmlDocument(rawBuf.toString('utf8'), input.title ?? existing?.title);
        nextFiles.set(ARTIFACT_PAGE_FILE, { kind: 'buf', data: Buffer.from(doc, 'utf8') });
        activeTsxSource = undefined;
      }
    }

    const shas: Record<string, string> = {};
    let hadIfMatch = false;

    // Write or clear the Dual-Surface `agent.md` reference brief if explicitly specified
    if (input.reference !== undefined) {
      if (input.reference === null || !input.reference.trim()) {
        nextFiles.delete(ARTIFACT_REFERENCE_FILE);
      } else {
        const sanitizedRef = sanitizeAgentReferenceMarkdown(input.reference);
        if (sanitizedRef) {
          nextFiles.set(ARTIFACT_REFERENCE_FILE, {
            kind: 'buf',
            data: Buffer.from(`${sanitizedRef}\n`, 'utf8'),
          });
        } else {
          nextFiles.delete(ARTIFACT_REFERENCE_FILE);
        }
      }
    }

    // Apply `files` updates/deletions
    if (input.files) {
      const backendCap =
        input.agent === 'page' && nextCapabilities?.backend && typeof nextCapabilities.backend === 'object'
          ? (nextCapabilities.backend as ArtifactBackendCapabilityConfig)
          : null;
      const protectedBackendEntry =
        backendCap && typeof backendCap.entry === 'string'
          ? cleanArtifactRelPath(backendCap.entry, true)?.toLowerCase() ?? null
          : null;
      for (const [rawRel, spec] of Object.entries(input.files)) {
        const allowIndex = rawRel.trim().toLowerCase() === ARTIFACT_PAGE_FILE;
        const clean = cleanArtifactRelPath(rawRel, allowIndex);
        if (!clean) {
          throw new ArtifactStoreError('invalid_content', `Invalid file path: "${rawRel}".`);
        }
        if (protectedBackendEntry && clean.toLowerCase() === protectedBackendEntry) {
          throw new ArtifactStoreError(
            'invalid_content',
            'Page cannot modify its own backend handler script.',
          );
        }
        if (spec === null || (typeof spec === 'object' && 'delete' in spec && spec.delete)) {
          if (clean === ARTIFACT_PAGE_FILE) {
            throw new ArtifactStoreError('invalid_content', 'index.html cannot be deleted.');
          }
          nextFiles.delete(clean);
          continue;
        }
        // Guard case-insensitive collisions on macOS/Windows
        for (const existingKey of nextFiles.keys()) {
          if (existingKey !== clean && existingKey.toLowerCase() === clean.toLowerCase()) {
            throw new ArtifactStoreError(
              'invalid_content',
              `Case-colliding filename "${clean}" conflicts with existing "${existingKey}".`,
            );
          }
        }
        let buf: Buffer;
        if (typeof spec === 'string') {
          buf = Buffer.from(spec, 'utf8');
        } else if (typeof spec !== 'object' || Array.isArray(spec)) {
          throw new ArtifactStoreError('invalid_content', `Unsupported file spec for "${clean}".`);
        } else if ('text' in spec) {
          buf = Buffer.from(spec.text, 'utf8');
        } else if ('content' in spec) {
          if (spec.ifMatch !== undefined) {
            hadIfMatch = true;
            const curEntry = nextFiles.get(clean);
            const curSha = curEntry
              ? sha256Hex(curEntry.kind === 'buf' ? curEntry.data : readFileSync(curEntry.srcPath))
              : null;
            if (curSha !== spec.ifMatch) {
              throw new ArtifactStoreError(
                'conflict',
                `ifMatch conflict on "${clean}": expected ${spec.ifMatch ?? 'null'}, actual ${curSha ?? 'null'}.`,
              );
            }
          }
          buf = Buffer.from(spec.content, 'utf8');
        } else if ('base64' in spec) {
          buf = Buffer.from(spec.base64, 'base64');
        } else if ('fromPath' in spec) {
          if (!allowExternalRefs) {
            throw new ArtifactStoreError(
              'invalid_content',
              `External file reference "fromPath" is not permitted for "${clean}".`,
            );
          }
          buf = this.resolveExternalFile(spec.fromPath);
        } else if ('artifact' in spec) {
          if (!allowExternalRefs) {
            throw new ArtifactStoreError(
              'invalid_content',
              `Cross-artifact reference "artifact" is not permitted for "${clean}".`,
            );
          }
          const other = this.readVersionFile(spec.artifact, spec.version, spec.path);
          if (!other.ok) {
            throw new ArtifactStoreError('not_found', other.error);
          }
          buf = other.data;
        } else {
          throw new ArtifactStoreError('invalid_content', `Unsupported file spec for "${clean}".`);
        }
        nextFiles.set(clean, { kind: 'buf', data: buf });
        shas[clean] = sha256Hex(buf);
        if (activeTsxSource && clean === activeTsxSource) {
          tsxSourceMutated = true;
        }
      }
    }

    // Apply targeted search-and-replace `edits` against existing files
    if (input.edits && input.edits.length > 0) {
      for (const edit of input.edits) {
        if (!edit.oldText) {
          throw new ArtifactStoreError('invalid_content', 'Edit oldText must not be empty.');
        }
        let target: string | null;
        if (edit.path) {
          target = cleanArtifactRelPath(edit.path, true);
          if (!target) {
            throw new ArtifactStoreError('invalid_content', `Invalid edit target path: "${edit.path}".`);
          }
        } else if (activeTsxSource && nextFiles.has(activeTsxSource)) {
          const tsxEntry = nextFiles.get(activeTsxSource)!;
          const tsxText =
            tsxEntry.kind === 'buf'
              ? tsxEntry.data.toString('utf8')
              : readFileSync(tsxEntry.srcPath, 'utf8');
          if (tsxText.includes(edit.oldText)) {
            target = activeTsxSource;
          } else {
            const idxEntry = nextFiles.get(ARTIFACT_PAGE_FILE);
            const idxText = idxEntry
              ? idxEntry.kind === 'buf'
                ? idxEntry.data.toString('utf8')
                : readFileSync(idxEntry.srcPath, 'utf8')
              : '';
            target = idxText.includes(edit.oldText) ? ARTIFACT_PAGE_FILE : activeTsxSource;
          }
        } else {
          target = ARTIFACT_PAGE_FILE;
        }
        const entry = nextFiles.get(target);
        if (!entry) {
          throw new ArtifactStoreError('not_found', `Cannot edit missing file "${target}".`);
        }
        const currentText =
          entry.kind === 'buf'
            ? entry.data.toString('utf8')
            : readFileSync(entry.srcPath, 'utf8');
        if (!currentText.includes(edit.oldText)) {
          throw new ArtifactStoreError(
            'conflict',
            `Edit oldText not found in "${target}". Read latest version and retry.`,
          );
        }
        const replaced = edit.replaceAll
          ? currentText.split(edit.oldText).join(edit.newText)
          : currentText.replace(edit.oldText, edit.newText);
        nextFiles.set(target, { kind: 'buf', data: Buffer.from(replaced, 'utf8') });
        if (activeTsxSource && target === activeTsxSource) {
          tsxSourceMutated = true;
        }
      }
    }

    // Recompile `index.html` automatically whenever a TSX artifact's retained source file changed
    if (
      tsxSourceMutated &&
      activeTsxSource &&
      input.html === undefined &&
      input.tsx === undefined
    ) {
      const updatedTsxEntry = nextFiles.get(activeTsxSource);
      if (updatedTsxEntry) {
        const updatedTsxText =
          updatedTsxEntry.kind === 'buf'
            ? updatedTsxEntry.data.toString('utf8')
            : readFileSync(updatedTsxEntry.srcPath, 'utf8');
        const rewrapped = wrapStandaloneReactArtifact({
          filename: activeTsxSource,
          source: updatedTsxText,
          title: input.title ?? existing?.title,
          theme: input.theme,
        });
        if (!rewrapped.ok) {
          throw new ArtifactStoreError('invalid_content', rewrapped.error);
        }
        nextFiles.set(ARTIFACT_PAGE_FILE, {
          kind: 'buf',
          data: Buffer.from(rewrapped.html, 'utf8'),
        });
      }
    }

    const indexEntry = nextFiles.get(ARTIFACT_PAGE_FILE);
    if (!indexEntry) {
      throw new ArtifactStoreError(
        'invalid_content',
        'A new artifact requires html, tsx, pageFromPath, or dirPath.',
      );
    }

    // Enforce size and file count bounds before writing to disk
    const auxCount = nextFiles.size - 1;
    if (auxCount > MAX_ARTIFACT_FILES) {
      throw new ArtifactStoreError(
        'invalid_content',
        `Artifact exceeds maximum ${MAX_ARTIFACT_FILES} supporting files.`,
      );
    }

    let totalSize = 0;
    for (const [rel, entry] of nextFiles.entries()) {
      const sz = entry.kind === 'buf' ? entry.data.byteLength : entry.size;
      const isHtml = rel.toLowerCase().endsWith('.html') || rel.toLowerCase().endsWith('.htm');
      if (isHtml && sz > MAX_ARTIFACT_PAGE_BYTES) {
        throw new ArtifactStoreError(
          'too_large',
          `HTML file "${rel}" exceeds ${MAX_ARTIFACT_PAGE_BYTES >> 20} MiB limit.`,
        );
      }
      if (sz > MAX_ARTIFACT_FILE_BYTES) {
        throw new ArtifactStoreError(
          'too_large',
          `File "${rel}" exceeds ${MAX_ARTIFACT_FILE_BYTES >> 20} MiB limit.`,
        );
      }
      totalSize += sz;
    }
    if (totalSize > MAX_ARTIFACT_VERSION_BYTES) {
      throw new ArtifactStoreError(
        'too_large',
        `Total artifact version size exceeds ${MAX_ARTIFACT_VERSION_BYTES >> 20} MiB.`,
      );
    }

    // Write new immutable version directory atomically
    const nextVersionNum = prevVer ? prevVer.n + 1 : 1;
    const artDir = join(root, id);
    mkdirSync(artDir, { recursive: true });
    const stageDir = join(artDir, `.v${nextVersionNum}-${randomBytes(4).toString('hex')}`);
    const finalDir = join(artDir, `v${nextVersionNum}`);
    mkdirSync(stageDir, { recursive: true });

    try {
      for (const [rel, entry] of nextFiles.entries()) {
        const dest = join(stageDir, rel);
        mkdirSync(dirname(dest), { recursive: true });
        if (entry.kind === 'buf') {
          writeFileSync(dest, entry.data);
        } else {
          linkOrCopyFile(entry.srcPath, dest);
        }
      }
      if (existsSync(finalDir)) {
        rmSync(finalDir, { recursive: true, force: true });
      }
      renameSync(stageDir, finalDir);
    } catch (err) {
      rmSync(stageDir, { recursive: true, force: true });
      throw err;
    }

    const indexHtmlStr =
      indexEntry.kind === 'buf'
        ? indexEntry.data.toString('utf8')
        : readFileSync(indexEntry.srcPath, 'utf8');
    const derivedTitle =
      input.title?.trim().slice(0, 160) ||
      extractHtmlTitle(indexHtmlStr) ||
      existing?.title ||
      'Untitled Artifact';

    const now = this.nextTimestampMs();
    const auxFileList = Array.from(nextFiles.keys())
      .filter((k) => k !== ARTIFACT_PAGE_FILE)
      .sort();

    const versionRec: ArtifactVersionRecord = {
      n: nextVersionNum,
      at: now,
      ...(input.label?.trim() ? { label: input.label.trim().slice(0, 80) } : {}),
      ...(input.agent?.trim() ? { agent: input.agent.trim().slice(0, 64) } : {}),
      files: auxFileList,
      size: totalSize,
      ...(nextCapabilities ? { capabilities: nextCapabilities } : {}),
      title: derivedTitle,
      ...(activeTsxSource && nextFiles.has(activeTsxSource) ? { tsxSource: activeTsxSource } : {}),
      ...(nextFiles.has(ARTIFACT_REFERENCE_FILE) ? { hasReference: true } : {}),
    };

    const nextMeta: ArtifactMeta = {
      id,
      title: derivedTitle,
      ...(input.description !== undefined
        ? { description: input.description.trim().slice(0, 1000) || undefined }
        : existing?.description
          ? { description: existing.description }
          : {}),
      ...(input.icon !== undefined
        ? { icon: input.icon.trim().slice(0, 32) || undefined }
        : existing?.icon
          ? { icon: existing.icon }
          : {}),
      ...(input.folder !== undefined
        ? { folder: input.folder.trim().slice(0, 64) || undefined }
        : existing?.folder
          ? { folder: existing.folder }
          : {}),
      ...(input.pinned !== undefined
        ? { pinned: input.pinned }
        : existing?.pinned
          ? { pinned: existing.pinned }
          : {}),
      ...(input.archived !== undefined
        ? { archived: input.archived }
        : existing?.archived
          ? { archived: existing.archived }
          : {}),
      ...(typeof input.sessionId === 'string' && input.sessionId.trim()
        ? { sessionId: input.sessionId.trim().slice(0, 128) }
        : existing?.sessionId
          ? { sessionId: existing.sessionId }
          : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      versions: [...(existing?.versions ?? []), versionRec],
    };

    const hostRoot = this.ensureHostStateDir();
    const hostArtDir = join(hostRoot, id);
    const metaPath = join(hostArtDir, META_FILENAME);
    atomicWriteFile(metaPath, `${JSON.stringify(nextMeta, null, 2)}\n`, 0o600);
    this.metaMutationEpoch += 1;
    try {
      const st = statSync(metaPath);
      this.setCachedMeta(hostArtDir, nextMeta, st.mtimeMs, st.size);
    } catch {
      this.invalidateCachedMeta(hostArtDir);
    }
    this.clearThumbnail(id);
    return {
      artifact: nextMeta,
      version: versionRec,
      ...(hadIfMatch ? { shas } : {}),
    };
  }

  async publishAsync(input: PublishArtifactInput): Promise<PublishArtifactResult> {
    const allowExternalRefs = input.allowExternalRefs !== false && input.agent !== 'page';
    if (!allowExternalRefs) {
      if (input.dirPath !== undefined) {
        throw new ArtifactStoreError(
          'invalid_content',
          'External directory references (dirPath) are not permitted for this publish request.',
        );
      }
      if (input.pageFromPath !== undefined) {
        throw new ArtifactStoreError(
          'invalid_content',
          'External file references (pageFromPath) are not permitted for this publish request.',
        );
      }
    }

    const root = await this.ensureRootDirAsync();
    const isUpdate = Boolean(input.id && input.id.trim());
    let id: string;
    if (isUpdate) {
      id = input.id!.trim();
      if (!isValidArtifactId(id)) {
        throw new ArtifactStoreError('invalid_content', `Invalid artifact id: "${id}".`);
      }
    } else {
      id = generateArtifactId();
    }

    return this.withArtifactLock(id, () => this.publishUnlockedAsync(input, root, id, isUpdate, allowExternalRefs));
  }

  private async publishUnlockedAsync(
    input: PublishArtifactInput,
    root: string,
    id: string,
    isUpdate: boolean,
    allowExternalRefs: boolean,
  ): Promise<PublishArtifactResult> {
    let existing: ArtifactMeta | null = null;
    if (isUpdate) {
      existing = await this.getAsync(id);
      if (!existing) {
        throw new ArtifactStoreError('not_found', `Artifact "${id}" not found.`);
      }
      const latest = this.getLatestVersion(existing);
      if (
        typeof input.baseVersion === 'number' &&
        latest &&
        input.baseVersion !== latest.n
      ) {
        throw new ArtifactStoreError(
          'conflict',
          `Artifact "${id}" is at v${latest.n}, not baseVersion v${input.baseVersion}. Read latest version before publishing.`,
        );
      }
    }

    const prevVer = existing ? this.getLatestVersion(existing) : null;
    const prevDir = existing && prevVer ? this.getVersionDir(id, prevVer.n) : null;

    // Metadata-only update without creating a new version
    const hasContentChange =
      input.html !== undefined ||
      input.tsx !== undefined ||
      input.pageFromPath !== undefined ||
      input.dirPath !== undefined ||
      input.reference !== undefined ||
      (input.files && Object.keys(input.files).length > 0) ||
      (input.edits && input.edits.length > 0) ||
      input.capabilities !== undefined;

    if (existing && prevVer && !hasContentChange) {
      const updatedMeta = await this.updateMetadataUnlockedAsync(
        id,
        {
          title: input.title,
          description: input.description,
          icon: input.icon,
          folder: input.folder,
          pinned: input.pinned,
          archived: input.archived,
        },
        existing,
      );
      return { artifact: updatedMeta, version: prevVer };
    }

    const nextCapabilities = normalizeCapabilities(
      input.capabilities,
      prevVer?.capabilities,
    );

    // Prepare file map for new version
    const nextFiles = new Map<string, StagedFileEntry>();

    // Carry forward previous version's files by default (skip if dirPath replaces all files)
    const hasDirPath = typeof input.dirPath === 'string' && Boolean(input.dirPath.trim());
    if (prevDir && prevVer && !hasDirPath) {
      const carryPaths = [ARTIFACT_PAGE_FILE, ...prevVer.files];
      await runWithConcurrency(carryPaths, ASYNC_FS_CONCURRENCY, async (rel) => {
        const src = join(prevDir, rel);
        try {
          const st = await lstat(src);
          if (!st.isSymbolicLink() && st.isFile()) {
            nextFiles.set(rel, { kind: 'link', srcPath: src, size: st.size });
          }
        } catch {
          // Skip missing file
        }
      });
    }

    let activeTsxSource: string | undefined = prevVer?.tsxSource;
    let tsxSourceMutated = false;

    // Determine main index.html content (or whole built directory)
    if (hasDirPath) {
      const dirFiles = await this.resolveExternalDirectoryAsync(input.dirPath!.trim());
      nextFiles.clear();
      activeTsxSource = undefined;
      for (const [rel, info] of dirFiles.entries()) {
        if (rel === ARTIFACT_PAGE_FILE) {
          const rawBuf = await readRegularFileBoundedNoFollowAsync(
            info.srcPath,
            MAX_ARTIFACT_PAGE_BYTES,
            rel,
          );
          const doc = ensureHtmlDocument(rawBuf.toString('utf8'), input.title ?? existing?.title);
          nextFiles.set(rel, { kind: 'buf', data: Buffer.from(doc, 'utf8') });
        } else {
          nextFiles.set(rel, { kind: 'copy', srcPath: info.srcPath, size: info.size });
        }
      }
    } else if (typeof input.tsx === 'string' && input.tsx.trim()) {
      const tsxRel = cleanArtifactRelPath(input.tsxFilename || 'App.tsx') || 'App.tsx';
      const wrapped = await wrapStandaloneReactArtifactAsync({
        filename: tsxRel,
        source: input.tsx,
        title: input.title ?? existing?.title,
        theme: input.theme,
      });
      if (!wrapped.ok) {
        throw new ArtifactStoreError('invalid_content', wrapped.error);
      }
      nextFiles.set(tsxRel, {
        kind: 'buf',
        data: Buffer.from(input.tsx, 'utf8'),
      });
      nextFiles.set(ARTIFACT_PAGE_FILE, {
        kind: 'buf',
        data: Buffer.from(wrapped.html, 'utf8'),
      });
      activeTsxSource = tsxRel;
    } else if (typeof input.html === 'string' && input.html.trim()) {
      const doc = ensureHtmlDocument(input.html, input.title ?? existing?.title);
      nextFiles.set(ARTIFACT_PAGE_FILE, { kind: 'buf', data: Buffer.from(doc, 'utf8') });
      activeTsxSource = undefined;
    } else if (typeof input.pageFromPath === 'string' && input.pageFromPath.trim()) {
      const rawBuf = await this.resolveExternalFileAsync(input.pageFromPath);
      const ext = extname(input.pageFromPath).toLowerCase();
      if (ext === '.tsx' || ext === '.jsx') {
        const tsxRel =
          cleanArtifactRelPath(input.tsxFilename || basename(input.pageFromPath)) || 'App.tsx';
        const tsxStr = rawBuf.toString('utf8');
        const wrapped = await wrapStandaloneReactArtifactAsync({
          filename: tsxRel,
          source: tsxStr,
          title: input.title ?? existing?.title,
          theme: input.theme,
        });
        if (!wrapped.ok) {
          throw new ArtifactStoreError('invalid_content', wrapped.error);
        }
        nextFiles.set(tsxRel, { kind: 'buf', data: Buffer.from(tsxStr, 'utf8') });
        nextFiles.set(ARTIFACT_PAGE_FILE, { kind: 'buf', data: Buffer.from(wrapped.html, 'utf8') });
        activeTsxSource = tsxRel;
      } else {
        const doc = ensureHtmlDocument(rawBuf.toString('utf8'), input.title ?? existing?.title);
        nextFiles.set(ARTIFACT_PAGE_FILE, { kind: 'buf', data: Buffer.from(doc, 'utf8') });
        activeTsxSource = undefined;
      }
    }

    const shas: Record<string, string> = {};
    let hadIfMatch = false;

    // Write or clear the Dual-Surface `agent.md` reference brief if explicitly specified
    if (input.reference !== undefined) {
      if (input.reference === null || !input.reference.trim()) {
        nextFiles.delete(ARTIFACT_REFERENCE_FILE);
      } else {
        const sanitizedRef = sanitizeAgentReferenceMarkdown(input.reference);
        if (sanitizedRef) {
          nextFiles.set(ARTIFACT_REFERENCE_FILE, {
            kind: 'buf',
            data: Buffer.from(`${sanitizedRef}\n`, 'utf8'),
          });
        } else {
          nextFiles.delete(ARTIFACT_REFERENCE_FILE);
        }
      }
    }

    // Apply `files` updates/deletions
    if (input.files) {
      const backendCap =
        input.agent === 'page' && nextCapabilities?.backend && typeof nextCapabilities.backend === 'object'
          ? (nextCapabilities.backend as ArtifactBackendCapabilityConfig)
          : null;
      const protectedBackendEntry =
        backendCap && typeof backendCap.entry === 'string'
          ? cleanArtifactRelPath(backendCap.entry, true)?.toLowerCase() ?? null
          : null;
      const needsShas = Object.values(input.files).some(
        (spec) => spec !== null && typeof spec === 'object' && 'content' in spec && spec.ifMatch !== undefined,
      );

      for (const [rawRel, spec] of Object.entries(input.files)) {
        const allowIndex = rawRel.trim().toLowerCase() === ARTIFACT_PAGE_FILE;
        const clean = cleanArtifactRelPath(rawRel, allowIndex);
        if (!clean) {
          throw new ArtifactStoreError('invalid_content', `Invalid file path: "${rawRel}".`);
        }
        if (protectedBackendEntry && clean.toLowerCase() === protectedBackendEntry) {
          throw new ArtifactStoreError(
            'invalid_content',
            'Page cannot modify its own backend handler script.',
          );
        }
        if (spec === null || (typeof spec === 'object' && 'delete' in spec && spec.delete)) {
          if (clean === ARTIFACT_PAGE_FILE) {
            throw new ArtifactStoreError('invalid_content', 'index.html cannot be deleted.');
          }
          nextFiles.delete(clean);
          continue;
        }
        // Guard case-insensitive collisions on macOS/Windows
        for (const existingKey of nextFiles.keys()) {
          if (existingKey !== clean && existingKey.toLowerCase() === clean.toLowerCase()) {
            throw new ArtifactStoreError(
              'invalid_content',
              `Case-colliding filename "${clean}" conflicts with existing "${existingKey}".`,
            );
          }
        }
        if (typeof spec === 'string') {
          const buf = Buffer.from(spec, 'utf8');
          nextFiles.set(clean, { kind: 'buf', data: buf });
          if (needsShas) shas[clean] = sha256Hex(buf);
        } else if (typeof spec !== 'object' || Array.isArray(spec)) {
          throw new ArtifactStoreError('invalid_content', `Unsupported file spec for "${clean}".`);
        } else if ('text' in spec) {
          const buf = Buffer.from(spec.text, 'utf8');
          nextFiles.set(clean, { kind: 'buf', data: buf });
          if (needsShas) shas[clean] = sha256Hex(buf);
        } else if ('content' in spec) {
          if (spec.ifMatch !== undefined) {
            hadIfMatch = true;
            const curEntry = nextFiles.get(clean);
            const curSha = curEntry
              ? curEntry.kind === 'buf'
                ? sha256Hex(curEntry.data)
                : await sha256FileAsync(curEntry.srcPath)
              : null;
            if (curSha !== spec.ifMatch) {
              throw new ArtifactStoreError(
                'conflict',
                `ifMatch conflict on "${clean}": expected ${spec.ifMatch ?? 'null'}, actual ${curSha ?? 'null'}.`,
              );
            }
          }
          const buf = Buffer.from(spec.content, 'utf8');
          nextFiles.set(clean, { kind: 'buf', data: buf });
          if (needsShas) shas[clean] = sha256Hex(buf);
        } else if ('base64' in spec) {
          const buf = Buffer.from(spec.base64, 'base64');
          nextFiles.set(clean, { kind: 'buf', data: buf });
          if (needsShas) shas[clean] = sha256Hex(buf);
        } else if ('fromPath' in spec) {
          if (!allowExternalRefs) {
            throw new ArtifactStoreError(
              'invalid_content',
              `External file reference "fromPath" is not permitted for "${clean}".`,
            );
          }
          const buf = await this.resolveExternalFileAsync(spec.fromPath);
          nextFiles.set(clean, { kind: 'buf', data: buf });
          if (needsShas) shas[clean] = sha256Hex(buf);
        } else if ('artifact' in spec) {
          if (!allowExternalRefs) {
            throw new ArtifactStoreError(
              'invalid_content',
              `Cross-artifact reference "artifact" is not permitted for "${clean}".`,
            );
          }
          const other = await this.resolveVersionFileAsync(spec.artifact, spec.version, spec.path);
          if (!other.ok) {
            throw new ArtifactStoreError('not_found', other.error);
          }
          nextFiles.set(clean, { kind: 'copy', srcPath: other.absPath, size: other.size });
          if (needsShas) shas[clean] = await sha256FileAsync(other.absPath);
        } else {
          throw new ArtifactStoreError('invalid_content', `Unsupported file spec for "${clean}".`);
        }
        if (activeTsxSource && clean === activeTsxSource) {
          tsxSourceMutated = true;
        }
      }
    }

    // Apply targeted search-and-replace `edits` against existing files
    if (input.edits && input.edits.length > 0) {
      for (const edit of input.edits) {
        if (!edit.oldText) {
          throw new ArtifactStoreError('invalid_content', 'Edit oldText must not be empty.');
        }
        let target: string | null;
        if (edit.path) {
          target = cleanArtifactRelPath(edit.path, true);
          if (!target) {
            throw new ArtifactStoreError('invalid_content', `Invalid edit target path: "${edit.path}".`);
          }
        } else if (activeTsxSource && nextFiles.has(activeTsxSource)) {
          const tsxEntry = nextFiles.get(activeTsxSource)!;
          const tsxText =
            tsxEntry.kind === 'buf'
              ? tsxEntry.data.toString('utf8')
              : await readFile(tsxEntry.srcPath, 'utf8');
          if (tsxText.includes(edit.oldText)) {
            target = activeTsxSource;
          } else {
            const idxEntry = nextFiles.get(ARTIFACT_PAGE_FILE);
            const idxText = idxEntry
              ? idxEntry.kind === 'buf'
                ? idxEntry.data.toString('utf8')
                : await readFile(idxEntry.srcPath, 'utf8')
              : '';
            target = idxText.includes(edit.oldText) ? ARTIFACT_PAGE_FILE : activeTsxSource;
          }
        } else {
          target = ARTIFACT_PAGE_FILE;
        }
        const entry = nextFiles.get(target);
        if (!entry) {
          throw new ArtifactStoreError('not_found', `Cannot edit missing file "${target}".`);
        }
        const currentText =
          entry.kind === 'buf'
            ? entry.data.toString('utf8')
            : await readFile(entry.srcPath, 'utf8');
        if (!currentText.includes(edit.oldText)) {
          throw new ArtifactStoreError(
            'conflict',
            `Edit oldText not found in "${target}". Read latest version and retry.`,
          );
        }
        const replaced = edit.replaceAll
          ? currentText.split(edit.oldText).join(edit.newText)
          : currentText.replace(edit.oldText, edit.newText);
        nextFiles.set(target, { kind: 'buf', data: Buffer.from(replaced, 'utf8') });
        if (activeTsxSource && target === activeTsxSource) {
          tsxSourceMutated = true;
        }
      }
    }

    // Recompile `index.html` automatically whenever a TSX artifact's retained source file changed
    if (
      tsxSourceMutated &&
      activeTsxSource &&
      input.html === undefined &&
      input.tsx === undefined
    ) {
      const updatedTsxEntry = nextFiles.get(activeTsxSource);
      if (updatedTsxEntry) {
        const updatedTsxText =
          updatedTsxEntry.kind === 'buf'
            ? updatedTsxEntry.data.toString('utf8')
            : await readFile(updatedTsxEntry.srcPath, 'utf8');
        const rewrapped = await wrapStandaloneReactArtifactAsync({
          filename: activeTsxSource,
          source: updatedTsxText,
          title: input.title ?? existing?.title,
          theme: input.theme,
        });
        if (!rewrapped.ok) {
          throw new ArtifactStoreError('invalid_content', rewrapped.error);
        }
        nextFiles.set(ARTIFACT_PAGE_FILE, {
          kind: 'buf',
          data: Buffer.from(rewrapped.html, 'utf8'),
        });
      }
    }

    const indexEntry = nextFiles.get(ARTIFACT_PAGE_FILE);
    if (!indexEntry) {
      throw new ArtifactStoreError(
        'invalid_content',
        'A new artifact requires html, tsx, pageFromPath, or dirPath.',
      );
    }

    // Enforce size and file count bounds before writing to disk
    const auxCount = nextFiles.size - 1;
    if (auxCount > MAX_ARTIFACT_FILES) {
      throw new ArtifactStoreError(
        'invalid_content',
        `Artifact exceeds maximum ${MAX_ARTIFACT_FILES} supporting files.`,
      );
    }

    let totalSize = 0;
    for (const [rel, entry] of nextFiles.entries()) {
      const sz = entry.kind === 'buf' ? entry.data.byteLength : entry.size;
      const isHtml = rel.toLowerCase().endsWith('.html') || rel.toLowerCase().endsWith('.htm');
      if (isHtml && sz > MAX_ARTIFACT_PAGE_BYTES) {
        throw new ArtifactStoreError(
          'too_large',
          `HTML file "${rel}" exceeds ${MAX_ARTIFACT_PAGE_BYTES >> 20} MiB limit.`,
        );
      }
      if (sz > MAX_ARTIFACT_FILE_BYTES) {
        throw new ArtifactStoreError(
          'too_large',
          `File "${rel}" exceeds ${MAX_ARTIFACT_FILE_BYTES >> 20} MiB limit.`,
        );
      }
      totalSize += sz;
    }
    if (totalSize > MAX_ARTIFACT_VERSION_BYTES) {
      throw new ArtifactStoreError(
        'too_large',
        `Total artifact version size exceeds ${MAX_ARTIFACT_VERSION_BYTES >> 20} MiB.`,
      );
    }

    // Write new immutable version directory atomically with bounded concurrency
    const nextVersionNum = prevVer ? prevVer.n + 1 : 1;
    const artDir = join(root, id);
    await mkdir(artDir, { recursive: true });
    const stageDir = join(artDir, `.v${nextVersionNum}-${randomBytes(4).toString('hex')}`);
    const finalDir = join(artDir, `v${nextVersionNum}`);
    await mkdir(stageDir, { recursive: true });

    let actualTotalSize = 0;
    try {
      const stagedItems = Array.from(nextFiles.entries());
      await runWithConcurrency(stagedItems, ASYNC_FS_CONCURRENCY, async ([rel, entry]) => {
        const dest = join(stageDir, rel);
        await mkdir(dirname(dest), { recursive: true });
        if (entry.kind === 'buf') {
          await writeFile(dest, entry.data);
          actualTotalSize += entry.data.byteLength;
        } else if (entry.kind === 'link') {
          await linkOrCopyFileAsync(entry.srcPath, dest);
          actualTotalSize += entry.size;
        } else {
          const copied = await copyRegularFileBoundedNoFollowAsync(
            entry.srcPath,
            dest,
            MAX_ARTIFACT_FILE_BYTES,
            rel,
          );
          actualTotalSize += copied;
        }
        if (actualTotalSize > MAX_ARTIFACT_VERSION_BYTES) {
          throw new ArtifactStoreError(
            'too_large',
            `Total artifact version size exceeds ${MAX_ARTIFACT_VERSION_BYTES >> 20} MiB.`,
          );
        }
      });
      await rm(finalDir, { recursive: true, force: true });
      await rename(stageDir, finalDir);
    } catch (err) {
      await rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
      throw err;
    }
    totalSize = actualTotalSize;

    const indexHtmlStr =
      indexEntry.kind === 'buf'
        ? indexEntry.data.toString('utf8')
        : await readFile(indexEntry.srcPath, 'utf8');
    const derivedTitle =
      input.title?.trim().slice(0, 160) ||
      extractHtmlTitle(indexHtmlStr) ||
      existing?.title ||
      'Untitled Artifact';

    const now = this.nextTimestampMs();
    const auxFileList = Array.from(nextFiles.keys())
      .filter((k) => k !== ARTIFACT_PAGE_FILE)
      .sort();

    const versionRec: ArtifactVersionRecord = {
      n: nextVersionNum,
      at: now,
      ...(input.label?.trim() ? { label: input.label.trim().slice(0, 80) } : {}),
      ...(input.agent?.trim() ? { agent: input.agent.trim().slice(0, 64) } : {}),
      files: auxFileList,
      size: totalSize,
      ...(nextCapabilities ? { capabilities: nextCapabilities } : {}),
      title: derivedTitle,
      ...(activeTsxSource && nextFiles.has(activeTsxSource) ? { tsxSource: activeTsxSource } : {}),
      ...(nextFiles.has(ARTIFACT_REFERENCE_FILE) ? { hasReference: true } : {}),
    };

    const nextMeta: ArtifactMeta = {
      id,
      title: derivedTitle,
      ...(input.description !== undefined
        ? { description: input.description.trim().slice(0, 1000) || undefined }
        : existing?.description
          ? { description: existing.description }
          : {}),
      ...(input.icon !== undefined
        ? { icon: input.icon.trim().slice(0, 32) || undefined }
        : existing?.icon
          ? { icon: existing.icon }
          : {}),
      ...(input.folder !== undefined
        ? { folder: input.folder.trim().slice(0, 64) || undefined }
        : existing?.folder
          ? { folder: existing.folder }
          : {}),
      ...(input.pinned !== undefined
        ? { pinned: input.pinned }
        : existing?.pinned
          ? { pinned: existing.pinned }
          : {}),
      ...(input.archived !== undefined
        ? { archived: input.archived }
        : existing?.archived
          ? { archived: existing.archived }
          : {}),
      ...(typeof input.sessionId === 'string' && input.sessionId.trim()
        ? { sessionId: input.sessionId.trim().slice(0, 128) }
        : existing?.sessionId
          ? { sessionId: existing.sessionId }
          : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      versions: [...(existing?.versions ?? []), versionRec],
    };

    const hostRoot = await this.ensureHostStateDirAsync();
    const hostArtDir = join(hostRoot, id);
    const metaPath = join(hostArtDir, META_FILENAME);
    await atomicWriteFileAsync(metaPath, `${JSON.stringify(nextMeta, null, 2)}\n`, 0o600);
    this.metaMutationEpoch += 1;
    try {
      const st = await stat(metaPath);
      this.setCachedMeta(hostArtDir, nextMeta, st.mtimeMs, st.size);
    } catch {
      this.invalidateCachedMeta(hostArtDir);
    }
    await this.clearThumbnailAsync(id);
    return {
      artifact: nextMeta,
      version: versionRec,
      ...(hadIfMatch ? { shas } : {}),
    };
  }

  duplicate(id: string, newTitle?: string): PublishArtifactResult {
    const meta = this.get(id);
    if (!meta) throw new ArtifactStoreError('not_found', `Artifact "${id}" not found.`);
    const latest = this.getLatestVersion(meta);
    if (!latest) throw new ArtifactStoreError('not_found', `Artifact "${id}" has no versions.`);

    const pageRes = this.readVersionFile(id, latest.n, ARTIFACT_PAGE_FILE);
    if (!pageRes.ok) throw new ArtifactStoreError('not_found', pageRes.error);

    const files: Record<string, ArtifactFileSpec> = {};
    for (const rel of latest.files) {
      files[rel] = { artifact: id, path: rel, version: latest.n };
    }
    return this.publish({
      title: newTitle?.trim() || `${meta.title} (Copy)`,
      description: meta.description,
      icon: meta.icon,
      folder: meta.folder,
      html: pageRes.data.toString('utf8'),
      files,
      capabilities: latest.capabilities,
      agent: latest.agent,
      label: `Duplicated from ${id}@v${latest.n}`,
    });
  }

  restoreVersion(
    id: string,
    targetVersion: number,
    options?: { agent?: string; label?: string },
  ): PublishArtifactResult {
    const meta = this.get(id);
    if (!meta) throw new ArtifactStoreError('not_found', `Artifact "${id}" not found.`);
    const latest = this.getLatestVersion(meta);
    if (!latest) throw new ArtifactStoreError('not_found', `Artifact "${id}" has no versions.`);
    if (!Number.isInteger(targetVersion) || targetVersion <= 0) {
      throw new ArtifactStoreError(
        'not_found',
        `Version v${targetVersion} not found for artifact "${id}".`,
      );
    }
    const target = meta.versions.find((v) => v.n === targetVersion);
    if (!target) {
      throw new ArtifactStoreError(
        'not_found',
        `Version v${targetVersion} not found for artifact "${id}".`,
      );
    }

    // Idempotent when target is already the latest version
    if (target.n === latest.n) {
      return { artifact: meta, version: latest };
    }

    const artDir = this.getArtifactDir(id);
    const safe = this.resolveSafeArtifactDirSync(id);
    if (!artDir || !safe) {
      throw new ArtifactStoreError('not_found', `Artifact "${id}" not found.`);
    }
    const srcDirReal = resolve(safe.artDirReal, `v${target.n}`);
    try {
      assertSafeSharedAncestors(safe.rootReal, srcDirReal, false);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        throw new ArtifactStoreError(
          'not_found',
          `Version directory v${target.n} missing for artifact "${id}".`,
        );
      }
      throw new ArtifactStoreError(
        'invalid_content',
        `Version directory v${target.n} is not a safe directory for artifact "${id}".`,
      );
    }

    const validatedFiles: string[] = [];
    for (const rawRel of target.files) {
      if (typeof rawRel !== 'string' || rawRel.split(/[\\/]/).includes('..')) {
        throw new ArtifactStoreError(
          'invalid_content',
          `Invalid file path in version v${target.n} metadata for artifact "${id}".`,
        );
      }
      const clean = cleanArtifactRelPath(rawRel, false);
      if (!clean || clean !== rawRel) {
        throw new ArtifactStoreError(
          'invalid_content',
          `Invalid file path "${rawRel}" in version v${target.n} metadata for artifact "${id}".`,
        );
      }
      validatedFiles.push(clean);
    }
    const relPaths = [ARTIFACT_PAGE_FILE, ...validatedFiles];

    const sources: Array<{ rel: string; srcPath: string }> = [];
    for (const rel of relPaths) {
      const srcFull = resolve(srcDirReal, rel);
      if (
        !isPathEqualOrInside(srcFull, srcDirReal) ||
        normalizeComparablePath(srcFull) === normalizeComparablePath(srcDirReal)
      ) {
        throw new ArtifactStoreError(
          'invalid_content',
          `File "${rel}" escapes version directory v${target.n} of artifact "${id}".`,
        );
      }
      const srcParent = dirname(srcFull);
      try {
        assertSafeSharedAncestors(safe.rootReal, srcParent, false);
        const realParent = realpathCanonical(srcParent);
        if (!isPathEqualOrInside(realParent, srcDirReal)) {
          throw Object.assign(new Error('Source parent escapes version directory'), { code: 'EACCES' });
        }
        const lst = lstatSync(srcFull);
        if (lst.isSymbolicLink() || !lst.isFile()) {
          throw Object.assign(new Error('Source file is a symbolic link or not a regular file'), {
            code: 'ELOOP',
          });
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT') {
          throw new ArtifactStoreError(
            'not_found',
            `File "${rel}" missing in version v${target.n} of artifact "${id}".`,
          );
        }
        throw new ArtifactStoreError(
          'invalid_content',
          `Unsafe or symlinked file "${rel}" rejected in version v${target.n} of artifact "${id}".`,
        );
      }
      sources.push({ rel, srcPath: srcFull });
    }

    const nextVersionNum = latest.n + 1;
    const stageDir = resolve(safe.artDirReal, `.v${nextVersionNum}-${randomBytes(4).toString('hex')}`);
    const finalDir = resolve(safe.artDirReal, `v${nextVersionNum}`);
    mkdirSync(stageDir, { mode: 0o755 });
    const stageDirReal = realpathCanonical(stageDir);

    let totalSize = 0;
    try {
      for (const { rel, srcPath } of sources) {
        const destFull = resolve(stageDirReal, rel);
        if (
          !isPathEqualOrInside(destFull, stageDirReal) ||
          normalizeComparablePath(destFull) === normalizeComparablePath(stageDirReal)
        ) {
          throw new ArtifactStoreError(
            'invalid_content',
            `Destination "${rel}" escapes staging directory for artifact "${id}".`,
          );
        }
        assertSafeSharedAncestors(stageDirReal, dirname(destFull), true);
        assertSafeSharedAncestors(safe.rootReal, dirname(srcPath), false);
        const copied = copyRegularFileNoFollowSync(srcPath, destFull, MAX_ARTIFACT_FILE_BYTES, rel);
        totalSize += copied;
        if (totalSize > MAX_ARTIFACT_VERSION_BYTES) {
          throw new ArtifactStoreError(
            'too_large',
            `Restored version exceeds ${MAX_ARTIFACT_VERSION_BYTES >> 20} MiB limit.`,
          );
        }
      }
      assertSafeSharedAncestors(safe.rootReal, safe.artDirReal, false);
      if (existsSync(finalDir)) {
        rmSync(finalDir, { recursive: true, force: true });
      }
      renameSync(stageDirReal, finalDir);
    } catch (err) {
      rmSync(stageDir, { recursive: true, force: true });
      throw err;
    }

    const now = this.nextTimestampMs();
    const restoredTitle = target.title?.trim().slice(0, 160) || meta.title;
    const restoredLabel =
      options?.label?.trim().slice(0, 80) || `Restored from v${target.n}`;
    const restoredAgent = options?.agent?.trim().slice(0, 64);

    const versionRec: ArtifactVersionRecord = {
      n: nextVersionNum,
      at: now,
      label: restoredLabel,
      ...(restoredAgent ? { agent: restoredAgent } : {}),
      files: [...target.files],
      size: totalSize,
      ...(target.capabilities ? { capabilities: structuredClone(target.capabilities) } : {}),
      title: restoredTitle,
      ...(target.tsxSource && target.files.includes(target.tsxSource)
        ? { tsxSource: target.tsxSource }
        : {}),
      ...(target.hasReference || target.files.includes(ARTIFACT_REFERENCE_FILE)
        ? { hasReference: true }
        : {}),
    };

    const nextMeta: ArtifactMeta = {
      ...meta,
      title: restoredTitle,
      updatedAt: now,
      versions: [...meta.versions, versionRec],
    };

    const hostRoot = this.ensureHostStateDir();
    const hostArtDir = join(hostRoot, id);
    const metaPath = join(hostArtDir, META_FILENAME);
    atomicWriteFile(metaPath, `${JSON.stringify(nextMeta, null, 2)}\n`, 0o600);
    this.metaMutationEpoch += 1;
    try {
      const st = statSync(metaPath);
      this.setCachedMeta(hostArtDir, nextMeta, st.mtimeMs, st.size);
    } catch {
      this.invalidateCachedMeta(hostArtDir);
    }
    this.clearThumbnail(id);
    return {
      artifact: nextMeta,
      version: versionRec,
    };
  }

  async restoreVersionAsync(
    id: string,
    targetVersion: number,
    options?: { agent?: string; label?: string },
  ): Promise<PublishArtifactResult> {
    return this.withArtifactLock(id, async () => this.restoreVersion(id, targetVersion, options));
  }

  async duplicateAsync(id: string, newTitle?: string): Promise<PublishArtifactResult> {
    const meta = await this.getAsync(id);
    if (!meta) throw new ArtifactStoreError('not_found', `Artifact "${id}" not found.`);
    const latest = this.getLatestVersion(meta);
    if (!latest) throw new ArtifactStoreError('not_found', `Artifact "${id}" has no versions.`);

    const pageRes = await this.readVersionFileAsync(id, latest.n, ARTIFACT_PAGE_FILE, meta);
    if (!pageRes.ok) throw new ArtifactStoreError('not_found', pageRes.error);

    const files: Record<string, ArtifactFileSpec> = {};
    for (const rel of latest.files) {
      files[rel] = { artifact: id, path: rel, version: latest.n };
    }
    return this.publishAsync({
      title: newTitle?.trim() || `${meta.title} (Copy)`,
      description: meta.description,
      icon: meta.icon,
      folder: meta.folder,
      html: pageRes.data.toString('utf8'),
      files,
      capabilities: latest.capabilities,
      agent: latest.agent,
      label: `Duplicated from ${id}@v${latest.n}`,
    });
  }

  async deleteAsync(id: string): Promise<boolean> {
    return this.withArtifactLock(id, async () => this.delete(id));
  }

  delete(id: string): boolean {
    if (!isValidArtifactId(id)) return false;
    const artDir = this.getArtifactDir(id);
    const hostArtDir = this.getHostArtifactDir(id);
    if (!artDir && !hostArtDir) return false;
    this.metaMutationEpoch += 1;
    if (hostArtDir) {
      this.invalidateCachedMeta(hostArtDir);
    }
    let deleted = false;
    if (hostArtDir && existsSync(hostArtDir)) {
      rmSync(hostArtDir, { recursive: true, force: true });
      deleted = true;
    }
    if (artDir && existsSync(artDir)) {
      rmSync(artDir, { recursive: true, force: true });
      deleted = true;
    }
    return deleted;
  }

  listVersionSources(
    id: string,
    versionNum?: number,
  ): Array<{ path: string; size: number; isText: boolean; content?: string }> {
    const meta = this.get(id);
    if (!meta) throw new ArtifactStoreError('not_found', `Artifact "${id}" not found.`);
    const ver = this.getVersion(meta, versionNum);
    if (!ver) throw new ArtifactStoreError('not_found', 'Version not found.');

    const restFiles = ver.files.filter(
      (f) => f !== ver.tsxSource && f !== ARTIFACT_REFERENCE_FILE,
    );
    const hasRefFile = ver.files.includes(ARTIFACT_REFERENCE_FILE);
    const orderedAux = ver.tsxSource && ver.files.includes(ver.tsxSource)
      ? [
          ver.tsxSource,
          ARTIFACT_PAGE_FILE,
          ...(hasRefFile ? [ARTIFACT_REFERENCE_FILE] : []),
          ...restFiles,
        ]
      : [
          ARTIFACT_PAGE_FILE,
          ...(hasRefFile ? [ARTIFACT_REFERENCE_FILE] : []),
          ...restFiles,
        ];
    return orderedAux.map((rel) => {
      const read = this.readVersionFile(id, ver.n, rel);
      if (!read.ok) return { path: rel, size: 0, isText: false };
      const isText = isLikelyTextBuffer(read.data) && read.data.byteLength <= 512 * 1024;
      return {
        path: rel,
        size: read.data.byteLength,
        isText,
        ...(isText ? { content: read.data.toString('utf8') } : {}),
      };
    });
  }

  diffVersions(id: string, fromVersion: number, toVersion: number): ArtifactFileDiff[] {
    const meta = this.get(id);
    if (!meta) throw new ArtifactStoreError('not_found', `Artifact "${id}" not found.`);
    const vFrom = this.getVersion(meta, fromVersion);
    const vTo = this.getVersion(meta, toVersion);
    if (!vFrom || !vTo) {
      throw new ArtifactStoreError('not_found', 'Requested version does not exist.');
    }

    const fromPaths = new Set([ARTIFACT_PAGE_FILE, ...vFrom.files]);
    const toPaths = new Set([ARTIFACT_PAGE_FILE, ...vTo.files]);
    const union = Array.from(new Set([...fromPaths, ...toPaths])).sort();
    const diffs: ArtifactFileDiff[] = [];

    for (const rel of union) {
      const oldRead = fromPaths.has(rel) ? this.readVersionFile(id, vFrom.n, rel) : null;
      const newRead = toPaths.has(rel) ? this.readVersionFile(id, vTo.n, rel) : null;
      const oldBuf = oldRead && oldRead.ok ? oldRead.data : null;
      const newBuf = newRead && newRead.ok ? newRead.data : null;

      if (oldBuf && newBuf && oldBuf.equals(newBuf)) continue;
      if ((oldBuf && !isLikelyTextBuffer(oldBuf)) || (newBuf && !isLikelyTextBuffer(newBuf))) {
        diffs.push({ path: rel, status: 'binary', lines: [] });
        continue;
      }

      const oldText = oldBuf ? oldBuf.toString('utf8') : '';
      const newText = newBuf ? newBuf.toString('utf8') : '';
      const { lines, truncated } = diffLines(oldText, newText);
      const status: ArtifactFileDiff['status'] = !oldBuf
        ? 'added'
        : !newBuf
          ? 'removed'
          : 'modified';
      diffs.push({ path: rel, status, lines, ...(truncated ? { truncated: true } : {}) });
    }
    return diffs;
  }
}
