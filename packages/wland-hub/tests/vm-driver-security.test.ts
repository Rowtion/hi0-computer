import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AppleContainerVmDriver } from '../src/vm-driver.js';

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
