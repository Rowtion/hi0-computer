import { hubFetch } from './hub-auth';

export interface SpaceUploadedFile {
  name: string;
  relPath: string;
  path: string;
  size: number;
}

export interface SpaceUploadFailure {
  filename: string;
  status: number;
  code?: string;
  error: string;
  maxBytes?: number;
}

export interface SpaceUploadProgress {
  completed: number;
  total: number;
  currentFile: string;
}

export interface SpaceUploadBatchResult {
  uploaded: SpaceUploadedFile[];
  failed: SpaceUploadFailure[];
}

export function hasDraggedFiles(dataTransfer: DataTransfer | null | undefined): boolean {
  if (!dataTransfer?.types) return false;
  return Array.from(dataTransfer.types).includes('Files');
}

export function formatUploadLimit(maxBytes: number): string {
  if (maxBytes >= 1024 * 1024) {
    const mb = maxBytes / (1024 * 1024);
    return Number.isInteger(mb) ? `${mb} MB` : `${mb.toFixed(1)} MB`;
  }
  if (maxBytes >= 1024) {
    const kb = maxBytes / 1024;
    return Number.isInteger(kb) ? `${kb} KB` : `${kb.toFixed(1)} KB`;
  }
  return `${maxBytes} bytes`;
}

export interface UploadSpaceFileOptions {
  fetchImpl?: typeof fetch;
  /** Optional workspace-relative target directory (e.g. `data/q4-analysis` or `''` for `/workspace`). Defaults to `/workspace/input` when omitted. */
  targetDir?: string;
}

export async function uploadSpaceFile(
  file: File,
  fetchImplOrOptions: typeof fetch | UploadSpaceFileOptions = globalThis.fetch,
): Promise<{ ok: true; file: SpaceUploadedFile } | { ok: false; failure: SpaceUploadFailure }> {
  const fetchImpl =
    typeof fetchImplOrOptions === 'function'
      ? fetchImplOrOptions
      : (fetchImplOrOptions?.fetchImpl ?? globalThis.fetch);
  const targetDir =
    typeof fetchImplOrOptions === 'function' ? undefined : fetchImplOrOptions?.targetDir;
  const filename = file.name?.trim() || 'upload';
  try {
    const query = new URLSearchParams({ filename });
    const headers: Record<string, string> = {
      'Content-Type': 'application/octet-stream',
      'X-Hi0-Filename': encodeURIComponent(filename),
    };
    if (targetDir !== undefined) {
      query.set('dir', targetDir);
      headers['X-Hi0-Target-Dir'] = encodeURIComponent(targetDir);
    }
    const res = await hubFetch(
      `/api/space/upload?${query.toString()}`,
      {
        method: 'POST',
        headers,
        body: file,
        timeoutMs: 60_000,
      },
      fetchImpl,
    );

    const data = (await res.json().catch(() => null)) as {
      ok?: boolean;
      name?: string;
      relPath?: string;
      path?: string;
      size?: number;
      byteLength?: number;
      code?: string;
      error?: string;
      maxBytes?: number;
    } | null;

    if (res.ok && data?.ok && typeof data.path === 'string' && typeof data.name === 'string') {
      return {
        ok: true,
        file: {
          name: data.name,
          relPath: typeof data.relPath === 'string' ? data.relPath : `input/${data.name}`,
          path: data.path,
          size: typeof data.size === 'number' ? data.size : (data.byteLength ?? file.size),
        },
      };
    }

    const maxBytes = typeof data?.maxBytes === 'number' ? data.maxBytes : undefined;
    const fallbackError =
      res.status === 413
        ? maxBytes
          ? `File exceeds the ${formatUploadLimit(maxBytes)} maximum upload size.`
          : 'File exceeds the maximum allowed upload size.'
        : res.status === 401 || res.status === 403
          ? 'Upload permission denied.'
          : `Upload failed (HTTP ${res.status}).`;

    return {
      ok: false,
      failure: {
        filename,
        status: res.status,
        code: typeof data?.code === 'string' ? data.code : undefined,
        error: typeof data?.error === 'string' && data.error.trim() ? data.error : fallbackError,
        maxBytes,
      },
    };
  } catch (err) {
    return {
      ok: false,
      failure: {
        filename,
        status: 0,
        error: err instanceof Error && err.message ? err.message : 'Network error during upload.',
      },
    };
  }
}

export async function uploadSpaceFiles(
  files: FileList | readonly File[],
  options?: {
    targetDir?: string;
    onProgress?: (progress: SpaceUploadProgress) => void;
    fetchImpl?: typeof fetch;
  },
): Promise<SpaceUploadBatchResult> {
  const list = Array.from(files);
  const uploaded: SpaceUploadedFile[] = [];
  const failed: SpaceUploadFailure[] = [];

  for (let i = 0; i < list.length; i += 1) {
    const file = list[i];
    if (!file) continue;
    options?.onProgress?.({
      completed: i,
      total: list.length,
      currentFile: file.name || 'upload',
    });
    const result = await uploadSpaceFile(file, {
      fetchImpl: options?.fetchImpl,
      targetDir: options?.targetDir,
    });
    if (result.ok) {
      uploaded.push(result.file);
    } else {
      failed.push(result.failure);
    }
  }

  if (list.length > 0) {
    options?.onProgress?.({
      completed: list.length,
      total: list.length,
      currentFile: list[list.length - 1]?.name || 'upload',
    });
  }

  return { uploaded, failed };
}
