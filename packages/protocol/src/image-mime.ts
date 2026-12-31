/**
 * Canonical magic-byte image MIME type sniffing for Hi0 backend services.
 *
 * Pure ES2022 with zero runtime dependencies using only Uint8Array and DataView
 * so it runs identically in Node.js and Cloudflare Workers.
 */

export type ImageMimeType =
  | 'image/png'
  | 'image/jpeg'
  | 'image/gif'
  | 'image/webp'
  | 'image/avif'
  | 'image/heic';

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

function readAscii4(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset]!,
    bytes[offset + 1]!,
    bytes[offset + 2]!,
    bytes[offset + 3]!,
  );
}

/**
 * Checks whether the leading bytes match the full 8-byte PNG file signature
 * (`89 50 4E 47 0D 0A 1A 0A`).
 */
export function isPngSignature(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PNG_SIGNATURE.length) return false;
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return false;
  }
  return true;
}

function sniffImageMime(bytes: Uint8Array): ImageMimeType | null {
  const len = bytes.byteLength;

  // PNG: 89 50 4E 47 0D 0A 1A 0A (8 bytes)
  if (isPngSignature(bytes)) {
    return 'image/png';
  }

  // JPEG: FF D8 FF (3 bytes)
  if (len >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }

  // GIF: GIF87a / GIF89a (6 bytes)
  if (
    len >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return 'image/gif';
  }

  // WebP: RIFF....WEBP (12 bytes)
  if (len >= 12 && readAscii4(bytes, 0) === 'RIFF' && readAscii4(bytes, 8) === 'WEBP') {
    return 'image/webp';
  }

  // ISOBMFF (AVIF / HEIC): bytes 4..8 === 'ftyp', brand at bytes 8..12 (or compatible brands)
  if (len >= 12 && readAscii4(bytes, 4) === 'ftyp') {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const boxSize = Math.min(len, Math.max(12, view.getUint32(0, false)));
    const brands = new Set<string>([readAscii4(bytes, 8).toLowerCase()]);
    for (let off = 16; off + 4 <= boxSize && off < 64; off += 4) {
      brands.add(readAscii4(bytes, off).toLowerCase());
    }
    if (brands.has('avif') || brands.has('avis')) {
      return 'image/avif';
    }
    if (
      brands.has('heic') ||
      brands.has('heix') ||
      brands.has('hevc') ||
      brands.has('hevx') ||
      brands.has('mif1') ||
      brands.has('msf1')
    ) {
      return 'image/heic';
    }
  }

  return null;
}

/**
 * Detects an image MIME type from leading magic bytes.
 *
 * Uses per-format minimum lengths (3 bytes for JPEG, 6 for GIF, 8 for PNG,
 * 12 for WebP and ISOBMFF AVIF/HEIC). When `allowed` is provided, returns
 * `null` if the detected format is not in `allowed`.
 */
export function detectImageMime(
  bytes: Uint8Array,
  allowed?: readonly ImageMimeType[],
): ImageMimeType | null {
  const detected = sniffImageMime(bytes);
  if (!detected) return null;
  if (allowed && !allowed.includes(detected)) return null;
  return detected;
}
