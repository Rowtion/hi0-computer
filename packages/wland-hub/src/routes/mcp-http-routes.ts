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

export function canUserControlDesktop(user: OsUser): boolean {
  if (!user.enabled) return false;
  if (user.role === 'admin') return true;
  if ((user.trustLevel as string) === 'readonly') return false;
  return user.permissions.desktopControl !== false;
}

export interface McpHttpRouteDeps {
  demoMode: boolean;
  /** Enforce per-client Bearer token authentication on external `/mcp` and `/api/mcp/call` requests (defaults to `!demoMode`). */
  requireBearerToken?: boolean;
  /** Returns true when the incoming request carries a valid Hub Session token (trusted local Console). */
  isTrustedHubSession?: (req: IncomingMessage) => boolean;
  getActivePort: () => number;
  maxSessions?: number;
  mcpApp?: {
    buildViewerMeta: (sessionKey: string, userId: string, canControl?: boolean) => McpViewerMeta;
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
    handleEntrypointLaunch: (ctx: {
      sessionKey: string;
      userId: string;
      canControl?: boolean;
    }) => Promise<{
      isError: boolean;
      content: Array<Record<string, unknown>>;
      structuredContent: Record<string, unknown>;
      _meta?: Record<string, unknown>;
    }>;
    handleHiddenToolCall: (
      toolName: Hi0McpAppHiddenToolName,
      args: Record<string, unknown>,
      ctx: { sessionKey: string; userId: string; canControl?: boolean },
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
  touchExternalAgentIdleTimer: () => void;
  extractEnvPythonPackages: (envInfo: Record<string, unknown> | null) => Array<{ name: string }>;
  runMcpTool: (
    tool: McpToolName,
    args: Record<string, unknown>,
    ctx: {
      client: string;
      userId: string;
      token?: string;
      sessionId?: string;
      trustedInternalAdmin?: boolean;
    },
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

function parseHeaderMcpAppProfile(rawHeader: string | string[] | undefined): McpAppHostProfile {
  const clean = (typeof rawHeader === 'string' ? rawHeader : '').trim().toLowerCase();
  if (clean === 'antigravity' || clean === 'openai' || clean === 'inline') {
    return clean;
  }
  if (clean === '1' || clean === 'true') {
    return 'antigravity';
  }
  return 'none';
}

type CallerAuthResult =
  | { ok: true; user: OsUser; bearerToken?: string; trustedInternalAdmin?: boolean }
  | { ok: false; status: number; message: string };

/**
 * Unified MCP HTTP route handler covering BOTH Streamable HTTP (`GET|POST|DELETE /mcp`)
 * and local REST/stdio-bridge dispatch (`POST /api/mcp/call`).
 *
 * Eliminates duplicate auth/RBAC/hidden-tool/entrypoint logic between `server.ts` and `/mcp`.
 */
export function createMcpHttpRouteHandler(deps: McpHttpRouteDeps) {
  const maxHttpMcpSessions = deps.maxSessions ?? 500;
  const httpMcpSessions = new Map<string, HttpMcpSessionMeta>();
  const requireBearerToken = deps.requireBearerToken ?? !deps.demoMode;

  function authenticateCaller(
    req: IncomingMessage,
    url: URL,
    rawIdentity: string,
    allowTrustedHubAdmin = false,
  ): CallerAuthResult {
    const bearerToken = deps.extractBearerToken(req, url);
    if (bearerToken) {
      const tokenUser = deps.osUsers.resolveByToken(bearerToken);
      if (!tokenUser) {
        return { ok: false, status: 403, message: 'Invalid or revoked Hi0 Bearer token.' };
      }
      if (!tokenUser.enabled) {
        return {
          ok: false,
          status: 403,
          message: `Agent user "${tokenUser.displayName}" is disabled in Hi0.`,
        };
      }
      return { ok: true, user: tokenUser, bearerToken };
    }

    if (allowTrustedHubAdmin && deps.isTrustedHubSession?.(req)) {
      const existing = rawIdentity ? deps.osUsers.resolveExisting(rawIdentity) : null;
      const adminUser = existing ?? deps.osUsers.get('admin');
      if (adminUser && adminUser.enabled) {
        return {
          ok: true,
          user: adminUser,
          trustedInternalAdmin: adminUser.role === 'admin',
        };
      }
    }

    if (deps.demoMode) {
      try {
        const demoUser = deps.osUsers.resolveOrCreate(rawIdentity || 'external-agent', 'mcp-host');
        if (!demoUser.enabled) {
          return {
            ok: false,
            status: 403,
            message: `Agent user "${demoUser.displayName}" is disabled in Hi0.`,
          };
        }
        return { ok: true, user: demoUser };
      } catch {
        return {
          ok: false,
          status: 403,
          message: `Agent identity "${rawIdentity}" is not permitted.`,
        };
      }
    }

    if (requireBearerToken) {
      return {
        ok: false,
        status: 401,
        message:
          'Hi0 Bearer token is required on MCP endpoints. Reconnect this client in Hi0 to provision its per-client Bearer token.',
      };
    }

    const existingUser = rawIdentity ? deps.osUsers.resolveExisting(rawIdentity) : null;
    if (!existingUser) {
      return {
        ok: false,
        status: 403,
        message: `Agent user "${rawIdentity || 'unknown'}" is not registered in Hi0. Complete human-confirmed connection setup in Hi0 first.`,
      };
    }
    if (!existingUser.enabled) {
      return {
        ok: false,
        status: 403,
        message: `Agent user "${existingUser.displayName}" is disabled in Hi0.`,
      };
    }
    return { ok: true, user: existingUser };
  }

  async function dispatchMcpTool(options: {
    toolName: string;
    args: Record<string, unknown>;
    authenticatedUser: OsUser;
    bearerToken?: string;
    trustedInternalAdmin?: boolean;
    clientName: string;
    sessionKey: string;
    effectiveSessionId?: string;
    hostProfile: McpAppHostProfile;
  }): Promise<
    | { kind: 'formatted'; payload: Record<string, unknown> }
    | { kind: 'raw_tool'; payload: ToolResponse<unknown>; viewerMeta?: Record<string, unknown> }
    | { kind: 'error'; status: number; code: string; message: string }
  > {
    const {
      toolName,
      args,
      authenticatedUser,
      bearerToken,
      trustedInternalAdmin,
      clientName,
      sessionKey,
      effectiveSessionId,
      hostProfile,
    } = options;
    const resolvedUserId = authenticatedUser.id;
    const canControl = canUserControlDesktop(authenticatedUser);

    // Enforce RBAC BEFORE hidden MCP App tools or entrypoint launches
    const rbac = checkMcpToolRbac(deps.osUsers, authenticatedUser, toolName, args);
    if (!rbac.allowed) {
      return {
        kind: 'error',
        status: 403,
        code: 'ACTION_BLOCKED',
        message: rbac.reason ?? 'Permission denied',
      };
    }

    if (isHi0McpAppHiddenTool(toolName) && deps.mcpApp) {
      const hiddenRes = await deps.mcpApp.handleHiddenToolCall(toolName, args, {
        sessionKey,
        userId: resolvedUserId,
        canControl,
      });
      return { kind: 'formatted', payload: hiddenRes as unknown as Record<string, unknown> };
    }

    if (
      deps.mcpApp &&
      supportsLiveViewerEntrypoint(hostProfile) &&
      isLiveViewerEntrypointCall(toolName, args)
    ) {
      const launchRes = await deps.mcpApp.handleEntrypointLaunch({
        sessionKey,
        userId: resolvedUserId,
        canControl,
      });
      return { kind: 'formatted', payload: launchRes as unknown as Record<string, unknown> };
    }

    if (!ALL_MCP_TOOL_NAMES.includes(toolName as McpToolName)) {
      return {
        kind: 'error',
        status: 400,
        code: 'ACTION_BLOCKED',
        message: `Unknown MCP tool: ${toolName}`,
      };
    }

    const toolResult = await deps.runMcpTool(toolName as McpToolName, args, {
      client: clientName,
      userId: resolvedUserId,
      token: bearerToken,
      sessionId: effectiveSessionId,
      trustedInternalAdmin,
    });
    const viewerMeta =
      deps.mcpApp && isHi0McpAppViewToolForHost(toolName, hostProfile)
        ? {
            ui: { resourceUri: HI0_MCP_APP_RESOURCE_URI },
            'ui/resourceUri': HI0_MCP_APP_RESOURCE_URI,
            'hi0/viewer': deps.mcpApp.buildViewerMeta(sessionKey, resolvedUserId, canControl),
          }
        : undefined;
    return { kind: 'raw_tool', payload: toolResult, viewerMeta };
  }

  async function handleRestCall(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<boolean> {
    if (req.method !== 'POST' || url.pathname !== '/api/mcp/call') {
      return false;
    }

    const body = await deps.readJsonBody(req);
    const toolName = typeof body.tool === 'string' ? body.tool.trim() : '';
    const args =
      body.input && typeof body.input === 'object' && !Array.isArray(body.input)
        ? (body.input as Record<string, unknown>)
        : {};
    const headerUser =
      typeof req.headers['x-hi0-user'] === 'string' ? req.headers['x-hi0-user'].trim() : '';
    const headerClient =
      typeof req.headers['x-hi0-client'] === 'string' ? req.headers['x-hi0-client'].trim() : '';
    const bodyUser = typeof body.userId === 'string' ? body.userId.trim() : '';
    const bodyClient = typeof body.client === 'string' ? body.client.trim() : '';
    const rawIdentity = headerUser || bodyUser || headerClient || bodyClient;

    const auth = authenticateCaller(req, url, rawIdentity, true);
    if (!auth.ok) {
      deps.sendJson(res, auth.status, {
        ok: false,
        error: { code: 'ACTION_BLOCKED', message: auth.message },
      });
      return true;
    }
    if (deps.demoMode && auth.user.role === 'agent') {
      deps.enforceSingleDemoAgent(auth.user.id);
    }
    deps.osUsers.touch(auth.user.id, false);

    const sessionHeader =
      typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'].trim() : '';
    const logicalSessionId =
      typeof req.headers['x-hi0-session-id'] === 'string'
        ? req.headers['x-hi0-session-id'].trim()
        : '';
    const hostProfile = parseHeaderMcpAppProfile(req.headers['x-hi0-mcp-apps']);
    const clientName = headerClient || bodyClient || auth.user.id;
    const sessionKey = sessionHeader || auth.user.id;

    const dispatched = await dispatchMcpTool({
      toolName,
      args,
      authenticatedUser: auth.user,
      bearerToken: auth.bearerToken,
      trustedInternalAdmin: auth.trustedInternalAdmin,
      clientName,
      sessionKey,
      effectiveSessionId: logicalSessionId || sessionHeader || undefined,
      hostProfile,
    });

    if (dispatched.kind === 'error') {
      deps.sendJson(res, dispatched.status, {
        ok: false,
        error: { code: dispatched.code, message: dispatched.message },
      });
      return true;
    }
    if (dispatched.kind === 'formatted') {
      deps.sendJson(res, 200, {
        ok: !dispatched.payload.isError,
        mcpAppResult: dispatched.payload,
      });
      return true;
    }
    deps.sendJson(res, 200, {
      ...dispatched.payload,
      ...(dispatched.viewerMeta ? { _meta: dispatched.viewerMeta } : {}),
    });
    return true;
  }

  async function handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<boolean> {
    if (url.pathname === '/api/mcp/call') {
      return await handleRestCall(req, res, url);
    }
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

      if (method === 'initialize') {
        const clientVersion =
          typeof params.protocolVersion === 'string'
            ? params.protocolVersion
            : MCP_DEFAULT_PROTOCOL_VERSION;
        const info = params.clientInfo as { name?: unknown } | undefined;
        const rawIdentity =
          queryUser ||
          headerUser ||
          (typeof info?.name === 'string' && info.name.trim()) ||
          explicitClient ||
          'mcp-http';
        const auth = authenticateCaller(req, url, rawIdentity, false);
        if (!auth.ok) {
          deps.sendJson(res, auth.status, {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32001,
              message: auth.message,
            },
          });
          return true;
        }
        const resolvedUser = auth.user;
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
            instructions: `Connected to Hi0 as user "${resolvedUser.id}" (${resolvedUser.displayName}). Private home: ${deps.osUsers.containerHomePath(resolvedUser)}; workspace: /workspace.${resourceSummary}${devEnvNote} ${getCodeModeInstructions()} ${HI0_PURE_WAYLAND_POLICY_NOTE} ${HI0_AGENT_PROACTIVE_GUIDE}${demoContextNote}`,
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

      const sessionMeta = sessionId ? httpMcpSessions.get(sessionId) : undefined;
      const callerIdentity =
        queryUser || headerUser || sessionMeta?.userId || explicitClient || (deps.demoMode ? 'external-agent' : '');
      const auth = authenticateCaller(req, url, callerIdentity, false);
      if (!auth.ok) {
        deps.sendJson(res, auth.status, {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32001,
            message: auth.message,
          },
        });
        return true;
      }
      const authenticatedUser = auth.user;
      if (deps.demoMode && authenticatedUser.role === 'agent') {
        deps.enforceSingleDemoAgent(authenticatedUser.id);
      }
      deps.osUsers.touch(authenticatedUser.id, false);

      if (method === 'tools/list') {
        deps.touchExternalAgentIdleTimer();
        deps.sendJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: {
            tools: buildToolListForClient(
              deps.activeMcpToolDefinitions,
              deps.mcpApp ? (sessionMeta?.mcpAppHostProfile ?? 'none') : 'none',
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
        const resolvedUserId = authenticatedUser.id;
        const clientName = sessionMeta?.clientName || explicitClient || resolvedUserId;
        const hostProfile = sessionMeta?.mcpAppHostProfile ?? 'none';

        const dispatched = await dispatchMcpTool({
          toolName,
          args,
          authenticatedUser,
          bearerToken: auth.bearerToken,
          clientName,
          sessionKey: sessionId || resolvedUserId,
          effectiveSessionId:
            logicalSessionId || sessionMeta?.logicalSessionId || sessionId || undefined,
          hostProfile,
        });

        if (dispatched.kind === 'error') {
          const errPayload = {
            ok: false,
            error: { code: dispatched.code, message: dispatched.message },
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

        if (dispatched.kind === 'formatted') {
          deps.sendJson(res, 200, {
            jsonrpc: '2.0',
            id,
            result: dispatched.payload,
          });
          return true;
        }

        const formatted = formatToolCallJsonRpcResult(toolName, dispatched.payload);
        const resultWithMeta = dispatched.viewerMeta
          ? { ...formatted, _meta: dispatched.viewerMeta }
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
