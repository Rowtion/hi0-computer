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

test('Hub streams redacted shell_exec over /ws/activity, cancels on human lock, and retires orphan /api/shell/runs routes', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hi0-shell-stream-'));
  const hub = await createHubServer({
    host: '127.0.0.1',
    port: 0,
    workspaceDir: workDir,
    usersStorePath: join(workDir, 'users.json'),
    hostHomeDir: join(workDir, 'home'),
    autoYieldOnAgentTask: false,
    vm: {
      async status() {
        return { running: true, state: 'running', apps: [] };
      },
      async execShell(
        command: string,
        opts?: {
          onChunk?: (stream: 'stdout' | 'stderr', chunk: string) => void;
          signal?: AbortSignal;
        },
      ) {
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

    // Retired orphan /api/shell/runs endpoints return 404
    const retiredList = await fetch(`${hub.url}/api/shell/runs`, { headers: authHeaders });
    assert.equal(retiredList.status, 404);
    const retiredCancel = await fetch(`${hub.url}/api/shell/runs/run-1/cancel`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(retiredCancel.status, 404);

    // 1. Short foreground shell_exec streams redacted shell.start / shell.chunk / shell.done
    const quickRes = await hub.runMcpTool(
      'shell_exec',
      { command: 'echo hello' },
      { client: 'claude-code', userId: 'claude-code', token: userJson.token },
    );
    assert.equal(quickRes.ok, true);
    await new Promise((r) => setTimeout(r, 80));

    assert.ok(
      wsEvents.some(
        (ev) =>
          ev.type === 'shell.start' && (ev.run as { command?: string })?.command === 'echo hello',
      ),
      'Expected shell.start event',
    );
    const chunkEvs = wsEvents.filter((ev) => ev.type === 'shell.chunk');
    assert.ok(chunkEvs.length > 0, 'Expected shell.chunk events');
    const combinedChunks = chunkEvs.map((e) => String(e.chunk ?? '')).join('');
    assert.doesNotMatch(combinedChunks, /ghp_1234567890/);
    assert.match(combinedChunks, /\[redacted\]/);

    // 2. Long foreground shell_exec is aborted cleanly when human engages hard takeover lock
    const fgPromise = hub.runMcpTool(
      'shell_exec',
      { command: 'sleep 10' },
      { client: 'claude-code', userId: 'claude-code', token: userJson.token },
    );

    let fgRunId = '';
    for (let i = 0; i < 40; i += 1) {
      const startEv = wsEvents.find(
        (ev) =>
          ev.type === 'shell.start' && (ev.run as { command?: string })?.command === 'sleep 10',
      );
      if (startEv) {
        fgRunId = (startEv.run as { runId: string }).runId;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(fgRunId, 'Expected shell.start event for long foreground shell_exec');

    const lockRes = await fetch(`${hub.url}/api/control/takeover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ clientId: 'console', locked: true }),
    });
    assert.equal(lockRes.status, 200);

    await fgPromise;
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(
      wsEvents.some(
        (ev) =>
          ev.type === 'shell.done' &&
          (ev.run as { runId?: string; status?: string })?.runId === fgRunId &&
          (ev.run as { status?: string })?.status === 'cancelled',
      ),
      'Expected shell.done cancelled event on human takeover lock',
    );
  } finally {
    ws?.close();
    await hub.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});
