import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AppIconStore, isValidAppIconId } from '../src/app-icons.js';
import { AppleContainerVmDriver, type GuestAppInfo, type GuestExecSpec } from '../src/vm-driver.js';

function makeApp(id: string): GuestAppInfo {
  return {
    id,
    title: id,
    kind: 'desktop',
    installed: true,
    preinstalled: false,
    running: false,
    pid: null,
  };
}

test('isValidAppIconId rejects path traversal and accepts normal app IDs', () => {
  assert.equal(isValidAppIconId('chromium'), true);
  assert.equal(isValidAppIconId('webapp-excalidraw'), true);
  assert.equal(isValidAppIconId('org.xfce.mousepad'), true);
  assert.equal(isValidAppIconId('../etc/passwd'), false);
  assert.equal(isValidAppIconId('a/b'), false);
  assert.equal(isValidAppIconId(''), false);
});

test('AppIconStore caches container-extracted icons on disk and invalidates cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-icons-test-'));
  try {
    const store = new AppIconStore(dir);
    let calls = 0;
    const fakeSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>');

    const app = {
      id: 'foot',
      title: 'Terminal',
      kind: 'builtin' as const,
      installed: true,
      preinstalled: true,
      running: false,
      pid: null,
    };

    const first = await store.resolveIcon(app, async () => {
      calls++;
      return { data: fakeSvg, contentType: 'image/svg+xml', ext: 'svg' };
    });
    assert.equal(first?.contentType, 'image/svg+xml');
    assert.equal(calls, 1);

    // Second lookup comes from memory/disk cache without invoking container again
    const second = await store.resolveIcon(app, async () => {
      calls++;
      return null;
    });
    assert.equal(second?.data.toString('utf8'), fakeSvg.toString('utf8'));
    assert.equal(calls, 1);

    // Fresh store instance reads directly from disk cache
    const store2 = new AppIconStore(dir);
    const third = await store2.resolveIcon(app, async () => {
      calls++;
      return null;
    });
    assert.equal(third?.contentType, 'image/svg+xml');
    assert.equal(calls, 1);

    // Invalidation clears memory + disk
    store2.invalidate('foot');
    const fourth = await store2.resolveIcon(app, async () => {
      calls++;
      return null;
    });
    assert.equal(fourth, null);
    assert.equal(calls, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AppIconStore uses async fs/promises, enforces cross-app concurrency cap, and preserves negative cache & inFlight dedup', async (t) => {
  const srcText = readFileSync(new URL('../src/app-icons.ts', import.meta.url), 'utf8');
  assert.equal(srcText.includes("from 'node:fs'"), false, 'app-icons.ts must not import sync node:fs');
  assert.equal(srcText.includes('Sync('), false, 'app-icons.ts must not call sync fs methods');

  const dir = mkdtempSync(join(tmpdir(), 'hi0-icons-async-'));
  try {
    const readSpy = t.mock.method(fsPromises, 'readFile');
    const writeSpy = t.mock.method(fsPromises, 'writeFile');

    const store = new AppIconStore(dir, { maxConcurrentReads: 3 });
    let active = 0;
    let peakActive = 0;
    const seenIds: string[] = [];

    const reader = async (appId: string) => {
      seenIds.push(appId);
      active += 1;
      peakActive = Math.max(peakActive, active);
      await new Promise((r) => setTimeout(r, 20));
      active -= 1;
      if (appId === 'missing-app') return null;
      return {
        data: Buffer.from(`<svg>${appId}</svg>`),
        contentType: 'image/svg+xml',
        ext: 'svg',
      };
    };

    // Launch 10 distinct apps + 3 duplicates of app-1 in parallel
    const apps = [
      ...Array.from({ length: 9 }, (_, i) => makeApp(`app-${i + 1}`)),
      makeApp('app-1'),
      makeApp('app-1'),
      makeApp('missing-app'),
    ];
    const results = await Promise.all(apps.map((a) => store.resolveIcon(a, reader)));

    assert.equal(peakActive, 3, 'Cross-app concurrency must be bounded by maxConcurrentReads');
    assert.equal(
      seenIds.filter((id) => id === 'app-1').length,
      1,
      'Concurrent same-ID requests must be deduplicated via inFlight',
    );
    assert.equal(results[results.length - 1], null);
    assert.ok(readSpy.mock.callCount() > 0, 'Must use async fsPromises.readFile');
    assert.ok(writeSpy.mock.callCount() >= 9, 'Must use async fsPromises.writeFile');

    // Negative cache skips reader on immediate retry for missing-app
    let retryCalls = 0;
    const negRetry = await store.resolveIcon(makeApp('missing-app'), async () => {
      retryCalls += 1;
      return null;
    });
    assert.equal(negRetry, null);
    assert.equal(retryCalls, 0, '15s negative cache must suppress repeat guest reads');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('BaseHttpGuestVmDriver.readAppIcon uses launcher HTTP endpoint first, skips exec on 200/204/403, and falls back only on 404 or localMode', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-vm-icon-http-'));
  const expectedToken = 'b'.repeat(64);
  const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect width="8" height="8"/></svg>');
  const received: Array<{ url: string; token: string | undefined }> = [];

  const srv = createServer((req, res) => {
    const tokenHeader = req.headers['x-hi0-launcher-token'];
    const token = Array.isArray(tokenHeader) ? tokenHeader[0] : tokenHeader;
    received.push({ url: req.url ?? '', token });
    if (token !== expectedToken) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Forbidden' }));
      return;
    }
    if (req.url === '/apps/hit-app/icon') {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
      res.end(svgBytes);
      return;
    }
    if (req.url === '/apps/miss-app/icon') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.url === '/apps/legacy-404/icon') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Not found' }));
      return;
    }
    if (req.url === '/apps/err-500/icon') {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Internal error' }));
      return;
    }
    res.writeHead(204);
    res.end();
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address();
  assert.ok(addr && typeof addr === 'object');

  class TestIconVmDriver extends AppleContainerVmDriver {
    public execFallbackCalls: string[] = [];

    protected override buildGuestPythonExecSpec(_pyScript: string, arg: string): GuestExecSpec {
      this.execFallbackCalls.push(arg);
      const fakePayload = JSON.stringify({
        ext: 'png',
        mime: 'image/png',
        b64: Buffer.from('\x89PNG\r\n\x1a\nfallback', 'latin1').toString('base64'),
      });
      return {
        command: process.execPath,
        args: ['-e', `process.stdout.write(${JSON.stringify(fakePayload)})`],
      };
    }
  }

  try {
    const vm = new TestIconVmDriver({
      baseDataDir: dir,
      launcherPort: addr.port,
      launcherToken: expectedToken,
    });

    // 1. HTTP 200 hit: returns icon bytes and NEVER spawns a subprocess
    const hit = await vm.readAppIcon('hit-app');
    assert.ok(hit);
    assert.equal(hit.contentType, 'image/svg+xml');
    assert.equal(hit.ext, 'svg');
    assert.deepEqual(hit.data, svgBytes);
    assert.deepEqual(
      vm.execFallbackCalls,
      [],
      'Regression: readAppIcon must not invoke buildGuestPythonExecSpec when HTTP 200 succeeds',
    );
    assert.equal(received[0]?.url, '/apps/hit-app/icon');
    assert.equal(received[0]?.token, expectedToken);

    // 2. HTTP 204 miss: returns null without exec fallback
    const miss = await vm.readAppIcon('miss-app');
    assert.equal(miss, null);
    assert.deepEqual(
      vm.execFallbackCalls,
      [],
      'HTTP 204 must be treated as a miss without exec fallback',
    );

    // 3. HTTP 500 error: returns null without exec fallback
    const err500 = await vm.readAppIcon('err-500');
    assert.equal(err500, null);
    assert.deepEqual(
      vm.execFallbackCalls,
      [],
      'HTTP 500 must not trigger exec fallback',
    );

    // 4. HTTP 403 unauthorized: returns null without exec fallback
    const badAuthVm = new TestIconVmDriver({
      baseDataDir: dir,
      launcherPort: addr.port,
      launcherToken: 'c'.repeat(64),
    });
    const forbidden = await badAuthVm.readAppIcon('hit-app');
    assert.equal(forbidden, null);
    assert.deepEqual(
      badAuthVm.execFallbackCalls,
      [],
      'HTTP 403 must not trigger exec fallback',
    );

    // 5. HTTP 404 (older guest image): falls back to buildGuestPythonExecSpec
    const fallback = await vm.readAppIcon('legacy-404');
    assert.ok(fallback);
    assert.equal(fallback.contentType, 'image/png');
    assert.equal(fallback.ext, 'png');
    assert.deepEqual(vm.execFallbackCalls, ['legacy-404']);

    // 6. localMode skips HTTP endpoint and uses local python3 fallback
    const reqCountBeforeLocal = received.length;
    const localVm = new TestIconVmDriver({
      baseDataDir: dir,
      launcherPort: addr.port,
      launcherToken: expectedToken,
      localMode: true,
    });
    const localResult = await localVm.readAppIcon('nonexistent-local-app-xyz');
    assert.equal(localResult, null);
    assert.equal(
      received.length,
      reqCountBeforeLocal,
      'localMode must not send HTTP requests to guest launcher',
    );
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});
