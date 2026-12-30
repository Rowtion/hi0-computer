import { scrubSecretText } from './live-transcript-sanitizer.js';

export const MIN_WEBRTC_SCTP_MAX_BYTES = 1_024;
const TRUNCATED_TEXT_SUFFIX = '... [truncated]';

function safeUtf16Prefix(text: string, maxUnits: number): string {
  if (maxUnits <= 0) return '';
  if (maxUnits >= text.length) return text;
  let end = maxUnits;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, Math.max(0, end));
}

function measureJsonUtf8Bytes(payload: Record<string, unknown>): number {
  return Buffer.byteLength(JSON.stringify(payload), 'utf8');
}

function compactOversizedFunctionResult(
  payload: Record<string, unknown>,
  maxBytes: number,
  onParseFallback?: (err: unknown) => void,
): Record<string, unknown> | null {
  const originalResult =
    typeof payload.result === 'string'
      ? payload.result
      : JSON.stringify(payload.result ?? {});
  const originalBytes = Buffer.byteLength(originalResult, 'utf8');

  let parsedOk: boolean | undefined;
  let parsedError: string | undefined;
  try {
    const parsed = JSON.parse(originalResult) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      if (typeof rec.ok === 'boolean') parsedOk = rec.ok;
      if (typeof rec.error === 'string' && rec.error.trim()) {
        parsedError = safeUtf16Prefix(rec.error.trim(), 240);
      }
    }
  } catch (err) {
    onParseFallback?.(err);
  }

  const buildCandidate = (summaryText: string, includeMeta: boolean): Record<string, unknown> => {
    const compactBody: Record<string, unknown> = includeMeta
      ? {
          ...(parsedOk !== undefined ? { ok: parsedOk } : {}),
          ...(parsedError !== undefined ? { error: parsedError } : {}),
          truncated: true,
          originalBytes,
          summary: summaryText,
        }
      : { truncated: true, originalBytes, ...(summaryText ? { summary: summaryText } : {}) };
    return { ...payload, result: JSON.stringify(compactBody) };
  };

  let includeMeta = true;
  if (measureJsonUtf8Bytes(buildCandidate('', true)) > maxBytes) {
    includeMeta = false;
    if (measureJsonUtf8Bytes(buildCandidate('', false)) > maxBytes) {
      const bareMinimal: Record<string, unknown> = {
        ...payload,
        result: JSON.stringify({ truncated: true }),
      };
      return measureJsonUtf8Bytes(bareMinimal) <= maxBytes ? bareMinimal : null;
    }
  }

  let lo = 0;
  let hi = originalResult.length;
  let best = buildCandidate('', includeMeta);
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const candidate = buildCandidate(safeUtf16Prefix(originalResult, mid), includeMeta);
    if (measureJsonUtf8Bytes(candidate) <= maxBytes) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

function truncateOversizedMidSessionInput(
  payload: Record<string, unknown>,
  maxBytes: number,
): Record<string, unknown> | null {
  const rawContent = Array.isArray(payload.content) ? payload.content : [];
  const textParts: string[] = [];
  for (const item of rawContent) {
    if (
      item &&
      typeof item === 'object' &&
      !Array.isArray(item) &&
      (item as Record<string, unknown>).type === 'text' &&
      typeof (item as Record<string, unknown>).text === 'string'
    ) {
      textParts.push((item as Record<string, unknown>).text as string);
    }
  }
  const combined = textParts.join('\n');
  const buildCandidate = (prefixUnits: number, suffix: string): Record<string, unknown> => ({
    ...payload,
    content: [{ type: 'text', text: `${safeUtf16Prefix(combined, prefixUnits)}${suffix}` }],
  });

  if (measureJsonUtf8Bytes(buildCandidate(0, TRUNCATED_TEXT_SUFFIX)) > maxBytes) {
    const minimal = buildCandidate(0, '');
    return measureJsonUtf8Bytes(minimal) <= maxBytes ? minimal : null;
  }

  let lo = 0;
  let hi = combined.length;
  let best = buildCandidate(0, TRUNCATED_TEXT_SUFFIX);
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const candidate = buildCandidate(mid, TRUNCATED_TEXT_SUFFIX);
    if (measureJsonUtf8Bytes(candidate) <= maxBytes) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

export function budgetWebRtcPayload(
  payload: Record<string, unknown>,
  maxBytes: number,
  onParseFallback?: (err: unknown) => void,
): { payload: Record<string, unknown>; byteLength: number } | null {
  const safeMax = Math.max(MIN_WEBRTC_SCTP_MAX_BYTES, Math.floor(maxBytes));
  const initialBytes = measureJsonUtf8Bytes(payload);
  if (initialBytes <= safeMax) {
    return { payload, byteLength: initialBytes };
  }
  const eventType = typeof payload.event_type === 'string' ? payload.event_type : '';
  if (eventType === 'input.video.append') return null;
  if (eventType === 'function_result') {
    const compacted = compactOversizedFunctionResult(payload, safeMax, onParseFallback);
    if (!compacted) return null;
    return { payload: compacted, byteLength: measureJsonUtf8Bytes(compacted) };
  }
  if (eventType === 'input') {
    const truncated = truncateOversizedMidSessionInput(payload, safeMax);
    if (!truncated) return null;
    return { payload: truncated, byteLength: measureJsonUtf8Bytes(truncated) };
  }
  return null;
}

export function safeParseJsonObject(
  raw: string,
  onParseError?: (err: unknown) => void,
): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch (err) {
    onParseError?.(err);
  }
  return {};
}

const INVALID_API_KEY_ERROR_RE =
  /(?<![a-z])(?:invalid[\s_-]*(?:(?:google|gemini)[\s_-]+)*(?:api[\s_-]*)?key|(?:expired|revoked|disabled|missing|unconfigured|unavailable)[\s_-]+(?:(?:google|gemini)[\s_-]+)*api[\s_-]*key|api[\s_-]*key(?:[\s_-]+(?:is|was|has(?:[\s_-]+been)?))?[\s_-]+(?:invalid|not[\s_-]+valid|not[\s_-]+found|expired|revoked|disabled|missing|required|not[\s_-]+configured|unavailable))(?![a-z])/i;
const UNAUTHORIZED_ERROR_RE =
  /\b(?:401|unauthenticated|unauthorized)\b|invalid[\s_-]*credentials?|auth(?:entication|orization)?\s+fail/i;
const FORBIDDEN_ERROR_RE = /\b(?:403|forbidden|permission[_\s-]?denied)\b/i;
const EMBEDDED_NON_RETRYABLE_CLOSE_CODE_RE =
  /(?:WebSocket closed during setup\s*\(|upstream_closed:|\bcode\s+)(1008|4001|4003|4401|4403)\b/i;

interface NonRetryableLiveErrorClassification {
  code: 'invalid_api_key' | 'unauthorized' | 'forbidden';
  wsCloseCode: 4401 | 4403;
}

export function classifyNonRetryableLiveError(params: {
  code?: number;
  message?: string;
}): NonRetryableLiveErrorClassification | null {
  const message = typeof params.message === 'string' ? params.message : '';
  const numericCode =
    typeof params.code === 'number' && Number.isFinite(params.code) ? params.code : undefined;
  const embeddedMatch = EMBEDDED_NON_RETRYABLE_CLOSE_CODE_RE.exec(message);
  const embeddedCode = embeddedMatch ? Number(embeddedMatch[1]) : undefined;

  if (INVALID_API_KEY_ERROR_RE.test(message)) {
    return { code: 'invalid_api_key', wsCloseCode: 4401 };
  }
  if (
    UNAUTHORIZED_ERROR_RE.test(message) ||
    numericCode === 4001 ||
    numericCode === 4401 ||
    embeddedCode === 4001 ||
    embeddedCode === 4401
  ) {
    return { code: 'unauthorized', wsCloseCode: 4401 };
  }
  if (
    FORBIDDEN_ERROR_RE.test(message) ||
    numericCode === 1008 ||
    numericCode === 4003 ||
    numericCode === 4403 ||
    embeddedCode === 1008 ||
    embeddedCode === 4003 ||
    embeddedCode === 4403
  ) {
    return { code: 'forbidden', wsCloseCode: 4403 };
  }
  return null;
}

export function isNonRetryableErrorMessage(message: string): boolean {
  return classifyNonRetryableLiveError({ message }) !== null;
}

export function isNonRetryableCloseCode(code: number, reason: string): boolean {
  return classifyNonRetryableLiveError({ code, message: reason }) !== null;
}

export type LiveTransportDiagnosticCategory =
  | 'frame_parse_error'
  | 'ws_message_decode_error'
  | 'tool_args_parse_error'
  | 'function_result_compact_parse_error'
  | 'webrtc_response_parse_error'
  | 'webrtc_send_error'
  | 'webrtc_switch_error'
  | 'ws_send_error'
  | 'stage_extras_error'
  | 'connect_metadata_error'
  | 'subscriber_error'
  | 'silent_refresh_error'
  | 'teardown_error';

export interface LiveTransportDiagnosticEvent {
  readonly category: LiveTransportDiagnosticCategory;
  readonly context: string;
  readonly message: string;
  readonly severity: 'warn' | 'error';
  readonly count: number;
  readonly totalErrorCount: number;
  readonly sessionId?: string;
  readonly timestamp: number;
}

export interface LiveTransportDiagnosticStats {
  readonly totalErrors: number;
  readonly byCategory: Readonly<Partial<Record<LiveTransportDiagnosticCategory, number>>>;
  readonly lastError: LiveTransportDiagnosticEvent | null;
}

interface RecordDiagnosticOptions {
  readonly context: string;
  readonly severity?: 'warn' | 'error';
  readonly apiKey?: string;
  readonly sessionId?: string;
  readonly onError?: (event: LiveTransportDiagnosticEvent) => void;
  readonly emitAudioError?: (sanitizedMessage: string) => void;
}

/**
 * Structured diagnostic counter and error-surfacing tracker for `GeminiLiveTransport`.
 * Ensures frame-parse, WebRTC switch, send, and teardown failures are always counted,
 * scrubbed of secrets, logged, and surfaced instead of silently swallowed.
 */
export class LiveTransportDiagnosticsTracker {
  private totalErrors = 0;
  private readonly counts = new Map<LiveTransportDiagnosticCategory, number>();
  private lastError: LiveTransportDiagnosticEvent | null = null;

  record(
    category: LiveTransportDiagnosticCategory,
    err: unknown,
    options: RecordDiagnosticOptions,
  ): LiveTransportDiagnosticEvent {
    const rawMsg =
      err instanceof Error
        ? err.message
        : typeof err === 'string'
          ? err
          : err !== undefined && err !== null
            ? String(err)
            : 'Unknown transport error';
    const message = scrubSecretText(rawMsg || 'Unknown transport error', options.apiKey);
    const nextCatCount = (this.counts.get(category) ?? 0) + 1;
    this.counts.set(category, nextCatCount);
    this.totalErrors += 1;

    const event: LiveTransportDiagnosticEvent = {
      category,
      context: options.context,
      message,
      severity: options.severity ?? 'error',
      count: nextCatCount,
      totalErrorCount: this.totalErrors,
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      timestamp: Date.now(),
    };
    this.lastError = event;

    const logLine = `[gemini-live-transport] ${category} (${options.context}) #${nextCatCount}: ${message}`;
    if (event.severity === 'error') {
      console.warn(logLine);
    }

    if (options.onError) {
      try {
        options.onError(event);
      } catch (cbErr) {
        const safeCbMsg = scrubSecretText(
          cbErr instanceof Error ? cbErr.message : String(cbErr),
          options.apiKey,
        );
        console.warn(`[gemini-live-transport] onError callback failed: ${safeCbMsg}`);
      }
    }

    if (options.emitAudioError) {
      options.emitAudioError(`${options.context}: ${message}`);
    }

    return event;
  }

  getStats(): LiveTransportDiagnosticStats {
    const byCategory: Partial<Record<LiveTransportDiagnosticCategory, number>> = {};
    for (const [k, v] of this.counts.entries()) {
      byCategory[k] = v;
    }
    return {
      totalErrors: this.totalErrors,
      byCategory,
      lastError: this.lastError,
    };
  }
}

/**
 * Runs a best-effort cleanup step (such as socket detach/close during teardown) while recording
 * and counting any failure in the transport diagnostics tracker instead of swallowing silently.
 */
export function runBestEffortTeardown(
  tracker: LiveTransportDiagnosticsTracker,
  context: string,
  fn: () => void,
  opts: {
    apiKey?: string;
    sessionId?: string;
    onError?: (event: LiveTransportDiagnosticEvent) => void;
  },
): void {
  try {
    fn();
  } catch (err) {
    tracker.record('teardown_error', err, {
      context,
      severity: 'warn',
      apiKey: opts.apiKey,
      sessionId: opts.sessionId,
      onError: opts.onError,
    });
  }
}
