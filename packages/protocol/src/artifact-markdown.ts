export const ARTIFACT_REFERENCE_FILE = 'agent.md';
export const ARTIFACT_REFERENCE_ALIAS = 'reference.md';
export const ARTIFACT_CONTENT_SIGNAL = 'ai-train=no, search=yes, ai-input=yes';

export interface ArtifactMarkdownHeaderOptions {
  tokens: number;
  cacheControl: string;
  vary?: string;
  corsOrigin?: string;
  etag?: string;
  referenceMode?: 'authored' | 'synthesized';
  securityHeaders?: Record<string, string>;
  contentDisposition?: string;
  contentLength?: number;
}

/**
 * Parses an HTTP `Accept` header per RFC 9110 quality values (`q=0..1`).
 * Supports both Node HTTP (`string | string[] | undefined`) and Fetch API (`string | null`) headers.
 * Returns `true` ONLY when `text/markdown` is explicitly requested with `q > 0`
 * and its quality is >= any explicit `text/html` quality.
 */
export function acceptsMarkdown(acceptHeader: string | string[] | null | undefined): boolean {
  const raw = (Array.isArray(acceptHeader) ? acceptHeader.join(',') : (acceptHeader ?? '')).trim();
  if (!raw || !raw.toLowerCase().includes('text/markdown')) {
    return false;
  }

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
        if (Number.isFinite(parsed)) {
          q = Math.max(0, Math.min(1, parsed));
        }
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

/**
 * Deterministic token count estimate for `X-Markdown-Tokens` (aligned with Cloudflare Markdown for Agents).
 * Counts CJK Unified Ideographs, Extension A, Hiragana/Katakana, and Hangul syllables at 1.15 tokens/char.
 */
export function estimateMarkdownTokens(markdown: string): number {
  if (!markdown) return 0;
  let cjkChars = 0;
  let otherChars = 0;
  for (let i = 0; i < markdown.length; i += 1) {
    const code = markdown.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0xac00 && code <= 0xd7af)
    ) {
      cjkChars += 1;
    } else {
      otherChars += 1;
    }
  }
  return Math.max(1, Math.ceil(cjkChars * 1.15 + otherChars / 4));
}

/**
 * Builds canonical Dual-Surface HTTP response headers for Artifact Markdown representations.
 */
export function buildArtifactMarkdownHeaders(
  options: ArtifactMarkdownHeaderOptions,
): Record<string, string> {
  const headers: Record<string, string> = {
    ...(options.securityHeaders ?? {}),
    'Content-Type': 'text/markdown; charset=utf-8',
    'X-Markdown-Tokens': String(options.tokens),
    'Content-Signal': ARTIFACT_CONTENT_SIGNAL,
    'Cache-Control': options.cacheControl,
  };

  if (options.contentLength !== undefined) {
    headers['Content-Length'] = String(options.contentLength);
  }
  if (options.corsOrigin !== undefined) {
    headers['Access-Control-Allow-Origin'] = options.corsOrigin;
  }
  if (options.vary !== undefined) {
    headers['Vary'] = options.vary;
  }
  if (options.referenceMode !== undefined) {
    headers['X-Hi0-Agent-Reference'] = options.referenceMode;
  }
  if (options.etag !== undefined) {
    headers['ETag'] = options.etag;
  }
  if (options.contentDisposition !== undefined) {
    headers['Content-Disposition'] = options.contentDisposition;
  }

  return headers;
}
