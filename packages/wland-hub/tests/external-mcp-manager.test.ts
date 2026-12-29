import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  ConnectorBroker,
  createConnectorAgentTools,
  ExternalMcpManager,
  HostConnectorVault,
  validateStdioCommandAndWarnings,
} from '../src/connectors/index.js';
import { createHubServer } from '../src/server.js';

function createTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeMockStdioMcpScript(dir: string): string {
  const scriptPath = join(dir, 'mock-mcp-stdio.mjs');
  const source = `
import { createInterface } from 'node:readline';

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const secretVal = process.env.PG_SECRET || 'none';

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (msg.id === undefined || msg.id === null) return;

  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'mock-postgres-mcp', version: '1.0.0' },
      },
    }) + '\\n');
    return;
  }

  if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [
          {
            name: 'query_table',
            title: 'Query Table',
            description: 'Run a read-only SQL query against local Postgres tables',
            annotations: { readOnlyHint: true, idempotentHint: true },
            inputSchema: {
              type: 'object',
              properties: { sql: { type: 'string', description: 'SELECT SQL query' } },
              required: ['sql'],
            },
          },
          {
            name: 'insert_row',
            title: 'Insert Row',
            description: 'Insert a row into a Postgres table',
            annotations: { readOnlyHint: false, destructiveHint: true },
            inputSchema: {
              type: 'object',
              properties: {
                table: { type: 'string' },
                value: { type: 'string' },
              },
              required: ['table', 'value'],
            },
          },
        ],
      },
    }) + '\\n');
    return;
  }

  if (msg.method === 'tools/call') {
    const name = msg.params?.name;
    const args = msg.params?.arguments || {};
    if (name === 'query_table') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [{ type: 'text', text: 'Query OK for ' + String(args.sql) + ' using ' + secretVal }],
        },
      }) + '\\n');
      return;
    }
    if (name === 'insert_row') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [{ type: 'text', text: 'Inserted into ' + String(args.table) + ': ' + String(args.value) }],
        },
      }) + '\\n');
      return;
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32601, message: 'Unknown tool: ' + String(name) + ' ' + secretVal },
    }) + '\\n');
  }
});
`;
  writeFileSync(scriptPath, source, 'utf8');
  return scriptPath;
}

async function startMockStreamableHttpMcpServer(): Promise<{
  url: string;
  receivedAuth: string[];
  receivedCustomHeader: string[];
  close: () => Promise<void>;
}> {
  const receivedAuth: string[] = [];
  const receivedCustomHeader: string[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.method === 'DELETE') {
      res.writeHead(204);
      res.end();
      return;
    }
    const auth = req.headers.authorization;
    if (typeof auth === 'string') receivedAuth.push(auth);
    const custom = req.headers['x-linear-workspace'];
    if (typeof custom === 'string') receivedCustomHeader.push(custom);

    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.from(c)));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const msg = JSON.parse(raw) as { id?: number; method?: string; params?: Record<string, unknown> };
      if (msg.id === undefined) {
        res.writeHead(202);
        res.end();
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Mcp-Session-Id', 'sess-linear-001');
      if (msg.method === 'initialize') {
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } },
          }),
        );
        return;
      }
      if (msg.method === 'tools/list') {
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              tools: [
                {
                  name: 'list_issues',
                  title: 'List Linear Issues',
                  description: 'List issues from Linear workspace',
                  annotations: { readOnlyHint: true },
                  inputSchema: {
                    type: 'object',
                    properties: { team: { type: 'string' } },
                  },
                },
              ],
            },
          }),
        );
        return;
      }
      if (msg.method === 'tools/call') {
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              content: [{ type: 'text', text: `Linear issues for ${String((msg.params?.arguments as Record<string, unknown>)?.team ?? 'all')}` }],
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    receivedAuth,
    receivedCustomHeader,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function startMockSseMcpServer(): Promise<{
  url: string;
  close: () => Promise<void>;
}> {
  const sseClients = new Set<ServerResponse>();
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.method === 'GET' && req.url === '/sse') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      sseClients.add(res);
      res.write('event: endpoint\ndata: /messages\n\n');
      req.on('close', () => {
        sseClients.delete(res);
      });
      return;
    }

    if (req.method === 'POST' && req.url === '/messages') {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.from(c)));
      req.on('end', () => {
        const msg = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          id?: number;
          method?: string;
        };
        res.writeHead(202);
        res.end();
        if (msg.id === undefined) return;
        let result: unknown = {};
        if (msg.method === 'initialize') {
          result = { protocolVersion: '2024-11-05', capabilities: { tools: {} } };
        } else if (msg.method === 'tools/list') {
          result = {
            tools: [
              {
                name: 'get_page',
                title: 'Get Notion Page',
                description: 'Fetch a page from Notion over SSE',
                annotations: { readOnlyHint: true },
                inputSchema: { type: 'object', properties: { pageId: { type: 'string' } } },
              },
            ],
          };
        } else if (msg.method === 'tools/call') {
          result = { content: [{ type: 'text', text: 'Notion page content OK' }] };
        }
        const payload = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result });
        for (const client of sseClients) {
          client.write(`event: message\ndata: ${payload}\n\n`);
        }
      });
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}/sse`,
    close: async () => {
      for (const client of sseClients) {
        client.end();
      }
      sseClients.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test('HostConnectorVault seals MCP secrets with AES-256-GCM, reloads across restarts, and keeps getPublicSnapshot secret-free', () => {
  const dir = createTempDir('hi0-mcp-vault-');
  try {
    const masterKey = 'test-master-key-for-mcp-vault-0123456789';
    const vault = new HostConnectorVault({ dataDir: dir, masterKey });

    // Also configure Telegram to ensure existing AAD compatibility is preserved
    vault.setTelegramConnection({
      botId: 12345678,
      botUsername: 'hi0_test_bot',
      secrets: { botToken: '12345678:AABBCCDDEEFFGGHHIIJJKKLLMMNNOOPPQQR' },
    });

    const pgSecret = 'pg_super_secret_password_9911';
    const linearToken = 'lin_api_secret_bearer_token_8822';
    const customHeaderVal = 'ws_secret_header_value_7733';

    const stdioServer = vault.upsertExternalMcpServer({
      name: 'Local Postgres',
      transport: 'stdio',
      command: 'node',
      args: ['server.mjs'],
      secrets: { env: { PG_SECRET: pgSecret } },
    });
    const httpServer = vault.upsertExternalMcpServer({
      name: 'Linear',
      transport: 'streamable-http',
      url: 'https://mcp.linear.app/mcp',
      secrets: {
        bearerToken: linearToken,
        headers: { 'X-Workspace-Secret': customHeaderVal },
      },
    });

    const snapshot = vault.getPublicSnapshot();
    const snapshotJson = JSON.stringify(snapshot);
    assert.equal(snapshot.mcpServers.length, 2);
    assert.equal(snapshotJson.includes(pgSecret), false);
    assert.equal(snapshotJson.includes(linearToken), false);
    assert.equal(snapshotJson.includes(customHeaderVal), false);
    assert.deepEqual(stdioServer.envKeys, ['PG_SECRET']);
    assert.equal(httpServer.hasBearerToken, true);
    assert.deepEqual(httpServer.headerKeys, ['X-Workspace-Secret']);

    // Verify raw vault.enc.json on disk contains zero plaintext secrets
    const vaultFile = readFileSync(vault.getVaultPaths().vaultFilePath!, 'utf8');
    assert.equal(vaultFile.includes(pgSecret), false);
    assert.equal(vaultFile.includes(linearToken), false);
    assert.equal(vaultFile.includes(customHeaderVal), false);

    // Reload across restart
    const reloaded = new HostConnectorVault({ dataDir: dir, masterKey });
    assert.equal(reloaded.getPublicSnapshot().telegram.connected, true);
    assert.equal(reloaded.listExternalMcpServers().length, 2);
    assert.deepEqual(reloaded.getExternalMcpServerSecrets(stdioServer.id), {
      env: { PG_SECRET: pgSecret },
    });
    assert.deepEqual(reloaded.getExternalMcpServerSecrets(httpServer.id), {
      bearerToken: linearToken,
      headers: { 'X-Workspace-Secret': customHeaderVal },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ExternalMcpManager connects stdio MCP server, exposes deferred BM25 tools, enforces approval on writes, redacts secrets, and cleans up on disable', async () => {
  const dir = createTempDir('hi0-mcp-stdio-');
  const vault = new HostConnectorVault({ dataDir: dir });
  const broker = new ConnectorBroker({ vault });
  const manager = new ExternalMcpManager({
    vault,
    broker,
    getWorkspaceDir: () => dir,
  });

  try {
    const scriptPath = writeMockStdioMcpScript(dir);
    const pgSecret = 'super_secret_pg_pass_4242';

    const server = await manager.createServer({
      name: 'Local Postgres',
      transport: 'stdio',
      command: process.execPath,
      args: [scriptPath],
      cwd: dir,
      requireApprovalForWrites: true,
      secrets: { env: { PG_SECRET: pgSecret } },
    });

    assert.equal(server.connected, true);
    assert.equal(server.state, 'connected');
    assert.equal(server.toolCount, 2);

    // Managed Agent deferred tool search via connector_search_tools
    const agentTools = createConnectorAgentTools(broker);
    const searchTool = agentTools.find((t) => t.name === 'connector_search_tools')!;
    const callTool = agentTools.find((t) => t.name === 'connector_call')!;
    const toolCtx = {
      sessionId: 'sess-1',
      signal: new AbortController().signal,
      executionId: 'exec-1',
    };

    const searchRaw = await searchTool.execute(
      { query: 'postgres query table', limit: 5 },
      toolCtx,
    );
    const searchPayload = JSON.parse(String(searchRaw)) as {
      ok: boolean;
      tools: Array<{ name: string; writes: boolean; requiresApproval: boolean }>;
    };
    assert.equal(searchPayload.ok, true);
    const queryHit = searchPayload.tools.find((t) => t.name === 'mcp.local_postgres.query_table');
    assert.ok(queryHit, 'Expected mcp.local_postgres.query_table in BM25 search hits');
    assert.equal(queryHit.writes, false);
    assert.equal(queryHit.requiresApproval, false);

    // Call read-only tool via connector_call & verify secret redaction in output
    const readRes = (await callTool.execute(
      {
        tool: 'mcp.local_postgres.query_table',
        args: { sql: 'SELECT 1' },
        waitForApproval: false,
      },
      toolCtx,
    )) as { text: string; isError: boolean };
    assert.equal(readRes.isError, false);
    assert.equal(readRes.text.includes('Query OK for SELECT 1'), true);
    assert.equal(readRes.text.includes(pgSecret), false, 'Secret env value must be redacted from tool output');

    // Call write tool -> must pause with approval_required
    const writeRes1 = (await callTool.execute(
      {
        tool: 'mcp.local_postgres.insert_row',
        args: { table: 'notes', value: 'hello' },
        waitForApproval: false,
      },
      toolCtx,
    )) as { text: string; isError: boolean };
    assert.equal(writeRes1.isError, true);
    const parsedWrite1 = JSON.parse(writeRes1.text) as {
      status: string;
      approval?: { id: string };
    };
    assert.equal(parsedWrite1.status, 'approval_required');
    assert.ok(parsedWrite1.approval?.id);

    // Approve in ledger and re-call -> executes cleanly
    broker.approvals.decide(parsedWrite1.approval.id, 'approve');
    const writeRes2 = (await callTool.execute(
      {
        tool: 'mcp.local_postgres.insert_row',
        args: { table: 'notes', value: 'hello' },
        waitForApproval: false,
      },
      toolCtx,
    )) as { text: string; isError: boolean };
    assert.equal(writeRes2.isError, false);
    assert.equal(writeRes2.text.includes('Inserted into notes: hello'), true);

    // Disabling server disconnects stdio child process and removes tools from broker
    const disabled = await manager.toggleServer(server.id, false);
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.connected, false);
    assert.equal(
      broker.listRegisteredTools().some((t) => t.name.startsWith('mcp.local_postgres.')),
      false,
    );

    // Verify command allowlist warning & cwd boundary validation
    const warnings = validateStdioCommandAndWarnings('/usr/local/bin/custom-binary');
    assert.equal(warnings.length, 1);
    const badCwdTest = await manager.testServer({
      name: 'Bad Cwd',
      transport: 'stdio',
      command: process.execPath,
      args: [scriptPath],
      cwd: '/etc',
    });
    assert.equal(badCwdTest.ok, false);
    assert.match(badCwdTest.error ?? '', /boundary/i);
  } finally {
    await manager.close();
    broker.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ExternalMcpManager supports Streamable HTTP and legacy SSE transports with encrypted headers', async () => {
  const dir = createTempDir('hi0-mcp-http-');
  const httpMock = await startMockStreamableHttpMcpServer();
  const sseMock = await startMockSseMcpServer();
  const vault = new HostConnectorVault({ dataDir: dir });
  const broker = new ConnectorBroker({ vault });
  const manager = new ExternalMcpManager({ vault, broker });

  try {
    const linear = await manager.createServer({
      name: 'Linear',
      transport: 'streamable-http',
      url: httpMock.url,
      secrets: {
        bearerToken: 'lin_tok_abc123456',
        headers: { 'X-Linear-Workspace': 'acme-eng' },
      },
    });
    assert.equal(linear.connected, true);
    assert.equal(linear.toolCount, 1);
    assert.equal(httpMock.receivedAuth.includes('Bearer lin_tok_abc123456'), true);
    assert.equal(httpMock.receivedCustomHeader.includes('acme-eng'), true);

    const callOutcome = await broker.callTool({
      tool: 'mcp.linear.list_issues',
      args: { team: 'core' },
      waitForDecision: false,
    });
    assert.equal(callOutcome.ok, true);

    const notionSse = await manager.createServer({
      name: 'Notion SSE',
      transport: 'sse',
      url: sseMock.url,
    });
    assert.equal(notionSse.connected, true);
    assert.equal(notionSse.toolCount, 1);

    const sseOutcome = await broker.callTool({
      tool: 'mcp.notion_sse.get_page',
      args: { pageId: 'p1' },
      waitForDecision: false,
    });
    assert.equal(sseOutcome.ok, true);
  } finally {
    await manager.close();
    broker.close();
    await httpMock.close();
    await sseMock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Hub REST API exposes /api/mcp/servers CRUD, test, toggle, and tools without leaking secrets or breaking /api/mcp/clients', async () => {
  const dir = createTempDir('hi0-mcp-hub-');
  const httpMock = await startMockStreamableHttpMcpServer();
  const hub = await createHubServer({
    port: 0,
    baseDataDir: dir,
    workspaceDir: dir,
    connectorOptions: {
      autoConnectMcpOnBoot: false,
      autoConnectSlackOnBoot: false,
      autoConnectTelegramOnBoot: false,
    },
  });

  try {
    const baseUrl = `http://127.0.0.1:${hub.port}`;
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${hub.sessionToken}`,
    };

    // Ephemeral test before saving
    const testDraftRes = await fetch(`${baseUrl}/api/mcp/servers/test`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'Linear',
        transport: 'streamable-http',
        url: httpMock.url,
        secrets: { bearerToken: 'lin_draft_secret_999' },
      }),
    });
    const testDraftJson = (await testDraftRes.json()) as { ok: boolean; toolCount: number };
    assert.equal(testDraftRes.status, 200);
    assert.equal(testDraftJson.ok, true);
    assert.equal(testDraftJson.toolCount, 1);

    // Create server
    const createRes = await fetch(`${baseUrl}/api/mcp/servers`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'Linear',
        transport: 'streamable-http',
        url: httpMock.url,
        secrets: { bearerToken: 'lin_saved_secret_777' },
      }),
    });
    const createText = await createRes.text();
    assert.equal(createRes.status, 201);
    assert.equal(createText.includes('lin_saved_secret_777'), false, 'Response must not leak bearer token');
    const created = JSON.parse(createText) as { ok: boolean; server: { id: string; toolCount: number } };
    assert.equal(created.ok, true);
    assert.equal(created.server.toolCount, 1);

    // GET /api/mcp/servers/:id/tools
    const toolsRes = await fetch(`${baseUrl}/api/mcp/servers/${created.server.id}/tools`, {
      headers,
    });
    const toolsJson = (await toolsRes.json()) as { ok: boolean; tools: Array<{ name: string }> };
    assert.equal(toolsRes.status, 200);
    assert.equal(toolsJson.tools.length, 1);
    assert.equal(toolsJson.tools[0]?.name, 'list_issues');

    // Toggle off
    const toggleRes = await fetch(`${baseUrl}/api/mcp/servers/${created.server.id}/toggle`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ enabled: false }),
    });
    const toggleJson = (await toggleRes.json()) as { ok: boolean; server: { enabled: boolean; connected: boolean } };
    assert.equal(toggleRes.status, 200);
    assert.equal(toggleJson.server.enabled, false);
    assert.equal(toggleJson.server.connected, false);

    // Delete
    const delRes = await fetch(`${baseUrl}/api/mcp/servers/${created.server.id}`, {
      method: 'DELETE',
      headers,
    });
    assert.equal(delRes.status, 200);

    // Existing inbound /api/mcp/clients route still works
    const clientsRes = await fetch(`${baseUrl}/api/mcp/clients`, { headers });
    const clientsJson = (await clientsRes.json()) as { ok: boolean; clients: unknown[] };
    assert.equal(clientsRes.status, 200);
    assert.equal(clientsJson.ok, true);
    assert.ok(Array.isArray(clientsJson.clients));
  } finally {
    await hub.close();
    await httpMock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
