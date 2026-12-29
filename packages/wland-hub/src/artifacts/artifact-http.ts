import { createReadStream, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, posix } from 'node:path';
import { pipeline } from 'node:stream';
import { ArtifactAssetError, isValidAssetId, type ArtifactAssetManager } from './artifact-assets.js';
import type { ArtifactBackendSupervisor } from './artifact-backend-supervisor.js';
import { ArtifactDbError, type ArtifactDbBatchOp, type ArtifactDbManager, type ArtifactDbQuery, type ArtifactDbTxReadCheck } from './artifact-db.js';
import { isTranspilableArtifactScript, transformArtifactScript } from './artifact-jsx.js';
import {
  ARTIFACT_CONTENT_SIGNAL,
  ARTIFACT_REFERENCE_ALIAS,
  ARTIFACT_REFERENCE_FILE,
  acceptsMarkdown,
  injectAgentReferenceMetadataIntoHtml,
  type ResolvedAgentReference,
} from './artifact-reference.js';
import { injectArtifactRuntime } from './artifact-runtime-client.js';
import {
  ARTIFACT_PAGE_FILE,
  ArtifactStoreError,
  cleanArtifactRelPath,
  isValidArtifactId,
  type ArtifactBackendCapabilityConfig,
  type ArtifactFileSpec,
  type ArtifactStore,
} from './artifact-store.js';

export interface ArtifactSampleRequest {
  artifactId: string;
  input: unknown;
  modelTier?: 'quick' | 'default' | 'complex';
  system?: string;
  json?: boolean;
  onDelta: (delta: string) => void;
  signal?: AbortSignal;
}

export interface ArtifactSampleResult {
  text: string;
  truncated?: boolean;
  model?: string;
}

export interface ArtifactHttpHandlerDeps {
  store: ArtifactStore;
  db: ArtifactDbManager;
  assets: ArtifactAssetManager;
  backend?: ArtifactBackendSupervisor;
  getTheme: () => 'dark' | 'light';
  getAllowedFrameAncestors?: () => readonly string[];
  getPreviewOrigin: () => string | null;
  getAgentReference?: (id: string, version?: number) => ResolvedAgentReference | null;
  runSample?: (req: ArtifactSampleRequest) => Promise<ArtifactSampleResult>;
  onArtifactPublished?: (artifactId: string, version: number) => void;
}

const MAX_API_JSON_BODY = 2 * 1024 * 1024;
const MAX_UPLOAD_BODY = 22 * 1024 * 1024;
const MAX_SAMPLE_CALLS_PER_MINUTE = 30;
const MAX_PUBLISH_CALLS_PER_MINUTE = 30;
const STREAM_STATIC_THRESHOLD_BYTES = 64 * 1024;

const BACKEND_RUNTIME_EXTENSIONS = new Set([
  '.py',
  '.pyw',
  '.pyc',
  '.pyo',
  '.pth',
  '.so',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.mts',
  '.cts',
  '.node',
  '.sh',
]);

const BACKEND_RUNTIME_BASENAMES = new Set(['package.json']);

function isProtectedBackendPublishPath(cleanPath: string, canonicalBackendEntry: string): boolean {
  const cleanLower = cleanPath.toLowerCase();
  const entryLower = canonicalBackendEntry.toLowerCase();
  if (cleanLower === entryLower) return true;

  const entryDir = posix.dirname(entryLower);
  if (entryDir !== '.' && (cleanLower === entryDir || cleanLower.startsWith(`${entryDir}/`))) {
    return true;
  }

  const base = posix.basename(cleanLower);
  if (BACKEND_RUNTIME_BASENAMES.has(base)) return true;

  const ext = posix.extname(base);
  if (ext && BACKEND_RUNTIME_EXTENSIONS.has(ext)) return true;

  return false;
}

function sanitizeSelfPublishFileSpec(
  rawSpec: unknown,
): { ok: true; spec: ArtifactFileSpec } | { ok: false; error: string } {
  if (rawSpec === null) {
    return { ok: true, spec: null };
  }
  if (typeof rawSpec === 'string') {
    return { ok: true, spec: rawSpec };
  }
  if (typeof rawSpec !== 'object' || Array.isArray(rawSpec)) {
    return {
      ok: false,
      error: 'Self-publish file values must be a string, { text }, { content }, { delete: true }, or null.',
    };
  }

  const rec = rawSpec as Record<string, unknown>;
  const keys = Object.keys(rec);

  if (keys.length === 1 && keys[0] === 'delete' && rec.delete === true) {
    return { ok: true, spec: { delete: true } };
  }
  if (keys.length === 1 && keys[0] === 'text' && typeof rec.text === 'string') {
    return { ok: true, spec: { text: rec.text } };
  }
  if (
    typeof rec.content === 'string' &&
    keys.every((k) => k === 'content' || k === 'ifMatch') &&
    (rec.ifMatch === undefined || rec.ifMatch === null || typeof rec.ifMatch === 'string')
  ) {
    return {
      ok: true,
      spec:
        rec.ifMatch !== undefined
          ? { content: rec.content, ifMatch: rec.ifMatch }
          : { content: rec.content },
    };
  }

  return {
    ok: false,
    error: 'Self-publish file values must be a string, { text }, { content }, { delete: true }, or null.',
  };
}

function lookupStaticMime(filePath: string): string {
  switch (extname(filePath).toLowerCase()) {
    case '.html':
    case '.htm':
      return 'text/html; charset=utf-8';
    case '.css':
      return 'text/css; charset=utf-8';
    case '.js':
    case '.mjs':
    case '.jsx':
    case '.ts':
    case '.tsx':
      return 'text/javascript; charset=utf-8';
    case '.json':
    case '.map':
      return 'application/json; charset=utf-8';
    case '.wgsl':
    case '.glsl':
    case '.vert':
    case '.frag':
    case '.vs':
    case '.fs':
    case '.obj':
    case '.mtl':
    case '.txt':
      return 'text/plain; charset=utf-8';
    case '.md':
      return 'text/markdown; charset=utf-8';
    case '.csv':
      return 'text/csv; charset=utf-8';
    case '.xml':
      return 'application/xml; charset=utf-8';
    case '.glb':
      return 'model/gltf-binary';
    case '.gltf':
      return 'model/gltf+json; charset=utf-8';
    case '.svg':
      return 'image/svg+xml';
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.webp':
      return 'image/webp';
    case '.avif':
      return 'image/avif';
    case '.gif':
      return 'image/gif';
    case '.ico':
      return 'image/x-icon';
    case '.woff':
      return 'font/woff';
    case '.woff2':
      return 'font/woff2';
    case '.ttf':
      return 'font/ttf';
    case '.otf':
      return 'font/otf';
    case '.wasm':
      return 'application/wasm';
    case '.pdf':
      return 'application/pdf';
    case '.mp4':
      return 'video/mp4';
    case '.webm':
      return 'video/webm';
    case '.mp3':
      return 'audio/mpeg';
    case '.wav':
      return 'audio/wav';
    case '.ogg':
    case '.oga':
    case '.opus':
      return 'audio/ogg';
    case '.m4a':
    case '.aac':
      return 'audio/mp4';
    case '.flac':
      return 'audio/flac';
    case '.bin':
    case '.hdr':
    case '.exr':
    case '.ktx2':
    case '.dds':
    default:
      return 'application/octet-stream';
  }
}

function normalizeBaseMimeType(mimeType: string): string {
  return (mimeType.split(';', 1)[0] ?? '').trim().toLowerCase();
}

function isActiveXmlOrSvgMimeType(mimeType: string): boolean {
  const base = normalizeBaseMimeType(mimeType);
  return (
    base === 'image/svg+xml' ||
    base === 'application/xml' ||
    base === 'application/xhtml+xml' ||
    base === 'text/xml'
  );
}

function sendJsonResponse(
  res: ServerResponse,
  status: number,
  body: Record<string, unknown>,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(payload)),
    'Access-Control-Allow-Origin': '*',
    'Cross-Origin-Resource-Policy': 'cross-origin',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

async function readBodyBuffer(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += b.byteLength;
    if (total > maxBytes) {
      throw Object.assign(new Error('Request body too large'), { code: 'too_large', status: 413 });
    }
    chunks.push(b);
  }
  return Buffer.concat(chunks);
}

function parseArtifactRef(rawRef: string): { id: string; version?: number } | null {
  const atIdx = rawRef.indexOf('@');
  if (atIdx < 0) {
    return isValidArtifactId(rawRef) ? { id: rawRef } : null;
  }
  const id = rawRef.slice(0, atIdx);
  const vNum = Number(rawRef.slice(atIdx + 1));
  if (!isValidArtifactId(id) || !Number.isInteger(vNum) || vNum < 1) return null;
  return { id, version: vNum };
}

class SlidingMinuteLimiter {
  private readonly buckets = new Map<string, number[]>();

  allow(key: string, maxPerMinute: number): boolean {
    const now = Date.now();
    const cutoff = now - 60_000;
    const arr = (this.buckets.get(key) ?? []).filter((t) => t > cutoff);
    if (arr.length >= maxPerMinute) {
      this.buckets.set(key, arr);
      return false;
    }
    arr.push(now);
    this.buckets.set(key, arr);
    return true;
  }
}

export class ArtifactHttpController {
  private readonly deps: ArtifactHttpHandlerDeps;
  private readonly sampleLimiter = new SlidingMinuteLimiter();
  private readonly publishLimiter = new SlidingMinuteLimiter();
  private readonly sseStreams = new Map<string, Set<ServerResponse>>();
  private readonly transpiledScriptCache = new Map<string, Buffer>();

  constructor(deps: ArtifactHttpHandlerDeps) {
    this.deps = deps;
  }

  notifyVersionPublished(artifactId: string, version: number): void {
    const set = this.sseStreams.get(artifactId);
    if (!set) return;
    const frame = `data: ${JSON.stringify({ version })}\n\n`;
    for (const res of set) {
      if (!res.writableEnded) {
        try {
          res.write(frame);
        } catch {
          // Ignore broken stream
        }
      }
    }
  }

  closeAllStreams(): void {
    for (const set of this.sseStreams.values()) {
      for (const res of set) {
        try {
          res.end();
        } catch {
          // Ignore
        }
      }
    }
    this.sseStreams.clear();
  }

  isAllowedArtifactPathname(rawPathname: string): boolean {
    if (rawPathname === '/favicon.ico') {
      return true;
    }
    if (rawPathname.startsWith('/_blob/')) {
      return isValidAssetId(rawPathname.slice('/_blob/'.length));
    }
    if (!rawPathname.startsWith('/a/')) return false;
    const rest = rawPathname.slice('/a/'.length);
    const slash = rest.indexOf('/');
    const refPart = slash >= 0 ? rest.slice(0, slash) : rest;
    return parseArtifactRef(refPart) !== null;
  }

  handleHttp(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
    const pathname = url.pathname;
    if (pathname === '/favicon.ico' && (req.method === 'GET' || req.method === 'HEAD')) {
      res.writeHead(204, {
        'Cache-Control': 'public, max-age=86400',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end();
      return true;
    }
    if (pathname.startsWith('/_blob/')) {
      this.handleBlobGet(req, res, pathname.slice('/_blob/'.length));
      return true;
    }
    if (!pathname.startsWith('/a/')) {
      return false;
    }

    const rest = pathname.slice('/a/'.length);
    const slashIdx = rest.indexOf('/');
    if (slashIdx < 0) {
      const parsed = parseArtifactRef(rest);
      if (!parsed) {
        sendJsonResponse(res, 404, { ok: false, error: 'Artifact not found' });
        return true;
      }
      res.writeHead(302, { Location: `/a/${rest}/${url.search}` });
      res.end();
      return true;
    }

    const refStr = rest.slice(0, slashIdx);
    const subPath = rest.slice(slashIdx + 1);
    const parsedRef = parseArtifactRef(refStr);
    if (!parsedRef) {
      sendJsonResponse(res, 404, { ok: false, error: 'Invalid artifact reference' });
      return true;
    }

    // Defense-in-depth: if served on a per-artifact subdomain (`<id>.a.localhost:<port>`),
    // reject any attempt to address a different artifact ID on that origin.
    const hostSubMatch = /^([a-z2-7]{26})\.a\.localhost(?::\d+)?$/i.exec(
      String(req.headers.host ?? '').trim(),
    );
    if (hostSubMatch && hostSubMatch[1]!.toLowerCase() !== parsedRef.id) {
      sendJsonResponse(res, 403, { ok: false, error: 'Cross-artifact host mismatch' });
      return true;
    }

    if (subPath.startsWith('_api/')) {
      void this.handleApi(req, res, url, parsedRef, subPath.slice('_api/'.length)).catch((err) => {
        if (!res.headersSent) {
          sendJsonResponse(res, 500, {
            ok: false,
            code: 'upstream_error',
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });
      return true;
    }

    void this.handleArtifactFile(req, res, url, parsedRef, subPath || ARTIFACT_PAGE_FILE).catch((err) => {
      if (!res.headersSent) {
        sendJsonResponse(res, 500, {
          ok: false,
          code: 'upstream_error',
          error: err instanceof Error ? err.message : String(err),
        });
      } else if (!res.writableEnded && !res.destroyed) {
        res.destroy();
      }
    });
    return true;
  }

  private handleBlobGet(req: IncomingMessage, res: ServerResponse, assetId: string): void {
    const method = (req.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      sendJsonResponse(res, 405, { ok: false, error: 'Method not allowed' });
      return;
    }
    const hostSubMatch = /^([a-z2-7]{26})\.a\.localhost(?::\d+)?$/i.exec(
      String(req.headers.host ?? '').trim(),
    );
    const restrictToArtifactId = hostSubMatch ? hostSubMatch[1]!.toLowerCase() : undefined;
    const resolved = this.deps.assets.resolveBlob(assetId, restrictToArtifactId);
    if (!resolved) {
      sendJsonResponse(res, 404, { ok: false, error: 'Asset not found' });
      return;
    }
    const st = statSync(resolved.absPath);
    const totalSize = st.size;
    const baseHeaders: Record<string, string> = {
      'Content-Type': resolved.meta.contentType,
      'Accept-Ranges': 'bytes',
      'Access-Control-Allow-Origin': '*',
      'Cross-Origin-Resource-Policy': 'cross-origin',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'public, max-age=31536000, immutable',
    };
    if (resolved.meta.contentType !== 'application/pdf') {
      baseHeaders['Content-Security-Policy'] = "sandbox; default-src 'none'";
    }

    const rawRange = typeof req.headers.range === 'string' ? req.headers.range.trim() : '';
    const rangeMatch = /^bytes=(\d*)-(\d*)$/i.exec(rawRange);
    if (rangeMatch && totalSize > 0 && (rangeMatch[1] !== '' || rangeMatch[2] !== '')) {
      let start: number;
      let end: number;
      if (rangeMatch[1] === '') {
        const suffix = Number(rangeMatch[2]);
        start = Math.max(0, totalSize - suffix);
        end = totalSize - 1;
      } else {
        start = Number(rangeMatch[1]);
        end = rangeMatch[2] === '' ? totalSize - 1 : Math.min(totalSize - 1, Number(rangeMatch[2]));
      }
      if (
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < 0 ||
        start > end ||
        start >= totalSize
      ) {
        res.writeHead(416, {
          ...baseHeaders,
          'Content-Range': `bytes */${totalSize}`,
        });
        res.end();
        return;
      }
      const chunkLen = end - start + 1;
      res.writeHead(206, {
        ...baseHeaders,
        'Content-Range': `bytes ${start}-${end}/${totalSize}`,
        'Content-Length': String(chunkLen),
      });
      if (method === 'HEAD') res.end();
      else pipeline(createReadStream(resolved.absPath, { start, end }), res, () => {});
      return;
    }

    res.writeHead(200, {
      ...baseHeaders,
      'Content-Length': String(totalSize),
    });
    if (method === 'HEAD') res.end();
    else pipeline(createReadStream(resolved.absPath), res, () => {});
  }

  private sendAgentReferenceResponse(
    method: string,
    res: ServerResponse,
    ref: { id: string; version?: number },
    resolved: ResolvedAgentReference,
  ): void {
    const buf = Buffer.from(resolved.markdown, 'utf8');
    res.writeHead(200, {
      'Content-Type': 'text/markdown; charset=utf-8',
      'Content-Length': String(buf.byteLength),
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Resource-Policy': 'cross-origin',
      'Access-Control-Allow-Origin': '*',
      'Vary': 'Accept, Sec-Fetch-Mode',
      'X-Markdown-Tokens': String(resolved.tokens),
      'Content-Signal': ARTIFACT_CONTENT_SIGNAL,
      'X-Hi0-Agent-Reference': resolved.explicit ? 'authored' : 'synthesized',
      'Cache-Control': ref.version ? 'public, max-age=31536000, immutable' : 'no-cache',
      'ETag': `"${ref.id}-v${resolved.version}-md"`,
    });
    if (method === 'HEAD') res.end();
    else res.end(buf);
  }

  private async handleArtifactFile(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    ref: { id: string; version?: number },
    relPath: string,
  ): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      sendJsonResponse(res, 405, { ok: false, error: 'Method not allowed' });
      return;
    }

    const lowerRel = relPath.toLowerCase();
    // Dual-Surface B-side endpoints: explicit `/agent.md` or `/reference.md`, OR `Accept: text/markdown` on entry HTML
    if (
      this.deps.getAgentReference &&
      (lowerRel === ARTIFACT_REFERENCE_FILE ||
        lowerRel === ARTIFACT_REFERENCE_ALIAS ||
        (relPath === ARTIFACT_PAGE_FILE && acceptsMarkdown(req.headers.accept)))
    ) {
      const resolvedRef = this.deps.getAgentReference(ref.id, ref.version);
      if (!resolvedRef) {
        sendJsonResponse(res, 404, { ok: false, error: 'Artifact not found' });
        return;
      }
      this.sendAgentReferenceResponse(method, res, ref, resolvedRef);
      return;
    }

    const resolved = await this.deps.store.resolveVersionFileAsync(ref.id, ref.version, relPath);
    if (!resolved.ok) {
      sendJsonResponse(res, 404, { ok: false, error: resolved.error });
      return;
    }

    const previewOrigin = this.deps.getPreviewOrigin() ?? "'self'";
    const extraAncestors = (this.deps.getAllowedFrameAncestors?.() ?? [])
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && !/[\r\n;'"<>]/.test(s));
    const frameAncestors = ["'self'", 'http://127.0.0.1:*', 'http://localhost:*', ...extraAncestors].join(' ');
    const docOrigin = url.origin && url.origin !== 'null' ? url.origin : previewOrigin;
    const originSrc = docOrigin === "'self'" ? "'self'" : `'self' ${docOrigin}`;

    const isHtml =
      relPath === ARTIFACT_PAGE_FILE ||
      lowerRel.endsWith('.html') ||
      lowerRel.endsWith('.htm');

    const buildHeaders = (contentType: string, contentLength: number): Record<string, string> => {
      const headers: Record<string, string> = {
        'Content-Type': contentType,
        'Content-Length': String(contentLength),
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'Access-Control-Allow-Origin': '*',
        'Vary': 'Accept, Sec-Fetch-Mode',
        'Cache-Control': ref.version ? 'public, max-age=31536000, immutable' : 'no-cache',
        'ETag': `"${ref.id}-v${resolved.version.n}"`,
      };
      if (isHtml) {
        headers['Content-Security-Policy'] =
          `default-src ${originSrc} data: blob:; script-src 'unsafe-inline' 'wasm-unsafe-eval' ${originSrc} blob:; worker-src ${originSrc} blob:; style-src 'unsafe-inline' ${originSrc}; img-src ${originSrc} data: blob:; font-src ${originSrc} data:; media-src ${originSrc} data: blob:; connect-src ${originSrc} data: blob:; object-src 'none'; base-uri 'self'; frame-ancestors ${frameAncestors}`;
        headers['Permissions-Policy'] = 'fullscreen=*, autoplay=*, clipboard-write=*';
      } else if (isActiveXmlOrSvgMimeType(contentType)) {
        headers['Content-Security-Policy'] =
          `default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src ${originSrc} data: blob:; font-src ${originSrc} data:; connect-src 'none'; form-action 'none'; object-src 'none'; base-uri 'none'; frame-ancestors ${frameAncestors}`;
      } else if (extraAncestors.length > 0) {
        headers['Content-Security-Policy'] = `frame-ancestors ${frameAncestors}`;
      }
      return headers;
    };

    if (isHtml) {
      let htmlOut = await readFile(resolved.absPath, 'utf8');
      // Embed Dual-Surface discovery link + non-executable Markdown reference on the entry page
      if (relPath === ARTIFACT_PAGE_FILE && this.deps.getAgentReference) {
        const resolvedRef = this.deps.getAgentReference(ref.id, resolved.version.n);
        if (resolvedRef) {
          htmlOut = injectAgentReferenceMetadataIntoHtml(htmlOut, {
            referenceMd: resolvedRef.markdown,
            referenceHref: `./${ARTIFACT_REFERENCE_FILE}`,
          });
        }
      }
      // Inject runtime + PageToken ONLY on document navigations (never cross-origin fetches!)
      const fetchMode = String(req.headers['sec-fetch-mode'] ?? '').toLowerCase();
      const isNavigate = !fetchMode || fetchMode === 'navigate';
      if (isNavigate) {
        const qTheme = url.searchParams.get('theme');
        const effectiveTheme: 'dark' | 'light' =
          qTheme === 'light' || qTheme === 'dark' ? qTheme : this.deps.getTheme();
        const apiBase = `/a/${ref.version ? `${ref.id}@${ref.version}` : ref.id}/_api`;
        htmlOut = injectArtifactRuntime(htmlOut, {
          artifactId: ref.id,
          version: resolved.version.n,
          apiBase,
          pageToken: this.deps.store.mintPageToken(ref.id),
          capabilities: resolved.version.capabilities ?? {},
          theme: effectiveTheme,
        });
      }
      const payloadBuf = Buffer.from(htmlOut, 'utf8');
      const headers = buildHeaders('text/html; charset=utf-8', payloadBuf.byteLength);

      res.writeHead(200, headers);
      if (method === 'HEAD') res.end();
      else res.end(payloadBuf);
      return;
    }

    if (isTranspilableArtifactScript(relPath) && url.searchParams.get('raw') !== '1') {
      const cacheKey = `${ref.id}@${resolved.version.n}:${relPath}`;
      let payloadBuf = this.transpiledScriptCache.get(cacheKey);
      if (payloadBuf) {
        this.transpiledScriptCache.delete(cacheKey);
        this.transpiledScriptCache.set(cacheKey, payloadBuf);
      } else {
        const sourceText = await readFile(resolved.absPath, 'utf8');
        const compiled = transformArtifactScript(relPath, sourceText);
        if (!compiled.ok) {
          sendJsonResponse(res, 422, { ok: false, error: compiled.error });
          return;
        }
        payloadBuf = Buffer.from(compiled.code, 'utf8');
        if (this.transpiledScriptCache.size >= 128) {
          const oldestKey = this.transpiledScriptCache.keys().next().value;
          if (oldestKey !== undefined) this.transpiledScriptCache.delete(oldestKey);
        }
        this.transpiledScriptCache.set(cacheKey, payloadBuf);
      }
      const headers = buildHeaders('text/javascript; charset=utf-8', payloadBuf.byteLength);
      res.writeHead(200, headers);
      if (method === 'HEAD') res.end();
      else res.end(payloadBuf);
      return;
    }

    const contentType = lookupStaticMime(relPath);
    if (method === 'HEAD') {
      res.writeHead(200, buildHeaders(contentType, resolved.size));
      res.end();
      return;
    }
    if (resolved.size <= STREAM_STATIC_THRESHOLD_BYTES) {
      const payloadBuf = resolved.size === 0 ? Buffer.alloc(0) : await readFile(resolved.absPath);
      res.writeHead(200, buildHeaders(contentType, payloadBuf.byteLength));
      res.end(payloadBuf);
      return;
    }
    res.writeHead(200, buildHeaders(contentType, resolved.size));
    pipeline(createReadStream(resolved.absPath, { end: resolved.size - 1 }), res, (err) => {
      if (err && !res.destroyed) {
        res.destroy();
      }
    });
  }

  private async handleApi(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    ref: { id: string; version?: number },
    apiPath: string,
  ): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    const meta = await this.deps.store.getAsync(ref.id);
    const ver = meta ? this.deps.store.getVersion(meta, ref.version) : null;
    if (!meta || !ver) {
      sendJsonResponse(res, 404, { ok: false, code: 'revoked', error: 'Artifact not found' });
      return;
    }
    const caps = ver.capabilities ?? {};

    // CORS preflight for backend or custom headers
    if (method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, X-Hi0-Page-Token',
        'Access-Control-Max-Age': '600',
      });
      res.end();
      return;
    }

    // 1. Live SSE events stream (`GET /_api/events?t=<pageToken>&v=<n>`)
    if (apiPath === 'events' && method === 'GET') {
      const token = url.searchParams.get('t');
      if (!this.deps.store.verifyPageToken(ref.id, token)) {
        sendJsonResponse(res, 403, { ok: false, code: 'not_granted', error: 'Invalid page token' });
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'Access-Control-Allow-Origin': '*',
        'Cross-Origin-Resource-Policy': 'cross-origin',
      });
      res.write(': connected\n\n');

      let set = this.sseStreams.get(ref.id);
      if (!set) {
        set = new Set();
        this.sseStreams.set(ref.id, set);
      }
      set.add(res);

      const unsubDb = this.deps.db.subscribe(ref.id, () => {
        if (!res.writableEnded) {
          try {
            res.write(`data: ${JSON.stringify({ db: true })}\n\n`);
          } catch {
            // Ignore
          }
        }
      });

      const clientV = Number(url.searchParams.get('v') ?? 0);
      const latestV = this.deps.store.getLatestVersion(meta)?.n ?? ver.n;
      if (clientV > 0 && latestV > clientV) {
        res.write(`data: ${JSON.stringify({ version: latestV })}\n\n`);
      }

      const hb = setInterval(() => {
        if (!res.writableEnded) res.write(': ping\n\n');
      }, 25_000);
      if (typeof hb.unref === 'function') hb.unref();

      req.on('close', () => {
        clearInterval(hb);
        unsubDb();
        set?.delete(res);
        if (set && set.size === 0) this.sseStreams.delete(ref.id);
      });
      return;
    }

    // 2. Asset binary upload (`POST /_api/upload?t=<pageToken>&type=<mime>`)
    if (apiPath === 'upload' && method === 'POST') {
      const token = url.searchParams.get('t');
      if (!this.deps.store.verifyPageToken(ref.id, token) || !('assets' in caps)) {
        sendJsonResponse(res, 403, { ok: false, code: 'not_granted', error: 'Assets capability not granted' });
        return;
      }
      const mimeType = url.searchParams.get('type') || 'application/octet-stream';
      try {
        const bytes = await readBodyBuffer(req, MAX_UPLOAD_BODY);
        const uploaded = this.deps.assets.upload(ref.id, bytes, mimeType);
        sendJsonResponse(res, 200, { ok: true, ...uploaded });
      } catch (err) {
        const code = err instanceof ArtifactAssetError ? err.code : 'invalid_request';
        const status = code === 'too_large' ? 413 : code === 'unsupported_type' ? 415 : code === 'quota_or_state' ? 409 : 400;
        sendJsonResponse(res, status, { ok: false, code, error: (err as Error).message });
      }
      return;
    }

    // 3. Headless Linux VM backend proxy (`/_api/backend/...`)
    if (apiPath === 'backend' || apiPath.startsWith('backend/')) {
      const token =
        url.searchParams.get('t') ||
        (typeof req.headers['x-hi0-page-token'] === 'string' ? req.headers['x-hi0-page-token'] : null);
      if (!this.deps.store.verifyPageToken(ref.id, token) || !caps.backend || !this.deps.backend) {
        sendJsonResponse(res, 403, { ok: false, code: 'not_granted', error: 'Backend capability not granted' });
        return;
      }
      const backendSub = apiPath === 'backend' ? '/' : apiPath.slice('backend'.length);
      const cleanParams = new URLSearchParams(url.searchParams);
      cleanParams.delete('t');
      const qs = cleanParams.toString();
      const targetPath = `${backendSub}${qs ? `?${qs}` : ''}`;
      await this.deps.backend.proxyRequest(
        req,
        res,
        ref.id,
        ver.n,
        caps.backend as ArtifactBackendCapabilityConfig,
        targetPath,
      );
      return;
    }

    // Remaining endpoints take JSON body (`text/plain` or `application/json`) with `{ t: pageToken, ... }`
    if (method !== 'POST') {
      sendJsonResponse(res, 405, { ok: false, error: 'Method not allowed' });
      return;
    }

    let body: Record<string, unknown>;
    try {
      const buf = await readBodyBuffer(req, MAX_API_JSON_BODY);
      const parsed = JSON.parse(buf.toString('utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Body must be a JSON object');
      }
      body = parsed as Record<string, unknown>;
    } catch (err) {
      const status = (err as { status?: number })?.status ?? 400;
      sendJsonResponse(res, status, { ok: false, code: 'invalid_request', error: (err as Error).message });
      return;
    }

    const token = typeof body.t === 'string' ? body.t : null;
    if (!this.deps.store.verifyPageToken(ref.id, token)) {
      sendJsonResponse(res, 403, { ok: false, code: 'not_granted', error: 'Invalid page token' });
      return;
    }

    // 4. SQLite document store (`POST /_api/db`)
    if (apiPath === 'db') {
      if (!('db' in caps)) {
        sendJsonResponse(res, 403, { ok: false, code: 'not_granted', error: 'db capability not declared' });
        return;
      }
      try {
        const op = String(body.op ?? '');
        if (op === 'get') {
          const doc = this.deps.db.get(ref.id, String(body.path ?? ''));
          sendJsonResponse(res, 200, { ok: true, doc });
        } else if (op === 'set') {
          const doc = this.deps.db.set(
            ref.id,
            String(body.path ?? ''),
            body.data as Record<string, unknown>,
            typeof body.ifVersion === 'number' ? body.ifVersion : undefined,
          );
          sendJsonResponse(res, 200, { ok: true, doc });
        } else if (op === 'update') {
          const doc = this.deps.db.update(
            ref.id,
            String(body.path ?? ''),
            body.data as Record<string, unknown>,
            typeof body.ifVersion === 'number' ? body.ifVersion : undefined,
          );
          sendJsonResponse(res, 200, { ok: true, doc });
        } else if (op === 'add') {
          const doc = this.deps.db.add(
            ref.id,
            String(body.collection ?? ''),
            body.data as Record<string, unknown>,
          );
          sendJsonResponse(res, 200, { ok: true, doc });
        } else if (op === 'delete') {
          const r = this.deps.db.delete(
            ref.id,
            String(body.path ?? ''),
            typeof body.ifVersion === 'number' ? body.ifVersion : undefined,
          );
          sendJsonResponse(res, 200, { ok: true, ...r });
        } else if (op === 'query') {
          const qRes = this.deps.db.query(ref.id, body as unknown as ArtifactDbQuery);
          sendJsonResponse(res, 200, { ok: true, ...qRes });
        } else if (op === 'count') {
          const count = this.deps.db.count(ref.id, body as unknown as ArtifactDbQuery);
          sendJsonResponse(res, 200, { ok: true, count });
        } else if (op === 'batch') {
          const bRes = this.deps.db.batch(
            ref.id,
            Array.isArray(body.ops) ? (body.ops as ArtifactDbBatchOp[]) : [],
            Array.isArray(body.readChecks) ? (body.readChecks as ArtifactDbTxReadCheck[]) : undefined,
          );
          sendJsonResponse(res, 200, { ok: true, ...bRes });
        } else {
          sendJsonResponse(res, 400, { ok: false, code: 'invalid_argument', error: `Unknown db op "${op}"` });
        }
      } catch (err) {
        const code = err instanceof ArtifactDbError ? err.code : 'invalid_argument';
        const status = code === 'aborted' ? 409 : code === 'quota_exceeded' ? 413 : code === 'not_found' ? 404 : 400;
        sendJsonResponse(res, status, { ok: false, code, message: (err as Error).message });
      }
      return;
    }

    // 5. Assets list / delete (`POST /_api/assets`)
    if (apiPath === 'assets') {
      if (!('assets' in caps)) {
        sendJsonResponse(res, 403, { ok: false, code: 'not_granted', error: 'assets capability not declared' });
        return;
      }
      const op = String(body.op ?? '');
      if (op === 'list') {
        sendJsonResponse(res, 200, { ok: true, ...this.deps.assets.list(ref.id) });
      } else if (op === 'delete') {
        sendJsonResponse(res, 200, { ok: true, ...this.deps.assets.delete(ref.id, String(body.id ?? '')) });
      } else {
        sendJsonResponse(res, 400, { ok: false, code: 'invalid_request', error: `Unknown assets op "${op}"` });
      }
      return;
    }

    // 6. Self-publish (`POST /_api/publish`)
    if (apiPath === 'publish') {
      if (!('artifact' in caps || 'self' in caps)) {
        sendJsonResponse(res, 403, { ok: false, code: 'not_granted', error: 'artifact capability not declared' });
        return;
      }
      if (!this.publishLimiter.allow(ref.id, MAX_PUBLISH_CALLS_PER_MINUTE)) {
        sendJsonResponse(res, 429, { ok: false, code: 'rate_limited', error: 'Too many self-publishes' });
        return;
      }
      try {
        // Security: canonicalize self-publish file paths, reject unsafe file specs,
        // and block backend script / runtime module modifications when caps.backend is enabled.
        const hasBackend = Boolean(caps.backend && typeof caps.backend === 'object');
        const rawBackendEntry = hasBackend
          ? (caps.backend as ArtifactBackendCapabilityConfig).entry
          : null;
        const canonicalBackendEntry =
          typeof rawBackendEntry === 'string' ? cleanArtifactRelPath(rawBackendEntry) : null;

        let sanitizedFiles: Record<string, ArtifactFileSpec> | undefined;
        if (body.files !== undefined) {
          if (!body.files || typeof body.files !== 'object' || Array.isArray(body.files)) {
            sendJsonResponse(res, 400, {
              ok: false,
              code: 'invalid_content',
              error: 'files must be a JSON object mapping relative paths to file contents.',
            });
            return;
          }
          if (hasBackend && !canonicalBackendEntry) {
            sendJsonResponse(res, 403, {
              ok: false,
              code: 'not_granted',
              error: 'Page cannot modify files when backend capability configuration is invalid.',
            });
            return;
          }

          sanitizedFiles = Object.create(null) as Record<string, ArtifactFileSpec>;
          const seenLower = new Set<string>();
          for (const [rawKey, rawSpec] of Object.entries(body.files as Record<string, unknown>)) {
            if (rawKey === '__proto__' || rawKey === 'constructor' || rawKey === 'prototype') {
              sendJsonResponse(res, 400, {
                ok: false,
                code: 'invalid_content',
                error: `Invalid file key: "${rawKey}".`,
              });
              return;
            }
            const allowIndex = rawKey.trim().toLowerCase() === ARTIFACT_PAGE_FILE;
            const cleanKey = cleanArtifactRelPath(rawKey, allowIndex);
            if (!cleanKey) {
              sendJsonResponse(res, 400, {
                ok: false,
                code: 'invalid_content',
                error: `Invalid file path: "${rawKey}".`,
              });
              return;
            }
            if (canonicalBackendEntry && isProtectedBackendPublishPath(cleanKey, canonicalBackendEntry)) {
              sendJsonResponse(res, 403, {
                ok: false,
                code: 'not_granted',
                error: 'Page cannot modify its own backend handler script or runtime files.',
              });
              return;
            }
            const cleanLower = cleanKey.toLowerCase();
            if (seenLower.has(cleanLower)) {
              sendJsonResponse(res, 400, {
                ok: false,
                code: 'invalid_content',
                error: `Duplicate or case-colliding file path: "${rawKey}".`,
              });
              return;
            }
            seenLower.add(cleanLower);

            const checkedSpec = sanitizeSelfPublishFileSpec(rawSpec);
            if (!checkedSpec.ok) {
              sendJsonResponse(res, 400, {
                ok: false,
                code: 'invalid_content',
                error: checkedSpec.error,
              });
              return;
            }
            sanitizedFiles[cleanKey] = checkedSpec.spec;
          }
        }
        const pub = this.deps.store.publish({
          id: ref.id,
          baseVersion: typeof body.baseVersion === 'number' ? body.baseVersion : undefined,
          html: typeof body.html === 'string' ? body.html : undefined,
          files: sanitizedFiles,
          agent: 'page',
          allowExternalRefs: false,
          label: 'Saved from page',
        });
        this.notifyVersionPublished(ref.id, pub.version.n);
        this.deps.onArtifactPublished?.(ref.id, pub.version.n);
        sendJsonResponse(res, 200, { ok: true, version: pub.version.n, shas: pub.shas });
      } catch (err) {
        const code = err instanceof ArtifactStoreError ? err.code : 'invalid_content';
        const status = code === 'conflict' ? 409 : code === 'too_large' ? 413 : 400;
        sendJsonResponse(res, status, { ok: false, code, message: (err as Error).message });
      }
      return;
    }

    // 7. Embedded LLM streaming sampling (`POST /_api/sample`)
    if (apiPath === 'sample') {
      if (!('sample' in caps)) {
        sendJsonResponse(res, 403, { ok: false, code: 'not_granted', error: 'sample capability not declared' });
        return;
      }
      if (!this.deps.runSample) {
        sendJsonResponse(res, 503, { ok: false, code: 'sampling_disabled', error: 'No AI provider configured in Hi0.' });
        return;
      }
      if (!this.sampleLimiter.allow(ref.id, MAX_SAMPLE_CALLS_PER_MINUTE)) {
        sendJsonResponse(res, 429, { ok: false, code: 'rate_limited', error: 'Sample rate limit reached (30/min).' });
        return;
      }

      const abort = new AbortController();
      req.on('close', () => abort.abort());

      res.writeHead(200, {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
        'Cross-Origin-Resource-Policy': 'cross-origin',
      });

      try {
        const result = await this.deps.runSample({
          artifactId: ref.id,
          input: body.input,
          modelTier:
            body.modelTier === 'quick' || body.modelTier === 'complex' ? body.modelTier : 'default',
          system: typeof body.system === 'string' ? body.system : undefined,
          json: Boolean(body.json),
          signal: abort.signal,
          onDelta: (delta) => {
            if (!res.writableEnded && delta) {
              res.write(`${JSON.stringify({ delta })}\n`);
            }
          },
        });
        if (!res.writableEnded) {
          res.write(`${JSON.stringify({ end: { truncated: Boolean(result.truncated), model: result.model } })}\n`);
          res.end();
        }
      } catch (err) {
        if (!res.writableEnded) {
          res.write(
            `${JSON.stringify({ error: { code: 'upstream_error', message: (err as Error).message } })}\n`,
          );
          res.end();
        }
      }
      return;
    }

    sendJsonResponse(res, 404, { ok: false, error: `Unknown artifact API endpoint "${apiPath}"` });
  }
}
