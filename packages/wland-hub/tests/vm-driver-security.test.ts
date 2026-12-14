import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import * as net from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DevPortProxyManager } from '../src/dev-port-proxy.js';
import { DockerVmDriver } from '../src/docker-vm-driver.js';
import { AppleContainerVmDriver } from '../src/vm-driver.js';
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
    const pyShellSpec = vm1.buildGuestPythonSpawnSpec(['-c', 'import os; print(os.environ.get("HI0_LAUNCHER_TOKEN"))'], {
      user: 'shelluser',
    });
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
    await vm.installApp('ripgrep');
    await vm.uninstallApp('ripgrep');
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
    await vm.getCapabilities();
    await vm.installCapabilities(['python']);
    await vm.uninstallCapability('python');
    await vm.browserRequest('GET', '/browser/tabs');

    assert.ok(received.length >= 20, `Expected at least 20 authenticated launcher requests, got ${received.length}`);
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
    assert.ok(wslEntryArgs.includes(`HI0_LAUNCHER_TOKEN=${expectedToken}`));
    const wslShellPy = wslVm.buildGuestPythonSpawnSpec(['-c', 'pass'], { user: 'shelluser' });
    const wslEnvIdx = wslShellPy.args.indexOf('/usr/bin/env');
    assert.ok(wslEnvIdx >= 0);
    assert.equal(wslShellPy.args[wslEnvIdx + 1], '-u');
    assert.equal(wslShellPy.args[wslEnvIdx + 2], 'HI0_LAUNCHER_TOKEN');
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
    getHubPort: () => 17700,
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
