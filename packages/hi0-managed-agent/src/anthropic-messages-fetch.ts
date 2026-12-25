import type { FxFetch } from 'libfx';
import {
  DEFAULT_LLM_STREAM_IDLE_TIMEOUT_MS,
  ensureResilientFetch,
  readWithIdleTimeout,
  sanitizeUrlForLog,
  type ResilientFetchDiagnosticEvent,
  type ResilientFetchOptions,
} from './resilient-fetch.js';
import {
  formatOmittedToolScreenshotsPlaceholder,
  selectRetainedToolScreenshotGroups,
  type ScreenshotRetentionPolicy,
  type ToolScreenshotGroup,
} from './screenshot-retention.js';

export const ANTHROPIC_API_VERSION = '2023-06-01';
export const DEFAULT_ANTHROPIC_MAX_TOKENS = 16384;
export const ANTHROPIC_MEDIUM_THINKING_BUDGET = 4096;
export const ANTHROPIC_HIGH_THINKING_BUDGET = 10240;
export const ANTHROPIC_XHIGH_THINKING_BUDGET = 16000;

export interface AnthropicMessagesFetchOptions {
  /** Base URL configured on the custom provider (e.g. `https://api.anthropic.com/v1` or local mock URL). */
  baseUrl: string;
  /** Optional explicit API key fallback if Authorization Bearer header is absent. */
  apiKey?: string | (() => string | undefined);
  /** Underlying fetch implementation (defaults to `globalThis.fetch`). */
  upstreamFetch?: typeof fetch | FxFetch;
  /** Anthropic API version header (defaults to `2023-06-01`). */
  anthropicVersion?: string;
  /** Optional extra headers (e.g. beta flags for relays). */
  extraHeaders?: Record<string, string>;
  /** Also attach `Authorization: Bearer <key>` alongside `x-api-key` for third-party Anthropic-compatible relays. */
  sendBearerAuthorization?: boolean;
  /** Per-chunk SSE idle timeout in ms (defaults to `resilientFetch.streamIdleTimeoutMs` or 45_000 ms). */
  streamIdleTimeoutMs?: number;
  /** Optional resilient fetch overrides (applied when `upstreamFetch` is omitted or not already resilient). */
  resilientFetch?: ResilientFetchOptions;
  /** Optional inline tool-result screenshot retention budget (defaults to 2 newest groups / 4 MiB base64). */
  screenshotRetention?: ScreenshotRetentionPolicy;
}

interface CacheControlEphemeral {
  type: 'ephemeral';
}

type AnthropicTextBlock = {
  type: 'text';
  text: string;
  cache_control?: CacheControlEphemeral;
};

type AnthropicImageBlock = {
  type: 'image';
  source:
    | {
        type: 'base64';
        media_type: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';
        data: string;
      }
    | {
        type: 'url';
        url: string;
      };
  cache_control?: CacheControlEphemeral;
};

type AnthropicThinkingBlock = {
  type: 'thinking';
  thinking: string;
  signature?: string;
};

type AnthropicRedactedThinkingBlock = {
  type: 'redacted_thinking';
  data: string;
};

type AnthropicToolUseBlock = {
  type: 'tool_use';
  id: string;
  name: string;
  input: Record<string, unknown>;
  cache_control?: CacheControlEphemeral;
};

type AnthropicToolResultContentPart = AnthropicTextBlock | AnthropicImageBlock;

type AnthropicToolResultBlock = {
  type: 'tool_result';
  tool_use_id: string;
  content: string | AnthropicToolResultContentPart[];
  is_error?: boolean;
  cache_control?: CacheControlEphemeral;
};

type AnthropicUserContentBlock =
  | AnthropicToolResultBlock
  | AnthropicTextBlock
  | AnthropicImageBlock;

type AnthropicAssistantContentBlock =
  | AnthropicThinkingBlock
  | AnthropicRedactedThinkingBlock
  | AnthropicTextBlock
  | AnthropicToolUseBlock;

interface AnthropicMessage {
  role: 'user' | 'assistant';
  content: AnthropicUserContentBlock[] | AnthropicAssistantContentBlock[];
}

interface AnthropicToolDefinition {
  name: string;
  description?: string;
  input_schema: Record<string, unknown>;
  cache_control?: CacheControlEphemeral;
}

type StoredThinkingEntry = AnthropicThinkingBlock | AnthropicRedactedThinkingBlock;

const SIGNATURE_CACHE_LIMIT = 512;

class ThinkingSignatureCache {
  private readonly byToolId = new Map<string, StoredThinkingEntry[]>();
  private readonly byText = new Map<string, StoredThinkingEntry[]>();

  record(toolIds: readonly string[], entries: readonly StoredThinkingEntry[]): void {
    if (entries.length === 0) return;
    const copy = entries.map((e) => ({ ...e }));
    for (const id of toolIds) {
      if (!id) continue;
      this.byToolId.delete(id);
      this.byToolId.set(id, copy);
      if (this.byToolId.size > SIGNATURE_CACHE_LIMIT) {
        const oldest = this.byToolId.keys().next().value;
        if (oldest !== undefined) this.byToolId.delete(oldest);
      }
    }
    const combinedText = entries
      .filter((e): e is AnthropicThinkingBlock => e.type === 'thinking')
      .map((e) => e.thinking)
      .join('');
    if (combinedText) {
      this.byText.delete(combinedText);
      this.byText.set(combinedText, copy);
      if (this.byText.size > SIGNATURE_CACHE_LIMIT) {
        const oldest = this.byText.keys().next().value;
        if (oldest !== undefined) this.byText.delete(oldest);
      }
    }
  }

  lookup(toolIds: readonly string[], reasoningText: string): StoredThinkingEntry[] | null {
    for (const id of toolIds) {
      const hit = id ? this.byToolId.get(id) : undefined;
      if (hit && hit.length > 0) return hit.map((e) => ({ ...e }));
    }
    if (reasoningText) {
      const hit = this.byText.get(reasoningText);
      if (hit && hit.length > 0) return hit.map((e) => ({ ...e }));
    }
    return null;
  }
}

const encoder = new TextEncoder();

function normalizeEndpoint(rawUrl: string): { chatEndpoint: string; messagesUrl: string; isOfficialAnthropic: boolean } {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  const chatUrl = new URL(`${trimmed}/chat/completions`);
  const messagesUrl = new URL(`${trimmed}/messages`);
  return {
    chatEndpoint: `${chatUrl.origin}${chatUrl.pathname}`,
    messagesUrl: messagesUrl.toString(),
    isOfficialAnthropic: chatUrl.hostname.toLowerCase() === 'api.anthropic.com',
  };
}

function requestEndpointOf(input: string | URL | Request): string | null {
  try {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(raw);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return null;
  }
}

/**
 * Returns true when the Claude model family supports Anthropic Extended Thinking
 * (`thinking: { type: 'enabled', budget_tokens }`), including Claude 4.x, 5.x, and Fable.
 */
export function supportsAnthropicExtendedThinking(modelId: string): boolean {
  const low = modelId.trim().toLowerCase();
  if (!low.includes('claude')) return false;
  if (low.includes('claude-fable')) return true;
  if (/claude-(?:instant|[12]\b|3(?:[.-][05])?-(?:opus|sonnet|haiku))/.test(low)) {
    return false;
  }
  return /claude-(?:[a-z]+-)?(?:3[.-]7|[4-9])/.test(low);
}

export function resolveAnthropicThinkingBudget(
  modelId: string,
  effort: string | undefined,
): number | null {
  if (!effort || !supportsAnthropicExtendedThinking(modelId)) return null;
  const normalized = effort.trim().toLowerCase();
  if (normalized === 'medium') return ANTHROPIC_MEDIUM_THINKING_BUDGET;
  if (normalized === 'high') return ANTHROPIC_HIGH_THINKING_BUDGET;
  if (normalized === 'xhigh') return ANTHROPIC_XHIGH_THINKING_BUDGET;
  return null;
}

function normalizeImageMediaType(
  rawMime: string,
): 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp' {
  const clean = rawMime.trim().toLowerCase().split(';')[0] ?? '';
  if (clean === 'image/jpg' || clean === 'image/jpeg') return 'image/jpeg';
  if (clean === 'image/gif') return 'image/gif';
  if (clean === 'image/webp') return 'image/webp';
  return 'image/png';
}

function parseImageUrlToAnthropicBlock(rawUrl: string): AnthropicImageBlock | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  const dataMatch = /^data:([^;,]+);base64,([\s\S]+)$/i.exec(trimmed);
  if (dataMatch) {
    return {
      type: 'image',
      source: {
        type: 'base64',
        media_type: normalizeImageMediaType(dataMatch[1]),
        data: dataMatch[2].replace(/\s+/g, ''),
      },
    };
  }
  if (/^https?:\/\//i.test(trimmed)) {
    return {
      type: 'image',
      source: {
        type: 'url',
        url: trimmed,
      },
    };
  }
  return null;
}

function measureImagePartBase64Bytes(part: unknown): { isImage: boolean; base64Bytes: number } {
  if (!part || typeof part !== 'object') return { isImage: false, base64Bytes: 0 };
  const rec = part as Record<string, unknown>;
  if (rec.type === 'image_url' || rec.type === 'input_image') {
    const imageUrlField = rec.image_url;
    const url =
      typeof imageUrlField === 'string'
        ? imageUrlField
        : imageUrlField &&
            typeof imageUrlField === 'object' &&
            typeof (imageUrlField as Record<string, unknown>).url === 'string'
          ? ((imageUrlField as Record<string, unknown>).url as string)
          : '';
    const trimmed = url.trim();
    if (!trimmed) return { isImage: false, base64Bytes: 0 };
    const dataPrefix = /^data:[^;,]+;base64,/i.exec(trimmed);
    if (dataPrefix) {
      const payloadLen = trimmed.length - dataPrefix[0].length;
      return payloadLen > 0
        ? { isImage: true, base64Bytes: payloadLen }
        : { isImage: false, base64Bytes: 0 };
    }
    if (/^https?:\/\//i.test(trimmed)) {
      return { isImage: true, base64Bytes: 0 };
    }
    return { isImage: false, base64Bytes: 0 };
  }
  if (rec.type === 'image' && typeof rec.data === 'string') {
    return { isImage: true, base64Bytes: rec.data.trim().length };
  }
  return { isImage: false, base64Bytes: 0 };
}

function parseToolContentPartsOmittingImages(rawContent: readonly unknown[]): AnthropicTextBlock[] {
  const blocks: AnthropicTextBlock[] = [];
  let omittedImageCount = 0;

  for (const part of rawContent) {
    if (typeof part === 'string') {
      if (part.length > 0) blocks.push({ type: 'text', text: part });
      continue;
    }
    if (!part || typeof part !== 'object') continue;
    const rec = part as Record<string, unknown>;
    if (rec.type === 'text' && typeof rec.text === 'string') {
      if (rec.text.length > 0) {
        blocks.push({ type: 'text', text: rec.text });
      }
      continue;
    }
    if (measureImagePartBase64Bytes(part).isImage) {
      omittedImageCount += 1;
    }
  }

  if (omittedImageCount > 0) {
    blocks.push({
      type: 'text',
      text: formatOmittedToolScreenshotsPlaceholder(omittedImageCount),
    });
  }

  return blocks;
}

function parseContentParts(rawContent: unknown): Array<AnthropicTextBlock | AnthropicImageBlock> {
  if (typeof rawContent === 'string') {
    return rawContent.length > 0 ? [{ type: 'text', text: rawContent }] : [];
  }
  if (!Array.isArray(rawContent)) return [];

  const blocks: Array<AnthropicTextBlock | AnthropicImageBlock> = [];
  for (const part of rawContent) {
    if (typeof part === 'string') {
      if (part.length > 0) blocks.push({ type: 'text', text: part });
      continue;
    }
    if (!part || typeof part !== 'object') continue;
    const rec = part as Record<string, unknown>;
    if (rec.type === 'text' && typeof rec.text === 'string') {
      if (rec.text.length > 0) {
        blocks.push({ type: 'text', text: rec.text });
      }
      continue;
    }
    if (rec.type === 'image_url' || rec.type === 'input_image') {
      const imageUrlField = rec.image_url;
      const url =
        typeof imageUrlField === 'string'
          ? imageUrlField
          : imageUrlField && typeof imageUrlField === 'object' && typeof (imageUrlField as Record<string, unknown>).url === 'string'
            ? ((imageUrlField as Record<string, unknown>).url as string)
            : '';
      const imgBlock = parseImageUrlToAnthropicBlock(url);
      if (imgBlock) blocks.push(imgBlock);
      continue;
    }
    if (rec.type === 'image' && typeof rec.data === 'string') {
      const mime = typeof rec.mimeType === 'string' ? rec.mimeType : typeof rec.media_type === 'string' ? rec.media_type : 'image/png';
      blocks.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: normalizeImageMediaType(mime),
          data: rec.data.replace(/\s+/g, ''),
        },
      });
    }
  }
  return blocks;
}

function parseToolCallInputObject(rawArgs: unknown): Record<string, unknown> {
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

function addMessageHistoryCacheBreakpoint(messages: AnthropicMessage[]): void {
  for (let mIdx = messages.length - 1; mIdx >= 0; mIdx -= 1) {
    const msg = messages[mIdx];
    const blocks = msg.content;
    for (let bIdx = blocks.length - 1; bIdx >= 0; bIdx -= 1) {
      const block = blocks[bIdx];
      if (
        block.type === 'text' ||
        block.type === 'image' ||
        block.type === 'tool_use' ||
        block.type === 'tool_result'
      ) {
        block.cache_control = { type: 'ephemeral' };
        return;
      }
    }
  }
}

function readBodyText(body: RequestInit['body']): string {
  if (typeof body === 'string') return body;
  if (!body) return '{}';
  if (body instanceof Uint8Array) return Buffer.from(body).toString('utf8');
  if (body instanceof ArrayBuffer) return Buffer.from(body).toString('utf8');
  if (ArrayBuffer.isView(body)) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString('utf8');
  }
  return String(body);
}

export interface TranslatedAnthropicRequest {
  body: Record<string, unknown>;
  stream: boolean;
}

export function translateOpenAIChatToAnthropicMessages(
  openAiPayload: Record<string, unknown>,
  options: {
    signatureCache?: ThinkingSignatureCache;
    isOfficialAnthropic?: boolean;
    screenshotRetention?: ScreenshotRetentionPolicy;
  } = {},
): TranslatedAnthropicRequest {
  const model = typeof openAiPayload.model === 'string' ? openAiPayload.model.trim() : '';
  const stream = openAiPayload.stream !== false;
  const rawMessages = Array.isArray(openAiPayload.messages) ? openAiPayload.messages : [];

  const toolImageGroups: ToolScreenshotGroup[] = [];
  for (let idx = 0; idx < rawMessages.length; idx += 1) {
    const rawMsg = rawMessages[idx];
    if (!rawMsg || typeof rawMsg !== 'object') continue;
    const msg = rawMsg as Record<string, unknown>;
    if (msg.role !== 'tool' || !Array.isArray(msg.content)) continue;

    let imageCount = 0;
    let base64Bytes = 0;
    for (const part of msg.content) {
      const measured = measureImagePartBase64Bytes(part);
      if (measured.isImage) {
        imageCount += 1;
        base64Bytes += measured.base64Bytes;
      }
    }
    if (imageCount > 0) {
      toolImageGroups.push({ id: idx, base64Bytes });
    }
  }
  const toolImageGroupIndices = new Set<number>(toolImageGroups.map((group) => group.id));
  const retainedToolImageIndices = selectRetainedToolScreenshotGroups(
    toolImageGroups,
    options.screenshotRetention,
  );

  const systemTexts: string[] = [];
  const anthropicMessages: AnthropicMessage[] = [];

  let missingSignedThinkingOnToolContinuation = false;

  const appendUserBlocks = (newBlocks: AnthropicUserContentBlock[]) => {
    if (newBlocks.length === 0) return;
    const prev = anthropicMessages[anthropicMessages.length - 1];
    if (prev && prev.role === 'user') {
      const prevBlocks = prev.content as AnthropicUserContentBlock[];
      const incomingToolResults = newBlocks.filter(
        (b): b is AnthropicToolResultBlock => b.type === 'tool_result',
      );
      const incomingOther = newBlocks.filter(
        (b): b is AnthropicTextBlock | AnthropicImageBlock => b.type !== 'tool_result',
      );
      if (incomingToolResults.length > 0) {
        const existingToolResults = prevBlocks.filter(
          (b): b is AnthropicToolResultBlock => b.type === 'tool_result',
        );
        const existingOther = prevBlocks.filter(
          (b): b is AnthropicTextBlock | AnthropicImageBlock => b.type !== 'tool_result',
        );
        prev.content = [
          ...existingToolResults,
          ...incomingToolResults,
          ...existingOther,
          ...incomingOther,
        ];
      } else {
        prevBlocks.push(...newBlocks);
      }
      return;
    }
    anthropicMessages.push({
      role: 'user',
      content: [...newBlocks],
    });
  };

  for (let idx = 0; idx < rawMessages.length; idx += 1) {
    const rawMsg = rawMessages[idx];
    if (!rawMsg || typeof rawMsg !== 'object') continue;
    const msg = rawMsg as Record<string, unknown>;
    const role = typeof msg.role === 'string' ? msg.role : '';

    if (role === 'system' || role === 'developer') {
      const parts = parseContentParts(msg.content);
      const joined = parts
        .filter((p): p is AnthropicTextBlock => p.type === 'text')
        .map((p) => p.text.trim())
        .filter(Boolean)
        .join('\n\n');
      if (joined) systemTexts.push(joined);
      continue;
    }

    if (role === 'user') {
      const parts = parseContentParts(msg.content);
      if (parts.length === 0) {
        appendUserBlocks([{ type: 'text', text: ' ' }]);
      } else {
        appendUserBlocks(parts);
      }
      continue;
    }

    if (role === 'tool') {
      const toolUseId =
        typeof msg.tool_call_id === 'string' && msg.tool_call_id.trim()
          ? msg.tool_call_id.trim()
          : `toolu_unknown_${idx}`;
      let toolContent: string | AnthropicToolResultContentPart[];
      if (typeof msg.content === 'string') {
        toolContent = msg.content;
      } else if (Array.isArray(msg.content)) {
        const parsedParts =
          toolImageGroupIndices.has(idx) && !retainedToolImageIndices.has(idx)
            ? parseToolContentPartsOmittingImages(msg.content)
            : parseContentParts(msg.content);
        toolContent = parsedParts.length > 0 ? parsedParts : '';
      } else if (msg.content == null) {
        toolContent = '';
      } else {
        toolContent = JSON.stringify(msg.content);
      }
      const toolResultBlock: AnthropicToolResultBlock = {
        type: 'tool_result',
        tool_use_id: toolUseId,
        content: toolContent,
        ...(msg.is_error === true ? { is_error: true } : {}),
      };
      appendUserBlocks([toolResultBlock]);
      continue;
    }

    if (role === 'assistant') {
      const assistantBlocks: AnthropicAssistantContentBlock[] = [];
      const rawToolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      const toolIds: string[] = [];
      const toolUseBlocks: AnthropicToolUseBlock[] = [];

      for (let tIdx = 0; tIdx < rawToolCalls.length; tIdx += 1) {
        const rawTc = rawToolCalls[tIdx];
        if (!rawTc || typeof rawTc !== 'object') continue;
        const tc = rawTc as Record<string, unknown>;
        const fn =
          tc.function && typeof tc.function === 'object'
            ? (tc.function as Record<string, unknown>)
            : {};
        const name = typeof fn.name === 'string' ? fn.name.trim() : '';
        if (!name) continue;
        const id =
          typeof tc.id === 'string' && tc.id.trim()
            ? tc.id.trim()
            : `toolu_${idx}_${tIdx}`;
        toolIds.push(id);
        toolUseBlocks.push({
          type: 'tool_use',
          id,
          name,
          input: parseToolCallInputObject(fn.arguments),
        });
      }

      const reasoningText =
        typeof msg.reasoning_content === 'string' ? msg.reasoning_content : '';
      const cachedThinking = options.signatureCache?.lookup(toolIds, reasoningText) ?? null;

      if (cachedThinking && cachedThinking.length > 0) {
        const hasMissingSigOnOfficial =
          options.isOfficialAnthropic === true &&
          cachedThinking.some((b) => b.type === 'thinking' && !b.signature);
        if (!hasMissingSigOnOfficial) {
          assistantBlocks.push(...cachedThinking);
        } else {
          missingSignedThinkingOnToolContinuation = toolUseBlocks.length > 0;
        }
      } else if (reasoningText) {
        if (options.isOfficialAnthropic === true) {
          if (toolUseBlocks.length > 0) {
            missingSignedThinkingOnToolContinuation = true;
          }
        } else {
          assistantBlocks.push({
            type: 'thinking',
            thinking: reasoningText,
          });
        }
      } else if (toolUseBlocks.length > 0 && options.isOfficialAnthropic === true) {
        missingSignedThinkingOnToolContinuation = true;
      }

      const contentParts = parseContentParts(msg.content);
      for (const part of contentParts) {
        if (part.type === 'text' && part.text.length > 0) {
          assistantBlocks.push(part);
        }
      }

      assistantBlocks.push(...toolUseBlocks);

      if (assistantBlocks.length === 0) {
        assistantBlocks.push({ type: 'text', text: ' ' });
      }

      const prev = anthropicMessages[anthropicMessages.length - 1];
      if (prev && prev.role === 'assistant') {
        (prev.content as AnthropicAssistantContentBlock[]).push(...assistantBlocks);
      } else {
        anthropicMessages.push({
          role: 'assistant',
          content: assistantBlocks,
        });
      }
    }
  }

  // Anthropic requires the first message to have role 'user'.
  if (anthropicMessages.length === 0) {
    anthropicMessages.push({
      role: 'user',
      content: [{ type: 'text', text: ' ' }],
    });
  } else if (anthropicMessages[0].role !== 'user') {
    anthropicMessages.unshift({
      role: 'user',
      content: [{ type: 'text', text: 'Continue.' }],
    });
  }

  // Add cache_control breakpoint on the final message in conversation history.
  addMessageHistoryCacheBreakpoint(anthropicMessages);

  const systemBlocks: AnthropicTextBlock[] = systemTexts.map((text, idx) => ({
    type: 'text',
    text,
    ...(idx === systemTexts.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}),
  }));

  // Tools translation
  const rawTools = Array.isArray(openAiPayload.tools) ? openAiPayload.tools : [];
  const anthropicTools: AnthropicToolDefinition[] = [];
  if (openAiPayload.tool_choice !== 'none') {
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
      anthropicTools.push({
        name,
        ...(description ? { description } : {}),
        input_schema: normalizeJsonSchema(schemaSource),
      });
    }
    if (anthropicTools.length > 0) {
      anthropicTools[anthropicTools.length - 1].cache_control = { type: 'ephemeral' };
    }
  }

  // Tool choice translation
  let anthropicToolChoice: Record<string, unknown> | undefined;
  let forcesToolChoice = false;
  const rawToolChoice = openAiPayload.tool_choice;
  if (anthropicTools.length > 0 && rawToolChoice !== undefined && rawToolChoice !== null) {
    if (rawToolChoice === 'auto') {
      anthropicToolChoice = { type: 'auto' };
    } else if (rawToolChoice === 'required' || rawToolChoice === 'any') {
      anthropicToolChoice = { type: 'any' };
      forcesToolChoice = true;
    } else if (typeof rawToolChoice === 'object' && !Array.isArray(rawToolChoice)) {
      const tcRec = rawToolChoice as Record<string, unknown>;
      const fnName =
        tcRec.type === 'function' &&
        tcRec.function &&
        typeof tcRec.function === 'object' &&
        typeof (tcRec.function as Record<string, unknown>).name === 'string'
          ? ((tcRec.function as Record<string, unknown>).name as string).trim()
          : typeof tcRec.name === 'string'
            ? tcRec.name.trim()
            : '';
      if (fnName) {
        anthropicToolChoice = { type: 'tool', name: fnName };
        forcesToolChoice = true;
      }
    }
  }

  // Effort / thinking translation
  const requestedEffort =
    typeof openAiPayload.reasoning_effort === 'string'
      ? openAiPayload.reasoning_effort
      : typeof openAiPayload.effort === 'string'
        ? openAiPayload.effort
        : undefined;
  const lastMsg = anthropicMessages[anthropicMessages.length - 1];
  const endsWithToolResult =
    lastMsg?.role === 'user' &&
    (lastMsg.content as AnthropicUserContentBlock[]).some((b) => b.type === 'tool_result');

  const rawBudget = resolveAnthropicThinkingBudget(model, requestedEffort);
  const canEnableThinking =
    rawBudget !== null &&
    !forcesToolChoice &&
    !(options.isOfficialAnthropic === true && endsWithToolResult && missingSignedThinkingOnToolContinuation);

  const requestedMaxTokens =
    typeof openAiPayload.max_completion_tokens === 'number' &&
    Number.isFinite(openAiPayload.max_completion_tokens) &&
    openAiPayload.max_completion_tokens > 0
      ? Math.floor(openAiPayload.max_completion_tokens)
      : typeof openAiPayload.max_tokens === 'number' &&
          Number.isFinite(openAiPayload.max_tokens) &&
          openAiPayload.max_tokens > 0
        ? Math.floor(openAiPayload.max_tokens)
        : DEFAULT_ANTHROPIC_MAX_TOKENS;

  const maxTokens = canEnableThinking
    ? Math.max(requestedMaxTokens, rawBudget + 4096)
    : requestedMaxTokens;

  const body: Record<string, unknown> = {
    model,
    max_tokens: maxTokens,
    messages: anthropicMessages,
    stream,
  };

  if (systemBlocks.length > 0) {
    body.system = systemBlocks;
  }
  if (anthropicTools.length > 0) {
    body.tools = anthropicTools;
  }
  if (anthropicToolChoice) {
    body.tool_choice = anthropicToolChoice;
  }
  if (canEnableThinking) {
    body.thinking = {
      type: 'enabled',
      budget_tokens: rawBudget,
    };
  } else {
    if (typeof openAiPayload.temperature === 'number') {
      body.temperature = openAiPayload.temperature;
    }
    if (typeof openAiPayload.top_p === 'number') {
      body.top_p = openAiPayload.top_p;
    }
  }
  if (Array.isArray(openAiPayload.stop) && openAiPayload.stop.length > 0) {
    body.stop_sequences = openAiPayload.stop;
  } else if (typeof openAiPayload.stop === 'string' && openAiPayload.stop) {
    body.stop_sequences = [openAiPayload.stop];
  }

  return { body, stream };
}

function mapAnthropicStopReason(stopReason: string | null | undefined, sawToolUse: boolean): string {
  if (stopReason === 'tool_use' || (!stopReason && sawToolUse)) return 'tool_calls';
  if (stopReason === 'max_tokens') return 'length';
  if (stopReason === 'refusal') return 'content_filter';
  return 'stop';
}

function buildOpenAiUsage(usage: {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens?: number;
}): Record<string, unknown> {
  const promptTokens = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
  const completionTokens = usage.outputTokens;
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
    prompt_tokens_details: {
      cached_tokens: usage.cacheReadTokens,
      ...(usage.cacheWriteTokens > 0 ? { cache_write_tokens: usage.cacheWriteTokens } : {}),
    },
    ...(usage.reasoningTokens && usage.reasoningTokens > 0
      ? {
          completion_tokens_details: {
            reasoning_tokens: usage.reasoningTokens,
          },
        }
      : {}),
    ...(usage.cacheReadTokens > 0 ? { cache_read_tokens: usage.cacheReadTokens } : {}),
    ...(usage.cacheWriteTokens > 0 ? { cache_write_tokens: usage.cacheWriteTokens } : {}),
  };
}

function translateAnthropicJsonResponse(
  anthropicJson: Record<string, unknown>,
  fallbackModel: string,
  signatureCache: ThinkingSignatureCache,
): Response {
  const id = typeof anthropicJson.id === 'string' ? anthropicJson.id : `chatcmpl_${Date.now()}`;
  const model = typeof anthropicJson.model === 'string' ? anthropicJson.model : fallbackModel;
  const created = Math.floor(Date.now() / 1000);
  const rawContent = Array.isArray(anthropicJson.content) ? anthropicJson.content : [];

  const textParts: string[] = [];
  const thinkingParts: string[] = [];
  const storedThinking: StoredThinkingEntry[] = [];
  const toolIds: string[] = [];
  const toolCalls: Array<Record<string, unknown>> = [];

  for (let i = 0; i < rawContent.length; i += 1) {
    const rawBlock = rawContent[i];
    if (!rawBlock || typeof rawBlock !== 'object') continue;
    const block = rawBlock as Record<string, unknown>;
    if (block.type === 'text' && typeof block.text === 'string') {
      textParts.push(block.text);
    } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
      thinkingParts.push(block.thinking);
      storedThinking.push({
        type: 'thinking',
        thinking: block.thinking,
        ...(typeof block.signature === 'string' && block.signature
          ? { signature: block.signature }
          : {}),
      });
    } else if (block.type === 'redacted_thinking' && typeof block.data === 'string') {
      storedThinking.push({
        type: 'redacted_thinking',
        data: block.data,
      });
    } else if (block.type === 'tool_use') {
      const tcId = typeof block.id === 'string' ? block.id : `call_${i}`;
      const tcName = typeof block.name === 'string' ? block.name : 'unknown';
      const argsJson = JSON.stringify(
        block.input && typeof block.input === 'object' ? block.input : {},
      );
      toolIds.push(tcId);
      toolCalls.push({
        id: tcId,
        type: 'function',
        function: {
          name: tcName,
          arguments: argsJson,
        },
      });
    }
  }

  signatureCache.record(toolIds, storedThinking);

  const rawUsage =
    anthropicJson.usage && typeof anthropicJson.usage === 'object'
      ? (anthropicJson.usage as Record<string, unknown>)
      : {};
  const usage = buildOpenAiUsage({
    inputTokens: typeof rawUsage.input_tokens === 'number' ? rawUsage.input_tokens : 0,
    outputTokens: typeof rawUsage.output_tokens === 'number' ? rawUsage.output_tokens : 0,
    cacheReadTokens:
      typeof rawUsage.cache_read_input_tokens === 'number' ? rawUsage.cache_read_input_tokens : 0,
    cacheWriteTokens:
      typeof rawUsage.cache_creation_input_tokens === 'number'
        ? rawUsage.cache_creation_input_tokens
        : 0,
  });

  const contentText = textParts.join('');
  const reasoningText = thinkingParts.join('');
  const finishReason = mapAnthropicStopReason(
    typeof anthropicJson.stop_reason === 'string' ? anthropicJson.stop_reason : null,
    toolCalls.length > 0,
  );

  const openAiBody = {
    id,
    object: 'chat.completion',
    created,
    model,
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: contentText || (toolCalls.length > 0 ? null : ''),
          ...(reasoningText ? { reasoning_content: reasoningText } : {}),
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: finishReason,
      },
    ],
    usage,
  };

  return new Response(JSON.stringify(openAiBody), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

type ActiveStreamBlock =
  | { kind: 'text' }
  | { kind: 'thinking'; entry: AnthropicThinkingBlock }
  | { kind: 'redacted_thinking'; entry: AnthropicRedactedThinkingBlock }
  | {
      kind: 'tool_use';
      toolCallIndex: number;
      id: string;
      name: string;
      initialInput: Record<string, unknown>;
      sawJsonDelta: boolean;
    };

interface TranslateAnthropicSseStreamOptions {
  streamIdleTimeoutMs?: number;
  signal?: AbortSignal;
  urlForLog?: string;
  onDiagnostic?: (event: ResilientFetchDiagnosticEvent) => void;
}

function translateAnthropicSseStream(
  upstreamBody: ReadableStream<Uint8Array>,
  fallbackModel: string,
  signatureCache: ThinkingSignatureCache,
  streamOptions: TranslateAnthropicSseStreamOptions = {},
): ReadableStream<Uint8Array> {
  const reader = upstreamBody.getReader();
  const decoder = new TextDecoder();
  const idleTimeoutMs =
    streamOptions.streamIdleTimeoutMs !== undefined
      ? Math.max(0, streamOptions.streamIdleTimeoutMs)
      : DEFAULT_LLM_STREAM_IDLE_TIMEOUT_MS;
  const safeUrl = streamOptions.urlForLog
    ? sanitizeUrlForLog(streamOptions.urlForLog)
    : 'anthropic:/v1/messages';
  const emitStreamDiagnostic = (event: ResilientFetchDiagnosticEvent) => {
    try {
      streamOptions.onDiagnostic?.(event);
    } catch {
      // Ignore diagnostic hook errors.
    }
  };

  let messageId = `chatcmpl_${Date.now()}`;
  let model = fallbackModel;
  const created = Math.floor(Date.now() / 1000);
  let emittedRole = false;
  let nextToolCallIndex = 0;
  let stopReason: string | null = null;
  let sawMessageStop = false;
  let finalized = false;

  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;

  const activeBlocks = new Map<number, ActiveStreamBlock>();
  const completedThinking: StoredThinkingEntry[] = [];
  const toolIds: string[] = [];

  let buffer = '';
  let currentEventType = '';
  let currentDataLines: string[] = [];

  const formatChunk = (delta: Record<string, unknown>, finishReason: string | null = null, includeUsage = false): Uint8Array => {
    const chunk: Record<string, unknown> = {
      id: messageId,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [
        {
          index: 0,
          delta,
          finish_reason: finishReason,
        },
      ],
      ...(includeUsage
        ? {
            usage: buildOpenAiUsage({
              inputTokens,
              outputTokens,
              cacheReadTokens,
              cacheWriteTokens,
            }),
          }
        : {}),
    };
    return encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`);
  };

  const ensureRoleEmitted = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    if (!emittedRole) {
      emittedRole = true;
      controller.enqueue(formatChunk({ role: 'assistant' }));
    }
  };

  const finalizeBlock = (
    blockIndex: number,
    controller: ReadableStreamDefaultController<Uint8Array>,
  ) => {
    const block = activeBlocks.get(blockIndex);
    if (!block) return;
    activeBlocks.delete(blockIndex);

    if (block.kind === 'thinking') {
      completedThinking.push(block.entry);
    } else if (block.kind === 'redacted_thinking') {
      completedThinking.push(block.entry);
    } else if (block.kind === 'tool_use' && !block.sawJsonDelta) {
      controller.enqueue(
        formatChunk({
          tool_calls: [
            {
              index: block.toolCallIndex,
              function: {
                arguments: JSON.stringify(block.initialInput),
              },
            },
          ],
        }),
      );
    }
  };

  const finalizeMessage = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    if (finalized) return;
    finalized = true;
    for (const idx of [...activeBlocks.keys()]) {
      finalizeBlock(idx, controller);
    }
    signatureCache.record(toolIds, completedThinking);
    ensureRoleEmitted(controller);
    const finishReason = mapAnthropicStopReason(stopReason, nextToolCallIndex > 0);
    controller.enqueue(formatChunk({}, finishReason, true));
    controller.enqueue(encoder.encode('data: [DONE]\n\n'));
  };

  const handleSseEvent = (
    eventType: string,
    rawData: string,
    controller: ReadableStreamDefaultController<Uint8Array>,
  ) => {
    const trimmed = rawData.trim();
    if (!trimmed || trimmed === '[DONE]') return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      const parseMessage = err instanceof Error ? err.message : String(err);
      emitStreamDiagnostic({
        type: 'json_parse_error',
        url: safeUrl,
        status: 200,
        error: parseMessage,
        bodyLength: trimmed.length,
      });
      throw new Error(`Invalid JSON in Anthropic SSE frame: ${parseMessage}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      emitStreamDiagnostic({
        type: 'json_parse_error',
        url: safeUrl,
        status: 200,
        error: 'Expected JSON object payload',
        bodyLength: trimmed.length,
      });
      throw new Error('Invalid JSON object in Anthropic SSE frame');
    }
    const payload = parsed as Record<string, unknown>;

    const type = typeof payload.type === 'string' ? payload.type : eventType;
    if (type === 'ping') return;

    if (type === 'error') {
      const errObj =
        payload.error && typeof payload.error === 'object'
          ? (payload.error as Record<string, unknown>)
          : {};
      const errMsg =
        typeof errObj.message === 'string'
          ? errObj.message
          : `Anthropic stream error: ${trimmed.slice(0, 200)}`;
      throw new Error(errMsg);
    }

    if (type === 'message_start') {
      const msg =
        payload.message && typeof payload.message === 'object'
          ? (payload.message as Record<string, unknown>)
          : {};
      if (typeof msg.id === 'string' && msg.id) messageId = msg.id;
      if (typeof msg.model === 'string' && msg.model) model = msg.model;
      const usage =
        msg.usage && typeof msg.usage === 'object'
          ? (msg.usage as Record<string, unknown>)
          : {};
      if (typeof usage.input_tokens === 'number') inputTokens = usage.input_tokens;
      if (typeof usage.output_tokens === 'number') outputTokens = usage.output_tokens;
      if (typeof usage.cache_read_input_tokens === 'number') {
        cacheReadTokens = usage.cache_read_input_tokens;
      }
      if (typeof usage.cache_creation_input_tokens === 'number') {
        cacheWriteTokens = usage.cache_creation_input_tokens;
      }
      ensureRoleEmitted(controller);
      return;
    }

    if (type === 'content_block_start') {
      ensureRoleEmitted(controller);
      const blockIndex = typeof payload.index === 'number' ? payload.index : 0;
      const cb =
        payload.content_block && typeof payload.content_block === 'object'
          ? (payload.content_block as Record<string, unknown>)
          : {};
      const cbType = typeof cb.type === 'string' ? cb.type : '';

      if (cbType === 'text') {
        activeBlocks.set(blockIndex, { kind: 'text' });
        if (typeof cb.text === 'string' && cb.text.length > 0) {
          controller.enqueue(formatChunk({ content: cb.text }));
        }
      } else if (cbType === 'thinking') {
        const initialThinking = typeof cb.thinking === 'string' ? cb.thinking : '';
        const initialSig = typeof cb.signature === 'string' ? cb.signature : undefined;
        activeBlocks.set(blockIndex, {
          kind: 'thinking',
          entry: {
            type: 'thinking',
            thinking: initialThinking,
            ...(initialSig ? { signature: initialSig } : {}),
          },
        });
        if (initialThinking.length > 0) {
          controller.enqueue(formatChunk({ reasoning_content: initialThinking }));
        }
      } else if (cbType === 'redacted_thinking') {
        activeBlocks.set(blockIndex, {
          kind: 'redacted_thinking',
          entry: {
            type: 'redacted_thinking',
            data: typeof cb.data === 'string' ? cb.data : '',
          },
        });
      } else if (cbType === 'tool_use') {
        const tcIndex = nextToolCallIndex++;
        const id = typeof cb.id === 'string' && cb.id ? cb.id : `call_${tcIndex}`;
        const name = typeof cb.name === 'string' ? cb.name : 'unknown';
        const initialInput =
          cb.input && typeof cb.input === 'object' && !Array.isArray(cb.input)
            ? (cb.input as Record<string, unknown>)
            : {};
        const hasPopulatedInput = Object.keys(initialInput).length > 0;
        toolIds.push(id);
        activeBlocks.set(blockIndex, {
          kind: 'tool_use',
          toolCallIndex: tcIndex,
          id,
          name,
          initialInput,
          sawJsonDelta: hasPopulatedInput,
        });
        controller.enqueue(
          formatChunk({
            tool_calls: [
              {
                index: tcIndex,
                id,
                type: 'function',
                function: {
                  name,
                  arguments: hasPopulatedInput ? JSON.stringify(initialInput) : '',
                },
              },
            ],
          }),
        );
      }
      return;
    }

    if (type === 'content_block_delta') {
      ensureRoleEmitted(controller);
      const blockIndex = typeof payload.index === 'number' ? payload.index : 0;
      const delta =
        payload.delta && typeof payload.delta === 'object'
          ? (payload.delta as Record<string, unknown>)
          : {};
      const deltaType = typeof delta.type === 'string' ? delta.type : '';
      const block = activeBlocks.get(blockIndex);

      if (deltaType === 'text_delta' && typeof delta.text === 'string') {
        if (delta.text.length > 0) {
          controller.enqueue(formatChunk({ content: delta.text }));
        }
      } else if (deltaType === 'thinking_delta' && typeof delta.thinking === 'string') {
        if (block?.kind === 'thinking') {
          block.entry.thinking += delta.thinking;
        } else {
          activeBlocks.set(blockIndex, {
            kind: 'thinking',
            entry: { type: 'thinking', thinking: delta.thinking },
          });
        }
        if (delta.thinking.length > 0) {
          controller.enqueue(formatChunk({ reasoning_content: delta.thinking }));
        }
      } else if (deltaType === 'signature_delta' && typeof delta.signature === 'string') {
        if (block?.kind === 'thinking') {
          block.entry.signature = `${block.entry.signature ?? ''}${delta.signature}`;
        }
      } else if (deltaType === 'input_json_delta' && typeof delta.partial_json === 'string') {
        if (block?.kind === 'tool_use' && delta.partial_json.length > 0) {
          block.sawJsonDelta = true;
          controller.enqueue(
            formatChunk({
              tool_calls: [
                {
                  index: block.toolCallIndex,
                  function: {
                    arguments: delta.partial_json,
                  },
                },
              ],
            }),
          );
        }
      }
      return;
    }

    if (type === 'content_block_stop') {
      const blockIndex = typeof payload.index === 'number' ? payload.index : 0;
      finalizeBlock(blockIndex, controller);
      return;
    }

    if (type === 'message_delta') {
      const delta =
        payload.delta && typeof payload.delta === 'object'
          ? (payload.delta as Record<string, unknown>)
          : {};
      if (typeof delta.stop_reason === 'string') {
        stopReason = delta.stop_reason;
      }
      const usage =
        payload.usage && typeof payload.usage === 'object'
          ? (payload.usage as Record<string, unknown>)
          : {};
      if (typeof usage.output_tokens === 'number') outputTokens = usage.output_tokens;
      if (typeof usage.input_tokens === 'number') inputTokens = usage.input_tokens;
      if (typeof usage.cache_read_input_tokens === 'number') {
        cacheReadTokens = usage.cache_read_input_tokens;
      }
      if (typeof usage.cache_creation_input_tokens === 'number') {
        cacheWriteTokens = usage.cache_creation_input_tokens;
      }
      return;
    }

    if (type === 'message_stop') {
      sawMessageStop = true;
      if (activeBlocks.size > 0) {
        const openBlockCount = activeBlocks.size;
        emitStreamDiagnostic({
          type: 'stream_truncated',
          url: safeUrl,
          reason: 'message_stop_with_open_content_blocks',
          openBlockCount,
          sawMessageStop: true,
        });
        throw new Error(
          `Anthropic SSE stream received message_stop with ${openBlockCount} unclosed content block(s)`,
        );
      }
      finalizeMessage(controller);
    }
  };

  const drainLines = (
    flushRemainder: boolean,
    controller: ReadableStreamDefaultController<Uint8Array>,
  ) => {
    for (;;) {
      const nlIdx = buffer.indexOf('\n');
      if (nlIdx < 0) break;
      const rawLine = buffer.slice(0, nlIdx).replace(/\r$/, '');
      buffer = buffer.slice(nlIdx + 1);

      if (rawLine === '') {
        if (currentDataLines.length > 0) {
          const joinedData = currentDataLines.join('\n');
          const ev = currentEventType;
          currentEventType = '';
          currentDataLines = [];
          handleSseEvent(ev, joinedData, controller);
        } else {
          currentEventType = '';
        }
        continue;
      }
      if (rawLine.startsWith(':')) continue;
      if (rawLine.startsWith('event:')) {
        currentEventType = rawLine.slice('event:'.length).trim();
      } else if (rawLine.startsWith('data:')) {
        const value = rawLine.slice('data:'.length);
        currentDataLines.push(value.startsWith(' ') ? value.slice(1) : value);
      }
    }

    if (flushRemainder) {
      const tail = buffer.replace(/\r$/, '');
      buffer = '';
      if (tail.startsWith('data:')) {
        const value = tail.slice('data:'.length);
        currentDataLines.push(value.startsWith(' ') ? value.slice(1) : value);
      }
      if (currentDataLines.length > 0) {
        const joinedData = currentDataLines.join('\n');
        const ev = currentEventType;
        currentEventType = '';
        currentDataLines = [];
        handleSseEvent(ev, joinedData, controller);
      }
    }
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await readWithIdleTimeout(reader, idleTimeoutMs, {
          signal: streamOptions.signal,
          label: safeUrl,
          onTimeout: () => {
            emitStreamDiagnostic({
              type: 'stream_idle_timeout',
              url: safeUrl,
              timeoutMs: idleTimeoutMs,
            });
          },
        });
        if (done) {
          buffer += decoder.decode();
          drainLines(true, controller);
          if (!sawMessageStop || activeBlocks.size > 0) {
            const openBlockCount = activeBlocks.size;
            const reason = !sawMessageStop
              ? openBlockCount > 0
                ? 'eof_before_message_stop_with_open_blocks'
                : 'eof_before_message_stop'
              : 'eof_with_open_content_blocks';
            emitStreamDiagnostic({
              type: 'stream_truncated',
              url: safeUrl,
              reason,
              openBlockCount,
              sawMessageStop,
            });
            throw new Error(
              !sawMessageStop
                ? `Anthropic SSE stream ended prematurely before message_stop (${openBlockCount} open content block(s))`
                : `Anthropic SSE stream ended with ${openBlockCount} unclosed content block(s)`,
            );
          }
          finalizeMessage(controller);
          controller.close();
          return;
        }
        buffer += decoder.decode(value, { stream: true });
        drainLines(false, controller);
      } catch (err) {
        await reader.cancel(err).catch(() => {});
        controller.error(err);
      }
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => {});
    },
  });
}

/**
 * Creates a zero-dependency `FxFetch` bridge that intercepts `libfx` custom-provider
 * OpenAI `POST {baseUrl}/chat/completions` requests and translates seamlessly to & from
 * native Anthropic `POST {baseUrl}/messages` (SSE streaming + prompt caching + thinking + vision + tools).
 */
export function createAnthropicMessagesFetch(options: AnthropicMessagesFetchOptions): FxFetch {
  const { chatEndpoint, messagesUrl, isOfficialAnthropic } = normalizeEndpoint(options.baseUrl);
  const anthropicVersion = options.anthropicVersion ?? ANTHROPIC_API_VERSION;
  const upstream: FxFetch = ensureResilientFetch(
    options.upstreamFetch,
    options.resilientFetch,
  );
  const streamIdleTimeoutMs =
    options.streamIdleTimeoutMs !== undefined
      ? options.streamIdleTimeoutMs
      : options.resilientFetch?.streamIdleTimeoutMs ?? DEFAULT_LLM_STREAM_IDLE_TIMEOUT_MS;
  const safeMessagesUrl = sanitizeUrlForLog(messagesUrl);
  const emitDiagnostic = (event: ResilientFetchDiagnosticEvent) => {
    try {
      options.resilientFetch?.onDiagnostic?.(event);
    } catch {
      // Ignore diagnostic hook errors.
    }
  };
  const signatureCache = new ThinkingSignatureCache();

  return async (input: string, init: RequestInit = {}): Promise<Response> => {
    const method = (init.method ?? 'GET').toUpperCase();
    const endpoint = requestEndpointOf(input);
    if (method !== 'POST' || endpoint !== chatEndpoint) {
      return upstream(input, init);
    }

    const incomingHeaders = new Headers(init.headers);
    const authHeader = incomingHeaders.get('authorization') ?? '';
    const bearerMatch = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    const explicitKey =
      typeof options.apiKey === 'function' ? options.apiKey() : options.apiKey;
    const resolvedApiKey =
      incomingHeaders.get('x-api-key')?.trim() ||
      bearerMatch?.[1]?.trim() ||
      explicitKey?.trim() ||
      '';

    const openAiPayload = JSON.parse(readBodyText(init.body)) as Record<string, unknown>;
    const fallbackModel =
      typeof openAiPayload.model === 'string' ? openAiPayload.model.trim() : '';
    const translated = translateOpenAIChatToAnthropicMessages(openAiPayload, {
      signatureCache,
      isOfficialAnthropic,
      screenshotRetention: options.screenshotRetention,
    });

    const outHeaders = new Headers();
    outHeaders.set('content-type', 'application/json');
    outHeaders.set('accept', translated.stream ? 'text/event-stream' : 'application/json');
    outHeaders.set('anthropic-version', incomingHeaders.get('anthropic-version') || anthropicVersion);
    if (resolvedApiKey) {
      outHeaders.set('x-api-key', resolvedApiKey);
      if (options.sendBearerAuthorization && !isOfficialAnthropic) {
        outHeaders.set('authorization', `Bearer ${resolvedApiKey}`);
      }
    }
    const incomingBeta = incomingHeaders.get('anthropic-beta');
    if (incomingBeta) {
      outHeaders.set('anthropic-beta', incomingBeta);
    }
    if (options.extraHeaders) {
      for (const [k, v] of Object.entries(options.extraHeaders)) {
        outHeaders.set(k, v);
      }
    }

    const anthropicRes = await upstream(messagesUrl, {
      ...init,
      method: 'POST',
      headers: outHeaders,
      body: JSON.stringify(translated.body),
      redirect: 'manual',
    });

    if (anthropicRes.status !== 200 || !anthropicRes.body) {
      return anthropicRes;
    }

    const contentType = (anthropicRes.headers.get('content-type') ?? '').toLowerCase();
    if (!translated.stream || contentType.includes('application/json')) {
      let rawText = '';
      let parsedPayload: unknown;
      try {
        rawText = await anthropicRes.text();
        parsedPayload = JSON.parse(rawText);
      } catch (err) {
        const parseMessage = err instanceof Error ? err.message : String(err);
        emitDiagnostic({
          type: 'json_parse_error',
          url: safeMessagesUrl,
          status: anthropicRes.status,
          error: parseMessage,
          bodyLength: rawText.length,
        });
        return new Response(
          JSON.stringify({
            error: {
              type: 'upstream_invalid_json',
              code: 'anthropic_invalid_json',
              message: `Invalid JSON in Anthropic upstream response (HTTP ${anthropicRes.status}): ${parseMessage}`,
              upstream_status: anthropicRes.status,
              body_length: rawText.length,
            },
          }),
          {
            status: 502,
            headers: { 'content-type': 'application/json; charset=utf-8' },
          },
        );
      }
      if (
        !parsedPayload ||
        typeof parsedPayload !== 'object' ||
        Array.isArray(parsedPayload)
      ) {
        emitDiagnostic({
          type: 'json_parse_error',
          url: safeMessagesUrl,
          status: anthropicRes.status,
          error: 'Expected JSON object payload',
          bodyLength: rawText.length,
        });
        return new Response(
          JSON.stringify({
            error: {
              type: 'upstream_invalid_json',
              code: 'anthropic_invalid_json',
              message: `Invalid JSON object in Anthropic upstream response (HTTP ${anthropicRes.status})`,
              upstream_status: anthropicRes.status,
              body_length: rawText.length,
            },
          }),
          {
            status: 502,
            headers: { 'content-type': 'application/json; charset=utf-8' },
          },
        );
      }
      return translateAnthropicJsonResponse(
        parsedPayload as Record<string, unknown>,
        fallbackModel,
        signatureCache,
      );
    }

    const sseStream = translateAnthropicSseStream(
      anthropicRes.body,
      fallbackModel,
      signatureCache,
      {
        streamIdleTimeoutMs,
        signal: init.signal ?? undefined,
        urlForLog: safeMessagesUrl,
        onDiagnostic: options.resilientFetch?.onDiagnostic,
      },
    );
    return new Response(sseStream, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
      },
    });
  };
}
