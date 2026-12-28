import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';
import { shutdownJpegWorker } from '../src/image-codec.js';
import { InputArbiter, maskSecretKey } from '../src/index.js';
import { createMcpRuntime } from '../src/mcp-runtime.js';
import {
  decodePngToRgba,
  encodeRgbaToPng,
  isSensitiveFieldMeta,
  maskRgbaRegions,
  REDACTED_VALUE,
  redactAndCropPngAsync,
  redactPngRegions,
  redactPngRegionsAsync,
  redactSecretText,
  redactStructuredValue,
  shutdownPngWorker,
} from '../src/redaction.js';
import { ShadowCompositor } from '../src/shadow-compositor.js';
import { maskUserToken } from '../src/users.js';

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}

function makeSolidRgbaPng(width: number, height: number, r: number, g: number, b: number, a = 255): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const stride = width * 4;
  const raw = Buffer.alloc(height * (1 + stride));
  for (let y = 0; y < height; y += 1) {
    const row = y * (1 + stride);
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      const p = row + 1 + x * 4;
      raw[p] = r;
      raw[p + 1] = g;
      raw[p + 2] = b;
      raw[p + 3] = a;
    }
  }
  return Buffer.concat([
    PNG_SIG,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', deflateSync(raw)),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

function decodeRgbaPngPixel(png: Buffer, width: number, x: number, y: number): [number, number, number, number] {
  const idats: Buffer[] = [];
  let offset = 8;
  while (offset + 12 <= png.length) {
    const len = png.readUInt32BE(offset);
    const type = png.subarray(offset + 4, offset + 8).toString('ascii');
    const data = png.subarray(offset + 8, offset + 8 + len);
    if (type === 'IDAT') idats.push(data);
    offset += 12 + len;
  }
  const inflated = inflateSync(Buffer.concat(idats));
  const stride = width * 4;
  const p = y * (1 + stride) + 1 + x * 4;
  return [inflated[p]!, inflated[p + 1]!, inflated[p + 2]!, inflated[p + 3]!];
}

test('isSensitiveFieldMeta identifies password/token inputs while avoiding button false positives', () => {
  assert.equal(isSensitiveFieldMeta({ tag: 'input', inputType: 'password' }), true);
  assert.equal(isSensitiveFieldMeta({ tag: 'input', inputType: 'text', autocomplete: 'one-time-code' }), true);
  assert.equal(isSensitiveFieldMeta({ role: 'password text', name: 'Master Password' }), true);
  assert.equal(isSensitiveFieldMeta({ tag: 'input', inputType: 'text', attrName: 'api_key' }), true);
  assert.equal(isSensitiveFieldMeta({ tag: 'input', inputType: 'text', name: 'Client Secret' }), true);

  // Non-sensitive buttons/links or normal search inputs must not be flagged
  assert.equal(isSensitiveFieldMeta({ tag: 'a', role: 'link', name: 'Forgot password?' }), false);
  assert.equal(isSensitiveFieldMeta({ tag: 'button', role: 'button', name: 'Show API Key' }), false);
  assert.equal(isSensitiveFieldMeta({ tag: 'input', inputType: 'search', name: 'Search repositories' }), false);
  assert.equal(isSensitiveFieldMeta({ tag: 'input', inputType: 'email', attrName: 'email' }), false);
});

test('redactSecretText scrubs high-confidence tokens and private keys without mangling normal logs', () => {
  const sample = [
    'Normal line: count=42, revenue=$12,500',
    'OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz123456',
    'SVC=sk-svcacct-abcdefghijklmnopqrstuvwxyz123456',
    'ANT=sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456',
    'Token ghp_1234567890abcdefghij1234567890abcd leaked',
    'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig',
    'Authorization: Basic dXNlcjpzdXBlcnNlY3JldHBhc3M=',
    'Authorization: Token tok_9876543210abcdef987654',
    'Raw JWT: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyXzQifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
    'Git URL: https://deploy:s3cr3tP4ss!@git.example.com/org/repo.git',
    'AWS temp: ASIA1234567890ABCDEF and permanent AKIA1234567890ABCDEF',
    'OpenRouter: sk-or-v1-abcdefghijklmnopqrstuvwxyz123456 and Vercel: vck_abcdefghijklmnopqrstuvwxyz123456',
    'CLI args: --api_key=my_api_key_value_12345 --token myCliTokenValue9876 password="MyPassword98765" client_secret: topSecretClientVal',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtest\n-----END RSA PRIVATE KEY-----',
  ].join('\n');

  const out = redactSecretText(sample);
  assert.match(out, /Normal line: count=42, revenue=\$12,500/);
  assert.doesNotMatch(out, /sk-proj-abcdef/);
  assert.doesNotMatch(out, /sk-svcacct-abcdef/);
  assert.doesNotMatch(out, /sk-ant-api03-abcdef/);
  assert.doesNotMatch(out, /sk-or-v1-abcdef/);
  assert.doesNotMatch(out, /vck_abcdef/);
  assert.doesNotMatch(out, /ghp_1234567890/);
  assert.doesNotMatch(out, /eyJhbGciOiJIUzI1Ni/);
  assert.doesNotMatch(out, /dXNlcjpzdXBlcnNlY3JldHBhc3M=/);
  assert.doesNotMatch(out, /tok_9876543210abcdef987654/);
  assert.doesNotMatch(out, /SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c/);
  assert.doesNotMatch(out, /s3cr3tP4ss!/);
  assert.doesNotMatch(out, /ASIA1234567890ABCDEF/);
  assert.doesNotMatch(out, /AKIA1234567890ABCDEF/);
  assert.doesNotMatch(out, /my_api_key_value_12345/);
  assert.doesNotMatch(out, /myCliTokenValue9876/);
  assert.doesNotMatch(out, /MyPassword98765/);
  assert.doesNotMatch(out, /topSecretClientVal/);
  assert.doesNotMatch(out, /MIIEowIBAAKCAQEAtest/);
  assert.match(out, /OPENAI_API_KEY=\[redacted\]/);
  assert.match(out, /Authorization: Bearer \[redacted\]/);
  assert.match(out, /Authorization: Basic \[redacted\]/);
  assert.match(out, /Authorization: Token \[redacted\]/);
  assert.match(out, /https:\/\/deploy:\[redacted\]@git\.example\.com/);
  assert.match(out, /\[redacted-private-key\]/);
  assert.equal(redactSecretText(out), out, 'redactSecretText must be idempotent');
});

test('wland-hub re-exports redactStructuredValue and routes maskSecretKey and maskUserToken through shared helper', () => {
  const scrubbed = redactStructuredValue(
    {
      token: 'vck_abcdefghijklmnopqrstuvwxyz123456',
      nested: { deep: { key: 'sk-or-v1-abcdefghijklmnopqrstuvwxyz123456' } },
    },
    { maxDepth: 2, depthExceededValue: '[truncated]' },
  ) as { token: string; nested: { deep: { key: unknown } } };
  assert.equal(scrubbed.token, REDACTED_VALUE);
  assert.deepEqual(scrubbed.nested.deep, { key: '[truncated]' });

  assert.equal(maskSecretKey(''), '');
  assert.equal(maskSecretKey('   '), '');
  assert.equal(maskSecretKey('short123'), 'sh••••');
  assert.equal(maskSecretKey('sk-proj-1234567890abcd'), 'sk-p••••abcd');

  assert.equal(maskUserToken(''), 'hi0_u_••••');
  assert.equal(maskUserToken('hi0_u_short'), 'hi0_u_••••');
  assert.equal(maskUserToken('hi0_u_0123456789abcdef01234567'), 'hi0_u_0123…4567');
});

test('redactPngRegions masks sensitive rectangles cleanly while preserving surrounding pixels', () => {
  const whitePng = makeSolidRgbaPng(64, 48, 255, 255, 255, 255);
  const { png: masked, redactedCount } = redactPngRegions(
    whitePng,
    [{ x: 12, y: 14, width: 20, height: 12 }],
    { pad: 0 },
  );

  assert.equal(redactedCount, 1);
  assert.ok(masked.subarray(0, 8).equals(PNG_SIG));

  // Outside pixel stays pure white
  assert.deepEqual(decodeRgbaPngPixel(masked, 64, 2, 2), [255, 255, 255, 255]);
  assert.deepEqual(decodeRgbaPngPixel(masked, 64, 50, 40), [255, 255, 255, 255]);

  // Inside border pixel is dark border (#334155)
  assert.deepEqual(decodeRgbaPngPixel(masked, 64, 12, 14), [51, 65, 85, 255]);
  // Inside interior pixel is dark shield fill (#111827)
  assert.deepEqual(decodeRgbaPngPixel(masked, 64, 14, 16), [17, 24, 39, 255]);
});

test('ui_observe redacts AT-SPI password text and CDP password values + secret textSample', async () => {
  const arbiter = new InputArbiter();
  const whitePng = makeSolidRgbaPng(80, 60, 255, 255, 255, 255);
  const runtime = createMcpRuntime({
    arbiter,
    vm: {
      atspiObserve: async () => ({
        ok: true,
        appName: 'keepass',
        windowTitle: 'Unlock Vault',
        windowBounds: { x: 0, y: 0, width: 400, height: 300 },
        nodes: [
          {
            role: 'password text',
            name: 'Master Password',
            text: 'super-secret-pass',
            value: 'super-secret-pass',
            actions: ['activate'],
            path: [0, 1],
            bounds: { x: 10, y: 20, width: 120, height: 28 },
          },
          {
            role: 'push button',
            name: 'Unlock',
            text: 'Unlock',
            actions: ['click'],
            path: [0, 2],
            bounds: { x: 10, y: 60, width: 80, height: 30 },
          },
        ],
      }),
      cdpCommand: async (method: string, params?: Record<string, unknown>) => {
        if (method === 'Runtime.evaluate') {
          const expr = String(params?.expression ?? '');
          if (expr.includes('sensitiveRects')) {
            return {
              ok: true,
              targetId: 't1',
              result: {
                result: {
                  value: {
                    width: 80,
                    height: 60,
                    dpr: 1,
                    sensitiveRects: [{ x: 10, y: 10, width: 30, height: 14 }],
                  },
                },
              },
            };
          }
          return {
            ok: true,
            targetId: 't1',
            result: {
              result: {
                value: {
                  url: 'https://example.com/login',
                  title: 'Sign in',
                  textSample: 'Welcome! Token: ghp_1234567890abcdefghij1234567890abcd',
                  viewport: { width: 80, height: 60 },
                  nodes: [
                    {
                      tag: 'input',
                      role: 'input',
                      name: 'Password',
                      text: 'my-raw-password',
                      value: 'my-raw-password',
                      inputType: 'password',
                      attrName: 'password',
                      inViewport: true,
                      x: 25,
                      y: 17,
                      width: 30,
                      height: 14,
                    },
                  ],
                },
              },
            },
          };
        }
        if (method === 'Page.captureScreenshot') {
          return {
            ok: true,
            targetId: 't1',
            result: { data: whitePng.toString('base64') },
          };
        }
        return { ok: true, targetId: 't1', result: {} };
      },
    } as never,
  });

  // 1. AT-SPI observe redacts password text
  const atspiRes = await runtime.executeTool('ui_observe', { channel: 'atspi', app: 'keepass' });
  assert.equal(atspiRes.ok, true);
  const atspiNodes = (atspiRes.data as { nodes: Array<Record<string, unknown>> }).nodes;
  const pwdNode = atspiNodes.find((n) => n.role === 'password text');
  assert.ok(pwdNode);
  assert.equal(pwdNode.value, REDACTED_VALUE);
  assert.equal(pwdNode.text, REDACTED_VALUE);
  assert.equal(pwdNode.redacted, true);

  // 2. CDP observe defense-in-depth redacts raw password value and token in textSample
  const cdpRes = await runtime.executeTool('ui_observe', { channel: 'cdp' });
  assert.equal(cdpRes.ok, true);
  const cdpData = cdpRes.data as { textSample: string; nodes: Array<Record<string, unknown>> };
  assert.doesNotMatch(cdpData.textSample, /ghp_1234567890/);
  assert.match(cdpData.textSample, /\[redacted\]/);
  assert.equal(cdpData.nodes[0]!.value, REDACTED_VALUE);
  assert.equal(cdpData.nodes[0]!.redacted, true);

  // 3. CDP screenshot visually masks the sensitive rect in the returned PNG
  const shotRes = await runtime.executeTool('ui_screenshot', { scope: 'cdp' });
  assert.equal(shotRes.ok, true);
  const shotData = shotRes.data as { dataBase64: string; redactedRegions?: number };
  assert.equal(shotData.redactedRegions, 1);
  const maskedPng = Buffer.from(shotData.dataBase64, 'base64');
  assert.deepEqual(decodeRgbaPngPixel(maskedPng, 80, 2, 2), [255, 255, 255, 255]);
  assert.deepEqual(decodeRgbaPngPixel(maskedPng, 80, 12, 12), [17, 24, 39, 255]);
  assert.deepEqual(decodeRgbaPngPixel(maskedPng, 80, 20, 17), [100, 116, 139, 255]);

  runtime.close();
});

test('ui_screenshot with CDP viewport region crops locally without passing clip to Page.captureScreenshot', async () => {
  // Build an 80x60 RGBA image: white background with a bright orange 30x20 patch at (20, 15)
  const rawRgba = new Uint8Array(new ArrayBuffer(80 * 60 * 4));
  for (let y = 0; y < 60; y += 1) {
    for (let x = 0; x < 80; x += 1) {
      const idx = (y * 80 + x) * 4;
      const inPatch = x >= 20 && x < 50 && y >= 15 && y < 35;
      rawRgba[idx] = inPatch ? 242 : 255;
      rawRgba[idx + 1] = inPatch ? 177 : 255;
      rawRgba[idx + 2] = inPatch ? 121 : 255;
      rawRgba[idx + 3] = 255;
    }
  }
  const encodedPng = encodeRgbaToPng({ width: 80, height: 60, data: rawRgba });
  const roundTrip = decodePngToRgba(encodedPng);
  assert.ok(roundTrip);
  assert.equal(roundTrip.width, 80);
  assert.equal(roundTrip.height, 60);

  const captureCalls: Array<Record<string, unknown>> = [];
  const arbiter = new InputArbiter();
  const runtime = createMcpRuntime({
    arbiter,
    vm: {
      cdpCommand: async (method: string, params?: Record<string, unknown>) => {
        if (method === 'Runtime.evaluate') {
          return {
            ok: true,
            targetId: 't1',
            result: {
              result: {
                value: {
                  width: 80,
                  height: 60,
                  dpr: 1,
                  sensitiveRects: [],
                },
              },
            },
          };
        }
        if (method === 'Page.captureScreenshot') {
          captureCalls.push({ ...(params ?? {}) });
          return {
            ok: true,
            targetId: 't1',
            result: { data: encodedPng.toString('base64') },
          };
        }
        return { ok: true, targetId: 't1', result: {} };
      },
    } as never,
  });

  try {
    const shotRes = await runtime.executeTool('ui_screenshot', {
      scope: 'cdp',
      format: 'png',
      region: { x: 20, y: 15, width: 30, height: 20 },
    });
    assert.equal(shotRes.ok, true);
    assert.equal(captureCalls.length, 1);
    // Crucial regression guard: never pass `clip` to CDP for viewport-local crops
    // (Chromium resizes the live compositor viewport and flashes Page.startScreencast).
    assert.equal(captureCalls[0]!.clip, undefined);

    const shotData = shotRes.data as { dataBase64: string; mimeType: string };
    assert.equal(shotData.mimeType, 'image/png');
    const cropped = decodePngToRgba(Buffer.from(shotData.dataBase64, 'base64'));
    assert.ok(cropped);
    assert.equal(cropped.width, 30);
    assert.equal(cropped.height, 20);
    // Center pixel inside cropped region must match the orange patch (242, 177, 121, 255)
    const centerIdx = (10 * 30 + 15) * 4;
    assert.deepEqual(
      [cropped.data[centerIdx], cropped.data[centerIdx + 1], cropped.data[centerIdx + 2], cropped.data[centerIdx + 3]],
      [242, 177, 121, 255],
    );
  } finally {
    runtime.close();
    shutdownPngWorker();
  }
});

test('redactPngRegionsAsync produces byte-for-byte identical PNG output to redactPngRegions and handles edge cases', async () => {
  try {
    const whitePng = makeSolidRgbaPng(128, 96, 255, 255, 255, 255);
    const regions = [
      { x: 12, y: 14, width: 32, height: 18 },
      { x: 70, y: 50, width: 40, height: 20 },
    ];
    const syncRes = redactPngRegions(whitePng, regions, { pad: 2 });
    const asyncRes = await redactPngRegionsAsync(whitePng, regions, { pad: 2 });
    assert.equal(asyncRes.redactedCount, syncRes.redactedCount);
    assert.equal(Buffer.compare(asyncRes.png, syncRes.png), 0);

    // Empty regions early return without modifying buffer
    const emptyRes = await redactPngRegionsAsync(whitePng, []);
    assert.equal(emptyRes.redactedCount, 0);
    assert.equal(emptyRes.png, whitePng);

    // Invalid PNG header early return without modifying buffer
    const invalid = Buffer.from('not-a-png-header');
    const invalidRes = await redactPngRegionsAsync(invalid, regions);
    assert.equal(invalidRes.redactedCount, 0);
    assert.equal(invalidRes.png, invalid);
  } finally {
    shutdownPngWorker();
  }
});

test('redactAndCropPngAsync fuses redaction and cropping and preserves PNG when redactedCount > 0', async () => {
  try {
    const whitePng = makeSolidRgbaPng(100, 80, 255, 255, 255, 255);
    // Request JPEG output, but a sensitive rect overlaps the image -> must preserve PNG
    const redactedRes = await redactAndCropPngAsync(whitePng, {
      regions: [{ x: 25, y: 20, width: 24, height: 14 }],
      pad: 0,
      cropRegion: { x: 20, y: 15, width: 40, height: 30 },
      viewport: { width: 100, height: 80 },
      outputFormat: 'jpeg',
      quality: 82,
    });
    assert.equal(redactedRes.format, 'png');
    assert.equal(redactedRes.redactedCount, 1);
    assert.ok(redactedRes.data.subarray(0, 8).equals(PNG_SIG));
    const decoded = decodePngToRgba(redactedRes.data);
    assert.ok(decoded);
    assert.equal(decoded.width, 40);
    assert.equal(decoded.height, 30);
    // Pixel (0, 0) in crop corresponds to (20, 15) in full image -> outside sensitive rect -> white
    assert.deepEqual([decoded.data[0], decoded.data[1], decoded.data[2], decoded.data[3]], [255, 255, 255, 255]);
    // Pixel (5, 5) in crop corresponds to (25, 20) in full image -> sensitive rect border (#334155)
    const borderIdx = (5 * 40 + 5) * 4;
    assert.deepEqual(
      [decoded.data[borderIdx], decoded.data[borderIdx + 1], decoded.data[borderIdx + 2], decoded.data[borderIdx + 3]],
      [51, 65, 85, 255],
    );
    // Pixel (7, 7) in crop corresponds to (27, 22) in full image -> shield fill (#111827)
    const fillIdx = (7 * 40 + 7) * 4;
    assert.deepEqual(
      [decoded.data[fillIdx], decoded.data[fillIdx + 1], decoded.data[fillIdx + 2], decoded.data[fillIdx + 3]],
      [17, 24, 39, 255],
    );

    // When no sensitive regions overlap and JPEG is requested -> returns valid JPEG
    const jpegRes = await redactAndCropPngAsync(whitePng, {
      regions: [],
      cropRegion: { x: 20, y: 15, width: 40, height: 30 },
      viewport: { width: 100, height: 80 },
      outputFormat: 'jpeg',
      quality: 80,
    });
    assert.equal(jpegRes.format, 'jpeg');
    assert.equal(jpegRes.redactedCount, 0);
    assert.equal(jpegRes.data[0], 0xff);
    assert.equal(jpegRes.data[1], 0xd8);
    assert.equal(jpegRes.data[jpegRes.data.length - 2], 0xff);
    assert.equal(jpegRes.data[jpegRes.data.length - 1], 0xd9);
  } finally {
    shutdownPngWorker();
  }
});

test('ui_screenshot with CDP sensitive fields and viewport region fuses redaction and crop without passing clip', async () => {
  const whitePng = makeSolidRgbaPng(100, 80, 255, 255, 255, 255);
  const captureCalls: Array<Record<string, unknown>> = [];
  const arbiter = new InputArbiter();
  const runtime = createMcpRuntime({
    arbiter,
    vm: {
      cdpCommand: async (method: string, params?: Record<string, unknown>) => {
        if (method === 'Runtime.evaluate') {
          return {
            ok: true,
            targetId: 't1',
            result: {
              result: {
                value: {
                  width: 100,
                  height: 80,
                  dpr: 1,
                  sensitiveRects: [{ x: 30, y: 25, width: 24, height: 14 }],
                },
              },
            },
          };
        }
        if (method === 'Page.captureScreenshot') {
          captureCalls.push({ ...(params ?? {}) });
          return {
            ok: true,
            targetId: 't1',
            result: { data: whitePng.toString('base64') },
          };
        }
        return { ok: true, targetId: 't1', result: {} };
      },
    } as never,
  });

  try {
    const shotRes = await runtime.executeTool('ui_screenshot', {
      scope: 'cdp',
      format: 'jpeg',
      region: { x: 20, y: 15, width: 50, height: 40 },
    });
    assert.equal(shotRes.ok, true);
    assert.equal(captureCalls.length, 1);
    assert.equal(captureCalls[0]!.clip, undefined);
    assert.equal(captureCalls[0]!.format, 'png');

    const shotData = shotRes.data as {
      dataBase64: string;
      mimeType: string;
      redactedRegions?: number;
      croppedRegion?: { x: number; y: number; width: number; height: number };
    };
    // Sensitive regions present -> must preserve PNG even though caller requested jpeg
    assert.equal(shotData.mimeType, 'image/png');
    assert.equal(shotData.redactedRegions, 1);
    assert.deepEqual(shotData.croppedRegion, { x: 20, y: 15, width: 50, height: 40 });

    const cropped = decodePngToRgba(Buffer.from(shotData.dataBase64, 'base64'));
    assert.ok(cropped);
    assert.equal(cropped.width, 50);
    assert.equal(cropped.height, 40);
    // (20, 15) -> crop (0, 0) is outside sensitive rect (30..54, 25..39) with pad=2 -> white
    assert.deepEqual([cropped.data[0], cropped.data[1], cropped.data[2], cropped.data[3]], [255, 255, 255, 255]);
    // (32, 27) -> crop (12, 12) is inside sensitive rect -> shield fill (#111827)
    const insideIdx = (12 * 50 + 12) * 4;
    assert.deepEqual(
      [cropped.data[insideIdx], cropped.data[insideIdx + 1], cropped.data[insideIdx + 2], cropped.data[insideIdx + 3]],
      [17, 24, 39, 255],
    );
  } finally {
    runtime.close();
    shutdownPngWorker();
  }
});

test('ui_screenshot default JPEG probes sensitive fields first and issues a single PNG capture on sensitive pages', async () => {
  const whitePng = makeSolidRgbaPng(80, 60, 255, 255, 255, 255);
  const callOrder: string[] = [];
  const captureCalls: Array<Record<string, unknown>> = [];
  const arbiter = new InputArbiter();
  const runtime = createMcpRuntime({
    arbiter,
    vm: {
      cdpCommand: async (method: string, params?: Record<string, unknown>) => {
        if (method === 'Runtime.evaluate') {
          callOrder.push('Runtime.evaluate');
          return {
            ok: true,
            targetId: 't1',
            result: {
              result: {
                value: {
                  width: 80,
                  height: 60,
                  dpr: 1,
                  sensitiveRects: [{ x: 10, y: 10, width: 30, height: 14 }],
                },
              },
            },
          };
        }
        if (method === 'Page.captureScreenshot') {
          callOrder.push('Page.captureScreenshot');
          captureCalls.push({ ...(params ?? {}) });
          return {
            ok: true,
            targetId: 't1',
            result: { data: whitePng.toString('base64') },
          };
        }
        return { ok: true, targetId: 't1', result: {} };
      },
    } as never,
  });

  try {
    const shotRes = await runtime.executeTool('ui_screenshot', { scope: 'cdp' });
    assert.equal(shotRes.ok, true);
    assert.deepEqual(callOrder, ['Runtime.evaluate', 'Page.captureScreenshot']);
    assert.equal(captureCalls.length, 1);
    assert.equal(captureCalls[0]!.format, 'png');
    assert.equal(captureCalls[0]!.quality, undefined);

    const shotData = shotRes.data as {
      mimeType: string;
      dataBase64: string;
      redactedRegions?: number;
    };
    assert.equal(shotData.mimeType, 'image/png');
    assert.equal(shotData.redactedRegions, 1);
    const maskedPng = Buffer.from(shotData.dataBase64, 'base64');
    assert.ok(maskedPng.subarray(0, 8).equals(PNG_SIG));
    // Inside sensitive rect -> shield fill (#111827)
    assert.deepEqual(decodeRgbaPngPixel(maskedPng, 80, 12, 12), [17, 24, 39, 255]);
  } finally {
    runtime.close();
    shutdownPngWorker();
  }
});

test('ui_screenshot default JPEG probes sensitive fields first and issues a single JPEG capture on non-sensitive pages', async () => {
  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
  const callOrder: string[] = [];
  const captureCalls: Array<Record<string, unknown>> = [];
  const arbiter = new InputArbiter();
  const runtime = createMcpRuntime({
    arbiter,
    vm: {
      cdpCommand: async (method: string, params?: Record<string, unknown>) => {
        if (method === 'Runtime.evaluate') {
          callOrder.push('Runtime.evaluate');
          return {
            ok: true,
            targetId: 't1',
            result: {
              result: {
                value: {
                  width: 1280,
                  height: 800,
                  dpr: 1,
                  sensitiveRects: [],
                },
              },
            },
          };
        }
        if (method === 'Page.captureScreenshot') {
          callOrder.push('Page.captureScreenshot');
          captureCalls.push({ ...(params ?? {}) });
          return {
            ok: true,
            targetId: 't1',
            result: { data: fakeJpeg.toString('base64') },
          };
        }
        return { ok: true, targetId: 't1', result: {} };
      },
    } as never,
  });

  try {
    const shotRes = await runtime.executeTool('ui_screenshot', { scope: 'cdp', quality: 75 });
    assert.equal(shotRes.ok, true);
    assert.deepEqual(callOrder, ['Runtime.evaluate', 'Page.captureScreenshot']);
    assert.equal(captureCalls.length, 1);
    assert.equal(captureCalls[0]!.format, 'jpeg');
    assert.equal(captureCalls[0]!.quality, 75);

    const shotData = shotRes.data as {
      mimeType: string;
      dataBase64: string;
      bytes: number;
      redactedRegions?: number;
    };
    assert.equal(shotData.mimeType, 'image/jpeg');
    assert.equal(shotData.redactedRegions, undefined);
    assert.equal(shotData.bytes, fakeJpeg.length);
    const jpegBuf = Buffer.from(shotData.dataBase64, 'base64');
    assert.equal(jpegBuf[0], 0xff);
    assert.equal(jpegBuf[1], 0xd8);
    assert.equal(jpegBuf[jpegBuf.length - 2], 0xff);
    assert.equal(jpegBuf[jpegBuf.length - 1], 0xd9);
  } finally {
    runtime.close();
  }
});

test('ui_screenshot passes through unchanged CDP JPEG and PNG base64 without decode/re-encode round-trip and supports saveAs', async () => {
  // Include lengths with all base64 padding cases (mod 3 === 0, 1, 2)
  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x01, 0xff, 0xd9]); // 13 bytes ('==')
  const fakeJpegBase64 = fakeJpeg.toString('base64');
  const whitePng = makeSolidRgbaPng(16, 12, 255, 255, 255, 255);
  const whitePngBase64 = whitePng.toString('base64');
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-cdp-passthrough-'));

  let activePayloadBase64 = fakeJpegBase64;
  const runtime = createMcpRuntime({
    arbiter: new InputArbiter(),
    workspaceDir: wsDir,
    vm: {
      cdpCommand: async (method: string) => {
        if (method === 'Runtime.evaluate') {
          return {
            ok: true,
            targetId: 't1',
            result: {
              result: {
                value: {
                  width: 1280,
                  height: 800,
                  dpr: 1,
                  sensitiveRects: [],
                },
              },
            },
          };
        }
        if (method === 'Page.captureScreenshot') {
          return {
            ok: true,
            targetId: 't1',
            result: { data: activePayloadBase64 },
          };
        }
        return { ok: true, targetId: 't1', result: {} };
      },
    } as never,
  });

  const origBufferFrom = Buffer.from;
  const origBufferToString = Buffer.prototype.toString;
  let base64DecodeCalls = 0;
  let base64EncodeCalls = 0;

  try {
    Buffer.from = ((...args: unknown[]) => {
      if (args[1] === 'base64') base64DecodeCalls += 1;
      return (origBufferFrom as (...a: unknown[]) => Buffer)(...args);
    }) as typeof Buffer.from;
    Buffer.prototype.toString = function patchedToString(this: Buffer, ...args: unknown[]): string {
      if (args[0] === 'base64') base64EncodeCalls += 1;
      return (origBufferToString as (this: Buffer, ...a: unknown[]) => string).apply(this, args);
    };

    // 1. Unredacted JPEG passthrough (no saveAs): zero base64 decode or encode calls
    activePayloadBase64 = fakeJpegBase64;
    base64DecodeCalls = 0;
    base64EncodeCalls = 0;
    const jpegRes = await runtime.executeTool('ui_screenshot', { scope: 'cdp' });
    assert.equal(jpegRes.ok, true);
    const jpegData = jpegRes.data as { mimeType: string; dataBase64: string; bytes: number; redactedRegions?: number };
    assert.equal(jpegData.mimeType, 'image/jpeg');
    assert.equal(jpegData.dataBase64, fakeJpegBase64);
    assert.equal(jpegData.bytes, fakeJpeg.length);
    assert.equal(jpegData.redactedRegions, undefined);
    assert.equal(base64DecodeCalls, 0);
    assert.equal(base64EncodeCalls, 0);

    // 2. Unredacted explicit PNG passthrough (no saveAs): zero base64 decode or encode calls
    activePayloadBase64 = whitePngBase64;
    base64DecodeCalls = 0;
    base64EncodeCalls = 0;
    const pngRes = await runtime.executeTool('ui_screenshot', { scope: 'cdp', format: 'png' });
    assert.equal(pngRes.ok, true);
    const pngData = pngRes.data as { mimeType: string; dataBase64: string; bytes: number; redactedRegions?: number };
    assert.equal(pngData.mimeType, 'image/png');
    assert.equal(pngData.dataBase64, whitePngBase64);
    assert.equal(pngData.bytes, whitePng.length);
    assert.equal(pngData.redactedRegions, undefined);
    assert.equal(base64DecodeCalls, 0);
    assert.equal(base64EncodeCalls, 0);

    // 3. Unredacted PNG with saveAs: decodes once to write file, never re-encodes base64
    activePayloadBase64 = whitePngBase64;
    base64DecodeCalls = 0;
    base64EncodeCalls = 0;
    const savePngRes = await runtime.executeTool('ui_screenshot', {
      scope: 'cdp',
      format: 'png',
      saveAs: 'passthrough.png',
    });
    assert.equal(savePngRes.ok, true);
    const savePngData = savePngRes.data as {
      mimeType: string;
      dataBase64: string;
      bytes: number;
      savedPath?: string;
    };
    assert.equal(savePngData.mimeType, 'image/png');
    assert.equal(savePngData.dataBase64, whitePngBase64);
    assert.equal(savePngData.bytes, whitePng.length);
    assert.equal(savePngData.savedPath, '/workspace/out/passthrough.png');
    assert.equal(base64DecodeCalls, 1);
    assert.equal(base64EncodeCalls, 0);
    assert.deepEqual(readFileSync(join(wsDir, 'out', 'passthrough.png')), whitePng);

    // 4. Unredacted JPEG with saveAs: decodes once to write file, never re-encodes base64
    activePayloadBase64 = fakeJpegBase64;
    base64DecodeCalls = 0;
    base64EncodeCalls = 0;
    const saveJpegRes = await runtime.executeTool('ui_screenshot', {
      scope: 'cdp',
      saveAs: 'passthrough.jpg',
    });
    assert.equal(saveJpegRes.ok, true);
    const saveJpegData = saveJpegRes.data as {
      mimeType: string;
      dataBase64: string;
      bytes: number;
      savedPath?: string;
    };
    assert.equal(saveJpegData.mimeType, 'image/jpeg');
    assert.equal(saveJpegData.dataBase64, fakeJpegBase64);
    assert.equal(saveJpegData.bytes, fakeJpeg.length);
    assert.equal(saveJpegData.savedPath, '/workspace/out/passthrough.jpg');
    assert.equal(base64DecodeCalls, 1);
    assert.equal(base64EncodeCalls, 0);
    assert.deepEqual(readFileSync(join(wsDir, 'out', 'passthrough.jpg')), fakeJpeg);
  } finally {
    Buffer.from = origBufferFrom;
    Buffer.prototype.toString = origBufferToString;
    runtime.close();
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('ui_screenshot explicit PNG retains parallel probe and single PNG capture', async () => {
  const whitePng = makeSolidRgbaPng(80, 60, 255, 255, 255, 255);
  let probeStartedWhileCapturePending = false;
  let releaseCapture: () => void = () => {};
  const captureGate = new Promise<void>((resolve) => {
    releaseCapture = resolve;
  });
  let captureInFlight = false;
  const captureCalls: Array<Record<string, unknown>> = [];
  const arbiter = new InputArbiter();
  const runtime = createMcpRuntime({
    arbiter,
    vm: {
      cdpCommand: async (method: string, params?: Record<string, unknown>) => {
        if (method === 'Page.captureScreenshot') {
          captureCalls.push({ ...(params ?? {}) });
          captureInFlight = true;
          await captureGate;
          captureInFlight = false;
          return {
            ok: true,
            targetId: 't1',
            result: { data: whitePng.toString('base64') },
          };
        }
        if (method === 'Runtime.evaluate') {
          if (captureInFlight) {
            probeStartedWhileCapturePending = true;
          }
          releaseCapture?.();
          return {
            ok: true,
            targetId: 't1',
            result: {
              result: {
                value: {
                  width: 80,
                  height: 60,
                  dpr: 1,
                  sensitiveRects: [{ x: 10, y: 10, width: 30, height: 14 }],
                },
              },
            },
          };
        }
        return { ok: true, targetId: 't1', result: {} };
      },
    } as never,
  });

  try {
    const shotRes = await runtime.executeTool('ui_screenshot', { scope: 'cdp', format: 'png' });
    assert.equal(shotRes.ok, true);
    assert.equal(probeStartedWhileCapturePending, true);
    assert.equal(captureCalls.length, 1);
    assert.equal(captureCalls[0]!.format, 'png');
    const shotData = shotRes.data as { mimeType: string; redactedRegions?: number };
    assert.equal(shotData.mimeType, 'image/png');
    assert.equal(shotData.redactedRegions, 1);
  } finally {
    releaseCapture?.();
    runtime.close();
    shutdownPngWorker();
  }
});

test('ui_screenshot default JPEG fails closed when sensitive-field probe fails or PNG capture fails on a sensitive page', async () => {
  // Case 1: Runtime.evaluate returns CDP error -> must fail closed and never call Page.captureScreenshot
  {
    let captureCount = 0;
    const runtime = createMcpRuntime({
      arbiter: new InputArbiter(),
      vm: {
        cdpCommand: async (method: string) => {
          if (method === 'Runtime.evaluate') {
            return { ok: false, targetId: 't1', error: 'Execution context destroyed' };
          }
          if (method === 'Page.captureScreenshot') {
            captureCount += 1;
            return { ok: true, targetId: 't1', result: { data: Buffer.from('unverified').toString('base64') } };
          }
          return { ok: true, targetId: 't1', result: {} };
        },
      } as never,
    });
    try {
      const res = await runtime.executeTool('ui_screenshot', { scope: 'cdp' });
      assert.equal(res.ok, false);
      assert.equal(res.error?.code, 'SEMANTIC_UNAVAILABLE');
      assert.equal(captureCount, 0);
    } finally {
      runtime.close();
    }
  }

  // Case 2: Runtime.evaluate throws page exception -> must fail closed and never call Page.captureScreenshot
  {
    let captureCount = 0;
    const runtime = createMcpRuntime({
      arbiter: new InputArbiter(),
      vm: {
        cdpCommand: async (method: string) => {
          if (method === 'Runtime.evaluate') {
            return {
              ok: true,
              targetId: 't1',
              result: { exceptionDetails: { text: 'ReferenceError: boom' } },
            };
          }
          if (method === 'Page.captureScreenshot') {
            captureCount += 1;
            return { ok: true, targetId: 't1', result: { data: Buffer.from('unverified').toString('base64') } };
          }
          return { ok: true, targetId: 't1', result: {} };
        },
      } as never,
    });
    try {
      const res = await runtime.executeTool('ui_screenshot', { scope: 'cdp' });
      assert.equal(res.ok, false);
      assert.equal(res.error?.code, 'SEMANTIC_UNAVAILABLE');
      assert.equal(captureCount, 0);
    } finally {
      runtime.close();
    }
  }

  // Case 3: Sensitive fields detected, PNG Page.captureScreenshot fails -> must fail closed (no JPEG fallback)
  {
    const captureCalls: Array<Record<string, unknown>> = [];
    const runtime = createMcpRuntime({
      arbiter: new InputArbiter(),
      vm: {
        cdpCommand: async (method: string, params?: Record<string, unknown>) => {
          if (method === 'Runtime.evaluate') {
            return {
              ok: true,
              targetId: 't1',
              result: {
                result: {
                  value: {
                    width: 1280,
                    height: 800,
                    dpr: 1,
                    sensitiveRects: [{ x: 100, y: 100, width: 200, height: 32 }],
                  },
                },
              },
            };
          }
          if (method === 'Page.captureScreenshot') {
            captureCalls.push({ ...(params ?? {}) });
            return { ok: false, targetId: 't1', error: 'PNG capture timed out' };
          }
          return { ok: true, targetId: 't1', result: {} };
        },
      } as never,
    });
    try {
      const res = await runtime.executeTool('ui_screenshot', { scope: 'cdp' });
      assert.equal(res.ok, false);
      assert.equal(res.error?.code, 'SEMANTIC_UNAVAILABLE');
      assert.equal(captureCalls.length, 1);
      assert.equal(captureCalls[0]!.format, 'png');
    } finally {
      runtime.close();
    }
  }
});

function paethPredictorRef(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function makeIhdr(
  width: number,
  height: number,
  options: { bitDepth?: number; colorType?: number; compression?: number; filterMethod?: number; interlace?: number } = {},
): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = options.bitDepth ?? 8;
  ihdr[9] = options.colorType ?? 6;
  ihdr[10] = options.compression ?? 0;
  ihdr[11] = options.filterMethod ?? 0;
  ihdr[12] = options.interlace ?? 0;
  return ihdr;
}

function encodeFilteredPng(options: {
  width: number;
  height: number;
  colorType: 0 | 2 | 4 | 6;
  pixels: Uint8Array;
  filterTypes: readonly number[];
  splitIdat?: boolean;
}): Buffer {
  const { width, height, colorType, pixels, filterTypes, splitIdat } = options;
  const bpp = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 4 ? 2 : 4;
  const stride = width * bpp;
  const raw = Buffer.alloc(height * (1 + stride));

  for (let y = 0; y < height; y += 1) {
    const filterType = filterTypes[y % filterTypes.length]!;
    const dstRow = y * (1 + stride);
    const srcRow = y * stride;
    raw[dstRow] = filterType;
    for (let i = 0; i < stride; i += 1) {
      const cur = pixels[srcRow + i]!;
      const left = i >= bpp ? pixels[srcRow + i - bpp]! : 0;
      const up = y > 0 ? pixels[srcRow - stride + i]! : 0;
      const upLeft = y > 0 && i >= bpp ? pixels[srcRow - stride + i - bpp]! : 0;
      let filtered = cur;
      switch (filterType) {
        case 0:
          filtered = cur;
          break;
        case 1:
          filtered = (cur - left) & 0xff;
          break;
        case 2:
          filtered = (cur - up) & 0xff;
          break;
        case 3:
          filtered = (cur - ((left + up) >>> 1)) & 0xff;
          break;
        case 4:
          filtered = (cur - paethPredictorRef(left, up, upLeft)) & 0xff;
          break;
        default:
          filtered = cur;
          break;
      }
      raw[dstRow + 1 + i] = filtered;
    }
  }

  const compressed = deflateSync(raw);
  const idatChunks =
    splitIdat && compressed.length > 4
      ? [
          makeChunk('IDAT', compressed.subarray(0, Math.floor(compressed.length / 2))),
          makeChunk('IDAT', compressed.subarray(Math.floor(compressed.length / 2))),
        ]
      : [makeChunk('IDAT', compressed)];

  return Buffer.concat([
    PNG_SIG,
    makeChunk('IHDR', makeIhdr(width, height, { colorType })),
    ...idatChunks,
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

test('decodePngToRgba and redactPngRegions support all five PNG scanline filter types (0 through 4)', () => {
  const width = 20;
  const height = 15;
  const pixels = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      pixels[idx] = (x * 13 + y * 29 + 17) & 0xff;
      pixels[idx + 1] = (x * 37 + y * 7 + 83) & 0xff;
      pixels[idx + 2] = (x * 5 + y * 53 + 211) & 0xff;
      pixels[idx + 3] = 255;
    }
  }

  // Test each individual filter type (0..4) as well as mixed per-row filters across split IDAT chunks
  const filterSchedules: Array<readonly number[]> = [[0], [1], [2], [3], [4], [0, 1, 2, 3, 4]];
  for (const filterTypes of filterSchedules) {
    const png = encodeFilteredPng({
      width,
      height,
      colorType: 6,
      pixels,
      filterTypes,
      splitIdat: filterTypes.length > 1,
    });

    const decoded = decodePngToRgba(png);
    assert.ok(decoded, `decodePngToRgba should succeed for filters ${filterTypes.join(',')}`);
    assert.equal(decoded.width, width);
    assert.equal(decoded.height, height);
    assert.deepEqual(decoded.data, pixels);

    const { png: masked, redactedCount } = redactPngRegions(
      png,
      [{ x: 4, y: 3, width: 10, height: 8 }],
      { pad: 0 },
    );
    assert.equal(redactedCount, 1);

    const decodedMasked = decodePngToRgba(masked);
    assert.ok(decodedMasked);
    // Unmasked pixel (1, 1) must match original unfiltered pixel exactly
    const outsideIdx = (1 * width + 1) * 4;
    assert.deepEqual(
      [
        decodedMasked.data[outsideIdx],
        decodedMasked.data[outsideIdx + 1],
        decodedMasked.data[outsideIdx + 2],
        decodedMasked.data[outsideIdx + 3],
      ],
      [pixels[outsideIdx], pixels[outsideIdx + 1], pixels[outsideIdx + 2], pixels[outsideIdx + 3]],
    );
    // Masked border pixel (4, 3) -> #334155
    const borderIdx = (3 * width + 4) * 4;
    assert.deepEqual(
      [
        decodedMasked.data[borderIdx],
        decodedMasked.data[borderIdx + 1],
        decodedMasked.data[borderIdx + 2],
        decodedMasked.data[borderIdx + 3],
      ],
      [51, 65, 85, 255],
    );
    // Masked interior pixel (6, 5) -> #111827
    const fillIdx = (5 * width + 6) * 4;
    assert.deepEqual(
      [
        decodedMasked.data[fillIdx],
        decodedMasked.data[fillIdx + 1],
        decodedMasked.data[fillIdx + 2],
        decodedMasked.data[fillIdx + 3],
      ],
      [17, 24, 39, 255],
    );
  }
});

test('decodePngToRgba and redactPngRegions support grayscale, grayscale+alpha, and RGB color types', () => {
  const width = 16;
  const height = 12;

  // Grayscale (colorType = 0, bpp = 1) with Paeth filter
  {
    const grayPixels = new Uint8Array(width * height);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        grayPixels[y * width + x] = (x * 11 + y * 19 + 40) & 0xff;
      }
    }
    const png = encodeFilteredPng({ width, height, colorType: 0, pixels: grayPixels, filterTypes: [4] });
    const decoded = decodePngToRgba(png);
    assert.ok(decoded);
    const sampleVal = grayPixels[2 * width + 3]!;
    const sampleIdx = (2 * width + 3) * 4;
    assert.deepEqual(
      [decoded.data[sampleIdx], decoded.data[sampleIdx + 1], decoded.data[sampleIdx + 2], decoded.data[sampleIdx + 3]],
      [sampleVal, sampleVal, sampleVal, 255],
    );

    const { png: masked, redactedCount } = redactPngRegions(
      png,
      [{ x: 4, y: 3, width: 8, height: 6 }],
      { pad: 0 },
    );
    assert.equal(redactedCount, 1);
    // Preserves colorType = 0 in IHDR
    assert.equal(masked[8 + 8 + 9], 0);
    const decodedMasked = decodePngToRgba(masked);
    assert.ok(decodedMasked);
    const borderIdx = (3 * width + 4) * 4;
    assert.deepEqual(
      [
        decodedMasked.data[borderIdx],
        decodedMasked.data[borderIdx + 1],
        decodedMasked.data[borderIdx + 2],
        decodedMasked.data[borderIdx + 3],
      ],
      [51, 51, 51, 255],
    );
    const fillIdx = (5 * width + 6) * 4;
    assert.deepEqual(
      [
        decodedMasked.data[fillIdx],
        decodedMasked.data[fillIdx + 1],
        decodedMasked.data[fillIdx + 2],
        decodedMasked.data[fillIdx + 3],
      ],
      [17, 17, 17, 255],
    );
  }

  // RGB (colorType = 2, bpp = 3) with Sub/Up/Average filters
  {
    const rgbPixels = new Uint8Array(width * height * 3);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const idx = (y * width + x) * 3;
        rgbPixels[idx] = (x * 15 + 10) & 0xff;
        rgbPixels[idx + 1] = (y * 20 + 30) & 0xff;
        rgbPixels[idx + 2] = (x * 7 + y * 13 + 90) & 0xff;
      }
    }
    const png = encodeFilteredPng({ width, height, colorType: 2, pixels: rgbPixels, filterTypes: [1, 2, 3] });
    const decoded = decodePngToRgba(png);
    assert.ok(decoded);
    const sampleSrc = (2 * width + 3) * 3;
    const sampleDst = (2 * width + 3) * 4;
    assert.deepEqual(
      [decoded.data[sampleDst], decoded.data[sampleDst + 1], decoded.data[sampleDst + 2], decoded.data[sampleDst + 3]],
      [rgbPixels[sampleSrc], rgbPixels[sampleSrc + 1], rgbPixels[sampleSrc + 2], 255],
    );

    const { png: masked, redactedCount } = redactPngRegions(
      png,
      [{ x: 4, y: 3, width: 8, height: 6 }],
      { pad: 0 },
    );
    assert.equal(redactedCount, 1);
    // Preserves colorType = 2 in IHDR
    assert.equal(masked[8 + 8 + 9], 2);
    const decodedMasked = decodePngToRgba(masked);
    assert.ok(decodedMasked);
    const borderIdx = (3 * width + 4) * 4;
    assert.deepEqual(
      [
        decodedMasked.data[borderIdx],
        decodedMasked.data[borderIdx + 1],
        decodedMasked.data[borderIdx + 2],
        decodedMasked.data[borderIdx + 3],
      ],
      [51, 65, 85, 255],
    );
    const fillIdx = (5 * width + 6) * 4;
    assert.deepEqual(
      [
        decodedMasked.data[fillIdx],
        decodedMasked.data[fillIdx + 1],
        decodedMasked.data[fillIdx + 2],
        decodedMasked.data[fillIdx + 3],
      ],
      [17, 24, 39, 255],
    );
  }

  // Grayscale + Alpha (colorType = 4, bpp = 2)
  {
    const gaPixels = new Uint8Array(width * height * 2);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const idx = (y * width + x) * 2;
        gaPixels[idx] = (x * 9 + y * 5) & 0xff;
        gaPixels[idx + 1] = 180;
      }
    }
    const png = encodeFilteredPng({ width, height, colorType: 4, pixels: gaPixels, filterTypes: [3] });
    const decoded = decodePngToRgba(png);
    assert.ok(decoded);
    const sampleSrc = (1 * width + 2) * 2;
    const sampleDst = (1 * width + 2) * 4;
    assert.deepEqual(
      [decoded.data[sampleDst], decoded.data[sampleDst + 1], decoded.data[sampleDst + 2], decoded.data[sampleDst + 3]],
      [gaPixels[sampleSrc], gaPixels[sampleSrc], gaPixels[sampleSrc], 180],
    );

    const { png: masked, redactedCount } = redactPngRegions(
      png,
      [{ x: 4, y: 3, width: 8, height: 6 }],
      { pad: 0 },
    );
    assert.equal(redactedCount, 1);
    assert.equal(masked[8 + 8 + 9], 4);
    const decodedMasked = decodePngToRgba(masked);
    assert.ok(decodedMasked);
    const fillIdx = (5 * width + 6) * 4;
    assert.deepEqual(
      [
        decodedMasked.data[fillIdx],
        decodedMasked.data[fillIdx + 1],
        decodedMasked.data[fillIdx + 2],
        decodedMasked.data[fillIdx + 3],
      ],
      [17, 17, 17, 255],
    );
  }
});

test('redactPngRegions exits early before inflateSync for non-overlapping or degenerate regions', () => {
  const validPng = makeSolidRgbaPng(32, 24, 200, 200, 200, 255);
  const nonOverlapping = [
    { x: 100, y: 100, width: 10, height: 10 },
    { x: -30, y: -30, width: 10, height: 10 },
    { x: 5, y: 5, width: 0, height: 10 },
    { x: Number.NaN, y: 5, width: 10, height: 10 },
  ];
  const validRes = redactPngRegions(validPng, nonOverlapping, { pad: 2 });
  assert.equal(validRes.redactedCount, 0);
  assert.equal(validRes.png, validPng);

  // Valid IHDR + corrupt IDAT still returns early when no region overlaps the image bounds
  const corruptIdatPng = Buffer.concat([
    PNG_SIG,
    makeChunk('IHDR', makeIhdr(32, 24, { colorType: 6 })),
    makeChunk('IDAT', Buffer.from([0xde, 0xad, 0xbe, 0xef])),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
  const corruptRes = redactPngRegions(corruptIdatPng, nonOverlapping, { pad: 2 });
  assert.equal(corruptRes.redactedCount, 0);
  assert.equal(corruptRes.png, corruptIdatPng);
});

test('decodePngToRgba and redactPngRegions handle truncated chunks, corrupt zlib payloads, and invalid headers/filters', () => {
  const overlapping = [{ x: 1, y: 1, width: 4, height: 4 }];
  const validPng = makeSolidRgbaPng(8, 8, 255, 255, 255, 255);

  const cases: Array<{ name: string; buf: Buffer }> = [
    {
      name: 'invalid signature',
      buf: Buffer.from('not-a-valid-png-file-at-all-1234567890'),
    },
    {
      name: 'missing IHDR',
      buf: Buffer.concat([
        PNG_SIG,
        makeChunk('IDAT', deflateSync(Buffer.alloc(16))),
        makeChunk('IEND', Buffer.alloc(0)),
      ]),
    },
    {
      name: 'missing IDAT',
      buf: Buffer.concat([
        PNG_SIG,
        makeChunk('IHDR', makeIhdr(8, 8, { colorType: 6 })),
        makeChunk('IEND', Buffer.alloc(0)),
      ]),
    },
    {
      name: 'truncated IDAT chunk',
      buf: validPng.subarray(0, validPng.length - 14),
    },
    {
      name: 'unsupported bit depth (16)',
      buf: Buffer.concat([
        PNG_SIG,
        makeChunk('IHDR', makeIhdr(8, 8, { bitDepth: 16, colorType: 6 })),
        makeChunk('IDAT', deflateSync(Buffer.alloc(8 * (1 + 8 * 4)))),
        makeChunk('IEND', Buffer.alloc(0)),
      ]),
    },
    {
      name: 'unsupported color type (indexed 3)',
      buf: Buffer.concat([
        PNG_SIG,
        makeChunk('IHDR', makeIhdr(8, 8, { colorType: 3 })),
        makeChunk('IDAT', deflateSync(Buffer.alloc(8 * (1 + 8)))),
        makeChunk('IEND', Buffer.alloc(0)),
      ]),
    },
    {
      name: 'interlaced PNG (interlace = 1)',
      buf: Buffer.concat([
        PNG_SIG,
        makeChunk('IHDR', makeIhdr(8, 8, { colorType: 6, interlace: 1 })),
        makeChunk('IDAT', deflateSync(Buffer.alloc(8 * (1 + 8 * 4)))),
        makeChunk('IEND', Buffer.alloc(0)),
      ]),
    },
    {
      name: 'corrupt zlib payload',
      buf: Buffer.concat([
        PNG_SIG,
        makeChunk('IHDR', makeIhdr(8, 8, { colorType: 6 })),
        makeChunk('IDAT', Buffer.from([0x78, 0x9c, 0xff, 0x00, 0xde, 0xad, 0xbe, 0xef])),
        makeChunk('IEND', Buffer.alloc(0)),
      ]),
    },
    {
      name: 'short inflated buffer',
      buf: Buffer.concat([
        PNG_SIG,
        makeChunk('IHDR', makeIhdr(8, 8, { colorType: 6 })),
        makeChunk('IDAT', deflateSync(Buffer.alloc(10))),
        makeChunk('IEND', Buffer.alloc(0)),
      ]),
    },
    {
      name: 'invalid scanline filter byte (5)',
      buf: encodeFilteredPng({
        width: 8,
        height: 8,
        colorType: 6,
        pixels: new Uint8Array(8 * 8 * 4),
        filterTypes: [5],
      }),
    },
  ];

  for (const { name, buf } of cases) {
    assert.equal(decodePngToRgba(buf), null, `decodePngToRgba should return null for ${name}`);
    const res = redactPngRegions(buf, overlapping, { pad: 0 });
    assert.equal(res.redactedCount, 0, `redactPngRegions redactedCount should be 0 for ${name}`);
    assert.equal(res.png, buf, `redactPngRegions should return original buffer for ${name}`);
  }
});

function makeSolidRgbaBuffer(
  width: number,
  height: number,
  r: number,
  g: number,
  b: number,
  a = 255,
): Uint8Array<ArrayBuffer> {
  const data = new Uint8Array(new ArrayBuffer(width * height * 4));
  for (let i = 0; i < data.length; i += 4) {
    data[i] = r;
    data[i + 1] = g;
    data[i + 2] = b;
    data[i + 3] = a;
  }
  return data;
}

test('maskRgbaRegions masks raw RGBA buffers in place and ignores empty or out-of-bounds rects', () => {
  const width = 64;
  const height = 48;
  const data = makeSolidRgbaBuffer(width, height, 255, 255, 255, 255);
  const img = { width, height, data };

  // Empty and out-of-bounds/degenerate rects return 0 without touching pixels
  assert.equal(maskRgbaRegions(img, []), 0);
  assert.equal(
    maskRgbaRegions(img, [
      { x: 200, y: 200, width: 20, height: 10 },
      { x: 10, y: 10, width: 0, height: 10 },
      { x: Number.NaN, y: 10, width: 20, height: 10 },
    ]),
    0,
  );
  assert.deepEqual([data[0], data[1], data[2], data[3]], [255, 255, 255, 255]);

  const count = maskRgbaRegions(img, [{ x: 12, y: 14, width: 24, height: 12 }], { pad: 0 });
  assert.equal(count, 1);

  const px = (x: number, y: number) => {
    const idx = (y * width + x) * 4;
    return [data[idx], data[idx + 1], data[idx + 2], data[idx + 3]];
  };
  assert.deepEqual(px(2, 2), [255, 255, 255, 255]);
  assert.deepEqual(px(12, 14), [51, 65, 85, 255]); // border #334155
  assert.deepEqual(px(14, 16), [17, 24, 39, 255]); // shield fill #111827
  assert.deepEqual(px(24, 20), [100, 116, 139, 255]); // center bar #64748b
});

test('ShadowCompositor.screenshotEncoded masks raw RGBA before single encode, translates crops/scales, and isolates cache by mask signature', async () => {
  const baseWidth = 80;
  const baseHeight = 60;
  const sharedRaw = makeSolidRgbaBuffer(baseWidth, baseHeight, 255, 255, 255, 255);
  let screenshotCalls = 0;

  const shadow = new ShadowCompositor({
    upstreamWsUrl: 'ws://127.0.0.1:0',
    idleDisconnectMs: 0,
  });
  const fakeHeadless = {
    tick() {},
    screenshot(opts?: { scale?: number }) {
      screenshotCalls += 1;
      const scale = opts?.scale ?? 1;
      if (scale === 1) {
        return { width: baseWidth, height: baseHeight, data: sharedRaw };
      }
      return {
        width: baseWidth * scale,
        height: baseHeight * scale,
        data: makeSolidRgbaBuffer(baseWidth * scale, baseHeight * scale, 255, 255, 255, 255),
      };
    },
  };
  const internals = shadow as unknown as {
    headless: unknown;
    commitSeq: number;
    ensureConnected: () => Promise<unknown>;
  };
  internals.headless = fakeHeadless;
  internals.commitSeq = 7;
  internals.ensureConnected = async () => fakeHeadless;

  try {
    // 1. Unredacted PNG populates cache
    const unredacted = await shadow.screenshotEncoded(undefined, { format: 'png' });
    assert.equal(unredacted.mimeType, 'image/png');
    assert.equal(unredacted.redactedCount, 0);
    assert.equal(screenshotCalls, 1);

    // 2. Redacted PNG on same commitSeq must miss unredacted cache entry and mask pixels
    const rectA = { x: 10, y: 12, width: 24, height: 14 };
    const rectB = { x: 44, y: 30, width: 20, height: 12 };
    const redactedPng = await shadow.screenshotEncoded(undefined, {
      format: 'png',
      redactRects: [rectB, rectA],
      redactPad: 0,
    });
    assert.equal(redactedPng.mimeType, 'image/png');
    assert.equal(redactedPng.redactedCount, 2);
    assert.equal(screenshotCalls, 2);
    // Shared source buffer must not be mutated in place
    assert.deepEqual([sharedRaw[(12 * baseWidth + 10) * 4], sharedRaw[(12 * baseWidth + 10) * 4 + 1]], [255, 255]);
    const decodedMasked = decodePngToRgba(redactedPng.data);
    assert.ok(decodedMasked);
    const px = (img: { width: number; data: Uint8Array }, x: number, y: number) => {
      const idx = (y * img.width + x) * 4;
      return [img.data[idx], img.data[idx + 1], img.data[idx + 2], img.data[idx + 3]];
    };
    assert.deepEqual(px(decodedMasked, 2, 2), [255, 255, 255, 255]);
    assert.deepEqual(px(decodedMasked, 10, 12), [51, 65, 85, 255]);
    assert.deepEqual(px(decodedMasked, 12, 14), [17, 24, 39, 255]);

    // 3. Reordered identical redactRects on same commitSeq hits cache
    const cachedReordered = await shadow.screenshotEncoded(undefined, {
      format: 'png',
      redactRects: [rectA, rectB],
      redactPad: 0,
    });
    assert.equal(screenshotCalls, 2);
    assert.equal(cachedReordered.redactedCount, 2);
    assert.equal(Buffer.compare(cachedReordered.data, redactedPng.data), 0);

    // 4. Different redactPad misses cache
    const paddedShot = await shadow.screenshotEncoded(undefined, {
      format: 'png',
      redactRects: [rectA, rectB],
      redactPad: 3,
    });
    assert.equal(screenshotCalls, 3);
    assert.equal(paddedShot.redactedCount, 2);

    // 5. Masked JPEG output honors format='jpeg' and returns valid JPEG bytes
    const maskedJpeg = await shadow.screenshotEncoded(undefined, {
      format: 'jpeg',
      quality: 82,
      redactRects: [rectA],
    });
    assert.equal(maskedJpeg.mimeType, 'image/jpeg');
    assert.equal(maskedJpeg.redactedCount, 1);
    assert.equal(maskedJpeg.data[0], 0xff);
    assert.equal(maskedJpeg.data[1], 0xd8);
    assert.equal(maskedJpeg.data[maskedJpeg.data.length - 2], 0xff);
    assert.equal(maskedJpeg.data[maskedJpeg.data.length - 1], 0xd9);

    // 6. Cropped region translates redactRects by croppedRegion.x/y; out-of-crop yields redactedCount=0
    const croppedMasked = await shadow.screenshotEncoded(undefined, {
      format: 'png',
      region: { x: 8, y: 10, width: 32, height: 24 },
      redactRects: [rectA],
      redactPad: 0,
    });
    assert.equal(croppedMasked.redactedCount, 1);
    assert.deepEqual(croppedMasked.croppedRegion, { x: 8, y: 10, width: 32, height: 24 });
    const decodedCropped = decodePngToRgba(croppedMasked.data);
    assert.ok(decodedCropped);
    // (10, 12) in full frame -> (2, 2) in cropped frame -> border #334155
    assert.deepEqual(px(decodedCropped, 2, 2), [51, 65, 85, 255]);
    assert.deepEqual(px(decodedCropped, 4, 4), [17, 24, 39, 255]);
    assert.deepEqual(px(decodedCropped, 0, 0), [255, 255, 255, 255]);

    const outOfCrop = await shadow.screenshotEncoded(undefined, {
      format: 'png',
      region: { x: 0, y: 0, width: 20, height: 20 },
      redactRects: [{ x: 60, y: 40, width: 10, height: 10 }],
      redactPad: 0,
    });
    assert.equal(outOfCrop.redactedCount, 0);

    // 7. Scale !== 1 scales redactRects onto scaled RGBA frame
    const scaledMasked = await shadow.screenshotEncoded(undefined, {
      format: 'png',
      scale: 2,
      redactRects: [{ x: 10, y: 10, width: 10, height: 8 }],
      redactPad: 0,
    });
    assert.equal(scaledMasked.width, 160);
    assert.equal(scaledMasked.height, 120);
    assert.equal(scaledMasked.redactedCount, 1);
    const decodedScaled = decodePngToRgba(scaledMasked.data);
    assert.ok(decodedScaled);
    // Logical (10, 10) * 2 = (20, 20) -> border #334155; (22, 22) -> fill #111827
    assert.deepEqual(px(decodedScaled, 20, 20), [51, 65, 85, 255]);
    assert.deepEqual(px(decodedScaled, 22, 22), [17, 24, 39, 255]);
    assert.deepEqual(px(decodedScaled, 10, 10), [255, 255, 255, 255]);
  } finally {
    shutdownJpegWorker();
  }
});

test('Wayland ui_screenshot and attachPostActionScreenshot use single-pass screenshotEncoded masking, keep fail-closed screenshotPng fallback, and preserve InputArbiter guards', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-wayland-redact-'));
  const width = 120;
  const height = 80;
  const rawRgba = makeSolidRgbaBuffer(width, height, 255, 255, 255, 255);
  const whitePng = makeSolidRgbaPng(width, height, 255, 255, 255, 255);

  const makeSensitiveCdpVm = () => ({
    cdpTargets: async () => [
      { targetId: 't-vault', type: 'page', title: 'Unlock Vault', url: 'https://vault.example.com/login' },
    ],
    cdpCommand: async (method: string) => {
      if (method === 'Runtime.evaluate') {
        return {
          ok: true,
          targetId: 't-vault',
          result: {
            result: {
              value: {
                width,
                height,
                dpr: 1,
                sensitiveRects: [{ x: 20, y: 20, width: 40, height: 16 }],
              },
            },
          },
        };
      }
      return { ok: true, targetId: 't-vault', result: {} };
    },
  });

  const win = {
    key: '1:42',
    conn: 1,
    surface: 42,
    appId: 'chromium',
    title: 'Unlock Vault - Chromium',
    x: 0,
    y: 0,
    width,
    height,
    focused: true,
    minimized: false,
    maximized: false,
    order: 1,
  };

  try {
    // Part A: Real ShadowCompositor.screenshotEncoded path (default JPEG, explicit PNG, saveAs .png, cropped region, post-action screenshot)
    {
      const arbiter = new InputArbiter();
      const shadow = new ShadowCompositor({
        upstreamWsUrl: 'ws://127.0.0.1:0',
        idleDisconnectMs: 0,
      });
      let screenshotPngCalls = 0;
      const fakeHeadless = {
        tick() {},
        screenshot() {
          return { width, height, data: rawRgba };
        },
      };
      const internals = shadow as unknown as {
        headless: unknown;
        commitSeq: number;
        ensureConnected: () => Promise<unknown>;
        windows: () => typeof win[];
        findWindow: () => typeof win;
        screenshotPng: () => Promise<{ png: Buffer; width: number; height: number }>;
        waitForFrameSettle: () => Promise<void>;
        windowAction: () => Promise<{ ok: boolean; windows: typeof win[] }>;
      };
      internals.headless = fakeHeadless;
      internals.commitSeq = 3;
      internals.ensureConnected = async () => fakeHeadless;
      internals.windows = () => [win];
      internals.findWindow = () => win;
      internals.screenshotPng = async () => {
        screenshotPngCalls += 1;
        return { png: whitePng, width, height };
      };
      internals.waitForFrameSettle = async () => {};
      internals.windowAction = async () => ({ ok: true, windows: [win] });

      const runtime = createMcpRuntime({
        arbiter,
        workspaceDir: wsDir,
        shadow,
        vm: makeSensitiveCdpVm() as never,
      });

      try {
        // 1. Default format returns masked JPEG without calling screenshotPng
        const jpegRes = await runtime.executeTool('ui_screenshot', { scope: 'window', windowId: '1:42' });
        assert.equal(jpegRes.ok, true, `jpegRes failed: ${JSON.stringify(jpegRes.error)}`);
        const jpegData = jpegRes.data as { mimeType: string; dataBase64: string; redactedRegions?: number };
        assert.equal(jpegData.mimeType, 'image/jpeg');
        assert.equal(jpegData.redactedRegions, 1);
        const jpegBuf = Buffer.from(jpegData.dataBase64, 'base64');
        assert.equal(jpegBuf[0], 0xff);
        assert.equal(jpegBuf[1], 0xd8);
        assert.equal(screenshotPngCalls, 0);

        // 2. Explicit format='png' returns masked PNG with shield pixels
        const pngRes = await runtime.executeTool('ui_screenshot', {
          scope: 'window',
          windowId: '1:42',
          format: 'png',
        });
        assert.equal(pngRes.ok, true);
        const pngData = pngRes.data as { mimeType: string; dataBase64: string; redactedRegions?: number };
        assert.equal(pngData.mimeType, 'image/png');
        assert.equal(pngData.redactedRegions, 1);
        const decodedPng = decodePngToRgba(Buffer.from(pngData.dataBase64, 'base64'));
        assert.ok(decodedPng);
        const insideIdx = (24 * width + 24) * 4;
        assert.deepEqual(
          [decodedPng.data[insideIdx], decodedPng.data[insideIdx + 1], decodedPng.data[insideIdx + 2]],
          [17, 24, 39],
        );
        assert.equal(screenshotPngCalls, 0);

        // 3. saveAs ending with .png outputs PNG and writes to workspace/out
        const saveRes = await runtime.executeTool('ui_screenshot', {
          scope: 'window',
          windowId: '1:42',
          saveAs: 'masked-shot.png',
        });
        assert.equal(saveRes.ok, true);
        const saveData = saveRes.data as { mimeType: string; redactedRegions?: number; savedPath?: string };
        assert.equal(saveData.mimeType, 'image/png');
        assert.equal(saveData.redactedRegions, 1);
        assert.equal(existsSync(join(wsDir, 'out', 'masked-shot.png')), true);

        // 4. Cropped region with JPEG returns masked JPEG + croppedRegion + redactedRegions
        const cropRes = await runtime.executeTool('ui_screenshot', {
          scope: 'window',
          windowId: '1:42',
          region: { x: 10, y: 10, width: 60, height: 40 },
        });
        assert.equal(cropRes.ok, true);
        const cropData = cropRes.data as {
          mimeType: string;
          redactedRegions?: number;
          croppedRegion?: { x: number; y: number; width: number; height: number };
        };
        assert.equal(cropData.mimeType, 'image/jpeg');
        assert.equal(cropData.redactedRegions, 1);
        assert.deepEqual(cropData.croppedRegion, { x: 10, y: 10, width: 60, height: 40 });

        // 5. attachPostActionScreenshot returns masked JPEG quality 82 + redactedRegions
        const postRes = await runtime.executeTool('app_window', {
          action: 'focus',
          windowId: '1:42',
          includeScreenshot: true,
        });
        assert.equal(postRes.ok, true, `postRes failed: ${JSON.stringify(postRes.error)}`);
        const postData = postRes.data as { mimeType?: string; redactedRegions?: number; dataBase64?: string };
        assert.equal(postData.mimeType, 'image/jpeg');
        assert.equal(postData.redactedRegions, 1);
        assert.ok(postData.dataBase64 && Buffer.from(postData.dataBase64, 'base64')[0] === 0xff);
        assert.equal(screenshotPngCalls, 0);

        // 6. InputArbiter.guardMcpTool still blocks ui_screenshot when human is in control
        arbiter.takeover('human-test');
        const blockedRes = await runtime.executeTool('ui_screenshot', { scope: 'window', windowId: '1:42' });
        assert.equal(blockedRes.ok, false);
        assert.equal(blockedRes.error?.code, 'HUMAN_IN_CONTROL');
      } finally {
        runtime.close();
      }
    }

    // Part B: Fail-closed fallback when shadow.screenshotEncoded is unavailable
    {
      const arbiter = new InputArbiter();
      let pngFallbackCalls = 0;
      const legacyShadow = {
        ensureConnected: async () => null,
        windows: () => [win],
        findWindow: () => win,
        screenshotPng: async () => {
          pngFallbackCalls += 1;
          return { png: whitePng, width, height };
        },
      };
      const runtime = createMcpRuntime({
        arbiter,
        shadow: legacyShadow as never,
        vm: makeSensitiveCdpVm() as never,
      });
      try {
        const res = await runtime.executeTool('ui_screenshot', { scope: 'window', windowId: '1:42' });
        assert.equal(res.ok, true);
        assert.equal(pngFallbackCalls, 1);
        const data = res.data as { mimeType: string; dataBase64: string; redactedRegions?: number };
        assert.equal(data.mimeType, 'image/png');
        assert.equal(data.redactedRegions, 1);
        const decoded = decodePngToRgba(Buffer.from(data.dataBase64, 'base64'));
        assert.ok(decoded);
        const insideIdx = (24 * width + 24) * 4;
        assert.deepEqual(
          [decoded.data[insideIdx], decoded.data[insideIdx + 1], decoded.data[insideIdx + 2]],
          [17, 24, 39],
        );
      } finally {
        runtime.close();
      }
    }
  } finally {
    shutdownJpegWorker();
    shutdownPngWorker();
    rmSync(wsDir, { recursive: true, force: true });
  }
});


