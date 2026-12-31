import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { detectImageMime, isPngSignature, type ImageMimeType } from '../src/image-mime.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));

function asciiBytes(text: string): Uint8Array {
  return Uint8Array.from(text, (ch) => ch.charCodeAt(0));
}

function makeIsobmffFtyp(majorBrand: string, compatibleBrands: string[] = [], boxSizeOverride?: number): Uint8Array {
  const totalSize = 16 + compatibleBrands.length * 4;
  const bytes = new Uint8Array(totalSize);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, boxSizeOverride ?? totalSize, false);
  bytes.set(asciiBytes('ftyp'), 4);
  bytes.set(asciiBytes(majorBrand), 8);
  // bytes 12..16: minor_version = 0
  for (let i = 0; i < compatibleBrands.length; i += 1) {
    bytes.set(asciiBytes(compatibleBrands[i]!), 16 + i * 4);
  }
  return bytes;
}

test('packages/protocol/src/image-mime.ts has zero runtime imports (Cloudflare Workers compatible)', () => {
  const src = readFileSync(resolve(__dirname, '../src/image-mime.ts'), 'utf8');
  assert.doesNotMatch(src, /^\s*import\s+/m);
  assert.doesNotMatch(src, /\bimport\s*\(/);
  assert.doesNotMatch(src, /\brequire\s*\(/);
  assert.doesNotMatch(src, /\bBuffer\b/);
});

test('@hi0/protocol/image-mime subpath resolves and exports sniffing helpers', async () => {
  const subpath = await import('@hi0/protocol/image-mime');
  assert.equal(subpath.detectImageMime, detectImageMime);
  assert.equal(subpath.isPngSignature, isPngSignature);
});

test('isPngSignature validates exact 8-byte PNG signature', () => {
  const validPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const validPngExtra = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
  const truncated4 = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  const truncated7 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a]);
  const wrongLastByte = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0b]);

  assert.equal(isPngSignature(validPng), true);
  assert.equal(isPngSignature(validPngExtra), true);
  assert.equal(isPngSignature(truncated4), false);
  assert.equal(isPngSignature(truncated7), false);
  assert.equal(isPngSignature(wrongLastByte), false);
  assert.equal(isPngSignature(new Uint8Array(0)), false);
});

test('detectImageMime detects PNG, JPEG, GIF87a, GIF89a, WebP, AVIF, and HEIC with per-format minimum lengths', () => {
  // Short exact minimum-length headers
  assert.equal(
    detectImageMime(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    'image/png',
  );
  assert.equal(detectImageMime(new Uint8Array([0xff, 0xd8, 0xff])), 'image/jpeg');
  assert.equal(detectImageMime(asciiBytes('GIF87a')), 'image/gif');
  assert.equal(detectImageMime(asciiBytes('GIF89a')), 'image/gif');
  assert.equal(detectImageMime(asciiBytes('RIFF\x24\x00\x00\x00WEBP')), 'image/webp');

  // AVIF via major brand and via compatible brand
  assert.equal(detectImageMime(makeIsobmffFtyp('avif', ['mif1', 'miaf'])), 'image/avif');
  assert.equal(detectImageMime(makeIsobmffFtyp('avis', ['avif', 'mif1'])), 'image/avif');
  assert.equal(detectImageMime(makeIsobmffFtyp('mif1', ['miaf', 'avif'])), 'image/avif');

  // HEIC via major brand and via compatible brands
  assert.equal(detectImageMime(makeIsobmffFtyp('heic')), 'image/heic');
  assert.equal(detectImageMime(makeIsobmffFtyp('heix')), 'image/heic');
  assert.equal(detectImageMime(makeIsobmffFtyp('hevc')), 'image/heic');
  assert.equal(detectImageMime(makeIsobmffFtyp('hevx')), 'image/heic');
  assert.equal(detectImageMime(makeIsobmffFtyp('mif1', ['miaf'])), 'image/heic');
  assert.equal(detectImageMime(makeIsobmffFtyp('msf1', ['miaf'])), 'image/heic');
  assert.equal(detectImageMime(makeIsobmffFtyp('isom', ['heic'])), 'image/heic');

  // Non-zero byteOffset Uint8Array subarray (tests DataView byteOffset handling)
  const padded = new Uint8Array(32);
  padded.set(makeIsobmffFtyp('avif'), 5);
  assert.equal(detectImageMime(padded.subarray(5, 21)), 'image/avif');
});

test('detectImageMime rejects truncated headers, unknown ISOBMFF brands, and spoofed HTML/SVG/JS payloads', () => {
  // Truncated headers
  assert.equal(detectImageMime(new Uint8Array(0)), null);
  assert.equal(detectImageMime(new Uint8Array([0xff, 0xd8])), null);
  assert.equal(detectImageMime(asciiBytes('GIF89')), null);
  assert.equal(detectImageMime(asciiBytes('GIF90a')), null);
  assert.equal(detectImageMime(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a])), null);
  assert.equal(detectImageMime(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x00, 0x00])), null);
  assert.equal(detectImageMime(asciiBytes('RIFF\x24\x00\x00\x00WEB')), null);
  assert.equal(detectImageMime(asciiBytes('RIFF\x24\x00\x00\x00WAVE')), null);
  assert.equal(detectImageMime(asciiBytes('\x00\x00\x00\x10ftypavi')), null);

  // Non-image ISOBMFF (e.g. MP4)
  assert.equal(detectImageMime(makeIsobmffFtyp('isom', ['iso2', 'mp41'])), null);

  // Spoofed HTML, SVG, and JS payloads
  assert.equal(detectImageMime(asciiBytes('<html><body><script>alert(1)</script></body></html>')), null);
  assert.equal(detectImageMime(asciiBytes('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>')), null);
  assert.equal(detectImageMime(asciiBytes('console.log("not an image");')), null);
});

test('detectImageMime respects allowed format filtering', () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff]);
  const gif = asciiBytes('GIF89a');
  const webp = asciiBytes('RIFF\x24\x00\x00\x00WEBP');
  const avifWithMif1 = makeIsobmffFtyp('avif', ['mif1', 'miaf']);
  const heic = makeIsobmffFtyp('heic');

  const webSafe: readonly ImageMimeType[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
  assert.equal(detectImageMime(png, webSafe), 'image/png');
  assert.equal(detectImageMime(jpeg, webSafe), 'image/jpeg');
  assert.equal(detectImageMime(gif, webSafe), 'image/gif');
  assert.equal(detectImageMime(webp, webSafe), 'image/webp');
  assert.equal(detectImageMime(avifWithMif1, webSafe), null);
  assert.equal(detectImageMime(heic, webSafe), null);

  // AVIF with mif1 compatible brand must NOT fall back to HEIC when only HEIC is allowed
  assert.equal(detectImageMime(avifWithMif1, ['image/heic']), null);
  assert.equal(detectImageMime(heic, ['image/heic']), 'image/heic');

  // Empty allowed list rejects all images
  assert.equal(detectImageMime(png, []), null);
});
