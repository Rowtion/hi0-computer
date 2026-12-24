import {
  resolveSafeSpacePath,
  safeReadFileNoFollow,
  type LinkedHostFolder,
} from './space-config.js';

const MAX_EDITOR_TEXT_BYTES = 2 * 1024 * 1024;

export type ReadSpaceTextResult =
  | {
      ok: true;
      path: string;
      size: number;
      mtimeMs: number;
      content: string;
    }
  | {
      ok: false;
      status: number;
      code: 'NOT_FOUND' | 'FILE_TOO_LARGE' | 'BINARY_FILE' | 'FORBIDDEN';
      size?: number;
      limitBytes?: number;
      error: string;
    };

export function normalizeSpaceRelPath(raw: string): string {
  return raw
    .replace(/\\/g, '/')
    .replace(/^\/workspace\/?/, '')
    .replace(/^\/+/, '')
    .replace(/\/+/g, '/')
    .replace(/(^|\/)(?:\.\/)+/g, '$1')
    .replace(/\/\.$/, '')
    .replace(/^\.$/, '')
    .replace(/\/+$/, '')
    .trim();
}

function isProbablyBinaryBuffer(buf: Buffer): boolean {
  if (buf.length === 0) return false;

  // UTF-16 BOM is text
  if (
    buf.length >= 2 &&
    ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))
  ) {
    return false;
  }

  // Known binary magic headers
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) return true; // gzip
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05))
    return true; // zip
  if (buf.length >= 4 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46)
    return true; // ELF
  if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47)
    return true; // PNG
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true; // JPEG
  if (buf.length >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-') return true; // PDF
  if (
    buf.length >= 6 &&
    buf[0] === 0xfd &&
    buf[1] === 0x37 &&
    buf[2] === 0x7a &&
    buf[3] === 0x58 &&
    buf[4] === 0x5a &&
    buf[5] === 0x00
  )
    return true; // xz
  if (buf.length >= 3 && buf[0] === 0x42 && buf[1] === 0x5a && buf[2] === 0x68) return true; // bzip2
  if (buf.length >= 4 && buf[0] === 0x28 && buf[1] === 0xb5 && buf[2] === 0x2f && buf[3] === 0xfd)
    return true; // zstd
  if (
    buf.length >= 6 &&
    buf[0] === 0x37 &&
    buf[1] === 0x7a &&
    buf[2] === 0xbc &&
    buf[3] === 0xaf &&
    buf[4] === 0x27 &&
    buf[5] === 0x1c
  )
    return true; // 7z
  if (buf.length >= 262 && buf.subarray(257, 262).toString('ascii') === 'ustar') return true; // POSIX tar
  if (buf.length >= 16 && buf.subarray(0, 16).toString('ascii') === 'SQLite format 3\0')
    return true; // SQLite
  if (buf.length >= 4 && buf[0] === 0x00 && buf[1] === 0x61 && buf[2] === 0x73 && buf[3] === 0x6d)
    return true; // Wasm

  const sampleLen = Math.min(buf.length, 8192);
  let suspicious = 0;
  for (let i = 0; i < sampleLen; i++) {
    const byte = buf[i];
    if (byte === 0x00) return true;
    if (byte < 0x07 || (byte > 0x0d && byte < 0x20 && byte !== 0x1b)) {
      suspicious += 1;
    }
  }
  return suspicious / sampleLen > 0.25;
}

export function readSafeSpaceText(
  spaceRoot: string,
  relPath: string,
  linkedFolders: readonly LinkedHostFolder[] = [],
): ReadSpaceTextResult {
  const clean = normalizeSpaceRelPath(relPath);
  if (!clean) {
    return { ok: false, status: 400, code: 'NOT_FOUND', error: '缺少文件路径' };
  }
  try {
    const target = resolveSafeSpacePath(spaceRoot, clean, linkedFolders);
    let raw: Buffer;
    let st: { size: number; mtimeMs: number };
    try {
      const readRes = safeReadFileNoFollow(target, { failIfLargerThan: MAX_EDITOR_TEXT_BYTES });
      raw = readRes.data;
      st = readRes.stats;
    } catch (readErr) {
      const errObj = readErr as NodeJS.ErrnoException & { size?: number };
      if (errObj?.code === 'ENOENT' || errObj?.code === 'EISDIR') {
        return { ok: false, status: 404, code: 'NOT_FOUND', error: 'File not found' };
      }
      if (errObj?.code === 'EFBIG') {
        return {
          ok: false,
          status: 413,
          code: 'FILE_TOO_LARGE',
          size: errObj.size,
          limitBytes: MAX_EDITOR_TEXT_BYTES,
          error: 'File exceeds the 2 MB text editor limit',
        };
      }
      throw readErr;
    }
    if (isProbablyBinaryBuffer(raw)) {
      return {
        ok: false,
        status: 415,
        code: 'BINARY_FILE',
        size: st.size,
        error: 'Binary file cannot be opened as plain text',
      };
    }
    return {
      ok: true,
      path: clean,
      size: st.size,
      mtimeMs: st.mtimeMs,
      content: raw.toString('utf8'),
    };
  } catch (err) {
    return {
      ok: false,
      status: 403,
      code: 'FORBIDDEN',
      error: (err as Error).message,
    };
  }
}
