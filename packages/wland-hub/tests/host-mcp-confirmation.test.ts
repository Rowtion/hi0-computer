import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { HostMcpRegistry, HostMcpWriteConfirmationError } from '../src/host-mcp.js';
import { createHubServer } from '../src/server.js';

function createTempHome(prefix: string): { tmpHome: string; cleanup: () => void } {
  const tmpHome = mkdtempSync(join(tmpdir(), prefix));
  return {
    tmpHome,
    cleanup: () => rmSync(tmpHome, { recursive: true, force: true }),
  };
}

describe('HostMcpRegistry explicit human diff confirmation gate (HIGH-07)', () => {
  it('previewDiff returns exact before/after unified diff for ~/.claude.json, ~/.cursor/mcp.json, and ~/.gemini/config/mcp_config.json with zero disk writes', () => {
    const { tmpHome, cleanup } = createTempHome('hi0-host-mcp-preview-');
    try {
      mkdirSync(join(tmpHome, '.cursor'), { recursive: true });
      mkdirSync(join(tmpHome, '.gemini', 'config'), { recursive: true });

      const existingCursor = JSON.stringify(
        { mcpServers: { existingTool: { url: 'http://127.0.0.1:9000/mcp' } } },
        null,
        2,
      );
      const cursorPath = join(tmpHome, '.cursor', 'mcp.json');
      writeFileSync(cursorPath, existingCursor, 'utf8');

      const reg = new HostMcpRegistry({
        homeDir: tmpHome,
        hubUrl: 'http://127.0.0.1:1108',
        stdioCommand: '/usr/local/bin/node',
        stdioScriptPath: '/opt/hi0/stdio.js',
        pathExists: (p) => p.startsWith(tmpHome) && existsSync(p),
      });

      // 1. New file preview (~/.claude.json) must NOT create file
      const claudePreview = reg.previewDiff('claude-code', { token: 'hi0_tok_claude' });
      assert.equal(claudePreview.clientId, 'claude-code');
      assert.equal(claudePreview.operation, 'install');
      assert.equal(claudePreview.primaryConfigPath, join(tmpHome, '.claude.json'));
      assert.equal(claudePreview.hasChanges, true);
      assert.match(claudePreview.diffHash, /^[0-9a-f]{64}$/);
      assert.equal(claudePreview.files.length, 1);
      assert.equal(claudePreview.files[0]?.existed, false);
      assert.equal(claudePreview.files[0]?.before, '');
      assert.ok(claudePreview.files[0]?.after.includes('Bearer hi0_tok_claude'));
      assert.ok(claudePreview.unifiedDiff.includes('+  "mcpServers": {'));
      assert.equal(existsSync(join(tmpHome, '.claude.json')), false, 'previewDiff must not create ~/.claude.json');

      // 2. Existing file preview (~/.cursor/mcp.json) must preserve unrelated servers & leave disk untouched
      const cursorPreview = reg.previewDiff('cursor', { token: 'hi0_tok_cursor' });
      assert.equal(cursorPreview.hasChanges, true);
      assert.equal(cursorPreview.files[0]?.existed, true);
      assert.equal(cursorPreview.files[0]?.before, existingCursor);
      assert.ok(cursorPreview.files[0]?.after.includes('"existingTool"'));
      assert.ok(cursorPreview.files[0]?.after.includes('Bearer hi0_tok_cursor'));
      assert.equal(readFileSync(cursorPath, 'utf8'), existingCursor, 'previewDiff must not mutate ~/.cursor/mcp.json');

      // 3. Antigravity preview (~/.gemini/config/mcp_config.json) must leave disk untouched
      const agyPreview = reg.previewDiff('antigravity', { token: 'hi0_tok_agy' });
      assert.equal(agyPreview.primaryConfigPath, join(tmpHome, '.gemini', 'config', 'mcp_config.json'));
      assert.equal(agyPreview.hasChanges, true);
      assert.ok(agyPreview.files[0]?.after.includes('"HI0_TOKEN": "hi0_tok_agy"'));
      assert.equal(
        existsSync(join(tmpHome, '.gemini', 'config', 'mcp_config.json')),
        false,
        'previewDiff must not create ~/.gemini/config/mcp_config.json',
      );
    } finally {
      cleanup();
    }
  });

  it('rejects all unconfirmed host config writes and stale diff hashes with zero disk mutations, and succeeds safely when confirmed', () => {
    const { tmpHome, cleanup } = createTempHome('hi0-host-mcp-confirm-');
    try {
      mkdirSync(join(tmpHome, '.claude'), { recursive: true });
      mkdirSync(join(tmpHome, '.cursor'), { recursive: true });
      mkdirSync(join(tmpHome, '.gemini', 'config'), { recursive: true });

      const claudePath = join(tmpHome, '.claude.json');
      const initialClaude = JSON.stringify({ theme: 'dark', mcpServers: { keep: { url: 'http://127.0.0.1:4444' } } }, null, 2);
      writeFileSync(claudePath, initialClaude, 'utf8');

      const reg = new HostMcpRegistry({
        homeDir: tmpHome,
        hubUrl: 'http://127.0.0.1:1108',
        stdioCommand: '/usr/local/bin/node',
        stdioScriptPath: '/opt/hi0/stdio.js',
        pathExists: (p) => p.startsWith(tmpHome) && existsSync(p),
      });

      // Unconfirmed install rejected (omitted option and explicit false)
      for (const opts of [{ token: 'hi0_tok_1' }, { token: 'hi0_tok_1', confirmWrite: false }] as const) {
        assert.throws(
          () => reg.install('claude-code', opts),
          (err: unknown) => {
            assert.ok(err instanceof HostMcpWriteConfirmationError);
            assert.equal(err.code, 'HOST_MCP_CONFIRMATION_REQUIRED');
            assert.equal(err.statusCode, 412);
            assert.equal(err.clientId, 'claude-code');
            assert.ok(err.configPaths.includes(claudePath));
            return true;
          },
        );
      }
      assert.equal(readFileSync(claudePath, 'utf8'), initialClaude, 'unconfirmed install must not mutate disk');

      // Unconfirmed batch methods rejected with 0 disk writes
      assert.throws(() => reg.provisionDetectedClients(), HostMcpWriteConfirmationError);
      assert.throws(() => reg.syncStaleClientConfigs(), HostMcpWriteConfirmationError);
      assert.throws(() => reg.revokeAllLocalClients(), HostMcpWriteConfirmationError);
      assert.equal(readFileSync(claudePath, 'utf8'), initialClaude);
      assert.equal(existsSync(join(tmpHome, '.cursor', 'mcp.json')), false);
      assert.equal(existsSync(join(tmpHome, '.gemini', 'config', 'mcp_config.json')), false);

      // Preview diff, simulate concurrent external modification, verify stale approvedDiffHash is rejected
      const stalePreview = reg.previewDiff('claude-code', { token: 'hi0_tok_1' });
      const externallyEdited = JSON.stringify(
        { theme: 'light', mcpServers: { keep: { url: 'http://127.0.0.1:4444' } } },
        null,
        2,
      );
      writeFileSync(claudePath, externallyEdited, 'utf8');

      assert.throws(
        () =>
          reg.install('claude-code', {
            token: 'hi0_tok_1',
            confirmWrite: true,
            approvedDiffHash: stalePreview.diffHash,
          }),
        (err: unknown) => {
          assert.ok(err instanceof HostMcpWriteConfirmationError);
          assert.equal(err.code, 'HOST_MCP_DIFF_MISMATCH');
          assert.equal(err.statusCode, 409);
          return true;
        },
      );
      assert.equal(readFileSync(claudePath, 'utf8'), externallyEdited, 'mismatched diffHash must not mutate disk');

      // Fresh preview + explicit confirmation + matching approvedDiffHash writes exact previewed content
      const freshPreview = reg.previewDiff('claude-code', { token: 'hi0_tok_1' });
      const installed = reg.install('claude-code', {
        token: 'hi0_tok_1',
        confirmWrite: true,
        approvedDiffHash: freshPreview.diffHash,
      });
      assert.equal(installed.ok, true);
      assert.equal(installed.client.connected, true);
      assert.equal(readFileSync(claudePath, 'utf8'), freshPreview.files[0]?.after);

      // Unconfirmed token re-sync and uninstall are both rejected
      assert.throws(
        () => reg.syncClientTokenIfLocal('claude-code', 'hi0_tok_rotated'),
        HostMcpWriteConfirmationError,
      );
      assert.throws(() => reg.uninstall('claude-code'), HostMcpWriteConfirmationError);
      assert.equal(readFileSync(claudePath, 'utf8'), freshPreview.files[0]?.after);

      // Confirmed uninstall with matching preview hash removes only hi0 while preserving unrelated config
      const uninstallPreview = reg.previewDiff('claude-code', { operation: 'uninstall' });
      assert.equal(uninstallPreview.operation, 'uninstall');
      assert.equal(uninstallPreview.hasChanges, true);
      assert.ok(uninstallPreview.unifiedDiff.includes('-"hi0":') || uninstallPreview.unifiedDiff.includes('-    "hi0":'));

      const removed = reg.uninstall('claude-code', {
        confirmWrite: true,
        approvedDiffHash: uninstallPreview.diffHash,
      });
      assert.equal(removed.ok, true);
      assert.equal(removed.client.connected, false);
      const afterUninstall = JSON.parse(readFileSync(claudePath, 'utf8'));
      assert.equal(afterUninstall.theme, 'light');
      assert.ok(afterUninstall.mcpServers.keep);
      assert.equal(afterUninstall.mcpServers.hi0, undefined);
    } finally {
      cleanup();
    }
  });

  it('gates Hub startup syncExternalAgentAccess and supports previewOnly / confirmWrite / approvedDiffHash on POST /api/mcp/clients/:id/install', async () => {
    const { tmpHome, cleanup } = createTempHome('hi0-host-mcp-hub-gate-');
    try {
      const baseDataDir = join(tmpHome, 'data');
      const hostHomeDir = join(tmpHome, 'home');
      mkdirSync(baseDataDir, { recursive: true });
      mkdirSync(join(hostHomeDir, '.claude'), { recursive: true });
      mkdirSync(join(hostHomeDir, '.cursor'), { recursive: true });

      const hub = await createHubServer({
        port: 0,
        host: '127.0.0.1',
        baseDataDir,
        hostHomeDir,
        hostBrowser: null,
      });
      try {
        const headers = {
          'X-Hi0-Session-Token': hub.sessionToken,
          'Content-Type': 'application/json',
        };

        // Automatic / unconfirmed syncExternalAgentAccess must NOT mutate disk
        const unconfirmedSync = await hub.syncExternalAgentAccess();
        assert.deepEqual(unconfirmedSync.provisionedClients, []);
        assert.equal(existsSync(join(hostHomeDir, '.claude.json')), false);
        assert.equal(existsSync(join(hostHomeDir, '.cursor', 'mcp.json')), false);

        // Preview via HTTP returns exact diff with 0 disk writes
        const previewRes = await fetch(`${hub.url}/api/mcp/clients/cursor/install`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ previewOnly: true }),
        });
        assert.equal(previewRes.status, 200);
        const previewJson = (await previewRes.json()) as {
          ok: boolean;
          preview: { diffHash: string; hasChanges: boolean; primaryConfigPath: string };
        };
        assert.equal(previewJson.ok, true);
        assert.equal(previewJson.preview.hasChanges, true);
        assert.equal(existsSync(join(hostHomeDir, '.cursor', 'mcp.json')), false);

        // Unconfirmed HTTP request returns 412 with diffPreview and 0 disk writes
        const rejectedRes = await fetch(`${hub.url}/api/mcp/clients/cursor/install`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ confirmWrite: false }),
        });
        assert.equal(rejectedRes.status, 412);
        const rejectedJson = (await rejectedRes.json()) as { ok: boolean; code: string };
        assert.equal(rejectedJson.ok, false);
        assert.equal(rejectedJson.code, 'HOST_MCP_CONFIRMATION_REQUIRED');
        assert.equal(existsSync(join(hostHomeDir, '.cursor', 'mcp.json')), false);

        // Confirmed HTTP request with matching approvedDiffHash succeeds safely
        const okRes = await fetch(`${hub.url}/api/mcp/clients/cursor/install`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            confirmWrite: true,
            approvedDiffHash: previewJson.preview.diffHash,
          }),
        });
        assert.equal(okRes.status, 200);
        assert.equal(existsSync(join(hostHomeDir, '.cursor', 'mcp.json')), true);
      } finally {
        await hub.close();
      }
    } finally {
      cleanup();
    }
  });
});
