import type { ControlState, ToolResponse } from '@hi0/protocol';
import {
  HI0_MCP_APP_RESOURCE_URI,
  isHi0McpAppHiddenTool,
} from './mcp-app.js';
import {
  getMcpPrompt,
  listMcpResources,
  MCP_PROMPTS,
  MCP_RESOURCE_TEMPLATES,
  readMcpResource,
} from './mcp-extensions.js';
import {
  HI0_MCP_PRESENT_RESOURCE_URI,
  HI0_MCP_PRESENT_RPC_TOOL_NAME,
  HI0_MCP_PRESENT_TOOL_NAME,
} from './mcp-present.js';
import type { LinkedHostFolder } from './space-config.js';
import type { OsUser, OsUserManager } from './users.js';
import type { GuestAppInfo, VmStatus } from './vm-driver.js';

export const MCP_DEFAULT_PROTOCOL_VERSION = '2024-11-05';

export const MCP_SERVER_INFO = {
  name: 'hi0-computer',
  version: '0.3.0',
} as const;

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
 * Classifies MCP JSON-RPC requests that are safe to execute concurrently once prior
 * mutating writes settle, keeping GUI-driving and filesystem-mutating calls serialized.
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
      toolName === 'hi0_app_frame' ||
      toolName === 'hi0_present_rpc'
    ) {
      return true;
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
 * Shared RBAC enforcement across `/api/mcp/call` and `/mcp`, executed BEFORE any
 * hidden MCP App tool (`hi0_app_frame` / `hi0_app_control` / `hi0_app_input`),
 * `hi0_present`, `hi0_present_rpc`, or standard MCP tool runs.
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
  if (user.role === 'admin') {
    return { allowed: true };
  }
  if (isHi0McpAppHiddenTool(toolName)) {
    const isReadOnlyGrantRefresh =
      toolName === 'hi0_app_control' && input?.action === 'refresh_grant';
    if (
      !isReadOnlyGrantRefresh &&
      ((user.trustLevel as string) === 'readonly' ||
        (user.permissions && user.permissions.desktopControl === false))
    ) {
      return {
        allowed: false,
        reason: `User "${user.displayName}" (${user.id}) does not have desktop control permission to invoke ${toolName}.`,
      };
    }
    return { allowed: true };
  }
  if (toolName === HI0_MCP_PRESENT_TOOL_NAME || toolName === HI0_MCP_PRESENT_RPC_TOOL_NAME) {
    if ((user.trustLevel as string) === 'readonly') {
      return {
        allowed: false,
        reason: `Read-only user "${user.displayName}" (${user.id}) cannot invoke ${toolName}.`,
      };
    }
    return { allowed: true };
  }
  return { allowed: true };
}

export function buildMcpResourcesCatalog(options: {
  apps: GuestAppInfo[];
  appResourceDescriptors?: ReadonlyArray<{
    uri: string;
    name: string;
    description: string;
    mimeType: string;
    _meta: Record<string, unknown>;
  }>;
}) {
  const baseResources = listMcpResources(options.apps);
  return {
    resources: options.appResourceDescriptors
      ? [...baseResources, ...options.appResourceDescriptors]
      : baseResources,
    resourceTemplates: MCP_RESOURCE_TEMPLATES,
  };
}

export function isMcpAppUiResourceUri(uri: string): boolean {
  return uri === HI0_MCP_APP_RESOURCE_URI || uri === HI0_MCP_PRESENT_RESOURCE_URI;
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
    installedPythonPackages: string[];
    spaceDir?: string;
    linkedFolders: LinkedHostFolder[];
    userId?: string;
    userHome?: string;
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
