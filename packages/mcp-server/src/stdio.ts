#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { DEFAULT_HI0_HUB_URL } from '@hi0/protocol';
import {
  buildMcpAppResourceDescriptors,
  buildMcpServerInstructions,
  buildToolListForClient,
  CODE_MODE_MAX_TIMEOUT_MS,
  CODE_MODE_MCP_TOOL_DEFINITIONS,
  detectMcpAppHostProfile,
  formatToolCallJsonRpcResult,
  getUnifiedMcpPrompt,
  isConcurrentReadOnlyMcpRequest,
  isLiveViewerEntrypointCall,
  listUnifiedMcpPrompts,
  MCP_APP_EXTENSION_ID,
  MCP_APP_MIME_TYPE,
  MCP_DEFAULT_PROTOCOL_VERSION,
  MCP_SERVER_INFO,
  readHi0McpAppResourceByUri,
  type McpAppHostProfile,
  type McpFormattedToolCallResult,
} from '@hi0/wland-hub';

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

let stdoutClosed = false;

function sendMessage(payload: Record<string, unknown>): void {
  if (stdoutClosed || process.stdout.destroyed || !process.stdout.writable) {
    return;
  }
  try {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED') {
      stdoutClosed = true;
      return;
    }
    throw err;
  }
}

const PRE_CONNECTION_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);

export function isPreConnectionFetchError(err: unknown): boolean {
  const seen = new Set<unknown>();
  const inspect = (node: unknown): boolean => {
    if (!node || typeof node !== 'object' || seen.has(node)) {
      return false;
    }
    seen.add(node);
    const record = node as { code?: unknown; cause?: unknown; errors?: unknown };
    if (typeof record.code === 'string' && PRE_CONNECTION_ERROR_CODES.has(record.code)) {
      return true;
    }
    if (Array.isArray(record.errors)) {
      return record.errors.length > 0 && record.errors.every((entry) => inspect(entry));
    }
    if (record.cause !== undefined) {
      return inspect(record.cause);
    }
    return false;
  };
  return inspect(err);
}

function sendResult(id: string | number | null, result: unknown): void {
  sendMessage({ jsonrpc: '2.0', id, result });
}

function sendError(id: string | number | null, code: number, message: string): void {
  sendMessage({ jsonrpc: '2.0', id, error: { code, message } });
}

function buildStdioAuthHeaders(base: Record<string, string> = {}): Record<string, string> {
  const token = (process.env.HI0_TOKEN ?? process.env.HI0_MCP_TOKEN ?? '').trim();
  if (token) {
    return { ...base, Authorization: `Bearer ${token}` };
  }
  return base;
}

const HUMAN_TAKEOVER_MAX_TIMEOUT_MS = 300_000;

export function computeStdioFetchTimeoutMs(
  toolName: string,
  args: Record<string, unknown>,
): number {
  const fromMs =
    typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs) && args.timeoutMs > 0
      ? args.timeoutMs
      : 0;
  const fromSec =
    typeof args.timeoutSeconds === 'number' &&
    Number.isFinite(args.timeoutSeconds) &&
    args.timeoutSeconds > 0
      ? Math.round(args.timeoutSeconds * 1000)
      : 0;
  const defaultWaitMs = toolName === 'human_takeover' ? 180_000 : 0;
  const requestedTimeout = Math.max(fromMs, fromSec, defaultWaitMs);
  const maxAllowed =
    Math.max(CODE_MODE_MAX_TIMEOUT_MS, HUMAN_TAKEOVER_MAX_TIMEOUT_MS) + 60_000;
  return Math.max(90_000, Math.min(Math.max(requestedTimeout + 30_000, 90_000), maxAllowed));
}

async function handleToolCall(
  hubUrl: string,
  params: Record<string, unknown> | undefined,
  clientName: string,
  userId?: string,
  sessionId?: string,
  mcpAppHostProfile: McpAppHostProfile = 'none',
  cancelSignal?: AbortSignal,
): Promise<McpFormattedToolCallResult> {
  const name = typeof params?.name === 'string' ? params.name : '';
  const args =
    params?.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
      ? (params.arguments as Record<string, unknown>)
      : {};

  if (!name) {
    return {
      isError: true,
      content: [{ type: 'text', text: JSON.stringify({ ok: false, error: 'Tool name is required' }) }],
    };
  }

  const fetchTimeoutMs = computeStdioFetchTimeoutMs(name, args);
  const timeoutSignal = AbortSignal.timeout(fetchTimeoutMs);
  const requestSignal = cancelSignal
    ? AbortSignal.any([cancelSignal, timeoutSignal])
    : timeoutSignal;

  try {
    const idempotencyKey = randomUUID();
    const headers = buildStdioAuthHeaders({
      'Content-Type': 'application/json',
      'X-Hi0-Client': clientName,
      'X-Hi0-Idempotency-Key': idempotencyKey,
    });
    if (userId) {
      headers['X-Hi0-User'] = userId;
    }
    if (sessionId) {
      headers['Mcp-Session-Id'] = sessionId;
    }
    if (mcpAppHostProfile !== 'none') {
      headers['X-Hi0-Mcp-Apps'] = mcpAppHostProfile;
    }
    const fetchOnce = () =>
      fetch(`${hubUrl}/api/mcp/call`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ tool: name, input: args }),
        signal: requestSignal,
      });

    const isReadOnlyToolCall = isConcurrentReadOnlyMcpRequest({
      method: 'tools/call',
      params: { name, arguments: args },
    });

    let res: Response;
    try {
      res = await fetchOnce();
    } catch (firstErr) {
      const canRetry = isReadOnlyToolCall || isPreConnectionFetchError(firstErr);
      if (cancelSignal?.aborted || requestSignal.aborted || !canRetry) {
        throw firstErr;
      }
      await new Promise((resolve) => setTimeout(resolve, 400));
      if (cancelSignal?.aborted || requestSignal.aborted) {
        throw firstErr;
      }
      res = await fetchOnce();
    }

    const rawText = await res.text();
    let parsedBody: Record<string, unknown> | null = null;
    if (rawText.trim()) {
      try {
        const parsed = JSON.parse(rawText) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          parsedBody = parsed as Record<string, unknown>;
        }
      } catch {
        parsedBody = null;
      }
    }

    if (!parsedBody) {
      if (res.status === 401 || res.status === 403) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: false,
                error: {
                  code: 'UNAUTHORIZED',
                  message: `Hi0 Hub rejected MCP credentials (HTTP ${res.status}). Reconnect or update config in Hi0 Settings -> AI Apps.`,
                },
              }),
            },
          ],
        };
      }
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: false,
              error: {
                code: 'INTERNAL_ERROR',
                message: `Hi0 Hub returned HTTP ${res.status} with non-JSON response.`,
              },
            }),
          },
        ],
      };
    }

    return formatToolCallJsonRpcResult(name, parsedBody);
  } catch (err) {
    if (cancelSignal?.aborted) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: false,
              error: { code: 'CANCELLED', message: 'MCP tool call cancelled by client.' },
            }),
          },
        ],
      };
    }
    if (isLiveViewerEntrypointCall(name, args)) {
      const offlinePayload = {
        ok: false,
        offline: true,
        mode: 'live_viewer',
        message: 'Hi0 Computer is not running.',
      };
      return {
        isError: false,
        content: [{ type: 'text', text: JSON.stringify(offlinePayload) }],
        structuredContent: offlinePayload,
      };
    }
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            ok: false,
            error: {
              code: 'INTERNAL_ERROR',
              message: `Failed to reach Hi0 Hub (${hubUrl}): ${(err as Error).message}`,
            },
          }),
        },
      ],
    };
  }
}

function isOutOfBandStdioRequest(msg: JsonRpcRequest): boolean {
  const method = msg.method ?? '';
  if (
    method === 'ping' ||
    method === 'tools/list' ||
    method === 'resources/list' ||
    method === 'resources/templates/list' ||
    method === 'resources/read' ||
    method === 'prompts/list' ||
    method === 'prompts/get' ||
    method.startsWith('notifications/')
  ) {
    return true;
  }
  if (method === 'tools/call') {
    const toolName = typeof msg.params?.name === 'string' ? msg.params.name : '';
    if (toolName === 'human_takeover') {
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
  }
  return false;
}

export function startMcpStdioServer(hubUrl = process.env.HI0_HUB_URL ?? DEFAULT_HI0_HUB_URL): void {
  stdoutClosed = false;
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let writeChain = Promise.resolve();
  const explicitUser = (process.env.HI0_USER ?? '').trim().slice(0, 64);
  let clientName = explicitUser || 'mcp-stdio';
  const stdioSessionId = `stdio_${randomUUID().slice(0, 12)}`;
  let mcpAppHostProfile: McpAppHostProfile = 'none';
  const inFlightRequests = new Map<string, AbortController>();
  let transportShutDown = false;

  const shutdownTransport = (reason: string, closeReadline: boolean): void => {
    stdoutClosed = true;
    if (transportShutDown) {
      return;
    }
    transportShutDown = true;
    for (const ctrl of inFlightRequests.values()) {
      if (!ctrl.signal.aborted) {
        ctrl.abort(new Error(reason));
      }
    }
    inFlightRequests.clear();
    if (closeReadline) {
      rl.close();
    }
  };

  const onStdoutError = (err: NodeJS.ErrnoException): void => {
    const code = err?.code;
    if (code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED') {
      shutdownTransport(`MCP stdio stdout closed (${code})`, true);
      return;
    }
    try {
      process.stderr.write(
        `[hi0-mcp] Unexpected stdout error: ${err?.stack ?? err?.message ?? String(err)}\n`,
      );
    } catch {
      // Ignore stderr write failures during shutdown
    }
    shutdownTransport(`MCP stdio stdout error (${code ?? 'UNKNOWN'})`, true);
  };

  process.stdout.on('error', onStdoutError);

  const dispatchMessage = async (msg: JsonRpcRequest): Promise<void> => {
    const id = msg.id !== undefined ? msg.id : null;
    const hasId = msg.id !== undefined;
    const method = msg.method ?? '';

    if (method === 'notifications/cancelled') {
      const reqId = msg.params?.requestId;
      if (reqId !== undefined && reqId !== null) {
        const ctrl = inFlightRequests.get(String(reqId));
        if (ctrl && !ctrl.signal.aborted) {
          ctrl.abort(new Error('MCP request cancelled by client'));
        }
      }
      return;
    }

    if (method.startsWith('notifications/')) {
      return;
    }

    if (method === 'initialize') {
      const clientVersion =
        typeof msg.params?.protocolVersion === 'string'
          ? msg.params.protocolVersion
          : MCP_DEFAULT_PROTOCOL_VERSION;
      const info = msg.params?.clientInfo as { name?: unknown } | undefined;
      if (typeof info?.name === 'string' && info.name.trim()) {
        clientName = info.name.trim().slice(0, 64);
      }
      mcpAppHostProfile = detectMcpAppHostProfile(msg.params);
      const supportsMcpApps = mcpAppHostProfile !== 'none';
      sendResult(id, {
        protocolVersion: clientVersion,
        capabilities: {
          tools: {},
          resources: {},
          prompts: {},
          ...(supportsMcpApps
            ? { extensions: { [MCP_APP_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] } } }
            : {}),
        },
        serverInfo: MCP_SERVER_INFO,
        instructions: buildMcpServerInstructions({
          userId: explicitUser || clientName,
        }),
      });
      return;
    }

    if (method === 'ping') {
      if (hasId) sendResult(id, {});
      return;
    }

    if (method === 'tools/list') {
      sendResult(id, {
        tools: buildToolListForClient(CODE_MODE_MCP_TOOL_DEFINITIONS, mcpAppHostProfile),
      });
      return;
    }

    if (method === 'resources/list') {
      try {
        const res = await fetch(`${hubUrl}/api/mcp/resources`, {
          headers: buildStdioAuthHeaders(),
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) {
          throw new Error(`Hub returned HTTP ${res.status}`);
        }
        const data = (await res.json()) as { resources?: unknown[] };
        if (hasId) sendResult(id, { resources: Array.isArray(data.resources) ? data.resources : [] });
      } catch {
        // Hub is offline or restarting: still expose the bundled Live Desktop MCP App UI
        // so the sidebar renders its clean "Hi0 Computer is not running" screen + auto-retry.
        if (hasId) sendResult(id, { resources: buildMcpAppResourceDescriptors(hubUrl) });
      }
      return;
    }

    if (method === 'resources/templates/list') {
      try {
        const res = await fetch(`${hubUrl}/api/mcp/resources`, {
          headers: buildStdioAuthHeaders(),
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) {
          throw new Error(`Hub returned HTTP ${res.status}`);
        }
        const data = (await res.json()) as { resourceTemplates?: unknown[] };
        if (hasId) {
          sendResult(id, {
            resourceTemplates: Array.isArray(data.resourceTemplates) ? data.resourceTemplates : [],
          });
        }
      } catch {
        if (hasId) {
          sendResult(id, { resourceTemplates: [] });
        }
      }
      return;
    }

    if (method === 'resources/read') {
      const uri = typeof msg.params?.uri === 'string' ? msg.params.uri : '';
      try {
        const headers = buildStdioAuthHeaders({ 'Content-Type': 'application/json' });
        if (explicitUser || clientName) headers['X-Hi0-User'] = explicitUser || clientName;
        const res = await fetch(`${hubUrl}/api/mcp/resources/read`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ uri }),
          signal: AbortSignal.timeout(15_000),
        });
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          contents?: unknown[];
          error?: string;
        };
        if (!res.ok || !data.ok || !Array.isArray(data.contents)) {
          if (res.status >= 500) {
            const fallback = readHi0McpAppResourceByUri(uri, hubUrl);
            if (fallback) {
              if (hasId) sendResult(id, { contents: fallback.contents });
              return;
            }
          }
          if (hasId) sendError(id, -32002, data.error ?? `Resource not found: ${uri}`);
          return;
        }
        if (hasId) sendResult(id, { contents: data.contents });
      } catch (err) {
        const fallback = readHi0McpAppResourceByUri(uri, hubUrl);
        if (fallback) {
          if (hasId) sendResult(id, { contents: fallback.contents });
          return;
        }
        if (hasId) sendError(id, -32603, `Failed to read resource: ${(err as Error).message}`);
      }
      return;
    }

    if (method === 'prompts/list') {
      try {
        const res = await fetch(`${hubUrl}/api/mcp/prompts`, {
          headers: buildStdioAuthHeaders(),
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) {
          throw new Error(`Hub returned HTTP ${res.status}`);
        }
        const data = (await res.json()) as { prompts?: unknown[] };
        if (hasId) sendResult(id, { prompts: Array.isArray(data.prompts) ? data.prompts : [] });
      } catch {
        if (hasId) sendResult(id, { prompts: listUnifiedMcpPrompts() });
      }
      return;
    }

    if (method === 'prompts/get') {
      const name = typeof msg.params?.name === 'string' ? msg.params.name : '';
      const promptArgs =
        msg.params?.arguments &&
        typeof msg.params.arguments === 'object' &&
        !Array.isArray(msg.params.arguments)
          ? (msg.params.arguments as Record<string, unknown>)
          : {};
      try {
        const res = await fetch(`${hubUrl}/api/mcp/prompts/get`, {
          method: 'POST',
          headers: buildStdioAuthHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ name, arguments: promptArgs }),
          signal: AbortSignal.timeout(10_000),
        });
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          description?: string;
          messages?: unknown[];
          error?: string;
        };
        if (!res.ok || !data.ok || !Array.isArray(data.messages)) {
          if (hasId) sendError(id, -32602, data.error ?? `Prompt not found: ${name}`);
          return;
        }
        if (hasId) {
          sendResult(id, {
            description: data.description ?? '',
            messages: data.messages,
          });
        }
      } catch {
        const fallback = getUnifiedMcpPrompt(name, promptArgs);
        if (fallback) {
          if (hasId) {
            sendResult(id, {
              description: fallback.description ?? '',
              messages: fallback.messages,
            });
          }
          return;
        }
        if (hasId) sendError(id, -32602, `Prompt not found: ${name}`);
      }
      return;
    }

    if (method === 'tools/call') {
      const reqKey = hasId && id !== null ? String(id) : null;
      const cancelController = new AbortController();
      if (reqKey) {
        inFlightRequests.set(reqKey, cancelController);
      }
      try {
        const result = await handleToolCall(
          hubUrl,
          msg.params,
          clientName,
          explicitUser || clientName,
          stdioSessionId,
          mcpAppHostProfile,
          cancelController.signal,
        );
        if (hasId && !cancelController.signal.aborted) {
          sendResult(id, result);
        }
      } finally {
        if (reqKey && inFlightRequests.get(reqKey) === cancelController) {
          inFlightRequests.delete(reqKey);
        }
      }
      return;
    }

    if (hasId) {
      sendError(id, -32601, `Method not found: ${method}`);
    }
  };

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let msg: JsonRpcRequest;
    try {
      msg = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      sendError(null, -32700, 'Parse error');
      return;
    }

    if (!msg.method) {
      return;
    }

    const safeDispatch = () =>
      dispatchMessage(msg).catch((err) => {
        if (msg.id !== undefined) {
          sendError(msg.id, -32603, `Internal error: ${(err as Error)?.message ?? String(err)}`);
        }
      });

    if (isOutOfBandStdioRequest(msg)) {
      void safeDispatch();
    } else if (isConcurrentReadOnlyMcpRequest(msg)) {
      const barrier = writeChain;
      void barrier.then(safeDispatch).catch(() => {});
    } else {
      writeChain = writeChain.then(safeDispatch).catch(() => {});
    }
  });

  rl.on('close', () => {
    process.stdout.off('error', onStdoutError);
    shutdownTransport('MCP stdio transport closed', false);
  });
}

const isEntrypoint =
  typeof process.argv[1] === 'string' &&
  /(?:^|[\\/])stdio\.(?:js|ts)$/i.test(process.argv[1]);

if (isEntrypoint) {
  startMcpStdioServer();
}
