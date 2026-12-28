import {
  parseStrictControlJson,
  type ControlState,
  type ToolResponse,
} from '@hi0/protocol';
import { HI0_MCP_APP_RESOURCE_URI } from './mcp-app.js';
import {
  getMcpPrompt,
  listMcpResources,
  MCP_PROMPTS,
  MCP_RESOURCE_TEMPLATES,
  readMcpResource,
} from './mcp-extensions.js';
import type { LinkedHostFolder } from './space-config.js';
import type { OsUser, OsUserManager } from './users.js';
import type { GuestAppInfo, VmStatus } from './vm-driver.js';

export const MCP_DEFAULT_PROTOCOL_VERSION = '2024-11-05';

export const MCP_SERVER_INFO = {
  name: 'hi0-computer',
  version: '0.4.0',
} as const;

const SAFE_MCP_SERVER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function isValidMcpServerName(name: string): boolean {
  return SAFE_MCP_SERVER_NAME_RE.test(name.trim());
}

/**
 * Strictly parse raw JSON-RPC / MCP control payloads (rejects duplicate keys,
 * case-colliding security keys, NUL bytes, and deep nesting prior to JSON.parse).
 */
export function parseStrictMcpJsonRpc(
  raw: string,
  opts?: { maxBytes?: number; maxDepth?: number },
): Record<string, unknown> {
  return parseStrictControlJson<Record<string, unknown>>(raw, {
    maxBytes: opts?.maxBytes,
    maxDepth: opts?.maxDepth,
    requireObject: true,
  });
}

export interface McpFormattedToolCallResult {
  isError: boolean;
  content: Array<Record<string, unknown>>;
  structuredContent?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

export interface McpToolCallEnvelopeLike {
  ok?: boolean;
  data?: Record<string, unknown> | unknown;
  _meta?: Record<string, unknown>;
  mcpAppResult?: McpFormattedToolCallResult;
  [key: string]: unknown;
}

/**
 * Shared JSON-RPC `tools/call` payload formatter across Streamable HTTP (`/mcp`),
 * REST (`/api/mcp/call`), and `packages/mcp-server/src/stdio.ts`.
 *
 * Strips transport-only `_meta` before serializing model-visible content text while
 * preserving `_meta` on the top-level MCP tool result, and extracts inline base64
 * screenshots/images into native MCP `image` content blocks.
 */
export function formatToolCallJsonRpcResult(
  toolName: string,
  rawResult: ToolResponse<unknown> | McpToolCallEnvelopeLike,
): McpFormattedToolCallResult {
  const envelope = rawResult as McpToolCallEnvelopeLike;
  if (envelope.mcpAppResult && typeof envelope.mcpAppResult === 'object') {
    return envelope.mcpAppResult;
  }

  const resultMeta =
    envelope._meta && typeof envelope._meta === 'object' && !Array.isArray(envelope._meta)
      ? envelope._meta
      : undefined;

  const cleanBody: Record<string, unknown> = { ...envelope };
  delete cleanBody._meta;

  const dataObj =
    envelope.data && typeof envelope.data === 'object' && !Array.isArray(envelope.data)
      ? (envelope.data as Record<string, unknown>)
      : null;

  if (
    toolName === 'hi0_artifact_check' &&
    dataObj &&
    (Array.isArray(dataObj.screenshots) || typeof dataObj.screenshotBase64 === 'string')
  ) {
    const imageBlocks: Array<Record<string, unknown>> = [];
    if (Array.isArray(dataObj.screenshots)) {
      for (const item of dataObj.screenshots) {
        if (
          item &&
          typeof item === 'object' &&
          typeof (item as { data?: unknown }).data === 'string' &&
          (item as { data: string }).data.length > 0
        ) {
          imageBlocks.push({
            type: 'image',
            data: (item as { data: string }).data,
            mimeType:
              typeof (item as { mimeType?: unknown }).mimeType === 'string'
                ? (item as { mimeType: string }).mimeType
                : 'image/png',
          });
        }
      }
    } else if (typeof dataObj.screenshotBase64 === 'string' && dataObj.screenshotBase64.length > 0) {
      imageBlocks.push({
        type: 'image',
        data: dataObj.screenshotBase64,
        mimeType:
          typeof dataObj.screenshotMimeType === 'string' ? dataObj.screenshotMimeType : 'image/png',
      });
    }
    if (imageBlocks.length > 0) {
      const sanitizedData = { ...dataObj };
      delete sanitizedData.screenshots;
      delete sanitizedData.screenshotBase64;
      delete sanitizedData.screenshotMimeType;
      return {
        isError: !envelope.ok,
        content: [
          ...imageBlocks,
          { type: 'text', text: JSON.stringify({ ...cleanBody, data: sanitizedData }) },
        ],
        ...(resultMeta ? { _meta: resultMeta } : {}),
      };
    }
  }

  if (
    envelope.ok &&
    toolName === 'hi0_execute' &&
    dataObj &&
    typeof dataObj.screenshotBase64 === 'string'
  ) {
    const imageBase64 = dataObj.screenshotBase64;
    const mimeType =
      typeof dataObj.screenshotMimeType === 'string' ? dataObj.screenshotMimeType : 'image/png';
    const sanitizedData = { ...dataObj };
    delete sanitizedData.screenshotBase64;
    delete sanitizedData.screenshotMimeType;
    return {
      isError: false,
      content: [
        { type: 'image', data: imageBase64, mimeType },
        { type: 'text', text: JSON.stringify({ ...cleanBody, data: sanitizedData }) },
      ],
      ...(resultMeta ? { _meta: resultMeta } : {}),
    };
  }

  const isImagePayload =
    Boolean(envelope.ok) &&
    dataObj !== null &&
    typeof dataObj.dataBase64 === 'string' &&
    (toolName === 'ui_screenshot' ||
      toolName === 'hi0_screenshot' ||
      (toolName === 'workspace_files' && dataObj.kind === 'image') ||
      (typeof dataObj.mimeType === 'string' && dataObj.mimeType.startsWith('image/')));

  if (isImagePayload && dataObj && typeof dataObj.dataBase64 === 'string') {
    const imageBase64 = dataObj.dataBase64;
    const mimeType = typeof dataObj.mimeType === 'string' ? dataObj.mimeType : 'image/png';
    const sanitizedData = { ...dataObj };
    delete sanitizedData.dataBase64;
    return {
      isError: false,
      content: [
        { type: 'image', data: imageBase64, mimeType },
        { type: 'text', text: JSON.stringify({ ...cleanBody, data: sanitizedData }) },
      ],
      ...(resultMeta ? { _meta: resultMeta } : {}),
    };
  }

  return {
    isError: !envelope.ok,
    content: [{ type: 'text', text: JSON.stringify(cleanBody) }],
    ...(resultMeta ? { _meta: resultMeta } : {}),
  };
}

/**
 * Classifies MCP JSON-RPC requests that are safe to execute concurrently with in-flight
 * mutating writes, keeping GUI-driving and filesystem-mutating calls serialized.
 */
export function isConcurrentReadOnlyMcpRequest(msg: {
  method?: string;
  params?: Record<string, unknown>;
}): boolean {
  const method = msg.method ?? '';
  if (
    method === 'ping' ||
    method === 'tools/list' ||
    method === 'resources/list' ||
    method === 'resources/templates/list' ||
    method === 'resources/read' ||
    method === 'prompts/list' ||
    method === 'prompts/get'
  ) {
    return true;
  }
  if (method === 'tools/call') {
    const toolName = typeof msg.params?.name === 'string' ? msg.params.name : '';
    if (
      toolName === 'app_list' ||
      toolName === 'hi0_search' ||
      toolName === 'ui_observe' ||
      toolName === 'ui_screenshot' ||
      toolName === 'hi0_screenshot' ||
      toolName === 'hi0_artifact_read' ||
      toolName === 'hi0_artifact_check'
    ) {
      return true;
    }
    if (toolName === 'hi0_artifact_data') {
      const args =
        msg.params?.arguments && typeof msg.params.arguments === 'object'
          ? (msg.params.arguments as Record<string, unknown>)
          : {};
      const op = typeof args.op === 'string' ? args.op : '';
      return op === 'get' || op === 'list' || op === 'query' || op === 'stats';
    }
    if (toolName === 'hi0_execute') {
      const args =
        msg.params?.arguments && typeof msg.params.arguments === 'object'
          ? (msg.params.arguments as Record<string, unknown>)
          : {};
      if (args.code === undefined || (typeof args.code === 'string' && !args.code.trim())) {
        return true;
      }
    }
    if (toolName === 'workspace_files') {
      const args =
        msg.params?.arguments && typeof msg.params.arguments === 'object'
          ? (msg.params.arguments as Record<string, unknown>)
          : {};
      const act = typeof args.action === 'string' ? args.action : 'list';
      return act === 'list' || act === 'read' || act === 'stat' || act === 'resolve_host_path';
    }
  }
  return false;
}

/**
 * Classifies MCP JSON-RPC requests that can dispatch concurrently off the stdio
 * `writeChain` queue. Includes all read-only requests plus `hi0_execute` (whose
 * nested desktop-mutating steps remain guarded server-side by Hub `InputArbiter`),
 * while keeping single-step GUI-driving and filesystem-mutating tools serialized.
 */
export function isConcurrentDispatchMcpRequest(msg: {
  method?: string;
  params?: Record<string, unknown>;
}): boolean {
  if (isConcurrentReadOnlyMcpRequest(msg)) {
    return true;
  }
  if (msg.method === 'tools/call') {
    const toolName = typeof msg.params?.name === 'string' ? msg.params.name : '';
    if (toolName === 'hi0_execute') {
      return true;
    }
  }
  return false;
}

/**
 * Shared RBAC enforcement across `/api/mcp/call` and `/mcp`.
 */
export function checkMcpToolRbac(
  osUsers: { checkToolAccess?: OsUserManager['checkToolAccess'] },
  user: OsUser,
  toolName: string,
  input: Record<string, unknown>,
): { allowed: boolean; reason?: string } {
  if (!user.enabled) {
    return {
      allowed: false,
      reason: `Agent user "${user.displayName}" is disabled in Hi0.`,
    };
  }
  if (osUsers.checkToolAccess) {
    const base = osUsers.checkToolAccess(user, toolName, input);
    if (!base.allowed) {
      return base;
    }
  }
  return { allowed: true };
}

export function buildMcpResourcesCatalog(
  options: {
    apps?: GuestAppInfo[];
    appResourceDescriptors?: ReadonlyArray<{
      uri: string;
      name: string;
      description: string;
      mimeType: string;
      _meta: Record<string, unknown>;
    }>;
  } = {},
) {
  const baseResources = listMcpResources(options.apps);
  return {
    resources: options.appResourceDescriptors
      ? [...baseResources, ...options.appResourceDescriptors]
      : baseResources,
    resourceTemplates: MCP_RESOURCE_TEMPLATES,
  };
}

export function isMcpAppUiResourceUri(uri: string): boolean {
  return uri === HI0_MCP_APP_RESOURCE_URI;
}

export function readUnifiedMcpResource(
  uri: string,
  ctx: {
    controlState: ControlState;
    controlLocked: boolean;
    epoch: number;
    vmRunning: boolean;
    waylandReady: boolean;
    resources?: VmStatus['resources'] | null;
    apps: GuestAppInfo[];
    spaceDir?: string;
    linkedFolders: LinkedHostFolder[];
    userId?: string;
  },
) {
  return readMcpResource(uri, ctx);
}

export function listUnifiedMcpPrompts() {
  return MCP_PROMPTS;
}

export function getUnifiedMcpPrompt(name: string, args: Record<string, unknown>) {
  return getMcpPrompt(name, args);
}
