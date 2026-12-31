import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { installHi0Skill, removeHi0Skills, resolveBundledSkillSourceDir } from '../src/hi0-cli.js';
import { HostMcpRegistry } from '../src/host-mcp.js';
import { createHubServer } from '../src/server.js';

test('HostMcpRegistry.provisionDetectedClients provisions only detected clients, upgrades stale loopback entries, preserves remote URLs, and revokeAllLocalClients cleans up cleanly', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-provision-detected-'));
  try {
    // Only codex (.codex dir) and claude-code (.claude dir) are installed; antigravity & claude-desktop are NOT.
    // Cursor has a custom remote URL that must NEVER be overwritten or revoked.
    mkdirSync(join(tmp, '.codex'), { recursive: true });
    mkdirSync(join(tmp, '.claude'), { recursive: true });
    mkdirSync(join(tmp, '.cursor'), { recursive: true });

    writeFileSync(
      join(tmp, '.codex', 'config.toml'),
      [
        '# user codex config',
        '[mcp_servers.other]',
        'url = "https://other.example.com/mcp"',
        '',
        '[mcp_servers.hi0]',
        'url = "http://127.0.0.1:17700/mcp?user=codex"',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(tmp, '.cursor', 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          hi0: { url: 'https://remote-hi0.example.com/mcp?user=cursor' },
        },
      }),
      'utf8',
    );

    const fakeNode = join(tmp, 'node');
    const fakeStdio = join(tmp, 'stdio.js');
    writeFileSync(fakeNode, '#!/bin/sh\n', 'utf8');
    writeFileSync(fakeStdio, '// stdio\n', 'utf8');

    const tokens = new Map<string, string>();
    const reg = new HostMcpRegistry({
      homeDir: tmp,
      hubUrl: 'http://127.0.0.1:1108',
      stdioCommand: fakeNode,
      stdioScriptPath: fakeStdio,
      pathExists: (p) => p.startsWith(tmp) && existsSync(p),
      getClientToken: (id) => tokens.get(id),
    });

    const res = reg.provisionDetectedClients({
      confirmWrite: true,
      getOrCreateToken: (id) => {
        const tok = `hi0_tok_${id}`;
        tokens.set(id, tok);
        return tok;
      },
    });

    assert.deepEqual(res.failed, []);
    assert.deepEqual(res.upgraded, ['codex']);
    assert.deepEqual(res.installed, ['claude-code']);
    // Undetected clients must never have config files created
    assert.equal(existsSync(join(tmp, '.gemini', 'config', 'mcp_config.json')), false);
    assert.equal(
      existsSync(join(tmp, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')),
      false,
    );

    // Codex upgraded to stdio on 1108 with user comment + other server intact
    const codexToml = readFileSync(join(tmp, '.codex', 'config.toml'), 'utf8');
    assert.ok(codexToml.includes('# user codex config'));
    assert.ok(codexToml.includes('[mcp_servers.other]'));
    assert.ok(codexToml.includes('HI0_HUB_URL = "http://127.0.0.1:1108"'));
    assert.ok(codexToml.includes('HI0_TOKEN = "hi0_tok_codex"'));

    // Claude Code installed HTTP transport with Bearer token
    const ccJson = JSON.parse(readFileSync(join(tmp, '.claude.json'), 'utf8'));
    assert.equal(ccJson.mcpServers.hi0.url, 'http://127.0.0.1:1108/mcp?user=claude-code');
    assert.equal(ccJson.mcpServers.hi0.headers.Authorization, 'Bearer hi0_tok_claude-code');

    // Remote Cursor config untouched
    const cursorBefore = JSON.parse(readFileSync(join(tmp, '.cursor', 'mcp.json'), 'utf8'));
    assert.equal(cursorBefore.mcpServers.hi0.url, 'https://remote-hi0.example.com/mcp?user=cursor');

    // Second pass is idempotent
    const second = reg.provisionDetectedClients({
      confirmWrite: true,
      getOrCreateToken: (id) => tokens.get(id),
    });
    assert.deepEqual(second.installed, []);
    assert.deepEqual(second.upgraded, []);
    assert.deepEqual(second.alreadyConnected.sort(), ['claude-code', 'codex']);

    // Revoking all local clients removes codex + claude-code but preserves remote cursor & other servers
    const revoked = reg.revokeAllLocalClients({ confirmWrite: true });
    assert.deepEqual(revoked.failed, []);
    assert.deepEqual(revoked.removed.sort(), ['claude-code', 'codex']);

    const codexAfter = readFileSync(join(tmp, '.codex', 'config.toml'), 'utf8');
    assert.ok(codexAfter.includes('[mcp_servers.other]'));
    assert.equal(codexAfter.includes('[mcp_servers.hi0]'), false);

    const ccAfter = JSON.parse(readFileSync(join(tmp, '.claude.json'), 'utf8'));
    assert.equal(ccAfter.mcpServers.hi0, undefined);

    const cursorAfter = JSON.parse(readFileSync(join(tmp, '.cursor', 'mcp.json'), 'utf8'));
    assert.equal(cursorAfter.mcpServers.hi0.url, 'https://remote-hi0.example.com/mcp?user=cursor');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('removeHi0Skills deletes installed hi0-computer skill directories and refuses symlinked targets', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-remove-skills-'));
  try {
    mkdirSync(join(tmp, '.claude'), { recursive: true });
    mkdirSync(join(tmp, '.codex'), { recursive: true });

    const sourceDir = resolveBundledSkillSourceDir();
    assert.ok(sourceDir, 'bundled hi0-computer skill source dir should exist');

    const installed = installHi0Skill({
      sourceDir,
      homeDir: tmp,
      pathExists: (p) => existsSync(p),
    });
    assert.equal(installed.length, 3);
    for (const item of installed) {
      assert.equal(item.status, 'installed');
      assert.equal(existsSync(join(item.targetDir, 'SKILL.md')), true);
    }

    // Plant a symlink for codex skill to confirm refusal
    const outsideDir = join(tmp, 'outside-secret');
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, 'keep.txt'), 'safe', 'utf8');
    const codexSkill = join(tmp, '.codex', 'skills', 'hi0-computer');
    rmSync(codexSkill, { recursive: true, force: true });
    symlinkSync(outsideDir, codexSkill);

    const removal = removeHi0Skills(tmp);
    assert.equal(removal.removed.length, 2);
    assert.equal(removal.errors.length, 1);
    assert.equal(existsSync(join(tmp, '.agents', 'skills', 'hi0-computer')), false);
    assert.equal(existsSync(join(tmp, '.claude', 'skills', 'hi0-computer')), false);
    assert.equal(existsSync(join(outsideDir, 'keep.txt')), true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('External Agent Access API defaults ON, provisions skills, gates /mcp with 403 when OFF while keeping trusted Hub admin working, and persists OFF across restart', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-ext-access-hub-'));
  try {
    const baseDataDir = join(tmp, 'data');
    const hostHomeDir = join(tmp, 'home');
    mkdirSync(baseDataDir, { recursive: true });
    mkdirSync(join(hostHomeDir, '.claude'), { recursive: true });

    const hub = await createHubServer({
      port: 0,
      host: '127.0.0.1',
      baseDataDir,
      hostHomeDir,
      hostBrowser: null,
    });
    try {
      const adminHeaders = {
        'X-Hi0-Session-Token': hub.sessionToken,
        'Content-Type': 'application/json',
      };

      // Default ON
      const statusRes = await fetch(`${hub.url}/api/system/external-agent-access`, {
        headers: { 'X-Hi0-Session-Token': hub.sessionToken },
      });
      assert.equal(statusRes.status, 200);
      const statusJson = (await statusRes.json()) as {
        ok: boolean;
        enabled: boolean;
        endpoint: string;
      };
      assert.equal(statusJson.ok, true);
      assert.equal(statusJson.enabled, true);
      assert.equal(statusJson.endpoint, `${hub.url}/mcp`);

      // Unconfirmed startup sync must NOT silently mutate ~/.claude.json
      const unconfirmedSync = await hub.syncExternalAgentAccess();
      assert.equal(unconfirmedSync.enabled, true);
      assert.deepEqual(unconfirmedSync.provisionedClients, []);
      assert.equal(existsSync(join(hostHomeDir, '.claude.json')), false);

      // Provision via explicitly confirmed syncExternalAgentAccess()
      const provRes = await hub.syncExternalAgentAccess(undefined, { confirmWrite: true });
      assert.equal(provRes.enabled, true);
      assert.ok(provRes.provisionedClients.includes('claude-code'));
      assert.equal(existsSync(join(hostHomeDir, '.agents', 'skills', 'hi0-computer', 'SKILL.md')), true);
      assert.equal(existsSync(join(hostHomeDir, '.claude', 'skills', 'hi0-computer', 'SKILL.md')), true);

      // Extract Claude Code Bearer token and verify /mcp initialize succeeds while ON
      const ccDisk = JSON.parse(readFileSync(join(hostHomeDir, '.claude.json'), 'utf8'));
      const authHeader = String(ccDisk.mcpServers.hi0.headers.Authorization);
      const initOn = await fetch(`${hub.url}/mcp?user=claude-code`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: authHeader,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-03-26', clientInfo: { name: 'claude-code' } },
        }),
      });
      assert.equal(initOn.status, 200);

      // Toggle OFF via PUT /api/system/external-agent-access
      const offRes = await fetch(`${hub.url}/api/system/external-agent-access`, {
        method: 'PUT',
        headers: adminHeaders,
        body: JSON.stringify({ enabled: false, confirmWrite: true }),
      });
      assert.equal(offRes.status, 200);
      const offJson = (await offRes.json()) as {
        ok: boolean;
        enabled: boolean;
        removedClients?: string[];
        removedSkills?: string[];
      };
      assert.equal(offJson.ok, true);
      assert.equal(offJson.enabled, false);
      assert.ok(offJson.removedClients?.includes('claude-code'));
      assert.equal(existsSync(join(hostHomeDir, '.agents', 'skills', 'hi0-computer')), false);
      assert.equal(existsSync(join(hostHomeDir, '.claude', 'skills', 'hi0-computer')), false);

      // External /mcp request is now blocked with HTTP 403
      const initOff = await fetch(`${hub.url}/mcp?user=claude-code`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: authHeader,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'initialize',
          params: { protocolVersion: '2025-03-26', clientInfo: { name: 'claude-code' } },
        }),
      });
      assert.equal(initOff.status, 403);

      // External /api/mcp/call with external Bearer token is also blocked with HTTP 403
      const restOff = await fetch(`${hub.url}/api/mcp/call`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: authHeader,
        },
        body: JSON.stringify({ tool: 'hi0_search', input: { query: 'screenshot' } }),
      });
      assert.equal(restOff.status, 403);

      // Trusted internal Hub session admin call to /api/mcp/call STILL works when external access is OFF
      const internalCall = await fetch(`${hub.url}/api/mcp/call`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ tool: 'hi0_search', input: { query: 'screenshot' } }),
      });
      assert.equal(internalCall.status, 200);
    } finally {
      await hub.close();
    }

    // Restart Hub with same baseDataDir: OFF preference persists and startup sync does NOT re-enable!
    const hub2 = await createHubServer({
      port: 0,
      host: '127.0.0.1',
      baseDataDir,
      hostHomeDir,
      hostBrowser: null,
    });
    try {
      const startupSync = await hub2.syncExternalAgentAccess(undefined, { confirmWrite: true });
      assert.equal(startupSync.enabled, false);
      assert.equal(existsSync(join(hostHomeDir, '.agents', 'skills', 'hi0-computer')), false);

      const ccDisk2 = JSON.parse(readFileSync(join(hostHomeDir, '.claude.json'), 'utf8'));
      assert.equal(ccDisk2.mcpServers?.hi0, undefined);
    } finally {
      await hub2.close();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('GET and PUT /api/system/external-agent-access invoke listClientsAsync() instead of synchronous listClients()', async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-ext-access-async-'));
  try {
    const baseDataDir = join(tmp, 'data');
    const hostHomeDir = join(tmp, 'home');
    mkdirSync(baseDataDir, { recursive: true });
    mkdirSync(join(hostHomeDir, '.claude'), { recursive: true });

    const hub = await createHubServer({
      port: 0,
      host: '127.0.0.1',
      baseDataDir,
      hostHomeDir,
      hostBrowser: null,
    });
    const listSyncSpy = t.mock.method(HostMcpRegistry.prototype, 'listClients');
    const listAsyncSpy = t.mock.method(HostMcpRegistry.prototype, 'listClientsAsync');
    try {
      const adminHeaders = {
        'X-Hi0-Session-Token': hub.sessionToken,
        'Content-Type': 'application/json',
      };

      const getRes = await fetch(`${hub.url}/api/system/external-agent-access`, {
        headers: { 'X-Hi0-Session-Token': hub.sessionToken },
      });
      assert.equal(getRes.status, 200);
      const getJson = (await getRes.json()) as {
        ok: boolean;
        enabled: boolean;
        detectedClients: string[];
        provisionedClients: string[];
        installedSkills: string[];
      };
      assert.equal(getJson.ok, true);
      assert.equal(getJson.enabled, true);
      assert.ok(getJson.detectedClients.includes('claude-code'));
      assert.equal(listSyncSpy.mock.callCount(), 0);
      assert.equal(listAsyncSpy.mock.callCount(), 1);

      const putRes = await fetch(`${hub.url}/api/system/external-agent-access`, {
        method: 'PUT',
        headers: adminHeaders,
        body: JSON.stringify({ enabled: true, confirmWrite: true }),
      });
      assert.equal(putRes.status, 200);
      const putJson = (await putRes.json()) as {
        ok: boolean;
        enabled: boolean;
        provisionedClients: string[];
        installedSkills: string[];
      };
      assert.equal(putJson.ok, true);
      assert.equal(putJson.enabled, true);
      assert.ok(putJson.provisionedClients.includes('claude-code'));
      assert.ok(putJson.installedSkills.length >= 2);
      assert.equal(listSyncSpy.mock.callCount(), 0);
      assert.equal(listAsyncSpy.mock.callCount(), 2);
    } finally {
      await hub.close();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
