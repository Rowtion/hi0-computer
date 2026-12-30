import type { Stats } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { extname } from 'node:path';
import { redactSecretText } from './redaction.js';

interface OffscreenPageActionResult {
  action: string;
  ok: boolean;
  value?: unknown;
  error?: string;
}

export interface OffscreenPageVerificationResult {
  ok: boolean;
  exceptions: string[];
  consoleErrors?: string[];
  failedRequests?: Array<{ url: string; status?: number; errorText?: string }>;
  brokenImages?: string[];
  horizontalOverflow?: boolean;
  zeroSizeVisuals?: number;
  visibleTextLength: number;
  visualElementCount: number;
  bodyHeight: number;
  width?: number;
  theme?: 'light' | 'dark';
  canvasCount?: number;
  nonBlankCanvasCount?: number;
  webgpuAvailable?: boolean;
  webglAvailable?: boolean;
  measuredFps?: number;
  screenshotBase64?: string;
  screenshotMimeType?: 'image/jpeg' | 'image/png';
  extraScreenshotsBase64?: string[];
  actionResults?: OffscreenPageActionResult[];
  reason?: string;
}

export interface DeliverableVerificationResult {
  ok: boolean;
  reason?: string;
}

const RAW_MARKDOWN_FENCE_PREFIX_RE = /^\uFEFF?\s*```[a-zA-Z0-9_-]*\s*\r?\n/;
const VISUAL_HTML_ELEMENT_RE =
  /<(?:canvas|svg|img|video|audio|iframe|table|embed|object|script|input|button|select|textarea)\b/i;

function stripHtmlTagsAndBlocks(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Fast static + optional offscreen browser runtime quality gate executed before `hi0_present`
 * promotes a deliverable onto Output Spotlight. Catches blank files, accidental Markdown code fences,
 * unclosed `<script>`/`<svg>` blocks, malformed JSON, and uncaught browser JS runtime exceptions
 * backstage so the Agent self-repairs before the user ever sees a broken white screen.
 */
export async function verifyDeliverableFileBeforePresent(
  absPath: string,
  options?: {
    relOrDisplayPath?: string;
    fileStat?: Pick<Stats, 'isDirectory' | 'size'>;
    statFn?: (absPath: string) => Promise<Pick<Stats, 'isDirectory' | 'size'>>;
    verifyHtmlOffscreen?: (absPath: string) => Promise<OffscreenPageVerificationResult | null>;
  },
): Promise<DeliverableVerificationResult> {
  const label = options?.relOrDisplayPath || absPath;
  let size = 0;
  try {
    const st = options?.fileStat ?? (await (options?.statFn ?? stat)(absPath));
    if (st.isDirectory()) {
      return { ok: false, reason: `Deliverable path is a directory: ${label}` };
    }
    size = st.size;
  } catch (err) {
    return {
      ok: false,
      reason: `Cannot stat deliverable ${label}: ${(err as Error).message}`,
    };
  }

  if (size === 0) {
    return {
      ok: false,
      reason: `Deliverable file "${label}" is empty (0 bytes). Write complete content before calling hi0_present.`,
    };
  }

  const ext = extname(absPath).toLowerCase();
  if (ext !== '.html' && ext !== '.htm' && ext !== '.svg' && ext !== '.json') {
    return { ok: true };
  }

  // Cap static text inspection at 4 MiB so large embedded data URIs stay fast
  if (size > 4 * 1024 * 1024) {
    return { ok: true };
  }

  let raw = '';
  try {
    raw = await readFile(absPath, 'utf8');
  } catch {
    return { ok: true };
  }

  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      ok: false,
      reason: `Deliverable file "${label}" contains only whitespace. Write valid content before calling hi0_present.`,
    };
  }

  if (RAW_MARKDOWN_FENCE_PREFIX_RE.test(raw)) {
    return {
      ok: false,
      reason: `Deliverable file "${label}" starts with a literal Markdown code fence (\`\`\`). Strip the surrounding Markdown fence and write raw ${ext.slice(1).toUpperCase()} content.`,
    };
  }

  if (ext === '.json') {
    try {
      JSON.parse(trimmed);
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        reason: `Deliverable JSON "${label}" is invalid: ${(err as Error).message}`,
      };
    }
  }

  if (ext === '.svg') {
    if (!/<svg\b[\s\S]*<\/svg\s*>/i.test(trimmed) && !/<svg\b[^>]*\/\s*>/i.test(trimmed)) {
      return {
        ok: false,
        reason: `Deliverable SVG "${label}" is missing a valid <svg>...</svg> root element.`,
      };
    }
    return { ok: true };
  }

  // HTML / HTM static sanity checks
  const openScripts = (raw.match(/<script\b[^>]*>/gi) ?? []).length;
  const closeScripts = (raw.match(/<\/script\s*>/gi) ?? []).length;
  if (openScripts !== closeScripts) {
    return {
      ok: false,
      reason: `Deliverable HTML "${label}" has unbalanced <script> tags (${openScripts} opening vs ${closeScripts} closing), which causes a blank page.`,
    };
  }

  const plainText = stripHtmlTagsAndBlocks(raw);
  const hasVisualElement = VISUAL_HTML_ELEMENT_RE.test(raw);
  if (plainText.length === 0 && !hasVisualElement) {
    return {
      ok: false,
      reason: `Deliverable HTML "${label}" has an empty body with no visible text, graphics, or scripts.`,
    };
  }

  if (options?.verifyHtmlOffscreen) {
    const offscreen = await options.verifyHtmlOffscreen(absPath).catch(() => null);
    if (offscreen && !offscreen.ok) {
      const cleanReason = redactSecretText(
        offscreen.reason ||
          (offscreen.exceptions.length > 0
            ? `Uncaught runtime JS error: ${offscreen.exceptions.slice(0, 2).join(' | ')}`
            : 'Rendered page was completely blank offscreen.'),
      ).slice(0, 420);
      return {
        ok: false,
        reason: `Offscreen browser self-check failed for "${label}": ${cleanReason}`,
      };
    }
  }

  return { ok: true };
}
