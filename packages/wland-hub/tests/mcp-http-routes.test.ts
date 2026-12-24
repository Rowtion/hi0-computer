import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import test from 'node:test';
import type { ToolResponse } from '@hi0/protocol';
import { createMcpHttpRouteHandler, type McpHttpRouteDeps } from '../src/routes/mcp-http-routes.js';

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
      resolveOrCreate: () => registeredUser,
      resolveExisting: (id) => (id === 'codex' ? registeredUser : null),
      touch: () => {},
      get: (id) => (id === 'codex' ? registeredUser : undefined),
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
