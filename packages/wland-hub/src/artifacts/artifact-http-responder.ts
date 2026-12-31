import { readFile, type FileHandle } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { pipeline } from 'node:stream';
import {
  buildArtifactBlobHeaders,
  buildOfflineLibraryHeaders,
} from '@hi0/protocol/artifact-http-policy';
import type { ArtifactMarkdownHeaderOptions } from '@hi0/protocol/artifact-markdown';
import { pipeFileToResponse } from '../http-stream-lifecycle.js';
import { transformArtifactScriptAsync } from './artifact-jsx.js';
import {
  COMPAT_ARTIFACT_LIBS_PREFIX,
  HI0_ARTIFACT_LIBS_PREFIX,
  readArtifactLibAsync,
} from './artifact-libs.js';
import {
  ARTIFACT_REFERENCE_ALIAS,
  ARTIFACT_REFERENCE_FILE,
  acceptsMarkdown,
  sendArtifactMarkdownResponse,
  type ResolvedAgentReference,
} from './artifact-reference.js';
import { ARTIFACT_PAGE_FILE } from './artifact-store.js';

export interface OfflineLibPathnameMatch {
  prefix: string;
  name: string;
}

/**
 * Matches `/__hi0_libs/<name>` or `/a/_libs/<name>` offline library paths.
 */
export function matchOfflineArtifactLibPathname(
  rawPathname: string,
): OfflineLibPathnameMatch | null {
  for (const prefix of [HI0_ARTIFACT_LIBS_PREFIX, COMPAT_ARTIFACT_LIBS_PREFIX]) {
    if (rawPathname.startsWith(prefix)) {
      const name = rawPathname.slice(prefix.length);
      if (name.length > 0 && !name.includes('/') && !name.includes('\\')) {
        return { prefix, name };
      }
    }
  }
  return null;
}

export interface ServeOfflineArtifactLibOptions {
  onMethodNotAllowed?: (res: ServerResponse) => void;
  onNotFound?: (res: ServerResponse) => void;
}

/**
 * Serves offline bundled Artifact libraries (`/__hi0_libs/*` and `/a/_libs/*`)
 * with canonical immutable caching, CORP, Referrer-Policy, and sandbox CSP headers.
 * Returns `true` if `rawPathname` matched an offline library prefix and was handled.
 */
export async function serveOfflineArtifactLibAsync(
  req: IncomingMessage,
  res: ServerResponse,
  rawPathname: string,
  options: ServeOfflineArtifactLibOptions = {},
): Promise<boolean> {
  const hit = matchOfflineArtifactLibPathname(rawPathname);
  if (!hit) return false;

  const method = (req.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    if (options.onMethodNotAllowed) {
      options.onMethodNotAllowed(res);
    } else {
      res.writeHead(405, { Allow: 'GET, HEAD' });
      res.end();
    }
    return true;
  }

  const lib = await readArtifactLibAsync(hit.name, hit.prefix);
  if (res.destroyed || res.writableEnded) return true;
  if (!lib) {
    if (options.onNotFound) {
      options.onNotFound(res);
    } else {
      res.writeHead(404);
      res.end();
    }
    return true;
  }

  res.writeHead(
    200,
    buildOfflineLibraryHeaders({
      contentType: lib.contentType,
      contentLength: lib.data.byteLength,
      cacheable: lib.cacheable,
    }),
  );
  if (method === 'HEAD') res.end();
  else res.end(lib.data);
  return true;
}

export interface ResolvedArtifactBlob {
  absPath: string;
  contentType: string;
}

export interface ServeArtifactBlobOptions {
  cacheControl?: string;
  onMethodNotAllowed?: (res: ServerResponse) => void;
  onNotFound?: (res: ServerResponse) => void;
}

/**
 * Streams an artifact blob with canonical headers (conditional PDF sandbox CSP,
 * CORP, Accept-Ranges) and HTTP byte `Range` (206/416) support.
 */
export async function serveArtifactBlobResponse(
  req: IncomingMessage,
  res: ServerResponse,
  blob: ResolvedArtifactBlob | null,
  options: ServeArtifactBlobOptions = {},
): Promise<void> {
  const method = (req.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    if (options.onMethodNotAllowed) {
      options.onMethodNotAllowed(res);
    } else {
      res.writeHead(405, { Allow: 'GET, HEAD' });
      res.end();
    }
    return;
  }

  if (!blob) {
    if (options.onNotFound) {
      options.onNotFound(res);
    } else {
      res.writeHead(404);
      res.end();
    }
    return;
  }

  const headers = buildArtifactBlobHeaders({
    contentType: blob.contentType,
    cacheControl: options.cacheControl,
  });

  const streamed = await pipeFileToResponse(blob.absPath, res, {
    method,
    headers,
    rangeHeader: typeof req.headers.range === 'string' ? req.headers.range : undefined,
  });
  if (!streamed.ok) {
    if (streamed.code === 'not_found') {
      if (options.onNotFound) {
        options.onNotFound(res);
      } else {
        res.writeHead(404);
        res.end();
      }
    } else {
      throw streamed.error;
    }
  }
}

export interface ArtifactMarkdownNegotiationOptions {
  relPath: string;
  getAgentReference?: () => ResolvedAgentReference | null | Promise<ResolvedAgentReference | null>;
  buildHeaderOptions: (
    resolved: ResolvedAgentReference,
  ) => Omit<ArtifactMarkdownHeaderOptions, 'tokens' | 'referenceMode' | 'contentLength'>;
  onNotFound?: (res: ServerResponse) => void;
}

/**
 * Handles Dual-Surface B-side endpoints: explicit `agent.md` / `reference.md`,
 * or `Accept: text/markdown` on the entry HTML page.
 * Returns `true` if the response was handled.
 */
export async function tryServeArtifactMarkdownNegotiation(
  req: IncomingMessage,
  res: ServerResponse,
  options: ArtifactMarkdownNegotiationOptions,
): Promise<boolean> {
  if (!options.getAgentReference) return false;
  const lowerRel = options.relPath.toLowerCase();
  const wantsMarkdown =
    lowerRel === ARTIFACT_REFERENCE_FILE ||
    lowerRel === ARTIFACT_REFERENCE_ALIAS ||
    (options.relPath === ARTIFACT_PAGE_FILE && acceptsMarkdown(req.headers.accept));
  if (!wantsMarkdown) return false;

  const resolvedRef = await options.getAgentReference();
  if (res.destroyed || res.writableEnded) return true;
  if (!resolvedRef) {
    if (options.onNotFound) {
      options.onNotFound(res);
      return true;
    }
    return false;
  }

  const method = (req.method ?? 'GET').toUpperCase();
  sendArtifactMarkdownResponse(res, method, resolvedRef, options.buildHeaderOptions(resolvedRef));
  return true;
}

/**
 * Bounded LRU cache for transpiled Artifact JSX/TS/TSX scripts.
 */
export class TranspiledArtifactScriptCache {
  private readonly maxEntries: number;
  private readonly entries = new Map<string, Buffer>();

  constructor(maxEntries = 128) {
    this.maxEntries = maxEntries;
  }

  get(key: string): Buffer | undefined {
    const hit = this.entries.get(key);
    if (hit !== undefined) {
      this.entries.delete(key);
      this.entries.set(key, hit);
    }
    return hit;
  }

  set(key: string, value: Buffer): void {
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }
    this.entries.set(key, value);
  }
}

export interface ServeTranspiledArtifactScriptOptions {
  absPath?: string;
  handle?: FileHandle;
  relPath: string;
  cacheKey: string;
  cache: TranspiledArtifactScriptCache;
  buildHeaders: (contentType: string, contentLength: number) => Record<string, string>;
  onCompileError?: (res: ServerResponse, error: string) => void;
}

function sendDefaultCompileError(res: ServerResponse, error: string): void {
  const payload = JSON.stringify({ ok: false, error });
  res.writeHead(422, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(payload)),
    'Access-Control-Allow-Origin': '*',
    'Cross-Origin-Resource-Policy': 'cross-origin',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

/**
 * Compiles and caches an Artifact JSX/TS/TSX script, returning HTTP 422 on compile failure.
 */
export async function serveTranspiledArtifactScript(
  req: IncomingMessage,
  res: ServerResponse,
  options: ServeTranspiledArtifactScriptOptions,
): Promise<void> {
  const method = (req.method ?? 'GET').toUpperCase();
  let payloadBuf = options.cache.get(options.cacheKey);
  if (!payloadBuf) {
    const sourceText = options.handle
      ? await options.handle.readFile({ encoding: 'utf8' })
      : await readFile(options.absPath!, 'utf8');
    const compiled = await transformArtifactScriptAsync(options.relPath, sourceText);
    if (!compiled.ok) {
      if (options.onCompileError) {
        options.onCompileError(res, compiled.error);
      } else {
        sendDefaultCompileError(res, compiled.error);
      }
      return;
    }
    payloadBuf = Buffer.from(compiled.code, 'utf8');
    options.cache.set(options.cacheKey, payloadBuf);
  }

  const headers = options.buildHeaders('text/javascript; charset=utf-8', payloadBuf.byteLength);
  res.writeHead(200, headers);
  if (method === 'HEAD') res.end();
  else res.end(payloadBuf);
}

export interface ServeStaticArtifactFileOptions {
  absPath?: string;
  handle?: FileHandle;
  headers: Record<string, string>;
  onNotFound?: (res: ServerResponse) => void;
}

/**
 * Streams a static artifact file to `res` with managed stream lifecycle and structured 404 handling.
 * When `handle` is provided (from an `O_NOFOLLOW`-verified open), takes ownership of closing it.
 */
export async function serveStaticArtifactFile(
  req: IncomingMessage,
  res: ServerResponse,
  options: ServeStaticArtifactFileOptions,
): Promise<void> {
  const method = (req.method ?? 'GET').toUpperCase();
  if (options.handle) {
    const handle = options.handle;
    if (method === 'HEAD') {
      try {
        res.writeHead(200, options.headers);
        res.end();
      } finally {
        await handle.close().catch(() => {});
      }
      return;
    }
    res.writeHead(200, options.headers);
    const stream = handle.createReadStream({ autoClose: true });
    pipeline(stream, res, (err) => {
      if (err && !res.destroyed) {
        res.destroy();
      }
    });
    return;
  }
  const streamed = await pipeFileToResponse(options.absPath!, res, {
    method,
    headers: options.headers,
  });
  if (!streamed.ok) {
    if (streamed.code === 'not_found') {
      if (options.onNotFound) {
        options.onNotFound(res);
      } else {
        res.writeHead(404);
        res.end();
      }
    } else {
      throw streamed.error;
    }
  }
}
