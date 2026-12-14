import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  ALL_MCP_TOOL_NAMES,
  type McpToolName,
  type ToolResponse,
} from '@hi0/protocol';
import { getCodeModeInstructions } from '../code-mode-mcp.js';
import type { HostDockerRelayManager } from '../docker-relay.js';
import type { HarnessRootInput, HostFsRelayManager } from '../hostfs-relay.js';
import type { InputArbiter } from '../arbiter.js';
import {
  buildToolListForClient,
  detectMcpAppHostProfile,
  HI0_MCP_APP_RESOURCE_URI,
  isHi0McpAppHiddenTool,
  isHi0McpAppViewToolForHost,
  isLiveViewerEntrypointCall,
  MCP_APP_EXTENSION_ID,
  MCP_APP_MIME_TYPE,
  supportsLiveViewerEntrypoint,
  type Hi0McpAppHiddenToolName,
  type McpAppHostProfile,
  type McpViewerMeta,
} from '../mcp-app.js';
import {
  HI0_MCP_PRESENT_RESOURCE_URI,
  HI0_MCP_PRESENT_RPC_TOOL_NAME,
  HI0_MCP_PRESENT_TOOL_NAME,
  isStudioAppsEnabled,
} from '../mcp-present.js';
import { HI0_BEHAVIOR_CHARTER } from '../mcp-behavior.js';
import {
  HI0_AGENT_PROACTIVE_GUIDE,
  HI0_PURE_WAYLAND_POLICY_NOTE,
} from '../mcp-extensions.js';
import {
  buildMcpResourcesCatalog,
  checkMcpToolRbac,
  formatToolCallJsonRpcResult,
  getUnifiedMcpPrompt,
  isMcpAppUiResourceUri,
  listUnifiedMcpPrompts,
  MCP_DEFAULT_PROTOCOL_VERSION,
  MCP_SERVER_INFO,
  readUnifiedMcpResource,
} from '../mcp-protocol-core.js';
import type { McpToolSchemaDescriptor } from '../mcp-runtime.js';
import type { LinkedHostFolder } from '../space-config.js';
import type { VisualTraceRecorder } from '../trace-recorder.js';
import type { OsUser, OsUserManager } from '../users.js';
import type { VmStatus } from '../vm-driver.js';

interface HttpMcpSessionMeta {
  clientName: string;
  userId: string;
  logicalSessionId?: string;
  mcpAppHostProfile?: McpAppHostProfile;
}

export interface McpHttpRouteDeps {
  demoMode: boolean;
  enableStudioApps?: boolean;
  mcpToolMode: 'code' | 'legacy';
  getActivePort: () => number;
  maxSessions?: number;
  mcpApp?: {
    buildViewerMeta: (sessionKey: string, userId: string) => McpViewerMeta;
    buildResourceDescriptors: () => Array<{
      uri: string;
      name: string;
      description: string;
      mimeType: string;
      _meta: Record<string, unknown>;
    }>;
    readAppResource: (uri: string) => {
      contents: Array<{
        uri: string;
        mimeType: string;
        text: string;
        _meta: Record<string, unknown>;
      }>;
    } | null;
    handleEntrypointLaunch: (ctx: { sessionKey: string; userId: string }) => Promise<{
      isError: boolean;
      content: Array<Record<string, unknown>>;
      structuredContent: Record<string, unknown>;
      _meta?: Record<string, unknown>;
    }>;
    handleHiddenToolCall: (
      toolName: Hi0McpAppHiddenToolName,
      args: Record<string, unknown>,
      ctx: { sessionKey: string; userId: string },
    ) => Promise<{
      isError: boolean;
      content: Array<Record<string, unknown>>;
      structuredContent: Record<string, unknown>;
      _meta?: Record<string, unknown>;
    }>;
    handlePresentToolCall?: (
      args: Record<string, unknown>,
      ctx: { sessionKey: string; userId: string; resourceUri?: string },
    ) => Promise<{
      isError: boolean;
      content: Array<Record<string, unknown>>;
      structuredContent: Record<string, unknown>;
      _meta?: Record<string, unknown>;
    }>;
    handlePresentRpcToolCall?: (
      args: Record<string, unknown>,
      ctx?: { userId?: string; sessionKey?: string },
    ) => Promise<{
      isError: boolean;
      content: Array<Record<string, unknown>>;
      structuredContent: Record<string, unknown>;
      _meta?: Record<string, unknown>;
    }>;
    revokeSession: (sessionKey: string) => void;
  };
  osUsers: Pick<
    OsUserManager,
    'resolveByToken' | 'resolveOrCreate' | 'resolveExisting' | 'touch' | 'get' | 'containerHomePath'
  > & {
    checkToolAccess?: OsUserManager['checkToolAccess'];
  };
  hostFsRelay: Pick<HostFsRelayManager, 'clearSessionRoots' | 'setSessionRoots' | 'getSessionRoots'>;
  traceRecorder: Pick<VisualTraceRecorder, 'endSessionBucket'>;
  dockerRelay: Pick<HostDockerRelayManager, 'getStatus'>;
  arbiter: Pick<InputArbiter, 'getSnapshot'>;
  vm?: {
    status: () => Promise<VmStatus>;
    getEnvironment?: () => Promise<Record<string, unknown>>;
  };
  workspaceDir?: string;
  getCurrentSpaceState: () => { spaceDir?: string; linkedFolders: LinkedHostFolder[] };
  activeMcpToolDefinitions: readonly McpToolSchemaDescriptor[];
  readJsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  sendJson: (res: ServerResponse, status: number, payload: unknown) => void;
  extractBearerToken: (req: IncomingMessage, url: URL) => string | undefined;
  enforceSingleDemoAgent: (userId: string) => void;
  filterApprovedHarnessRoots: (roots: HarnessRootInput[]) => HarnessRootInput[];
  recordMcpClient: (clientName: string) => void;
  recordPresentActivity?: (meta: {
    client: string;
    userId: string;
    sessionId?: string;
    args: Record<string, unknown>;
    ok: boolean;
    elapsedMs: number;
    errorMessage?: string;
    resultPreview?: string;
  }) => void;
  touchExternalAgentIdleTimer: () => void;
  extractEnvPythonPackages: (envInfo: Record<string, unknown> | null) => Array<{ name: string }>;
  runMcpTool: (
    tool: McpToolName,
    args: Record<string, unknown>,
    ctx: { client: string; userId: string; token?: string; sessionId?: string },
  ) => Promise<ToolResponse<unknown>>;
}

function collectDeclaredHttpRoots(
  req: IncomingMessage,
  url: URL,
  params: Record<string, unknown>,
): HarnessRootInput[] {
  const declaredHttpRoots: HarnessRootInput[] = [];
  for (const qRoot of url.searchParams.getAll('root')) {
    if (qRoot.trim()) declaredHttpRoots.push({ uri: qRoot.trim() });
  }
  const hdrRoots =
    typeof req.headers['x-hi0-roots'] === 'string' ? req.headers['x-hi0-roots'].trim() : '';
  if (hdrRoots) {
    for (const part of hdrRoots.split(process.platform === 'win32' ? ';' : ',')) {
      if (part.trim()) declaredHttpRoots.push({ uri: part.trim() });
    }
  }
  const metaObj =
    params._meta && typeof params._meta === 'object'
      ? (params._meta as { roots?: unknown })
      : null;
  if (metaObj && Array.isArray(metaObj.roots)) {
    for (const item of metaObj.roots) {
      if (typeof item === 'string' && item.trim()) {
        declaredHttpRoots.push({ uri: item.trim() });
      } else if (item && typeof item === 'object') {
        declaredHttpRoots.push(item as HarnessRootInput);
      }
    }
  }
  return declaredHttpRoots;
}

/**
 * Streamable HTTP MCP route handler (`GET /mcp`, `DELETE /mcp`, `POST /mcp`).
 * Owns its bounded HTTP MCP session table and speaks JSON-RPC 2.0 over HTTP.
 */
export function createMcpHttpRouteHandler(deps: McpHttpRouteDeps) {
  const maxHttpMcpSessions = deps.maxSessions ?? 500;
  const httpMcpSessions = new Map<string, HttpMcpSessionMeta>();

  async function handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<boolean> {
    if (url.pathname !== '/mcp') {
      return false;
    }

    if (req.method === 'GET') {
      res.writeHead(405, { Allow: 'POST, DELETE' });
      res.end();
      return true;
    }

    if (req.method === 'DELETE') {
      const sessionHeader = req.headers['mcp-session-id'];
      const sid = typeof sessionHeader === 'string' ? sessionHeader.trim() : '';
      if (sid) {
        const meta = httpMcpSessions.get(sid);
        httpMcpSessions.delete(sid);
        deps.mcpApp?.revokeSession(sid);
        deps.hostFsRelay.clearSessionRoots(sid);
        // When a client passes a durable logical session ID (x-hi0-session-id / ?sessionId=),
        // closing a single per-step HTTP transport must NOT fragment the logical session trace.
        if (!meta?.logicalSessionId) {
          deps.traceRecorder.endSessionBucket(sid);
        }
      }
      res.writeHead(204);
      res.end();
      return true;
    }

    if (req.method !== 'POST') {
      return false;
    }

    try {
      const body = await deps.readJsonBody(req);
      const id = body.id !== undefined ? body.id : null;
      const hasId = body.id !== undefined;
      const method = typeof body.method === 'string' ? body.method : '';
      const params =
        body.params && typeof body.params === 'object' && !Array.isArray(body.params)
          ? (body.params as Record<string, unknown>)
          : {};

      const sessionHeader = req.headers['mcp-session-id'];
      let sessionId = typeof sessionHeader === 'string' ? sessionHeader.trim() : '';
      const logicalSessionId =
        (url.searchParams.get('sessionId') ?? '').trim() ||
        (typeof req.headers['x-hi0-session-id'] === 'string'
          ? req.headers['x-hi0-session-id'].trim()
          : '');
      const queryUser = (url.searchParams.get('user') ?? '').trim();
      const headerUser =
        typeof req.headers['x-hi0-user'] === 'string' ? req.headers['x-hi0-user'].trim() : '';
      const explicitClient =
        typeof req.headers['x-hi0-client'] === 'string' ? req.headers['x-hi0-client'].trim() : '';

      if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
        res.writeHead(202);
        res.end();
        return true;
      }

      // Gracefully re-adopt unknown/post-restart Mcp-Session-Id headers instead of returning
      // HTTP 404, because several real-world HTTP MCP clients (e.g. Grok Bot) do not
      // automatically re-run `initialize` on 404 and instead get stuck reporting expired sessions.

      if (method === 'initialize') {
        const clientVersion =
          typeof params.protocolVersion === 'string'
            ? params.protocolVersion
            : MCP_DEFAULT_PROTOCOL_VERSION;
        const info = params.clientInfo as { name?: unknown } | undefined;
        const bearerToken = deps.extractBearerToken(req, url);
        const tokenUser = bearerToken ? deps.osUsers.resolveByToken(bearerToken) : null;
        if (bearerToken && !tokenUser) {
          deps.sendJson(res, 403, {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32001,
              message: 'Invalid or revoked Hi0 Bearer token.',
            },
          });
          return true;
        }
        const rawIdentity =
          queryUser ||
          headerUser ||
          (typeof info?.name === 'string' && info.name.trim()) ||
          explicitClient ||
          'mcp-http';
        const resolvedUser =
          tokenUser ??
          (deps.demoMode
            ? deps.osUsers.resolveOrCreate(rawIdentity, 'mcp-host')
            : deps.osUsers.resolveExisting(rawIdentity));
        if (!resolvedUser) {
          deps.sendJson(res, 403, {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32001,
              message: `Agent user "${rawIdentity}" is not registered in Hi0. Complete human-confirmed connection setup in Hi0 first.`,
            },
          });
          return true;
        }
        if (!resolvedUser.enabled) {
          deps.sendJson(res, 403, {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32001,
              message: `Agent user "${resolvedUser.displayName}" is disabled in Hi0.`,
            },
          });
          return true;
        }
        if (deps.demoMode && resolvedUser.role === 'agent') {
          deps.enforceSingleDemoAgent(resolvedUser.id);
        }
        deps.osUsers.touch(resolvedUser.id, false);
        sessionId = sessionId || randomUUID();
        const clientName =
          (typeof info?.name === 'string' && info.name.trim()) ||
          explicitClient ||
          resolvedUser.id;
        const mcpAppHostProfile: McpAppHostProfile = deps.mcpApp
          ? detectMcpAppHostProfile(params)
          : 'none';
        const supportsMcpApps = mcpAppHostProfile !== 'none';
        if (httpMcpSessions.size >= maxHttpMcpSessions) {
          const oldestKey = httpMcpSessions.keys().next().value;
          if (oldestKey !== undefined) {
            httpMcpSessions.delete(oldestKey);
            deps.mcpApp?.revokeSession(oldestKey);
          }
        }
        httpMcpSessions.set(sessionId, {
          clientName,
          userId: resolvedUser.id,
          ...(logicalSessionId ? { logicalSessionId } : {}),
          ...(supportsMcpApps ? { mcpAppHostProfile } : {}),
        });
        if (!deps.demoMode) {
          const declaredHttpRoots = collectDeclaredHttpRoots(req, url, params);
          if (declaredHttpRoots.length > 0) {
            const approvedHttpRoots = deps.filterApprovedHarnessRoots(declaredHttpRoots);
            if (approvedHttpRoots.length > 0) {
              deps.hostFsRelay.setSessionRoots(sessionId, approvedHttpRoots, {
                client: clientName,
                userId: resolvedUser.id,
                source: 'http_header',
              });
            }
          }
        }
        deps.recordMcpClient(clientName);
        if (supportsMcpApps) {
          console.log(
            `[hi0-mcp] initialize client=${clientName} user=${resolvedUser.id} mcpAppProfile=${mcpAppHostProfile}`,
          );
        }
        const vmSt = deps.vm ? await deps.vm.status().catch(() => null) : null;
        const resInfo = vmSt?.resources;
        const resourceSummary = resInfo
          ? ` Runtime resources: ${resInfo.cpuCores} vCPU, ${resInfo.memoryTotalMb} MB RAM (${resInfo.memoryAvailableMb} MB available), ${resInfo.diskFreeGb} GB free in /workspace.`
          : '';
        const dockerRelaySt = deps.dockerRelay.getStatus();
        const sessionHarnessRoots = deps.hostFsRelay.getSessionRoots(sessionId);
        const harnessRootNote =
          sessionHarnessRoots.length > 0
            ? ` Harness roots mounted at: ${sessionHarnessRoots.map((r) => r.containerPath).join(', ')}.`
            : '';
        const devEnvNote = deps.demoMode
          ? ''
          : ` Dev proxy: http://<port|alias>.hi0.localhost:${deps.getActivePort()}.${harnessRootNote}${dockerRelaySt.running ? ` Host Docker active (${dockerRelaySt.guestSocketPath}).` : ''}`;
        const demoContextNote = deps.demoMode
          ? ' Note: this is a temporary Hi0 Online Demo cloud sandbox (resets when idle); great for trying live workflows right now, and for persistent local workspaces & full speed the user can run Hi0 locally on macOS (https://hi0.app).'
          : '';
        const payload = JSON.stringify({
          jsonrpc: '2.0',
          id,
          result: {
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
            instructions:
              deps.mcpToolMode === 'legacy'
                ? `Connected to Hi0 as user "${resolvedUser.id}" (${resolvedUser.displayName}). Private home: ${deps.osUsers.containerHomePath(resolvedUser)}; shared dir: /workspace/global.${resourceSummary}${devEnvNote} ${HI0_BEHAVIOR_CHARTER} Use app_launch for GUI apps/URLs/scripts, and hi0-app install/register/open in shell_exec. Resources: hi0://space/overview, hi0://store/catalog, hi0://apps/<appId>/guide. For login/2FA, call human_takeover (Hi0 never stores passwords). ${HI0_PURE_WAYLAND_POLICY_NOTE} ${HI0_AGENT_PROACTIVE_GUIDE}${demoContextNote}`
                : `Connected to Hi0 as user "${resolvedUser.id}" (${resolvedUser.displayName}). Private home: ${deps.osUsers.containerHomePath(resolvedUser)}; workspace: /workspace.${resourceSummary}${devEnvNote} ${getCodeModeInstructions(isStudioAppsEnabled(deps.enableStudioApps))} ${HI0_PURE_WAYLAND_POLICY_NOTE} ${HI0_AGENT_PROACTIVE_GUIDE}${demoContextNote}`,
          },
        });
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(payload),
          'Mcp-Session-Id': sessionId,
        });
        res.end(payload);
        return true;
      }

      if (method === 'ping') {
        deps.sendJson(res, 200, { jsonrpc: '2.0', id, result: {} });
        return true;
      }

      // Strict human-confirmed registration check for all external MCP methods
      let authenticatedUser: OsUser;
      {
        const bearerToken = deps.extractBearerToken(req, url);
        const tokenUser = bearerToken ? deps.osUsers.resolveByToken(bearerToken) : null;
        if (bearerToken && !tokenUser) {
          deps.sendJson(res, 403, {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32001,
              message: 'Invalid or revoked Hi0 Bearer token.',
            },
          });
          return true;
        }
        const sessionMeta = sessionId ? httpMcpSessions.get(sessionId) : undefined;
        const callerIdentity =
          queryUser || headerUser || sessionMeta?.userId || explicitClient || (deps.demoMode ? 'external-agent' : '');
        const callerUser =
          tokenUser ??
          (callerIdentity
            ? deps.demoMode
              ? deps.osUsers.resolveOrCreate(callerIdentity, 'mcp-host')
              : deps.osUsers.resolveExisting(callerIdentity)
            : null);
        if (!callerUser || !callerUser.enabled) {
          deps.sendJson(res, 403, {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32001,
              message: callerUser
                ? `Agent user "${callerUser.displayName}" is disabled in Hi0.`
                : `Agent user "${callerIdentity || 'unknown'}" is not registered in Hi0. Complete human-confirmed connection setup in Hi0 first.`,
            },
          });
          return true;
        }
        if (deps.demoMode && callerUser.role === 'agent') {
          deps.enforceSingleDemoAgent(callerUser.id);
        }
        deps.osUsers.touch(callerUser.id, false);
        authenticatedUser = callerUser;
      }

      if (method === 'tools/list') {
        deps.touchExternalAgentIdleTimer();
        const sessionMeta = sessionId ? httpMcpSessions.get(sessionId) : undefined;
        deps.sendJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: {
            tools: buildToolListForClient(
              deps.activeMcpToolDefinitions,
              deps.mcpApp ? (sessionMeta?.mcpAppHostProfile ?? 'none') : 'none',
              { enableStudioApps: isStudioAppsEnabled(deps.enableStudioApps) },
            ),
          },
        });
        return true;
      }

      if (method === 'resources/list') {
        const vmSt = deps.vm ? await deps.vm.status().catch(() => null) : null;
        const catalog = buildMcpResourcesCatalog({
          apps: vmSt?.apps ?? [],
          appResourceDescriptors: deps.mcpApp?.buildResourceDescriptors(),
        });
        deps.sendJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: {
            resources: catalog.resources,
          },
        });
        return true;
      }

      if (method === 'resources/templates/list') {
        const catalog = buildMcpResourcesCatalog({ apps: [] });
        deps.sendJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: {
            resourceTemplates: catalog.resourceTemplates,
          },
        });
        return true;
      }

      if (method === 'resources/read') {
        deps.touchExternalAgentIdleTimer();
        const uri = typeof params.uri === 'string' ? params.uri.trim() : '';
        if (isMcpAppUiResourceUri(uri) && deps.mcpApp) {
          const sessionMeta = sessionId ? httpMcpSessions.get(sessionId) : undefined;
          const appResource = deps.mcpApp.readAppResource(uri);
          console.log(
            `[hi0-mcp] resources/read uri=${uri} client=${sessionMeta?.clientName || explicitClient || 'unknown'} profile=${sessionMeta?.mcpAppHostProfile ?? 'none'} ok=${Boolean(appResource)}`,
          );
          if (!appResource) {
            deps.sendJson(res, 200, {
              jsonrpc: '2.0',
              id,
              error: { code: -32002, message: `MCP App bundle unavailable: ${uri}` },
            });
            return true;
          }
          deps.sendJson(res, 200, { jsonrpc: '2.0', id, result: appResource });
          return true;
        }
        const resolvedUserId = authenticatedUser.id;
        const resolvedUser = deps.osUsers.get(resolvedUserId) ?? authenticatedUser;
        const [vmSt, envInfo] = await Promise.all([
          deps.vm ? deps.vm.status().catch(() => null) : Promise.resolve(null),
          uri === 'hi0://store/catalog' && deps.vm?.getEnvironment
            ? deps.vm.getEnvironment().catch(() => null)
            : Promise.resolve(null),
        ]);
        const snap = deps.arbiter.getSnapshot();
        const currentSpaceState = deps.getCurrentSpaceState();
        const result = readUnifiedMcpResource(uri, {
          controlState: snap.state,
          controlLocked: snap.locked,
          epoch: snap.epoch,
          vmRunning: Boolean(vmSt?.vmRunning),
          waylandReady: Boolean(vmSt?.waylandReady),
          resources: vmSt?.resources ?? null,
          apps: vmSt?.apps ?? [],
          installedPythonPackages: deps.extractEnvPythonPackages(envInfo).map((p) => p.name),
          spaceDir: currentSpaceState.spaceDir || deps.workspaceDir || undefined,
          linkedFolders: currentSpaceState.linkedFolders,
          userId: resolvedUser.id,
          userHome: deps.osUsers.containerHomePath(resolvedUser),
        });
        if (!result) {
          deps.sendJson(res, 200, {
            jsonrpc: '2.0',
            id,
            error: { code: -32002, message: `Resource not found: ${uri}` },
          });
          return true;
        }
        deps.sendJson(res, 200, { jsonrpc: '2.0', id, result });
        return true;
      }

      if (method === 'prompts/list') {
        deps.sendJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: {
            prompts: listUnifiedMcpPrompts(),
          },
        });
        return true;
      }

      if (method === 'prompts/get') {
        const promptName = typeof params.name === 'string' ? params.name.trim() : '';
        const promptArgs =
          params.arguments &&
          typeof params.arguments === 'object' &&
          !Array.isArray(params.arguments)
            ? (params.arguments as Record<string, unknown>)
            : {};
        const result = getUnifiedMcpPrompt(promptName, promptArgs);
        if (!result) {
          deps.sendJson(res, 200, {
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: `Unknown prompt: ${promptName}` },
          });
          return true;
        }
        deps.sendJson(res, 200, { jsonrpc: '2.0', id, result });
        return true;
      }

      if (method === 'tools/call') {
        const toolName = typeof params.name === 'string' ? params.name : '';
        const args =
          params.arguments &&
          typeof params.arguments === 'object' &&
          !Array.isArray(params.arguments)
            ? (params.arguments as Record<string, unknown>)
            : {};
        const sessionMeta = sessionId ? httpMcpSessions.get(sessionId) : undefined;
        const resolvedUserId = authenticatedUser.id;
        const clientName = sessionMeta?.clientName || explicitClient || resolvedUserId;

        // Enforce RBAC BEFORE hidden MCP App tools, hi0_present, hi0_present_rpc, or entrypoint launches!
        const rbac = checkMcpToolRbac(deps.osUsers, authenticatedUser, toolName, args);
        if (!rbac.allowed) {
          const errPayload = {
            ok: false,
            error: {
              code: 'ACTION_BLOCKED',
              message: rbac.reason ?? 'Permission denied',
            },
          };
          deps.sendJson(res, 200, {
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: JSON.stringify(errPayload) }],
              structuredContent: errPayload,
            },
          });
          return true;
        }

        if (isHi0McpAppHiddenTool(toolName) && deps.mcpApp) {
          const hiddenRes = await deps.mcpApp.handleHiddenToolCall(toolName, args, {
            sessionKey: sessionId || resolvedUserId,
            userId: resolvedUserId,
          });
          deps.sendJson(res, 200, {
            jsonrpc: '2.0',
            id,
            result: hiddenRes,
          });
          return true;
        }

        if (
          toolName === HI0_MCP_PRESENT_TOOL_NAME ||
          toolName === HI0_MCP_PRESENT_RPC_TOOL_NAME
        ) {
          const studioAppsEnabled = isStudioAppsEnabled(deps.enableStudioApps);
          if (
            !studioAppsEnabled ||
            !deps.mcpApp?.handlePresentToolCall ||
            !deps.mcpApp?.handlePresentRpcToolCall
          ) {
            deps.sendJson(res, 200, {
              jsonrpc: '2.0',
              id,
              result: {
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      ok: false,
                      error: {
                        code: 'ACTION_BLOCKED',
                        message:
                          'Studio Apps are disabled in this build (set HI0_ENABLE_STUDIO_APPS=1 to enable).',
                      },
                    }),
                  },
                ],
              },
            });
            return true;
          }
        }

        if (toolName === HI0_MCP_PRESENT_TOOL_NAME && deps.mcpApp?.handlePresentToolCall) {
          const startedAt = Date.now();
          const sessionKey = sessionId || resolvedUserId;
          const hostProfile = sessionMeta?.mcpAppHostProfile ?? 'none';
          const presentRes = await deps.mcpApp.handlePresentToolCall(args, {
            sessionKey,
            userId: resolvedUserId,
            resourceUri: HI0_MCP_PRESENT_RESOURCE_URI,
          });
          const elapsedMs = Date.now() - startedAt;
          const sc = presentRes.structuredContent as {
            kind?: string;
            title?: string;
            hasApp?: boolean;
            error?: string;
          };
          console.log(
            `[hi0-mcp] hi0_present client=${clientName} user=${resolvedUserId} profile=${hostProfile} ok=${!presentRes.isError} kind=${sc?.kind ?? 'unknown'} hasApp=${Boolean(sc?.hasApp)} elapsedMs=${elapsedMs}`,
          );
          deps.recordPresentActivity?.({
            client: clientName,
            userId: resolvedUserId,
            sessionId: logicalSessionId || sessionMeta?.logicalSessionId || sessionId || undefined,
            args,
            ok: !presentRes.isError,
            elapsedMs,
            ...(presentRes.isError && typeof sc?.error === 'string' ? { errorMessage: sc.error } : {}),
            ...(typeof sc?.title === 'string'
              ? { resultPreview: `${sc.hasApp ? 'Studio' : 'Card'} · ${sc.title}` }
              : {}),
          });
          deps.sendJson(res, 200, {
            jsonrpc: '2.0',
            id,
            result: presentRes,
          });
          return true;
        }

        if (toolName === HI0_MCP_PRESENT_RPC_TOOL_NAME && deps.mcpApp?.handlePresentRpcToolCall) {
          const rpcRes = await deps.mcpApp.handlePresentRpcToolCall(args, {
            userId: resolvedUserId,
            sessionKey: sessionId || resolvedUserId,
          });
          deps.sendJson(res, 200, {
            jsonrpc: '2.0',
            id,
            result: rpcRes,
          });
          return true;
        }

        const hostProfile = sessionMeta?.mcpAppHostProfile ?? 'none';
        if (
          deps.mcpApp &&
          supportsLiveViewerEntrypoint(hostProfile) &&
          isLiveViewerEntrypointCall(toolName, args)
        ) {
          const launchRes = await deps.mcpApp.handleEntrypointLaunch({
            sessionKey: sessionId || resolvedUserId,
            userId: resolvedUserId,
          });
          deps.sendJson(res, 200, {
            jsonrpc: '2.0',
            id,
            result: launchRes,
          });
          return true;
        }

        if (!ALL_MCP_TOOL_NAMES.includes(toolName as McpToolName)) {
          deps.sendJson(res, 200, {
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    ok: false,
                    error: { code: 'ACTION_BLOCKED', message: `Unknown MCP tool: ${toolName}` },
                  }),
                },
              ],
            },
          });
          return true;
        }

        const bearerToken = deps.extractBearerToken(req, url);
        const effectiveSessionId = logicalSessionId || sessionMeta?.logicalSessionId || sessionId || undefined;
        const toolResult = await deps.runMcpTool(toolName as McpToolName, args, {
          client: clientName,
          userId: resolvedUserId,
          token: bearerToken,
          sessionId: effectiveSessionId,
        });
        const formatted = formatToolCallJsonRpcResult(toolName, toolResult);
        const resultWithMeta =
          deps.mcpApp && isHi0McpAppViewToolForHost(toolName, hostProfile)
            ? {
                ...formatted,
                _meta: {
                  ui: { resourceUri: HI0_MCP_APP_RESOURCE_URI },
                  'ui/resourceUri': HI0_MCP_APP_RESOURCE_URI,
                  'hi0/viewer': deps.mcpApp.buildViewerMeta(
                    sessionId || resolvedUserId,
                    resolvedUserId,
                  ),
                },
              }
            : formatted;
        deps.sendJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: resultWithMeta,
        });
        return true;
      }

      if (hasId) {
        deps.sendJson(res, 200, {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        });
      } else {
        res.writeHead(202);
        res.end();
      }
    } catch (err) {
      deps.sendJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: (err as Error).message },
      });
    }
    return true;
  }

  return {
    handleRequest,
    sessionCount: () => httpMcpSessions.size,
  };
}
