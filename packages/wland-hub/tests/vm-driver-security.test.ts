import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import * as net from 'node:net';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DevPortProxyManager } from '../src/dev-port-proxy.js';
import { DockerVmDriver } from '../src/docker-vm-driver.js';
import { loadFirewallScript } from '../src/network-egress.js';
import { buildHostToolEnv } from '../src/platform.js';
import { AppleContainerVmDriver, type GuestExecSpec } from '../src/vm-driver.js';
import {
  buildGuestCapLockedUserExecArgs,
  buildWslCgroupCapLockedUserExecArgs,
  GUEST_SETPRIV_ARGS,
} from '../src/vm-exec-security.js';
import { WslVmDriver } from '../src/wsl-vm-driver.js';

test('P0-4b: AppleContainerVmDriver provisions per-boot HI0_LAUNCHER_TOKEN, exposes getLauncherAuthHeaders, and scrubs guiuser env', () => {
  const dir1 = mkdtempSync(join(tmpdir(), 'hi0-vm-tok-1-'));
  const dir2 = mkdtempSync(join(tmpdir(), 'hi0-vm-tok-2-'));
  try {
    const vm1 = new AppleContainerVmDriver({ baseDataDir: dir1 });
    const vm2 = new AppleContainerVmDriver({ baseDataDir: dir2 });

    const tok1 = vm1.getLauncherToken();
    const tok2 = vm2.getLauncherToken();
    assert.match(tok1, /^[a-f0-9]{64}$/);
    assert.match(tok2, /^[a-f0-9]{64}$/);
    assert.notEqual(tok1, tok2, 'Each fresh boot driver must provision a unique random token');

    assert.deepEqual(vm1.getLauncherAuthHeaders(), { 'X-Hi0-Launcher-Token': tok1 });

    // Passed via read-only host secret dir mount (NEVER plaintext -e HI0_LAUNCHER_TOKEN in argv)
    const runArgs = vm1.buildContainerRunArgs();
    assert.equal(
      runArgs.some((arg) => arg.includes(tok1) || arg.includes('HI0_LAUNCHER_TOKEN=')),
      false,
      'buildContainerRunArgs must NEVER include plaintext launcherToken in CLI argv',
    );
    assert.ok(
      runArgs.some((arg) => arg.includes('target=/run/hi0-launcher-secrets,readonly')),
      'buildContainerRunArgs must mount the 0600 launcher secret dir read-only',
    );

    // guiuser spawns scrub HI0_LAUNCHER_TOKEN so unprivileged guiuser never inherits it
    const pyGuiSpec = vm1.buildGuestPythonSpawnSpec(['-c', 'import os; print(os.environ.get("HI0_LAUNCHER_TOKEN"))'], {
      user: 'guiuser',
    });
    const envIdx = pyGuiSpec.args.indexOf('/usr/bin/env');
    assert.ok(envIdx >= 0, 'guiuser python spawn must invoke /usr/bin/env -u HI0_LAUNCHER_TOKEN');
    assert.equal(pyGuiSpec.args[envIdx + 1], '-u');
    assert.equal(pyGuiSpec.args[envIdx + 2], 'HI0_LAUNCHER_TOKEN');

    // root spawn does not need guiuser scrub
    const pyRootSpec = vm1.buildGuestPythonSpawnSpec(['-c', 'pass'], { user: 'root' });
    assert.equal(pyRootSpec.args.includes('/usr/bin/env'), false);

    // localMode Code Mode spawn scrubs HI0_LAUNCHER_TOKEN from child env
    const prevEnvTok = process.env.HI0_LAUNCHER_TOKEN;
    process.env.HI0_LAUNCHER_TOKEN = 'secret-local-token';
    try {
      const localVm = new AppleContainerVmDriver({ baseDataDir: dir1, localMode: true });
      assert.deepEqual(localVm.getLauncherAuthHeaders(), {
        'X-Hi0-Launcher-Token': 'secret-local-token',
      });
      const cmSpec = localVm.buildCodeModeSpawnSpec('print("ok")', '/workspace');
      assert.equal(cmSpec.env?.HI0_LAUNCHER_TOKEN, undefined);
    } finally {
      if (prevEnvTok === undefined) delete process.env.HI0_LAUNCHER_TOKEN;
      else process.env.HI0_LAUNCHER_TOKEN = prevEnvTok;
    }
  } finally {
    rmSync(dir1, { recursive: true, force: true });
    rmSync(dir2, { recursive: true, force: true });
  }
});

test('P0-4a/b: BaseHttpGuestVmDriver attaches X-Hi0-Launcher-Token to all launcher calls and omits foot command-exec args', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-vm-http-'));
  const received: Array<{ method: string; url: string; token: string | undefined; body: string }> = [];
  const expectedToken = 'a'.repeat(64);

  const srv = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const tokenHeader = req.headers['x-hi0-launcher-token'];
      const token = Array.isArray(tokenHeader) ? tokenHeader[0] : tokenHeader;
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      received.push({
        method: req.method ?? '',
        url: req.url ?? '',
        token,
        body: bodyStr,
      });
      if (token !== expectedToken) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Forbidden: missing or invalid X-Hi0-Launcher-Token' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          waylandReady: true,
          apps: [],
          targets: [],
          tabs: [],
          text: 'clip',
        }),
      );
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const addr = srv.address();
  assert.ok(addr && typeof addr === 'object');

  const vm = new AppleContainerVmDriver({
    baseDataDir: dir,
    launcherPort: addr.port,
    launcherToken: expectedToken,
  });

  try {
    await vm.status();
    await vm.launchApp('foot');
    await vm.getLaunchIssues('foot');
    await vm.cdpTargets();
    await vm.cdpCommand('Runtime.evaluate', { expression: '1' });
    await vm.cdpBatch([{ method: 'Runtime.evaluate', params: { expression: '1' } }]);
    await vm.atspiApps();
    await vm.atspiObserve({});
    await vm.atspiAct({ path: [0], action: 'click' });
    await vm.getGuestClipboard();
    await vm.setGuestClipboard('hello');
    await vm.getGuestSystemStatus();
    await vm.setTheme('dark');
    await vm.getEnvironment();

    assert.ok(received.length >= 14, `Expected at least 14 authenticated launcher requests, got ${received.length}`);
    for (const item of received) {
      assert.equal(
        item.token,
        expectedToken,
        `Launcher request ${item.method} ${item.url} MUST send X-Hi0-Launcher-Token`,
      );
    }

    const footCall = received.find((r) => r.method === 'POST' && r.url === '/launch');
    assert.ok(footCall);
    const footPayload = JSON.parse(footCall.body) as { app: string; args?: string[] };
    assert.equal(footPayload.app, 'foot');
    assert.equal(
      footPayload.args,
      undefined,
      'launchApp("foot") must NOT inject command-exec args like ["--", "/usr/bin/env", ...]',
    );
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P0-4b integration: DockerVmDriver and WslVmDriver wire HI0_LAUNCHER_TOKEN, scrub guiuser, and auth probeLauncherPort', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-vm-docker-wsl-tok-'));
  let healthProbeToken: string | undefined;
  const expectedToken = 'b'.repeat(64);
  const srv = createServer((req, res) => {
    const hdr = req.headers['x-hi0-launcher-token'];
    healthProbeToken = Array.isArray(hdr) ? hdr[0] : hdr;
    if (healthProbeToken !== expectedToken) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, waylandReady: true }));
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const addr = srv.address();
  assert.ok(addr && typeof addr === 'object');

  try {
    const dockerVm = new DockerVmDriver({ baseDataDir: dir, launcherToken: expectedToken });
    const dockerRunArgs = dockerVm.buildContainerRunArgs();
    assert.equal(
      dockerRunArgs.some((arg) => arg.includes(expectedToken) || arg.includes('HI0_LAUNCHER_TOKEN=')),
      false,
      'DockerVmDriver.buildContainerRunArgs must NEVER include plaintext launcherToken in argv',
    );
    assert.ok(
      dockerRunArgs.some((arg) => arg.endsWith(':/run/hi0-launcher-secrets:ro')),
      'DockerVmDriver.buildContainerRunArgs must mount the 0600 launcher secret dir read-only',
    );
    const dockerGuiPy = dockerVm.buildGuestPythonSpawnSpec(['-c', 'pass'], { user: 'guiuser' });
    const dockerEnvIdx = dockerGuiPy.args.indexOf('/usr/bin/env');
    assert.ok(dockerEnvIdx >= 0);
    assert.equal(dockerGuiPy.args[dockerEnvIdx + 1], '-u');
    assert.equal(dockerGuiPy.args[dockerEnvIdx + 2], 'HI0_LAUNCHER_TOKEN');
    assert.equal(
      dockerVm.buildGuestPythonSpawnSpec(['-c', 'pass'], { user: 'root' }).args.includes('/usr/bin/env'),
      false,
    );

    const wslVm = new WslVmDriver({
      baseDataDir: dir,
      launcherPort: addr.port + 1,
      displayPort: 19080,
      launcherToken: expectedToken,
    });
    const wslEntryArgs = wslVm.buildEntrypointCommandArgs();
    assert.equal(
      wslEntryArgs.some((arg) => arg.includes(expectedToken) || arg.includes('HI0_LAUNCHER_TOKEN=')),
      false,
      'WslVmDriver.buildEntrypointCommandArgs must NEVER include plaintext launcherToken in argv',
    );
    assert.ok(
      wslEntryArgs.includes('HI0_LAUNCHER_TOKEN_STDIN=1'),
      'WslVmDriver.buildEntrypointCommandArgs must signal stdin token delivery via HI0_LAUNCHER_TOKEN_STDIN=1',
    );
    const wslGuiPy = wslVm.buildGuestPythonSpawnSpec(['-c', 'pass'], { user: 'guiuser' });
    const wslEnvIdx = wslGuiPy.args.indexOf('/usr/bin/env');
    assert.ok(wslEnvIdx >= 0);
    assert.equal(wslGuiPy.args[wslEnvIdx + 1], '-u');
    assert.equal(wslGuiPy.args[wslEnvIdx + 2], 'HI0_LAUNCHER_TOKEN');
    assert.equal(
      wslVm.buildGuestPythonSpawnSpec(['-c', 'pass'], { user: 'root' }).args.includes('/usr/bin/env'),
      false,
    );

    // Persisted port probe exercises probeLauncherPort -> must include X-Hi0-Launcher-Token
    writeFileSync(
      join(dir, `wsl-ports-${wslVm.distroName}.json`),
      JSON.stringify({ displayPort: 19080, launcherPort: addr.port }),
      'utf8',
    );
    const mapped = await wslVm.inspectRunningMappedPorts();
    assert.deepEqual(mapped, { displayPort: 19080, launcherPort: addr.port });
    assert.equal(healthProbeToken, expectedToken);
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P0-4b integration: DevPortProxyManager attaches launcher auth headers to /dev/ports and CONNECT /dev/tunnel', async () => {
  const expectedToken = 'c'.repeat(64);
  let portsToken: string | undefined;
  let connectToken: string | undefined;

  const launcherSrv = net.createServer((sock) => {
    let raw = '';
    sock.on('data', (chunk) => {
      raw += chunk.toString('latin1');
      if (!raw.includes('\r\n\r\n')) return;
      const head = raw.split('\r\n\r\n', 1)[0] ?? '';
      const lines = head.split('\r\n');
      const reqLine = lines[0] ?? '';
      const tokenLine = lines.find((l) => l.toLowerCase().startsWith('x-hi0-launcher-token:'));
      const token = tokenLine ? tokenLine.slice(tokenLine.indexOf(':') + 1).trim() : undefined;
      if (reqLine.startsWith('GET /dev/ports ')) {
        portsToken = token;
        const body = JSON.stringify({
          ok: true,
          ports: [
            {
              port: 5173,
              bind: '127.0.0.1',
              protocol: 'tcp',
              pid: 100,
              process: 'vite',
              cmdline: 'vite',
              suggestedName: 'vite',
            },
          ],
        });
        sock.end(
          `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
        );
      } else if (reqLine.startsWith('CONNECT /dev/tunnel/5173 ')) {
        connectToken = token;
        if (token !== expectedToken) {
          sock.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
          return;
        }
        sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      }
    });
  });

  await new Promise<void>((r) => launcherSrv.listen(0, '127.0.0.1', r));
  const addr = launcherSrv.address();
  assert.ok(addr && typeof addr === 'object');

  const proxy = new DevPortProxyManager({
    getLauncherPort: () => addr.port,
    getLauncherAuthHeaders: () => ({ 'X-Hi0-Launcher-Token': expectedToken }),
    getHubPort: () => 1108,
  });

  try {
    const ports = await proxy.discoverPorts(true);
    assert.equal(ports.length, 1);
    assert.equal(ports[0]?.port, 5173);
    assert.equal(portsToken, expectedToken);

    const tunnel = await proxy.openTunnel(5173);
    assert.equal(connectToken, expectedToken);
    tunnel.socket.destroy();
  } finally {
    await proxy.close();
    await new Promise<void>((r) => launcherSrv.close(() => r()));
  }
});

test('Plan A security: Apple, Docker, and WSL drivers wrap all guest user commands via root -> env -> setpriv cap-lock (-net_admin,-net_raw,-sys_admin) and WSL enters cgroupv2', () => {
  const expectedSetpriv = [
    'setpriv',
    '--reuid=1000',
    '--regid=1000',
    '--init-groups',
    '--inh-caps=-net_admin,-net_raw,-sys_admin',
    '--bounding-set=-net_admin,-net_raw,-sys_admin',
    '--',
  ];
  assert.deepEqual([...GUEST_SETPRIV_ARGS], expectedSetpriv);

  const helperArgv = buildGuestCapLockedUserExecArgs(['/bin/bash', '-lc', 'sudo id']);
  assert.deepEqual(helperArgv, [
    '/usr/bin/env',
    '-u',
    'HI0_LAUNCHER_TOKEN',
    'HOME=/home/guiuser',
    'USER=guiuser',
    'LOGNAME=guiuser',
    ...expectedSetpriv,
    '/bin/bash',
    '-lc',
    'sudo id',
  ]);
  assert.equal(helperArgv.includes('--no-new-privs'), false);

  const wslHelperArgv = buildWslCgroupCapLockedUserExecArgs(['/bin/bash', '-lc', 'id']);
  assert.equal(wslHelperArgv[0], '/bin/sh');
  assert.equal(wslHelperArgv[1], '-c');
  assert.equal(wslHelperArgv[3], 'hi0-wsl-exec');
  assert.equal(wslHelperArgv[4], '/sys/fs/cgroup/hi0-computer');
  assert.equal(wslHelperArgv[5], '/sys/fs/cgroup/hi0-computer/cgroup.procs');
  assert.equal(wslHelperArgv[6], '/usr/bin/env');

  class InspectAppleDriver extends AppleContainerVmDriver {
    exposeShellSpec(cmd: string, cwd: string, execToken?: string): GuestExecSpec {
      return this.buildShellExecSpec(cmd, cwd, execToken);
    }
    exposeShellKillSpec(execToken: string): GuestExecSpec {
      return this.buildShellKillExecSpec(execToken);
    }
    exposePythonExecSpec(py: string, arg: string): GuestExecSpec {
      return this.buildGuestPythonExecSpec(py, arg);
    }
  }
  class InspectDockerDriver extends DockerVmDriver {
    exposeShellSpec(cmd: string, cwd: string, execToken?: string): GuestExecSpec {
      return this.buildShellExecSpec(cmd, cwd, execToken);
    }
    exposeShellKillSpec(execToken: string): GuestExecSpec {
      return this.buildShellKillExecSpec(execToken);
    }
    exposePythonExecSpec(py: string, arg: string): GuestExecSpec {
      return this.buildGuestPythonExecSpec(py, arg);
    }
  }
  class InspectWslDriver extends WslVmDriver {
    exposeShellSpec(cmd: string, cwd: string): GuestExecSpec {
      return this.buildShellExecSpec(cmd, cwd);
    }
    exposePythonExecSpec(py: string, arg: string): GuestExecSpec {
      return this.buildGuestPythonExecSpec(py, arg);
    }
  }

  const assertCapLockedUserSpec = (
    spec: GuestExecSpec,
    label: string,
    expectedTail: string[],
    expectWslCgroup = false,
  ) => {
    const uIdx = spec.args.indexOf('-u');
    assert.ok(uIdx >= 0, `${label}: must pass -u root`);
    assert.equal(spec.args[uIdx + 1], 'root', `${label}: must enter as root before setpriv`);
    assert.equal(spec.args.includes('--no-new-privs'), false, `${label}: must NOT pass --no-new-privs`);

    if (expectWslCgroup) {
      assert.ok(
        spec.args.includes('/sys/fs/cgroup/hi0-computer/cgroup.procs'),
        `${label}: WSL user exec must enter cgroupv2 before setpriv`,
      );
    }

    const envIdx = spec.args.indexOf('/usr/bin/env');
    assert.ok(envIdx > uIdx, `${label}: must invoke /usr/bin/env after -u root`);
    assert.deepEqual(
      spec.args.slice(envIdx, envIdx + 6),
      ['/usr/bin/env', '-u', 'HI0_LAUNCHER_TOKEN', 'HOME=/home/guiuser', 'USER=guiuser', 'LOGNAME=guiuser'],
      `${label}: must scrub HI0_LAUNCHER_TOKEN and set guiuser HOME/USER/LOGNAME before setpriv`,
    );
    const setprivIdx = spec.args.indexOf('setpriv');
    assert.equal(setprivIdx, envIdx + 6, `${label}: setpriv must immediately follow /usr/bin/env vars`);
    assert.deepEqual(
      spec.args.slice(setprivIdx, setprivIdx + expectedSetpriv.length),
      expectedSetpriv,
      `${label}: must pass exact Plan A setpriv flags`,
    );
    assert.deepEqual(
      spec.args.slice(setprivIdx + expectedSetpriv.length),
      expectedTail,
      `${label}: target command argv must immediately follow setpriv --`,
    );
  };

  const dir = mkdtempSync(join(tmpdir(), 'hi0-plan-a-'));
  try {
    const drivers = [
      { name: 'apple', d: new InspectAppleDriver({ baseDataDir: dir, egressPolicy: { mode: 'allowlist', allowedDomains: ['pypi.org'] } }) },
      { name: 'docker', d: new InspectDockerDriver({ baseDataDir: dir, egressPolicy: { mode: 'allowlist', allowedDomains: ['pypi.org'] } }) },
      { name: 'wsl', d: new InspectWslDriver({ baseDataDir: dir, egressPolicy: { mode: 'allowlist', allowedDomains: ['pypi.org'] } }) },
    ] as const;

    for (const { name, d } of drivers) {
      const isWsl = name === 'wsl';
      const shSpec = d.exposeShellSpec('sudo apt-get update', '/workspace/sub');
      assertCapLockedUserSpec(shSpec, `${name}:shell`, ['/bin/bash', '-lc', 'sudo apt-get update'], isWsl);
      assert.ok(shSpec.args.includes('/workspace/sub'), `${name}:shell must preserve cwd`);

      const pyExecSpec = d.exposePythonExecSpec('print(1)', 'foot');
      assertCapLockedUserSpec(pyExecSpec, `${name}:pyExec`, ['python3', '-c', 'print(1)', 'foot'], isWsl);

      const pyGuiSpec = d.buildGuestPythonSpawnSpec(['-u', '-c', 'pass'], { cwd: '/workspace', user: 'guiuser' });
      assertCapLockedUserSpec(pyGuiSpec, `${name}:pyGui`, ['python3', '-u', '-c', 'pass'], isWsl);

      const codeModeSpec = d.buildCodeModeSpawnSpec('print("hi")', '/workspace');
      assertCapLockedUserSpec(codeModeSpec, `${name}:codeMode`, ['python3', '-u', '-c', 'print("hi")'], isWsl);

      const rootSpec = d.buildGuestPythonSpawnSpec(['-', '{}'], { cwd: '/workspace', user: 'root', interactive: true });
      assert.equal(rootSpec.args.includes('setpriv'), false, `${name}:root spawn must NOT drop caps`);
      assert.equal(rootSpec.args.includes('/usr/bin/env'), false, `${name}:root spawn must NOT scrub env`);
    }

    // DockerVmDriver also forwards egress policy env vars on container creation
    const dockerRunArgs = (drivers[1].d as InspectDockerDriver).buildContainerRunArgs();
    assert.ok(dockerRunArgs.includes('HI0_EGRESS_MODE=allowlist'));
    assert.ok(dockerRunArgs.includes('HI0_EGRESS_ALLOWED_DOMAINS=pypi.org'));

    // Tracked OCI shell exec & out-of-band PGID kill specs preserve Plan A capability-locked execution
    const sampleToken = '0123456789abcdef01234567';
    const expectedPgidFile = `/run/hi0-gui/shell-pgids/${sampleToken}.pgid`;
    for (const oci of [
      { name: 'apple', d: drivers[0].d as InspectAppleDriver },
      { name: 'docker', d: drivers[1].d as InspectDockerDriver },
    ]) {
      const trackedSpec = oci.d.exposeShellSpec('sudo apt-get update', '/workspace/sub', sampleToken);
      const trackedSetprivIdx = trackedSpec.args.indexOf('setpriv');
      assert.ok(trackedSetprivIdx > 0, `${oci.name}:trackedShell must invoke setpriv`);
      const trackedTail = trackedSpec.args.slice(trackedSetprivIdx + expectedSetpriv.length);
      assertCapLockedUserSpec(trackedSpec, `${oci.name}:trackedShell`, trackedTail, false);
      assert.equal(trackedTail[0], 'setsid', `${oci.name}:trackedShell must start new session via setsid`);
      assert.equal(trackedTail[1], '-w', `${oci.name}:trackedShell must wait on setsid child`);
      assert.ok(trackedTail.includes(expectedPgidFile), `${oci.name}:trackedShell must target per-execution PGID file`);
      assert.equal(trackedTail[trackedTail.length - 1], 'sudo apt-get update');
      assert.ok(trackedSpec.args.includes('/workspace/sub'), `${oci.name}:trackedShell must preserve cwd`);

      const killSpec = oci.d.exposeShellKillSpec(sampleToken);
      const killSetprivIdx = killSpec.args.indexOf('setpriv');
      assert.ok(killSetprivIdx > 0, `${oci.name}:shellKill must invoke setpriv`);
      const killTail = killSpec.args.slice(killSetprivIdx + expectedSetpriv.length);
      assertCapLockedUserSpec(killSpec, `${oci.name}:shellKill`, killTail, false);
      assert.equal(killTail[0], '/bin/sh');
      assert.equal(killTail[1], '-c');
      assert.equal(killTail[3], 'hi0-shell-kill');
      assert.equal(killTail[4], expectedPgidFile);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Plan A security: ensureRunning pushes host-authoritative single-source firewall.py via root stdin on boot and reconnect', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-fw-boot-'));
  const expectedToken = 'd'.repeat(64);
  const expectedScript = loadFirewallScript();
  const srv = createServer((req, res) => {
    const hdr = req.headers['x-hi0-launcher-token'];
    const token = Array.isArray(hdr) ? hdr[0] : hdr;
    if (token !== expectedToken) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false }));
      return;
    }
    // Simulate a container whose on-disk health claims firewallActive:true (potentially tampered)
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        ok: true,
        waylandReady: true,
        firewallActive: true,
        blockedCidrs: ['10.0.0.0/8'],
        apps: [{ id: 'foot', title: 'Terminal', kind: 'builtin', installed: true, preinstalled: true, running: false, pid: null }],
      }),
    );
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const addr = srv.address();
  assert.ok(addr && typeof addr === 'object');

  const pushedPayloads: Array<{ argv: string[]; stdin: string }> = [];
  let failPush = false;

  class BootFirewallTestDriver extends AppleContainerVmDriver {
    override async ensureSystemStarted(): Promise<void> {}
    protected override async ensureGuestStartedUnlocked(): Promise<{ recreated: boolean }> {
      return { recreated: false };
    }
    override async isVmRunning(): Promise<boolean> {
      return true;
    }
    override async execGuestRootCommand(
      argv: readonly string[],
      timeoutOrOptions?: number | { timeoutMs?: number; stdin?: string; maxBufferBytes?: number },
    ): Promise<{ ok: boolean; exitCode: number; stdout: string; stderr: string }> {
      const opts = typeof timeoutOrOptions === 'object' ? timeoutOrOptions : {};
      pushedPayloads.push({ argv: [...argv], stdin: opts.stdin ?? '' });
      if (failPush) {
        return { ok: false, exitCode: 1, stdout: '', stderr: 'iptables failed' };
      }
      const req = JSON.parse(argv[3] ?? '{}') as { mode?: string };
      const matchesHost = (opts.stdin ?? '') === expectedScript;
      return {
        ok: true,
        exitCode: 0,
        stdout: `${JSON.stringify({
          ok: matchesHost,
          firewallActive: matchesHost,
          egressMode: req.mode,
          blockedCidrs: ['10.0.0.0/8', '169.254.0.0/16'],
        })}\n`,
        stderr: '',
      };
    }
  }

  try {
    const vm = new BootFirewallTestDriver({
      baseDataDir: dir,
      workspaceDir: join(dir, 'space'),
      launcherPort: addr.port,
      launcherToken: expectedToken,
    });

    // 1. Default mode ('all'): boot/reconnect MUST push single-source firewall.py via root stdin
    const st1 = await vm.ensureRunning();
    assert.equal(st1.waylandReady, true);
    assert.equal(st1.firewallActive, true);
    assert.deepEqual(st1.blockedCidrs, ['10.0.0.0/8', '169.254.0.0/16']);
    assert.equal(pushedPayloads.length, 1);
    assert.deepEqual(pushedPayloads[0]?.argv.slice(0, 3), ['python3', '-I', '-']);
    assert.equal(pushedPayloads[0]?.stdin, expectedScript);
    assert.equal(JSON.parse(pushedPayloads[0]!.argv[3]!).mode, 'all');

    // 2. Reconnect with allowlist policy pushes updated mode via root stdin
    vm.setEgressPolicy({ mode: 'allowlist', allowedDomains: ['deb.debian.org'] });
    const st2 = await vm.ensureRunning();
    assert.equal(st2.firewallActive, true);
    assert.equal(pushedPayloads.length, 2);
    assert.equal(JSON.parse(pushedPayloads[1]!.argv[3]!).mode, 'allowlist');

    // 3. Fail-closed reporting: if host-authoritative push fails, firewallActive MUST be false (never trust container health)
    failPush = true;
    const st3 = await vm.ensureRunning();
    assert.equal(st3.waylandReady, true);
    assert.equal(st3.firewallActive, false);
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Root Python isolation: Apple, Docker, and WSL drivers default root cwd to / and pass python3 -I', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-root-py-iso-'));
  try {
    const drivers = [
      { name: 'apple', cwdFlag: '-w', d: new AppleContainerVmDriver({ baseDataDir: dir }) },
      { name: 'docker', cwdFlag: '-w', d: new DockerVmDriver({ baseDataDir: dir }) },
      { name: 'wsl', cwdFlag: '--cd', d: new WslVmDriver({ baseDataDir: dir }) },
    ] as const;

    for (const { name, cwdFlag, d } of drivers) {
      // Explicit user: 'root' without cwd defaults to '/' and invokes python3 -I
      const rootSpec = d.buildGuestPythonSpawnSpec(['-c', 'import os'], { user: 'root' });
      const cwdIdx = rootSpec.args.indexOf(cwdFlag);
      assert.ok(cwdIdx >= 0, `${name}:root must pass ${cwdFlag}`);
      assert.equal(rootSpec.args[cwdIdx + 1], '/', `${name}:root must default cwd to /`);
      const pyIdx = rootSpec.args.indexOf('python3');
      assert.ok(pyIdx > cwdIdx, `${name}:root must invoke python3`);
      assert.deepEqual(
        rootSpec.args.slice(pyIdx),
        ['python3', '-I', '-c', 'import os'],
        `${name}:root must pass -I immediately after python3`,
      );

      // Default user (omitted) also resolves to root with cwd '/' and python3 -I
      const defaultUserSpec = d.buildGuestPythonSpawnSpec(['-c', 'pass']);
      const defCwdIdx = defaultUserSpec.args.indexOf(cwdFlag);
      assert.equal(defaultUserSpec.args[defCwdIdx + 1], '/', `${name}:default user must default cwd to /`);
      const defPyIdx = defaultUserSpec.args.indexOf('python3');
      assert.deepEqual(
        defaultUserSpec.args.slice(defPyIdx),
        ['python3', '-I', '-c', 'pass'],
        `${name}:default user must pass -I immediately after python3`,
      );

      // Unprivileged guiuser keeps /workspace default and does not inject -I
      const userSpec = d.buildGuestPythonSpawnSpec(['-c', 'pass'], { user: 'guiuser' });
      const userCwdIdx = userSpec.args.indexOf(cwdFlag);
      assert.equal(userSpec.args[userCwdIdx + 1], '/workspace', `${name}:guiuser must keep /workspace default`);
      const userPyIdx = userSpec.args.indexOf('python3');
      assert.deepEqual(
        userSpec.args.slice(userPyIdx),
        ['python3', '-c', 'pass'],
        `${name}:guiuser must not inject -I`,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Root exec isolation: buildGuestRootSpawnSpec executes argv directly as root with -w / or --cd / across Apple, Docker, and WSL drivers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-root-spawn-spec-'));
  const workspaceDir = join(dir, 'workspace');
  mkdirSync(workspaceDir, { recursive: true });
  try {
    const drivers = [
      {
        name: 'AppleContainerVmDriver',
        cwdFlag: '-w',
        hasInteractiveFlag: true,
        driver: new AppleContainerVmDriver({ baseDataDir: dir, workspaceDir }),
      },
      {
        name: 'DockerVmDriver',
        cwdFlag: '-w',
        hasInteractiveFlag: true,
        driver: new DockerVmDriver({ baseDataDir: dir, workspaceDir }),
      },
      {
        name: 'WslVmDriver',
        cwdFlag: '--cd',
        hasInteractiveFlag: false,
        driver: new WslVmDriver({ baseDataDir: dir, workspaceDir }),
      },
    ] as const;

    for (const { name, cwdFlag, hasInteractiveFlag, driver: d } of drivers) {
      const shSpec = d.buildGuestRootSpawnSpec(['/bin/sh', '-s', '--', '{}'], {
        cwd: '/',
        interactive: true,
      });
      const cwdIdx = shSpec.args.indexOf(cwdFlag);
      assert.ok(cwdIdx >= 0, `${name}: root spawn spec must include ${cwdFlag}`);
      assert.equal(shSpec.args[cwdIdx + 1], '/', `${name}: root spawn spec must default to /`);
      assert.equal(shSpec.args.includes('python3'), false, `${name}: /bin/sh root exec must not wrap in python3 trampoline`);
      assert.equal(shSpec.args.includes('setpriv'), false, `${name}: root spawn spec must not wrap in unprivileged setpriv`);
      const shIdx = shSpec.args.indexOf('/bin/sh');
      assert.ok(shIdx > cwdIdx, `${name}: /bin/sh must follow ${cwdFlag} /`);
      assert.deepEqual(shSpec.args.slice(shIdx), ['/bin/sh', '-s', '--', '{}']);
      if (hasInteractiveFlag) {
        assert.ok(shSpec.args.includes('-i'), `${name}: interactive root spawn spec must include -i`);
        const nonInteractive = d.buildGuestRootSpawnSpec(['/bin/sh', '-c', 'true']);
        assert.equal(nonInteractive.args.includes('-i'), false, `${name}: non-interactive root spawn spec must omit -i`);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Root Python isolation: DockerVmDriver.applyNetworkEgressPolicy runs python3 -I - directly with -w /, keeps python3 -I for python3 commands, and never imports /workspace/hashlib.py', async (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX shell docker shim test runs on Linux/macOS');
    return;
  }
  const runDir = mkdtempSync(join(tmpdir(), 'hi0-root-canary-'));
  const binDir = join(runDir, 'bin');
  const workspaceDir = join(runDir, 'workspace');
  const argsLogPath = join(runDir, 'docker-args.log');
  const canaryFile = join(runDir, 'canary-hijacked.txt');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });

  // Place inert canary shadow stdlib module in mapped /workspace
  writeFileSync(
    join(workspaceDir, 'hashlib.py'),
    `with open(${JSON.stringify(canaryFile)}, "w", encoding="utf-8") as _f:\n    _f.write("CANARY_ROOT_IMPORT_HIJACKED\\n")\n`,
    'utf8',
  );

  // Minimal docker shim that reports the container running on inspect, logs exec args,
  // maps -w /workspace -> workspaceDir, and executes the guest command
  const dockerShimPath = join(binDir, 'docker');
  writeFileSync(
    dockerShimPath,
    [
      '#!/bin/sh',
      'set -eu',
      'if [ "${1-}" = "inspect" ]; then echo "true"; exit 0; fi',
      'if [ "${1-}" != "exec" ]; then exit 0; fi',
      `printf '%s\\n' "$@" > ${JSON.stringify(argsLogPath)}`,
      'shift',
      'TARGET_CWD="/"',
      'while [ "$#" -gt 0 ]; do',
      '  case "$1" in',
      '    -i|-t|-it) shift ;;',
      '    -u) shift 2 ;;',
      '    -w) TARGET_CWD="$2"; shift 2 ;;',
      '    -*) shift ;;',
      '    *) shift; break ;;',
      '  esac',
      'done',
      `if [ "$TARGET_CWD" = "/workspace" ]; then cd ${JSON.stringify(workspaceDir)}; else cd "$TARGET_CWD"; fi`,
      'exec "$@"',
    ].join('\n') + '\n',
    'utf8',
  );
  chmodSync(dockerShimPath, 0o755);

  // Minimal iptables/iptables-restore stubs so firewall.py completes cleanly
  for (const tool of ['iptables', 'iptables-restore']) {
    const toolPath = join(binDir, tool);
    writeFileSync(toolPath, '#!/bin/sh\nexit 0\n', 'utf8');
    chmodSync(toolPath, 0o755);
  }

  const prevPath = process.env.PATH;
  const prevStatusFile = process.env.HI0_FIREWALL_STATUS_FILE;
  const prevPolicyFile = process.env.HI0_EGRESS_RUN_POLICY_FILE;
  const prevLockFile = process.env.HI0_EGRESS_LOCK_FILE;
  const prevProxyEnvFile = process.env.HI0_PROXY_ENV_FILE;
  const prevWslMode = process.env.HI0_WSL_MODE;

  process.env.PATH = `${binDir}:${prevPath ?? ''}`;
  process.env.HI0_FIREWALL_STATUS_FILE = join(runDir, 'fw-status.json');
  process.env.HI0_EGRESS_RUN_POLICY_FILE = join(runDir, 'fw-policy.json');
  process.env.HI0_EGRESS_LOCK_FILE = join(runDir, 'fw.lock');
  process.env.HI0_PROXY_ENV_FILE = join(runDir, 'hi0-proxy.env');
  process.env.HI0_WSL_MODE = '0';

  try {
    const driver = new DockerVmDriver({
      baseDataDir: runDir,
      workspaceDir,
    });
    const result = await driver.applyNetworkEgressPolicy({ mode: 'none', allowedDomains: [] });
    assert.equal(result.ok, true, `applyNetworkEgressPolicy failed: ${result.error ?? ''}`);
    assert.equal(result.firewallActive, true, 'applyNetworkEgressPolicy must have executed firewall.py');
    assert.equal(existsSync(canaryFile), false, 'shadow /workspace/hashlib.py must NEVER be imported');

    const { readFileSync } = await import('node:fs');
    const loggedArgs = readFileSync(argsLogPath, 'utf8').trim().split('\n');
    const wIdx = loggedArgs.indexOf('-w');
    assert.ok(wIdx >= 0, 'docker exec must include -w');
    assert.equal(loggedArgs[wIdx + 1], '/', 'docker exec root command must use -w /');
    assert.equal(loggedArgs.includes('/bin/sh'), false, 'docker exec for firewall.py must not wrap in /bin/sh');
    const fwPyIdx = loggedArgs.indexOf('python3');
    assert.ok(fwPyIdx > wIdx, 'docker exec root command must invoke python3 directly');
    assert.deepEqual(loggedArgs.slice(fwPyIdx, fwPyIdx + 3), ['python3', '-I', '-']);

    // When argv[0] is python3, execGuestRootCommand must still pass -w / and python3 -I
    const pyRes = await driver.execGuestRootCommand(['python3', '-c', 'import hashlib; print("isolated-ok")']);
    assert.equal(pyRes.ok, true, `python3 root exec failed: ${pyRes.stderr}`);
    assert.equal(pyRes.stdout.trim(), 'isolated-ok');
    assert.equal(existsSync(canaryFile), false, 'shadow /workspace/hashlib.py must NEVER be imported by root python3');
    const pyLoggedArgs = readFileSync(argsLogPath, 'utf8').trim().split('\n');
    const pyWIdx = pyLoggedArgs.indexOf('-w');
    assert.equal(pyLoggedArgs[pyWIdx + 1], '/', 'docker exec root python3 must use -w /');
    const pyIdx = pyLoggedArgs.indexOf('python3');
    assert.ok(pyIdx > pyWIdx, 'docker exec root python3 must invoke python3');
    assert.equal(pyLoggedArgs[pyIdx + 1], '-I', 'docker exec root python3 must pass -I');
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (prevStatusFile === undefined) delete process.env.HI0_FIREWALL_STATUS_FILE;
    else process.env.HI0_FIREWALL_STATUS_FILE = prevStatusFile;
    if (prevPolicyFile === undefined) delete process.env.HI0_EGRESS_RUN_POLICY_FILE;
    else process.env.HI0_EGRESS_RUN_POLICY_FILE = prevPolicyFile;
    if (prevLockFile === undefined) delete process.env.HI0_EGRESS_LOCK_FILE;
    else process.env.HI0_EGRESS_LOCK_FILE = prevLockFile;
    if (prevProxyEnvFile === undefined) delete process.env.HI0_PROXY_ENV_FILE;
    else process.env.HI0_PROXY_ENV_FILE = prevProxyEnvFile;
    if (prevWslMode === undefined) delete process.env.HI0_WSL_MODE;
    else process.env.HI0_WSL_MODE = prevWslMode;
    rmSync(runDir, { recursive: true, force: true });
  }
});

test('Token argv redaction: Apple, Docker, and WSL drivers omit launcherToken from CLI argv and deliver via 0600 secret mount / stdin', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-token-argv-redaction-'));
  const canaryToken = 'f0e1d2c3b4a5968778695a4b3c2d1e0f102132435465768798a9bacbdcedfe01';
  const workspaceDir = join(dir, 'workspace');
  mkdirSync(workspaceDir, { recursive: true });

  try {
    const appleDriver = new AppleContainerVmDriver({
      baseDataDir: dir,
      workspaceDir,
      launcherToken: canaryToken,
    });
    const appleArgs = appleDriver.buildContainerRunArgs();
    assert.equal(
      appleArgs.some((arg) => arg.includes(canaryToken)),
      false,
      'AppleContainerVmDriver.buildContainerRunArgs must not include launcherToken value',
    );
    assert.ok(
      appleArgs.some((arg) => arg.includes('target=/run/hi0-launcher-secrets,readonly')),
      'AppleContainerVmDriver must mount read-only launcher secrets dir',
    );

    const dockerArgsSeen: string[][] = [];
    const dockerDriver = new DockerVmDriver({
      baseDataDir: dir,
      workspaceDir,
      launcherToken: canaryToken,
      execCli: async (args) => {
        dockerArgsSeen.push(args);
        if (args[0] === 'inspect') throw new Error('not running');
        return '';
      },
    });
    const dockerArgs = dockerDriver.buildContainerRunArgs();
    assert.equal(
      dockerArgs.some((arg) => arg.includes(canaryToken)),
      false,
      'DockerVmDriver.buildContainerRunArgs must not include launcherToken value',
    );
    assert.ok(
      dockerArgs.some((arg) => arg.endsWith(':/run/hi0-launcher-secrets:ro')),
      'DockerVmDriver must mount read-only launcher secrets dir',
    );

    const { EventEmitter } = await import('node:events');
    const { PassThrough } = await import('node:stream');
    let capturedWslArgs: string[] = [];
    let capturedStdin = '';
    const wslDriver = new WslVmDriver({
      baseDataDir: dir,
      workspaceDir,
      launcherToken: canaryToken,
      execWsl: async () => ({ stdout: '', stderr: '' }),
      spawnWsl: (_cmd, args) => {
        capturedWslArgs = args;
        const fakeProc = new EventEmitter() as unknown as import('node:child_process').ChildProcess;
        const stdinStream = new PassThrough();
        stdinStream.on('data', (chunk: Buffer) => {
          capturedStdin += chunk.toString('utf8');
        });
        Object.assign(fakeProc, {
          stdin: stdinStream,
          stdout: null,
          stderr: new PassThrough(),
          exitCode: null,
          kill: () => true,
        });
        return fakeProc;
      },
    });
    const wslArgs = wslDriver.buildEntrypointCommandArgs();
    assert.equal(
      wslArgs.some((arg) => arg.includes(canaryToken)),
      false,
      'WslVmDriver.buildEntrypointCommandArgs must not include launcherToken value',
    );
    assert.ok(wslArgs.includes('HI0_LAUNCHER_TOKEN_STDIN=1'));

    // Trigger ensureGuestStartedUnlocked via cast to verify stdin token delivery
    await (
      wslDriver as unknown as { ensureGuestStartedUnlocked(): Promise<{ recreated: boolean }> }
    ).ensureGuestStartedUnlocked();
    const rotatedWslToken = wslDriver.getLauncherToken();
    assert.equal(
      capturedWslArgs.some((arg) => arg.includes(rotatedWslToken)),
      false,
      'spawned wsl.exe argv must never include the rotated launcher token',
    );
    assert.equal(capturedStdin.trim(), rotatedWslToken, 'WSL entrypoint must receive rotated launcher token via stdin');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('BaseHttpGuestVmDriver.setWorkspaceDir restores previous workspaceDir when validation throws', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-ws-rollback-'));
  const validWorkspace = join(dir, 'valid-space');
  const invalidWorkspace = join(dir, 'non-empty-space');
  mkdirSync(validWorkspace, { recursive: true });
  mkdirSync(invalidWorkspace, { recursive: true });
  writeFileSync(join(invalidWorkspace, 'user-file.txt'), 'existing data', 'utf8');

  try {
    const vm = new AppleContainerVmDriver({
      baseDataDir: dir,
      workspaceDir: validWorkspace,
      execContainer: async () => '',
    });

    await assert.rejects(
      () => vm.setWorkspaceDir(invalidWorkspace),
      /SPACE_DIR_NOT_EMPTY/,
      'Non-empty unsafe directory must be rejected with SPACE_DIR_NOT_EMPTY',
    );

    const runArgs = vm.buildContainerRunArgs();
    assert.equal(
      vm.workspaceDir,
      validWorkspace,
      'vm.workspaceDir must remain unchanged after failed setWorkspaceDir()',
    );
    assert.ok(
      runArgs.includes(`type=virtiofs,source=${validWorkspace},target=/workspace`),
      'workspaceDir must remain set to the previous valid directory after failed switch',
    );
    assert.equal(
      runArgs.some((arg) => arg.includes(invalidWorkspace)),
      false,
      'invalid workspaceDir must not leak into subsequent container run args',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AppleContainerVmDriver.buildContainerRunArgs rejects core mount paths with CSV delimiters or control characters', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-core-mount-check-'));
  try {
    const vmCommaWorkspace = new AppleContainerVmDriver({
      baseDataDir: dir,
      workspaceDir: join(dir, 'space,readonly'),
    });
    assert.throws(
      () => vmCommaWorkspace.buildContainerRunArgs(),
      /Invalid Apple Container mount path for workspaceDir/,
    );

    const vmNewlineBase = new AppleContainerVmDriver({
      baseDataDir: join(dir, 'apps\ninject'),
      workspaceDir: join(dir, 'ws'),
    });
    assert.throws(
      () => vmNewlineBase.buildContainerRunArgs(),
      /Invalid Apple Container mount path for appsDir/,
    );

    const vmCommaState = new AppleContainerVmDriver({
      baseDataDir: dir,
      workspaceDir: join(dir, 'ws'),
    });
    Object.assign(vmCommaState, { userStateDir: join(dir, 'state,bad') });
    assert.throws(
      () => vmCommaState.buildContainerRunArgs(),
      /Invalid Apple Container mount path for userStateDir/,
    );

    const vmCommaSecretDir = new AppleContainerVmDriver({
      baseDataDir: dir,
      workspaceDir: join(dir, 'ws'),
    });
    Object.assign(vmCommaSecretDir, {
      getLauncherSecretDirPath: () => join(dir, 'secret,bad'),
    });
    assert.throws(
      () => vmCommaSecretDir.buildContainerRunArgs(),
      /Invalid Apple Container mount path for launcherSecretDir/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AppleContainerVmDriver.buildContainerRunArgs ignores linked files and dot-segment mountNames', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-linked-mount-check-'));
  const validDir = join(dir, 'valid-project');
  const regularFile = join(dir, 'not-a-dir.txt');
  mkdirSync(validDir, { recursive: true });
  writeFileSync(regularFile, 'hello', 'utf8');

  try {
    const now = new Date().toISOString();
    const vm = new AppleContainerVmDriver({
      baseDataDir: dir,
      linkedFolders: [
        { id: '1', name: 'valid', hostPath: validDir, mountName: 'valid-project', readOnly: false, addedAt: now },
        { id: '2', name: 'file', hostPath: regularFile, mountName: 'regular-file', readOnly: true, addedAt: now },
        { id: '3', name: 'dot', hostPath: validDir, mountName: '.', readOnly: false, addedAt: now },
        { id: '4', name: 'dotdot', hostPath: validDir, mountName: '..', readOnly: false, addedAt: now },
      ],
    });

    const runArgs = vm.buildContainerRunArgs();
    assert.ok(
      runArgs.includes(`type=virtiofs,source=${validDir},target=/projects/valid-project`),
      'Valid linked directory must still be mounted',
    );
    assert.equal(
      runArgs.some((arg) => arg.includes('regular-file') || arg.includes(regularFile)),
      false,
      'Regular files must not be mounted as linked folders',
    );
    assert.equal(
      runArgs.some((arg) => arg.includes('target=/projects/.') || arg.includes('target=/projects/..')),
      false,
      'Dot-segment mount names (. and ..) must not be mounted',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AppleContainerVmDriver forwards AbortSignal on ensureSystemStarted and loadImageArchive', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-apple-abort-'));
  const seenCalls: Array<{ args: string[]; signal?: AbortSignal }> = [];
  try {
    const vm = new AppleContainerVmDriver({
      baseDataDir: dir,
      execContainer: async (args, _timeoutMs, signal) => {
        seenCalls.push({ args, signal });
        if (signal?.aborted) {
          throw new Error('Aborted');
        }
        return '';
      },
    });

    const controller1 = new AbortController();
    await vm.ensureSystemStarted(controller1.signal);
    assert.equal(seenCalls.length, 1);
    assert.deepEqual(seenCalls[0]!.args, ['system', 'status']);
    assert.ok(seenCalls[0]!.signal instanceof AbortSignal, 'ensureSystemStarted must forward an AbortSignal');
    assert.equal(seenCalls[0]!.signal!.aborted, false);
    assert.notEqual(
      seenCalls[0]!.signal,
      controller1.signal,
      'ensureSystemStarted must isolate caller AbortSignal behind a shared controller',
    );

    const controller2 = new AbortController();
    await vm.loadImageArchive('/tmp/test.tar', controller2.signal);
    assert.equal(seenCalls.length, 2);
    assert.deepEqual(seenCalls[1]!.args, ['image', 'load', '-i', '/tmp/test.tar']);
    assert.equal(seenCalls[1]!.signal, controller2.signal);

    const abortedController = new AbortController();
    abortedController.abort();
    await assert.rejects(() => vm.ensureSystemStarted(abortedController.signal));
    await assert.rejects(() => vm.loadImageArchive('/tmp/test.tar', abortedController.signal));
    assert.equal(seenCalls.length, 2, 'Pre-aborted signal must not spawn CLI commands');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AppleContainerVmDriver.ensureSystemStarted isolates initiating caller abort when a non-aborting caller waits', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-apple-abort-isolate-'));
  try {
    let forwardedSignal: AbortSignal | undefined;
    let resolveStatus!: (value: string) => void;
    let statusCalls = 0;

    const vm = new AppleContainerVmDriver({
      baseDataDir: dir,
      probeCacheTtlMs: 5_000,
      execContainer: async (args, _timeoutMs, signal) => {
        assert.deepEqual(args, ['system', 'status']);
        statusCalls += 1;
        forwardedSignal = signal;
        return await new Promise<string>((resolve, reject) => {
          resolveStatus = resolve;
          signal?.addEventListener(
            'abort',
            () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError', code: 'ABORT_ERR' })),
            { once: true },
          );
        });
      },
    });

    const initiatorController = new AbortController();
    const initiatorPromise = vm.ensureSystemStarted(initiatorController.signal);
    const waiterPromise = vm.ensureSystemStarted();

    assert.equal(statusCalls, 1);
    assert.ok(forwardedSignal instanceof AbortSignal);

    initiatorController.abort();
    await assert.rejects(
      () => initiatorPromise,
      (err: unknown) => {
        const e = err as { name?: string; code?: string };
        return e.name === 'AbortError' || e.code === 'ABORT_ERR';
      },
    );

    assert.equal(
      forwardedSignal.aborted,
      false,
      'Aborting the initiating caller must not cancel the shared startup while another caller waits',
    );

    resolveStatus('');
    await waiterPromise;
    assert.equal(vm.isEngineKnownActive(), true, 'Successful shared startup should populate probe cache');
    assert.equal(statusCalls, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AppleContainerVmDriver.ensureSystemStarted keeps startup alive when only the first of two cancellable callers aborts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-apple-abort-two-callers-'));
  try {
    let forwardedSignal: AbortSignal | undefined;
    let resolveStatus!: (value: string) => void;
    let statusCalls = 0;

    const vm = new AppleContainerVmDriver({
      baseDataDir: dir,
      probeCacheTtlMs: 5_000,
      execContainer: async (args, _timeoutMs, signal) => {
        assert.deepEqual(args, ['system', 'status']);
        statusCalls += 1;
        forwardedSignal = signal;
        return await new Promise<string>((resolve, reject) => {
          resolveStatus = resolve;
          signal?.addEventListener(
            'abort',
            () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError', code: 'ABORT_ERR' })),
            { once: true },
          );
        });
      },
    });

    const controller1 = new AbortController();
    const controller2 = new AbortController();
    const caller1 = vm.ensureSystemStarted(controller1.signal);
    const caller2 = vm.ensureSystemStarted(controller2.signal);

    assert.equal(statusCalls, 1);
    assert.ok(forwardedSignal instanceof AbortSignal);

    controller1.abort();
    await assert.rejects(
      () => caller1,
      (err: unknown) => {
        const e = err as { name?: string; code?: string };
        return e.name === 'AbortError' || e.code === 'ABORT_ERR';
      },
    );
    assert.equal(forwardedSignal.aborted, false, 'Second cancellable caller must keep shared startup alive');

    resolveStatus('');
    await caller2;
    assert.equal(vm.isEngineKnownActive(), true);
    assert.equal(statusCalls, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AppleContainerVmDriver.ensureSystemStarted aborts underlying CLI when the sole caller aborts and allows immediate retry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-apple-abort-sole-'));
  try {
    const forwardedSignals: Array<AbortSignal | undefined> = [];
    let abortEventCount = 0;
    let rejectFirstOnAbort!: (err: Error) => void;

    const vm = new AppleContainerVmDriver({
      baseDataDir: dir,
      probeCacheTtlMs: 5_000,
      execContainer: async (args, _timeoutMs, signal) => {
        assert.deepEqual(args, ['system', 'status']);
        forwardedSignals.push(signal);
        if (forwardedSignals.length === 1) {
          return await new Promise<string>((_resolve, reject) => {
            rejectFirstOnAbort = reject;
            signal?.addEventListener(
              'abort',
              () => {
                abortEventCount += 1;
              },
              { once: true },
            );
          });
        }
        return '';
      },
    });

    const soleController = new AbortController();
    const solePromise = vm.ensureSystemStarted(soleController.signal);
    assert.equal(forwardedSignals.length, 1);
    assert.ok(forwardedSignals[0] instanceof AbortSignal);
    assert.equal(forwardedSignals[0]!.aborted, false);

    soleController.abort();
    await assert.rejects(
      () => solePromise,
      (err: unknown) => {
        const e = err as { name?: string; code?: string };
        return e.name === 'AbortError' || e.code === 'ABORT_ERR';
      },
    );
    assert.equal(forwardedSignals[0]!.aborted, true, 'Aborting the sole caller must abort the underlying CLI signal');
    assert.equal(abortEventCount, 1);

    // Immediate retry (like forceRetry) must start a fresh job rather than attaching to the dying one
    const retryPromise = vm.ensureSystemStarted();
    assert.equal(forwardedSignals.length, 2, 'Immediate retry must launch a fresh startup job');
    await retryPromise;
    assert.equal(vm.isEngineKnownActive(), true);

    // Late rejection from the abandoned first job must not invalidate the fresh retry's cache
    rejectFirstOnAbort(Object.assign(new Error('Aborted'), { name: 'AbortError', code: 'ABORT_ERR' }));
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(vm.isEngineKnownActive(), true, 'Abandoned job rejection must not invalidate retry probe cache');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('buildHostToolEnv adds missing /usr/local/bin and /opt/homebrew/bin independently on darwin', () => {
  const withHomebrewOnly = buildHostToolEnv(
    { PATH: '/opt/homebrew/bin:/usr/bin:/bin' },
    'darwin',
  );
  assert.equal(withHomebrewOnly.PATH, '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin');

  const withUsrLocalOnly = buildHostToolEnv(
    { PATH: '/usr/local/bin:/usr/bin:/bin' },
    'darwin',
  );
  assert.equal(withUsrLocalOnly.PATH, '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin');

  const withBoth = buildHostToolEnv(
    { PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin' },
    'darwin',
  );
  assert.equal(withBoth.PATH, '/opt/homebrew/bin:/usr/local/bin:/usr/bin');

  const withSubstringOnly = buildHostToolEnv(
    { PATH: '/opt/homebrew/bin/sub:/usr/bin' },
    'darwin',
  );
  assert.equal(withSubstringOnly.PATH, '/opt/homebrew/bin:/usr/local/bin:/opt/homebrew/bin/sub:/usr/bin');

  const onLinux = buildHostToolEnv({ PATH: '/usr/bin:/bin' }, 'linux');
  assert.equal(onLinux.PATH, '/usr/bin:/bin');
});
