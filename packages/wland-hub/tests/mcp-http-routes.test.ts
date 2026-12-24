import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import test from 'node:test';
import type { ToolResponse } from '@hi0/protocol';
import { createMcpHttpRouteHandler, type McpHttpRouteDeps } from '../src/routes/mcp-http-routes.js';
import type { OsUser } from '../src/users.js';

function createHarness(overrides: Partial<McpHttpRouteDeps> = {}) {
  const endedSessions: string[] = [];
  const recordedClients: string[] = [];
  const toolCalls: Array<{ tool: string; args: Record<string, unknown>; sessionId?: string }> = [];

  const registeredUser = {
    id: 'codex',
    name: 'ChatGPT · Codex',
    displayName: 'ChatGPT · Codex',
    role: 'agent' as const,
    source: 'mcp-host' as const,
    enabled: true,
    readonly: false,
    color: '#10b981',
    token: 'valid-tok',
    tokenPreview: 'valid-tok',
    createdAt: 1,
    lastSeenAt: 1,
    actionCount: 0,
    permissions: { desktopControl: true, shellExec: true, systemAdmin: false },
    trustLevel: 'collaborator' as const,
  };

  const deps: McpHttpRouteDeps = {
    getActivePort: () => 1108,
    maxSessions: 2,
    osUsers: {
      resolveByToken: (tok) => (tok === 'valid-tok' ? registeredUser : null),
      resolveExisting: (id) => (id === 'codex' ? registeredUser : null),
      touch: () => registeredUser,
      get: (id) => (id === 'codex' ? registeredUser : null),
    },
    sessionTracker: {
      endSessionBucket: (sid) => {
        endedSessions.push(sid);
      },
    },
    arbiter: {
      getSnapshot: () => ({
        state: 'AGENT_CONTROL',
        epoch: 1,
        controllerClientId: null,
        locked: false,
        takeover: null,
      }),
    },
    getCurrentSpaceState: () => ({ spaceDir: '/workspace', linkedFolders: [] }),
    activeMcpToolDefinitions: [
      {
        name: 'hi0_search',
        description: 'Search',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'hi0_execute',
        description: 'Execute',
        inputSchema: { type: 'object', properties: {} },
      },
    ],
    readJsonBody: async (req: IncomingMessage) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
    },
    sendJson: (res: ServerResponse, status: number, payload: unknown) => {
      const raw = JSON.stringify(payload);
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(raw),
      });
      res.end(raw);
    },
    extractBearerToken: (req: IncomingMessage) => {
      const auth = req.headers.authorization;
      if (typeof auth === 'string' && auth.startsWith('Bearer ')) return auth.slice(7).trim();
      return undefined;
    },
    recordMcpClient: (c) => {
      recordedClients.push(c);
    },
    touchExternalAgentIdleTimer: () => {},
    runMcpTool: async (tool, args, ctx) => {
      toolCalls.push({ tool, args, sessionId: ctx.sessionId });
      if (tool === 'hi0_execute') {
        return {
          ok: true,
          epoch: 1,
          controlState: 'AGENT_CONTROL',
          disposition: { delivery: 'confirmed', retry: 'safe' },
          data: {
            result: { answer: 42 },
            screenshotBase64: 'iVBORw0KGgo=',
            screenshotMimeType: 'image/png',
          },
        } satisfies ToolResponse<unknown>;
      }
      return {
        ok: true,
        epoch: 1,
        controlState: 'AGENT_CONTROL',
        disposition: { delivery: 'confirmed', retry: 'safe' },
        data: { windows: [] },
      } satisfies ToolResponse<unknown>;
    },
    ...overrides,
  };

  const handler = createMcpHttpRouteHandler(deps);
  return { handler, endedSessions, recordedClients, toolCalls };
}

test('MCP HTTP route handler enforces method/auth/Code-Mode-only rules, evicts sessions, and formats image tool replies', async () => {
  const { handler, endedSessions, recordedClients, toolCalls } = createHarness();
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const handled = await handler.handleRequest(req, res, url);
    if (!handled) {
      res.writeHead(404);
      res.end('not handled');
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Non-/mcp paths fall through
    const otherRes = await fetch(`${baseUrl}/api/status`);
    assert.equal(otherRes.status, 404);

    // GET /mcp -> 405
    const getRes = await fetch(`${baseUrl}/mcp`);
    assert.equal(getRes.status, 405);
    assert.equal(getRes.headers.get('allow'), 'POST, DELETE');

    // Notifications -> 202
    const notifRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    assert.equal(notifRes.status, 202);

    // Ping -> 200
    const pingRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(pingRes.status, 200);
    assert.deepEqual(await pingRes.json(), { jsonrpc: '2.0', id: 1, result: {} });

    // Tokenless request -> 401 (P1-2 / D6: per-client Bearer token required by default outside demoMode)
    const tokenlessRes = await fetch(`${baseUrl}/mcp?user=codex`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'initialize', params: {} }),
    });
    assert.equal(tokenlessRes.status, 401);

    // Invalid Bearer token -> 403
    const badTokRes = await fetch(`${baseUrl}/mcp?user=stranger`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wrong-tok' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'initialize', params: {} }),
    });
    assert.equal(badTokRes.status, 403);

    const authHeader = { Authorization: 'Bearer valid-tok' };

    // Registered user initialize with Bearer token -> 200 + Mcp-Session-Id + bounded session eviction (maxSessions=2)
    const init1 = await fetch(`${baseUrl}/mcp?user=codex`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeader },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'initialize',
        params: { clientInfo: { name: 'codex' } },
      }),
    });
    assert.equal(init1.status, 200);
    const sid1 = init1.headers.get('mcp-session-id');
    assert.ok(sid1);
    const init1Json = (await init1.json()) as { result: { serverInfo: { name: string } } };
    assert.equal(init1Json.result.serverInfo.name, 'hi0-computer');
    assert.equal(recordedClients[0], 'codex');

    // hi0_execute with screenshotBase64 returns image + sanitized text content parts
    const execRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid1, ...authHeader },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'hi0_execute', arguments: { code: 'hi0.result(42)' } },
      }),
    });
    assert.equal(execRes.status, 200);
    const execJson = (await execRes.json()) as {
      result: { isError: boolean; content: Array<{ type: string; data?: string; text?: string }> };
    };
    assert.equal(execJson.result.isError, false);
    assert.equal(execJson.result.content.length, 2);
    assert.equal(execJson.result.content[0]?.type, 'image');
    assert.equal(execJson.result.content[0]?.data, 'iVBORw0KGgo=');
    assert.doesNotMatch(execJson.result.content[1]?.text ?? '', /screenshotBase64/);
    assert.equal(toolCalls[0]?.sessionId, sid1);

    // External tools/call rejects hidden V1 primitive (shell_exec) with ACTION_BLOCKED
    const blockedV1Res = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid1, ...authHeader },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 41,
        method: 'tools/call',
        params: { name: 'shell_exec', arguments: { command: 'id' } },
      }),
    });
    assert.equal(blockedV1Res.status, 200);
    const blockedV1Json = (await blockedV1Res.json()) as {
      result: { isError: boolean; content: Array<{ text?: string }> };
    };
    assert.equal(blockedV1Json.result.isError, true);
    assert.match(blockedV1Json.result.content[0]?.text ?? '', /ACTION_BLOCKED|Code Mode/i);

    // Session eviction at maxSessions=2
    const init2 = await fetch(`${baseUrl}/mcp?user=codex`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-hi0-session-id': 'durable-1',
        ...authHeader,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'initialize', params: {} }),
    });
    const sid2 = init2.headers.get('mcp-session-id')!;
    const init3 = await fetch(`${baseUrl}/mcp?user=codex`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeader },
      body: JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'initialize', params: {} }),
    });
    const sid3 = init3.headers.get('mcp-session-id')!;
    assert.equal(handler.sessionCount(), 2);

    // DELETE on durable logical session must NOT end session tracker, while non-durable does
    const del2 = await fetch(`${baseUrl}/mcp`, {
      method: 'DELETE',
      headers: { 'Mcp-Session-Id': sid2, ...authHeader },
    });
    assert.equal(del2.status, 204);
    assert.deepEqual(endedSessions, []);

    const del3 = await fetch(`${baseUrl}/mcp`, {
      method: 'DELETE',
      headers: { 'Mcp-Session-Id': sid3, ...authHeader },
    });
    assert.equal(del3.status, 204);
    assert.deepEqual(endedSessions, [sid3]);

    // Malformed JSON -> 400 parse error -32700
    const badRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{bad json',
    });
    assert.equal(badRes.status, 400);
    const badJson = (await badRes.json()) as { error: { code: number } };
    assert.equal(badJson.error.code, -32700);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('DELETE /mcp requires authentication and enforces session ownership', async () => {
  const victimUser = {
    id: 'victim',
    name: 'Victim Agent',
    displayName: 'Victim Agent',
    role: 'agent' as const,
    source: 'mcp-host' as const,
    enabled: true,
    readonly: false,
    color: '#10b981',
    token: 'victim-tok',
    tokenPreview: 'victim-tok',
    createdAt: 1,
    lastSeenAt: 1,
    actionCount: 0,
    permissions: { desktopControl: true, shellExec: true, systemAdmin: false },
    trustLevel: 'collaborator' as const,
  };
  const attackerUser = {
    ...victimUser,
    id: 'attacker',
    name: 'Attacker Agent',
    displayName: 'Attacker Agent',
    token: 'attacker-tok',
    tokenPreview: 'attacker-tok',
  };
  const adminUser = {
    ...victimUser,
    id: 'admin',
    name: 'Admin',
    displayName: 'Admin',
    role: 'admin' as const,
    token: 'admin-tok',
    tokenPreview: 'admin-tok',
    permissions: { desktopControl: true, shellExec: true, systemAdmin: true },
  };
  const usersById = new Map<string, OsUser>([
    [victimUser.id, victimUser],
    [attackerUser.id, attackerUser],
    [adminUser.id, adminUser],
  ]);
  const usersByToken = new Map<string, OsUser>([
    [victimUser.token, victimUser],
    [attackerUser.token, attackerUser],
    [adminUser.token, adminUser],
  ]);

  const revokedSessions: string[] = [];
  const { handler, endedSessions } = createHarness({
    maxSessions: 10,
    isTrustedHubSession: (req) => req.headers['x-hub-session'] === 'trusted',
    mcpApp: {
      buildViewerMeta: () => {
        throw new Error('not used');
      },
      buildResourceDescriptors: () => [],
      readAppResource: () => null,
      handleEntrypointLaunch: async () => {
        throw new Error('not used');
      },
      revokeSession: (sid) => {
        revokedSessions.push(sid);
      },
    },
    osUsers: {
      resolveByToken: (tok) => usersByToken.get(tok) ?? null,
      resolveExisting: (id) => usersById.get(id) ?? null,
      touch: () => null,
      get: (id) => usersById.get(id) ?? null,
    },
  });

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const handled = await handler.handleRequest(req, res, url);
    if (!handled) {
      res.writeHead(404);
      res.end('not handled');
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Victim creates an active MCP session
    const initRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer victim-tok' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    assert.equal(initRes.status, 200);
    const victimSid = initRes.headers.get('mcp-session-id')!;
    assert.ok(victimSid);
    assert.equal(handler.sessionCount(), 1);

    // Unauthenticated DELETE /mcp -> 401 and preserves session + viewer grant
    const unauthDel = await fetch(`${baseUrl}/mcp`, {
      method: 'DELETE',
      headers: { 'Mcp-Session-Id': victimSid },
    });
    assert.equal(unauthDel.status, 401);
    assert.equal(handler.sessionCount(), 1);
    assert.deepEqual<string[]>(revokedSessions, []);
    assert.deepEqual<string[]>(endedSessions, []);

    // Invalid token DELETE /mcp -> 403 and preserves session
    const badTokDel = await fetch(`${baseUrl}/mcp`, {
      method: 'DELETE',
      headers: { 'Mcp-Session-Id': victimSid, Authorization: 'Bearer wrong-tok' },
    });
    assert.equal(badTokDel.status, 403);
    assert.equal(handler.sessionCount(), 1);
    assert.deepEqual<string[]>(revokedSessions, []);

    // Cross-user DELETE /mcp targeting victim's active session -> 403 and preserves session
    const crossUserDel = await fetch(`${baseUrl}/mcp`, {
      method: 'DELETE',
      headers: { 'Mcp-Session-Id': victimSid, Authorization: 'Bearer attacker-tok' },
    });
    assert.equal(crossUserDel.status, 403);
    assert.equal(handler.sessionCount(), 1);
    assert.deepEqual<string[]>(revokedSessions, []);
    assert.deepEqual<string[]>(endedSessions, []);

    // Cross-user DELETE /mcp targeting victim's sessionless viewer key -> 403 and does not revoke
    const crossUserSessionlessDel = await fetch(`${baseUrl}/mcp`, {
      method: 'DELETE',
      headers: { 'Mcp-Session-Id': 'victim', Authorization: 'Bearer attacker-tok' },
    });
    assert.equal(crossUserSessionlessDel.status, 403);
    assert.deepEqual<string[]>(revokedSessions, []);
    assert.deepEqual<string[]>(endedSessions, []);

    // Authenticated DELETE /mcp for unknown/expired session ID -> idempotent 204 without revoking
    const unknownDel = await fetch(`${baseUrl}/mcp`, {
      method: 'DELETE',
      headers: { 'Mcp-Session-Id': 'expired-unknown-sid', Authorization: 'Bearer attacker-tok' },
    });
    assert.equal(unknownDel.status, 204);
    assert.deepEqual<string[]>(revokedSessions, []);
    assert.deepEqual<string[]>(endedSessions, []);

    // Owner DELETE /mcp for own sessionless viewer key -> 204 and revokes
    const ownSessionlessDel = await fetch(`${baseUrl}/mcp`, {
      method: 'DELETE',
      headers: { 'Mcp-Session-Id': 'victim', Authorization: 'Bearer victim-tok' },
    });
    assert.equal(ownSessionlessDel.status, 204);
    assert.deepEqual(revokedSessions, ['victim']);
    assert.deepEqual(endedSessions, ['victim']);

    // Owner DELETE /mcp for own active session -> 204 and revokes
    const ownerDel = await fetch(`${baseUrl}/mcp`, {
      method: 'DELETE',
      headers: { 'Mcp-Session-Id': victimSid, Authorization: 'Bearer victim-tok' },
    });
    assert.equal(ownerDel.status, 204);
    assert.equal(handler.sessionCount(), 0);
    assert.deepEqual(revokedSessions, ['victim', victimSid]);
    assert.deepEqual(endedSessions, ['victim', victimSid]);

    // Trusted Hub admin session can revoke another user's active session -> 204
    const initRes2 = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer victim-tok' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'initialize', params: {} }),
    });
    const victimSid2 = initRes2.headers.get('mcp-session-id')!;
    const adminDel = await fetch(`${baseUrl}/mcp`, {
      method: 'DELETE',
      headers: { 'Mcp-Session-Id': victimSid2, 'x-hub-session': 'trusted' },
    });
    assert.equal(adminDel.status, 204);
    assert.equal(handler.sessionCount(), 0);
    assert.ok(revokedSessions.includes(victimSid2));
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('POST /mcp notifications/cancelled requires auth, enforces session ownership, and scopes cancellation by user', async () => {
  const victimUser = {
    id: 'victim',
    name: 'Victim Agent',
    displayName: 'Victim Agent',
    role: 'agent' as const,
    source: 'mcp-host' as const,
    enabled: true,
    readonly: false,
    color: '#10b981',
    token: 'victim-tok',
    tokenPreview: 'victim-tok',
    createdAt: 1,
    lastSeenAt: 1,
    actionCount: 0,
    permissions: { desktopControl: true, shellExec: true, systemAdmin: false },
    trustLevel: 'collaborator' as const,
  };
  const attackerUser = {
    ...victimUser,
    id: 'attacker',
    name: 'Attacker Agent',
    displayName: 'Attacker Agent',
    token: 'attacker-tok',
    tokenPreview: 'attacker-tok',
  };
  const usersById = new Map([
    [victimUser.id, victimUser],
    [attackerUser.id, attackerUser],
  ]);
  const usersByToken = new Map([
    [victimUser.token, victimUser],
    [attackerUser.token, attackerUser],
  ]);

  const inFlightSignals = new Map<string, AbortSignal>();
  const resolvers = new Map<string, () => void>();
  const startedResolvers = new Map<string, () => void>();
  const waitCallStarted = (tag: string) =>
    new Promise<void>((resolve) => {
      if (inFlightSignals.has(tag)) {
        resolve();
      } else {
        startedResolvers.set(tag, resolve);
      }
    });

  const { handler } = createHarness({
    maxSessions: 10,
    osUsers: {
      resolveByToken: (tok) => usersByToken.get(tok) ?? null,
      resolveExisting: (id) => usersById.get(id) ?? null,
      touch: () => null,
      get: (id) => usersById.get(id) ?? null,
    },
    runMcpTool: async (_tool, args, ctx) => {
      const tag = String(args.tag ?? 'default');
      if (ctx.signal) {
        inFlightSignals.set(tag, ctx.signal);
      }
      startedResolvers.get(tag)?.();
      startedResolvers.delete(tag);
      await new Promise<void>((resolve) => {
        resolvers.set(tag, resolve);
        ctx.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      return {
        ok: true,
        epoch: 1,
        controlState: 'AGENT_CONTROL',
        disposition: { delivery: 'confirmed', retry: 'safe' },
        data: { tag },
      } satisfies ToolResponse<unknown>;
    },
  });

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const handled = await handler.handleRequest(req, res, url);
    if (!handled) {
      res.writeHead(404);
      res.end('not handled');
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Sessioned tools/call by victim (id=10)
    const initRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer victim-tok' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    assert.equal(initRes.status, 200);
    const victimSid = initRes.headers.get('mcp-session-id')!;

    const sessionedCallPromise = fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Mcp-Session-Id': victimSid,
        Authorization: 'Bearer victim-tok',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: { name: 'hi0_search', arguments: { tag: 'sessioned' } },
      }),
    });
    await waitCallStarted('sessioned');
    const sessionedSignal = inFlightSignals.get('sessioned')!;
    assert.equal(sessionedSignal.aborted, false);

    // Unauthenticated notifications/cancelled -> 401 (-32001), victim call not aborted
    const unauthCancel = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': victimSid },
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 10 },
      }),
    });
    assert.equal(unauthCancel.status, 401);
    const unauthCancelJson = (await unauthCancel.json()) as { error: { code: number } };
    assert.equal(unauthCancelJson.error.code, -32001);
    assert.equal(sessionedSignal.aborted, false);

    // Cross-user notifications/cancelled with victim's Mcp-Session-Id -> 403 (-32001), victim call not aborted
    const crossUserCancel = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Mcp-Session-Id': victimSid,
        Authorization: 'Bearer attacker-tok',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 10 },
      }),
    });
    assert.equal(crossUserCancel.status, 403);
    const crossUserCancelJson = (await crossUserCancel.json()) as { error: { code: number } };
    assert.equal(crossUserCancelJson.error.code, -32001);
    assert.equal(sessionedSignal.aborted, false);

    // Owner notifications/cancelled with matching session -> 202 and aborts own call
    const ownerCancel = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Mcp-Session-Id': victimSid,
        Authorization: 'Bearer victim-tok',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 10 },
      }),
    });
    assert.equal(ownerCancel.status, 202);
    assert.equal(sessionedSignal.aborted, true);
    const sessionedCallRes = await sessionedCallPromise;
    assert.equal(sessionedCallRes.status, 202);

    // Authenticated notifications/cancelled for already-finished requestId -> 202
    const finishedCancel = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Mcp-Session-Id': victimSid,
        Authorization: 'Bearer victim-tok',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 10 },
      }),
    });
    assert.equal(finishedCancel.status, 202);

    // 2. Sessionless tools/call by victim (id=1, no Mcp-Session-Id)
    const sessionlessCallPromise = fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer victim-tok' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'hi0_search', arguments: { tag: 'sessionless' } },
      }),
    });
    await waitCallStarted('sessionless');
    const sessionlessSignal = inFlightSignals.get('sessionless')!;
    assert.equal(sessionlessSignal.aborted, false);

    // Unauthenticated sessionless notifications/cancelled -> 401, victim call not aborted
    const unauthSessionlessCancel = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 1 },
      }),
    });
    assert.equal(unauthSessionlessCancel.status, 401);
    assert.equal(sessionlessSignal.aborted, false);

    // Cross-user sessionless notifications/cancelled with same requestId -> 202, victim call NOT aborted
    const crossUserSessionlessCancel = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer attacker-tok' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 1 },
      }),
    });
    assert.equal(crossUserSessionlessCancel.status, 202);
    assert.equal(sessionlessSignal.aborted, false);

    // Owner sessionless notifications/cancelled -> 202 and aborts own sessionless call
    const ownerSessionlessCancel = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer victim-tok' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 1 },
      }),
    });
    assert.equal(ownerSessionlessCancel.status, 202);
    assert.equal(sessionlessSignal.aborted, true);
    const sessionlessCallRes = await sessionlessCallPromise;
    assert.equal(sessionlessCallRes.status, 202);
  } finally {
    for (const resolve of resolvers.values()) resolve();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
