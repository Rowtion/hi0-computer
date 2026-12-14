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
  writeFileSync(join(staticDir, 'index.html'), '<!doctype html><html><body>Hi0</body></html>', 'utf8');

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

test('OsUserManager resolves Vercel eve agent identity profile cleanly', () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'hi0-eve-user-'));
  try {
    const users = new OsUserManager({
      storePath: join(baseDir, 'users.json'),
      workspaceDir: join(baseDir, 'space'),
    });
    const eveUser = users.resolveOrCreate('eve', 'mcp-host');
    assert.equal(eveUser.id, 'eve');
    assert.equal(eveUser.displayName, 'eve');
    assert.equal(eveUser.color, '#0070f3');
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('POST /api/control/idle settles AGENT_CONTROL back to unlocked idle and demoMode populates 4-tier liveHierarchies', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'hi0-idle-demo-'));
  const spaceDir = join(baseDir, 'space');
  const hub = await createHubServer({
    port: 0,
    baseDataDir: baseDir,
    workspaceDir: spaceDir,
    demoMode: true,
    initialControlState: 'AGENT_CONTROL',
    initialControlLocked: false,
  });

  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    const idleRes = await fetch(`${hub.url}/api/control/idle`, { method: 'POST', headers: authHeaders });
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

    const pingRes = await fetch(`${hub.url}/api/demo/ping`, { method: 'POST', headers: authHeaders });
    assert.equal(pingRes.status, 200);

    // Calling MCP hi0_search in demoMode with raw SDK client name should still label trace as 'eve'
    const initRes = await fetch(`${hub.url}/mcp?user=eve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          clientInfo: { name: 'ai-sdk-mcp-client' },
          capabilities: {},
        },
      }),
    });
    assert.equal(initRes.status, 200);
    const sid = initRes.headers.get('mcp-session-id') ?? '';

    const searchRes = await fetch(`${hub.url}/mcp?user=eve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'mcp-session-id': sid },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'hi0_search', arguments: { query: 'apps' } },
      }),
    });
    assert.equal(searchRes.status, 200);

    // Closing the Streamable HTTP MCP transport via DELETE /mcp must preserve the archived 4-tier hierarchy
    const deleteRes = await fetch(`${hub.url}/mcp`, {
      method: 'DELETE',
      headers: { 'mcp-session-id': sid },
    });
    assert.equal(deleteRes.status, 204);

    const liveRes = await fetch(`${hub.url}/api/traces/live`, { headers: authHeaders });
    assert.equal(liveRes.status, 200);
    const liveData = (await liveRes.json()) as {
      hierarchies?: Array<{ userDisplayName?: string; traceTitle?: string; turnStatus?: string }>;
    };
    assert.ok(Array.isArray(liveData.hierarchies) && liveData.hierarchies.length > 0);
    assert.equal(liveData.hierarchies[0]?.userDisplayName, 'eve');
    assert.ok(!(liveData.hierarchies[0]?.traceTitle ?? '').includes('ai-sdk-mcp-client'));
    assert.notEqual(liveData.hierarchies[0]?.turnStatus, 'running');

    // Logical session header (x-hi0-session-id) unifies steps across multiple transient HTTP transports
    const logicalId = 'wrun_test_unified_session';
    const initA = await fetch(`${hub.url}/mcp?user=eve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-hi0-session-id': logicalId },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 10,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25', clientInfo: { name: 'ai-sdk-mcp-client' }, capabilities: {} },
      }),
    });
    const sidA = initA.headers.get('mcp-session-id') ?? '';
    await fetch(`${hub.url}/mcp?user=eve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'mcp-session-id': sidA, 'x-hi0-session-id': logicalId },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'hi0_search', arguments: { query: 'apps' } },
      }),
    });
    await fetch(`${hub.url}/mcp`, { method: 'DELETE', headers: { 'mcp-session-id': sidA } });

    const initB = await fetch(`${hub.url}/mcp?user=eve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-hi0-session-id': logicalId },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 12,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25', clientInfo: { name: 'ai-sdk-mcp-client' }, capabilities: {} },
      }),
    });
    const sidB = initB.headers.get('mcp-session-id') ?? '';
    await fetch(`${hub.url}/mcp?user=eve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'mcp-session-id': sidB, 'x-hi0-session-id': logicalId },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 13,
        method: 'tools/call',
        params: { name: 'hi0_search', arguments: { query: 'windows' } },
      }),
    });
    await fetch(`${hub.url}/mcp`, { method: 'DELETE', headers: { 'mcp-session-id': sidB } });

    const unifiedRes = await fetch(`${hub.url}/api/traces/live`, { headers: authHeaders });
    const unifiedData = (await unifiedRes.json()) as {
      hierarchies?: Array<{ sessionId?: string; stepCount?: number }>;
    };
    const eveUnified = (unifiedData.hierarchies ?? []).filter((h) => h.sessionId === logicalId);
    assert.equal(eveUnified.length, 1);
    assert.equal(eveUnified[0]?.stepCount, 2);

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
