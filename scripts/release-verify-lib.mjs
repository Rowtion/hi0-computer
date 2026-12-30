/**
 * Shared release verification helpers (Node built-in modules only) used by
 * scripts/verify-release.mjs, scripts/verify-win-bundle.mjs, and
 * scripts/generate-release-manifest.mjs.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

export function verifyRuntimeAssetFreshness({
  runtimeDir,
  rootDir,
  bundleLabel = runtimeDir,
  rebuildHint = 'the bundle build script',
}) {
  const assetPairs = [
    {
      label: 'space-console/dist/index.html',
      staged: join(runtimeDir, 'apps', 'space-console', 'dist', 'index.html'),
      workspace: join(rootDir, 'apps', 'space-console', 'dist', 'index.html'),
    },
    {
      label: 'wland-hub/dist/firewall.py',
      staged: join(runtimeDir, 'packages', 'wland-hub', 'dist', 'firewall.py'),
      workspace: join(rootDir, 'packages', 'wland-hub', 'dist', 'firewall.py'),
    },
    {
      label: '@hi0/managed-agent/dist/index.js',
      staged: join(
        runtimeDir,
        'packages',
        'wland-hub',
        'node_modules',
        '@hi0',
        'managed-agent',
        'dist',
        'index.js',
      ),
      workspace: join(rootDir, 'packages', 'hi0-managed-agent', 'dist', 'index.js'),
    },
  ];

  for (const pair of assetPairs) {
    assert.ok(existsSync(pair.staged), `Missing staged asset ${pair.label} at ${pair.staged}`);
    assert.ok(existsSync(pair.workspace), `Missing workspace asset ${pair.label} at ${pair.workspace}`);
    assert.equal(
      sha256File(pair.staged),
      sha256File(pair.workspace),
      `${bundleLabel} contains stale ${pair.label} — rerun ${rebuildHint}`,
    );
  }
}

async function allocateEphemeralPort() {
  const port = await new Promise((resolvePort, rejectPort) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const allocated = typeof addr === 'object' && addr ? addr.port : 0;
      server.close(() => resolvePort(allocated));
    });
    server.on('error', rejectPort);
  });
  assert.ok(port > 0, 'Failed to allocate ephemeral port');
  return port;
}

async function waitForChildExit(child, timeoutMs = 3000) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolveExit) => {
    const timer = setTimeout(resolveExit, timeoutMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolveExit();
    });
  });
}

export async function verifyEmbeddedCliBoot({
  runtimeDir,
  nodeBinary,
  version,
  label = 'Bundled cli.js',
  tempDirPrefix = 'hi0-release-cli-boot-',
  sessionToken = 'release-verify-session-token-0123456789abcdef',
  sessionTitle = 'Release CLI Smoke',
  startupTimeoutMs = 15_000,
  baseEnv = process.env,
  envOverrides = {},
}) {
  const bundledCli = join(runtimeDir, 'packages', 'wland-hub', 'dist', 'cli.js');
  const bundledConsoleDist = join(runtimeDir, 'apps', 'space-console', 'dist');
  assert.ok(existsSync(nodeBinary), `Missing bundled node at ${nodeBinary}`);
  assert.ok(existsSync(bundledCli), `Missing bundled cli.js at ${bundledCli}`);

  const port = await allocateEphemeralPort();

  const tmpRoot = mkdtempSync(join(tmpdir(), tempDirPrefix));
  const dataDir = join(tmpRoot, 'data');
  const wsDir = join(tmpRoot, 'workspace');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });

  const resolvedOverrides =
    typeof envOverrides === 'function'
      ? envOverrides({ tmpRoot, dataDir, wsDir, port })
      : envOverrides;

  const childEnv = {
    ...baseEnv,
    HOME: tmpRoot,
    HI0_HUB_PORT: String(port),
    HI0_DATA_DIR: dataDir,
    HI0_WORKSPACE_DIR: wsDir,
    HI0_CONSOLE_DIST: bundledConsoleDist,
    HI0_HUB_SESSION_TOKEN: sessionToken,
    HI0_DISABLE_UPDATE_CHECK: '1',
    HI0_NO_VM: '1',
    ...resolvedOverrides,
  };
  delete childEnv.HI0_APP_VERSION;

  const child = spawn(nodeBinary, [bundledCli], {
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  let spawnError = null;
  child.on('error', (err) => {
    spawnError = err;
  });
  child.stdout?.on('data', (d) => {
    stdout += d.toString();
  });
  child.stderr?.on('data', (d) => {
    stderr += d.toString();
  });

  try {
    const deadline = Date.now() + startupTimeoutMs;
    let ready = false;
    while (Date.now() < deadline) {
      if (spawnError) {
        throw new Error(`${label} failed to spawn: ${spawnError.message}\nstdout=${stdout}\nstderr=${stderr}`);
      }
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(
          `${label} exited early (code=${child.exitCode}${child.signalCode ? `, signal=${child.signalCode}` : ''})\nstdout=${stdout}\nstderr=${stderr}`,
        );
      }
      try {
        const r = await fetch(`http://127.0.0.1:${port}/api/health`);
        if (r.ok) {
          ready = true;
          break;
        }
      } catch {
        // Retry until ready
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.ok(
      ready,
      `${label} timed out waiting for /api/health\nstdout=${stdout}\nstderr=${stderr}`,
    );

    const auth = { 'X-Hi0-Session-Token': sessionToken };
    for (const [ep, needsAuth] of [
      ['/', false],
      ['/api/health', false],
      ['/api/status', true],
      ['/api/managed/status', true],
      ['/api/managed/providers', true],
      ['/api/system/bootstrap', true],
      ['/api/space', true],
      ['/api/desktop/customization', true],
    ]) {
      const res = await fetch(`http://127.0.0.1:${port}${ep}`, {
        headers: needsAuth ? auth : {},
      });
      assert.equal(res.status, 200, `GET ${ep} failed with HTTP ${res.status}`);
      if (ep === '/api/status') {
        const statusBody = await res.json();
        assert.equal(
          statusBody?.appVersion,
          version,
          `GET /api/status reported appVersion='${statusBody?.appVersion}', expected '${version}'`,
        );
      }
    }

    const sessRes = await fetch(`http://127.0.0.1:${port}/api/managed/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth },
      body: JSON.stringify({ title: sessionTitle }),
    });
    assert.ok(
      sessRes.status === 200 || sessRes.status === 201,
      `POST /api/managed/sessions failed with HTTP ${sessRes.status}`,
    );
    const sessBody = await sessRes.json();
    assert.ok(sessBody?.ok && sessBody?.session?.id, 'Expected created session ID');

    return `port=${port}, appVersion=${version}, 9 endpoints + SQLite session create verified`;
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await waitForChildExit(child, 2000);
    }
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await waitForChildExit(child, 2000);
    }
    rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
