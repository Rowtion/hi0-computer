import type { FxFetch, FxToolImage } from 'libfx';

export interface StoredGoogleToolImage {
  mimeType: string;
  data: string;
}

const DEFAULT_MAX_TRACKED_CALLS = 64;
const DEFAULT_MAX_INLINE_TOOL_RESULTS = 4;

/**
 * Bounded LRU registry mapping `toolCtx.executionId` (`function_result.call_id`) to
 * base64 tool-result images.
 *
 * Workaround for `libfx@0.0.21` `provider: "google"` (`/v1beta/interactions`), whose
 * WASM serializer omits `FxToolResult.images` from `function_result` items on the wire
 * (leaving Gemini blind to `hi0_screenshot`, `hi0_execute(..., includeScreenshot: true)`,
 * and `read_file` image results).
 */
export class GoogleToolImageRegistry {
  private readonly maxCalls: number;
  private readonly byCallId = new Map<string, StoredGoogleToolImage[]>();

  constructor(maxCalls = DEFAULT_MAX_TRACKED_CALLS) {
    this.maxCalls = Math.max(8, maxCalls);
  }

  record(callId: string, images: readonly FxToolImage[]): void {
    const cleanId = callId.trim();
    if (!cleanId || !Array.isArray(images) || images.length === 0) return;

    const normalized: StoredGoogleToolImage[] = [];
    for (const img of images) {
      if (!img || typeof img !== 'object' || typeof img.data !== 'string') continue;
      const cleanBase64 = img.data
        .replace(/^data:[^;,]+;base64,/i, '')
        .replace(/\s+/g, '');
      if (!cleanBase64) continue;
      normalized.push({
        mimeType:
          typeof img.mimeType === 'string' && img.mimeType.trim()
            ? img.mimeType.trim()
            : 'image/png',
        data: cleanBase64,
      });
    }
    if (normalized.length === 0) return;

    this.byCallId.delete(cleanId);
    this.byCallId.set(cleanId, normalized);
    while (this.byCallId.size > this.maxCalls) {
      const oldest = this.byCallId.keys().next().value;
      if (oldest === undefined) break;
      this.byCallId.delete(oldest);
    }
  }

  get(callId: string): readonly StoredGoogleToolImage[] | undefined {
    return this.byCallId.get(callId);
  }

  get size(): number {
    return this.byCallId.size;
  }

  clear(): void {
    this.byCallId.clear();
  }
}

function isGoogleInteractionsEndpoint(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.pathname.endsWith('/v1beta/interactions') ||
      parsed.pathname.endsWith('/v1beta/interactions:createPerUserQuota')
    );
  } catch {
    return rawUrl.includes('/v1beta/interactions');
  }
}

function itemAlreadyCarriesImage(item: unknown): boolean {
  if (!item || typeof item !== 'object') return false;
  const rec = item as Record<string, unknown>;
  if (rec.type === 'image') return true;
  if (Array.isArray(rec.content)) {
    return rec.content.some(
      (part) => part && typeof part === 'object' && (part as { type?: unknown }).type === 'image',
    );
  }
  if (rec.result && typeof rec.result === 'object') {
    const resRec = rec.result as Record<string, unknown>;
    if (Array.isArray(resRec.images) && resRec.images.length > 0) return true;
    if (Array.isArray(resRec.content)) {
      return resRec.content.some(
        (part) => part && typeof part === 'object' && (part as { type?: unknown }).type === 'image',
      );
    }
  }
  return false;
}

export interface GoogleInteractionsFetchOptions {
  registry: GoogleToolImageRegistry;
  upstreamFetch?: typeof fetch | FxFetch;
  /** Maximum newest tool-result image groups to attach inline per request (default 4). */
  maxInlineToolResults?: number;
}

/**
 * Wraps `fetch` for `libfx` `provider: "google"` so tool-result screenshots stored in
 * `GoogleToolImageRegistry` are injected right after their matching `function_result`
 * as multimodal `user_input` blocks when omitted by `libfx@0.0.21`.
 */
export function createGoogleInteractionsFetch(options: GoogleInteractionsFetchOptions): FxFetch {
  const upstream: FxFetch = options.upstreamFetch
    ? (input, init) => (options.upstreamFetch as FxFetch)(input, init)
    : (input, init) => globalThis.fetch(input, init);
  const maxInline = Math.max(1, options.maxInlineToolResults ?? DEFAULT_MAX_INLINE_TOOL_RESULTS);

  return async (input: string, init: RequestInit): Promise<Response> => {
    if (init?.method && init.method.toUpperCase() !== 'POST') {
      return upstream(input, init);
    }
    if (!isGoogleInteractionsEndpoint(String(input)) || typeof init?.body !== 'string') {
      return upstream(input, init);
    }

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(init.body) as Record<string, unknown>;
    } catch {
      return upstream(input, init);
    }

    const rawItems = parsed.input;
    if (!Array.isArray(rawItems) || rawItems.length === 0) {
      return upstream(input, init);
    }

    const eligibleIndices: number[] = [];
    for (let i = 0; i < rawItems.length; i += 1) {
      const item = rawItems[i];
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      if (rec.type !== 'function_result' || typeof rec.call_id !== 'string') continue;
      const imgs = options.registry.get(rec.call_id);
      if (!imgs || imgs.length === 0) continue;
      if (itemAlreadyCarriesImage(item) || itemAlreadyCarriesImage(rawItems[i + 1])) {
        continue;
      }
      eligibleIndices.push(i);
    }

    if (eligibleIndices.length === 0) {
      return upstream(input, init);
    }

    const activeIndexSet = new Set<number>(eligibleIndices.slice(-maxInline));
    const nextInput: unknown[] = [];

    for (let i = 0; i < rawItems.length; i += 1) {
      const item = rawItems[i];
      nextInput.push(item);
      if (!activeIndexSet.has(i)) continue;
      const rec = item as Record<string, unknown>;
      const callId = String(rec.call_id);
      const toolName = typeof rec.name === 'string' && rec.name ? rec.name : 'tool';
      const imgs = options.registry.get(callId);
      if (!imgs || imgs.length === 0) continue;

      nextInput.push({
        type: 'user_input',
        content: [
          {
            type: 'text',
            text: `[Attached image(s) from ${toolName} (${callId}) — inspect these actual pixels directly; never assume or extrapolate unseen UI state.]`,
          },
          ...imgs.map((im) => ({
            type: 'image',
            mime_type: im.mimeType,
            data: im.data,
          })),
        ],
      });
    }

    const patchedBody = JSON.stringify({
      ...parsed,
      input: nextInput,
    });

    return upstream(input, {
      ...init,
      body: patchedBody,
    });
  };
}
