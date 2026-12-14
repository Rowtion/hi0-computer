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

test('MCP stdio server speaks initialize, tools/list (4 Code Mode tools), and tools/call against hub', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-mcp-ws-'));
  mkdirSync(join(wsDir, 'out'), { recursive: true });
  writeFileSync(join(wsDir, 'out', 'probe.txt'), 'stdio-verified', 'utf8');

  const hub = await createHubServer({
    port: 0,
    workspaceDir: wsDir,
    initialControlState: 'HUMAN_TAKEOVER',
    initialControllerClientId: 'console',
  });

  const child = spawn(
    process.execPath,
    ['--import', 'tsx', resolve('src/stdio.ts')],
    {
      env: { ...process.env, HI0_HUB_URL: hub.url },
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
    // Register the stdio agent user in Hi0 OS (matching human-confirmed setup)
    const regRes = await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'mcp-stdio', displayName: 'MCP Stdio' }),
    });
    assert.equal(regRes.ok, true);

    const init = (await rpc(1, 'initialize', { protocolVersion: '2024-11-05' })) as {
      result?: { serverInfo?: { name: string }; instructions?: string };
    };
    assert.equal(init.result?.serverInfo?.name, 'hi0-computer');
    assert.match(init.result?.instructions ?? '', /Code Mode/i);
    assert.match(init.result?.instructions ?? '', /pure Wayland/i);
    assert.match(init.result?.instructions ?? '', /XWayland/i);
    assert.match(init.result?.instructions ?? '', /First-connection tip/i);

    const listed = (await rpc(2, 'tools/list')) as {
      result?: { tools?: Array<{ name: string; description?: string }> };
    };
    assert.equal(listed.result?.tools?.length, 4);
    assert.deepEqual(
      listed.result?.tools?.map((t) => t.name),
      ['hi0_search', 'hi0_execute', 'hi0_screenshot', 'human_takeover'],
    );
    const execTool = listed.result?.tools?.find((t) => t.name === 'hi0_execute');
    assert.match(execTool?.description ?? '', /hi0\.deliver|Code Mode/i);

    const blockedCall = (await rpc(3, 'tools/call', {
      name: 'workspace_files',
      arguments: { action: 'read', path: 'out/probe.txt' },
    })) as { result?: { isError: boolean; content: Array<{ text: string }> } };
    assert.equal(blockedCall.result?.isError, true);
    assert.match(blockedCall.result?.content[0]?.text ?? '', /HUMAN_IN_CONTROL/);

    hub.arbiter.handback('console');

    const okCall = (await rpc(4, 'tools/call', {
      name: 'workspace_files',
      arguments: { action: 'read', path: 'out/probe.txt' },
    })) as { result?: { isError: boolean; content: Array<{ text: string }> } };
    assert.equal(okCall.result?.isError, false);
    assert.match(okCall.result?.content[0]?.text ?? '', /stdio-verified/);

    const resourcesRes = (await rpc(5, 'resources/list')) as {
      result?: { resources?: Array<{ uri: string }> };
    };
    assert.ok(resourcesRes.result?.resources?.some((r) => r.uri === 'hi0://space/overview'));

    const guideRes = (await rpc(6, 'resources/read', {
      uri: 'hi0://apps/gimp/guide',
    })) as { result?: { contents?: Array<{ text: string }> } };
    assert.match(guideRes.result?.contents?.[0]?.text ?? '', /GIMP/);

    const promptsRes = (await rpc(7, 'prompts/list')) as {
      result?: { prompts?: Array<{ name: string }> };
    };
    assert.ok(promptsRes.result?.prompts?.some((p) => p.name === 'hi0-computer-workflow'));

    const promptGetRes = (await rpc(8, 'prompts/get', {
      name: 'hi0-computer-workflow',
    })) as { result?: { messages?: Array<{ content: { text: string } }> } };
    assert.match(promptGetRes.result?.messages?.[0]?.content?.text ?? '', /4-tier|Tiered GUI/i);
  } finally {
    for (const entry of pending.values()) clearTimeout(entry.timer);
    pending.clear();
    rl.close();
    await terminateChildProcess(child);
    await hub.close();
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('MCP stdio server queries client roots/list, syncs to Hub /host, and follows roots/list_changed live', async () => {
  const baseTmp = mkdtempSync(join(tmpdir(), 'hi0-mcp-roots-'));
  const wsDir = join(baseTmp, 'space');
  const repoA = join(baseTmp, 'project-alpha');
  const repoB = join(baseTmp, 'project-beta');
  mkdirSync(wsDir, { recursive: true });
  mkdirSync(repoA, { recursive: true });
  mkdirSync(repoB, { recursive: true });
  writeFileSync(join(repoA, 'a.txt'), 'from-alpha', 'utf8');
  writeFileSync(join(repoB, 'b.txt'), 'from-beta', 'utf8');

  const hub = await createHubServer({
    port: 0,
    workspaceDir: wsDir,
    initialControlState: 'AGENT_CONTROL',
  });

  const child = spawn(
    process.execPath,
    ['--import', 'tsx', resolve('src/stdio.ts')],
    {
      env: { ...process.env, HI0_HUB_URL: hub.url },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );

  let currentRoots = [{ uri: pathToFileURL(repoA).href, name: 'project-alpha' }];
  let rootsListRequests = 0;

  const rl = createInterface({ input: child.stdout });
  const pending = new Map<number, PendingRpcEntry>();
  rl.on('line', (line) => {
    const msg = JSON.parse(line) as { id?: number | string; method?: string };
    // Answer server-initiated roots/list request like Cursor / Claude Code / VS Code
    if (msg.method === 'roots/list' && msg.id !== undefined) {
      rootsListRequests += 1;
      child.stdin.write(
        JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { roots: currentRoots } }) + '\n',
      );
      return;
    }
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

  const waitUntil = async (fn: () => Promise<boolean>, timeoutMs = 3000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await fn()) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('Condition timed out');
  };

  try {
    await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'cursor-test', displayName: 'Cursor Test' }),
    });
    // Approve project-alpha and project-beta as human-linked host folders (A2 security boundary)
    for (const [hostPath, name] of [
      [repoA, 'project-alpha'],
      [repoB, 'project-beta'],
    ] as const) {
      const linkRes = await fetch(`${hub.url}/api/space/linked-folders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hostPath, name }),
      });
      assert.equal(linkRes.status, 200);
    }

    await rpc(1, 'initialize', {
      protocolVersion: '2024-11-05',
      clientInfo: { name: 'cursor-test' },
      capabilities: { roots: { listChanged: true } },
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

    await waitUntil(async () => {
      const st = (await (await fetch(`${hub.url}/api/hostfs/status`)).json()) as {
        activeRoots?: Array<{ mountName: string }>;
      };
      return Boolean(st.activeRoots?.some((r) => r.mountName === 'project-alpha'));
    });
    assert.equal(rootsListRequests, 1);

    // Read file from project-alpha via /host/project-alpha/a.txt with zero manual folder linking!
    const readA = (await rpc(2, 'tools/call', {
      name: 'workspace_files',
      arguments: { action: 'read', path: '/host/project-alpha/a.txt' },
    })) as { result?: { isError: boolean; content: Array<{ text: string }> } };
    assert.equal(readA.result?.isError, false);
    assert.match(readA.result?.content[0]?.text ?? '', /from-alpha/);

    // Switch workspace in IDE -> notifications/roots/list_changed -> project-beta replaces project-alpha!
    currentRoots = [{ uri: pathToFileURL(repoB).href, name: 'project-beta' }];
    child.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' }) + '\n',
    );
    await waitUntil(async () => {
      const st = (await (await fetch(`${hub.url}/api/hostfs/status`)).json()) as {
        activeRoots?: Array<{ mountName: string }>;
      };
      return (
        Boolean(st.activeRoots?.some((r) => r.mountName === 'project-beta')) &&
        !st.activeRoots?.some((r) => r.mountName === 'project-alpha')
      );
    });
    assert.equal(rootsListRequests, 2);

    // Old project-alpha is now blocked; project-beta is immediately readable!
    const readOldA = (await rpc(3, 'tools/call', {
      name: 'workspace_files',
      arguments: { action: 'read', path: '/host/project-alpha/a.txt' },
    })) as { result?: { isError: boolean } };
    assert.equal(readOldA.result?.isError, true);

    const readB = (await rpc(4, 'tools/call', {
      name: 'workspace_files',
      arguments: { action: 'read', path: '/host/project-beta/b.txt' },
    })) as { result?: { isError: boolean; content: Array<{ text: string }> } };
    assert.equal(readB.result?.isError, false);
    assert.match(readB.result?.content[0]?.text ?? '', /from-beta/);
  } finally {
    for (const entry of pending.values()) clearTimeout(entry.timer);
    pending.clear();
    rl.close();
    await terminateChildProcess(child);
    await hub.close();
    rmSync(baseTmp, { recursive: true, force: true });
  }
});

test('MCP stdio server negotiates SEP-1865 MCP Apps, reads ui://hi0/live-desktop.html, and isolates viewer grant in _meta', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-mcp-stdio-app-'));
  mkdirSync(join(wsDir, 'out'), { recursive: true });
  writeFileSync(
    join(wsDir, 'out', 'card.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#0ea5e9"/></svg>',
    'utf8',
  );
  const hub = await createHubServer({
    port: 0,
    workspaceDir: wsDir,
    initialControlState: 'AGENT_CONTROL',
    enableStudioApps: true,
  });

  const child = spawn(
    process.execPath,
    ['--import', 'tsx', resolve('src/stdio.ts')],
    {
      env: { ...process.env, HI0_HUB_URL: hub.url, HI0_ENABLE_STUDIO_APPS: '1' },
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
    await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'antigravity-stdio', displayName: 'Antigravity Stdio' }),
    });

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
    assert.ok(names.includes('hi0_screenshot'));
    assert.ok(names.includes('hi0_present'));
    assert.ok(names.includes('hi0_present_rpc'));
    assert.ok(names.includes('hi0_app_frame'));
    assert.ok(names.includes('hi0_app_control'));
    assert.ok(names.includes('hi0_app_input'));

    const uiRes = (await rpc(3, 'resources/read', {
      uri: 'ui://hi0/live-desktop.html',
    })) as {
      result?: { contents?: Array<{ mimeType: string; text: string }> };
    };
    assert.equal(uiRes.result?.contents?.[0]?.mimeType, 'text/html;profile=mcp-app');
    assert.ok(uiRes.result?.contents?.[0]?.text.startsWith('<!doctype html>'));

    const presentUiRes = (await rpc(30, 'resources/read', {
      uri: 'ui://hi0/present-card.html',
    })) as {
      result?: { contents?: Array<{ mimeType: string; text: string }> };
    };
    assert.equal(presentUiRes.result?.contents?.[0]?.mimeType, 'text/html;profile=mcp-app');
    assert.ok(presentUiRes.result?.contents?.[0]?.text.startsWith('<!doctype html>'));

    const presentCallRes = (await rpc(31, 'tools/call', {
      name: 'hi0_present',
      arguments: {
        title: 'Stdio Deliverable Card',
        imagePath: '/workspace/out/card.svg',
        metrics: [{ label: 'Status', value: 'Ready' }],
      },
    })) as {
      result?: {
        isError: boolean;
        content: Array<{ type: string; text?: string }>;
        structuredContent?: { previewDataUrl?: string; kind?: string };
      };
    };
    assert.equal(presentCallRes.result?.isError, false);
    assert.equal(presentCallRes.result?.structuredContent?.kind, 'card');
    assert.ok(
      presentCallRes.result?.structuredContent?.previewDataUrl?.startsWith(
        'data:image/svg+xml;base64,',
      ),
    );
    assert.equal(
      JSON.stringify(presentCallRes.result?.content).includes('data:image/svg+xml;base64,'),
      false,
    );

    const unmintedFrameRes = (await rpc(39, 'tools/call', {
      name: 'hi0_app_frame',
      arguments: { sinceSeq: -1 },
    })) as {
      result?: {
        isError: boolean;
        content: Array<{ text?: string }>;
      };
    };
    assert.equal(unmintedFrameRes.result?.isError, true);
    assert.match(unmintedFrameRes.result?.content?.[0]?.text ?? '', /INVALID_VIEWER_TOKEN/);

    const execLaunchRes = (await rpc(4, 'tools/call', {
      name: 'hi0_execute',
      arguments: {},
    })) as {
      result?: {
        isError: boolean;
        content: Array<{ type: string; text?: string }>;
        structuredContent?: { mode?: string };
        _meta?: { 'hi0/viewer'?: { token: string; wsUrl: string } };
      };
    };
    assert.equal(execLaunchRes.result?.isError, false);
    assert.equal(execLaunchRes.result?.structuredContent?.mode, 'live_viewer');
    const token = execLaunchRes.result?._meta?.['hi0/viewer']?.token;
    assert.ok(token && token.length >= 32);
    assert.equal(
      JSON.stringify(execLaunchRes.result?.content).includes(token),
      false,
      'Stdio bridge must strip _meta before serializing content text',
    );

    const frameRes = (await rpc(5, 'tools/call', {
      name: 'hi0_app_frame',
      arguments: { sinceSeq: -1, viewerToken: token },
    })) as {
      result?: {
        isError: boolean;
        structuredContent?: { state?: { controlState?: string } };
      };
    };
    assert.equal(frameRes.result?.isError, false);
    assert.equal(frameRes.result?.structuredContent?.state?.controlState, 'AGENT_CONTROL');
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

  const child = spawn(
    process.execPath,
    ['--import', 'tsx', resolve('src/stdio.ts')],
    {
      env: {
        ...process.env,
        HI0_HUB_URL: hub.url,
        HI0_USER: 'codex',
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
    await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'codex', displayName: 'Codex' }),
    });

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

test('P0-7: stdio dispatches ping, tools/list, resources/read, hi0_app_control handback & hi0_app_frame out-of-band without deadlocking behind active human_takeover', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-stdio-oob-'));
  const hub = await createHubServer({
    port: 0,
    workspaceDir: wsDir,
    initialControlState: 'AGENT_CONTROL',
  });

  const child = spawn(
    process.execPath,
    ['--import', 'tsx', resolve('src/stdio.ts')],
    {
      env: { ...process.env, HI0_HUB_URL: hub.url, HI0_USER: 'antigravity-oob' },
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
    await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'antigravity-oob', displayName: 'Antigravity OOB' }),
    });

    await rpc(1, 'initialize', {
      protocolVersion: '2025-03-26',
      clientInfo: { name: 'antigravity' },
      capabilities: {
        extensions: {
          'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] },
        },
      },
    });

    // Mint a viewer grant via empty-code hi0_execute({})
    const viewerRes = (await rpc(2, 'tools/call', {
      name: 'hi0_execute',
      arguments: {},
    })) as { result?: { _meta?: { 'hi0/viewer'?: { token: string } } } };
    const viewerToken = viewerRes.result?._meta?.['hi0/viewer']?.token ?? '';
    assert.ok(viewerToken.length >= 32);

    // Start a blocking human_takeover wait (30s timeout) — DO NOT await yet!
    const takeoverPromise = rpc(
      3,
      'tools/call',
      {
        name: 'human_takeover',
        arguments: { reason: 'Sign in test', waitForHandback: true, timeoutSec: 30 },
      },
      10_000,
    );

    // Wait until Hub enters AWAITING_HUMAN
    const deadline = Date.now() + 3000;
    while (hub.arbiter.getSnapshot().state !== 'AWAITING_HUMAN' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(hub.arbiter.getSnapshot().state, 'AWAITING_HUMAN');

    // While human_takeover is blocking, ping, tools/list, resources/read, and hi0_app_frame MUST respond immediately!
    const pingRes = (await rpc(4, 'ping', {}, 2000)) as { result?: Record<string, unknown> };
    assert.deepEqual(pingRes.result, {});

    const listRes = (await rpc(5, 'tools/list', {}, 2000)) as { result?: { tools?: unknown[] } };
    assert.ok((listRes.result?.tools?.length ?? 0) > 0);

    const frameRes = (await rpc(
      6,
      'tools/call',
      { name: 'hi0_app_frame', arguments: { sinceSeq: -1, viewerToken } },
      2000,
    )) as { result?: { isError: boolean } };
    assert.equal(frameRes.result?.isError, false);

    // And hi0_app_control({ action: 'handback' }) MUST NOT deadlock behind human_takeover — it resolves it!
    const handbackRes = (await rpc(
      7,
      'tools/call',
      { name: 'hi0_app_control', arguments: { action: 'handback', viewerToken } },
      2000,
    )) as { result?: { isError: boolean } };
    assert.equal(handbackRes.result?.isError, false);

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

test('MCP stdio server hides Studio Apps by default while preserving Live Desktop MCP App', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-mcp-stdio-gate-'));
  const hub = await createHubServer({
    port: 0,
    workspaceDir: wsDir,
    initialControlState: 'AGENT_CONTROL',
  });

  const childEnv: NodeJS.ProcessEnv = { ...process.env, HI0_HUB_URL: hub.url };
  delete childEnv.HI0_ENABLE_STUDIO_APPS;
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', resolve('src/stdio.ts')],
    {
      env: childEnv,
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
    await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'stdio-default', displayName: 'Stdio Default' }),
    });

    const initRes = (await rpc(1, 'initialize', {
      protocolVersion: '2025-03-26',
      clientInfo: { name: 'stdio-default' },
      capabilities: {
        extensions: {
          'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] },
        },
      },
    })) as { result?: { instructions?: string } };
    assert.equal(initRes.result?.instructions?.includes('hi0_present'), false);

    const listRes = (await rpc(2, 'tools/list')) as {
      result?: { tools?: Array<{ name: string }> };
    };
    const names = listRes.result?.tools?.map((t) => t.name) ?? [];
    assert.ok(names.includes('hi0_execute'));
    assert.ok(names.includes('hi0_app_frame'));
    assert.equal(names.includes('hi0_present'), false);
    assert.equal(names.includes('hi0_present_rpc'), false);

    const liveRes = (await rpc(3, 'resources/read', { uri: 'ui://hi0/live-desktop.html' })) as {
      result?: { contents?: Array<{ text: string }> };
    };
    assert.ok(liveRes.result?.contents?.[0]?.text.startsWith('<!doctype html>'));

    const presentUiRes = (await rpc(4, 'resources/read', {
      uri: 'ui://hi0/present-card.html',
    })) as { error?: { code: number } };
    assert.equal(presentUiRes.error?.code, -32002);

    const blockedPresent = (await rpc(5, 'tools/call', {
      name: 'hi0_present',
      arguments: { title: 'Blocked Studio' },
    })) as { result?: { isError: boolean; content?: Array<{ text?: string }> } };
    assert.equal(blockedPresent.result?.isError, true);
    assert.match(blockedPresent.result?.content?.[0]?.text ?? '', /Studio Apps are disabled/);
  } finally {
    for (const entry of pending.values()) clearTimeout(entry.timer);
    pending.clear();
    rl.close();
    await terminateChildProcess(child);
    await hub.close();
    rmSync(wsDir, { recursive: true, force: true });
  }
});
