import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, resolve } from 'node:path';
import { isPathEqualOrInside, normalizeComparablePath } from './platform.js';

export const SPACE_PREVIEW_ROUTE_PREFIX = '/api/space-preview/';
export const MAX_SPACE_PREVIEW_FILE_BYTES = 20 * 1024 * 1024;
const SPACE_PREVIEW_TOKEN_BYTES = 24;
const SPACE_PREVIEW_TOKEN_RE = /^[a-f0-9]{48}$/;

const SPACE_PREVIEW_HTML_EXTENSIONS = new Set(['.html', '.htm']);

/**
 * Strict extension -> safe MIME type allowlist for controlled read-only Space HTML previews.
 * Source code, shell scripts, env/secret files, keys, databases, archives, and extensionless
 * files are intentionally excluded and rejected with HTTP 403.
 */
export const SPACE_PREVIEW_MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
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

function realpathCanonical(targetPath: string): string {
  return typeof realpathSync.native === 'function'
    ? realpathSync.native(targetPath)
    : realpathSync(targetPath);
}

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
    // Reject file://<remote-host>/... — only `file:///workspace/...` (empty host) is valid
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
    rootReal = realpathCanonical(resolve(trimmedRoot));
    if (!statSync(rootReal).isDirectory()) {
      return { ok: false, status: 404, error: 'Workspace directory unavailable' };
    }
  } catch {
    return { ok: false, status: 404, error: 'Workspace directory unavailable' };
  }

  let cur = rootReal;
  for (let i = 0; i < segCheck.segments.length - 1; i += 1) {
    cur = join(cur, segCheck.segments[i]!);
    let st;
    try {
      st = lstatSync(cur);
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
  let lst;
  try {
    lst = lstatSync(cur, { bigint: true });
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
    realTarget = realpathCanonical(cur);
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

function readVerifiedPreviewFile(
  resolved: Extract<ResolvedWorkspacePreviewFile, { ok: true }>,
  method: 'GET' | 'HEAD',
  maxBytes: number,
): { ok: true; size: number; body: Buffer | null } | { ok: false; status: number; error: string } {
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = openSync(resolved.absPath, openFlags);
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

  try {
    const fst = fstatSync(fd, { bigint: true });
    const sameIdentity =
      process.platform === 'win32'
        ? (resolved.ino === 0n || fst.ino === 0n || fst.ino === resolved.ino) &&
          !lstatSync(resolved.absPath).isSymbolicLink()
        : fst.ino === resolved.ino && fst.dev === resolved.dev;
    if (!fst.isFile() || !sameIdentity) {
      return { ok: false, status: 403, error: 'File changed identity during open' };
    }
    const fileSize = Number(fst.size);
    if (!Number.isFinite(fileSize) || fileSize < 0 || fileSize > maxBytes) {
      return { ok: false, status: 413, error: 'File exceeds Space preview size limit' };
    }
    if (method === 'HEAD') {
      return { ok: true, size: fileSize, body: null };
    }
    const buf = Buffer.allocUnsafe(fileSize);
    let offset = 0;
    while (offset < fileSize) {
      const n = readSync(fd, buf, offset, fileSize - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    const body = offset === fileSize ? buf : buf.subarray(0, offset);
    return { ok: true, size: body.byteLength, body };
  } catch {
    return { ok: false, status: 403, error: 'Failed to read preview file' };
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Ignore close error
    }
  }
}

export interface WorkspacePreviewControllerOptions {
  demoMode?: boolean;
  getWorkspaceDir: () => string | null | undefined;
  getHubPort: () => number;
  /** Optional deterministic 48-hex token override for unit tests. */
  token?: string;
  maxFileBytes?: number;
}

export interface WorkspacePreviewController {
  readonly token: string;
  isValidToken(candidate: string | null | undefined): boolean;
  isAllowedPreviewUrl(candidate: string | URL): boolean;
  isAllowedBrowserLoopbackRequest(req: {
    method: string;
    rawUrl: string;
    url: URL;
    port: number;
  }): boolean;
  resolveWorkspaceHtmlUrl(rawTarget: string): string | null;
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
 * Controlled read-only Space HTML preview controller.
 *
 * Exposes `GET`/`HEAD` `http://127.0.0.1:<hubPort>/api/space-preview/<token>/<relPath>`
 * backed strictly by symlink-free regular allowlisted files inside the active Space
 * `workspaceDir`. Paired with `HostEgressProxy.browserLoopbackAllow` and
 * `validateHostBrowserNavigationUrl`, this allows the 2x Retina Host GPU Browser to
 * render workspace HTML previews without weakening localhost/LAN/file:// SSRF defenses.
 */
export function createWorkspacePreviewController(
  options: WorkspacePreviewControllerOptions,
): WorkspacePreviewController {
  const demoMode = Boolean(options.demoMode);
  const maxFileBytes = options.maxFileBytes ?? MAX_SPACE_PREVIEW_FILE_BYTES;
  const token =
    typeof options.token === 'string' && SPACE_PREVIEW_TOKEN_RE.test(options.token)
      ? options.token
      : randomBytes(SPACE_PREVIEW_TOKEN_BYTES).toString('hex');
  const expectedTokenBuf = Buffer.from(token, 'utf8');

  const isValidToken = (candidate: string | null | undefined): boolean => {
    if (typeof candidate !== 'string' || !SPACE_PREVIEW_TOKEN_RE.test(candidate)) {
      return false;
    }
    const provided = Buffer.from(candidate, 'utf8');
    return provided.length === expectedTokenBuf.length && timingSafeEqual(expectedTokenBuf, provided);
  };

  const getValidHubPort = (): number | null => {
    const p = options.getHubPort();
    return Number.isInteger(p) && p >= 1 && p <= 65535 ? p : null;
  };

  const hasActiveWorkspace = (): boolean => {
    if (demoMode) return false;
    const dir = options.getWorkspaceDir();
    return typeof dir === 'string' && dir.trim().length > 0;
  };

  const parseAndVerifyRawPreviewPathname = (
    rawPathname: string,
  ): { ok: true; segments: string[]; mimeType: string } | { ok: false; status: number; error: string } => {
    if (!rawPathname.startsWith(SPACE_PREVIEW_ROUTE_PREFIX)) {
      return { ok: false, status: 403, error: 'Forbidden' };
    }
    const rest = rawPathname.slice(SPACE_PREVIEW_ROUTE_PREFIX.length);
    const parts = rest.split('/');
    const rawToken = parts[0] ?? '';
    if (!isValidToken(rawToken)) {
      return { ok: false, status: 403, error: 'Forbidden' };
    }
    const rawSegments = parts.slice(1);
    const segCheck = validatePreviewRelSegments(rawSegments);
    if (!segCheck.ok) {
      return segCheck;
    }
    return { ok: true, segments: segCheck.segments, mimeType: segCheck.mimeType };
  };

  const isAllowedPreviewUrl = (candidate: string | URL): boolean => {
    if (!hasActiveWorkspace()) return false;
    const hubPort = getValidHubPort();
    if (hubPort === null) return false;

    let rawPathname: string | null;
    let parsed: URL;
    if (typeof candidate === 'string') {
      if (CONTROL_CHAR_RE.test(candidate) || candidate.includes('\\')) return false;
      if (!/^http:\/\/127\.0\.0\.1:\d+\//i.test(candidate)) return false;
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
    if (parsed.hostname !== '127.0.0.1') return false;
    const effectivePort = parsed.port ? Number.parseInt(parsed.port, 10) : 80;
    if (effectivePort !== hubPort) return false;

    // Both the raw un-normalized path AND parsed.pathname must pass token + segment validation
    if (!parseAndVerifyRawPreviewPathname(rawPathname).ok) return false;
    if (!parseAndVerifyRawPreviewPathname(parsed.pathname).ok) return false;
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
    const hubPort = getValidHubPort();
    if (hubPort === null || req.port !== hubPort) return false;
    if (!hasActiveWorkspace()) return false;
    if (/^https?:\/\//i.test(req.rawUrl) && !new RegExp(`^http://127\\.0\\.0\\.1:${hubPort}/`, 'i').test(req.rawUrl)) {
      return false;
    }

    const rawPathname = extractRawUrlPathname(req.rawUrl);
    if (!rawPathname) return false;
    if (!parseAndVerifyRawPreviewPathname(rawPathname).ok) return false;
    return isAllowedPreviewUrl(req.url);
  };

  const resolveWorkspaceHtmlUrl = (rawTarget: string): string | null => {
    if (!hasActiveWorkspace()) return null;
    const hubPort = getValidHubPort();
    if (hubPort === null) return null;

    const workspaceDir = options.getWorkspaceDir()?.trim() ?? '';
    if (!workspaceDir) return null;

    const extracted = extractWorkspaceHtmlTarget(rawTarget);
    if (!extracted) return null;

    const fileCheck = resolveSafeWorkspacePreviewFile(workspaceDir, extracted.relSegments, {
      requireHtml: true,
      maxBytes: maxFileBytes,
    });
    if (!fileCheck.ok) return null;

    const encodedRel = extracted.relSegments.map((seg) => encodeURIComponent(seg)).join('/');
    return `http://127.0.0.1:${hubPort}${SPACE_PREVIEW_ROUTE_PREFIX}${token}/${encodedRel}${extracted.search}${extracted.hash}`;
  };

  const handleHttp = (req: IncomingMessage, res: ServerResponse, url: URL): boolean => {
    const rawPathname = extractRawUrlPathname(req.url ?? url.pathname);
    const matchesPrefix =
      url.pathname.startsWith(SPACE_PREVIEW_ROUTE_PREFIX) ||
      Boolean(rawPathname && rawPathname.startsWith(SPACE_PREVIEW_ROUTE_PREFIX));
    if (!matchesPrefix) {
      return false;
    }

    if (demoMode) {
      sendPreviewError(req, res, 404, 'Space preview is disabled in demo mode');
      return true;
    }

    const method = (req.method ?? '').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      sendPreviewError(req, res, 405, 'Method not allowed', { Allow: 'GET, HEAD' });
      return true;
    }

    if (!rawPathname || !rawPathname.startsWith(SPACE_PREVIEW_ROUTE_PREFIX)) {
      sendPreviewError(req, res, 403, 'Forbidden');
      return true;
    }
    if (!url.pathname.startsWith(SPACE_PREVIEW_ROUTE_PREFIX)) {
      // Raw request attempted `..` traversal out of `/api/space-preview/`
      sendPreviewError(req, res, 403, 'Forbidden path traversal');
      return true;
    }

    const parsedPath = parseAndVerifyRawPreviewPathname(rawPathname);
    if (!parsedPath.ok) {
      sendPreviewError(req, res, parsedPath.status, parsedPath.error);
      return true;
    }

    const workspaceDir = options.getWorkspaceDir()?.trim() ?? '';
    if (!workspaceDir) {
      sendPreviewError(req, res, 404, 'Workspace unavailable');
      return true;
    }

    const resolved = resolveSafeWorkspacePreviewFile(workspaceDir, parsedPath.segments, {
      maxBytes: maxFileBytes,
    });
    if (!resolved.ok) {
      sendPreviewError(req, res, resolved.status, resolved.error);
      return true;
    }

    const file = readVerifiedPreviewFile(resolved, method as 'GET' | 'HEAD', maxFileBytes);
    if (!file.ok) {
      sendPreviewError(req, res, file.status, file.error);
      return true;
    }

    res.writeHead(200, {
      'Content-Type': resolved.mimeType,
      'Content-Length': String(file.size),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Content-Security-Policy': "frame-ancestors 'self'",
      'X-Robots-Tag': 'noindex',
    });
    if (method === 'HEAD') {
      res.end();
    } else {
      res.end(file.body);
    }
    return true;
  };

  return {
    token,
    isValidToken,
    isAllowedPreviewUrl,
    isAllowedBrowserLoopbackRequest,
    resolveWorkspaceHtmlUrl,
    handleHttp,
  };
}
