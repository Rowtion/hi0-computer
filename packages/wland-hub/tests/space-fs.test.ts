import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { formatToolCallJsonRpcResult } from '../src/mcp-protocol-core.js';
import { createHubServer } from '../src/server.js';
import { ensureSpaceSubdirs, SpaceConfigManager } from '../src/space-config.js';
import { normalizeSpaceRelPath, readSafeSpaceText } from '../src/space-fs.js';

function makeTempSpace(): string {
  const root = mkdtempSync(join(tmpdir(), 'hi0-space-fs-test-'));
  ensureSpaceSubdirs(root);
  mkdirSync(join(root, 'notes'), { recursive: true });
  return root;
}

test('normalizeSpaceRelPath normalizes workspace prefixes, separators, and relative segments', () => {
  assert.equal(normalizeSpaceRelPath('/workspace/out/report.md'), 'out/report.md');
  assert.equal(normalizeSpaceRelPath('\\notes\\./readme.md/'), 'notes/readme.md');
  assert.equal(normalizeSpaceRelPath('./'), '');
});

test('readSafeSpaceText rejects binary archives and oversized files while reading UTF-8 text cleanly', () => {
  const root = makeTempSpace();
  try {
    writeFileSync(join(root, 'notes', 'readme.md'), '# 你好 Hi0\n\n```ts\nconst x = 1;\n```\n', 'utf8');
    const ok = readSafeSpaceText(root, 'notes/readme.md');
    assert.equal(ok.ok, true);
    if (ok.ok) {
      assert.match(ok.content, /你好 Hi0/);
    }

    // Gzip magic bytes (like a .tar.gz installer)
    writeFileSync(join(root, 'downloads', 'app.tar.gz'), Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00]));
    const bin = readSafeSpaceText(root, 'downloads/app.tar.gz');
    assert.equal(bin.ok, false);
    if (!bin.ok) {
      assert.equal(bin.status, 415);
      assert.equal(bin.code, 'BINARY_FILE');
    }

    // Oversized text file (> 2 MB)
    writeFileSync(join(root, 'notes', 'huge.txt'), 'a'.repeat(2 * 1024 * 1024 + 128), 'utf8');
    const big = readSafeSpaceText(root, 'notes/huge.txt');
    assert.equal(big.ok, false);
    if (!big.ok) {
      assert.equal(big.status, 413);
      assert.equal(big.code, 'FILE_TOO_LARGE');
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('HTTP Space FS routes support retired-endpoint 404s, binary rejection, and MCP workspace read', async () => {
  const root = makeTempSpace();
  const baseDataDir = mkdtempSync(join(tmpdir(), 'hi0-space-fs-data-'));
  const spaceConfig = new SpaceConfigManager(baseDataDir);
  spaceConfig.selectSpace(root);

  const launchedCalls: Array<{ app: string; args?: string[] }> = [];
  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    workspaceDir: root,
    baseDataDir,
    spaceConfig,
    vm: {
      status: async () => ({
        runtime: 'apple-container',
        vmName: 'hi0-computer',
        image: 'hi0-runtime:v1',
        vmRunning: true,
        waylandReady: true,
        workspaceDir: root,
        apps: [],
      }),
      ensureRunning: async () => ({
        runtime: 'apple-container',
        vmName: 'hi0-computer',
        image: 'hi0-runtime:v1',
        vmRunning: true,
        waylandReady: true,
        workspaceDir: root,
        apps: [],
      }),
      launchApp: async (app, args) => {
        launchedCalls.push({ app, args });
        return { ok: true, pid: 1234 };
      },
      reset: async () => ({
        runtime: 'apple-container',
        vmName: 'hi0-computer',
        image: 'hi0-runtime:v1',
        vmRunning: false,
        waylandReady: false,
        workspaceDir: root,
        apps: [],
      }),
    },
  });

  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    writeFileSync(join(root, 'downloads', 'antigravity.tar.gz'), Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x01, 0x02]));

    // Opening binary .tar.gz via /api/space/text returns 415 BINARY_FILE
    const textRes = await fetch(`${hub.url}/api/space/text?path=downloads/antigravity.tar.gz`, {
      headers: authHeaders,
    });
    assert.equal(textRes.status, 415);
    const textBody = (await textRes.json()) as { ok: boolean; code: string };
    assert.equal(textBody.code, 'BINARY_FILE');

    // Retired legacy /api/space/{install-file,entry,trash,trash/restore} endpoints return 404
    const instRes = await fetch(`${hub.url}/api/space/install-file`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ path: 'downloads/antigravity.tar.gz' }),
    });
    assert.equal(instRes.status, 404);
    assert.equal(launchedCalls.length, 0);

    const delRes = await fetch(`${hub.url}/api/space/entry?path=downloads/antigravity.tar.gz`, {
      method: 'DELETE',
      headers: authHeaders,
    });
    assert.equal(delRes.status, 404);
    assert.equal(existsSync(join(root, 'downloads', 'antigravity.tar.gz')), true);

    const trashRes = await fetch(`${hub.url}/api/space/trash`, { headers: authHeaders });
    assert.equal(trashRes.status, 404);

    const restoreRes = await fetch(`${hub.url}/api/space/trash/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ id: 'retired' }),
    });
    assert.equal(restoreRes.status, 404);

    // MCP overview exposes universal bash shell, batch package installer, and control permissions
    const ovRes = await fetch(`${hub.url}/api/mcp/resources/read`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ uri: 'hi0://space/overview' }),
    });
    assert.equal(ovRes.status, 200);
    const ovJson = (await ovRes.json()) as {
      ok: boolean;
      contents: Array<{ text: string }>;
    };
    const overview = JSON.parse(ovJson.contents[0].text) as {
      control: { state: string; locked: boolean; canRunShell: boolean; canDriveGui: boolean };
      instructions: string;
      environment: { shell: string; sudo: string; uv: boolean; rLibsUser: string };
      workspace: { root: string; outputs: string };
    };
    assert.equal(overview.environment.shell, '/bin/bash');
    assert.equal(overview.environment.sudo, 'nopasswd-cap-locked');
    assert.equal(overview.environment.uv, true);
    assert.equal(overview.environment.rLibsUser, '/opt/hi0-apps/user/R/library');
    assert.equal(overview.workspace.outputs, '/workspace/out');
    assert.equal(overview.control.canRunShell, true);
    assert.match(overview.instructions, /hi0_execute/);
    assert.equal(overview.instructions.includes('/host/'), false);

    // Casual human takeover (locked=false) allows internal workspace_files and attaches explicit control context
    await fetch(`${hub.url}/api/control/takeover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ clientId: 'viewer-1', locked: false }),
    });

    // Write a tiny valid 1x1 PNG into /workspace/out/plot.png
    mkdirSync(join(root, 'out'), { recursive: true });
    const png1x1 = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    );
    writeFileSync(join(root, 'out', 'plot.png'), png1x1);

    const cursorUserRes = await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ id: 'cursor', displayName: 'Grok Build' }),
    });
    const cursorUserJson = (await cursorUserRes.json()) as { token?: string };
    assert.ok(cursorUserJson.token);

    // External /mcp strictly blocks V1 workspace_files tool calls
    const extBlockedRes = await fetch(`${hub.url}/mcp?user=cursor`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${cursorUserJson.token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'workspace_files',
          arguments: { action: 'read', path: 'out/plot.png' },
        },
      }),
    });
    assert.equal(extBlockedRes.status, 200);
    const extBlockedJson = (await extBlockedRes.json()) as { result: { isError: boolean } };
    assert.equal(extBlockedJson.result.isError, true);

    // Internal Code Mode SDK RPC workspace_files reads PNG cleanly with native MCP image block + control metadata
    const imgToolRes = await hub.runMcpTool(
      'workspace_files',
      { action: 'read', path: 'out/plot.png' },
      { client: 'cursor', userId: 'cursor', token: cursorUserJson.token },
    );
    const formatted = formatToolCallJsonRpcResult('workspace_files', imgToolRes);
    assert.equal(formatted.isError, false);
    assert.equal(formatted.content[0]?.type, 'image');
    assert.equal((formatted.content[0] as { mimeType?: string }).mimeType, 'image/png');
    assert.equal((formatted.content[0] as { data?: string }).data, png1x1.toString('base64'));
    const metaText = JSON.parse((formatted.content[1] as { text?: string })?.text ?? '{}') as {
      controlState: string;
      control?: { locked: boolean; canRunShell: boolean; canWriteFiles: boolean; canDriveGui: boolean; note?: string };
    };
    assert.equal(metaText.controlState, 'HUMAN_TAKEOVER');
    assert.equal(metaText.control?.locked, false);
    assert.equal(metaText.control?.canRunShell, true);
    assert.equal(metaText.control?.canWriteFiles, true);
    assert.equal(metaText.control?.canDriveGui, false);
    assert.ok(metaText.control?.note);
  } finally {
    await hub.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(baseDataDir, { recursive: true, force: true });
  }
});
