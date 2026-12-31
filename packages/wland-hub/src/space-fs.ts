import { isProbablyBinaryBuffer } from '@hi0/managed-agent';
import { resolveSafeSpacePath, safeReadFileNoFollow, type LinkedHostFolder } from './space-config.js';

const MAX_EDITOR_TEXT_BYTES = 2 * 1024 * 1024;

type ReadSpaceBufferResult =
  | {
      ok: true;
      path: string;
      size: number;
      mtimeMs: number;
      data: Buffer;
    }
  | {
      ok: false;
      status: number;
      code: 'NOT_FOUND' | 'FILE_TOO_LARGE' | 'FORBIDDEN';
      size?: number;
      limitBytes?: number;
      error: string;
    };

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

export function readSafeSpaceBuffer(
  spaceRoot: string,
  relPath: string,
  linkedFolders: readonly LinkedHostFolder[],
  options: {
    maxBytes: number;
    tooLargeError: string;
  },
): ReadSpaceBufferResult {
  const clean = normalizeSpaceRelPath(relPath);
  if (!clean) {
    return { ok: false, status: 400, code: 'NOT_FOUND', error: 'File path is required' };
  }
  try {
    const target = resolveSafeSpacePath(spaceRoot, clean, linkedFolders);
    try {
      const readRes = safeReadFileNoFollow(target, { failIfLargerThan: options.maxBytes });
      return {
        ok: true,
        path: clean,
        size: readRes.stats.size,
        mtimeMs: readRes.stats.mtimeMs,
        data: readRes.data,
      };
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
          limitBytes: options.maxBytes,
          error: options.tooLargeError,
        };
      }
      throw readErr;
    }
  } catch (err) {
    return {
      ok: false,
      status: 403,
      code: 'FORBIDDEN',
      error: (err as Error).message,
    };
  }
}

export function readSafeSpaceText(
  spaceRoot: string,
  relPath: string,
  linkedFolders: readonly LinkedHostFolder[] = [],
): ReadSpaceTextResult {
  const readRes = readSafeSpaceBuffer(spaceRoot, relPath, linkedFolders, {
    maxBytes: MAX_EDITOR_TEXT_BYTES,
    tooLargeError: 'File exceeds the 2 MB text editor limit',
  });
  if (!readRes.ok) {
    return readRes;
  }
  if (isProbablyBinaryBuffer(readRes.data)) {
    return {
      ok: false,
      status: 415,
      code: 'BINARY_FILE',
      size: readRes.size,
      error: 'Binary file cannot be opened as plain text',
    };
  }
  return {
    ok: true,
    path: readRes.path,
    size: readRes.size,
    mtimeMs: readRes.mtimeMs,
    content: readRes.data.toString('utf8'),
  };
}
