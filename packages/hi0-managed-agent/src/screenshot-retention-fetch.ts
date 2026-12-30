import type { FxFetch } from 'libfx';
import {
  ensureResilientFetch,
  type ResilientFetchOptions,
} from './resilient-fetch.js';
import {
  formatOmittedToolScreenshotsPlaceholder,
  resolveScreenshotRetentionPolicy,
  selectRetainedToolScreenshotGroups,
  type ScreenshotRetentionPolicy,
  type ToolScreenshotGroup,
} from './screenshot-retention.js';

const DATA_URL_BASE64_PREFIX_RE = /^data:([^;,]+);base64,/i;
const HTTP_URL_RE = /^https?:\/\//i;
const LIBFX_SYNTHETIC_TOOL_IMAGE_CAPTIONS: readonly RegExp[] = [
  /^The tool "[^"]+" returned \d+ image\(s\)\.$/,
  /^Tool results returned \d+ image\(s\)\.$/,
  /^Attached image\(s\) from the tool result\.$/,
];

export interface ScreenshotRetentionFetchOptions {
  upstreamFetch?: typeof fetch | FxFetch;
  /** Optional resilient fetch overrides (applied when `upstreamFetch` is omitted or not already resilient). */
  resilientFetch?: ResilientFetchOptions;
  /** Optional shared screenshot retention policy (defaults to epoch mode, 5 groups / 6 MiB base64). */
  screenshotRetention?: ScreenshotRetentionPolicy;
}

export interface PrunedWirePayloadResult {
  payload: Record<string, unknown>;
  modified: boolean;
}

interface ImageMeasurement {
  isImage: boolean;
  base64Bytes: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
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

function readMediaType(rec: Record<string, unknown>): string | null {
  const candidate = rec.mediaType ?? rec.mimeType ?? rec.media_type;
  return typeof candidate === 'string' && candidate.trim().length > 0
    ? candidate.trim().toLowerCase()
    : null;
}

function measureStringImagePayload(raw: string): ImageMeasurement {
  const trimmed = raw.trim();
  if (!trimmed) return { isImage: false, base64Bytes: 0 };
  const dataPrefix = DATA_URL_BASE64_PREFIX_RE.exec(trimmed);
  if (dataPrefix) {
    const mime = dataPrefix[1]?.trim().toLowerCase() ?? '';
    if (mime && !mime.startsWith('image/')) {
      return { isImage: false, base64Bytes: 0 };
    }
    const payloadLen = trimmed.length - dataPrefix[0].length;
    return payloadLen > 0
      ? { isImage: true, base64Bytes: payloadLen }
      : { isImage: false, base64Bytes: 0 };
  }
  if (HTTP_URL_RE.test(trimmed)) {
    return { isImage: true, base64Bytes: 0 };
  }
  return { isImage: true, base64Bytes: trimmed.length };
}

function extractInlineDataString(dataField: unknown): string | null {
  if (typeof dataField === 'string') return dataField;
  if (isPlainRecord(dataField) && typeof dataField.data === 'string') {
    return dataField.data;
  }
  return null;
}

function measureWireImagePart(part: unknown): ImageMeasurement {
  if (!isPlainRecord(part)) return { isImage: false, base64Bytes: 0 };
  const partType = part.type;

  if (partType === 'image_url' || partType === 'input_image') {
    const imageUrlField = part.image_url;
    const url =
      typeof imageUrlField === 'string'
        ? imageUrlField
        : isPlainRecord(imageUrlField) && typeof imageUrlField.url === 'string'
          ? imageUrlField.url
          : '';
    const trimmed = url.trim();
    if (!trimmed) return { isImage: false, base64Bytes: 0 };
    const dataPrefix = DATA_URL_BASE64_PREFIX_RE.exec(trimmed);
    if (dataPrefix) {
      const payloadLen = trimmed.length - dataPrefix[0].length;
      return payloadLen > 0
        ? { isImage: true, base64Bytes: payloadLen }
        : { isImage: false, base64Bytes: 0 };
    }
    if (HTTP_URL_RE.test(trimmed)) {
      return { isImage: true, base64Bytes: 0 };
    }
    return { isImage: false, base64Bytes: 0 };
  }

  if (partType === 'image') {
    const rawData = extractInlineDataString(part.data);
    if (rawData !== null) {
      return measureStringImagePayload(rawData);
    }
    if (isPlainRecord(part.source) && typeof part.source.data === 'string') {
      return measureStringImagePayload(part.source.data);
    }
    if (typeof part.image === 'string') {
      return measureStringImagePayload(part.image);
    }
    return { isImage: false, base64Bytes: 0 };
  }

  if (partType === 'image-data') {
    const mediaType = readMediaType(part);
    if (mediaType && !mediaType.startsWith('image/')) {
      return { isImage: false, base64Bytes: 0 };
    }
    const rawData = extractInlineDataString(part.data);
    return rawData !== null
      ? measureStringImagePayload(rawData)
      : { isImage: false, base64Bytes: 0 };
  }

  if (partType === 'media' || partType === 'file' || partType === 'file-data') {
    const mediaType = readMediaType(part);
    if (!mediaType || !mediaType.startsWith('image/')) {
      return { isImage: false, base64Bytes: 0 };
    }
    const rawData = extractInlineDataString(part.data);
    return rawData !== null
      ? measureStringImagePayload(rawData)
      : { isImage: false, base64Bytes: 0 };
  }

  return { isImage: false, base64Bytes: 0 };
}

function measureContentImageGroup(parts: readonly unknown[]): {
  imageCount: number;
  base64Bytes: number;
} {
  let imageCount = 0;
  let base64Bytes = 0;
  for (const part of parts) {
    const measured = measureWireImagePart(part);
    if (measured.isImage) {
      imageCount += 1;
      base64Bytes += measured.base64Bytes;
    }
  }
  return { imageCount, base64Bytes };
}

function isLibfxSyntheticToolImageCaption(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return LIBFX_SYNTHETIC_TOOL_IMAGE_CAPTIONS.some((pattern) => pattern.test(trimmed));
}

function isSyntheticToolImageUserContent(parts: readonly unknown[]): boolean {
  let sawSyntheticCaption = false;
  let sawImage = false;

  for (const part of parts) {
    if (measureWireImagePart(part).isImage) {
      sawImage = true;
      continue;
    }
    if (
      isPlainRecord(part) &&
      (part.type === 'text' || part.type === 'input_text') &&
      typeof part.text === 'string' &&
      isLibfxSyntheticToolImageCaption(part.text)
    ) {
      sawSyntheticCaption = true;
      continue;
    }
    return false;
  }

  return sawSyntheticCaption && sawImage;
}

function omitImagesFromParts(
  parts: readonly unknown[],
  placeholderType: 'text' | 'input_text',
): unknown[] {
  const nextParts: unknown[] = [];
  let omittedCount = 0;

  for (const part of parts) {
    if (measureWireImagePart(part).isImage) {
      omittedCount += 1;
      continue;
    }
    nextParts.push(part);
  }

  if (omittedCount > 0) {
    nextParts.push({
      type: placeholderType,
      text: formatOmittedToolScreenshotsPlaceholder(omittedCount),
    });
  }

  return nextParts;
}

function pruneOpenAiChatMessages(
  messages: readonly unknown[],
  policy: ScreenshotRetentionPolicy,
): { messages: unknown[]; modified: boolean } {
  const groups: ToolScreenshotGroup[] = [];
  const syntheticUserIndices = new Set<number>();

  for (let i = 0; i < messages.length; i += 1) {
    const rawMsg = messages[i];
    if (!isPlainRecord(rawMsg) || !Array.isArray(rawMsg.content)) continue;

    if (rawMsg.role === 'tool') {
      const measured = measureContentImageGroup(rawMsg.content);
      if (measured.imageCount > 0) {
        groups.push({ id: i, base64Bytes: measured.base64Bytes });
      }
      continue;
    }

    if (rawMsg.role === 'user' && i > 0) {
      const prev = messages[i - 1];
      const followsTool =
        (isPlainRecord(prev) && prev.role === 'tool') || syntheticUserIndices.has(i - 1);
      if (followsTool && isSyntheticToolImageUserContent(rawMsg.content)) {
        const measured = measureContentImageGroup(rawMsg.content);
        if (measured.imageCount > 0) {
          syntheticUserIndices.add(i);
          groups.push({ id: i, base64Bytes: measured.base64Bytes });
        }
      }
    }
  }

  if (groups.length === 0) return { messages: messages as unknown[], modified: false };

  const retained = selectRetainedToolScreenshotGroups(groups, policy);
  if (retained.size === groups.length) {
    return { messages: messages as unknown[], modified: false };
  }

  const groupIndexSet = new Set<number>(groups.map((group) => group.id));
  const nextMessages = messages.map((rawMsg, i) => {
    if (!groupIndexSet.has(i) || retained.has(i)) return rawMsg;
    const msg = rawMsg as Record<string, unknown>;
    return {
      ...msg,
      content: omitImagesFromParts(msg.content as readonly unknown[], 'text'),
    };
  });

  return { messages: nextMessages, modified: true };
}

function pruneResponsesApiInput(
  inputItems: readonly unknown[],
  policy: ScreenshotRetentionPolicy,
): { input: unknown[]; modified: boolean } {
  const groups: ToolScreenshotGroup[] = [];
  const groupKindByIndex = new Map<number, 'function_call_output' | 'synthetic_user'>();

  for (let i = 0; i < inputItems.length; i += 1) {
    const rawItem = inputItems[i];
    if (!isPlainRecord(rawItem)) continue;

    if (rawItem.type === 'function_call_output' && Array.isArray(rawItem.output)) {
      const measured = measureContentImageGroup(rawItem.output);
      if (measured.imageCount > 0) {
        groups.push({ id: i, base64Bytes: measured.base64Bytes });
        groupKindByIndex.set(i, 'function_call_output');
      }
      continue;
    }

    if (rawItem.role === 'user' && Array.isArray(rawItem.content) && i > 0) {
      const prev = inputItems[i - 1];
      const followsTool =
        (isPlainRecord(prev) && prev.type === 'function_call_output') ||
        groupKindByIndex.get(i - 1) === 'synthetic_user';
      if (followsTool && isSyntheticToolImageUserContent(rawItem.content)) {
        const measured = measureContentImageGroup(rawItem.content);
        if (measured.imageCount > 0) {
          groups.push({ id: i, base64Bytes: measured.base64Bytes });
          groupKindByIndex.set(i, 'synthetic_user');
        }
      }
    }
  }

  if (groups.length === 0) return { input: inputItems as unknown[], modified: false };

  const retained = selectRetainedToolScreenshotGroups(groups, policy);
  if (retained.size === groups.length) {
    return { input: inputItems as unknown[], modified: false };
  }

  const nextInput = inputItems.map((rawItem, i) => {
    const kind = groupKindByIndex.get(i);
    if (!kind || retained.has(i)) return rawItem;
    const item = rawItem as Record<string, unknown>;
    if (kind === 'function_call_output') {
      return {
        ...item,
        output: omitImagesFromParts(item.output as readonly unknown[], 'input_text'),
      };
    }
    return {
      ...item,
      content: omitImagesFromParts(item.content as readonly unknown[], 'input_text'),
    };
  });

  return { input: nextInput, modified: true };
}

interface GatewayGroupRef {
  id: number;
  kind: 'tool_result_content' | 'synthetic_user';
  msgIndex: number;
  partIndex?: number;
}

function pruneGatewayPrompt(
  promptMessages: readonly unknown[],
  policy: ScreenshotRetentionPolicy,
): { prompt: unknown[]; modified: boolean } {
  const groups: ToolScreenshotGroup[] = [];
  const refsByMsgIndex = new Map<number, GatewayGroupRef[]>();
  const syntheticUserIndices = new Set<number>();
  let nextGroupId = 0;

  for (let msgIdx = 0; msgIdx < promptMessages.length; msgIdx += 1) {
    const rawMsg = promptMessages[msgIdx];
    if (!isPlainRecord(rawMsg) || !Array.isArray(rawMsg.content)) continue;

    if (rawMsg.role === 'tool') {
      for (let partIdx = 0; partIdx < rawMsg.content.length; partIdx += 1) {
        const rawPart = rawMsg.content[partIdx];
        if (!isPlainRecord(rawPart) || rawPart.type !== 'tool-result') continue;
        if (
          !isPlainRecord(rawPart.output) ||
          rawPart.output.type !== 'content' ||
          !Array.isArray(rawPart.output.value)
        ) {
          continue;
        }
        const measured = measureContentImageGroup(rawPart.output.value);
        if (measured.imageCount > 0) {
          const id = nextGroupId++;
          groups.push({ id, base64Bytes: measured.base64Bytes });
          const list = refsByMsgIndex.get(msgIdx) ?? [];
          list.push({
            id,
            kind: 'tool_result_content',
            msgIndex: msgIdx,
            partIndex: partIdx,
          });
          refsByMsgIndex.set(msgIdx, list);
        }
      }
      continue;
    }

    if (rawMsg.role === 'user' && msgIdx > 0) {
      const prev = promptMessages[msgIdx - 1];
      const followsTool =
        (isPlainRecord(prev) && prev.role === 'tool') || syntheticUserIndices.has(msgIdx - 1);
      if (followsTool && isSyntheticToolImageUserContent(rawMsg.content)) {
        const measured = measureContentImageGroup(rawMsg.content);
        if (measured.imageCount > 0) {
          const id = nextGroupId++;
          syntheticUserIndices.add(msgIdx);
          groups.push({ id, base64Bytes: measured.base64Bytes });
          refsByMsgIndex.set(msgIdx, [
            { id, kind: 'synthetic_user', msgIndex: msgIdx },
          ]);
        }
      }
    }
  }

  if (groups.length === 0) return { prompt: promptMessages as unknown[], modified: false };

  const retained = selectRetainedToolScreenshotGroups(groups, policy);
  if (retained.size === groups.length) {
    return { prompt: promptMessages as unknown[], modified: false };
  }

  const nextPrompt = promptMessages.map((rawMsg, msgIdx) => {
    const refs = refsByMsgIndex.get(msgIdx);
    if (!refs) return rawMsg;

    const omittedRefs = refs.filter((ref) => !retained.has(ref.id));
    if (omittedRefs.length === 0) return rawMsg;

    const msg = rawMsg as Record<string, unknown>;
    const content = msg.content as readonly unknown[];

    if (omittedRefs[0]?.kind === 'synthetic_user') {
      return {
        ...msg,
        content: omitImagesFromParts(content, 'text'),
      };
    }

    const omittedPartIndices = new Set<number>(
      omittedRefs
        .map((ref) => ref.partIndex)
        .filter((idx): idx is number => typeof idx === 'number'),
    );
    const nextContent = content.map((rawPart, partIdx) => {
      if (!omittedPartIndices.has(partIdx)) return rawPart;
      const part = rawPart as Record<string, unknown>;
      const output = part.output as Record<string, unknown>;
      return {
        ...part,
        output: {
          ...output,
          value: omitImagesFromParts(output.value as readonly unknown[], 'text'),
        },
      };
    });

    return {
      ...msg,
      content: nextContent,
    };
  });

  return { prompt: nextPrompt, modified: true };
}

/**
 * Pure, non-mutating wire-level screenshot retention rewriter supporting:
 * - OpenAI Chat Completions (`messages` array)
 * - OpenAI Responses API (`input` array — Codex & Grok)
 * - Vercel AI Gateway (`prompt` array)
 */
export function pruneWirePayloadScreenshots(
  payload: Record<string, unknown>,
  policy?: ScreenshotRetentionPolicy,
): PrunedWirePayloadResult {
  const resolved = resolveScreenshotRetentionPolicy(policy);

  if (Array.isArray(payload.messages)) {
    const result = pruneOpenAiChatMessages(payload.messages, resolved);
    if (!result.modified) return { payload, modified: false };
    return {
      payload: { ...payload, messages: result.messages },
      modified: true,
    };
  }

  if (Array.isArray(payload.input)) {
    const result = pruneResponsesApiInput(payload.input, resolved);
    if (!result.modified) return { payload, modified: false };
    return {
      payload: { ...payload, input: result.input },
      modified: true,
    };
  }

  if (Array.isArray(payload.prompt)) {
    const result = pruneGatewayPrompt(payload.prompt, resolved);
    if (!result.modified) return { payload, modified: false };
    return {
      payload: { ...payload, prompt: result.prompt },
      modified: true,
    };
  }

  return { payload, modified: false };
}

/**
 * Shared wire-level fetch wrapper that enforces epoch-based tool screenshot retention across
 * OpenAI-compatible Chat Completions, OpenAI Responses API (Codex & Grok), and Vercel AI Gateway
 * requests without mutating SQLite transcripts or `libfx` durability state.
 */
export function createScreenshotRetentionFetch(
  options: ScreenshotRetentionFetchOptions = {},
): FxFetch {
  const upstream: FxFetch = ensureResilientFetch(
    options.upstreamFetch,
    options.resilientFetch,
  );
  const retentionPolicy = resolveScreenshotRetentionPolicy(options.screenshotRetention);

  return async (input: string, init: RequestInit): Promise<Response> => {
    const method = init?.method?.toUpperCase() ?? 'GET';
    if (method !== 'POST') {
      return upstream(input, init);
    }

    const bodyText = readRequestBodyText(init?.body);
    if (!bodyText || !bodyText.trimStart().startsWith('{')) {
      return upstream(input, init);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      return upstream(input, init);
    }

    if (!isPlainRecord(parsed)) {
      return upstream(input, init);
    }

    const { payload: nextPayload, modified } = pruneWirePayloadScreenshots(
      parsed,
      retentionPolicy,
    );
    if (!modified) {
      return upstream(input, init);
    }

    const effectiveInit: RequestInit = {
      ...init,
      headers: stripContentLengthHeader(init?.headers),
      body: JSON.stringify(nextPayload),
    };
    return upstream(input, effectiveInit);
  };
}
