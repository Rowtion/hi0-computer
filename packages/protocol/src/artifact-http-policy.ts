/**
 * Canonical HTTP MIME guards, CSP builders, and security header policies for
 * Hi0 Artifacts and Workspace Preview across local preview, LAN share,
 * offline library serving, and Cloudflare Workers public edge share.
 *
 * Pure ES2022 with zero runtime dependencies so it runs identically in
 * Node.js and Cloudflare Workers.
 */

const SANDBOX_NONE_CSP = "sandbox; default-src 'none'";
const PUBLIC_NON_HTML_CSP = "default-src 'none'; sandbox";
const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';
const INVALID_CSP_TOKEN_RE = /[\r\n;'"<>]/;

export function normalizeBaseMimeType(mimeType: string): string {
  return (mimeType.split(';', 1)[0] ?? '').trim().toLowerCase();
}

export function isTextHtmlMimeType(mimeType: string): boolean {
  return normalizeBaseMimeType(mimeType) === 'text/html';
}

export function isHtmlOrXhtmlMimeType(mimeType: string): boolean {
  const base = normalizeBaseMimeType(mimeType);
  return base === 'text/html' || base === 'application/xhtml+xml';
}

export function isActiveXmlOrSvgMimeType(mimeType: string): boolean {
  const base = normalizeBaseMimeType(mimeType);
  return (
    base === 'image/svg+xml' ||
    base === 'application/xml' ||
    base === 'application/xhtml+xml' ||
    base === 'text/xml'
  );
}

export interface LocalFrameAncestorsResult {
  extra: string[];
  value: string;
}

export function buildLocalFrameAncestors(
  extraAncestors?: readonly string[],
): LocalFrameAncestorsResult {
  const extra = (extraAncestors ?? [])
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !INVALID_CSP_TOKEN_RE.test(s));
  const value = ["'self'", 'http://127.0.0.1:*', 'http://localhost:*', ...extra].join(' ');
  return { extra, value };
}

export interface ActiveXmlSvgCspOptions {
  originSrc: string;
  frameAncestors?: string;
}

export function buildActiveXmlSvgCsp(options: ActiveXmlSvgCspOptions): string {
  const directives = [
    "default-src 'none'",
    "script-src 'none'",
    "style-src 'unsafe-inline'",
    `img-src ${options.originSrc} data: blob:`,
    `font-src ${options.originSrc} data:`,
    "connect-src 'none'",
    "form-action 'none'",
    "object-src 'none'",
    "base-uri 'none'",
  ];
  if (options.frameAncestors) {
    directives.push(`frame-ancestors ${options.frameAncestors}`);
  }
  return directives.join('; ');
}

export interface OfflineLibraryHeaderOptions {
  contentType: string;
  contentLength?: number;
  cacheable?: boolean;
  contentEncoding?: string;
}

export function buildOfflineLibraryHeaders(
  options: OfflineLibraryHeaderOptions,
): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': options.contentType,
  };
  if (options.contentLength !== undefined) {
    headers['Content-Length'] = String(options.contentLength);
  }
  headers['X-Content-Type-Options'] = 'nosniff';
  headers['Cache-Control'] = options.cacheable === false ? 'no-store' : IMMUTABLE_CACHE_CONTROL;
  headers['Referrer-Policy'] = 'no-referrer';
  headers['Cross-Origin-Resource-Policy'] = 'cross-origin';
  headers['Access-Control-Allow-Origin'] = '*';
  headers['Content-Security-Policy'] = SANDBOX_NONE_CSP;
  if (options.contentEncoding) {
    headers['Content-Encoding'] = options.contentEncoding;
  }
  return headers;
}

export interface ArtifactBlobHeaderOptions {
  contentType: string;
  cacheControl?: string;
}

export function buildArtifactBlobHeaders(
  options: ArtifactBlobHeaderOptions,
): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': options.contentType,
    'Accept-Ranges': 'bytes',
    'Access-Control-Allow-Origin': '*',
    'Cross-Origin-Resource-Policy': 'cross-origin',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': options.cacheControl ?? IMMUTABLE_CACHE_CONTROL,
  };
  if (normalizeBaseMimeType(options.contentType) !== 'application/pdf') {
    headers['Content-Security-Policy'] = SANDBOX_NONE_CSP;
  }
  return headers;
}

export interface LocalArtifactHeaderOptions {
  contentType: string;
  contentLength: number;
  isHtml?: boolean;
  originSrc: string;
  extraFrameAncestors?: readonly string[];
  cacheControl: string;
  etag: string;
  vary?: string;
}

export function buildLocalArtifactHeaders(
  options: LocalArtifactHeaderOptions,
): Record<string, string> {
  const { extra, value: frameAncestors } = buildLocalFrameAncestors(options.extraFrameAncestors);
  const isHtml = options.isHtml ?? isTextHtmlMimeType(options.contentType);
  const headers: Record<string, string> = {
    'Content-Type': options.contentType,
    'Content-Length': String(options.contentLength),
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Resource-Policy': 'cross-origin',
    'Access-Control-Allow-Origin': '*',
    'Vary': options.vary ?? 'Accept, Sec-Fetch-Mode',
    'Cache-Control': options.cacheControl,
    'ETag': options.etag,
  };
  if (isHtml) {
    headers['Content-Security-Policy'] =
      `default-src ${options.originSrc} data: blob:; script-src 'unsafe-inline' 'wasm-unsafe-eval' ${options.originSrc} blob:; worker-src ${options.originSrc} blob:; style-src 'unsafe-inline' ${options.originSrc}; img-src ${options.originSrc} data: blob:; font-src ${options.originSrc} data:; media-src ${options.originSrc} data: blob:; connect-src ${options.originSrc} data: blob:; object-src 'none'; base-uri 'self'; frame-ancestors ${frameAncestors}`;
    headers['Permissions-Policy'] = 'fullscreen=*, autoplay=*, clipboard-write=*';
  } else if (isActiveXmlOrSvgMimeType(options.contentType)) {
    headers['Content-Security-Policy'] = buildActiveXmlSvgCsp({
      originSrc: options.originSrc,
      frameAncestors,
    });
  } else if (extra.length > 0) {
    headers['Content-Security-Policy'] = `frame-ancestors ${frameAncestors}`;
  }
  return headers;
}

export interface LanArtifactPageHeaderOptions {
  contentType: string;
  contentLength: number;
  isHtml?: boolean;
}

export function buildLanArtifactPageHeaders(
  options: LanArtifactPageHeaderOptions,
): Record<string, string> {
  const isHtml = options.isHtml ?? isTextHtmlMimeType(options.contentType);
  const csp =
    !isHtml && isActiveXmlOrSvgMimeType(options.contentType)
      ? buildActiveXmlSvgCsp({ originSrc: "'self'" })
      : "sandbox allow-scripts allow-forms allow-modals allow-popups allow-downloads allow-pointer-lock; default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob:; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' data: blob:; connect-src 'self' data: blob:;";
  return {
    'Content-Type': options.contentType,
    'Content-Length': String(options.contentLength),
    'Access-Control-Allow-Origin': '*',
    'Cross-Origin-Resource-Policy': 'cross-origin',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': csp,
  };
}

export interface WorkspacePreviewHeaderOptions {
  mimeType: string;
  contentLength: number;
  previewSelfOrigin: string;
  extraFrameAncestors?: readonly string[];
}

export function buildWorkspacePreviewHeaders(
  options: WorkspacePreviewHeaderOptions,
): Record<string, string> {
  const { extra, value: frameAncestorsList } = buildLocalFrameAncestors(
    options.extraFrameAncestors,
  );
  let cspHeader: string | null = null;
  if (isHtmlOrXhtmlMimeType(options.mimeType)) {
    cspHeader = `default-src ${options.previewSelfOrigin} data: blob:; script-src 'unsafe-inline' ${options.previewSelfOrigin} blob:; style-src 'unsafe-inline' ${options.previewSelfOrigin}; img-src ${options.previewSelfOrigin} data: blob:; font-src ${options.previewSelfOrigin} data:; media-src ${options.previewSelfOrigin} data: blob:; connect-src ${options.previewSelfOrigin}; form-action 'none'; object-src 'none'; base-uri 'self'; frame-ancestors ${frameAncestorsList}`;
  } else if (isActiveXmlOrSvgMimeType(options.mimeType)) {
    cspHeader = buildActiveXmlSvgCsp({
      originSrc: options.previewSelfOrigin,
      frameAncestors: extra.length > 0 ? frameAncestorsList : undefined,
    });
  } else if (extra.length > 0) {
    cspHeader = `frame-ancestors ${frameAncestorsList}`;
  }

  return {
    'Content-Type': options.mimeType,
    'Content-Length': String(options.contentLength),
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Resource-Policy': 'cross-origin',
    'Access-Control-Allow-Origin': '*',
    ...(cspHeader ? { 'Content-Security-Policy': cspHeader } : {}),
    'X-Robots-Tag': 'noindex',
  };
}

export interface PublicArtifactSecurityHeaderOptions {
  isSubdomain?: boolean;
  isHtml?: boolean;
}

export function buildPublicArtifactSecurityHeaders(
  options: PublicArtifactSecurityHeaderOptions = {},
): Record<string, string> {
  const { isSubdomain = false, isHtml = false } = options;
  const csp = isHtml
    ? [
        "default-src 'self' blob: data:",
        "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob: data:",
        "style-src 'self' 'unsafe-inline' blob: data:",
        "img-src 'self' blob: data: https:",
        "font-src 'self' blob: data:",
        "media-src 'self' blob: data:",
        "connect-src 'self' blob: data:",
        "worker-src 'self' blob:",
        "object-src 'none'",
        "base-uri 'none'",
        "frame-ancestors 'none'",
        ...(isSubdomain ? [] : ['sandbox allow-scripts']),
      ].join('; ')
    : PUBLIC_NON_HTML_CSP;

  return {
    'Content-Security-Policy': csp,
    'X-Robots-Tag': 'noindex, nofollow',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  };
}
