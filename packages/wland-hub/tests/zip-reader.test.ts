import assert from 'node:assert/strict';
import test from 'node:test';
import { crc32, deflateRawSync } from 'node:zlib';
import {
  extractZipEntry,
  readZipDirectory,
  ZipReadError,
  type ZipDirectoryEntry,
  type ZipExtractBudget,
  type ZipReadErrorCode,
} from '../src/zip-reader.js';

interface TestZipEntrySpec {
  name: string;
  data: string | Buffer;
  method?: number;
  flags?: number;
  versionMadeBy?: number;
  externalAttr?: number;
  crcOverride?: number;
  compressedSizeOverride?: number;
  uncompressedSizeOverride?: number;
  localHeaderOffsetOverride?: number;
  corruptPayload?: Buffer;
  corruptLocalSignature?: boolean;
}

function buildTestZip(
  entries: TestZipEntrySpec[],
  options?: {
    comment?: string;
    eocdTotalEntriesOverride?: number;
    eocdCdSizeOverride?: number;
    eocdCdOffsetOverride?: number;
  },
): Buffer {
  const localChunks: Buffer[] = [];
  const cdChunks: Buffer[] = [];
  let offset = 0;

  for (const ent of entries) {
    const nameBuf = Buffer.from(ent.name, 'utf8');
    const rawBuf = Buffer.isBuffer(ent.data) ? ent.data : Buffer.from(ent.data, 'utf8');
    const method = ent.method ?? 8;
    const payload =
      ent.corruptPayload ?? (method === 0 ? rawBuf : method === 8 ? deflateRawSync(rawBuf) : rawBuf);
    const flags = ent.flags ?? 0;
    const versionMadeBy = ent.versionMadeBy ?? 20;
    const externalAttr = ent.externalAttr ?? 0;
    const entryCrc = ent.crcOverride ?? crc32(rawBuf);
    const compSize = ent.compressedSizeOverride ?? payload.length;
    const uncompSize = ent.uncompressedSizeOverride ?? rawBuf.length;
    const localOffset = ent.localHeaderOffsetOverride ?? offset;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(ent.corruptLocalSignature ? 0xdeadbeef : 0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(entryCrc >>> 0, 14);
    local.writeUInt32LE(compSize >>> 0, 18);
    local.writeUInt32LE(uncompSize >>> 0, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    localChunks.push(local, payload);

    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(versionMadeBy, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(entryCrc >>> 0, 16);
    cd.writeUInt32LE(compSize >>> 0, 20);
    cd.writeUInt32LE(uncompSize >>> 0, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(externalAttr >>> 0, 38);
    cd.writeUInt32LE(localOffset >>> 0, 42);
    nameBuf.copy(cd, 46);
    cdChunks.push(cd);

    offset += local.length + payload.length;
  }

  const cdBuf = Buffer.concat(cdChunks);
  const commentBuf = Buffer.from(options?.comment ?? '', 'utf8');
  const eocd = Buffer.alloc(22 + commentBuf.length);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(options?.eocdTotalEntriesOverride ?? entries.length, 8);
  eocd.writeUInt16LE(options?.eocdTotalEntriesOverride ?? entries.length, 10);
  eocd.writeUInt32LE((options?.eocdCdSizeOverride ?? cdBuf.length) >>> 0, 12);
  eocd.writeUInt32LE((options?.eocdCdOffsetOverride ?? offset) >>> 0, 16);
  eocd.writeUInt16LE(commentBuf.length, 20);
  commentBuf.copy(eocd, 22);

  return Buffer.concat([...localChunks, cdBuf, eocd]);
}

function assertZipReadError(fn: () => unknown, expectedCode: ZipReadErrorCode): void {
  assert.throws(
    fn,
    (err: unknown) => err instanceof ZipReadError && err.code === expectedCode,
    `Expected ZipReadError with code ${expectedCode}`,
  );
}

test('readZipDirectory and extractZipEntry read STORE and DEFLATE entries with EOCD comment', () => {
  const zip = buildTestZip(
    [
      { name: 'hello.txt', data: 'hello stored world', method: 0 },
      { name: 'nested/data.json', data: '{"ok":true,"items":[1,2,3]}', method: 8 },
      {
        name: 'unix-regular.txt',
        data: 'regular unix file',
        method: 8,
        versionMadeBy: (3 << 8) | 20,
        externalAttr: 0o100644 << 16,
      },
    ],
    { comment: 'archive trailing comment' },
  );

  const dir = readZipDirectory(zip, { maxEntries: 10 });
  assert.equal(dir.entries.length, 3);
  assert.ok(dir.centralDirOffset > 0);

  const budget: ZipExtractBudget = { remainingBytes: 1024 };
  const extracted = dir.entries.map((entry: ZipDirectoryEntry) =>
    extractZipEntry(zip, entry, { maxEntryBytes: 512, budget }).toString('utf8'),
  );
  assert.deepEqual(extracted, [
    'hello stored world',
    '{"ok":true,"items":[1,2,3]}',
    'regular unix file',
  ]);
  assert.equal(budget.remainingBytes, 1024 - ('hello stored world'.length + '{"ok":true,"items":[1,2,3]}'.length + 'regular unix file'.length));
});

test('readZipDirectory rejects truncated archives, missing EOCD, and entry-count limits', () => {
  assertZipReadError(() => readZipDirectory(Buffer.alloc(10)), 'ARCHIVE_TOO_SMALL');
  assertZipReadError(
    () => readZipDirectory(Buffer.from('not a valid zip archive at all')),
    'EOCD_NOT_FOUND',
  );

  const zip = buildTestZip([
    { name: 'a.txt', data: 'a' },
    { name: 'b.txt', data: 'b' },
  ]);
  assertZipReadError(() => readZipDirectory(zip, { maxEntries: 1 }), 'TOO_MANY_ENTRIES');
});

test('readZipDirectory rejects ZIP64 sentinels in EOCD and central directory entries', () => {
  const eocdEntriesSentinel = buildTestZip([{ name: 'a.txt', data: 'a' }], {
    eocdTotalEntriesOverride: 0xffff,
  });
  assertZipReadError(
    () => readZipDirectory(eocdEntriesSentinel, { maxEntries: 10 }),
    'ZIP64_UNSUPPORTED',
  );

  const eocdCdSizeSentinel = buildTestZip([{ name: 'a.txt', data: 'a' }], {
    eocdCdSizeOverride: 0xffffffff,
  });
  assertZipReadError(() => readZipDirectory(eocdCdSizeSentinel), 'ZIP64_UNSUPPORTED');

  const eocdCdOffsetSentinel = buildTestZip([{ name: 'a.txt', data: 'a' }], {
    eocdCdOffsetOverride: 0xffffffff,
  });
  assertZipReadError(() => readZipDirectory(eocdCdOffsetSentinel), 'ZIP64_UNSUPPORTED');

  const cdCompSentinel = buildTestZip([
    { name: 'a.txt', data: 'a', compressedSizeOverride: 0xffffffff },
  ]);
  assertZipReadError(() => readZipDirectory(cdCompSentinel), 'ZIP64_UNSUPPORTED');

  const cdUncompSentinel = buildTestZip([
    { name: 'a.txt', data: 'a', uncompressedSizeOverride: 0xffffffff },
  ]);
  assertZipReadError(() => readZipDirectory(cdUncompSentinel), 'ZIP64_UNSUPPORTED');

  const cdLocalOffsetSentinel = buildTestZip([
    { name: 'a.txt', data: 'a', localHeaderOffsetOverride: 0xffffffff },
  ]);
  assertZipReadError(() => readZipDirectory(cdLocalOffsetSentinel), 'ZIP64_UNSUPPORTED');
});

test('readZipDirectory rejects encrypted entries and Unix symlinks', () => {
  const encrypted = buildTestZip([{ name: 'secret.txt', data: 'secret', flags: 0x1 }]);
  assertZipReadError(() => readZipDirectory(encrypted), 'ENCRYPTED_ENTRY');

  const symlink = buildTestZip([
    {
      name: 'link.txt',
      data: '/etc/passwd',
      method: 0,
      versionMadeBy: (3 << 8) | 20,
      externalAttr: 0o120777 << 16,
    },
  ]);
  assertZipReadError(() => readZipDirectory(symlink), 'FORBIDDEN_SYMLINK');
});

test('readZipDirectory and extractZipEntry enforce central directory and payload bounds', () => {
  const badCdBounds = buildTestZip([{ name: 'a.txt', data: 'hello' }], {
    eocdCdOffsetOverride: 9999,
  });
  assertZipReadError(() => readZipDirectory(badCdBounds), 'CORRUPTED_CENTRAL_DIRECTORY');

  const badLocalSig = buildTestZip([
    { name: 'a.txt', data: 'hello', corruptLocalSignature: true },
  ]);
  const badLocalSigDir = readZipDirectory(badLocalSig);
  assertZipReadError(() => extractZipEntry(badLocalSig, badLocalSigDir.entries[0]!), 'INVALID_LOCAL_HEADER');

  const localPastCd = buildTestZip([
    { name: 'a.txt', data: 'hello', localHeaderOffsetOverride: 500 },
  ]);
  const localPastCdDir = readZipDirectory(localPastCd);
  assertZipReadError(() => extractZipEntry(localPastCd, localPastCdDir.entries[0]!), 'INVALID_LOCAL_HEADER');

  const payloadPastCd = buildTestZip([
    { name: 'a.txt', data: 'hello', compressedSizeOverride: 100 },
  ]);
  const payloadPastCdDir = readZipDirectory(payloadPastCd);
  assertZipReadError(
    () => extractZipEntry(payloadPastCd, payloadPastCdDir.entries[0]!),
    'PAYLOAD_OUT_OF_BOUNDS',
  );
});

test('extractZipEntry enforces size budgets, compression methods, length, and CRC32', () => {
  const zip = buildTestZip([
    { name: 'first.txt', data: '0123456789', method: 8 },
    { name: 'second.txt', data: 'abcdefghij', method: 0 },
  ]);
  const dir = readZipDirectory(zip);

  assertZipReadError(
    () => extractZipEntry(zip, dir.entries[0]!, { maxEntryBytes: 5 }),
    'ENTRY_TOO_LARGE',
  );

  const tightBudget: ZipExtractBudget = { remainingBytes: 15 };
  assert.equal(extractZipEntry(zip, dir.entries[0]!, { budget: tightBudget }).toString('utf8'), '0123456789');
  assertZipReadError(
    () => extractZipEntry(zip, dir.entries[1]!, { budget: tightBudget }),
    'TOTAL_SIZE_EXCEEDED',
  );

  const unsupportedMethod = buildTestZip([{ name: 'bzip.txt', data: 'hello', method: 12 }]);
  const unsupportedDir = readZipDirectory(unsupportedMethod);
  assertZipReadError(
    () => extractZipEntry(unsupportedMethod, unsupportedDir.entries[0]!),
    'UNSUPPORTED_COMPRESSION',
  );

  const badCrc = buildTestZip([{ name: 'badcrc.txt', data: 'hello', crcOverride: 0x12345678 }]);
  const badCrcDir = readZipDirectory(badCrc);
  assertZipReadError(() => extractZipEntry(badCrc, badCrcDir.entries[0]!), 'CRC_MISMATCH');

  const sizeMismatch = buildTestZip([
    { name: 'mismatch.txt', data: 'hello world', method: 8, uncompressedSizeOverride: 5 },
  ]);
  const sizeMismatchDir = readZipDirectory(sizeMismatch);
  assertZipReadError(
    () => extractZipEntry(sizeMismatch, sizeMismatchDir.entries[0]!),
    'SIZE_MISMATCH',
  );

  const corruptDeflate = buildTestZip([
    {
      name: 'corrupt.txt',
      data: 'hello',
      method: 8,
      corruptPayload: Buffer.from([0xff, 0xff, 0xff, 0xff]),
    },
  ]);
  const corruptDeflateDir = readZipDirectory(corruptDeflate);
  assertZipReadError(
    () => extractZipEntry(corruptDeflate, corruptDeflateDir.entries[0]!),
    'DECOMPRESSION_FAILED',
  );
});
