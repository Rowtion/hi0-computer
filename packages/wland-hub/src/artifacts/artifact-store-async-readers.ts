import { runWithConcurrency } from '../concurrency.js';

const ASYNC_FILE_READ_CONCURRENCY = 8;

interface AsyncReadableVersion {
  n: number;
  files: string[];
  tsxSource?: string;
}

interface AsyncDiffLine {
  kind: 'context' | 'add' | 'del';
  text: string;
}

interface AsyncFileDiff {
  path: string;
  status: 'added' | 'removed' | 'modified' | 'binary';
  lines: AsyncDiffLine[];
  truncated?: boolean;
}

interface AsyncArtifactStoreLike<TMeta, TVersion extends AsyncReadableVersion> {
  getAsync(id: string): Promise<TMeta | null>;
  getVersion(meta: TMeta, n?: number): TVersion | null;
  readVersionFileAsync(
    id: string,
    versionNum: number | undefined,
    relPath: string,
    knownMeta?: TMeta,
  ): Promise<{ ok: true; data: Buffer } | { ok: false; error: string }>;
}

export async function listVersionSourcesAsyncHelper<TMeta, TVersion extends AsyncReadableVersion>(
  store: AsyncArtifactStoreLike<TMeta, TVersion>,
  id: string,
  versionNum: number | undefined,
  knownMeta: TMeta | undefined,
  pageFile: string,
  referenceFile: string,
  isLikelyTextBuffer: (buf: Buffer) => boolean,
  notFound: (message: string) => Error,
): Promise<Array<{ path: string; size: number; isText: boolean; content?: string }>> {
  const meta = knownMeta ?? (await store.getAsync(id));
  if (!meta) throw notFound(`Artifact "${id}" not found.`);
  const ver = store.getVersion(meta, versionNum);
  if (!ver) throw notFound('Version not found.');

  const restFiles = ver.files.filter((f) => f !== ver.tsxSource && f !== referenceFile);
  const hasRefFile = ver.files.includes(referenceFile);
  const orderedAux =
    ver.tsxSource && ver.files.includes(ver.tsxSource)
      ? [
          ver.tsxSource,
          pageFile,
          ...(hasRefFile ? [referenceFile] : []),
          ...restFiles,
        ]
      : [
          pageFile,
          ...(hasRefFile ? [referenceFile] : []),
          ...restFiles,
        ];

  const results = new Array<{ path: string; size: number; isText: boolean; content?: string }>(
    orderedAux.length,
  );
  await runWithConcurrency(
    orderedAux.map((rel, index) => ({ rel, index })),
    ASYNC_FILE_READ_CONCURRENCY,
    async ({ rel, index }) => {
      const read = await store.readVersionFileAsync(id, ver.n, rel, meta);
      if (!read.ok) {
        results[index] = { path: rel, size: 0, isText: false };
        return;
      }
      const isText = isLikelyTextBuffer(read.data) && read.data.byteLength <= 512 * 1024;
      results[index] = {
        path: rel,
        size: read.data.byteLength,
        isText,
        ...(isText ? { content: read.data.toString('utf8') } : {}),
      };
    },
  );
  return results;
}

export async function diffVersionsAsyncHelper<TMeta, TVersion extends AsyncReadableVersion>(
  store: AsyncArtifactStoreLike<TMeta, TVersion>,
  id: string,
  fromVersion: number,
  toVersion: number,
  pageFile: string,
  isLikelyTextBuffer: (buf: Buffer) => boolean,
  diffLines: (
    oldText: string,
    newText: string,
  ) => { lines: AsyncDiffLine[]; truncated: boolean },
  notFound: (message: string) => Error,
): Promise<AsyncFileDiff[]> {
  const meta = await store.getAsync(id);
  if (!meta) throw notFound(`Artifact "${id}" not found.`);
  const vFrom = store.getVersion(meta, fromVersion);
  const vTo = store.getVersion(meta, toVersion);
  if (!vFrom || !vTo) {
    throw notFound('Requested version does not exist.');
  }

  const fromPaths = new Set([pageFile, ...vFrom.files]);
  const toPaths = new Set([pageFile, ...vTo.files]);
  const union = Array.from(new Set([...fromPaths, ...toPaths])).sort();

  const perFile = new Array<AsyncFileDiff | null>(union.length).fill(null);
  await runWithConcurrency(
    union.map((rel, index) => ({ rel, index })),
    ASYNC_FILE_READ_CONCURRENCY,
    async ({ rel, index }) => {
      const [oldRead, newRead] = await Promise.all([
        fromPaths.has(rel) ? store.readVersionFileAsync(id, vFrom.n, rel, meta) : Promise.resolve(null),
        toPaths.has(rel) ? store.readVersionFileAsync(id, vTo.n, rel, meta) : Promise.resolve(null),
      ]);
      const oldBuf = oldRead && oldRead.ok ? oldRead.data : null;
      const newBuf = newRead && newRead.ok ? newRead.data : null;

      if (oldBuf && newBuf && oldBuf.equals(newBuf)) return;
      if ((oldBuf && !isLikelyTextBuffer(oldBuf)) || (newBuf && !isLikelyTextBuffer(newBuf))) {
        perFile[index] = { path: rel, status: 'binary', lines: [] };
        return;
      }

      const oldText = oldBuf ? oldBuf.toString('utf8') : '';
      const newText = newBuf ? newBuf.toString('utf8') : '';
      const { lines, truncated } = diffLines(oldText, newText);
      const status: AsyncFileDiff['status'] = !oldBuf
        ? 'added'
        : !newBuf
          ? 'removed'
          : 'modified';
      perFile[index] = { path: rel, status, lines, ...(truncated ? { truncated: true } : {}) };
    },
  );

  const diffs: AsyncFileDiff[] = [];
  for (const entry of perFile) {
    if (entry) diffs.push(entry);
  }
  return diffs;
}
