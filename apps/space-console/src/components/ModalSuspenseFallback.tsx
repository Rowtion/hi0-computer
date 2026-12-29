import { useEffect, useState } from 'react';
import { useI18n } from '../i18n';
import './modal-suspense-fallback.css';

export const MODAL_SUSPENSE_DELAY_MS = 150;

export interface ModalSuspenseFallbackProps {
  /** 'modal' renders a centered non-blocking floating pill; 'inline' fills its container; 'fullscreen' paints an immediate opaque canvas backdrop with a delayed pill. */
  variant?: 'modal' | 'inline' | 'fullscreen';
  /** Delay in milliseconds before revealing the indicator to avoid flashing on cached chunks. */
  delayMs?: number;
  /** Optional custom status label (defaults to localized `quickLook.loading`). */
  label?: string;
}

export function ModalSuspenseFallback({
  variant = 'modal',
  delayMs = MODAL_SUSPENSE_DELAY_MS,
  label,
}: ModalSuspenseFallbackProps) {
  const { t } = useI18n();
  const [revealed, setRevealed] = useState(() => delayMs <= 0);

  useEffect(() => {
    if (delayMs <= 0) {
      setRevealed(true);
      return;
    }
    setRevealed(false);
    const timer = window.setTimeout(() => {
      setRevealed(true);
    }, delayMs);
    return () => {
      window.clearTimeout(timer);
    };
  }, [delayMs]);

  if (!revealed && variant !== 'fullscreen') {
    return null;
  }

  const text = label ?? t('quickLook.loading');

  return (
    <div
      className={`hi0-suspense-fallback hi0-suspense-fallback--${variant}`}
      role="status"
      aria-live="polite"
    >
      {variant === 'fullscreen' ? (
        revealed ? (
          <span className="hi0-suspense-fallback__pill">
            <span className="hi0-suspense-fallback__dot" aria-hidden="true" />
            <span>{text}</span>
          </span>
        ) : null
      ) : variant === 'modal' ? (
        <span className="hi0-suspense-fallback__pill">
          <span className="hi0-suspense-fallback__dot" aria-hidden="true" />
          <span>{text}</span>
        </span>
      ) : (
        <span>{text}</span>
      )}
    </div>
  );
}
