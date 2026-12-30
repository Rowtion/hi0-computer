import { useCallback, useRef, useState } from 'react';
import { useI18n, type MessageKey, type MessageVars } from '../i18n';
import { useActionFeedback } from '../lib/action-feedback';
import { hubMutate } from '../lib/hub-mutation';
import { formatUploadLimit } from '../lib/space-upload';
import type { ManagedPromptImageAttachment } from './useManagedAgent';

export const MAX_IMAGE_ATTACHMENT_BYTES = 20 * 1024 * 1024; // 20 MiB
export const MAX_FILE_ATTACHMENT_BYTES = 100 * 1024 * 1024; // 100 MiB
export const MAX_PENDING_IMAGES = 4;
export const MAX_PENDING_FILES = 6;

export type WorkspaceAttachmentUploadErrorCode =
  | 'file_too_large'
  | 'permission_denied'
  | 'http_error'
  | 'network_error'
  | 'read_error'
  | 'invalid_response';

export type WorkspaceAttachmentUploadResult =
  | { ok: true; path: string }
  | {
      ok: false;
      code: WorkspaceAttachmentUploadErrorCode;
      message: string;
      status?: number;
      maxBytes?: number;
    };

export type PendingAttachmentStatus = 'uploading' | 'ready' | 'error';

export interface PendingImageAttachment {
  id: string;
  mimeType: string;
  data: string;
  previewUrl: string;
  name: string;
  workspacePath?: string;
  status: PendingAttachmentStatus;
  errorCode?: WorkspaceAttachmentUploadErrorCode;
  errorMessage?: string;
  file?: File;
}

export interface PendingWorkspaceFile {
  id: string;
  name: string;
  path: string;
  uploading: boolean;
  status: PendingAttachmentStatus;
  errorCode?: WorkspaceAttachmentUploadErrorCode;
  errorMessage?: string;
  file?: File;
}

type PromptPayloadImageInput = Omit<PendingImageAttachment, 'id' | 'status'> & {
  id?: string;
  status?: PendingAttachmentStatus;
};

type PromptPayloadFileInput = Omit<PendingWorkspaceFile, 'status'> & {
  status?: PendingAttachmentStatus;
};

export interface PlannedWorkspaceAttachments {
  acceptedImages: File[];
  acceptedFiles: File[];
  oversizedImages: File[];
  oversizedFiles: File[];
  excessImages: File[];
  excessFiles: File[];
}

function createAttachmentId(prefix: 'img' | 'file'): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function getFileDisplayName(file: File, fallback: string): string {
  return file.name?.trim() || fallback;
}

export function planIncomingWorkspaceAttachments(
  files: FileList | readonly File[],
  existingCounts: { images: number; files: number },
): PlannedWorkspaceAttachments {
  const all = Array.from(files);
  const acceptedImages: File[] = [];
  const acceptedFiles: File[] = [];
  const oversizedImages: File[] = [];
  const oversizedFiles: File[] = [];
  const excessImages: File[] = [];
  const excessFiles: File[] = [];

  let remainingImages = Math.max(0, MAX_PENDING_IMAGES - existingCounts.images);
  let remainingFiles = Math.max(0, MAX_PENDING_FILES - existingCounts.files);

  for (const file of all) {
    const isImage = typeof file.type === 'string' && file.type.startsWith('image/');
    if (isImage) {
      if (typeof file.size === 'number' && file.size > MAX_IMAGE_ATTACHMENT_BYTES) {
        oversizedImages.push(file);
        continue;
      }
      if (remainingImages <= 0) {
        excessImages.push(file);
        continue;
      }
      remainingImages -= 1;
      acceptedImages.push(file);
    } else {
      if (typeof file.size === 'number' && file.size > MAX_FILE_ATTACHMENT_BYTES) {
        oversizedFiles.push(file);
        continue;
      }
      if (remainingFiles <= 0) {
        excessFiles.push(file);
        continue;
      }
      remainingFiles -= 1;
      acceptedFiles.push(file);
    }
  }

  return {
    acceptedImages,
    acceptedFiles,
    oversizedImages,
    oversizedFiles,
    excessImages,
    excessFiles,
  };
}

/**
 * Upload a single browser `File` into the sandbox `/workspace/input` directory
 * via `POST /api/workspace/input`. Returns a structured result with either the
 * resolved workspace path or a typed error code and user-safe message.
 */
export async function uploadSingleWorkspaceInputFile(
  file: File,
  options?: {
    maxBytes?: number;
    fetchImpl?: typeof fetch;
  },
): Promise<WorkspaceAttachmentUploadResult> {
  const limitBytes = options?.maxBytes ?? MAX_FILE_ATTACHMENT_BYTES;
  if (typeof file.size === 'number' && file.size > limitBytes) {
    return {
      ok: false,
      code: 'file_too_large',
      message: `Exceeds the ${formatUploadLimit(limitBytes)} upload limit.`,
      maxBytes: limitBytes,
    };
  }

  let buf: ArrayBuffer;
  try {
    buf = await file.arrayBuffer();
  } catch {
    return {
      ok: false,
      code: 'read_error',
      message: 'Could not read file.',
    };
  }

  let maxBytes: number | undefined;
  const result = await hubMutate<{ ok?: boolean; file?: { path?: string } }>(
    `/api/workspace/input?name=${encodeURIComponent(file.name || 'file')}`,
    {
      method: 'POST',
      init: {
        headers: { 'Content-Type': 'application/octet-stream' },
        body: buf,
      },
      fetchImpl: options?.fetchImpl,
      validate: (d) =>
        Boolean(
          d &&
            typeof d === 'object' &&
            (d as { ok?: unknown }).ok &&
            typeof (d as { file?: { path?: unknown } }).file?.path === 'string',
        ),
      onErrorPayload: (record) => {
        if (typeof record?.maxBytes === 'number') {
          maxBytes = record.maxBytes;
        }
      },
    },
  );

  if (result.ok) {
    return { ok: true, path: result.data.file!.path! };
  }

  if (result.status === 0) {
    return {
      ok: false,
      code: 'network_error',
      message: 'Network error during upload.',
    };
  }

  if (result.status === 413) {
    return {
      ok: false,
      code: 'file_too_large',
      status: result.status,
      maxBytes: maxBytes ?? limitBytes,
      message: `Exceeds the ${formatUploadLimit(maxBytes ?? limitBytes)} upload limit.`,
    };
  }
  if (result.status === 401 || result.status === 403) {
    return {
      ok: false,
      code: 'permission_denied',
      status: result.status,
      message: 'Upload permission denied.',
    };
  }
  if (result.status < 200 || result.status >= 300) {
    return {
      ok: false,
      code: 'http_error',
      status: result.status,
      message: `Upload failed (HTTP ${result.status}).`,
    };
  }
  return {
    ok: false,
    code: 'invalid_response',
    status: result.status,
    message: 'Upload failed. Please retry.',
  };
}

export function buildPromptPayloadWithAttachments(input: {
  text: string;
  images: readonly PromptPayloadImageInput[];
  files: readonly PromptPayloadFileInput[];
  imageFallbackText: string;
  fileFallbackText: string;
}): {
  text: string;
  images: ManagedPromptImageAttachment[];
} | null {
  const hasBlockedImage = input.images.some(
    (img) => img.status === 'uploading' || img.status === 'error',
  );
  const hasBlockedFile = input.files.some(
    (file) => file.uploading || file.status === 'uploading' || file.status === 'error',
  );
  if (hasBlockedImage || hasBlockedFile) {
    return null;
  }

  const readyFiles = input.files.filter((f) => !f.uploading && f.status !== 'error');
  const trimmed = input.text.trim();
  if (!trimmed && input.images.length === 0 && readyFiles.length === 0) {
    return null;
  }

  const images = input.images.map(({ mimeType, data }) => ({ mimeType, data }));
  const attachedPaths = [
    ...readyFiles.map((f) => f.path),
    ...input.images.map((img) => img.workspacePath).filter((p): p is string => Boolean(p)),
  ];
  const baseText =
    trimmed || (images.length > 0 ? input.imageFallbackText : input.fileFallbackText);
  const finalText =
    attachedPaths.length > 0
      ? `${baseText}\n\n[Workspace input files: ${attachedPaths.join(', ')}]`
      : baseText;

  return { text: finalText, images };
}

export function shouldOrbDockHandleDragTarget(target: EventTarget | null): boolean {
  if (!target || typeof (target as unknown as { closest?: unknown }).closest !== 'function') {
    return true;
  }
  const el = target as unknown as { closest: (selector: string) => unknown };
  if (el.closest('.hi0-spirit-dock, .hi0-orb-dock')) {
    return true;
  }
  if (el.closest('.hi0-live-stage, .hi0-msess__composer')) {
    return false;
  }
  return true;
}

export function openWorkspaceFilePicker(onFiles: (files: FileList) => void): void {
  if (typeof document === 'undefined') return;
  const input = document.createElement('input');
  input.type = 'file';
  input.multiple = true;
  input.onchange = () => {
    if (input.files && input.files.length > 0) {
      onFiles(input.files);
    }
  };
  input.click();
}

function formatLocalizedUploadFailure(
  result: Extract<WorkspaceAttachmentUploadResult, { ok: false }>,
  t: (key: MessageKey, vars?: MessageVars) => string,
  fallbackLimitBytes: number,
): string {
  switch (result.code) {
    case 'file_too_large':
      return t('managed.attachment.error.fileTooLarge', {
        limit: formatUploadLimit(result.maxBytes ?? fallbackLimitBytes),
      });
    case 'permission_denied':
      return t('managed.attachment.error.permissionDenied');
    case 'network_error':
      return t('managed.attachment.error.network');
    case 'read_error':
      return t('managed.attachment.error.read');
    case 'http_error':
      return result.status
        ? t('managed.attachment.error.http', { status: result.status })
        : t('managed.attachment.error.unknown');
    default:
      return t('managed.attachment.error.unknown');
  }
}

export function useWorkspaceAttachments() {
  const { t } = useI18n();
  const { notifyWarning } = useActionFeedback();
  const [pendingImages, setPendingImages] = useState<PendingImageAttachment[]>([]);
  const [pendingFiles, setPendingFiles] = useState<PendingWorkspaceFile[]>([]);
  const pendingImagesRef = useRef<PendingImageAttachment[]>(pendingImages);
  const pendingFilesRef = useRef<PendingWorkspaceFile[]>(pendingFiles);

  const commitImages = useCallback(
    (updater: (prev: PendingImageAttachment[]) => PendingImageAttachment[]) => {
      setPendingImages((prev) => {
        const next = updater(prev);
        pendingImagesRef.current = next;
        return next;
      });
    },
    [],
  );

  const commitFiles = useCallback(
    (updater: (prev: PendingWorkspaceFile[]) => PendingWorkspaceFile[]) => {
      setPendingFiles((prev) => {
        const next = updater(prev);
        pendingFilesRef.current = next;
        return next;
      });
    },
    [],
  );

  const uploadImageEntry = useCallback(
    (id: string, file: File, existingData?: { data: string; previewUrl: string }) => {
      const displayName = getFileDisplayName(file, 'image.png');

      const startNetworkUpload = () => {
        void uploadSingleWorkspaceInputFile(file, { maxBytes: MAX_IMAGE_ATTACHMENT_BYTES }).then(
          (res) => {
            if (res.ok) {
              commitImages((prev) =>
                prev.map((item) =>
                  item.id === id
                    ? {
                        ...item,
                        workspacePath: res.path,
                        status: 'ready',
                        errorCode: undefined,
                        errorMessage: undefined,
                      }
                    : item,
                ),
              );
              return;
            }
            const errorMessage = formatLocalizedUploadFailure(res, t, MAX_IMAGE_ATTACHMENT_BYTES);
            commitImages((prev) =>
              prev.map((item) =>
                item.id === id
                  ? {
                      ...item,
                      status: 'error',
                      errorCode: res.code,
                      errorMessage,
                    }
                  : item,
              ),
            );
          },
        );
      };

      if (existingData?.data && existingData.previewUrl) {
        startNetworkUpload();
        return;
      }

      const failRead = () => {
        const readError = t('managed.attachment.error.read');
        commitImages((prev) =>
          prev.map((item) =>
            item.id === id
              ? {
                  ...item,
                  status: 'error',
                  errorCode: 'read_error',
                  errorMessage: readError,
                }
              : item,
          ),
        );
        notifyWarning(
          t('managed.attachment.skippedTitle'),
          t('managed.attachment.readFailed', { name: displayName }),
        );
      };

      const reader = new FileReader();
      reader.onerror = failRead;
      reader.onabort = failRead;
      reader.onload = () => {
        const result = typeof reader.result === 'string' ? reader.result : '';
        const commaIdx = result.indexOf(',');
        const base64 = commaIdx >= 0 ? result.slice(commaIdx + 1) : result;
        if (!base64) {
          failRead();
          return;
        }
        commitImages((prev) =>
          prev.map((item) =>
            item.id === id
              ? {
                  ...item,
                  data: base64,
                  previewUrl: result,
                }
              : item,
          ),
        );
        startNetworkUpload();
      };
      reader.readAsDataURL(file);
    },
    [commitImages, notifyWarning, t],
  );

  const uploadFileEntry = useCallback(
    (id: string, file: File) => {
      void uploadSingleWorkspaceInputFile(file, { maxBytes: MAX_FILE_ATTACHMENT_BYTES }).then(
        (res) => {
          if (res.ok) {
            commitFiles((prev) =>
              prev.map((item) =>
                item.id === id
                  ? {
                      ...item,
                      path: res.path,
                      uploading: false,
                      status: 'ready',
                      errorCode: undefined,
                      errorMessage: undefined,
                    }
                  : item,
              ),
            );
            return;
          }
          const errorMessage = formatLocalizedUploadFailure(res, t, MAX_FILE_ATTACHMENT_BYTES);
          commitFiles((prev) =>
            prev.map((item) =>
              item.id === id
                ? {
                    ...item,
                    uploading: false,
                    status: 'error',
                    errorCode: res.code,
                    errorMessage,
                  }
                : item,
            ),
          );
        },
      );
    },
    [commitFiles, t],
  );

  const ingestFiles = useCallback(
    (files: FileList | File[]): { acceptedCount: number; rejectedCount: number } => {
      const plan = planIncomingWorkspaceAttachments(files, {
        images: pendingImagesRef.current.length,
        files: pendingFilesRef.current.length,
      });

      const title = t('managed.attachment.skippedTitle');
      if (plan.oversizedImages.length > 0) {
        const names = plan.oversizedImages.map((f) => getFileDisplayName(f, 'image.png')).join(', ');
        notifyWarning(
          title,
          t('managed.attachment.imageTooLarge', {
            names,
            limit: formatUploadLimit(MAX_IMAGE_ATTACHMENT_BYTES),
          }),
        );
      }
      if (plan.oversizedFiles.length > 0) {
        const names = plan.oversizedFiles.map((f) => getFileDisplayName(f, 'file')).join(', ');
        notifyWarning(
          title,
          t('managed.attachment.fileTooLarge', {
            names,
            limit: formatUploadLimit(MAX_FILE_ATTACHMENT_BYTES),
          }),
        );
      }
      if (plan.excessImages.length > 0) {
        const names = plan.excessImages.map((f) => getFileDisplayName(f, 'image.png')).join(', ');
        notifyWarning(
          title,
          t('managed.attachment.imageLimitReached', {
            max: MAX_PENDING_IMAGES,
            names,
          }),
        );
      }
      if (plan.excessFiles.length > 0) {
        const names = plan.excessFiles.map((f) => getFileDisplayName(f, 'file')).join(', ');
        notifyWarning(
          title,
          t('managed.attachment.fileLimitReached', {
            max: MAX_PENDING_FILES,
            names,
          }),
        );
      }

      if (plan.acceptedImages.length > 0) {
        const newImageEntries: PendingImageAttachment[] = plan.acceptedImages.map((file) => ({
          id: createAttachmentId('img'),
          mimeType: file.type || 'image/png',
          data: '',
          previewUrl: '',
          name: getFileDisplayName(file, 'image.png'),
          status: 'uploading',
          file,
        }));
        commitImages((prev) => [...prev, ...newImageEntries]);
        for (const entry of newImageEntries) {
          if (entry.file) {
            uploadImageEntry(entry.id, entry.file);
          }
        }
      }

      if (plan.acceptedFiles.length > 0) {
        const newFileEntries: PendingWorkspaceFile[] = plan.acceptedFiles.map((file) => {
          const displayName = getFileDisplayName(file, 'file');
          return {
            id: createAttachmentId('file'),
            name: displayName,
            path: `/workspace/input/${displayName}`,
            uploading: true,
            status: 'uploading',
            file,
          };
        });
        commitFiles((prev) => [...prev, ...newFileEntries]);
        for (const entry of newFileEntries) {
          if (entry.file) {
            uploadFileEntry(entry.id, entry.file);
          }
        }
      }

      return {
        acceptedCount: plan.acceptedImages.length + plan.acceptedFiles.length,
        rejectedCount:
          plan.oversizedImages.length +
          plan.oversizedFiles.length +
          plan.excessImages.length +
          plan.excessFiles.length,
      };
    },
    [commitFiles, commitImages, notifyWarning, t, uploadFileEntry, uploadImageEntry],
  );

  const retryImage = useCallback(
    (idOrIndex: string | number) => {
      const target =
        typeof idOrIndex === 'number'
          ? pendingImagesRef.current[idOrIndex]
          : pendingImagesRef.current.find((item) => item.id === idOrIndex);
      if (!target || target.status === 'uploading' || !target.file) return;
      commitImages((prev) =>
        prev.map((item) =>
          item.id === target.id
            ? {
                ...item,
                status: 'uploading',
                errorCode: undefined,
                errorMessage: undefined,
              }
            : item,
        ),
      );
      uploadImageEntry(
        target.id,
        target.file,
        target.data && target.previewUrl
          ? { data: target.data, previewUrl: target.previewUrl }
          : undefined,
      );
    },
    [commitImages, uploadImageEntry],
  );

  const retryFile = useCallback(
    (id: string) => {
      const target = pendingFilesRef.current.find((item) => item.id === id);
      if (!target || target.uploading || target.status === 'uploading' || !target.file) return;
      commitFiles((prev) =>
        prev.map((item) =>
          item.id === id
            ? {
                ...item,
                uploading: true,
                status: 'uploading',
                errorCode: undefined,
                errorMessage: undefined,
              }
            : item,
        ),
      );
      uploadFileEntry(id, target.file);
    },
    [commitFiles, uploadFileEntry],
  );

  const removeImage = useCallback(
    (idOrIndex: string | number) => {
      commitImages((prev) =>
        typeof idOrIndex === 'number'
          ? prev.filter((_, idx) => idx !== idOrIndex)
          : prev.filter((item) => item.id !== idOrIndex),
      );
    },
    [commitImages],
  );

  const removeFile = useCallback(
    (id: string) => {
      commitFiles((prev) => prev.filter((item) => item.id !== id));
    },
    [commitFiles],
  );

  const clearAttachments = useCallback(() => {
    commitImages(() => []);
    commitFiles(() => []);
  }, [commitFiles, commitImages]);

  const hasUploadingFiles =
    pendingImages.some((img) => img.status === 'uploading') ||
    pendingFiles.some((f) => f.uploading || f.status === 'uploading');

  const failedAttachmentNames = [
    ...pendingImages.filter((img) => img.status === 'error').map((img) => img.name),
    ...pendingFiles.filter((f) => f.status === 'error').map((f) => f.name),
  ];

  const hasFailedAttachments = failedAttachmentNames.length > 0;

  return {
    pendingImages,
    pendingFiles,
    hasUploadingFiles,
    hasFailedAttachments,
    failedAttachmentNames,
    ingestFiles,
    retryImage,
    retryFile,
    removeImage,
    removeFile,
    clearAttachments,
  };
}
