import { useCallback, useEffect, useRef, useState } from 'react';
import { useI18n } from '../i18n';
import { useLiveAnnouncer } from '../ui/live-announcer';
import { useActionFeedback } from './action-feedback';

export const MAX_CLIPBOARD_IMAGE_BYTES = 16 * 1024 * 1024;
const MAX_CLIPBOARD_IMAGE_DIMENSION = 8192;
const MAX_CLIPBOARD_IMAGE_PIXELS = 33_554_432; // 32M pixels cap against decompression bombs
const SAFE_RASTER_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/bmp',
  'image/avif',
]);

function isWithinImageCanvasBounds(width: number, height: number): boolean {
  return (
    Number.isFinite(width) &&
    Number.isFinite(height) &&
    width > 0 &&
    height > 0 &&
    width <= MAX_CLIPBOARD_IMAGE_DIMENSION &&
    height <= MAX_CLIPBOARD_IMAGE_DIMENSION &&
    width * height <= MAX_CLIPBOARD_IMAGE_PIXELS
  );
}

export type CopyImageToClipboardFailureReason =
  | 'too_large'
  | 'api_unsupported'
  | 'permission_or_gesture_blocked'
  | 'write_failed';

export type CopyImageToClipboardResult =
  | { ok: true }
  | { ok: false; reason: CopyImageToClipboardFailureReason };

export type ConvertImageBlobToPngFailureReason =
  | 'too_large'
  | 'dimensions_exceeded'
  | 'unsupported_format'
  | 'decode_failed';

export type ConvertImageBlobToPngResult =
  | { ok: true; blob: Blob }
  | { ok: false; reason: ConvertImageBlobToPngFailureReason };

function isClipboardPermissionOrGestureError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = 'name' in err && typeof err.name === 'string' ? err.name : '';
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return true;
  }
  const message = 'message' in err && typeof err.message === 'string' ? err.message : '';
  return /notallowederror|securityerror|user gesture|user activation|not focused|permission/i.test(
    message,
  );
}

/**
 * Copy a PNG image blob to the system clipboard using the Async Clipboard API.
 * Never throws or rejects.
 */
export async function copyImageToClipboard(blob: Blob): Promise<CopyImageToClipboardResult> {
  if (!blob || blob.size === 0) {
    return { ok: false, reason: 'write_failed' };
  }
  if (blob.size > MAX_CLIPBOARD_IMAGE_BYTES) {
    return { ok: false, reason: 'too_large' };
  }
  if (
    typeof navigator === 'undefined' ||
    typeof navigator.clipboard?.write !== 'function' ||
    typeof ClipboardItem === 'undefined'
  ) {
    return { ok: false, reason: 'api_unsupported' };
  }
  try {
    const pngBlob =
      blob.type === 'image/png' ? blob : new Blob([blob], { type: 'image/png' });
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
    return { ok: true };
  } catch (err) {
    if (isClipboardPermissionOrGestureError(err)) {
      return { ok: false, reason: 'permission_or_gesture_blocked' };
    }
    return { ok: false, reason: 'write_failed' };
  }
}

/**
 * Extract the first pasted image blob from a browser ClipboardEvent DataTransfer,
 * preferring image/png when multiple image items are present.
 */
export function extractPastedImageBlob(clipboardData: DataTransfer | null): Blob | null {
  if (!clipboardData) return null;
  const items = clipboardData.items;
  if (items && items.length > 0) {
    let fallbackBlob: Blob | null = null;
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (!item || item.kind !== 'file') continue;
      const mime = (item.type || '').split(';', 1)[0].trim().toLowerCase();
      if (!SAFE_RASTER_IMAGE_MIMES.has(mime)) continue;
      const file = item.getAsFile();
      if (!file || file.size === 0) continue;
      if (mime === 'image/png') return file;
      if (!fallbackBlob) fallbackBlob = file;
    }
    if (fallbackBlob) return fallbackBlob;
  }
  const files = clipboardData.files;
  if (files && files.length > 0) {
    let fallbackFile: Blob | null = null;
    for (let i = 0; i < files.length; i += 1) {
      const file = files[i];
      if (!file || file.size === 0) continue;
      const mime = (file.type || '').split(';', 1)[0].trim().toLowerCase();
      if (!SAFE_RASTER_IMAGE_MIMES.has(mime)) continue;
      if (mime === 'image/png') return file;
      if (!fallbackFile) fallbackFile = file;
    }
    if (fallbackFile) return fallbackFile;
  }
  return null;
}

/**
 * Convert a browser image Blob to image/png when it is not already PNG.
 * Returns a typed result object distinguishing size, dimension, format, and decode failures.
 */
export async function convertImageBlobToPng(blob: Blob): Promise<ConvertImageBlobToPngResult> {
  if (!blob || blob.size === 0) {
    return { ok: false, reason: 'decode_failed' };
  }
  if (blob.size > MAX_CLIPBOARD_IMAGE_BYTES * 2) {
    return { ok: false, reason: 'too_large' };
  }
  const normalizedType = blob.type.split(';', 1)[0].trim().toLowerCase();
  if (normalizedType === 'image/png') {
    if (blob.size > MAX_CLIPBOARD_IMAGE_BYTES) {
      return { ok: false, reason: 'too_large' };
    }
    return { ok: true, blob };
  }
  if (normalizedType && !SAFE_RASTER_IMAGE_MIMES.has(normalizedType)) {
    return { ok: false, reason: 'unsupported_format' };
  }
  try {
    if (typeof createImageBitmap === 'function') {
      const bitmap = await createImageBitmap(blob);
      try {
        if (!isWithinImageCanvasBounds(bitmap.width, bitmap.height)) {
          return { ok: false, reason: 'dimensions_exceeded' };
        }
        if (typeof OffscreenCanvas !== 'undefined') {
          const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
          const ctx = canvas.getContext('2d');
          if (!ctx) return { ok: false, reason: 'decode_failed' };
          ctx.drawImage(bitmap, 0, 0);
          const out = await canvas.convertToBlob({ type: 'image/png' });
          if (!out || out.size === 0) return { ok: false, reason: 'decode_failed' };
          if (out.size > MAX_CLIPBOARD_IMAGE_BYTES) return { ok: false, reason: 'too_large' };
          return { ok: true, blob: out };
        }
        if (typeof document !== 'undefined') {
          const canvas = document.createElement('canvas');
          canvas.width = bitmap.width;
          canvas.height = bitmap.height;
          const ctx = canvas.getContext('2d');
          if (!ctx) return { ok: false, reason: 'decode_failed' };
          ctx.drawImage(bitmap, 0, 0);
          const out = await new Promise<Blob | null>((resolve) => {
            canvas.toBlob((result) => resolve(result), 'image/png');
          });
          if (!out || out.size === 0) return { ok: false, reason: 'decode_failed' };
          if (out.size > MAX_CLIPBOARD_IMAGE_BYTES) return { ok: false, reason: 'too_large' };
          return { ok: true, blob: out };
        }
      } finally {
        bitmap.close();
      }
    }
  } catch {
    // Fall through to HTMLImageElement path
  }
  if (
    typeof document === 'undefined' ||
    typeof Image === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function'
  ) {
    return { ok: false, reason: 'decode_failed' };
  }
  const objectUrl = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Failed to decode pasted image'));
      el.src = objectUrl;
    });
    const width = img.naturalWidth || img.width;
    const height = img.naturalHeight || img.height;
    if (!isWithinImageCanvasBounds(width, height)) {
      return { ok: false, reason: 'dimensions_exceeded' };
    }
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return { ok: false, reason: 'decode_failed' };
    ctx.drawImage(img, 0, 0);
    const out = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob((result) => resolve(result), 'image/png');
    });
    if (!out || out.size === 0) return { ok: false, reason: 'decode_failed' };
    if (out.size > MAX_CLIPBOARD_IMAGE_BYTES) return { ok: false, reason: 'too_large' };
    return { ok: true, blob: out };
  } catch {
    return { ok: false, reason: 'decode_failed' };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/**
 * Copy text to the system clipboard.
 * Tries the async Clipboard API first and falls back to a temporary readonly
 * textarea + `document.execCommand('copy')`. Never throws or rejects.
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  if (typeof document === 'undefined' || !document.body) {
    return false;
  }
  const rawActive = document.activeElement as {
    isConnected?: boolean;
    focus?: (options?: { preventScroll?: boolean }) => void;
  } | null;
  const prevActive = typeof rawActive?.focus === 'function' ? rawActive : null;
  let ta: HTMLTextAreaElement | null = null;
  try {
    ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    return Boolean(document.execCommand('copy'));
  } catch {
    return false;
  } finally {
    if (ta && ta.parentNode) {
      try {
        ta.parentNode.removeChild(ta);
      } catch {
        // Ignore cleanup errors
      }
    }
    if (prevActive && prevActive.isConnected !== false) {
      try {
        prevActive.focus?.({ preventScroll: true });
      } catch {
        // Ignore focus restoration errors
      }
    }
  }
}

type CopyFeedbackAnnounceMessage = string | (() => string | null | undefined);

interface UseCopyFeedbackOptions {
  announceMessage?: CopyFeedbackAnnounceMessage;
}

export function useCopyFeedback(
  durationMs = 1600,
  options?: CopyFeedbackAnnounceMessage | UseCopyFeedbackOptions,
): {
  copied: boolean;
  copy: (text: string) => Promise<boolean>;
  reset: () => void;
} {
  const { t } = useI18n();
  const { notifyWarning } = useActionFeedback();
  const { announce } = useLiveAnnouncer();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const announceMessage =
    typeof options === 'string' || typeof options === 'function'
      ? options
      : options?.announceMessage;
  const announceMessageRef = useRef<CopyFeedbackAnnounceMessage | undefined>(announceMessage);
  announceMessageRef.current = announceMessage;

  const reset = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setCopied(false);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const copy = useCallback(
    async (text: string): Promise<boolean> => {
      if (!text) return false;
      const ok = await copyTextToClipboard(text);
      if (!mountedRef.current) return ok;
      if (!ok) {
        notifyWarning(t('feedback.copyFailedTitle'), t('feedback.copyFailedBody'));
        return false;
      }
      setCopied(true);
      const rawMessage =
        typeof announceMessageRef.current === 'function'
          ? announceMessageRef.current()
          : announceMessageRef.current;
      if (rawMessage) {
        announce(rawMessage, { politeness: 'polite' });
      }
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
      }
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        if (mountedRef.current) {
          setCopied(false);
        }
      }, durationMs);
      return true;
    },
    [announce, durationMs, notifyWarning, t],
  );

  return { copied, copy, reset };
}

export function useKeyedCopyFeedback(durationMs = 1500): {
  copiedKeys: Readonly<Record<string, boolean>>;
  copyKey: (key: string, text: string) => Promise<boolean>;
} {
  const { t } = useI18n();
  const { notifyWarning } = useActionFeedback();
  const [copiedKeys, setCopiedKeys] = useState<Record<string, boolean>>({});
  const timersRef = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    const timers = timersRef.current;
    return () => {
      mountedRef.current = false;
      for (const timer of Object.values(timers)) {
        clearTimeout(timer);
      }
    };
  }, []);

  const copyKey = useCallback(
    async (key: string, text: string): Promise<boolean> => {
      if (!text) return false;
      const ok = await copyTextToClipboard(text);
      if (!mountedRef.current) return ok;
      if (!ok) {
        notifyWarning(t('feedback.copyFailedTitle'), t('feedback.copyFailedBody'));
        return false;
      }
      if (timersRef.current[key]) {
        clearTimeout(timersRef.current[key]);
      }
      setCopiedKeys((prev) => ({ ...prev, [key]: true }));
      timersRef.current[key] = setTimeout(() => {
        delete timersRef.current[key];
        if (!mountedRef.current) return;
        setCopiedKeys((prev) => {
          if (!prev[key]) return prev;
          const next = { ...prev };
          delete next[key];
          return next;
        });
      }, durationMs);
      return true;
    },
    [durationMs, notifyWarning, t],
  );

  return { copiedKeys, copyKey };
}
