import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { detectWallpaperImageMime } from '../src/routes/system-routes.ts';
import { createHubServer } from '../src/server.ts';
import { SpaceConfigManager } from '../src/space-config.ts';
import { isValidPngBuffer } from '../src/vm-driver.ts';

function makeIsobmff(majorBrand: string, compatibleBrands: string[] = []): Buffer {
  const totalSize = 16 + compatibleBrands.length * 4;
  const buf = Buffer.alloc(totalSize);
  buf.writeUInt32BE(totalSize, 0);
  buf.write('ftyp', 4, 'ascii');
  buf.write(majorBrand, 8, 'ascii');
  for (let i = 0; i < compatibleBrands.length; i += 1) {
    buf.write(compatibleBrands[i]!, 16 + i * 4, 'ascii');
  }
  return buf;
}

test('detectWallpaperImageMime delegates to shared @hi0/protocol/image-mime sniffer', () => {
  assert.equal(
    detectWallpaperImageMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    'image/png',
  );
  assert.equal(detectWallpaperImageMime(Buffer.from([0xff, 0xd8, 0xff])), 'image/jpeg');
  assert.equal(detectWallpaperImageMime(Buffer.from('GIF87a', 'ascii')), 'image/gif');
  assert.equal(detectWallpaperImageMime(Buffer.from('GIF89a', 'ascii')), 'image/gif');
  assert.equal(detectWallpaperImageMime(Buffer.from('RIFF\x24\x00\x00\x00WEBP', 'binary')), 'image/webp');
  assert.equal(detectWallpaperImageMime(makeIsobmff('avif', ['mif1'])), 'image/avif');
  assert.equal(detectWallpaperImageMime(makeIsobmff('heic')), 'image/heic');

  // Truncated and spoofed payloads must be rejected
  assert.equal(detectWallpaperImageMime(Buffer.from([0x89, 0x50, 0x4e, 0x47])), null);
  assert.equal(detectWallpaperImageMime(Buffer.from('<html><script>alert(1)</script></html>')), null);
  assert.equal(detectWallpaperImageMime(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')), null);
});

test('isValidPngBuffer delegates full 8-byte PNG signature validation', () => {
  assert.equal(
    isValidPngBuffer(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])),
    true,
  );
  assert.equal(isValidPngBuffer(new Uint8Array([0x89, 0x50, 0x4e, 0x47])), false);
  assert.equal(isValidPngBuffer(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x00])), false);
});

test('Telegram sendPhoto verifies full PNG/JPEG/GIF/WebP magic bytes before extension fallback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-tg-mime-test-'));
  const dataDir = join(dir, 'data');
  const workspaceDir = join(dir, 'workspace');
  mkdirSync(workspaceDir, { recursive: true });

  const botToken = '1234567890:AAH_test_token_mime_0123456789abcdef';
  const capturedMultipartBodies: string[] = [];

  const mockTelegram = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === `/bot${botToken}/getMe`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: { id: 42, is_bot: true, username: 'hi0_mime_bot' } }));
        return;
      }
      if (url.pathname === `/bot${botToken}/sendPhoto`) {
        capturedMultipartBodies.push(Buffer.concat(chunks).toString('latin1'));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: { message_id: capturedMultipartBodies.length } }));
        return;
      }
      res.writeHead(404).end();
    });
  });

  await new Promise<void>((resolve) => mockTelegram.listen(0, '127.0.0.1', resolve));
  const addr = mockTelegram.address();
  assert.ok(addr && typeof addr === 'object');
  const telegramApiBase = `http://127.0.0.1:${addr.port}`;

  const hub = await createHubServer({
    port: 0,
    baseDataDir: dataDir,
    workspaceDir,
    hostBrowser: null,
    vm: {
      status: async () => ({
        runtime: 'apple-container',
        vmName: 'hi0-computer',
        image: 'hi0-runtime:v1',
        vmRunning: false,
        waylandReady: false,
        workspaceDir,
        apps: [],
      }),
    } as never,
    connectorOptions: {
      masterKey: 'test-tg-mime-key-0123456789abcdef',
      telegramApiBase,
      telegramPollTimeoutSec: 0,
    },
  });

  try {
    await hub.connectors.telegram.connect({
      botToken,
      allowedChatIds: ['9001'],
      startPolling: false,
    });

    // 1. Full 8-byte PNG without extension -> image/png + .png
    writeFileSync(
      join(workspaceDir, 'raw-png'),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]),
    );
    await hub.connectors.telegram.sendPhoto({ chatId: '9001', workspacePath: 'raw-png' });
    assert.match(capturedMultipartBodies.at(-1) ?? '', /filename="raw-png\.png"/);
    assert.match(capturedMultipartBodies.at(-1) ?? '', /Content-Type: image\/png/i);

    // 2. 3-byte JPEG without extension -> image/jpeg + .jpg
    writeFileSync(join(workspaceDir, 'raw-jpg'), Buffer.from([0xff, 0xd8, 0xff]));
    await hub.connectors.telegram.sendPhoto({ chatId: '9001', workspacePath: 'raw-jpg' });
    assert.match(capturedMultipartBodies.at(-1) ?? '', /filename="raw-jpg\.jpg"/);
    assert.match(capturedMultipartBodies.at(-1) ?? '', /Content-Type: image\/jpeg/i);

    // 3. 6-byte GIF89a without extension -> image/gif + .gif
    writeFileSync(join(workspaceDir, 'raw-gif'), Buffer.from('GIF89a', 'ascii'));
    await hub.connectors.telegram.sendPhoto({ chatId: '9001', workspacePath: 'raw-gif' });
    assert.match(capturedMultipartBodies.at(-1) ?? '', /filename="raw-gif\.gif"/);
    assert.match(capturedMultipartBodies.at(-1) ?? '', /Content-Type: image\/gif/i);

    // 4. 12-byte WebP without extension -> image/webp + .webp
    writeFileSync(join(workspaceDir, 'raw-webp'), Buffer.from('RIFF\x24\x00\x00\x00WEBP', 'binary'));
    await hub.connectors.telegram.sendPhoto({ chatId: '9001', workspacePath: 'raw-webp' });
    assert.match(capturedMultipartBodies.at(-1) ?? '', /filename="raw-webp\.webp"/);
    assert.match(capturedMultipartBodies.at(-1) ?? '', /Content-Type: image\/webp/i);

    // 5. Truncated 4-byte PNG prefix (not full 8 bytes) with .webp extension -> falls back to image/webp
    writeFileSync(
      join(workspaceDir, 'not-a-png.webp'),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x00, 0x00]),
    );
    await hub.connectors.telegram.sendPhoto({ chatId: '9001', workspacePath: 'not-a-png.webp' });
    assert.match(capturedMultipartBodies.at(-1) ?? '', /filename="not-a-png\.webp"/);
    assert.match(capturedMultipartBodies.at(-1) ?? '', /Content-Type: image\/webp/i);
  } finally {
    await hub.close();
    await new Promise<void>((resolve) => mockTelegram.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('GET /api/space/file serves canonical artifact MIME types for .js/.mjs/.ts and workspace overlay extensions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-space-mime-test-'));
  const baseDataDir = join(dir, 'app-support');
  const spaceDir = join(dir, 'space');
  const spaceConfig = new SpaceConfigManager(baseDataDir);
  spaceConfig.selectSpace(spaceDir);

  const hub = await createHubServer({
    port: 0,
    baseDataDir,
    spaceConfig,
    workspaceDir: spaceDir,
    hostBrowser: null,
    vm: {
      status: async () => ({
        runtime: 'apple-container',
        vmName: 'hi0-computer',
        image: 'hi0-runtime:v1',
        vmRunning: false,
        waylandReady: false,
        workspaceDir: spaceDir,
        apps: [],
      }),
    } as never,
  });

  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    const cases: ReadonlyArray<readonly [string, string]> = [
      // Unified with lookupArtifactMime
      ['app.js', 'text/javascript; charset=utf-8'],
      ['mod.mjs', 'text/javascript; charset=utf-8'],
      ['types.ts', 'text/javascript; charset=utf-8'],
      ['data.json', 'application/json; charset=utf-8'],
      // Workspace-only 7-entry overlay
      ['table.tsv', 'text/tab-separated-values; charset=utf-8'],
      ['sheet.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
      ['run.log', 'text/plain; charset=utf-8'],
      ['config.yaml', 'text/yaml; charset=utf-8'],
      ['config.yml', 'text/yaml; charset=utf-8'],
      ['archive.zip', 'application/zip'],
      ['clip.mov', 'video/quicktime'],
      // Fallback
      ['unknown.binext', 'application/octet-stream'],
    ];

    for (const [name, expectedMime] of cases) {
      writeFileSync(join(spaceDir, 'out', name), 'sample-content', 'utf8');
      const res = await fetch(`${hub.url}/api/space/file?path=out/${name}`, { headers: authHeaders });
      assert.equal(res.status, 200, `GET /api/space/file for ${name}`);
      assert.equal(res.headers.get('content-type'), expectedMime, `Content-Type for ${name}`);
    }
  } finally {
    await hub.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
