import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostMcpRegistry } from '../src/host-mcp.js';
import { createHubServer, type VmController } from '../src/server.js';

function createStubVm(workspaceDir: string): VmController {
  return {
    async status() {
      return {
        runtime: 'apple-container',
        vmName: 'test',
        image: 'test',
        vmRunning: true,
        waylandReady: true,
        firewallActive: true,
        blockedCidrs: [],
        workspaceDir,
        apps: [],
      };
    },
    async ensureRunning() {
      return this.status();
    },
    async reset() {
      return this.status();
    },
    async launchApp() {
      return { ok: true };
    },
    async execShell() {
      return { exitCode: 0, stdout: '', stderr: '', cwd: '/workspace', user: 'guiuser' as const };
    },
  };
}

test('HostMcpRegistry.listClientsAsync caches JSON/TOML by mtimeMs+size, detects external edits, recomputes live fields, and uses zero sync FS calls', async (t) => {
  const tmp = fs.mkdtempSync(join(tmpdir(), 'hi0-host-mcp-cache-'));
  try {
    const claudePath = join(tmp, '.claude.json');
    const codexDir = join(tmp, '.codex');
    const codexPath = join(codexDir, 'config.toml');
    fs.mkdirSync(codexDir, { recursive: true });

    let liveToken = 'hi0_u_tok_1';
    let liveLastSeenAt: number | null = null;

    fs.writeFileSync(
      claudePath,
      JSON.stringify({
        mcpServers: {
          hi0: {
            type: 'http',
            url: 'http://127.0.0.1:1108/mcp?user=claude-code',
            headers: { Authorization: `Bearer ${liveToken}` },
          },
        },
      }),
    );
    fs.writeFileSync(
      codexPath,
      [
        '[mcp_servers.hi0]',
        'command = "/usr/local/bin/node"',
        'args = ["/opt/hi0/stdio.js"]',
        '',
        '[mcp_servers.hi0.env]',
        'HI0_HUB_URL = "http://127.0.0.1:1108"',
        'HI0_USER = "codex"',
        `HI0_TOKEN = "${liveToken}"`,
        '',
      ].join('\n'),
    );

    const registry = new HostMcpRegistry({
      homeDir: tmp,
      hubUrl: 'http://127.0.0.1:1108',
      stdioCommand: '/usr/local/bin/node',
      stdioScriptPath: '/opt/hi0/stdio.js',
      getClientToken: () => liveToken,
      getClientLastSeenAt: (id) => (id === 'claude-code' ? liveLastSeenAt : null),
    });

    const existsSyncSpy = t.mock.method(fs, 'existsSync');
    const readFileSyncSpy = t.mock.method(fs, 'readFileSync');
    const readdirSyncSpy = t.mock.method(fs, 'readdirSync');
    const readFileAsyncSpy = t.mock.method(fs.promises, 'readFile');

    // Initial cold poll reads both config files asynchronously with zero sync FS calls
    const first = await registry.listClientsAsync();
    assert.equal(existsSyncSpy.mock.callCount(), 0);
    assert.equal(readFileSyncSpy.mock.callCount(), 0);
    assert.equal(readdirSyncSpy.mock.callCount(), 0);
    assert.equal(readFileAsyncSpy.mock.callCount(), 2);

    const claude1 = first.find((c) => c.id === 'claude-code')!;
    const codex1 = first.find((c) => c.id === 'codex')!;
    assert.equal(claude1.configured, true);
    assert.equal(claude1.liveHandshake, false);
    assert.equal(claude1.lastSeenAt, null);
    assert.equal(codex1.configured, true);

    // Steady-state poll with unchanged mtimeMs + size skips fs.promises.readFile completely
    const second = await registry.listClientsAsync();
    assert.equal(existsSyncSpy.mock.callCount(), 0);
    assert.equal(readFileSyncSpy.mock.callCount(), 0);
    assert.equal(readdirSyncSpy.mock.callCount(), 0);
    assert.equal(readFileAsyncSpy.mock.callCount(), 2);
    assert.equal(second.find((c) => c.id === 'claude-code')?.configured, true);

    // Dynamic fields (lastSeenAt, liveHandshake, token match) are always computed live without re-reading disk
    liveLastSeenAt = 1_700_000_000_000;
    liveToken = 'hi0_u_tok_2';
    const third = await registry.listClientsAsync();
    assert.equal(readFileAsyncSpy.mock.callCount(), 2);
    const claude3 = third.find((c) => c.id === 'claude-code')!;
    assert.equal(claude3.liveHandshake, true);
    assert.equal(claude3.lastSeenAt, 1_700_000_000_000);
    assert.equal(claude3.configured, false);
    assert.equal(claude3.needsUpgrade, true);

    // External file edit with same byte size but updated mtimeMs invalidates cache entry and re-reads
    const prevStat = fs.statSync(claudePath);
    fs.writeFileSync(
      claudePath,
      JSON.stringify({
        mcpServers: {
          hi0: {
            type: 'http',
            url: 'http://127.0.0.1:1108/mcp?user=claude-code',
            headers: { Authorization: `Bearer ${liveToken}` },
          },
        },
      }),
    );
    const nextMtime = new Date(prevStat.mtimeMs + 2000);
    fs.utimesSync(claudePath, nextMtime, nextMtime);

    const fourth = await registry.listClientsAsync();
    assert.equal(readFileAsyncSpy.mock.callCount(), 3);
    assert.equal(existsSyncSpy.mock.callCount(), 0);
    assert.equal(readFileSyncSpy.mock.callCount(), 0);
    assert.equal(readdirSyncSpy.mock.callCount(), 0);
    const claude4 = fourth.find((c) => c.id === 'claude-code')!;
    assert.equal(claude4.configured, true);
    assert.equal(claude4.needsUpgrade, undefined);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('HostMcpRegistry.listClientsAsync coalesces concurrent refreshes, caches Windows Store detection with TTL, and handles missing dirs gracefully', async (t) => {
  const tmp = fs.mkdtempSync(join(tmpdir(), 'hi0-host-mcp-coalesce-'));
  try {
    const claudePath = join(tmp, '.claude.json');
    fs.writeFileSync(
      claudePath,
      JSON.stringify({
        mcpServers: {
          hi0: { type: 'http', url: 'http://127.0.0.1:1108/mcp?user=claude-code' },
        },
      }),
    );

    const packagesDir = join(tmp, 'AppData', 'Local', 'Packages');
    fs.mkdirSync(join(packagesDir, 'OpenAI.ChatGPT-Desktop_abc123'), { recursive: true });

    const registry = new HostMcpRegistry({
      homeDir: tmp,
      platform: 'win32',
      hubUrl: 'http://127.0.0.1:1108',
      stdioCommand: '/usr/local/bin/node',
      stdioScriptPath: '/opt/hi0/stdio.js',
      detectionCacheTtlMs: 40,
    });

    const readFileAsyncSpy = t.mock.method(fs.promises, 'readFile');
    const readdirAsyncSpy = t.mock.method(fs.promises, 'readdir');
    const readdirSyncSpy = t.mock.method(fs, 'readdirSync');

    // Concurrent calls share a single in-flight promise and do not duplicate disk I/O
    const [r1, r2, r3, r4] = await Promise.all([
      registry.listClientsAsync(),
      registry.listClientsAsync(),
      registry.listClientsAsync(),
      registry.listClientsAsync(),
    ]);
    assert.equal(r1, r2);
    assert.equal(r2, r3);
    assert.equal(r3, r4);
    assert.equal(readFileAsyncSpy.mock.callCount(), 1);
    assert.equal(readdirAsyncSpy.mock.callCount(), 1);
    assert.equal(readdirSyncSpy.mock.callCount(), 0);
    assert.equal(r1.find((c) => c.id === 'codex')?.detected, true);

    // Within TTL, Windows Store Packages directory scan is skipped
    await registry.listClientsAsync();
    assert.equal(readdirAsyncSpy.mock.callCount(), 1);

    // After TTL expires, detection refreshes
    await new Promise((resolve) => setTimeout(resolve, 60));
    await registry.listClientsAsync();
    assert.equal(readdirAsyncSpy.mock.callCount(), 2);

    // Missing home directory resolves cleanly without unhandled rejections
    const missingReg = new HostMcpRegistry({
      homeDir: join(tmp, 'does-not-exist'),
      hubUrl: 'http://127.0.0.1:1108',
      stdioCommand: '/usr/local/bin/node',
      stdioScriptPath: '/opt/hi0/stdio.js',
    });
    const missingClients = await missingReg.listClientsAsync();
    assert.equal(missingClients.length, 14);
    assert.equal(missingClients.every((c) => c.configured === false), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('GET /api/mcp/clients performs zero sync FS calls on steady-state polls and immediately reflects install, token rotation, and uninstall', async (t) => {
  const tmp = fs.mkdtempSync(join(tmpdir(), 'hi0-hub-mcp-poll-'));
  const ws = join(tmp, 'workspace');
  const fakeHome = join(tmp, 'home');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.writeFileSync(join(fakeHome, '.claude.json'), JSON.stringify({ mcpServers: {} }));

  const hub = await createHubServer({
    host: '127.0.0.1',
    port: 0,
    workspaceDir: ws,
    baseDataDir: join(tmp, 'data'),
    hostHomeDir: fakeHome,
    vm: createStubVm(ws),
  });

  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };

    // Warm up the long-lived HostMcpRegistry cache
    const warmRes = await fetch(`${hub.url}/api/mcp/clients`, { headers: authHeaders });
    assert.equal(warmRes.status, 200);
    const warmJson = (await warmRes.json()) as {
      ok: boolean;
      clients: Array<{ id: string; configured: boolean; connected: boolean }>;
      users: Array<{ id: string }>;
    };
    assert.equal(warmJson.ok, true);
    assert.ok(Array.isArray(warmJson.clients));
    assert.ok(Array.isArray(warmJson.users));
    assert.equal(warmJson.clients.find((c) => c.id === 'claude-code')?.configured, false);

    // Steady-state polls must perform ZERO synchronous FS calls and ZERO config re-reads
    const existsSyncSpy = t.mock.method(fs, 'existsSync');
    const readFileSyncSpy = t.mock.method(fs, 'readFileSync');
    const readdirSyncSpy = t.mock.method(fs, 'readdirSync');
    const readFileAsyncSpy = t.mock.method(fs.promises, 'readFile');

    for (let i = 0; i < 3; i += 1) {
      const pollRes = await fetch(`${hub.url}/api/mcp/clients`, { headers: authHeaders });
      assert.equal(pollRes.status, 200);
      const pollJson = (await pollRes.json()) as {
        ok: boolean;
        clients: Array<{ id: string; configured: boolean }>;
        users: unknown[];
      };
      assert.equal(pollJson.ok, true);
      assert.equal(pollJson.clients.find((c) => c.id === 'claude-code')?.configured, false);
    }

    assert.equal(existsSyncSpy.mock.callCount(), 0);
    assert.equal(readFileSyncSpy.mock.callCount(), 0);
    assert.equal(readdirSyncSpy.mock.callCount(), 0);
    assert.equal(readFileAsyncSpy.mock.callCount(), 0);

    // Install mutation invalidates cache immediately
    const installRes = await fetch(`${hub.url}/api/mcp/clients/claude-code/install`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(installRes.status, 200);

    const afterInstall = (await (
      await fetch(`${hub.url}/api/mcp/clients`, { headers: authHeaders })
    ).json()) as {
      clients: Array<{ id: string; configured: boolean; connected: boolean }>;
    };
    assert.equal(afterInstall.clients.find((c) => c.id === 'claude-code')?.configured, true);
    assert.equal(afterInstall.clients.find((c) => c.id === 'claude-code')?.connected, true);

    // Token rotation invalidates cache immediately and keeps local client configured
    const rotateRes = await fetch(`${hub.url}/api/users/claude-code/rotate-token`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(rotateRes.status, 200);
    const rotateJson = (await rotateRes.json()) as { ok: boolean; syncedClientConfig: boolean };
    assert.equal(rotateJson.ok, true);
    assert.equal(rotateJson.syncedClientConfig, true);

    const afterRotate = (await (
      await fetch(`${hub.url}/api/mcp/clients`, { headers: authHeaders })
    ).json()) as {
      clients: Array<{ id: string; configured: boolean; needsUpgrade?: boolean }>;
    };
    const rotatedClient = afterRotate.clients.find((c) => c.id === 'claude-code')!;
    assert.equal(rotatedClient.configured, true);
    assert.equal(rotatedClient.needsUpgrade, undefined);

    // Uninstall mutation invalidates cache immediately
    const delRes = await fetch(`${hub.url}/api/mcp/clients/claude-code`, {
      method: 'DELETE',
      headers: authHeaders,
    });
    assert.equal(delRes.status, 200);

    const afterDelete = (await (
      await fetch(`${hub.url}/api/mcp/clients`, { headers: authHeaders })
    ).json()) as {
      clients: Array<{ id: string; configured: boolean; connected: boolean }>;
    };
    assert.equal(afterDelete.clients.find((c) => c.id === 'claude-code')?.configured, false);
    assert.equal(afterDelete.clients.find((c) => c.id === 'claude-code')?.connected, false);
  } finally {
    await hub.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
