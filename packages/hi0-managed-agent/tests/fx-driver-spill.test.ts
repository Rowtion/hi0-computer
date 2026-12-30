import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { after, describe, it } from 'node:test';
import type { FxAgentHostTool, FxToolResult } from 'libfx';
import { ManagedFxDriver } from '../src/fx-driver.js';
import { MAX_TOOL_RESULT_BYTES } from '../src/sandbox-kernel-tools.js';
import { createSqliteDurability, openManagedSqliteDb, SqliteDurableWorld } from '../src/sqlite-world.js';
import {
  enforceToolResultSpillCap,
  fitSpillDescriptorToByteBudget,
  flushToolResultSpillPrunes,
  isToolResultSpillDescriptor,
  type ToolResultSpillDescriptor,
} from '../src/tool-result-spill.js';
import type { ManagedResolvedProviderConfig } from '../src/types.js';

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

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

function extractToolMessageContent(
  messages: Array<Record<string, unknown>>,
): { content: unknown; rawText: string } {
  const toolMsg = messages.find((m) => m.role === 'tool');
  assert.ok(toolMsg, 'Expected a role=tool message in the second provider request');
  const content = toolMsg.content;
  if (typeof content === 'string') {
    return { content, rawText: content };
  }
  if (Array.isArray(content)) {
    const textBlocks = content
      .filter(
        (b): b is { type: string; text: string } =>
          Boolean(b) &&
          typeof b === 'object' &&
          (b as { type?: unknown }).type === 'text' &&
          typeof (b as { text?: unknown }).text === 'string',
      )
      .map((b) => b.text);
    return { content, rawText: textBlocks.join('\n') };
  }
  return { content, rawText: JSON.stringify(content) };
}

describe('enforceToolResultSpillCap unit tests', () => {
  it('passes payloads at or below 48 KiB through unchanged with zero disk I/O', async () => {
    const wsDir = mkdtempSync(join(tmpdir(), 'hi0-cap-pass-'));
    try {
      const exactString = 'a'.repeat(MAX_TOOL_RESULT_BYTES);
      const stringOut = await enforceToolResultSpillCap(exactString, {
        toolName: 'browser_script',
        workspaceDir: wsDir,
      });
      assert.equal(stringOut, exactString);

      const smallObj = { ok: true, value: 'hello' };
      const objOut = await enforceToolResultSpillCap(smallObj, {
        toolName: 'browser_script',
        workspaceDir: wsDir,
      });
      assert.equal(objOut, smallObj);

      const fxRes: FxToolResult = {
        type: 'libfx.tool-result',
        text: 'b'.repeat(MAX_TOOL_RESULT_BYTES),
        images: [],
        isError: true,
      };
      const fxOut = await enforceToolResultSpillCap(fxRes, {
        toolName: 'connector_call',
        workspaceDir: wsDir,
      });
      assert.equal(fxOut, fxRes);

      assert.equal(
        existsSync(join(wsDir, '.hi0')),
        false,
        'Expected zero disk I/O (no .hi0 directory created) for payloads <= 48 KiB',
      );
    } finally {
      rmSync(wsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('spills oversized objects, strings, and FxToolResult payloads while preserving metadata', async () => {
    const wsDir = mkdtempSync(join(tmpdir(), 'hi0-cap-spill-'));
    const spillDir = join(wsDir, '.hi0', 'tool-results');
    try {
      // 1. Oversized plain object (e.g. browser_script)
      const largeObj = { ok: true, dom: 'x'.repeat(MAX_TOOL_RESULT_BYTES + 20_000) };
      const objOut = await enforceToolResultSpillCap(largeObj, {
        toolName: 'browser_script',
        executionId: 'call_dom_1',
        workspaceDir: wsDir,
      });
      assert.ok(isToolResultSpillDescriptor(objOut));
      assert.ok(Buffer.byteLength(JSON.stringify(objOut), 'utf8') <= MAX_TOOL_RESULT_BYTES);
      assert.ok(objOut.spilledTo.startsWith('/workspace/.hi0/tool-results/'));
      const savedObjPath = join(spillDir, basename(objOut.spilledTo));
      assert.equal(readFileSync(savedObjPath, 'utf8'), JSON.stringify(largeObj));

      // 2. Oversized string
      const largeStr = 'y'.repeat(MAX_TOOL_RESULT_BYTES + 5_000);
      const strOut = await enforceToolResultSpillCap(largeStr, {
        toolName: 'custom_text',
        workspaceDir: wsDir,
      });
      assert.equal(typeof strOut, 'string');
      assert.ok(Buffer.byteLength(strOut as string, 'utf8') <= MAX_TOOL_RESULT_BYTES);
      const parsedStrDesc = JSON.parse(strOut as string) as unknown;
      assert.ok(isToolResultSpillDescriptor(parsedStrDesc));
      assert.equal(readFileSync(join(spillDir, basename(parsedStrDesc.spilledTo)), 'utf8'), largeStr);

      // 3. Oversized multimodal + error FxToolResult
      const largeFxText = JSON.stringify({
        ok: false,
        logs: 'z'.repeat(MAX_TOOL_RESULT_BYTES + 12_000),
      });
      const fxIn: FxToolResult = {
        type: 'libfx.tool-result',
        text: largeFxText,
        images: [{ type: 'image', mimeType: 'image/png', data: TINY_PNG_BASE64 }],
        isError: true,
      };
      const fxOut = (await enforceToolResultSpillCap(fxIn, {
        toolName: 'connector_call',
        executionId: 'call_git_1',
        workspaceDir: wsDir,
      })) as FxToolResult;
      assert.equal(fxOut.type, 'libfx.tool-result');
      assert.equal(fxOut.isError, true);
      assert.deepEqual(fxOut.images, fxIn.images);
      assert.ok(Buffer.byteLength(fxOut.text, 'utf8') <= MAX_TOOL_RESULT_BYTES);
      const parsedFxDesc = JSON.parse(fxOut.text) as unknown;
      assert.ok(isToolResultSpillDescriptor(parsedFxDesc));
      assert.equal(readFileSync(join(spillDir, basename(parsedFxDesc.spilledTo)), 'utf8'), largeFxText);

      await flushToolResultSpillPrunes(spillDir);
    } finally {
      await flushToolResultSpillPrunes(spillDir);
      rmSync(wsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('never double-spills existing ToolResultSpillDescriptors and shortens oversized previews safely', async () => {
    const wsDir = mkdtempSync(join(tmpdir(), 'hi0-cap-nodouble-'));
    try {
      const existing: ToolResultSpillDescriptor = {
        truncated: true,
        spilledTo: '/workspace/.hi0/tool-results/already_spilled.json',
        totalBytes: 250_000,
        preview: '🚀'.repeat(20_000), // 80 KB of 4-byte UTF-8 emojis (surrogate pairs in UTF-16)
        hint: 'Full payload already saved.',
      };

      const objOut = await enforceToolResultSpillCap(existing, {
        toolName: 'hi0_execute',
        workspaceDir: wsDir,
      });
      assert.ok(isToolResultSpillDescriptor(objOut));
      assert.equal(objOut.spilledTo, existing.spilledTo);
      const serialized = JSON.stringify(objOut);
      assert.ok(Buffer.byteLength(serialized, 'utf8') <= MAX_TOOL_RESULT_BYTES);
      // Verify no broken surrogate pairs
      assert.equal(Buffer.from(objOut.preview, 'utf8').toString('utf8'), objOut.preview);

      // Also verify JSON string and FxToolResult wrapping an oversized descriptor do not write to disk
      const strOut = (await enforceToolResultSpillCap(JSON.stringify(existing), {
        toolName: 'hi0_execute',
        workspaceDir: wsDir,
      })) as string;
      assert.ok(Buffer.byteLength(strOut, 'utf8') <= MAX_TOOL_RESULT_BYTES);
      assert.equal((JSON.parse(strOut) as ToolResultSpillDescriptor).spilledTo, existing.spilledTo);

      const fxOut = (await enforceToolResultSpillCap(
        {
          type: 'libfx.tool-result',
          text: JSON.stringify(existing),
          images: [],
          isError: false,
        } satisfies FxToolResult,
        {
          toolName: 'hi0_execute',
          workspaceDir: wsDir,
        },
      )) as FxToolResult;
      assert.ok(Buffer.byteLength(fxOut.text, 'utf8') <= MAX_TOOL_RESULT_BYTES);
      assert.equal((JSON.parse(fxOut.text) as ToolResultSpillDescriptor).spilledTo, existing.spilledTo);

      assert.equal(
        existsSync(join(wsDir, '.hi0')),
        false,
        'Expected already-spilled descriptor not to trigger a second disk spill',
      );

      // Direct fitSpillDescriptorToByteBudget test with tiny cap
      const fitted = fitSpillDescriptorToByteBudget(existing, 256);
      assert.ok(Buffer.byteLength(fitted.serialized, 'utf8') <= 256);
      assert.equal(fitted.descriptor.truncated, true);
    } finally {
      rmSync(wsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('respects symlink safety when .hi0 is a symlink while still capping inline output', async () => {
    const root = mkdtempSync(join(tmpdir(), 'hi0-cap-symlink-'));
    const wsDir = join(root, 'ws');
    const outsideDir = join(root, 'outside');
    mkdirSync(wsDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    symlinkSync(outsideDir, join(wsDir, '.hi0'));

    try {
      const oversized = { ok: true, data: 's'.repeat(MAX_TOOL_RESULT_BYTES + 4096) };
      const out = await enforceToolResultSpillCap(oversized, {
        toolName: 'browser_script',
        workspaceDir: wsDir,
      });
      assert.ok(isToolResultSpillDescriptor(out));
      assert.ok(Buffer.byteLength(JSON.stringify(out), 'utf8') <= MAX_TOOL_RESULT_BYTES);
      assert.equal(
        readdirSync(outsideDir).length,
        0,
        'Expected symlinked .hi0 directory not to receive spilled files',
      );
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe('ManagedFxDriver 48 KiB spill cap integration', () => {
  const servers: Array<ReturnType<typeof createServer>> = [];

  after(async () => {
    await Promise.all(
      servers.map(
        (srv) =>
          new Promise<void>((resolve) => {
            srv.close(() => resolve());
          }),
      ),
    );
  });

  async function startFakeOpenAiServer(
    toolCall: { id: string; name: string; arguments: Record<string, unknown> },
  ): Promise<{ baseUrl: string; requests: Array<Record<string, unknown>> }> {
    const requests: Array<Record<string, unknown>> = [];
    const srv = createServer(async (req, res) => {
      const body = await readJsonBody(req);
      requests.push(body);
      if (requests.length === 1) {
        sendOpenAiSse(res, {
          id: 'cmpl_tool_call',
          toolCalls: [toolCall],
        });
        return;
      }
      sendOpenAiSse(res, {
        id: 'cmpl_done',
        content: 'Done.',
      });
    });
    servers.push(srv);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const { port } = srv.address() as AddressInfo;
    return { baseUrl: `http://127.0.0.1:${port}/v1`, requests };
  }

  function makeProviderConfig(baseUrl: string): ManagedResolvedProviderConfig {
    return {
      providerId: 'openai',
      model: 'gpt-5.4-mini',
      baseUrl,
      apiKey: 'test-key',
      effortMode: 'low',
    };
  }

  it('spills oversized browser_script payloads to workspace .hi0/tool-results/ and keeps model context <= 48 KiB', async () => {
    const wsDir = mkdtempSync(join(tmpdir(), 'hi0-driver-browser-'));
    const spillDir = join(wsDir, '.hi0', 'tool-results');
    try {
      const { baseUrl, requests } = await startFakeOpenAiServer({
        id: 'call_browser_1',
        name: 'browser_script',
        arguments: { expression: 'document.body.innerText' },
      });

      const bigPayload = {
        ok: true,
        url: 'https://example.com/complex',
        value: 'DOM_NODE_'.repeat(10_000),
      };
      const browserScriptTool: FxAgentHostTool = {
        name: 'browser_script',
        description: 'Run script in browser',
        inputSchema: { type: 'object', properties: { expression: { type: 'string' } } },
        idempotent: true,
        execute: async () => bigPayload,
      };

      const driver = new ManagedFxDriver({
        resolveProviderConfig: () => makeProviderConfig(baseUrl),
        tools: [browserScriptTool],
        getWorkspaceDir: () => wsDir,
      });

      const sub = await driver.submitInput('sess_browser_spill', 'Inspect the page');
      await sub.completion;
      await driver.close();

      assert.equal(requests.length, 2);
      const secondMessages = requests[1]!.messages as Array<Record<string, unknown>>;
      const { rawText } = extractToolMessageContent(secondMessages);
      assert.ok(
        Buffer.byteLength(rawText, 'utf8') <= MAX_TOOL_RESULT_BYTES,
        `Expected inline tool result <= ${MAX_TOOL_RESULT_BYTES} bytes, got ${Buffer.byteLength(rawText, 'utf8')}`,
      );

      const descriptor = JSON.parse(rawText) as unknown;
      assert.ok(isToolResultSpillDescriptor(descriptor));
      assert.ok(descriptor.spilledTo.startsWith('/workspace/.hi0/tool-results/'));

      const savedFile = join(spillDir, basename(descriptor.spilledTo));
      assert.ok(existsSync(savedFile), `Expected spilled file at ${savedFile}`);
      assert.equal(readFileSync(savedFile, 'utf8'), JSON.stringify(bigPayload));

      await flushToolResultSpillPrunes(spillDir);
    } finally {
      await flushToolResultSpillPrunes(spillDir);
      rmSync(wsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('spills oversized connector_call FxToolResult, preserves isError and multimodal images, and records SQLite side-effect outcome before spilling', async () => {
    const wsDir = mkdtempSync(join(tmpdir(), 'hi0-driver-connector-'));
    const spillDir = join(wsDir, '.hi0', 'tool-results');
    const db = openManagedSqliteDb(':memory:');
    const world = new SqliteDurableWorld({ db, dbPath: ':memory:' });
    const durability = createSqliteDurability(world);

    try {
      const { baseUrl, requests } = await startFakeOpenAiServer({
        id: 'call_connector_1',
        name: 'connector_call',
        arguments: { tool: 'github.push_branch' },
      });

      // Starts with [HUMAN_IN_CONTROL] + isError: true AND exceeds 48 KiB.
      // classifyToolResultSideEffectOutcome MUST inspect the original result before spilling
      // so the SQLite receipt records 'not_executed' instead of 'returned'.
      const oversizedErrorText = `[HUMAN_IN_CONTROL] ${'git-push-log-line\n'.repeat(4_000)}`;
      const connectorTool: FxAgentHostTool = {
        name: 'connector_call',
        description: 'Call connector',
        inputSchema: { type: 'object', properties: { tool: { type: 'string' } } },
        idempotent: false,
        writes: true,
        execute: async (): Promise<FxToolResult> => ({
          type: 'libfx.tool-result',
          text: oversizedErrorText,
          images: [{ type: 'image', mimeType: 'image/png', data: TINY_PNG_BASE64 }],
          isError: true,
        }),
      };

      const driver = new ManagedFxDriver({
        durability,
        sqliteWorld: world,
        resolveProviderConfig: () => makeProviderConfig(baseUrl),
        tools: [connectorTool],
        getWorkspaceDir: () => wsDir,
      });

      const sub = await driver.submitInput('sess_connector_spill', 'Push the branch');
      await sub.completion;
      await driver.close();

      // 1. SQLite side-effect ledger recorded original outcome ('not_executed') BEFORE spilling
      const intents = world.listSideEffectIntents();
      assert.equal(intents.length, 1);
      assert.equal(intents[0]!.toolName, 'connector_call');
      assert.equal(
        intents[0]!.outcome,
        'not_executed',
        'Expected side-effect classifier to run before spilling replaced res.text',
      );

      // 2. Spilled payload on disk matches original unmodified text
      assert.equal(requests.length, 2);
      const secondMessages = requests[1]!.messages as Array<Record<string, unknown>>;
      const { rawText } = extractToolMessageContent(secondMessages);
      assert.ok(Buffer.byteLength(rawText, 'utf8') <= MAX_TOOL_RESULT_BYTES);
      const descriptor = JSON.parse(rawText) as unknown;
      assert.ok(isToolResultSpillDescriptor(descriptor));
      const savedFile = join(spillDir, basename(descriptor.spilledTo));
      assert.equal(readFileSync(savedFile, 'utf8'), oversizedErrorText);

      // 3. Multimodal image attachment survived spilling into the follow-up model request
      const serializedSecondReq = JSON.stringify(secondMessages);
      assert.ok(
        serializedSecondReq.includes(TINY_PNG_BASE64),
        'Expected multimodal FxToolResult image attachment to survive text spilling',
      );

      await flushToolResultSpillPrunes(spillDir);
    } finally {
      await flushToolResultSpillPrunes(spillDir);
      world.close();
      db.close();
      rmSync(wsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('falls back to temp spill directory when ManagedFxDriver is used directly without getWorkspaceDir', async () => {
    const spilledPathsToClean: string[] = [];
    const tempSpillDir = join(tmpdir(), 'hi0-tool-results');
    try {
      const { baseUrl, requests } = await startFakeOpenAiServer({
        id: 'call_direct_1',
        name: 'slack_thread',
        arguments: { channel: 'C123' },
      });

      const bigThread = {
        ok: true,
        messages: Array.from({ length: 600 }, (_, i) => ({
          id: i,
          text: `Message ${i}: ${'lorem ipsum dolor sit amet '.repeat(4)}`,
        })),
      };
      const slackTool: FxAgentHostTool = {
        name: 'slack_thread',
        description: 'Fetch Slack thread',
        inputSchema: { type: 'object', properties: { channel: { type: 'string' } } },
        idempotent: true,
        execute: async () => bigThread,
      };

      // Omit getWorkspaceDir completely
      const driver = new ManagedFxDriver({
        resolveProviderConfig: () => makeProviderConfig(baseUrl),
        tools: [slackTool],
      });

      const sub = await driver.submitInput('sess_direct_caller', 'Read the Slack thread');
      await sub.completion;
      await driver.close();

      assert.equal(requests.length, 2);
      const secondMessages = requests[1]!.messages as Array<Record<string, unknown>>;
      const { rawText } = extractToolMessageContent(secondMessages);
      assert.ok(Buffer.byteLength(rawText, 'utf8') <= MAX_TOOL_RESULT_BYTES);

      const descriptor = JSON.parse(rawText) as unknown;
      assert.ok(isToolResultSpillDescriptor(descriptor));
      assert.ok(
        descriptor.spilledTo.startsWith(tempSpillDir),
        `Expected fallback temp spill path under ${tempSpillDir}, got ${descriptor.spilledTo}`,
      );
      assert.ok(existsSync(descriptor.spilledTo), `Expected spilled file at ${descriptor.spilledTo}`);
      assert.equal(readFileSync(descriptor.spilledTo, 'utf8'), JSON.stringify(bigThread));
      spilledPathsToClean.push(descriptor.spilledTo);

      await flushToolResultSpillPrunes(tempSpillDir);
    } finally {
      await flushToolResultSpillPrunes(tempSpillDir);
      for (const p of spilledPathsToClean) {
        rmSync(p, { force: true });
      }
    }
  });
});
