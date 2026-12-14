import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createHubServer } from '../src/server.js';

test('HI0_DEMO_MODE locks quotas, host mounts, reset, and capability mutations while allowing language changes and cloud allowlist', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'hi0-demo-hub-'));
  const spaceDir = join(baseDir, 'space');
  const expiresAt = Date.now() + 30 * 60_000;

  const hub = await createHubServer({
    port: 0,
    baseDataDir: baseDir,
    workspaceDir: spaceDir,
    demoMode: true,
    demoExpiresAt: expiresAt,
    demoMcpUrl: 'https://demo.example.com/mcp/pv_test?token=tok_123',
    demoSessionId: 'pv_test',
    allowedHosts: ['.example.com'],
    allowedOrigins: ['.example.com'],
  });

  try {
    const statusRes = await fetch(`${hub.url}/api/status`);
    assert.equal(statusRes.status, 200);
    const status = (await statusRes.json()) as {
      ok: boolean;
      demoMode?: boolean;
      demoExpiresAt?: number;
      demoMcpUrl?: string;
      demoSessionId?: string;
    };
    assert.equal(status.ok, true);
    assert.equal(status.demoMode, true);
    assert.equal(status.demoExpiresAt, expiresAt);
    assert.equal(status.demoMcpUrl, 'https://demo.example.com/mcp/pv_test?token=tok_123');
    assert.equal(status.demoSessionId, 'pv_test');

    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };

    // Language change is allowed in demo mode
    const langRes = await fetch(`${hub.url}/api/system/preferences`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ language: 'en' }),
    });
    assert.equal(langRes.status, 200);

    // Resource quota mutation is blocked
    const quotaRes = await fetch(`${hub.url}/api/system/preferences`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ resourceQuota: { cpuCores: 16, memoryGb: 32 } }),
    });
    assert.equal(quotaRes.status, 403);
    const quotaBody = (await quotaRes.json()) as { code?: string };
    assert.equal(quotaBody.code, 'DEMO_MODE_LOCKED');

    // Guarded mutation endpoints all return 403 DEMO_MODE_LOCKED
    const blockedEndpoints: Array<{ method: string; path: string; body?: unknown }> = [
      { method: 'POST', path: '/api/session/reset' },
      { method: 'POST', path: '/api/space/select', body: { spaceDir: '/tmp/other' } },
      { method: 'POST', path: '/api/space/linked-folders', body: { hostPath: '/tmp' } },
      { method: 'DELETE', path: '/api/space/linked-folders/foo' },
      { method: 'POST', path: '/api/space/open-finder', body: { path: '' } },
      { method: 'POST', path: '/api/capabilities/install', body: { id: 'office' } },
      { method: 'POST', path: '/api/capabilities/uninstall', body: { id: 'office' } },
      { method: 'POST', path: '/api/system/open-external', body: { url: 'https://chatgpt.com' } },
      { method: 'POST', path: '/api/store/install', body: { itemId: 'blender' } },
      { method: 'DELETE', path: '/api/store/app', body: { appId: 'gimp' } },
      { method: 'POST', path: '/api/mcp/clients/claude-code/install' },
      { method: 'POST', path: '/api/mcp/clients/claude-code/open' },
      { method: 'DELETE', path: '/api/mcp/clients/claude-code' },
      { method: 'POST', path: '/api/users', body: { id: 'demo-user' } },
      { method: 'POST', path: '/api/wallpaper', body: { dataUrl: 'data:image/png;base64,iVBORw0KGgo=' } },
      { method: 'POST', path: '/api/system/bootstrap/install-wsl' },
      { method: 'POST', path: '/api/system/bootstrap/install-apple-container' },
    ];

    for (const ep of blockedEndpoints) {
      const res = await fetch(`${hub.url}${ep.path}`, {
        method: ep.method,
        headers: ep.body ? { 'Content-Type': 'application/json', ...authHeaders } : authHeaders,
        body: ep.body ? JSON.stringify(ep.body) : undefined,
      });
      assert.equal(res.status, 403, `${ep.method} ${ep.path} should return 403`);
      const json = (await res.json()) as { code?: string };
      assert.equal(json.code, 'DEMO_MODE_LOCKED', `${ep.method} ${ep.path} should return DEMO_MODE_LOCKED`);
    }

    // Allowed cloud origin passes, unlisted origin is blocked
    const allowedOriginRes = await fetch(`${hub.url}/api/status`, {
      headers: { Origin: 'https://demo.example.com' },
    });
    assert.equal(allowedOriginRes.status, 200);

    const blockedOriginRes = await fetch(`${hub.url}/api/status`, {
      headers: { Origin: 'https://evil.invalid' },
    });
    assert.equal(blockedOriginRes.status, 403);

    // External agents auto-register cleanly over Streamable HTTP /mcp in demoMode
    const mcpInitRes = await fetch(`${hub.url}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05', clientInfo: { name: 'claude-code' } },
      }),
    });
    assert.equal(mcpInitRes.status, 200);
    const mcpSessionId = mcpInitRes.headers.get('Mcp-Session-Id');
    assert.ok(mcpSessionId);

    // Single-agent enforcement in demoMode: a second real MCP handshake replaces the first agent
    const mcpInit2Res = await fetch(`${hub.url}/mcp?user=codex`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05', clientInfo: { name: 'codex' } },
      }),
    });
    assert.equal(mcpInit2Res.status, 200);
    const usersRes = await fetch(`${hub.url}/api/users`, { headers: authHeaders });
    const usersData = (await usersRes.json()) as {
      ok: boolean;
      users: Array<{ id: string; role: string; lastSeenAt: number | null }>;
    };
    const agentUsers = usersData.users.filter((u) => u.role === 'agent');
    assert.equal(agentUsers.length, 1);
    assert.equal(agentUsers[0]?.id, 'codex');
    assert.ok(agentUsers[0]?.lastSeenAt);
  } finally {
    await hub.close();
    rmSync(baseDir, { recursive: true, force: true });
  }
});
