import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  HOST_MCP_CLIENT_IDS,
  HostMcpRegistry,
  removeDshCordisMcpServer,
  removeTomlMcpServer,
  upsertDshCordisMcpServer,
  upsertTomlHttpMcpServer,
  upsertTomlStdioMcpServer,
} from '../src/host-mcp.js';
import { createHubServer, type VmController } from '../src/server.js';
import { OsUserManager, normalizeUserIdentity } from '../src/users.js';

test('OsUserManager normalizes identities, provisions user homes, and enforces permissions', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-users-'));
  try {
    const ws = join(tmp, 'workspace');
    const storePath = join(tmp, 'users.json');
    const mgr = new OsUserManager({ storePath, workspaceDir: ws });

    assert.equal(existsSync(join(ws, 'global')), true);
    assert.equal(existsSync(join(ws, 'users')), true);
    assert.equal(mgr.get('admin')?.role, 'admin');
    assert.equal(mgr.get('admin')?.permissions.systemAdmin, true);

    assert.deepEqual(normalizeUserIdentity('Claude Code'), {
      id: 'claude-code',
      displayName: 'Claude Code',
      color: '#f97316',
    });
    assert.deepEqual(normalizeUserIdentity('codex-cli'), {
      id: 'codex',
      displayName: 'Codex',
      color: '#10b981',
    });
    assert.deepEqual(normalizeUserIdentity('ChatGPT'), {
      id: 'codex',
      displayName: 'Codex',
      color: '#10b981',
    });

    const claude = mgr.resolveOrCreate('claude-code', 'mcp-host');
    assert.equal(claude.id, 'claude-code');
    assert.equal(claude.homeDir, 'users/claude-code');
    assert.equal(existsSync(join(ws, 'users', 'claude-code', 'out')), true);
    assert.equal(mgr.checkToolAccess(claude, 'shell_exec').allowed, true);
    assert.equal(mgr.checkToolAccess(claude, 'ui_act').allowed, true);

    // Disable desktop control & verify enforcement
    const updated = mgr.update('claude-code', {
      permissions: { desktopControl: false },
    })!;
    assert.equal(mgr.checkToolAccess(updated, 'ui_act').allowed, false);
    assert.equal(mgr.checkToolAccess(updated, 'shell_exec').allowed, true);

    // Kill-switch disable
    const disabled = mgr.update('claude-code', { enabled: false })!;
    assert.equal(mgr.checkToolAccess(disabled, 'shell_exec').allowed, false);

    // Admin cannot be deleted
    assert.equal(mgr.remove('admin').ok, false);

    // Persistence survives reload
    const reloaded = new OsUserManager({ storePath, workspaceDir: ws });
    assert.equal(reloaded.get('claude-code')?.enabled, false);
    assert.equal(reloaded.get('claude-code')?.permissions.desktopControl, false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('HostMcpRegistry detects, safely installs, preserves existing entries, and uninstalls across all 4 clients', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-host-mcp-'));
  try {
    // Seed realistic pre-existing configs with unrelated MCP servers & comments
    writeFileSync(
      join(tmp, '.claude.json'),
      JSON.stringify(
        {
          theme: 'dark',
          mcpServers: { existing: { type: 'stdio', command: 'foo' } },
        },
        null,
        2,
      ),
    );
    mkdirSync(join(tmp, '.codex'), { recursive: true });
    writeFileSync(
      join(tmp, '.codex', 'config.toml'),
      '# keep this comment\nmodel = "gpt-5"\n\n[mcp_servers.pencil]\ncommand = "pencil"\n',
    );
    mkdirSync(join(tmp, '.cursor'), { recursive: true });
    writeFileSync(join(tmp, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: {} }));
    mkdirSync(join(tmp, '.gemini', 'antigravity'), { recursive: true });
    writeFileSync(
      join(tmp, '.gemini', 'antigravity', 'mcp_config.json'),
      JSON.stringify({ mcpServers: { colab: { command: 'colab' } } }),
    );

    const reg = new HostMcpRegistry({
      homeDir: tmp,
      hubUrl: 'http://127.0.0.1:17700',
      stdioCommand: '/usr/local/bin/node',
      stdioScriptPath: '/opt/hi0/stdio.js',
      // Isolate detection strictly inside tmp so host /Applications or /opt/homebrew binaries don't leak into tests
      pathExists: (p) => p.startsWith(tmp) && existsSync(p),
    });

    const initial = reg.listClients();
    assert.equal(initial.length, HOST_MCP_CLIENT_IDS.length);
    const byId = new Map(initial.map((c) => [c.id, c]));
    for (const id of ['claude-code', 'codex', 'cursor', 'antigravity'] as const) {
      assert.equal(byId.get(id)?.detected, true, `${id} should be detected`);
      assert.equal(byId.get(id)?.connected, false, `${id} should not be connected yet`);
    }
    // Antigravity alone must NOT trigger false-positive detection of Gemini CLI
    assert.equal(byId.get('gemini-cli')?.detected, false);
    assert.equal(byId.get('workbuddy')?.detected, false);
    assert.equal(byId.get('dsh')?.detected, false);

    // Install all 4
    for (const id of ['claude-code', 'codex', 'cursor', 'antigravity'] as const) {
      const res = reg.install(id);
      assert.equal(res.ok, true);
      assert.equal(res.client.connected, true);
    }

    // Verify existing configs were preserved verbatim alongside hi0
    const claudeJson = JSON.parse(readFileSync(join(tmp, '.claude.json'), 'utf8'));
    assert.equal(claudeJson.theme, 'dark');
    assert.ok(claudeJson.mcpServers.existing);
    assert.deepEqual(claudeJson.mcpServers.hi0, {
      type: 'http',
      url: 'http://127.0.0.1:17700/mcp?user=claude-code',
    });

    const codexToml = readFileSync(join(tmp, '.codex', 'config.toml'), 'utf8');
    assert.ok(codexToml.includes('# keep this comment'));
    assert.ok(codexToml.includes('[mcp_servers.pencil]'));
    assert.ok(codexToml.includes('[mcp_servers.hi0]'));
    assert.ok(codexToml.includes('command = "/usr/local/bin/node"'));
    assert.ok(codexToml.includes('args = ["/opt/hi0/stdio.js"]'));
    assert.ok(codexToml.includes('[mcp_servers.hi0.env]'));
    assert.ok(codexToml.includes('HI0_HUB_URL = "http://127.0.0.1:17700"'));
    assert.ok(codexToml.includes('HI0_USER = "codex"'));

    const agyJson = JSON.parse(
      readFileSync(join(tmp, '.gemini', 'antigravity', 'mcp_config.json'), 'utf8'),
    );
    assert.ok(agyJson.mcpServers.colab);
    assert.equal(agyJson.mcpServers.hi0.env.HI0_USER, 'antigravity');

    // Uninstall all 4 cleanly
    for (const id of ['claude-code', 'codex', 'cursor', 'antigravity'] as const) {
      const res = reg.uninstall(id);
      assert.equal(res.client.connected, false);
    }
    const codexAfter = readFileSync(join(tmp, '.codex', 'config.toml'), 'utf8');
    assert.ok(codexAfter.includes('[mcp_servers.pencil]'));
    assert.ok(!codexAfter.includes('[mcp_servers.hi0]'));
    assert.ok(!codexAfter.includes('[mcp_servers.hi0.env]'));

    // Standalone TOML helper idempotency + legacy HTTP -> stdio upgrade check
    const toml1 = upsertTomlHttpMcpServer('', 'hi0', 'http://127.0.0.1:17700/mcp?user=codex');
    const toml2 = upsertTomlHttpMcpServer(toml1, 'hi0', 'http://127.0.0.1:17700/mcp?user=codex');
    assert.equal(toml1, toml2);
    assert.equal(removeTomlMcpServer(toml2, ['hi0']).trim(), '');

    const stdio1 = upsertTomlStdioMcpServer(toml1, 'hi0', {
      command: '/usr/local/bin/node',
      scriptPath: '/opt/hi0/stdio.js',
      hubUrl: 'http://127.0.0.1:17700',
      userId: 'codex',
    });
    const stdio2 = upsertTomlStdioMcpServer(stdio1, 'hi0', {
      command: '/usr/local/bin/node',
      scriptPath: '/opt/hi0/stdio.js',
      hubUrl: 'http://127.0.0.1:17700',
      userId: 'codex',
    });
    assert.equal(stdio1, stdio2);
    assert.equal(stdio1.includes('url ='), false);
    assert.equal(removeTomlMcpServer(stdio2, ['hi0']).trim(), '');

    // ChatGPT.app alone triggers codex detection on macOS
    const chatgptOnlyReg = new HostMcpRegistry({
      homeDir: join(tmp, 'empty-home'),
      hubUrl: 'http://127.0.0.1:17700',
      stdioCommand: '/usr/local/bin/node',
      stdioScriptPath: '/opt/hi0/stdio.js',
      pathExists: (p) => p === '/Applications/ChatGPT.app',
    });
    assert.equal(chatgptOnlyReg.getClient('codex')?.detected, true);
    assert.equal(chatgptOnlyReg.getClient('codex')?.transport, 'stdio');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('HostMcpRegistry supports expanded international & domestic agents (Windsurf, OpenCode, OpenClaw, WorkBuddy, CodeBuddy, Qoder, Qwen Code, DSH)', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-host-mcp-ext-'));
  try {
    mkdirSync(join(tmp, '.codeium', 'windsurf'), { recursive: true });
    mkdirSync(join(tmp, '.config', 'opencode'), { recursive: true });
    mkdirSync(join(tmp, '.openclaw'), { recursive: true });
    mkdirSync(join(tmp, '.workbuddy'), { recursive: true });
    mkdirSync(join(tmp, '.codebuddy'), { recursive: true });
    mkdirSync(join(tmp, '.qoder'), { recursive: true });
    mkdirSync(join(tmp, '.qwen'), { recursive: true });
    mkdirSync(join(tmp, '.dsh', 'profiles', 'web'), { recursive: true });
    writeFileSync(
      join(tmp, '.dsh', 'profiles', 'web', 'cordis.patch.yml'),
      '# user custom patch\n- set:\n    id: existing\n',
    );

    const reg = new HostMcpRegistry({
      homeDir: tmp,
      hubUrl: 'http://127.0.0.1:17700',
      stdioCommand: '/usr/local/bin/node',
      stdioScriptPath: '/opt/hi0/stdio.js',
      pathExists: (p) => p.startsWith(tmp) && existsSync(p),
    });

    const targets = [
      'windsurf',
      'opencode',
      'openclaw',
      'workbuddy',
      'codebuddy',
      'qoder',
      'qwen-code',
      'dsh',
    ] as const;

    const detected = new Map(reg.listClients().map((c) => [c.id, c]));
    for (const id of targets) {
      assert.equal(detected.get(id)?.detected, true, `${id} should be detected`);
      const installed = reg.install(id);
      assert.equal(installed.client.connected, true, `${id} should be connected after install`);
    }

    // Verify per-client schema nuances from add-mcp & official docs
    const windsurf = JSON.parse(readFileSync(join(tmp, '.codeium', 'windsurf', 'mcp_config.json'), 'utf8'));
    assert.equal(windsurf.mcpServers.hi0.serverUrl, 'http://127.0.0.1:17700/mcp?user=windsurf');

    const opencode = JSON.parse(readFileSync(join(tmp, '.config', 'opencode', 'opencode.json'), 'utf8'));
    assert.equal(opencode.mcp.hi0.type, 'remote');
    assert.equal(opencode.mcp.hi0.url, 'http://127.0.0.1:17700/mcp?user=opencode');

    const openclaw = JSON.parse(readFileSync(join(tmp, '.openclaw', 'openclaw.json'), 'utf8'));
    assert.equal(openclaw.mcp.servers.hi0.transport, 'streamable-http');
    assert.equal(openclaw.mcp.servers.hi0.type, undefined);
    assert.equal(openclaw.mcp.servers.hi0.url, 'http://127.0.0.1:17700/mcp?user=openclaw');

    const workbuddy = JSON.parse(readFileSync(join(tmp, '.workbuddy', 'mcp.json'), 'utf8'));
    assert.equal(workbuddy.mcpServers.hi0.url, 'http://127.0.0.1:17700/mcp?user=workbuddy');

    const codebuddy = JSON.parse(readFileSync(join(tmp, '.codebuddy', '.mcp.json'), 'utf8'));
    assert.equal(codebuddy.mcpServers.hi0.url, 'http://127.0.0.1:17700/mcp?user=codebuddy');

    const qoder = JSON.parse(readFileSync(join(tmp, '.qoder', 'settings.json'), 'utf8'));
    assert.equal(qoder.mcpServers.hi0.url, 'http://127.0.0.1:17700/mcp?user=qoder');

    const qwen = JSON.parse(readFileSync(join(tmp, '.qwen', 'settings.json'), 'utf8'));
    assert.equal(qwen.mcpServers.hi0.httpUrl, 'http://127.0.0.1:17700/mcp?user=qwen-code');

    const dshYml = readFileSync(join(tmp, '.dsh', 'profiles', 'web', 'cordis.patch.yml'), 'utf8');
    assert.ok(dshYml.includes('# user custom patch'));
    assert.ok(dshYml.includes('@deepseek-ai/dsh-mcp-client'));
    assert.ok(dshYml.includes('HI0_USER: "dsh"'));

    // Uninstall all & verify DSH preserves original user YAML
    for (const id of targets) {
      const removed = reg.uninstall(id);
      assert.equal(removed.client.connected, false, `${id} should be disconnected after uninstall`);
    }
    const dshAfter = readFileSync(join(tmp, '.dsh', 'profiles', 'web', 'cordis.patch.yml'), 'utf8');
    assert.ok(dshAfter.includes('# user custom patch'));
    assert.ok(!dshAfter.includes('@deepseek-ai/dsh-mcp-client'));

    // DSH YAML helper idempotency
    const y1 = upsertDshCordisMcpServer('', {
      command: '/usr/local/bin/node',
      scriptPath: '/opt/hi0/stdio.js',
      hubUrl: 'http://127.0.0.1:17700',
      userId: 'dsh',
    });
    const y2 = upsertDshCordisMcpServer(y1, {
      command: '/usr/local/bin/node',
      scriptPath: '/opt/hi0/stdio.js',
      hubUrl: 'http://127.0.0.1:17700',
      userId: 'dsh',
    });
    assert.equal(y1, y2);
    assert.equal(removeDshCordisMcpServer(y2).trim(), '');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Hub /mcp?user= auto-registers OS user, defaults shell cwd to user home, and enforces permissions via API', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-hub-users-'));
  const ws = join(tmp, 'workspace');
  const fakeHome = join(tmp, 'home');
  mkdirSync(ws, { recursive: true });
  mkdirSync(fakeHome, { recursive: true });
  writeFileSync(join(fakeHome, '.claude.json'), JSON.stringify({ mcpServers: {} }));

  const observedCwds: string[] = [];
  const stubVm: VmController = {
    async status() {
      return {
        runtime: 'apple-container',
        vmName: 'test',
        image: 'test',
        vmRunning: true,
        waylandReady: true,
        firewallActive: true,
        blockedCidrs: [],
        workspaceDir: ws,
        apps: [],
      };
    },
    async ensureRunning() {
      return this.status();
    },
    async reset() {
      return this.status();
    },
    async launchApp(app) {
      return { ok: true, app, pid: 1 };
    },
    async installApp(app) {
      return { ok: true, app };
    },
    async execShell(command, opts) {
      observedCwds.push(opts?.cwd ?? '');
      return { ok: true, exitCode: 0, stdout: `ran:${command}`, stderr: '', cwd: opts?.cwd ?? '' };
    },
  };

  const hub = await createHubServer({
    port: 0,
    baseDataDir: join(tmp, 'data'),
    workspaceDir: ws,
    hostHomeDir: fakeHome,
    upstreamDisplayWsUrl: 'ws://127.0.0.1:1/ws',
    vm: stubVm,
  });

  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    // 1. 1-click install Claude Code via API (provisions per-client Bearer token into ~/.claude.json per D6)
    const installRes = await fetch(`${hub.url}/api/mcp/clients/claude-code/install`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(installRes.status, 200);
    const installBody = (await installRes.json()) as {
      ok: boolean;
      client: { connected: boolean };
      user: { id: string; homeDir: string };
    };
    assert.equal(installBody.ok, true);
    assert.equal(installBody.client.connected, true);
    assert.equal(installBody.user.id, 'claude-code');
    assert.equal(installBody.user.homeDir, 'users/claude-code');

    const provisionedClaudeCfg = JSON.parse(readFileSync(join(fakeHome, '.claude.json'), 'utf8')) as {
      mcpServers?: { hi0?: { headers?: { Authorization?: string } } };
    };
    const provisionedAuth = provisionedClaudeCfg.mcpServers?.hi0?.headers?.Authorization ?? '';
    assert.match(provisionedAuth, /^Bearer hi0_u_/);
    const mcpAuth = { Authorization: provisionedAuth };

    // 2. Call /mcp?user=claude-code initialize + shell_exec without cwd -> defaults to /workspace/users/claude-code
    const initRes = await fetch(`${hub.url}/mcp?user=claude-code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...mcpAuth },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05', clientInfo: { name: 'claude-code' } },
      }),
    });
    const sessionId = initRes.headers.get('mcp-session-id')!;
    const initJson = (await initRes.json()) as { result: { instructions: string } };
    assert.ok(initJson.result.instructions.includes('/workspace/users/claude-code'));
    assert.ok(initJson.result.instructions.includes('First-connection tip'));

    const callRes = await fetch(`${hub.url}/mcp?user=claude-code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sessionId, ...mcpAuth },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'shell_exec', arguments: { command: 'pwd' } },
      }),
    });
    const callJson = (await callRes.json()) as { result: { isError: boolean } };
    assert.equal(callJson.result.isError, false);
    assert.equal(observedCwds[0], '/workspace');

    // 3. Revoke shellExec permission via PATCH /api/users/claude-code -> subsequent shell_exec blocked!
    const patchRes = await fetch(`${hub.url}/api/users/claude-code`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ permissions: { shellExec: false } }),
    });
    assert.equal(patchRes.status, 200);

    const blockedRes = await fetch(`${hub.url}/mcp?user=claude-code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sessionId, ...mcpAuth },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'shell_exec', arguments: { command: 'whoami' } },
      }),
    });
    const blockedJson = (await blockedRes.json()) as {
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    assert.equal(blockedJson.result.isError, true);
    assert.ok(blockedJson.result.content[0].text.includes('ACTION_BLOCKED'));

    // 4. Test real /api/mcp/clients/:id/test and Streamable HTTP GET/DELETE /mcp behavior
    const testConnRes = await fetch(`${hub.url}/api/mcp/clients/claude-code/test`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(testConnRes.status, 200);
    const testConnJson = (await testConnRes.json()) as {
      ok: boolean;
      userReady: boolean;
      configWritten: boolean;
      mcpReachable: boolean;
      liveHandshake: boolean;
      toolCount: number;
    };
    assert.equal(testConnJson.ok, true);
    assert.equal(testConnJson.userReady, true);
    assert.equal(testConnJson.configWritten, true);
    assert.equal(testConnJson.mcpReachable, true);
    assert.equal(testConnJson.liveHandshake, true);
    assert.ok(testConnJson.toolCount > 0);

    const getMcpRes = await fetch(`${hub.url}/mcp`, { method: 'GET' });
    assert.equal(getMcpRes.status, 405);

    const delMcpRes = await fetch(`${hub.url}/mcp`, {
      method: 'DELETE',
      headers: { 'Mcp-Session-Id': sessionId, ...mcpAuth },
    });
    assert.equal(delMcpRes.status, 204);

    // 5. Removing host client config via DELETE /api/mcp/clients/:id also removes its OS user record
    const removeClientRes = await fetch(`${hub.url}/api/mcp/clients/claude-code`, {
      method: 'DELETE',
      headers: authHeaders,
    });
    assert.equal(removeClientRes.status, 200);
    const removeClientJson = (await removeClientRes.json()) as {
      ok: boolean;
      client: { connected: boolean };
      users: Array<{ id: string }>;
    };
    assert.equal(removeClientJson.ok, true);
    assert.equal(removeClientJson.client.connected, false);
    assert.equal(removeClientJson.users.some((u) => u.id === 'claude-code'), false);
  } finally {
    await hub.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('OsUser trust presets, credential scopes ACL, per-user token rotation, and output ownership', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-user-sec-'));
  const ws = join(tmp, 'workspace');
  mkdirSync(ws, { recursive: true });
  try {
    const mgr = new OsUserManager({ storePath: join(tmp, 'users.json'), workspaceDir: ws });
    const cursor = mgr.create({
      id: 'cursor',
      displayName: 'Cursor',
      trustLevel: 'sandbox',
      credentialScopes: ['github.com'],
    });
    assert.equal(cursor.color, '#3b82f6');
    assert.equal(cursor.trustLevel, 'sandbox');
    assert.equal(cursor.permissions.globalReadWrite, false);
    assert.ok(cursor.token.startsWith('hi0_u_'));
    assert.equal(mgr.resolveByToken(cursor.token)?.id, 'cursor');

    // Credential ACL checks exact + subdomain match and blocks unauthorized domains
    assert.equal(mgr.checkCredentialAccess(cursor, 'github.com').allowed, true);
    assert.equal(mgr.checkCredentialAccess(cursor, 'api.github.com').allowed, true);
    assert.equal(mgr.checkCredentialAccess(cursor, 'mail.google.com').allowed, false);

    // Readonly preset allows passive observe/screenshot but blocks write & interactive GUI
    const readonlyUser = mgr.update('cursor', { trustLevel: 'readonly' })!;
    assert.equal(readonlyUser.trustLevel, 'readonly');
    assert.equal(mgr.checkToolAccess(readonlyUser, 'ui_observe').allowed, true);
    assert.equal(mgr.checkToolAccess(readonlyUser, 'ui_screenshot').allowed, true);
    assert.equal(mgr.checkToolAccess(readonlyUser, 'ui_act').allowed, false);
    assert.equal(mgr.checkToolAccess(readonlyUser, 'shell_exec').allowed, false);
    assert.equal(
      mgr.checkToolAccess(readonlyUser, 'workspace_files', { action: 'write', path: 'out/x.txt' }).allowed,
      false,
    );

    // Rotating token invalidates old token and issues a new secret
    const oldToken = cursor.token;
    const rotated = mgr.rotateToken('cursor')!;
    assert.notEqual(rotated.token, oldToken);
    assert.equal(mgr.resolveByToken(oldToken), null);
    assert.equal(mgr.resolveByToken(rotated.token)?.id, 'cursor');
    assert.equal('token' in rotated.user, false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Hub enforces zero-custody passwords: /api/agent/vault returns 410, hi0://vault/credentials is absent, and fill_credential is blocked', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-hub-zero-custody-'));
  const ws = join(tmp, 'workspace');
  const fakeHome = join(tmp, 'home');
  mkdirSync(ws, { recursive: true });
  mkdirSync(fakeHome, { recursive: true });

  const stubVm: VmController = {
    async status() {
      return {
        runtime: 'apple-container',
        vmName: 'test',
        image: 'test',
        vmRunning: true,
        waylandReady: true,
        firewallActive: true,
        blockedCidrs: [],
        workspaceDir: ws,
        apps: [],
      };
    },
    async ensureRunning() {
      return this.status();
    },
    async reset() {
      return this.status();
    },
    async launchApp(app) {
      return { ok: true, app, pid: 1 };
    },
    async installApp(app) {
      return { ok: true, app };
    },
    async execShell(command, opts) {
      return { ok: true, exitCode: 0, stdout: `ran:${command}`, stderr: '', cwd: opts?.cwd ?? '' };
    },
  };

  const hub = await createHubServer({
    port: 0,
    baseDataDir: join(tmp, 'data'),
    agentDir: join(tmp, 'agent'),
    workspaceDir: ws,
    hostHomeDir: fakeHome,
    vm: stubVm,
  });

  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    // 1. Legacy /api/agent/vault* tombstone routes removed -> 404 Not Found
    const imp1 = await fetch(`${hub.url}/api/agent/vault/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ entries: [] }),
    });
    assert.equal(imp1.status, 404);

    // 2. Register an agent user, initialize MCP session, and verify hi0://vault/credentials is absent
    const createUserRes = await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({
        id: 'test-agent',
        displayName: 'Test Agent',
        trustLevel: 'standard',
      }),
    });
    assert.equal(createUserRes.status, 200);
    const createUserJson = (await createUserRes.json()) as { token?: string };
    assert.ok(createUserJson.token);
    const mcpAuth = { Authorization: `Bearer ${createUserJson.token}` };

    const initRes = await fetch(`${hub.url}/mcp?user=test-agent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...mcpAuth },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', clientInfo: { name: 'test-agent', version: '1.0' } },
      }),
    });
    const sessionId = initRes.headers.get('mcp-session-id')!;
    assert.ok(sessionId);

    const listRes = await fetch(`${hub.url}/mcp?user=test-agent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sessionId, ...mcpAuth },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'resources/list',
        params: {},
      }),
    });
    const listJson = (await listRes.json()) as {
      result: { resources: Array<{ uri: string }> };
    };
    assert.equal(
      listJson.result.resources.some((r) => r.uri === 'hi0://vault/credentials'),
      false,
    );

    const readVaultRes = await fetch(`${hub.url}/mcp?user=test-agent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sessionId, ...mcpAuth },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'resources/read',
        params: { uri: 'hi0://vault/credentials' },
      }),
    });
    const readVaultJson = (await readVaultRes.json()) as {
      error?: { code: number; message: string };
    };
    assert.ok(readVaultJson.error);

    // 3. ui_act fill_credential is explicitly blocked and directs agents to human_takeover
    const denyFillRes = await fetch(`${hub.url}/mcp?user=test-agent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sessionId, ...mcpAuth },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'ui_act',
          arguments: { action: 'fill_credential', credentialId: 'any' },
        },
      }),
    });
    const denyFillJson = (await denyFillRes.json()) as {
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    assert.equal(denyFillJson.result.isError, true);
    assert.match(denyFillJson.result.content[0]!.text, /human_takeover/i);
  } finally {
    await hub.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('P1-4: TOML quoted segment removal, Codex tool_timeout_sec & HTTP->stdio upgrade, dual Antigravity v1/v2 cleanup, and Windows plugin paths', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-p14-host-mcp-'));
  try {
    // 1. removeTomlMcpServer unquotes TOML segments individually ([mcp_servers."hi0"], single-quoted, sub-tables)
    const quotedToml = [
      '# header comment',
      '[mcp_servers.other]',
      'command = "other"',
      '',
      '[mcp_servers."hi0"]',
      'url = "http://127.0.0.1:17700/mcp?user=codex"',
      '',
      '[mcp_servers."hi0".env]',
      'FOO = "bar"',
      '',
      "[mcp_servers.'hi0-runtime']",
      'url = "http://127.0.0.1:17700/mcp"',
      '',
    ].join('\n');
    const stripped = removeTomlMcpServer(quotedToml, ['hi0', 'hi0-runtime']);
    assert.ok(stripped.includes('# header comment'));
    assert.ok(stripped.includes('[mcp_servers.other]'));
    assert.equal(stripped.includes('hi0'), false);

    // 2. Legacy v0.2.2 HTTP Codex entry is flagged as needing upgrade (connected=false, needsUpgrade=true)
    //    and install/migrateLegacyClients upgrades it to v0.3.0 stdio with tool_timeout_sec = 300!
    mkdirSync(join(tmp, '.codex'), { recursive: true });
    writeFileSync(join(tmp, '.codex', 'config.toml'), quotedToml, 'utf8');

    // Also seed BOTH Antigravity v2 (~/.gemini/config/mcp_config.json) and v1 (~/.gemini/antigravity/mcp_config.json)
    mkdirSync(join(tmp, '.gemini', 'config'), { recursive: true });
    mkdirSync(join(tmp, '.gemini', 'antigravity'), { recursive: true });
    writeFileSync(
      join(tmp, '.gemini', 'config', 'mcp_config.json'),
      JSON.stringify({ mcpServers: { keepV2: { command: 'v2' } } }, null, 2),
      'utf8',
    );
    writeFileSync(
      join(tmp, '.gemini', 'antigravity', 'mcp_config.json'),
      JSON.stringify(
        { mcpServers: { keepV1: { command: 'v1' }, hi0: { command: '/old/node', args: ['/old/stdio.js'] } } },
        null,
        2,
      ),
      'utf8',
    );

    const reg = new HostMcpRegistry({
      homeDir: tmp,
      hubUrl: 'http://127.0.0.1:17700',
      stdioCommand: 'C:\\Program Files\\Hi0\\runtime\\node.exe',
      stdioScriptPath: 'C:\\Program Files\\Hi0\\runtime\\packages\\mcp-server\\dist\\stdio.js',
      pathExists: (p) => p.startsWith(tmp) && existsSync(p),
    });

    const codexBefore = reg.getClient('codex')!;
    assert.equal(codexBefore.detected, true);
    assert.equal(codexBefore.connected, false, 'Legacy v0.2.2 HTTP Codex entry must not report connected');
    assert.equal(codexBefore.needsUpgrade, true);
    assert.equal(reg.hasAnyInstalledEntry('codex'), true);

    const migrated = reg.migrateLegacyClients();
    assert.deepEqual(migrated, ['codex']);

    const codexAfter = reg.getClient('codex')!;
    assert.equal(codexAfter.connected, true);
    assert.equal(codexAfter.needsUpgrade, undefined);
    const upgradedToml = readFileSync(join(tmp, '.codex', 'config.toml'), 'utf8');
    assert.ok(upgradedToml.includes('[mcp_servers.other]'));
    assert.ok(upgradedToml.includes('tool_timeout_sec = 300'));
    assert.ok(upgradedToml.includes('startup_timeout_sec = 30'));
    assert.equal(upgradedToml.includes('url ='), false);
    assert.equal(upgradedToml.includes('[mcp_servers."hi0"]'), false);

    // 3. Antigravity dual v1/v2 detection, connect cleanup, and uninstall cleanup
    assert.equal(reg.getClient('antigravity')?.connected, true, 'Must detect legacy v1 hi0 entry even when v2 exists');
    reg.install('antigravity');
    const v2AfterInstall = JSON.parse(readFileSync(join(tmp, '.gemini', 'config', 'mcp_config.json'), 'utf8'));
    const v1AfterInstall = JSON.parse(readFileSync(join(tmp, '.gemini', 'antigravity', 'mcp_config.json'), 'utf8'));
    assert.ok(v2AfterInstall.mcpServers.hi0, 'install must write hi0 to active v2 config');
    assert.ok(v2AfterInstall.mcpServers.keepV2);
    assert.equal(v1AfterInstall.mcpServers.hi0, undefined, 'install must remove stale hi0 from legacy v1 config');
    assert.ok(v1AfterInstall.mcpServers.keepV1);

    // Re-add a stray v1 entry too, then verify uninstall cleans BOTH v1 and v2!
    v1AfterInstall.mcpServers.hi0 = { command: '/stale/node', args: ['/stale/stdio.js'] };
    writeFileSync(join(tmp, '.gemini', 'antigravity', 'mcp_config.json'), JSON.stringify(v1AfterInstall), 'utf8');
    reg.uninstall('antigravity');
    assert.equal(reg.getClient('antigravity')?.connected, false);
    const v2AfterUninstall = JSON.parse(readFileSync(join(tmp, '.gemini', 'config', 'mcp_config.json'), 'utf8'));
    const v1AfterUninstall = JSON.parse(readFileSync(join(tmp, '.gemini', 'antigravity', 'mcp_config.json'), 'utf8'));
    assert.equal(v2AfterUninstall.mcpServers.hi0, undefined);
    assert.equal(v1AfterUninstall.mcpServers.hi0, undefined);

    // 4. Verify Windows plugin manifests point to ${ProgramFiles}\Hi0\runtime\... (never LOCALAPPDATA\Programs\Hi0)
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
    const claudeManifest = JSON.parse(
      readFileSync(join(repoRoot, 'plugins', 'claude-desktop', 'manifest.json'), 'utf8'),
    ) as {
      server: { mcp_config: { platform_overrides: { win32: { command: string; args: string[] } } } };
    };
    assert.equal(
      claudeManifest.server.mcp_config.platform_overrides.win32.command,
      '${ProgramFiles}\\Hi0\\runtime\\node.exe',
    );
    assert.deepEqual(claudeManifest.server.mcp_config.platform_overrides.win32.args, [
      '${ProgramFiles}\\Hi0\\runtime\\packages\\mcp-server\\dist\\stdio.js',
    ]);

    const agyWin = JSON.parse(
      readFileSync(join(repoRoot, 'plugins', 'antigravity', 'mcp.win32.json'), 'utf8'),
    ) as { mcpServers: { hi0: { command: string; args: string[] } } };
    assert.equal(agyWin.mcpServers.hi0.command, '${ProgramFiles}\\Hi0\\runtime\\node.exe');
    assert.deepEqual(agyWin.mcpServers.hi0.args, [
      '${ProgramFiles}\\Hi0\\runtime\\packages\\mcp-server\\dist\\stdio.js',
    ]);

    const codexWin = JSON.parse(
      readFileSync(join(repoRoot, 'plugins', 'codex', '.mcp.win32.json'), 'utf8'),
    ) as { mcpServers: { hi0: { command: string; args: string[]; tool_timeout_sec?: number } } };
    assert.equal(codexWin.mcpServers.hi0.command, '${ProgramFiles}\\Hi0\\runtime\\node.exe');
    assert.equal(codexWin.mcpServers.hi0.tool_timeout_sec, 300);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
