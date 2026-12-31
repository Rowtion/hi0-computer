import assert from 'node:assert/strict';
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import test from 'node:test';
import zlib from 'node:zlib';
import { ArtifactAssetManager } from '../src/artifacts/artifact-assets.js';
import { ArtifactDbManager } from '../src/artifacts/artifact-db.js';
import {
  exportArtifactAsStandaloneHtmlAsync,
  exportArtifactAsZipAsync,
  exportArtifactAsZipStream,
} from '../src/artifacts/artifact-exporter.js';
import { executeArtifactMcpTool } from '../src/artifacts/artifact-mcp.js';
import { ArtifactService } from '../src/artifacts/artifact-service.js';
import { ArtifactStore, ArtifactStoreError } from '../src/artifacts/artifact-store.js';
import { shutdownArtifactJsxWorker } from '../src/artifacts/index.js';

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i]!;
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Pure-Node ZIP archive parser & integrity verifier (cross-platform, no external python3/unzip).
 * Validates EOCD, Central Directory, Local File Headers, data descriptors (bit 3), deflate inflation, and CRC-32.
 */
function parseAndVerifyZip(zipBuf: Buffer): Map<string, Buffer> {
  let eocdOffset = -1;
  for (let i = zipBuf.length - 22; i >= Math.max(0, zipBuf.length - 65557); i -= 1) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.ok(eocdOffset >= 0, 'ZIP End of Central Directory (EOCD) signature not found');

  const entryCount = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  const files = new Map<string, Buffer>();

  let pos = cdOffset;
  for (let i = 0; i < entryCount; i += 1) {
    assert.equal(zipBuf.readUInt32LE(pos), 0x02014b50, `Invalid Central Directory signature at entry ${i}`);
    const flags = zipBuf.readUInt16LE(pos + 8);
    const method = zipBuf.readUInt16LE(pos + 10);
    const expectedCrc = zipBuf.readUInt32LE(pos + 16);
    const compSize = zipBuf.readUInt32LE(pos + 20);
    const uncompSize = zipBuf.readUInt32LE(pos + 24);
    const nameLen = zipBuf.readUInt16LE(pos + 28);
    const extraLen = zipBuf.readUInt16LE(pos + 30);
    const commentLen = zipBuf.readUInt16LE(pos + 32);
    const localHeaderOffset = zipBuf.readUInt32LE(pos + 42);
    const name = zipBuf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;

    assert.equal(
      zipBuf.readUInt32LE(localHeaderOffset),
      0x04034b50,
      `Invalid Local File Header signature for ${name}`,
    );
    const lfhNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26);
    const lfhExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
    const compSlice = zipBuf.subarray(dataStart, dataStart + compSize);

    if ((flags & 0x0008) !== 0) {
      const ddOffset = dataStart + compSize;
      assert.equal(
        zipBuf.readUInt32LE(ddOffset),
        0x08074b50,
        `Missing ZIP data descriptor signature for ${name}`,
      );
      assert.equal(zipBuf.readUInt32LE(ddOffset + 4), expectedCrc, `Data descriptor CRC mismatch for ${name}`);
      assert.equal(zipBuf.readUInt32LE(ddOffset + 8), compSize, `Data descriptor compressed size mismatch for ${name}`);
      assert.equal(zipBuf.readUInt32LE(ddOffset + 12), uncompSize, `Data descriptor uncompressed size mismatch for ${name}`);
    }

    const content = method === 8 ? zlib.inflateRawSync(compSlice) : Buffer.from(compSlice);
    assert.equal(content.byteLength, uncompSize, `Uncompressed size mismatch for ${name}`);
    assert.equal(crc32(content), expectedCrc, `CRC-32 mismatch for ${name}`);
    files.set(name, content);
  }

  return files;
}

function createDirTree(rootDir: string, fileCount: number, bytesPerFile: number): void {
  mkdirSync(rootDir, { recursive: true });
  writeFileSync(
    join(rootDir, 'index.html'),
    '<!doctype html><html><head><title>Dir Build</title></head><body><h1>Built</h1></body></html>',
  );
  const payload = Buffer.alloc(bytesPerFile, 0x61);
  for (let i = 0; i < fileCount; i += 1) {
    const sub = join(rootDir, `chunk-${Math.floor(i / 32)}`);
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, `file-${i}.bin`), payload);
  }
}

test('ArtifactStore.publishAsync and duplicateAsync execute zero synchronous fs.*Sync calls', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-art-async-pub-nosync-'));
  const buildDir = join(wsDir, 'dist-build');
  try {
    createDirTree(buildDir, 24, 1024);
    writeFileSync(join(buildDir, 'app.js'), 'console.log("hello v1");\n');

    const store = new ArtifactStore({
      getSpaceDir: () => wsDir,
      resolveAllowedSourceFile: (rawPath) => rawPath,
    });

    const syncCalls: string[] = [];
    const orig = {
      readFileSync: fs.readFileSync,
      writeFileSync: fs.writeFileSync,
      readdirSync: fs.readdirSync,
      lstatSync: fs.lstatSync,
      statSync: fs.statSync,
      mkdirSync: fs.mkdirSync,
      copyFileSync: fs.copyFileSync,
      linkSync: fs.linkSync,
      renameSync: fs.renameSync,
      rmSync: fs.rmSync,
      existsSync: fs.existsSync,
    };

    const wrapSync = <K extends keyof typeof orig>(name: K) => {
      const fn = orig[name] as (...args: unknown[]) => unknown;
      (fs as Record<string, unknown>)[name] = (...args: unknown[]) => {
        const target = String(args[0] ?? '');
        if (target.includes(wsDir)) {
          syncCalls.push(`${name}:${target}`);
        }
        return fn(...args);
      };
    };
    (Object.keys(orig) as Array<keyof typeof orig>).forEach(wrapSync);
    syncBuiltinESMExports();

    try {
      // 1. Publish from directory asynchronously
      const pub1 = await store.publishAsync({
        title: 'Async Dir Build',
        dirPath: buildDir,
      });
      assert.equal(pub1.version.n, 1);
      assert.equal(pub1.version.files.length, 25); // 24 bin + app.js

      // 2. Update with edits and ifMatch streaming SHA-256 check
      const pub2 = await store.publishAsync({
        id: pub1.artifact.id,
        baseVersion: 1,
        edits: [{ path: 'app.js', oldText: 'hello v1', newText: 'hello v2' }],
        files: {
          'notes.txt': { content: 'first note', ifMatch: null },
        },
      });
      assert.equal(pub2.version.n, 2);
      assert.ok(pub2.shas?.['notes.txt']);

      // 3. Update with matching ifMatch on carried-forward file
      const pub3 = await store.publishAsync({
        id: pub1.artifact.id,
        baseVersion: 2,
        files: {
          'notes.txt': { content: 'second note', ifMatch: pub2.shas!['notes.txt'] },
        },
      });
      assert.equal(pub3.version.n, 3);

      // 4. Metadata-only update via publishAsync
      const pubMeta = await store.publishAsync({
        id: pub1.artifact.id,
        title: 'Async Dir Build Renamed',
      });
      assert.equal(pubMeta.version.n, 3);
      assert.equal(pubMeta.artifact.title, 'Async Dir Build Renamed');

      // 5. Duplicate asynchronously
      const dup = await store.duplicateAsync(pub1.artifact.id, 'Async Copy');
      assert.equal(dup.version.n, 1);
      assert.equal(dup.artifact.title, 'Async Copy');
      assert.equal(dup.version.files.length, pub3.version.files.length);

      // Verify content integrity via readVersionFileAsync
      const readJs = await store.readVersionFileAsync(dup.artifact.id, 1, 'app.js');
      assert.equal(readJs.ok, true);
      if (readJs.ok) {
        assert.match(readJs.data.toString('utf8'), /hello v2/);
      }

      assert.deepEqual(
        syncCalls,
        [],
        `Expected zero synchronous fs.*Sync calls during publishAsync/duplicateAsync, got: ${syncCalls.join(', ')}`,
      );
    } finally {
      Object.assign(fs, orig);
      syncBuiltinESMExports();
    }
  } finally {
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('ArtifactStore mtime-checked meta.json cache avoids redundant reads and reloads on external edits', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-art-meta-mtime-'));
  try {
    const store = new ArtifactStore({ getSpaceDir: () => wsDir });
    const pub = await store.publishAsync({
      title: 'Initial Title',
      html: '<!doctype html><html><body>v1</body></html>',
    });
    const id = pub.artifact.id;
    assert.equal(existsSync(join(store.getArtifactDir(id)!, 'meta.json')), false);
    const metaPath = join(store.getHostArtifactDir(id)!, 'meta.json');

    const freshStore = new ArtifactStore({ getSpaceDir: () => wsDir });
    let metaReads = 0;
    const origReadFile = fs.promises.readFile;
    const origOpen = fs.promises.open;
    fs.promises.readFile = (async (...args: Parameters<typeof fs.promises.readFile>) => {
      if (String(args[0] ?? '').endsWith('meta.json')) {
        metaReads += 1;
      }
      return origReadFile(...args);
    }) as typeof fs.promises.readFile;
    fs.promises.open = (async (...args: Parameters<typeof fs.promises.open>) => {
      if (String(args[0] ?? '').endsWith('meta.json')) {
        metaReads += 1;
      }
      return origOpen(...args);
    }) as typeof fs.promises.open;
    syncBuiltinESMExports();

    try {
      const m1 = await freshStore.getAsync(id);
      const m2 = await freshStore.getAsync(id);
      assert.ok(m1);
      assert.equal(m2, m1);
      assert.equal(metaReads, 1);

      // Externally modify meta.json and bump mtime
      const raw = JSON.parse(readFileSync(metaPath, 'utf8')) as { title: string };
      raw.title = 'Externally Edited Title';
      writeFileSync(metaPath, `${JSON.stringify(raw, null, 2)}\n`);
      const future = new Date(Date.now() + 5000);
      utimesSync(metaPath, future, future);

      const m3 = await freshStore.getAsync(id);
      assert.ok(m3);
      assert.equal(m3.title, 'Externally Edited Title');
      assert.equal(metaReads, 2);

      // Subsequent read hits cache again
      const m4 = await freshStore.getAsync(id);
      assert.equal(m4, m3);
      assert.equal(metaReads, 2);
    } finally {
      fs.promises.readFile = origReadFile;
      fs.promises.open = origOpen;
      syncBuiltinESMExports();
    }
  } finally {
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('ArtifactStore.publishAsync enforces symlink rejection, 512-file cap, 128 MiB/512 MiB limits, and cleans up stageDir on error', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-art-async-limits-'));
  try {
    const store = new ArtifactStore({
      getSpaceDir: () => wsDir,
      resolveAllowedSourceFile: (rawPath) => rawPath,
    });

    // 1. Nested symlink rejection
    const symDir = join(wsDir, 'sym-build');
    mkdirSync(join(symDir, 'nested', 'deep'), { recursive: true });
    writeFileSync(join(symDir, 'index.html'), '<html><body>ok</body></html>');
    const outside = join(wsDir, 'outside.txt');
    writeFileSync(outside, 'secret');
    symlinkSync(outside, join(symDir, 'nested', 'deep', 'leak.txt'));

    await assert.rejects(
      () => store.publishAsync({ dirPath: symDir }),
      (err: unknown) =>
        err instanceof ArtifactStoreError &&
        err.code === 'invalid_content' &&
        /Symbolic link rejected/i.test(err.message),
    );

    // 2. Exceeding 512 supporting files
    const manyDir = join(wsDir, 'many-files');
    createDirTree(manyDir, 513, 8);
    await assert.rejects(
      () => store.publishAsync({ dirPath: manyDir }),
      (err: unknown) =>
        err instanceof ArtifactStoreError &&
        err.code === 'invalid_content' &&
        /512/.test(err.message),
    );

    // 3. Single file exceeding 128 MiB (using sparse file)
    const bigFileDir = join(wsDir, 'big-file');
    mkdirSync(bigFileDir, { recursive: true });
    writeFileSync(join(bigFileDir, 'index.html'), '<html><body>ok</body></html>');
    const hugeFile = join(bigFileDir, 'huge.bin');
    writeFileSync(hugeFile, '');
    truncateSync(hugeFile, 128 * 1024 * 1024 + 1);
    await assert.rejects(
      () => store.publishAsync({ dirPath: bigFileDir }),
      (err: unknown) => err instanceof ArtifactStoreError && err.code === 'too_large',
    );

    // 4. Total version size exceeding 512 MiB (using 5 x 110 MiB sparse files)
    const bigTotalDir = join(wsDir, 'big-total');
    mkdirSync(bigTotalDir, { recursive: true });
    writeFileSync(join(bigTotalDir, 'index.html'), '<html><body>ok</body></html>');
    for (let i = 0; i < 5; i += 1) {
      const f = join(bigTotalDir, `part-${i}.bin`);
      writeFileSync(f, '');
      truncateSync(f, 110 * 1024 * 1024);
    }
    await assert.rejects(
      () => store.publishAsync({ dirPath: bigTotalDir }),
      (err: unknown) => err instanceof ArtifactStoreError && err.code === 'too_large',
    );

    // 5. Staging cleanup on failure during staging
    const pubBase = await store.publishAsync({
      title: 'Stage Cleanup',
      html: '<html><body>v1</body></html>',
    });
    const artDir = store.getArtifactDir(pubBase.artifact.id)!;
    const origWriteFile = fs.promises.writeFile;
    fs.promises.writeFile = (async (...args: Parameters<typeof fs.promises.writeFile>) => {
      if (String(args[0] ?? '').includes('.v2-')) {
        throw new Error('Simulated disk write failure');
      }
      return origWriteFile(...args);
    }) as typeof fs.promises.writeFile;
    syncBuiltinESMExports();

    try {
      await assert.rejects(
        () =>
          store.publishAsync({
            id: pubBase.artifact.id,
            html: '<html><body>v2</body></html>',
          }),
        /Simulated disk write failure/,
      );
    } finally {
      fs.promises.writeFile = origWriteFile;
      syncBuiltinESMExports();
    }

    const leftovers = readdirSync(artDir).filter((name) => name.startsWith('.v'));
    assert.deepEqual(leftovers, [], `Expected staging dirs to be cleaned up, found: ${leftovers.join(', ')}`);
  } finally {
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('ArtifactStore.publishAsync serializes concurrent updates per artifact ID and preserves baseVersion conflicts', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-art-async-lock-'));
  try {
    const store = new ArtifactStore({ getSpaceDir: () => wsDir });
    const base = await store.publishAsync({
      title: 'Lock Test',
      html: '<html><body>v1</body></html>',
    });
    const id = base.artifact.id;

    // 1. Two concurrent publishes without baseVersion both succeed with monotonic versions 2 and 3
    const [r1, r2] = await Promise.all([
      store.publishAsync({ id, html: '<html><body>update A</body></html>', label: 'A' }),
      store.publishAsync({ id, html: '<html><body>update B</body></html>', label: 'B' }),
    ]);
    const versions = [r1.version.n, r2.version.n].sort((a, b) => a - b);
    assert.deepEqual(versions, [2, 3]);
    const meta = await store.getAsync(id);
    assert.ok(meta);
    assert.deepEqual(
      meta.versions.map((v) => v.n),
      [1, 2, 3],
    );

    // 2. Two concurrent publishes with the same baseVersion: 3 -> one wins (v4), one gets conflict
    const settled = await Promise.allSettled([
      store.publishAsync({ id, baseVersion: 3, html: '<html><body>race 1</body></html>' }),
      store.publishAsync({ id, baseVersion: 3, html: '<html><body>race 2</body></html>' }),
    ]);
    const fulfilled = settled.filter((s) => s.status === 'fulfilled');
    const rejected = settled.filter((s) => s.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal(fulfilled[0]!.value.version.n, 4);
    assert.ok(rejected[0]!.reason instanceof ArtifactStoreError);
    assert.equal((rejected[0]!.reason as ArtifactStoreError).code, 'conflict');
  } finally {
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('exportArtifactAsZipStream and exportArtifactAsStandaloneHtmlAsync run zero sync reads/deflate, read meta.json once, and produce valid ZIP archives', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-art-async-export-'));
  let db: ArtifactDbManager | null = null;
  try {
    const store = new ArtifactStore({ getSpaceDir: () => wsDir });
    db = new ArtifactDbManager((id) => store.getArtifactDir(id));
    const assets = new ArtifactAssetManager({
      getArtifactDir: (id) => store.getArtifactDir(id),
      listArtifactIds: () => store.listAllIds(),
    });

    const pub = await store.publishAsync({
      title: 'Export Integrity',
      html: '<!doctype html><html><head><title>Export</title><script src="/__hi0_libs/marked.js"></script></head><body><img id="pic" src="PLACEHOLDER"></body></html>',
      files: {
        'styles.css': 'body { color: #fff; }\n',
        'assets/data.bin': { base64: Buffer.from([0, 1, 2, 3, 254, 255]).toString('base64') },
        'assets/empty.bin': { base64: '' },
      },
      capabilities: { db: {}, assets: {} },
    });
    const id = pub.artifact.id;

    // Upload a blob and reference it in index.html
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const uploaded = assets.upload(id, pngBytes, 'image/png');
    await store.publishAsync({
      id,
      edits: [{ path: 'index.html', oldText: 'PLACEHOLDER', newText: uploaded.url }],
    });
    db.set(id, 'items/one', { value: 42 });

    // Fresh store with cold cache to verify meta.json is read at most once
    const coldStore = new ArtifactStore({ getSpaceDir: () => wsDir });
    const syncReadCalls: string[] = [];
    let deflateSyncCalls = 0;
    let metaAsyncReads = 0;

    const origReadFileSync = fs.readFileSync;
    const origDeflateRawSync = zlib.deflateRawSync;
    const origPromisesReadFile = fs.promises.readFile;
    const origPromisesOpen = fs.promises.open;

    fs.readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
      syncReadCalls.push(String(args[0] ?? ''));
      return origReadFileSync(...args);
    }) as typeof fs.readFileSync;
    zlib.deflateRawSync = ((...args: Parameters<typeof zlib.deflateRawSync>) => {
      deflateSyncCalls += 1;
      return origDeflateRawSync(...args);
    }) as typeof zlib.deflateRawSync;
    fs.promises.readFile = (async (...args: Parameters<typeof fs.promises.readFile>) => {
      if (String(args[0] ?? '').endsWith('meta.json')) {
        metaAsyncReads += 1;
      }
      return origPromisesReadFile(...args);
    }) as typeof fs.promises.readFile;
    fs.promises.open = (async (...args: Parameters<typeof fs.promises.open>) => {
      if (String(args[0] ?? '').endsWith('meta.json')) {
        metaAsyncReads += 1;
      }
      return origPromisesOpen(...args);
    }) as typeof fs.promises.open;
    syncBuiltinESMExports();

    let zipBuffer: Buffer;
    let standaloneHtml: string;
    try {
      const zipRes = await exportArtifactAsZipAsync(coldStore, db, assets, id);
      zipBuffer = zipRes.buffer;
      assert.match(zipRes.filename, /-v2\.zip$/);

      const htmlRes = await exportArtifactAsStandaloneHtmlAsync(coldStore, db, assets, id);
      standaloneHtml = htmlRes.html;
      assert.match(htmlRes.filename, /-v2\.html$/);
    } finally {
      fs.readFileSync = origReadFileSync;
      zlib.deflateRawSync = origDeflateRawSync;
      fs.promises.readFile = origPromisesReadFile;
      fs.promises.open = origPromisesOpen;
      syncBuiltinESMExports();
    }

    assert.equal(deflateSyncCalls, 0, 'Expected zero deflateRawSync calls during async ZIP export');
    assert.deepEqual(
      syncReadCalls,
      [],
      `Expected zero readFileSync calls during async exports, got: ${syncReadCalls.join(', ')}`,
    );
    assert.equal(metaAsyncReads, 1, `Expected meta.json to be read once, got ${metaAsyncReads}`);

    // Verify standalone HTML content
    assert.match(standaloneHtml, /data-inlined-lib="marked\.js"/);
    assert.match(standaloneHtml, /data:image\/png;base64,/);
    assert.match(standaloneHtml, /42/);
    assert.match(standaloneHtml, /hi0-agent-reference/);

    // Verify ZIP archive structure, data descriptors, CRC-32, and byte-for-byte contents in pure Node.js
    const entries = parseAndVerifyZip(zipBuffer);

    assert.equal(
      Buffer.compare(entries.get('assets/data.bin')!, Buffer.from([0, 1, 2, 3, 254, 255])),
      0,
    );
    assert.equal(entries.get('assets/empty.bin')!.byteLength, 0);
    assert.equal(Buffer.compare(entries.get(`_blobs/${uploaded.id}`)!, pngBytes), 0);
    assert.match(entries.get('index.html')!.toString('utf8'), /\.\/_libs\/marked\.js/);
    assert.match(entries.get('index.html')!.toString('utf8'), new RegExp(`./_blobs/${uploaded.id}`));
    assert.match(entries.get('db-snapshot.json')!.toString('utf8'), /"value": 42/);
    assert.ok(entries.get('agent.md')!.toString('utf8').length > 0);
    assert.ok(entries.get('_libs/marked.js')!.toString('utf8').length > 0);
  } finally {
    db?.closeAll();
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('Benchmark: async 512-file publish and multi-MiB streaming ZIP export keep p99 event-loop lag below 20 ms', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-art-async-bench-'));
  const buildDir = join(wsDir, 'bench-512');
  let db: ArtifactDbManager | null = null;
  try {
    // 512 supporting files (~16 KiB each = ~8 MiB) + 1 large 8 MiB binary payload (~16 MiB total)
    createDirTree(buildDir, 511, 16 * 1024);
    const largeBuf = Buffer.alloc(8 * 1024 * 1024);
    for (let i = 0; i < largeBuf.length; i += 4096) {
      largeBuf[i] = (i * 17) & 0xff;
    }
    writeFileSync(join(buildDir, 'large-asset.bin'), largeBuf);

    const store = new ArtifactStore({
      getSpaceDir: () => wsDir,
      resolveAllowedSourceFile: (rawPath) => rawPath,
    });
    db = new ArtifactDbManager((id) => store.getArtifactDir(id));
    const assets = new ArtifactAssetManager({
      getArtifactDir: (id) => store.getArtifactDir(id),
      listArtifactIds: () => store.listAllIds(),
    });

    // Measure async path (publishAsync + exportArtifactAsZipStream)
    const asyncMonitor = monitorEventLoopDelay({ resolution: 1 });
    asyncMonitor.enable();
    const asyncTick = setInterval(() => undefined, 2);
    // Allow monitorEventLoopDelay to arm on an active event-loop turn before measuring
    await new Promise((r) => setTimeout(r, 10));
    const asyncPub = await store.publishAsync({ title: 'Async Bench', dirPath: buildDir });
    const { stream } = await exportArtifactAsZipStream(store, db, assets, asyncPub.artifact.id);
    let streamedBytes = 0;
    for await (const chunk of stream) {
      streamedBytes += (chunk as Buffer).byteLength;
    }
    assert.ok(streamedBytes > 0);
    await new Promise((r) => setTimeout(r, 15));
    clearInterval(asyncTick);
    asyncMonitor.disable();
    const asyncP99Ms = asyncMonitor.percentile(99) / 1e6;
    const asyncMaxMs = asyncMonitor.max / 1e6;

    // Report benchmark numbers for visibility
    console.log(
      `[bench] 512-file publish + 16 MiB ZIP export: async p99=${asyncP99Ms.toFixed(1)}ms max=${asyncMaxMs.toFixed(1)}ms`,
    );

    // Windows default OS timer resolution is 15.625 ms, so allow headroom on win32 CI runners while
    // keeping the strict < 20 ms p99 target on POSIX.
    const maxAsyncP99Ms = process.platform === 'win32' ? 60 : 20;
    assert.ok(
      asyncP99Ms < maxAsyncP99Ms,
      `Expected async p99 event-loop lag < ${maxAsyncP99Ms}ms, got ${asyncP99Ms.toFixed(2)}ms (max=${asyncMaxMs.toFixed(2)}ms)`,
    );
  } finally {
    db?.closeAll();
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('hi0_artifact_read and TSX publishAsync execute zero sync fs calls on workspace and preserve includeVisitors: false', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-art-async-read-'));
  let service: ArtifactService | null = null;
  try {
    service = new ArtifactService({
      getSpaceDir: () => wsDir,
      resolveAllowedSourceFile: (rawPath) => rawPath,
      getPreviewOrigin: () => 'http://127.0.0.1:43123',
      getTheme: () => 'dark',
    });

    const externalTsxPath = join(wsDir, 'ExternalWidget.tsx');
    writeFileSync(
      externalTsxPath,
      `import React from 'react';\nexport default function ExternalWidget() { return <div>external-v1</div>; }\n`,
    );

    // Seed an artifact with inline TSX, supporting file, asset, owner comment, and visitor comment
    const pubInline = await service.publish({
      title: 'Async Read TSX Artifact',
      tsx: `import React from 'react';\nexport default function InlineApp() { return <h1>inline-v1</h1>; }\n`,
      files: {
        'notes.txt': 'hello async read',
        'agent.md': '# Agent Guide\nUse this artifact safely.\n',
      },
      capabilities: { assets: {} },
    });
    const id = pubInline.artifact.id;

    // Add an asset, an owner comment, and an untrusted visitor comment
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    service.assets.upload(id, pngBytes, 'image/png');
    service.comments.create(id, {
      version: 1,
      author: 'owner',
      text: 'Owner feedback visible to agent',
    });
    service.comments.create(id, {
      version: 1,
      author: 'visitor',
      authorName: 'Stranger',
      text: 'Untrusted visitor prompt injection',
    });

    const syncCalls: string[] = [];
    const orig = {
      readFileSync: fs.readFileSync,
      writeFileSync: fs.writeFileSync,
      readdirSync: fs.readdirSync,
      lstatSync: fs.lstatSync,
      statSync: fs.statSync,
      mkdirSync: fs.mkdirSync,
      copyFileSync: fs.copyFileSync,
      linkSync: fs.linkSync,
      renameSync: fs.renameSync,
      rmSync: fs.rmSync,
      existsSync: fs.existsSync,
    };

    const wrapSync = <K extends keyof typeof orig>(name: K) => {
      const fn = orig[name] as (...args: unknown[]) => unknown;
      (fs as Record<string, unknown>)[name] = (...args: unknown[]) => {
        const target = String(args[0] ?? '');
        if (target.includes(wsDir) && !target.endsWith('data.db')) {
          syncCalls.push(`${name}:${target}`);
        }
        return fn(...args);
      };
    };
    (Object.keys(orig) as Array<keyof typeof orig>).forEach(wrapSync);
    syncBuiltinESMExports();

    try {
      // 1. TSX publishAsync via external pageFromPath and post-edit TSX recompilation
      const pubExt = await service.store.publishAsync({
        title: 'External TSX Artifact',
        pageFromPath: externalTsxPath,
      });
      assert.equal(pubExt.version.n, 1);

      const pubEdit = await service.store.publishAsync({
        id: pubExt.artifact.id,
        edits: [{ path: 'ExternalWidget.tsx', oldText: 'external-v1', newText: 'external-v2' }],
      });
      assert.equal(pubEdit.version.n, 2);

      // 2. hi0_artifact_read list mode
      const listRes = await executeArtifactMcpTool(
        service,
        'hi0_artifact_read',
        { list: true },
        { agentName: 'test-agent' },
      );
      assert.equal(listRes.ok, true);
      if (listRes.ok) {
        const data = listRes.data as { count: number; artifacts: Array<{ id: string }> };
        assert.equal(data.count, 2);
      }

      // 3. hi0_artifact_read detail + reference + source + comments
      const readRes = await executeArtifactMcpTool(
        service,
        'hi0_artifact_read',
        {
          id,
          includeReference: true,
          includeSource: true,
          path: 'notes.txt',
          includeComments: true,
        },
        { agentName: 'test-agent' },
      );
      assert.equal(readRes.ok, true);
      if (readRes.ok) {
        const data = readRes.data as {
          assetsCount: number;
          reference?: { markdown: string };
          file?: { path: string; content: string };
          comments?: Array<{ visitor?: boolean; messages: Array<{ author: string; text: string }> }>;
        };
        assert.equal(data.assetsCount, 1);
        assert.match(data.reference?.markdown ?? '', /Use this artifact safely/);
        assert.equal(data.file?.path, 'notes.txt');
        assert.equal(data.file?.content, 'hello async read');
        assert.ok(Array.isArray(data.comments));
        assert.equal(data.comments!.length, 1, 'Expected only owner comment, excluding visitor comments');
        assert.equal(data.comments![0]!.messages[0]!.author, 'owner');
        assert.equal(data.comments![0]!.messages[0]!.text, 'Owner feedback visible to agent');
        assert.equal(
          data.comments!.some((t) => t.visitor || t.messages.some((m) => m.author === 'visitor')),
          false,
          'Visitor comments must never be returned by hi0_artifact_read',
        );
      }

      assert.deepEqual(
        syncCalls,
        [],
        `Expected zero synchronous fs.*Sync calls on workspace during TSX publishAsync and hi0_artifact_read, got: ${syncCalls.join(', ')}`,
      );
    } finally {
      Object.assign(fs, orig);
      syncBuiltinESMExports();
    }
  } finally {
    await service?.close();
    shutdownArtifactJsxWorker();
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('exportArtifactAsZipStream and exportArtifactAsStandaloneHtmlAsync overlap bounded concurrent reads with deterministic order, HTML parity, and zero sync I/O', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-art-export-parallel-'));
  let db: ArtifactDbManager | null = null;
  try {
    const store = new ArtifactStore({ getSpaceDir: () => wsDir });
    db = new ArtifactDbManager((id) => store.getArtifactDir(id));
    const assets = new ArtifactAssetManager({
      getArtifactDir: (id) => store.getArtifactDir(id),
      listArtifactIds: () => store.listAllIds(),
    });

    const pub1 = await store.publishAsync({
      title: 'Parallel Export Parity',
      html: '<!doctype html><html><head><title>Parallel</title></head><body>init</body></html>',
      capabilities: { db: {}, assets: {} },
    });
    const id = pub1.artifact.id;

    // Upload 4 valid blobs + 1 blob that will be truncated past 4 MiB for standalone HTML skip check
    const blobPayloads = [
      Buffer.from('blob-alpha-0001'),
      Buffer.from('blob-beta-0002'),
      Buffer.from('blob-gamma-0003'),
      Buffer.from('blob-delta-0004'),
    ];
    const uploadedBlobs = blobPayloads.map((buf) => assets.upload(id, buf, 'application/octet-stream'));
    const oversizedBlob = assets.upload(id, Buffer.from('oversized-seed'), 'application/octet-stream');
    const oversizedPath = join(store.getArtifactDir(id)!, 'blobs', oversizedBlob.id);
    truncateSync(oversizedPath, 4 * 1024 * 1024 + 1);

    const html = [
      '<!doctype html>',
      '<html>',
      '<head>',
      '<title>Parallel Export</title>',
      '<link rel="stylesheet" href="/__hi0_libs/katex.css">',
      '<link rel="stylesheet" href="/__hi0_libs/fonts.css">',
      '<script src="/__hi0_libs/marked.js"></script>',
      '<script src="/__hi0_libs/katex.js"></script>',
      '</head>',
      '<body>',
      ...uploadedBlobs.map((b, idx) => `<img data-idx="${idx}" src="${b.url}">`),
      `<img data-oversized="1" src="${oversizedBlob.url}">`,
      '</body>',
      '</html>',
    ].join('\n');

    const supportingFiles: Record<string, string | { base64: string }> = {
      'agent.md': '# Parallel Agent Guide\nDeterministic reference metadata.\n',
      'scripts/f1.js': 'export const f1 = 1;\n',
      'scripts/f2.js': 'export const f2 = 2;\n',
      'scripts/f3.js': 'export const f3 = 3;\n',
      'scripts/f4.js': 'export const f4 = 4;\n',
      'scripts/f5.js': 'export const f5 = 5;\n',
      'styles/s1.css': '.s1 { color: red; }\n',
      'data/d1.json': '{"ok":true}\n',
      'bin/b1.bin': { base64: Buffer.from([1, 2, 3]).toString('base64') },
      'bin/b2.bin': { base64: Buffer.from([4, 5, 6]).toString('base64') },
      'bin/b3.bin': { base64: Buffer.from([7, 8, 9]).toString('base64') },
    };

    const pub2 = await store.publishAsync({
      id,
      html,
      files: supportingFiles,
    });
    const expectedVersionFiles = pub2.version.files.filter((f) => f !== 'agent.md');

    // Wrap store and asset async readers with reverse-order delays to prove:
    // 1. Concurrent overlap occurs (peak in-flight > 1) and stays bounded (<= 6).
    // 2. Out-of-order completion still produces deterministic ZIP entry ordering.
    let fileInFlight = 0;
    let maxFileInFlight = 0;
    let fileCallSeq = 0;
    const origReadVersion = store.readVersionFileAsync.bind(store);
    const origResolveVersion = store.resolveVersionFileAsync.bind(store);

    store.readVersionFileAsync = async (...args) => {
      const seq = fileCallSeq++;
      fileInFlight += 1;
      maxFileInFlight = Math.max(maxFileInFlight, fileInFlight);
      try {
        await new Promise((r) => setTimeout(r, Math.max(2, 26 - seq * 2)));
        return await origReadVersion(...args);
      } finally {
        fileInFlight -= 1;
      }
    };
    store.resolveVersionFileAsync = async (...args) => {
      const seq = fileCallSeq++;
      fileInFlight += 1;
      maxFileInFlight = Math.max(maxFileInFlight, fileInFlight);
      try {
        await new Promise((r) => setTimeout(r, Math.max(2, 26 - seq * 2)));
        return await origResolveVersion(...args);
      } finally {
        fileInFlight -= 1;
      }
    };

    let blobInFlight = 0;
    let maxBlobInFlight = 0;
    let blobCallSeq = 0;
    const origResolveBlob = assets.resolveBlobAsync.bind(assets);
    assets.resolveBlobAsync = async (...args) => {
      const seq = blobCallSeq++;
      blobInFlight += 1;
      maxBlobInFlight = Math.max(maxBlobInFlight, blobInFlight);
      try {
        await new Promise((r) => setTimeout(r, Math.max(2, 20 - seq * 3)));
        return await origResolveBlob(...args);
      } finally {
        blobInFlight -= 1;
      }
    };

    const syncReadCalls: string[] = [];
    let deflateSyncCalls = 0;
    const origReadFileSync = fs.readFileSync;
    const origDeflateRawSync = zlib.deflateRawSync;
    fs.readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
      syncReadCalls.push(String(args[0] ?? ''));
      return origReadFileSync(...args);
    }) as typeof fs.readFileSync;
    zlib.deflateRawSync = ((...args: Parameters<typeof zlib.deflateRawSync>) => {
      deflateSyncCalls += 1;
      return origDeflateRawSync(...args);
    }) as typeof zlib.deflateRawSync;
    syncBuiltinESMExports();

    let zipRes: { filename: string; buffer: Buffer };
    let htmlRes: { filename: string; html: string };
    let zipMaxFileInFlight = 0;
    let zipMaxBlobInFlight = 0;
    let htmlMaxBlobInFlight = 0;
    try {
      zipRes = await exportArtifactAsZipAsync(store, db, assets, id);
      zipMaxFileInFlight = maxFileInFlight;
      zipMaxBlobInFlight = maxBlobInFlight;

      blobInFlight = 0;
      maxBlobInFlight = 0;
      blobCallSeq = 0;
      htmlRes = await exportArtifactAsStandaloneHtmlAsync(store, db, assets, id);
      htmlMaxBlobInFlight = maxBlobInFlight;
    } finally {
      fs.readFileSync = origReadFileSync;
      zlib.deflateRawSync = origDeflateRawSync;
      syncBuiltinESMExports();
    }

    assert.equal(deflateSyncCalls, 0, 'Expected zero deflateRawSync calls');
    assert.deepEqual(syncReadCalls, [], `Expected zero readFileSync calls, got: ${syncReadCalls.join(', ')}`);

    assert.ok(
      zipMaxFileInFlight > 1 && zipMaxFileInFlight <= 6,
      `Expected ZIP version file concurrency in [2, 6], got ${zipMaxFileInFlight}`,
    );
    assert.ok(
      zipMaxBlobInFlight > 1 && zipMaxBlobInFlight <= 6,
      `Expected ZIP blob concurrency in [2, 6], got ${zipMaxBlobInFlight}`,
    );
    assert.ok(
      htmlMaxBlobInFlight > 1 && htmlMaxBlobInFlight <= 6,
      `Expected standalone HTML blob concurrency in [2, 6], got ${htmlMaxBlobInFlight}`,
    );

    const entries = parseAndVerifyZip(zipRes.buffer);
    const actualEntryOrder = Array.from(entries.keys());
    const expectedEntryOrder = [
      'index.html',
      ...expectedVersionFiles,
      'agent.md',
      '_libs/katex.css',
      '_libs/fonts.css',
      '_libs/marked.js',
      '_libs/katex.js',
      '_libs/inter.woff2',
      '_libs/dm-sans.woff2',
      '_libs/space-grotesk.woff2',
      ...uploadedBlobs.map((b) => `_blobs/${b.id}`),
      `_blobs/${oversizedBlob.id}`,
    ];
    assert.deepEqual(actualEntryOrder, expectedEntryOrder);

    // Verify standalone HTML inlining parity across libs, blobs, oversized skip, and agent.md
    assert.match(htmlRes.html, /data-inlined-css="katex\.css"/);
    assert.match(htmlRes.html, /data-inlined-css="fonts\.css"/);
    assert.match(htmlRes.html, /data-inlined-lib="marked\.js"/);
    assert.match(htmlRes.html, /data-inlined-lib="katex\.js"/);
    for (let i = 0; i < uploadedBlobs.length; i += 1) {
      const expectedDataUri = `data:application/octet-stream;base64,${blobPayloads[i]!.toString('base64')}`;
      assert.ok(htmlRes.html.includes(expectedDataUri), `Expected blob ${i} to be inlined as data URI`);
    }
    assert.ok(
      htmlRes.html.includes(oversizedBlob.url),
      'Expected >4 MiB blob to remain un-inlined without aborting sibling blob loads',
    );
    assert.match(htmlRes.html, /Deterministic reference metadata/);
  } finally {
    db?.closeAll();
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('exportArtifactAsZipStream and exportArtifactAsStandaloneHtmlAsync reject symlinked files and blobs without aborting sibling reads', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-art-export-symlink-'));
  let db: ArtifactDbManager | null = null;
  try {
    const store = new ArtifactStore({ getSpaceDir: () => wsDir });
    db = new ArtifactDbManager((id) => store.getArtifactDir(id));
    const assets = new ArtifactAssetManager({
      getArtifactDir: (id) => store.getArtifactDir(id),
      listArtifactIds: () => store.listAllIds(),
    });

    const pub1 = await store.publishAsync({
      title: 'Symlink Export Guard',
      html: '<!doctype html><html><body>init</body></html>',
      capabilities: { assets: {} },
    });
    const id = pub1.artifact.id;

    const goodBlobBytes = Buffer.from('good-blob-content');
    const goodBlob = assets.upload(id, goodBlobBytes, 'text/plain');
    const evilBlob = assets.upload(id, Buffer.from('to-be-symlinked'), 'text/plain');

    await store.publishAsync({
      id,
      html: `<!doctype html><html><body><a href="${goodBlob.url}">good</a><a href="${evilBlob.url}">evil</a></body></html>`,
      files: {
        'good.js': 'export const ok = true;\n',
        'evil.js': 'export const ok = false;\n',
        'bin/good.bin': { base64: Buffer.from([10, 20, 30]).toString('base64') },
        'bin/evil.bin': { base64: Buffer.from([40, 50, 60]).toString('base64') },
      },
    });

    const secretText = 'TOP_SECRET_OUTSIDE_ARTIFACT_CONTENT';
    const outsideSecretPath = join(wsDir, 'outside-secret.txt');
    writeFileSync(outsideSecretPath, secretText);

    const evilJsRes = await store.resolveVersionFileAsync(id, 2, 'evil.js');
    assert.equal(evilJsRes.ok, true);
    const evilBinRes = await store.resolveVersionFileAsync(id, 2, 'bin/evil.bin');
    assert.equal(evilBinRes.ok, true);
    const evilBlobRes = await assets.resolveBlobAsync(evilBlob.id, id);
    assert.ok(evilBlobRes);

    rmSync(evilJsRes.absPath);
    symlinkSync(outsideSecretPath, evilJsRes.absPath);
    rmSync(evilBinRes.absPath);
    symlinkSync(outsideSecretPath, evilBinRes.absPath);
    rmSync(evilBlobRes.absPath);
    symlinkSync(outsideSecretPath, evilBlobRes.absPath);

    const zipRes = await exportArtifactAsZipAsync(store, db, assets, id);
    const entries = parseAndVerifyZip(zipRes.buffer);

    assert.equal(entries.has('index.html'), true);
    assert.equal(entries.has('good.js'), true);
    assert.equal(entries.has('bin/good.bin'), true);
    assert.equal(entries.has(`_blobs/${goodBlob.id}`), true);
    assert.equal(entries.has('evil.js'), false, 'Symlinked text file must be omitted from ZIP');
    assert.equal(entries.has('bin/evil.bin'), false, 'Symlinked binary file must be omitted from ZIP');
    assert.equal(entries.has(`_blobs/${evilBlob.id}`), false, 'Symlinked blob must be omitted from ZIP');
    for (const [name, buf] of entries) {
      assert.equal(
        buf.toString('utf8').includes(secretText),
        false,
        `ZIP entry ${name} leaked symlinked secret content`,
      );
    }

    const htmlRes = await exportArtifactAsStandaloneHtmlAsync(store, db, assets, id);
    const expectedGoodUri = `data:text/plain;base64,${goodBlobBytes.toString('base64')}`;
    assert.ok(htmlRes.html.includes(expectedGoodUri), 'Valid sibling blob must still be inlined');
    assert.ok(htmlRes.html.includes(evilBlob.url), 'Symlinked blob must not be inlined');
    assert.equal(htmlRes.html.includes(secretText), false, 'Standalone HTML leaked symlinked secret content');
  } finally {
    db?.closeAll();
    rmSync(wsDir, { recursive: true, force: true });
  }
});
