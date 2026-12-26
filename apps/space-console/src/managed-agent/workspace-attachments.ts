import { useCallback, useState } from 'react';
import { hubFetch } from '../lib/hub-auth';
import type { ManagedPromptImageAttachment } from './useManagedAgent';

const MAX_IMAGE_ATTACHMENT_BYTES = 20 * 1024 * 1024; // 20 MiB
const MAX_FILE_ATTACHMENT_BYTES = 100 * 1024 * 1024; // 100 MiB

interface PendingImageAttachment {
  mimeType: string;
  data: string;
  previewUrl: string;
  name: string;
  workspacePath?: string;
}

interface PendingWorkspaceFile {
  id: string;
  name: string;
  path: string;
  uploading: boolean;
}

/**
 * Upload a single browser `File` into the sandbox `/workspace/input` directory
 * via `POST /api/workspace/input`. Returns the resolved workspace path or `null`.
 */
export async function uploadSingleWorkspaceInputFile(file: File): Promise<string | null> {
  if (typeof file.size === 'number' && file.size > MAX_FILE_ATTACHMENT_BYTES) {
    return null;
  }
  try {
    const buf = await file.arrayBuffer();
    const res = await hubFetch(
      `/api/workspace/input?name=${encodeURIComponent(file.name || 'file')}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: buf,
      },
    );
    const data = (await res.json().catch(() => null)) as {
      ok?: boolean;
      file?: { path?: string };
    } | null;
    return res.ok && data?.ok && typeof data.file?.path === 'string' ? data.file.path : null;
  } catch {
    return null;
  }
}

export function buildPromptPayloadWithAttachments(input: {
  text: string;
  images: readonly PendingImageAttachment[];
  files: readonly PendingWorkspaceFile[];
  imageFallbackText: string;
  fileFallbackText: string;
}): {
  text: string;
  images: ManagedPromptImageAttachment[];
} | null {
  const readyFiles = input.files.filter((f) => !f.uploading);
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

export function useWorkspaceAttachments() {
  const [pendingImages, setPendingImages] = useState<PendingImageAttachment[]>([]);
  const [pendingFiles, setPendingFiles] = useState<PendingWorkspaceFile[]>([]);
  const [uploadingImageCount, setUploadingImageCount] = useState(0);

  const ingestFiles = useCallback((files: FileList | File[]) => {
    const all = Array.from(files).slice(0, 6);
    if (all.length === 0) return;

    const imageFiles = all
      .filter((f) => f.type.startsWith('image/') && f.size <= MAX_IMAGE_ATTACHMENT_BYTES)
      .slice(0, 4);
    const otherFiles = all
      .filter((f) => !f.type.startsWith('image/') && f.size <= MAX_FILE_ATTACHMENT_BYTES)
      .slice(0, 6);

    for (const file of imageFiles) {
      setUploadingImageCount((c) => c + 1);
      const finishImageUpload = () => {
        setUploadingImageCount((c) => Math.max(0, c - 1));
      };
      const reader = new FileReader();
      reader.onerror = finishImageUpload;
      reader.onabort = finishImageUpload;
      reader.onload = () => {
        const result = typeof reader.result === 'string' ? reader.result : '';
        const commaIdx = result.indexOf(',');
        const base64 = commaIdx >= 0 ? result.slice(commaIdx + 1) : result;
        if (!base64) {
          finishImageUpload();
          return;
        }
        void uploadSingleWorkspaceInputFile(file)
          .then((wsPath) => {
            setPendingImages((prev) => [
              ...prev.slice(-3),
              {
                mimeType: file.type || 'image/png',
                data: base64,
                previewUrl: result,
                name: file.name || 'image.png',
                ...(wsPath ? { workspacePath: wsPath } : {}),
              },
            ]);
          })
          .finally(finishImageUpload);
      };
      reader.readAsDataURL(file);
    }

    for (const file of otherFiles) {
      const tempId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
      const displayName = file.name || 'file';
      setPendingFiles((prev) => [
        ...prev.slice(-5),
        {
          id: tempId,
          name: displayName,
          path: `/workspace/input/${displayName}`,
          uploading: true,
        },
      ]);
      void uploadSingleWorkspaceInputFile(file).then((wsPath) => {
        if (!wsPath) {
          setPendingFiles((prev) => prev.filter((item) => item.id !== tempId));
          return;
        }
        setPendingFiles((prev) =>
          prev.map((item) =>
            item.id === tempId ? { ...item, path: wsPath, uploading: false } : item,
          ),
        );
      });
    }
  }, []);

  const removeImage = useCallback((index: number) => {
    setPendingImages((prev) => prev.filter((_, idx) => idx !== index));
  }, []);

  const removeFile = useCallback((id: string) => {
    setPendingFiles((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const clearAttachments = useCallback(() => {
    setPendingImages([]);
    setPendingFiles([]);
    setUploadingImageCount(0);
  }, []);

  const hasUploadingFiles = uploadingImageCount > 0 || pendingFiles.some((f) => f.uploading);

  return {
    pendingImages,
    pendingFiles,
    hasUploadingFiles,
    ingestFiles,
    removeImage,
    removeFile,
    clearAttachments,
  };
}
