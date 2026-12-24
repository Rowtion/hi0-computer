import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { execHostCommand, type HostCommandError } from '../src/platform.js';
import { AppleContainerVmDriver } from '../src/vm-driver.js';

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code !== 'ESRCH';
  }
}

async function waitForPidExit(pid: number, maxWaitMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 30));
  }
  return !isPidAlive(pid);
}

async function startFakeGuestLauncher(): Promise<{ server: Server; port: number; close: () => Promise<void> }> {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        ok: true,
        waylandReady: true,
        firewallActive: true,
        blockedCidrs: [],
        apps: [],
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return {
    server,
    port: addr.port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test(
  'execHostCommand settles within timeout and escalates to SIGKILL when child traps SIGTERM and holds stdout open',
  { skip: process.platform === 'win32' },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hi0-timeout-runner-'));
    const pidFile = join(dir, 'pids.json');
    try {
      // Child traps SIGTERM, spawns a grandchild that also traps SIGTERM and inherits stdout,
      // writes both PIDs to pidFile, emits a line on stdout, and sleeps for 60s.
      const script = `
        const fs = require('node:fs');
        const { spawn } = require('node:child_process');
        process.on('SIGTERM', () => {});
        const grand = spawn(
          process.execPath,
          ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 10000);"],
          { stdio: ['ignore', 'inherit', 'inherit'] }
        );
        fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ childPid: process.pid, grandPid: grand.pid }));
        process.stdout.write('ready\\n');
        setInterval(() => {}, 10000);
      `;

      const startedAt = Date.now();
      let caught: HostCommandError | null = null;
      try {
        await execHostCommand(process.execPath, ['-e', script], {
          timeout: 250,
          killGraceMs: 120,
        });
      } catch (err) {
        caught = err as HostCommandError;
      }
      const elapsedMs = Date.now() - startedAt;

      assert.ok(caught, 'execHostCommand must reject on timeout');
      assert.equal(caught.timedOut, true);
      assert.equal(caught.killed, true);
      assert.equal(caught.code, 'ETIMEDOUT');
      assert.ok(
        elapsedMs < 2_000,
        `execHostCommand must settle promptly at timeout boundary, took ${elapsedMs}ms`,
      );

      const { childPid, grandPid } = JSON.parse(readFileSync(pidFile, 'utf8')) as {
        childPid: number;
        grandPid: number;
      };
      assert.ok(childPid > 0 && grandPid > 0);

      const childDead = await waitForPidExit(childPid, 3_000);
      const grandDead = await waitForPidExit(grandPid, 3_000);
      assert.equal(childDead, true, `Child process ${childPid} must be terminated by SIGKILL`);
      assert.equal(grandDead, true, `Grandchild process ${grandPid} must be terminated by process-group SIGKILL`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test('execHostCommand enforces bounded maxBuffer and supports both utf8 and raw Buffer output', async () => {
  // 1. Bounded maxBuffer on stdout and stderr
  const bounded = await execHostCommand(
    process.execPath,
    ['-e', "process.stdout.write('A'.repeat(2048)); process.stderr.write('B'.repeat(2048));"],
    { timeout: 5_000, maxBuffer: 64 },
  );
  assert.equal(bounded.stdout.length, 64);
  assert.equal(bounded.stdout, 'A'.repeat(64));
  assert.equal(bounded.stderr.length, 64);
  assert.equal(bounded.stderr, 'B'.repeat(64));

  // 2. Raw Buffer output preserves UTF-16LE BOM bytes verbatim (used by wsl.exe callers)
  const raw = await execHostCommand(
    process.execPath,
    [
      '-e',
      "process.stdout.write(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Hi0', 'utf16le')]));",
    ],
    { timeout: 5_000, encoding: 'buffer' },
  );
  assert.equal(Buffer.isBuffer(raw.stdout), true);
  assert.equal(Buffer.isBuffer(raw.stderr), true);
  assert.deepEqual(
    raw.stdout,
    Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Hi0', 'utf16le')]),
  );
});

test(
  'execHostCommand honors AbortSignal for pre-aborted and in-flight SIGTERM-trapping children',
  { skip: process.platform === 'win32' },
  async () => {
    // 1. Pre-aborted signal rejects immediately without spawning
    const preAborted = new AbortController();
    preAborted.abort();
    let preCaught: HostCommandError | null = null;
    try {
      await execHostCommand(process.execPath, ['-e', 'process.exit(0)'], {
        timeout: 5_000,
        signal: preAborted.signal,
      });
    } catch (err) {
      preCaught = err as HostCommandError;
    }
    assert.ok(preCaught);
    assert.equal(preCaught.name, 'AbortError');
    assert.equal(preCaught.code, 'ABORT_ERR');
    assert.equal(preCaught.killed, false);

    // 2. In-flight abort settles immediately and terminates SIGTERM-trapping child via SIGKILL
    const dir = mkdtempSync(join(tmpdir(), 'hi0-abort-runner-'));
    const pidFile = join(dir, 'pid.txt');
    try {
      const controller = new AbortController();
      const script = `
        const fs = require('node:fs');
        process.on('SIGTERM', () => {});
        fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
        setInterval(() => {}, 10000);
      `;
      const promise = execHostCommand(process.execPath, ['-e', script], {
        timeout: 30_000,
        killGraceMs: 100,
        signal: controller.signal,
      });

      // Wait briefly for child to write its PID before aborting
      const deadline = Date.now() + 2_000;
      let childPid = 0;
      while (Date.now() < deadline) {
        try {
          childPid = Number(readFileSync(pidFile, 'utf8').trim());
          if (childPid > 0) break;
        } catch {
          // Not written yet
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(childPid > 0, 'Child should start and write PID before abort');

      const abortStartedAt = Date.now();
      controller.abort();
      let caught: HostCommandError | null = null;
      try {
        await promise;
      } catch (err) {
        caught = err as HostCommandError;
      }
      const abortElapsedMs = Date.now() - abortStartedAt;

      assert.ok(caught, 'execHostCommand must reject on abort');
      assert.equal(caught.name, 'AbortError');
      assert.equal(caught.code, 'ABORT_ERR');
      assert.equal(caught.killed, true);
      assert.ok(abortElapsedMs < 1_000, `Abort must settle promptly, took ${abortElapsedMs}ms`);

      const childDead = await waitForPidExit(childPid, 3_000);
      assert.equal(childDead, true, `Aborted child process ${childPid} must be terminated by SIGKILL`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'AppleContainerVmDriver recovers in status(), ensureRunning(), restart(), and reset() after a timed-out container call',
  { skip: process.platform === 'win32' },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hi0-apple-timeout-recover-'));
    const launcher = await startFakeGuestLauncher();
    const hangScript = "process.on('SIGTERM', () => {}); process.stdout.write('hung'); setInterval(() => {}, 10000);";

    try {
      let hangAllCalls = true;
      let allowHealth = false;
      const seenCalls: string[][] = [];

      const vmName = 'hi0-timeout-recover-test';
      const vm = new AppleContainerVmDriver({
        baseDataDir: dir,
        vmName,
        launcherPort: launcher.port,
        execContainer: async (args) => {
          seenCalls.push([...args]);
          if (hangAllCalls) {
            await execHostCommand(process.execPath, ['-e', hangScript], {
              timeout: 120,
              killGraceMs: 60,
            });
          }
          if (args[0] === 'system' && args[1] === 'status') return 'running';
          if (args[0] === 'list') {
            return JSON.stringify([{ id: vmName, status: 'running' }]);
          }
          if (args[0] === 'start' || args[0] === 'run') {
            allowHealth = true;
          }
          return '';
        },
      });

      // Stub firewall application so root exec is not spawned in unit test
      vm.applyNetworkEgressPolicy = async (policy) => ({
        ok: true,
        firewallActive: true,
        mode: policy.mode,
        allowedDomains: policy.allowedDomains,
        appliedAt: Date.now(),
      });

      // Control guest health probe so status()/ensureRunning() actually invoke container CLI
      const origFetchHealth = (vm as unknown as { fetchGuestHealth: () => Promise<unknown> }).fetchGuestHealth.bind(vm);
      (vm as unknown as { fetchGuestHealth: () => Promise<unknown> }).fetchGuestHealth = async () =>
        allowHealth ? origFetchHealth() : null;

      // 1. status() hits a hung `container list` call -> times out cleanly, returns vmRunning: false, clears pendingStatus
      const timedOutStatus = await vm.status();
      assert.equal(timedOutStatus.vmRunning, false);

      // Subsequent status() executes fresh and succeeds
      hangAllCalls = false;
      const recoveredStatus = await vm.status();
      assert.equal(recoveredStatus.vmRunning, true);

      // 2. ensureRunning() hits a hung container call -> rejects on timeout without deadlocking lifecycleTail
      allowHealth = false;
      hangAllCalls = true;
      await assert.rejects(() => vm.ensureRunning(), /timed out/i);

      // Subsequent ensureRunning() executes through runSerializedLifecycle and succeeds
      hangAllCalls = false;
      const ensured = await vm.ensureRunning();
      assert.equal(ensured.vmRunning, true);
      assert.equal(ensured.waylandReady, true);

      // 3. restart() hits a hung container call -> rejects, then subsequent restart() succeeds
      allowHealth = false;
      hangAllCalls = true;
      await assert.rejects(() => vm.restart(), /timed out/i);
      hangAllCalls = false;
      const restarted = await vm.restart();
      assert.equal(restarted.vmRunning, true);

      // 4. reset() hits a hung container call -> rejects, then subsequent reset() succeeds
      allowHealth = false;
      hangAllCalls = true;
      await assert.rejects(() => vm.reset(), /timed out/i);
      hangAllCalls = false;
      const resetStatus = await vm.reset();
      assert.equal(resetStatus.vmRunning, true);
      assert.ok(seenCalls.some((c) => c[0] === 'run'));
    } finally {
      await launcher.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
