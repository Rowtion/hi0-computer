import { useEffect, useRef } from 'react';
import { AnimatePresence, m, useReducedMotion } from 'motion/react';
import { X } from 'lucide-react';
import { useI18n } from '../i18n';
import { useActionFeedback } from '../lib/action-feedback';
import { useDocumentTheme } from '../lib/use-document-theme';
import { Button } from '../ui';
import './dynamic-island-morph.css';

interface DesktopToastItem {
  id: string;
  title: string;
  body?: string;
  tone: 'info' | 'success' | 'warning';
  actionLabel?: string;
  onAction?: () => void;
}

export type DesktopToastOffset = 'none' | 'island' | 'handoff' | 'quicklook';

interface DesktopToastOffsetInput {
  settingsOpen: boolean;
  launcherOpen: boolean;
  quickLookOpen: boolean;
  activityFullscreenOpen: boolean;
  confirmUninstallOpen: boolean;
  handoffVisible: boolean;
  folderApprovalVisible: boolean;
  islandVisible: boolean;
  topChromeOverflow?: boolean;
}

export function resolveDesktopToastOffset(
  input: DesktopToastOffsetInput,
): DesktopToastOffset {
  if (input.handoffVisible || input.folderApprovalVisible) {
    return input.topChromeOverflow ? 'quicklook' : 'handoff';
  }
  if (input.launcherOpen || input.confirmUninstallOpen) {
    return 'none';
  }
  if (input.quickLookOpen) {
    return 'quicklook';
  }
  if (input.islandVisible) {
    return input.topChromeOverflow ? 'quicklook' : 'island';
  }
  return 'none';
}

export interface DesktopToastLayerProps {
  toasts: ReadonlyArray<DesktopToastItem>;
  onDismissToast?: (id: string) => void;
  topBarOffset?: DesktopToastOffset;
}

export interface FullscreenExitZoneGuardInput {
  hasFullscreenWindow: boolean;
  settingsOpen: boolean;
  launcherOpen: boolean;
  moodboardOpen?: boolean;
  quickLookOpen: boolean;
  activityOpen: boolean;
  handoffVisible: boolean;
  folderApprovalVisible: boolean;
  setupModalOpen: boolean;
  confirmUninstallOpen: boolean;
}

export function shouldShowFullscreenExitZone(
  input: FullscreenExitZoneGuardInput,
): boolean {
  return (
    input.hasFullscreenWindow &&
    !input.settingsOpen &&
    !input.launcherOpen &&
    !input.moodboardOpen &&
    !input.quickLookOpen &&
    !input.activityOpen &&
    !input.handoffVisible &&
    !input.folderApprovalVisible &&
    !input.setupModalOpen &&
    !input.confirmUninstallOpen
  );
}

export function DesktopToastLayer({
  toasts,
  onDismissToast,
  topBarOffset = 'none',
}: DesktopToastLayerProps) {
  const { t } = useI18n();
  const { setTrayPaused } = useActionFeedback();
  const docTheme = useDocumentTheme();
  const isDark = docTheme === 'dark';
  const reducedMotion = Boolean(useReducedMotion());
  const trayRef = useRef<HTMLDivElement>(null);
  const hoveredRef = useRef(false);
  const focusedRef = useRef(false);

  const syncPaused = () => {
    setTrayPaused(hoveredRef.current || focusedRef.current);
  };

  useEffect(() => {
    if (toasts.length === 0 && (hoveredRef.current || focusedRef.current)) {
      hoveredRef.current = false;
      focusedRef.current = false;
      setTrayPaused(false);
    }
  }, [setTrayPaused, toasts.length]);

  useEffect(() => {
    return () => {
      setTrayPaused(false);
    };
  }, [setTrayPaused]);

  return (
    <div
      ref={trayRef}
      className="hi0-di-toast-tray arc-ui"
      role="region"
      data-hi0-scope={isDark ? 'dark-obsidian' : undefined}
      data-hi0-theme={isDark ? 'dark' : undefined}
      data-offset={topBarOffset}
      aria-live="polite"
      aria-label={t('desktop.notifications.aria')}
      onMouseEnter={() => {
        hoveredRef.current = true;
        syncPaused();
      }}
      onMouseLeave={() => {
        hoveredRef.current = false;
        syncPaused();
      }}
      onFocusCapture={() => {
        focusedRef.current = true;
        syncPaused();
      }}
      onBlurCapture={(ev) => {
        const nextTarget = ev.relatedTarget as Node | null;
        if (nextTarget && ev.currentTarget.contains(nextTarget)) return;
        focusedRef.current = false;
        syncPaused();
      }}
    >
      <AnimatePresence initial={false}>
        {toasts.map((toast, idx) => (
          <m.div
            key={toast.id}
            layout={reducedMotion ? false : 'position'}
            className="hi0-di-toast"
            data-tone={toast.tone}
            initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: -12, scale: 0.94 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: -10, scale: 0.92 }}
            transition={
              reducedMotion
                ? { duration: 0.1 }
                : { type: 'spring', stiffness: 380, damping: 30, mass: 0.78 }
            }
          >
            <span className="hi0-di-toast__dot" data-tone={toast.tone} aria-hidden="true" />
            <div className="hi0-di-toast__copy">
              <strong className="hi0-di-toast__title">{toast.title}</strong>
              {toast.body ? <span className="hi0-di-toast__body">{toast.body}</span> : null}
            </div>
            {toast.actionLabel && toast.onAction ? (
              <Button
                variant="secondary"
                size="sm"
                className="hi0-di-toast__action"
                onClick={() => {
                  toast.onAction?.();
                  onDismissToast?.(toast.id);
                }}
              >
                {toast.actionLabel}
              </Button>
            ) : null}
            {onDismissToast ? (
              <Button
                variant="ghost"
                size="sm"
                iconOnly
                className="hi0-di-micro-btn"
                aria-label={t('notifications.closeAria')}
                onClick={(ev) => {
                  const wasKeyboardFocused = document.activeElement === ev.currentTarget;
                  onDismissToast(toast.id);
                  if (wasKeyboardFocused && trayRef.current) {
                    const buttons = Array.from(
                      trayRef.current.querySelectorAll<HTMLButtonElement>('button.hi0-di-micro-btn'),
                    );
                    const nextBtn = buttons[idx + 1] ?? buttons[idx - 1] ?? null;
                    if (nextBtn) {
                      requestAnimationFrame(() => nextBtn.focus());
                    }
                  }
                }}
              >
                <X size={13} aria-hidden="true" />
              </Button>
            ) : null}
          </m.div>
        ))}
      </AnimatePresence>
    </div>
  );
}
