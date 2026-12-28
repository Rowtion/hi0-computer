import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  ARTIFACT_TOOL_NAMES,
  CODE_MODE_TOOL_NAMES,
  type McpToolName,
  type ToolResponse,
} from '@hi0/protocol';
import type { ActivitySessionTracker } from '../activity.js';
import type { InputArbiter } from '../arbiter.js';
import { buildMcpServerInstructions } from '../code-mode-mcp.js';
import {
  buildToolListForClient,
  detectMcpAppHostProfile,
  HI0_MCP_APP_RESOURCE_URI,
  isHi0McpAppViewToolForHost,
  isLiveViewerEntrypointCall,
  MCP_APP_EXTENSION_ID,
  MCP_APP_MIME_TYPE,
  supportsLiveViewerEntrypoint,
  type McpAppHostProfile,
  type McpViewerMeta,
} from '../mcp-app.js';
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
import type { OsUser, OsUserManager } from '../users.js';
import type { VmStatus } from '../vm-driver.js';

interface HttpMcpSessionMeta {
  clientName: string;
  userId: string;
  logicalSessionId?: string;
  mcpAppHostProfile?: McpAppHostProfile;
}

const ACTIVE_CODE_MODE_TOOL_SET = new Set<string>([
  ...CODE_MODE_TOOL_NAMES,
  ...ARTIFACT_TOOL_NAMES,
]);

function canUserControlDesktop(user: OsUser): boolean {
  if (!user.enabled) return false;
  if (user.role === 'admin') return true;
  if (user.readonly) return false;
  return user.permissions.desktopControl !== false;
}

export interface McpHttpRouteDeps {
  /** Enforce per-client Bearer token authentication on external `/mcp` and `/api/mcp/call` requests (defaults to `true`). */
  requireBearerToken?: boolean;
  /** Returns false when the user has turned off External Agent Access in Hi0 Settings (defaults to enabled). */
  isExternalAgentAccessEnabled?: () => boolean;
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
    readAppResource: (uri: string) =>
      | Promise<{
          contents: Array<{
            uri: string;
            mimeType: string;
            text: string;
            _meta: Record<string, unknown>;
          }>;
        } | null>
      | {
          contents: Array<{
            uri: string;
            mimeType: string;
            text: string;
            _meta: Record<string, unknown>;
          }>;
        }
      | null;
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
    revokeSession: (sessionKey: string) => void;
  };
  osUsers: Pick<
    OsUserManager,
    'resolveByToken' | 'resolveExisting' | 'touch' | 'get'
  > & {
    checkToolAccess?: OsUserManager['checkToolAccess'];
    claimAutoName?: OsUserManager['claimAutoName'];
  };
  sessionTracker: Pick<ActivitySessionTracker, 'endSessionBucket'>;
  arbiter: Pick<InputArbiter, 'getSnapshot'>;
  vm?: {
    status: () => Promise<VmStatus>;
    getCachedStatus?: (maxAgeMs?: number) => VmStatus | null;
    peekCachedStatus?: () => VmStatus | null;
    getEnvironment?: () => Promise<Record<string, unknown>>;
  };
  workspaceDir?: string;
  getCurrentSpaceState: () => { spaceDir?: string; linkedFolders: LinkedHostFolder[] };
  activeMcpToolDefinitions: readonly McpToolSchemaDescriptor[];
  readJsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  sendJson: (res: ServerResponse, status: number, payload: unknown) => void;
  extractBearerToken: (req: IncomingMessage, url: URL) => string | undefined;
  recordMcpClient: (clientName: string) => void;
  touchExternalAgentIdleTimer: () => void;
  runMcpTool: (
    tool: McpToolName,
    args: Record<string, unknown>,
    ctx: {
      client: string;
      userId: string;
      token?: string;
      authenticatedUser?: OsUser;
      rbacChecked?: boolean;
      sessionId?: string;
      hostProfile?: McpAppHostProfile;
      trustedInternalAdmin?: boolean;
      signal?: AbortSignal;
    },
  ) => Promise<ToolResponse<unknown>>;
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
 * Strictly exposes ONLY the active Code Mode MCP tools externally (V1 primitives stay internal to `hi0_execute`).
 */
export function createMcpHttpRouteHandler(deps: McpHttpRouteDeps) {
  const maxHttpMcpSessions = deps.maxSessions ?? 500;
  const httpMcpSessions = new Map<string, HttpMcpSessionMeta>();
  const inFlightHttpCalls = new Map<string, AbortController>();
  const requireBearerToken = deps.requireBearerToken ?? true;
  const activeToolNames = new Set(deps.activeMcpToolDefinitions.map((d) => d.name));

  function createRequestAbortScope(
    req: IncomingMessage,
    res: ServerResponse,
    trackingKeys: string[] = [],
  ): { signal: AbortSignal; cleanup: () => void } {
    const controller = new AbortController();
    const triggerAbort = () => {
      if (!controller.signal.aborted) {
        controller.abort(new Error('MCP client disconnected or cancelled request'));
      }
    };
    const onResClose = () => {
      if (!res.writableEnded) {
        triggerAbort();
      }
    };
    req.once('aborted', triggerAbort);
    res.once('close', onResClose);
    for (const key of trackingKeys) {
      inFlightHttpCalls.set(key, controller);
    }
    return {
      signal: controller.signal,
      cleanup: () => {
        req.off('aborted', triggerAbort);
        res.off('close', onResClose);
        for (const key of trackingKeys) {
          if (inFlightHttpCalls.get(key) === controller) {
            inFlightHttpCalls.delete(key);
          }
        }
      },
    };
  }

  function authenticateCaller(
    req: IncomingMessage,
    url: URL,
    rawIdentity: string,
    allowTrustedHubAdmin = false,
  ): CallerAuthResult {
    if (deps.isExternalAgentAccessEnabled?.() === false) {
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
      return {
        ok: false,
        status: 403,
        message:
          'External Agent Access is disabled in Hi0 Computer Settings. Enable "External Agent Access" in Settings to reconnect.',
      };
    }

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
    signal?: AbortSignal;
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
      signal,
    } = options;
    const resolvedUserId = authenticatedUser.id;
    const canControl = canUserControlDesktop(authenticatedUser);

    const rbac = checkMcpToolRbac(deps.osUsers, authenticatedUser, toolName, args);
    if (!rbac.allowed) {
      deps.osUsers.touch(resolvedUserId, false);
      return {
        kind: 'error',
        status: 403,
        code: 'ACTION_BLOCKED',
        message: rbac.reason ?? 'Permission denied',
      };
    }

    if (
      deps.mcpApp &&
      supportsLiveViewerEntrypoint(hostProfile) &&
      isLiveViewerEntrypointCall(toolName, args)
    ) {
      deps.osUsers.touch(resolvedUserId, false);
      const launchRes = await deps.mcpApp.handleEntrypointLaunch({
        sessionKey,
        userId: resolvedUserId,
        canControl,
      });
      return { kind: 'formatted', payload: launchRes as unknown as Record<string, unknown> };
    }

    // Strictly expose ONLY active Code Mode tools externally — reject hidden V1 primitives!
    const isPermittedExternalTool =
      ACTIVE_CODE_MODE_TOOL_SET.has(toolName) && activeToolNames.has(toolName);
    if (!isPermittedExternalTool) {
      deps.osUsers.touch(resolvedUserId, false);
      return {
        kind: 'error',
        status: 400,
        code: 'ACTION_BLOCKED',
        message: `Tool "${toolName}" is not exposed on the external MCP surface. Use hi0_search, hi0_execute (with hi0.* SDK), hi0_screenshot, human_takeover, or hi0_artifact_*.`,
      };
    }

    const toolResult = await deps.runMcpTool(toolName as McpToolName, args, {
      client: clientName,
      userId: resolvedUserId,
      token: bearerToken,
      authenticatedUser,
      rbacChecked: Boolean(deps.osUsers.checkToolAccess),
      sessionId: effectiveSessionId,
      hostProfile,
      trustedInternalAdmin,
      signal,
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
    const claimedRestUser =
      auth.user.autoNamePending && (headerClient || bodyClient)
        ? deps.osUsers.claimAutoName?.(auth.user.id, headerClient || bodyClient)
        : null;
    const effectiveRestUser = claimedRestUser ?? auth.user;

    const sessionHeader =
      typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'].trim() : '';
    const logicalSessionId =
      typeof req.headers['x-hi0-session-id'] === 'string'
        ? req.headers['x-hi0-session-id'].trim()
        : '';
    const hostProfile = parseHeaderMcpAppProfile(req.headers['x-hi0-mcp-apps']);
    const clientName = headerClient || bodyClient || effectiveRestUser.id;
    const sessionKey = sessionHeader || effectiveRestUser.id;

    const abortScope = createRequestAbortScope(req, res);
    let dispatched: Awaited<ReturnType<typeof dispatchMcpTool>>;
    try {
      dispatched = await dispatchMcpTool({
        toolName,
        args,
        authenticatedUser: effectiveRestUser,
        bearerToken: auth.bearerToken,
        trustedInternalAdmin: auth.trustedInternalAdmin,
        clientName,
        sessionKey,
        effectiveSessionId: logicalSessionId || sessionHeader || undefined,
        hostProfile,
        signal: abortScope.signal,
      });
    } finally {
      abortScope.cleanup();
    }

    if (res.writableEnded || res.destroyed) {
      return true;
    }
    if (abortScope.signal.aborted) {
      res.writeHead(202);
      res.end();
      return true;
    }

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
      const queryUser = (url.searchParams.get('user') ?? '').trim();
      const headerUser =
        typeof req.headers['x-hi0-user'] === 'string' ? req.headers['x-hi0-user'].trim() : '';
      const explicitClient =
        typeof req.headers['x-hi0-client'] === 'string' ? req.headers['x-hi0-client'].trim() : '';
      const callerIdentity = queryUser || headerUser || explicitClient || '';
      const auth = authenticateCaller(req, url, callerIdentity, true);
      if (!auth.ok) {
        deps.sendJson(res, auth.status, {
          ok: false,
          error: { code: 'ACTION_BLOCKED', message: auth.message },
        });
        return true;
      }

      const sessionHeader = req.headers['mcp-session-id'];
      const sid = typeof sessionHeader === 'string' ? sessionHeader.trim() : '';
      if (sid) {
        const isAdmin = Boolean(auth.trustedInternalAdmin || auth.user.role === 'admin');
        const meta = httpMcpSessions.get(sid);
        if (meta) {
          if (meta.userId !== auth.user.id && !isAdmin) {
            deps.sendJson(res, 403, {
              ok: false,
              error: {
                code: 'ACTION_BLOCKED',
                message: 'Cannot revoke an MCP session owned by another user.',
              },
            });
            return true;
          }
          httpMcpSessions.delete(sid);
          deps.mcpApp?.revokeSession(sid);
          if (!meta.logicalSessionId) {
            deps.sessionTracker.endSessionBucket(sid);
          }
        } else if (isAdmin || sid === auth.user.id) {
          deps.mcpApp?.revokeSession(sid);
          deps.sessionTracker.endSessionBucket(sid);
        } else {
          const targetUser = deps.osUsers.get(sid);
          if (targetUser && targetUser.id !== auth.user.id) {
            deps.sendJson(res, 403, {
              ok: false,
              error: {
                code: 'ACTION_BLOCKED',
                message: 'Cannot revoke an MCP session owned by another user.',
              },
            });
            return true;
          }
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
      const sessionId = typeof sessionHeader === 'string' ? sessionHeader.trim() : '';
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

      if (
        method === 'notifications/initialized' ||
        (method.startsWith('notifications/') && method !== 'notifications/cancelled')
      ) {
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
        const selfReportedName =
          (typeof info?.name === 'string' && info.name.trim()) || explicitClient || '';
        const resolvedUser =
          (auth.user.autoNamePending && selfReportedName
            ? deps.osUsers.claimAutoName?.(auth.user.id, selfReportedName)
            : null) ?? auth.user;
        deps.osUsers.touch(resolvedUser.id, false);
        const initializedSessionId = randomUUID();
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
        httpMcpSessions.set(initializedSessionId, {
          clientName,
          userId: resolvedUser.id,
          ...(logicalSessionId ? { logicalSessionId } : {}),
          ...(supportsMcpApps ? { mcpAppHostProfile } : {}),
        });
        deps.recordMcpClient(clientName);
        if (supportsMcpApps) {
          console.log(
            `[hi0-mcp] initialize client=${clientName} user=${resolvedUser.id} mcpAppProfile=${mcpAppHostProfile}`,
          );
        }
        const vmSt = deps.vm?.getCachedStatus?.() ?? null;
        const resInfo = vmSt?.resources;
        const linkedProjectPaths = deps
          .getCurrentSpaceState()
          .linkedFolders.map((f) => `/projects/${f.mountName}`);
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
            instructions: buildMcpServerInstructions({
              userId: resolvedUser.id,
              userDisplayName: resolvedUser.displayName,
              cpuCores: resInfo?.cpuCores,
              memoryTotalMb: resInfo?.memoryTotalMb,
              memoryAvailableMb: resInfo?.memoryAvailableMb,
              diskFreeGb: resInfo?.diskFreeGb,
              hubPort: deps.getActivePort(),
              linkedProjectPaths,
            }),
          },
        });
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(payload),
          'Mcp-Session-Id': initializedSessionId,
        });
        res.end(payload);
        return true;
      }

      if (method === 'ping') {
        if (deps.isExternalAgentAccessEnabled?.() === false) {
          deps.sendJson(res, 403, {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32001,
              message:
                'External Agent Access is disabled in Hi0 Computer Settings. Enable "External Agent Access" in Settings to reconnect.',
            },
          });
          return true;
        }
        deps.sendJson(res, 200, { jsonrpc: '2.0', id, result: {} });
        return true;
      }

      const sessionMeta = sessionId ? httpMcpSessions.get(sessionId) : undefined;
      const callerIdentity =
        queryUser ||
        headerUser ||
        (method === 'notifications/cancelled' ? '' : sessionMeta?.userId) ||
        explicitClient ||
        '';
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
      const authenticatedUser =
        (auth.user.autoNamePending && explicitClient
          ? deps.osUsers.claimAutoName?.(auth.user.id, explicitClient)
          : null) ?? auth.user;
      if (method !== 'tools/call') {
        deps.osUsers.touch(authenticatedUser.id, false);
      }

      const isAdmin = Boolean(auth.trustedInternalAdmin || authenticatedUser.role === 'admin');
      if (sessionMeta && sessionMeta.userId !== authenticatedUser.id && !isAdmin) {
        deps.sendJson(res, 403, {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32001,
            message:
              method === 'notifications/cancelled'
                ? 'Cannot cancel requests belonging to another user session.'
                : 'Mcp-Session-Id belongs to another user session.',
          },
        });
        return true;
      }

      if (method === 'notifications/cancelled') {
        const reqId = params.requestId;
        if (reqId !== undefined && reqId !== null) {
          const targetUserId =
            sessionMeta && isAdmin ? sessionMeta.userId : authenticatedUser.id;
          const key = sessionId
            ? `${targetUserId}:${sessionId}:${String(reqId)}`
            : `${authenticatedUser.id}::${String(reqId)}`;
          const ctrl = inFlightHttpCalls.get(key);
          if (ctrl && !ctrl.signal.aborted) {
            ctrl.abort(new Error('MCP request cancelled by client'));
          }
        }
        res.writeHead(202);
        res.end();
        return true;
      }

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
        const catalog = buildMcpResourcesCatalog({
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
        const catalog = buildMcpResourcesCatalog();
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
          const appResource = await deps.mcpApp.readAppResource(uri);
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
        const vmSt = deps.vm
          ? (deps.vm.getCachedStatus?.() ??
              deps.vm.peekCachedStatus?.() ??
              (await deps.vm.status().catch(() => null)))
          : null;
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
          spaceDir: currentSpaceState.spaceDir || deps.workspaceDir || undefined,
          linkedFolders: currentSpaceState.linkedFolders,
          userId: resolvedUser.id,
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

        const trackingKeys =
          hasId && id !== null ? [`${resolvedUserId}:${sessionId}:${String(id)}`] : [];
        const abortScope = createRequestAbortScope(req, res, trackingKeys);
        let dispatched: Awaited<ReturnType<typeof dispatchMcpTool>>;
        try {
          dispatched = await dispatchMcpTool({
            toolName,
            args,
            authenticatedUser,
            bearerToken: auth.bearerToken,
            clientName,
            sessionKey: sessionId || resolvedUserId,
            effectiveSessionId:
              logicalSessionId || sessionMeta?.logicalSessionId || sessionId || undefined,
            hostProfile,
            signal: abortScope.signal,
          });
        } finally {
          abortScope.cleanup();
        }

        if (res.writableEnded || res.destroyed) {
          return true;
        }
        if (abortScope.signal.aborted) {
          res.writeHead(202);
          res.end();
          return true;
        }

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
