import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createHubServer } from '@hi0/wland-hub/server';

interface PendingRpcEntry {
  resolve: (msg: Record<string, unknown>) => void;
  timer: ReturnType<typeof setTimeout>;
}

async function terminateChildProcess(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exitPromise = once(child, 'exit').catch(() => undefined);
  try {
    child.stdin.end();
  } catch {
    // Ignore already closed stdin
  }
  child.kill('SIGTERM');
  await exitPromise;
}

async function registerTestAgent(
  hub: { url: string; sessionToken: string },
  id: string,
  name: string,
): Promise<string> {
  const regRes = await fetch(`${hub.url}/api/users`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Hi0-Session-Token': hub.sessionToken,
    },
    body: JSON.stringify({ id, name }),
  });
  assert.equal(regRes.ok, true);
  const regJson = (await regRes.json()) as { token?: string };
  assert.ok(regJson.token && regJson.token.length >= 16);
  return regJson.token;
}

test('MCP stdio server speaks initialize, tools/list (4 Code Mode tools), and enforces Code Mode surface', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-mcp-ws-'));
  mkdirSync(join(wsDir, 'out'), { recursive: true });
  writeFileSync(join(wsDir, 'out', 'probe.txt'), 'stdio-verified', 'utf8');

  const hub = await createHubServer({
    port: 0,
    workspaceDir: wsDir,
    initialControlState: 'HUMAN_TAKEOVER',
    initialControllerClientId: 'console',
  });
  const agentToken = await registerTestAgent(hub, 'mcp-stdio', 'MCP Stdio');

  const child = spawn(
    process.execPath,
    ['--import', 'tsx', resolve('src/stdio.ts')],
    {
      env: { ...process.env, HI0_HUB_URL: hub.url, HI0_TOKEN: agentToken },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );

  const rl = createInterface({ input: child.stdout });
  const pending = new Map<number, PendingRpcEntry>();
  rl.on('line', (line) => {
    const msg = JSON.parse(line) as { id?: number };
    if (typeof msg.id === 'number') {
      const entry = pending.get(msg.id);
      if (entry) {
        clearTimeout(entry.timer);
        pending.delete(msg.id);
        entry.resolve(msg as Record<string, unknown>);
      }
    }
  });

  const rpc = (id: number, method: string, params?: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolveMsg, rejectMsg) => {
      const timer = setTimeout(() => {
        if (pending.delete(id)) rejectMsg(new Error(`Timeout waiting for ${method}`));
      }, 5000);
      pending.set(id, { resolve: resolveMsg, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  try {
    const init = (await rpc(1, 'initialize', { protocolVersion: '2024-11-05' })) as {
      result?: { serverInfo?: { name: string }; instructions?: string };
    };
    assert.equal(init.result?.serverInfo?.name, 'hi0-computer');
    assert.match(init.result?.instructions ?? '', /Code Mode/i);
    assert.match(init.result?.instructions ?? '', /pure-Wayland/i);
    assert.match(init.result?.instructions ?? '', /XWayland/i);
    assert.equal((init.result?.instructions ?? '').includes('/host/'), false);
    assert.equal((init.result?.instructions ?? '').includes('ui_observe'), false);

    const listed = (await rpc(2, 'tools/list')) as {
      result?: { tools?: Array<{ name: string; description?: string }> };
    };
    assert.equal(listed.result?.tools?.length, 8);
    assert.deepEqual(
      listed.result?.tools?.map((t) => t.name),
      [
        'hi0_search',
        'hi0_execute',
        'hi0_screenshot',
        'human_takeover',
        'hi0_artifact_publish',
        'hi0_artifact_read',
        'hi0_artifact_check',
        'hi0_artifact_data',
      ],
    );
    const execTool = listed.result?.tools?.find((t) => t.name === 'hi0_execute');
    assert.match(execTool?.description ?? '', /hi0\.deliver|Code Mode/i);

    // During locked HUMAN_TAKEOVER, hi0_search is blocked by InputArbiter privacy fence
    const blockedByHuman = (await rpc(3, 'tools/call', {
      name: 'hi0_search',
      arguments: { query: 'browser' },
    })) as { result?: { isError: boolean; content: Array<{ text: string }> } };
    assert.equal(blockedByHuman.result?.isError, true);
    assert.match(blockedByHuman.result?.content[0]?.text ?? '', /HUMAN_IN_CONTROL/);

    hub.arbiter.handback('console');

    // Hidden V1 primitives remain strictly blocked on external stdio/HTTP MCP even in AGENT_CONTROL
    const hiddenV1Call = (await rpc(31, 'tools/call', {
      name: 'workspace_files',
      arguments: { action: 'read', path: 'out/probe.txt' },
    })) as { result?: { isError: boolean; content: Array<{ text: string }> } };
    assert.equal(hiddenV1Call.result?.isError, true);
    assert.match(hiddenV1Call.result?.content[0]?.text ?? '', /ACTION_BLOCKED|Code Mode/i);

    // Code Mode hi0_search succeeds after handback
    const searchCall = (await rpc(4, 'tools/call', {
      name: 'hi0_search',
      arguments: { query: 'browser' },
    })) as { result?: { isError: boolean; content: Array<{ text: string }> } };
    assert.equal(searchCall.result?.isError, false);
    assert.match(searchCall.result?.content[0]?.text ?? '', /hi0\.app\.launch|controlState/i);

    const resourcesRes = (await rpc(5, 'resources/list')) as {
      result?: { resources?: Array<{ uri: string }> };
    };
    assert.ok(resourcesRes.result?.resources?.some((r) => r.uri === 'hi0://space/overview'));
    assert.equal(resourcesRes.result?.resources?.some((r) => r.uri === 'hi0://store/catalog'), false);

    const overviewRes = (await rpc(6, 'resources/read', {
      uri: 'hi0://space/overview',
    })) as { result?: { contents?: Array<{ text: string }> } };
    const overviewText = overviewRes.result?.contents?.[0]?.text ?? '';
    assert.match(overviewText, /sudo apt-get/i);
    assert.match(overviewText, /hi0_execute/);
    assert.equal(overviewText.includes('/host/'), false);
    assert.equal(overviewText.includes('ui_observe'), false);

    const removedStoreRes = (await rpc(61, 'resources/read', {
      uri: 'hi0://store/catalog',
    })) as { error?: { code: number } };
    assert.equal(removedStoreRes.error?.code, -32002);

    const removedGuideRes = (await rpc(62, 'resources/read', {
      uri: 'hi0://apps/gimp/guide',
    })) as { error?: { code: number } };
    assert.equal(removedGuideRes.error?.code, -32002);

    const promptsRes = (await rpc(7, 'prompts/list')) as {
      result?: { prompts?: Array<{ name: string }> };
    };
    assert.ok(promptsRes.result?.prompts?.some((p) => p.name === 'hi0-computer-workflow'));

    const promptGetRes = (await rpc(8, 'prompts/get', {
      name: 'hi0-computer-workflow',
    })) as { result?: { messages?: Array<{ content: { text: string } }> } };
    const promptText = promptGetRes.result?.messages?.[0]?.content?.text ?? '';
    assert.match(promptText, /hi0_search/);
    assert.match(promptText, /hi0_execute/);
    assert.equal(promptText.includes('ui_observe'), false);
    assert.equal(promptText.includes('shell_exec'), false);
  } finally {
    for (const entry of pending.values()) clearTimeout(entry.timer);
    pending.clear();
    rl.close();
    await terminateChildProcess(child);
    await hub.close();
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('MCP stdio server negotiates single-stack SEP-1865 MCP Apps (zero hi0_app_* polling tools) and isolates viewer grant in _meta', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-mcp-stdio-app-'));
  mkdirSync(join(wsDir, 'out'), { recursive: true });
  const hub = await createHubServer({
    port: 0,
    workspaceDir: wsDir,
    initialControlState: 'AGENT_CONTROL',
  });
  const agentToken = await registerTestAgent(hub, 'antigravity-stdio', 'Antigravity Stdio');

  const child = spawn(
    process.execPath,
    ['--import', 'tsx', resolve('src/stdio.ts')],
    {
      env: { ...process.env, HI0_HUB_URL: hub.url, HI0_TOKEN: agentToken },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );

  const rl = createInterface({ input: child.stdout });
  const pending = new Map<number, PendingRpcEntry>();
  rl.on('line', (line) => {
    const msg = JSON.parse(line) as { id?: number };
    if (typeof msg.id === 'number') {
      const entry = pending.get(msg.id);
      if (entry) {
        clearTimeout(entry.timer);
        pending.delete(msg.id);
        entry.resolve(msg as Record<string, unknown>);
      }
    }
  });

  const rpc = (id: number, method: string, params?: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolveMsg, rejectMsg) => {
      const timer = setTimeout(() => {
        if (pending.delete(id)) rejectMsg(new Error(`Timeout waiting for ${method}`));
      }, 5000);
      pending.set(id, { resolve: resolveMsg, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  try {
    const initRes = (await rpc(1, 'initialize', {
      protocolVersion: '2025-03-26',
      clientInfo: { name: 'antigravity-stdio' },
      capabilities: {
        extensions: {
          'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] },
        },
      },
    })) as {
      result?: {
        capabilities?: {
          extensions?: Record<string, { mimeTypes?: string[] }>;
        };
      };
    };
    assert.deepEqual(
      initRes.result?.capabilities?.extensions?.['io.modelcontextprotocol/ui']?.mimeTypes,
      ['text/html;profile=mcp-app'],
    );

    const listRes = (await rpc(2, 'tools/list')) as {
      result?: { tools?: Array<{ name: string; _meta?: Record<string, unknown> }> };
    };
    const names = listRes.result?.tools?.map((t) => t.name) ?? [];
    assert.deepEqual(names, [
      'hi0_search',
      'hi0_execute',
      'hi0_screenshot',
      'human_takeover',
      'hi0_artifact_publish',
      'hi0_artifact_read',
      'hi0_artifact_check',
      'hi0_artifact_data',
    ]);
    assert.equal(names.includes('hi0_app_frame'), false);
    assert.equal(names.includes('hi0_app_control'), false);
    assert.equal(names.includes('hi0_app_input'), false);
    assert.equal(names.includes('hi0_present'), false);

    const uiRes = (await rpc(3, 'resources/read', {
      uri: 'ui://hi0/live-desktop.html',
    })) as {
      result?: { contents?: Array<{ mimeType: string; text: string }> };
    };
    assert.equal(uiRes.result?.contents?.[0]?.mimeType, 'text/html;profile=mcp-app');
    const html = uiRes.result?.contents?.[0]?.text ?? '';
    assert.ok(html.startsWith('<!doctype html>'));
    assert.match(html, /embed-desktop/);
    assert.equal(html.includes('/ws/mcp-viewer'), false);

    const removedPollRes = (await rpc(39, 'tools/call', {
      name: 'hi0_app_frame',
      arguments: { sinceSeq: -1 },
    })) as {
      result?: {
        isError: boolean;
        content: Array<{ text?: string }>;
      };
    };
    assert.equal(removedPollRes.result?.isError, true);
    assert.match(removedPollRes.result?.content?.[0]?.text ?? '', /ACTION_BLOCKED|Unknown MCP tool/i);

    const execLaunchRes = (await rpc(4, 'tools/call', {
      name: 'hi0_execute',
      arguments: {},
    })) as {
      result?: {
        isError: boolean;
        content: Array<{ type: string; text?: string }>;
        structuredContent?: { mode?: string };
        _meta?: { 'hi0/viewer'?: { token: string; embedUrl: string } };
      };
    };
    assert.equal(execLaunchRes.result?.isError, false);
    assert.equal(execLaunchRes.result?.structuredContent?.mode, 'live_viewer');
    const token = execLaunchRes.result?._meta?.['hi0/viewer']?.token;
    const embedUrl = execLaunchRes.result?._meta?.['hi0/viewer']?.embedUrl ?? '';
    assert.ok(token && token.length >= 32);
    assert.match(embedUrl, /\/embed-desktop\?embed=1&mcp=1&token=/);
    assert.equal(
      JSON.stringify(execLaunchRes.result?.content).includes(token),
      false,
      'Stdio bridge must strip _meta before serializing content text',
    );
  } finally {
    for (const entry of pending.values()) clearTimeout(entry.timer);
    pending.clear();
    rl.close();
    await terminateChildProcess(child);
    await hub.close();
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('stdio MCP server negotiates OpenAI (ChatGPT/Codex) MCP Apps profile and live_viewer entrypoint', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-stdio-openai-'));
  const hub = await createHubServer({
    port: 0,
    workspaceDir: wsDir,
    initialControlState: 'AGENT_CONTROL',
  });
  const agentToken = await registerTestAgent(hub, 'codex', 'Codex');

  const child = spawn(
    process.execPath,
    ['--import', 'tsx', resolve('src/stdio.ts')],
    {
      env: {
        ...process.env,
        HI0_HUB_URL: hub.url,
        HI0_USER: 'codex',
        HI0_TOKEN: agentToken,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );

  const rl = createInterface({ input: child.stdout });
  const pending = new Map<
    number,
    { resolve: (msg: Record<string, unknown>) => void; timer: ReturnType<typeof setTimeout> }
  >();
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed) as { id?: number };
    if (typeof msg.id === 'number') {
      const entry = pending.get(msg.id);
      if (entry) {
        clearTimeout(entry.timer);
        pending.delete(msg.id);
        entry.resolve(msg as Record<string, unknown>);
      }
    }
  });

  const rpc = (id: number, method: string, params?: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolveMsg, rejectMsg) => {
      const timer = setTimeout(() => {
        if (pending.delete(id)) rejectMsg(new Error(`Timeout waiting for ${method}`));
      }, 5000);
      pending.set(id, { resolve: resolveMsg, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  try {
    const initRes = (await rpc(1, 'initialize', {
      protocolVersion: '2025-03-26',
      clientInfo: { name: 'ChatGPT' },
      capabilities: {
        extensions: {
          'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] },
        },
      },
    })) as {
      result?: { capabilities?: { extensions?: Record<string, { mimeTypes?: string[] }> } };
    };
    assert.deepEqual(
      initRes.result?.capabilities?.extensions?.['io.modelcontextprotocol/ui']?.mimeTypes,
      ['text/html;profile=mcp-app'],
    );

    const listRes = (await rpc(2, 'tools/list')) as {
      result?: { tools?: Array<{ name: string; title?: string; _meta?: Record<string, unknown> }> };
    };
    const execTool = listRes.result?.tools?.find((t) => t.name === 'hi0_execute');
    assert.equal(execTool?.title, 'Hi0 Computer');
    const entrypoints = (
      execTool?._meta?.['openai/ui'] as { entrypoints?: Array<{ type: string }> }
    )?.entrypoints;
    assert.deepEqual(
      entrypoints?.map((e) => e.type),
      ['global', 'thread'],
    );

    const execLaunchRes = (await rpc(3, 'tools/call', {
      name: 'hi0_execute',
      arguments: {},
    })) as {
      result?: {
        isError: boolean;
        structuredContent?: { mode?: string };
        _meta?: { 'hi0/viewer'?: { token: string } };
      };
    };
    assert.equal(execLaunchRes.result?.isError, false);
    assert.equal(execLaunchRes.result?.structuredContent?.mode, 'live_viewer');
    assert.ok((execLaunchRes.result?._meta?.['hi0/viewer']?.token ?? '').length >= 32);
  } finally {
    for (const entry of pending.values()) clearTimeout(entry.timer);
    pending.clear();
    rl.close();
    await terminateChildProcess(child);
    await hub.close();
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('P0-7: stdio dispatches ping and tools/list out-of-band without deadlocking behind active human_takeover', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-stdio-oob-'));
  const hub = await createHubServer({
    port: 0,
    workspaceDir: wsDir,
    initialControlState: 'AGENT_CONTROL',
  });
  const agentToken = await registerTestAgent(hub, 'antigravity-oob', 'Antigravity OOB');

  const child = spawn(
    process.execPath,
    ['--import', 'tsx', resolve('src/stdio.ts')],
    {
      env: { ...process.env, HI0_HUB_URL: hub.url, HI0_USER: 'antigravity-oob', HI0_TOKEN: agentToken },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );

  const rl = createInterface({ input: child.stdout });
  const pending = new Map<number, PendingRpcEntry>();
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed) as { id?: number };
    if (typeof msg.id === 'number') {
      const entry = pending.get(msg.id);
      if (entry) {
        clearTimeout(entry.timer);
        pending.delete(msg.id);
        entry.resolve(msg as Record<string, unknown>);
      }
    }
  });

  const rpc = (id: number, method: string, params?: Record<string, unknown>, timeoutMs = 4000) =>
    new Promise<Record<string, unknown>>((resolveMsg, rejectMsg) => {
      const timer = setTimeout(() => {
        if (pending.delete(id)) rejectMsg(new Error(`Timeout waiting for ${method} (id=${id})`));
      }, timeoutMs);
      pending.set(id, { resolve: resolveMsg, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  try {
    await rpc(1, 'initialize', {
      protocolVersion: '2025-03-26',
      clientInfo: { name: 'antigravity' },
      capabilities: {
        extensions: {
          'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] },
        },
      },
    });

    const viewerRes = (await rpc(2, 'tools/call', {
      name: 'hi0_execute',
      arguments: {},
    })) as { result?: { _meta?: { 'hi0/viewer'?: { token: string } } } };
    const viewerToken = viewerRes.result?._meta?.['hi0/viewer']?.token ?? '';
    assert.ok(viewerToken.length >= 32);

    const takeoverPromise = rpc(
      3,
      'tools/call',
      {
        name: 'human_takeover',
        arguments: { reason: 'Sign in test', kind: 'payment', waitForHandback: true, timeoutSeconds: 30 },
      },
      10_000,
    );

    const deadline = Date.now() + 3000;
    while (hub.arbiter.getSnapshot().state !== 'AWAITING_HUMAN' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(hub.arbiter.getSnapshot().state, 'AWAITING_HUMAN');

    const pingRes = (await rpc(4, 'ping', {}, 2000)) as { result?: Record<string, unknown> };
    assert.deepEqual(pingRes.result, {});

    const listRes = (await rpc(5, 'tools/list', {}, 2000)) as { result?: { tools?: unknown[] } };
    assert.equal(listRes.result?.tools?.length, 8);

    // Embedded space-console viewer hands control back via /api/control/handback using viewerToken
    const handbackRes = await fetch(`${hub.url}/api/control/handback`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Hi0-Viewer-Token': viewerToken,
      },
      body: JSON.stringify({}),
    });
    assert.equal(handbackRes.status, 200);

    const takeoverRes = (await takeoverPromise) as {
      result?: { isError: boolean; content?: Array<{ text?: string }> };
    };
    assert.equal(takeoverRes.result?.isError, false);
    assert.match(takeoverRes.result?.content?.[0]?.text ?? '', /"status":"handed_back"/);
    assert.equal(hub.arbiter.getSnapshot().state, 'AGENT_CONTROL');
  } finally {
    for (const entry of pending.values()) clearTimeout(entry.timer);
    pending.clear();
    rl.close();
    await terminateChildProcess(child);
    await hub.close();
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('computeStdioFetchTimeoutMs honors human_takeover timeoutSeconds up to 300s without premature 90s abort', async () => {
  const { computeStdioFetchTimeoutMs } = await import('../src/stdio.js');
  assert.equal(computeStdioFetchTimeoutMs('human_takeover', {}), 210_000);
  assert.equal(computeStdioFetchTimeoutMs('human_takeover', { timeoutSeconds: 120 }), 210_000);
  assert.equal(computeStdioFetchTimeoutMs('human_takeover', { timeoutSeconds: 240 }), 270_000);
  assert.equal(computeStdioFetchTimeoutMs('human_takeover', { timeoutSeconds: 300 }), 330_000);
  assert.equal(computeStdioFetchTimeoutMs('hi0_execute', { timeoutMs: 120_000 }), 150_000);
});

test('MCP stdio server serves bundled live-desktop.html and offline live_viewer status when Hi0 Hub is stopped', async () => {
  // Reserve an ephemeral port and close it immediately so fetch fails deterministically with ECONNREFUSED
  const { createServer } = await import('node:net');
  const unusedPort = await new Promise<number>((resolvePort, rejectPort) => {
    const srv = createServer();
    srv.once('error', rejectPort);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolvePort(port));
    });
  });
  const offlineHubUrl = `http://127.0.0.1:${unusedPort}`;

  const child = spawn(
    process.execPath,
    ['--import', 'tsx', resolve('src/stdio.ts')],
    {
      env: { ...process.env, HI0_HUB_URL: offlineHubUrl },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );

  const rl = createInterface({ input: child.stdout });
  const pending = new Map<number, PendingRpcEntry>();
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed) as { id?: number };
    if (typeof msg.id === 'number') {
      const entry = pending.get(msg.id);
      if (entry) {
        clearTimeout(entry.timer);
        pending.delete(msg.id);
        entry.resolve(msg as Record<string, unknown>);
      }
    }
  });

  const rpc = (id: number, method: string, params?: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolveMsg, rejectMsg) => {
      const timer = setTimeout(() => {
        if (pending.delete(id)) rejectMsg(new Error(`Timeout waiting for ${method}`));
      }, 5000);
      pending.set(id, { resolve: resolveMsg, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  try {
    await rpc(1, 'initialize', {
      protocolVersion: '2025-03-26',
      clientInfo: { name: 'antigravity-offline' },
      capabilities: {
        extensions: {
          'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] },
        },
      },
    });

    const listRes = (await rpc(2, 'resources/list')) as {
      result?: { resources?: Array<{ uri: string }> };
      error?: unknown;
    };
    assert.equal(listRes.error, undefined);
    assert.ok(
      listRes.result?.resources?.some((r) => r.uri === 'ui://hi0/live-desktop.html'),
      'Offline resources/list must still expose ui://hi0/live-desktop.html',
    );

    const readRes = (await rpc(3, 'resources/read', {
      uri: 'ui://hi0/live-desktop.html',
    })) as {
      result?: {
        contents?: Array<{
          uri: string;
          mimeType: string;
          text: string;
          _meta?: { ui?: { csp?: { frameDomains?: string[] } } };
        }>;
      };
      error?: unknown;
    };
    assert.equal(readRes.error, undefined, 'Offline resources/read must serve bundled UI instead of failing');
    assert.equal(readRes.result?.contents?.[0]?.mimeType, 'text/html;profile=mcp-app');
    assert.ok((readRes.result?.contents?.[0]?.text ?? '').startsWith('<!doctype html>'));
    assert.ok(
      readRes.result?.contents?.[0]?._meta?.ui?.csp?.frameDomains?.includes(offlineHubUrl),
      'Offline fallback CSP must allow reconnecting to configured hubUrl once Hi0 launches',
    );

    // Live-viewer entrypoint poll returns clean offline state (no viewer grant, no noisy tool error)
    const viewerPoll = (await rpc(4, 'tools/call', {
      name: 'hi0_execute',
      arguments: {},
    })) as {
      result?: {
        isError: boolean;
        structuredContent?: { ok?: boolean; offline?: boolean; mode?: string };
        _meta?: Record<string, unknown>;
      };
    };
    assert.equal(viewerPoll.result?.isError, false);
    assert.equal(viewerPoll.result?.structuredContent?.offline, true);
    assert.equal(viewerPoll.result?.structuredContent?.mode, 'live_viewer');
    assert.equal(viewerPoll.result?._meta?.['hi0/viewer'], undefined);

    // Real agent execution must still report isError: true when Hub is unreachable
    const execCall = (await rpc(5, 'tools/call', {
      name: 'hi0_execute',
      arguments: { code: 'return 1;' },
    })) as {
      result?: { isError: boolean; content?: Array<{ text?: string }> };
    };
    assert.equal(execCall.result?.isError, true);
    assert.match(execCall.result?.content?.[0]?.text ?? '', /Failed to reach Hi0 Hub/);

    // Prompts also stay available offline
    const promptsRes = (await rpc(6, 'prompts/list')) as {
      result?: { prompts?: Array<{ name: string }> };
      error?: unknown;
    };
    assert.equal(promptsRes.error, undefined);
    assert.ok(promptsRes.result?.prompts?.some((p) => p.name === 'hi0-computer-workflow'));
  } finally {
    for (const entry of pending.values()) clearTimeout(entry.timer);
    pending.clear();
    rl.close();
    await terminateChildProcess(child);
  }
});

test('stdio server aborts in-flight human_takeover on notifications/cancelled and exits AWAITING_HUMAN cleanly', async () => {
  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    initialControlState: 'AGENT_CONTROL',
    autoYieldOnAgentTask: true,
    requireMcpBearerToken: false,
    vm: {
      runtime: 'apple-container',
      vmName: 'test-vm',
      status: async () => ({
        runtime: 'apple-container',
        vmName: 'test-vm',
        image: 'hi0-runtime:v1',
        vmRunning: true,
        waylandReady: true,
        workspaceDir: '/tmp/hi0-stdio-cancel',
        apps: [],
      }),
      ensureRunning: async () => ({
        runtime: 'apple-container',
        vmName: 'test-vm',
        image: 'hi0-runtime:v1',
        vmRunning: true,
        waylandReady: true,
        workspaceDir: '/tmp/hi0-stdio-cancel',
        apps: [],
      }),
      launchApp: async () => ({ ok: true }),
      reset: async () => ({
        runtime: 'apple-container',
        vmName: 'test-vm',
        image: 'hi0-runtime:v1',
        vmRunning: true,
        waylandReady: true,
        workspaceDir: '/tmp/hi0-stdio-cancel',
        apps: [],
      }),
    },
  });
  const agentToken = await registerTestAgent(hub, 'antigravity-cancel', 'Antigravity');

  const child = spawn(
    process.execPath,
    ['--import', 'tsx', resolve('src/stdio.ts')],
    {
      env: {
        ...process.env,
        HI0_HUB_URL: hub.url,
        HI0_USER: 'antigravity-cancel',
        HI0_TOKEN: agentToken,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  const rl = createInterface({ input: child.stdout });
  const receivedResponses: Array<Record<string, unknown>> = [];
  const pending = new Map<
    number,
    { resolve: (msg: Record<string, unknown>) => void; timer: ReturnType<typeof setTimeout> }
  >();
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed) as Record<string, unknown>;
    receivedResponses.push(msg);
    const entry = typeof msg.id === 'number' ? pending.get(msg.id) : undefined;
    if (entry) {
      pending.delete(msg.id as number);
      clearTimeout(entry.timer);
      entry.resolve(msg);
    }
  });

  const rpc = (id: number, method: string, params?: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolveMsg, rejectMsg) => {
      const timer = setTimeout(() => {
        if (pending.delete(id)) rejectMsg(new Error(`Timeout waiting for ${method}`));
      }, 5000);
      pending.set(id, { resolve: resolveMsg, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  try {
    await rpc(1, 'initialize', {
      protocolVersion: '2025-03-26',
      clientInfo: { name: 'antigravity-cancel' },
    });

    // Send blocking human_takeover (id=99) without awaiting its response
    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 99,
        method: 'tools/call',
        params: {
          name: 'human_takeover',
          arguments: { kind: 'login', reason: 'Sign in', timeoutSeconds: 30 },
        },
      }) + '\n',
    );

    const awaitDeadline = Date.now() + 3000;
    while (hub.arbiter.getSnapshot().state !== 'AWAITING_HUMAN' && Date.now() < awaitDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(hub.arbiter.getSnapshot().state, 'AWAITING_HUMAN');

    // Send MCP notifications/cancelled for requestId=99
    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 99, reason: 'User cancelled' },
      }) + '\n',
    );

    const cancelDeadline = Date.now() + 3000;
    while (hub.arbiter.getSnapshot().state === 'AWAITING_HUMAN' && Date.now() < cancelDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(hub.arbiter.getSnapshot().state, 'HUMAN_TAKEOVER');
    assert.equal(hub.arbiter.getSnapshot().idleYielded, true);

    // Wait briefly and verify server did NOT emit a JSON-RPC response for cancelled id=99,
    // and stdio remains responsive for subsequent pings.
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(
      receivedResponses.some((r) => r.id === 99),
      false,
      'Cancelled request must not emit a JSON-RPC response',
    );
    const pingRes = await rpc(100, 'ping');
    assert.deepEqual(pingRes.result, {});
  } finally {
    for (const entry of pending.values()) clearTimeout(entry.timer);
    pending.clear();
    rl.close();
    await terminateChildProcess(child);
    await hub.close();
  }
});

test('stdio dispatches read-only hi0_search and hi0_screenshot concurrently with slow hi0_execute and isolates cancellations', async () => {
  const { createServer } = await import('node:http');

  interface HeldRequest {
    tool: string;
    input: Record<string, unknown>;
    aborted: boolean;
    release: (payload: Record<string, unknown>) => void;
    abortedPromise: Promise<void>;
  }

  const heldRequests: HeldRequest[] = [];
  const arrivalLog: Array<{ tool: string; code?: string; query?: string }> = [];
  const waiters = new Map<string, Array<(req: HeldRequest) => void>>();

  const notifyArrival = (key: string, held: HeldRequest) => {
    const queue = waiters.get(key);
    if (queue && queue.length > 0) {
      const next = queue.shift()!;
      next(held);
    }
  };

  const waitForHeld = (key: string, timeoutMs = 4000): Promise<HeldRequest> => {
    const existing = heldRequests.find((item) => {
      const tag =
        item.tool === 'hi0_execute'
          ? `exec:${String(item.input.code ?? '')}`
          : `${item.tool}:${String(item.input.query ?? '')}`;
      return tag === key;
    });
    if (existing) return Promise.resolve(existing);
    return new Promise((resolveHeld, rejectHeld) => {
      const timer = setTimeout(
        () => rejectHeld(new Error(`Timeout waiting for mock hub request ${key}`)),
        timeoutMs,
      );
      const list = waiters.get(key) ?? [];
      list.push((req) => {
        clearTimeout(timer);
        resolveHeld(req);
      });
      waiters.set(key, list);
    });
  };

  const mockHub = createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/api/mcp/call') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Not found' }));
      return;
    }
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}') as {
        tool?: string;
        input?: Record<string, unknown>;
      };
      const tool = parsed.tool ?? '';
      const input = parsed.input ?? {};
      arrivalLog.push({
        tool,
        code: typeof input.code === 'string' ? input.code : undefined,
        query: typeof input.query === 'string' ? input.query : undefined,
      });

      const shouldHold =
        (tool === 'hi0_execute' && typeof input.code === 'string' && input.code.includes('HOLD')) ||
        (tool === 'hi0_search' && typeof input.query === 'string' && input.query.includes('HOLD')) ||
        (tool === 'ui_act' && typeof input.action === 'string' && input.action.includes('HOLD'));

      if (shouldHold) {
        let resolveAborted!: () => void;
        const abortedPromise = new Promise<void>((r) => {
          resolveAborted = r;
        });
        let settled = false;
        const held: HeldRequest = {
          tool,
          input,
          aborted: false,
          abortedPromise,
          release: (payload) => {
            if (settled || res.writableEnded) return;
            settled = true;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(payload));
          },
        };
        res.on('close', () => {
          if (!settled) {
            settled = true;
            held.aborted = true;
            resolveAborted();
          }
        });
        heldRequests.push(held);
        const key =
          tool === 'hi0_execute'
            ? `exec:${String(input.code ?? '')}`
            : tool === 'ui_act'
              ? `ui_act:${String(input.action ?? '')}`
              : `${tool}:${String(input.query ?? '')}`;
        notifyArrival(key, held);
        return;
      }

      if (tool === 'hi0_search') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            data: { query: input.query ?? '', controlState: 'AGENT_CONTROL' },
          }),
        );
        return;
      }

      if (tool === 'hi0_screenshot') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            data: { dataBase64: 'iVBORw0KGgo=', mimeType: 'image/png' },
          }),
        );
        return;
      }

      if (tool === 'hi0_execute') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, data: { result: input.code ?? 'ok' } }));
        return;
      }

      if (tool === 'ui_act') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, data: { action: input.action ?? 'ok' } }));
        return;
      }

      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: `Unexpected tool: ${tool}` }));
    });
  });

  await new Promise<void>((resolveListen) => mockHub.listen(0, '127.0.0.1', resolveListen));
  const addr = mockHub.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const mockHubUrl = `http://127.0.0.1:${port}`;

  const child = spawn(
    process.execPath,
    ['--import', 'tsx', resolve('src/stdio.ts')],
    {
      env: { ...process.env, HI0_HUB_URL: mockHubUrl },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );

  const rl = createInterface({ input: child.stdout });
  const rawLines: string[] = [];
  const parsedResponses: Array<Record<string, unknown>> = [];
  const completionOrder: number[] = [];
  const pending = new Map<number, PendingRpcEntry>();

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    rawLines.push(trimmed);
    const msg = JSON.parse(trimmed) as Record<string, unknown>;
    parsedResponses.push(msg);
    if (typeof msg.id === 'number') {
      completionOrder.push(msg.id);
      const entry = pending.get(msg.id);
      if (entry) {
        clearTimeout(entry.timer);
        pending.delete(msg.id);
        entry.resolve(msg);
      }
    }
  });

  const rpc = (id: number, method: string, params?: Record<string, unknown>, timeoutMs = 4000) =>
    new Promise<Record<string, unknown>>((resolveMsg, rejectMsg) => {
      const timer = setTimeout(() => {
        if (pending.delete(id)) rejectMsg(new Error(`Timeout waiting for ${method} (id=${id})`));
      }, timeoutMs);
      pending.set(id, { resolve: resolveMsg, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  try {
    await rpc(1, 'initialize', {
      protocolVersion: '2025-03-26',
      clientInfo: { name: 'stdio-concurrency-test' },
    });

    // 1. Start a slow hi0_execute and verify concurrent hi0_search + hi0_screenshot finish before it
    const slowExecPromise = rpc(10, 'tools/call', {
      name: 'hi0_execute',
      arguments: { code: 'HOLD_1' },
    });
    const heldExec1 = await waitForHeld('exec:HOLD_1');

    const [searchRes, screenshotRes] = await Promise.all([
      rpc(11, 'tools/call', { name: 'hi0_search', arguments: { query: 'browser' } }),
      rpc(12, 'tools/call', { name: 'hi0_screenshot', arguments: { target: 'desktop' } }),
    ]);

    assert.equal((searchRes.result as { isError?: boolean })?.isError, false);
    assert.match(
      (searchRes.result as { content?: Array<{ text?: string }> })?.content?.[0]?.text ?? '',
      /browser/,
    );
    assert.equal((screenshotRes.result as { isError?: boolean })?.isError, false);
    assert.equal(
      (screenshotRes.result as { content?: Array<{ type?: string }> })?.content?.[0]?.type,
      'image',
    );
    // Both read-only responses must have completed while hi0_execute (id=10) is still pending
    assert.equal(pending.has(10), true);

    heldExec1.release({ ok: true, data: { result: 'exec-1-done' } });
    const exec1Res = await slowExecPromise;
    assert.equal((exec1Res.result as { isError?: boolean })?.isError, false);
    assert.ok(completionOrder.indexOf(11) < completionOrder.indexOf(10));
    assert.ok(completionOrder.indexOf(12) < completionOrder.indexOf(10));

    // 2. Verify notifications/cancelled aborts only the targeted in-flight request
    const exec2Promise = rpc(20, 'tools/call', {
      name: 'hi0_execute',
      arguments: { code: 'HOLD_2' },
    });
    const heldExec2 = await waitForHeld('exec:HOLD_2');

    // Start a slow read-only hi0_search (id=21) concurrently and cancel only id=21
    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 21,
        method: 'tools/call',
        params: { name: 'hi0_search', arguments: { query: 'HOLD_SEARCH' } },
      }) + '\n',
    );
    const heldSearch = await waitForHeld('hi0_search:HOLD_SEARCH');

    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 21, reason: 'Cancel read-only only' },
      }) + '\n',
    );
    await heldSearch.abortedPromise;
    assert.equal(heldSearch.aborted, true);
    assert.equal(heldExec2.aborted, false);

    heldExec2.release({ ok: true, data: { result: 'exec-2-done' } });
    const exec2Res = await exec2Promise;
    assert.equal((exec2Res.result as { isError?: boolean })?.isError, false);

    // 3. Verify cancelling an in-flight mutating hi0_execute does not block concurrent read-only calls or corrupt writeChain
    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 30,
        method: 'tools/call',
        params: { name: 'hi0_execute', arguments: { code: 'HOLD_3' } },
      }) + '\n',
    );
    const heldExec3 = await waitForHeld('exec:HOLD_3');

    const concurrentSearchDuringCancel = await rpc(31, 'tools/call', {
      name: 'hi0_search',
      arguments: { query: 'still-fast' },
    });
    assert.equal((concurrentSearchDuringCancel.result as { isError?: boolean })?.isError, false);

    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 30, reason: 'Cancel slow execute' },
      }) + '\n',
    );
    await heldExec3.abortedPromise;
    assert.equal(heldExec3.aborted, true);

    // Subsequent mutating hi0_execute on writeChain still works cleanly
    const execAfterCancel = await rpc(32, 'tools/call', {
      name: 'hi0_execute',
      arguments: { code: 'after-cancel' },
    });
    assert.equal((execAfterCancel.result as { isError?: boolean })?.isError, false);

    // 4. Verify two independent hi0_execute calls overlap concurrently off writeChain,
    //    and cancelling one via notifications/cancelled leaves the other unaffected
    const exec4aPromise = rpc(40, 'tools/call', {
      name: 'hi0_execute',
      arguments: { code: 'HOLD_4A' },
    });
    const heldExec4a = await waitForHeld('exec:HOLD_4A');
    const exec4bPromise = rpc(41, 'tools/call', {
      name: 'hi0_execute',
      arguments: { code: 'HOLD_4B' },
    });
    const heldExec4b = await waitForHeld('exec:HOLD_4B');

    // Both hi0_execute calls are simultaneously in flight! Cancel id=40 and verify id=41 succeeds
    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 40, reason: 'Cancel only first concurrent hi0_execute' },
      }) + '\n',
    );
    await heldExec4a.abortedPromise;
    assert.equal(heldExec4a.aborted, true);
    assert.equal(heldExec4b.aborted, false);
    // Clear pending waiter for cancelled id=40
    const cancelledEntry = pending.get(40);
    if (cancelledEntry) {
      clearTimeout(cancelledEntry.timer);
      pending.delete(40);
    }
    void exec4aPromise;

    heldExec4b.release({ ok: true, data: { result: 'exec-4b-done' } });
    const exec4bRes = await exec4bPromise;
    assert.equal((exec4bRes.result as { isError?: boolean })?.isError, false);

    // 5. Verify single-step GUI-driving tools (ui_act) remain serialized on writeChain
    const ui5aPromise = rpc(50, 'tools/call', {
      name: 'ui_act',
      arguments: { action: 'HOLD_CLICK_5A' },
    });
    const heldUi5a = await waitForHeld('ui_act:HOLD_CLICK_5A');
    const ui5bPromise = rpc(51, 'tools/call', {
      name: 'ui_act',
      arguments: { action: 'SERIAL_CLICK_5B' },
    });

    await new Promise((r) => setTimeout(r, 60));
    assert.equal(
      arrivalLog.filter((entry) => entry.tool === 'ui_act').length,
      1,
      'Second single-step GUI-driving ui_act must wait for the first on writeChain',
    );

    heldUi5a.release({ ok: true, data: { action: 'HOLD_CLICK_5A' } });
    const [ui5aRes, ui5bRes] = await Promise.all([ui5aPromise, ui5bPromise]);
    assert.equal((ui5aRes.result as { isError?: boolean })?.isError, false);
    assert.equal((ui5bRes.result as { isError?: boolean })?.isError, false);
    assert.ok(completionOrder.indexOf(50) < completionOrder.indexOf(51));

    // Cancelled requests must never emit JSON-RPC responses
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(parsedResponses.some((r) => r.id === 21), false);
    assert.equal(parsedResponses.some((r) => r.id === 30), false);

    // Every emitted stdout line must be valid JSON-RPC 2.0
    assert.ok(rawLines.length > 0);
    for (const line of rawLines) {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      assert.equal(parsed.jsonrpc, '2.0');
      assert.ok('result' in parsed || 'error' in parsed);
    }
  } finally {
    for (const entry of pending.values()) clearTimeout(entry.timer);
    pending.clear();
    rl.close();
    await terminateChildProcess(child);
    await new Promise<void>((resolveClose) => mockHub.close(() => resolveClose()));
  }
});

test('isPreConnectionFetchError classifies pre-connection codes and AggregateError without matching mid-flight resets', async () => {
  const { isPreConnectionFetchError } = await import('../src/stdio.js');

  for (const code of ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH']) {
    const cause = Object.assign(new Error(code), { code });
    const fetchErr = new TypeError('fetch failed', { cause });
    assert.equal(isPreConnectionFetchError(fetchErr), true, `Expected ${code} to be pre-connection`);
  }

  const dualStackAggregate = new AggregateError(
    [
      Object.assign(new Error('connect ECONNREFUSED ::1:38421'), { code: 'ECONNREFUSED' }),
      Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:38421'), { code: 'ECONNREFUSED' }),
    ],
    'AggregateError',
  );
  assert.equal(
    isPreConnectionFetchError(new TypeError('fetch failed', { cause: dualStackAggregate })),
    true,
  );

  const mixedAggregate = new AggregateError(
    [
      Object.assign(new Error('connect ECONNREFUSED ::1:38421'), { code: 'ECONNREFUSED' }),
      Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
    ],
    'AggregateError',
  );
  assert.equal(
    isPreConnectionFetchError(new TypeError('fetch failed', { cause: mixedAggregate })),
    false,
  );
  assert.equal(
    isPreConnectionFetchError(new TypeError('fetch failed', { cause: new AggregateError([]) })),
    false,
  );

  for (const code of ['ECONNRESET', 'UND_ERR_SOCKET', 'ETIMEDOUT', 'EPIPE']) {
    const cause = Object.assign(new Error(code), { code });
    const fetchErr = new TypeError('fetch failed', { cause });
    assert.equal(isPreConnectionFetchError(fetchErr), false, `Expected ${code} not to be pre-connection`);
  }

  const cyclic: { cause?: unknown } = {};
  cyclic.cause = cyclic;
  assert.equal(isPreConnectionFetchError(cyclic), false);
  assert.equal(isPreConnectionFetchError(null), false);
  assert.equal(isPreConnectionFetchError(new Error('generic failure')), false);
});

test('stdio server does not retry mutating hi0_execute on mid-flight connection reset and sends X-Hi0-Idempotency-Key', async () => {
  const { createServer } = await import('node:http');
  let callCount = 0;
  const idempotencyKeys: string[] = [];

  const mockHub = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/api/mcp/call') {
      callCount += 1;
      const key = req.headers['x-hi0-idempotency-key'];
      if (typeof key === 'string') idempotencyKeys.push(key);
      req.resume();
      req.once('end', () => {
        req.socket.destroy();
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolveListen) => mockHub.listen(0, '127.0.0.1', resolveListen));
  const addr = mockHub.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const hubUrl = `http://127.0.0.1:${port}`;

  const child = spawn(process.execPath, ['--import', 'tsx', resolve('src/stdio.ts')], {
    env: { ...process.env, HI0_HUB_URL: hubUrl },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rl = createInterface({ input: child.stdout });
  const pending = new Map<number, PendingRpcEntry>();
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed) as { id?: number };
    if (typeof msg.id === 'number') {
      const entry = pending.get(msg.id);
      if (entry) {
        clearTimeout(entry.timer);
        pending.delete(msg.id);
        entry.resolve(msg as Record<string, unknown>);
      }
    }
  });
  const rpc = (id: number, method: string, params?: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolveMsg, rejectMsg) => {
      const timer = setTimeout(() => {
        if (pending.delete(id)) rejectMsg(new Error(`Timeout waiting for ${method}`));
      }, 5000);
      pending.set(id, { resolve: resolveMsg, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  try {
    await rpc(1, 'initialize', { protocolVersion: '2025-03-26' });
    const execRes = (await rpc(2, 'tools/call', {
      name: 'hi0_execute',
      arguments: { code: 'return 1;' },
    })) as { result?: { isError: boolean; content?: Array<{ text?: string }> } };

    assert.equal(execRes.result?.isError, true);
    assert.match(execRes.result?.content?.[0]?.text ?? '', /Failed to reach Hi0 Hub/);

    // Wait past the 400ms retry backoff to ensure no second attempt is sent
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(callCount, 1, 'Mutating hi0_execute must not retry after mid-flight reset');
    assert.equal(idempotencyKeys.length, 1);
    assert.match(
      idempotencyKeys[0] ?? '',
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
  } finally {
    for (const entry of pending.values()) clearTimeout(entry.timer);
    pending.clear();
    rl.close();
    await terminateChildProcess(child);
    await new Promise<void>((resolveClose) => mockHub.close(() => resolveClose()));
  }
});

test('stdio server retries mutating hi0_execute on ECONNREFUSED pre-connection failure', async () => {
  const { createServer: createNetServer } = await import('node:net');
  const { createServer: createHttpServer } = await import('node:http');

  const reservedPort = await new Promise<number>((resolvePort, rejectPort) => {
    const srv = createNetServer();
    srv.once('error', rejectPort);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolvePort(port));
    });
  });
  const hubUrl = `http://127.0.0.1:${reservedPort}`;

  let callCount = 0;
  const idempotencyKeys: string[] = [];
  const mockHub = createHttpServer((req, res) => {
    if (req.method === 'POST' && req.url === '/api/mcp/call') {
      callCount += 1;
      const key = req.headers['x-hi0-idempotency-key'];
      if (typeof key === 'string') idempotencyKeys.push(key);
      req.resume();
      req.once('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: { value: 42 } }));
      });
      return;
    }
    res.writeHead(404).end();
  });

  const child = spawn(process.execPath, ['--import', 'tsx', resolve('src/stdio.ts')], {
    env: { ...process.env, HI0_HUB_URL: hubUrl },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rl = createInterface({ input: child.stdout });
  const pending = new Map<number, PendingRpcEntry>();
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed) as { id?: number };
    if (typeof msg.id === 'number') {
      const entry = pending.get(msg.id);
      if (entry) {
        clearTimeout(entry.timer);
        pending.delete(msg.id);
        entry.resolve(msg as Record<string, unknown>);
      }
    }
  });
  const rpc = (id: number, method: string, params?: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolveMsg, rejectMsg) => {
      const timer = setTimeout(() => {
        if (pending.delete(id)) rejectMsg(new Error(`Timeout waiting for ${method}`));
      }, 5000);
      pending.set(id, { resolve: resolveMsg, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  let hubListening = false;
  try {
    await rpc(1, 'initialize', { protocolVersion: '2025-03-26' });

    // Send hi0_execute while port is closed (triggers ECONNREFUSED on 1st attempt),
    // then start listening before the 400ms retry fires.
    const execPromise = rpc(2, 'tools/call', {
      name: 'hi0_execute',
      arguments: { code: 'return 42;' },
    });
    await new Promise((r) => setTimeout(r, 120));
    await new Promise<void>((resolveListen) => mockHub.listen(reservedPort, '127.0.0.1', resolveListen));
    hubListening = true;

    const execRes = (await execPromise) as {
      result?: { isError: boolean; content?: Array<{ text?: string }> };
    };
    assert.equal(execRes.result?.isError, false);
    assert.match(execRes.result?.content?.[0]?.text ?? '', /42/);
    assert.equal(callCount, 1);
    assert.equal(idempotencyKeys.length, 1);
    assert.match(
      idempotencyKeys[0] ?? '',
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
  } finally {
    for (const entry of pending.values()) clearTimeout(entry.timer);
    pending.clear();
    rl.close();
    await terminateChildProcess(child);
    if (hubListening) {
      await new Promise<void>((resolveClose) => mockHub.close(() => resolveClose()));
    }
  }
});

test('stdio server retries read-only hi0_search on transient error with same X-Hi0-Idempotency-Key', async () => {
  const { createServer } = await import('node:http');
  let callCount = 0;
  const idempotencyKeys: string[] = [];

  const mockHub = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/api/mcp/call') {
      callCount += 1;
      const key = req.headers['x-hi0-idempotency-key'];
      if (typeof key === 'string') idempotencyKeys.push(key);
      req.resume();
      req.once('end', () => {
        if (callCount === 1) {
          req.socket.destroy();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: { matches: ['browser'] } }));
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolveListen) => mockHub.listen(0, '127.0.0.1', resolveListen));
  const addr = mockHub.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const hubUrl = `http://127.0.0.1:${port}`;

  const child = spawn(process.execPath, ['--import', 'tsx', resolve('src/stdio.ts')], {
    env: { ...process.env, HI0_HUB_URL: hubUrl },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rl = createInterface({ input: child.stdout });
  const pending = new Map<number, PendingRpcEntry>();
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed) as { id?: number };
    if (typeof msg.id === 'number') {
      const entry = pending.get(msg.id);
      if (entry) {
        clearTimeout(entry.timer);
        pending.delete(msg.id);
        entry.resolve(msg as Record<string, unknown>);
      }
    }
  });
  const rpc = (id: number, method: string, params?: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolveMsg, rejectMsg) => {
      const timer = setTimeout(() => {
        if (pending.delete(id)) rejectMsg(new Error(`Timeout waiting for ${method}`));
      }, 5000);
      pending.set(id, { resolve: resolveMsg, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  try {
    await rpc(1, 'initialize', { protocolVersion: '2025-03-26' });
    const searchRes = (await rpc(2, 'tools/call', {
      name: 'hi0_search',
      arguments: { query: 'browser' },
    })) as { result?: { isError: boolean; content?: Array<{ text?: string }> } };

    assert.equal(searchRes.result?.isError, false);
    assert.match(searchRes.result?.content?.[0]?.text ?? '', /browser/);
    assert.equal(callCount, 2, 'Read-only hi0_search should retry once on transient reset');
    assert.equal(idempotencyKeys.length, 2);
    assert.equal(idempotencyKeys[0], idempotencyKeys[1]);
  } finally {
    for (const entry of pending.values()) clearTimeout(entry.timer);
    pending.clear();
    rl.close();
    await terminateChildProcess(child);
    await new Promise<void>((resolveClose) => mockHub.close(() => resolveClose()));
  }
});

test('stdio server exits cleanly without EPIPE crash and aborts in-flight Hub request when client closes stdout', async () => {
  const { createServer } = await import('node:http');
  let resolveHubReceived!: () => void;
  const hubReceivedPromise = new Promise<void>((r) => {
    resolveHubReceived = r;
  });
  let resolveHubAborted!: () => void;
  const hubAbortedPromise = new Promise<void>((r) => {
    resolveHubAborted = r;
  });

  const mockHub = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/api/mcp/call') {
      req.resume();
      req.once('end', () => {
        resolveHubReceived();
      });
      req.once('close', () => {
        if (!res.writableEnded) {
          resolveHubAborted();
        }
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolveListen) => mockHub.listen(0, '127.0.0.1', resolveListen));
  const addr = mockHub.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const hubUrl = `http://127.0.0.1:${port}`;

  const child = spawn(process.execPath, ['--import', 'tsx', resolve('src/stdio.ts')], {
    env: { ...process.env, HI0_HUB_URL: hubUrl },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderrText = '';
  child.stderr.on('data', (chunk) => {
    stderrText += chunk.toString('utf8');
  });

  const rl = createInterface({ input: child.stdout });
  const pending = new Map<number, PendingRpcEntry>();
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed) as { id?: number };
    if (typeof msg.id === 'number') {
      const entry = pending.get(msg.id);
      if (entry) {
        clearTimeout(entry.timer);
        pending.delete(msg.id);
        entry.resolve(msg as Record<string, unknown>);
      }
    }
  });
  const rpc = (id: number, method: string, params?: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolveMsg, rejectMsg) => {
      const timer = setTimeout(() => {
        if (pending.delete(id)) rejectMsg(new Error(`Timeout waiting for ${method}`));
      }, 5000);
      pending.set(id, { resolve: resolveMsg, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  try {
    await rpc(1, 'initialize', { protocolVersion: '2025-03-26' });

    // Start an in-flight tool call that the mock Hub holds open
    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: { name: 'hi0_execute', arguments: { code: 'await new Promise(() => {})' } },
      }) + '\n',
    );
    await hubReceivedPromise;

    // Close the client's read end of stdout while stdin remains open
    rl.close();
    child.stdout.destroy();

    // Trigger a stdout write from the stdio server (out-of-band ping) to provoke EPIPE
    const exitPromise = once(child, 'exit') as Promise<[number | null, NodeJS.Signals | null]>;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'ping' }) + '\n');

    const [exitCode, signalCode] = await Promise.race([
      exitPromise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Timed out waiting for stdio server to exit on EPIPE')), 5000),
      ),
    ]);
    await Promise.race([
      hubAbortedPromise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Timed out waiting for in-flight Hub request to abort')), 5000),
      ),
    ]);

    assert.equal(exitCode, 0, `Expected clean exit code 0 on EPIPE, got ${exitCode} (stderr: ${stderrText})`);
    assert.equal(signalCode, null);
    assert.equal(stderrText.includes('EPIPE'), false, `Unexpected EPIPE on stderr: ${stderrText}`);
    assert.equal(stderrText.includes('ERR_STREAM_DESTROYED'), false);
  } finally {
    for (const entry of pending.values()) clearTimeout(entry.timer);
    pending.clear();
    rl.close();
    await terminateChildProcess(child);
    await new Promise<void>((resolveClose) => mockHub.close(() => resolveClose()));
  }
});

test('MCP stdio and Hub REST discovery return immediately when vm.status() is slow or failing, while resources/read queries live vm.status()', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-mcp-stdio-fast-'));
  let vmStatusCalls = 0;
  let statusMode: 'fail' | 'live' = 'fail';

  const liveVmStatus = {
    runtime: 'docker' as const,
    vmName: 'hi0-computer',
    image: 'hi0-runtime:v1',
    guestArch: 'amd64' as const,
    vmRunning: true,
    waylandReady: true,
    firewallActive: true,
    blockedCidrs: [],
    resources: {
      cpuCores: 4,
      memoryTotalMb: 4096,
      memoryAvailableMb: 2048,
      diskTotalGb: 100,
      diskFreeGb: 50,
    },
    workspaceDir: wsDir,
    linkedFolders: [],
    apps: [
      {
        id: 'foot',
        title: 'Foot Terminal',
        kind: 'builtin' as const,
        installed: true,
        preinstalled: true,
        running: true,
        pid: 42,
      },
    ],
  };

  const hub = await createHubServer({
    port: 0,
    workspaceDir: wsDir,
    initialControlState: 'AGENT_CONTROL',
    vm: {
      status: async () => {
        vmStatusCalls += 1;
        if (statusMode === 'fail') {
          await new Promise((r) => setTimeout(r, 4_000));
          throw new Error('simulated guest /health timeout');
        }
        return liveVmStatus;
      },
      getCachedStatus: () => null,
      ensureRunning: async () => liveVmStatus,
      launchApp: async () => ({ ok: true }),
      reset: async () => liveVmStatus,
    },
  });
  const agentToken = await registerTestAgent(hub, 'stdio-fast', 'Stdio Fast');

  const child = spawn(
    process.execPath,
    ['--import', 'tsx', resolve('src/stdio.ts')],
    {
      env: { ...process.env, HI0_HUB_URL: hub.url, HI0_TOKEN: agentToken },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );

  const rl = createInterface({ input: child.stdout });
  const pending = new Map<number, PendingRpcEntry>();
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed) as { id?: number };
    if (typeof msg.id === 'number') {
      const entry = pending.get(msg.id);
      if (entry) {
        clearTimeout(entry.timer);
        pending.delete(msg.id);
        entry.resolve(msg as Record<string, unknown>);
      }
    }
  });

  const rpc = (id: number, method: string, params?: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolveMsg, rejectMsg) => {
      const timer = setTimeout(() => {
        if (pending.delete(id)) rejectMsg(new Error(`Timeout waiting for ${method}`));
      }, 5000);
      pending.set(id, { resolve: resolveMsg, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  try {
    // 1. REST /api/mcp/resources and /api/mcp/connect-info return immediately without calling vm.status()
    const restStart = Date.now();
    const restResourcesRes = await fetch(`${hub.url}/api/mcp/resources`, {
      headers: { Authorization: `Bearer ${agentToken}` },
    });
    assert.equal(restResourcesRes.status, 200);
    const restResourcesJson = (await restResourcesRes.json()) as {
      ok: boolean;
      resources: Array<{ uri: string }>;
      resourceTemplates: unknown[];
    };
    assert.equal(restResourcesJson.ok, true);
    assert.ok(restResourcesJson.resources.some((r) => r.uri === 'hi0://space/overview'));
    assert.deepEqual(restResourcesJson.resourceTemplates, []);

    const connectInfoRes = await fetch(`${hub.url}/api/mcp/connect-info`, {
      headers: { 'X-Hi0-Session-Token': hub.sessionToken },
    });
    assert.equal(connectInfoRes.status, 200);
    const connectInfoJson = (await connectInfoRes.json()) as {
      ok: boolean;
      resourceCount: number;
    };
    assert.equal(connectInfoJson.ok, true);
    assert.equal(connectInfoJson.resourceCount, 1);
    const restElapsedMs = Date.now() - restStart;
    assert.ok(restElapsedMs < 1000, `REST discovery must return immediately, took ${restElapsedMs}ms`);
    assert.equal(vmStatusCalls, 0, 'REST discovery must not call vm.status()');

    // 2. Stdio initialize, resources/list, and resources/templates/list return immediately without calling vm.status()
    const initRes = (await rpc(1, 'initialize', {
      protocolVersion: '2025-03-26',
      clientInfo: { name: 'stdio-fast' },
    })) as { result?: { serverInfo?: { name: string } } };
    assert.equal(initRes.result?.serverInfo?.name, 'hi0-computer');

    // Measure post-boot discovery RPCs so cold-start tsx startup latency does not flake under CI load.
    const stdioStart = Date.now();
    const resourcesRes = (await rpc(2, 'resources/list')) as {
      result?: { resources?: Array<{ uri: string }> };
    };
    assert.ok(resourcesRes.result?.resources?.some((r) => r.uri === 'hi0://space/overview'));

    const templatesRes = (await rpc(3, 'resources/templates/list')) as {
      result?: { resourceTemplates?: unknown[] };
    };
    assert.deepEqual(templatesRes.result?.resourceTemplates, []);
    const stdioElapsedMs = Date.now() - stdioStart;
    assert.ok(stdioElapsedMs < 1500, `Stdio discovery must return immediately, took ${stdioElapsedMs}ms`);
    assert.equal(vmStatusCalls, 0, 'Stdio initialize/resources discovery must not call vm.status()');

    // 3. Stdio resources/read for hi0://space/overview still queries live vm.status()
    statusMode = 'live';
    const readRes = (await rpc(4, 'resources/read', {
      uri: 'hi0://space/overview',
    })) as { result?: { contents?: Array<{ text: string }> } };
    assert.equal(vmStatusCalls, 1, 'resources/read for hi0://space/overview must query live vm.status()');
    const overview = JSON.parse(readRes.result?.contents?.[0]?.text ?? '{}') as {
      vmRunning: boolean;
      waylandReady: boolean;
      resources?: { cpuCores?: number; diskFreeGb?: number };
    };
    assert.equal(overview.vmRunning, true);
    assert.equal(overview.waylandReady, true);
    assert.equal(overview.resources?.cpuCores, 4);
    assert.equal(overview.resources?.diskFreeGb, 50);
  } finally {
    for (const entry of pending.values()) clearTimeout(entry.timer);
    pending.clear();
    rl.close();
    await terminateChildProcess(child);
    await hub.close();
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('stdio server rejects malformed non-object JSON and invalid method types with -32600 without crashing', async () => {
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', resolve('src/stdio.ts')],
    {
      env: { ...process.env, HI0_HUB_URL: 'http://127.0.0.1:1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );

  let stderrText = '';
  child.stderr.on('data', (chunk) => {
    stderrText += chunk.toString('utf8');
  });

  const rl = createInterface({ input: child.stdout });
  const received: Array<Record<string, unknown>> = [];
  const lineWaiters: Array<() => void> = [];
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    received.push(JSON.parse(trimmed) as Record<string, unknown>);
    while (lineWaiters.length > 0) {
      lineWaiters.shift()!();
    }
  });

  const waitForCount = async (count: number, timeoutMs = 4000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (received.length < count) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Timed out waiting for ${count} responses (got ${received.length})`);
      }
      await new Promise<void>((resolveWait) => {
        const timer = setTimeout(resolveWait, Math.min(remaining, 100));
        lineWaiters.push(() => {
          clearTimeout(timer);
          resolveWait();
        });
      });
    }
  };

  try {
    child.stdin.write('null\n');
    child.stdin.write('123\n');
    child.stdin.write('[]\n');
    child.stdin.write(JSON.stringify({ id: 1, method: 123 }) + '\n');
    child.stdin.write('{}\n');
    // JSON-RPC response frame without method should be ignored cleanly
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 99, result: {} }) + '\n');
    // Subsequent valid request confirms the process remained alive
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }) + '\n');

    await waitForCount(6);
    assert.equal(child.exitCode, null, `Stdio server crashed (stderr: ${stderrText})`);

    const invalidResponses = received.slice(0, 5) as Array<{
      jsonrpc?: string;
      id?: unknown;
      error?: { code?: number; message?: string };
    }>;
    assert.deepEqual(
      invalidResponses.map((r) => ({ id: r.id, code: r.error?.code })),
      [
        { id: null, code: -32600 },
        { id: null, code: -32600 },
        { id: null, code: -32600 },
        { id: 1, code: -32600 },
        { id: null, code: -32600 },
      ],
    );

    const pingResponse = received[5] as { id?: number; result?: Record<string, unknown> };
    assert.equal(pingResponse.id, 2);
    assert.deepEqual(pingResponse.result, {});
  } finally {
    rl.close();
    await terminateChildProcess(child);
  }
});

test('stdio server cancels queued mutating tools/call on writeChain before it reaches Hi0 Hub', async () => {
  const { createServer } = await import('node:http');

  const receivedCodes: string[] = [];
  let releaseFirst!: () => void;
  let resolveFirstArrived!: () => void;
  const firstArrived = new Promise<void>((r) => {
    resolveFirstArrived = r;
  });

  const mockHub = createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/api/mcp/call') {
      res.writeHead(404).end();
      return;
    }
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}') as { tool?: string; input?: { content?: string } };
      const content = parsed.input?.content ?? '';
      receivedCodes.push(content);
      if (content === 'FIRST_HOLD') {
        releaseFirst = () => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, data: { result: 'first-done' } }));
        };
        resolveFirstArrived();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, data: { result: content } }));
    });
  });

  await new Promise<void>((resolveListen) => mockHub.listen(0, '127.0.0.1', resolveListen));
  const addr = mockHub.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const hubUrl = `http://127.0.0.1:${port}`;

  const child = spawn(process.execPath, ['--import', 'tsx', resolve('src/stdio.ts')], {
    env: { ...process.env, HI0_HUB_URL: hubUrl },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const rl = createInterface({ input: child.stdout });
  const parsedResponses: Array<Record<string, unknown>> = [];
  const pending = new Map<number, PendingRpcEntry>();
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed) as Record<string, unknown>;
    parsedResponses.push(msg);
    if (typeof msg.id === 'number') {
      const entry = pending.get(msg.id);
      if (entry) {
        clearTimeout(entry.timer);
        pending.delete(msg.id);
        entry.resolve(msg);
      }
    }
  });

  const rpc = (id: number, method: string, params?: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolveMsg, rejectMsg) => {
      const timer = setTimeout(() => {
        if (pending.delete(id)) rejectMsg(new Error(`Timeout waiting for ${method} (id=${id})`));
      }, 5000);
      pending.set(id, { resolve: resolveMsg, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  try {
    await rpc(1, 'initialize', { protocolVersion: '2025-03-26' });

    // Start first serialized mutating tools/call (workspace_files write goes onto writeChain,
    // unlike out-of-band human_takeover or concurrent hi0_execute) and wait until Hub receives it.
    const firstPromise = rpc(10, 'tools/call', {
      name: 'workspace_files',
      arguments: { action: 'write', path: 'out/first.txt', content: 'FIRST_HOLD' },
    });
    await firstArrived;

    // Queue a second serialized tools/call behind id=10 on writeChain and synchronize with ping
    // to prove id=11 stays queued (does not dispatch concurrently) while id=10 holds writeChain.
    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'workspace_files',
          arguments: { action: 'write', path: 'out/second.txt', content: 'QUEUED_CANCELLED' },
        },
      }) + '\n',
    );
    await rpc(14, 'ping');

    // Cancel queued id=11 while id=10 is still holding writeChain
    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 11, reason: 'Cancelled while queued' },
      }) + '\n',
    );

    // Queue a third serialized tools/call to verify writeChain continues cleanly
    const thirdPromise = rpc(12, 'tools/call', {
      name: 'workspace_files',
      arguments: { action: 'write', path: 'out/third.txt', content: 'THIRD_OK' },
    });

    // Synchronize via out-of-band ping so the child has deterministically read and processed
    // id=11, notifications/cancelled(11), and id=12 over stdin before releasing id=10.
    await rpc(13, 'ping');
    releaseFirst();

    const [firstRes, thirdRes] = await Promise.all([firstPromise, thirdPromise]);
    assert.equal((firstRes.result as { isError?: boolean })?.isError, false);
    assert.equal((thirdRes.result as { isError?: boolean })?.isError, false);

    assert.deepEqual(
      receivedCodes,
      ['FIRST_HOLD', 'THIRD_OK'],
      'Cancelled queued mutating call must never reach Hi0 Hub',
    );
    assert.equal(
      parsedResponses.some((r) => r.id === 11),
      false,
      'Cancelled queued mutating call must not emit a JSON-RPC response',
    );
  } finally {
    for (const entry of pending.values()) clearTimeout(entry.timer);
    pending.clear();
    rl.close();
    await terminateChildProcess(child);
    await new Promise<void>((resolveClose) => mockHub.close(() => resolveClose()));
  }
});

test('stdio server handles non-EPIPE stdout write errors and stdin errors cleanly without unhandled rejections', async () => {
  const { createServer } = await import('node:http');

  const runStreamErrorScenario = async (mode: 'stdout-write' | 'stdin-error') => {
    let resolveHubReceived!: () => void;
    const hubReceived = new Promise<void>((r) => {
      resolveHubReceived = r;
    });
    let resolveHubAborted!: () => void;
    const hubAborted = new Promise<void>((r) => {
      resolveHubAborted = r;
    });

    const mockHub = createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/api/mcp/call') {
        req.resume();
        req.once('end', () => resolveHubReceived());
        req.once('close', () => {
          if (!res.writableEnded) resolveHubAborted();
        });
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((resolveListen) => mockHub.listen(0, '127.0.0.1', resolveListen));
    const addr = mockHub.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const hubUrl = `http://127.0.0.1:${port}`;

    const stdioModuleUrl = pathToFileURL(resolve('src/stdio.ts')).href;
    const script = `
      import { startMcpStdioServer } from ${JSON.stringify(stdioModuleUrl)};
      let unhandled = 0;
      process.on('unhandledRejection', (err) => {
        unhandled += 1;
        process.stderr.write('UNHANDLED_REJECTION:' + String(err) + '\\n');
        process.exitCode = 99;
      });
      startMcpStdioServer(${JSON.stringify(hubUrl)});
      if (${JSON.stringify(mode)} === 'stdout-write') {
        const origWrite = process.stdout.write.bind(process.stdout);
        let writes = 0;
        process.stdout.write = ((...args) => {
          writes += 1;
          if (writes >= 2) {
            const e = new Error('simulated EIO write failure');
            e.code = 'EIO';
            throw e;
          }
          return origWrite(...args);
        });
      }
      if (${JSON.stringify(mode)} === 'stdin-error') {
        const origWrite = process.stdout.write.bind(process.stdout);
        let writes = 0;
        process.stdout.write = ((...args) => {
          writes += 1;
          if (writes === 2) {
            setImmediate(() => {
              const e = new Error('simulated stdin EIO failure');
              e.code = 'EIO';
              process.stdin.emit('error', e);
            });
          }
          return origWrite(...args);
        });
      }
    `;

    const child = spawn(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', script],
      {
        env: { ...process.env, HI0_HUB_URL: hubUrl },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );

    let stderrText = '';
    child.stderr.on('data', (chunk) => {
      stderrText += chunk.toString('utf8');
    });

    const rl = createInterface({ input: child.stdout });
    const firstLinePromise = new Promise<void>((resolveLine) => {
      rl.once('line', () => resolveLine());
    });

    try {
      // 1. Initialize so we know server is ready
      child.stdin.write(
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n',
      );
      await Promise.race([
        firstLinePromise,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`Timeout waiting for init (${mode})`)), 5000),
        ),
      ]);

      // 2. Start an in-flight Hub request
      child.stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/call',
          params: { name: 'hi0_execute', arguments: { code: 'hold()' } },
        }) + '\n',
      );
      await Promise.race([
        hubReceived,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`Timeout waiting for Hub call (${mode})`)), 5000),
        ),
      ]);

      const exitPromise = once(child, 'exit') as Promise<[number | null, NodeJS.Signals | null]>;
      // Trigger a second stdout.write via out-of-band ping (throws EIO in stdout-write mode,
      // or schedules process.stdin.emit('error', ...) in stdin-error mode).
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'ping' }) + '\n');

      const [exitCode, signalCode] = await Promise.race([
        exitPromise,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`Timeout waiting for child exit (${mode})`)), 5000),
        ),
      ]);
      await Promise.race([
        hubAborted,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`Timeout waiting for Hub abort (${mode})`)), 5000),
        ),
      ]);

      assert.equal(
        exitCode,
        0,
        `Expected clean exit code 0 for ${mode}, got ${exitCode} (stderr: ${stderrText})`,
      );
      assert.equal(signalCode, null);
      assert.equal(
        stderrText.includes('UNHANDLED_REJECTION'),
        false,
        `Unexpected unhandled rejection in ${mode}: ${stderrText}`,
      );
      assert.match(
        stderrText,
        /Unexpected (stdout write|stdin) error/i,
        `Expected stderr diagnostic in ${mode}, got: ${stderrText}`,
      );
    } finally {
      rl.close();
      await terminateChildProcess(child);
      await new Promise<void>((resolveClose) => mockHub.close(() => resolveClose()));
    }
  };

  await runStreamErrorScenario('stdout-write');
  await runStreamErrorScenario('stdin-error');
});

test('stdio list handlers propagate Hub HTTP 401, 403, and 500 errors with stderr logs while keeping offline fallback', async () => {
  const { createServer } = await import('node:http');
  let mockStatus = 401;

  const mockHub = createServer((req, res) => {
    if (req.url === '/api/mcp/resources' || req.url === '/api/mcp/prompts') {
      res.writeHead(mockStatus, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: `HTTP ${mockStatus}` }));
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolveListen) => mockHub.listen(0, '127.0.0.1', resolveListen));
  const addr = mockHub.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const hubUrl = `http://127.0.0.1:${port}`;

  const child = spawn(process.execPath, ['--import', 'tsx', resolve('src/stdio.ts')], {
    env: { ...process.env, HI0_HUB_URL: hubUrl },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stderrText = '';
  child.stderr.on('data', (chunk) => {
    stderrText += chunk.toString('utf8');
  });

  const rl = createInterface({ input: child.stdout });
  const pending = new Map<number, PendingRpcEntry>();
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed) as { id?: number };
    if (typeof msg.id === 'number') {
      const entry = pending.get(msg.id);
      if (entry) {
        clearTimeout(entry.timer);
        pending.delete(msg.id);
        entry.resolve(msg as Record<string, unknown>);
      }
    }
  });

  const rpc = (id: number, method: string, params?: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolveMsg, rejectMsg) => {
      const timer = setTimeout(() => {
        if (pending.delete(id)) rejectMsg(new Error(`Timeout waiting for ${method}`));
      }, 5000);
      pending.set(id, { resolve: resolveMsg, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  try {
    await rpc(1, 'initialize', { protocolVersion: '2025-03-26' });

    let nextId = 10;
    for (const status of [401, 403, 500] as const) {
      mockStatus = status;
      const expectedCode = status === 500 ? -32603 : -32001;
      for (const method of ['resources/list', 'resources/templates/list'] as const) {
        const res = (await rpc(nextId++, method)) as {
          result?: unknown;
          error?: { code: number; message: string };
        };
        assert.equal(res.result, undefined, `${method} must not return fallback on HTTP ${status}`);
        assert.equal(
          res.error?.code,
          expectedCode,
          `${method} on HTTP ${status} should return JSON-RPC error ${expectedCode}`,
        );
        assert.match(res.error?.message ?? '', new RegExp(`HTTP ${status}`));
      }
    }

    // Give stderr pipe a tick to flush
    await new Promise((r) => setTimeout(r, 50));
    for (const status of [401, 403, 500]) {
      assert.match(
        stderrText,
        new RegExp(`Hub returned HTTP ${status}`),
        `Expected stderr to log HTTP ${status}, got: ${stderrText}`,
      );
    }

    // Now stop Hub to confirm ECONNREFUSED still returns offline fallbacks
    await new Promise<void>((resolveClose) => mockHub.close(() => resolveClose()));

    const offlineResources = (await rpc(100, 'resources/list')) as {
      result?: { resources?: Array<{ uri: string }> };
      error?: unknown;
    };
    assert.equal(offlineResources.error, undefined);
    assert.ok(offlineResources.result?.resources?.some((r) => r.uri === 'ui://hi0/live-desktop.html'));

    const offlineTemplates = (await rpc(101, 'resources/templates/list')) as {
      result?: { resourceTemplates?: unknown[] };
      error?: unknown;
    };
    assert.equal(offlineTemplates.error, undefined);
    assert.deepEqual(offlineTemplates.result?.resourceTemplates, []);

    const offlinePrompts = (await rpc(102, 'prompts/list')) as {
      result?: { prompts?: Array<{ name: string }> };
      error?: unknown;
    };
    assert.equal(offlinePrompts.error, undefined);
    assert.ok(offlinePrompts.result?.prompts?.some((p) => p.name === 'hi0-computer-workflow'));
  } finally {
    for (const entry of pending.values()) clearTimeout(entry.timer);
    pending.clear();
    rl.close();
    await terminateChildProcess(child);
    if (mockHub.listening) {
      await new Promise<void>((resolveClose) => mockHub.close(() => resolveClose()));
    }
  }
});

test('stdio serves prompts/list and prompts/get locally with zero HTTP requests to Hub', async () => {
  const { createServer } = await import('node:http');
  const httpRequests: string[] = [];
  const spyHub = createServer((req, res) => {
    httpRequests.push(`${req.method ?? 'GET'} ${req.url ?? '/'}`);
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'Should never be called for prompts' }));
  });

  await new Promise<void>((resolveListen) => spyHub.listen(0, '127.0.0.1', resolveListen));
  const addr = spyHub.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const spyHubUrl = `http://127.0.0.1:${port}`;

  const child = spawn(
    process.execPath,
    ['--import', 'tsx', resolve('src/stdio.ts')],
    {
      env: { ...process.env, HI0_HUB_URL: spyHubUrl },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );

  const rl = createInterface({ input: child.stdout });
  const pending = new Map<number, PendingRpcEntry>();
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed) as { id?: number };
    if (typeof msg.id === 'number') {
      const entry = pending.get(msg.id);
      if (entry) {
        clearTimeout(entry.timer);
        pending.delete(msg.id);
        entry.resolve(msg as Record<string, unknown>);
      }
    }
  });

  const rpc = (id: number, method: string, params?: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolveMsg, rejectMsg) => {
      const timer = setTimeout(() => {
        if (pending.delete(id)) rejectMsg(new Error(`Timeout waiting for ${method}`));
      }, 4000);
      pending.set(id, { resolve: resolveMsg, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  try {
    await rpc(1, 'initialize', {
      protocolVersion: '2025-03-26',
      clientInfo: { name: 'stdio-local-prompts-test' },
    });

    const listRes = (await rpc(2, 'prompts/list')) as {
      result?: { prompts?: Array<{ name: string }> };
    };
    assert.ok(listRes.result?.prompts?.some((p) => p.name === 'hi0-computer-workflow'));

    const getRes = (await rpc(3, 'prompts/get', {
      name: 'hi0-computer-workflow',
      arguments: { task: 'Inspect local workspace' },
    })) as {
      result?: { description?: string; messages?: Array<{ content: { text: string } }> };
    };
    assert.ok((getRes.result?.messages?.length ?? 0) > 0);
    assert.match(getRes.result?.messages?.[0]?.content?.text ?? '', /hi0_execute/);

    const unknownRes = (await rpc(4, 'prompts/get', {
      name: 'does-not-exist',
    })) as {
      error?: { code: number; message: string };
    };
    assert.equal(unknownRes.error?.code, -32602);
    assert.match(unknownRes.error?.message ?? '', /Prompt not found/i);

    assert.deepEqual(
      httpRequests,
      [],
      'prompts/list and prompts/get over stdio must complete with zero HTTP requests to Hub',
    );
  } finally {
    for (const entry of pending.values()) clearTimeout(entry.timer);
    pending.clear();
    rl.close();
    await terminateChildProcess(child);
    await new Promise<void>((resolveClose) => spyHub.close(() => resolveClose()));
  }
});
