import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import {
  ManagedFxDriver,
  SqliteDurableWorld,
  type FxToolContext,
  type FxToolResult,
  type ManagedResolvedProviderConfig,
} from '@hi0/managed-agent';
import type { ToolResponse } from '@hi0/protocol';
import { describeMcpToolCall } from '../src/activity.js';
import {
  ARTIFACT_MCP_TOOL_DEFINITIONS,
  createArtifactAgentTools,
} from '../src/artifacts/artifact-mcp.js';
import {
  ConnectorBroker,
  createConnectorAgentTools,
  type ConnectorToolDefinition,
} from '../src/connectors/connector-broker.js';
import { HostConnectorVault } from '../src/connectors/connector-vault.js';
import { classifyStepForPhase } from '../src/trace-phases.js';

function makeToolContext(overrides: Partial<FxToolContext> = {}): FxToolContext {
  return {
    sessionId: 'sess_readonly_test',
    executionId: 'exec_readonly_test',
    signal: new AbortController().signal,
    ...overrides,
  } as FxToolContext;
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

function sendOpenAiSse(
  res: ServerResponse,
  options: {
    id?: string;
    content?: string;
    toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  },
): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
  });
  const id = options.id ?? `cmpl_${Date.now()}`;
  const writeChunk = (delta: Record<string, unknown>, finishReason: string | null = null) => {
    res.write(
      `data: ${JSON.stringify({
        id,
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      })}\n\n`,
    );
  };

  writeChunk({ role: 'assistant' });
  if (options.content) {
    writeChunk({ content: options.content });
  }
  if (options.toolCalls && options.toolCalls.length > 0) {
    options.toolCalls.forEach((tc, index) => {
      writeChunk({
        tool_calls: [
          {
            index,
            id: tc.id,
            type: 'function',
            function: {
              name: tc.name,
              arguments: JSON.stringify(tc.arguments),
            },
          },
        ],
      });
    });
    writeChunk({}, 'tool_calls');
  } else {
    writeChunk({}, 'stop');
  }
  res.write('data: [DONE]\n\n');
  res.end();
}

describe('read-only connector and artifact host tools', () => {
  const tempDirs: string[] = [];
  const closers: Array<() => Promise<void> | void> = [];

  after(async () => {
    while (closers.length > 0) {
      const fn = closers.pop();
      if (fn) await fn();
    }
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function createTestBroker(): ConnectorBroker {
    const dir = mkdtempSync(join(tmpdir(), 'hi0-readonly-broker-'));
    tempDirs.push(dir);
    const vault = new HostConnectorVault({
      dataDir: dir,
      masterKey: 'test-readonly-master-key-0123456789abcdef',
    });
    const broker = new ConnectorBroker({ vault });
    closers.push(() => broker.close());
    return broker;
  }

  it('registers connector_read with idempotent:true, writes:false and omits waitForApproval while keeping connector_call write-safe', () => {
    const broker = createTestBroker();
    const tools = createConnectorAgentTools(broker);
    const names = tools.map((t) => t.name);
    assert.deepEqual(names, ['connector_search_tools', 'connector_read', 'connector_call']);

    const readTool = tools.find((t) => t.name === 'connector_read');
    const callTool = tools.find((t) => t.name === 'connector_call');
    assert.ok(readTool);
    assert.ok(callTool);

    assert.equal(readTool.idempotent, true);
    assert.equal(readTool.writes, false);
    const readProps = Object.keys(
      (readTool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {},
    );
    assert.deepEqual(readProps.sort(), ['args', 'tool']);
    assert.equal(readProps.includes('waitForApproval'), false);

    assert.equal(callTool.idempotent, false);
    assert.equal(callTool.writes, true);
  });

  it('adds idempotent and hostTool hints in ConnectorBroker.searchConnectorTools()', () => {
    const broker = createTestBroker();
    const dummyExecute = async () => ({ ok: true });
    const defs: ConnectorToolDefinition[] = [
      {
        name: 'github_list_prs',
        connector: 'github',
        title: 'List GitHub PRs',
        description: 'List open pull requests',
        keywords: ['github', 'pr', 'list'],
        writes: false,
        idempotent: true,
        inputSchema: { type: 'object', properties: {} },
        execute: dummyExecute,
      },
      {
        name: 'github_comment_issue',
        connector: 'github',
        title: 'Comment on GitHub Issue',
        description: 'Post a comment on an issue',
        keywords: ['github', 'issue', 'comment'],
        writes: true,
        idempotent: false,
        inputSchema: { type: 'object', properties: {} },
        execute: dummyExecute,
      },
      {
        name: 'github_non_idempotent_read',
        connector: 'github',
        title: 'Non-idempotent read',
        description: 'Consumes a cursor on read',
        keywords: ['github', 'cursor', 'read'],
        writes: false,
        idempotent: false,
        inputSchema: { type: 'object', properties: {} },
        execute: dummyExecute,
      },
      {
        name: 'github_gated_read',
        connector: 'github',
        title: 'Approval-gated read',
        description: 'Sensitive read requiring approval',
        keywords: ['github', 'sensitive', 'read'],
        writes: false,
        idempotent: true,
        alwaysRequireApproval: true,
        inputSchema: { type: 'object', properties: {} },
        execute: dummyExecute,
      },
    ];
    broker.registerTools(defs);

    const allHits = broker.searchConnectorTools('*', 10);
    const byName = new Map(allHits.map((h) => [h.name, h]));
    assert.equal(byName.get('github_list_prs')?.idempotent, true);
    assert.equal(byName.get('github_list_prs')?.hostTool, 'connector_read');
    assert.equal(byName.get('github_comment_issue')?.idempotent, false);
    assert.equal(byName.get('github_comment_issue')?.hostTool, 'connector_call');
    assert.equal(byName.get('github_non_idempotent_read')?.idempotent, false);
    assert.equal(byName.get('github_non_idempotent_read')?.hostTool, 'connector_call');
    assert.equal(byName.get('github_gated_read')?.idempotent, true);
    assert.equal(byName.get('github_gated_read')?.hostTool, 'connector_call');

    const prSearch = broker.searchConnectorTools('list pull requests', 3);
    assert.equal(prSearch[0]?.name, 'github_list_prs');
    assert.equal(prSearch[0]?.hostTool, 'connector_read');
    assert.equal(prSearch[0]?.idempotent, true);
  });

  it('enforces fail-closed runtime guards in connector_read without invoking toolDef.execute', async () => {
    const broker = createTestBroker();
    const executed: string[] = [];

    broker.registerTools([
      {
        name: 'github_list_prs',
        connector: 'github',
        title: 'List GitHub PRs',
        description: 'List open pull requests',
        keywords: ['github', 'pr'],
        writes: false,
        idempotent: true,
        inputSchema: { type: 'object', properties: {} },
        execute: async (args) => {
          executed.push('github_list_prs');
          return { prs: [1, 2], args };
        },
      },
      {
        name: 'github_comment_issue',
        connector: 'github',
        title: 'Comment on GitHub Issue',
        description: 'Post a comment',
        keywords: ['github', 'comment'],
        writes: true,
        idempotent: false,
        inputSchema: { type: 'object', properties: {} },
        execute: async () => {
          executed.push('github_comment_issue');
          return { commented: true };
        },
      },
      {
        name: 'slack_non_idempotent',
        connector: 'slack',
        title: 'Non-idempotent action',
        description: 'Not idempotent',
        keywords: ['slack'],
        writes: false,
        idempotent: false,
        inputSchema: { type: 'object', properties: {} },
        execute: async () => {
          executed.push('slack_non_idempotent');
          return { ok: true };
        },
      },
      {
        name: 'slack_approval_gated_read',
        connector: 'slack',
        title: 'Approval gated read',
        description: 'Needs approval',
        keywords: ['slack'],
        writes: false,
        idempotent: true,
        shouldRequireApproval: () => true,
        inputSchema: { type: 'object', properties: {} },
        execute: async () => {
          executed.push('slack_approval_gated_read');
          return { ok: true };
        },
      },
    ]);

    const tools = createConnectorAgentTools(broker);
    const readTool = tools.find((t) => t.name === 'connector_read');
    assert.ok(readTool);
    const ctx = makeToolContext();

    // Happy path
    const okRes = (await readTool.execute(
      { tool: 'github_list_prs', args: { repo: 'acme/app' } },
      ctx,
    )) as FxToolResult;
    assert.equal(okRes.isError, false);
    const okParsed = JSON.parse(okRes.text) as { ok: boolean; result: { prs: number[] } };
    assert.equal(okParsed.ok, true);
    assert.deepEqual(okParsed.result.prs, [1, 2]);
    assert.deepEqual(executed, ['github_list_prs']);

    // Mutating action rejected
    const mutRes = (await readTool.execute(
      { tool: 'github_comment_issue', args: { issue: 1 } },
      ctx,
    )) as FxToolResult;
    assert.equal(mutRes.isError, true);
    const mutParsed = JSON.parse(mutRes.text) as { ok: boolean; code: string; error: string };
    assert.equal(mutParsed.ok, false);
    assert.equal(mutParsed.code, 'CONNECTOR_READ_ONLY_VIOLATION');
    assert.match(mutParsed.error, /connector_call/);

    // Non-idempotent action rejected
    const nonIdempRes = (await readTool.execute(
      { tool: 'slack_non_idempotent', args: {} },
      ctx,
    )) as FxToolResult;
    assert.equal(nonIdempRes.isError, true);
    assert.equal(
      (JSON.parse(nonIdempRes.text) as { code: string }).code,
      'CONNECTOR_READ_ONLY_VIOLATION',
    );

    // Approval-gated action rejected
    const gatedRes = (await readTool.execute(
      { tool: 'slack_approval_gated_read', args: {} },
      ctx,
    )) as FxToolResult;
    assert.equal(gatedRes.isError, true);
    assert.equal(
      (JSON.parse(gatedRes.text) as { code: string }).code,
      'CONNECTOR_READ_ONLY_VIOLATION',
    );

    // Unknown tool rejected
    const unknownRes = (await readTool.execute(
      { tool: 'nonexistent_connector_tool', args: {} },
      ctx,
    )) as FxToolResult;
    assert.equal(unknownRes.isError, true);
    assert.equal(
      (JSON.parse(unknownRes.text) as { code: string }).code,
      'UNKNOWN_CONNECTOR_TOOL',
    );

    // None of the rejected tools ever executed
    assert.deepEqual(executed, ['github_list_prs']);
  });

  it('registers hi0_artifact_data_read with read-only schema/flags and rejects mutating/unknown ops before runMcpTool', async () => {
    // External MCP contract stays 4 tools
    assert.deepEqual(
      ARTIFACT_MCP_TOOL_DEFINITIONS.map((d) => d.name),
      ['hi0_artifact_publish', 'hi0_artifact_read', 'hi0_artifact_check', 'hi0_artifact_data'],
    );

    const mcpCalls: Array<{ tool: string; input: Record<string, unknown> }> = [];
    const tools = createArtifactAgentTools({
      runMcpTool: async (tool, input) => {
        mcpCalls.push({ tool, input });
        return {
          ok: true,
          epoch: 1,
          controlState: 'AGENT_CONTROL',
          data: { op: input.op, id: input.id },
          disposition: { delivery: 'confirmed', retry: 'safe' },
        };
      },
      convertResult: (_toolName, rawRes) => JSON.stringify(rawRes),
      getWorkspaceDir: () => undefined,
    });

    const dataTool = tools.find((t) => t.name === 'hi0_artifact_data');
    const dataReadTool = tools.find((t) => t.name === 'hi0_artifact_data_read');
    assert.ok(dataTool);
    assert.ok(dataReadTool);

    assert.equal(dataTool.idempotent, false);
    assert.equal(dataTool.writes, true);
    assert.equal(dataReadTool.idempotent, true);
    assert.equal(dataReadTool.writes, false);

    const schemaProps = (
      dataReadTool.inputSchema as {
        properties: Record<string, { enum?: string[] }>;
      }
    ).properties;
    assert.deepEqual(schemaProps.op?.enum, ['get', 'list', 'query', 'stats']);
    assert.equal('data' in schemaProps, false);
    assert.equal('ifVersion' in schemaProps, false);
    assert.equal('ops' in schemaProps, false);

    const ctx = makeToolContext();

    // Allowed read ops delegate to runMcpTool('hi0_artifact_data', ...)
    for (const op of ['get', 'list', 'query', 'stats']) {
      const resStr = (await dataReadTool.execute({ id: 'art_1', op }, ctx)) as string;
      const parsed = JSON.parse(resStr) as ToolResponse<{ op: string }>;
      assert.equal(parsed.ok, true);
      assert.equal(parsed.data?.op, op);
    }
    assert.equal(mcpCalls.length, 4);
    assert.equal(
      mcpCalls.every((c) => c.tool === 'hi0_artifact_data'),
      true,
    );

    // Mutating and unknown ops are rejected before runMcpTool
    for (const badOp of ['set', 'update', 'add', 'delete', 'batch', 'drop', '']) {
      const resStr = (await dataReadTool.execute({ id: 'art_1', op: badOp }, ctx)) as string;
      const parsed = JSON.parse(resStr) as ToolResponse<unknown>;
      assert.equal(parsed.ok, false);
      assert.match(parsed.error?.message ?? '', /hi0_artifact_data/);
    }
    assert.equal(mcpCalls.length, 4);
  });

  it('classifies hi0_artifact_data_read as inspect in trace-phases and read-oriented in activity', () => {
    const runningPhase = classifyStepForPhase(
      {
        tool: 'hi0_artifact_data_read' as never,
        status: 'running',
        summary: '',
        outputTail: '',
      },
      { id: 'art_1', op: 'query' },
    );
    assert.equal(runningPhase.kind, 'inspect');
    assert.equal(runningPhase.groupKey, 'artifact:data:read');
    assert.equal(runningPhase.singleTitle, 'Reading artifact data');

    const donePhase = classifyStepForPhase(
      {
        tool: 'hi0_artifact_data_read' as never,
        status: 'ok',
        summary: '',
        outputTail: '',
      },
      { id: 'art_1', op: 'stats' },
    );
    assert.equal(donePhase.kind, 'inspect');
    assert.equal(donePhase.singleTitle, 'Read artifact data');

    const summary = describeMcpToolCall('hi0_artifact_data_read', { id: 'art_1', op: 'list' });
    assert.equal(summary.summary, 'Read artifact data (list)');
  });

  it('executes 4 concurrent connector_read and hi0_artifact_data_read calls with maxInFlight===4 and 0 SQLite ledger rows in ManagedFxDriver', async () => {
    const dbDir = mkdtempSync(join(tmpdir(), 'hi0-readonly-fx-'));
    tempDirs.push(dbDir);
    const sqliteWorld = new SqliteDurableWorld({ dbPath: join(dbDir, 'world.sqlite') });
    closers.push(() => sqliteWorld.close());

    // Track in-flight concurrency per tool batch
    let currentInFlight = 0;
    let maxInFlight = 0;
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

    const broker = createTestBroker();
    broker.registerTools([
      {
        name: 'github_get_issue',
        connector: 'github',
        title: 'Get GitHub Issue',
        description: 'Read a GitHub issue',
        keywords: ['github', 'issue'],
        writes: false,
        idempotent: true,
        inputSchema: { type: 'object', properties: { number: { type: 'number' } } },
        execute: async (args) => {
          currentInFlight += 1;
          if (currentInFlight > maxInFlight) maxInFlight = currentInFlight;
          await sleep(40);
          currentInFlight -= 1;
          return { number: args.number, state: 'open' };
        },
      },
      {
        name: 'github_comment_issue',
        connector: 'github',
        title: 'Comment on GitHub Issue',
        description: 'Write a comment on a GitHub issue',
        keywords: ['github', 'comment'],
        writes: true,
        idempotent: false,
        defaultApprovalPolicy: 'auto',
        inputSchema: { type: 'object', properties: { number: { type: 'number' } } },
        execute: async (args) => {
          currentInFlight += 1;
          if (currentInFlight > maxInFlight) maxInFlight = currentInFlight;
          await sleep(30);
          currentInFlight -= 1;
          return { number: args.number, commented: true };
        },
      },
    ]);

    const connectorTools = createConnectorAgentTools(broker);
    const artifactTools = createArtifactAgentTools({
      runMcpTool: async (_tool, input) => {
        currentInFlight += 1;
        if (currentInFlight > maxInFlight) maxInFlight = currentInFlight;
        await sleep(40);
        currentInFlight -= 1;
        return {
          ok: true,
          epoch: 1,
          controlState: 'AGENT_CONTROL',
          data: { op: input.op, path: input.path ?? null },
          disposition: { delivery: 'confirmed', retry: 'safe' },
        };
      },
      convertResult: (_toolName, rawRes) => JSON.stringify(rawRes),
      getWorkspaceDir: () => undefined,
    });

    // Mock OpenAI-compatible server scriptable per turn
    let nextTurnToolCalls: Array<{
      id: string;
      name: string;
      arguments: Record<string, unknown>;
    }> | null = null;
    let requestIndex = 0;

    const server = createServer(async (req, res) => {
      await readJsonBody(req);
      requestIndex += 1;
      if (nextTurnToolCalls) {
        const batch = nextTurnToolCalls;
        nextTurnToolCalls = null;
        sendOpenAiSse(res, { id: `cmpl_${requestIndex}`, toolCalls: batch });
        return;
      }
      sendOpenAiSse(res, { id: `cmpl_${requestIndex}`, content: 'done' });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as AddressInfo).port;

    const providerConfig: ManagedResolvedProviderConfig = {
      providerId: 'openai',
      model: 'gpt-4.1-mini',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: 'sk-test-readonly-batch',
      effortMode: 'low',
    };

    const driver = new ManagedFxDriver({
      sqliteWorld,
      tools: [...connectorTools, ...artifactTools],
      resolveProviderConfig: () => providerConfig,
      instructions: 'Test assistant',
    });
    closers.push(() => driver.close());

    // 1. 4 concurrent connector_read calls -> maxInFlight === 4, 0 ledger rows
    currentInFlight = 0;
    maxInFlight = 0;
    nextTurnToolCalls = [1, 2, 3, 4].map((n) => ({
      id: `call_conn_read_${n}`,
      name: 'connector_read',
      arguments: { tool: 'github_get_issue', args: { number: n } },
    }));
    const sub1 = await driver.submitInput('sess_batch_conn_read', 'Read 4 issues in parallel');
    await sub1.completion;
    assert.equal(maxInFlight, 4);
    assert.equal(sqliteWorld.listSideEffectIntents().length, 0);

    // 2. 4 concurrent hi0_artifact_data_read calls -> maxInFlight === 4, 0 ledger rows
    currentInFlight = 0;
    maxInFlight = 0;
    nextTurnToolCalls = [
      { id: 'call_art_read_1', name: 'hi0_artifact_data_read', arguments: { id: 'a1', op: 'get', path: 'items/1' } },
      { id: 'call_art_read_2', name: 'hi0_artifact_data_read', arguments: { id: 'a1', op: 'list', limit: 10 } },
      { id: 'call_art_read_3', name: 'hi0_artifact_data_read', arguments: { id: 'a1', op: 'query', collection: 'items' } },
      { id: 'call_art_read_4', name: 'hi0_artifact_data_read', arguments: { id: 'a1', op: 'stats' } },
    ];
    const sub2 = await driver.submitInput('sess_batch_art_read', 'Query artifact data in parallel');
    await sub2.completion;
    assert.equal(maxInFlight, 4);
    assert.equal(sqliteWorld.listSideEffectIntents().length, 0);

    // 3. 2 mutating connector_call calls -> serialized (maxInFlight === 1) and 2 ledger rows
    currentInFlight = 0;
    maxInFlight = 0;
    nextTurnToolCalls = [1, 2].map((n) => ({
      id: `call_conn_write_${n}`,
      name: 'connector_call',
      arguments: { tool: 'github_comment_issue', args: { number: n }, waitForApproval: false },
    }));
    const sub3 = await driver.submitInput('sess_batch_conn_write', 'Comment on 2 issues');
    await sub3.completion;
    assert.equal(maxInFlight, 1);
    const ledgerRows = sqliteWorld.listSideEffectIntents();
    assert.equal(ledgerRows.length, 2);
    assert.equal(
      ledgerRows.every((r) => r.toolName === 'connector_call' && r.outcome === 'returned'),
      true,
    );
  });
});
