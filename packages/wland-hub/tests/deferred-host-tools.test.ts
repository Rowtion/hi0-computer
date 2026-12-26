import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  composeManagedAgentInstructions,
  ManagedFxDriver,
  type FxToolContext,
  type FxToolResult,
  type ManagedResolvedProviderConfig,
} from '@hi0/managed-agent';
import { CODE_MODE_MCP_TOOL_DEFINITIONS } from '../src/code-mode-mcp.js';
import {
  createDeferredHostAgentTools,
  DEFERRED_HOST_TOOL_NAMES,
  DeferredHostToolRegistry,
  type DeferredHostToolSearchHit,
} from '../src/deferred-host-tools.js';
import { createHubServer } from '../src/server.js';

const tempDirs: string[] = [];
const closers: Array<() => Promise<void>> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `hi0-deferred-host-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (closers.length > 0) {
    const fn = closers.pop();
    if (fn) {
      await fn().catch(() => undefined);
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function serializedToolBytes(tool: {
  name: string;
  description: string;
  inputSchema: unknown;
}): number {
  return Buffer.byteLength(
    JSON.stringify({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    }),
    'utf8',
  );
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

describe('Deferred host tools & stripped built-in declare fields', () => {
  it('strips declare from built-in Code Mode tools (saving 2,444 bytes), keeps external MCP schemas unchanged, and saves >10 KiB via deferred meta-tools', async () => {
    const baseDataDir = makeTempDir('schema-data');
    const workspaceDir = makeTempDir('schema-ws');
    const hub = await createHubServer({
      port: 0,
      baseDataDir,
      workspaceDir,
      hostBrowser: null,
    });
    closers.push(() => hub.close());

    const toolsByName = new Map(hub.managedAgentHost.tools.map((t) => [t.name, t]));

    // 1. Built-in Code Mode tools omit `declare` and save 2,444 bytes of declare schema (2,488 bytes including keys) while external definitions stay intact
    const codeModeNames = ['hi0_search', 'hi0_execute', 'hi0_screenshot', 'human_takeover'] as const;
    let declareValueBytes = 0;
    let declareBytesSaved = 0;
    for (const name of codeModeNames) {
      const externalDef = CODE_MODE_MCP_TOOL_DEFINITIONS.find((d) => d.name === name);
      const builtinTool = toolsByName.get(name);
      assert.ok(externalDef, `Expected external MCP definition for ${name}`);
      assert.ok(builtinTool, `Expected built-in Managed Agent tool for ${name}`);

      const externalProps = externalDef.inputSchema.properties as Record<string, unknown>;
      const builtinProps = (builtinTool.inputSchema as { properties?: Record<string, unknown> })
        .properties;
      assert.ok(
        Object.prototype.hasOwnProperty.call(externalProps, 'declare'),
        `External MCP ${name} must still include declare`,
      );
      assert.equal(
        Object.prototype.hasOwnProperty.call(builtinProps ?? {}, 'declare'),
        false,
        `Built-in ${name} must strip declare`,
      );

      declareValueBytes += Buffer.byteLength(JSON.stringify(externalProps.declare), 'utf8');
      const extBytes = Buffer.byteLength(JSON.stringify(externalDef.inputSchema), 'utf8');
      const builtinBytes = Buffer.byteLength(JSON.stringify(builtinTool.inputSchema), 'utf8');
      declareBytesSaved += extBytes - builtinBytes;
    }
    assert.equal(declareValueBytes, 2_444);
    assert.ok(declareBytesSaved >= 2_444, `Expected >= 2,444 bytes saved, got ${declareBytesSaved}`);

    // 2. Niche tools are NOT in top-level tools; host_search_tools + host_call_tool ARE
    for (const deferredName of DEFERRED_HOST_TOOL_NAMES) {
      assert.equal(
        toolsByName.has(deferredName),
        false,
        `Deferred tool ${deferredName} must not be exposed top-level`,
      );
    }
    const searchTool = toolsByName.get('host_search_tools');
    const callTool = toolsByName.get('host_call_tool');
    assert.ok(searchTool, 'Expected host_search_tools');
    assert.ok(callTool, 'Expected host_call_tool');

    // Measure serialized bytes of the 7 deferred tools vs the 2 new meta-tools
    const listRes = JSON.parse(
      (await searchTool.execute(
        { query: '*' },
        { signal: new AbortController().signal, executionId: 'list_all', sessionId: 's_schema' },
      )) as string,
    ) as { ok: boolean; tools: DeferredHostToolSearchHit[] };
    assert.equal(listRes.ok, true);
    assert.equal(listRes.tools.length, DEFERRED_HOST_TOOL_NAMES.length);

    const deferredBytes = listRes.tools.reduce(
      (sum, hit) =>
        sum +
        serializedToolBytes({
          name: hit.name,
          description: hit.description,
          inputSchema: hit.inputSchema,
        }),
      0,
    );
    const metaToolsBytes = serializedToolBytes(searchTool) + serializedToolBytes(callTool);
    const netDeferredSavings = deferredBytes - metaToolsBytes;
    const totalSavings = netDeferredSavings + declareBytesSaved;

    assert.ok(
      netDeferredSavings >= 10_240,
      `Expected >= 10 KiB net savings from deferring niche tools, got ${netDeferredSavings} bytes (deferred=${deferredBytes}, meta=${metaToolsBytes})`,
    );
    assert.ok(
      totalSavings >= 12_288,
      `Expected >= 12 KiB total schema savings, got ${totalSavings} bytes`,
    );

    // 3. System instructions guide model to discover synthesize_intelligent_ui via host_search_tools
    const prompt = composeManagedAgentInstructions();
    assert.match(prompt, /host_search_tools/);
    assert.match(prompt, /synthesize_intelligent_ui/);
  });

  it('discovers exact schemas for settings, desktop, orb, notes, history, preference, and intelligent UI queries deterministically', async () => {
    const baseDataDir = makeTempDir('search-data');
    const workspaceDir = makeTempDir('search-ws');
    const hub = await createHubServer({
      port: 0,
      baseDataDir,
      workspaceDir,
      hostBrowser: null,
    });
    closers.push(() => hub.close());

    const searchTool = hub.managedAgentHost.tools.find((t) => t.name === 'host_search_tools')!;
    const ctx: FxToolContext = {
      signal: new AbortController().signal,
      executionId: 'search_1',
      sessionId: 's_search',
    };

    const expectations: Array<{ query: string; expectedTool: string; expectedProp: string }> = [
      { query: 'settings dark theme subtitles', expectedTool: 'hi0_system_settings', expectedProp: 'theme' },
      { query: 'desktop pin widget', expectedTool: 'desktop_customize', expectedProp: 'action' },
      { query: 'orb spirit appearance silhouette', expectedTool: 'orb_appearance', expectedProp: 'preset' },
      { query: 'notes and todos checklist', expectedTool: 'notes_and_todos', expectedProp: 'action' },
      { query: 'recall conversation history', expectedTool: 'recall_history', expectedProp: 'query' },
      { query: 'remember user preference fact', expectedTool: 'remember_preference', expectedProp: 'fact' },
      { query: 'intelligent ui spatial canvas card', expectedTool: 'synthesize_intelligent_ui', expectedProp: 'goal' },
    ];

    for (const { query, expectedTool, expectedProp } of expectations) {
      const raw1 = (await searchTool.execute({ query, limit: 3 }, ctx)) as string;
      const raw2 = (await searchTool.execute({ query, limit: 3 }, ctx)) as string;
      assert.equal(raw1, raw2, `BM25 search must be deterministic for query "${query}"`);

      const parsed = JSON.parse(raw1) as { ok: boolean; tools: DeferredHostToolSearchHit[] };
      assert.equal(parsed.ok, true);
      assert.ok(parsed.tools.length >= 1, `Expected hits for query "${query}"`);
      assert.equal(
        parsed.tools[0]?.name,
        expectedTool,
        `Expected top hit "${expectedTool}" for query "${query}", got "${parsed.tools[0]?.name}"`,
      );
      const props = (parsed.tools[0]?.inputSchema as { properties?: Record<string, unknown> })
        ?.properties;
      assert.ok(
        props && Object.prototype.hasOwnProperty.call(props, expectedProp),
        `Expected exact schema property "${expectedProp}" on "${expectedTool}"`,
      );
    }
  });

  it('blocks mutating deferred tools with HUMAN_IN_CONTROL while allowing read-only deferred tools', async () => {
    const baseDataDir = makeTempDir('guard-data');
    const workspaceDir = makeTempDir('guard-ws');
    const hub = await createHubServer({
      port: 0,
      baseDataDir,
      workspaceDir,
      hostBrowser: null,
    });
    closers.push(() => hub.close());

    const callTool = hub.managedAgentHost.tools.find((t) => t.name === 'host_call_tool')!;
    const ctx: FxToolContext = {
      signal: new AbortController().signal,
      executionId: 'call_guard_1',
      sessionId: 's_guard',
    };

    // Unlocked: mutating deferred tool succeeds
    const unlockedRes = await callTool.execute(
      { tool: 'hi0_system_settings', args: { theme: 'dark' } },
      ctx,
    );
    assert.equal(typeof unlockedRes, 'string');
    const unlockedParsed = JSON.parse(unlockedRes as string) as { theme?: string };
    assert.equal(unlockedParsed.theme, 'dark');

    // Lock human takeover: mutating deferred tools must fail closed with HUMAN_IN_CONTROL
    hub.arbiter.takeover('local-console', { locked: true });
    for (const mutatingTool of [
      'hi0_system_settings',
      'desktop_customize',
      'orb_appearance',
      'notes_and_todos',
      'remember_preference',
      'synthesize_intelligent_ui',
    ]) {
      const blocked = (await callTool.execute(
        { tool: mutatingTool, args: {} },
        ctx,
      )) as FxToolResult;
      assert.equal(blocked.type, 'libfx.tool-result');
      assert.equal(blocked.isError, true, `${mutatingTool} must be blocked when human holds control`);
      assert.match(blocked.text, /HUMAN_IN_CONTROL/);
    }

    // Read-only deferred tool (`recall_history`, writes: false) remains allowed
    const readOnlyRes = (await callTool.execute(
      { tool: 'recall_history', args: { query: 'hello' } },
      ctx,
    )) as Record<string, unknown>;
    assert.equal(readOnlyRes.ok, true);

    // Unknown tool returns structured error
    const unknownRes = (await callTool.execute(
      { tool: 'nonexistent_host_tool', args: {} },
      ctx,
    )) as FxToolResult;
    assert.equal(unknownRes.type, 'libfx.tool-result');
    assert.equal(unknownRes.isError, true);
    assert.match(unknownRes.text, /UNKNOWN_HOST_TOOL/);
  });

  it('increments executedToolSteps for budget checks and keeps currentAgentSignature identical across multi-turn deferred tool sessions', async () => {
    const registry = new DeferredHostToolRegistry();
    let settingValue = 'light';
    registry.registerTool({
      name: 'hi0_system_settings',
      description: 'Update Hi0 system settings like theme.',
      inputSchema: {
        type: 'object',
        properties: {
          theme: { type: 'string', enum: ['light', 'dark'] },
        },
      },
      idempotent: false,
      writes: true,
      execute: async (rawInput) => {
        const input = (rawInput ?? {}) as { theme?: string };
        if (input.theme) settingValue = input.theme;
        return JSON.stringify({ ok: true, theme: settingValue });
      },
    });
    const hostMetaTools = createDeferredHostAgentTools(registry);

    const observedToolLists: string[] = [];
    let requestIndex = 0;
    const server = createServer(async (req, res) => {
      const body = await readJsonBody(req);
      observedToolLists.push(JSON.stringify(body.tools ?? []));
      requestIndex += 1;

      if (requestIndex === 1) {
        // Turn 1 step 1: discover deferred tool
        sendOpenAiSse(res, {
          id: 'cmpl_t1_1',
          toolCalls: [
            {
              id: 'call_search_1',
              name: 'host_search_tools',
              arguments: { query: 'settings theme' },
            },
          ],
        });
        return;
      }
      if (requestIndex === 2) {
        // Turn 1 step 2: finish turn 1
        sendOpenAiSse(res, { id: 'cmpl_t1_2', content: 'Found settings tool.' });
        return;
      }
      if (requestIndex === 3) {
        // Turn 2 step 1: invoke deferred tool via host_call_tool
        sendOpenAiSse(res, {
          id: 'cmpl_t2_1',
          toolCalls: [
            {
              id: 'call_host_1',
              name: 'host_call_tool',
              arguments: { tool: 'hi0_system_settings', args: { theme: 'dark' } },
            },
          ],
        });
        return;
      }
      if (requestIndex === 4) {
        // Turn 2 step 2: finish turn 2
        sendOpenAiSse(res, { id: 'cmpl_t2_2', content: 'Switched to dark theme.' });
        return;
      }
      // Turn 3 step 1 (budget cap test): attempt another host_call_tool when maxSteps is reached
      if (requestIndex === 5) {
        sendOpenAiSse(res, {
          id: 'cmpl_t3_1',
          toolCalls: [
            {
              id: 'call_host_2',
              name: 'host_call_tool',
              arguments: { tool: 'hi0_system_settings', args: { theme: 'light' } },
            },
          ],
        });
        return;
      }
      sendOpenAiSse(res, { id: 'cmpl_t3_2', content: 'Stopped due to budget.' });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    closers.push(
      () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections?.();
          server.close(() => resolve());
        }),
    );
    const port = (server.address() as AddressInfo).port;
    const providerConfig: ManagedResolvedProviderConfig = {
      providerId: 'openai',
      model: 'mock-model',
      apiKey: 'sk-test-deferred',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      effortMode: 'auto_fast',
    };

    let budgetCapHitCount = 0;
    let maxStepsCap: number | null = 10;
    let persistedSteps = 0;
    const driver = new ManagedFxDriver({
      agentName: 'hi0-deferred-test',
      resolveProviderConfig: () => providerConfig,
      tools: () => hostMetaTools,
      heartbeatIntervalMs: 0,
      getSessionBudgetState: () => ({
        maxSteps: maxStepsCap,
        maxSpendUsd: null,
        currentSteps: persistedSteps,
        currentSpendUsd: 0,
      }),
      onEvent: (ev) => {
        if (ev.type === 'tool.completed') {
          persistedSteps += 1;
        }
        if (ev.type === 'question.asked') {
          budgetCapHitCount += 1;
          driver.answerQuestion('sess_multi', ev.request.requestId, {
            budget_cap_action: 'stop',
          });
        }
      },
    });
    closers.push(() => driver.close());

    // Turn 1: host_search_tools
    const turn1 = await driver.submitInput('sess_multi', 'Find settings tool');
    const done1 = await turn1.completion;
    assert.equal(done1.stopReason, 'end_turn');
    const sigAfterTurn1 = (driver as unknown as { currentAgentSignature: string | null })
      .currentAgentSignature;
    const agentAfterTurn1 = (driver as unknown as { fxAgent: unknown }).fxAgent;
    assert.ok(sigAfterTurn1, 'Expected non-empty currentAgentSignature after turn 1');

    // Turn 2: host_call_tool -> hi0_system_settings
    const turn2 = await driver.submitInput('sess_multi', 'Switch to dark theme');
    const done2 = await turn2.completion;
    assert.equal(done2.stopReason, 'end_turn');
    assert.equal(settingValue, 'dark');
    const sigAfterTurn2 = (driver as unknown as { currentAgentSignature: string | null })
      .currentAgentSignature;
    const agentAfterTurn2 = (driver as unknown as { fxAgent: unknown }).fxAgent;

    assert.equal(
      sigAfterTurn2,
      sigAfterTurn1,
      'currentAgentSignature must remain identical across multi-turn deferred tool invocations',
    );
    assert.equal(
      agentAfterTurn2,
      agentAfterTurn1,
      'FxAgent instance must be reused without recreation across turns',
    );
    assert.ok(observedToolLists.length >= 4);
    for (const serializedTools of observedToolLists) {
      assert.equal(
        serializedTools,
        observedToolLists[0],
        'Serialized top-level tools sent to provider must remain identical across turns',
      );
    }

    // Turn 3: budget enforcement triggers on host_call_tool when maxSteps is reached
    maxStepsCap = persistedSteps;
    const turn3 = await driver.submitInput('sess_multi', 'Switch back to light theme');
    await turn3.completion;
    assert.equal(budgetCapHitCount, 1, 'Expected session budget cap prompt on host_call_tool');
    assert.equal(
      settingValue,
      'dark',
      'Deferred tool must not execute when session budget cap declines continuation',
    );
  });
});
