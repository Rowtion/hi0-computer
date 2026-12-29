import { redactSecretText } from '../redaction.js';
import type { ArtifactMeta, ArtifactVersionRecord } from './artifact-store.js';

export const ARTIFACT_REFERENCE_FILE = 'agent.md';
export const ARTIFACT_REFERENCE_ALIAS = 'reference.md';
export const ARTIFACT_CONTENT_SIGNAL = 'ai-train=no, search=yes, ai-input=yes';
const MAX_ARTIFACT_REFERENCE_BYTES = 256 * 1024;

export interface ResolvedAgentReference {
  markdown: string;
  explicit: boolean;
  tokens: number;
  version: number;
  filename: string;
}

const HOST_MACOS_HOME_RE = /\/Users\/[A-Za-z0-9._-]+\//g;
const HOST_LINUX_HOME_RE = /\/home\/[A-Za-z0-9._-]+\//g;
const HOST_WINDOWS_HOME_RE = /[A-Za-z]:\\Users\\[A-Za-z0-9._ -]+\\/g;
const HOST_DARWIN_TMP_RE = /\/(?:private\/)?var\/folders\/[^\s)'"`<>]+/g;

/**
 * Strips secrets and host-local user home paths from Agent Reference Markdown so
 * sharing an Artifact (HTTP, LAN Share, HTML/ZIP export, Copy for Agent) never leaks
 * credentials or local machine identities.
 */
export function sanitizeAgentReferenceMarkdown(raw: string): string {
  const normalized = raw.replace(/\r\n?/g, '\n');
  const redacted = redactSecretText(normalized)
    .replace(HOST_MACOS_HOME_RE, '/Users/[REDACTED]/')
    .replace(HOST_LINUX_HOME_RE, '/home/[REDACTED]/')
    .replace(HOST_WINDOWS_HOME_RE, 'C:\\Users\\[REDACTED]\\')
    .replace(HOST_DARWIN_TMP_RE, '/tmp/[REDACTED]')
    .trim();

  const buf = Buffer.from(redacted, 'utf8');
  if (buf.byteLength <= MAX_ARTIFACT_REFERENCE_BYTES) {
    return redacted;
  }
  // Truncate cleanly on UTF-8 boundary
  let sliceLen = MAX_ARTIFACT_REFERENCE_BYTES - 64;
  while (sliceLen > 0 && (buf[sliceLen]! & 0xc0) === 0x80) {
    sliceLen -= 1;
  }
  return `${buf.subarray(0, sliceLen).toString('utf8').trimEnd()}\n\n<!-- truncated at 256 KiB -->`;
}

/**
 * Parses an HTTP `Accept` header per RFC 9110 quality values (`q=0..1`).
 * Returns `true` ONLY when `text/markdown` is explicitly requested with `q > 0`
 * and its quality is >= any explicit `text/html` quality.
 */
export function acceptsMarkdown(acceptHeader: string | string[] | undefined): boolean {
  const raw = Array.isArray(acceptHeader) ? acceptHeader.join(',') : (acceptHeader ?? '');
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

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_, num: string) => {
      const code = Number(num);
      return Number.isFinite(code) && code > 0 && code < 0x110000
        ? String.fromCodePoint(code)
        : '';
    });
}

function stripNonContentHtml(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, ' ');
}

function stripHtmlTags(raw: string): string {
  return decodeHtmlEntities(raw.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeYamlScalar(value: string): string {
  const clean = value.replace(/[\r\n]+/g, ' ').trim();
  return JSON.stringify(clean);
}

function stripLeadingYamlFrontmatter(markdown: string): string {
  const trimmed = markdown.trimStart();
  if (!trimmed.startsWith('---\n') && !trimmed.startsWith('---\r\n')) {
    return trimmed;
  }
  const endIdx = trimmed.indexOf('\n---', 4);
  if (endIdx < 0) return trimmed;
  const after = trimmed.slice(endIdx + 4);
  if (after.length === 0 || after.startsWith('\n') || after.startsWith('\r\n')) {
    return after.trimStart();
  }
  return trimmed;
}

/**
 * Deterministically synthesizes a clean, structured Agent Reference Markdown brief
 * whenever an Artifact version has no explicitly authored `agent.md`.
 */
function buildFallbackAgentReferenceBody(params: {
  artifact: ArtifactMeta;
  version: ArtifactVersionRecord;
  html: string;
  dbSnapshot?: Record<string, Record<string, unknown>>;
  dbTotalCount?: number;
}): string {
  const { artifact, version, html, dbSnapshot, dbTotalCount } = params;
  const stripped = stripNonContentHtml(html);
  const lines: string[] = [`# ${artifact.title}`];

  if (artifact.description?.trim()) {
    lines.push('', artifact.description.trim());
  }

  // Extract headings
  const headings: string[] = [];
  const seenHeadings = new Set<string>();
  for (const m of stripped.matchAll(/<h([1-3])\b[^>]*>([\s\S]*?)<\/h\1>/gi)) {
    const txt = stripHtmlTags(m[2] ?? '');
    if (!txt || txt.toLowerCase() === artifact.title.trim().toLowerCase()) continue;
    const key = txt.toLowerCase();
    if (seenHeadings.has(key)) continue;
    seenHeadings.add(key);
    headings.push(txt.slice(0, 140));
    if (headings.length >= 16) break;
  }

  // Extract visible readable content blocks (paragraphs, list items, table cells)
  const textBlocks: string[] = [];
  const seenBlocks = new Set<string>();
  for (const m of stripped.matchAll(/<(?:p|li|tr|blockquote|figcaption|dt|dd)\b[^>]*>([\s\S]*?)<\/(?:p|li|tr|blockquote|figcaption|dt|dd)>/gi)) {
    const txt = stripHtmlTags(m[1] ?? '');
    if (txt.length < 4) continue;
    const key = txt.toLowerCase();
    if (seenBlocks.has(key)) continue;
    seenBlocks.add(key);
    textBlocks.push(txt.slice(0, 320));
    if (textBlocks.length >= 24) break;
  }

  if (textBlocks.length === 0) {
    const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(stripped);
    const plain = stripHtmlTags(bodyMatch ? bodyMatch[1]! : stripped);
    if (plain) {
      textBlocks.push(plain.slice(0, 1600));
    }
  }

  if (headings.length > 0) {
    lines.push('', '## Sections', '');
    for (const h of headings) {
      lines.push(`- ${h}`);
    }
  }

  if (textBlocks.length > 0) {
    lines.push('', '## Key Content', '');
    for (const blk of textBlocks) {
      lines.push(`- ${blk}`);
    }
  }

  // Extract verified external http(s) links
  const links: Array<{ label: string; url: string }> = [];
  const seenUrls = new Set<string>();
  for (const m of stripped.matchAll(/<a\b[^>]*\bhref\s*=\s*(?:"(https?:\/\/[^"]+)"|'(https?:\/\/[^']+)')[^>]*>([\s\S]*?)<\/a>/gi)) {
    const url = (m[1] ?? m[2] ?? '').trim();
    if (!url || seenUrls.has(url)) continue;
    seenUrls.add(url);
    const label = stripHtmlTags(m[3] ?? '').slice(0, 120) || url;
    links.push({ label, url });
    if (links.length >= 25) break;
  }
  if (links.length > 0) {
    lines.push('', '## Sources & Links', '');
    for (const link of links) {
      lines.push(`- [${link.label}](${link.url})`);
    }
  }

  // Include DB snapshot summary if present
  const dbEntries = dbSnapshot ? Object.entries(dbSnapshot) : [];
  if (dbEntries.length > 0) {
    const totalRecords = Math.max(dbEntries.length, dbTotalCount ?? dbEntries.length);
    lines.push('', `## Structured Data Snapshot (${totalRecords} records)`, '', '```json');
    const previewObj = Object.fromEntries(dbEntries.slice(0, 20));
    const jsonStr = JSON.stringify(previewObj, null, 2);
    lines.push(jsonStr.length > 4000 ? `${jsonStr.slice(0, 4000)}\n...` : jsonStr);
    lines.push('```');
  }

  // Artifact runtime metadata for remixing
  const caps = Object.keys(version.capabilities ?? {});
  const auxFiles = version.files.filter((f) => f !== ARTIFACT_REFERENCE_FILE);
  lines.push('', '## Artifact Metadata & Remix Notes', '');
  lines.push(`- **Version**: v${version.n}${version.label ? ` (${version.label})` : ''}`);
  if (version.agent) {
    lines.push(`- **Author Agent**: ${version.agent}`);
  }
  if (caps.length > 0) {
    lines.push(`- **Capabilities**: ${caps.join(', ')}`);
  }
  if (auxFiles.length > 0) {
    lines.push(`- **Supporting Files**: ${auxFiles.slice(0, 20).join(', ')}`);
  }
  lines.push(
    '- **Dual-Surface Standard**: Request this URL with `Accept: text/markdown` or append `/agent.md` to retrieve this machine-readable reference directly.',
  );

  return lines.join('\n');
}

export function buildArtifactSlug(title: string, id: string): string {
  return (
    title
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fff_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || id.slice(0, 8)
  );
}

/**
 * Formats the canonical Dual-Surface `agent.md` document with YAML frontmatter,
 * privacy redaction, and deterministic token count estimation.
 */
export function formatAgentReferenceDocument(params: {
  artifact: ArtifactMeta;
  version: ArtifactVersionRecord;
  rawReference?: string | null;
  html: string;
  dbSnapshot?: Record<string, Record<string, unknown>>;
  dbTotalCount?: number;
}): ResolvedAgentReference {
  const { artifact, version, rawReference, html, dbSnapshot, dbTotalCount } = params;
  const trimmedRaw = typeof rawReference === 'string' ? rawReference.trim() : '';
  const explicit = trimmedRaw.length > 0;
  const rawBody = explicit
    ? stripLeadingYamlFrontmatter(trimmedRaw)
    : buildFallbackAgentReferenceBody({ artifact, version, html, dbSnapshot, dbTotalCount });

  const safeBody = sanitizeAgentReferenceMarkdown(rawBody);
  const safeTitle = sanitizeAgentReferenceMarkdown(artifact.title || 'Untitled Artifact');
  const updatedIso = new Date(version.at || artifact.updatedAt || Date.now()).toISOString();

  const frontmatter = [
    '---',
    `title: ${escapeYamlScalar(safeTitle)}`,
    `artifact_id: ${escapeYamlScalar(artifact.id)}`,
    `version: ${version.n}`,
    `updated_at: ${escapeYamlScalar(updatedIso)}`,
    `reference_mode: ${escapeYamlScalar(explicit ? 'authored' : 'synthesized')}`,
    `content_signal: ${escapeYamlScalar(ARTIFACT_CONTENT_SIGNAL)}`,
    `made_with: "hi0-computer"`,
    '---',
  ].join('\n');

  const markdown = `${frontmatter}\n\n${safeBody}\n`;
  const tokens = estimateMarkdownTokens(markdown);
  const slug = buildArtifactSlug(artifact.title, artifact.id);

  return {
    markdown,
    explicit,
    tokens,
    version: version.n,
    filename: `${slug}-v${version.n}-agent.md`,
  };
}

/**
 * Safely embeds `<link rel="alternate" type="text/markdown">` and a non-executable
 * `<script type="text/markdown" id="hi0-agent-reference">` block into HTML responses
 * and standalone HTML exports, escaping `</script` and `<!--` against breakout XSS.
 */
export function injectAgentReferenceMetadataIntoHtml(
  html: string,
  opts: { referenceMd: string; referenceHref?: string },
): string {
  const escapedMd = opts.referenceMd
    .replace(/<\/(script)/gi, '<\\/$1')
    .replace(/<!--/g, '<\\!--');

  const headTags: string[] = [];
  if (opts.referenceHref && !/rel\s*=\s*["']alternate["'][^>]*type\s*=\s*["']text\/markdown["']/i.test(html)) {
    const safeHref = opts.referenceHref.replace(/["<>]/g, '');
    headTags.push(
      `<link rel="alternate" type="text/markdown" href="${safeHref}" title="Agent Reference (Markdown)">`,
    );
  }
  if (!/name\s*=\s*["']hi0:agent-reference["']/i.test(html)) {
    headTags.push(`<meta name="hi0:agent-reference" content="embedded">`);
  }

  let out = html;
  if (headTags.length > 0) {
    const block = headTags.join('\n');
    if (/<\/head\s*>/i.test(out)) {
      out = out.replace(/<\/head\s*>/i, (m) => `${block}\n${m}`);
    } else if (/<head\b[^>]*>/i.test(out)) {
      out = out.replace(/<head\b[^>]*>/i, (m) => `${m}\n${block}`);
    } else {
      out = `${block}\n${out}`;
    }
  }

  if (!/id\s*=\s*["']hi0-agent-reference["']/i.test(out)) {
    const scriptTag = `<script type="text/markdown" id="hi0-agent-reference">\n${escapedMd}</script>`;
    if (/<\/body\s*>/i.test(out)) {
      out = out.replace(/<\/body\s*>/i, (m) => `${scriptTag}\n${m}`);
    } else {
      out = `${out}\n${scriptTag}\n`;
    }
  }

  return out;
}
