/**
 * Hi0 Artifacts Public Share Edge Worker (Cloudflare Workers + R2 + D1)
 *
 * Dual-surface public hosting for Hi0 Artifacts:
 * - Human browsers (`https://<slug>.<rootDomain>/`): interactive Artifact HTML/JS/WebGL2/WebGPU
 *   with OpenGraph social card metadata, shared immutable `/__hi0_libs/*`, and an isolated
 *   collapsible "Built with Hi0 / Copy for Agent" corner badge.
 * - AI Agents (`Accept: text/markdown` or `GET /agent.md`): scrubbed Markdown reference brief
 *   with `X-Markdown-Tokens` and `Content-Signal: ai-train=no, search=yes, ai-input=yes`.
 *
 * Strictly zero module-level request state, Web Crypto timing-safe comparisons, and structured JSON logs.
 */

export interface R2ObjectBodyLike {
  readonly key: string;
  readonly size: number;
  readonly httpEtag?: string;
  readonly httpMetadata?: {
    contentType?: string;
    contentEncoding?: string;
    cacheControl?: string;
  };
  readonly body: ReadableStream<Uint8Array> | null;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface R2ListResultLike {
  objects: ReadonlyArray<{ key: string }>;
  truncated: boolean;
  cursor?: string;
}

export interface R2BucketLike {
  get(key: string): Promise<R2ObjectBodyLike | null>;
  put(
    key: string,
    value: ReadableStream<Uint8Array> | ArrayBuffer | ArrayBufferView | string,
    options?: {
      httpMetadata?: {
        contentType?: string;
        contentEncoding?: string;
        cacheControl?: string;
      };
    },
  ): Promise<unknown>;
  delete(keys: string | string[]): Promise<void>;
  list(options?: { prefix?: string; cursor?: string; limit?: number }): Promise<R2ListResultLike>;
}

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<{ success: boolean; meta?: { changes?: number } }>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
}

export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

export interface ShareWorkerEnv {
  ARTIFACTS_BUCKET: R2BucketLike;
  SHARE_DB: D1DatabaseLike;
  /** Isolated public share root domain (default `hi0.app`, cleanly isolated from primary `hi0.dev`). */
  SHARE_ROOT_DOMAIN?: string;
  /** Primary marketing/download URL linked from the corner badge (default `https://hi0.dev`). */
  HI0_HOME_URL?: string;
  /** Shared `/__hi0_libs/` R2 prefix version (default `v1`). */
  LIBS_VERSION?: string;
  /** Secret protecting `/api/v1/admin/*` endpoints (shared lib sync & emergency takedown). */
  ADMIN_SECRET?: string;
  /** Optional per-owner active share quota (default 20). */
  MAX_SHARES_PER_OWNER?: string;
  /** Optional daily publish quota per owner (default 40). */
  MAX_DAILY_PUBLISHES?: string;
}

interface SharedArtifactRow {
  slug: string;
  artifact_id: string;
  owner_hash: string;
  title: string;
  description: string;
  current_version: number;
  libs_version: string;
  file_count: number;
  total_bytes: number;
  has_reference: number;
  has_thumb: number;
  visibility: string;
  abuse_state: string;
  created_at: number;
  updated_at: number;
}

interface ShareUploadFileInput {
  path: string;
  contentType?: string;
  encoding?: 'utf8' | 'base64';
  data: string;
}

interface PublishSharePayload {
  artifactId: string;
  slug?: string;
  title: string;
  description?: string;
  libsVersion?: string;
  files: ShareUploadFileInput[];
  referenceMarkdown?: string;
  thumbBase64?: string;
}

const ARTIFACT_CONTENT_SIGNAL = 'ai-train=no, search=yes, ai-input=yes';
const MAX_BUNDLE_FILES = 200;
const MAX_BUNDLE_BYTES = 10 * 1024 * 1024; // 10 MiB total decoded bundle
const MAX_SINGLE_FILE_BYTES = 4 * 1024 * 1024; // 4 MiB per individual file
const MAX_THUMB_BYTES = 512 * 1024; // 512 KiB thumbnail
const MAX_REFERENCE_BYTES = 256 * 1024; // 256 KiB agent.md
const DEFAULT_MAX_SHARES_PER_OWNER = 20;
const DEFAULT_MAX_DAILY_PUBLISHES = 40;
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{4,61})[a-z0-9]$/;
const LIB_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;

// Reserved subdomain segments & exact names (modeled on Antigravity .cloud.run safety guardrails)
const RESERVED_SLUGS = new Set([
  'www',
  'api',
  'admin',
  'auth',
  'login',
  'signin',
  'signup',
  'account',
  'accounts',
  'billing',
  'support',
  'status',
  'docs',
  'help',
  'cdn',
  'static',
  'assets',
  'libs',
  'app',
  'apps',
  'hi0',
  'hi0-app',
  'cloud',
  'workers',
  'cloudflare',
  'canary',
  'development',
  'preview',
  'production',
  'dl',
  'stats',
  'design',
  'demo',
  'share',
  'sandbox',
  'staging',
  'testing',
  'mail',
  'smtp',
  'imap',
  'ftp',
  'ns1',
  'ns2',
  'security',
  'abuse',
  'report',
  'verify',
  'oauth',
]);

const RESERVED_SEGMENTS = new Set(['admin', 'api', 'auth', 'cloud', 'www', 'oauth', 'hi0']);

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.cjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.wasm': 'application/wasm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.csv': 'text/csv; charset=utf-8',
};

function logEvent(
  level: 'info' | 'warn' | 'error',
  event: string,
  fields: Record<string, unknown> = {},
): void {
  const payload = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    event,
    ...fields,
  });
  if (level === 'error') {
    console.error(payload);
  } else {
    console.log(payload);
  }
}

function jsonResponse(
  status: number,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...(extraHeaders ?? {}),
    },
  });
}

function escapeHtmlAttr(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function guessContentType(path: string): string {
  const dot = path.lastIndexOf('.');
  if (dot >= 0) {
    const ext = path.slice(dot).toLowerCase();
    if (MIME_BY_EXT[ext]) return MIME_BY_EXT[ext]!;
  }
  return 'application/octet-stream';
}

function normalizeRelativeAssetPath(rawPath: string): string | null {
  const clean = rawPath.replace(/\\/g, '/').replace(/^\/+/, '').trim();
  if (!clean || clean.length > 240) return null;
  if (clean.includes('\0') || clean.startsWith('_hi0_')) return null;
  const parts = clean.split('/').filter(Boolean);
  if (parts.length === 0) return null;
  for (const seg of parts) {
    if (seg === '.' || seg === '..') return null;
  }
  return parts.join('/');
}

export function validateShareSlug(rawSlug: string): { ok: true; slug: string } | { ok: false; error: string } {
  const slug = rawSlug.trim().toLowerCase();
  if (!slug) {
    return { ok: false, error: 'Subdomain slug is required.' };
  }
  if (slug.startsWith('xn--')) {
    return { ok: false, error: 'Punycode subdomains starting with xn-- are not allowed.' };
  }
  if (!SLUG_RE.test(slug)) {
    return {
      ok: false,
      error:
        'Subdomain must be 6–63 lowercase letters, digits, or hyphens, starting and ending with a letter or digit.',
    };
  }
  if (slug.includes('--')) {
    return { ok: false, error: 'Subdomain cannot contain consecutive hyphens.' };
  }
  if (RESERVED_SLUGS.has(slug)) {
    return { ok: false, error: `Subdomain "${slug}" is reserved.` };
  }
  const segments = slug.split('-');
  if (segments.some((seg) => RESERVED_SEGMENTS.has(seg))) {
    return { ok: false, error: `Subdomain "${slug}" contains a reserved segment.` };
  }
  return { ok: true, slug };
}

function randomBase36Suffix(length = 6): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += alphabet[bytes[i]! % alphabet.length]!;
  }
  return out;
}

export function generateShareSlug(title: string): string {
  const asciiPrefix = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .split('-')
    .filter((seg) => seg && !RESERVED_SEGMENTS.has(seg))
    .join('-')
    .slice(0, 28)
    .replace(/-+$/g, '');
  const suffix = randomBase36Suffix(6);
  const candidate = asciiPrefix ? `${asciiPrefix}-${suffix}` : `work-${suffix}`;
  const checked = validateShareSlug(candidate);
  return checked.ok ? checked.slug : `work-${randomBase36Suffix(8)}`;
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

function timingSafeEqualStrings(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i += 1) {
    diff |= ab[i]! ^ bb[i]!;
  }
  return diff === 0;
}

function decodeBase64ToBytes(rawBase64: string): Uint8Array {
  const clean = rawBase64.replace(/\s+/g, '');
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

export function acceptsMarkdown(acceptHeader: string | null | undefined): boolean {
  const raw = (acceptHeader ?? '').trim();
  if (!raw || !raw.toLowerCase().includes('text/markdown')) return false;
  let markdownQ = -1;
  let htmlQ = -1;
  for (const part of raw.split(',')) {
    const segs = part
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean);
    const mediaType = (segs[0] ?? '').toLowerCase();
    if (!mediaType) continue;
    let q = 1;
    for (let i = 1; i < segs.length; i += 1) {
      const m = /^q\s*=\s*([0-9]+(?:\.[0-9]+)?)$/i.exec(segs[i]!);
      if (m) {
        const parsed = Number(m[1]);
        if (Number.isFinite(parsed)) q = Math.max(0, Math.min(1, parsed));
      }
    }
    if (mediaType === 'text/markdown' || mediaType === 'text/x-markdown') {
      markdownQ = Math.max(markdownQ, q);
    } else if (mediaType === 'text/html' || mediaType === 'application/xhtml+xml') {
      htmlQ = Math.max(htmlQ, q);
    }
  }
  return markdownQ > 0 && markdownQ >= htmlQ;
}

export function estimateMarkdownTokens(markdown: string): number {
  if (!markdown) return 0;
  let cjkChars = 0;
  let otherChars = 0;
  for (let i = 0; i < markdown.length; i += 1) {
    const code = markdown.charCodeAt(i);
    if ((code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3400 && code <= 0x4dbf)) {
      cjkChars += 1;
    } else {
      otherChars += 1;
    }
  }
  return Math.max(1, Math.ceil(cjkChars * 1.15 + otherChars / 4));
}

function isPathFallbackHost(hostname: string, cleanRoot: string): boolean {
  return (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname.endsWith('.workers.dev') ||
    !cleanRoot
  );
}

function buildPublicUrls(
  reqUrl: URL,
  rootDomain: string,
  slug: string,
): { url: string; referenceUrl: string; thumbUrl: string } {
  const cleanRoot = rootDomain.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const reqHost = reqUrl.hostname.toLowerCase();
  const isLocalDev = isPathFallbackHost(reqHost, cleanRoot);

  if (isLocalDev) {
    const base = `${reqUrl.origin}/s/${encodeURIComponent(slug)}`;
    return {
      url: `${base}/`,
      referenceUrl: `${base}/agent.md`,
      thumbUrl: `${base}/_hi0_thumb.jpg`,
    };
  }
  const base = `https://${slug}.${cleanRoot}`;
  return {
    url: `${base}/`,
    referenceUrl: `${base}/agent.md`,
    thumbUrl: `${base}/_hi0_thumb.jpg`,
  };
}

type IncomingSlugRoute =
  | { kind: 'serve'; slug: string; assetPath: string; isSubdomain: boolean }
  | { kind: 'redirect'; location: string };

function resolveIncomingSlugRoute(
  reqUrl: URL,
  rootDomain: string,
): IncomingSlugRoute | null {
  const cleanRoot = rootDomain.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const host = reqUrl.hostname.toLowerCase();

  // 1. Subdomain routing: `https://<slug>.<rootDomain>/<assetPath>`
  if (cleanRoot && host.endsWith(`.${cleanRoot}`)) {
    const sub = host.slice(0, host.length - cleanRoot.length - 1);
    if (sub && !sub.includes('.') && sub !== 'www' && sub !== 'api') {
      return {
        kind: 'serve',
        slug: sub,
        assetPath: reqUrl.pathname.replace(/^\/+/, ''),
        isSubdomain: true,
      };
    }
  }

  // 2. Path fallback routing for local `cf dev` or `workers.dev`: `/s/<slug>/<assetPath>`
  //    On configured custom domains (e.g. apex `hi0.app`), redirect valid slugs to their isolated subdomain.
  if (reqUrl.pathname.startsWith('/s/')) {
    const rest = reqUrl.pathname.slice('/s/'.length);
    const slashIdx = rest.indexOf('/');
    const slug = (slashIdx >= 0 ? rest.slice(0, slashIdx) : rest).trim().toLowerCase();
    const assetPath = slashIdx >= 0 ? rest.slice(slashIdx + 1).replace(/^\/+/, '') : '';
    if (slug) {
      if (isPathFallbackHost(host, cleanRoot)) {
        return { kind: 'serve', slug, assetPath, isSubdomain: false };
      }
      const checked = validateShareSlug(slug);
      if (checked.ok && cleanRoot) {
        return {
          kind: 'redirect',
          location: `https://${checked.slug}.${cleanRoot}/${assetPath}${reqUrl.search}`,
        };
      }
    }
  }

  return null;
}

function buildPublicHtmlEnhancements(opts: {
  slug: string;
  title: string;
  description: string;
  pageUrl: string;
  referenceUrl: string;
  thumbUrl: string | null;
  hi0HomeUrl: string;
  hasReference: boolean;
}): { headTags: string; badgeScript: string } {
  const safeTitle = escapeHtmlAttr(opts.title);
  const safeDesc = escapeHtmlAttr(
    opts.description || 'Interactive Artifact built with Hi0 Computer — playable in browser & readable by AI agents.',
  );
  const safeUrl = escapeHtmlAttr(opts.pageUrl);
  const safeRef = escapeHtmlAttr(opts.referenceUrl);
  const safeHome = escapeHtmlAttr(opts.hi0HomeUrl);

  const headLines = [
    '<meta name="robots" content="noindex, nofollow">',
    `<meta property="og:type" content="website">`,
    `<meta property="og:title" content="${safeTitle}">`,
    `<meta property="og:description" content="${safeDesc}">`,
    `<meta property="og:url" content="${safeUrl}">`,
    `<meta name="twitter:card" content="${opts.thumbUrl ? 'summary_large_image' : 'summary'}">`,
    `<meta name="twitter:title" content="${safeTitle}">`,
    `<meta name="twitter:description" content="${safeDesc}">`,
    ...(opts.thumbUrl
      ? [
          `<meta property="og:image" content="${escapeHtmlAttr(opts.thumbUrl)}">`,
          `<meta name="twitter:image" content="${escapeHtmlAttr(opts.thumbUrl)}">`,
        ]
      : []),
    `<link rel="alternate" type="text/markdown" href="${safeRef}" title="Agent Reference (Markdown)">`,
  ];

  const badgePayload = JSON.stringify({
    slug: opts.slug,
    refUrl: opts.referenceUrl,
    homeUrl: opts.hi0HomeUrl,
    hasRef: opts.hasReference,
  }).replace(/</g, '\\u003c');

  // Lightweight Shadow-DOM corner badge so it never inherits or breaks Artifact CSS/WebGL layouts
  const badgeScript = `<script data-hi0-share-badge="1">(function(){if(window.__hi0ShareBadgeMounted)return;window.__hi0ShareBadgeMounted=true;var cfg=${badgePayload};var mount=function(){if(!document.body)return;var host=document.createElement('div');host.style.cssText='position:fixed;right:12px;bottom:12px;z-index:2147483640;pointer-events:auto;';var sr=host.attachShadow({mode:'open'});sr.innerHTML='<style>:host{all:initial;font-family:-apple-system,BlinkMacSystemFont,Inter,system-ui,sans-serif}.wrap{display:inline-flex;align-items:center;gap:6px;padding:5px 10px;border-radius:999px;background:rgba(19,19,20,.88);border:1px solid rgba(255,255,255,.14);color:#e3e3e3;font-size:11.5px;line-height:1;box-shadow:0 4px 16px rgba(0,0,0,.32)}a,button{all:unset;cursor:pointer;display:inline-flex;align-items:center;gap:4px;color:inherit;font-weight:500}a:hover,button:hover{color:#fff}.sep{width:1px;height:11px;background:rgba(255,255,255,.18)}.x{opacity:.6;padding:0 2px;font-size:13px}.x:hover{opacity:1}</style><div class="wrap"><a href="${safeHome}" target="_blank" rel="noopener noreferrer">Built with Hi0</a>'+(cfg.hasRef?'<span class="sep"></span><button type="button" id="cp">Copy for Agent</button>':'')+'<button type="button" class="x" id="cl" aria-label="Hide">&times;</button></div>';var cp=sr.getElementById('cp');if(cp){cp.addEventListener('click',function(){cp.textContent='Copying...';fetch(cfg.refUrl,{headers:{Accept:'text/markdown'}}).then(function(r){return r.text()}).then(function(t){return navigator.clipboard.writeText(t)}).then(function(){cp.textContent='Copied!';setTimeout(function(){cp.textContent='Copy for Agent'},1800)}).catch(function(){window.open(cfg.refUrl,'_blank','noopener')})})}var cl=sr.getElementById('cl');if(cl){cl.addEventListener('click',function(){host.remove()})}document.body.appendChild(host)};if(document.readyState==='loading'){document.addEventListener('DOMContentLoaded',mount,{once:true})}else{mount()}})();</script>`;

  return { headTags: headLines.join('\n'), badgeScript };
}

function injectPublicEnhancementsIntoHtml(
  html: string,
  enhancements: { headTags: string; badgeScript: string },
): string {
  let out = html;
  if (/<\/head>/i.test(out)) {
    out = out.replace(/<\/head>/i, () => `${enhancements.headTags}\n</head>`);
  } else {
    out = `${enhancements.headTags}\n${out}`;
  }
  if (/<\/body>/i.test(out)) {
    out = out.replace(/<\/body>/i, () => `${enhancements.badgeScript}\n</body>`);
  } else {
    out = `${out}\n${enhancements.badgeScript}`;
  }
  return out;
}

async function purgeR2Prefix(bucket: R2BucketLike, prefix: string): Promise<void> {
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, cursor, limit: 500 });
    const keys = page.objects.map((o) => o.key);
    if (keys.length > 0) {
      await bucket.delete(keys);
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}

interface PublicSecurityHeaderOptions {
  isSubdomain?: boolean;
  isHtml?: boolean;
}

function publicArtifactSecurityHeaders(
  opts: PublicSecurityHeaderOptions = {},
): Record<string, string> {
  const { isSubdomain = false, isHtml = false } = opts;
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
    : "default-src 'none'; sandbox";

  return {
    'content-security-policy': csp,
    'x-robots-tag': 'noindex, nofollow',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'cross-origin-opener-policy': 'same-origin',
    'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  };
}

export function createShareWorkerHandler() {
  return {
    async fetch(
      request: Request,
      env: ShareWorkerEnv,
      ctx: ExecutionContextLike,
    ): Promise<Response> {
      const reqUrl = new URL(request.url);
      const method = request.method.toUpperCase();
      const rootDomain = (env.SHARE_ROOT_DOMAIN || 'hi0.app').trim().toLowerCase();
      const hi0HomeUrl = (env.HI0_HOME_URL || 'https://hi0.dev').trim();
      const defaultLibsVersion = (env.LIBS_VERSION || 'v1').trim() || 'v1';

      // 1. Health check
      if (reqUrl.pathname === '/api/health' && method === 'GET') {
        return jsonResponse(200, {
          ok: true,
          service: 'hi0-share-worker',
          rootDomain,
          libsVersion: defaultLibsVersion,
        });
      }

      // 2. Shared global offline libraries (`/__hi0_libs/<name>` or `/a/_libs/<name>`)
      if (
        (reqUrl.pathname.startsWith('/__hi0_libs/') || reqUrl.pathname.startsWith('/a/_libs/')) &&
        (method === 'GET' || method === 'HEAD')
      ) {
        const prefix = reqUrl.pathname.startsWith('/__hi0_libs/') ? '/__hi0_libs/' : '/a/_libs/';
        const rawLibName = decodeURIComponent(reqUrl.pathname.slice(prefix.length)).trim();
        if (!LIB_NAME_RE.test(rawLibName) || rawLibName.includes('..')) {
          return new Response('Invalid library name', { status: 400 });
        }
        const obj = await env.ARTIFACTS_BUCKET.get(`_libs/${defaultLibsVersion}/${rawLibName}`);
        if (!obj) {
          return new Response('Library not found', { status: 404 });
        }
        const headers: Record<string, string> = {
          'content-type': obj.httpMetadata?.contentType || guessContentType(rawLibName),
          'cache-control': 'public, max-age=31536000, immutable',
          'access-control-allow-origin': '*',
          'x-content-type-options': 'nosniff',
        };
        if (obj.httpMetadata?.contentEncoding) {
          headers['content-encoding'] = obj.httpMetadata.contentEncoding;
        }
        return new Response(method === 'HEAD' ? null : obj.body, { status: 200, headers });
      }

      // 3. Admin APIs (protected by constant-time `ADMIN_SECRET` Worker secret)
      if (reqUrl.pathname.startsWith('/api/v1/admin/')) {
        const expectedSecret = (env.ADMIN_SECRET || '').trim();
        const providedSecret = (request.headers.get('x-hi0-admin-secret') || '').trim();
        if (!expectedSecret || !providedSecret || !timingSafeEqualStrings(expectedSecret, providedSecret)) {
          return jsonResponse(403, { ok: false, error: 'Forbidden' });
        }

        // PUT /api/v1/admin/libs/:libName
        if (reqUrl.pathname.startsWith('/api/v1/admin/libs/') && method === 'PUT') {
          const libName = decodeURIComponent(reqUrl.pathname.slice('/api/v1/admin/libs/'.length)).trim();
          if (!LIB_NAME_RE.test(libName) || libName.includes('..')) {
            return jsonResponse(400, { ok: false, error: 'Invalid library name.' });
          }
          const bodyBytes = await request.arrayBuffer();
          if (bodyBytes.byteLength === 0 || bodyBytes.byteLength > MAX_BUNDLE_BYTES) {
            return jsonResponse(400, { ok: false, error: 'Invalid library payload size.' });
          }
          const contentEncoding = request.headers.get('x-hi0-content-encoding') || undefined;
          const contentType = request.headers.get('content-type') || guessContentType(libName);
          await env.ARTIFACTS_BUCKET.put(`_libs/${defaultLibsVersion}/${libName}`, bodyBytes, {
            httpMetadata: {
              contentType,
              ...(contentEncoding ? { contentEncoding } : {}),
              cacheControl: 'public, max-age=31536000, immutable',
            },
          });
          logEvent('info', 'admin.lib_synced', { libName, bytes: bodyBytes.byteLength });
          return jsonResponse(200, { ok: true, libName, bytes: bodyBytes.byteLength });
        }

        // DELETE /api/v1/admin/shares/:slug (emergency abuse takedown)
        if (reqUrl.pathname.startsWith('/api/v1/admin/shares/') && method === 'DELETE') {
          const slug = decodeURIComponent(reqUrl.pathname.slice('/api/v1/admin/shares/'.length))
            .trim()
            .toLowerCase();
          await env.SHARE_DB.prepare(
            `UPDATE shared_artifacts SET abuse_state = 'taken_down', updated_at = ? WHERE slug = ?`,
          )
            .bind(Date.now(), slug)
            .run();
          ctx.waitUntil(purgeR2Prefix(env.ARTIFACTS_BUCKET, `a/${slug}/`));
          logEvent('warn', 'admin.share_takedown', { slug });
          return jsonResponse(200, { ok: true, slug, state: 'taken_down' });
        }

        return jsonResponse(404, { ok: false, error: 'Unknown admin endpoint.' });
      }

      // 4. Public Share Management APIs (`/api/v1/shares`)
      if (reqUrl.pathname === '/api/v1/shares' && method === 'POST') {
        const ownerKey = (request.headers.get('x-hi0-owner-key') || '').trim();
        if (ownerKey.length < 24 || ownerKey.length > 256) {
          return jsonResponse(401, { ok: false, error: 'Missing or invalid X-Hi0-Owner-Key.' });
        }
        const ownerHash = await sha256Hex(ownerKey);

        let payload: PublishSharePayload;
        try {
          payload = (await request.json()) as PublishSharePayload;
        } catch {
          return jsonResponse(400, { ok: false, error: 'Invalid JSON request body.' });
        }

        const artifactId = typeof payload.artifactId === 'string' ? payload.artifactId.trim() : '';
        const title = typeof payload.title === 'string' ? payload.title.trim().slice(0, 140) : '';
        const description =
          typeof payload.description === 'string' ? payload.description.trim().slice(0, 320) : '';
        if (!artifactId || !title || !Array.isArray(payload.files) || payload.files.length === 0) {
          return jsonResponse(400, {
            ok: false,
            error: 'artifactId, title, and non-empty files[] are required.',
          });
        }
        if (payload.files.length > MAX_BUNDLE_FILES) {
          return jsonResponse(413, {
            ok: false,
            error: `Artifact exceeds maximum file count (${MAX_BUNDLE_FILES}).`,
          });
        }

        // Daily publish rate limit check
        const maxDaily = Math.max(1, Number(env.MAX_DAILY_PUBLISHES || DEFAULT_MAX_DAILY_PUBLISHES));
        const dayBucket = new Date().toISOString().slice(0, 10);
        const rateRow = await env.SHARE_DB.prepare(
          `SELECT publish_count FROM share_rate_limits WHERE owner_hash = ? AND day_bucket = ?`,
        )
          .bind(ownerHash, dayBucket)
          .first<{ publish_count: number }>();
        if ((rateRow?.publish_count ?? 0) >= maxDaily) {
          return jsonResponse(429, {
            ok: false,
            error: `Daily publish limit (${maxDaily}) reached. Please try again tomorrow.`,
          });
        }

        // Resolve target slug (existing share by artifactId+owner, explicit slug, or generated slug)
        const existingByArtifact = await env.SHARE_DB.prepare(
          `SELECT * FROM shared_artifacts WHERE artifact_id = ? AND owner_hash = ? LIMIT 1`,
        )
          .bind(artifactId, ownerHash)
          .first<SharedArtifactRow>();

        let slug: string;
        if (typeof payload.slug === 'string' && payload.slug.trim()) {
          const checked = validateShareSlug(payload.slug);
          if (!checked.ok) {
            return jsonResponse(400, { ok: false, error: checked.error });
          }
          slug = checked.slug;
        } else if (existingByArtifact) {
          slug = existingByArtifact.slug;
        } else {
          slug = generateShareSlug(title);
        }

        const existingBySlug = await env.SHARE_DB.prepare(
          `SELECT * FROM shared_artifacts WHERE slug = ? LIMIT 1`,
        )
          .bind(slug)
          .first<SharedArtifactRow>();

        if (existingBySlug) {
          if (existingBySlug.abuse_state === 'taken_down') {
            return jsonResponse(410, { ok: false, error: 'This subdomain has been disabled.' });
          }
          if (!timingSafeEqualStrings(existingBySlug.owner_hash, ownerHash)) {
            return jsonResponse(409, {
              ok: false,
              error: `Subdomain "${slug}" is already taken.`,
            });
          }
        } else {
          // Enforce active share count quota for brand-new shares
          const maxShares = Math.max(1, Number(env.MAX_SHARES_PER_OWNER || DEFAULT_MAX_SHARES_PER_OWNER));
          const countRow = await env.SHARE_DB.prepare(
            `SELECT COUNT(*) AS cnt FROM shared_artifacts WHERE owner_hash = ? AND abuse_state = 'active'`,
          )
            .bind(ownerHash)
            .first<{ cnt: number }>();
          if ((countRow?.cnt ?? 0) >= maxShares) {
            return jsonResponse(403, {
              ok: false,
              error: `Active share quota (${maxShares}) reached. Unpublish an older share first.`,
            });
          }
        }

        // Validate & decode bundle files before writing to R2
        const decodedFiles: Array<{ path: string; bytes: Uint8Array; contentType: string }> = [];
        let totalBytes = 0;
        let hasIndexHtml = false;
        const encoder = new TextEncoder();

        for (const f of payload.files) {
          const normPath = normalizeRelativeAssetPath(typeof f.path === 'string' ? f.path : '');
          if (!normPath) {
            return jsonResponse(400, { ok: false, error: `Invalid file path: ${String(f.path)}` });
          }
          let bytes: Uint8Array;
          try {
            bytes =
              f.encoding === 'base64'
                ? decodeBase64ToBytes(f.data)
                : encoder.encode(typeof f.data === 'string' ? f.data : '');
          } catch {
            return jsonResponse(400, { ok: false, error: `Invalid file encoding for ${normPath}` });
          }
          if (bytes.byteLength > MAX_SINGLE_FILE_BYTES) {
            return jsonResponse(413, {
              ok: false,
              error: `File "${normPath}" exceeds 4 MiB limit.`,
            });
          }
          totalBytes += bytes.byteLength;
          if (totalBytes > MAX_BUNDLE_BYTES) {
            return jsonResponse(413, {
              ok: false,
              error: 'Total artifact bundle exceeds 10 MiB limit.',
            });
          }
          if (normPath === 'index.html') hasIndexHtml = true;
          decodedFiles.push({
            path: normPath,
            bytes,
            contentType: guessContentType(normPath),
          });
        }

        if (!hasIndexHtml) {
          return jsonResponse(400, {
            ok: false,
            error: 'Bundle must include an index.html entrypoint.',
          });
        }

        const refMd =
          typeof payload.referenceMarkdown === 'string' ? payload.referenceMarkdown.trim() : '';
        const refBytes = refMd ? encoder.encode(refMd) : null;
        if (refBytes && refBytes.byteLength > MAX_REFERENCE_BYTES) {
          return jsonResponse(413, { ok: false, error: 'Agent reference exceeds 256 KiB limit.' });
        }

        let thumbBytes: Uint8Array | null = null;
        if (typeof payload.thumbBase64 === 'string' && payload.thumbBase64.trim()) {
          try {
            thumbBytes = decodeBase64ToBytes(payload.thumbBase64);
          } catch {
            thumbBytes = null;
          }
          if (thumbBytes && thumbBytes.byteLength > MAX_THUMB_BYTES) {
            thumbBytes = null;
          }
        }

        const now = Date.now();
        const nextVersion = existingBySlug ? existingBySlug.current_version + 1 : 1;
        const libsVersion =
          typeof payload.libsVersion === 'string' && /^[a-z0-9._-]{1,24}$/i.test(payload.libsVersion)
            ? payload.libsVersion
            : defaultLibsVersion;
        const versionPrefix = `a/${slug}/v${nextVersion}/`;

        // Upload versioned files, agent.md, and thumbnail to R2
        await Promise.all([
          ...decodedFiles.map((file) =>
            env.ARTIFACTS_BUCKET.put(`${versionPrefix}${file.path}`, file.bytes, {
              httpMetadata: {
                contentType: file.contentType,
                cacheControl:
                  file.path === 'index.html'
                    ? 'public, max-age=60, stale-while-revalidate=300'
                    : 'public, max-age=31536000, immutable',
              },
            }),
          ),
          ...(refBytes
            ? [
                env.ARTIFACTS_BUCKET.put(`${versionPrefix}_hi0_agent.md`, refBytes, {
                  httpMetadata: {
                    contentType: 'text/markdown; charset=utf-8',
                    cacheControl: 'public, max-age=60',
                  },
                }),
              ]
            : []),
          ...(thumbBytes
            ? [
                env.ARTIFACTS_BUCKET.put(`${versionPrefix}_hi0_thumb.jpg`, thumbBytes, {
                  httpMetadata: {
                    contentType: 'image/jpeg',
                    cacheControl: 'public, max-age=86400',
                  },
                }),
              ]
            : []),
        ]);

        // Upsert D1 record + increment daily rate counter
        await env.SHARE_DB.prepare(
          `INSERT INTO shared_artifacts (
            slug, artifact_id, owner_hash, title, description, current_version, libs_version,
            file_count, total_bytes, has_reference, has_thumb, visibility, abuse_state, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unlisted', 'active', ?, ?)
          ON CONFLICT(slug) DO UPDATE SET
            title = excluded.title,
            description = excluded.description,
            current_version = excluded.current_version,
            libs_version = excluded.libs_version,
            file_count = excluded.file_count,
            total_bytes = excluded.total_bytes,
            has_reference = excluded.has_reference,
            has_thumb = excluded.has_thumb,
            updated_at = excluded.updated_at`,
        )
          .bind(
            slug,
            artifactId,
            ownerHash,
            title,
            description,
            nextVersion,
            libsVersion,
            decodedFiles.length,
            totalBytes,
            refBytes ? 1 : 0,
            thumbBytes ? 1 : 0,
            existingBySlug?.created_at ?? now,
            now,
          )
          .run();

        await env.SHARE_DB.prepare(
          `INSERT INTO share_rate_limits (owner_hash, day_bucket, publish_count) VALUES (?, ?, 1)
           ON CONFLICT(owner_hash, day_bucket) DO UPDATE SET publish_count = publish_count + 1`,
        )
          .bind(ownerHash, dayBucket)
          .run();

        // Clean up superseded older R2 version asynchronously
        if (existingBySlug && existingBySlug.current_version > 0) {
          ctx.waitUntil(
            purgeR2Prefix(env.ARTIFACTS_BUCKET, `a/${slug}/v${existingBySlug.current_version}/`),
          );
        }

        const urls = buildPublicUrls(reqUrl, rootDomain, slug);
        logEvent('info', 'share.published', {
          slug,
          version: nextVersion,
          files: decodedFiles.length,
          bytes: totalBytes,
        });
        return jsonResponse(200, {
          ok: true,
          slug,
          url: urls.url,
          referenceUrl: urls.referenceUrl,
          version: nextVersion,
          updatedAt: now,
        });
      }

      // PATCH /api/v1/shares/:slug (rename slug or update title) & DELETE /api/v1/shares/:slug & POST /report
      if (reqUrl.pathname.startsWith('/api/v1/shares/')) {
        const rest = reqUrl.pathname.slice('/api/v1/shares/'.length);
        const parts = rest.split('/').filter(Boolean);
        const slug = decodeURIComponent(parts[0] || '').trim().toLowerCase();
        const subAction = parts[1] || '';

        if (!slug) {
          return jsonResponse(404, { ok: false, error: 'Share not found.' });
        }

        // POST /api/v1/shares/:slug/report (public abuse report)
        if (subAction === 'report' && method === 'POST') {
          let body: { reason?: unknown } = {};
          try {
            body = (await request.json()) as { reason?: unknown };
          } catch {
            // Allow empty reason
          }
          const reason =
            typeof body.reason === 'string' && body.reason.trim()
              ? body.reason.trim().slice(0, 400)
              : 'unspecified';
          const ipHash = await sha256Hex(
            request.headers.get('cf-connecting-ip') || 'anonymous',
          );
          await env.SHARE_DB.prepare(
            `INSERT INTO share_reports (id, slug, reason, reporter_ip_hash, created_at) VALUES (?, ?, ?, ?, ?)`,
          )
            .bind(crypto.randomUUID(), slug, reason, ipHash, Date.now())
            .run();
          logEvent('warn', 'share.reported', { slug, reason: reason.slice(0, 80) });
          return jsonResponse(200, { ok: true, reported: true });
        }

        // Owner-authenticated PATCH / DELETE
        const ownerKey = (request.headers.get('x-hi0-owner-key') || '').trim();
        if (ownerKey.length < 24 || ownerKey.length > 256) {
          return jsonResponse(401, { ok: false, error: 'Missing or invalid X-Hi0-Owner-Key.' });
        }
        const ownerHash = await sha256Hex(ownerKey);
        const row = await env.SHARE_DB.prepare(
          `SELECT * FROM shared_artifacts WHERE slug = ? LIMIT 1`,
        )
          .bind(slug)
          .first<SharedArtifactRow>();
        if (!row) {
          return jsonResponse(404, { ok: false, error: 'Share not found.' });
        }
        if (!timingSafeEqualStrings(row.owner_hash, ownerHash)) {
          return jsonResponse(403, { ok: false, error: 'Forbidden' });
        }

        if (!subAction && method === 'DELETE') {
          await env.SHARE_DB.prepare(`DELETE FROM shared_artifacts WHERE slug = ?`)
            .bind(slug)
            .run();
          ctx.waitUntil(purgeR2Prefix(env.ARTIFACTS_BUCKET, `a/${slug}/`));
          logEvent('info', 'share.unpublished', { slug });
          return jsonResponse(200, { ok: true, slug, unpublished: true });
        }

        if (!subAction && method === 'PATCH') {
          let body: { slug?: unknown; title?: unknown; description?: unknown } = {};
          try {
            body = (await request.json()) as {
              slug?: unknown;
              title?: unknown;
              description?: unknown;
            };
          } catch {
            return jsonResponse(400, { ok: false, error: 'Invalid JSON body.' });
          }

          const nextTitle =
            typeof body.title === 'string' && body.title.trim()
              ? body.title.trim().slice(0, 140)
              : row.title;
          const nextDesc =
            typeof body.description === 'string'
              ? body.description.trim().slice(0, 320)
              : row.description;
          let targetSlug = slug;

          if (typeof body.slug === 'string' && body.slug.trim().toLowerCase() !== slug) {
            const checked = validateShareSlug(body.slug);
            if (!checked.ok) {
              return jsonResponse(400, { ok: false, error: checked.error });
            }
            const conflict = await env.SHARE_DB.prepare(
              `SELECT slug FROM shared_artifacts WHERE slug = ? LIMIT 1`,
            )
              .bind(checked.slug)
              .first<{ slug: string }>();
            if (conflict) {
              return jsonResponse(409, {
                ok: false,
                error: `Subdomain "${checked.slug}" is already taken.`,
              });
            }
            targetSlug = checked.slug;

            // Copy current version objects from old slug prefix to new slug prefix in R2
            // using bounded concurrent streaming to avoid Worker 128 MB RAM spikes.
            const oldPrefix = `a/${slug}/v${row.current_version}/`;
            const newPrefix = `a/${targetSlug}/v${row.current_version}/`;
            let cursor: string | undefined;
            do {
              const page = await env.ARTIFACTS_BUCKET.list({ prefix: oldPrefix, cursor, limit: 200 });
              const RENAME_CONCURRENCY = 8;
              for (let i = 0; i < page.objects.length; i += RENAME_CONCURRENCY) {
                const batch = page.objects.slice(i, i + RENAME_CONCURRENCY);
                await Promise.all(
                  batch.map(async (item) => {
                    const rel = item.key.slice(oldPrefix.length);
                    const obj = await env.ARTIFACTS_BUCKET.get(item.key);
                    if (!obj) return;
                    await env.ARTIFACTS_BUCKET.put(
                      `${newPrefix}${rel}`,
                      obj.body ?? new Uint8Array(0),
                      {
                        httpMetadata: obj.httpMetadata,
                      },
                    );
                  }),
                );
              }
              cursor = page.truncated ? page.cursor : undefined;
            } while (cursor);
          }

          const now = Date.now();
          if (targetSlug !== slug) {
            await env.SHARE_DB.prepare(
              `UPDATE shared_artifacts SET slug = ?, title = ?, description = ?, updated_at = ? WHERE slug = ?`,
            )
              .bind(targetSlug, nextTitle, nextDesc, now, slug)
              .run();
            ctx.waitUntil(purgeR2Prefix(env.ARTIFACTS_BUCKET, `a/${slug}/`));
          } else {
            await env.SHARE_DB.prepare(
              `UPDATE shared_artifacts SET title = ?, description = ?, updated_at = ? WHERE slug = ?`,
            )
              .bind(nextTitle, nextDesc, now, slug)
              .run();
          }

          const urls = buildPublicUrls(reqUrl, rootDomain, targetSlug);
          logEvent('info', 'share.updated', { oldSlug: slug, slug: targetSlug });
          return jsonResponse(200, {
            ok: true,
            slug: targetSlug,
            url: urls.url,
            referenceUrl: urls.referenceUrl,
            version: row.current_version,
            updatedAt: now,
          });
        }

        return jsonResponse(405, { ok: false, error: 'Method not allowed.' });
      }

      // 5. Public Artifact Dual-Surface Serving (`<slug>.<rootDomain>/*` or `/s/<slug>/*`)
      const resolved = resolveIncomingSlugRoute(reqUrl, rootDomain);
      if (!resolved) {
        if (method === 'GET' || method === 'HEAD') {
          return Response.redirect(hi0HomeUrl, 302);
        }
        return jsonResponse(404, { ok: false, error: 'Not found.' });
      }

      if (method !== 'GET' && method !== 'HEAD') {
        return new Response('Method Not Allowed', { status: 405 });
      }

      if (resolved.kind === 'redirect') {
        return new Response(null, {
          status: 302,
          headers: {
            ...publicArtifactSecurityHeaders({ isSubdomain: false, isHtml: false }),
            location: resolved.location,
          },
        });
      }

      // Edge cache check before hitting D1 or R2 (saves 1 D1 read + 1 R2 read per static asset hit)
      const edgeCache =
        typeof caches !== 'undefined' && caches && 'default' in caches
          ? (caches as unknown as { default?: Cache }).default
          : undefined;
      const cacheKeyUrl = new URL(reqUrl.toString());
      if (acceptsMarkdown(request.headers.get('accept'))) {
        cacheKeyUrl.searchParams.set('__hi0_accept', 'md');
      }
      const edgeCacheKey = new Request(cacheKeyUrl.toString(), { method: 'GET' });
      if (edgeCache) {
        try {
          const cachedRes = await edgeCache.match(edgeCacheKey);
          if (cachedRes) {
            if (method === 'HEAD') {
              return new Response(null, { status: cachedRes.status, headers: cachedRes.headers });
            }
            return cachedRes;
          }
        } catch {
          // Ignore edge cache lookup failure and fall through to origin
        }
      }
      const cacheAndReturn = (response: Response): Response => {
        if (edgeCache && method === 'GET' && response.status === 200) {
          try {
            ctx.waitUntil(edgeCache.put(edgeCacheKey, response.clone()));
          } catch {
            // Non-fatal cache write error
          }
        }
        return response;
      };

      const row = await env.SHARE_DB.prepare(
        `SELECT * FROM shared_artifacts WHERE slug = ? LIMIT 1`,
      )
        .bind(resolved.slug)
        .first<SharedArtifactRow>();

      if (!row) {
        return new Response('Artifact not found', {
          status: 404,
          headers: publicArtifactSecurityHeaders({ isSubdomain: resolved.isSubdomain, isHtml: false }),
        });
      }
      if (row.abuse_state !== 'active') {
        return new Response('This shared artifact is no longer available.', {
          status: 410,
          headers: publicArtifactSecurityHeaders({ isSubdomain: resolved.isSubdomain, isHtml: false }),
        });
      }

      const versionPrefix = `a/${row.slug}/v${row.current_version}/`;
      const assetPath = resolved.assetPath;
      const urls = buildPublicUrls(reqUrl, rootDomain, row.slug);

      // 5a. AI Agent Markdown Reference (`/agent.md`, `/reference.md`, or `Accept: text/markdown` on `/`)
      const wantsMarkdown =
        assetPath === 'agent.md' ||
        assetPath === 'reference.md' ||
        ((assetPath === '' || assetPath === 'index.html') &&
          acceptsMarkdown(request.headers.get('accept')));

      if (wantsMarkdown) {
        const refObj = await env.ARTIFACTS_BUCKET.get(`${versionPrefix}_hi0_agent.md`);
        const md = refObj
          ? await refObj.text()
          : `# ${row.title}\n\n${row.description || 'Interactive Artifact published via Hi0 Computer.'}\n\n- Live URL: ${urls.url}\n`;
        const tokens = estimateMarkdownTokens(md);
        return cacheAndReturn(
          new Response(method === 'HEAD' ? null : md, {
            status: 200,
            headers: {
              ...publicArtifactSecurityHeaders({ isSubdomain: resolved.isSubdomain, isHtml: false }),
              'content-type': 'text/markdown; charset=utf-8',
              'x-markdown-tokens': String(tokens),
              'content-signal': ARTIFACT_CONTENT_SIGNAL,
              vary: 'Accept',
              'cache-control': 'public, max-age=60',
            },
          }),
        );
      }

      // 5b. Thumbnail for OpenGraph social previews (`/_hi0_thumb.jpg`)
      if (assetPath === '_hi0_thumb.jpg') {
        const thumbObj = await env.ARTIFACTS_BUCKET.get(`${versionPrefix}_hi0_thumb.jpg`);
        if (!thumbObj) {
          return new Response('Not Found', {
            status: 404,
            headers: publicArtifactSecurityHeaders({ isSubdomain: resolved.isSubdomain, isHtml: false }),
          });
        }
        return cacheAndReturn(
          new Response(method === 'HEAD' ? null : thumbObj.body, {
            status: 200,
            headers: {
              ...publicArtifactSecurityHeaders({ isSubdomain: resolved.isSubdomain, isHtml: false }),
              'content-type': 'image/jpeg',
              'cache-control': 'public, max-age=86400',
            },
          }),
        );
      }

      // 5c. Sub-path shared libs when accessed via `/s/<slug>/__hi0_libs/<name>`
      if (assetPath.startsWith('__hi0_libs/') || assetPath.startsWith('a/_libs/')) {
        const libName = assetPath.replace(/^(?:__hi0_libs|a\/_libs)\//, '').trim();
        if (!LIB_NAME_RE.test(libName) || libName.includes('..')) {
          return new Response('Invalid library name', { status: 400 });
        }
        const libObj = await env.ARTIFACTS_BUCKET.get(`_libs/${row.libs_version}/${libName}`);
        if (!libObj) {
          return new Response('Library not found', { status: 404 });
        }
        const headers: Record<string, string> = {
          'content-type': libObj.httpMetadata?.contentType || guessContentType(libName),
          'cache-control': 'public, max-age=31536000, immutable',
          'access-control-allow-origin': '*',
          'x-content-type-options': 'nosniff',
        };
        if (libObj.httpMetadata?.contentEncoding) {
          headers['content-encoding'] = libObj.httpMetadata.contentEncoding;
        }
        return cacheAndReturn(
          new Response(method === 'HEAD' ? null : libObj.body, { status: 200, headers }),
        );
      }

      // 5d. Main HTML entrypoint or static asset
      const targetRel = assetPath === '' ? 'index.html' : normalizeRelativeAssetPath(assetPath);
      if (!targetRel) {
        return new Response('Invalid path', {
          status: 400,
          headers: publicArtifactSecurityHeaders({ isSubdomain: resolved.isSubdomain, isHtml: false }),
        });
      }

      const obj = await env.ARTIFACTS_BUCKET.get(`${versionPrefix}${targetRel}`);
      if (!obj) {
        return new Response('Not Found', {
          status: 404,
          headers: publicArtifactSecurityHeaders({ isSubdomain: resolved.isSubdomain, isHtml: false }),
        });
      }

      if (targetRel === 'index.html') {
        const rawHtml = await obj.text();
        const enhancedHtml = injectPublicEnhancementsIntoHtml(
          rawHtml,
          buildPublicHtmlEnhancements({
            slug: row.slug,
            title: row.title,
            description: row.description,
            pageUrl: urls.url,
            referenceUrl: urls.referenceUrl,
            thumbUrl: row.has_thumb ? urls.thumbUrl : null,
            hi0HomeUrl,
            hasReference: Boolean(row.has_reference),
          }),
        );
        return cacheAndReturn(
          new Response(method === 'HEAD' ? null : enhancedHtml, {
            status: 200,
            headers: {
              ...publicArtifactSecurityHeaders({ isSubdomain: resolved.isSubdomain, isHtml: true }),
              'content-type': 'text/html; charset=utf-8',
              vary: 'Accept',
              'cache-control': 'public, max-age=60, stale-while-revalidate=300',
            },
          }),
        );
      }

      const contentType = guessContentType(targetRel);
      const isHtmlAsset = contentType.startsWith('text/html');
      return cacheAndReturn(
        new Response(method === 'HEAD' ? null : obj.body, {
          status: 200,
          headers: {
            ...publicArtifactSecurityHeaders({ isSubdomain: resolved.isSubdomain, isHtml: isHtmlAsset }),
            'content-type': contentType,
            'cache-control': 'public, max-age=31536000, immutable',
          },
        }),
      );
    },
  };
}

export default createShareWorkerHandler();
