import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { PassThrough, Readable, Transform } from 'node:stream';
import { crc32, createDeflateRaw, deflateRawSync } from 'node:zlib';
import { runWithConcurrency } from '../concurrency.js';
import type { ArtifactAssetManager } from './artifact-assets.js';
import type { ArtifactDbManager } from './artifact-db.js';
import {
  COMPAT_ARTIFACT_LIBS_PREFIX,
  HI0_ARTIFACT_LIBS_PREFIX,
  readArtifactLibAsync,
} from './artifact-libs.js';
import {
  ARTIFACT_REFERENCE_FILE,
  buildArtifactSlug,
  formatAgentReferenceDocument,
  injectAgentReferenceMetadataIntoHtml,
} from './artifact-reference.js';
import { ARTIFACT_PAGE_FILE, type ArtifactStore } from './artifact-store.js';

type ZipStreamEntry =
  | { name: string; kind: 'buf'; data: Buffer }
  | { name: string; kind: 'file'; absPath: string };

const EXPORT_IO_CONCURRENCY = 6;

async function writeChunkWithBackpressure(out: PassThrough, chunk: Buffer): Promise<void> {
  if (out.destroyed) return;
  if (!out.write(chunk)) {
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        out.off('drain', onDrain);
        out.off('close', onClose);
        out.off('error', onError);
      };
      const onDrain = () => {
        cleanup();
        resolve();
      };
      const onClose = () => {
        cleanup();
        resolve();
      };
      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };
      out.on('drain', onDrain);
      out.on('close', onClose);
      out.on('error', onError);
    });
  }
}

const ZIP_VERSION = 20;
const ZIP_MOD_TIME = 0;
const ZIP_MOD_DATE = 0x5421;
const ZIP_FLAG_UTF8 = 0x0800;
const ZIP_FLAG_DATA_DESCRIPTOR = 0x0008;

interface ZipHeaderFields {
  flags: number;
  method: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  nameLength: number;
}

function buildZipLocalHeader(fields: ZipHeaderFields): Buffer {
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(ZIP_VERSION, 4); // version needed
  header.writeUInt16LE(fields.flags, 6);
  header.writeUInt16LE(fields.method, 8);
  header.writeUInt16LE(ZIP_MOD_TIME, 10);
  header.writeUInt16LE(ZIP_MOD_DATE, 12);
  header.writeUInt32LE(fields.crc32, 14);
  header.writeUInt32LE(fields.compressedSize, 18);
  header.writeUInt32LE(fields.uncompressedSize, 22);
  header.writeUInt16LE(fields.nameLength, 26);
  header.writeUInt16LE(0, 28);
  return header;
}

function buildZipCentralHeader(fields: ZipHeaderFields & { localOffset: number }): Buffer {
  const header = Buffer.alloc(46);
  header.writeUInt32LE(0x02014b50, 0);
  header.writeUInt16LE(ZIP_VERSION, 4); // version made by
  header.writeUInt16LE(ZIP_VERSION, 6); // version needed
  header.writeUInt16LE(fields.flags, 8);
  header.writeUInt16LE(fields.method, 10);
  header.writeUInt16LE(ZIP_MOD_TIME, 12);
  header.writeUInt16LE(ZIP_MOD_DATE, 14);
  header.writeUInt32LE(fields.crc32, 16);
  header.writeUInt32LE(fields.compressedSize, 20);
  header.writeUInt32LE(fields.uncompressedSize, 24);
  header.writeUInt16LE(fields.nameLength, 28);
  header.writeUInt16LE(0, 30);
  header.writeUInt16LE(0, 32);
  header.writeUInt16LE(0, 34);
  header.writeUInt16LE(0, 36);
  header.writeUInt32LE(0, 38);
  header.writeUInt32LE(fields.localOffset, 42);
  return header;
}

function buildZipEndOfCentralDirectory(
  entryCount: number,
  centralDirSize: number,
  centralDirOffset: number,
): Buffer {
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entryCount, 8);
  eocd.writeUInt16LE(entryCount, 10);
  eocd.writeUInt32LE(centralDirSize, 12);
  eocd.writeUInt32LE(centralDirOffset, 16);
  eocd.writeUInt16LE(0, 20);
  return eocd;
}

/**
 * Streams a standards-compliant ZIP archive using asynchronous `zlib.createDeflateRaw()`,
 * incremental CRC-32 per chunk, and ZIP data descriptors (flag `0x0008` | UTF-8 `0x0800`).
 */
function createZipArchiveStream(entries: readonly ZipStreamEntry[]): Readable {
  const out = new PassThrough();

  const pump = async () => {
    const centralParts: Buffer[] = [];
    let offset = 0;
    let activeSource: Readable | null = null;
    let activeCrcPass: Transform | null = null;
    let activeDeflater: ReturnType<typeof createDeflateRaw> | null = null;
    const destroyActive = () => {
      activeSource?.destroy();
      activeCrcPass?.destroy();
      activeDeflater?.destroy();
      activeSource = null;
      activeCrcPass = null;
      activeDeflater = null;
    };
    out.once('close', destroyActive);

    const streamFlags = ZIP_FLAG_UTF8 | ZIP_FLAG_DATA_DESCRIPTOR;
    for (const entry of entries) {
      if (out.destroyed) return;
      const nameBuf = Buffer.from(entry.name.replace(/^\/+/, ''), 'utf8');
      const localOffset = offset;

      const localHeader = buildZipLocalHeader({
        flags: streamFlags,
        method: 8, // DEFLATE
        crc32: 0, // crc32 in data descriptor
        compressedSize: 0, // compressed size in data descriptor
        uncompressedSize: 0, // uncompressed size in data descriptor
        nameLength: nameBuf.length,
      });

      await writeChunkWithBackpressure(out, localHeader);
      await writeChunkWithBackpressure(out, nameBuf);

      let checksum = 0;
      let uncompressedSize = 0;
      let compressedSize = 0;

      const source: Readable =
        entry.kind === 'file'
          ? createReadStream(entry.absPath)
          : Readable.from(entry.data.length > 0 ? [entry.data] : []);

      const crcPass = new Transform({
        transform(chunk, _encoding, callback) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
          checksum = crc32(buf, checksum);
          uncompressedSize += buf.length;
          callback(null, buf);
        },
      });

      const deflater = createDeflateRaw();
      activeSource = source;
      activeCrcPass = crcPass;
      activeDeflater = deflater;
      const onSourceError = (err: Error) => {
        crcPass.destroy(err);
        deflater.destroy(err);
      };
      source.on('error', onSourceError);
      crcPass.on('error', (err) => deflater.destroy(err));
      source.pipe(crcPass).pipe(deflater);

      try {
        for await (const rawChunk of deflater) {
          if (out.destroyed) {
            destroyActive();
            return;
          }
          const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array);
          compressedSize += buf.length;
          await writeChunkWithBackpressure(out, buf);
        }
      } catch (err) {
        destroyActive();
        throw err;
      } finally {
        activeSource = null;
        activeCrcPass = null;
        activeDeflater = null;
      }

      const descriptor = Buffer.alloc(16);
      descriptor.writeUInt32LE(0x08074b50, 0); // optional data descriptor signature
      descriptor.writeUInt32LE(checksum, 4);
      descriptor.writeUInt32LE(compressedSize, 8);
      descriptor.writeUInt32LE(uncompressedSize, 12);
      await writeChunkWithBackpressure(out, descriptor);

      const centralHeader = buildZipCentralHeader({
        flags: streamFlags,
        method: 8, // DEFLATE
        crc32: checksum,
        compressedSize,
        uncompressedSize,
        nameLength: nameBuf.length,
        localOffset,
      });

      centralParts.push(centralHeader, nameBuf);
      offset += localHeader.length + nameBuf.length + compressedSize + descriptor.length;
    }

    if (out.destroyed) return;
    const centralDir = Buffer.concat(centralParts);
    const eocd = buildZipEndOfCentralDirectory(entries.length, centralDir.length, offset);

    await writeChunkWithBackpressure(out, centralDir);
    await writeChunkWithBackpressure(out, eocd);
    out.end();
  };

  void pump().catch((err) => {
    if (!out.destroyed) {
      out.destroy(err instanceof Error ? err : new Error(String(err)));
    }
  });

  return out;
}

export interface ZipEntryInput {
  name: string;
  data: Buffer;
}

/**
 * Builds a standards-compliant ZIP archive using Node's built-in `zlib.deflateRawSync`.
 */
export function buildZipArchive(entries: readonly ZipEntryInput[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name.replace(/^\/+/, ''), 'utf8');
    const uncompressed = entry.data;
    const compressed = deflateRawSync(uncompressed);
    const useDeflate = compressed.length < uncompressed.length;
    const payload = useDeflate ? compressed : uncompressed;
    const method = useDeflate ? 8 : 0;
    const checksum = crc32(uncompressed);

    const headerFields: ZipHeaderFields = {
      flags: ZIP_FLAG_UTF8,
      method,
      crc32: checksum,
      compressedSize: payload.length,
      uncompressedSize: uncompressed.length,
      nameLength: nameBuf.length,
    };

    const localHeader = buildZipLocalHeader(headerFields);
    localParts.push(localHeader, nameBuf, payload);

    const centralHeader = buildZipCentralHeader({
      ...headerFields,
      localOffset: offset,
    });
    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = buildZipEndOfCentralDirectory(entries.length, centralDir.length, offset);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

const LIB_REF_RE = /(?:\/__hi0_libs\/|\/a\/_libs\/)([A-Za-z0-9._-]+)/g;
const BLOB_REF_RE = /\/_blob\/([a-f0-9]{40})/g;

function collectReferencedLibsAndBlobs(texts: readonly string[]): {
  libs: Set<string>;
  blobs: Set<string>;
} {
  const libs = new Set<string>();
  const blobs = new Set<string>();
  for (const txt of texts) {
    for (const m of txt.matchAll(LIB_REF_RE)) {
      if (m[1]) libs.add(m[1]);
    }
    for (const m of txt.matchAll(BLOB_REF_RE)) {
      if (m[1]) blobs.add(m[1]);
    }
  }
  // Transitively add font binaries referenced by fonts.css
  if (libs.has('fonts.css')) {
    libs.add('inter.woff2');
    libs.add('dm-sans.woff2');
    libs.add('space-grotesk.woff2');
  }
  return { libs, blobs };
}

function depthPrefix(relPath: string): string {
  const depth = relPath.split('/').length - 1;
  return depth > 0 ? '../'.repeat(depth) : './';
}

function buildOfflineReadOnlyDbShim(snapshot: Record<string, Record<string, unknown>>): string {
  const json = JSON.stringify(snapshot).replace(/</g, '\\u003c');
  return `<script data-hi0-offline-export="1">
;(function () {
  var SNAP = ${json};
  function wrapDoc(path) {
    var d = SNAP[path];
    var segs = path.split("/");
    return { exists: Boolean(d), id: segs[segs.length - 1] || "", path: path, data: function () { return d ? JSON.parse(JSON.stringify(d)) : undefined; } };
  }
  var db = {
    doc: function (p) {
      var clean = String(p || "").replace(/^\\/+|\\/+$/g, "");
      return {
        path: clean,
        get: function () { return Promise.resolve(wrapDoc(clean)); },
        set: function (v) { SNAP[clean] = v; return Promise.resolve(wrapDoc(clean)); },
        update: function (v) { SNAP[clean] = Object.assign({}, SNAP[clean] || {}, v); return Promise.resolve(wrapDoc(clean)); },
        delete: function () { delete SNAP[clean]; return Promise.resolve({ deleted: true }); },
        onSnapshot: function (cb) { cb(wrapDoc(clean)); return function () {}; }
      };
    },
    collection: function (col) {
      var clean = String(col || "").replace(/^\\/+|\\/+$/g, "");
      var makeQ = function () {
        return {
          where: makeQ, orderBy: makeQ, limit: makeQ, startAfter: makeQ,
          get: function () {
            var docs = Object.keys(SNAP).filter(function (k) { return k.startsWith(clean + "/") && k.slice(clean.length + 1).indexOf("/") < 0; }).map(wrapDoc);
            return Promise.resolve({ docs: docs, size: docs.length, empty: docs.length === 0 });
          },
          onSnapshot: function (cb) { makeQ().get().then(cb); return function () {}; }
        };
      };
      return Object.assign(makeQ(), { doc: function (id) { return db.doc(clean + "/" + (id || "item")); } });
    }
  };
  var api = Object.freeze({ use: function (cap) { return Promise.resolve(cap === "db" ? db : null); } });
  window.hi0 = window.hi0 || api;
  window.claude = window.claude || api;
})();
</script>`;
}

/**
 * Asynchronously exports an Artifact version as a streaming offline-runnable ZIP archive
 * without blocking the Hub event loop or buffering binary files/blobs in memory.
 */
export async function exportArtifactAsZipStream(
  store: ArtifactStore,
  db: ArtifactDbManager,
  assets: ArtifactAssetManager,
  id: string,
  versionNum?: number,
): Promise<{ filename: string; stream: Readable }> {
  const meta = await store.getAsync(id);
  if (!meta) throw new Error(`Artifact "${id}" not found.`);
  const ver = store.getVersion(meta, versionNum);
  if (!ver) throw new Error('Artifact version not found.');

  const allPaths = [ARTIFACT_PAGE_FILE, ...ver.files];
  type VersionFileLoadResult =
    | { kind: 'text'; rel: string; data: Buffer; scannable: boolean }
    | { kind: 'binary'; rel: string; absPath: string }
    | null;
  const scannableExt = /\.(?:html?|css|m?js|tsx?|jsx?|json|svg)$/i;
  const fileResults: Array<VersionFileLoadResult> = new Array(allPaths.length).fill(null);

  await runWithConcurrency(
    allPaths.map((rel, index) => ({ rel, index })),
    EXPORT_IO_CONCURRENCY,
    async ({ rel, index }) => {
      const isScannableExt = scannableExt.test(rel);
      const isScannableText =
        rel === ARTIFACT_PAGE_FILE ||
        rel === ARTIFACT_REFERENCE_FILE ||
        isScannableExt;
      if (isScannableText) {
        const read = await store.readVersionFileAsync(id, ver.n, rel, meta);
        if (!read.ok) return;
        fileResults[index] = { kind: 'text', rel, data: read.data, scannable: isScannableExt };
      } else {
        const resolved = await store.resolveVersionFileAsync(id, ver.n, rel, meta);
        if (!resolved.ok) return;
        fileResults[index] = { kind: 'binary', rel, absPath: resolved.absPath };
      }
    },
  );

  const textContents: string[] = [];
  const textBufs = new Map<string, Buffer>();
  const binaryPaths = new Map<string, string>();
  const orderedPaths: string[] = [];

  for (const res of fileResults) {
    if (!res) continue;
    orderedPaths.push(res.rel);
    if (res.kind === 'text') {
      textBufs.set(res.rel, res.data);
      if (res.scannable) {
        textContents.push(res.data.toString('utf8'));
      }
    } else {
      binaryPaths.set(res.rel, res.absPath);
    }
  }

  const { libs, blobs } = collectReferencedLibsAndBlobs(textContents);
  const dbSnapshot = db.dumpSnapshot(id);
  const hasDbDocs = Object.keys(dbSnapshot).length > 0;
  const pageRawHtml = textBufs.get(ARTIFACT_PAGE_FILE)?.toString('utf8') ?? '';
  const storedRefMd = textBufs.get(ARTIFACT_REFERENCE_FILE)?.toString('utf8') ?? null;
  const resolvedRef = formatAgentReferenceDocument({
    artifact: meta,
    version: ver,
    rawReference: storedRefMd,
    html: pageRawHtml,
    dbSnapshot,
  });

  const entries: ZipStreamEntry[] = [];

  for (const rel of orderedPaths) {
    if (rel === ARTIFACT_REFERENCE_FILE) {
      continue;
    }
    const rawText = textBufs.get(rel);
    if (rawText !== undefined) {
      if (/\.(?:html?|css|m?js|tsx?|jsx?)$/i.test(rel)) {
        const pref = depthPrefix(rel);
        let txt = rawText
          .toString('utf8')
          .replaceAll(HI0_ARTIFACT_LIBS_PREFIX, `${pref}_libs/`)
          .replaceAll(COMPAT_ARTIFACT_LIBS_PREFIX, `${pref}_libs/`)
          .replaceAll('/_blob/', `${pref}_blobs/`);
        if (rel === ARTIFACT_PAGE_FILE) {
          if (hasDbDocs) {
            const shim = buildOfflineReadOnlyDbShim(dbSnapshot);
            txt = /<head\b[^>]*>/i.test(txt)
              ? txt.replace(/<head\b[^>]*>/i, (m) => `${m}\n${shim}`)
              : `${shim}\n${txt}`;
          }
          txt = injectAgentReferenceMetadataIntoHtml(txt, {
            referenceMd: resolvedRef.markdown,
            referenceHref: `./${ARTIFACT_REFERENCE_FILE}`,
          });
        }
        entries.push({ name: rel, kind: 'buf', data: Buffer.from(txt, 'utf8') });
      } else {
        entries.push({ name: rel, kind: 'buf', data: rawText });
      }
    } else {
      const absPath = binaryPaths.get(rel);
      if (absPath) {
        entries.push({ name: rel, kind: 'file', absPath });
      }
    }
  }

  entries.push({
    name: ARTIFACT_REFERENCE_FILE,
    kind: 'buf',
    data: Buffer.from(resolvedRef.markdown, 'utf8'),
  });

  const libList = Array.from(libs);
  const libEntries: Array<ZipStreamEntry | null> = new Array(libList.length).fill(null);
  const blobList = Array.from(blobs);
  const blobEntries: Array<ZipStreamEntry | null> = new Array(blobList.length).fill(null);

  await Promise.all([
    runWithConcurrency(
      libList.map((libName, index) => ({ libName, index })),
      EXPORT_IO_CONCURRENCY,
      async ({ libName, index }) => {
        const lib = await readArtifactLibAsync(libName, './_libs/');
        if (lib) {
          libEntries[index] = { name: `_libs/${libName}`, kind: 'buf', data: lib.data };
        }
      },
    ),
    runWithConcurrency(
      blobList.map((assetId, index) => ({ assetId, index })),
      EXPORT_IO_CONCURRENCY,
      async ({ assetId, index }) => {
        const resolved = await assets.resolveBlobAsync(assetId, id);
        if (resolved) {
          blobEntries[index] = { name: `_blobs/${assetId}`, kind: 'file', absPath: resolved.absPath };
        }
      },
    ),
  ]);

  for (const entry of libEntries) {
    if (entry) entries.push(entry);
  }
  for (const entry of blobEntries) {
    if (entry) entries.push(entry);
  }

  if (hasDbDocs) {
    entries.push({
      name: 'db-snapshot.json',
      kind: 'buf',
      data: Buffer.from(`${JSON.stringify(dbSnapshot, null, 2)}\n`, 'utf8'),
    });
  }

  const slug = buildArtifactSlug(meta.title, id);

  return {
    filename: `${slug}-v${ver.n}.zip`,
    stream: createZipArchiveStream(entries),
  };
}

/**
 * Buffered async wrapper around `exportArtifactAsZipStream` for callers that need a `Buffer`.
 */
export async function exportArtifactAsZipAsync(
  store: ArtifactStore,
  db: ArtifactDbManager,
  assets: ArtifactAssetManager,
  id: string,
  versionNum?: number,
): Promise<{ filename: string; buffer: Buffer }> {
  const { filename, stream } = await exportArtifactAsZipStream(store, db, assets, id, versionNum);
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }
  return { filename, buffer: Buffer.concat(chunks) };
}

/**
 * Asynchronously exports an Artifact as a self-contained single `.html` file without
 * blocking the Hub event loop with synchronous filesystem reads.
 */
export async function exportArtifactAsStandaloneHtmlAsync(
  store: ArtifactStore,
  db: ArtifactDbManager,
  assets: ArtifactAssetManager,
  id: string,
  versionNum?: number,
): Promise<{ filename: string; html: string }> {
  const meta = await store.getAsync(id);
  if (!meta) throw new Error(`Artifact "${id}" not found.`);
  const ver = store.getVersion(meta, versionNum);
  if (!ver) throw new Error('Artifact version not found.');

  const pageRead = await store.readVersionFileAsync(id, ver.n, ARTIFACT_PAGE_FILE, meta);
  if (!pageRead.ok) throw new Error(pageRead.error);
  const rawPageHtml = pageRead.data.toString('utf8');
  let html = rawPageHtml;

  const scriptRe =
    /<script\b[^>]*\bsrc\s*=\s*["'](?:\/__hi0_libs\/|\/a\/_libs\/)([^"']+)["'][^>]*><\/script>/gi;
  const linkRe =
    /<link\b[^>]*\bhref\s*=\s*["'](?:\/__hi0_libs\/|\/a\/_libs\/)([^"']+\.css)["'][^>]*\/?>/gi;

  // Preload referenced libraries and blobs asynchronously
  const libNames = new Set<string>();
  for (const m of html.matchAll(scriptRe)) {
    if (m[1]) libNames.add(m[1]);
  }
  for (const m of html.matchAll(linkRe)) {
    if (m[1]) libNames.add(m[1]);
  }
  const blobIds = new Set<string>();
  for (const m of html.matchAll(BLOB_REF_RE)) {
    if (m[1]) blobIds.add(m[1]);
  }

  const loadedLibs = new Map<string, Buffer>();
  const loadedBlobs = new Map<string, string>();
  const [, , refRead] = await Promise.all([
    runWithConcurrency(Array.from(libNames), EXPORT_IO_CONCURRENCY, async (libName) => {
      const lib = await readArtifactLibAsync(libName);
      if (lib) loadedLibs.set(libName, lib.data);
    }),
    runWithConcurrency(Array.from(blobIds), EXPORT_IO_CONCURRENCY, async (assetId) => {
      const resolved = await assets.resolveBlobAsync(assetId, id);
      if (!resolved) return;
      try {
        const st = await stat(resolved.absPath);
        if (st.size > 4 * 1024 * 1024) return;
        const raw = await readFile(resolved.absPath);
        if (raw.byteLength > 4 * 1024 * 1024) return;
        loadedBlobs.set(assetId, `data:${resolved.meta.contentType};base64,${raw.toString('base64')}`);
      } catch {
        // Skip unreadable blob
      }
    }),
    store.readVersionFileAsync(id, ver.n, ARTIFACT_REFERENCE_FILE, meta),
  ]);

  // Inline `<script src="/__hi0_libs/foo.js"></script>`
  html = html.replace(scriptRe, (full, libName: string) => {
    const libData = loadedLibs.get(libName);
    if (!libData) return full;
    const safeCode = libData.toString('utf8').replace(/<\/script/gi, '<\\/script');
    return `<script data-inlined-lib="${libName}">${safeCode}</script>`;
  });

  // Inline `<link rel="stylesheet" href="/__hi0_libs/foo.css">`
  html = html.replace(linkRe, (full, libName: string) => {
    const libData = loadedLibs.get(libName);
    if (!libData) return full;
    return `<style data-inlined-css="${libName}">${libData.toString('utf8')}</style>`;
  });

  // Inline referenced `/_blob/<id>` as data URIs
  html = html.replace(BLOB_REF_RE, (full, assetId: string) => loadedBlobs.get(assetId) ?? full);

  const dbSnapshot = db.dumpSnapshot(id);
  if (Object.keys(dbSnapshot).length > 0) {
    const shim = buildOfflineReadOnlyDbShim(dbSnapshot);
    html = /<head\b[^>]*>/i.test(html)
      ? html.replace(/<head\b[^>]*>/i, (m) => `${m}\n${shim}`)
      : `${shim}\n${html}`;
  }

  // Embed privacy-scrubbed Agent Reference Markdown directly inside standalone HTML export
  const resolvedRef = formatAgentReferenceDocument({
    artifact: meta,
    version: ver,
    rawReference: refRead.ok ? refRead.data.toString('utf8') : null,
    html: rawPageHtml,
    dbSnapshot,
  });
  html = injectAgentReferenceMetadataIntoHtml(html, {
    referenceMd: resolvedRef.markdown,
  });

  const slug = buildArtifactSlug(meta.title, id);

  return { filename: `${slug}-v${ver.n}.html`, html };
}
