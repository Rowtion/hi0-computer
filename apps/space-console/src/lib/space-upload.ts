import { hubMutate } from './hub-mutation';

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

export async function uploadSpaceFile(
  file: File,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<{ ok: true; file: SpaceUploadedFile } | { ok: false; failure: SpaceUploadFailure }> {
  const filename = file.name?.trim() || 'upload';
  let errorRecord: Record<string, unknown> | null = null;
  const result = await hubMutate<{
    ok?: boolean;
    name?: string;
    relPath?: string;
    path?: string;
    size?: number;
    byteLength?: number;
  }>(`/api/space/upload?filename=${encodeURIComponent(filename)}`, {
    method: 'POST',
    init: {
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Hi0-Filename': encodeURIComponent(filename),
      },
      body: file,
      timeoutMs: 60_000,
    },
    fetchImpl,
    fallbackError: (status) => (status === 0 ? 'Network error during upload.' : `Upload failed (HTTP ${status}).`),
    validate: (d) =>
      Boolean(
        d &&
          typeof d === 'object' &&
          (d as { ok?: unknown }).ok &&
          typeof (d as { path?: unknown }).path === 'string' &&
          typeof (d as { name?: unknown }).name === 'string',
      ),
    onErrorPayload: (record) => {
      errorRecord = record;
    },
  });

  if (result.ok) {
    const data = result.data;
    return {
      ok: true,
      file: {
        name: data.name!,
        relPath: typeof data.relPath === 'string' ? data.relPath : `input/${data.name}`,
        path: data.path!,
        size: typeof data.size === 'number' ? data.size : (data.byteLength ?? file.size),
      },
    };
  }

  if (result.status === 0) {
    return {
      ok: false,
      failure: {
        filename,
        status: 0,
        error: result.error,
      },
    };
  }

  const errData = errorRecord as { maxBytes?: unknown; code?: unknown; error?: unknown } | null;
  const maxBytes = typeof errData?.maxBytes === 'number' ? errData.maxBytes : undefined;
  const fallbackError =
    result.status === 413
      ? maxBytes
        ? `File exceeds the ${formatUploadLimit(maxBytes)} maximum upload size.`
        : 'File exceeds the maximum allowed upload size.'
      : result.status === 401 || result.status === 403
        ? 'Upload permission denied.'
        : `Upload failed (HTTP ${result.status}).`;

  return {
    ok: false,
    failure: {
      filename,
      status: result.status,
      code: typeof errData?.code === 'string' ? errData.code : undefined,
      error: typeof errData?.error === 'string' && errData.error.trim() ? errData.error : fallbackError,
      maxBytes,
    },
  };
}

export async function uploadSpaceFiles(
  files: FileList | readonly File[],
  options?: {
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
    const result = await uploadSpaceFile(file, options?.fetchImpl);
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
