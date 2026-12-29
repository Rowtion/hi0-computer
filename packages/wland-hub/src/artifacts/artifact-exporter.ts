import { createReadStream, readFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { PassThrough, Readable, Transform } from 'node:stream';
import { createDeflateRaw, deflateRawSync } from 'node:zlib';
import type { ArtifactAssetManager } from './artifact-assets.js';
import type { ArtifactDbManager } from './artifact-db.js';
import {
  COMPAT_ARTIFACT_LIBS_PREFIX,
  HI0_ARTIFACT_LIBS_PREFIX,
  readArtifactLib,
  readArtifactLibAsync,
} from './artifact-libs.js';
import {
  ARTIFACT_REFERENCE_FILE,
  buildArtifactSlug,
  formatAgentReferenceDocument,
  injectAgentReferenceMetadataIntoHtml,
} from './artifact-reference.js';
import { ARTIFACT_PAGE_FILE, type ArtifactStore } from './artifact-store.js';

// Pure-Node CRC-32 table for RFC 1952 / ZIP central directory headers (zero external deps)
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32Update(crc: number, buf: Buffer): number {
  let c = crc;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return c;
}

function crc32(buf: Buffer): number {
  return (crc32Update(0xffffffff, buf) ^ 0xffffffff) >>> 0;
}

type ZipStreamEntry =
  | { name: string; kind: 'buf'; data: Buffer }
  | { name: string; kind: 'file'; absPath: string };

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

    for (const entry of entries) {
      if (out.destroyed) return;
      const nameBuf = Buffer.from(entry.name.replace(/^\/+/, ''), 'utf8');
      const localOffset = offset;

      const localHeader = Buffer.alloc(30);
      localHeader.writeUInt32LE(0x04034b50, 0);
      localHeader.writeUInt16LE(20, 4); // version needed
      localHeader.writeUInt16LE(0x0808, 6); // UTF-8 (0x0800) + data descriptor (0x0008)
      localHeader.writeUInt16LE(8, 8); // DEFLATE
      localHeader.writeUInt16LE(0, 10); // mod time
      localHeader.writeUInt16LE(0x5421, 12); // mod date
      localHeader.writeUInt32LE(0, 14); // crc32 in data descriptor
      localHeader.writeUInt32LE(0, 18); // compressed size in data descriptor
      localHeader.writeUInt32LE(0, 22); // uncompressed size in data descriptor
      localHeader.writeUInt16LE(nameBuf.length, 26);
      localHeader.writeUInt16LE(0, 28);

      await writeChunkWithBackpressure(out, localHeader);
      await writeChunkWithBackpressure(out, nameBuf);

      let crcState = 0xffffffff;
      let uncompressedSize = 0;
      let compressedSize = 0;

      const source: Readable =
        entry.kind === 'file'
          ? createReadStream(entry.absPath)
          : Readable.from(entry.data.length > 0 ? [entry.data] : []);

      const crcPass = new Transform({
        transform(chunk, _encoding, callback) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
          crcState = crc32Update(crcState, buf);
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

      const checksum = (crcState ^ 0xffffffff) >>> 0;
      const descriptor = Buffer.alloc(16);
      descriptor.writeUInt32LE(0x08074b50, 0); // optional data descriptor signature
      descriptor.writeUInt32LE(checksum, 4);
      descriptor.writeUInt32LE(compressedSize, 8);
      descriptor.writeUInt32LE(uncompressedSize, 12);
      await writeChunkWithBackpressure(out, descriptor);

      const centralHeader = Buffer.alloc(46);
      centralHeader.writeUInt32LE(0x02014b50, 0);
      centralHeader.writeUInt16LE(20, 4); // version made by
      centralHeader.writeUInt16LE(20, 6); // version needed
      centralHeader.writeUInt16LE(0x0808, 8); // UTF-8 + data descriptor
      centralHeader.writeUInt16LE(8, 10); // DEFLATE
      centralHeader.writeUInt16LE(0, 12); // mod time
      centralHeader.writeUInt16LE(0x5421, 14); // mod date
      centralHeader.writeUInt32LE(checksum, 16);
      centralHeader.writeUInt32LE(compressedSize, 20);
      centralHeader.writeUInt32LE(uncompressedSize, 24);
      centralHeader.writeUInt16LE(nameBuf.length, 28);
      centralHeader.writeUInt16LE(0, 30);
      centralHeader.writeUInt16LE(0, 32);
      centralHeader.writeUInt16LE(0, 34);
      centralHeader.writeUInt16LE(0, 36);
      centralHeader.writeUInt32LE(0, 38);
      centralHeader.writeUInt32LE(localOffset, 42);

      centralParts.push(centralHeader, nameBuf);
      offset += localHeader.length + nameBuf.length + compressedSize + descriptor.length;
    }

    if (out.destroyed) return;
    const centralDir = Buffer.concat(centralParts);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(centralDir.length, 12);
    eocd.writeUInt32LE(offset, 16);
    eocd.writeUInt16LE(0, 20);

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

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10); // mod time
    localHeader.writeUInt16LE(0x5421, 12); // mod date
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(uncompressed.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 flag
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x5421, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(uncompressed.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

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
 * Exports an Artifact version as an offline-runnable ZIP bundle (including all version files,
 * transitively referenced offline libraries rewritten to relative `./_libs/`, uploaded blobs
 * rewritten to `./_blobs/`, and a `db-snapshot.json` + offline DB shim).
 */
export function exportArtifactAsZip(
  store: ArtifactStore,
  db: ArtifactDbManager,
  assets: ArtifactAssetManager,
  id: string,
  versionNum?: number,
): { filename: string; buffer: Buffer } {
  const meta = store.get(id);
  if (!meta) throw new Error(`Artifact "${id}" not found.`);
  const ver = store.getVersion(meta, versionNum);
  if (!ver) throw new Error('Artifact version not found.');

  const allPaths = [ARTIFACT_PAGE_FILE, ...ver.files];
  const fileBufs = new Map<string, Buffer>();
  const textContents: string[] = [];

  for (const rel of allPaths) {
    const read = store.readVersionFile(id, ver.n, rel);
    if (!read.ok) continue;
    fileBufs.set(rel, read.data);
    if (/\.(?:html?|css|m?js|tsx?|jsx?|json|svg)$/i.test(rel)) {
      textContents.push(read.data.toString('utf8'));
    }
  }

  const { libs, blobs } = collectReferencedLibsAndBlobs(textContents);
  const dbSnapshot = db.dumpSnapshot(id);
  const hasDbDocs = Object.keys(dbSnapshot).length > 0;
  const pageRawHtml = fileBufs.get(ARTIFACT_PAGE_FILE)?.toString('utf8') ?? '';
  const storedRefMd = fileBufs.get(ARTIFACT_REFERENCE_FILE)?.toString('utf8') ?? null;
  const resolvedRef = formatAgentReferenceDocument({
    artifact: meta,
    version: ver,
    rawReference: storedRefMd,
    html: pageRawHtml,
    dbSnapshot,
  });
  const entries: ZipEntryInput[] = [];

  for (const [rel, raw] of fileBufs.entries()) {
    if (rel === ARTIFACT_REFERENCE_FILE) {
      // Written canonically below with YAML frontmatter + privacy redaction
      continue;
    }
    if (/\.(?:html?|css|m?js|tsx?|jsx?)$/i.test(rel)) {
      const pref = depthPrefix(rel);
      let txt = raw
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
      entries.push({ name: rel, data: Buffer.from(txt, 'utf8') });
    } else {
      entries.push({ name: rel, data: raw });
    }
  }

  entries.push({
    name: ARTIFACT_REFERENCE_FILE,
    data: Buffer.from(resolvedRef.markdown, 'utf8'),
  });

  for (const libName of libs) {
    const lib = readArtifactLib(libName, './_libs/');
    if (lib) {
      entries.push({ name: `_libs/${libName}`, data: lib.data });
    }
  }

  for (const assetId of blobs) {
    const resolved = assets.resolveBlob(assetId, id);
    if (resolved) {
      entries.push({ name: `_blobs/${assetId}`, data: readFileSync(resolved.absPath) });
    }
  }

  if (hasDbDocs) {
    entries.push({
      name: 'db-snapshot.json',
      data: Buffer.from(`${JSON.stringify(dbSnapshot, null, 2)}\n`, 'utf8'),
    });
  }

  const slug = buildArtifactSlug(meta.title, id);

  return {
    filename: `${slug}-v${ver.n}.zip`,
    buffer: buildZipArchive(entries),
  };
}

/**
 * Exports an Artifact as a self-contained single `.html` file by inlining referenced
 * `/__hi0_libs/*` JS/CSS tags, data-URI blobs, and an offline `db` snapshot shim.
 */
export function exportArtifactAsStandaloneHtml(
  store: ArtifactStore,
  db: ArtifactDbManager,
  assets: ArtifactAssetManager,
  id: string,
  versionNum?: number,
): { filename: string; html: string } {
  const meta = store.get(id);
  if (!meta) throw new Error(`Artifact "${id}" not found.`);
  const ver = store.getVersion(meta, versionNum);
  if (!ver) throw new Error('Artifact version not found.');

  const pageRead = store.readVersionFile(id, ver.n, ARTIFACT_PAGE_FILE);
  if (!pageRead.ok) throw new Error(pageRead.error);
  let html = pageRead.data.toString('utf8');

  // Inline `<script src="/__hi0_libs/foo.js"></script>`
  html = html.replace(
    /<script\b[^>]*\bsrc\s*=\s*["'](?:\/__hi0_libs\/|\/a\/_libs\/)([^"']+)["'][^>]*><\/script>/gi,
    (full, libName: string) => {
      const lib = readArtifactLib(libName);
      if (!lib) return full;
      const safeCode = lib.data.toString('utf8').replace(/<\/script/gi, '<\\/script');
      return `<script data-inlined-lib="${libName}">${safeCode}</script>`;
    },
  );

  // Inline `<link rel="stylesheet" href="/__hi0_libs/foo.css">`
  html = html.replace(
    /<link\b[^>]*\bhref\s*=\s*["'](?:\/__hi0_libs\/|\/a\/_libs\/)([^"']+\.css)["'][^>]*\/?>/gi,
    (full, libName: string) => {
      const lib = readArtifactLib(libName);
      if (!lib) return full;
      return `<style data-inlined-css="${libName}">${lib.data.toString('utf8')}</style>`;
    },
  );

  // Inline referenced `/_blob/<id>` as data URIs
  html = html.replace(BLOB_REF_RE, (full, assetId: string) => {
    const resolved = assets.resolveBlob(assetId, id);
    if (!resolved) return full;
    const raw = readFileSync(resolved.absPath);
    if (raw.byteLength > 4 * 1024 * 1024) return full;
    return `data:${resolved.meta.contentType};base64,${raw.toString('base64')}`;
  });

  const dbSnapshot = db.dumpSnapshot(id);
  if (Object.keys(dbSnapshot).length > 0) {
    const shim = buildOfflineReadOnlyDbShim(dbSnapshot);
    html = /<head\b[^>]*>/i.test(html)
      ? html.replace(/<head\b[^>]*>/i, (m) => `${m}\n${shim}`)
      : `${shim}\n${html}`;
  }

  // Embed privacy-scrubbed Agent Reference Markdown directly inside standalone HTML export
  const refRead = store.readVersionFile(id, ver.n, ARTIFACT_REFERENCE_FILE);
  const resolvedRef = formatAgentReferenceDocument({
    artifact: meta,
    version: ver,
    rawReference: refRead.ok ? refRead.data.toString('utf8') : null,
    html: pageRead.data.toString('utf8'),
    dbSnapshot,
  });
  html = injectAgentReferenceMetadataIntoHtml(html, {
    referenceMd: resolvedRef.markdown,
  });

  const slug = buildArtifactSlug(meta.title, id);

  return { filename: `${slug}-v${ver.n}.html`, html };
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
  const textContents: string[] = [];
  const textBufs = new Map<string, Buffer>();
  const binaryPaths = new Map<string, string>();
  const orderedPaths: string[] = [];

  for (const rel of allPaths) {
    const isScannableText =
      rel === ARTIFACT_PAGE_FILE ||
      rel === ARTIFACT_REFERENCE_FILE ||
      /\.(?:html?|css|m?js|tsx?|jsx?|json|svg)$/i.test(rel);
    if (isScannableText) {
      const read = await store.readVersionFileAsync(id, ver.n, rel, meta);
      if (!read.ok) continue;
      orderedPaths.push(rel);
      textBufs.set(rel, read.data);
      if (/\.(?:html?|css|m?js|tsx?|jsx?|json|svg)$/i.test(rel)) {
        textContents.push(read.data.toString('utf8'));
      }
    } else {
      const resolved = await store.resolveVersionFileAsync(id, ver.n, rel, meta);
      if (!resolved.ok) continue;
      orderedPaths.push(rel);
      binaryPaths.set(rel, resolved.absPath);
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

  for (const libName of libs) {
    const lib = await readArtifactLibAsync(libName, './_libs/');
    if (lib) {
      entries.push({ name: `_libs/${libName}`, kind: 'buf', data: lib.data });
    }
  }

  for (const assetId of blobs) {
    const resolved = await assets.resolveBlobAsync(assetId, id);
    if (resolved) {
      entries.push({ name: `_blobs/${assetId}`, kind: 'file', absPath: resolved.absPath });
    }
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
  const loadedLibs = new Map<string, Buffer>();
  for (const libName of libNames) {
    const lib = await readArtifactLibAsync(libName);
    if (lib) loadedLibs.set(libName, lib.data);
  }

  const blobIds = new Set<string>();
  for (const m of html.matchAll(BLOB_REF_RE)) {
    if (m[1]) blobIds.add(m[1]);
  }
  const loadedBlobs = new Map<string, string>();
  for (const assetId of blobIds) {
    const resolved = await assets.resolveBlobAsync(assetId, id);
    if (!resolved) continue;
    try {
      const st = await stat(resolved.absPath);
      if (st.size > 4 * 1024 * 1024) continue;
      const raw = await readFile(resolved.absPath);
      if (raw.byteLength > 4 * 1024 * 1024) continue;
      loadedBlobs.set(assetId, `data:${resolved.meta.contentType};base64,${raw.toString('base64')}`);
    } catch {
      // Skip unreadable blob
    }
  }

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
  const refRead = await store.readVersionFileAsync(id, ver.n, ARTIFACT_REFERENCE_FILE, meta);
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
