import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DockerVmDriver } from '../src/docker-vm-driver.js';
import { createHubServer } from '../src/server.js';
import { expandWindowAppNeedles } from '../src/shadow-compositor.js';
import { OsUserManager } from '../src/users.js';

test('Hub defaults to X-Frame-Options DENY and enables sanitized CSP frame-ancestors only when opted in', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'hi0-embed-hub-'));
  const staticDir = join(baseDir, 'static');
  const spaceDir = join(baseDir, 'space');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(staticDir, { recursive: true });
  writeFileSync(
    join(staticDir, 'index.html'),
    '<!doctype html><html><body>Hi0</body></html>',
    'utf8',
  );

  const lockedHub = await createHubServer({
    port: 0,
    baseDataDir: baseDir,
    workspaceDir: spaceDir,
    staticDir,
  });

  const embedHub = await createHubServer({
    port: 0,
    baseDataDir: baseDir,
    workspaceDir: spaceDir,
    staticDir,
    allowedFrameAncestors: [
      'https://*.vercel.app',
      'http://localhost:3000',
      'https://evil.invalid;\r\nX-Injected: 1',
    ],
  });

  try {
    const lockedRes = await fetch(`${lockedHub.url}/`);
    assert.equal(lockedRes.status, 200);
    assert.equal(lockedRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(lockedRes.headers.get('content-security-policy'), "frame-ancestors 'none'");

    const embedRes = await fetch(`${embedHub.url}/?embed=1`);
    assert.equal(embedRes.status, 200);
    assert.equal(embedRes.headers.get('x-frame-options'), null);
    assert.equal(
      embedRes.headers.get('content-security-policy'),
      "frame-ancestors 'self' https://*.vercel.app http://localhost:3000",
    );
  } finally {
    await lockedHub.close();
    await embedHub.close();
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('DockerVmDriver localMode builds local python3/runuser Code Mode spawn spec without docker CLI', () => {
  const driver = new DockerVmDriver({ localMode: true });
  const spec = driver.buildCodeModeSpawnSpec('print("ok")', '/workspace');
  assert.notEqual(spec.command, 'docker');
  assert.ok(spec.args.includes('python3') || spec.command === 'python3');
  assert.ok(spec.args.includes('print("ok")'));
});

test('OsUserManager resolves custom agent token profile cleanly', () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'hi0-eve-user-'));
  try {
    const users = new OsUserManager({
      storePath: join(baseDir, 'users.json'),
    });
    const eveUser = users.resolveOrCreate('eve', 'mcp-host');
    assert.equal(eveUser.id, 'eve');
    assert.equal(eveUser.name, 'Eve');
    assert.ok(eveUser.token.length >= 16);
    users.close();
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('POST /api/control/idle settles AGENT_CONTROL back to unlocked idle and retired /api/demo & /api/traces routes return 404', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'hi0-idle-demo-'));
  const spaceDir = join(baseDir, 'space');
  const hub = await createHubServer({
    port: 0,
    baseDataDir: baseDir,
    workspaceDir: spaceDir,
    initialControlState: 'AGENT_CONTROL',
    initialControlLocked: false,
  });

  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    const idleRes = await fetch(`${hub.url}/api/control/idle`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(idleRes.status, 200);
    const idleBody = (await idleRes.json()) as {
      ok: boolean;
      settled: boolean;
      control: { state: string; locked: boolean; idleYielded: boolean };
    };
    assert.equal(idleBody.ok, true);
    assert.equal(idleBody.settled, true);
    assert.equal(idleBody.control.state, 'HUMAN_TAKEOVER');
    assert.equal(idleBody.control.locked, false);
    assert.equal(idleBody.control.idleYielded, true);

    const pingRes = await fetch(`${hub.url}/api/demo/ping`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(pingRes.status, 404);

    const liveRes = await fetch(`${hub.url}/api/traces/live`, { headers: authHeaders });
    assert.equal(liveRes.status, 404);

    const layoutRes = await fetch(`${hub.url}/api/windows/layout`, { headers: authHeaders });
    assert.equal(layoutRes.status, 200);
    const layoutData = (await layoutRes.json()) as { ok?: boolean; windows?: unknown[] };
    assert.equal(layoutData.ok, true);
    assert.ok(Array.isArray(layoutData.windows));
  } finally {
    await hub.close();
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('expandWindowAppNeedles maps chromium to hosted chrome-127.0.0.1__browser_t_ appIds', () => {
  const needles = expandWindowAppNeedles('chromium');
  assert.ok(needles.some((n) => 'chrome-127.0.0.1__browser_t_t1-default'.includes(n)));
  assert.ok(!needles.some((n) => 'com.microsoft.vscode'.includes(n)));
});
