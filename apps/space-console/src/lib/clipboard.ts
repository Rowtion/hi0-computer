import { useCallback, useEffect, useRef, useState } from 'react';
import { useI18n } from '../i18n';
import { useLiveAnnouncer } from '../ui/live-announcer';
import { useActionFeedback } from './action-feedback';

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
