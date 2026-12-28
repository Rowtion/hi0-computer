import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { HubServerEvent, ToolResponse } from '@hi0/protocol';
import type { ActivityEntry, ActivityStreamEvent } from '../src/activity.js';
import { InputArbiter } from '../src/arbiter.js';
import type {
  CodeModeDispatcher,
  CodeModeExecutionOptions,
  CodeModeRpcRequest,
  CodeModeRpcResponse,
} from '../src/code-mode-bridge.js';
import { DeclaredOutputsStore } from '../src/declared-outputs.js';
import { createMcpActionRunner } from '../src/mcp-action-runner.js';
import type { createMcpRuntime } from '../src/mcp-runtime.js';
import { createMcpHttpRouteHandler, type McpHttpRouteDeps } from '../src/routes/mcp-http-routes.js';
import { ShellRunRegistry } from '../src/shell-stream.js';
import { OsUserManager, type OsUser } from '../src/users.js';
import { AppleContainerVmDriver, type VmStatus } from '../src/vm-driver.js';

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
      headers: { 'Content-Type': 'application/json', 'x-hi0-session-id': 'durable-1', ...authHeader },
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

test('POST /mcp initialize always generates a fresh server-side Mcp-Session-Id and prevents cross-user session takeover', async () => {
  const victimUser: OsUser = {
    id: 'victim',
    name: 'Victim Agent',
    displayName: 'Victim Agent',
    role: 'agent',
    source: 'mcp-host',
    enabled: true,
    readonly: false,
    color: '#10b981',
    token: 'victim-tok',
    tokenPreview: 'victim-tok',
    createdAt: 1,
    lastSeenAt: 1,
    actionCount: 0,
    permissions: { desktopControl: true, shellExec: true, systemAdmin: false },
    trustLevel: 'collaborator',
  };
  const attackerUser: OsUser = {
    ...victimUser,
    id: 'attacker',
    name: 'Attacker Agent',
    displayName: 'Attacker Agent',
    token: 'attacker-tok',
    tokenPreview: 'attacker-tok',
  };
  const usersById = new Map<string, OsUser>([
    [victimUser.id, victimUser],
    [attackerUser.id, attackerUser],
  ]);
  const usersByToken = new Map<string, OsUser>([
    [victimUser.token, victimUser],
    [attackerUser.token, attackerUser],
  ]);

  const revokedSessions: string[] = [];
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

  const { handler, endedSessions } = createHarness({
    maxSessions: 10,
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
    // 1. Victim initializes a session and starts an in-flight tool call
    const victimInit = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer victim-tok' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', clientInfo: { name: 'victim-client' } },
      }),
    });
    assert.equal(victimInit.status, 200);
    const victimSid = victimInit.headers.get('mcp-session-id')!;
    assert.ok(victimSid);
    assert.equal(handler.sessionCount(), 1);

    const victimCallPromise = fetch(`${baseUrl}/mcp`, {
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
        params: { name: 'hi0_search', arguments: { tag: 'victim-call' } },
      }),
    });
    await waitCallStarted('victim-call');
    const victimSignal = inFlightSignals.get('victim-call')!;
    assert.equal(victimSignal.aborted, false);

    // 2. Attacker calls initialize supplying victim's active Mcp-Session-Id -> receives fresh UUID, does not hijack victim's session
    const hijackActive = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Mcp-Session-Id': victimSid,
        Authorization: 'Bearer attacker-tok',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', clientInfo: { name: 'attacker-client' } },
      }),
    });
    assert.equal(hijackActive.status, 200);
    const attackerSid1 = hijackActive.headers.get('mcp-session-id')!;
    assert.ok(attackerSid1);
    assert.notEqual(attackerSid1, victimSid);
    assert.equal(handler.sessionCount(), 2);

    // Attacker still cannot cancel victim's in-flight call or delete victim's session
    const attackerCancel = await fetch(`${baseUrl}/mcp`, {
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
    assert.equal(attackerCancel.status, 403);
    assert.equal(victimSignal.aborted, false);

    const attackerDelActive = await fetch(`${baseUrl}/mcp`, {
      method: 'DELETE',
      headers: { 'Mcp-Session-Id': victimSid, Authorization: 'Bearer attacker-tok' },
    });
    assert.equal(attackerDelActive.status, 403);
    assert.equal(handler.sessionCount(), 2);
    assert.deepEqual<string[]>(revokedSessions, []);
    assert.deepEqual<string[]>(endedSessions, []);

    // Victim is NOT locked out of cancelling their own in-flight request
    const victimCancel = await fetch(`${baseUrl}/mcp`, {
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
    assert.equal(victimCancel.status, 202);
    assert.equal(victimSignal.aborted, true);
    const victimCallRes = await victimCallPromise;
    assert.equal(victimCallRes.status, 202);

    // 3. Attacker calls initialize supplying victim's userId -> receives fresh UUID, cannot claim userId key
    const hijackUserId = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Mcp-Session-Id': victimUser.id,
        Authorization: 'Bearer attacker-tok',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', clientInfo: { name: 'attacker-client' } },
      }),
    });
    assert.equal(hijackUserId.status, 200);
    const attackerSid2 = hijackUserId.headers.get('mcp-session-id')!;
    assert.ok(attackerSid2);
    assert.notEqual(attackerSid2, victimUser.id);
    assert.notEqual(attackerSid2, attackerSid1);

    const attackerDelUserId = await fetch(`${baseUrl}/mcp`, {
      method: 'DELETE',
      headers: { 'Mcp-Session-Id': victimUser.id, Authorization: 'Bearer attacker-tok' },
    });
    assert.equal(attackerDelUserId.status, 403);
    assert.deepEqual<string[]>(revokedSessions, []);
    assert.deepEqual<string[]>(endedSessions, []);

    // 4. Same-user initialize with a stale Mcp-Session-Id header also receives a fresh server-assigned UUID
    const victimReinit = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Mcp-Session-Id': victimSid,
        Authorization: 'Bearer victim-tok',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', clientInfo: { name: 'victim-client' } },
      }),
    });
    assert.equal(victimReinit.status, 200);
    const victimSid2 = victimReinit.headers.get('mcp-session-id')!;
    assert.ok(victimSid2);
    assert.notEqual(victimSid2, victimSid);

    // Victim can still delete their original active session
    const victimDel = await fetch(`${baseUrl}/mcp`, {
      method: 'DELETE',
      headers: { 'Mcp-Session-Id': victimSid, Authorization: 'Bearer victim-tok' },
    });
    assert.equal(victimDel.status, 204);
    assert.deepEqual(revokedSessions, [victimSid]);
    assert.deepEqual(endedSessions, [victimSid]);
  } finally {
    for (const resolve of resolvers.values()) resolve();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('MCP HTTP initialize, static resource discovery, and warm resources/read never block on vm.status(), with cold-cache fallback for resources/read', async () => {
  let liveStatusCalls = 0;
  let cachedStatus: VmStatus | null = null;
  let releaseDelayedStatus = () => {};
  let shouldDelayStatus = true;

  const liveVmStatus: VmStatus = {
    runtime: 'docker',
    vmName: 'hi0-computer',
    image: 'hi0-runtime:v1',
    guestArch: 'amd64',
    vmRunning: true,
    waylandReady: true,
    firewallActive: true,
    blockedCidrs: [],
    resources: {
      cpuCores: 4,
      memoryTotalMb: 4096,
      memoryAvailableMb: 2048,
      diskTotalGb: 100,
      diskFreeGb: 42,
    },
    workspaceDir: '/workspace',
    linkedFolders: [],
    apps: [
      {
        id: 'chromium',
        title: 'Chromium',
        kind: 'desktop',
        installed: true,
        preinstalled: true,
        running: true,
        pid: 1234,
      },
    ],
  };

  const { handler } = createHarness({
    maxSessions: 10,
    vm: {
      status: async () => {
        liveStatusCalls += 1;
        if (shouldDelayStatus) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 4_000);
            timer.unref?.();
            releaseDelayedStatus = () => {
              clearTimeout(timer);
              resolve();
            };
          });
        }
        return liveVmStatus;
      },
      getCachedStatus: () => cachedStatus,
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
  const authHeaders = {
    'Content-Type': 'application/json',
    Authorization: 'Bearer valid-tok',
  };

  try {
    // 1. Cold cache: initialize returns immediately without awaiting vm.status() and omits resource hints
    const coldStart = Date.now();
    const coldInitRes = await fetch(`${baseUrl}/mcp?user=codex`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', clientInfo: { name: 'codex' } },
      }),
    });
    const coldElapsedMs = Date.now() - coldStart;
    assert.equal(coldInitRes.status, 200);
    assert.ok(coldElapsedMs < 500, `Cold initialize must return immediately, took ${coldElapsedMs}ms`);
    assert.equal(liveStatusCalls, 0, 'initialize must not await live vm.status()');
    const sid = coldInitRes.headers.get('mcp-session-id');
    assert.ok(sid);
    const coldInitJson = (await coldInitRes.json()) as {
      jsonrpc: string;
      id: number;
      result: {
        protocolVersion: string;
        capabilities: Record<string, unknown>;
        serverInfo: { name: string };
        instructions: string;
      };
    };
    assert.equal(coldInitJson.jsonrpc, '2.0');
    assert.equal(coldInitJson.id, 1);
    assert.equal(coldInitJson.result.protocolVersion, '2025-03-26');
    assert.equal(coldInitJson.result.serverInfo.name, 'hi0-computer');
    assert.doesNotMatch(coldInitJson.result.instructions, /resources:/);

    // 2. Warm cache: initialize returns immediately and includes CPU, memory, and disk hints
    cachedStatus = liveVmStatus;
    const warmStart = Date.now();
    const warmInitRes = await fetch(`${baseUrl}/mcp?user=codex`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', clientInfo: { name: 'codex' } },
      }),
    });
    const warmElapsedMs = Date.now() - warmStart;
    assert.equal(warmInitRes.status, 200);
    assert.ok(warmElapsedMs < 500, `Warm initialize must return immediately, took ${warmElapsedMs}ms`);
    assert.equal(liveStatusCalls, 0);
    const warmInitJson = (await warmInitRes.json()) as {
      result: { instructions: string };
    };
    assert.match(
      warmInitJson.result.instructions,
      /resources: 4 vCPU, 4096 MB RAM \(2048 MB free\), 42 GB disk free/,
    );

    // 3. Static resources/list and resources/templates/list return immediately without calling vm.status()
    const listStart = Date.now();
    const listRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { ...authHeaders, 'Mcp-Session-Id': sid },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'resources/list', params: {} }),
    });
    const listElapsedMs = Date.now() - listStart;
    assert.equal(listRes.status, 200);
    assert.ok(listElapsedMs < 500, `resources/list must return immediately, took ${listElapsedMs}ms`);
    const listJson = (await listRes.json()) as {
      jsonrpc: string;
      id: number;
      result: { resources: Array<{ uri: string; name: string; mimeType: string }> };
    };
    assert.equal(listJson.jsonrpc, '2.0');
    assert.equal(listJson.id, 3);
    assert.deepEqual(
      listJson.result.resources.map((r) => r.uri),
      ['hi0://space/overview'],
    );

    const templatesRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { ...authHeaders, 'Mcp-Session-Id': sid },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'resources/templates/list',
        params: {},
      }),
    });
    assert.equal(templatesRes.status, 200);
    assert.deepEqual(await templatesRes.json(), {
      jsonrpc: '2.0',
      id: 4,
      result: { resourceTemplates: [] },
    });
    assert.equal(liveStatusCalls, 0, 'Static resource discovery must not call vm.status()');

    // 4. Warm cache: resources/read for hi0://space/overview serves cached status without awaiting vm.status()
    const warmReadStart = Date.now();
    const warmReadRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { ...authHeaders, 'Mcp-Session-Id': sid },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'resources/read',
        params: { uri: 'hi0://space/overview' },
      }),
    });
    const warmReadElapsedMs = Date.now() - warmReadStart;
    assert.equal(warmReadRes.status, 200);
    assert.ok(
      warmReadElapsedMs < 500,
      `Warm resources/read must return immediately, took ${warmReadElapsedMs}ms`,
    );
    assert.equal(
      liveStatusCalls,
      0,
      'Warm resources/read for hi0://space/overview must not block on live vm.status()',
    );
    const warmReadJson = (await warmReadRes.json()) as {
      result: { contents: Array<{ uri: string; text: string }> };
    };
    const warmOverview = JSON.parse(warmReadJson.result.contents[0]?.text ?? '{}') as {
      vmRunning: boolean;
      waylandReady: boolean;
      resources?: { cpuCores?: number; memoryTotalMb?: number; diskFreeGb?: number };
      installedApps?: Array<{ id: string }>;
    };
    assert.equal(warmOverview.vmRunning, true);
    assert.equal(warmOverview.waylandReady, true);
    assert.equal(warmOverview.resources?.cpuCores, 4);
    assert.equal(warmOverview.resources?.memoryTotalMb, 4096);
    assert.equal(warmOverview.resources?.diskFreeGb, 42);
    assert.ok(warmOverview.installedApps?.some((a) => a.id === 'chromium'));

    // 5. Cold cache: resources/read for hi0://space/overview falls back to live vm.status()
    cachedStatus = null;
    shouldDelayStatus = false;
    const coldReadRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { ...authHeaders, 'Mcp-Session-Id': sid },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 6,
        method: 'resources/read',
        params: { uri: 'hi0://space/overview' },
      }),
    });
    assert.equal(coldReadRes.status, 200);
    assert.equal(
      liveStatusCalls,
      1,
      'Cold resources/read for hi0://space/overview must fall back to live vm.status()',
    );
    const coldReadJson = (await coldReadRes.json()) as {
      result: { contents: Array<{ uri: string; text: string }> };
    };
    const coldOverview = JSON.parse(coldReadJson.result.contents[0]?.text ?? '{}') as {
      vmRunning: boolean;
      waylandReady: boolean;
      resources?: { cpuCores?: number; memoryTotalMb?: number; diskFreeGb?: number };
      installedApps?: Array<{ id: string }>;
    };
    assert.equal(coldOverview.vmRunning, true);
    assert.equal(coldOverview.waylandReady, true);
    assert.equal(coldOverview.resources?.cpuCores, 4);
    assert.equal(coldOverview.resources?.memoryTotalMb, 4096);
    assert.equal(coldOverview.resources?.diskFreeGb, 42);
    assert.ok(coldOverview.installedApps?.some((a) => a.id === 'chromium'));
  } finally {
    releaseDelayedStatus();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('BaseHttpGuestVmDriver.getCachedStatus caches snapshots with TTL, coalesces background refreshes, and clears on reset/restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-vm-status-cache-'));
  let healthCalls = 0;
  let failHealth = false;
  let hasSlowHealthPending = false;
  let resolveSlowHealth = () => {};
  let slowHealth = false;

  const launcher = createServer((_req, res) => {
    healthCalls += 1;
    const finish = () => {
      if (failHealth) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          waylandReady: true,
          firewallActive: true,
          blockedCidrs: [],
          resources: {
            cpuCores: 4,
            memoryTotalMb: 4096,
            memoryAvailableMb: 3000,
            diskTotalGb: 100,
            diskFreeGb: 64,
          },
          apps: [],
        }),
      );
    };
    if (slowHealth) {
      hasSlowHealthPending = true;
      resolveSlowHealth = () => {
        hasSlowHealthPending = false;
        finish();
      };
      return;
    }
    finish();
  });
  await new Promise<void>((resolve) => launcher.listen(0, '127.0.0.1', resolve));
  const launcherAddr = launcher.address();
  assert.ok(launcherAddr && typeof launcherAddr === 'object');

  try {
    const vm = new AppleContainerVmDriver({
      baseDataDir: dir,
      launcherPort: launcherAddr.port,
      cpus: 4,
      memory: '4G',
      execContainer: async (args) => {
        if (args[0] === 'system' && args[1] === 'status') return 'running';
        if (args[0] === 'list') return '[]';
        return '';
      },
    });
    vm.applyNetworkEgressPolicy = async (policy) => ({
      ok: true,
      firewallActive: true,
      mode: policy.mode,
      allowedDomains: policy.allowedDomains,
      appliedAt: Date.now(),
    });

    // 1. Cold cache: repeated getCachedStatus() calls return null immediately and coalesce into one background status() refresh
    slowHealth = true;
    assert.equal(vm.getCachedStatus(), null);
    assert.equal(vm.getCachedStatus(), null);
    assert.equal(vm.getCachedStatus(), null);
    const deadline = Date.now() + 2000;
    while (!hasSlowHealthPending && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(healthCalls, 1, 'Repeated cold getCachedStatus() calls must coalesce into one /health request');
    resolveSlowHealth();
    resolveSlowHealth = () => {};
    slowHealth = false;

    const warmDeadline = Date.now() + 2000;
    while (vm.getCachedStatus() === null && Date.now() < warmDeadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const cached = vm.getCachedStatus();
    assert.ok(cached, 'Background refresh should warm the status cache');
    assert.equal(cached.vmRunning, true);
    assert.equal(cached.resources?.cpuCores, 4);
    assert.equal(cached.resources?.memoryTotalMb, 4096);
    assert.equal(cached.resources?.diskFreeGb, 64);

    // 2. Warm cache hit within TTL does not issue another /health request
    const callsBeforeHit = healthCalls;
    assert.equal(vm.getCachedStatus(15_000)?.resources?.diskFreeGb, 64);
    assert.equal(healthCalls, callsBeforeHit);

    // 3. Expired TTL (maxAgeMs=0) returns null and triggers one background refresh
    assert.equal(vm.getCachedStatus(0), null);
    const refreshDeadline = Date.now() + 2000;
    while (healthCalls === callsBeforeHit && Date.now() < refreshDeadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(healthCalls, callsBeforeHit + 1);

    // 4. Lifecycle reset clears the cached status before repopulating via waitForGuestReadyUnlocked()
    const resetStatus = await vm.reset();
    assert.equal(resetStatus.waylandReady, true);
    assert.equal(vm.getCachedStatus()?.waylandReady, true);

    // 5. Failed background refresh is swallowed without throwing
    failHealth = true;
    assert.equal(vm.getCachedStatus(0), null);
    await new Promise((r) => setTimeout(r, 50));
  } finally {
    if (hasSlowHealthPending) resolveSlowHealth();
    launcher.closeAllConnections?.();
    await new Promise<void>((resolve) => launcher.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP /mcp and /api/mcp/call propagate auth context (1 resolveByToken, 1 touch), enforce live nested RBAC/revocation, and skip headless postActionEmitChain', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-auth-prop-'));
  const osUsers = new OsUserManager();
  const collabUser = osUsers.create({ id: 'collab-agent', displayName: 'Collab Agent' });
  const restrictedUser = osUsers.create({
    id: 'no-desktop-agent',
    displayName: 'Shell Only Agent',
    permissions: { desktopControl: false, shellExec: true },
  });

  let resolveByTokenCalls = 0;
  let touchCalls = 0;
  let checkToolAccessCalls = 0;
  const origResolveByToken = osUsers.resolveByToken.bind(osUsers);
  const origTouch = osUsers.touch.bind(osUsers);
  const origCheckToolAccess = osUsers.checkToolAccess.bind(osUsers);

  osUsers.resolveByToken = (tok: string) => {
    resolveByTokenCalls += 1;
    return origResolveByToken(tok);
  };
  osUsers.touch = (userId: string, inc?: boolean) => {
    touchCalls += 1;
    return origTouch(userId, inc);
  };
  osUsers.checkToolAccess = (user: OsUser, tool: string, input?: Record<string, unknown>) => {
    checkToolAccessCalls += 1;
    return origCheckToolAccess(user, tool, input);
  };

  let hasSubscribers = false;
  type SnapMap = Map<string, { mtimeMs: number; size: number }>;
  const deferredSnaps: Array<{ resolve: (v: SnapMap) => void }> = [];
  const activityLog: ActivityEntry[] = [];
  const activityEvents: ActivityStreamEvent[] = [];
  const controlEvents: HubServerEvent[] = [];

  let nextRpcScript:
    | ((onRpc: (req: CodeModeRpcRequest) => Promise<CodeModeRpcResponse>) => Promise<unknown>)
    | null = null;

  const fakeDispatcher: CodeModeDispatcher = {
    execute: async (req: CodeModeExecutionOptions) => {
      const value = nextRpcScript ? await nextRpcScript(req.onRpcCall) : { ok: true };
      return {
        ok: true,
        exitCode: 0,
        timedOut: false,
        aborted: false,
        result: value,
        stdoutTail: '',
        stderrTail: '',
        elapsedMs: 2,
        rpcCount: 0,
      };
    },
    dispose: () => {},
  } as unknown as CodeModeDispatcher;

  const fakeMcpRuntime = {
    executeTool: async (tool: string, input: Record<string, unknown>) => ({
      ok: true,
      data: { tool, input },
      epoch: 1,
      controlState: 'AGENT_CONTROL' as const,
      disposition: { delivery: 'confirmed' as const, retry: 'safe' as const },
    }),
  };

  const arbiter = new InputArbiter({ initialState: 'AGENT_CONTROL' });
  const { runMcpTool } = createMcpActionRunner({
    autoYieldOnAgentTask: false,
    workspaceDir: wsDir,
    arbiter,
    osUsers,
    shellRuns: new ShellRunRegistry(),
    declaredOutputs: new DeclaredOutputsStore({ getSpaceDir: () => wsDir }),
    outputOwners: new Map(),
    activityLog,
    activeCodeModeAborts: new Set(),
    getMcpRuntime: () => fakeMcpRuntime as unknown as ReturnType<typeof createMcpRuntime>,
    getShadow: () => undefined,
    getSessionTracker: () => null,
    getCurrentSpaceState: () => ({
      initialized: true,
      spaceDir: wsDir,
      defaultSpaceDir: wsDir,
      linkedFolders: [],
    }),
    getEffectiveSpaceRoots: () => [],
    getNetworkEgressPolicy: () => ({ mode: 'all', allowedDomains: [] }),
    getOrCreateCodeModeDispatcher: () => fakeDispatcher,
    recordMcpClient: (c) => c ?? 'test',
    listOutputsWithOwners: async () => [],
    findLinkedFolderForHostPath: () => ({ approved: false }),
    requestHostFolderLinkFromMcp: async () => ({ approved: false, reason: 'denied' }),
    isFolderApprovalTakeoverActive: () => false,
    setFolderApprovalTakeoverActive: () => {},
    hasPendingFolderLinkRequests: () => false,
    cancelAllPendingFolderLinkRequests: () => {},
    getLastHumanClientId: () => 'human',
    setLastHumanClientId: () => {},
    clearExternalAgentIdleTimer: () => {},
    incrementActiveExternalAgentTools: () => {},
    decrementActiveExternalAgentTools: () => 0,
    scheduleExternalAgentIdleYield: () => {},
    nextSeq: () => controlEvents.length + 1,
    makeStateEvent: () => ({
      type: 'session.state',
      seq: 1,
      state: 'AGENT_CONTROL',
      epoch: 1,
      controllerClientId: null,
      locked: false,
    }),
    broadcastControlEvent: (ev) => {
      controlEvents.push(ev);
    },
    broadcastActivityEvent: (ev) => {
      activityEvents.push(ev);
    },
    hasActivitySubscribers: () => hasSubscribers,
    snapshotWorkspaceTree: () =>
      new Promise<SnapMap>((resolve) => {
        deferredSnaps.push({ resolve });
      }),
  });

  const handler = createMcpHttpRouteHandler({
    getActivePort: () => 1108,
    osUsers,
    sessionTracker: { endSessionBucket: () => {} },
    arbiter,
    workspaceDir: wsDir,
    getCurrentSpaceState: () => ({ spaceDir: wsDir, linkedFolders: [] }),
    activeMcpToolDefinitions: [
      { name: 'hi0_search', description: 'Search', inputSchema: { type: 'object', properties: {} } },
      { name: 'hi0_execute', description: 'Execute', inputSchema: { type: 'object', properties: {} } },
    ],
    readJsonBody: async (req) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
    },
    sendJson: (res, status, payload) => {
      const raw = JSON.stringify(payload);
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(raw),
      });
      res.end(raw);
    },
    extractBearerToken: (req) => {
      const auth = req.headers.authorization;
      if (typeof auth === 'string' && auth.startsWith('Bearer ')) return auth.slice(7).trim();
      return undefined;
    },
    recordMcpClient: () => {},
    touchExternalAgentIdleTimer: () => {},
    runMcpTool,
  });

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const handled = await handler.handleRequest(req, res, url);
    if (!handled) {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Streamable HTTP POST /mcp with 5 nested hi0_execute RPCs:
    //    resolveByToken() runs ONCE, touch() runs ONCE, checkToolAccess() runs 1 (outer) + 5 (nested) = 6
    resolveByTokenCalls = 0;
    touchCalls = 0;
    checkToolAccessCalls = 0;
    activityEvents.length = 0;
    nextRpcScript = async (onRpc) => {
      const results = [];
      for (let i = 0; i < 5; i += 1) {
        results.push(
          await onRpc({
            id: `step-${i}`,
            method: 'workspace_files',
            params: { action: 'list', path: '/workspace' },
          }),
        );
      }
      return results;
    };

    const mcpRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${collabUser.token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'hi0_execute', arguments: { code: 'multi_step()' } },
      }),
    });
    assert.equal(mcpRes.status, 200);
    const mcpJson = (await mcpRes.json()) as { result?: { isError?: boolean } };
    assert.equal(mcpJson.result?.isError, false);
    assert.equal(resolveByTokenCalls, 1, 'POST /mcp must call resolveByToken() exactly once');
    assert.equal(touchCalls, 1, 'POST /mcp must call touch() exactly once across outer + nested RPCs');
    assert.equal(checkToolAccessCalls, 6, 'checkToolAccess() must run once for outer + once per nested RPC');

    // Verify nested RPCs emitted activity.done immediately even while outer wsBeforePromise is still pending
    const nestedDoneCount = activityEvents.filter(
      (e) => e.type === 'activity.done' && e.entry.tool === 'workspace_files',
    ).length;
    assert.equal(
      nestedDoneCount,
      5,
      'Headless nested RPCs must emit without blocking behind postActionEmitChain',
    );
    while (deferredSnaps.length > 0) deferredSnaps.shift()!.resolve(new Map());

    // 2. REST POST /api/mcp/call with 3 nested RPCs:
    //    resolveByToken() runs ONCE, touch() runs ONCE
    resolveByTokenCalls = 0;
    touchCalls = 0;
    checkToolAccessCalls = 0;
    nextRpcScript = async (onRpc) => {
      const results = [];
      for (let i = 0; i < 3; i += 1) {
        results.push(
          await onRpc({
            id: `rest-step-${i}`,
            method: 'shell_exec',
            params: { command: `echo ${i}` },
          }),
        );
      }
      return results;
    };

    const restRes = await fetch(`${baseUrl}/api/mcp/call`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${collabUser.token}`,
      },
      body: JSON.stringify({
        tool: 'hi0_execute',
        input: { code: 'rest_multi_step()' },
      }),
    });
    assert.equal(restRes.status, 200);
    const restJson = (await restRes.json()) as { ok?: boolean };
    assert.equal(restJson.ok, true);
    assert.equal(resolveByTokenCalls, 1, 'POST /api/mcp/call must call resolveByToken() exactly once');
    assert.equal(touchCalls, 1, 'POST /api/mcp/call must call touch() exactly once across outer + nested RPCs');
    assert.equal(checkToolAccessCalls, 4, 'checkToolAccess() must run once for outer + once per nested RPC');
    while (deferredSnaps.length > 0) deferredSnaps.shift()!.resolve(new Map());

    // 3. Security: restricted user (desktopControl=false, shellExec=true) is allowed hi0_execute and shell_exec,
    //    but BLOCKED on nested ui_act, and immediately blocked if switched to readonly or disabled mid-script
    let nestedUiActRes: CodeModeRpcResponse | null = null;
    let nestedShellAfterReadonly: CodeModeRpcResponse | null = null;
    let nestedWriteAfterReadonly: CodeModeRpcResponse | null = null;
    let nestedAfterDisable: CodeModeRpcResponse | null = null;
    nextRpcScript = async (onRpc) => {
      // Allowed nested shell_exec
      const okShell = await onRpc({
        id: 'sec-1',
        method: 'shell_exec',
        params: { command: 'echo allowed' },
      });
      assert.equal(okShell.ok, true);

      // Disallowed nested ui_act (desktopControl === false)
      nestedUiActRes = await onRpc({
        id: 'sec-2',
        method: 'ui_act',
        params: { action: 'click', x: 10, y: 10 },
      });

      // Mid-script permission downgrade to readonly
      osUsers.update(restrictedUser.id, { readonly: true });
      nestedShellAfterReadonly = await onRpc({
        id: 'sec-3',
        method: 'shell_exec',
        params: { command: 'echo blocked' },
      });
      nestedWriteAfterReadonly = await onRpc({
        id: 'sec-4',
        method: 'workspace_files',
        params: { action: 'write', path: '/workspace/out/blocked.txt', content: 'nope' },
      });

      // Mid-script disablement
      osUsers.update(restrictedUser.id, { enabled: false });
      nestedAfterDisable = await onRpc({
        id: 'sec-5',
        method: 'workspace_files',
        params: { action: 'list', path: '/workspace' },
      });
      return { done: true };
    };

    const secRes = await fetch(`${baseUrl}/api/mcp/call`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${restrictedUser.token}`,
      },
      body: JSON.stringify({
        tool: 'hi0_execute',
        input: { code: 'security_check()' },
      }),
    });
    assert.equal(secRes.status, 200);
    assert.equal((nestedUiActRes as CodeModeRpcResponse | null)?.ok, false);
    assert.equal((nestedUiActRes as CodeModeRpcResponse | null)?.error?.code, 'ACTION_BLOCKED');
    assert.equal((nestedShellAfterReadonly as CodeModeRpcResponse | null)?.ok, false);
    assert.equal((nestedShellAfterReadonly as CodeModeRpcResponse | null)?.error?.code, 'ACTION_BLOCKED');
    assert.equal((nestedWriteAfterReadonly as CodeModeRpcResponse | null)?.ok, false);
    assert.equal((nestedWriteAfterReadonly as CodeModeRpcResponse | null)?.error?.code, 'ACTION_BLOCKED');
    assert.equal((nestedAfterDisable as CodeModeRpcResponse | null)?.ok, false);
    assert.equal((nestedAfterDisable as CodeModeRpcResponse | null)?.error?.code, 'ACTION_BLOCKED');
    while (deferredSnaps.length > 0) deferredSnaps.shift()!.resolve(new Map());

    // 4. Security: user removed mid-script is immediately blocked on next nested RPC
    const ephemeralUser = osUsers.create({ id: 'ephemeral-agent', displayName: 'Ephemeral' });
    let nestedAfterRemove: CodeModeRpcResponse | null = null;
    nextRpcScript = async (onRpc) => {
      osUsers.remove(ephemeralUser.id);
      nestedAfterRemove = await onRpc({
        id: 'rem-1',
        method: 'workspace_files',
        params: { action: 'list', path: '/workspace' },
      });
      return { done: true };
    };
    const remRes = await fetch(`${baseUrl}/api/mcp/call`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ephemeralUser.token}`,
      },
      body: JSON.stringify({
        tool: 'hi0_execute',
        input: { code: 'remove_mid_script()' },
      }),
    });
    assert.equal(remRes.status, 200);
    assert.equal((nestedAfterRemove as CodeModeRpcResponse | null)?.ok, false);
    assert.equal((nestedAfterRemove as CodeModeRpcResponse | null)?.error?.code, 'ACTION_BLOCKED');
    while (deferredSnaps.length > 0) deferredSnaps.shift()!.resolve(new Map());
  } finally {
    osUsers.close();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(wsDir, { recursive: true, force: true });
  }
});
