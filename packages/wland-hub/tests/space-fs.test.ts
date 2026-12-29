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

function buildSingleSheetXlsx(sheetXml: string, stylesXml?: string, sharedStringsXml?: string): Buffer {
  const entries: Array<{ name: string; data: string }> = [
    {
      name: 'xl/workbook.xml',
      data: '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>',
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      data: sheetXml,
    },
  ];
  if (stylesXml) {
    entries.push({ name: 'xl/styles.xml', data: stylesXml });
  }
  if (sharedStringsXml) {
    entries.push({ name: 'xl/sharedStrings.xml', data: sharedStringsXml });
  }
  return buildSyntheticZip(entries);
}

test('parseXlsxBuffer short-circuits at 200 rows with <dimension>, without <dimension>, and handles blank trailing rows', () => {
  const buildNumericRows = (start: number, end: number, colCount: number): string => {
    const colLetters = ['A', 'B', 'C', 'D'];
    const parts: string[] = [];
    for (let r = start; r <= end; r += 1) {
      const cells = [];
      for (let c = 0; c < colCount; c += 1) {
        cells.push(`<c r="${colLetters[c]}${r}"><v>${r * 10 + c}</v></c>`);
      }
      parts.push(`<row r="${r}">${cells.join('')}</row>`);
    }
    return parts.join('');
  };

  // 1. Workbook WITH <dimension> exceeding 200 rows
  const withDimBuf = buildSingleSheetXlsx(
    `<worksheet><dimension ref="A1:D250"/><sheetData>${buildNumericRows(1, 250, 4)}</sheetData></worksheet>`,
  );
  const [withDim] = parseXlsxBuffer(withDimBuf);
  assert.equal(withDim.rows.length, 200);
  assert.equal(withDim.totalRows, 250);
  assert.equal(withDim.totalCols, 4);
  assert.equal(withDim.truncatedRows, true);
  assert.equal(withDim.truncatedCols, false);
  assert.deepEqual(withDim.rows[0], ['10', '11', '12', '13']);
  assert.deepEqual(withDim.rows[199], ['2000', '2001', '2002', '2003']);

  // 2. Workbook WITHOUT <dimension> exceeding 200 rows (with empty rows interspersed after row 200)
  const noDimRows =
    buildNumericRows(1, 200, 3) +
    '<row r="201"/>' +
    '<row r="202"><c r="A202" s="1"/></row>' +
    buildNumericRows(203, 237, 3) +
    '<row r="238"><c r="A238"><v></v></c></row>';
  const noDimBuf = buildSingleSheetXlsx(
    `<worksheet><sheetData>${noDimRows}</sheetData></worksheet>`,
  );
  const [noDim] = parseXlsxBuffer(noDimBuf);
  assert.equal(noDim.rows.length, 200);
  assert.equal(noDim.totalRows, 235);
  assert.equal(noDim.totalCols, 3);
  assert.equal(noDim.truncatedRows, true);
  assert.equal(noDim.truncatedCols, false);
  assert.deepEqual(noDim.rows[0], ['10', '11', '12']);
  assert.deepEqual(noDim.rows[199], ['2000', '2001', '2002']);

  // 3. Workbook with stale/undersized <dimension> does not under-report rows or columns
  const staleDimBuf = buildSingleSheetXlsx(
    `<worksheet><dimension ref="A1:B50"/><sheetData>${buildNumericRows(1, 225, 4)}</sheetData></worksheet>`,
  );
  const [staleDim] = parseXlsxBuffer(staleDimBuf);
  assert.equal(staleDim.rows.length, 200);
  assert.equal(staleDim.totalRows, 225);
  assert.equal(staleDim.totalCols, 4);
  assert.equal(staleDim.truncatedRows, true);
  assert.equal(staleDim.truncatedCols, false);

  // 4. Workbook WITH <dimension> but ONLY blank trailing rows after row 200
  const blankTrailingRows =
    buildNumericRows(1, 200, 4) +
    '<row r="201"/>' +
    '<row r="202"></row>' +
    '<row r="203"><c r="A203" s="1"/></row>' +
    '<row r="204"><c r="A204"><v></v></c></row>' +
    '<row r="205"><c r="A205"><f>   </f></c></row>' +
    '<row r="206"><c r="A206" t="inlineStr"><is><t></t></is></c></row>';
  const blankTrailingBuf = buildSingleSheetXlsx(
    `<worksheet><dimension ref="A1:D260"/><sheetData>${blankTrailingRows}</sheetData></worksheet>`,
  );
  const [blankTrailing] = parseXlsxBuffer(blankTrailingBuf);
  assert.equal(blankTrailing.rows.length, 200);
  assert.equal(blankTrailing.totalRows, 200);
  assert.equal(blankTrailing.totalCols, 4);
  assert.equal(blankTrailing.truncatedRows, false);
  assert.equal(blankTrailing.truncatedCols, false);
});

test('parseXlsxBuffer handles sparse columns past column 40 without decoding excess cells', () => {
  // AU is column index 46 (47th column); AZ is column index 51 (52nd column, empty here)
  const sparseBuf = buildSingleSheetXlsx(
    '<worksheet><sheetData>' +
      '<row r="1">' +
      '<c r="A1" t="inlineStr"><is><t>First</t></is></c>' +
      '<c r="AN1"><v>40</v></c>' +
      '<c r="AU1"><v>999999</v></c>' +
      '<c r="AZ1" s="1"/>' +
      '</row>' +
      '<row r="2">' +
      '<c r="A2"><v>1</v></c>' +
      '<c r="B2"><v>2</v></c>' +
      '</row>' +
      '</sheetData></worksheet>',
  );
  const [sparse] = parseXlsxBuffer(sparseBuf);
  assert.equal(sparse.rows.length, 2);
  assert.equal(sparse.rows[0].length, 40);
  assert.equal(sparse.rows[1].length, 40);
  assert.equal(sparse.rows[0][0], 'First');
  assert.equal(sparse.rows[0][39], '40');
  assert.equal(sparse.totalRows, 2);
  assert.equal(sparse.totalCols, 47);
  assert.equal(sparse.truncatedRows, false);
  assert.equal(sparse.truncatedCols, true);

  // Empty styled cell past column 40 must NOT trigger truncatedCols
  const emptyExcessBuf = buildSingleSheetXlsx(
    '<worksheet><sheetData>' +
      '<row r="1"><c r="A1"><v>1</v></c><c r="AU1" s="1"/><c r="AV1"><v></v></c></row>' +
      '</sheetData></worksheet>',
  );
  const [emptyExcess] = parseXlsxBuffer(emptyExcessBuf);
  assert.equal(emptyExcess.totalCols, 1);
  assert.equal(emptyExcess.truncatedCols, false);
  assert.deepEqual(emptyExcess.rows, [['1']]);
});

test('parseXlsxBuffer preserves currency, grouping, percentage, and fixed-decimal formatting with cached Intl.NumberFormat', () => {
  const stylesXml =
    '<styleSheet>' +
    '<numFmts>' +
    '<numFmt numFmtId="164" formatCode="$#,##0"/>' +
    '<numFmt numFmtId="165" formatCode="€#,##0.00"/>' +
    '<numFmt numFmtId="166" formatCode="0.0%"/>' +
    '<numFmt numFmtId="167" formatCode="0.000"/>' +
    '<numFmt numFmtId="168" formatCode="0"/>' +
    '</numFmts>' +
    '<cellXfs>' +
    '<xf numFmtId="0"/>' + // s=0 General
    '<xf numFmtId="164"/>' + // s=1 $#,##0
    '<xf numFmtId="165"/>' + // s=2 €#,##0.00
    '<xf numFmtId="3"/>' + // s=3 built-in #,##0
    '<xf numFmtId="4"/>' + // s=4 built-in #,##0.00
    '<xf numFmtId="9"/>' + // s=5 built-in 0%
    '<xf numFmtId="10"/>' + // s=6 built-in 0.00%
    '<xf numFmtId="166"/>' + // s=7 custom 0.0%
    '<xf numFmtId="2"/>' + // s=8 built-in 0.00
    '<xf numFmtId="167"/>' + // s=9 custom 0.000
    '<xf numFmtId="168"/>' + // s=10 custom integer 0
    '</cellXfs>' +
    '</styleSheet>';

  const sheetXml =
    '<worksheet><sheetData>' +
    '<row r="1">' +
    '<c r="A1" s="1"><v>125000</v></c>' +
    '<c r="B1" s="2"><v>-1234.5</v></c>' +
    '<c r="C1" s="3"><v>9876543</v></c>' +
    '<c r="D1" s="4"><v>1234.5</v></c>' +
    '<c r="E1" s="5"><v>0.25</v></c>' +
    '<c r="F1" s="6"><v>0.1234</v></c>' +
    '<c r="G1" s="7"><v>0.185</v></c>' +
    '<c r="H1" s="8"><v>12.3</v></c>' +
    '<c r="I1" s="9"><v>3.1</v></c>' +
    '<c r="J1" s="10"><v>42.6</v></c>' +
    '</row>' +
    // Second row reusing the exact same cached formatters
    '<row r="2">' +
    '<c r="A2" s="1"><v>-5000</v></c>' +
    '<c r="B2" s="2"><v>42</v></c>' +
    '<c r="C2" s="3"><v>1000</v></c>' +
    '<c r="D2" s="4"><v>-9876.543</v></c>' +
    '<c r="E2" s="5"><v>1</v></c>' +
    '<c r="F2" s="6"><v>0.05</v></c>' +
    '<c r="G2" s="7"><v>0.5</v></c>' +
    '<c r="H2" s="8"><v>1000.5</v></c>' +
    '<c r="I2" s="9"><v>0.125</v></c>' +
    '<c r="J2" s="10"><v>1000.2</v></c>' +
    '</row>' +
    '</sheetData></worksheet>';

  const [sheet] = parseXlsxBuffer(buildSingleSheetXlsx(sheetXml, stylesXml));
  assert.deepEqual(sheet.rows, [
    ['$125,000', '-€1,234.50', '9,876,543', '1,234.50', '25%', '12.34%', '18.5%', '12.30', '3.100', '43'],
    ['-$5,000', '€42.00', '1,000', '-9,876.54', '100%', '5%', '50%', '1000.50', '0.125', '1000'],
  ]);
});

test('HTTP /api/space/fs/{list,mkdir,move} and DELETE /api/space/fs enforce confinement, symlinks, .hi0, and read-only linked folders', async () => {
  const { existsSync, symlinkSync } = await import('node:fs');
  const { isAllowedViewerApiRoute } = await import('../src/server.ts');

  assert.equal(isAllowedViewerApiRoute('GET', '/api/space/fs/list', false), true);
  assert.equal(isAllowedViewerApiRoute('POST', '/api/space/fs/mkdir', false), false);
  assert.equal(isAllowedViewerApiRoute('POST', '/api/space/fs/mkdir', true), true);
  assert.equal(isAllowedViewerApiRoute('POST', '/api/space/fs/move', false), false);
  assert.equal(isAllowedViewerApiRoute('POST', '/api/space/fs/move', true), true);
  assert.equal(isAllowedViewerApiRoute('DELETE', '/api/space/fs', false), false);
  assert.equal(isAllowedViewerApiRoute('DELETE', '/api/space/fs', true), true);

  const tmp = mkdtempSync(join(tmpdir(), 'hi0-space-fs-crud-'));
  const baseDataDir = join(tmp, 'data');
  const spaceDir = join(tmp, 'space');
  const outsideDir = join(tmp, 'outside');
  const roLinkedHostDir = join(tmp, 'ro-linked');
  mkdirSync(spaceDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  mkdirSync(roLinkedHostDir, { recursive: true });
  writeFileSync(join(outsideDir, 'secret.txt'), 'secret', 'utf8');
  writeFileSync(join(roLinkedHostDir, 'readonly.txt'), 'locked', 'utf8');

  const spaceConfig = new SpaceConfigManager(baseDataDir);
  spaceConfig.selectSpace(spaceDir);
  spaceConfig.addLinkedFolder(roLinkedHostDir, { name: 'ro-docs', readOnly: true });

  mkdirSync(join(spaceDir, '.hi0'), { recursive: true });
  writeFileSync(join(spaceDir, '.hi0', 'meta.json'), '{}', 'utf8');
  mkdirSync(join(spaceDir, 'data', 'q4-analysis'), { recursive: true });
  writeFileSync(join(spaceDir, 'data', 'q4-analysis', 'revenue.csv'), 'a,b\n1,2\n', 'utf8');
  symlinkSync(outsideDir, join(spaceDir, 'escape-dir-link'));
  symlinkSync(join(outsideDir, 'secret.txt'), join(spaceDir, 'escape-file-link'));

  const sessionToken = 's'.repeat(40);
  const hub = await createHubServer({
    port: 0,
    baseDataDir,
    spaceConfig,
    workspaceDir: spaceDir,
    sessionToken,
    hostBrowser: null,
  });

  try {
    const authHeaders = { 'X-Hi0-Session-Token': sessionToken };
    const jsonHeaders = { ...authHeaders, 'Content-Type': 'application/json' };

    // 1. List root excludes .hi0 and symlinks
    const rootListRes = await fetch(`${hub.url}/api/space/fs/list`, { headers: authHeaders });
    assert.equal(rootListRes.status, 200);
    const rootListJson = (await rootListRes.json()) as {
      ok: boolean;
      path: string;
      displayPath: string;
      entries: Array<{ name: string; relPath: string; isDirectory: boolean }>;
    };
    assert.equal(rootListJson.ok, true);
    assert.equal(rootListJson.path, '');
    assert.equal(rootListJson.displayPath, '/workspace');
    assert.ok(rootListJson.entries.some((e) => e.name === 'data' && e.isDirectory));
    assert.equal(rootListJson.entries.some((e) => e.name === '.hi0'), false);
    assert.equal(rootListJson.entries.some((e) => e.name.includes('escape')), false);

    // 2. List nested folder
    const nestedRes = await fetch(
      `${hub.url}/api/space/fs/list?path=${encodeURIComponent('data/q4-analysis')}`,
      { headers: authHeaders },
    );
    assert.equal(nestedRes.status, 200);
    const nestedJson = (await nestedRes.json()) as {
      ok: boolean;
      entries: Array<{ name: string; relPath: string; size: number; isDirectory: boolean }>;
    };
    assert.equal(nestedJson.entries.length, 1);
    assert.equal(nestedJson.entries[0]?.name, 'revenue.csv');
    assert.equal(nestedJson.entries[0]?.isDirectory, false);
    assert.ok((nestedJson.entries[0]?.size ?? 0) > 0);

    // 3. List rejects .., .hi0, and direct symlink with 403
    for (const forbidden of ['../outside', 'data/../../outside', '.hi0', '.hi0/meta.json', 'escape-dir-link']) {
      const res = await fetch(
        `${hub.url}/api/space/fs/list?path=${encodeURIComponent(forbidden)}`,
        { headers: authHeaders },
      );
      assert.equal(res.status, 403, `Expected 403 for list path=${forbidden}`);
    }

    // 4. mkdir creates folder and rejects duplicates (409) & forbidden paths (403)
    const mkdirRes = await fetch(`${hub.url}/api/space/fs/mkdir`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ parent: 'data/q4-analysis', name: 'charts' }),
    });
    assert.equal(mkdirRes.status, 200);
    assert.equal(existsSync(join(spaceDir, 'data', 'q4-analysis', 'charts')), true);

    const dupMkdirRes = await fetch(`${hub.url}/api/space/fs/mkdir`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ parent: 'data/q4-analysis', name: 'charts' }),
    });
    assert.equal(dupMkdirRes.status, 409);

    for (const payload of [
      { path: '../pwn' },
      { path: '.hi0/evil' },
      { parent: 'escape-dir-link', name: 'evil' },
      { path: 'projects/ro-docs/new-sub' },
    ]) {
      const badMkdir = await fetch(`${hub.url}/api/space/fs/mkdir`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify(payload),
      });
      assert.equal(badMkdir.status, 403, `Expected 403 for mkdir ${JSON.stringify(payload)}`);
    }

    // 5. move renames file and moves across folders, rejects overwrite (409) & forbidden paths (403)
    const renameRes = await fetch(`${hub.url}/api/space/fs/move`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        from: 'data/q4-analysis/revenue.csv',
        to: 'data/q4-analysis/revenue_summary.csv',
      }),
    });
    assert.equal(renameRes.status, 200);
    assert.equal(existsSync(join(spaceDir, 'data', 'q4-analysis', 'revenue_summary.csv')), true);

    for (const payload of [
      { from: 'escape-file-link', to: 'stolen.txt' },
      { from: '.hi0/meta.json', to: 'meta.json' },
      { from: 'data/q4-analysis/revenue_summary.csv', to: '../escape.csv' },
      { from: 'projects/ro-docs/readonly.txt', to: 'projects/ro-docs/renamed.txt' },
    ]) {
      const badMove = await fetch(`${hub.url}/api/space/fs/move`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify(payload),
      });
      assert.equal(badMove.status, 403, `Expected 403 for move ${JSON.stringify(payload)}`);
    }

    // 6. DELETE /api/space/fs requires recursive=1 for non-empty folder, blocks symlink subtrees & forbidden targets
    const nonEmptyRes = await fetch(
      `${hub.url}/api/space/fs?path=${encodeURIComponent('data/q4-analysis')}`,
      { method: 'DELETE', headers: authHeaders },
    );
    assert.equal(nonEmptyRes.status, 409);
    const nonEmptyJson = (await nonEmptyRes.json()) as { code: string; itemCount: number };
    assert.equal(nonEmptyJson.code, 'DIR_NOT_EMPTY');
    assert.equal(nonEmptyJson.itemCount, 2);

    // Folder containing a symlink must fail recursive delete with 403 without deleting outside target
    mkdirSync(join(spaceDir, 'dir-with-sym'), { recursive: true });
    symlinkSync(join(outsideDir, 'secret.txt'), join(spaceDir, 'dir-with-sym', 'link.txt'));
    const symTreeDel = await fetch(
      `${hub.url}/api/space/fs?path=${encodeURIComponent('dir-with-sym')}&recursive=1`,
      { method: 'DELETE', headers: authHeaders },
    );
    assert.equal(symTreeDel.status, 403);
    assert.equal(existsSync(join(outsideDir, 'secret.txt')), true);

    for (const forbidden of ['../outside', '.hi0', '.hi0/meta.json', 'escape-file-link', 'projects/ro-docs/readonly.txt']) {
      const badDel = await fetch(
        `${hub.url}/api/space/fs?path=${encodeURIComponent(forbidden)}&recursive=1`,
        { method: 'DELETE', headers: authHeaders },
      );
      assert.equal(badDel.status, 403, `Expected 403 for DELETE path=${forbidden}`);
    }

    // Recursive delete succeeds on clean non-empty folder
    const recDelRes = await fetch(
      `${hub.url}/api/space/fs?path=${encodeURIComponent('data/q4-analysis')}&recursive=1`,
      { method: 'DELETE', headers: authHeaders },
    );
    assert.equal(recDelRes.status, 200);
    assert.equal(existsSync(join(spaceDir, 'data', 'q4-analysis')), false);
  } finally {
    await hub.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
