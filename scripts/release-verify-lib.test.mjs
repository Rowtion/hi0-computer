import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import {
  sha256File,
  verifyEmbeddedCliBoot,
  verifyRuntimeAssetFreshness,
} from './release-verify-lib.mjs';

function writeFile(rootDir, relPath, content) {
  const absPath = join(rootDir, relPath);
  mkdirSync(dirname(absPath), { recursive: true });
  writeFileSync(absPath, content, 'utf8');
  return absPath;
}

function createFreshRuntimeFixture() {
  const rootDir = mkdtempSync(join(tmpdir(), 'hi0-release-verify-lib-test-'));
  const runtimeDir = join(rootDir, 'staged-runtime');
  const pairs = [
    ['apps/space-console/dist/index.html', 'apps/space-console/dist/index.html', '<html>ok</html>'],
    ['packages/wland-hub/dist/firewall.py', 'packages/wland-hub/dist/firewall.py', 'print("ok")\n'],
    [
      'packages/hi0-managed-agent/dist/index.js',
      'packages/wland-hub/node_modules/@hi0/managed-agent/dist/index.js',
      'export const ok = true;\n',
    ],
  ];
  for (const [wsRel, stagedRel, content] of pairs) {
    writeFile(rootDir, wsRel, content);
    writeFile(runtimeDir, stagedRel, content);
  }
  return { rootDir, runtimeDir };
}

function createStubCliFixture({ appVersion = '0.4.0', exitImmediately = false, recordPath } = {}) {
  const rootDir = mkdtempSync(join(tmpdir(), 'hi0-release-cli-stub-'));
  const runtimeDir = join(rootDir, 'runtime');
  mkdirSync(join(runtimeDir, 'apps', 'space-console', 'dist'), { recursive: true });

  const cliSource = exitImmediately
    ? `
console.log('boot-stdout');
console.error('boot-stderr');
process.exit(42);
`
    : `
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';

const port = Number(process.env.HI0_HUB_PORT);
const token = process.env.HI0_HUB_SESSION_TOKEN;
const recordPath = ${JSON.stringify(recordPath || '')};
const seenRequests = [];

const server = createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  seenRequests.push({
    method: req.method,
    path: url.pathname,
    token: req.headers['x-hi0-session-token'] || null,
  });

  const publicPaths = new Set(['/', '/api/health']);
  if (!publicPaths.has(url.pathname) && req.headers['x-hi0-session-token'] !== token) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false }));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/status') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, appVersion: ${JSON.stringify(appVersion)} }));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/managed/sessions') {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString();
    });
    req.on('end', () => {
      const parsed = body ? JSON.parse(body) : {};
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, session: { id: 'sess-123', title: parsed.title } }));
    });
    return;
  }

  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true }));
});

function shutdown(signal) {
  if (recordPath) {
    writeFileSync(
      recordPath,
      JSON.stringify({
        signal,
        hadAppVersion: Object.prototype.hasOwnProperty.call(process.env, 'HI0_APP_VERSION'),
        homeDir: process.env.HOME,
        extraMarker: process.env.HI0_TEST_MARKER || null,
        seenRequests,
      }),
      'utf8',
    );
  }
  server.close(() => process.exit(0));
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
server.listen(port, '127.0.0.1');
`;

  writeFile(runtimeDir, 'packages/wland-hub/dist/cli.js', cliSource);
  return { rootDir, runtimeDir };
}

test('sha256File returns lowercase hex SHA-256 digest', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-sha256-test-'));
  try {
    const filePath = writeFile(dir, 'sample.txt', 'abc');
    // Standard NIST FIPS 180-4 SHA-256 test vector for "abc"
    assert.equal(
      sha256File(filePath),
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyRuntimeAssetFreshness passes when all three runtime assets match workspace dist', () => {
  const fixture = createFreshRuntimeFixture();
  try {
    verifyRuntimeAssetFreshness({
      runtimeDir: fixture.runtimeDir,
      rootDir: fixture.rootDir,
      bundleLabel: 'dist/Hi0.app',
      rebuildHint: 'pnpm mac:dmg',
    });
  } finally {
    rmSync(fixture.rootDir, { recursive: true, force: true });
  }
});

test('verifyRuntimeAssetFreshness throws with bundleLabel and rebuildHint when an asset is stale', () => {
  const fixture = createFreshRuntimeFixture();
  try {
    writeFile(fixture.runtimeDir, 'packages/wland-hub/dist/firewall.py', 'print("stale")\n');
    assert.throws(
      () =>
        verifyRuntimeAssetFreshness({
          runtimeDir: fixture.runtimeDir,
          rootDir: fixture.rootDir,
          bundleLabel: 'dist/Hi0-win-x64',
          rebuildHint: 'scripts/build-win.ps1',
        }),
      /dist\/Hi0-win-x64 contains stale wland-hub\/dist\/firewall\.py — rerun scripts\/build-win\.ps1/,
    );
  } finally {
    rmSync(fixture.rootDir, { recursive: true, force: true });
  }
});

test('verifyRuntimeAssetFreshness throws when a staged asset is missing', () => {
  const fixture = createFreshRuntimeFixture();
  try {
    rmSync(join(fixture.runtimeDir, 'apps/space-console/dist/index.html'));
    assert.throws(
      () =>
        verifyRuntimeAssetFreshness({
          runtimeDir: fixture.runtimeDir,
          rootDir: fixture.rootDir,
          bundleLabel: 'dist/Hi0.app',
          rebuildHint: 'pnpm mac:dmg',
        }),
      /Missing staged asset space-console\/dist\/index\.html/,
    );
  } finally {
    rmSync(fixture.rootDir, { recursive: true, force: true });
  }
});

test('verifyEmbeddedCliBoot strips HI0_APP_VERSION, validates endpoints + appVersion, and cleans up', async () => {
  const recordDir = mkdtempSync(join(tmpdir(), 'hi0-release-cli-record-'));
  const recordPath = join(recordDir, 'record.json');
  const fixture = createStubCliFixture({ appVersion: '0.4.0', recordPath });

  const prevAppVersion = process.env.HI0_APP_VERSION;
  process.env.HI0_APP_VERSION = '9.9.9-leaked';
  try {
    const summary = await verifyEmbeddedCliBoot({
      runtimeDir: fixture.runtimeDir,
      nodeBinary: process.execPath,
      version: '0.4.0',
      label: 'Test Stub cli.js',
      tempDirPrefix: 'hi0-test-boot-',
      sessionToken: 'test-session-token-1234',
      sessionTitle: 'Unit Test Smoke',
      startupTimeoutMs: 5_000,
      envOverrides: { HI0_TEST_MARKER: 'present', HI0_APP_VERSION: '8.8.8-override' },
    });

    assert.match(summary, /port=\d+, appVersion=0\.4\.0, 9 endpoints \+ SQLite session create verified/);

    const recorded = JSON.parse(readFileSync(recordPath, 'utf8'));
    assert.equal(recorded.hadAppVersion, false, 'HI0_APP_VERSION must be stripped from child env');
    assert.equal(recorded.extraMarker, 'present');
    assert.equal(recorded.signal, 'SIGTERM');
    assert.equal(existsSync(recorded.homeDir), false, 'Temp directory must be removed after boot test');

    const visitedPaths = new Set(recorded.seenRequests.map((r) => `${r.method} ${r.path}`));
    for (const expected of [
      'GET /',
      'GET /api/health',
      'GET /api/status',
      'GET /api/managed/status',
      'GET /api/managed/providers',
      'GET /api/system/bootstrap',
      'GET /api/space',
      'GET /api/desktop/customization',
      'POST /api/managed/sessions',
    ]) {
      assert.ok(visitedPaths.has(expected), `Expected probe for ${expected}`);
    }
  } finally {
    if (prevAppVersion === undefined) {
      delete process.env.HI0_APP_VERSION;
    } else {
      process.env.HI0_APP_VERSION = prevAppVersion;
    }
    rmSync(fixture.rootDir, { recursive: true, force: true });
    rmSync(recordDir, { recursive: true, force: true });
  }
});

test('verifyEmbeddedCliBoot fails on /api/status appVersion mismatch and cleans up temp dir', async () => {
  const recordDir = mkdtempSync(join(tmpdir(), 'hi0-release-cli-mismatch-'));
  const recordPath = join(recordDir, 'record.json');
  const fixture = createStubCliFixture({ appVersion: '0.3.9', recordPath });

  try {
    await assert.rejects(
      () =>
        verifyEmbeddedCliBoot({
          runtimeDir: fixture.runtimeDir,
          nodeBinary: process.execPath,
          version: '0.4.0',
          startupTimeoutMs: 5_000,
        }),
      /GET \/api\/status reported appVersion='0\.3\.9', expected '0\.4\.0'/,
    );

    const recorded = JSON.parse(readFileSync(recordPath, 'utf8'));
    assert.equal(recorded.signal, 'SIGTERM');
    assert.equal(existsSync(recorded.homeDir), false, 'Temp directory must be cleaned up on failure');
  } finally {
    rmSync(fixture.rootDir, { recursive: true, force: true });
    rmSync(recordDir, { recursive: true, force: true });
  }
});

test('verifyEmbeddedCliBoot reports early child exit with stdout and stderr', async () => {
  const fixture = createStubCliFixture({ exitImmediately: true });
  try {
    await assert.rejects(
      () =>
        verifyEmbeddedCliBoot({
          runtimeDir: fixture.runtimeDir,
          nodeBinary: process.execPath,
          version: '0.4.0',
          label: 'Stub Early Exit cli.js',
          startupTimeoutMs: 5_000,
        }),
      /Stub Early Exit cli\.js exited early \(code=42\)[\s\S]*boot-stdout[\s\S]*boot-stderr/,
    );
  } finally {
    rmSync(fixture.rootDir, { recursive: true, force: true });
  }
});
