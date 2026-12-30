import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AppleContainerVmDriver, type GuestExecSpec } from '../src/vm-driver.js';

class TestExecAppleDriver extends AppleContainerVmDriver {
  protected override buildShellExecSpec(command: string, _cwd: string): GuestExecSpec {
    return {
      command: process.execPath,
      args: ['-e', command],
      env: process.env,
    };
  }
}

async function startFakeGuestLauncher(): Promise<{
  server: Server;
  port: number;
  close: () => Promise<void>;
}> {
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

test('execShell: times out long-running command with exitCode 124 and timeout message', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-exec-timeout-'));
  try {
    const vm = new TestExecAppleDriver({ baseDataDir: dir });
    const started = Date.now();
    const res = await vm.execShell('setTimeout(() => {}, 15000);', {
      timeoutMs: 500,
    });
    const elapsed = Date.now() - started;
    assert.equal(res.exitCode, 124);
    assert.match(res.stderr, /Command timed out after 500ms/);
    assert.ok(elapsed < 5000, `Expected prompt timeout, took ${elapsed}ms`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('execShell: cancels running command via AbortSignal with exitCode 130', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-exec-abort-'));
  try {
    const vm = new TestExecAppleDriver({ baseDataDir: dir });
    const controller = new AbortController();
    const chunks: string[] = [];
    const res = await vm.execShell('console.log("STARTED"); setTimeout(() => {}, 15000);', {
      timeoutMs: 10_000,
      signal: controller.signal,
      onChunk: (stream, chunk) => {
        if (stream === 'stdout') {
          chunks.push(chunk);
          if (chunks.join('').includes('STARTED') && !controller.signal.aborted) {
            controller.abort();
          }
        }
      },
    });
    assert.equal(res.exitCode, 130);
    assert.match(res.stderr, /Job cancelled/);
    assert.match(res.stdout, /STARTED/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('execShell: handles already-aborted AbortSignal immediately with exitCode 130', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-exec-preabort-'));
  try {
    const vm = new TestExecAppleDriver({ baseDataDir: dir });
    const controller = new AbortController();
    controller.abort();
    const res = await vm.execShell('setTimeout(() => {}, 15000);', {
      timeoutMs: 10_000,
      signal: controller.signal,
    });
    assert.equal(res.exitCode, 130);
    assert.match(res.stderr, /Job cancelled/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test(
  'execShell: escalates to SIGKILL when child ignores SIGTERM',
  { skip: process.platform === 'win32' },
  async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-exec-sigkill-'));
  try {
    const vm = new TestExecAppleDriver({ baseDataDir: dir });
    const controller = new AbortController();
    let sawReady = false;
    const started = Date.now();
    const res = await vm.execShell(
      'process.on("SIGTERM", () => { process.stderr.write("IGNORED_TERM\\n"); }); console.log("TRAPPED"); setTimeout(() => {}, 30000);',
      {
        timeoutMs: 10_000,
        signal: controller.signal,
        onChunk: (stream, chunk) => {
          if (stream === 'stdout' && chunk.includes('TRAPPED') && !sawReady) {
            sawReady = true;
            controller.abort();
          }
        },
      },
    );
    const elapsed = Date.now() - started;
    assert.equal(res.exitCode, 130);
    assert.match(res.stderr, /IGNORED_TERM/);
    assert.match(res.stderr, /Job cancelled/);
    assert.ok(elapsed < 8000, `Expected SIGKILL escalation to finish promptly, took ${elapsed}ms`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('execShell: pipes stdin and enforces maxBytes truncation flag', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-exec-stdin-'));
  try {
    const vm = new TestExecAppleDriver({ baseDataDir: dir });
    const res = await vm.execShell(
      'const fs = require("node:fs"); const inp = fs.readFileSync(0, "utf8"); process.stdout.write(inp.repeat(20));',
      {
        stdin: 'hello-hi0-',
        maxBytes: 32,
        timeoutMs: 5_000,
      },
    );
    assert.equal(res.exitCode, 0);
    assert.equal(res.stdoutTruncated, true);
    assert.equal(Buffer.byteLength(res.stdout, 'utf8'), 32);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('BaseOciContainerVmDriver: VirtioFS .hi0-mount-id matching reuses container, mismatch or read error recreates it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-mount-id-'));
  const launcher = await startFakeGuestLauncher();
  try {
    const displayPort = 48180;
    const launcherPort = launcher.port;
    const audioPort = 48182;
    const vmName = 'hi0-mount-test';
    const runningListJson = JSON.stringify([
      {
        id: vmName,
        status: 'running',
        configuration: {
          id: vmName,
          publishedPorts: [
            { hostPort: displayPort, containerPort: 48080 },
            { hostPort: launcherPort, containerPort: 48081 },
            { hostPort: audioPort, containerPort: 48082 },
          ],
        },
      },
    ]);

    // 1. Matching .hi0-mount-id on both /opt/hi0-apps and /workspace/.hi0 -> reuses running container without stop/delete/run
    const matchCalls: string[][] = [];
    const vmMatch = new AppleContainerVmDriver({
      baseDataDir: dir,
      vmName,
      displayPort,
      launcherPort,
      audioPort,
      execContainer: async (args) => {
        matchCalls.push([...args]);
        if (args[0] === 'system' && args[1] === 'status') return 'running';
        if (args[0] === 'list') return runningListJson;
        if (args[0] === 'exec' && args.includes('/opt/hi0-apps/.hi0-mount-id')) {
          return 'mount-id-abc\n';
        }
        if (args[0] === 'exec' && args.includes('/workspace/.hi0/.hi0-mount-id')) {
          return 'ws-mount-id-xyz\n';
        }
        return '';
      },
    });
    vmMatch.applyNetworkEgressPolicy = async (policy) => ({
      ok: true,
      firewallActive: true,
      mode: policy.mode,
      allowedDomains: policy.allowedDomains,
      appliedAt: Date.now(),
    });
    vmMatch.ensureHostDirs();
    assert.equal(existsSync(join(vmMatch.workspaceDir, '.hi0', '.hi0-mount-id')), true);
    writeFileSync(join(vmMatch.appsDir, '.hi0-mount-id'), 'mount-id-abc\n', 'utf8');
    writeFileSync(join(vmMatch.workspaceDir, '.hi0', '.hi0-mount-id'), 'ws-mount-id-xyz\n', 'utf8');
    writeFileSync(
      join(dir, '.container-config-fingerprint.json'),
      JSON.stringify({
        version: 1,
        runtime: vmMatch.runtime,
        vmName: vmMatch.vmName,
        fingerprint: vmMatch.computeContainerConfigFingerprint(),
      }),
      'utf8',
    );

    const matchStatus = await vmMatch.ensureRunning();
    assert.equal(matchStatus.vmRunning, true);
    assert.equal(matchCalls.some((c) => c[0] === 'stop'), false);
    assert.equal(matchCalls.some((c) => c[0] === 'delete'), false);
    assert.equal(matchCalls.some((c) => c[0] === 'run'), false);

    // 2. Mismatched /opt/hi0-apps/.hi0-mount-id -> stops, deletes, and recreates container
    const mismatchCalls: string[][] = [];
    const vmMismatch = new AppleContainerVmDriver({
      baseDataDir: dir,
      vmName,
      displayPort,
      launcherPort,
      audioPort,
      execContainer: async (args) => {
        mismatchCalls.push([...args]);
        if (args[0] === 'system' && args[1] === 'status') return 'running';
        if (args[0] === 'list') return runningListJson;
        if (args[0] === 'exec' && args.includes('/opt/hi0-apps/.hi0-mount-id')) {
          return 'stale-mount-id-999\n';
        }
        return '';
      },
    });
    vmMismatch.applyNetworkEgressPolicy = async (policy) => ({
      ok: true,
      firewallActive: true,
      mode: policy.mode,
      allowedDomains: policy.allowedDomains,
      appliedAt: Date.now(),
    });

    await vmMismatch.ensureRunning();
    assert.ok(mismatchCalls.some((c) => c[0] === 'stop' && c.includes(vmName)));
    assert.ok(mismatchCalls.some((c) => c[0] === 'delete' && c.includes(vmName)));
    assert.ok(mismatchCalls.some((c) => c[0] === 'run'));

    // 3. Guest cat failure on /opt/hi0-apps/.hi0-mount-id -> treated as mismatch and recreates container
    const errorCalls: string[][] = [];
    const vmErr = new AppleContainerVmDriver({
      baseDataDir: dir,
      vmName,
      displayPort,
      launcherPort,
      audioPort,
      execContainer: async (args) => {
        errorCalls.push([...args]);
        if (args[0] === 'system' && args[1] === 'status') return 'running';
        if (args[0] === 'list') return runningListJson;
        if (args[0] === 'exec' && args.includes('/opt/hi0-apps/.hi0-mount-id')) {
          throw new Error('virtiofs stale file handle');
        }
        return '';
      },
    });
    vmErr.applyNetworkEgressPolicy = async (policy) => ({
      ok: true,
      firewallActive: true,
      mode: policy.mode,
      allowedDomains: policy.allowedDomains,
      appliedAt: Date.now(),
    });

    await vmErr.ensureRunning();
    assert.ok(errorCalls.some((c) => c[0] === 'stop' && c.includes(vmName)));
    assert.ok(errorCalls.some((c) => c[0] === 'delete' && c.includes(vmName)));
    assert.ok(errorCalls.some((c) => c[0] === 'run'));

    // 4. Matching /opt/hi0-apps mount-id, but STALE /workspace/.hi0/.hi0-mount-id -> stops, deletes, and recreates container
    const wsMismatchCalls: string[][] = [];
    const vmWsMismatch = new AppleContainerVmDriver({
      baseDataDir: dir,
      vmName,
      displayPort,
      launcherPort,
      execContainer: async (args) => {
        wsMismatchCalls.push([...args]);
        if (args[0] === 'system' && args[1] === 'status') return 'running';
        if (args[0] === 'list') return runningListJson;
        if (args[0] === 'exec' && args.includes('/opt/hi0-apps/.hi0-mount-id')) {
          return 'mount-id-abc\n';
        }
        if (args[0] === 'exec' && args.includes('/workspace/.hi0/.hi0-mount-id')) {
          return 'stale-unlinked-workspace-id\n';
        }
        return '';
      },
    });
    vmWsMismatch.applyNetworkEgressPolicy = async (policy) => ({
      ok: true,
      firewallActive: true,
      mode: policy.mode,
      allowedDomains: policy.allowedDomains,
      appliedAt: Date.now(),
    });

    await vmWsMismatch.ensureRunning();
    assert.ok(wsMismatchCalls.some((c) => c[0] === 'stop' && c.includes(vmName)));
    assert.ok(wsMismatchCalls.some((c) => c[0] === 'delete' && c.includes(vmName)));
    assert.ok(wsMismatchCalls.some((c) => c[0] === 'run'));

    // 5. Missing /workspace/.hi0/.hi0-mount-id in guest (ENOENT on unlinked virtiofs dir) -> recreates container AND creates host sentinel if absent
    rmSync(join(vmMatch.workspaceDir, '.hi0', '.hi0-mount-id'), { force: true });
    const wsMissingCalls: string[][] = [];
    const vmWsMissing = new AppleContainerVmDriver({
      baseDataDir: dir,
      vmName,
      displayPort,
      launcherPort,
      execContainer: async (args) => {
        wsMissingCalls.push([...args]);
        if (args[0] === 'system' && args[1] === 'status') return 'running';
        if (args[0] === 'list') return runningListJson;
        if (args[0] === 'exec' && args.includes('/opt/hi0-apps/.hi0-mount-id')) {
          return 'mount-id-abc\n';
        }
        if (args[0] === 'exec' && args.includes('/workspace/.hi0/.hi0-mount-id')) {
          throw new Error('cat: /workspace/.hi0/.hi0-mount-id: No such file or directory');
        }
        return '';
      },
    });
    vmWsMissing.applyNetworkEgressPolicy = async (policy) => ({
      ok: true,
      firewallActive: true,
      mode: policy.mode,
      allowedDomains: policy.allowedDomains,
      appliedAt: Date.now(),
    });

    await vmWsMissing.ensureRunning();
    assert.equal(existsSync(join(vmWsMissing.workspaceDir, '.hi0', '.hi0-mount-id')), true);
    assert.ok(wsMissingCalls.some((c) => c[0] === 'stop' && c.includes(vmName)));
    assert.ok(wsMissingCalls.some((c) => c[0] === 'delete' && c.includes(vmName)));
    assert.ok(wsMissingCalls.some((c) => c[0] === 'run'));
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AppleContainerVmDriver.ensureSystemStarted: handles localMode, already-running, preinstalled kernel, and mirror fallback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-sys-start-'));
  const fakeHome = join(dir, 'home');
  mkdirSync(fakeHome, { recursive: true });
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const prevFetch = globalThis.fetch;

  try {
    // 1. localMode -> zero CLI calls
    const localCalls: string[][] = [];
    const vmLocal = new AppleContainerVmDriver({
      baseDataDir: dir,
      localMode: true,
      execContainer: async (args) => {
        localCalls.push([...args]);
        return '';
      },
    });
    await vmLocal.ensureSystemStarted();
    assert.equal(localCalls.length, 0);

    // 2. system status succeeds -> does not invoke system start
    const runningCalls: string[][] = [];
    const vmRunning = new AppleContainerVmDriver({
      baseDataDir: dir,
      execContainer: async (args) => {
        runningCalls.push([...args]);
        return 'apiserver is running';
      },
    });
    await vmRunning.ensureSystemStarted();
    assert.deepEqual(runningCalls, [['system', 'status']]);

    // 3. system status fails + preinstalled kernel exists -> uses --disable-kernel-install
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;
    const kernelDir = join(fakeHome, 'Library', 'Application Support', 'com.apple.container', 'kernels');
    mkdirSync(kernelDir, { recursive: true });
    writeFileSync(join(kernelDir, 'default.kernel-arm64'), 'stub-kernel');
    assert.equal(existsSync(join(kernelDir, 'default.kernel-arm64')), true);

    const preinstalledCalls: string[][] = [];
    const vmPreinstalled = new AppleContainerVmDriver({
      baseDataDir: dir,
      execContainer: async (args) => {
        preinstalledCalls.push([...args]);
        if (args[0] === 'system' && args[1] === 'status') {
          throw new Error('not running');
        }
        return 'started';
      },
    });
    await vmPreinstalled.ensureSystemStarted();
    assert.deepEqual(preinstalledCalls, [
      ['system', 'status'],
      ['system', 'start', '--disable-kernel-install'],
    ]);

    // 4. system status fails + no kernel + offline mirror -> falls back to --enable-kernel-install
    rmSync(join(kernelDir, 'default.kernel-arm64'), { force: true });
    globalThis.fetch = (async () => {
      throw new Error('offline mirror stub');
    }) as typeof fetch;

    const fallbackCalls: string[][] = [];
    const vmFallback = new AppleContainerVmDriver({
      baseDataDir: dir,
      execContainer: async (args) => {
        fallbackCalls.push([...args]);
        if (args[0] === 'system' && args[1] === 'status') {
          throw new Error('not running');
        }
        return 'started';
      },
    });
    await vmFallback.ensureSystemStarted();
    assert.deepEqual(fallbackCalls, [
      ['system', 'status'],
      ['system', 'start', '--enable-kernel-install'],
    ]);
  } finally {
    if (prevHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = prevHome;
    }
    if (prevUserProfile === undefined) {
      delete process.env.USERPROFILE;
    } else {
      process.env.USERPROFILE = prevUserProfile;
    }
    globalThis.fetch = prevFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AppleContainerVmDriver.inspectRunningMappedPorts: parses JSON shapes and rejects incomplete or non-running entries', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-mapped-ports-'));
  try {
    // 1. localMode returns configured ports directly
    const vmLocal = new AppleContainerVmDriver({
      baseDataDir: dir,
      localMode: true,
      displayPort: 49080,
      launcherPort: 49081,
    });
    assert.deepEqual(await vmLocal.inspectRunningMappedPorts(), {
      displayPort: 49080,
      launcherPort: 49081,
      audioPort: 48082,
    });

    // 2. Top-level id + string status='running'
    const vmStringStatus = new AppleContainerVmDriver({
      baseDataDir: dir,
      vmName: 'hi0-test-vm',
      execContainer: async () =>
        JSON.stringify([
          {
            id: 'other-vm',
            status: 'running',
            configuration: {
              publishedPorts: [
                { hostPort: 11111, containerPort: 48080 },
                { hostPort: 11112, containerPort: 48081 },
              ],
            },
          },
          {
            id: 'hi0-test-vm',
            status: 'running',
            configuration: {
              publishedPorts: [
                { hostPort: 48280, containerPort: 48080 },
                { hostPort: 48281, containerPort: 48081 },
              ],
            },
          },
        ]),
    });
    assert.deepEqual(await vmStringStatus.inspectRunningMappedPorts(), {
      displayPort: 48280,
      launcherPort: 48281,
    });

    // 3. configuration.id + object status={ state: 'running' }
    const vmObjectStatus = new AppleContainerVmDriver({
      baseDataDir: dir,
      vmName: 'hi0-test-vm',
      execContainer: async () =>
        JSON.stringify([
          {
            status: { state: 'running' },
            configuration: {
              id: 'hi0-test-vm',
              publishedPorts: [
                { hostPort: 48380, containerPort: 48080 },
                { hostPort: 48381, containerPort: 48081 },
              ],
            },
          },
        ]),
    });
    assert.deepEqual(await vmObjectStatus.inspectRunningMappedPorts(), {
      displayPort: 48380,
      launcherPort: 48381,
    });

    // 4. Stopped container, missing launcher port, invalid JSON, and CLI failure -> null
    const negativePayloads: Array<() => Promise<string>> = [
      async () =>
        JSON.stringify([
          {
            id: 'hi0-test-vm',
            status: 'stopped',
            configuration: {
              publishedPorts: [
                { hostPort: 48380, containerPort: 48080 },
                { hostPort: 48381, containerPort: 48081 },
              ],
            },
          },
        ]),
      async () =>
        JSON.stringify([
          {
            id: 'hi0-test-vm',
            status: 'running',
            configuration: {
              publishedPorts: [{ hostPort: 48380, containerPort: 48080 }],
            },
          },
        ]),
      async () =>
        JSON.stringify([
          {
            id: 'hi0-test-vm',
            status: 'running',
            configuration: {
              publishedPorts: [
                { hostPort: 0, containerPort: 48080 },
                { hostPort: 48381, containerPort: 48081 },
              ],
            },
          },
        ]),
      async () => '{not-valid-json',
      async () => {
        throw new Error('container CLI unavailable');
      },
    ];

    for (const execContainer of negativePayloads) {
      const vm = new AppleContainerVmDriver({
        baseDataDir: dir,
        vmName: 'hi0-test-vm',
        execContainer,
      });
      assert.equal(await vm.inspectRunningMappedPorts(), null);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('BaseHttpGuestVmDriver: setLinkedFolders and setWorkspaceDir roll back on CLI failure and succeed on retry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-mount-rollback-'));
  const launcher = await startFakeGuestLauncher();
  try {
    const spaceA = join(dir, 'space-a');
    const spaceB = join(dir, 'space-b');
    const extraFolder = join(dir, 'extra-proj');
    mkdirSync(spaceA, { recursive: true });
    mkdirSync(spaceB, { recursive: true });
    mkdirSync(extraFolder, { recursive: true });

    const vmName = 'hi0-rollback-vm';
    const displayPort = 48280;
    const launcherPort = launcher.port;
    let isRunning = false;
    let failDelete = true;
    let failRun = false;
    const calls: string[][] = [];

    const vm = new AppleContainerVmDriver({
      baseDataDir: dir,
      workspaceDir: spaceA,
      vmName,
      displayPort,
      launcherPort,
      execContainer: async (args) => {
        calls.push([...args]);
        if (args[0] === 'system' && args[1] === 'status') return 'running';
        if (args[0] === 'list') {
          if (!isRunning) {
            return JSON.stringify([{ id: vmName, status: 'stopped' }]);
          }
          return JSON.stringify([
            {
              id: vmName,
              status: 'running',
              configuration: {
                id: vmName,
                publishedPorts: [
                  { hostPort: displayPort, containerPort: 48080 },
                  { hostPort: launcherPort, containerPort: 48081 },
                ],
              },
            },
          ]);
        }
        if (args[0] === 'stop') {
          isRunning = false;
          return '';
        }
        if (args[0] === 'delete') {
          if (failDelete) {
            throw new Error('container busy: permission denied');
          }
          return '';
        }
        if (args[0] === 'run') {
          if (failRun) {
            throw new Error('virtiofs mount failed');
          }
          isRunning = true;
          return '';
        }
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

    const folderSpec = [
      {
        id: 'extra-proj',
        name: 'extra-proj',
        hostPath: extraFolder,
        mountName: 'extra-proj',
        addedAt: '2026-01-01T00:00:00.000Z',
      },
    ];

    // 1. Running daemon + failing container delete -> rolls back linkedFolders so retry still sees changed === true
    await assert.rejects(() => vm.setLinkedFolders(folderSpec), /permission denied/);
    assert.equal(
      vm.buildContainerRunArgs().some((arg) => arg.includes('/projects/extra-proj')),
      false,
      'failed setLinkedFolders must roll back in-memory linkedFolders',
    );

    failDelete = false;
    const retryLinked = await vm.setLinkedFolders(folderSpec);
    assert.deepEqual(retryLinked, { changed: true, recreated: false });
    assert.equal(
      vm.buildContainerRunArgs().some((arg) => arg.includes('/projects/extra-proj')),
      true,
      'retried setLinkedFolders must apply updated mount',
    );

    // 2. Running container + failing recreateGuestUnlocked (run fails after stop) -> rolls back workspaceDir
    isRunning = true;
    failRun = true;
    await assert.rejects(() => vm.setWorkspaceDir(spaceB), /virtiofs mount failed/);
    assert.equal(
      vm.workspaceDir,
      spaceA,
      'failed setWorkspaceDir must roll back in-memory workspaceDir',
    );
    assert.equal(
      vm.buildContainerRunArgs().includes(`type=virtiofs,source=${spaceA},target=/workspace`),
      true,
    );

    failRun = false;
    const retryWorkspace = await vm.setWorkspaceDir(spaceB);
    assert.equal(retryWorkspace.changed, true);
    assert.equal(vm.workspaceDir, spaceB);
    assert.equal(
      vm.buildContainerRunArgs().includes(`type=virtiofs,source=${spaceB},target=/workspace`),
      true,
    );
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AppleContainerVmDriver: stopped daemon skips container delete, clears fingerprint, and recreates on next start', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-stopped-daemon-mounts-'));
  const launcher = await startFakeGuestLauncher();
  try {
    const spaceA = join(dir, 'space-a');
    const spaceB = join(dir, 'space-b');
    const linkedDir = join(dir, 'linked-docs');
    mkdirSync(spaceA, { recursive: true });
    mkdirSync(spaceB, { recursive: true });
    mkdirSync(linkedDir, { recursive: true });

    const vmName = 'hi0-offline-vm';
    const displayPort = 48290;
    const launcherPort = launcher.port;
    let daemonOnline = false;
    let containerExists = true;
    let containerRunning = false;
    const calls: string[][] = [];

    const vm = new AppleContainerVmDriver({
      baseDataDir: dir,
      workspaceDir: spaceA,
      vmName,
      displayPort,
      launcherPort,
      execContainer: async (args) => {
        calls.push([...args]);
        if (!daemonOnline) {
          throw new Error('XPC connection interrupted: com.apple.container is not running');
        }
        if (args[0] === 'system' && args[1] === 'status') return 'running';
        if (args[0] === 'list') {
          if (!containerExists) return '[]';
          return JSON.stringify([
            {
              id: vmName,
              status: containerRunning ? 'running' : 'stopped',
              configuration: {
                id: vmName,
                publishedPorts: [
                  { hostPort: displayPort, containerPort: 48080 },
                  { hostPort: launcherPort, containerPort: 48081 },
                ],
              },
            },
          ]);
        }
        if (args[0] === 'delete') {
          containerExists = false;
          containerRunning = false;
          return '';
        }
        if (args[0] === 'run') {
          containerExists = true;
          containerRunning = true;
          return '';
        }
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

    // Seed a persisted config fingerprint as if a stopped container existed from an earlier run
    const fingerprintPath = join(dir, '.container-config-fingerprint.json');
    writeFileSync(
      fingerprintPath,
      JSON.stringify({
        version: 1,
        runtime: 'apple-container',
        vmName,
        fingerprint: vm.computeContainerConfigFingerprint(),
        updatedAt: new Date().toISOString(),
      }),
      'utf8',
    );
    assert.equal(existsSync(fingerprintPath), true);

    // 1. Daemon stopped -> setWorkspaceDir and setLinkedFolders succeed without invoking `container delete`
    const wsRes = await vm.setWorkspaceDir(spaceB);
    assert.deepEqual(wsRes, { changed: true, recreated: false });
    assert.equal(existsSync(fingerprintPath), false, 'config fingerprint must be cleared');

    const lfRes = await vm.setLinkedFolders([
      {
        id: 'linked-docs',
        name: 'linked-docs',
        hostPath: linkedDir,
        mountName: 'linked-docs',
        addedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    assert.deepEqual(lfRes, { changed: true, recreated: false });
    assert.equal(
      calls.some((c) => c[0] === 'delete'),
      false,
      'container delete must not be invoked while daemon is stopped',
    );

    // 2. Daemon starts later -> ensureRunning recreates stopped container with updated mounts instead of `start`
    calls.length = 0;
    daemonOnline = true;
    await vm.ensureRunning();
    assert.equal(
      calls.some((c) => c[0] === 'start'),
      false,
      'stopped container with cleared fingerprint must not be resumed in-place',
    );
    assert.ok(calls.some((c) => c[0] === 'delete' && c.includes(vmName)));
    const runCall = calls.find((c) => c[0] === 'run');
    assert.ok(runCall, 'ensureRunning must recreate container with run');
    assert.ok(runCall.includes(`type=virtiofs,source=${spaceB},target=/workspace`));
    assert.ok(runCall.includes(`type=virtiofs,source=${linkedDir},target=/projects/linked-docs`));
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

