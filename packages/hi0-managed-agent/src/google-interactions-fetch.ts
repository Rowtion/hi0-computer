import type { FxFetch, FxToolImage } from 'libfx';
import {
  ensureResilientFetch,
  type ResilientFetchOptions,
} from './resilient-fetch.js';
import {
  resolveScreenshotRetentionPolicy,
  selectRetainedToolScreenshotGroups,
  type ScreenshotRetentionPolicy,
  type ToolScreenshotGroup,
} from './screenshot-retention.js';

export interface StoredGoogleToolImage {
  mimeType: string;
  data: string;
}

const DEFAULT_MAX_TRACKED_CALLS = 64;

/**
 * Built-in Google model IDs natively recognized as vision-capable by `libfx@0.0.21` WASM.
 * Any other Gemini model discovered via `/v1beta/models` (e.g. `gemini-3.1-pro-preview`,
 * `gemini-3-flash-preview`, `gemini-2.5-pro`) must be proxied through
 * `LIBFX_GOOGLE_VISION_PROXY_MODEL` inside `libfx` and restored on the wire by
 * `createGoogleInteractionsFetch`, otherwise `libfx` rejects user image prompts with
 * `"Image prompts are unavailable for the selected model"`.
 */
export const LIBFX_NATIVE_GOOGLE_VISION_MODELS = new Set<string>([
  'gemini-4-neon',
  'gemini-4-carbon',
  'gemini-4-hydrogen',
  'gemini-3.5-flash-lite',
  'gemini-flash-lite-latest',
]);

export const LIBFX_GOOGLE_VISION_PROXY_MODEL = 'gemini-4-neon';

export function resolveLibfxGoogleModelId(requestedModel: string): string {
  const clean = requestedModel.trim();
  if (!clean || LIBFX_NATIVE_GOOGLE_VISION_MODELS.has(clean)) {
    return clean || LIBFX_GOOGLE_VISION_PROXY_MODEL;
  }
  return LIBFX_GOOGLE_VISION_PROXY_MODEL;
}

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

function extractRequestUrl(input: string | URL | Request): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  if (input && typeof input === 'object' && 'url' in input && typeof input.url === 'string') {
    return input.url;
  }
  return String(input);
}

function readRequestBodyText(body: RequestInit['body']): string | null {
  if (typeof body === 'string') return body;
  if (!body) return null;
  if (body instanceof Uint8Array) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString('utf8');
  }
  if (body instanceof ArrayBuffer) {
    return Buffer.from(body).toString('utf8');
  }
  if (ArrayBuffer.isView(body)) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString('utf8');
  }
  return null;
}

function stripContentLengthHeader(headers: RequestInit['headers']): RequestInit['headers'] {
  if (!headers) return headers;
  const check = new Headers(headers);
  if (!check.has('content-length')) return headers;
  check.delete('content-length');
  return check;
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
  /** Maximum tool-result image groups to attach inline per epoch or window (default 5). */
  maxInlineToolResults?: number;
  /** Optional shared screenshot retention policy (overrides `maxInlineToolResults` when specified). */
  screenshotRetention?: ScreenshotRetentionPolicy;
  /**
   * Optional dynamic resolver for the user's selected Gemini model ID.
   * Restores `body.model` on the wire when non-built-in Gemini models were proxied
   * through `LIBFX_GOOGLE_VISION_PROXY_MODEL` inside `libfx` (without overwriting
   * `libfx`'s lightweight title calls targeting `gemini-3.5-flash-lite` / `gemini-flash-lite-latest`).
   */
  resolveRequestedModel?: () => string | undefined;
  /** Optional resilient fetch overrides (applied when `upstreamFetch` is omitted or not already resilient). */
  resilientFetch?: ResilientFetchOptions;
}

/**
 * Wraps `fetch` for `libfx` `provider: "google"` so tool-result screenshots stored in
 * `GoogleToolImageRegistry` are injected right after their matching `function_result`
 * as multimodal `user_input` blocks when omitted by `libfx@0.0.21` (whose WASM runtime
 * supplies `init.body` as a `Uint8Array`).
 */
export function createGoogleInteractionsFetch(options: GoogleInteractionsFetchOptions): FxFetch {
  const upstream: FxFetch = ensureResilientFetch(
    options.upstreamFetch,
    options.resilientFetch,
  );
  const retentionPolicy = resolveScreenshotRetentionPolicy({
    maxInlineToolScreenshots:
      options.screenshotRetention?.maxInlineToolScreenshots ?? options.maxInlineToolResults,
    maxInlineToolScreenshotBase64Bytes:
      options.screenshotRetention?.maxInlineToolScreenshotBase64Bytes,
    retentionMode: options.screenshotRetention?.retentionMode,
  });

  return async (input: string, init: RequestInit): Promise<Response> => {
    if (init?.method && init.method.toUpperCase() !== 'POST') {
      return upstream(input, init);
    }
    const rawUrl = extractRequestUrl(input);
    if (!isGoogleInteractionsEndpoint(rawUrl)) {
      return upstream(input, init);
    }

    const requestedModel = options.resolveRequestedModel?.()?.trim();
    const mayRewriteModel = Boolean(
      requestedModel && requestedModel !== LIBFX_GOOGLE_VISION_PROXY_MODEL,
    );
    if (options.registry.size === 0 && !mayRewriteModel) {
      return upstream(input, init);
    }

    const bodyText = readRequestBodyText(init?.body);
    if (bodyText === null) {
      return upstream(input, init);
    }

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(bodyText) as Record<string, unknown>;
    } catch {
      return upstream(input, init);
    }

    const shouldRewriteModel = Boolean(
      mayRewriteModel && parsed.model === LIBFX_GOOGLE_VISION_PROXY_MODEL,
    );

    const rawItems = parsed.input;
    const eligibleGroups: ToolScreenshotGroup[] = [];
    if (Array.isArray(rawItems) && options.registry.size > 0) {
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
        let base64Bytes = 0;
        for (const im of imgs) {
          base64Bytes += im.data.length;
        }
        eligibleGroups.push({ id: i, base64Bytes });
      }
    }

    if (eligibleGroups.length === 0 && !shouldRewriteModel) {
      return upstream(input, init);
    }

    let nextInput: unknown = rawItems;
    if (Array.isArray(rawItems) && eligibleGroups.length > 0) {
      const activeIndexSet = selectRetainedToolScreenshotGroups(eligibleGroups, retentionPolicy);
      const builtInput: unknown[] = [];

      for (let i = 0; i < rawItems.length; i += 1) {
        const item = rawItems[i];
        builtInput.push(item);
        if (!activeIndexSet.has(i)) continue;
        const rec = item as Record<string, unknown>;
        const callId = String(rec.call_id);
        const toolName = typeof rec.name === 'string' && rec.name ? rec.name : 'tool';
        const imgs = options.registry.get(callId);
        if (!imgs || imgs.length === 0) continue;

        builtInput.push({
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
      nextInput = builtInput;
    }

    const patchedBody = JSON.stringify({
      ...parsed,
      ...(shouldRewriteModel ? { model: requestedModel } : {}),
      ...(Array.isArray(nextInput) ? { input: nextInput } : {}),
    });

    return upstream(input, {
      ...init,
      headers: stripContentLengthHeader(init?.headers),
      body: patchedBody,
    });
  };
}
