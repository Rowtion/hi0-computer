import { useCallback, useEffect, useId, useRef, type ReactNode, type RefObject } from 'react';
import { AnimatePresence, m, useReducedMotion } from 'motion/react';
import { AlertTriangle } from 'lucide-react';
import { Button } from '../components/arc/button/button';
import { OverlayDialog } from '../components/arc/dialog/dialog';
import { motionTokens } from '../components/arc/motion-tokens';
import './destructive-confirm.css';

interface InlineConfirmProps {
  open: boolean;
  title: string;
  description: string;
  cancelLabel: string;
  confirmLabel: string;
  confirmLoadingLabel?: string;
  confirmIcon?: ReactNode;
  confirmDataAction?: string;
  loading?: boolean;
  confirmDisabled?: boolean;
  error?: string | null;
  returnFocusRef?: RefObject<HTMLElement | null>;
  className?: string;
  onCancel: () => void;
  onConfirm: () => void;
}

function restoreFocusTo(
  returnFocusRef?: RefObject<HTMLElement | null>,
  previousFocus?: HTMLElement | null,
): void {
  const target =
    (returnFocusRef?.current && returnFocusRef.current.isConnected
      ? returnFocusRef.current
      : null) ??
    (previousFocus && previousFocus.isConnected ? previousFocus : null);
  target?.focus({ preventScroll: true });
}

/**
 * Tier 1 destructive confirmation primitive for scoped single-item actions.
 * Renders an inline alertdialog strip, focuses Cancel on open so accidental Enter
 * never confirms deletion, supports Escape dismissal with focus restoration, and
 * keeps the strip open with an inline error message if the request fails.
 */
export function InlineConfirm({
  open,
  title,
  description,
  cancelLabel,
  confirmLabel,
  confirmLoadingLabel,
  confirmIcon,
  confirmDataAction,
  loading = false,
  confirmDisabled = false,
  error = null,
  returnFocusRef,
  className,
  onCancel,
  onConfirm,
}: InlineConfirmProps) {
  const reducedMotion = useReducedMotion() ?? false;
  const titleId = useId();
  const descId = useId();
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const loadingRef = useRef(loading);
  loadingRef.current = loading;
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;
  const returnFocusRefLatest = useRef(returnFocusRef);
  returnFocusRefLatest.current = returnFocusRef;

  const dismissAndRestoreFocus = useCallback(() => {
    if (loadingRef.current) return;
    const prev = previousFocusRef.current;
    previousFocusRef.current = null;
    onCancelRef.current();
    restoreFocusTo(returnFocusRefLatest.current, prev);
  }, []);

  useEffect(() => {
    if (!open) return;

    const active = typeof document !== 'undefined' ? document.activeElement : null;
    previousFocusRef.current =
      active instanceof HTMLElement &&
      active !== document.body &&
      active !== document.documentElement
        ? active
        : null;

    let rafId: number | null = null;
    if (cancelBtnRef.current) {
      cancelBtnRef.current.focus({ preventScroll: true });
    } else if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      rafId = window.requestAnimationFrame(() => {
        cancelBtnRef.current?.focus({ preventScroll: true });
      });
    }

    return () => {
      if (rafId !== null && typeof window !== 'undefined') {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [open]);

  useEffect(() => {
    if (!open || typeof window === 'undefined') return;

    const handleKeyDown = (ev: KeyboardEvent) => {
      if (
        ev.key !== 'Escape' ||
        ev.defaultPrevented ||
        ev.isComposing ||
        ev.shiftKey ||
        ev.ctrlKey ||
        ev.altKey ||
        ev.metaKey
      ) {
        return;
      }
      ev.preventDefault();
      ev.stopImmediatePropagation?.();
      dismissAndRestoreFocus();
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [open, dismissAndRestoreFocus]);

  const effectiveConfirmLabel = loading && confirmLoadingLabel ? confirmLoadingLabel : confirmLabel;

  return (
    <AnimatePresence initial={false}>
      {open ? (
        <m.div
          key="inline-confirm"
          className={['hi0-inline-confirm-wrap', className].filter(Boolean).join(' ')}
          role="alertdialog"
          aria-labelledby={titleId}
          aria-describedby={descId}
          data-inline-confirm="true"
          initial={reducedMotion ? { opacity: 0 } : { height: 0, opacity: 0 }}
          animate={reducedMotion ? { opacity: 1 } : { height: 'auto', opacity: 1 }}
          exit={reducedMotion ? { opacity: 0 } : { height: 0, opacity: 0 }}
          transition={
            reducedMotion
              ? { duration: 0 }
              : {
                  height: motionTokens.spring.smooth,
                  opacity: {
                    duration: motionTokens.duration.fast,
                    ease: [...motionTokens.ease.enter],
                  },
                }
          }
        >
          <div className="hi0-inline-confirm">
            <div className="hi0-inline-confirm__head">
              <span className="hi0-inline-confirm__ico" aria-hidden="true">
                <AlertTriangle size={14} />
              </span>
              <div className="hi0-inline-confirm__copy">
                <strong id={titleId} className="hi0-inline-confirm__title">
                  {title}
                </strong>
                <p id={descId} className="hi0-inline-confirm__desc">
                  {description}
                </p>
                {error ? (
                  <p className="hi0-inline-confirm__error" role="alert">
                    {error}
                  </p>
                ) : null}
              </div>
            </div>
            <div className="hi0-inline-confirm__actions">
              <Button
                ref={cancelBtnRef}
                size="sm"
                variant="secondary"
                className="arc-ui"
                disabled={loading}
                data-inline-confirm-cancel="true"
                onClick={dismissAndRestoreFocus}
              >
                {cancelLabel}
              </Button>
              <Button
                size="sm"
                variant="danger"
                className="arc-ui"
                loading={loading}
                disabled={loading || confirmDisabled}
                data-action={confirmDataAction}
                data-inline-confirm-submit="true"
                onClick={() => {
                  if (loading || confirmDisabled) return;
                  onConfirm();
                }}
              >
                {confirmIcon}
                <span>{effectiveConfirmLabel}</span>
              </Button>
            </div>
          </div>
        </m.div>
      ) : null}
    </AnimatePresence>
  );
}

interface ConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: ReactNode;
  children?: ReactNode;
  cancelLabel: string;
  confirmLabel: string;
  confirmLoadingLabel?: string;
  confirmIcon?: ReactNode;
  confirmDataAction?: string;
  confirmDisabled?: boolean;
  loading?: boolean;
  error?: string | null;
  size?: 'default' | 'wide';
  returnFocusRef?: RefObject<HTMLElement | null>;
  onConfirm: () => void;
}

/**
 * Tier 2 destructive confirmation primitive for space-wide resets and uninstalls.
 * Built on OverlayDialog with role="alertdialog", focus trap, initial focus on Cancel,
 * Escape dismissal, and returnFocusRef restoration.
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  cancelLabel,
  confirmLabel,
  confirmLoadingLabel,
  confirmIcon,
  confirmDataAction,
  confirmDisabled = false,
  loading = false,
  error = null,
  size = 'default',
  returnFocusRef,
  onConfirm,
}: ConfirmDialogProps) {
  const reducedMotion = useReducedMotion() ?? false;
  const titleId = useId();
  const descId = useId();
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);

  const effectiveConfirmLabel = loading && confirmLoadingLabel ? confirmLoadingLabel : confirmLabel;

  return (
    <OverlayDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!loading) onOpenChange(nextOpen);
      }}
      role="alertdialog"
      aria-labelledby={titleId}
      aria-describedby={description ? descId : undefined}
      returnFocusRef={returnFocusRef}
      onOpenAutoFocus={(ev) => {
        ev.preventDefault();
        cancelBtnRef.current?.focus({ preventScroll: true });
      }}
      onEscapeKeyDown={(ev) => {
        if (loading) ev.preventDefault();
      }}
      onPointerDownOutside={(ev) => {
        if (loading) ev.preventDefault();
      }}
      asChild
    >
      <m.div
        key="confirm-dialog-overlay"
        className="hi0-confirm-dialog__overlay arc-ui"
        data-confirm-dialog="true"
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        transition={{ duration: reducedMotion ? 0 : motionTokens.duration.fast }}
        onPointerDown={(ev) => {
          if (ev.target === ev.currentTarget && !loading) {
            onOpenChange(false);
          }
        }}
      >
        <m.div
          className={[
            'hi0-confirm-dialog__panel',
            size === 'wide' ? 'hi0-confirm-dialog__panel--wide' : '',
          ]
            .filter(Boolean)
            .join(' ')}
          initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: 8, scale: 0.97 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: 4, scale: 0.98 }}
          transition={
            reducedMotion
              ? { duration: 0 }
              : {
                  default: motionTokens.spring.smooth,
                  opacity: {
                    duration: motionTokens.duration.fast,
                    ease: [...motionTokens.ease.enter],
                  },
                }
          }
        >
          <div className="hi0-confirm-dialog__head">
            <span className="hi0-confirm-dialog__ico" aria-hidden="true">
              <AlertTriangle size={15} />
            </span>
            <div className="hi0-confirm-dialog__copy">
              <strong id={titleId} className="hi0-confirm-dialog__title">
                {title}
              </strong>
              {description ? (
                <p id={descId} className="hi0-confirm-dialog__desc">
                  {description}
                </p>
              ) : null}
            </div>
          </div>

          {children ? <div className="hi0-confirm-dialog__body">{children}</div> : null}

          {error ? (
            <p className="hi0-confirm-dialog__error" role="alert">
              {error}
            </p>
          ) : null}

          <div className="hi0-confirm-dialog__actions">
            <Button
              ref={cancelBtnRef}
              size="sm"
              variant="secondary"
              className="arc-ui"
              disabled={loading}
              data-confirm-dialog-cancel="true"
              onClick={() => {
                if (!loading) onOpenChange(false);
              }}
            >
              {cancelLabel}
            </Button>
            <Button
              size="sm"
              variant="danger"
              className="arc-ui"
              loading={loading}
              disabled={loading || confirmDisabled}
              data-action={confirmDataAction}
              data-confirm-dialog-submit="true"
              onClick={() => {
                if (loading || confirmDisabled) return;
                onConfirm();
              }}
            >
              {confirmIcon}
              <span>{effectiveConfirmLabel}</span>
            </Button>
          </div>
        </m.div>
      </m.div>
    </OverlayDialog>
  );
}
