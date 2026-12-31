import { crc32, inflateRawSync } from 'node:zlib';

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_DIR_SIGNATURE = 0x02014b50;
const LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;
const MAX_EOCD_COMMENT_BYTES = 65535;
const ZIP64_UINT16_SENTINEL = 0xffff;
const ZIP64_UINT32_SENTINEL = 0xffffffff;
const UNIX_HOST_SYSTEM = 3;
const UNIX_FILE_TYPE_MASK = 0o170000;
const UNIX_SYMLINK_TYPE = 0o120000;

export type ZipReadErrorCode =
  | 'ARCHIVE_TOO_SMALL'
  | 'EOCD_NOT_FOUND'
  | 'ZIP64_UNSUPPORTED'
  | 'TOO_MANY_ENTRIES'
  | 'CORRUPTED_CENTRAL_DIRECTORY'
  | 'ENCRYPTED_ENTRY'
  | 'FORBIDDEN_SYMLINK'
  | 'INVALID_LOCAL_HEADER'
  | 'PAYLOAD_OUT_OF_BOUNDS'
  | 'UNSUPPORTED_COMPRESSION'
  | 'ENTRY_TOO_LARGE'
  | 'TOTAL_SIZE_EXCEEDED'
  | 'DECOMPRESSION_FAILED'
  | 'SIZE_MISMATCH'
  | 'CRC_MISMATCH';

export class ZipReadError extends Error {
  readonly code: ZipReadErrorCode;
  readonly entryName?: string;

  constructor(code: ZipReadErrorCode, message: string, entryName?: string) {
    super(message);
    this.name = 'ZipReadError';
    this.code = code;
    this.entryName = entryName;
  }
}

export interface ZipDirectoryEntry {
  readonly rawName: string;
  readonly flags: number;
  readonly compressionMethod: number;
  readonly crc32: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
  readonly centralDirOffset: number;
}

interface ZipDirectory {
  readonly centralDirOffset: number;
  readonly entries: ZipDirectoryEntry[];
}

interface ReadZipDirectoryOptions {
  maxEntries?: number;
}

export interface ZipExtractBudget {
  remainingBytes: number;
}

interface ExtractZipEntryOptions {
  maxEntryBytes?: number;
  budget?: ZipExtractBudget;
}

export function readZipDirectory(buf: Buffer, options?: ReadZipDirectoryOptions): ZipDirectory {
  if (buf.length < 22) {
    throw new ZipReadError('ARCHIVE_TOO_SMALL', 'ZIP archive is too small or corrupted.');
  }

  const minEocdOffset = Math.max(0, buf.length - 22 - MAX_EOCD_COMMENT_BYTES);
  let eocdOffset = -1;
  for (let pos = buf.length - 22; pos >= minEocdOffset; pos -= 1) {
    if (buf.readUInt32LE(pos) === EOCD_SIGNATURE) {
      const commentLen = buf.readUInt16LE(pos + 20);
      if (pos + 22 + commentLen === buf.length) {
        eocdOffset = pos;
        break;
      }
    }
  }
  if (eocdOffset < 0) {
    throw new ZipReadError('EOCD_NOT_FOUND', 'ZIP end-of-central-directory record not found.');
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const centralDirSize = buf.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = buf.readUInt32LE(eocdOffset + 16);

  if (
    totalEntries === ZIP64_UINT16_SENTINEL ||
    centralDirSize === ZIP64_UINT32_SENTINEL ||
    centralDirOffset === ZIP64_UINT32_SENTINEL
  ) {
    throw new ZipReadError('ZIP64_UNSUPPORTED', 'ZIP64 archives are not supported.');
  }

  if (options?.maxEntries !== undefined && totalEntries > options.maxEntries) {
    throw new ZipReadError(
      'TOO_MANY_ENTRIES',
      `ZIP archive contains too many entries (${totalEntries}).`,
    );
  }

  const centralDirEnd = centralDirOffset + centralDirSize;
  if (centralDirEnd > eocdOffset) {
    throw new ZipReadError(
      'CORRUPTED_CENTRAL_DIRECTORY',
      'ZIP archive central directory table is truncated or out of bounds.',
    );
  }

  const entries: ZipDirectoryEntry[] = [];
  let cursor = centralDirOffset;

  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > centralDirEnd) {
      throw new ZipReadError(
        'CORRUPTED_CENTRAL_DIRECTORY',
        'ZIP archive central directory is truncated.',
      );
    }
    if (buf.readUInt32LE(cursor) !== CENTRAL_DIR_SIGNATURE) {
      throw new ZipReadError(
        'CORRUPTED_CENTRAL_DIRECTORY',
        'ZIP archive central directory signature is invalid.',
      );
    }

    const versionMadeBy = buf.readUInt16LE(cursor + 4);
    const flags = buf.readUInt16LE(cursor + 8);
    const compressionMethod = buf.readUInt16LE(cursor + 10);
    const expectedCrc = buf.readUInt32LE(cursor + 16);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const externalAttr = buf.readUInt32LE(cursor + 38);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);

    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd + extraLen + commentLen > centralDirEnd) {
      throw new ZipReadError(
        'CORRUPTED_CENTRAL_DIRECTORY',
        'ZIP archive entry header exceeds central directory bounds.',
      );
    }

    const rawName = buf.subarray(nameStart, nameEnd).toString('utf8');
    cursor = nameEnd + extraLen + commentLen;

    if (
      compressedSize === ZIP64_UINT32_SENTINEL ||
      uncompressedSize === ZIP64_UINT32_SENTINEL ||
      localHeaderOffset === ZIP64_UINT32_SENTINEL
    ) {
      throw new ZipReadError(
        'ZIP64_UNSUPPORTED',
        `ZIP64 entry is not supported: ${rawName}`,
        rawName,
      );
    }

    if ((flags & 0x1) !== 0) {
      throw new ZipReadError(
        'ENCRYPTED_ENTRY',
        `Encrypted ZIP entry is not supported: ${rawName}`,
        rawName,
      );
    }

    const hostSystem = versionMadeBy >>> 8;
    const unixFileType = (externalAttr >>> 16) & UNIX_FILE_TYPE_MASK;
    if (hostSystem === UNIX_HOST_SYSTEM && unixFileType === UNIX_SYMLINK_TYPE) {
      throw new ZipReadError(
        'FORBIDDEN_SYMLINK',
        `ZIP archive must not contain symbolic links: ${rawName}`,
        rawName,
      );
    }

    entries.push({
      rawName,
      flags,
      compressionMethod,
      crc32: expectedCrc,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      centralDirOffset,
    });
  }

  return { centralDirOffset, entries };
}

export function extractZipEntry(
  buf: Buffer,
  entry: ZipDirectoryEntry,
  options?: ExtractZipEntryOptions,
): Buffer {
  if ((entry.flags & 0x1) !== 0) {
    throw new ZipReadError(
      'ENCRYPTED_ENTRY',
      `Encrypted ZIP entry is not supported: ${entry.rawName}`,
      entry.rawName,
    );
  }

  const maxEntryBytes = options?.maxEntryBytes;
  const budget = options?.budget;

  if (maxEntryBytes !== undefined && entry.uncompressedSize > maxEntryBytes) {
    throw new ZipReadError(
      'ENTRY_TOO_LARGE',
      `ZIP entry exceeds maximum allowed size: ${entry.rawName}`,
      entry.rawName,
    );
  }
  if (budget !== undefined && (budget.remainingBytes < 0 || entry.uncompressedSize > budget.remainingBytes)) {
    throw new ZipReadError(
      'TOTAL_SIZE_EXCEEDED',
      `ZIP archive uncompressed size exceeds safety budget at ${entry.rawName}.`,
      entry.rawName,
    );
  }

  const offset = entry.localHeaderOffset;
  if (offset + 30 > entry.centralDirOffset || buf.readUInt32LE(offset) !== LOCAL_FILE_HEADER_SIGNATURE) {
    throw new ZipReadError(
      'INVALID_LOCAL_HEADER',
      `ZIP local file header is invalid for ${entry.rawName}.`,
      entry.rawName,
    );
  }

  const localNameLen = buf.readUInt16LE(offset + 26);
  const localExtraLen = buf.readUInt16LE(offset + 28);
  const dataStart = offset + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > entry.centralDirOffset) {
    throw new ZipReadError(
      'PAYLOAD_OUT_OF_BOUNDS',
      `ZIP entry payload exceeds central directory bounds for ${entry.rawName}.`,
      entry.rawName,
    );
  }

  const compressed = buf.subarray(dataStart, dataEnd);
  let data: Buffer;

  if (entry.compressionMethod === 0) {
    if (maxEntryBytes !== undefined && compressed.length > maxEntryBytes) {
      throw new ZipReadError(
        'ENTRY_TOO_LARGE',
        `ZIP entry exceeds maximum allowed size: ${entry.rawName}`,
        entry.rawName,
      );
    }
    if (budget !== undefined && compressed.length > budget.remainingBytes) {
      throw new ZipReadError(
        'TOTAL_SIZE_EXCEEDED',
        `ZIP archive uncompressed size exceeds safety budget at ${entry.rawName}.`,
        entry.rawName,
      );
    }
    data = Buffer.from(compressed);
  } else if (entry.compressionMethod === 8) {
    let effectiveMax: number | undefined;
    let limitSource: 'entry' | 'budget' | undefined;

    if (maxEntryBytes !== undefined && budget !== undefined) {
      if (maxEntryBytes <= budget.remainingBytes) {
        effectiveMax = maxEntryBytes;
        limitSource = 'entry';
      } else {
        effectiveMax = budget.remainingBytes;
        limitSource = 'budget';
      }
    } else if (maxEntryBytes !== undefined) {
      effectiveMax = maxEntryBytes;
      limitSource = 'entry';
    } else if (budget !== undefined) {
      effectiveMax = budget.remainingBytes;
      limitSource = 'budget';
    }

    const declaredCap = entry.uncompressedSize + 1;
    const boundedByLimit = effectiveMax !== undefined && effectiveMax < declaredCap;
    const inflateLimit = Math.max(1, boundedByLimit ? effectiveMax! : declaredCap);

    try {
      data = inflateRawSync(compressed, { maxOutputLength: inflateLimit });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ERR_BUFFER_TOO_LARGE') {
        if (boundedByLimit) {
          if (limitSource === 'entry') {
            throw new ZipReadError(
              'ENTRY_TOO_LARGE',
              `ZIP entry exceeds maximum allowed size: ${entry.rawName}`,
              entry.rawName,
            );
          }
          throw new ZipReadError(
            'TOTAL_SIZE_EXCEEDED',
            `ZIP archive uncompressed size exceeds safety budget at ${entry.rawName}.`,
            entry.rawName,
          );
        }
        throw new ZipReadError(
          'SIZE_MISMATCH',
          `Decompressed size exceeds declared length for ${entry.rawName}.`,
          entry.rawName,
        );
      }
      throw new ZipReadError(
        'DECOMPRESSION_FAILED',
        `Failed to decompress ${entry.rawName} from ZIP archive.`,
        entry.rawName,
      );
    }
  } else {
    throw new ZipReadError(
      'UNSUPPORTED_COMPRESSION',
      `Unsupported compression method (${entry.compressionMethod}) for ${entry.rawName}.`,
      entry.rawName,
    );
  }

  if (maxEntryBytes !== undefined && data.length > maxEntryBytes) {
    throw new ZipReadError(
      'ENTRY_TOO_LARGE',
      `ZIP entry exceeds maximum allowed size: ${entry.rawName}`,
      entry.rawName,
    );
  }
  if (budget !== undefined && data.length > budget.remainingBytes) {
    throw new ZipReadError(
      'TOTAL_SIZE_EXCEEDED',
      `ZIP archive uncompressed size exceeds safety budget at ${entry.rawName}.`,
      entry.rawName,
    );
  }
  if (data.length !== entry.uncompressedSize) {
    throw new ZipReadError(
      'SIZE_MISMATCH',
      `Decompressed size mismatch for ${entry.rawName}.`,
      entry.rawName,
    );
  }
  if (crc32(data) !== entry.crc32) {
    throw new ZipReadError(
      'CRC_MISMATCH',
      `CRC checksum verification failed for ${entry.rawName}.`,
      entry.rawName,
    );
  }

  if (budget !== undefined) {
    budget.remainingBytes -= data.length;
  }

  return data;
}
