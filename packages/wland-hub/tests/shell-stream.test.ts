import assert from 'node:assert/strict';
import { mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import type { ErrorCode, ToolResponse } from '@hi0/protocol';
import { WebSocket } from 'ws';
import { appendRing } from '../src/platform.js';
import { BoundedAsyncLogWriter, createGuestShellJobManager } from '../src/runtime/guest-shell-jobs.js';
import { createHubServer } from '../src/server.js';
import { ShellRunRegistry, type ShellStreamEvent } from '../src/shell-stream.js';
import type { ShellExecResult } from '../src/vm-driver.js';

function makeTestOk<T>(data: T): ToolResponse<T> {
  return {
    ok: true,
    epoch: 1,
    controlState: 'AGENT_CONTROL',
    disposition: { delivery: 'confirmed', retry: 'safe' },
    data,
  };
}

function makeTestFail(code: ErrorCode, message: string): ToolResponse<never> {
  return {
    ok: false,
    epoch: 1,
    controlState: 'AGENT_CONTROL',
    disposition: { delivery: 'not_delivered', retry: 'safe' },
    error: { code, message },
  };
}

const noopExecShell = async (): Promise<ShellExecResult> => ({
  exitCode: 0,
  stdout: '',
  stderr: '',
  cwd: '/workspace',
  user: 'guiuser',
});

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
        opts?: { onChunk?: (stream: 'stdout' | 'stderr', chunk: string) => void; signal?: AbortSignal },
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
        (ev) => ev.type === 'shell.start' && (ev.run as { command?: string })?.command === 'echo hello',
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
        (ev) => ev.type === 'shell.start' && (ev.run as { command?: string })?.command === 'sleep 10',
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

test('ShellRunRegistry drops post-cancel chunks and emits shell.done at most once', async () => {
  const events: ShellStreamEvent[] = [];
  const registry = new ShellRunRegistry({
    flushIntervalMs: 5,
    onEvent: (ev) => events.push(ev),
  });

  const ctrl = new AbortController();
  registry.startRun(
    {
      runId: 'run-term',
      actionId: 'act-term',
      jobId: 'job-term',
      client: 'test-agent',
      command: 'sleep 30',
      cwd: '/workspace',
      background: true,
    },
    ctrl,
  );

  registry.appendChunk('run-term', 'stdout', 'before-cancel\n');
  const cancelRes = registry.cancelRun('run-term');
  assert.equal(cancelRes.cancelled, true);

  const outputAfterCancel = cancelRes.run?.output;
  const eventCountAfterCancel = events.length;

  // Late chunk after cancel must not mutate output or schedule a flush timer
  registry.appendChunk('run-term', 'stdout', 'late-after-cancel\n');
  await new Promise((r) => setTimeout(r, 25));

  assert.equal(events.length, eventCountAfterCancel, 'No late shell.chunk should be emitted after cancel');
  assert.equal(registry.getRun('run-term')?.output, outputAfterCancel);

  // Subsequent finishRun must not emit a second shell.done or overwrite cancelled status
  const finished = registry.finishRun('run-term', {
    status: 'failed',
    exitCode: 1,
    outputFallback: 'should-not-overwrite',
  });
  assert.equal(finished?.status, 'cancelled');
  assert.equal(finished?.exitCode, 130);
  const doneEvents = events.filter((e) => e.type === 'shell.done');
  assert.equal(doneEvents.length, 1, 'Expected exactly one shell.done event');

  registry.dispose();
});

test('guest-shell-jobs defers cancel completion until execShell settles, preserves trailing chunks and handles rejection', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hi0-shell-jobs-cancel-'));

  try {
    const manager = createGuestShellJobManager({
      resolveWorkspaceRoot: async () => workDir,
    });

    // Case 1: cancel resolves after flushing trailing chunks
    const doneCalls: Array<{ jobId: string; status: string; exitCode: number | null }> = [];
    let resolveExec!: (val: ShellExecResult) => void;
    let capturedOnChunk: ((stream: 'stdout' | 'stderr', chunk: string) => void) | undefined;

    const startRes = await manager.executeShellTool({
      execShell: async (_cmd, opts) => {
        capturedOnChunk = opts?.onChunk;
        opts?.onChunk?.('stdout', 'initial-line\n');
        return await new Promise<ShellExecResult>((resolve) => {
          resolveExec = resolve;
        });
      },
      input: { command: 'long-task', background: true },
      hooks: {
        onShellBackgroundDone: (jobId, res) => {
          doneCalls.push({ jobId, status: res.status, exitCode: res.exitCode });
        },
      },
      makeOk: makeTestOk,
      makeFail: makeTestFail,
    });
    assert.equal(startRes.ok, true);
    const jobId = (startRes as { ok: true; data: { jobId: string } }).data.jobId;

    const cancelRes = await manager.executeShellTool({
      execShell: noopExecShell,
      input: { jobAction: 'cancel', jobId },
      hooks: {
        onShellBackgroundDone: (id, res) => {
          doneCalls.push({ jobId: id, status: res.status, exitCode: res.exitCode });
        },
      },
      makeOk: makeTestOk,
      makeFail: makeTestFail,
    });
    assert.equal(cancelRes.ok, true);
    assert.equal((cancelRes as { ok: true; data: { status: string } }).data.status, 'cancelled');
    // Must not have emitted done before execShell settles
    assert.equal(doneCalls.length, 0);

    // Emit trailing chunk after cancel and settle execShell with cancel suffix
    capturedOnChunk?.('stderr', 'flushing-before-exit\n');
    resolveExec({
      exitCode: 130,
      stdout: 'initial-line\n',
      stderr: 'flushing-before-exit\n\nJob cancelled',
      cwd: '/workspace',
      user: 'guiuser',
    });
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(doneCalls.length, 1, 'Expected exactly one onShellBackgroundDone after settlement');
    assert.equal(doneCalls[0]?.status, 'cancelled');

    const logRes = await manager.executeShellTool({
      execShell: noopExecShell,
      input: { jobAction: 'log', jobId },
      makeOk: makeTestOk,
      makeFail: makeTestFail,
    });
    assert.equal(logRes.ok, true);
    const logData = (logRes as { ok: true; data: { stdout: string; stderr: string } }).data;
    assert.match(logData.stdout, /initial-line/);
    assert.match(logData.stderr, /flushing-before-exit/);
    assert.match(logData.stderr, /Job cancelled/);

    const logFileName = basename((startRes as { ok: true; data: { logPath: string } }).data.logPath);
    const logFile = readFileSync(join(workDir, 'out', 'logs', logFileName), 'utf8');
    assert.match(logFile, /flushing-before-exit/);
    assert.match(logFile, /Job cancelled/);

    // Case 2: cancel followed by execShell rejection emits done once
    const rejectDoneCalls: Array<{ jobId: string; status: string; exitCode: number | null }> = [];
    let rejectExec!: (err: Error) => void;
    const startRes2 = await manager.executeShellTool({
      execShell: async () =>
        await new Promise<ShellExecResult>((_resolve, reject) => {
          rejectExec = reject;
        }),
      input: { command: 'reject-on-cancel', background: true },
      hooks: {
        onShellBackgroundDone: (id, res) => {
          rejectDoneCalls.push({ jobId: id, status: res.status, exitCode: res.exitCode });
        },
      },
      makeOk: makeTestOk,
      makeFail: makeTestFail,
    });
    const jobId2 = (startRes2 as { ok: true; data: { jobId: string } }).data.jobId;
    await manager.executeShellTool({
      execShell: noopExecShell,
      input: { jobAction: 'cancel', jobId: jobId2 },
      hooks: {
        onShellBackgroundDone: (id, res) => {
          rejectDoneCalls.push({ jobId: id, status: res.status, exitCode: res.exitCode });
        },
      },
      makeOk: makeTestOk,
      makeFail: makeTestFail,
    });
    assert.equal(rejectDoneCalls.length, 0);
    rejectExec(new Error('aborted transport'));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(rejectDoneCalls.length, 1);
    assert.equal(rejectDoneCalls[0]?.status, 'cancelled');
    assert.equal(rejectDoneCalls[0]?.exitCode, 130);

    manager.close();
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('guest-shell-jobs preserves timeout stderr suffixes and clamps non-finite tailBytes', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hi0-shell-jobs-stderr-'));

  try {
    const manager = createGuestShellJobManager({
      resolveWorkspaceRoot: async () => workDir,
    });

    const bigStdout = 'A'.repeat(20_000);
    const startRes = await manager.executeShellTool({
      execShell: async (_cmd, opts) => {
        opts?.onChunk?.('stdout', bigStdout);
        opts?.onChunk?.('stderr', 'partial-err\n');
        return {
          exitCode: 124,
          stdout: bigStdout,
          stderr: 'partial-err\n\nCommand timed out after 5000ms',
          cwd: '/workspace',
          user: 'guiuser',
        };
      },
      input: { command: 'slow-cmd', background: true },
      makeOk: makeTestOk,
      makeFail: makeTestFail,
    });
    assert.equal(startRes.ok, true);
    const jobId = (startRes as { ok: true; data: { jobId: string } }).data.jobId;
    await new Promise((r) => setTimeout(r, 30));

    // NaN / non-numeric tailBytes must default to 16_384 instead of returning the full 20_000 buffer
    const nanLogRes = await manager.executeShellTool({
      execShell: noopExecShell,
      input: { jobAction: 'log', jobId, tailBytes: 'not-a-number' },
      makeOk: makeTestOk,
      makeFail: makeTestFail,
    });
    assert.equal(nanLogRes.ok, true);
    const nanData = (nanLogRes as { ok: true; data: { stdout: string; stderr: string } }).data;
    assert.equal(nanData.stdout.length, 16_384);
    assert.equal(nanData.stderr, 'partial-err\n\nCommand timed out after 5000ms');

    // Infinity also defaults to 16_384; small value clamps to 256
    const infLogRes = await manager.executeShellTool({
      execShell: noopExecShell,
      input: { jobAction: 'log', jobId, tailBytes: Infinity },
      makeOk: makeTestOk,
      makeFail: makeTestFail,
    });
    assert.equal((infLogRes as { ok: true; data: { stdout: string } }).data.stdout.length, 16_384);

    const minLogRes = await manager.executeShellTool({
      execShell: noopExecShell,
      input: { jobAction: 'log', jobId, tailBytes: 10 },
      makeOk: makeTestOk,
      makeFail: makeTestFail,
    });
    assert.equal((minLogRes as { ok: true; data: { stdout: string } }).data.stdout.length, 256);

    const logFileName = basename((startRes as { ok: true; data: { logPath: string } }).data.logPath);
    const logPath = join(workDir, 'out', 'logs', logFileName);
    let logFile = '';
    const flushDeadline = Date.now() + 2_000;
    while (Date.now() < flushDeadline) {
      logFile = readFileSync(logPath, 'utf8');
      if (logFile.includes('Command timed out after 5000ms')) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.match(logFile, /partial-err/);
    assert.match(logFile, /Command timed out after 5000ms/);

    manager.close();
  } finally {
    rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('BoundedAsyncLogWriter trims incomplete UTF-8 sequences when capping log files', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hi0-log-utf8-'));
  try {
    // 5 bytes remaining: 'a' (1 byte) + '😀' (4 bytes) = 5 bytes, then '😀' (4 bytes) crosses cap at 7 bytes
    const file1 = join(workDir, 'cap1.log');
    const writer1 = new BoundedAsyncLogWriter(openSync(file1, 'w'), 7);
    writer1.append('a😀'); // 5 bytes
    writer1.append('😀tail'); // remaining = 2 bytes -> slices mid 4-byte emoji, must trim to empty prefix
    writer1.append('ignored-after-cap');
    await writer1.close();

    const content1 = readFileSync(file1, 'utf8');
    assert.equal(content1.includes('\uFFFD'), false, 'Capped log must not contain UTF-8 replacement chars');
    assert.equal(content1, 'a😀\n... [log file capped at 8 MiB]\n');

    // Remaining space smaller than a single multi-byte character
    const file2 = join(workDir, 'cap2.log');
    const writer2 = new BoundedAsyncLogWriter(openSync(file2, 'w'), 2);
    writer2.append('😀');
    await writer2.close();

    const content2 = readFileSync(file2, 'utf8');
    assert.equal(content2.includes('\uFFFD'), false);
    assert.equal(content2, '\n... [log file capped at 8 MiB]\n');
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('appendRing aligns truncation to UTF-16 surrogate pairs and ANSI escape sequences', () => {
  // UTF-16 surrogate pair: 'a' (1) + '😀' (2) + 'bc' (2) = 5 code units
  assert.equal(appendRing('a😀', 'bc', 3), 'bc'); // raw slice would start on low surrogate of 😀
  assert.equal(appendRing('a😀', 'bc', 4), '😀bc'); // includes full surrogate pair
  assert.equal(appendRing('a', '😀', 1), ''); // single code unit cannot hold surrogate pair
  assert.equal(appendRing('abc', 'def', 0), ''); // non-positive maxChars

  // ANSI CSI sequence split: 'abcdef\x1b[31mhello'
  assert.equal(appendRing('abcdef', '\x1b[31mhello', 8), 'hello'); // lands on '3' inside \x1b[31m
  assert.equal(appendRing('abcdef', '\x1b[31mhello', 9), 'hello'); // lands on '[' inside \x1b[31m
  assert.equal(appendRing('abcdef', '\x1b[31mhello', 10), '\x1b[31mhello'); // lands on \x1b -> complete sequence preserved
  assert.equal(appendRing('abc', '\x1b[31m', 4), ''); // sequence exceeds remaining space
  assert.equal(appendRing('abc', '\x1b[31', 3), ''); // incomplete CSI at end of string

  // ANSI OSC sequences (BEL and ST terminators)
  assert.equal(appendRing('pre', '\x1b]0;title\x07ok', 7), 'ok');
  assert.equal(appendRing('pre', '\x1b]0;title\x1b\\ok', 4), 'ok'); // lands on \x1b of ST terminator

  // Plain text without ESC is not erroneously stripped
  assert.equal(appendRing('abc', '31mhello', 8), '31mhello');
});

test('ShellRunRegistry.appendChunk and finishRun redact raw input by default and skip redaction when preRedacted is true', () => {
  const events: ShellStreamEvent[] = [];
  const registry = new ShellRunRegistry({
    flushIntervalMs: 60_000,
    onEvent: (ev) => events.push(ev),
  });
  const rawSecret = 'token=ghp_1234567890abcdefghij1234567890abcd\n';

  try {
    // 1. appendChunk: omitted options and { preRedacted: false } must redact; { preRedacted: true } skips redaction
    registry.startRun(
      {
        runId: 'run-default',
        actionId: 'act-default',
        client: 'test-agent',
        command: 'echo test',
        cwd: '/workspace',
        background: false,
      },
      null,
    );
    const outOmitted = registry.appendChunk('run-default', 'stdout', rawSecret);
    assert.doesNotMatch(outOmitted, /ghp_1234567890/);
    assert.match(outOmitted, /\[redacted\]/);

    const outFalse = registry.appendChunk('run-default', 'stdout', rawSecret, { preRedacted: false });
    assert.doesNotMatch(outFalse, /ghp_1234567890/);
    assert.match(outFalse, /\[redacted\]/);

    // Passing a raw secret with preRedacted: true proves redactSecretText was skipped
    const outPreRedacted = registry.appendChunk('run-default', 'stdout', rawSecret, {
      preRedacted: true,
    });
    assert.equal(outPreRedacted, rawSecret);
    registry.finishRun('run-default', { status: 'completed', exitCode: 0 });

    // 2. finishRun outputFallback: omitted and preRedacted: false redact; preRedacted: true skips redaction
    registry.startRun(
      {
        runId: 'run-fb-default',
        actionId: 'act-fb-default',
        client: 'test-agent',
        command: 'echo fb1',
        cwd: '/workspace',
        background: false,
      },
      null,
    );
    const fbDefault = registry.finishRun('run-fb-default', {
      status: 'completed',
      exitCode: 0,
      outputFallback: rawSecret,
    });
    assert.ok(fbDefault);
    assert.doesNotMatch(fbDefault.output, /ghp_1234567890/);
    assert.match(fbDefault.output, /\[redacted\]/);

    registry.startRun(
      {
        runId: 'run-fb-false',
        actionId: 'act-fb-false',
        client: 'test-agent',
        command: 'echo fb2',
        cwd: '/workspace',
        background: false,
      },
      null,
    );
    const fbFalse = registry.finishRun('run-fb-false', {
      status: 'completed',
      exitCode: 0,
      outputFallback: rawSecret,
      preRedacted: false,
    });
    assert.ok(fbFalse);
    assert.doesNotMatch(fbFalse.output, /ghp_1234567890/);
    assert.match(fbFalse.output, /\[redacted\]/);

    registry.startRun(
      {
        runId: 'run-fb-preredacted',
        actionId: 'act-fb-preredacted',
        client: 'test-agent',
        command: 'echo fb3',
        cwd: '/workspace',
        background: false,
      },
      null,
    );
    const fbPreRedacted = registry.finishRun('run-fb-preredacted', {
      status: 'completed',
      exitCode: 0,
      outputFallback: rawSecret,
      preRedacted: true,
    });
    assert.ok(fbPreRedacted);
    assert.equal(fbPreRedacted.output, rawSecret);
  } finally {
    registry.dispose();
  }
});

test('foreground shell_exec appendOutput redacts cross-chunk secrets once and flushes trailing buffered text on completion', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hi0-shell-crosschunk-'));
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
        _command: string,
        opts?: { onChunk?: (stream: 'stdout' | 'stderr', chunk: string) => void },
      ) {
        // Split a GitHub PAT across two stdout chunks, then end with a held-back potential prefix ("sk-proj-end")
        opts?.onChunk?.('stdout', 'prefix ghp_1234567890abc');
        opts?.onChunk?.('stdout', 'defghij1234567890abcd done sk-proj-short');
        return {
          exitCode: 0,
          stdout: 'prefix ghp_1234567890abcdefghij1234567890abcd done sk-proj-short',
          stderr: '',
          timedOut: false,
        };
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
      body: JSON.stringify({ id: 'chunk-agent', displayName: 'Chunk Agent' }),
    });
    const userJson = (await userRes.json()) as { token?: string };
    assert.ok(userJson.token);

    const res = await hub.runMcpTool(
      'shell_exec',
      { command: 'echo split-secret' },
      { client: 'chunk-agent', userId: 'chunk-agent', token: userJson.token },
    );
    assert.equal(res.ok, true);
    await new Promise((r) => setTimeout(r, 120));

    const shellChunks = wsEvents
      .filter((ev) => ev.type === 'shell.chunk')
      .map((ev) => String(ev.chunk ?? ''))
      .join('');
    const activityChunks = wsEvents
      .filter((ev) => ev.type === 'activity.chunk')
      .map((ev) => String(ev.chunk ?? ''))
      .join('');
    const shellDone = wsEvents.find((ev) => ev.type === 'shell.done') as
      | { run?: { output?: string } }
      | undefined;

    for (const text of [shellChunks, activityChunks, String(shellDone?.run?.output ?? '')]) {
      assert.doesNotMatch(text, /ghp_1234567890/);
      assert.doesNotMatch(text, /defghij1234567890abcd/);
      assert.match(text, /prefix \[redacted\] done sk-proj-short/);
    }
  } finally {
    ws?.close();
    await hub.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

