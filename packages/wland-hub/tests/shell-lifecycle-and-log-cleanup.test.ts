import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import type { ErrorCode, ToolResponse } from '@hi0/protocol';
import { WebSocket } from 'ws';
import { createGuestShellJobManager } from '../src/runtime/guest-shell-jobs.js';
import { createHubServer } from '../src/server.js';
import {
  ensureSubdirNoSymlinkAsync,
  openWorkspaceSubpathForWriteNoSymlink,
  openWorkspaceSubpathForWriteNoSymlinkAsync,
  unlinkWorkspaceSubpathNoSymlink,
  unlinkWorkspaceSubpathNoSymlinkAsync,
  writeWorkspaceSubpathNoSymlinkAsync,
} from '../src/space-config.js';
import type { VmStatus } from '../src/vm-driver.js';

function makeOk<T>(data: T): ToolResponse<T> {
  return {
    ok: true,
    epoch: 1,
    controlState: 'AGENT_CONTROL',
    disposition: { delivery: 'confirmed', retry: 'reobserve_first' },
    data,
  };
}

function makeFail(code: ErrorCode, message: string): ToolResponse<never> {
  return {
    ok: false,
    epoch: 1,
    controlState: 'AGENT_CONTROL',
    disposition: { delivery: 'not_delivered', retry: 'safe' },
    error: { code, message },
  };
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3000,
  intervalMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  assert.ok(predicate(), 'Timed out waiting for condition');
}

async function fetchActivitySnapshotShellRuns(
  hubUrl: string,
  sessionToken: string,
): Promise<Array<{ runId: string; status: string; command: string }>> {
  const ws = new WebSocket(
    `${hubUrl.replace('http', 'ws')}/ws/activity?sessionToken=${encodeURIComponent(sessionToken)}`,
  );
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for activity snapshot')), 3000);
      ws.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      ws.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as {
          type?: string;
          shellRuns?: Array<{ runId: string; status: string; command: string }>;
        };
        if (msg.type === 'activity.snapshot') {
          clearTimeout(timer);
          resolve(msg.shellRuns ?? []);
        }
      });
    });
  } finally {
    ws.close();
  }
}

test('Blocked shell_exec under PAUSED, AWAITING_HUMAN, and locked HUMAN_TAKEOVER leaves no running entries or abort listeners', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hi0-blocked-shell-'));
  let execCalls = 0;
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
      async execShell() {
        execCalls += 1;
        return { exitCode: 0, stdout: 'ok\n', stderr: '', timedOut: false };
      },
    } as never,
  });

  const authHeaders = {
    'Content-Type': 'application/json',
    'X-Hi0-Session-Token': hub.sessionToken,
  };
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
      headers: authHeaders,
      body: JSON.stringify({ id: 'agent-1', displayName: 'Agent 1' }),
    });
    const userJson = (await userRes.json()) as { token?: string };
    assert.ok(userJson.token);

    // 1. PAUSED
    const pauseRes = await fetch(`${hub.url}/api/control/pause`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(pauseRes.status, 200);

    const pausedCtrl = new AbortController();
    const pausedShellRes = await hub.runMcpTool(
      'shell_exec',
      { command: 'echo blocked-paused' },
      { client: 'agent-1', userId: 'agent-1', token: userJson.token, signal: pausedCtrl.signal },
    );
    assert.equal(pausedShellRes.ok, false);
    assert.equal(pausedShellRes.error?.code, 'HUMAN_IN_CONTROL');
    assert.equal(getEventListeners(pausedCtrl.signal, 'abort').length, 0);

    // Resume before entering locked HUMAN_TAKEOVER
    await fetch(`${hub.url}/api/control/resume`, { method: 'POST', headers: authHeaders });

    // 2. Locked HUMAN_TAKEOVER
    const lockRes = await fetch(`${hub.url}/api/control/takeover`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ clientId: 'human-console', locked: true }),
    });
    assert.equal(lockRes.status, 200);

    const lockedCtrl = new AbortController();
    const lockedShellRes = await hub.runMcpTool(
      'shell_exec',
      { command: 'echo blocked-locked' },
      { client: 'agent-1', userId: 'agent-1', token: userJson.token, signal: lockedCtrl.signal },
    );
    assert.equal(lockedShellRes.ok, false);
    assert.equal(lockedShellRes.error?.code, 'HUMAN_IN_CONTROL');
    assert.equal(getEventListeners(lockedCtrl.signal, 'abort').length, 0);

    // Hand back so we can enter AWAITING_HUMAN
    await fetch(`${hub.url}/api/control/handback`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ clientId: 'human-console' }),
    });

    // 3. AWAITING_HUMAN
    hub.arbiter.requestHumanTakeover({
      windowId: 'chromium',
      kind: 'review',
      reason: 'Need human approval',
    });
    assert.equal(hub.arbiter.getSnapshot().state, 'AWAITING_HUMAN');

    const awaitingCtrl = new AbortController();
    const awaitingShellRes = await hub.runMcpTool(
      'shell_exec',
      { command: 'echo blocked-awaiting' },
      { client: 'agent-1', userId: 'agent-1', token: userJson.token, signal: awaitingCtrl.signal },
    );
    assert.equal(awaitingShellRes.ok, false);
    assert.equal(awaitingShellRes.error?.code, 'HUMAN_IN_CONTROL');
    assert.equal(getEventListeners(awaitingCtrl.signal, 'abort').length, 0);

    // Verify shellRuns snapshot is completely empty and no shell.start was emitted
    const shellRuns = await fetchActivitySnapshotShellRuns(hub.url, hub.sessionToken);
    assert.deepEqual(shellRuns, []);
    assert.equal(wsEvents.some((ev) => ev.type === 'shell.start'), false);
    assert.equal(execCalls, 0);
  } finally {
    ws?.close();
    await hub.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('HTTP restart, HTTP reset, and WebSocket session.reset cancel active shell runs, abort background jobs, and rebuild mcpRuntime', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hi0-reset-cleanup-'));
  const abortedCommands: string[] = [];
  let vmResetCalls = 0;
  let vmRestartCalls = 0;

  const makeStatus = (): VmStatus => ({
    runtime: 'apple-container',
    vmName: 'hi0-computer',
    image: 'hi0-runtime:v1',
    vmRunning: true,
    waylandReady: true,
    workspaceDir: workDir,
    apps: [],
  });

  const hub = await createHubServer({
    host: '127.0.0.1',
    port: 0,
    workspaceDir: workDir,
    usersStorePath: join(workDir, 'users.json'),
    hostHomeDir: join(workDir, 'home'),
    autoYieldOnAgentTask: false,
    vm: {
      status: async () => makeStatus(),
      ensureRunning: async () => makeStatus(),
      launchApp: async () => ({ ok: true }),
      restart: async () => {
        vmRestartCalls += 1;
        return makeStatus();
      },
      reset: async () => {
        vmResetCalls += 1;
        return makeStatus();
      },
      execShell: async (
        command: string,
        opts?: { onChunk?: (stream: 'stdout' | 'stderr', chunk: string) => void; signal?: AbortSignal },
      ) => {
        opts?.onChunk?.('stdout', `started ${command}\n`);
        return await new Promise((resolve) => {
          const timer = setTimeout(() => {
            resolve({ exitCode: 0, stdout: 'done\n', stderr: '', timedOut: false });
          }, 10_000);
          opts?.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              abortedCommands.push(command);
              resolve({ exitCode: 130, stdout: '', stderr: 'aborted\n', timedOut: false });
            },
            { once: true },
          );
        });
      },
    } as never,
  });

  const authHeaders = {
    'Content-Type': 'application/json',
    'X-Hi0-Session-Token': hub.sessionToken,
  };

  try {
    const userRes = await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ id: 'agent-reset', displayName: 'Agent Reset' }),
    });
    const userJson = (await userRes.json()) as { token?: string };
    assert.ok(userJson.token);
    const meta = { client: 'agent-reset', userId: 'agent-reset', token: userJson.token };

    const triggerCases: Array<{
      name: string;
      trigger: () => Promise<void>;
    }> = [
      {
        name: 'http-restart',
        trigger: async () => {
          const res = await fetch(`${hub.url}/api/session/restart`, {
            method: 'POST',
            headers: authHeaders,
          });
          assert.equal(res.status, 200);
        },
      },
      {
        name: 'http-reset',
        trigger: async () => {
          const res = await fetch(`${hub.url}/api/session/reset`, {
            method: 'POST',
            headers: authHeaders,
          });
          assert.equal(res.status, 200);
        },
      },
      {
        name: 'ws-reset',
        trigger: async () => {
          const ws = new WebSocket(
            `${hub.url.replace('http', 'ws')}/ws/control?sessionToken=${encodeURIComponent(hub.sessionToken)}`,
          );
          try {
            await new Promise<void>((resolve, reject) => {
              ws.once('open', () => resolve());
              ws.once('error', reject);
            });
            const beforeResets = vmResetCalls;
            ws.send(JSON.stringify({ type: 'session.reset', clientId: 'human-console' }));
            await waitForCondition(() => vmResetCalls > beforeResets);
            // Allow handler to finish post-reset cleanup
            await new Promise((r) => setTimeout(r, 30));
          } finally {
            ws.close();
          }
        },
      },
    ];

    const createdLogFiles: string[] = [];

    for (const tc of triggerCases) {
      const bgCmd = `bg-${tc.name}`;
      const fgCmd = `fg-${tc.name}`;

      // Start background job
      const bgRes = await hub.runMcpTool('shell_exec', { command: bgCmd, background: true }, meta);
      assert.equal(bgRes.ok, true);
      const bgLogPath = (bgRes.data as { logPath?: string | null })?.logPath;
      assert.ok(bgLogPath, `Expected logPath for ${bgCmd}`);
      const logFileName = basename(bgLogPath);
      createdLogFiles.push(logFileName);

      // Start foreground job
      const fgPromise = hub.runMcpTool('shell_exec', { command: fgCmd }, meta);
      await waitForCondition(() => true);
      // Wait until foreground run is registered as running
      await new Promise((r) => setTimeout(r, 30));

      // Trigger restart/reset
      await tc.trigger();
      await fgPromise;

      // Both commands must have been aborted
      await waitForCondition(
        () => abortedCommands.includes(bgCmd) && abortedCommands.includes(fgCmd),
      );

      // ShellRunRegistry must have zero running entries
      const runs = await fetchActivitySnapshotShellRuns(hub.url, hub.sessionToken);
      assert.equal(
        runs.filter((r) => r.status === 'running').length,
        0,
        `Expected zero running shell entries after ${tc.name}`,
      );

      // Rebuilt mcpRuntime must have no stale background jobs
      const listRes = await hub.runMcpTool('shell_exec', { jobAction: 'list' }, meta);
      assert.equal(listRes.ok, true);
      assert.deepEqual((listRes.data as { jobs: unknown[] }).jobs, []);

      // Log file should exist and contain the written command header (flushed on close)
      const fullLogPath = join(workDir, 'out', 'logs', logFileName);
      await waitForCondition(() => existsSync(fullLogPath) && readFileSync(fullLogPath, 'utf8').includes(`$ ${bgCmd}`));
    }

    assert.equal(vmRestartCalls, 1);
    assert.equal(vmResetCalls, 2);

    // Restarting runtime created distinct log files without truncating prior logs
    assert.equal(new Set(createdLogFiles).size, 3);
    for (const [idx, fname] of createdLogFiles.entries()) {
      const content = readFileSync(join(workDir, 'out', 'logs', fname), 'utf8');
      assert.match(content, new RegExp(`\\$ bg-${triggerCases[idx]!.name}`));
    }
  } finally {
    await hub.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('GuestShellJobManager: restarts never overwrite prior job logs and same-ms foreground spills never collide', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hi0-shell-logs-unique-'));
  try {
    // 1. Two separate runtimes (simulating restart) produce distinct job log filenames
    const mgr1 = createGuestShellJobManager({ resolveWorkspaceRoot: async () => workDir });
    const bg1 = await mgr1.executeShellTool({
      execShell: async (_cmd, opts) => {
        opts?.onChunk?.('stdout', 'runtime-1-output\n');
        return { exitCode: 0, stdout: 'runtime-1-output\n', stderr: '', timedOut: false, cwd: '/workspace', user: 'guiuser' as const };
      },
      input: { command: 'echo first', background: true },
      makeOk,
      makeFail,
    });
    assert.equal(bg1.ok, true);
    const logPath1 = (bg1.data as { logPath?: string }).logPath;
    assert.ok(logPath1);
    const file1 = join(workDir, 'out', 'logs', basename(logPath1));
    await waitForCondition(() => existsSync(file1) && readFileSync(file1, 'utf8').includes('runtime-1-output'));
    mgr1.close();

    const mgr2 = createGuestShellJobManager({ resolveWorkspaceRoot: async () => workDir });
    const bg2 = await mgr2.executeShellTool({
      execShell: async (_cmd, opts) => {
        opts?.onChunk?.('stdout', 'runtime-2-output\n');
        return { exitCode: 0, stdout: 'runtime-2-output\n', stderr: '', timedOut: false, cwd: '/workspace', user: 'guiuser' as const };
      },
      input: { command: 'echo second', background: true },
      makeOk,
      makeFail,
    });
    assert.equal(bg2.ok, true);
    const logPath2 = (bg2.data as { logPath?: string }).logPath;
    assert.ok(logPath2);
    assert.notEqual(logPath1, logPath2);
    const file2 = join(workDir, 'out', 'logs', basename(logPath2));
    await waitForCondition(() => existsSync(file2) && readFileSync(file2, 'utf8').includes('runtime-2-output'));
    // First log file must remain intact and untruncated
    assert.match(readFileSync(file1, 'utf8'), /runtime-1-output/);

    // 2. Two concurrent foreground stdout spills in the exact same millisecond
    const payloadA = 'A'.repeat(70_000);
    const payloadB = 'B'.repeat(70_000);
    const origDateNow = Date.now;
    Date.now = () => 1_700_000_000_000;
    let spillResA: ToolResponse<unknown>;
    let spillResB: ToolResponse<unknown>;
    try {
      [spillResA, spillResB] = await Promise.all([
        mgr2.executeShellTool({
          execShell: async () => ({ exitCode: 0, stdout: payloadA, stderr: '', timedOut: false, cwd: '/workspace', user: 'guiuser' as const }),
          input: { command: 'cat bigA' },
          makeOk,
          makeFail,
        }),
        mgr2.executeShellTool({
          execShell: async () => ({ exitCode: 0, stdout: payloadB, stderr: '', timedOut: false, cwd: '/workspace', user: 'guiuser' as const }),
          input: { command: 'cat bigB' },
          makeOk,
          makeFail,
        }),
      ]);
    } finally {
      Date.now = origDateNow;
    }

    assert.equal(spillResA.ok, true);
    assert.equal(spillResB.ok, true);
    const spillPathA = (spillResA.data as { logPath?: string }).logPath;
    const spillPathB = (spillResB.data as { logPath?: string }).logPath;
    assert.ok(spillPathA && spillPathB);
    assert.notEqual(spillPathA, spillPathB);
    assert.equal(readFileSync(join(workDir, 'out', 'logs', basename(spillPathA)), 'utf8'), payloadA);
    assert.equal(readFileSync(join(workDir, 'out', 'logs', basename(spillPathB)), 'utf8'), payloadB);
    mgr2.close();
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('GuestShellJobManager: prunes evicted finished job logs and excess spill logs safely without following symlinks', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hi0-shell-prune-'));
  const outsideDir = mkdtempSync(join(tmpdir(), 'hi0-shell-outside-'));
  const outsideJobTarget = join(outsideDir, 'precious-job.txt');
  const outsideSpillTarget = join(outsideDir, 'precious-spill.txt');
  writeFileSync(outsideJobTarget, 'do-not-delete-job', 'utf8');
  writeFileSync(outsideSpillTarget, 'do-not-delete-spill', 'utf8');

  try {
    const mgr = createGuestShellJobManager({ resolveWorkspaceRoot: async () => workDir });

    // 1. Complete 55 background jobs (> default MAX_FINISHED_JOBS = 50)
    const jobLogFiles: string[] = [];
    for (let i = 1; i <= 55; i += 1) {
      const res = await mgr.executeShellTool({
        execShell: async (_cmd, opts) => {
          opts?.onChunk?.('stdout', `job-${i}\n`);
          return { exitCode: 0, stdout: `job-${i}\n`, stderr: '', timedOut: false, cwd: '/workspace', user: 'guiuser' as const };
        },
        input: { command: `echo ${i}`, background: true },
        makeOk,
        makeFail,
      });
      assert.equal(res.ok, true);
      const lp = (res.data as { logPath?: string }).logPath;
      assert.ok(lp);
      jobLogFiles.push(basename(lp));
      // Replace job 2's log file with a symlink pointing outside the workspace before eviction
      if (i === 2) {
        const job2Path = join(workDir, 'out', 'logs', basename(lp));
        await waitForCondition(() => existsSync(job2Path));
        unlinkSync(job2Path);
        symlinkSync(outsideJobTarget, job2Path);
      }
      // Small tick to ensure deterministic finishedAt ordering
      await new Promise((r) => setTimeout(r, 2));
    }

    const logsDir = join(workDir, 'out', 'logs');
    // Wait for async writer close + unlink of evicted regular log files (indices 0, 2, 3, 4; index 1 is symlink)
    await waitForCondition(
      () =>
        !existsSync(join(logsDir, jobLogFiles[0]!)) &&
        !existsSync(join(logsDir, jobLogFiles[2]!)) &&
        !existsSync(join(logsDir, jobLogFiles[3]!)) &&
        !existsSync(join(logsDir, jobLogFiles[4]!)),
    );
    // Newest 50 job logs remain on disk
    for (let i = 5; i < 55; i += 1) {
      assert.equal(existsSync(join(logsDir, jobLogFiles[i]!)), true, `Expected kept job log ${i}`);
    }
    // Outside target of symlinked job 2 log must be completely untouched
    assert.equal(readFileSync(outsideJobTarget, 'utf8'), 'do-not-delete-job');

    // 2. Plant a symlinked spill file and write 55 foreground spills (> default MAX_SPILL_LOG_FILES = 50)
    const plantedSpillLink = join(logsDir, 'shell-0000000000001-planted.log');
    symlinkSync(outsideSpillTarget, plantedSpillLink);

    const bigStdout = 'X'.repeat(70_000);
    const spillFiles: string[] = [];
    for (let i = 1; i <= 55; i += 1) {
      const res = await mgr.executeShellTool({
        execShell: async () => ({ exitCode: 0, stdout: bigStdout, stderr: '', timedOut: false, cwd: '/workspace', user: 'guiuser' as const }),
        input: { command: `spill ${i}` },
        makeOk,
        makeFail,
      });
      assert.equal(res.ok, true);
      const lp = (res.data as { logPath?: string }).logPath;
      assert.ok(lp);
      spillFiles.push(basename(lp));
    }

    await mgr.flushSpillPrune();

    const remainingRegularSpills = readdirSync(logsDir).filter(
      (name) => name.startsWith('shell-') && name.endsWith('.log') && name !== 'shell-0000000000001-planted.log',
    );
    assert.equal(remainingRegularSpills.length, 50);
    for (let i = 0; i < 5; i += 1) {
      assert.equal(existsSync(join(logsDir, spillFiles[i]!)), false, `Expected pruned spill ${i}`);
    }
    for (let i = 5; i < 55; i += 1) {
      assert.equal(existsSync(join(logsDir, spillFiles[i]!)), true, `Expected kept spill ${i}`);
    }
    // Planted symlink's outside target must remain untouched
    assert.equal(readFileSync(outsideSpillTarget, 'utf8'), 'do-not-delete-spill');
    mgr.close();
  } finally {
    rmSync(workDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('unlinkWorkspaceSubpathNoSymlink unlinks regular files and rejects symlinks, directories, and traversal segments', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hi0-unlink-nosym-'));
  const outsideDir = mkdtempSync(join(tmpdir(), 'hi0-unlink-outside-'));
  const outsideFile = join(outsideDir, 'secret.txt');
  writeFileSync(outsideFile, 'keep-me', 'utf8');

  try {
    const logsDir = join(workDir, 'out', 'logs');
    mkdirSync(logsDir, { recursive: true });

    // Regular file -> removed
    const regularFile = join(logsDir, 'ok.log');
    writeFileSync(regularFile, 'hello', 'utf8');
    assert.equal(unlinkWorkspaceSubpathNoSymlink(workDir, ['out', 'logs', 'ok.log']), true);
    assert.equal(existsSync(regularFile), false);

    // Missing file -> false
    assert.equal(unlinkWorkspaceSubpathNoSymlink(workDir, ['out', 'logs', 'missing.log']), false);

    // Symlink leaf -> throws ELOOP and preserves outside target
    const symLeaf = join(logsDir, 'link.log');
    symlinkSync(outsideFile, symLeaf);
    assert.throws(
      () => unlinkWorkspaceSubpathNoSymlink(workDir, ['out', 'logs', 'link.log']),
      /ELOOP/,
    );
    assert.equal(readFileSync(outsideFile, 'utf8'), 'keep-me');

    // Directory leaf -> throws ELOOP
    const subDir = join(logsDir, 'nested');
    mkdirSync(subDir);
    assert.throws(
      () => unlinkWorkspaceSubpathNoSymlink(workDir, ['out', 'logs', 'nested']),
      /ELOOP/,
    );

    // Traversal segment -> throws
    assert.throws(
      () => unlinkWorkspaceSubpathNoSymlink(workDir, ['out', '..', 'secret.txt']),
      /Invalid workspace subpath segment/,
    );

    // Symlink ancestor directory -> throws ELOOP and preserves outside target
    const symDir = join(workDir, 'out', 'sym-logs');
    symlinkSync(outsideDir, symDir);
    assert.throws(
      () => unlinkWorkspaceSubpathNoSymlink(workDir, ['out', 'sym-logs', 'secret.txt']),
      /ELOOP/,
    );
    assert.equal(readFileSync(outsideFile, 'utf8'), 'keep-me');
  } finally {
    rmSync(workDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('async workspace subpath helpers (ensureSubdir/open/write/unlink) reject symlinks and preserve outside targets', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'hi0-async-subpath-'));
  const outsideDir = mkdtempSync(join(tmpdir(), 'hi0-async-subpath-out-'));
  const outsideFile = join(outsideDir, 'secret.txt');
  writeFileSync(outsideFile, 'keep-async', 'utf8');

  try {
    // Sync openWorkspaceSubpathForWriteNoSymlink remains backward-compatible
    const syncOpened = openWorkspaceSubpathForWriteNoSymlink(workDir, ['out', 'logs', 'sync.log']);
    closeSync(syncOpened.fd);
    assert.equal(existsSync(syncOpened.filePath), true);

    // ensureSubdirNoSymlinkAsync creates nested dirs and rejects symlink component
    const ensured = await ensureSubdirNoSymlinkAsync(workDir, ['out', 'logs']);
    assert.equal(ensured, join(workDir, 'out', 'logs'));
    symlinkSync(outsideDir, join(workDir, 'out', 'sym-logs'));
    await assert.rejects(
      () => ensureSubdirNoSymlinkAsync(workDir, ['out', 'sym-logs']),
      /ELOOP/,
    );

    // openWorkspaceSubpathForWriteNoSymlinkAsync & writeWorkspaceSubpathNoSymlinkAsync
    const asyncOpened = await openWorkspaceSubpathForWriteNoSymlinkAsync(workDir, [
      'out',
      'logs',
      'opened.log',
    ]);
    assert.ok(asyncOpened.handle);
    await asyncOpened.handle.close();

    const writtenPath = await writeWorkspaceSubpathNoSymlinkAsync(
      workDir,
      ['out', 'logs', 'async.log'],
      'hello-async',
    );
    assert.equal(readFileSync(writtenPath, 'utf8'), 'hello-async');

    // Rejects planted symlink leaf and symlink ancestor without touching outside file
    const symLeaf = join(ensured, 'link.log');
    symlinkSync(outsideFile, symLeaf);
    await assert.rejects(
      () => writeWorkspaceSubpathNoSymlinkAsync(workDir, ['out', 'logs', 'link.log'], 'pwn'),
      /ELOOP/,
    );
    await assert.rejects(
      () => writeWorkspaceSubpathNoSymlinkAsync(workDir, ['out', 'sym-logs', 'secret.txt'], 'pwn'),
      /ELOOP/,
    );

    // unlinkWorkspaceSubpathNoSymlinkAsync
    assert.equal(
      await unlinkWorkspaceSubpathNoSymlinkAsync(workDir, ['out', 'logs', 'async.log']),
      true,
    );
    assert.equal(existsSync(writtenPath), false);
    assert.equal(
      await unlinkWorkspaceSubpathNoSymlinkAsync(workDir, ['out', 'logs', 'missing.log']),
      false,
    );
    await assert.rejects(
      () => unlinkWorkspaceSubpathNoSymlinkAsync(workDir, ['out', 'logs', 'link.log']),
      /ELOOP/,
    );
    await assert.rejects(
      () => unlinkWorkspaceSubpathNoSymlinkAsync(workDir, ['out', 'sym-logs', 'secret.txt']),
      /ELOOP/,
    );
    assert.equal(readFileSync(outsideFile, 'utf8'), 'keep-async');
  } finally {
    rmSync(workDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});
