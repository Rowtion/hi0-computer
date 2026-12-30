import type { GoogleContextPruningPolicy } from './google-context-pruner.js';

const hasOwn = Object.prototype.hasOwnProperty;

const DEFAULT_KEEP_RECENT_TURNS = 3;
const DEFAULT_MAX_RETAINED_SCREENSHOTS = 3;
const MAX_CACHED_RAW_PREFIX_BYTES = 16 * 1024 * 1024;
const MAX_CACHED_RAW_ITEMS = 4_096;
const MAX_CACHED_SERIALIZED_PREFIX_CHARS = 16 * 1024 * 1024;

const USER_INPUT_MARKER_BUF = Buffer.from('"user_input"', 'utf8');
const IMAGE_TYPE_MARKER_BUF = Buffer.from('"image"', 'utf8');
const IMAGES_KEY_MARKER_BUF = Buffer.from('"images"', 'utf8');

function isJsonWs(b: number): boolean {
  return b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d;
}

function countOccurrences(
  rawBody: Buffer | string,
  needleStr: string,
  needleBuf: Buffer,
  limit: number,
): number {
  if (limit <= 0) return 0;
  let count = 0;
  let pos = 0;
  const step = needleStr.length;
  const isStr = typeof rawBody === 'string';
  while (count < limit) {
    const idx = isStr ? rawBody.indexOf(needleStr, pos) : rawBody.indexOf(needleBuf, pos);
    if (idx === -1) break;
    count += 1;
    pos = idx + step;
  }
  return count;
}

/**
 * Conservative upper-bound check on raw request bytes/text to prove when
 * `pruneGoogleInteractionsInput` cannot possibly modify `input`.
 */
export function canContextPruningTrigger(
  rawBody: Buffer | string,
  policy: GoogleContextPruningPolicy | undefined,
): boolean {
  if (policy?.enabled === false) return false;
  const pruningMode = policy?.pruningMode === 'sliding' ? 'sliding' : 'epoch';
  const keepRecentTurns =
    typeof policy?.keepRecentTurns === 'number' && Number.isFinite(policy.keepRecentTurns)
      ? Math.max(1, Math.floor(policy.keepRecentTurns))
      : DEFAULT_KEEP_RECENT_TURNS;
  const turnEpochSize =
    typeof policy?.turnEpochSize === 'number' && Number.isFinite(policy.turnEpochSize)
      ? Math.max(1, Math.floor(policy.turnEpochSize))
      : keepRecentTurns;
  const maxRetainedScreenshots =
    policy?.maxRetainedScreenshots !== undefined
      ? Math.max(0, Math.floor(policy.maxRetainedScreenshots))
      : DEFAULT_MAX_RETAINED_SCREENSHOTS;

  const minTurnsToPrune =
    pruningMode === 'epoch' ? keepRecentTurns + turnEpochSize : keepRecentTurns + 1;

  if (countOccurrences(rawBody, '"user_input"', USER_INPUT_MARKER_BUF, minTurnsToPrune) >= minTurnsToPrune) {
    return true;
  }
  if (maxRetainedScreenshots > 0) {
    const limit = maxRetainedScreenshots + 1;
    const imgCount = countOccurrences(rawBody, '"image"', IMAGE_TYPE_MARKER_BUF, limit);
    if (imgCount >= limit) return true;
    const imgsCount = countOccurrences(rawBody, '"images"', IMAGES_KEY_MARKER_BUF, limit - imgCount);
    if (imgCount + imgsCount >= limit) return true;
  }
  return false;
}

/** Encodes a string as a JSON string literal without calling `JSON.stringify`. */
function encodeJsonStringLiteral(value: string): string {
  let out = '"';
  let last = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0x22 || code === 0x5c || code < 0x20) {
      if (i > last) out += value.slice(last, i);
      out +=
        code === 0x22 ? '\\"'
        : code === 0x5c ? '\\\\'
        : code === 0x08 ? '\\b'
        : code === 0x0c ? '\\f'
        : code === 0x0a ? '\\n'
        : code === 0x0d ? '\\r'
        : code === 0x09 ? '\\t'
        : `\\u${code.toString(16).padStart(4, '0')}`;
      last = i + 1;
    }
  }
  if (last < value.length) out += value.slice(last);
  return `${out}"`;
}

function decodeJsonStringInner(raw: string): string | null {
  if (raw.indexOf('\\') === -1) {
    for (let i = 0; i < raw.length; i += 1) {
      if (raw.charCodeAt(i) < 0x20) return null;
    }
    return raw;
  }
  let out = '';
  let i = 0;
  while (i < raw.length) {
    const ch = raw.charCodeAt(i);
    if (ch < 0x20) return null;
    if (ch !== 0x5c) {
      out += raw[i]!;
      i += 1;
      continue;
    }
    if (i + 1 >= raw.length) return null;
    const esc = raw.charCodeAt(i + 1);
    if (esc === 0x75) {
      if (i + 6 > raw.length) return null;
      const hex = raw.slice(i + 2, i + 6);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
      out += String.fromCharCode(parseInt(hex, 16));
      i += 6;
      continue;
    }
    const mapped =
      esc === 0x22 ? '"'
      : esc === 0x5c ? '\\'
      : esc === 0x2f ? '/'
      : esc === 0x62 ? '\b'
      : esc === 0x66 ? '\f'
      : esc === 0x6e ? '\n'
      : esc === 0x72 ? '\r'
      : esc === 0x74 ? '\t'
      : null;
    if (mapped === null) return null;
    out += mapped;
    i += 2;
  }
  return out;
}

function findStringEnd(rawBody: Buffer | string, quoteStart: number): number {
  const isStr = typeof rawBody === 'string';
  const len = rawBody.length;
  let pos = quoteStart + 1;
  while (pos < len) {
    const q = isStr ? rawBody.indexOf('"', pos) : rawBody.indexOf(0x22, pos);
    if (q === -1) return -1;
    let bs = 0;
    let k = q - 1;
    while (k > quoteStart && (isStr ? rawBody.charCodeAt(k) : rawBody[k]) === 0x5c) {
      bs += 1;
      k -= 1;
    }
    if ((bs & 1) === 0) return q;
    pos = q + 1;
  }
  return -1;
}

function skipJsonValue(rawBody: Buffer | string, start: number): number {
  const isStr = typeof rawBody === 'string';
  const len = rawBody.length;
  if (start >= len) return -1;
  const first = isStr ? rawBody.charCodeAt(start) : rawBody[start]!;

  if (first === 0x22) {
    const end = findStringEnd(rawBody, start);
    return end === -1 ? -1 : end + 1;
  }
  if (first === 0x7b || first === 0x5b) {
    let depth = 1;
    let pos = start + 1;
    while (pos < len && depth > 0) {
      const b = isStr ? rawBody.charCodeAt(pos) : rawBody[pos]!;
      if (b === 0x22) {
        const end = findStringEnd(rawBody, pos);
        if (end === -1) return -1;
        pos = end + 1;
        continue;
      }
      if (b === 0x7b || b === 0x5b) depth += 1;
      else if (b === 0x7d || b === 0x5d) depth -= 1;
      pos += 1;
    }
    return depth === 0 ? pos : -1;
  }
  let pos = start;
  while (pos < len) {
    const b = isStr ? rawBody.charCodeAt(pos) : rawBody[pos]!;
    if (b === 0x2c || b === 0x7d || b === 0x5d || isJsonWs(b)) break;
    pos += 1;
  }
  return pos > start ? pos : -1;
}

interface TopLevelJsonScanResult {
  ok: true;
  modelValueStart: number;
  modelValueEnd: number;
  modelValue: string | null;
  hasModel: boolean;
  inputArrayStart: number;
  inputArrayEnd: number;
  hasInputArray: boolean;
}

function scanTopLevelJsonObject(
  rawBody: Buffer | string,
): TopLevelJsonScanResult | { ok: false } {
  const isStr = typeof rawBody === 'string';
  const len = rawBody.length;
  let pos = 0;
  const byteAt = (i: number) => (isStr ? rawBody.charCodeAt(i) : rawBody[i]!);
  const skipWs = () => {
    while (pos < len && isJsonWs(byteAt(pos))) pos += 1;
  };

  skipWs();
  if (pos >= len || byteAt(pos) !== 0x7b) return { ok: false };
  pos += 1;
  skipWs();

  let hasModel = false;
  let modelValueStart = -1;
  let modelValueEnd = -1;
  let modelValue: string | null = null;
  let hasInput = false;
  let hasInputArray = false;
  let inputArrayStart = -1;
  let inputArrayEnd = -1;

  if (pos < len && byteAt(pos) === 0x7d) {
    pos += 1;
    skipWs();
    if (pos !== len) return { ok: false };
    return { ok: true, hasModel, modelValueStart, modelValueEnd, modelValue, hasInputArray, inputArrayStart, inputArrayEnd };
  }

  while (pos < len) {
    skipWs();
    if (pos >= len || byteAt(pos) !== 0x22) return { ok: false };
    const keyQuoteEnd = findStringEnd(rawBody, pos);
    if (keyQuoteEnd === -1) return { ok: false };

    const rawKeyInner = isStr
      ? rawBody.slice(pos + 1, keyQuoteEnd)
      : rawBody.toString('utf8', pos + 1, keyQuoteEnd);
    const decodedKey = decodeJsonStringInner(rawKeyInner);
    if (decodedKey === null) return { ok: false };

    pos = keyQuoteEnd + 1;
    skipWs();
    if (pos >= len || byteAt(pos) !== 0x3a) return { ok: false };
    pos += 1;
    skipWs();
    if (pos >= len) return { ok: false };

    const valStart = pos;
    const valEnd = skipJsonValue(rawBody, valStart);
    if (valEnd === -1) return { ok: false };

    if (decodedKey === 'model') {
      if (hasModel || byteAt(valStart) !== 0x22) return { ok: false };
      const rawValInner = isStr
        ? rawBody.slice(valStart + 1, valEnd - 1)
        : rawBody.toString('utf8', valStart + 1, valEnd - 1);
      const decodedVal = decodeJsonStringInner(rawValInner);
      if (decodedVal === null) return { ok: false };
      hasModel = true;
      modelValueStart = valStart;
      modelValueEnd = valEnd;
      modelValue = decodedVal;
    } else if (decodedKey === 'input') {
      if (hasInput) return { ok: false };
      hasInput = true;
      if (byteAt(valStart) === 0x5b) {
        hasInputArray = true;
        inputArrayStart = valStart;
        inputArrayEnd = valEnd;
      }
    }

    pos = valEnd;
    skipWs();
    if (pos >= len) return { ok: false };
    const sep = byteAt(pos);
    if (sep === 0x2c) {
      pos += 1;
      continue;
    }
    if (sep === 0x7d) {
      pos += 1;
      skipWs();
      if (pos !== len) return { ok: false };
      return { ok: true, hasModel, modelValueStart, modelValueEnd, modelValue, hasInputArray, inputArrayStart, inputArrayEnd };
    }
    return { ok: false };
  }
  return { ok: false };
}

export type SpliceModelResult =
  | { status: 'spliced'; body: string; model: string }
  | { status: 'unchanged'; model: string | undefined }
  | { status: 'fallback' };

/**
 * Byte-/string-level top-level `model` field splicer.
 * Replaces `proxyModel` with `requestedModel` without calling `JSON.parse` or `JSON.stringify`.
 */
export function spliceTopLevelModelField(
  rawBody: Buffer | string,
  proxyModel: string,
  requestedModel: string,
): SpliceModelResult {
  const scan = scanTopLevelJsonObject(rawBody);
  if (!scan.ok) return { status: 'fallback' };
  if (!scan.hasModel || scan.modelValue === null) {
    return { status: 'unchanged', model: undefined };
  }
  if (scan.modelValue !== proxyModel) {
    return { status: 'unchanged', model: scan.modelValue.trim() || undefined };
  }

  const encodedModel = encodeJsonStringLiteral(requestedModel);
  const patched =
    typeof rawBody === 'string'
      ? rawBody.slice(0, scan.modelValueStart) + encodedModel + rawBody.slice(scan.modelValueEnd)
      : rawBody.toString('utf8', 0, scan.modelValueStart) +
        encodedModel +
        rawBody.toString('utf8', scan.modelValueEnd);
  return { status: 'spliced', body: patched, model: requestedModel };
}

export interface RawInputPrefixSnapshot {
  kind: 'buffer' | 'string';
  prefixBuf: Buffer | null;
  prefixStr: string | null;
  rawItems: unknown[];
}

export interface IncrementalBodyParseResult {
  parsed: Record<string, unknown>;
  rawItems: unknown[];
  matchedPrefixCount: number;
  nextSnapshot: RawInputPrefixSnapshot | null;
}

function extractRawInputSlice(
  rawBody: Buffer | string,
  arrayStart: number,
  arrayEnd: number,
): { itemsStart: number; itemsEnd: number } {
  const isStr = typeof rawBody === 'string';
  const byteAt = (i: number) => (isStr ? rawBody.charCodeAt(i) : rawBody[i]!);
  let itemsStart = arrayStart + 1;
  let itemsEnd = arrayEnd - 1;
  while (itemsStart < itemsEnd && isJsonWs(byteAt(itemsStart))) itemsStart += 1;
  while (itemsEnd > itemsStart && isJsonWs(byteAt(itemsEnd - 1))) itemsEnd -= 1;
  return { itemsStart, itemsEnd };
}

function buildRawInputSnapshot(
  rawBody: Buffer | string,
  arrayStart: number,
  arrayEnd: number,
  rawItems: unknown[],
): RawInputPrefixSnapshot | null {
  if (rawItems.length === 0 || rawItems.length > MAX_CACHED_RAW_ITEMS) return null;
  const { itemsStart, itemsEnd } = extractRawInputSlice(rawBody, arrayStart, arrayEnd);
  const sliceLen = itemsEnd - itemsStart;
  if (sliceLen <= 0 || sliceLen > MAX_CACHED_RAW_PREFIX_BYTES) return null;

  if (typeof rawBody === 'string') {
    return { kind: 'string', prefixBuf: null, prefixStr: rawBody.slice(itemsStart, itemsEnd), rawItems };
  }
  const copy = Buffer.allocUnsafe(sliceLen);
  rawBody.copy(copy, 0, itemsStart, itemsEnd);
  return { kind: 'buffer', prefixBuf: copy, prefixStr: null, rawItems };
}

export function tryParseIncrementalBody(
  rawBody: Buffer | string,
  prevSnapshot: RawInputPrefixSnapshot | null,
): IncrementalBodyParseResult | null {
  if (!prevSnapshot) return null;
  const isStr = typeof rawBody === 'string';
  if ((isStr && prevSnapshot.kind !== 'string') || (!isStr && prevSnapshot.kind !== 'buffer')) {
    return null;
  }

  const scan = scanTopLevelJsonObject(rawBody);
  if (!scan.ok || !scan.hasInputArray) return null;

  const { itemsStart, itemsEnd } = extractRawInputSlice(rawBody, scan.inputArrayStart, scan.inputArrayEnd);
  const byteAt = (i: number) => (isStr ? rawBody.charCodeAt(i) : rawBody[i]!);
  const prefixLen = isStr ? prevSnapshot.prefixStr!.length : prevSnapshot.prefixBuf!.length;
  if (itemsStart + prefixLen > itemsEnd) return null;

  const prefixMatches = isStr
    ? rawBody.startsWith(prevSnapshot.prefixStr!, itemsStart)
    : prevSnapshot.prefixBuf!.compare(rawBody, itemsStart, itemsStart + prefixLen, 0, prefixLen) === 0;
  if (!prefixMatches) return null;

  let afterPrefix = itemsStart + prefixLen;
  while (afterPrefix < itemsEnd && isJsonWs(byteAt(afterPrefix))) afterPrefix += 1;

  let tailItems: unknown[];
  if (afterPrefix === itemsEnd) {
    tailItems = [];
  } else if (byteAt(afterPrefix) === 0x2c) {
    const tailText = isStr
      ? rawBody.slice(afterPrefix + 1, itemsEnd)
      : rawBody.toString('utf8', afterPrefix + 1, itemsEnd);
    try {
      const parsedTail = JSON.parse(`[${tailText}]`) as unknown;
      if (!Array.isArray(parsedTail)) return null;
      tailItems = parsedTail;
    } catch {
      return null;
    }
  } else {
    return null;
  }

  const envelopeText = isStr
    ? `${rawBody.slice(0, scan.inputArrayStart)}[]${rawBody.slice(scan.inputArrayEnd)}`
    : `${rawBody.toString('utf8', 0, scan.inputArrayStart)}[]${rawBody.toString('utf8', scan.inputArrayEnd)}`;
  let parsedEnvelope: Record<string, unknown>;
  try {
    const obj = JSON.parse(envelopeText) as unknown;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    parsedEnvelope = obj as Record<string, unknown>;
  } catch {
    return null;
  }

  const rawItems = tailItems.length === 0 ? prevSnapshot.rawItems.slice() : prevSnapshot.rawItems.concat(tailItems);
  parsedEnvelope.input = rawItems;
  return {
    parsed: parsedEnvelope,
    rawItems,
    matchedPrefixCount: prevSnapshot.rawItems.length,
    nextSnapshot: buildRawInputSnapshot(rawBody, scan.inputArrayStart, scan.inputArrayEnd, rawItems),
  };
}

export function captureRawInputSnapshot(
  rawBody: Buffer | string,
  rawItems: unknown[],
): RawInputPrefixSnapshot | null {
  if (rawItems.length === 0 || rawItems.length > MAX_CACHED_RAW_ITEMS) return null;
  const scan = scanTopLevelJsonObject(rawBody);
  if (!scan.ok || !scan.hasInputArray) return null;
  return buildRawInputSnapshot(rawBody, scan.inputArrayStart, scan.inputArrayEnd, rawItems);
}

export interface SerializedOutputPrefixCache {
  items: unknown[];
  prefixJson: string;
}

export function serializePatchedBodyIncremental(
  parsed: Record<string, unknown>,
  shouldRewriteModel: boolean,
  requestedModel: string | undefined,
  nextInput: unknown,
  prevCache: SerializedOutputPrefixCache | null,
): { body: string; nextCache: SerializedOutputPrefixCache | null } {
  if (!Array.isArray(nextInput)) {
    const body = JSON.stringify({
      ...parsed,
      ...(shouldRewriteModel ? { model: requestedModel } : {}),
    });
    return { body, nextCache: null };
  }

  let serializedInputInner: string;
  if (nextInput.length === 0) {
    serializedInputInner = '';
  } else if (prevCache && prevCache.items.length > 0 && nextInput.length >= prevCache.items.length) {
    let prefixMatch = true;
    for (let i = 0; i < prevCache.items.length; i += 1) {
      if (nextInput[i] !== prevCache.items[i]) {
        prefixMatch = false;
        break;
      }
    }
    if (prefixMatch) {
      if (nextInput.length === prevCache.items.length) {
        serializedInputInner = prevCache.prefixJson;
      } else {
        const tailJson = JSON.stringify(nextInput.slice(prevCache.items.length));
        serializedInputInner = `${prevCache.prefixJson},${tailJson.slice(1, -1)}`;
      }
    } else {
      serializedInputInner = JSON.stringify(nextInput).slice(1, -1);
    }
  } else {
    serializedInputInner = JSON.stringify(nextInput).slice(1, -1);
  }

  const nextCache: SerializedOutputPrefixCache | null =
    nextInput.length > 0 &&
    nextInput.length <= MAX_CACHED_RAW_ITEMS &&
    serializedInputInner.length <= MAX_CACHED_SERIALIZED_PREFIX_CHARS
      ? { items: nextInput.slice(), prefixJson: serializedInputInner }
      : null;

  let out = '{';
  let first = true;
  let wroteModel = false;
  let wroteInput = false;
  for (const key in parsed) {
    if (!hasOwn.call(parsed, key)) continue;
    if (key === 'input') {
      if (!first) out += ',';
      out += `"input":[${serializedInputInner}]`;
      first = false;
      wroteInput = true;
      continue;
    }
    if (key === 'model' && shouldRewriteModel) {
      wroteModel = true;
      if (requestedModel !== undefined) {
        if (!first) out += ',';
        out += `"model":${encodeJsonStringLiteral(requestedModel)}`;
        first = false;
      }
      continue;
    }
    const serializedVal = JSON.stringify(parsed[key]);
    if (serializedVal === undefined) continue;
    if (!first) out += ',';
    out += `${encodeJsonStringLiteral(key)}:${serializedVal}`;
    first = false;
  }
  if (shouldRewriteModel && !wroteModel && requestedModel !== undefined) {
    if (!first) out += ',';
    out += `"model":${encodeJsonStringLiteral(requestedModel)}`;
    first = false;
  }
  if (!wroteInput) {
    if (!first) out += ',';
    out += `"input":[${serializedInputInner}]`;
  }
  return { body: `${out}}`, nextCache };
}
