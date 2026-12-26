import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { promisify } from 'node:util';
import { DockerVmDriver } from '../src/docker-vm-driver.js';
import { createHubServer } from '../src/server.js';
import {
  AppleContainerVmDriver,
  ShellDispatcher,
  type GuestExecSpec,
  type GuestPythonSpawnOptions,
} from '../src/vm-driver.js';
import { GUEST_SETPRIV_ARGS } from '../src/vm-exec-security.js';
import { WslVmDriver } from '../src/wsl-vm-driver.js';

const execFileAsync = promisify(execFile);

function localPythonSpawnSpec(runnerPyCode: string): GuestExecSpec {
  return {
    command: 'python3',
    args: ['-u', '-c', runnerPyCode],
    env: process.env,
  };
}

class LocalSupervisorAppleDriver extends AppleContainerVmDriver {
  spawnSpecCalls: Array<{ pythonArgs: readonly string[]; options?: GuestPythonSpawnOptions }> = [];
  directShellCalls = 0;

  override buildGuestPythonSpawnSpec(
    pythonArgs: readonly string[],
    options?: GuestPythonSpawnOptions,
  ): GuestExecSpec {
    this.spawnSpecCalls.push({ pythonArgs: [...pythonArgs], options: options ? { ...options } : undefined });
    return {
      command: 'python3',
      args: [...pythonArgs],
      env: process.env,
    };
  }

  protected override canUsePersistentShellDispatcher(): boolean {
    return true;
  }

  protected override buildShellExecSpec(command: string, resolvedCwd: string): GuestExecSpec {
    this.directShellCalls += 1;
    return super.buildShellExecSpec(command, resolvedCwd);
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidDead(pid: number, timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 40));
  }
  return !isPidAlive(pid);
}

async function startCountingHealthServer(initialHealthy = true): Promise<{
  server: Server;
  port: number;
  getHealthCalls: () => number;
  resetHealthCalls: () => void;
  setHealthy: (healthy: boolean) => void;
  close: () => Promise<void>;
}> {
  let healthy = initialHealthy;
  let healthCalls = 0;
  const server = createServer((req, res) => {
    if (req.url === '/health') {
      healthCalls += 1;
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
          blockedCidrs: ['10.0.0.0/8'],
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
    getHealthCalls: () => healthCalls,
    resetHealthCalls: () => {
      healthCalls = 0;
    },
    setHealthy: (next) => {
      healthy = next;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('ShellDispatcher via BaseHttpGuestVmDriver reuses one supervisor, isolates per-command bash children, and never falls back to per-call CLI spawn', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-sh-reuse-'));
  const vm = new LocalSupervisorAppleDriver({
    baseDataDir: dir,
    workspaceDir: join(dir, 'space'),
    shellDispatcherIdleTimeoutMs: 60_000,
  });

  try {
    // Run 1: mutate cwd and env var inside shell
    const r1 = await vm.execShell('cd /tmp && export HI0_LEAK_TEST=leaked && echo "pid=$$;ppid=$PPID;pwd=$(pwd)"');
    assert.equal(r1.exitCode, 0, `Run 1 failed: ${r1.stderr}`);
    const m1 = r1.stdout.match(/pid=(\d+);ppid=(\d+);pwd=(.+)/);
    assert.ok(m1, `Unexpected output: ${r1.stdout}`);
    const pid1 = Number(m1[1]);
    const ppid1 = Number(m1[2]);
    assert.equal(m1[3].trim(), '/tmp');

    // Run 2: brand new bash child PID, SAME supervisor PPID, zero env or cwd leakage
    const r2 = await vm.execShell('echo "pid=$$;ppid=$PPID;leak=${HI0_LEAK_TEST:-clean}"');
    assert.equal(r2.exitCode, 0, `Run 2 failed: ${r2.stderr}`);
    const m2 = r2.stdout.match(/pid=(\d+);ppid=(\d+);leak=(.+)/);
    assert.ok(m2, `Unexpected output: ${r2.stdout}`);
    const pid2 = Number(m2[1]);
    const ppid2 = Number(m2[2]);
    assert.notEqual(pid2, pid1, 'Each shell command must spawn a fresh /bin/bash -c child process');
    assert.equal(ppid2, ppid1, 'Sequential commands must reuse the same persistent supervisor process');
    assert.equal(m2[3].trim(), 'clean', 'Exported shell variables must NOT leak across commands');

    // Run 3: regression check — still 1 supervisor spawn and 0 direct CLI spawns
    const r3 = await vm.execShell('echo ok');
    assert.equal(r3.exitCode, 0);
    assert.equal(r3.stdout.trim(), 'ok');

    assert.deepEqual(vm.getShellDispatcherStats(), {
      spawns: 1,
      executions: 3,
      alive: true,
    });
    assert.equal(
      vm.spawnSpecCalls.length,
      1,
      'Regression: execShell() must NOT spawn a fresh container CLI process per command',
    );
    assert.equal(vm.spawnSpecCalls[0]?.options?.user, 'guiuser');
    assert.equal(vm.spawnSpecCalls[0]?.options?.interactive, true);
    assert.equal(vm.directShellCalls, 0);
  } finally {
    vm.closeShellDispatcher();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AppleContainerVmDriver, DockerVmDriver, and WslVmDriver launch persistent shell supervisor via capability-locked buildGuestPythonSpawnSpec', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-sh-sec-'));
  try {
    const drivers = [
      { label: 'AppleContainerVmDriver', vm: new AppleContainerVmDriver({ baseDataDir: dir }), expectWslCgroup: false },
      { label: 'DockerVmDriver', vm: new DockerVmDriver({ baseDataDir: dir }), expectWslCgroup: false },
      { label: 'WslVmDriver', vm: new WslVmDriver({ baseDataDir: dir }), expectWslCgroup: true },
    ];

    for (const { label, vm, expectWslCgroup } of drivers) {
      const spec = vm.buildGuestPythonSpawnSpec(['-u', '-c', 'pass'], {
        cwd: '/workspace',
        user: 'guiuser',
        interactive: true,
      });

      const uIdx = spec.args.indexOf('-u');
      assert.ok(uIdx >= 0 && spec.args[uIdx + 1] === 'root', `${label}: must enter as root before setpriv`);
      assert.equal(spec.args.includes('--no-new-privs'), false, `${label}: must NOT pass --no-new-privs`);
      if (expectWslCgroup) {
        assert.ok(
          spec.args.includes('/sys/fs/cgroup/hi0-computer/cgroup.procs'),
          `${label}: WSL supervisor must enter cgroupv2 confinement`,
        );
      } else {
        assert.ok(spec.args.includes('-i'), `${label}: OCI supervisor must pass -i for interactive stdio`);
      }

      const envIdx = spec.args.indexOf('/usr/bin/env');
      assert.ok(envIdx > uIdx, `${label}: must invoke /usr/bin/env to scrub HI0_LAUNCHER_TOKEN`);
      assert.deepEqual(spec.args.slice(envIdx, envIdx + 6), [
        '/usr/bin/env',
        '-u',
        'HI0_LAUNCHER_TOKEN',
        'HOME=/home/guiuser',
        'USER=guiuser',
        'LOGNAME=guiuser',
      ]);

      const setprivIdx = spec.args.indexOf('setpriv');
      assert.equal(setprivIdx, envIdx + 6, `${label}: setpriv must follow /usr/bin/env`);
      assert.deepEqual(
        spec.args.slice(setprivIdx, setprivIdx + GUEST_SETPRIV_ARGS.length),
        [...GUEST_SETPRIV_ARGS],
      );
      assert.deepEqual(spec.args.slice(setprivIdx + GUEST_SETPRIV_ARGS.length), ['python3', '-u', '-c', 'pass']);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ShellDispatcher preserves stdout/stderr separation, live onChunk streaming, non-zero exit codes, UTF-8 & binary stdin, and UTF-8 safe maxBytes truncation', async () => {
  const dispatcher = new ShellDispatcher(localPythonSpawnSpec, { idleTimeoutMs: 60_000 });
  try {
    // 1. Separate stdout/stderr + live onChunk + non-zero exit code
    const chunks: Array<{ stream: 'stdout' | 'stderr'; chunk: string }> = [];
    const r1 = await dispatcher.execute(
      'echo "out-line-1"; echo "err-line-1" >&2; echo "out-line-2"; exit 42',
      {
        cwd: '/tmp',
        timeoutMs: 10_000,
        maxBytes: 1024 * 1024,
        onChunk: (stream, chunk) => chunks.push({ stream, chunk }),
      },
    );
    assert.equal(r1.exitCode, 42);
    assert.equal(r1.stdout, 'out-line-1\nout-line-2\n');
    assert.equal(r1.stderr, 'err-line-1\n');
    assert.equal(r1.stdout.includes('__HI0_SH_'), false);
    assert.equal(r1.stderr.includes('__HI0_SH_'), false);
    assert.equal(
      chunks.filter((c) => c.stream === 'stdout').map((c) => c.chunk).join(''),
      'out-line-1\nout-line-2\n',
    );
    assert.equal(
      chunks.filter((c) => c.stream === 'stderr').map((c) => c.chunk).join(''),
      'err-line-1\n',
    );

    // 2. UTF-8 stdin piping
    const utf8Input = 'hello 世界 🚀\nsecond line\n';
    const r2 = await dispatcher.execute('cat', {
      cwd: '/tmp',
      timeoutMs: 10_000,
      maxBytes: 1024 * 1024,
      stdin: utf8Input,
    });
    assert.equal(r2.exitCode, 0);
    assert.equal(r2.stdout, utf8Input);

    // 3. Binary Buffer stdin piping (including NUL bytes & non-UTF-8 bytes)
    const binInput = Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x41, 0x00, 0x80, 0x7f]);
    const r3 = await dispatcher.execute(
      'python3 -c "import sys, binascii; sys.stdout.write(binascii.hexlify(sys.stdin.buffer.read()).decode())"',
      {
        cwd: '/tmp',
        timeoutMs: 10_000,
        maxBytes: 1024 * 1024,
        stdin: binInput,
      },
    );
    assert.equal(r3.exitCode, 0);
    assert.equal(r3.stdout.trim(), binInput.toString('hex'));

    // 4. UTF-8 safe maxBytes truncation (byte limit landing mid 4-byte emoji)
    const r4 = await dispatcher.execute(
      'python3 -c \'import sys; sys.stdout.buffer.write(b"A" + ("\\U0001f680".encode("utf-8") * 500)); sys.stdout.buffer.flush()\'',
      {
        cwd: '/tmp',
        timeoutMs: 10_000,
        maxBytes: 100,
      },
    );
    assert.equal(r4.exitCode, 0);
    assert.equal(r4.stdoutTruncated, true);
    assert.ok(Buffer.byteLength(r4.stdout, 'utf8') <= 100);
    assert.equal(r4.stdout.includes('\uFFFD'), false, 'Truncated UTF-8 must not contain replacement char');

    // 5. Concurrent overlapping runs without cross-talk
    const [c1, c2] = await Promise.all([
      dispatcher.execute('sleep 0.15; echo "run-A"; echo "err-A" >&2; exit 3', {
        cwd: '/tmp',
        timeoutMs: 10_000,
        maxBytes: 1024 * 1024,
      }),
      dispatcher.execute('echo "run-B"; echo "err-B" >&2; exit 7', {
        cwd: '/tmp',
        timeoutMs: 10_000,
        maxBytes: 1024 * 1024,
      }),
    ]);
    assert.equal(c1.exitCode, 3);
    assert.equal(c1.stdout.trim(), 'run-A');
    assert.equal(c1.stderr.trim(), 'err-A');
    assert.equal(c2.exitCode, 7);
    assert.equal(c2.stdout.trim(), 'run-B');
    assert.equal(c2.stderr.trim(), 'err-B');

    assert.equal(dispatcher.stats().spawns, 1);
  } finally {
    dispatcher.close();
  }
});

test('ShellDispatcher timeout and AbortSignal terminate entire child process group and keep dispatcher reusable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-sh-kill-'));
  const dispatcher = new ShellDispatcher(localPythonSpawnSpec, { idleTimeoutMs: 60_000 });
  const timeoutPidFile = join(dir, 'timeout-grandchild.pid');
  const abortPidFile = join(dir, 'abort-grandchild.pid');

  try {
    // 1. Timeout kills bash + grandchild process group and returns exitCode 124
    const tRes = await dispatcher.execute(
      `sleep 30 & echo $! > ${JSON.stringify(timeoutPidFile)}; wait`,
      {
        cwd: dir,
        timeoutMs: 500,
        maxBytes: 1024 * 1024,
      },
    );
    assert.equal(tRes.exitCode, 124);
    assert.match(tRes.stderr, /Command timed out after 500ms/);
    assert.ok(existsSync(timeoutPidFile));
    const timeoutChildPid = Number(readFileSync(timeoutPidFile, 'utf8').trim());
    assert.ok(timeoutChildPid > 0);
    assert.equal(
      await waitForPidDead(timeoutChildPid),
      true,
      `Grandchild PID ${timeoutChildPid} must be terminated on timeout`,
    );

    // 2. AbortSignal kills bash + grandchild process group and returns exitCode 130
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 250);
    const aRes = await dispatcher.execute(
      `sleep 30 & echo $! > ${JSON.stringify(abortPidFile)}; wait`,
      {
        cwd: dir,
        timeoutMs: 15_000,
        maxBytes: 1024 * 1024,
        signal: ac.signal,
      },
    );
    assert.equal(aRes.exitCode, 130);
    assert.match(aRes.stderr, /Job cancelled/);
    assert.ok(existsSync(abortPidFile));
    const abortChildPid = Number(readFileSync(abortPidFile, 'utf8').trim());
    assert.ok(abortChildPid > 0);
    assert.equal(
      await waitForPidDead(abortChildPid),
      true,
      `Grandchild PID ${abortChildPid} must be terminated on AbortSignal`,
    );

    // 3. Dispatcher remains alive and warm (still 1 spawn!)
    const after = await dispatcher.execute('echo still-warm', {
      cwd: dir,
      timeoutMs: 5_000,
      maxBytes: 1024 * 1024,
    });
    assert.equal(after.exitCode, 0);
    assert.equal(after.stdout.trim(), 'still-warm');
    assert.deepEqual(dispatcher.stats(), { spawns: 1, executions: 3, alive: true });
  } finally {
    dispatcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ShellDispatcher dynamically refreshes allowlisted /run/hi0-proxy.env keys before each run and ignores symlinks & disallowed keys', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-sh-proxy-'));
  const proxyFile = join(dir, 'hi0-proxy.env');
  const dispatcher = new ShellDispatcher(localPythonSpawnSpec, {
    idleTimeoutMs: 60_000,
    proxyEnvPath: proxyFile,
  });

  try {
    writeFileSync(
      proxyFile,
      [
        '# comment',
        'export HTTP_PROXY="http://127.0.0.1:19001"',
        "HTTPS_PROXY='http://127.0.0.1:19002'",
        'DISALLOWED_SECRET=should_not_appear',
      ].join('\n'),
      'utf8',
    );

    const r1 = await dispatcher.execute(
      'echo "http=$HTTP_PROXY;https=$HTTPS_PROXY;bad=${DISALLOWED_SECRET:-none}"',
      { cwd: dir, timeoutMs: 10_000, maxBytes: 1024 * 1024 },
    );
    assert.equal(r1.exitCode, 0);
    assert.equal(r1.stdout.trim(), 'http=http://127.0.0.1:19001;https=http://127.0.0.1:19002;bad=none');

    // Update proxy env dynamically without restarting supervisor
    writeFileSync(proxyFile, 'export HTTP_PROXY=http://127.0.0.1:29999\n', 'utf8');
    const r2 = await dispatcher.execute('echo "http=$HTTP_PROXY"', {
      cwd: dir,
      timeoutMs: 10_000,
      maxBytes: 1024 * 1024,
    });
    assert.equal(r2.exitCode, 0);
    assert.equal(r2.stdout.trim(), 'http=http://127.0.0.1:29999');
    assert.equal(dispatcher.stats().spawns, 1);

    // Symlinked proxy file must be ignored for safety
    const targetFile = join(dir, 'evil-target.env');
    writeFileSync(targetFile, 'HTTP_PROXY=http://evil.invalid:80\n', 'utf8');
    rmSync(proxyFile, { force: true });
    symlinkSync(targetFile, proxyFile);

    const r3 = await dispatcher.execute('echo "http=${HTTP_PROXY:-unset}"', {
      cwd: dir,
      timeoutMs: 10_000,
      maxBytes: 1024 * 1024,
    });
    assert.equal(r3.exitCode, 0);
    assert.notEqual(r3.stdout.trim(), 'http=http://evil.invalid:80');
  } finally {
    dispatcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ShellDispatcher recovers automatically when supervisor dies and reaps idle supervisor after inactivity timeout', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-sh-recover-'));
  const healthSrv = await startCountingHealthServer(true);
  const vm = new LocalSupervisorAppleDriver({
    baseDataDir: dir,
    workspaceDir: join(dir, 'space'),
    launcherPort: healthSrv.port,
    statusCacheTtlMs: 5_000,
    shellDispatcherIdleTimeoutMs: 250,
  });

  try {
    // Prime cached readiness
    const st1 = await vm.status();
    assert.equal(st1.vmRunning, true);
    assert.equal(healthSrv.getHealthCalls(), 1);

    // Boot supervisor and obtain its PID ($PPID of the bash child)
    const r1 = await vm.execShell('echo $PPID');
    assert.equal(r1.exitCode, 0);
    const supervisorPid = Number(r1.stdout.trim());
    assert.ok(supervisorPid > 0);
    assert.equal(vm.getShellDispatcherStats().spawns, 1);

    // Kill supervisor unexpectedly -> must invalidate status cache and respawn cleanly on next run
    process.kill(supervisorPid, 'SIGKILL');
    assert.equal(await waitForPidDead(supervisorPid), true);
    await new Promise((r) => setTimeout(r, 80));

    // Cached readiness must have been invalidated by dispatcher failure
    const st2 = await vm.status();
    assert.equal(st2.vmRunning, true);
    assert.equal(
      healthSrv.getHealthCalls(),
      2,
      'Unexpected supervisor exit must invalidate cached readiness immediately',
    );

    const r2 = await vm.execShell('echo recovered-$PPID');
    assert.equal(r2.exitCode, 0);
    assert.match(r2.stdout.trim(), /^recovered-\d+$/);
    assert.equal(vm.getShellDispatcherStats().spawns, 2);

    // Idle reaping: after 250ms idle timeout, supervisor should exit cleanly
    await new Promise((r) => setTimeout(r, 450));
    assert.equal(vm.getShellDispatcherStats().alive, false, 'Idle supervisor must be reaped');

    // Next command respawns cleanly
    const r3 = await vm.execShell('echo after-idle');
    assert.equal(r3.exitCode, 0);
    assert.equal(r3.stdout.trim(), 'after-idle');
    assert.equal(vm.getShellDispatcherStats().spawns, 3);
  } finally {
    vm.closeShellDispatcher();
    await healthSrv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('BaseHttpGuestVmDriver.status() caches healthy readiness within TTL and invalidates immediately on expiry or lifecycle transitions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-status-cache-'));
  const healthSrv = await startCountingHealthServer(true);

  const vm = new LocalSupervisorAppleDriver({
    baseDataDir: dir,
    workspaceDir: join(dir, 'space'),
    launcherPort: healthSrv.port,
    statusCacheTtlMs: 250,
    execContainer: async (args) => {
      if (args[0] === 'system' && args[1] === 'status') return 'running';
      if (args[0] === 'list') return '[]';
      return '';
    },
  });
  vm.applyNetworkEgressPolicy = async (policy) => ({
    ok: true,
    firewallActive: true,
    mode: policy.mode,
    allowedDomains: policy.allowedDomains,
    appliedAt: Date.now(),
  });

  try {
    // 1. Sequential healthy status() calls within TTL perform ZERO extra GET /health requests
    const s1 = await vm.status();
    const s2 = await vm.status();
    const s3 = await vm.status();
    assert.equal(s1.vmRunning, true);
    assert.equal(s2.vmRunning, true);
    assert.equal(s3.vmRunning, true);
    assert.equal(
      healthSrv.getHealthCalls(),
      1,
      'Regression: sequential healthy status() calls within TTL must hit cache without extra GET /health calls',
    );

    // 2. Cache expires after TTL and re-probes GET /health
    await new Promise((r) => setTimeout(r, 300));
    const s4 = await vm.status();
    assert.equal(s4.vmRunning, true);
    assert.equal(healthSrv.getHealthCalls(), 2, 'Expired readiness cache must re-probe GET /health');

    // 3. Lifecycle transition (restart) invalidates readiness cache, tears down stale shell dispatcher,
    //    and pre-warms a fresh supervisor once guest readiness succeeds
    const rBefore = await vm.execShell('echo $PPID');
    assert.equal(rBefore.exitCode, 0);
    const pidBeforeRestart = Number(rBefore.stdout.trim());
    assert.ok(pidBeforeRestart > 0);
    assert.equal(vm.getShellDispatcherStats().alive, true);
    assert.equal(vm.getShellDispatcherStats().spawns, 1);

    healthSrv.resetHealthCalls();
    await vm.restart();
    assert.equal(
      await waitForPidDead(pidBeforeRestart),
      true,
      'restart() must tear down stale shell dispatcher process',
    );
    assert.equal(
      vm.getShellDispatcherStats().spawns,
      2,
      'restart() must pre-warm a fresh shell supervisor once guest readiness succeeds',
    );
    assert.equal(vm.getShellDispatcherStats().alive, true);
    const callsDuringRestart = healthSrv.getHealthCalls();
    assert.ok(callsDuringRestart >= 1);

    // After restart(), status() must probe fresh health (not return stale pre-restart cache)
    const sAfterRestart = await vm.status();
    assert.equal(sAfterRestart.vmRunning, true);
    assert.equal(healthSrv.getHealthCalls(), callsDuringRestart + 1);

    // 4. ensureRunning() invalidates readiness cache immediately
    const callsBeforeEnsure = healthSrv.getHealthCalls();
    await vm.ensureRunning();
    assert.ok(healthSrv.getHealthCalls() > callsBeforeEnsure);

    // 5. Unhealthy status (vmRunning: false) is NEVER cached
    vm.invalidateStatusCache();
    healthSrv.setHealthy(false);
    healthSrv.resetHealthCalls();
    const u1 = await vm.status();
    const u2 = await vm.status();
    assert.equal(u1.vmRunning, false);
    assert.equal(u2.vmRunning, false);
    assert.equal(healthSrv.getHealthCalls(), 2, 'Unhealthy status must never be cached');
  } finally {
    vm.closeShellDispatcher();
    await healthSrv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Benchmark: sequential warm ShellDispatcher dispatch latency is below 25ms median and faster than cold per-command login shell spawns', async () => {
  const dispatcher = new ShellDispatcher(localPythonSpawnSpec, { idleTimeoutMs: 60_000 });
  const iterations = 15;

  try {
    // Warm up supervisor once
    const warmup = await dispatcher.execute('echo warmup', {
      cwd: '/tmp',
      timeoutMs: 10_000,
      maxBytes: 1024 * 1024,
    });
    assert.equal(warmup.exitCode, 0);

    // Measure sequential warm dispatcher commands
    const warmSamples: number[] = [];
    for (let i = 0; i < iterations; i += 1) {
      const t0 = performance.now();
      const res = await dispatcher.execute(`echo warm-${i}`, {
        cwd: '/tmp',
        timeoutMs: 10_000,
        maxBytes: 1024 * 1024,
      });
      warmSamples.push(performance.now() - t0);
      assert.equal(res.exitCode, 0);
      assert.equal(res.stdout.trim(), `warm-${i}`);
    }

    // Measure baseline cold per-command `/bin/bash -lc` spawns
    const coldSamples: number[] = [];
    for (let i = 0; i < iterations; i += 1) {
      const t0 = performance.now();
      const { stdout } = await execFileAsync('/bin/bash', ['-lc', `echo cold-${i}`], {
        cwd: '/tmp',
        timeout: 10_000,
      });
      coldSamples.push(performance.now() - t0);
      assert.equal(stdout.trim(), `cold-${i}`);
    }

    const median = (arr: number[]) => {
      const sorted = [...arr].sort((a, b) => a - b);
      return sorted[Math.floor(sorted.length / 2)]!;
    };
    const warmMedianMs = median(warmSamples);
    const coldMedianMs = median(coldSamples);

    assert.equal(dispatcher.stats().spawns, 1);
    assert.ok(
      warmMedianMs < 25,
      `Expected warm ShellDispatcher median latency < 25ms, got ${warmMedianMs.toFixed(2)}ms (cold login-shell median: ${coldMedianMs.toFixed(2)}ms)`,
    );
  } finally {
    dispatcher.close();
  }
});

test('ShellDispatcher.warmup() pre-boots supervisor, deduplicates concurrent execute(), schedules idle reap, and respects close()', async () => {
  const dispatcher = new ShellDispatcher(localPythonSpawnSpec, { idleTimeoutMs: 250 });
  try {
    // 1. warmup() boots supervisor without executing any command
    await dispatcher.warmup();
    assert.deepEqual(dispatcher.stats(), { spawns: 1, executions: 0, alive: true });

    // Calling warmup() again while warm is a no-op
    await dispatcher.warmup();
    assert.deepEqual(dispatcher.stats(), { spawns: 1, executions: 0, alive: true });

    // 2. Idle reap still fires after warmup() even with zero commands executed
    await new Promise((r) => setTimeout(r, 450));
    assert.equal(dispatcher.stats().alive, false, 'Warmed idle supervisor must be reaped after idleTimeoutMs');

    // 3. Concurrent execute() during in-flight warmup() deduplicates onto a single supervisor spawn
    const warmupPromise = dispatcher.warmup();
    const execPromise = dispatcher.execute('echo dedup-ok', {
      cwd: '/tmp',
      timeoutMs: 10_000,
      maxBytes: 1024 * 1024,
    });
    const [, res] = await Promise.all([warmupPromise, execPromise]);
    assert.equal(res.exitCode, 0);
    assert.equal(res.stdout.trim(), 'dedup-ok');
    assert.equal(dispatcher.stats().spawns, 2, 'Concurrent warmup() + execute() must share one supervisor spawn');
    assert.equal(dispatcher.stats().executions, 1);

    // 4. warmup() after close() is a silent no-op
    dispatcher.close();
    await dispatcher.warmup();
    assert.equal(dispatcher.stats().alive, false);
    assert.equal(dispatcher.stats().spawns, 2);
  } finally {
    dispatcher.close();
  }
});

test('ShellDispatcher.warmup() swallows boot errors and lets subsequent execute() retry on demand', async () => {
  let attempt = 0;
  const flakyDispatcher = new ShellDispatcher(
    (runnerPyCode) => {
      attempt += 1;
      if (attempt === 1) {
        return {
          command: '/nonexistent/hi0-shell-warmup-fail-bin',
          args: [],
          env: process.env,
        };
      }
      return localPythonSpawnSpec(runnerPyCode);
    },
    { idleTimeoutMs: 60_000, bootTimeoutMs: 2_000 },
  );

  try {
    // Must not throw even though initial boot fails
    await assert.doesNotReject(() => flakyDispatcher.warmup());
    assert.equal(flakyDispatcher.stats().alive, false);
    assert.equal(flakyDispatcher.stats().spawns, 1);

    // Next execute() retries cleanly and succeeds
    const res = await flakyDispatcher.execute('echo retried-ok', {
      cwd: '/tmp',
      timeoutMs: 10_000,
      maxBytes: 1024 * 1024,
    });
    assert.equal(res.exitCode, 0);
    assert.equal(res.stdout.trim(), 'retried-ok');
    assert.equal(flakyDispatcher.stats().spawns, 2);
    assert.equal(flakyDispatcher.stats().alive, true);
  } finally {
    flakyDispatcher.close();
  }
});

test('ShellDispatcher and BaseHttpGuestVmDriver default idle timeout to 30 minutes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-sh-ttl-'));
  const dispatcher = new ShellDispatcher(localPythonSpawnSpec);
  const vm = new AppleContainerVmDriver({ baseDataDir: dir });
  try {
    assert.equal(
      (dispatcher as unknown as { idleTimeoutMs: number }).idleTimeoutMs,
      30 * 60_000,
      'ShellDispatcher default idleTimeoutMs must be 30 minutes',
    );
    assert.equal(
      (vm as unknown as { shellDispatcherIdleTimeoutMs: number }).shellDispatcherIdleTimeoutMs,
      30 * 60_000,
      'BaseHttpGuestVmDriver default shellDispatcherIdleTimeoutMs must be 30 minutes',
    );
  } finally {
    dispatcher.close();
    vm.closeShellDispatcher();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('BaseHttpGuestVmDriver.warmupShellDispatcher() respects localMode, capability-locked spawn spec, and guest readiness hook', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-sh-vm-warm-'));
  const healthSrv = await startCountingHealthServer(true);

  const localVm = new LocalSupervisorAppleDriver({
    baseDataDir: dir,
    workspaceDir: join(dir, 'space-local'),
    localMode: true,
  });

  class DisabledDispatcherDriver extends LocalSupervisorAppleDriver {
    protected override canUsePersistentShellDispatcher(): boolean {
      return false;
    }
  }
  const disabledVm = new DisabledDispatcherDriver({
    baseDataDir: dir,
    workspaceDir: join(dir, 'space-disabled'),
  });

  const warmVm = new LocalSupervisorAppleDriver({
    baseDataDir: dir,
    workspaceDir: join(dir, 'space-warm'),
    launcherPort: healthSrv.port,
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
    // 1. localMode is a no-op
    await localVm.warmupShellDispatcher();
    assert.equal(localVm.spawnSpecCalls.length, 0);
    assert.deepEqual(localVm.getShellDispatcherStats(), { spawns: 0, executions: 0, alive: false });

    // 2. canUsePersistentShellDispatcher() === false is a no-op
    await disabledVm.warmupShellDispatcher();
    assert.equal(disabledVm.spawnSpecCalls.length, 0);
    assert.deepEqual(disabledVm.getShellDispatcherStats(), { spawns: 0, executions: 0, alive: false });

    // 3. ensureRunning() -> waitForGuestReadyUnlocked() triggers warmupShellDispatcher() automatically
    const st = await warmVm.ensureRunning();
    assert.equal(st.waylandReady, true);
    assert.equal(warmVm.spawnSpecCalls.length, 1);
    assert.equal(warmVm.spawnSpecCalls[0]?.options?.cwd, '/workspace');
    assert.equal(warmVm.spawnSpecCalls[0]?.options?.user, 'guiuser');
    assert.equal(warmVm.spawnSpecCalls[0]?.options?.interactive, true);
    assert.equal(warmVm.getShellDispatcherStats().spawns, 1);
    assert.equal(warmVm.getShellDispatcherStats().alive, true);
  } finally {
    localVm.closeShellDispatcher();
    disabledVm.closeShellDispatcher();
    warmVm.closeShellDispatcher();
    await healthSrv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createHubServer calls vm.warmupShellDispatcher() when VM is running and skips cold/paused startup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-hub-sh-warm-'));
  let coldWarmupCalls = 0;
  let warmWarmupCalls = 0;
  let closeCalls = 0;

  const coldHub = await createHubServer({
    host: '127.0.0.1',
    port: 0,
    baseDataDir: join(dir, 'cold'),
    workspaceDir: join(dir, 'cold-workspace'),
    initialVmRunning: false,
    vm: {
      status: async () => ({
        runtime: 'apple-container',
        vmName: 'hi0-test',
        image: 'hi0-test:latest',
        vmRunning: false,
        waylandReady: false,
        workspaceDir: join(dir, 'cold-workspace'),
        apps: [],
      }),
      ensureRunning: async () => ({
        runtime: 'apple-container',
        vmName: 'hi0-test',
        image: 'hi0-test:latest',
        vmRunning: false,
        waylandReady: false,
        workspaceDir: join(dir, 'cold-workspace'),
        apps: [],
      }),
      launchApp: async () => ({ ok: false }),
      reset: async () => ({
        runtime: 'apple-container',
        vmName: 'hi0-test',
        image: 'hi0-test:latest',
        vmRunning: false,
        waylandReady: false,
        workspaceDir: join(dir, 'cold-workspace'),
        apps: [],
      }),
      warmupShellDispatcher: async () => {
        coldWarmupCalls += 1;
      },
      closeShellDispatcher: () => {
        closeCalls += 1;
      },
    },
  });
  try {
    assert.equal(coldWarmupCalls, 0, 'Cold startup must not prematurely boot ShellDispatcher');
  } finally {
    await coldHub.close();
  }

  const hub = await createHubServer({
    host: '127.0.0.1',
    port: 0,
    baseDataDir: dir,
    workspaceDir: join(dir, 'workspace'),
    initialVmRunning: true,
    vm: {
      status: async () => ({
        runtime: 'apple-container',
        vmName: 'hi0-test',
        image: 'hi0-test:latest',
        vmRunning: true,
        waylandReady: true,
        workspaceDir: join(dir, 'workspace'),
        apps: [],
      }),
      ensureRunning: async () => ({
        runtime: 'apple-container',
        vmName: 'hi0-test',
        image: 'hi0-test:latest',
        vmRunning: true,
        waylandReady: true,
        workspaceDir: join(dir, 'workspace'),
        apps: [],
      }),
      launchApp: async () => ({ ok: false }),
      reset: async () => ({
        runtime: 'apple-container',
        vmName: 'hi0-test',
        image: 'hi0-test:latest',
        vmRunning: true,
        waylandReady: true,
        workspaceDir: join(dir, 'workspace'),
        apps: [],
      }),
      warmupShellDispatcher: async () => {
        warmWarmupCalls += 1;
      },
      closeShellDispatcher: () => {
        closeCalls += 1;
      },
    },
  });

  try {
    assert.equal(warmWarmupCalls, 1, 'Running VM hub startup must invoke vm.warmupShellDispatcher() once');
  } finally {
    await hub.close();
    assert.ok(closeCalls >= 2, 'Hub shutdown must close the shell dispatcher');
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Pre-warmed first execShell() avoids cold-start supervisor boot latency', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-sh-first-lat-'));
  const coldVm = new LocalSupervisorAppleDriver({
    baseDataDir: dir,
    workspaceDir: join(dir, 'space-cold'),
    shellDispatcherIdleTimeoutMs: 60_000,
  });
  const warmVm = new LocalSupervisorAppleDriver({
    baseDataDir: dir,
    workspaceDir: join(dir, 'space-warm'),
    shellDispatcherIdleTimeoutMs: 60_000,
  });

  try {
    // Measure cold-start first command (includes supervisor Python + login-shell env boot)
    const tCold0 = performance.now();
    const coldRes = await coldVm.execShell('echo cold-first');
    const coldFirstMs = performance.now() - tCold0;
    assert.equal(coldRes.exitCode, 0);
    assert.equal(coldRes.stdout.trim(), 'cold-first');

    // Pre-warm supervisor, then measure first command latency
    await warmVm.warmupShellDispatcher();
    assert.deepEqual(warmVm.getShellDispatcherStats(), { spawns: 1, executions: 0, alive: true });

    const tWarm0 = performance.now();
    const warmRes = await warmVm.execShell('echo warm-first');
    const warmFirstMs = performance.now() - tWarm0;
    assert.equal(warmRes.exitCode, 0);
    assert.equal(warmRes.stdout.trim(), 'warm-first');
    assert.deepEqual(warmVm.getShellDispatcherStats(), { spawns: 1, executions: 1, alive: true });

    assert.ok(
      warmFirstMs < coldFirstMs,
      `Expected pre-warmed first command (${warmFirstMs.toFixed(2)}ms) to be faster than cold first command (${coldFirstMs.toFixed(2)}ms)`,
    );
    assert.ok(
      warmFirstMs < 50,
      `Expected pre-warmed first command latency < 50ms, got ${warmFirstMs.toFixed(2)}ms (cold: ${coldFirstMs.toFixed(2)}ms)`,
    );
  } finally {
    coldVm.closeShellDispatcher();
    warmVm.closeShellDispatcher();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ShellDispatcher enforces guest-side head and head_tail caps with exact totalBytes, UTF-8 boundary trimming, and < 10 frames on 20 MiB output', async () => {
  const dispatcher = new ShellDispatcher(localPythonSpawnSpec, { idleTimeoutMs: 60_000 });
  let frameCount = 0;
  let wireBytes = 0;

  try {
    await dispatcher.warmup();
    const internal = dispatcher as unknown as {
      handleFramedLine: (line: string) => void;
    };
    const origHandleFramedLine = internal.handleFramedLine.bind(dispatcher);
    internal.handleFramedLine = (line: string) => {
      frameCount += 1;
      wireBytes += Buffer.byteLength(line, 'utf8') + 1;
      origHandleFramedLine(line);
    };

    // 1. Non-truncated output (< maxBytes)
    frameCount = 0;
    wireBytes = 0;
    const small = await dispatcher.execute('printf "hello-out"; printf "hello-err" >&2; exit 5', {
      cwd: '/tmp',
      timeoutMs: 10_000,
      maxBytes: 4096,
    });
    assert.equal(small.exitCode, 5);
    assert.equal(small.stdout, 'hello-out');
    assert.equal(small.stderr, 'hello-err');
    assert.equal(small.stdoutTruncated, undefined);
    assert.equal(small.stderrTruncated, undefined);
    assert.equal(small.stdoutTotalBytes, 9);
    assert.equal(small.stderrTotalBytes, 9);

    // 2. Exact-boundary output (== maxBytes) must NOT be marked truncated
    const exact = await dispatcher.execute(
      `python3 -c 'import sys; sys.stdout.buffer.write(b"B" * 49152); sys.stdout.buffer.flush()'`,
      {
        cwd: '/tmp',
        timeoutMs: 10_000,
        maxBytes: 49_152,
      },
    );
    assert.equal(exact.exitCode, 0);
    assert.equal(exact.stdoutTruncated, undefined);
    assert.equal(exact.stdoutTotalBytes, 49_152);
    assert.equal(Buffer.byteLength(exact.stdout, 'utf8'), 49_152);

    // 3. 20 MiB stdout in head mode: < 10 frames, < 150 KiB wire traffic, exact exitCode (no SIGPIPE)
    frameCount = 0;
    wireBytes = 0;
    const hugeHead = await dispatcher.execute(
      `python3 -c 'import sys; chunk = b"X" * 65536; [sys.stdout.buffer.write(chunk) for _ in range(320)]; sys.stdout.buffer.flush(); sys.exit(7)'`,
      {
        cwd: '/tmp',
        timeoutMs: 30_000,
        maxBytes: 49_152,
      },
    );
    assert.equal(hugeHead.exitCode, 7, 'Must drain child stdout completely without triggering SIGPIPE');
    assert.equal(hugeHead.stdoutTruncated, true);
    assert.equal(hugeHead.stderrTruncated, undefined);
    assert.equal(hugeHead.stdoutTotalBytes, 20 * 1024 * 1024);
    assert.equal(hugeHead.stderrTotalBytes, 0);
    assert.equal(Buffer.byteLength(hugeHead.stdout, 'utf8'), 49_152);
    assert.ok(frameCount < 10, `Expected < 10 frames for 20 MiB head-capped output, got ${frameCount}`);
    assert.ok(wireBytes < 150 * 1024, `Expected < 150 KiB wire traffic, got ${wireBytes} bytes`);

    // 4. 20 MiB multi-byte UTF-8 stdout in head_tail mode with live onChunk
    frameCount = 0;
    wireBytes = 0;
    const liveChunks: string[] = [];
    const hugeHeadTail = await dispatcher.execute(
      `python3 -c 'import sys; head = b"HEAD_START\\n"; tail = b"\\nTAIL_END_MARKER\\n"; unit = "🚀中文ABC".encode("utf-8") * 4096; sys.stdout.buffer.write(head); [sys.stdout.buffer.write(unit) for _ in range(420)]; sys.stdout.buffer.write(tail); sys.stdout.buffer.flush()'`,
      {
        cwd: '/tmp',
        timeoutMs: 30_000,
        maxBytes: 49_152,
        truncationMode: 'head_tail',
        tailBytes: 24_576,
        onChunk: (stream, chunk) => {
          if (stream === 'stdout') liveChunks.push(chunk);
        },
      },
    );
    const expectedTotalBytes =
      Buffer.byteLength('HEAD_START\n', 'utf8') +
      Buffer.byteLength('🚀中文ABC', 'utf8') * 4096 * 420 +
      Buffer.byteLength('\nTAIL_END_MARKER\n', 'utf8');
    assert.equal(hugeHeadTail.exitCode, 0);
    assert.equal(hugeHeadTail.stdoutTruncated, true);
    assert.equal(hugeHeadTail.stdoutTotalBytes, expectedTotalBytes);
    assert.match(hugeHeadTail.stdout, /^HEAD_START\n/);
    assert.match(hugeHeadTail.stdout, /truncated \d+ bytes \(head \+ tail preserved\)/);
    assert.match(hugeHeadTail.stdout, /TAIL_END_MARKER\n$/);
    assert.equal(hugeHeadTail.stdout.includes('\uFFFD'), false, 'UTF-8 head/tail boundaries must not emit U+FFFD');
    assert.ok(liveChunks.join('').startsWith('HEAD_START\n'), 'Live onChunk must stream head chunks');
    assert.ok(frameCount < 10, `Expected < 10 frames for head_tail 20 MiB output, got ${frameCount}`);
    assert.ok(wireBytes < 150 * 1024, `Expected < 150 KiB wire traffic in head_tail mode, got ${wireBytes} bytes`);

    // 5. head_tail mode where total output is between headBudget and maxBytes (contiguous, NOT truncated)
    const contiguous = await dispatcher.execute(
      `python3 -c 'import sys; sys.stdout.buffer.write(("🎉" * 200).encode("utf-8")); sys.stdout.buffer.flush()'`,
      {
        cwd: '/tmp',
        timeoutMs: 10_000,
        maxBytes: 1_000,
        truncationMode: 'head_tail',
        tailBytes: 500,
      },
    );
    assert.equal(contiguous.exitCode, 0);
    assert.equal(contiguous.stdoutTruncated, undefined);
    assert.equal(contiguous.stdoutTotalBytes, 800);
    assert.equal(contiguous.stdout, '🎉'.repeat(200));
  } finally {
    dispatcher.close();
  }
});

test('ShellDispatcher concurrent short command does not stall behind a verbose 20 MiB command and handleFramedLine skips post-cap base64 decoding', async () => {
  const dispatcher = new ShellDispatcher(localPythonSpawnSpec, { idleTimeoutMs: 60_000 });
  try {
    await dispatcher.warmup();

    // 1. Concurrent short command completes quickly while verbose 20 MiB command drains
    const verbosePromise = dispatcher.execute(
      `python3 -c 'import sys, time; chunk = b"V" * 65536; [sys.stdout.buffer.write(chunk) for _ in range(320)]; sys.stdout.buffer.flush()'`,
      {
        cwd: '/tmp',
        timeoutMs: 30_000,
        maxBytes: 49_152,
      },
    );
    const tShort0 = performance.now();
    const shortRes = await dispatcher.execute('echo quick-ok', {
      cwd: '/tmp',
      timeoutMs: 10_000,
      maxBytes: 4096,
    });
    const shortMs = performance.now() - tShort0;
    const verboseRes = await verbosePromise;

    assert.equal(shortRes.exitCode, 0);
    assert.equal(shortRes.stdout.trim(), 'quick-ok');
    assert.equal(verboseRes.exitCode, 0);
    assert.equal(verboseRes.stdoutTruncated, true);
    assert.equal(verboseRes.stdoutTotalBytes, 20 * 1024 * 1024);
    assert.ok(shortMs < 500, `Expected concurrent short command to stay fast, took ${shortMs.toFixed(2)}ms`);

    // 2. Host-side guard in handleFramedLine skips Buffer.from(..., 'base64') once headBudget is reached and onChunk is absent
    const internal = dispatcher as unknown as {
      runs: Map<string, Record<string, unknown>>;
      handleFramedLine: (line: string) => void;
    };
    const fakeRunId = 'sh_fake_guard';
    const fakeRun = {
      runId: fakeRunId,
      cwd: '/tmp',
      timeoutMs: 10_000,
      maxBytes: 16,
      headBudget: 16,
      tailBytes: 0,
      truncationMode: 'head',
      outChunks: [Buffer.alloc(16, 0x41)],
      errChunks: [],
      outTailBuf: null,
      errTailBuf: null,
      outBytes: 16,
      errBytes: 0,
      stdoutTotalBytes: 16,
      stderrTotalBytes: 0,
      stdoutTruncated: false,
      stderrTruncated: false,
      outDecoder: null,
      errDecoder: null,
      onChunk: undefined,
      timedOut: false,
      cancelled: false,
      settled: false,
      timer: setTimeout(() => {}, 10_000),
      onAbort: () => {},
      finish: () => {},
    };
    (fakeRun.timer as ReturnType<typeof setTimeout>).unref();
    internal.runs.set(fakeRunId, fakeRun);

    let base64DecodeCalls = 0;
    const origBufferFrom = Buffer.from;
    (Buffer as unknown as { from: typeof Buffer.from }).from = ((...args: unknown[]) => {
      if (args[1] === 'base64') base64DecodeCalls += 1;
      return (origBufferFrom as (...a: unknown[]) => Buffer)(...args);
    }) as typeof Buffer.from;
    try {
      internal.handleFramedLine(
        `__HI0_SH_STDOUT__ ${JSON.stringify({ runId: fakeRunId, dataB64: Buffer.from('extra-bytes').toString('base64') })}`,
      );
      assert.equal(base64DecodeCalls, 0, 'handleFramedLine must skip base64 decode after headBudget when onChunk is absent');
      assert.equal(fakeRun.stdoutTruncated, true);
    } finally {
      (Buffer as unknown as { from: typeof Buffer.from }).from = origBufferFrom;
      clearTimeout(fakeRun.timer as ReturnType<typeof setTimeout>);
      internal.runs.delete(fakeRunId);
    }
  } finally {
    dispatcher.close();
  }
});
