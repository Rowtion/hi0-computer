import type { FxFetch, FxToolImage } from 'libfx';
import {
  createGoogleContextPruningState,
  pruneGoogleInteractionsInput,
  type GoogleContextPruningPolicy,
} from './google-context-pruner.js';
import {
  canContextPruningTrigger,
  captureRawInputSnapshot,
  serializePatchedBodyIncremental,
  spliceTopLevelModelField,
  tryParseIncrementalBody,
  type RawInputPrefixSnapshot,
  type SerializedOutputPrefixCache,
} from './google-interactions-fast-path.js';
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
import { redactSecrets } from './secret-redaction.js';

export type GoogleProviderErrorKind =
  | 'content_blocked'
  | 'context_overflow'
  | 'rate_limit'
  | 'auth_error'
  | 'invalid_argument'
  | 'server_error';

export interface CapturedGoogleProviderError {
  kind: GoogleProviderErrorKind;
  status: number;
  code?: string;
  message: string;
  model?: string;
}

const MAX_CAPTURED_ERROR_BODY_CHARS = 4_096;
const MAX_CAPTURED_ERROR_MESSAGE_CHARS = 500;

export function classifyGoogleInteractionsError(
  status: number,
  rawBody: string,
  model?: string,
): CapturedGoogleProviderError {
  const snippet = rawBody.slice(0, MAX_CAPTURED_ERROR_BODY_CHARS).trim();
  let parsedCode: string | undefined;
  let parsedMessage = '';

  if (snippet.startsWith('{')) {
    try {
      const json = JSON.parse(snippet) as {
        error?: { code?: unknown; status?: unknown; message?: unknown } | string;
        code?: unknown;
        message?: unknown;
      };
      if (json && typeof json === 'object') {
        if (json.error && typeof json.error === 'object') {
          const errObj = json.error;
          if (typeof errObj.code === 'string' && errObj.code.trim()) {
            parsedCode = errObj.code.trim();
          } else if (typeof errObj.status === 'string' && errObj.status.trim()) {
            parsedCode = errObj.status.trim();
          }
          if (typeof errObj.message === 'string' && errObj.message.trim()) {
            parsedMessage = errObj.message.trim();
          }
        } else if (typeof json.error === 'string' && json.error.trim()) {
          parsedMessage = json.error.trim();
        }
        if (!parsedCode && typeof json.code === 'string' && json.code.trim()) {
          parsedCode = json.code.trim();
        }
        if (!parsedMessage && typeof json.message === 'string' && json.message.trim()) {
          parsedMessage = json.message.trim();
        }
      }
    } catch {
      // Fallback to raw text classification below
    }
  }

  const combined = `${parsedCode ?? ''} ${parsedMessage || snippet}`;
  let kind: GoogleProviderErrorKind;
  if (
    parsedCode?.toLowerCase() === 'content_blocked' ||
    /content_blocked|input blocked|blocked by gemini's filters|prohibited_content|safety_block|recitation/i.test(
      combined,
    )
  ) {
    kind = 'content_blocked';
  } else if (
    status === 413 ||
    /request_too_large|context[_\s-]*length|token count exceeds|exceeds the maximum number of tokens|input exceeds|too many tokens|maximum context/i.test(
      combined,
    )
  ) {
    kind = 'context_overflow';
  } else if (status === 429 || /rate[_\s-]*limit|resource_exhausted|quota/i.test(combined)) {
    kind = 'rate_limit';
  } else if (
    status === 401 ||
    status === 403 ||
    /api[_\s-]*key|unauthenticated|permission_denied|unauthorized/i.test(combined)
  ) {
    kind = 'auth_error';
  } else if (status >= 500) {
    kind = 'server_error';
  } else {
    kind = 'invalid_argument';
  }

  const safeMsg = redactSecrets(parsedMessage || snippet || `Gemini request failed (HTTP ${status}).`)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_CAPTURED_ERROR_MESSAGE_CHARS);

  return {
    kind,
    status,
    ...(parsedCode ? { code: parsedCode } : {}),
    message: safeMsg || `Gemini request failed (HTTP ${status}).`,
    ...(model ? { model } : {}),
  };
}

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

function getRequestBodyByteLength(body: RequestInit['body']): number | null {
  if (typeof body === 'string') return Buffer.byteLength(body, 'utf8');
  if (!body) return 0;
  if (body instanceof Uint8Array || ArrayBuffer.isView(body)) return body.byteLength;
  if (body instanceof ArrayBuffer) return body.byteLength;
  return null;
}

function readRequestBodyRaw(body: RequestInit['body']): Buffer | string | null {
  if (typeof body === 'string') return body;
  if (!body) return null;
  if (body instanceof Uint8Array || ArrayBuffer.isView(body)) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  }
  if (body instanceof ArrayBuffer) {
    return Buffer.from(body);
  }
  return null;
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
  /** Optional non-destructive wire-level context pruning policy (enabled by default). */
  contextPruning?: GoogleContextPruningPolicy;
  /** Optional structured error observer invoked whenever `/v1beta/interactions` returns HTTP >= 400. */
  onProviderError?: (error: CapturedGoogleProviderError) => void;
}

/**
 * Wraps `fetch` for `libfx` `provider: "google"` so tool-result screenshots stored in
 * `GoogleToolImageRegistry` are injected right after their matching `function_result`
 * as multimodal `user_input` blocks when omitted by `libfx@0.0.21` (whose WASM runtime
 * supplies `init.body` as a `Uint8Array`).
 */
interface CachedFunctionResultEntry {
  index: number;
  callId: string;
  hasOwnImage: boolean;
}

interface CachedInjectedBlock {
  imgsRef: readonly StoredGoogleToolImage[];
  block: Record<string, unknown>;
}

const MAX_INJECTED_BLOCK_CACHE = 64;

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
  const pruningEnabled = options.contextPruning?.enabled !== false;
  const effectiveContextPruning: GoogleContextPruningPolicy =
    options.contextPruning?.maxRetainedScreenshots !== undefined &&
    options.contextPruning?.pruningMode !== undefined
      ? options.contextPruning
      : {
          ...options.contextPruning,
          // Align context pruning mode and Pass 1b's recent-turn screenshot cap with
          // the configured screenshotRetention policy (default `'epoch'`, 5 screenshots)
          // unless explicitly overridden, so Pass 1b and turn boundaries never prematurely
          // mutate prefixes inside an active epoch and break Gemini implicit caching.
          pruningMode: options.contextPruning?.pruningMode ?? retentionPolicy.retentionMode,
          maxRetainedScreenshots:
            options.contextPruning?.maxRetainedScreenshots ??
            retentionPolicy.maxInlineToolScreenshots,
        };

  // Bounded per-wrapper incremental cache (one wrapper per native Gemini session).
  const pruningState = createGoogleContextPruningState();
  let rawInputSnapshot: RawInputPrefixSnapshot | null = null;
  let functionResultEntries: CachedFunctionResultEntry[] = [];
  let serializedOutputCache: SerializedOutputPrefixCache | null = null;
  const injectedBlockCache = new Map<string, CachedInjectedBlock>();

  const clearIncrementalBodyCache = () => {
    rawInputSnapshot = null;
    functionResultEntries = [];
    serializedOutputCache = null;
  };

  const getOrCreateInjectedBlock = (
    callId: string,
    toolName: string,
    imgs: readonly StoredGoogleToolImage[],
  ): Record<string, unknown> => {
    const key = `${callId}\0${toolName}`;
    const existing = injectedBlockCache.get(key);
    if (existing && existing.imgsRef === imgs) {
      return existing.block;
    }
    const block: Record<string, unknown> = {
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
    };
    injectedBlockCache.delete(key);
    injectedBlockCache.set(key, { imgsRef: imgs, block });
    while (injectedBlockCache.size > MAX_INJECTED_BLOCK_CACHE) {
      const oldest = injectedBlockCache.keys().next().value;
      if (oldest === undefined) break;
      injectedBlockCache.delete(oldest);
    }
    return block;
  };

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
    const bodyByteLen = getRequestBodyByteLength(init?.body);
    const rawBody =
      options.registry.size > 0 ||
      mayRewriteModel ||
      (pruningEnabled && (bodyByteLen === null || bodyByteLen >= 512))
        ? readRequestBodyRaw(init?.body)
        : null;

    const pruningMayTrigger =
      pruningEnabled &&
      (bodyByteLen === null || bodyByteLen >= 512) &&
      (rawBody === null || canContextPruningTrigger(rawBody, effectiveContextPruning));

    let effectiveInit: RequestInit = init;
    let wireModel: string | undefined = requestedModel || undefined;
    let handledOnFastPath = false;

    // Fast-path gate: when no tool images are registered and context pruning cannot trigger,
    // skip full-body JSON.parse / JSON.stringify completely.
    if (options.registry.size === 0 && !pruningMayTrigger) {
      if (!mayRewriteModel) {
        handledOnFastPath = true;
      } else if (rawBody !== null && requestedModel) {
        const splice = spliceTopLevelModelField(
          rawBody,
          LIBFX_GOOGLE_VISION_PROXY_MODEL,
          requestedModel,
        );
        if (splice.status === 'spliced') {
          wireModel = splice.model;
          effectiveInit = {
            ...init,
            headers: stripContentLengthHeader(init?.headers),
            body: splice.body,
          };
          clearIncrementalBodyCache();
          handledOnFastPath = true;
        } else if (splice.status === 'unchanged') {
          if (splice.model) {
            wireModel = splice.model;
          }
          handledOnFastPath = true;
        }
      }
    }

    if (!handledOnFastPath && rawBody !== null) {
      let parsed: Record<string, unknown> | null = null;
      let matchedRawPrefixCount = 0;

      const incremental = tryParseIncrementalBody(rawBody, rawInputSnapshot);
      if (incremental) {
        parsed = incremental.parsed;
        matchedRawPrefixCount = incremental.matchedPrefixCount;
        rawInputSnapshot = incremental.nextSnapshot;
      } else {
        clearIncrementalBodyCache();
        const bodyText = typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8');
        try {
          parsed = JSON.parse(bodyText) as Record<string, unknown>;
        } catch {
          parsed = null;
        }
        if (parsed && typeof parsed === 'object' && Array.isArray(parsed.input)) {
          rawInputSnapshot = captureRawInputSnapshot(rawBody, parsed.input);
        }
      }

      if (parsed && typeof parsed === 'object') {
        const shouldRewriteModel = Boolean(
          mayRewriteModel && parsed.model === LIBFX_GOOGLE_VISION_PROXY_MODEL,
        );
        if (shouldRewriteModel && requestedModel) {
          wireModel = requestedModel;
        } else if (typeof parsed.model === 'string' && parsed.model.trim()) {
          wireModel = parsed.model.trim();
        }

        const rawItems = parsed.input;
        const eligibleGroups: ToolScreenshotGroup[] = [];
        if (Array.isArray(rawItems)) {
          const scanStart = matchedRawPrefixCount > 0 ? matchedRawPrefixCount : 0;
          if (scanStart === 0) {
            functionResultEntries = [];
          }
          for (let i = scanStart; i < rawItems.length; i += 1) {
            const item = rawItems[i];
            if (!item || typeof item !== 'object') continue;
            const rec = item as Record<string, unknown>;
            if (rec.type !== 'function_result' || typeof rec.call_id !== 'string') continue;
            functionResultEntries.push({
              index: i,
              callId: rec.call_id,
              hasOwnImage: itemAlreadyCarriesImage(item),
            });
          }

          if (options.registry.size > 0) {
            for (let k = 0; k < functionResultEntries.length; k += 1) {
              const entry = functionResultEntries[k]!;
              const imgs = options.registry.get(entry.callId);
              if (!imgs || imgs.length === 0) continue;
              if (entry.hasOwnImage || itemAlreadyCarriesImage(rawItems[entry.index + 1])) {
                continue;
              }
              let base64Bytes = 0;
              for (const im of imgs) {
                base64Bytes += im.data.length;
              }
              eligibleGroups.push({ id: entry.index, base64Bytes });
            }
          }
        }

        let nextInput: unknown = rawItems;
        let inputModified = false;

        if (Array.isArray(rawItems) && eligibleGroups.length > 0) {
          const activeIndexSet = selectRetainedToolScreenshotGroups(
            eligibleGroups,
            retentionPolicy,
          );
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

            builtInput.push(getOrCreateInjectedBlock(callId, toolName, imgs));
          }
          nextInput = builtInput;
          inputModified = true;
        }

        if (pruningEnabled && Array.isArray(nextInput)) {
          const pruned = pruneGoogleInteractionsInput(
            nextInput,
            effectiveContextPruning,
            pruningState,
          );
          if (pruned.modified) {
            nextInput = pruned.items;
            inputModified = true;
          }
        }

        if (shouldRewriteModel || inputModified) {
          const serialized = serializePatchedBodyIncremental(
            parsed,
            shouldRewriteModel,
            requestedModel,
            nextInput,
            serializedOutputCache,
          );
          serializedOutputCache = serialized.nextCache;
          effectiveInit = {
            ...init,
            headers: stripContentLengthHeader(init?.headers),
            body: serialized.body,
          };
        } else {
          serializedOutputCache = null;
        }
      }
    }

    const response = await upstream(input, effectiveInit);
    if (!response.ok && options.onProviderError) {
      if (!wireModel) {
        const rawReq = readRequestBodyText(init?.body);
        const match = rawReq?.match(/"model"\s*:\s*"([^"]{1,120})"/);
        if (match?.[1]) wireModel = match[1];
      }
      try {
        const errText = await response.clone().text();
        options.onProviderError(
          classifyGoogleInteractionsError(response.status, errText, wireModel),
        );
      } catch {
        options.onProviderError(
          classifyGoogleInteractionsError(response.status, '', wireModel),
        );
      }
    }
    return response;
  };
}
