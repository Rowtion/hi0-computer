import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import * as net from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DevPortProxyManager } from '../src/dev-port-proxy.js';
import { DockerVmDriver } from '../src/docker-vm-driver.js';
import { loadFirewallScript } from '../src/network-egress.js';
import { AppleContainerVmDriver, type GuestExecSpec } from '../src/vm-driver.js';
import {
  buildGuestCapLockedUserExecArgs,
  buildWslCgroupCapLockedUserExecArgs,
  GUEST_SETPRIV_ARGS,
} from '../src/vm-exec-security.js';
import { WslVmDriver } from '../src/wsl-vm-driver.js';

test('P0-4b: AppleContainerVmDriver provisions per-boot HI0_LAUNCHER_TOKEN, exposes getLauncherAuthHeaders, and scrubs shelluser env', () => {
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

    // Passed into container env in buildContainerRunArgs
    const runArgs = vm1.buildContainerRunArgs();
    assert.ok(
      runArgs.includes(`HI0_LAUNCHER_TOKEN=${tok1}`),
      'buildContainerRunArgs must pass -e HI0_LAUNCHER_TOKEN=<token>',
    );

    // shelluser spawns scrub HI0_LAUNCHER_TOKEN so unprivileged shelluser never inherits it
    const pyShellSpec = vm1.buildGuestPythonSpawnSpec(
      ['-c', 'import os; print(os.environ.get("HI0_LAUNCHER_TOKEN"))'],
      {
        user: 'shelluser',
      },
    );
    const envIdx = pyShellSpec.args.indexOf('/usr/bin/env');
    assert.ok(envIdx >= 0, 'shelluser python spawn must invoke /usr/bin/env -u HI0_LAUNCHER_TOKEN');
    assert.equal(pyShellSpec.args[envIdx + 1], '-u');
    assert.equal(pyShellSpec.args[envIdx + 2], 'HI0_LAUNCHER_TOKEN');

    // root spawn does not need shelluser scrub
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
  const received: Array<{ method: string; url: string; token: string | undefined; body: string }> =
    [];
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
        res.end(
          JSON.stringify({
            ok: false,
            error: 'Forbidden: missing or invalid X-Hi0-Launcher-Token',
          }),
        );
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

    assert.ok(
      received.length >= 14,
      `Expected at least 14 authenticated launcher requests, got ${received.length}`,
    );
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

test('P0-4b integration: DockerVmDriver and WslVmDriver wire HI0_LAUNCHER_TOKEN, scrub shelluser, and auth probeLauncherPort', async () => {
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
    assert.ok(dockerRunArgs.includes(`HI0_LAUNCHER_TOKEN=${expectedToken}`));
    const dockerShellPy = dockerVm.buildGuestPythonSpawnSpec(['-c', 'pass'], { user: 'shelluser' });
    const dockerEnvIdx = dockerShellPy.args.indexOf('/usr/bin/env');
    assert.ok(dockerEnvIdx >= 0);
    assert.equal(dockerShellPy.args[dockerEnvIdx + 1], '-u');
    assert.equal(dockerShellPy.args[dockerEnvIdx + 2], 'HI0_LAUNCHER_TOKEN');
    assert.equal(
      dockerVm
        .buildGuestPythonSpawnSpec(['-c', 'pass'], { user: 'root' })
        .args.includes('/usr/bin/env'),
      false,
    );

    const wslVm = new WslVmDriver({
      baseDataDir: dir,
      launcherPort: addr.port + 1,
      displayPort: 19080,
      launcherToken: expectedToken,
    });
    const wslEntryArgs = wslVm.buildEntrypointCommandArgs();
    assert.ok(wslEntryArgs.includes(`HI0_LAUNCHER_TOKEN=${expectedToken}`));
    const wslShellPy = wslVm.buildGuestPythonSpawnSpec(['-c', 'pass'], { user: 'shelluser' });
    const wslEnvIdx = wslShellPy.args.indexOf('/usr/bin/env');
    assert.ok(wslEnvIdx >= 0);
    assert.equal(wslShellPy.args[wslEnvIdx + 1], '-u');
    assert.equal(wslShellPy.args[wslEnvIdx + 2], 'HI0_LAUNCHER_TOKEN');
    assert.equal(
      wslVm
        .buildGuestPythonSpawnSpec(['-c', 'pass'], { user: 'root' })
        .args.includes('/usr/bin/env'),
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
    exposeShellSpec(cmd: string, cwd: string): GuestExecSpec {
      return this.buildShellExecSpec(cmd, cwd);
    }
    exposePythonExecSpec(py: string, arg: string): GuestExecSpec {
      return this.buildGuestPythonExecSpec(py, arg);
    }
  }
  class InspectDockerDriver extends DockerVmDriver {
    exposeShellSpec(cmd: string, cwd: string): GuestExecSpec {
      return this.buildShellExecSpec(cmd, cwd);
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
    assert.equal(
      spec.args.includes('--no-new-privs'),
      false,
      `${label}: must NOT pass --no-new-privs`,
    );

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
      [
        '/usr/bin/env',
        '-u',
        'HI0_LAUNCHER_TOKEN',
        'HOME=/home/guiuser',
        'USER=guiuser',
        'LOGNAME=guiuser',
      ],
      `${label}: must scrub HI0_LAUNCHER_TOKEN and set guiuser HOME/USER/LOGNAME before setpriv`,
    );
    const setprivIdx = spec.args.indexOf('setpriv');
    assert.equal(
      setprivIdx,
      envIdx + 6,
      `${label}: setpriv must immediately follow /usr/bin/env vars`,
    );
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
      {
        name: 'apple',
        d: new InspectAppleDriver({
          baseDataDir: dir,
          egressPolicy: { mode: 'allowlist', allowedDomains: ['pypi.org'] },
        }),
      },
      {
        name: 'docker',
        d: new InspectDockerDriver({
          baseDataDir: dir,
          egressPolicy: { mode: 'allowlist', allowedDomains: ['pypi.org'] },
        }),
      },
      {
        name: 'wsl',
        d: new InspectWslDriver({
          baseDataDir: dir,
          egressPolicy: { mode: 'allowlist', allowedDomains: ['pypi.org'] },
        }),
      },
    ] as const;

    for (const { name, d } of drivers) {
      const isWsl = name === 'wsl';
      const shSpec = d.exposeShellSpec('sudo apt-get update', '/workspace/sub');
      assertCapLockedUserSpec(
        shSpec,
        `${name}:shell`,
        ['/bin/bash', '-lc', 'sudo apt-get update'],
        isWsl,
      );
      assert.ok(shSpec.args.includes('/workspace/sub'), `${name}:shell must preserve cwd`);

      const pyExecSpec = d.exposePythonExecSpec('print(1)', 'foot');
      assertCapLockedUserSpec(
        pyExecSpec,
        `${name}:pyExec`,
        ['python3', '-c', 'print(1)', 'foot'],
        isWsl,
      );

      const pyGuiSpec = d.buildGuestPythonSpawnSpec(['-u', '-c', 'pass'], {
        cwd: '/workspace',
        user: 'guiuser',
      });
      assertCapLockedUserSpec(pyGuiSpec, `${name}:pyGui`, ['python3', '-u', '-c', 'pass'], isWsl);

      const pyLegacyShellSpec = d.buildGuestPythonSpawnSpec(['-c', 'pass'], {
        cwd: '/workspace',
        user: 'shelluser',
      });
      assertCapLockedUserSpec(
        pyLegacyShellSpec,
        `${name}:pyShelluser`,
        ['python3', '-c', 'pass'],
        isWsl,
      );

      const codeModeSpec = d.buildCodeModeSpawnSpec('print("hi")', '/workspace');
      assertCapLockedUserSpec(
        codeModeSpec,
        `${name}:codeMode`,
        ['python3', '-u', '-c', 'print("hi")'],
        isWsl,
      );

      const rootSpec = d.buildGuestPythonSpawnSpec(['-', '{}'], {
        cwd: '/workspace',
        user: 'root',
        interactive: true,
      });
      assert.equal(
        rootSpec.args.includes('setpriv'),
        false,
        `${name}:root spawn must NOT drop caps`,
      );
      assert.equal(
        rootSpec.args.includes('/usr/bin/env'),
        false,
        `${name}:root spawn must NOT scrub env`,
      );
    }

    // DockerVmDriver also forwards egress policy env vars on container creation
    const dockerRunArgs = (drivers[1].d as InspectDockerDriver).buildContainerRunArgs();
    assert.ok(dockerRunArgs.includes('HI0_EGRESS_MODE=allowlist'));
    assert.ok(dockerRunArgs.includes('HI0_EGRESS_ALLOWED_DOMAINS=pypi.org'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Plan A security: ensureRunning pushes host-authoritative single-source firewall.sh via root stdin on boot and reconnect', async () => {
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
        apps: [
          {
            id: 'foot',
            title: 'Terminal',
            kind: 'builtin',
            installed: true,
            preinstalled: true,
            running: false,
            pid: null,
          },
        ],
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
    protected override async ensureGuestStartedUnlocked(): Promise<void> {}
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

    // 1. Default mode ('all'): boot/reconnect MUST push single-source firewall.sh via root stdin
    const st1 = await vm.ensureRunning();
    assert.equal(st1.waylandReady, true);
    assert.equal(st1.firewallActive, true);
    assert.deepEqual(st1.blockedCidrs, ['10.0.0.0/8', '169.254.0.0/16']);
    assert.equal(pushedPayloads.length, 1);
    assert.deepEqual(pushedPayloads[0]?.argv.slice(0, 3), ['/bin/sh', '-s', '--']);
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
