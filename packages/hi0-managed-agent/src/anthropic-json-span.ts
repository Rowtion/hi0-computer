import { hash } from 'node:crypto';

export interface JsonSpan {
  start: number;
  end: number;
}

export interface ScannedOpenAiChatBody {
  /** Parsed top-level fields other than `messages` and `tools`. */
  topLevelFields: Record<string, unknown>;
  /** Raw substring spans for each element of the top-level `"messages"` array. */
  messageSpans: JsonSpan[];
  /** Raw substring span for the top-level `"tools"` array value, if present and non-null. */
  toolsSpan: JsonSpan | null;
}

const MAX_SCAN_DEPTH = 256;
const UNESCAPED_CONTROL_RE = /[\x00-\x1f]/;

function isHexDigit(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) || // 0-9
    (code >= 0x41 && code <= 0x46) || // A-F
    (code >= 0x61 && code <= 0x66) // a-f
  );
}

function skipWs(text: string, pos: number): number {
  const len = text.length;
  let i = pos;
  while (i < len) {
    const ch = text.charCodeAt(i);
    if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) {
      i += 1;
    } else {
      break;
    }
  }
  return i;
}

function scanString(text: string, pos: number): number {
  const len = text.length;
  if (pos >= len || text.charCodeAt(pos) !== 0x22) return -1;
  let i = pos + 1;
  while (i < len) {
    const quoteIdx = text.indexOf('"', i);
    if (quoteIdx < 0) return -1;
    const segment = text.slice(i, quoteIdx);
    const bsOffset = segment.indexOf('\\');
    if (bsOffset < 0) {
      if (UNESCAPED_CONTROL_RE.test(segment)) return -1;
      return quoteIdx + 1;
    }
    if (bsOffset > 0 && UNESCAPED_CONTROL_RE.test(segment.slice(0, bsOffset))) {
      return -1;
    }
    i = i + bsOffset + 1;
    if (i >= len) return -1;
    const esc = text.charCodeAt(i);
    if (
      esc === 0x22 || // "
      esc === 0x5c || // \
      esc === 0x2f || // /
      esc === 0x62 || // b
      esc === 0x66 || // f
      esc === 0x6e || // n
      esc === 0x72 || // r
      esc === 0x74 // t
    ) {
      i += 1;
    } else if (esc === 0x75) {
      // \uXXXX
      if (
        i + 4 >= len ||
        !isHexDigit(text.charCodeAt(i + 1)) ||
        !isHexDigit(text.charCodeAt(i + 2)) ||
        !isHexDigit(text.charCodeAt(i + 3)) ||
        !isHexDigit(text.charCodeAt(i + 4))
      ) {
        return -1;
      }
      i += 5;
    } else {
      return -1;
    }
  }
  return -1;
}

function scanNumber(text: string, pos: number): number {
  const len = text.length;
  let i = pos;
  if (i < len && text.charCodeAt(i) === 0x2d) {
    i += 1;
  }
  if (i >= len) return -1;
  const firstDigit = text.charCodeAt(i);
  if (firstDigit === 0x30) {
    i += 1;
  } else if (firstDigit >= 0x31 && firstDigit <= 0x39) {
    i += 1;
    while (i < len) {
      const ch = text.charCodeAt(i);
      if (ch >= 0x30 && ch <= 0x39) {
        i += 1;
      } else {
        break;
      }
    }
  } else {
    return -1;
  }
  // Fraction
  if (i < len && text.charCodeAt(i) === 0x2e) {
    i += 1;
    const fracStart = i;
    while (i < len) {
      const ch = text.charCodeAt(i);
      if (ch >= 0x30 && ch <= 0x39) {
        i += 1;
      } else {
        break;
      }
    }
    if (i === fracStart) return -1;
  }
  // Exponent
  if (i < len) {
    const ch = text.charCodeAt(i);
    if (ch === 0x65 || ch === 0x45) {
      i += 1;
      if (i < len) {
        const sign = text.charCodeAt(i);
        if (sign === 0x2b || sign === 0x2d) {
          i += 1;
        }
      }
      const expStart = i;
      while (i < len) {
        const digit = text.charCodeAt(i);
        if (digit >= 0x30 && digit <= 0x39) {
          i += 1;
        } else {
          break;
        }
      }
      if (i === expStart) return -1;
    }
  }
  return i;
}

function scanValue(text: string, pos: number, depth: number): number {
  if (depth > MAX_SCAN_DEPTH || pos >= text.length) return -1;
  const ch = text.charCodeAt(pos);
  if (ch === 0x22) {
    return scanString(text, pos);
  }
  if (ch === 0x7b) {
    // Object
    let i = skipWs(text, pos + 1);
    if (i >= text.length) return -1;
    if (text.charCodeAt(i) === 0x7d) return i + 1;
    for (;;) {
      if (i >= text.length || text.charCodeAt(i) !== 0x22) return -1;
      i = scanString(text, i);
      if (i < 0) return -1;
      i = skipWs(text, i);
      if (i >= text.length || text.charCodeAt(i) !== 0x3a) return -1;
      i = skipWs(text, i + 1);
      i = scanValue(text, i, depth + 1);
      if (i < 0) return -1;
      i = skipWs(text, i);
      if (i >= text.length) return -1;
      const sep = text.charCodeAt(i);
      if (sep === 0x2c) {
        i = skipWs(text, i + 1);
        continue;
      }
      if (sep === 0x7d) return i + 1;
      return -1;
    }
  }
  if (ch === 0x5b) {
    // Array
    let i = skipWs(text, pos + 1);
    if (i >= text.length) return -1;
    if (text.charCodeAt(i) === 0x5d) return i + 1;
    for (;;) {
      i = scanValue(text, i, depth + 1);
      if (i < 0) return -1;
      i = skipWs(text, i);
      if (i >= text.length) return -1;
      const sep = text.charCodeAt(i);
      if (sep === 0x2c) {
        i = skipWs(text, i + 1);
        continue;
      }
      if (sep === 0x5d) return i + 1;
      return -1;
    }
  }
  if (ch === 0x74) {
    return text.startsWith('true', pos) ? pos + 4 : -1;
  }
  if (ch === 0x66) {
    return text.startsWith('false', pos) ? pos + 5 : -1;
  }
  if (ch === 0x6e) {
    return text.startsWith('null', pos) ? pos + 4 : -1;
  }
  if (ch === 0x2d || (ch >= 0x30 && ch <= 0x39)) {
    return scanNumber(text, pos);
  }
  return -1;
}

function decodeJsonKey(text: string, start: number, end: number): string {
  const backslashIdx = text.indexOf('\\', start + 1);
  if (backslashIdx < 0 || backslashIdx >= end - 1) {
    return text.slice(start + 1, end - 1);
  }
  return JSON.parse(text.slice(start, end)) as string;
}

/**
 * Lightweight RFC 8259 top-level JSON span scanner for OpenAI chat completion payloads.
 * Locates raw substring bounds for `"tools"` and each element of `"messages"` without
 * parsing them, while parsing all other small top-level fields.
 * Returns `null` on malformed or unexpected JSON so callers can fall back to full `JSON.parse`.
 */
export function scanOpenAiChatRequestJson(bodyText: string): ScannedOpenAiChatBody | null {
  const len = bodyText.length;
  let pos = skipWs(bodyText, 0);
  if (pos >= len || bodyText.charCodeAt(pos) !== 0x7b) return null;
  pos = skipWs(bodyText, pos + 1);

  const topLevelFields: Record<string, unknown> = {};
  let messageSpans: JsonSpan[] = [];
  let hasMessages = false;
  let toolsSpan: JsonSpan | null = null;
  let hasTools = false;

  if (pos < len && bodyText.charCodeAt(pos) === 0x7d) {
    return skipWs(bodyText, pos + 1) === len
      ? { topLevelFields, messageSpans, toolsSpan }
      : null;
  }

  for (;;) {
    if (pos >= len || bodyText.charCodeAt(pos) !== 0x22) return null;
    const keyStart = pos;
    const keyEnd = scanString(bodyText, keyStart);
    if (keyEnd < 0) return null;
    const key = decodeJsonKey(bodyText, keyStart, keyEnd);
    if (key === '__proto__') return null;

    pos = skipWs(bodyText, keyEnd);
    if (pos >= len || bodyText.charCodeAt(pos) !== 0x3a) return null;
    pos = skipWs(bodyText, pos + 1);
    if (pos >= len) return null;

    if (key === 'messages') {
      if (hasMessages) return null;
      hasMessages = true;
      if (bodyText.charCodeAt(pos) !== 0x5b) return null;
      pos = skipWs(bodyText, pos + 1);
      if (pos >= len) return null;
      if (bodyText.charCodeAt(pos) === 0x5d) {
        messageSpans = [];
        pos += 1;
      } else {
        const spans: JsonSpan[] = [];
        for (;;) {
          const elemStart = pos;
          const elemEnd = scanValue(bodyText, elemStart, 1);
          if (elemEnd < 0) return null;
          spans.push({ start: elemStart, end: elemEnd });
          pos = skipWs(bodyText, elemEnd);
          if (pos >= len) return null;
          const sep = bodyText.charCodeAt(pos);
          if (sep === 0x2c) {
            pos = skipWs(bodyText, pos + 1);
            continue;
          }
          if (sep === 0x5d) {
            pos += 1;
            break;
          }
          return null;
        }
        messageSpans = spans;
      }
    } else if (key === 'tools') {
      if (hasTools) return null;
      hasTools = true;
      const valStart = pos;
      const valEnd = scanValue(bodyText, valStart, 1);
      if (valEnd < 0) return null;
      const firstCh = bodyText.charCodeAt(valStart);
      if (firstCh === 0x5b) {
        toolsSpan = { start: valStart, end: valEnd };
      } else if (valEnd - valStart === 4 && bodyText.startsWith('null', valStart)) {
        toolsSpan = null;
      } else {
        return null;
      }
      pos = valEnd;
    } else {
      const valStart = pos;
      const valEnd = scanValue(bodyText, valStart, 1);
      if (valEnd < 0) return null;
      topLevelFields[key] = JSON.parse(bodyText.slice(valStart, valEnd));
      pos = valEnd;
    }

    pos = skipWs(bodyText, pos);
    if (pos >= len) return null;
    const sep = bodyText.charCodeAt(pos);
    if (sep === 0x2c) {
      pos = skipWs(bodyText, pos + 1);
      continue;
    }
    if (sep === 0x7d) {
      pos += 1;
      break;
    }
    return null;
  }

  if (skipWs(bodyText, pos) !== len) return null;
  return { topLevelFields, messageSpans, toolsSpan };
}

/**
 * Computes a compact cache fingerprint from a raw JSON slice's length and native SHA-256 digest.
 */
export function computeJsonSliceFingerprint(rawSlice: string): string {
  return `${rawSlice.length}:${hash('sha256', rawSlice, 'base64')}`;
}

export function readBodyText(body: RequestInit['body']): string {
  if (typeof body === 'string') return body;
  if (!body) return '{}';
  if (body instanceof Uint8Array) return Buffer.from(body).toString('utf8');
  if (body instanceof ArrayBuffer) return Buffer.from(body).toString('utf8');
  if (ArrayBuffer.isView(body)) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString('utf8');
  }
  return String(body);
}

export function estimateValueBytes(value: unknown, depth = 0): number {
  if (value == null || depth > 32) return 8;
  const t = typeof value;
  if (t === 'string') return (value as string).length * 2;
  if (t !== 'object') return 8;
  if (Array.isArray(value)) {
    let total = 32;
    for (let i = 0; i < value.length; i += 1) {
      total += estimateValueBytes(value[i], depth + 1);
    }
    return total;
  }
  let total = 64;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    total += k.length * 2 + estimateValueBytes(v, depth + 1);
  }
  return total;
}

export function parseToolCallInputObject(rawArgs: unknown): Record<string, unknown> {
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    return rawArgs as Record<string, unknown>;
  }
  if (typeof rawArgs !== 'string') return {};
  const trimmed = rawArgs.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { value: parsed };
  } catch {
    return { _raw: rawArgs };
  }
}

interface NormalizedAnthropicTool {
  name: string;
  description?: string;
  input_schema: Record<string, unknown>;
  cache_control?: { type: 'ephemeral' };
}

export function normalizeAnthropicTools(rawTools: readonly unknown[]): NormalizedAnthropicTool[] {
  const normalizedTools: NormalizedAnthropicTool[] = [];
  for (const rawTool of rawTools) {
    if (!rawTool || typeof rawTool !== 'object') continue;
    const toolObj = rawTool as Record<string, unknown>;
    const fn =
      toolObj.type === 'function' && toolObj.function && typeof toolObj.function === 'object'
        ? (toolObj.function as Record<string, unknown>)
        : toolObj;
    const name = typeof fn.name === 'string' ? fn.name.trim() : '';
    if (!name) continue;
    const description =
      typeof fn.description === 'string' && fn.description.trim()
        ? fn.description.trim()
        : undefined;
    const schemaSource = fn.parameters ?? fn.input_schema;
    normalizedTools.push({
      name,
      ...(description ? { description } : {}),
      input_schema: normalizeJsonSchema(schemaSource),
    });
  }
  if (normalizedTools.length > 0) {
    const lastIdx = normalizedTools.length - 1;
    normalizedTools[lastIdx] = {
      ...normalizedTools[lastIdx],
      cache_control: { type: 'ephemeral' },
    };
  }
  return normalizedTools;
}

function normalizeJsonSchema(rawSchema: unknown): Record<string, unknown> {
  if (!rawSchema || typeof rawSchema !== 'object' || Array.isArray(rawSchema)) {
    return { type: 'object', properties: {} };
  }
  const copy = { ...(rawSchema as Record<string, unknown>) };
  if (copy.type !== 'object') {
    copy.type = 'object';
  }
  if (!copy.properties || typeof copy.properties !== 'object') {
    copy.properties = {};
  }
  return copy;
}
