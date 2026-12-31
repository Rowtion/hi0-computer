import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  HOST_MCP_CLIENT_IDS,
  HostMcpRegistry,
  removeTomlMcpServer,
  upsertTomlHttpMcpServer,
  upsertTomlStdioMcpServer,
} from '../src/host-mcp.js';
import { getAppSupportDir } from '../src/platform.js';
import { createHubServer, type VmController } from '../src/server.js';
import { OsUserManager, normalizeUserIdentity } from '../src/users.js';

test('OsUserManager writes 0600 users.json, debounces touch() in memory, and enforces collaborator vs readonly permissions', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-users-'));
  try {
    const storePath = join(tmp, 'users.json');
    const mgr = new OsUserManager({ storePath, touchFlushMs: 60_000 });

    assert.equal(mgr.get('admin')?.role, 'admin');
    assert.equal(mgr.get('admin')?.permissions.systemAdmin, true);

    assert.deepEqual(normalizeUserIdentity('Claude Code'), {
      id: 'claude-code',
      displayName: 'Claude Code',
      color: '#f97316',
    });
    assert.deepEqual(normalizeUserIdentity('codex-cli'), {
      id: 'codex',
      displayName: 'ChatGPT · Codex',
      color: '#10b981',
    });
    assert.deepEqual(normalizeUserIdentity('ChatGPT'), {
      id: 'codex',
      displayName: 'ChatGPT · Codex',
      color: '#10b981',
    });
    assert.deepEqual(normalizeUserIdentity('cursor'), {
      id: 'cursor',
      displayName: 'Cursor',
      color: '#3b82f6',
    });
    assert.deepEqual(normalizeUserIdentity('grok-build'), {
      id: 'cursor',
      displayName: 'Cursor',
      color: '#3b82f6',
    });

    const claude = mgr.resolveOrCreate('claude-code', 'mcp-host');
    assert.equal(claude.id, 'claude-code');
    assert.equal(claude.readonly, false);
    assert.ok(claude.token.startsWith('hi0_u_'));
    assert.equal(mgr.checkToolAccess(claude, 'shell_exec').allowed, true);
    assert.equal(mgr.checkToolAccess(claude, 'ui_act').allowed, true);

    // users.json must be written with 0600 permissions on POSIX
    if (process.platform !== 'win32') {
      assert.equal(statSync(storePath).mode & 0o777, 0o600);
    }

    // touch() updates in-memory lastSeenAt/actionCount without synchronous disk rewrite until flush()/close()
    const beforeTouchRaw = readFileSync(storePath, 'utf8');
    mgr.touch('claude-code', true);
    assert.equal(mgr.get('claude-code')?.actionCount, 1);
    assert.ok((mgr.get('claude-code')?.lastSeenAt ?? 0) > 0);
    assert.equal(
      readFileSync(storePath, 'utf8'),
      beforeTouchRaw,
      'touch() must stay debounced in memory and avoid synchronous disk I/O per MCP call',
    );
    mgr.flush();
    const afterFlushJson = JSON.parse(readFileSync(storePath, 'utf8')) as {
      users: Array<{ id: string; actionCount: number }>;
    };
    assert.equal(afterFlushJson.users.find((u) => u.id === 'claude-code')?.actionCount, 1);

    // Disable desktop control & verify enforcement
    const updated = mgr.update('claude-code', {
      permissions: { desktopControl: false },
    })!;
    assert.equal(mgr.checkToolAccess(updated, 'ui_act').allowed, false);
    assert.equal(mgr.checkToolAccess(updated, 'shell_exec').allowed, true);

    // Readonly preset allows passive observe/screenshot but blocks write & interactive GUI
    const readonlyUser = mgr.update('claude-code', { readonly: true })!;
    assert.equal(readonlyUser.readonly, true);
    assert.equal(readonlyUser.trustLevel, 'readonly');
    assert.equal(mgr.checkToolAccess(readonlyUser, 'ui_observe').allowed, true);
    assert.equal(mgr.checkToolAccess(readonlyUser, 'hi0_screenshot').allowed, true);
    assert.equal(mgr.checkToolAccess(readonlyUser, 'ui_act').allowed, false);
    assert.equal(mgr.checkToolAccess(readonlyUser, 'shell_exec').allowed, false);
    assert.equal(
      mgr.checkToolAccess(readonlyUser, 'workspace_files', { action: 'write', path: 'out/x.txt' }).allowed,
      false,
    );

    // Token rotation invalidates old secret
    const oldToken = claude.token;
    const rotated = mgr.rotateToken('claude-code')!;
    assert.notEqual(rotated.token, oldToken);
    assert.equal(mgr.resolveByToken(oldToken), null);
    assert.equal(mgr.resolveByToken(rotated.token)?.id, 'claude-code');
    assert.equal('token' in rotated.user, false);

    // Kill-switch disable
    const disabled = mgr.update('claude-code', { enabled: false })!;
    assert.equal(mgr.checkToolAccess(disabled, 'ui_observe').allowed, false);

    // Admin cannot be deleted
    assert.equal(mgr.remove('admin').ok, false);

    // Persistence survives reload (and no fake users/<id> directories created)
    mgr.close();
    // Legacy persisted 'Grok Build' displayName for id 'cursor' normalizes to 'Cursor' on load
    const persistedJson = JSON.parse(readFileSync(storePath, 'utf8')) as {
      version: number;
      users: Array<Record<string, unknown>>;
    };
    persistedJson.users.push({
      id: 'cursor',
      name: 'Grok Build',
      displayName: 'Grok Build',
      role: 'agent',
      source: 'mcp-host',
      enabled: true,
      readonly: false,
      color: '#3b82f6',
      trustLevel: 'collaborator',
      permissions: { desktopControl: true, shellExec: true, systemAdmin: false },
      token: 'hi0_u_legacy_cursor_token_0001',
      tokenPreview: 'hi0_u_lega…0001',
      createdAt: Date.now(),
      lastSeenAt: null,
      actionCount: 0,
    });
    writeFileSync(storePath, JSON.stringify(persistedJson, null, 2));
    const reloaded = new OsUserManager({ storePath });
    assert.equal(reloaded.get('claude-code')?.enabled, false);
    assert.equal(reloaded.get('claude-code')?.readonly, true);
    assert.equal(reloaded.get('cursor')?.displayName, 'Cursor');
    reloaded.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('HostMcpRegistry strictly converges to 9 Tier-1 clients, creates zero .hi0.bak files, and injects Bearer tokens in manualCommand', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-host-mcp-'));
  try {
    assert.deepEqual([...HOST_MCP_CLIENT_IDS], [
      'antigravity',
      'codex',
      'claude-desktop',
      'cursor',
      'claude-code',
      'gemini-cli',
      'windsurf',
      'vscode',
      'opencode',
    ]);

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
    writeFileSync(
      join(tmp, '.gemini', 'settings.json'),
      JSON.stringify({ theme: 'Default', mcpServers: { context7: { command: 'npx' } } }),
    );
    const claudeDesktopDir = join(getAppSupportDir(tmp), 'Claude');
    mkdirSync(claudeDesktopDir, { recursive: true });
    writeFileSync(
      join(claudeDesktopDir, 'claude_desktop_config.json'),
      JSON.stringify({ mcpServers: {} }),
    );
    mkdirSync(join(tmp, '.codeium', 'windsurf'), { recursive: true });
    writeFileSync(
      join(tmp, '.codeium', 'windsurf', 'mcp_config.json'),
      JSON.stringify({ mcpServers: { existingWs: { serverUrl: 'http://localhost:9000' } } }),
    );
    const vscodeUserDir = join(getAppSupportDir(tmp), 'Code', 'User');
    mkdirSync(vscodeUserDir, { recursive: true });
    writeFileSync(
      join(vscodeUserDir, 'mcp.json'),
      JSON.stringify({ servers: { existingVs: { type: 'http', url: 'http://localhost:9001' } } }),
    );
    mkdirSync(join(tmp, '.config', 'opencode'), { recursive: true });
    writeFileSync(
      join(tmp, '.config', 'opencode', 'opencode.json'),
      JSON.stringify({ mcp: { existingOc: { type: 'remote', url: 'http://localhost:9002' } } }),
    );

    const tokenByClient: Record<string, string> = {
      'claude-code': 'hi0_u_secret_cc',
      cursor: 'hi0_u_secret_gb',
      'gemini-cli': 'hi0_u_secret_gc',
      windsurf: 'hi0_u_secret_ws',
      vscode: 'hi0_u_secret_vs',
      opencode: 'hi0_u_secret_oc',
    };
    const reg = new HostMcpRegistry({
      homeDir: tmp,
      hubUrl: 'http://127.0.0.1:1108',
      stdioCommand: '/usr/local/bin/node',
      stdioScriptPath: '/opt/hi0/stdio.js',
      pathExists: (p) => p.startsWith(tmp) && existsSync(p),
      getClientToken: (id) => tokenByClient[id],
    });

    const initial = reg.listClients();
    assert.equal(initial.length, 9);
    const byId = new Map(initial.map((c) => [c.id, c]));
    assert.equal(byId.get('codex')?.name, 'ChatGPT · Codex');
    assert.equal(byId.get('cursor')?.name, 'Cursor');
    assert.equal(byId.get('gemini-cli')?.name, 'Gemini CLI');
    assert.equal(byId.get('windsurf')?.name, 'Windsurf');
    assert.equal(byId.get('vscode')?.name, 'VS Code');
    assert.equal(byId.get('opencode')?.name, 'OpenCode');
    for (const id of HOST_MCP_CLIENT_IDS) {
      assert.equal(byId.get(id)?.detected, true, `${id} should be detected`);
      assert.equal(byId.get(id)?.connected, false, `${id} should not be connected yet`);
    }

    // Install all 9 with tokens -> zero .hi0.bak litter created
    for (const id of HOST_MCP_CLIENT_IDS) {
      const token = `hi0_u_test_${id.replace(/-/g, '')}`;
      const res = reg.install(id, { token, confirmWrite: true });
      assert.equal(res.ok, true);
      assert.equal(res.client.connected, true);
      assert.equal(existsSync(`${res.client.configPath}.hi0.bak`), false);
    }

    // Verify CLI & HTTP clients include Bearer token in manualCommand & config
    const claudeClient = reg.getClient('claude-code')!;
    assert.match(claudeClient.manualCommand, /Authorization: Bearer hi0_u_secret_cc/);
    const cursorClient = reg.getClient('cursor')!;
    assert.match(cursorClient.manualCommand, /Authorization.*Bearer hi0_u_secret_gb/);
    const geminiClient = reg.getClient('gemini-cli')!;
    assert.match(geminiClient.manualCommand, /gemini mcp add --scope user/);
    assert.match(geminiClient.manualCommand, /HI0_TOKEN="hi0_u_secret_gc"/);
    const windsurfClient = reg.getClient('windsurf')!;
    assert.match(windsurfClient.manualCommand, /Authorization.*Bearer hi0_u_secret_ws/);
    const vscodeClient = reg.getClient('vscode')!;
    assert.match(vscodeClient.manualCommand, /"servers"/);
    assert.match(vscodeClient.manualCommand, /Authorization.*Bearer hi0_u_secret_vs/);
    const opencodeClient = reg.getClient('opencode')!;
    assert.match(opencodeClient.manualCommand, /"mcp"/);
    assert.match(opencodeClient.manualCommand, /Authorization.*Bearer hi0_u_secret_oc/);

    const windsurfJson = JSON.parse(
      readFileSync(join(tmp, '.codeium', 'windsurf', 'mcp_config.json'), 'utf8'),
    );
    assert.ok(windsurfJson.mcpServers.existingWs);
    assert.deepEqual(windsurfJson.mcpServers.hi0, {
      serverUrl: 'http://127.0.0.1:1108/mcp?user=windsurf',
      headers: { Authorization: 'Bearer hi0_u_test_windsurf' },
    });

    const vscodeJson = JSON.parse(readFileSync(join(vscodeUserDir, 'mcp.json'), 'utf8'));
    assert.ok(vscodeJson.servers.existingVs);
    assert.deepEqual(vscodeJson.servers.hi0, {
      type: 'http',
      url: 'http://127.0.0.1:1108/mcp?user=vscode',
      headers: { Authorization: 'Bearer hi0_u_test_vscode' },
    });

    const opencodeJson = JSON.parse(
      readFileSync(join(tmp, '.config', 'opencode', 'opencode.json'), 'utf8'),
    );
    assert.ok(opencodeJson.mcp.existingOc);
    assert.deepEqual(opencodeJson.mcp.hi0, {
      type: 'remote',
      url: 'http://127.0.0.1:1108/mcp?user=opencode',
      enabled: true,
      headers: { Authorization: 'Bearer hi0_u_test_opencode' },
    });

    const claudeJson = JSON.parse(readFileSync(join(tmp, '.claude.json'), 'utf8'));
    assert.equal(claudeJson.theme, 'dark');
    assert.ok(claudeJson.mcpServers.existing);
    assert.deepEqual(claudeJson.mcpServers.hi0, {
      type: 'http',
      url: 'http://127.0.0.1:1108/mcp?user=claude-code',
      headers: { Authorization: 'Bearer hi0_u_test_claudecode' },
    });

    const codexToml = readFileSync(join(tmp, '.codex', 'config.toml'), 'utf8');
    assert.ok(codexToml.includes('# keep this comment'));
    assert.ok(codexToml.includes('[mcp_servers.pencil]'));
    assert.ok(codexToml.includes('[mcp_servers.hi0]'));
    assert.ok(codexToml.includes('HI0_TOKEN = "hi0_u_test_codex"'));

    const agyJson = JSON.parse(
      readFileSync(join(tmp, '.gemini', 'antigravity', 'mcp_config.json'), 'utf8'),
    );
    assert.ok(agyJson.mcpServers.colab);
    assert.equal(agyJson.mcpServers.hi0.env.HI0_USER, 'antigravity');
    assert.equal(agyJson.mcpServers.hi0.env.HI0_TOKEN, 'hi0_u_test_antigravity');

    // Uninstall all 5 cleanly (still zero .hi0.bak files)
    for (const id of HOST_MCP_CLIENT_IDS) {
      const res = reg.uninstall(id, { confirmWrite: true });
      assert.equal(res.client.connected, false);
      assert.equal(existsSync(`${res.client.configPath}.hi0.bak`), false);
    }
    const codexAfter = readFileSync(join(tmp, '.codex', 'config.toml'), 'utf8');
    assert.ok(codexAfter.includes('[mcp_servers.pencil]'));
    assert.ok(!codexAfter.includes('[mcp_servers.hi0]'));

    // Standalone TOML helper idempotency
    const toml1 = upsertTomlHttpMcpServer('', 'hi0', 'http://127.0.0.1:1108/mcp?user=codex');
    const toml2 = upsertTomlHttpMcpServer(toml1, 'hi0', 'http://127.0.0.1:1108/mcp?user=codex');
    assert.equal(toml1, toml2);
    assert.equal(removeTomlMcpServer(toml2, ['hi0']).trim(), '');

    const stdio1 = upsertTomlStdioMcpServer(toml1, 'hi0', {
      command: '/usr/local/bin/node',
      scriptPath: '/opt/hi0/stdio.js',
      hubUrl: 'http://127.0.0.1:1108',
      userId: 'codex',
    });
    const stdio2 = upsertTomlStdioMcpServer(stdio1, 'hi0', {
      command: '/usr/local/bin/node',
      scriptPath: '/opt/hi0/stdio.js',
      hubUrl: 'http://127.0.0.1:1108',
      userId: 'codex',
    });
    assert.equal(stdio1, stdio2);
    assert.equal(stdio1.includes('url ='), false);
    assert.equal(removeTomlMcpServer(stdio2, ['hi0']).trim(), '');

    // ChatGPT.app alone triggers codex detection on macOS
    const chatgptOnlyReg = new HostMcpRegistry({
      platform: 'darwin',
      homeDir: join(tmp, 'empty-home'),
      hubUrl: 'http://127.0.0.1:1108',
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

test('Hub /api/mcp/clients 1-click install provisions Bearer token, enforces Code Mode & readonly RBAC, and cleans up on DELETE', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-hub-users-'));
  const ws = join(tmp, 'workspace');
  const fakeHome = join(tmp, 'home');
  mkdirSync(ws, { recursive: true });
  mkdirSync(fakeHome, { recursive: true });
  writeFileSync(join(fakeHome, '.claude.json'), JSON.stringify({ mcpServers: {} }));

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
    async execShell(command, opts) {
      return { exitCode: 0, stdout: `ran:${command}`, stderr: '', cwd: opts?.cwd ?? '', user: 'guiuser' };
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
    const installRes = await fetch(`${hub.url}/api/mcp/clients/claude-code/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ confirmWrite: true }),
    });
    assert.equal(installRes.status, 200);
    const installBody = (await installRes.json()) as {
      ok: boolean;
      client: { connected: boolean };
      user: { id: string };
    };
    assert.equal(installBody.ok, true);
    assert.equal(installBody.client.connected, true);
    assert.equal(installBody.user.id, 'claude-code');

    const provisionedClaudeCfg = JSON.parse(readFileSync(join(fakeHome, '.claude.json'), 'utf8')) as {
      mcpServers?: { hi0?: { headers?: { Authorization?: string } } };
    };
    const provisionedAuth = provisionedClaudeCfg.mcpServers?.hi0?.headers?.Authorization ?? '';
    assert.match(provisionedAuth, /^Bearer hi0_u_/);
    const mcpAuth = { Authorization: provisionedAuth };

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
    assert.match(initJson.result.instructions, /Code Mode/i);
    assert.equal(initJson.result.instructions.includes('/workspace/users/'), false);

    // Code Mode hi0_search succeeds
    const searchRes = await fetch(`${hub.url}/mcp?user=claude-code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sessionId, ...mcpAuth },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'hi0_search', arguments: { query: 'browser' } },
      }),
    });
    const searchJson = (await searchRes.json()) as { result: { isError: boolean } };
    assert.equal(searchJson.result.isError, false);

    // Switch user to readonly via PATCH -> hi0_execute with code is blocked!
    const patchRes = await fetch(`${hub.url}/api/users/claude-code`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ readonly: true }),
    });
    assert.equal(patchRes.status, 200);

    const blockedRes = await fetch(`${hub.url}/mcp?user=claude-code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sessionId, ...mcpAuth },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'hi0_execute', arguments: { code: 'hi0.result(1)' } },
      }),
    });
    const blockedJson = (await blockedRes.json()) as {
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    assert.equal(blockedJson.result.isError, true);
    assert.ok(blockedJson.result.content[0].text.includes('ACTION_BLOCKED'));

    // Retired inspector route returns 404
    const inspectRes = await fetch(`${hub.url}/api/mcp/clients/claude-code/inspect`, {
      headers: authHeaders,
    });
    assert.equal(inspectRes.status, 404);

    // Live /api/mcp/clients/:id/test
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
    assert.equal(testConnJson.toolCount, 8);

    const getMcpRes = await fetch(`${hub.url}/mcp`, { method: 'GET' });
    assert.equal(getMcpRes.status, 405);

    const delMcpRes = await fetch(`${hub.url}/mcp`, {
      method: 'DELETE',
      headers: { 'Mcp-Session-Id': sessionId, ...mcpAuth },
    });
    assert.equal(delMcpRes.status, 204);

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

test('P1-4: TOML quoted segment removal, Codex HTTP->stdio install upgrade, dual Antigravity v1/v2 cleanup, and Windows plugin paths', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-p14-host-mcp-'));
  try {
    const quotedToml = [
      '# header comment',
      '[mcp_servers.other]',
      'command = "other"',
      '',
      '[mcp_servers."hi0"]',
      'url = "http://127.0.0.1:1108/mcp?user=codex"',
      '',
      '[mcp_servers."hi0".env]',
      'FOO = "bar"',
      '',
      "[mcp_servers.'hi0-runtime']",
      'url = "http://127.0.0.1:1108/mcp"',
      '',
    ].join('\n');
    const stripped = removeTomlMcpServer(quotedToml, ['hi0', 'hi0-runtime']);
    assert.ok(stripped.includes('# header comment'));
    assert.ok(stripped.includes('[mcp_servers.other]'));
    assert.equal(stripped.includes('hi0'), false);

    mkdirSync(join(tmp, '.codex'), { recursive: true });
    writeFileSync(join(tmp, '.codex', 'config.toml'), quotedToml, 'utf8');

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
      hubUrl: 'http://127.0.0.1:1108',
      stdioCommand: 'C:\\Program Files\\Hi0\\runtime\\node.exe',
      stdioScriptPath: 'C:\\Program Files\\Hi0\\runtime\\packages\\mcp-server\\dist\\stdio.js',
      pathExists: (p) => p.startsWith(tmp) && existsSync(p),
    });

    const codexBefore = reg.getClient('codex')!;
    assert.equal(codexBefore.detected, true);
    assert.equal(codexBefore.connected, false);
    assert.equal(codexBefore.needsUpgrade, true);

    reg.install('codex', { token: 'hi0_u_codex_upgrade', confirmWrite: true });
    const codexAfter = reg.getClient('codex')!;
    assert.equal(codexAfter.connected, true);
    assert.equal(codexAfter.needsUpgrade, undefined);
    const upgradedToml = readFileSync(join(tmp, '.codex', 'config.toml'), 'utf8');
    assert.ok(upgradedToml.includes('[mcp_servers.other]'));
    assert.ok(upgradedToml.includes('tool_timeout_sec = 300'));
    assert.ok(upgradedToml.includes('startup_timeout_sec = 30'));
    assert.equal(upgradedToml.includes('url ='), false);

    assert.equal(reg.getClient('antigravity')?.connected, true);
    reg.install('antigravity', { confirmWrite: true });
    const v2AfterInstall = JSON.parse(readFileSync(join(tmp, '.gemini', 'config', 'mcp_config.json'), 'utf8'));
    const v1AfterInstall = JSON.parse(readFileSync(join(tmp, '.gemini', 'antigravity', 'mcp_config.json'), 'utf8'));
    assert.ok(v2AfterInstall.mcpServers.hi0);
    assert.ok(v2AfterInstall.mcpServers.keepV2);
    assert.equal(v1AfterInstall.mcpServers.hi0, undefined);
    assert.ok(v1AfterInstall.mcpServers.keepV1);

    v1AfterInstall.mcpServers.hi0 = { command: '/stale/node', args: ['/stale/stdio.js'] };
    writeFileSync(join(tmp, '.gemini', 'antigravity', 'mcp_config.json'), JSON.stringify(v1AfterInstall), 'utf8');
    reg.uninstall('antigravity', { confirmWrite: true });
    assert.equal(reg.getClient('antigravity')?.connected, false);
    const v2AfterUninstall = JSON.parse(readFileSync(join(tmp, '.gemini', 'config', 'mcp_config.json'), 'utf8'));
    const v1AfterUninstall = JSON.parse(readFileSync(join(tmp, '.gemini', 'antigravity', 'mcp_config.json'), 'utf8'));
    assert.equal(v2AfterUninstall.mcpServers.hi0, undefined);
    assert.equal(v1AfterUninstall.mcpServers.hi0, undefined);

    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
    const rootPkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as { version: string };

    const claudeRaw = readFileSync(join(repoRoot, 'plugins', 'claude-desktop', 'manifest.json'), 'utf8');
    const claudeManifest = JSON.parse(claudeRaw) as {
      version: string;
      server: { mcp_config: { platform_overrides: { win32: { command: string; args: string[] } } } };
    };
    assert.equal(claudeManifest.version, rootPkg.version);
    assert.equal(
      claudeManifest.server.mcp_config.platform_overrides.win32.command,
      '${ProgramFiles}\\Hi0\\runtime\\node.exe',
    );
    assert.deepEqual(claudeManifest.server.mcp_config.platform_overrides.win32.args, [
      '${ProgramFiles}\\Hi0\\runtime\\packages\\mcp-server\\dist\\stdio.js',
    ]);

    const agyWinRaw = readFileSync(join(repoRoot, 'plugins', 'antigravity', 'mcp.win32.json'), 'utf8');
    const agyWin = JSON.parse(agyWinRaw) as { mcpServers: { hi0: { command: string; args: string[] } } };
    assert.equal(agyWin.mcpServers.hi0.command, '${ProgramFiles}\\Hi0\\runtime\\node.exe');
    assert.deepEqual(agyWin.mcpServers.hi0.args, [
      '${ProgramFiles}\\Hi0\\runtime\\packages\\mcp-server\\dist\\stdio.js',
    ]);
    const agyPlugin = JSON.parse(readFileSync(join(repoRoot, 'plugins', 'antigravity', 'plugin.json'), 'utf8')) as {
      version: string;
    };
    assert.equal(agyPlugin.version, rootPkg.version);

    const codexWinRaw = readFileSync(join(repoRoot, 'plugins', 'codex', '.mcp.win32.json'), 'utf8');
    const codexWin = JSON.parse(codexWinRaw) as {
      mcpServers: { hi0: { command: string; args: string[]; tool_timeout_sec?: number } };
    };
    assert.equal(codexWin.mcpServers.hi0.command, '${ProgramFiles}\\Hi0\\runtime\\node.exe');
    assert.deepEqual(codexWin.mcpServers.hi0.args, [
      '${ProgramFiles}\\Hi0\\runtime\\packages\\mcp-server\\dist\\stdio.js',
    ]);
    assert.equal(codexWin.mcpServers.hi0.tool_timeout_sec, 300);
    const codexPlugin = JSON.parse(
      readFileSync(join(repoRoot, 'plugins', 'codex', '.codex-plugin', 'plugin.json'), 'utf8'),
    ) as { version: string };
    assert.equal(codexPlugin.version, rootPkg.version);

    // Verify build-time staging replacement (${ProgramFiles}\\Hi0 -> C:\\Program Files\\Hi0)
    // and Inno Setup custom-path rewrite (C:\\Program Files\\Hi0 -> D:\\Custom Path\\Hi0)
    // both produce valid JSON with zero ${...} placeholders.
    for (const rawTemplate of [claudeRaw, agyWinRaw, codexWinRaw]) {
      const staged = rawTemplate.replaceAll('${ProgramFiles}\\\\Hi0', 'C:\\\\Program Files\\\\Hi0');
      assert.equal(/\$\{[^}]+\}/.test(staged), false);
      const stagedParsed = JSON.parse(staged);
      const stagedWin =
        stagedParsed?.server?.mcp_config?.platform_overrides?.win32 ?? stagedParsed?.mcpServers?.hi0;
      assert.equal(stagedWin.command, 'C:\\Program Files\\Hi0\\runtime\\node.exe');
      assert.deepEqual(stagedWin.args, ['C:\\Program Files\\Hi0\\runtime\\packages\\mcp-server\\dist\\stdio.js']);

      const customInstalled = staged.replaceAll('C:\\\\Program Files\\\\Hi0', 'D:\\\\Custom Path\\\\Hi0');
      assert.equal(/\$\{[^}]+\}/.test(customInstalled), false);
      const customParsed = JSON.parse(customInstalled);
      const customWin =
        customParsed?.server?.mcp_config?.platform_overrides?.win32 ?? customParsed?.mcpServers?.hi0;
      assert.equal(customWin.command, 'D:\\Custom Path\\Hi0\\runtime\\node.exe');
      assert.deepEqual(customWin.args, ['D:\\Custom Path\\Hi0\\runtime\\packages\\mcp-server\\dist\\stdio.js']);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('HostMcpRegistry detects stale legacy port 17700 as needsUpgrade (never connected) and auto-migrates loopback clients to 1108 while preserving remote URLs', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-host-mcp-port-migrate-'));
  try {
    mkdirSync(join(tmp, '.gemini', 'config'), { recursive: true });
    writeFileSync(
      join(tmp, '.gemini', 'config', 'mcp_config.json'),
      JSON.stringify(
        {
          mcpServers: {
            other: { command: 'other-bin' },
            hi0: {
              command: '/Applications/Hi0.app/Contents/Resources/runtime/node',
              args: ['/Applications/Hi0.app/Contents/Resources/runtime/packages/mcp-server/dist/stdio.js'],
              env: {
                HI0_HUB_URL: 'http://127.0.0.1:17700',
                HI0_USER: 'antigravity',
                HI0_TOKEN: 'hi0_u_keep_agy',
              },
            },
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    mkdirSync(join(tmp, '.codex'), { recursive: true });
    writeFileSync(
      join(tmp, '.codex', 'config.toml'),
      [
        '# user comment preserved',
        '[mcp_servers.other]',
        'command = "other"',
        '',
        '[mcp_servers.hi0]',
        'command = "/Applications/Hi0.app/Contents/Resources/runtime/node"',
        'args = ["/Applications/Hi0.app/Contents/Resources/runtime/packages/mcp-server/dist/stdio.js"]',
        'startup_timeout_sec = 30',
        'tool_timeout_sec = 300',
        '',
        '[mcp_servers.hi0.env]',
        'HI0_HUB_URL = "http://127.0.0.1:17700"',
        'HI0_USER = "codex"',
        'HI0_TOKEN = "hi0_u_keep_codex"',
        '',
      ].join('\n'),
      'utf8',
    );

    writeFileSync(
      join(tmp, '.claude.json'),
      JSON.stringify(
        {
          mcpServers: {
            hi0: {
              type: 'http',
              url: 'http://127.0.0.1:17700/mcp?user=claude-code',
              headers: { Authorization: 'Bearer hi0_u_keep_cc' },
            },
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    mkdirSync(join(tmp, '.cursor'), { recursive: true });
    writeFileSync(
      join(tmp, '.cursor', 'mcp.json'),
      JSON.stringify(
        {
          mcpServers: {
            hi0: {
              url: 'https://remote-hi0.example.com/mcp?user=cursor',
              headers: { Authorization: 'Bearer hi0_u_remote' },
            },
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    const reg = new HostMcpRegistry({
      homeDir: tmp,
      hubUrl: 'http://127.0.0.1:1108',
      stdioCommand: '/Applications/Hi0.app/Contents/Resources/runtime/node',
      stdioScriptPath: '/Applications/Hi0.app/Contents/Resources/runtime/packages/mcp-server/dist/stdio.js',
      pathExists: (p) => p.startsWith(tmp) && existsSync(p),
    });

    // Before migration: stale 17700 configs MUST NOT falsely report connected: true
    for (const id of ['antigravity', 'codex', 'claude-code'] as const) {
      const c = reg.getClient(id)!;
      assert.equal(c.connected, false, `${id} pointing to legacy port 17700 must not report connected`);
      assert.equal(c.needsUpgrade, true, `${id} pointing to legacy port 17700 must report needsUpgrade`);
      assert.ok(c.configuredHubUrl?.includes('17700'));
    }

    // Remote custom URL also reports needsUpgrade against local 1108, and MUST NOT be overwritten
    const cursorBefore = reg.getClient('cursor')!;
    assert.equal(cursorBefore.connected, false);
    assert.equal(cursorBefore.needsUpgrade, true);

    const syncRes = reg.syncStaleClientConfigs({ confirmWrite: true });
    assert.deepEqual(syncRes.failed, []);
    assert.deepEqual(syncRes.migrated, ['antigravity', 'codex', 'claude-code']);

    // After migration: all 3 loopback clients are connected on 1108 with tokens & unrelated servers preserved
    for (const id of ['antigravity', 'codex', 'claude-code'] as const) {
      const c = reg.getClient(id)!;
      assert.equal(c.connected, true, `${id} should be connected after migration`);
      assert.equal(c.needsUpgrade, undefined, `${id} should clear needsUpgrade after migration`);
    }

    const agyAfter = JSON.parse(readFileSync(join(tmp, '.gemini', 'config', 'mcp_config.json'), 'utf8'));
    assert.equal(agyAfter.mcpServers.hi0.env.HI0_HUB_URL, 'http://127.0.0.1:1108');
    assert.equal(agyAfter.mcpServers.hi0.env.HI0_TOKEN, 'hi0_u_keep_agy');
    assert.ok(agyAfter.mcpServers.other);

    const codexAfter = readFileSync(join(tmp, '.codex', 'config.toml'), 'utf8');
    assert.ok(codexAfter.includes('# user comment preserved'));
    assert.ok(codexAfter.includes('[mcp_servers.other]'));
    assert.ok(codexAfter.includes('HI0_HUB_URL = "http://127.0.0.1:1108"'));
    assert.ok(codexAfter.includes('HI0_TOKEN = "hi0_u_keep_codex"'));

    const ccAfter = JSON.parse(readFileSync(join(tmp, '.claude.json'), 'utf8'));
    assert.equal(ccAfter.mcpServers.hi0.url, 'http://127.0.0.1:1108/mcp?user=claude-code');
    assert.equal(ccAfter.mcpServers.hi0.headers.Authorization, 'Bearer hi0_u_keep_cc');

    // Remote custom URL stayed untouched
    const cursorAfter = JSON.parse(readFileSync(join(tmp, '.cursor', 'mcp.json'), 'utf8'));
    assert.equal(cursorAfter.mcpServers.hi0.url, 'https://remote-hi0.example.com/mcp?user=cursor');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('HostMcpRegistry detects token drift & broken stdio paths as needsUpgrade, and POST /api/users/:id/rotate-token auto-syncs local built-in client config', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-host-mcp-drift-'));
  try {
    const fakeNode = join(tmp, 'node');
    const fakeStdio = join(tmp, 'stdio.js');
    writeFileSync(fakeNode, '#!/bin/sh\n', 'utf8');
    writeFileSync(fakeStdio, '// stdio\n', 'utf8');

    // 1) Token mismatch & broken stdio script path both trigger needsUpgrade and heal via syncStaleClientConfigs
    mkdirSync(join(tmp, '.gemini', 'config'), { recursive: true });
    writeFileSync(
      join(tmp, '.gemini', 'config', 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          hi0: {
            command: fakeNode,
            args: [join(tmp, 'deleted-old-bundle', 'stdio.js')],
            env: {
              HI0_HUB_URL: 'http://127.0.0.1:1108',
              HI0_USER: 'antigravity',
              HI0_TOKEN: 'hi0_u_stale_token',
            },
          },
        },
      }),
      'utf8',
    );
    writeFileSync(
      join(tmp, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          hi0: {
            type: 'http',
            url: 'http://127.0.0.1:1108/mcp?user=claude-code',
            headers: { Authorization: 'Bearer hi0_u_old_cc_token' },
          },
        },
      }),
      'utf8',
    );

    const activeTokens: Record<string, string> = {
      antigravity: 'hi0_u_fresh_agy_token',
      'claude-code': 'hi0_u_fresh_cc_token',
    };
    const reg = new HostMcpRegistry({
      homeDir: tmp,
      hubUrl: 'http://127.0.0.1:1108',
      stdioCommand: fakeNode,
      stdioScriptPath: fakeStdio,
      pathExists: (p) => existsSync(p),
      getClientToken: (id) => activeTokens[id],
    });

    assert.equal(reg.getClient('antigravity')?.connected, false);
    assert.equal(reg.getClient('antigravity')?.needsUpgrade, true);
    assert.equal(reg.getClient('claude-code')?.connected, false);
    assert.equal(reg.getClient('claude-code')?.needsUpgrade, true);

    const healed = reg.syncStaleClientConfigs({ confirmWrite: true });
    assert.deepEqual(healed.failed, []);
    assert.deepEqual(healed.migrated, ['antigravity', 'claude-code']);
    assert.equal(reg.getClient('antigravity')?.connected, true);
    assert.equal(reg.getClient('claude-code')?.connected, true);

    // 2) Live Hub POST /api/users/claude-code/rotate-token rewrites local ~/.claude.json automatically
    const hubHome = join(tmp, 'hub-home');
    mkdirSync(hubHome, { recursive: true });
    const hub = await createHubServer({
      port: 0,
      host: '127.0.0.1',
      hostHomeDir: hubHome,
      usersStorePath: join(tmp, 'users.json'),
      baseDataDir: tmp,
      hostBrowser: null,
    });
    try {
      const auth = { 'X-Hi0-Session-Token': hub.sessionToken };
      const installRes = await fetch(`${hub.url}/api/mcp/clients/claude-code/install`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...auth },
        body: JSON.stringify({ confirmWrite: true }),
      });
      assert.equal(installRes.status, 200);

      const rotRes = await fetch(`${hub.url}/api/users/claude-code/rotate-token`, {
        method: 'POST',
        headers: auth,
      });
      assert.equal(rotRes.status, 200);
      const rotJson = (await rotRes.json()) as {
        ok: boolean;
        token: string;
        syncedClientConfig: boolean;
        clients: Array<{ id: string; connected: boolean }>;
      };
      assert.equal(rotJson.ok, true);
      assert.equal(rotJson.syncedClientConfig, true);
      assert.equal(rotJson.clients.find((c) => c.id === 'claude-code')?.connected, true);

      const ccDisk = JSON.parse(readFileSync(join(hubHome, '.claude.json'), 'utf8'));
      assert.equal(
        ccDisk.mcpServers.hi0.headers.Authorization,
        `Bearer ${rotJson.token}`,
      );
    } finally {
      await hub.close();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('HostMcpRegistry writes 0600 host MCP config files and 0700 parent directories on POSIX across install and token rotation', async () => {
  if (process.platform === 'win32') return;

  const tmp = mkdtempSync(join(tmpdir(), 'hi0-host-mcp-perms-'));
  const fakeHome = join(tmp, 'home');
  mkdirSync(fakeHome, { recursive: true });

  const claudeCfg = join(fakeHome, '.claude.json');
  writeFileSync(claudeCfg, JSON.stringify({ mcpServers: {} }), { encoding: 'utf8', mode: 0o600 });
  chmodSync(claudeCfg, 0o600);
  assert.equal(statSync(claudeCfg).mode & 0o777, 0o600);

  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    hostHomeDir: fakeHome,
    usersStorePath: join(tmp, 'users.json'),
    baseDataDir: tmp,
    hostBrowser: null,
  });
  try {
    const auth = { 'X-Hi0-Session-Token': hub.sessionToken };

    // Install JSON client (claude-code) over pre-existing 0600 .claude.json
    const claudeInstall = await fetch(`${hub.url}/api/mcp/clients/claude-code/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth },
      body: JSON.stringify({ confirmWrite: true }),
    });
    assert.equal(claudeInstall.status, 200);
    assert.equal(statSync(claudeCfg).mode & 0o777, 0o600);

    // Install TOML client (codex) creating new .codex parent directory
    const codexInstall = await fetch(`${hub.url}/api/mcp/clients/codex/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth },
      body: JSON.stringify({ confirmWrite: true }),
    });
    assert.equal(codexInstall.status, 200);
    const codexDir = join(fakeHome, '.codex');
    const codexCfg = join(codexDir, 'config.toml');
    assert.equal(statSync(codexDir).mode & 0o777, 0o700);
    assert.equal(statSync(codexCfg).mode & 0o777, 0o600);

    // Rotate claude-code token and verify .claude.json remains 0600
    const rotRes = await fetch(`${hub.url}/api/users/claude-code/rotate-token`, {
      method: 'POST',
      headers: auth,
    });
    assert.equal(rotRes.status, 200);
    assert.equal(statSync(claudeCfg).mode & 0o777, 0o600);
  } finally {
    await hub.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Gemini CLI detection is disjoint from Antigravity and preserves ~/.gemini/settings.json on install/upgrade/uninstall', () => {
  const tmpAgyOnly = mkdtempSync(join(tmpdir(), 'hi0-agy-only-'));
  const tmpGeminiSettings = mkdtempSync(join(tmpdir(), 'hi0-gemini-settings-'));
  const tmpGeminiBin = mkdtempSync(join(tmpdir(), 'hi0-gemini-bin-'));
  try {
    // 1) Host with only ~/.gemini/antigravity detects antigravity and NOT gemini-cli
    mkdirSync(join(tmpAgyOnly, '.gemini', 'antigravity'), { recursive: true });
    const agyReg = new HostMcpRegistry({
      homeDir: tmpAgyOnly,
      hubUrl: 'http://127.0.0.1:1108',
      stdioCommand: '/usr/local/bin/node',
      stdioScriptPath: '/opt/hi0/stdio.js',
      pathExists: (p) => p.startsWith(tmpAgyOnly) && existsSync(p),
    });
    assert.equal(agyReg.getClient('antigravity')?.detected, true);
    assert.equal(agyReg.getClient('gemini-cli')?.detected, false);

    // 2) Host with only ~/.gemini/settings.json detects gemini-cli and NOT antigravity
    mkdirSync(join(tmpGeminiSettings, '.gemini'), { recursive: true });
    const settingsPath = join(tmpGeminiSettings, '.gemini', 'settings.json');
    writeFileSync(
      settingsPath,
      JSON.stringify(
        {
          selectedAuthType: 'oauth-personal',
          theme: 'GitHub',
          mcpServers: {
            other: { command: 'npx', args: ['-y', 'other-mcp'] },
            'hi0-runtime': { command: '/old/node', args: ['/old/stdio.js'] },
          },
        },
        null,
        2,
      ),
      'utf8',
    );
    let activeToken = 'hi0_u_gemini_v1';
    const gemReg = new HostMcpRegistry({
      homeDir: tmpGeminiSettings,
      hubUrl: 'http://127.0.0.1:1108',
      stdioCommand: '/usr/local/bin/node',
      stdioScriptPath: '/opt/hi0/stdio.js',
      pathExists: (p) => p.startsWith(tmpGeminiSettings) && existsSync(p),
      getClientToken: (id) => (id === 'gemini-cli' ? activeToken : undefined),
    });
    assert.equal(gemReg.getClient('gemini-cli')?.detected, true);
    assert.equal(gemReg.getClient('antigravity')?.detected, false);
    assert.equal(gemReg.getClient('gemini-cli')?.needsUpgrade, true);

    // Install writes stdio mcpServers.hi0, removes legacy hi0-runtime, preserves unrelated keys
    const installed = gemReg.install('gemini-cli', { token: activeToken, confirmWrite: true });
    assert.equal(installed.ok, true);
    assert.equal(installed.client.connected, true);
    assert.equal(installed.client.configPath, settingsPath);

    const afterInstall = JSON.parse(readFileSync(settingsPath, 'utf8'));
    assert.equal(afterInstall.selectedAuthType, 'oauth-personal');
    assert.equal(afterInstall.theme, 'GitHub');
    assert.deepEqual(afterInstall.mcpServers.other, { command: 'npx', args: ['-y', 'other-mcp'] });
    assert.equal('hi0-runtime' in afterInstall.mcpServers, false);
    assert.deepEqual(afterInstall.mcpServers.hi0, {
      command: '/usr/local/bin/node',
      args: ['/opt/hi0/stdio.js'],
      env: {
        HI0_HUB_URL: 'http://127.0.0.1:1108',
        HI0_USER: 'gemini-cli',
        HI0_TOKEN: 'hi0_u_gemini_v1',
      },
    });

    // Token rotation marks needsUpgrade and heals via syncStaleClientConfigs
    activeToken = 'hi0_u_gemini_v2';
    assert.equal(gemReg.getClient('gemini-cli')?.connected, false);
    assert.equal(gemReg.getClient('gemini-cli')?.needsUpgrade, true);
    const healed = gemReg.syncStaleClientConfigs({ confirmWrite: true });
    assert.deepEqual(healed.migrated, ['gemini-cli']);
    assert.equal(gemReg.getClient('gemini-cli')?.connected, true);
    const afterHeal = JSON.parse(readFileSync(settingsPath, 'utf8'));
    assert.equal(afterHeal.mcpServers.hi0.env.HI0_TOKEN, 'hi0_u_gemini_v2');

    // Uninstall removes hi0 and legacy hi0-runtime while preserving all unrelated keys & servers
    afterHeal.mcpServers['hi0-runtime'] = { command: 'legacy' };
    writeFileSync(settingsPath, JSON.stringify(afterHeal, null, 2), 'utf8');
    const uninstalled = gemReg.uninstall('gemini-cli', { confirmWrite: true });
    assert.equal(uninstalled.ok, true);
    assert.equal(uninstalled.client.connected, false);
    const afterUninstall = JSON.parse(readFileSync(settingsPath, 'utf8'));
    assert.equal(afterUninstall.selectedAuthType, 'oauth-personal');
    assert.equal(afterUninstall.theme, 'GitHub');
    assert.deepEqual(afterUninstall.mcpServers.other, { command: 'npx', args: ['-y', 'other-mcp'] });
    assert.equal('hi0' in afterUninstall.mcpServers, false);
    assert.equal('hi0-runtime' in afterUninstall.mcpServers, false);

    // 3) Host with a gemini binary (no ~/.gemini/settings.json yet) detects gemini-cli
    const fakeBin = join(tmpGeminiBin, '.local', 'bin', 'gemini');
    mkdirSync(join(tmpGeminiBin, '.local', 'bin'), { recursive: true });
    writeFileSync(fakeBin, '#!/bin/sh\n', 'utf8');
    const binReg = new HostMcpRegistry({
      homeDir: tmpGeminiBin,
      hubUrl: 'http://127.0.0.1:1108',
      stdioCommand: '/usr/local/bin/node',
      stdioScriptPath: '/opt/hi0/stdio.js',
      pathExists: (p) => p === fakeBin,
    });
    assert.equal(binReg.getClient('gemini-cli')?.detected, true);
    assert.equal(binReg.getClient('antigravity')?.detected, false);
  } finally {
    rmSync(tmpAgyOnly, { recursive: true, force: true });
    rmSync(tmpGeminiSettings, { recursive: true, force: true });
    rmSync(tmpGeminiBin, { recursive: true, force: true });
  }
});

test('Hub /api/mcp/clients separates static configured status from liveHandshake and lastSeenAt', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-mcp-handshake-'));
  try {
    const hubHome = join(tmp, 'home');
    mkdirSync(hubHome, { recursive: true });
    const hub = await createHubServer({
      port: 0,
      host: '127.0.0.1',
      hostHomeDir: hubHome,
      usersStorePath: join(tmp, 'users.json'),
      baseDataDir: tmp,
      hostBrowser: null,
    });
    try {
      const auth = { 'X-Hi0-Session-Token': hub.sessionToken };

      // 1. Before install: configured=false, liveHandshake=false, lastSeenAt=null
      const beforeRes = await fetch(`${hub.url}/api/mcp/clients`, { headers: auth });
      assert.equal(beforeRes.status, 200);
      const beforeJson = (await beforeRes.json()) as {
        ok: boolean;
        clients: Array<{
          id: string;
          configured: boolean;
          connected: boolean;
          liveHandshake: boolean;
          lastSeenAt: number | null;
        }>;
      };
      const ccBefore = beforeJson.clients.find((c) => c.id === 'claude-code')!;
      assert.equal(ccBefore.configured, false);
      assert.equal(ccBefore.connected, false);
      assert.equal(ccBefore.liveHandshake, false);
      assert.equal(ccBefore.lastSeenAt, null);

      // 2. After /install: configured=true (backward-compat connected=true), liveHandshake=false, lastSeenAt=null
      const installRes = await fetch(`${hub.url}/api/mcp/clients/claude-code/install`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...auth },
        body: JSON.stringify({ confirmWrite: true }),
      });
      assert.equal(installRes.status, 200);
      const installJson = (await installRes.json()) as {
        ok: boolean;
        client: {
          id: string;
          configured: boolean;
          connected: boolean;
          liveHandshake: boolean;
          lastSeenAt: number | null;
        };
        user: { id: string; tokenPreview: string };
      };
      assert.equal(installJson.client.configured, true);
      assert.equal(installJson.client.connected, true);
      assert.equal(installJson.client.liveHandshake, false);
      assert.equal(installJson.client.lastSeenAt, null);
      assert.equal('token' in installJson.user, false);

      const provisionedClaudeCfg = JSON.parse(readFileSync(join(hubHome, '.claude.json'), 'utf8')) as {
        mcpServers?: { hi0?: { headers?: { Authorization?: string } } };
      };
      const provisionedAuth = provisionedClaudeCfg.mcpServers?.hi0?.headers?.Authorization ?? '';
      assert.match(provisionedAuth, /^Bearer hi0_u_/);

      // 3. After a live MCP initialize call with the client Bearer token: liveHandshake=true & non-null lastSeenAt
      const initRes = await fetch(`${hub.url}/mcp?user=claude-code`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: provisionedAuth,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'claude-code', version: '1.0.0' },
          },
        }),
      });
      assert.equal(initRes.status, 200);

      const afterRes = await fetch(`${hub.url}/api/mcp/clients`, { headers: auth });
      assert.equal(afterRes.status, 200);
      const afterJson = (await afterRes.json()) as {
        ok: boolean;
        clients: Array<{
          id: string;
          configured: boolean;
          connected: boolean;
          liveHandshake: boolean;
          lastSeenAt: number | null;
        }>;
      };
      const ccAfter = afterJson.clients.find((c) => c.id === 'claude-code')!;
      assert.equal(ccAfter.configured, true);
      assert.equal(ccAfter.connected, true);
      assert.equal(ccAfter.liveHandshake, true);
      assert.ok(typeof ccAfter.lastSeenAt === 'number' && ccAfter.lastSeenAt > 0);
    } finally {
      await hub.close();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Hub POST /api/mcp/clients/:id/install sanitizes user.token on install and re-install while provisioning host config', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-mcp-install-sanitize-'));
  try {
    const hubHome = join(tmp, 'home');
    mkdirSync(hubHome, { recursive: true });
    const hub = await createHubServer({
      port: 0,
      host: '127.0.0.1',
      hostHomeDir: hubHome,
      usersStorePath: join(tmp, 'users.json'),
      baseDataDir: tmp,
      hostBrowser: null,
    });
    try {
      const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };

      // 1. Initial install: returns sanitized PublicOsUser (id + tokenPreview, no token)
      const res1 = await fetch(`${hub.url}/api/mcp/clients/cursor/install`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ confirmWrite: true }),
      });
      assert.equal(res1.status, 200);
      const body1 = (await res1.json()) as {
        ok: boolean;
        user: Record<string, unknown>;
        users: Array<Record<string, unknown>>;
      };
      assert.equal(body1.ok, true);
      assert.equal(body1.user.id, 'cursor');
      assert.equal(typeof body1.user.tokenPreview, 'string');
      assert.ok((body1.user.tokenPreview as string).length > 0);
      assert.equal('token' in body1.user, false);
      for (const u of body1.users) {
        assert.equal('token' in u, false);
      }

      const cursorCfgPath = join(hubHome, '.cursor', 'mcp.json');
      const cfg1 = JSON.parse(readFileSync(cursorCfgPath, 'utf8')) as {
        mcpServers?: { hi0?: { headers?: { Authorization?: string } } };
      };
      const authHeader1 = cfg1.mcpServers?.hi0?.headers?.Authorization ?? '';
      assert.match(authHeader1, /^Bearer hi0_u_/);

      // 2. Re-install (re-POST): still omits user.token and preserves the provisioned Bearer token
      const res2 = await fetch(`${hub.url}/api/mcp/clients/cursor/install`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ confirmWrite: true }),
      });
      assert.equal(res2.status, 200);
      const body2 = (await res2.json()) as {
        ok: boolean;
        user: Record<string, unknown>;
        users: Array<Record<string, unknown>>;
      };
      assert.equal(body2.ok, true);
      assert.equal(body2.user.id, 'cursor');
      assert.equal(body2.user.tokenPreview, body1.user.tokenPreview);
      assert.equal('token' in body2.user, false);
      for (const u of body2.users) {
        assert.equal('token' in u, false);
      }

      const cfg2 = JSON.parse(readFileSync(cursorCfgPath, 'utf8')) as {
        mcpServers?: { hi0?: { headers?: { Authorization?: string } } };
      };
      const authHeader2 = cfg2.mcpServers?.hi0?.headers?.Authorization ?? '';
      assert.equal(authHeader2, authHeader1);

      // 3. Provisioned token still authenticates against /mcp?user=cursor
      const initRes = await fetch(`${hub.url}/mcp?user=cursor`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: authHeader2,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'cursor', version: '1.0.0' },
          },
        }),
      });
      assert.equal(initRes.status, 200);
    } finally {
      await hub.close();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('HostMcpRegistry verifies windsurf, vscode, and opencode detection, install, and uninstall across macOS, Windows, and Linux paths', () => {
  const platforms: readonly NodeJS.Platform[] = ['darwin', 'win32', 'linux'];

  for (const platform of platforms) {
    const tmp = mkdtempSync(join(tmpdir(), `hi0-mcp-${platform}-`));
    try {
      const expectedPaths = {
        windsurf: join(tmp, '.codeium', 'windsurf', 'mcp_config.json'),
        vscode:
          platform === 'darwin'
            ? join(tmp, 'Library', 'Application Support', 'Code', 'User', 'mcp.json')
            : platform === 'win32'
              ? join(tmp, 'AppData', 'Roaming', 'Code', 'User', 'mcp.json')
              : join(tmp, '.config', 'Code', 'User', 'mcp.json'),
        opencode: join(tmp, '.config', 'opencode', 'opencode.json'),
      } as const;

      const virtualDetectedPaths = new Set<string>(
        platform === 'darwin'
          ? [
              '/Applications/Windsurf.app',
              '/Applications/Visual Studio Code.app',
              '/Applications/OpenCode.app',
            ]
          : platform === 'win32'
            ? [
                join(tmp, 'AppData', 'Local', 'Programs', 'Windsurf', 'Windsurf.exe'),
                join(tmp, 'AppData', 'Local', 'Programs', 'Microsoft VS Code', 'Code.exe'),
                join(tmp, 'AppData', 'Local', 'Programs', 'OpenCode', 'OpenCode.exe'),
              ]
            : ['/usr/bin/windsurf', '/usr/bin/code', '/usr/bin/opencode'],
      );

      const tokens: Record<string, string> = {
        windsurf: `hi0_u_ws_${platform}`,
        vscode: `hi0_u_vs_${platform}`,
        opencode: `hi0_u_oc_${platform}`,
      };

      const reg = new HostMcpRegistry({
        homeDir: tmp,
        platform,
        hubUrl: 'http://127.0.0.1:1108',
        stdioCommand: '/usr/local/bin/node',
        stdioScriptPath: '/opt/hi0/stdio.js',
        pathExists: (p) => virtualDetectedPaths.has(p) || (p.startsWith(tmp) && existsSync(p)),
        getClientToken: (id) => tokens[id],
      });

      for (const id of ['windsurf', 'vscode', 'opencode'] as const) {
        const before = reg.getClient(id)!;
        assert.equal(before.detected, true, `${id} should be detected on ${platform}`);
        assert.equal(before.configured, false, `${id} should start unconfigured on ${platform}`);
        assert.equal(before.configPath, expectedPaths[id], `${id} configPath mismatch on ${platform}`);

        // Seed unrelated server to verify atomic merge preserves existing entries
        mkdirSync(join(expectedPaths[id], '..'), { recursive: true });
        const rootKey = id === 'vscode' ? 'servers' : id === 'opencode' ? 'mcp' : 'mcpServers';
        writeFileSync(
          expectedPaths[id],
          JSON.stringify({ [rootKey]: { otherServer: { url: 'http://localhost:9999' } } }, null, 2),
        );

        const installed = reg.install(id, { token: tokens[id], confirmWrite: true });
        assert.equal(installed.ok, true);
        assert.equal(installed.client.configured, true, `${id} should be configured after install on ${platform}`);
        assert.equal(installed.client.connected, true);

        const parsed = JSON.parse(readFileSync(expectedPaths[id], 'utf8')) as Record<
          string,
          Record<string, Record<string, unknown>>
        >;
        assert.ok(parsed[rootKey]?.otherServer, `${id} unrelated server must be preserved on ${platform}`);
        const hi0Entry = parsed[rootKey]?.hi0 as {
          url?: string;
          serverUrl?: string;
          headers?: { Authorization?: string };
        };
        assert.ok(hi0Entry, `${id} hi0 entry should exist on ${platform}`);
        assert.equal(
          hi0Entry.headers?.Authorization,
          `Bearer ${tokens[id]}`,
          `${id} must include Bearer token header on ${platform}`,
        );
        if (id === 'windsurf') {
          assert.equal(hi0Entry.serverUrl, 'http://127.0.0.1:1108/mcp?user=windsurf');
        } else {
          assert.equal(hi0Entry.url, `http://127.0.0.1:1108/mcp?user=${id}`);
        }

        const removed = reg.uninstall(id, { confirmWrite: true });
        assert.equal(removed.ok, true);
        assert.equal(removed.client.configured, false, `${id} should be unconfigured after uninstall on ${platform}`);
        const afterRemove = JSON.parse(readFileSync(expectedPaths[id], 'utf8')) as Record<
          string,
          Record<string, unknown>
        >;
        assert.ok(afterRemove[rootKey]?.otherServer, `${id} unrelated server must survive uninstall on ${platform}`);
        assert.equal(afterRemove[rootKey]?.hi0, undefined);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test('Settings-provisioned per-client Bearer token passes POST /mcp initialize with HTTP 200 while bare URL returns HTTP 401', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-settings-snippet-e2e-'));
  try {
    const hubHome = join(tmp, 'home');
    mkdirSync(hubHome, { recursive: true });
    const hub = await createHubServer({
      port: 0,
      host: '127.0.0.1',
      hostHomeDir: hubHome,
      usersStorePath: join(tmp, 'users.json'),
      baseDataDir: tmp,
      hostBrowser: null,
    });
    const auth = { 'X-Hi0-Session-Token': hub.sessionToken };
    try {
      // 1. Bare endpoint without Bearer token returns HTTP 401
      const bareRes = await fetch(`${hub.url}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'manual', version: '1.0' } },
        }),
      });
      assert.equal(bareRes.status, 401);

      // 2. Provision dedicated Settings MCP user via /api/users (same flow as ExternalAgentAccessRow)
      const createRes = await fetch(`${hub.url}/api/users`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...auth },
        body: JSON.stringify({ id: 'settings-mcp', displayName: 'Manual MCP Client' }),
      });
      assert.equal(createRes.status, 200);
      const created = (await createRes.json()) as { ok: boolean; token?: string; user?: { id: string } };
      assert.equal(created.ok, true);
      assert.ok(created.token && created.token.length > 10);

      // 3. Rotating token via /api/users/:id/rotate-token issues a fresh working token
      const rotateRes = await fetch(`${hub.url}/api/users/settings-mcp/rotate-token`, {
        method: 'POST',
        headers: auth,
      });
      assert.equal(rotateRes.status, 200);
      const rotated = (await rotateRes.json()) as { ok: boolean; token?: string };
      assert.equal(rotated.ok, true);
      assert.ok(rotated.token && rotated.token !== created.token);

      // 4. Sending POST /mcp initialize with the Bearer header from the copied snippet succeeds with HTTP 200
      const initRes = await fetch(`${hub.url}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${rotated.token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'initialize',
          params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'vscode', version: '1.0' } },
        }),
      });
      assert.equal(initRes.status, 200);
    } finally {
      await hub.close();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('POST /api/mcp/clients/:id/manual-config provisions a real token without writing disk configs, and install re-enables disabled externalAgentAccess for live /test verification', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-mcp-manual-and-reenable-'));
  const hubHome = join(tmp, 'hub-home');
  mkdirSync(hubHome, { recursive: true });
  try {
    const hub = await createHubServer({
      port: 0,
      host: '127.0.0.1',
      hostHomeDir: hubHome,
      usersStorePath: join(tmp, 'users.json'),
      baseDataDir: tmp,
      hostBrowser: null,
    });
    const auth = { 'X-Hi0-Session-Token': hub.sessionToken };
    try {
      // 1. POST /api/mcp/clients/claude-code/manual-config returns a real Bearer token without creating ~/.claude.json
      const manualRes = await fetch(`${hub.url}/api/mcp/clients/claude-code/manual-config`, {
        method: 'POST',
        headers: auth,
      });
      assert.equal(manualRes.status, 200);
      const manualJson = (await manualRes.json()) as {
        ok: boolean;
        manualCommand: string;
        client?: { configured?: boolean };
      };
      assert.equal(manualJson.ok, true);
      assert.doesNotMatch(manualJson.manualCommand, /<YOUR_HI0_TOKEN>/);
      assert.match(manualJson.manualCommand, /Authorization: Bearer hi0_u_/);
      assert.equal(existsSync(join(hubHome, '.claude.json')), false);

      // 2. Also verify stdio client (antigravity) gets HI0_TOKEN injected without touching mcp_config.json
      const agyManualRes = await fetch(`${hub.url}/api/mcp/clients/antigravity/manual-config`, {
        method: 'POST',
        headers: auth,
      });
      assert.equal(agyManualRes.status, 200);
      const agyManualJson = (await agyManualRes.json()) as { ok: boolean; manualCommand: string };
      assert.equal(agyManualJson.ok, true);
      assert.match(agyManualJson.manualCommand, /"HI0_TOKEN":\s*"hi0_u_/);
      assert.equal(existsSync(join(hubHome, '.gemini', 'config', 'mcp_config.json')), false);

      // 3. Disable master External Agent Access switch, then click 1-click install on claude-code -> auto re-enables externalAgentAccess
      const disableRes = await fetch(`${hub.url}/api/system/external-agent-access`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', ...auth },
        body: JSON.stringify({ enabled: false, confirmWrite: true }),
      });
      assert.equal(disableRes.status, 200);

      const installRes = await fetch(`${hub.url}/api/mcp/clients/claude-code/install`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...auth },
        body: JSON.stringify({ confirmWrite: true }),
      });
      assert.equal(installRes.status, 200);

      const statusRes = await fetch(`${hub.url}/api/system/external-agent-access`, { headers: auth });
      const statusJson = (await statusRes.json()) as { ok: boolean; enabled: boolean };
      assert.equal(statusJson.enabled, true);

      // 4. POST /api/mcp/clients/claude-code/test succeeds with real /mcp JSON-RPC ping
      const testRes = await fetch(`${hub.url}/api/mcp/clients/claude-code/test`, {
        method: 'POST',
        headers: auth,
      });
      assert.equal(testRes.status, 200);
      const testJson = (await testRes.json()) as {
        ok: boolean;
        externalAccessEnabled: boolean;
        userReady: boolean;
        configWritten: boolean;
        mcpReachable: boolean;
        latencyMs: number;
      };
      assert.equal(testJson.ok, true);
      assert.equal(testJson.externalAccessEnabled, true);
      assert.equal(testJson.userReady, true);
      assert.equal(testJson.configWritten, true);
      assert.equal(testJson.mcpReachable, true);
      assert.ok(testJson.latencyMs >= 1);

      // 5. Turning External Agent Access OFF causes /test to report externalAccessEnabled: false clearly
      await fetch(`${hub.url}/api/system/external-agent-access`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', ...auth },
        body: JSON.stringify({ enabled: false }),
      });
      const disabledTestRes = await fetch(`${hub.url}/api/mcp/clients/claude-code/test`, {
        method: 'POST',
        headers: auth,
      });
      const disabledTestJson = (await disabledTestRes.json()) as {
        ok: boolean;
        externalAccessEnabled: boolean;
        error?: string;
      };
      assert.equal(disabledTestJson.ok, false);
      assert.equal(disabledTestJson.externalAccessEnabled, false);
      assert.match(disabledTestJson.error ?? '', /External Agent Access is disabled/i);
    } finally {
      await hub.close();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('OsUserManager SHA-256 token index stays synchronized across create, rotateToken, remove, and reload', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-token-index-'));
  try {
    const storePath = join(tmp, 'users.json');
    const mgr = new OsUserManager({ storePath });

    // Create 100 users and verify every token resolves to the exact user
    const created: Array<{ id: string; token: string }> = [];
    for (let i = 0; i < 100; i += 1) {
      const user = mgr.create({ id: `bench-agent-${i}`, displayName: `Bench Agent ${i}` });
      created.push({ id: user.id, token: user.token });
    }
    for (const entry of created) {
      assert.equal(mgr.resolveByToken(entry.token)?.id, entry.id);
    }

    // Invalid tokens (missing prefix, unknown same-length, unknown different-length) all return null safely
    assert.equal(mgr.resolveByToken(''), null);
    assert.equal(mgr.resolveByToken('not-a-valid-prefix'), null);
    assert.equal(mgr.resolveByToken('hi0_u_ffffffffffffffffffffffff'), null);
    assert.equal(mgr.resolveByToken('hi0_u_short'), null);
    assert.equal(mgr.resolveByToken('hi0_u_way_too_long_token_value_exceeding_30_bytes'), null);

    // rotateToken invalidates old token and indexes new token immediately
    const target = created[42]!;
    const rotated = mgr.rotateToken(target.id)!;
    assert.ok(rotated);
    assert.notEqual(rotated.token, target.token);
    assert.equal(mgr.resolveByToken(target.token), null, 'Old token must be invalidated after rotateToken()');
    assert.equal(mgr.resolveByToken(rotated.token)?.id, target.id, 'New token must resolve after rotateToken()');

    // remove invalidates token immediately
    const toRemove = created[7]!;
    assert.equal(mgr.remove(toRemove.id).ok, true);
    assert.equal(mgr.resolveByToken(toRemove.token), null, 'Removed user token must be rejected immediately');

    // Reload from disk reconstructs the SHA-256 index accurately
    mgr.close();
    const reloaded = new OsUserManager({ storePath });
    assert.equal(reloaded.resolveByToken(rotated.token)?.id, target.id);
    assert.equal(reloaded.resolveByToken(target.token), null);
    assert.equal(reloaded.resolveByToken(toRemove.token), null);
    assert.equal(reloaded.resolveByToken(created[0]!.token)?.id, created[0]!.id);
    assert.equal(reloaded.resolveByToken(created[99]!.token)?.id, created[99]!.id);
    reloaded.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
