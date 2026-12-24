import assert from 'node:assert/strict';
import test from 'node:test';
import { deflateSync, inflateSync } from 'node:zlib';
import { InputArbiter } from '../src/index.js';
import { createMcpRuntime } from '../src/mcp-runtime.js';
import {
  decodePngToRgba,
  encodeRgbaToPng,
  isSensitiveFieldMeta,
  REDACTED_VALUE,
  redactPngRegions,
  redactSecretText,
} from '../src/redaction.js';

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

function makeSolidRgbaPng(
  width: number,
  height: number,
  r: number,
  g: number,
  b: number,
  a = 255,
): Buffer {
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

function decodeRgbaPngPixel(
  png: Buffer,
  width: number,
  x: number,
  y: number,
): [number, number, number, number] {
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
  assert.equal(
    isSensitiveFieldMeta({ tag: 'input', inputType: 'text', autocomplete: 'one-time-code' }),
    true,
  );
  assert.equal(isSensitiveFieldMeta({ role: 'password text', name: 'Master Password' }), true);
  assert.equal(
    isSensitiveFieldMeta({ tag: 'input', inputType: 'text', attrName: 'api_key' }),
    true,
  );
  assert.equal(
    isSensitiveFieldMeta({ tag: 'input', inputType: 'text', name: 'Client Secret' }),
    true,
  );

  // Non-sensitive buttons/links or normal search inputs must not be flagged
  assert.equal(isSensitiveFieldMeta({ tag: 'a', role: 'link', name: 'Forgot password?' }), false);
  assert.equal(
    isSensitiveFieldMeta({ tag: 'button', role: 'button', name: 'Show API Key' }),
    false,
  );
  assert.equal(
    isSensitiveFieldMeta({ tag: 'input', inputType: 'search', name: 'Search repositories' }),
    false,
  );
  assert.equal(
    isSensitiveFieldMeta({ tag: 'input', inputType: 'email', attrName: 'email' }),
    false,
  );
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
    'CLI args: --api_key=my_api_key_value_12345 password="MyPassword98765" client_secret: topSecretClientVal',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtest\n-----END RSA PRIVATE KEY-----',
  ].join('\n');

  const out = redactSecretText(sample);
  assert.match(out, /Normal line: count=42, revenue=\$12,500/);
  assert.doesNotMatch(out, /sk-proj-abcdef/);
  assert.doesNotMatch(out, /sk-svcacct-abcdef/);
  assert.doesNotMatch(out, /sk-ant-api03-abcdef/);
  assert.doesNotMatch(out, /ghp_1234567890/);
  assert.doesNotMatch(out, /eyJhbGciOiJIUzI1Ni/);
  assert.doesNotMatch(out, /dXNlcjpzdXBlcnNlY3JldHBhc3M=/);
  assert.doesNotMatch(out, /tok_9876543210abcdef987654/);
  assert.doesNotMatch(out, /SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c/);
  assert.doesNotMatch(out, /s3cr3tP4ss!/);
  assert.doesNotMatch(out, /ASIA1234567890ABCDEF/);
  assert.doesNotMatch(out, /AKIA1234567890ABCDEF/);
  assert.doesNotMatch(out, /my_api_key_value_12345/);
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
      cdpCommand: async (method, params) => {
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
      cdpCommand: async (method, params) => {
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
      [
        cropped.data[centerIdx],
        cropped.data[centerIdx + 1],
        cropped.data[centerIdx + 2],
        cropped.data[centerIdx + 3],
      ],
      [242, 177, 121, 255],
    );
  } finally {
    runtime.close();
  }
});
