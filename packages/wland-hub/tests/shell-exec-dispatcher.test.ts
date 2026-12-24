import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DockerVmDriver } from '../src/docker-vm-driver.js';
import { ShellExecDispatcher } from '../src/shell-exec-dispatcher.js';
import {
  AppleContainerVmDriver,
  type GuestExecSpec,
  type GuestPythonSpawnOptions,
} from '../src/vm-driver.js';
import { WslVmDriver } from '../src/wsl-vm-driver.js';

function localPythonWorkerSpec(workerPyCode: string, _cwd: string): GuestExecSpec {
  return {
    command: 'python3',
    args: ['-u', '-c', workerPyCode],
    env: { ...process.env },
  };
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function startCountingHealthServer(initialHealthy = true): Promise<{
  server: Server;
  port: number;
  getHealthCount: () => number;
  setHealthy: (v: boolean) => void;
  close: () => Promise<void>;
}> {
  let healthCount = 0;
  let healthy = initialHealthy;
  const server = createServer((req, res) => {
    if (req.url === '/health') {
      healthCount += 1;
      if (!healthy) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false }));
        return;
      }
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
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return {
    server,
    port: addr.port,
    getHealthCount: () => healthCount,
    setHealthy: (v: boolean) => {
      healthy = v;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('ShellExecDispatcher reuses one persistent worker while isolating per-call shell state, cwd, and stdin', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-sh-basic-'));
  const subDir = join(dir, 'sub');
  mkdirSync(subDir, { recursive: true });
  const dispatcher = new ShellExecDispatcher(localPythonWorkerSpec);

  try {
    // Call 1: mutate cwd and env inside bash
    const r1 = await dispatcher.execute('cd /tmp && export HI0_LEAK_TEST=leaked && echo "one:$HI0_LEAK_TEST"', {
      cwd: dir,
      timeoutMs: 10_000,
      maxBytes: 1024 * 1024,
    });
    assert.equal(r1.exitCode, 0);
    assert.equal(r1.stdout.trim(), 'one:leaked');
    assert.equal(r1.user, 'guiuser');

    // Call 2: verify neither cd nor export leaked
    const r2 = await dispatcher.execute('pwd && echo "leak=${HI0_LEAK_TEST:-clean}"', {
      cwd: dir,
      timeoutMs: 10_000,
      maxBytes: 1024 * 1024,
    });
    assert.equal(r2.exitCode, 0);
    const lines = r2.stdout.trim().split('\n');
    assert.equal(realpathSync(lines[0]!), realpathSync(dir));
    assert.equal(lines[1], 'leak=clean');

    // Call 3: per-call cwd + string stdin
    const r3 = await dispatcher.execute('pwd && cat', {
      cwd: subDir,
      stdin: 'hello from stdin\nline 2\n',
      timeoutMs: 10_000,
      maxBytes: 1024 * 1024,
    });
    assert.equal(r3.exitCode, 0);
    const r3Lines = r3.stdout.trim().split('\n');
    assert.equal(realpathSync(r3Lines[0]!), realpathSync(subDir));
    assert.equal(r3Lines[1], 'hello from stdin');
    assert.equal(r3Lines[2], 'line 2');

    // Call 4: Buffer stdin (UTF-8 multi-byte)
    const bufInput = Buffer.from('🚀 hi0 buffer stdin 中文', 'utf8');
    const r4 = await dispatcher.execute('cat', {
      cwd: dir,
      stdin: bufInput,
      timeoutMs: 10_000,
      maxBytes: 1024 * 1024,
    });
    assert.equal(r4.exitCode, 0);
    assert.equal(r4.stdout, '🚀 hi0 buffer stdin 中文');

    // Call 5: non-zero exit code preserved without killing worker
    const r5 = await dispatcher.execute('echo "err msg" >&2; exit 42', {
      cwd: dir,
      timeoutMs: 10_000,
      maxBytes: 1024 * 1024,
    });
    assert.equal(r5.exitCode, 42);
    assert.equal(r5.stderr.trim(), 'err msg');

    const stats = dispatcher.stats();
    assert.equal(stats.spawns, 1, 'All 5 sequential calls must reuse 1 persistent worker');
    assert.equal(stats.executions, 5);
    assert.equal(stats.alive, true);
  } finally {
    dispatcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ShellExecDispatcher streams onChunk live and enforces maxBytes with UTF-8 tail safety', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-sh-stream-'));
  const dispatcher = new ShellExecDispatcher(localPythonWorkerSpec);

  try {
    const streamed: Array<{ stream: 'stdout' | 'stderr'; chunk: string }> = [];
    const r1 = await dispatcher.execute(
      'echo "out-1"; echo "err-1" >&2; sleep 0.05; echo "out-2"',
      {
        cwd: dir,
        timeoutMs: 10_000,
        maxBytes: 1024 * 1024,
        onChunk: (stream, chunk) => {
          streamed.push({ stream, chunk });
        },
      },
    );
    assert.equal(r1.exitCode, 0);
    assert.match(r1.stdout, /out-1\nout-2/);
    assert.match(r1.stderr, /err-1/);
    const joinedOut = streamed.filter((s) => s.stream === 'stdout').map((s) => s.chunk).join('');
    const joinedErr = streamed.filter((s) => s.stream === 'stderr').map((s) => s.chunk).join('');
    assert.equal(joinedOut, r1.stdout);
    assert.equal(joinedErr, r1.stderr);

    // Truncate right in the middle of a 4-byte emoji ('🚀') at byte 1024
    const maxBytes = 1024;
    const pyCmd = `python3 -c 'import sys; sys.stdout.buffer.write(b"A" + ("\\U0001f680".encode("utf-8") * 400)); sys.stdout.buffer.flush()'`;
    const r2 = await dispatcher.execute(pyCmd, {
      cwd: dir,
      timeoutMs: 10_000,
      maxBytes,
    });
    assert.equal(r2.exitCode, 0);
    assert.equal(r2.stdoutTruncated, true);
    assert.ok(Buffer.byteLength(r2.stdout, 'utf8') <= maxBytes);
    assert.equal(r2.stdout.includes('\uFFFD'), false, 'Must not contain UTF-8 replacement character');
    assert.equal(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(r2.stdout),
      false,
      'Must not contain lone UTF-16 surrogates',
    );
  } finally {
    dispatcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ShellExecDispatcher terminates full process group on timeout (124) and AbortSignal (130) while keeping worker alive', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-sh-abort-'));
  const dispatcher = new ShellExecDispatcher(localPythonWorkerSpec);

  try {
    // Warm up the worker first so startup overhead doesn't eat into short timeout budgets
    const warm = await dispatcher.execute('true', {
      cwd: dir,
      timeoutMs: 10_000,
      maxBytes: 1024 * 1024,
    });
    assert.equal(warm.exitCode, 0);

    // 1. Timeout with background subprocess that ignores SIGTERM
    const timeoutRes = await dispatcher.execute(
      `python3 -c 'import signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(30)' & echo "BG_PID:$!"; wait`,
      {
        cwd: dir,
        timeoutMs: 1_500,
        maxBytes: 1024 * 1024,
      },
    );
    assert.equal(timeoutRes.exitCode, 124);
    assert.match(timeoutRes.stderr, /Command timed out after 1500ms/);
    const bgMatch1 = timeoutRes.stdout.match(/BG_PID:(\d+)/);
    assert.ok(bgMatch1, `Expected BG_PID in stdout, got: ${timeoutRes.stdout}`);
    const bgPid1 = Number(bgMatch1[1]);
    // Wait briefly for SIGTERM->SIGKILL grace period to finish
    await new Promise((r) => setTimeout(r, 550));
    assert.equal(isProcessAlive(bgPid1), false, `Background subprocess ${bgPid1} must be killed on timeout`);

    // 2. AbortSignal cancellation with background subprocess (trigger abort as soon as BG_PID streams)
    const ac = new AbortController();
    let seenAbortPid = '';
    const abortRes = await dispatcher.execute(
      `sleep 30 & echo "BG_PID:$!"; wait`,
      {
        cwd: dir,
        timeoutMs: 15_000,
        maxBytes: 1024 * 1024,
        signal: ac.signal,
        onChunk: (stream, chunk) => {
          if (stream === 'stdout') {
            seenAbortPid += chunk;
            if (/BG_PID:\d+/.test(seenAbortPid) && !ac.signal.aborted) {
              ac.abort();
            }
          }
        },
      },
    );
    assert.equal(abortRes.exitCode, 130);
    assert.match(abortRes.stderr, /Job cancelled/);
    const bgMatch2 = abortRes.stdout.match(/BG_PID:(\d+)/);
    assert.ok(bgMatch2, `Expected BG_PID in stdout, got: ${abortRes.stdout}`);
    const bgPid2 = Number(bgMatch2[1]);
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(isProcessAlive(bgPid2), false, `Background subprocess ${bgPid2} must be killed on abort`);

    // 3. Worker must still be alive for subsequent commands (spawns === 1)
    const afterRes = await dispatcher.execute('echo "still-alive"', {
      cwd: dir,
      timeoutMs: 10_000,
      maxBytes: 1024 * 1024,
    });
    assert.equal(afterRes.exitCode, 0);
    assert.equal(afterRes.stdout.trim(), 'still-alive');
    assert.equal(dispatcher.stats().spawns, 1);
  } finally {
    dispatcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ShellExecDispatcher supports concurrent runs, worker crash recovery, and idle reaping', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-sh-conc-'));
  let exitNotifications = 0;
  const dispatcher = new ShellExecDispatcher(localPythonWorkerSpec, {
    idleTimeoutMs: 200,
    onWorkerExit: () => {
      exitNotifications += 1;
    },
  });

  try {
    // 1. Concurrent runs over single worker
    const [a, b, c] = await Promise.all([
      dispatcher.execute('sleep 0.1; echo "run-a"', { cwd: dir, timeoutMs: 10_000, maxBytes: 1024 * 1024 }),
      dispatcher.execute('sleep 0.05; echo "run-b"', { cwd: dir, timeoutMs: 10_000, maxBytes: 1024 * 1024 }),
      dispatcher.execute('echo "run-c"', { cwd: dir, timeoutMs: 10_000, maxBytes: 1024 * 1024 }),
    ]);
    assert.equal(a.stdout.trim(), 'run-a');
    assert.equal(b.stdout.trim(), 'run-b');
    assert.equal(c.stdout.trim(), 'run-c');
    assert.equal(dispatcher.stats().spawns, 1);

    // 2. Idle reaping after 200ms
    await new Promise((r) => setTimeout(r, 350));
    assert.equal(dispatcher.stats().alive, false, 'Worker should be reaped after idleTimeoutMs');

    // Next call respawns a fresh worker
    const afterReap = await dispatcher.execute('echo "respawned"', {
      cwd: dir,
      timeoutMs: 10_000,
      maxBytes: 1024 * 1024,
    });
    assert.equal(afterReap.exitCode, 0);
    assert.equal(afterReap.stdout.trim(), 'respawned');
    assert.equal(dispatcher.stats().spawns, 2);

    // 3. Simulate worker crash mid-flight by killing parent python worker (PPID of bash child)
    const crashRes = await dispatcher.execute('kill -9 $PPID; sleep 5', {
      cwd: dir,
      timeoutMs: 10_000,
      maxBytes: 1024 * 1024,
    });
    assert.notEqual(crashRes.exitCode, 0);
    assert.ok(exitNotifications >= 1, 'onWorkerExit must fire when worker crashes unexpectedly');
    assert.equal(dispatcher.stats().alive, false);

    // Next call automatically recovers by spawning a fresh worker
    const recovered = await dispatcher.execute('echo "recovered"', {
      cwd: dir,
      timeoutMs: 10_000,
      maxBytes: 1024 * 1024,
    });
    assert.equal(recovered.exitCode, 0);
    assert.equal(recovered.stdout.trim(), 'recovered');
    assert.equal(dispatcher.stats().spawns, 3);
  } finally {
    dispatcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('BaseHttpGuestVmDriver routes execShell through persistent worker, falls back to cold buildShellExecSpec, and caches positive health', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-sh-drv-'));
  const healthSrv = await startCountingHealthServer(true);

  try {
    // 1. Driver with working worker: reuses 1 worker + caches positive /health within TTL
    let workerSpawnCalls = 0;
    class WarmTestDriver extends AppleContainerVmDriver {
      override buildGuestPythonSpawnSpec(
        pythonArgs: readonly string[],
        _options?: GuestPythonSpawnOptions,
      ): GuestExecSpec {
        workerSpawnCalls += 1;
        return {
          command: 'python3',
          args: [...pythonArgs],
          env: { ...process.env, HI0_LAUNCHER_TOKEN: 'should-be-scrubbed' },
        };
      }
    }

    const warmVm = new WarmTestDriver({
      baseDataDir: dir,
      launcherPort: healthSrv.port,
      statusCacheTtlMs: 3_000,
      execContainer: async (args) => {
        if (args[0] === 'system' && args[1] === 'status') return 'running';
        if (args[0] === 'list') return '[]';
        return '';
      },
    });
    warmVm.applyNetworkEgressPolicy = async (policy) => ({
      ok: true,
      firewallActive: true,
      mode: policy.mode,
      allowedDomains: policy.allowedDomains,
      appliedAt: Date.now(),
    });

    try {
      // Positive health cache: 5 sequential status() calls -> only 1 GET /health
      for (let i = 0; i < 5; i += 1) {
        const st = await warmVm.status();
        assert.equal(st.vmRunning, true);
        assert.equal(st.waylandReady, true);
      }
      assert.equal(healthSrv.getHealthCount(), 1, 'Sequential status() within TTL must issue only 1 GET /health');

      // Sequential execShell calls reuse 1 worker and scrub HI0_LAUNCHER_TOKEN
      for (let i = 0; i < 5; i += 1) {
        const res = await warmVm.execShell(`echo "iter-${i}:tok=\${HI0_LAUNCHER_TOKEN:-scrubbed}"`);
        assert.equal(res.exitCode, 0);
        assert.equal(res.stdout.trim(), `iter-${i}:tok=scrubbed`);
      }
      assert.equal(workerSpawnCalls, 1, 'Warm sequential execShell calls must spawn worker only once');
      assert.equal(warmVm.getShellDispatcherStats()?.spawns, 1);
      assert.equal(warmVm.getShellDispatcherStats()?.executions, 5);

      // Worker crash invalidates health cache immediately
      await warmVm.execShell('kill -9 $PPID; sleep 2');
      const afterCrashStatus = await warmVm.status();
      assert.equal(afterCrashStatus.vmRunning, true);
      assert.equal(healthSrv.getHealthCount(), 2, 'Worker crash must invalidate health cache immediately');

      // VM restart invalidates health cache and tears down worker
      await warmVm.execShell('echo "pre-restart"');
      assert.equal(warmVm.getShellDispatcherStats()?.alive, true);
      await warmVm.restart();
      assert.equal(warmVm.getShellDispatcherStats()?.alive, false, 'restart() must tear down persistent shell worker');

      // Unhealthy responses are NOT cached
      healthSrv.setHealthy(false);
      warmVm.invalidateStatusCache();
      const countBeforeUnhealthy = healthSrv.getHealthCount();
      const u1 = await warmVm.status();
      const u2 = await warmVm.status();
      assert.equal(u1.waylandReady, false);
      assert.equal(u2.waylandReady, false);
      assert.equal(
        healthSrv.getHealthCount(),
        countBeforeUnhealthy + 2,
        'Unhealthy /health responses must NOT be cached',
      );
    } finally {
      warmVm.close();
    }

    // 2. Fallback to cold buildShellExecSpec when worker fails to start
    healthSrv.setHealthy(true);
    let coldFallbackCalls = 0;
    class FallbackTestDriver extends AppleContainerVmDriver {
      override buildGuestPythonSpawnSpec(): GuestExecSpec {
        return {
          command: '/nonexistent-hi0-container-cli-binary',
          args: [],
        };
      }
      protected override buildShellExecSpec(command: string, _resolvedCwd: string): GuestExecSpec {
        coldFallbackCalls += 1;
        return {
          command: '/bin/bash',
          args: ['-lc', command],
          env: process.env,
        };
      }
    }

    const fallbackVm = new FallbackTestDriver({
      baseDataDir: dir,
      launcherPort: healthSrv.port,
      statusCacheTtlMs: 3_000,
    });
    try {
      const countBefore = healthSrv.getHealthCount();
      await fallbackVm.status();
      assert.equal(healthSrv.getHealthCount(), countBefore + 1);

      const res = await fallbackVm.execShell('echo "fallback-ok"');
      assert.equal(res.exitCode, 0);
      assert.equal(res.stdout.trim(), 'fallback-ok');
      assert.equal(coldFallbackCalls, 1, 'Must fall back to buildShellExecSpec when worker fails to start');

      // Worker startup failure must have invalidated health cache
      await fallbackVm.status();
      assert.equal(
        healthSrv.getHealthCount(),
        countBefore + 2,
        'Worker startup failure must invalidate cached health',
      );
    } finally {
      fallbackVm.close();
    }

    // 3. TTL expiry refreshes /health
    const shortTtlVm = new AppleContainerVmDriver({
      baseDataDir: dir,
      launcherPort: healthSrv.port,
      statusCacheTtlMs: 80,
    });
    try {
      const countStart = healthSrv.getHealthCount();
      await shortTtlVm.status();
      await shortTtlVm.status();
      assert.equal(healthSrv.getHealthCount(), countStart + 1);
      await new Promise((r) => setTimeout(r, 120));
      await shortTtlVm.status();
      assert.equal(healthSrv.getHealthCount(), countStart + 2, 'Status cache must refresh after TTL expires');
    } finally {
      shortTtlVm.close();
    }
  } finally {
    await healthSrv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Security: Apple Container, Docker, Podman, and WSL2 shell worker spawn specs preserve UID 1000, cap drops, token scrub, and WSL cgroupv2', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-sh-sec-'));
  try {
    const drivers = [
      new AppleContainerVmDriver({ baseDataDir: dir }),
      new DockerVmDriver({ baseDataDir: dir, cliBin: 'docker' }),
      new DockerVmDriver({ baseDataDir: dir, cliBin: 'podman' }),
      new WslVmDriver({ baseDataDir: dir }),
    ];

    for (const drv of drivers) {
      const spec = drv.buildGuestPythonSpawnSpec(['-u', '-c', 'pass'], {
        cwd: '/workspace',
        user: 'guiuser',
        interactive: true,
      });
      const args = spec.args;

      // Scrub HI0_LAUNCHER_TOKEN via /usr/bin/env -u HI0_LAUNCHER_TOKEN
      const envIdx = args.indexOf('/usr/bin/env');
      assert.ok(envIdx >= 0, `${drv.runtime}: worker spec must invoke /usr/bin/env`);
      assert.equal(args[envIdx + 1], '-u');
      assert.equal(args[envIdx + 2], 'HI0_LAUNCHER_TOKEN');

      // UID/GID 1000 + capability drops without --no-new-privs
      assert.ok(args.includes('setpriv'), `${drv.runtime}: worker spec must use setpriv`);
      assert.ok(args.includes('--reuid=1000'), `${drv.runtime}: must drop to UID 1000`);
      assert.ok(args.includes('--regid=1000'), `${drv.runtime}: must drop to GID 1000`);
      assert.ok(
        args.includes('--inh-caps=-net_admin,-net_raw,-sys_admin'),
        `${drv.runtime}: must drop CAP_NET_ADMIN, CAP_NET_RAW, CAP_SYS_ADMIN from inh-caps`,
      );
      assert.ok(
        args.includes('--bounding-set=-net_admin,-net_raw,-sys_admin'),
        `${drv.runtime}: must drop CAP_NET_ADMIN, CAP_NET_RAW, CAP_SYS_ADMIN from bounding-set`,
      );
      assert.equal(
        args.includes('--no-new-privs'),
        false,
        `${drv.runtime}: must NOT set --no-new-privs`,
      );

      if (drv instanceof WslVmDriver) {
        assert.ok(
          args.includes('/sys/fs/cgroup/hi0-computer/cgroup.procs'),
          'WslVmDriver worker spec must enter cgroupv2 confinement before exec',
        );
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
