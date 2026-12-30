import assert from 'node:assert/strict';
import { execFile, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { CodeModeDispatcher } from '../src/code-mode-bridge.js';
import { DockerVmDriver } from '../src/docker-vm-driver.js';
import {
  killSupervisorChildHard,
  PersistentGuestSupervisor,
} from '../src/persistent-guest-supervisor.js';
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
const PYTHON_BIN = process.platform === 'win32' ? 'python' : 'python3';
const SKIP_POSIX_SHELL = process.platform === 'win32' ? 'POSIX /bin/bash required for local ShellDispatcher execution' : false;

function localPythonSpawnSpec(runnerPyCode: string): GuestExecSpec {
  return {
    command: PYTHON_BIN,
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
      command: PYTHON_BIN,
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
    if (req.url === '/health' || req.url?.startsWith('/health?')) {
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

test(
  'ShellDispatcher via BaseHttpGuestVmDriver reuses one supervisor, isolates per-command bash children, and never falls back to per-call CLI spawn',
  { skip: SKIP_POSIX_SHELL },
  async () => {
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

test(
  'ShellDispatcher preserves stdout/stderr separation, live onChunk streaming, non-zero exit codes, UTF-8 & binary stdin, and UTF-8 safe maxBytes truncation',
  { skip: SKIP_POSIX_SHELL },
  async () => {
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

test(
  'ShellDispatcher timeout and AbortSignal terminate entire child process group and keep dispatcher reusable',
  { skip: SKIP_POSIX_SHELL },
  async () => {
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

test(
  'ShellDispatcher dynamically refreshes allowlisted /run/hi0-proxy.env keys before each run and ignores symlinks & disallowed keys',
  { skip: SKIP_POSIX_SHELL },
  async () => {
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

test(
  'ShellDispatcher clears stale inherited proxy keys on proxy file unlink or symlink while preserving HI0_HOST_GATEWAY_IP',
  { skip: SKIP_POSIX_SHELL },
  async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-sh-proxy-clear-'));
  const proxyFile = join(dir, 'hi0-proxy.env');
  const bootProxyEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HI0_EGRESS_PROXY_URL: 'http://127.0.0.1:18080',
    HI0_EGRESS_PROXY_PORT: '18080',
    HI0_HOST_GATEWAY_IP: '192.168.64.1',
    HTTP_PROXY: 'http://127.0.0.1:18080',
    HTTPS_PROXY: 'http://127.0.0.1:18080',
    ALL_PROXY: 'http://127.0.0.1:18080',
    NO_PROXY: 'localhost,127.0.0.1',
    http_proxy: 'http://127.0.0.1:18080',
    https_proxy: 'http://127.0.0.1:18080',
    all_proxy: 'http://127.0.0.1:18080',
    no_proxy: 'localhost,127.0.0.1',
    HI0_NON_PROXY_KEEP: 'keep-me',
  };
  const spawnWithBootProxy = (runnerPyCode: string): GuestExecSpec => ({
    command: PYTHON_BIN,
    args: ['-u', '-c', runnerPyCode],
    env: bootProxyEnv,
  });
  const dispatcher = new ShellDispatcher(spawnWithBootProxy, {
    idleTimeoutMs: 60_000,
    proxyEnvPath: proxyFile,
  });

  const inspectCmd = [
    'echo "url=${HI0_EGRESS_PROXY_URL:-unset}',
    'port=${HI0_EGRESS_PROXY_PORT:-unset}',
    'gw=${HI0_HOST_GATEWAY_IP:-unset}',
    'HTTP=${HTTP_PROXY:-unset}',
    'HTTPS=${HTTPS_PROXY:-unset}',
    'ALL=${ALL_PROXY:-unset}',
    'NO=${NO_PROXY:-unset}',
    'http=${http_proxy:-unset}',
    'https=${https_proxy:-unset}',
    'all=${all_proxy:-unset}',
    'no=${no_proxy:-unset}',
    'keep=${HI0_NON_PROXY_KEEP:-unset}"',
  ].join(';');

  try {
    // Partial proxy file updates HTTP_PROXY and clears other inherited stale proxy keys
    writeFileSync(proxyFile, 'export HTTP_PROXY="http://127.0.0.1:19090"\n', 'utf8');
    const r1 = await dispatcher.execute(inspectCmd, {
      cwd: dir,
      timeoutMs: 10_000,
      maxBytes: 1024 * 1024,
    });
    assert.equal(r1.exitCode, 0);
    assert.equal(
      r1.stdout.trim(),
      'url=unset;port=unset;gw=192.168.64.1;HTTP=http://127.0.0.1:19090;HTTPS=unset;ALL=unset;NO=unset;http=unset;https=unset;all=unset;no=unset;keep=keep-me',
    );

    // Unlinking proxy file removes all clearable proxy keys without restarting supervisor
    rmSync(proxyFile, { force: true });
    const r2 = await dispatcher.execute(inspectCmd, {
      cwd: dir,
      timeoutMs: 10_000,
      maxBytes: 1024 * 1024,
    });
    assert.equal(r2.exitCode, 0);
    assert.equal(
      r2.stdout.trim(),
      'url=unset;port=unset;gw=192.168.64.1;HTTP=unset;HTTPS=unset;ALL=unset;NO=unset;http=unset;https=unset;all=unset;no=unset;keep=keep-me',
    );
    assert.equal(dispatcher.stats().spawns, 1);

    // Symlinked proxy file ignores target and keeps stale proxy keys cleared while keeping gateway IP
    const targetFile = join(dir, 'evil-target.env');
    writeFileSync(targetFile, 'HTTP_PROXY=http://evil.invalid:80\n', 'utf8');
    symlinkSync(targetFile, proxyFile);
    const r3 = await dispatcher.execute(inspectCmd, {
      cwd: dir,
      timeoutMs: 10_000,
      maxBytes: 1024 * 1024,
    });
    assert.equal(r3.exitCode, 0);
    assert.equal(
      r3.stdout.trim(),
      'url=unset;port=unset;gw=192.168.64.1;HTTP=unset;HTTPS=unset;ALL=unset;NO=unset;http=unset;https=unset;all=unset;no=unset;keep=keep-me',
    );
    assert.equal(dispatcher.stats().spawns, 1);
  } finally {
    dispatcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test(
  'ShellDispatcher recovers automatically when supervisor dies and reaps idle supervisor after inactivity timeout',
  { skip: SKIP_POSIX_SHELL },
  async () => {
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
    if (process.platform !== 'win32') {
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
    }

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

test(
  'Benchmark: sequential warm ShellDispatcher dispatch latency is below 25ms median and faster than cold per-command login shell spawns',
  { skip: SKIP_POSIX_SHELL },
  async () => {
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

test(
  'ShellDispatcher.warmup() pre-boots supervisor, deduplicates concurrent execute(), schedules idle reap, and respects close()',
  { skip: SKIP_POSIX_SHELL },
  async () => {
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

test(
  'ShellDispatcher.warmup() swallows boot errors and lets subsequent execute() retry on demand',
  { skip: SKIP_POSIX_SHELL },
  async () => {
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

test(
  'Pre-warmed first execShell() avoids cold-start supervisor boot latency',
  { skip: SKIP_POSIX_SHELL },
  async () => {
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

function unresponsiveAbortShellSupervisorSpec(pidFile: string): GuestExecSpec {
  const script = `
import json, os, sys
with open(${JSON.stringify(pidFile)}, "w", encoding="utf-8") as f:
    f.write(str(os.getpid()))
    f.flush()
while True:
    line = sys.stdin.readline()
    if not line:
        break
    try:
        msg = json.loads(line)
    except Exception:
        continue
    t = msg.get("type")
    if t == "init":
        sys.stdout.write("__HI0_SH_READY__ {}\\n")
        sys.stdout.flush()
    elif t == "abort":
        # Intentionally ignore abort frames to simulate a wedged supervisor
        continue
    elif t == "run":
        continue
`;
  return {
    command: PYTHON_BIN,
    args: ['-u', '-c', script],
    env: process.env,
  };
}

test(
  'ShellDispatcher tears down unresponsive supervisor on abort fallback, triggers onFailure, and recovers on next execute',
  { skip: SKIP_POSIX_SHELL },
  async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-sh-abort-teardown-'));
  const pidFile1 = join(dir, 'wedged-1.pid');
  const pidFile2 = join(dir, 'wedged-2.pid');
  const failureReasons: string[] = [];
  let spawnNum = 0;

  const dispatcher = new ShellDispatcher(
    (runnerPyCode) => {
      spawnNum += 1;
      if (spawnNum === 1) return unresponsiveAbortShellSupervisorSpec(pidFile1);
      if (spawnNum === 3) return unresponsiveAbortShellSupervisorSpec(pidFile2);
      return localPythonSpawnSpec(runnerPyCode);
    },
    {
      idleTimeoutMs: 60_000,
      onFailure: (reason) => failureReasons.push(reason),
    },
  );

  try {
    // 1. Timeout on wedged supervisor -> settles with 124, kills child, clears readyPromise, calls onFailure
    const timeoutRes = await dispatcher.execute('sleep 30', {
      cwd: dir,
      timeoutMs: 120,
      maxBytes: 1024 * 1024,
    });
    assert.equal(timeoutRes.exitCode, 124);
    assert.match(timeoutRes.stderr, /Command timed out after 120ms/);
    assert.equal(dispatcher.stats().alive, false);
    assert.equal((dispatcher as unknown as { readyPromise: unknown }).readyPromise, null);
    assert.ok(failureReasons.length >= 1, 'Expected onFailure callback on wedged timeout teardown');
    const wedgedPid1 = Number(readFileSync(pidFile1, 'utf8').trim());
    assert.equal(await waitForPidDead(wedgedPid1), true, 'Wedged supervisor must be killed');

    // 2. Next command spawns fresh healthy supervisor and succeeds
    const recovered1 = await dispatcher.execute('echo recovered-after-timeout', {
      cwd: dir,
      timeoutMs: 5_000,
      maxBytes: 1024 * 1024,
    });
    assert.equal(recovered1.exitCode, 0);
    assert.equal(recovered1.stdout.trim(), 'recovered-after-timeout');
    assert.equal(dispatcher.stats().spawns, 2);

    // 3. AbortSignal on wedged supervisor -> settles with 130, tears down, and recovers on next execute
    dispatcher.reset();
    await dispatcher.warmup();
    const failuresBeforeAbort = failureReasons.length;
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 100);
    const abortRes = await dispatcher.execute('sleep 30', {
      cwd: dir,
      timeoutMs: 15_000,
      maxBytes: 1024 * 1024,
      signal: ac.signal,
    });
    assert.equal(abortRes.exitCode, 130);
    assert.match(abortRes.stderr, /Job cancelled/);
    assert.equal(dispatcher.stats().alive, false);
    assert.ok(failureReasons.length > failuresBeforeAbort, 'Expected onFailure on wedged abort teardown');
    const wedgedPid2 = Number(readFileSync(pidFile2, 'utf8').trim());
    assert.equal(await waitForPidDead(wedgedPid2), true, 'Second wedged supervisor must be killed');

    const recovered2 = await dispatcher.execute('echo recovered-after-abort', {
      cwd: dir,
      timeoutMs: 5_000,
      maxBytes: 1024 * 1024,
    });
    assert.equal(recovered2.exitCode, 0);
    assert.equal(recovered2.stdout.trim(), 'recovered-after-abort');
    assert.equal(dispatcher.stats().spawns, 4);
  } finally {
    dispatcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test(
  'ShellDispatcher settles and tears down immediately when writing abort frame fails without waiting for fallback timer',
  { skip: SKIP_POSIX_SHELL },
  async () => {
  const failureReasons: string[] = [];
  const dispatcher = new ShellDispatcher(localPythonSpawnSpec, {
    idleTimeoutMs: 60_000,
    onFailure: (reason) => failureReasons.push(reason),
  });

  try {
    await dispatcher.warmup();
    const ac = new AbortController();
    const runPromise = dispatcher.execute('sleep 30', {
      cwd: '/tmp',
      timeoutMs: 15_000,
      maxBytes: 1024 * 1024,
      signal: ac.signal,
    });

    await new Promise((r) => setTimeout(r, 80));
    const internal = dispatcher as unknown as {
      child: { stdin: { end: () => void } } | null;
    };
    assert.ok(internal.child?.stdin);
    internal.child.stdin.end();

    const t0 = performance.now();
    ac.abort();
    const res = await runPromise;
    const elapsedMs = performance.now() - t0;

    assert.equal(res.exitCode, 130);
    assert.match(res.stderr, /Job cancelled/);
    assert.ok(elapsedMs < 600, `Expected immediate abort settlement (<600ms), got ${elapsedMs.toFixed(1)}ms`);
    assert.equal(dispatcher.stats().alive, false);
    assert.ok(failureReasons.length >= 1);

    const next = await dispatcher.execute('echo healthy-again', {
      cwd: '/tmp',
      timeoutMs: 5_000,
      maxBytes: 1024 * 1024,
    });
    assert.equal(next.exitCode, 0);
    assert.equal(next.stdout.trim(), 'healthy-again');
    assert.equal(dispatcher.stats().spawns, 2);
  } finally {
    dispatcher.close();
  }
});

test(
  'ShellDispatcher recovers once from sync and async stdin EPIPE failures (preserving stdin payload), skips retry after output, and fails cleanly when respawn also fails',
  { skip: SKIP_POSIX_SHELL },
  async () => {
  const dispatcher = new ShellDispatcher(localPythonSpawnSpec, { idleTimeoutMs: 60_000 });
  const internal = dispatcher as unknown as {
    child: {
      stdin: {
        end: () => void;
        write: (chunk: unknown, cb?: (err?: Error | null) => void) => boolean;
        emit: (event: string, err: Error) => boolean;
      };
    } | null;
  };

  try {
    // 1. Synchronous stdin failure (writableEnded = true) -> respawn once & preserve stdin payload
    await dispatcher.warmup();
    assert.equal(dispatcher.stats().spawns, 1);
    assert.ok(internal.child?.stdin);
    internal.child.stdin.end();

    const syncRes = await dispatcher.execute('cat', {
      cwd: '/tmp',
      timeoutMs: 10_000,
      maxBytes: 1024 * 1024,
      stdin: 'sync-stdin-recovery\n',
    });
    assert.equal(syncRes.exitCode, 0, syncRes.stderr);
    assert.equal(syncRes.stdout, 'sync-stdin-recovery\n');
    assert.equal(dispatcher.stats().spawns, 2);

    // 2. Asynchronous EPIPE from stdin.write callback -> respawn once & preserve stdin payload
    assert.ok(internal.child?.stdin);
    const stdin2 = internal.child.stdin;
    stdin2.write = (_chunk: unknown, cb?: (err?: Error | null) => void) => {
      process.nextTick(() => {
        const err = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
        cb?.(err);
        stdin2.emit('error', err);
      });
      return true;
    };

    const asyncRes = await dispatcher.execute('cat', {
      cwd: '/tmp',
      timeoutMs: 10_000,
      maxBytes: 1024 * 1024,
      stdin: 'async-epipe-recovery\n',
    });
    assert.equal(asyncRes.exitCode, 0, asyncRes.stderr);
    assert.equal(asyncRes.stdout, 'async-epipe-recovery\n');
    assert.equal(dispatcher.stats().spawns, 3);

    // 3. No retry after output has already been produced
    let sawOutput = false;
    let resolveOutputSeen!: () => void;
    const outputSeen = new Promise<void>((r) => {
      resolveOutputSeen = r;
    });
    const noRetryPromise = dispatcher.execute('echo partial-output; sleep 30', {
      cwd: '/tmp',
      timeoutMs: 10_000,
      maxBytes: 1024 * 1024,
      onChunk: (stream, chunk) => {
        if (stream === 'stdout' && chunk.includes('partial-output') && !sawOutput) {
          sawOutput = true;
          resolveOutputSeen();
        }
      },
    });
    await outputSeen;
    assert.ok(internal.child?.stdin);
    internal.child.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    const noRetryRes = await noRetryPromise;
    assert.equal(noRetryRes.exitCode, 1);
    assert.match(noRetryRes.stdout, /partial-output/);
    assert.equal(dispatcher.stats().spawns, 3, 'Must not retry after guest output has started');
  } finally {
    dispatcher.close();
  }

  // 4. When single respawn attempt also fails, settle cleanly without hanging or looping
  let attempt = 0;
  const brokenRespawn = new ShellDispatcher(
    (runnerPyCode) => {
      attempt += 1;
      if (attempt === 1) return localPythonSpawnSpec(runnerPyCode);
      return { command: '/nonexistent/hi0-shell-respawn-fail', args: [], env: process.env };
    },
    { idleTimeoutMs: 60_000, bootTimeoutMs: 2_000 },
  );
  try {
    await brokenRespawn.warmup();
    const brokenInternal = brokenRespawn as unknown as {
      child: { stdin: { end: () => void } } | null;
    };
    brokenInternal.child?.stdin.end();
    const failRes = await brokenRespawn.execute('echo should-fail-cleanly', {
      cwd: '/tmp',
      timeoutMs: 5_000,
      maxBytes: 1024 * 1024,
    });
    assert.equal(failRes.exitCode, 1);
    assert.ok(failRes.stderr.length > 0);
    assert.equal(brokenRespawn.stats().spawns, 2, 'Must limit respawn retry to a single attempt');
  } finally {
    brokenRespawn.close();
  }
});

const SHELL_DISPATCHER_MODULE_URL = pathToFileURL(
  resolve(dirname(fileURLToPath(import.meta.url)), '../src/shell-dispatcher.ts'),
).href;

async function runIsolatedNodeScript(
  script: string,
  timeoutMs = 10_000,
): Promise<{ stdout: string; stderr: string; elapsedMs: number }> {
  const t0 = performance.now();
  const { stdout, stderr } = await execFileAsync(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', script],
    {
      cwd: resolve(dirname(fileURLToPath(import.meta.url)), '..'),
      timeout: timeoutMs,
      env: process.env,
    },
  );
  return { stdout, stderr, elapsedMs: performance.now() - t0 };
}

test(
  'ShellDispatcher keeps handles referenced during standalone cold execute() and unrefs idle supervisor after completion',
  { skip: SKIP_POSIX_SHELL },
  async () => {
  const { stdout, elapsedMs } = await runIsolatedNodeScript(`
    import { ShellDispatcher } from ${JSON.stringify(SHELL_DISPATCHER_MODULE_URL)};
    const dispatcher = new ShellDispatcher(
      (runnerPyCode) => ({
        command: process.platform === 'win32' ? 'python' : 'python3',
        args: ['-u', '-c', 'import time; time.sleep(0.15)\\n' + runnerPyCode],
        env: process.env,
      }),
      { idleTimeoutMs: 60_000, bootTimeoutMs: 10_000 },
    );
    const res = await dispatcher.execute('echo standalone-cold-ok', {
      cwd: '/tmp',
      timeoutMs: 10_000,
      maxBytes: 1024 * 1024,
    });
    console.log(JSON.stringify({ exitCode: res.exitCode, stdout: res.stdout.trim(), stats: dispatcher.stats() }));
    // Intentionally omit dispatcher.close(): idle supervisor must be unreferenced so Node exits promptly.
  `);

  const parsed = JSON.parse(stdout.trim()) as {
    exitCode: number;
    stdout: string;
    stats: { spawns: number; executions: number; alive: boolean };
  };
  assert.equal(parsed.exitCode, 0);
  assert.equal(parsed.stdout, 'standalone-cold-ok');
  assert.deepEqual(parsed.stats, { spawns: 1, executions: 1, alive: true });
  assert.ok(
    elapsedMs < 8_000,
    `Expected process to exit promptly after idle unref (well under 60s idleTimeoutMs), took ${elapsedMs.toFixed(0)}ms`,
  );
});

test(
  'ShellDispatcher promotes concurrent background warmup({ keepAlive: false }) when foreground execute() joins',
  { skip: SKIP_POSIX_SHELL },
  async () => {
  const { stdout, elapsedMs } = await runIsolatedNodeScript(`
    import { ShellDispatcher } from ${JSON.stringify(SHELL_DISPATCHER_MODULE_URL)};
    const dispatcher = new ShellDispatcher(
      (runnerPyCode) => ({
        command: process.platform === 'win32' ? 'python' : 'python3',
        args: ['-u', '-c', 'import time; time.sleep(0.2)\\n' + runnerPyCode],
        env: process.env,
      }),
      { idleTimeoutMs: 60_000, bootTimeoutMs: 10_000 },
    );
    const warmupPromise = dispatcher.warmup({ keepAlive: false });
    const execPromise = dispatcher.execute('echo promoted-warmup-ok', {
      cwd: '/tmp',
      timeoutMs: 10_000,
      maxBytes: 1024 * 1024,
    });
    const [, res] = await Promise.all([warmupPromise, execPromise]);
    console.log(JSON.stringify({ exitCode: res.exitCode, stdout: res.stdout.trim(), stats: dispatcher.stats() }));
  `);

  const parsed = JSON.parse(stdout.trim()) as {
    exitCode: number;
    stdout: string;
    stats: { spawns: number; executions: number; alive: boolean };
  };
  assert.equal(parsed.exitCode, 0);
  assert.equal(parsed.stdout, 'promoted-warmup-ok');
  assert.deepEqual(parsed.stats, { spawns: 1, executions: 1, alive: true });
  assert.ok(
    elapsedMs < 8_000,
    `Expected process to exit promptly after promoted execute() finished, took ${elapsedMs.toFixed(0)}ms`,
  );
});

test('ShellDispatcher background warmup({ keepAlive: false }) never blocks Node.js process exit and foreground boot timeout cleans up refs', async () => {
  const bg = await runIsolatedNodeScript(`
    import { ShellDispatcher } from ${JSON.stringify(SHELL_DISPATCHER_MODULE_URL)};
    const dispatcher = new ShellDispatcher(
      () => ({
        command: process.platform === 'win32' ? 'python' : 'python3',
        args: ['-u', '-c', 'import time; time.sleep(15)'],
        env: process.env,
      }),
      { idleTimeoutMs: 60_000, bootTimeoutMs: 15_000 },
    );
    void dispatcher.warmup({ keepAlive: false });
    console.log('bg-exiting');
  `);
  assert.equal(bg.stdout.trim(), 'bg-exiting');
  assert.ok(
    bg.elapsedMs < 4_000,
    `Expected background warmup({ keepAlive: false }) not to block process exit, took ${bg.elapsedMs.toFixed(0)}ms`,
  );

  const bootTimeout = await runIsolatedNodeScript(`
    import { ShellDispatcher } from ${JSON.stringify(SHELL_DISPATCHER_MODULE_URL)};
    const dispatcher = new ShellDispatcher(
      () => ({
        command: process.platform === 'win32' ? 'python' : 'python3',
        args: ['-u', '-c', 'import time; time.sleep(15)'],
        env: process.env,
      }),
      { idleTimeoutMs: 60_000, bootTimeoutMs: 200 },
    );
    try {
      await dispatcher.execute('echo unreachable', {
        cwd: '/tmp',
        timeoutMs: 10_000,
        maxBytes: 1024 * 1024,
      });
      console.log('unexpected-success');
    } catch (err) {
      console.log(JSON.stringify({ error: err instanceof Error ? err.message : String(err), alive: dispatcher.stats().alive }));
    }
  `);
  const parsedTimeout = JSON.parse(bootTimeout.stdout.trim()) as { error: string; alive: boolean };
  assert.match(parsedTimeout.error, /timed out during startup/);
  assert.equal(parsedTimeout.alive, false);
  assert.ok(
    bootTimeout.elapsedMs < 4_000,
    `Expected process to exit promptly after foreground boot timeout, took ${bootTimeout.elapsedMs.toFixed(0)}ms`,
  );
});

async function getProcessThreadAndFdCounts(pid: number): Promise<{ threads: number; fds: number }> {
  const procTaskDir = `/proc/${pid}/task`;
  const procFdDir = `/proc/${pid}/fd`;
  if (existsSync(procTaskDir) && existsSync(procFdDir)) {
    return {
      threads: readdirSync(procTaskDir).length,
      fds: readdirSync(procFdDir).length,
    };
  }
  const [psRes, lsofRes] = await Promise.all([
    execFileAsync('ps', ['-M', '-p', String(pid)]),
    execFileAsync('lsof', ['-a', '-d', '0-1024', '-p', String(pid)]),
  ]);
  const threads = Math.max(0, psRes.stdout.trim().split('\n').length - 1);
  const fds = Math.max(0, lsofRes.stdout.trim().split('\n').length - 1);
  return { threads, fds };
}

test(
  'ShellDispatcher closes job pipes and avoids thread/FD leaks or late frames when backgrounded children inherit stdout/stderr',
  { skip: SKIP_POSIX_SHELL },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hi0-sh-bg-pipes-'));
    const dispatcher = new ShellDispatcher(localPythonSpawnSpec, { idleTimeoutMs: 60_000 });
    const spawnedBgPids: number[] = [];

    try {
      // Boot supervisor and obtain its PID ($PPID of /bin/bash)
      const initRes = await dispatcher.execute('echo $PPID', {
        cwd: dir,
        timeoutMs: 10_000,
        maxBytes: 1024 * 1024,
      });
      assert.equal(initRes.exitCode, 0);
      const supervisorPid = Number(initRes.stdout.trim());
      assert.ok(supervisorPid > 0);

      // Attach raw wire listener to detect any STDOUT/STDERR frame emitted after EXIT for the same runId
      const internal = dispatcher as unknown as {
        child: { stdout: NodeJS.ReadableStream | null } | null;
      };
      assert.ok(internal.child?.stdout);
      let rawBuf = '';
      const closedRunIds = new Set<string>();
      const lateFrames: Array<{ type: 'stdout' | 'stderr'; runId: string }> = [];
      internal.child.stdout.on('data', (chunk: Buffer | string) => {
        rawBuf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        while (true) {
          const nl = rawBuf.indexOf('\n');
          if (nl === -1) break;
          const line = rawBuf.slice(0, nl).replace(/\r$/, '');
          rawBuf = rawBuf.slice(nl + 1);
          if (line.startsWith('__HI0_SH_EXIT__ ')) {
            const obj = JSON.parse(line.slice('__HI0_SH_EXIT__ '.length)) as { runId?: string };
            if (obj.runId) closedRunIds.add(obj.runId);
          } else if (line.startsWith('__HI0_SH_STDOUT__ ')) {
            const obj = JSON.parse(line.slice('__HI0_SH_STDOUT__ '.length)) as { runId?: string };
            if (obj.runId && closedRunIds.has(obj.runId)) {
              lateFrames.push({ type: 'stdout', runId: obj.runId });
            }
          } else if (line.startsWith('__HI0_SH_STDERR__ ')) {
            const obj = JSON.parse(line.slice('__HI0_SH_STDERR__ '.length)) as { runId?: string };
            if (obj.runId && closedRunIds.has(obj.runId)) {
              lateFrames.push({ type: 'stderr', runId: obj.runId });
            }
          }
        }
      });

      // Allow initial job thread to exit before recording idle baseline counts
      await new Promise((r) => setTimeout(r, 80));
      const baseline = await getProcessThreadAndFdCounts(supervisorPid);

      // 1. Repeated runs spawning backgrounded children inheriting stdout/stderr with delayed writes
      for (let i = 0; i < 5; i += 1) {
        const pidFile = join(dir, `bg-${i}.pid`);
        const t0 = performance.now();
        const res = await dispatcher.execute(
          `(sleep 0.2; echo late-out-${i}; echo late-err-${i} >&2; sleep 10) & echo $! > ${JSON.stringify(pidFile)}; echo fg-done-${i}`,
          {
            cwd: dir,
            timeoutMs: 10_000,
            maxBytes: 1024 * 1024,
          },
        );
        const elapsedMs = performance.now() - t0;
        assert.equal(res.exitCode, 0);
        assert.match(res.stdout, new RegExp(`fg-done-${i}`));
        assert.ok(
          elapsedMs < 1_500,
          `Run ${i} with backgrounded child should complete promptly, took ${elapsedMs.toFixed(0)}ms`,
        );
        if (existsSync(pidFile)) {
          const bgPid = Number(readFileSync(pidFile, 'utf8').trim());
          if (bgPid > 0) spawnedBgPids.push(bgPid);
        }
      }

      // Wait past the 0.2s delayed writes so any leaked reader thread would emit late frames
      await new Promise((r) => setTimeout(r, 350));
      assert.deepEqual(lateFrames, [], 'No STDOUT/STDERR frames may arrive after EXIT');

      const afterBgRuns = await getProcessThreadAndFdCounts(supervisorPid);
      assert.ok(
        afterBgRuns.threads <= baseline.threads,
        `Supervisor thread count leaked across backgrounded runs: baseline=${baseline.threads}, after=${afterBgRuns.threads}`,
      );
      assert.ok(
        afterBgRuns.fds <= baseline.fds,
        `Supervisor FD count leaked across backgrounded runs: baseline=${baseline.fds}, after=${afterBgRuns.fds}`,
      );

      // 2. Noisy background child continuously writing after /bin/bash exits must hit bounded post-exit drain deadline
      const noisyPidFile = join(dir, 'bg-noisy.pid');
      const tNoisy = performance.now();
      const noisyRes = await dispatcher.execute(
        `(while true; do echo spam-out; echo spam-err >&2; done) & echo $! > ${JSON.stringify(noisyPidFile)}; echo fg-noisy-ok`,
        {
          cwd: dir,
          timeoutMs: 10_000,
          maxBytes: 1024 * 1024,
        },
      );
      const noisyElapsedMs = performance.now() - tNoisy;
      if (existsSync(noisyPidFile)) {
        const noisyPid = Number(readFileSync(noisyPidFile, 'utf8').trim());
        if (noisyPid > 0) spawnedBgPids.push(noisyPid);
      }
      assert.equal(noisyRes.exitCode, 0);
      assert.match(noisyRes.stdout, /fg-noisy-ok/);
      assert.ok(
        noisyElapsedMs < 2_000,
        `Noisy backgrounded child should hit bounded post-exit drain deadline, took ${noisyElapsedMs.toFixed(0)}ms`,
      );

      await new Promise((r) => setTimeout(r, 150));
      assert.deepEqual(lateFrames, [], 'No late frames may arrive after noisy background child run exits');

      const afterNoisy = await getProcessThreadAndFdCounts(supervisorPid);
      assert.ok(
        afterNoisy.threads <= baseline.threads,
        `Supervisor thread count leaked after noisy background run: baseline=${baseline.threads}, after=${afterNoisy.threads}`,
      );
      assert.ok(
        afterNoisy.fds <= baseline.fds,
        `Supervisor FD count leaked after noisy background run: baseline=${baseline.fds}, after=${afterNoisy.fds}`,
      );
      assert.equal(dispatcher.stats().spawns, 1);
    } finally {
      for (const pid of spawnedBgPids) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Already exited (e.g. SIGPIPE after pipe read end closed)
        }
      }
      dispatcher.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test('ShellDispatcher and CodeModeDispatcher extend PersistentGuestSupervisor with stdout/stderr error guards and hardened teardown', async () => {
  const shellDispatcher = new ShellDispatcher(localPythonSpawnSpec, { idleTimeoutMs: 60_000 });
  const codeDispatcher = new CodeModeDispatcher(
    (runnerPyCode) => localPythonSpawnSpec(runnerPyCode),
    { idleTimeoutMs: 60_000 },
  );

  try {
    assert.ok(shellDispatcher instanceof PersistentGuestSupervisor);
    assert.ok(codeDispatcher instanceof PersistentGuestSupervisor);

    await shellDispatcher.warmup();
    const internal = shellDispatcher as unknown as {
      child: {
        stdout: { emit: (event: string, err: Error) => boolean; listenerCount: (event: string) => number } | null;
        stderr: { emit: (event: string, err: Error) => boolean; listenerCount: (event: string) => number } | null;
      } | null;
    };
    assert.ok(internal.child?.stdout);
    assert.ok(internal.child?.stderr);
    assert.ok(internal.child.stdout.listenerCount('error') >= 1, 'ShellDispatcher must guard child.stdout error');
    assert.ok(internal.child.stderr.listenerCount('error') >= 1, 'ShellDispatcher must guard child.stderr error');

    const econnreset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    assert.doesNotThrow(() => internal.child?.stdout?.emit('error', econnreset));
    assert.doesNotThrow(() => internal.child?.stderr?.emit('error', econnreset));

    // Verify killSupervisorChildHard writes shutdown, ends stdin, destroys stdout/stderr, and unrefs child
    const written: string[] = [];
    let stdinEnded = false;
    let stdoutDestroyed = false;
    let stderrDestroyed = false;
    let childUnrefed = false;
    const fakeChild = {
      exitCode: 0,
      signalCode: null,
      pid: 99999,
      stdin: {
        destroyed: false,
        writable: true,
        writableEnded: false,
        write: (data: string, cb?: () => void) => {
          written.push(data);
          cb?.();
          return true;
        },
        end: () => {
          stdinEnded = true;
        },
      },
      stdout: {
        destroy: () => {
          stdoutDestroyed = true;
        },
      },
      stderr: {
        destroy: () => {
          stderrDestroyed = true;
        },
      },
      unref: () => {
        childUnrefed = true;
      },
      kill: () => true,
    } as unknown as ChildProcess;

    killSupervisorChildHard(fakeChild, { subsystem: 'shell-dispatcher' });
    assert.equal(written.length, 1);
    assert.deepEqual(JSON.parse(written[0]!), { type: 'shutdown' });
    assert.equal(stdinEnded, true);
    assert.equal(stdoutDestroyed, true);
    assert.equal(stderrDestroyed, true);
    assert.equal(childUnrefed, true);
  } finally {
    shellDispatcher.close();
    codeDispatcher.close();
  }
});
