import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  type BigIntStats,
  constants as fsConstants,
  createReadStream,
  lstatSync,
  type Stats,
  statSync,
} from 'node:fs';
import {
  lstat as lstatAsync,
  open as openAsync,
  realpath as realpathAsync,
  stat as statAsync,
  type FileHandle,
} from 'node:fs/promises';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join, resolve } from 'node:path';
import { pipeline, Transform } from 'node:stream';
import {
  COMPAT_ARTIFACT_LIBS_PREFIX,
  HI0_ARTIFACT_LIBS_PREFIX,
  readArtifactLib,
} from './artifacts/artifact-libs.js';
import { listenServerSafely } from './emitter-lifecycle.js';
import {
  isPathEqualOrInside,
  normalizeComparablePath,
  realpathCanonical,
} from './platform.js';

export const SPACE_PREVIEW_ROUTE_PREFIX = '/preview/';
export const LEGACY_SPACE_PREVIEW_ROUTE_PREFIX = '/api/space-preview/';
export const SPACE_PREVIEW_NEW_TAB_PATH = '/new-tab';
const MAX_SPACE_PREVIEW_FILE_BYTES = 20 * 1024 * 1024;
const SPACE_PREVIEW_TOKEN_BYTES = 24;
const SPACE_PREVIEW_TOKEN_RE = /^[a-f0-9]{48}$/;
const MAX_SCOPED_PREVIEW_GRANTS = 256;
/** Strict 26-char lowercase base32 per-artifact loopback Secure Context subdomain host (`<id>.a.localhost`). */
const ARTIFACT_SUBDOMAIN_HOST_RE = /^([a-z2-7]{26})\.a\.localhost$/;

function parseArtifactSubdomainHostname(hostname: string): string | null {
  const m = ARTIFACT_SUBDOMAIN_HOST_RE.exec(hostname.trim().toLowerCase());
  return m ? m[1]! : null;
}

function parseArtifactIdFromPathname(rawPathname: string): string | null {
  if (!rawPathname.startsWith('/a/')) return null;
  const rest = rawPathname.slice('/a/'.length);
  const slash = rest.indexOf('/');
  const ref = slash >= 0 ? rest.slice(0, slash) : rest;
  const at = ref.indexOf('@');
  const id = at >= 0 ? ref.slice(0, at) : ref;
  return /^[a-z2-7]{26}$/.test(id) ? id : null;
}

const SPACE_PREVIEW_HTML_EXTENSIONS = new Set(['.html', '.htm', '.xhtml']);
const QUICKLOOK_ESCAPE_BRIDGE_BUF = Buffer.from(
  '\n<script>(function(){window.addEventListener("keydown",function(e){if(e.key==="Escape"&&!e.defaultPrevented&&window.parent&&window.parent!==window){try{window.parent.postMessage({type:"hi0-quicklook-escape"},"*")}catch(_){}}},false);})();</script>',
  'utf8',
);

/**
 * Strict extension -> safe MIME type allowlist for controlled read-only Space previews
 * (Host Browser HTML previews and isolated-origin QuickLook HTML/SVG/PDF/text/media previews).
 * Source code, shell scripts, env/secret files, keys, databases, archives, and extensionless
 * files are intentionally excluded and rejected with HTTP 403.
 */
const SPACE_PREVIEW_MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.xhtml': 'application/xhtml+xml; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.markdown': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.tsv': 'text/tab-separated-values; charset=utf-8',
  '.pdf': 'application/pdf',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
};

function normalizeBaseMimeType(mimeType: string): string {
  return (mimeType.split(';', 1)[0] ?? '').trim().toLowerCase();
}

function isTextHtmlMimeType(mimeType: string): boolean {
  return normalizeBaseMimeType(mimeType) === 'text/html';
}

function isHtmlOrXhtmlMimeType(mimeType: string): boolean {
  const base = normalizeBaseMimeType(mimeType);
  return base === 'text/html' || base === 'application/xhtml+xml';
}

function isActiveXmlOrSvgMimeType(mimeType: string): boolean {
  const base = normalizeBaseMimeType(mimeType);
  return base === 'image/svg+xml' || base === 'application/xml';
}

const BLOCKED_SENSITIVE_BASENAMES = new Set([
  'credentials.json',
  'secret.json',
  'secrets.json',
  'auth.json',
  'token.json',
  'tokens.json',
  'key.json',
  'keys.json',
  'service-account.json',
]);

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const FORBIDDEN_RAW_SEGMENT_RE = /%00|%2e|%2f|%5c|\\/i;

/**
 * Extract the raw pathname from an HTTP request-target or full URL WITHOUT
 * letting `new URL()` silently collapse `..` path traversal segments.
 */
function extractRawUrlPathname(rawUrl: string): string | null {
  if (typeof rawUrl !== 'string' || !rawUrl) return null;
  if (CONTROL_CHAR_RE.test(rawUrl) || rawUrl.includes('\\')) return null;
  let pathPart = rawUrl;
  if (/^https?:\/\//i.test(pathPart)) {
    const schemeEnd = pathPart.indexOf('://') + 3;
    const slashIdx = pathPart.indexOf('/', schemeEnd);
    pathPart = slashIdx >= 0 ? pathPart.slice(slashIdx) : '/';
  }
  const queryIdx = pathPart.search(/[?#]/);
  return queryIdx >= 0 ? pathPart.slice(0, queryIdx) : pathPart;
}

export type ValidatePreviewSegmentsResult =
  | { ok: true; segments: string[]; mimeType: string; ext: string }
  | { ok: false; status: number; error: string };

/**
 * Validate raw URL path segments for a Space preview file request:
 * - Rejects empty segments (`//` or trailing `/`), `.`, `..`, percent-encoded traversal (`%2e`, `%2f`, `%5c`, `%00`)
 * - Rejects ALL dotfiles and hidden directories (`.env`, `.git`, `.hi0`, `.ssh`, `.npmrc`, etc.)
 * - Rejects trailing dots/whitespace (Windows path-canonicalization bypass guard)
 * - Rejects sensitive JSON credential filenames and any non-allowlisted extension
 */
export function validatePreviewRelSegments(
  rawSegments: readonly string[],
  options?: { requireHtml?: boolean },
): ValidatePreviewSegmentsResult {
  if (!Array.isArray(rawSegments) || rawSegments.length === 0) {
    return { ok: false, status: 403, error: 'Preview file path is required' };
  }

  const decodedSegments: string[] = [];
  for (const rawSeg of rawSegments) {
    if (!rawSeg || rawSeg === '.' || rawSeg === '..') {
      return { ok: false, status: 403, error: 'Forbidden path segment' };
    }
    if (CONTROL_CHAR_RE.test(rawSeg) || FORBIDDEN_RAW_SEGMENT_RE.test(rawSeg)) {
      return { ok: false, status: 403, error: 'Forbidden encoded traversal or control character' };
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSeg);
    } catch {
      return { ok: false, status: 400, error: 'Malformed percent-encoding in preview path' };
    }
    if (
      !decoded ||
      decoded === '.' ||
      decoded === '..' ||
      decoded.startsWith('.') ||
      decoded.endsWith('.') ||
      /\s$/.test(decoded) ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      CONTROL_CHAR_RE.test(decoded)
    ) {
      return { ok: false, status: 403, error: 'Forbidden dotfile or path segment' };
    }
    decodedSegments.push(decoded);
  }

  const leaf = decodedSegments[decodedSegments.length - 1]!;
  const leafLower = leaf.toLowerCase();
  if (BLOCKED_SENSITIVE_BASENAMES.has(leafLower)) {
    return { ok: false, status: 403, error: 'Sensitive file blocked from Space preview' };
  }

  const ext = extname(leafLower);
  if (!ext || ext === leafLower) {
    return { ok: false, status: 403, error: 'Extensionless files are not permitted in Space preview' };
  }
  if (options?.requireHtml && !SPACE_PREVIEW_HTML_EXTENSIONS.has(ext)) {
    return { ok: false, status: 403, error: 'Space preview entry point must be an HTML file' };
  }
  const mimeType = SPACE_PREVIEW_MIME_TYPES[ext];
  if (!mimeType) {
    return { ok: false, status: 403, error: `File type (${ext}) is not permitted in Space preview` };
  }

  return { ok: true, segments: decodedSegments, mimeType, ext };
}

export interface ExtractedWorkspaceHtmlTarget {
  relSegments: string[];
  search: string;
  hash: string;
}

/**
 * Parse a container workspace HTML launch/navigation target:
 * - `file:///workspace/<relPath>.html[?query][#hash]`
 * - `/workspace/<relPath>.html[?query][#hash]`
 * Returns null for any non-workspace, non-HTML, dotfile, or traversal target.
 */
export function extractWorkspaceHtmlTarget(rawTarget: string): ExtractedWorkspaceHtmlTarget | null {
  if (typeof rawTarget !== 'string') return null;
  const trimmed = rawTarget.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed) || trimmed.includes('\\')) return null;

  let rawPath = '';
  let search = '';
  let hash = '';

  const lower = trimmed.toLowerCase();
  if (lower.startsWith('file:')) {
    if (!lower.startsWith('file:///workspace/')) {
      return null;
    }
    const afterScheme = trimmed.slice('file://'.length);
    const hashIdx = afterScheme.indexOf('#');
    const beforeHash = hashIdx >= 0 ? afterScheme.slice(0, hashIdx) : afterScheme;
    hash = hashIdx >= 0 ? afterScheme.slice(hashIdx) : '';
    const queryIdx = beforeHash.indexOf('?');
    rawPath = queryIdx >= 0 ? beforeHash.slice(0, queryIdx) : beforeHash;
    search = queryIdx >= 0 ? beforeHash.slice(queryIdx) : '';
  } else if (trimmed.startsWith('/workspace/')) {
    const hashIdx = trimmed.indexOf('#');
    const beforeHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
    hash = hashIdx >= 0 ? trimmed.slice(hashIdx) : '';
    const queryIdx = beforeHash.indexOf('?');
    rawPath = queryIdx >= 0 ? beforeHash.slice(0, queryIdx) : beforeHash;
    search = queryIdx >= 0 ? beforeHash.slice(queryIdx) : '';
  } else {
    return null;
  }

  if (CONTROL_CHAR_RE.test(search) || CONTROL_CHAR_RE.test(hash)) {
    return null;
  }
  if (!rawPath.startsWith('/workspace/')) {
    return null;
  }
  const relRaw = rawPath.slice('/workspace/'.length);
  if (!relRaw) return null;

  const rawSegments = relRaw.split('/');
  const checked = validatePreviewRelSegments(rawSegments, { requireHtml: true });
  if (!checked.ok) {
    return null;
  }

  return {
    relSegments: checked.segments,
    search,
    hash,
  };
}

export type ResolvedWorkspacePreviewFile =
  | {
      ok: true;
      absPath: string;
      mimeType: string;
      size: number;
      ino: bigint;
      dev: bigint;
    }
  | { ok: false; status: number; error: string };

type WorkspacePreviewFsRequest =
  | { op: 'realpath'; path: string }
  | { op: 'stat'; path: string }
  | { op: 'lstat'; path: string }
  | { op: 'lstatBigInt'; path: string };

type WorkspacePreviewFsResult = string | Stats | BigIntStats;

function* resolveSafeWorkspacePreviewFileSteps(
  workspaceDir: string,
  segments: readonly string[],
  options?: { requireHtml?: boolean; maxBytes?: number },
): Generator<WorkspacePreviewFsRequest, ResolvedWorkspacePreviewFile, WorkspacePreviewFsResult> {
  const maxBytes = options?.maxBytes ?? MAX_SPACE_PREVIEW_FILE_BYTES;
  const trimmedRoot = typeof workspaceDir === 'string' ? workspaceDir.trim() : '';
  if (!trimmedRoot) {
    return { ok: false, status: 404, error: 'Workspace unavailable' };
  }

  const encodedForValidation = segments.map((s) => encodeURIComponent(s));
  const segCheck = validatePreviewRelSegments(encodedForValidation, {
    requireHtml: options?.requireHtml,
  });
  if (!segCheck.ok) {
    return segCheck;
  }

  let rootReal: string;
  try {
    rootReal = (yield { op: 'realpath', path: resolve(trimmedRoot) }) as string;
    const rootStat = (yield { op: 'stat', path: rootReal }) as Stats;
    if (!rootStat.isDirectory()) {
      return { ok: false, status: 404, error: 'Workspace directory unavailable' };
    }
  } catch {
    return { ok: false, status: 404, error: 'Workspace directory unavailable' };
  }

  let cur = rootReal;
  for (let i = 0; i < segCheck.segments.length - 1; i += 1) {
    cur = join(cur, segCheck.segments[i]!);
    let st: Stats;
    try {
      st = (yield { op: 'lstat', path: cur }) as Stats;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      return {
        ok: false,
        status: code === 'ENOENT' || code === 'ENOTDIR' ? 404 : 403,
        error: code === 'ENOENT' ? 'Not found' : 'Forbidden path component',
      };
    }
    if (st.isSymbolicLink()) {
      return { ok: false, status: 403, error: 'Symbolic link rejected in Space preview' };
    }
    if (!st.isDirectory()) {
      return { ok: false, status: 404, error: 'Not found' };
    }
  }

  cur = join(cur, segCheck.segments[segCheck.segments.length - 1]!);
  let lst: BigIntStats;
  try {
    lst = (yield { op: 'lstatBigInt', path: cur }) as BigIntStats;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return {
      ok: false,
      status: code === 'ENOENT' || code === 'ENOTDIR' ? 404 : 403,
      error: code === 'ENOENT' ? 'Not found' : 'Forbidden target',
    };
  }
  if (lst.isSymbolicLink()) {
    return { ok: false, status: 403, error: 'Symbolic link rejected in Space preview' };
  }
  if (lst.isDirectory()) {
    return { ok: false, status: 403, error: 'Directory access is forbidden in Space preview' };
  }
  if (!lst.isFile()) {
    return { ok: false, status: 403, error: 'Target is not a regular file' };
  }

  let realTarget: string;
  try {
    realTarget = (yield { op: 'realpath', path: cur }) as string;
  } catch {
    return { ok: false, status: 403, error: 'Failed to resolve target path' };
  }
  if (
    !isPathEqualOrInside(realTarget, rootReal) ||
    normalizeComparablePath(realTarget) === normalizeComparablePath(rootReal)
  ) {
    return { ok: false, status: 403, error: 'Target escapes Space workspace root' };
  }

  const size = Number(lst.size);
  if (!Number.isFinite(size) || size < 0 || size > maxBytes) {
    return { ok: false, status: 413, error: 'File exceeds Space preview size limit' };
  }

  return {
    ok: true,
    absPath: realTarget,
    mimeType: segCheck.mimeType,
    size,
    ino: lst.ino,
    dev: lst.dev,
  };
}

/**
 * Symlink-free filesystem confinement check for a validated preview relative path:
 * - Walks every path component from `realpath(workspaceDir)` with `lstatSync` (rejecting ANY symlink)
 * - Verifies target is a regular file (never directory/FIFO/socket/device)
 * - Verifies `realpath(target)` remains strictly inside `realpath(workspaceDir)`
 * - Enforces `maxBytes` size cap
 */
export function resolveSafeWorkspacePreviewFile(
  workspaceDir: string,
  segments: readonly string[],
  options?: { requireHtml?: boolean; maxBytes?: number },
): ResolvedWorkspacePreviewFile {
  const gen = resolveSafeWorkspacePreviewFileSteps(workspaceDir, segments, options);
  let step = gen.next();
  while (!step.done) {
    const req = step.value;
    let res: WorkspacePreviewFsResult;
    try {
      switch (req.op) {
        case 'realpath':
          res = realpathCanonical(req.path);
          break;
        case 'stat':
          res = statSync(req.path);
          break;
        case 'lstat':
          res = lstatSync(req.path);
          break;
        case 'lstatBigInt':
          res = lstatSync(req.path, { bigint: true });
          break;
      }
    } catch (err) {
      step = gen.throw(err);
      continue;
    }
    step = gen.next(res);
  }
  return step.value;
}

async function resolveSafeWorkspacePreviewFileAsync(
  workspaceDir: string,
  segments: readonly string[],
  options?: { requireHtml?: boolean; maxBytes?: number },
): Promise<ResolvedWorkspacePreviewFile> {
  const gen = resolveSafeWorkspacePreviewFileSteps(workspaceDir, segments, options);
  let step = gen.next();
  while (!step.done) {
    const req = step.value;
    let res: WorkspacePreviewFsResult;
    try {
      switch (req.op) {
        case 'realpath':
          res = await realpathAsync(req.path);
          break;
        case 'stat':
          res = await statAsync(req.path);
          break;
        case 'lstat':
          res = await lstatAsync(req.path);
          break;
        case 'lstatBigInt':
          res = await lstatAsync(req.path, { bigint: true });
          break;
      }
    } catch (err) {
      step = gen.throw(err);
      continue;
    }
    step = gen.next(res);
  }
  return step.value;
}

export type OpenedVerifiedPreviewFile =
  | { ok: true; size: number; handle: FileHandle | null }
  | { ok: false; status: number; error: string };

export async function openVerifiedPreviewFile(
  resolved: Extract<ResolvedWorkspacePreviewFile, { ok: true }>,
  method: 'GET' | 'HEAD',
  maxBytes: number,
): Promise<OpenedVerifiedPreviewFile> {
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let handle: FileHandle;
  try {
    handle = await openAsync(resolved.absPath, openFlags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ELOOP') {
      return { ok: false, status: 403, error: 'Symbolic link rejected during open' };
    }
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { ok: false, status: 404, error: 'Not found' };
    }
    return { ok: false, status: 403, error: 'Unable to open preview file' };
  }

  let transferOwnership = false;
  try {
    const fst = await handle.stat({ bigint: true });
    const sameIdentity =
      process.platform === 'win32'
        ? (resolved.ino === 0n || fst.ino === 0n || fst.ino === resolved.ino) &&
          !(await lstatAsync(resolved.absPath)).isSymbolicLink()
        : fst.ino === resolved.ino && fst.dev === resolved.dev;
    if (!fst.isFile() || !sameIdentity) {
      return { ok: false, status: 403, error: 'File changed identity during open' };
    }
    const fileSize = Number(fst.size);
    if (!Number.isFinite(fileSize) || fileSize < 0 || fileSize > maxBytes) {
      return { ok: false, status: 413, error: 'File exceeds Space preview size limit' };
    }
    if (method === 'HEAD' || fileSize === 0) {
      return { ok: true, size: fileSize, handle: null };
    }
    transferOwnership = true;
    return { ok: true, size: fileSize, handle };
  } catch {
    return { ok: false, status: 403, error: 'Failed to read preview file' };
  } finally {
    if (!transferOwnership) {
      await handle.close().catch(() => undefined);
    }
  }
}

interface PreviewScopeGrant {
  token: string;
  tokenBuf: Buffer;
  workspaceKey: string;
  /** Subtree prefix segments (e.g. `['out', 'report']`) or exact file segments when `exactFileOnly` is true. */
  scopeSegments: string[];
  exactFileOnly: boolean;
}

function segmentMatchesScope(
  requestedSegments: readonly string[],
  grant: PreviewScopeGrant,
): boolean {
  const fold = (s: string) =>
    process.platform === 'darwin' || process.platform === 'win32'
      ? s.normalize('NFC').toLowerCase()
      : s.normalize('NFC');
  if (grant.exactFileOnly) {
    if (requestedSegments.length !== grant.scopeSegments.length) return false;
    return grant.scopeSegments.every((seg, i) => fold(requestedSegments[i]!) === fold(seg));
  }
  if (requestedSegments.length <= grant.scopeSegments.length) {
    return false;
  }
  for (let i = 0; i < grant.scopeSegments.length; i += 1) {
    if (fold(requestedSegments[i]!) !== fold(grant.scopeSegments[i]!)) {
      return false;
    }
  }
  return true;
}

/**
 * Render a calm, matte Cloud/Abyss bilingual New Tab page on the dedicated preview origin
 * (zero Hub origin access, responds live to CDP `Emulation.setEmulatedMedia` prefers-color-scheme).
 */
export function renderBrowserNewTabHtml(options?: {
  theme?: 'light' | 'dark';
  locale?: 'zh-Hans' | 'en';
}): string {
  const locale: 'zh-Hans' | 'en' = options?.locale === 'zh-Hans' ? 'zh-Hans' : 'en';
  const isZh = locale === 'zh-Hans';
  const title = isZh ? '新标签页 · Hi0' : 'New Tab · Hi0';
  const themeAttr =
    options?.theme === 'light' || options?.theme === 'dark' ? ` data-theme="${options.theme}"` : '';

  return `<!doctype html>
<html lang="${locale}"${themeAttr}>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${title}</title>
<style>
  :root,
  :root[data-theme="light"] {
    --bg: #f9f9fa;
    color-scheme: light;
  }
  :root[data-theme="dark"] {
    --bg: #05070a;
    color-scheme: dark;
  }
  @media (prefers-color-scheme: light) {
    :root,
    :root[data-theme] {
      --bg: #f9f9fa;
      color-scheme: light;
    }
  }
  @media (prefers-color-scheme: dark) {
    :root,
    :root[data-theme] {
      --bg: #05070a;
      color-scheme: dark;
    }
  }
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    background: var(--bg);
  }
</style>
</head>
<body></body>
</html>`;
}

export interface WorkspacePreviewControllerOptions {
  getWorkspaceDir: () => string | null | undefined;
  /** Optional explicit preview port provider (for unit tests without binding a socket). */
  getPreviewPort?: () => number | null;
  getTheme?: () => 'light' | 'dark';
  getLocale?: () => 'zh-Hans' | 'en';
  /** Optional extra CSP frame-ancestors origins permitted to embed isolated preview iframes (in addition to loopback Hub/Console). */
  getAllowedFrameAncestors?: () => readonly string[];
  maxFileBytes?: number;
  /** Optional Artifact runtime HTTP handler mounted on the same isolated preview origin (artifact & blob routes). */
  handleArtifactHttp?: (req: IncomingMessage, res: ServerResponse, url: URL) => boolean;
  /** Optional Artifact runtime WebSocket upgrade handler mounted on the isolated preview origin. */
  handleArtifactUpgrade?: (
    req: IncomingMessage,
    socket: import('node:stream').Duplex,
    head: Buffer,
    url: URL,
  ) => boolean;
  /** Optional allowlist predicate for Host Browser loopback navigation to Artifact URLs on the preview origin. */
  isAllowedArtifactPathname?: (rawPathname: string) => boolean;
}

export interface WorkspacePreviewController {
  start(): Promise<{ port: number; origin: string }>;
  close(): Promise<void>;
  getPort(): number | null;
  getOrigin(): string | null;
  getNewTabUrl(options?: { theme?: 'light' | 'dark'; locale?: 'zh-Hans' | 'en' }): string | null;
  isValidToken(candidate: string | null | undefined): boolean;
  isAllowedPreviewUrl(candidate: string | URL): boolean;
  isAllowedBrowserLoopbackRequest(req: {
    method: string;
    rawUrl: string;
    url: URL;
    port: number;
  }): boolean;
  resolveWorkspaceHtmlUrl(rawTarget: string): string | null;
  /**
   * Issue a scoped preview URL on the isolated preview origin for HTML, SVG, PDF, image,
   * or text files inside the active Space. Supports `(relPath)` or `(spaceDir, relPath)`.
   */
  issueFilePreviewUrl(spaceDirOrRelPath: string, maybeRelPath?: string): string | null;
  handleHttp(req: IncomingMessage, res: ServerResponse, url: URL): boolean;
}

function sendPreviewError(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  error: string,
  extraHeaders?: Record<string, string>,
): void {
  const payload = JSON.stringify({ ok: false, error });
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(payload)),
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    ...extraHeaders,
  });
  if ((req.method ?? '').toUpperCase() === 'HEAD') {
    res.end();
  } else {
    res.end(payload);
  }
}

/**
 * Controlled read-only Space HTML preview & New Tab controller running on its OWN
 * dedicated loopback HTTP origin (`http://127.0.0.1:<previewPort>` — NEVER Hub's origin!).
 *
 * Security invariants:
 * - Separate origin from Hub (`127.0.0.1:<previewPort>` !== `127.0.0.1:<hubPort>`), eliminating
 *   same-origin Hub API takeover by untrusted workspace HTML/JS/SVG.
 * - Per-file / per-directory subtree-scoped 48-hex tokens (cannot read files outside the
 *   previewed file's immediate directory subtree, or outside the exact file for Space-root HTML).
 * - Symlink-free path walk + `O_NOFOLLOW` + `fstat` inode verification.
 * - Also serves the theme-aware bilingual `/new-tab` page on the same isolated preview origin.
 */
export function createWorkspacePreviewController(
  options: WorkspacePreviewControllerOptions,
): WorkspacePreviewController {
  const maxFileBytes = options.maxFileBytes ?? MAX_SPACE_PREVIEW_FILE_BYTES;
  const grantsByToken = new Map<string, PreviewScopeGrant>();
  const tokenByScopeKey = new Map<string, string>();

  let server: Server | null = null;
  let ipv6Server: Server | null = null;
  let boundPort: number | null = null;

  const getPort = (): number | null => {
    if (boundPort !== null) return boundPort;
    const provided = options.getPreviewPort?.() ?? null;
    return typeof provided === 'number' && Number.isInteger(provided) && provided >= 1 && provided <= 65535
      ? provided
      : null;
  };

  const getOrigin = (): string | null => {
    const p = getPort();
    return p !== null ? `http://127.0.0.1:${p}` : null;
  };

  const getNewTabUrl = (opts?: {
    theme?: 'light' | 'dark';
    locale?: 'zh-Hans' | 'en';
  }): string | null => {
    const origin = getOrigin();
    if (!origin) return null;
    // Do NOT bake a static ?theme=dark into the default New Tab URL so CDP Emulation.setEmulatedMedia
    // controls prefers-color-scheme dynamically across light/dark toggles without reloading tabs.
    const theme = opts?.theme;
    const locale = opts?.locale ?? options.getLocale?.();
    const params = new URLSearchParams();
    if (theme === 'light' || theme === 'dark') params.set('theme', theme);
    if (locale === 'zh-Hans' || locale === 'en') params.set('locale', locale);
    const qs = params.toString();
    return `${origin}${SPACE_PREVIEW_NEW_TAB_PATH}${qs ? `?${qs}` : ''}`;
  };

  const getActiveWorkspaceKey = (): string | null => {
    const dir = options.getWorkspaceDir()?.trim() ?? '';
    if (!dir) return null;
    try {
      return normalizeComparablePath(realpathCanonical(resolve(dir)));
    } catch {
      return normalizeComparablePath(resolve(dir));
    }
  };

  const lookupGrantByToken = (candidate: string | null | undefined): PreviewScopeGrant | null => {
    if (typeof candidate !== 'string' || !SPACE_PREVIEW_TOKEN_RE.test(candidate)) {
      return null;
    }
    const grant = grantsByToken.get(candidate);
    if (!grant) return null;
    const provided = Buffer.from(candidate, 'utf8');
    if (provided.length !== grant.tokenBuf.length || !timingSafeEqual(grant.tokenBuf, provided)) {
      return null;
    }
    const activeKey = getActiveWorkspaceKey();
    if (!activeKey || grant.workspaceKey !== activeKey) {
      return null;
    }
    return grant;
  };

  const isValidToken = (candidate: string | null | undefined): boolean =>
    lookupGrantByToken(candidate) !== null;

  const issueScopedToken = (
    workspaceKey: string,
    relSegments: readonly string[],
    forceExactFile?: boolean,
  ): string => {
    const exactFileOnly = forceExactFile === true || relSegments.length <= 1;
    const scopeSegments = exactFileOnly ? [...relSegments] : relSegments.slice(0, -1);
    const scopeKey = `${workspaceKey}::${exactFileOnly ? 'file' : 'dir'}::${scopeSegments.join('/')}`;
    const existing = tokenByScopeKey.get(scopeKey);
    if (existing && grantsByToken.has(existing)) {
      return existing;
    }

    if (grantsByToken.size >= MAX_SCOPED_PREVIEW_GRANTS) {
      const oldestToken = grantsByToken.keys().next().value;
      if (oldestToken) {
        const dropped = grantsByToken.get(oldestToken);
        grantsByToken.delete(oldestToken);
        if (dropped) {
          const dropKey = `${dropped.workspaceKey}::${dropped.exactFileOnly ? 'file' : 'dir'}::${dropped.scopeSegments.join('/')}`;
          if (tokenByScopeKey.get(dropKey) === oldestToken) {
            tokenByScopeKey.delete(dropKey);
          }
        }
      }
    }

    const token = randomBytes(SPACE_PREVIEW_TOKEN_BYTES).toString('hex');
    grantsByToken.set(token, {
      token,
      tokenBuf: Buffer.from(token, 'utf8'),
      workspaceKey,
      scopeSegments,
      exactFileOnly,
    });
    tokenByScopeKey.set(scopeKey, token);
    return token;
  };

  const isNewTabPathname = (rawPathname: string): boolean =>
    rawPathname === SPACE_PREVIEW_NEW_TAB_PATH;

  const isOfflineLibPathname = (rawPathname: string): { prefix: string; name: string } | null => {
    for (const prefix of [HI0_ARTIFACT_LIBS_PREFIX, COMPAT_ARTIFACT_LIBS_PREFIX]) {
      if (rawPathname.startsWith(prefix)) {
        const name = rawPathname.slice(prefix.length);
        if (name && !name.includes('/') && !name.includes('\\')) {
          return { prefix, name };
        }
      }
    }
    return null;
  };

  const parseAndVerifyRawPreviewPathname = (
    rawPathname: string,
  ):
    | { ok: true; kind: 'new-tab' }
    | { ok: true; kind: 'lib' }
    | { ok: true; kind: 'artifact' }
    | { ok: true; kind: 'file'; segments: string[]; mimeType: string }
    | { ok: false; status: number; error: string } => {
    if (isNewTabPathname(rawPathname)) {
      return { ok: true, kind: 'new-tab' };
    }
    if (isOfflineLibPathname(rawPathname)) {
      return { ok: true, kind: 'lib' };
    }
    if (options.isAllowedArtifactPathname?.(rawPathname)) {
      return { ok: true, kind: 'artifact' };
    }
    if (!rawPathname.startsWith(SPACE_PREVIEW_ROUTE_PREFIX)) {
      return { ok: false, status: 403, error: 'Forbidden' };
    }
    const rest = rawPathname.slice(SPACE_PREVIEW_ROUTE_PREFIX.length);
    const parts = rest.split('/');
    const rawToken = parts[0] ?? '';
    const grant = lookupGrantByToken(rawToken);
    if (!grant) {
      return { ok: false, status: 403, error: 'Forbidden' };
    }
    const rawSegments = parts.slice(1);
    const segCheck = validatePreviewRelSegments(rawSegments);
    if (!segCheck.ok) {
      return segCheck;
    }
    if (!segmentMatchesScope(segCheck.segments, grant)) {
      return { ok: false, status: 403, error: 'Path is outside preview token scope' };
    }
    return { ok: true, kind: 'file', segments: segCheck.segments, mimeType: segCheck.mimeType };
  };

  const isAllowedPreviewUrl = (candidate: string | URL): boolean => {
    const previewPort = getPort();
    if (previewPort === null) return false;

    let rawPathname: string | null;
    let parsed: URL;
    if (typeof candidate === 'string') {
      if (CONTROL_CHAR_RE.test(candidate) || candidate.includes('\\')) return false;
      const isIpv4Preview = /^http:\/\/127\.0\.0\.1:\d+\//i.test(candidate);
      const isArtifactSubdomain = /^http:\/\/[a-z2-7]{26}\.a\.localhost:\d+\//i.test(candidate);
      if (!isIpv4Preview && !isArtifactSubdomain) return false;
      rawPathname = extractRawUrlPathname(candidate);
      try {
        parsed = new URL(candidate);
      } catch {
        return false;
      }
    } else {
      parsed = candidate;
      rawPathname = extractRawUrlPathname(candidate.href);
    }

    if (!rawPathname) return false;
    if (parsed.protocol !== 'http:') return false;
    if (parsed.username !== '' || parsed.password !== '') return false;
    const subArtifactId = parseArtifactSubdomainHostname(parsed.hostname);
    if (parsed.hostname !== '127.0.0.1' && !subArtifactId) return false;
    const effectivePort = parsed.port ? Number.parseInt(parsed.port, 10) : 80;
    if (effectivePort !== previewPort) return false;

    const rawCheck = parseAndVerifyRawPreviewPathname(rawPathname);
    const parsedCheck = parseAndVerifyRawPreviewPathname(parsed.pathname);
    if (!rawCheck.ok || !parsedCheck.ok) return false;

    // Dedicated per-artifact subdomains (`<id>.a.localhost`) may ONLY serve offline libs, blobs, and their own `/a/<id>` routes.
    if (subArtifactId) {
      if (rawCheck.kind !== 'artifact' && rawCheck.kind !== 'lib') return false;
      if (parsedCheck.kind !== 'artifact' && parsedCheck.kind !== 'lib') return false;
      if (rawPathname.startsWith('/a/') && !rawPathname.startsWith(COMPAT_ARTIFACT_LIBS_PREFIX)) {
        const pathArtId = parseArtifactIdFromPathname(rawPathname);
        if (!pathArtId || pathArtId !== subArtifactId) return false;
      }
      if (parsed.pathname.startsWith('/a/') && !parsed.pathname.startsWith(COMPAT_ARTIFACT_LIBS_PREFIX)) {
        const pathArtId = parseArtifactIdFromPathname(parsed.pathname);
        if (!pathArtId || pathArtId !== subArtifactId) return false;
      }
    }
    return true;
  };

  const isAllowedBrowserLoopbackRequest = (req: {
    method: string;
    rawUrl: string;
    url: URL;
    port: number;
  }): boolean => {
    const method = req.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') return false;
    const previewPort = getPort();
    if (previewPort === null || req.port !== previewPort) return false;
    if (
      /^https?:\/\//i.test(req.rawUrl) &&
      !new RegExp(
        `^http://(?:127\\.0\\.0\\.1|[a-z2-7]{26}\\.a\\.localhost):${previewPort}/`,
        'i',
      ).test(req.rawUrl)
    ) {
      return false;
    }

    const rawPathname = extractRawUrlPathname(req.rawUrl);
    if (!rawPathname) return false;
    if (!parseAndVerifyRawPreviewPathname(rawPathname).ok) return false;
    return isAllowedPreviewUrl(req.url);
  };

  const resolveWorkspaceHtmlUrl = (rawTarget: string): string | null => {
    const activeKey = getActiveWorkspaceKey();
    if (!activeKey) return null;
    const previewPort = getPort();
    if (previewPort === null) return null;

    const workspaceDir = options.getWorkspaceDir()?.trim() ?? '';
    if (!workspaceDir) return null;

    const extracted = extractWorkspaceHtmlTarget(rawTarget);
    if (!extracted) return null;

    const fileCheck = resolveSafeWorkspacePreviewFile(workspaceDir, extracted.relSegments, {
      requireHtml: true,
      maxBytes: maxFileBytes,
    });
    if (!fileCheck.ok) return null;

    const scopedToken = issueScopedToken(activeKey, extracted.relSegments);
    const encodedRel = extracted.relSegments.map((seg) => encodeURIComponent(seg)).join('/');
    return `http://127.0.0.1:${previewPort}${SPACE_PREVIEW_ROUTE_PREFIX}${scopedToken}/${encodedRel}${extracted.search}${extracted.hash}`;
  };

  const issueFilePreviewUrl = (
    spaceDirOrRelPath: string,
    maybeRelPath?: string,
  ): string | null => {
    const activeKey = getActiveWorkspaceKey();
    if (!activeKey) return null;
    const previewPort = getPort();
    if (previewPort === null) return null;

    const workspaceDir = options.getWorkspaceDir()?.trim() ?? '';
    if (!workspaceDir) return null;

    let rawRel: string;
    if (typeof maybeRelPath === 'string') {
      const requestedSpace = spaceDirOrRelPath.trim();
      if (!requestedSpace) return null;
      let requestedKey: string;
      try {
        requestedKey = normalizeComparablePath(realpathCanonical(resolve(requestedSpace)));
      } catch {
        requestedKey = normalizeComparablePath(resolve(requestedSpace));
      }
      if (requestedKey !== activeKey) return null;
      rawRel = maybeRelPath;
    } else {
      rawRel = spaceDirOrRelPath;
    }

    if (typeof rawRel !== 'string') return null;
    const trimmed = rawRel.trim();
    if (!trimmed || CONTROL_CHAR_RE.test(trimmed) || trimmed.includes('\\')) return null;

    let cleanRel = trimmed;
    const lower = cleanRel.toLowerCase();
    if (lower.startsWith('file:///workspace/')) {
      cleanRel = cleanRel.slice('file:///workspace/'.length);
    } else if (cleanRel.startsWith('/workspace/')) {
      cleanRel = cleanRel.slice('/workspace/'.length);
    } else {
      cleanRel = cleanRel.replace(/^\/+/, '');
    }
    cleanRel = cleanRel.split(/[?#]/, 1)[0] ?? '';
    if (!cleanRel) return null;

    const rawSegments = cleanRel.split('/');
    const segCheck = validatePreviewRelSegments(rawSegments, { requireHtml: false });
    if (!segCheck.ok) return null;

    const fileCheck = resolveSafeWorkspacePreviewFile(workspaceDir, segCheck.segments, {
      requireHtml: false,
      maxBytes: maxFileBytes,
    });
    if (!fileCheck.ok) return null;

    // Subdirectory HTML bundles may reference sibling CSS/JS/images; non-HTML files (PDF/SVG/text/images)
    // and root-level files receive least-privilege exact-file-only grants.
    const isHtmlSubtree =
      SPACE_PREVIEW_HTML_EXTENSIONS.has(segCheck.ext) && segCheck.segments.length > 1;
    const scopedToken = issueScopedToken(activeKey, segCheck.segments, !isHtmlSubtree);
    const encodedRel = segCheck.segments.map((seg) => encodeURIComponent(seg)).join('/');
    return `http://127.0.0.1:${previewPort}${SPACE_PREVIEW_ROUTE_PREFIX}${scopedToken}/${encodedRel}`;
  };

  const servePreviewFileAsync = async (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    workspaceDir: string,
    segments: readonly string[],
    method: 'GET' | 'HEAD',
  ): Promise<void> => {
    const resolved = await resolveSafeWorkspacePreviewFileAsync(workspaceDir, segments, {
      maxBytes: maxFileBytes,
    });
    if (res.destroyed || res.writableEnded) {
      return;
    }
    if (!resolved.ok) {
      if (!res.headersSent) {
        sendPreviewError(req, res, resolved.status, resolved.error);
      }
      return;
    }

    const file = await openVerifiedPreviewFile(resolved, method, maxFileBytes);
    if (!file.ok) {
      if (!res.destroyed && !res.writableEnded && !res.headersSent) {
        sendPreviewError(req, res, file.status, file.error);
      }
      return;
    }

    let handleToClose: FileHandle | null = file.handle;
    try {
      if (res.destroyed || res.writableEnded) {
        return;
      }

      const extraAncestors = (options.getAllowedFrameAncestors?.() ?? [])
        .map((s) => s.trim())
        .filter((s) => s.length > 0 && !/[\r\n;'"<>]/.test(s));
      const frameAncestorsList = [
        "'self'",
        'http://127.0.0.1:*',
        'http://localhost:*',
        ...extraAncestors,
      ].join(' ');
      const isTextHtmlResponse = isTextHtmlMimeType(resolved.mimeType);
      const isHtmlOrXhtmlResponse = isHtmlOrXhtmlMimeType(resolved.mimeType);
      const isActiveXmlOrSvgResponse = isActiveXmlOrSvgMimeType(resolved.mimeType);
      const previewSelfOrigin = boundPort !== null ? `http://127.0.0.1:${boundPort}` : "'self'";
      // Security Gate (P1-S5): Confine HTML/XHTML previews strictly to the isolated preview origin
      // (blocking host internet egress exfiltration while allowing inline scripts + local assets in opaque sandboxed iframes),
      // and block embedded script execution + network egress on active SVG/XML documents.
      let cspHeader: string | null = null;
      if (isHtmlOrXhtmlResponse) {
        cspHeader = `default-src ${previewSelfOrigin} data: blob:; script-src 'unsafe-inline' ${previewSelfOrigin} blob:; style-src 'unsafe-inline' ${previewSelfOrigin}; img-src ${previewSelfOrigin} data: blob:; font-src ${previewSelfOrigin} data:; media-src ${previewSelfOrigin} data: blob:; connect-src ${previewSelfOrigin}; form-action 'none'; object-src 'none'; base-uri 'self'; frame-ancestors ${frameAncestorsList}`;
      } else if (isActiveXmlOrSvgResponse) {
        const activeXmlSvgBaseCsp = `default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src ${previewSelfOrigin} data: blob:; font-src ${previewSelfOrigin} data:; connect-src 'none'; form-action 'none'; object-src 'none'; base-uri 'none'`;
        cspHeader =
          extraAncestors.length > 0
            ? `${activeXmlSvgBaseCsp}; frame-ancestors ${frameAncestorsList}`
            : activeXmlSvgBaseCsp;
      } else if (extraAncestors.length > 0) {
        cspHeader = `frame-ancestors ${frameAncestorsList}`;
      }

      // Restrict QuickLook escape bridge injection to text/html only; appending a trailing <script>
      // after </html> would break strict XML parsing for application/xhtml+xml documents.
      const injectQuickLookEscapeBridge =
        method === 'GET' && url.searchParams.get('hi0_ql') === '1' && isTextHtmlResponse;
      const responseLength =
        file.size + (injectQuickLookEscapeBridge ? QUICKLOOK_ESCAPE_BRIDGE_BUF.byteLength : 0);

      res.writeHead(200, {
        'Content-Type': resolved.mimeType,
        'Content-Length': String(responseLength),
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        // Sandboxed Quick Look iframes omit `allow-same-origin` (opaque `null` origin),
        // so sibling assets (images/CSS/JS/modules) require `cross-origin` CORP and ACAO `*` on this isolated preview port.
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'Access-Control-Allow-Origin': '*',
        ...(cspHeader ? { 'Content-Security-Policy': cspHeader } : {}),
        'X-Robots-Tag': 'noindex',
      });
      if (method === 'HEAD' || !handleToClose) {
        if (injectQuickLookEscapeBridge) {
          res.end(QUICKLOOK_ESCAPE_BRIDGE_BUF);
        } else {
          res.end();
        }
        return;
      }

      const readStream = createReadStream('', {
        fd: handleToClose,
        autoClose: true,
        start: 0,
        end: file.size - 1,
      });
      handleToClose = null;
      if (injectQuickLookEscapeBridge) {
        const appendBridge = new Transform({
          transform(chunk, _encoding, callback) {
            callback(null, chunk);
          },
          flush(callback) {
            this.push(QUICKLOOK_ESCAPE_BRIDGE_BUF);
            callback();
          },
        });
        pipeline(readStream, appendBridge, res, (err) => {
          if (err && !res.destroyed) {
            res.destroy();
          }
        });
      } else {
        pipeline(readStream, res, (err) => {
          if (err && !res.destroyed) {
            res.destroy();
          }
        });
      }
    } finally {
      if (handleToClose) {
        await handleToClose.close().catch(() => undefined);
      }
    }
  };

  const handleHttp = (req: IncomingMessage, res: ServerResponse, url: URL): boolean => {
    const rawPathname = extractRawUrlPathname(req.url ?? url.pathname);
    const method = (req.method ?? '').toUpperCase();
    const expectedOrigin = getOrigin();
    const rawOrigin = req.headers.origin;

    // 1. Offline bundled Artifact frontend libraries (`/__hi0_libs/*` and `/a/_libs/*`)
    const libHit = rawPathname ? isOfflineLibPathname(rawPathname) : null;
    if (libHit) {
      if (method !== 'GET' && method !== 'HEAD') {
        sendPreviewError(req, res, 405, 'Method not allowed', { Allow: 'GET, HEAD' });
        return true;
      }
      const libRes = readArtifactLib(libHit.name, libHit.prefix);
      if (!libRes) {
        sendPreviewError(req, res, 404, 'Library not found');
        return true;
      }
      res.writeHead(200, {
        'Content-Type': libRes.contentType,
        'Content-Length': String(libRes.data.byteLength),
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': libRes.cacheable ? 'public, max-age=31536000, immutable' : 'no-store',
        'Referrer-Policy': 'no-referrer',
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'Access-Control-Allow-Origin': '*',
        'Content-Security-Policy': "sandbox; default-src 'none'",
      });
      if (method === 'HEAD') res.end();
      else res.end(libRes.data);
      return true;
    }

    // 2. Artifact runtime routes (`/a/*`, `/_blob/*`) delegated to ArtifactService on the isolated preview origin
    if (options.handleArtifactHttp && options.handleArtifactHttp(req, res, url)) {
      return true;
    }

    const isNullSandboxOrigin =
      typeof rawOrigin === 'string' &&
      rawOrigin.trim().toLowerCase() === 'null' &&
      (method === 'GET' || method === 'HEAD') &&
      url.pathname.startsWith(SPACE_PREVIEW_ROUTE_PREFIX);
    if (
      expectedOrigin &&
      typeof rawOrigin === 'string' &&
      rawOrigin.trim() !== '' &&
      !isNullSandboxOrigin &&
      rawOrigin.trim().toLowerCase() !== expectedOrigin
    ) {
      sendPreviewError(req, res, 403, 'Forbidden origin');
      return true;
    }

    if (
      url.pathname === SPACE_PREVIEW_NEW_TAB_PATH &&
      rawPathname === SPACE_PREVIEW_NEW_TAB_PATH
    ) {
      if (method !== 'GET' && method !== 'HEAD') {
        sendPreviewError(req, res, 405, 'Method not allowed', { Allow: 'GET, HEAD' });
        return true;
      }
      const qTheme = url.searchParams.get('theme');
      const qLocale = url.searchParams.get('locale');
      // Only emit an explicit data-theme fallback when explicitly requested via ?theme=;
      // otherwise let CSS @media (prefers-color-scheme) follow Emulation.setEmulatedMedia live.
      const theme: 'light' | 'dark' | undefined =
        qTheme === 'light' || qTheme === 'dark' ? qTheme : undefined;
      const locale: 'zh-Hans' | 'en' =
        qLocale === 'zh-Hans' || qLocale === 'en'
          ? qLocale
          : options.getLocale?.() ?? 'en';
      const html = renderBrowserNewTabHtml({ theme, locale });
      const buf = Buffer.from(html, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': String(buf.byteLength),
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'Cross-Origin-Resource-Policy': 'same-origin',
        'Content-Security-Policy':
          "default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'",
        'X-Robots-Tag': 'noindex',
      });
      if (method === 'HEAD') {
        res.end();
      } else {
        res.end(buf);
      }
      return true;
    }

    const matchesPrefix =
      url.pathname.startsWith(SPACE_PREVIEW_ROUTE_PREFIX) ||
      Boolean(rawPathname && rawPathname.startsWith(SPACE_PREVIEW_ROUTE_PREFIX));
    if (!matchesPrefix) {
      return false;
    }

    if (method !== 'GET' && method !== 'HEAD') {
      sendPreviewError(req, res, 405, 'Method not allowed', { Allow: 'GET, HEAD' });
      return true;
    }

    if (!rawPathname || !rawPathname.startsWith(SPACE_PREVIEW_ROUTE_PREFIX)) {
      sendPreviewError(req, res, 403, 'Forbidden');
      return true;
    }
    if (!url.pathname.startsWith(SPACE_PREVIEW_ROUTE_PREFIX)) {
      sendPreviewError(req, res, 403, 'Forbidden path traversal');
      return true;
    }

    const parsedPath = parseAndVerifyRawPreviewPathname(rawPathname);
    if (!parsedPath.ok || parsedPath.kind !== 'file') {
      sendPreviewError(
        req,
        res,
        parsedPath.ok ? 403 : parsedPath.status,
        parsedPath.ok ? 'Forbidden' : parsedPath.error,
      );
      return true;
    }

    const workspaceDir = options.getWorkspaceDir()?.trim() ?? '';
    if (!workspaceDir) {
      sendPreviewError(req, res, 404, 'Workspace unavailable');
      return true;
    }

    void servePreviewFileAsync(
      req,
      res,
      url,
      workspaceDir,
      parsedPath.segments,
      method as 'GET' | 'HEAD',
    ).catch(() => {
      if (res.destroyed || res.writableEnded) return;
      if (!res.headersSent) {
        sendPreviewError(req, res, 500, 'Failed to serve preview file');
      } else {
        res.destroy();
      }
    });
    return true;
  };

  const resolveAcceptedRequestHost = (
    hostHeaderRaw: string | undefined,
  ): { host: string; subArtifactId: string | null } | null => {
    if (boundPort === null) return null;
    const hostHeader = String(hostHeaderRaw ?? '').trim().toLowerCase();
    const expectedIpv4Host = `127.0.0.1:${boundPort}`;
    if (hostHeader === expectedIpv4Host) {
      return { host: expectedIpv4Host, subArtifactId: null };
    }
    const portSuffix = `:${boundPort}`;
    if (!hostHeader.endsWith(portSuffix)) return null;
    const hostname = hostHeader.slice(0, -portSuffix.length);
    const subArtifactId = parseArtifactSubdomainHostname(hostname);
    if (!subArtifactId) return null;
    return { host: hostHeader, subArtifactId };
  };

  const createPreviewHttpListener = () => (req: IncomingMessage, res: ServerResponse) => {
    const accepted = resolveAcceptedRequestHost(req.headers.host);
    if (!accepted) {
      sendPreviewError(req, res, 403, 'Forbidden host');
      return;
    }
    const { host: effectiveHost, subArtifactId } = accepted;
    const rawOrigin = req.headers.origin;
    const reqMethod = (req.method ?? '').toUpperCase();
    const rawUrlStr = req.url ?? '/';

    // Per-artifact Secure Context subdomain hosts (`<id>.a.localhost:<port>`) are strictly
    // isolated from workspace `/preview/*` and `/new-tab` routes.
    if (subArtifactId) {
      const allowedOnSubdomain =
        rawUrlStr.startsWith('/a/') ||
        rawUrlStr.startsWith('/_blob/') ||
        rawUrlStr.startsWith(HI0_ARTIFACT_LIBS_PREFIX) ||
        rawUrlStr.startsWith(COMPAT_ARTIFACT_LIBS_PREFIX);
      if (!allowedOnSubdomain) {
        sendPreviewError(req, res, 403, 'Forbidden route on artifact origin');
        return;
      }
      if (rawUrlStr.startsWith('/a/') && !rawUrlStr.startsWith(COMPAT_ARTIFACT_LIBS_PREFIX)) {
        const rawPath = extractRawUrlPathname(rawUrlStr) ?? '';
        const targetArtId = parseArtifactIdFromPathname(rawPath);
        if (!targetArtId || targetArtId !== subArtifactId) {
          sendPreviewError(req, res, 403, 'Cross-artifact origin mismatch');
          return;
        }
      }
    }

    const isNullSandboxPreviewOrigin =
      typeof rawOrigin === 'string' &&
      rawOrigin.trim().toLowerCase() === 'null' &&
      (((reqMethod === 'GET' || reqMethod === 'HEAD') &&
        (rawUrlStr.startsWith(SPACE_PREVIEW_ROUTE_PREFIX) ||
          rawUrlStr.startsWith(HI0_ARTIFACT_LIBS_PREFIX) ||
          rawUrlStr.startsWith(COMPAT_ARTIFACT_LIBS_PREFIX) ||
          rawUrlStr.startsWith('/a/') ||
          rawUrlStr.startsWith('/_blob/'))) ||
        (reqMethod === 'POST' && rawUrlStr.startsWith('/a/') && rawUrlStr.includes('/_api/')));
    if (
      typeof rawOrigin === 'string' &&
      rawOrigin.trim() !== '' &&
      !isNullSandboxPreviewOrigin &&
      rawOrigin.trim().toLowerCase() !== `http://${effectiveHost}`
    ) {
      sendPreviewError(req, res, 403, 'Forbidden origin');
      return;
    }
    let url: URL;
    try {
      url = new URL(req.url ?? '/', `http://${effectiveHost}`);
    } catch {
      sendPreviewError(req, res, 400, 'Malformed request URL');
      return;
    }
    if (!handleHttp(req, res, url)) {
      sendPreviewError(req, res, 404, 'Not found');
    }
  };

  const attachUpgradeListener = (srv: Server): void => {
    if (!options.handleArtifactUpgrade) return;
    srv.on('upgrade', (req, socket, head) => {
      const accepted = resolveAcceptedRequestHost(req.headers.host);
      if (!accepted) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }
      // CSWSH & DNS-rebinding defense: enforce exact same-origin check on preview WebSockets.
      const rawOrigin = req.headers.origin;
      const secFetchSite =
        typeof req.headers['sec-fetch-site'] === 'string'
          ? req.headers['sec-fetch-site'].trim().toLowerCase()
          : '';
      if (secFetchSite === 'cross-site') {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }
      if (typeof rawOrigin === 'string' && rawOrigin.trim() !== '') {
        if (rawOrigin.trim().toLowerCase() !== `http://${accepted.host}`) {
          socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
          socket.destroy();
          return;
        }
      } else {
        const remote = (req.socket?.remoteAddress ?? '').trim().toLowerCase();
        if (
          remote !== '127.0.0.1' &&
          remote !== '::1' &&
          remote !== '::ffff:127.0.0.1' &&
          remote !== '0:0:0:0:0:0:0:1'
        ) {
          socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
          socket.destroy();
          return;
        }
      }
      let url: URL;
      try {
        url = new URL(req.url ?? '/', `http://${accepted.host}`);
      } catch {
        socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
        socket.destroy();
        return;
      }
      if (!options.handleArtifactUpgrade!(req, socket, head, url)) {
        socket.destroy();
      }
    });
  };

  const start = async (): Promise<{ port: number; origin: string }> => {
    if (server && boundPort !== null) {
      return { port: boundPort, origin: `http://127.0.0.1:${boundPort}` };
    }
    const listener = createPreviewHttpListener();
    const srv = createServer(listener);
    attachUpgradeListener(srv);

    await listenServerSafely(srv, 0, '127.0.0.1', {
      subsystem: 'workspace-preview',
      operation: 'http-server',
    });

    const addr = srv.address() as AddressInfo | null;
    if (!addr || typeof addr.port !== 'number') {
      await new Promise<void>((r) => srv.close(() => r()));
      throw new Error('Failed to bind dedicated preview server port');
    }
    server = srv;
    boundPort = addr.port;

    // Bind companion IPv6 loopback (`::1`) on the same port (best-effort) so browsers
    // resolving `*.a.localhost` to `::1` first connect with 0ms latency.
    const srv6 = createServer(listener);
    attachUpgradeListener(srv6);
    try {
      await listenServerSafely(srv6, boundPort, '::1', {
        subsystem: 'workspace-preview',
        operation: 'http-server-ipv6',
      });
      ipv6Server = srv6;
    } catch {
      await new Promise<void>((r) => srv6.close(() => r()));
      ipv6Server = null;
    }

    return { port: boundPort, origin: `http://127.0.0.1:${boundPort}` };
  };

  const close = async (): Promise<void> => {
    const srv = server;
    const srv6 = ipv6Server;
    server = null;
    ipv6Server = null;
    boundPort = null;
    grantsByToken.clear();
    tokenByScopeKey.clear();
    const closeServer = (target: Server | null): Promise<void> => {
      if (!target) return Promise.resolve();
      return new Promise<void>((r) => {
        target.close(() => r());
        target.closeIdleConnections?.();
        target.closeAllConnections?.();
      });
    };
    await Promise.all([closeServer(srv), closeServer(srv6)]);
  };

  return {
    start,
    close,
    getPort,
    getOrigin,
    getNewTabUrl,
    isValidToken,
    isAllowedPreviewUrl,
    isAllowedBrowserLoopbackRequest,
    resolveWorkspaceHtmlUrl,
    issueFilePreviewUrl,
    handleHttp,
  };
}
