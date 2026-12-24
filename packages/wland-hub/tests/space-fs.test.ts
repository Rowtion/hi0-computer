import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { formatToolCallJsonRpcResult } from '../src/mcp-protocol-core.js';
import { createHubServer } from '../src/server.js';
import { ensureSpaceSubdirs, SpaceConfigManager } from '../src/space-config.js';
import { normalizeSpaceRelPath, readSafeSpaceText } from '../src/space-fs.js';
import { parseXlsxBuffer, readSafeSpaceSpreadsheet } from '../src/spreadsheet-preview.js';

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
    writeFileSync(
      join(root, 'notes', 'readme.md'),
      '# 你好 Hi0\n\n```ts\nconst x = 1;\n```\n',
      'utf8',
    );
    const ok = readSafeSpaceText(root, 'notes/readme.md');
    assert.equal(ok.ok, true);
    if (ok.ok) {
      assert.match(ok.content, /你好 Hi0/);
    }

    // Gzip magic bytes (like a .tar.gz installer)
    writeFileSync(
      join(root, 'downloads', 'app.tar.gz'),
      Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00]),
    );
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
    writeFileSync(
      join(root, 'downloads', 'antigravity.tar.gz'),
      Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x01, 0x02]),
    );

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
      control?: {
        locked: boolean;
        canRunShell: boolean;
        canWriteFiles: boolean;
        canDriveGui: boolean;
        note?: string;
      };
    };
    assert.equal(metaText.controlState, 'HUMAN_TAKEOVER');
    assert.equal(metaText.control?.locked, false);
    assert.equal(metaText.control?.canRunShell, true);
    assert.equal(metaText.control?.canWriteFiles, true);
    assert.equal(metaText.control?.canDriveGui, false);
    assert.ok(metaText.control?.note);

    // Real OOXML .xlsx preview via GET /api/space/spreadsheet
    const xlsxBuf = buildSyntheticZip([
      {
        name: 'xl/workbook.xml',
        data: '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Revenue Model" sheetId="1" r:id="rId1"/><sheet name="Assumptions" sheetId="2" r:id="rId2"/></sheets></workbook>',
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        data: '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>',
      },
      {
        name: 'xl/sharedStrings.xml',
        data: '<sst><si><t>Quarter</t></si><si><t>ARR</t></si><si><t>Growth</t></si><si><r><t>Q1 </t></r><r><t>2026</t></r></si></sst>',
      },
      {
        name: 'xl/styles.xml',
        data: '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="$#,##0"/><numFmt numFmtId="165" formatCode="0.0%"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="165"/><xf numFmtId="14"/></cellXfs></styleSheet>',
      },
      {
        name: 'xl/worksheets/sheet1.xml',
        data: '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c></row><row r="2"><c r="A2" t="s"><v>3</v></c><c r="B2" s="1"><f>SUM(100000,25000)</f><v>125000</v></c><c r="C2" s="2"><v>0.185</v></c></row></sheetData></worksheet>',
      },
      {
        name: 'xl/worksheets/sheet2.xml',
        data: '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Launch Date</t></is></c><c r="B1" s="3"><v>46006</v></c></row></sheetData></worksheet>',
      },
    ]);
    writeFileSync(join(root, 'out', 'saas-model.xlsx'), xlsxBuf);

    const sheetRes = await fetch(`${hub.url}/api/space/spreadsheet?path=out/saas-model.xlsx`, {
      headers: authHeaders,
    });
    assert.equal(sheetRes.status, 200);
    const sheetBody = (await sheetRes.json()) as {
      ok: boolean;
      sheets: Array<{ name: string; rows: string[][]; totalRows: number; totalCols: number }>;
    };
    assert.equal(sheetBody.ok, true);
    assert.equal(sheetBody.sheets.length, 2);
    assert.equal(sheetBody.sheets[0].name, 'Revenue Model');
    assert.deepEqual(sheetBody.sheets[0].rows, [
      ['Quarter', 'ARR', 'Growth'],
      ['Q1 2026', '$125,000', '18.5%'],
    ]);
    assert.equal(sheetBody.sheets[1].name, 'Assumptions');
    assert.deepEqual(sheetBody.sheets[1].rows, [['Launch Date', '2025-12-15']]);
  } finally {
    await hub.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(baseDataDir, { recursive: true, force: true });
  }
});

function buildSyntheticZip(entries: Array<{ name: string; data: string; flags?: number }>): Buffer {
  const localChunks: Buffer[] = [];
  const cdChunks: Buffer[] = [];
  let offset = 0;

  for (const ent of entries) {
    const nameBuf = Buffer.from(ent.name, 'utf8');
    const rawBuf = Buffer.from(ent.data, 'utf8');
    const compressed = deflateRawSync(rawBuf);
    const flags = ent.flags ?? 0;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    localChunks.push(local, compressed);

    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(compressed.length, 20);
    cd.writeUInt32LE(rawBuf.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    nameBuf.copy(cd, 46);
    cdChunks.push(cd);

    offset += local.length + compressed.length;
  }

  const cdBuf = Buffer.concat(cdChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localChunks, cdBuf, eocd]);
}

test('parseXlsxBuffer & readSafeSpaceSpreadsheet reject encrypted or malformed workbooks cleanly', () => {
  const root = makeTempSpace();
  try {
    const encryptedZip = buildSyntheticZip([
      { name: 'xl/workbook.xml', data: '<workbook/>', flags: 1 },
    ]);
    writeFileSync(join(root, 'out', 'secret.xlsx'), encryptedZip);
    const encRes = readSafeSpaceSpreadsheet(root, 'out/secret.xlsx');
    assert.equal(encRes.ok, false);
    if (!encRes.ok) {
      assert.equal(encRes.code, 'ENCRYPTED_FILE');
    }

    writeFileSync(join(root, 'out', 'broken.xlsx'), Buffer.from('not-a-zip'));
    const badRes = readSafeSpaceSpreadsheet(root, 'out/broken.xlsx');
    assert.equal(badRes.ok, false);
    if (!badRes.ok) {
      assert.equal(badRes.code, 'PARSE_ERROR');
    }

    assert.throws(() => parseXlsxBuffer(Buffer.from('invalid')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
