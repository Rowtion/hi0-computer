import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import { createHubServer } from '../src/server.js';
import { ShellRunRegistry, type ShellStreamEvent } from '../src/shell-stream.js';

test('ShellRunRegistry streams redacted chunks and cancels running jobs cleanly', async () => {
  const events: ShellStreamEvent[] = [];
  const registry = new ShellRunRegistry({
    flushIntervalMs: 5,
    onEvent: (ev) => events.push(ev),
  });

  const ctrl = new AbortController();
  const started = registry.startRun(
    {
      runId: 'run-1',
      actionId: 'act-1',
      client: 'test-agent',
      command: 'OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz123456 node app.js',
      cwd: '/workspace',
      background: false,
    },
    ctrl,
  );
  assert.doesNotMatch(started.command, /sk-proj-abcdef/);
  assert.match(started.command, /OPENAI_API_KEY=\[redacted\]/);

  registry.appendChunk('run-1', 'stdout', 'ready with ghp_1234567890abcdefghij1234567890abcd\n');
  const cancelRes = registry.cancelRun('act-1');
  assert.equal(cancelRes.found, true);
  assert.equal(cancelRes.cancelled, true);
  assert.equal(ctrl.signal.aborted, true);
  assert.equal(cancelRes.run?.status, 'cancelled');
  assert.equal(cancelRes.run?.exitCode, 130);
  assert.ok(events.some((e) => e.type === 'shell.start'));
  assert.ok(events.some((e) => e.type === 'shell.chunk' && !e.chunk.includes('ghp_1234567890')));
  assert.ok(events.some((e) => e.type === 'shell.done' && e.run.status === 'cancelled'));

  registry.dispose();
});

test('Hub streams foreground and background shell_exec over /ws/activity and supports /api/shell/runs/:id/cancel', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hi0-shell-stream-'));
  const hub = await createHubServer({
    host: '127.0.0.1',
    port: 0,
    workspaceDir: workDir,
    usersDir: join(workDir, 'users'),
    hostHomeDir: join(workDir, 'home'),
    autoYieldOnAgentTask: false,
    vm: {
      async status() {
        return { running: true, state: 'running', apps: [] };
      },
      async execShell(command, opts) {
        opts?.onChunk?.('stdout', `running: ${command}\n`);
        opts?.onChunk?.('stdout', 'secret: ghp_1234567890abcdefghij1234567890abcd\n');
        if (command.includes('sleep')) {
          return await new Promise((resolve) => {
            const timer = setTimeout(() => {
              resolve({ exitCode: 0, stdout: 'slept\n', stderr: '', timedOut: false });
            }, 5000);
            opts?.signal?.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                resolve({ exitCode: 130, stdout: '', stderr: 'cancelled\n', timedOut: false });
              },
              { once: true },
            );
          });
        }
        return { exitCode: 0, stdout: 'ok\n', stderr: '', timedOut: false };
      },
    } as never,
  });

  const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
  const wsEvents: Array<Record<string, unknown>> = [];
  let ws: WebSocket | null = null;
  try {
    ws = new WebSocket(
      `${hub.url.replace('http', 'ws')}/ws/activity?sessionToken=${encodeURIComponent(hub.sessionToken)}`,
    );
    await new Promise<void>((resolve, reject) => {
      ws!.once('open', () => resolve());
      ws!.once('error', reject);
    });
    ws.on('message', (data) => {
      wsEvents.push(JSON.parse(String(data)) as Record<string, unknown>);
    });

    const userRes = await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ id: 'claude-code', displayName: 'Claude Code' }),
    });
    const userJson = (await userRes.json()) as { token?: string };
    assert.ok(userJson.token);
    const mcpAuth = { Authorization: `Bearer ${userJson.token}` };

    const installRes = await fetch(`${hub.url}/api/mcp/clients/claude-code/install`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(installRes.status, 200);

    const mcpUrl = `${hub.url}/mcp?user=claude-code`;
    // Initialize MCP session first (matching standard Streamable HTTP MCP handshake)
    const initResp = await fetch(mcpUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...mcpAuth,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 0,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'shell-test-client', version: '1.0.0' },
        },
      }),
    });
    assert.equal(initResp.status, 200);
    const mcpSessionId = initResp.headers.get('mcp-session-id') ?? '';
    const mcpHeaders: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...mcpAuth,
      ...(mcpSessionId ? { 'Mcp-Session-Id': mcpSessionId } : {}),
    };

    // 1. Start a long foreground shell_exec and cancel it mid-flight via HTTP API
    const fgPromise = fetch(mcpUrl, {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'shell_exec',
          arguments: { command: 'sleep 10' },
        },
      }),
    });

    // Wait for shell.start event
    let fgRunId = '';
    for (let i = 0; i < 40; i += 1) {
      const startEv = wsEvents.find(
        (ev) => ev.type === 'shell.start' && (ev.run as { command?: string })?.command === 'sleep 10',
      );
      if (startEv) {
        fgRunId = (startEv.run as { runId: string }).runId;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(fgRunId, 'Expected shell.start event for foreground shell_exec');

    const cancelResp = await fetch(`${hub.url}/api/shell/runs/${encodeURIComponent(fgRunId)}/cancel`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(cancelResp.status, 200);
    const cancelJson = (await cancelResp.json()) as { ok: boolean; cancelled: boolean; run: { status: string } };
    assert.equal(cancelJson.ok, true);
    assert.equal(cancelJson.cancelled, true);
    assert.equal(cancelJson.run.status, 'cancelled');

    const fgRes = await fgPromise;
    assert.equal(fgRes.status, 200);

    // 2. Start a background shell_exec, verify live chunks and cancel via /api/shell/runs/:id/cancel
    const bgRes = await fetch(mcpUrl, {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'shell_exec',
          arguments: { command: 'sleep 20', background: true },
        },
      }),
    });
    assert.equal(bgRes.status, 200);

    let bgRunId = '';
    for (let i = 0; i < 40; i += 1) {
      const startEv = wsEvents.find(
        (ev) => ev.type === 'shell.start' && (ev.run as { background?: boolean })?.background === true,
      );
      if (startEv) {
        bgRunId = (startEv.run as { runId: string }).runId;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(bgRunId, 'Expected shell.start event for background shell_exec');

    const listResp = await fetch(`${hub.url}/api/shell/runs`, { headers: authHeaders });
    assert.equal(listResp.status, 200);
    const listJson = (await listResp.json()) as { ok: boolean; runs: Array<{ runId: string; output: string }> };
    assert.equal(listJson.ok, true);
    const bgItem = listJson.runs.find((r) => r.runId === bgRunId);
    assert.ok(bgItem);
    assert.doesNotMatch(bgItem.output, /ghp_1234567890/);
    assert.match(bgItem.output, /\[redacted\]/);

    const cancelBgResp = await fetch(`${hub.url}/api/shell/runs/${encodeURIComponent(bgRunId)}/cancel`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(cancelBgResp.status, 200);
    const cancelBgJson = (await cancelBgResp.json()) as { cancelled: boolean; run: { status: string } };
    assert.equal(cancelBgJson.cancelled, true);
    assert.equal(cancelBgJson.run.status, 'cancelled');
  } finally {
    ws?.close();
    await hub.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});
