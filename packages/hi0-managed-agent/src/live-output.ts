import { randomUUID } from 'node:crypto';
import { normalizeHi0UiDocument, type Hi0UiDocument } from '@hi0/protocol/intelligent-ui';
import { redactSecrets } from './secret-redaction.js';

export interface LiveVisualOutputPayload {
  id: string;
  title?: string;
  /** Unified progressive Markdown stream (may include GFM tables, lists, code fences, links, and ```hi0-ui blocks). */
  markdown: string;
  /** Optional validated standalone `hi0-ui` document when supplied via `ui` field. */
  ui?: Hi0UiDocument | null;
  mode: 'replace' | 'append';
  saveToOutputs?: boolean;
  savedOutputPath?: string;
  updatedAt: number;
}

function cleanSingleLine(raw: unknown, maxLen = 140): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = redactSecrets(raw).replace(/\s+/g, ' ').trim();
  return cleaned ? cleaned.slice(0, maxLen) : undefined;
}

/**
 * Normalizes general-purpose visual output from `render_live_output({ title?, markdown?, ui?, mode?, saveToOutputs? })`
 * into a unified Markdown + `hi0-ui` payload rendered by `ManagedMarkdown` & `IntelligentUiRenderer`.
 */
export function normalizeLiveVisualOutputInput(
  rawInput: unknown,
  previous?: LiveVisualOutputPayload | null,
): LiveVisualOutputPayload | null {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) return null;
  const rawArgs = rawInput as Record<string, unknown>;

  const mode: 'replace' | 'append' =
    rawArgs.mode === 'append' && previous ? 'append' : 'replace';

  const rawMarkdown =
    typeof rawArgs.markdown === 'string'
      ? redactSecrets(rawArgs.markdown).trim()
      : typeof rawArgs.content === 'string'
        ? redactSecrets(rawArgs.content).trim()
        : '';

  let uiDoc: Hi0UiDocument | null = null;
  if (rawArgs.ui && typeof rawArgs.ui === 'object') {
    uiDoc = normalizeHi0UiDocument(rawArgs.ui);
  } else if (typeof rawArgs.ui === 'string' && rawArgs.ui.trim()) {
    try {
      uiDoc = normalizeHi0UiDocument(JSON.parse(rawArgs.ui));
    } catch {
      uiDoc = null;
    }
  }

  const chunkParts: string[] = [];
  if (rawMarkdown) {
    chunkParts.push(rawMarkdown);
  }
  if (uiDoc) {
    const hasEmbeddedFence = /```hi0[-_]ui\b/i.test(rawMarkdown);
    if (!hasEmbeddedFence) {
      chunkParts.push(`\`\`\`hi0-ui\n${JSON.stringify(uiDoc, null, 2)}\n\`\`\``);
    }
  }

  const nextChunk = chunkParts.join('\n\n').trim();
  const mergedMarkdown =
    mode === 'append' && previous
      ? [previous.markdown, nextChunk].filter(Boolean).join('\n\n').trim()
      : nextChunk;

  if (!mergedMarkdown) {
    return null;
  }

  const title =
    cleanSingleLine(rawArgs.title, 120) ??
    (mode === 'append' ? previous?.title : undefined) ??
    uiDoc?.title;

  const id =
    (mode === 'append' && previous?.id ? previous.id : cleanSingleLine(rawArgs.id, 64)) ??
    `out_${randomUUID().slice(0, 8)}`;

  return {
    id,
    ...(title ? { title } : {}),
    markdown: mergedMarkdown,
    ...(uiDoc ? { ui: uiDoc } : mode === 'append' && previous?.ui ? { ui: previous.ui } : {}),
    mode,
    ...(typeof rawArgs.saveToOutputs === 'boolean'
      ? { saveToOutputs: rawArgs.saveToOutputs }
      : {}),
    updatedAt: Date.now(),
  };
}

/**
 * Splits a Markdown + `hi0-ui` payload into progressive streaming deltas so the client's
 * incremental Markdown & `compileStreamingHi0Ui` renderer reveals content smoothly.
 */
export function splitProgressiveOutputDeltas(
  text: string,
  targetChunkChars = 96,
  options?: { preserveLeadingWhitespace?: boolean },
): string[] {
  if (!text.trim()) return [];
  const clean = options?.preserveLeadingWhitespace ? text.trimEnd() : text.trim();
  if (!clean) return [];
  if (clean.length <= targetChunkChars) return [clean];

  const deltas: string[] = [];
  let cursor = 0;
  const step = Math.max(24, targetChunkChars);

  while (cursor < clean.length) {
    let end = Math.min(clean.length, cursor + step);
    if (end < clean.length) {
      const nl = clean.indexOf('\n', end - Math.floor(step * 0.35));
      if (nl !== -1 && nl <= cursor + Math.floor(step * 1.45)) {
        end = nl + 1;
      } else {
        const sp = clean.indexOf(' ', end);
        if (sp !== -1 && sp <= cursor + Math.floor(step * 1.35)) {
          end = sp + 1;
        }
      }
    }
    deltas.push(clean.slice(cursor, end));
    cursor = end;
  }

  return deltas;
}

export function buildDeliverableMarkdownFilename(
  title: string | undefined,
  now: Date | number = new Date(),
): string {
  const dateObj = typeof now === 'number' ? new Date(now) : now;
  const yyyy = dateObj.getFullYear();
  const mm = String(dateObj.getMonth() + 1).padStart(2, '0');
  const dd = String(dateObj.getDate()).padStart(2, '0');
  const unicodeSlug = (title ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 44);
  const hhmm = `${String(dateObj.getHours()).padStart(2, '0')}${String(dateObj.getMinutes()).padStart(2, '0')}`;
  const suffix = unicodeSlug || `output-${hhmm}`;
  return `${yyyy}-${mm}-${dd}-${suffix}.md`;
}
