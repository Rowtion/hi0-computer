import { useEffect, useRef, type FocusEvent } from 'react';
import { AnimatePresence, m, useReducedMotion } from 'motion/react';
import { X } from 'lucide-react';
import { useI18n } from '../i18n';
import { Button } from '../ui';
import './dynamic-island-morph.css';

export interface DesktopToastItem {
  id: string;
  title: string;
  body?: string;
  tone: 'info' | 'success' | 'warning';
}

export type DesktopToastOffset = 'none' | 'island' | 'handoff';

export interface DesktopToastLayerProps {
  toasts: ReadonlyArray<DesktopToastItem>;
  onDismissToast?: (id: string) => void;
  onPauseToast?: (id: string) => void;
  onResumeToast?: (id: string) => void;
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
  onPauseToast,
  onResumeToast,
  topBarOffset = 'none',
}: DesktopToastLayerProps) {
  const { t } = useI18n();
  const reducedMotion = Boolean(useReducedMotion());
  const hoveredIdsRef = useRef<Set<string>>(new Set());
  const focusedIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    const activeIds = new Set(toasts.map((toast) => toast.id));
    for (const id of hoveredIdsRef.current) {
      if (!activeIds.has(id)) hoveredIdsRef.current.delete(id);
    }
    for (const id of focusedIdsRef.current) {
      if (!activeIds.has(id)) focusedIdsRef.current.delete(id);
    }
  }, [toasts]);

  const handlePointerEnter = (id: string) => {
    hoveredIdsRef.current.add(id);
    onPauseToast?.(id);
  };

  const handlePointerLeave = (id: string) => {
    hoveredIdsRef.current.delete(id);
    if (!focusedIdsRef.current.has(id)) {
      onResumeToast?.(id);
    }
  };

  const handleFocusCapture = (id: string) => {
    focusedIdsRef.current.add(id);
    onPauseToast?.(id);
  };

  const handleBlurCapture = (id: string, event: FocusEvent<HTMLDivElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) {
      return;
    }
    focusedIdsRef.current.delete(id);
    if (!hoveredIdsRef.current.has(id)) {
      onResumeToast?.(id);
    }
  };

  return (
    <div
      className="hi0-di-toast-tray arc-ui"
      role="region"
      data-offset={topBarOffset}
      aria-live="polite"
      aria-label={t('desktop.notifications.aria')}
    >
      <AnimatePresence initial={false}>
        {toasts.map((toast) => (
          <m.div
            key={toast.id}
            layout={reducedMotion ? false : 'position'}
            className="hi0-di-toast"
            data-tone={toast.tone}
            onPointerEnter={() => handlePointerEnter(toast.id)}
            onPointerLeave={() => handlePointerLeave(toast.id)}
            onFocusCapture={() => handleFocusCapture(toast.id)}
            onBlurCapture={(event) => handleBlurCapture(toast.id, event)}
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
            {onDismissToast ? (
              <Button
                variant="ghost"
                size="sm"
                iconOnly
                className="hi0-di-micro-btn"
                aria-label={t('notifications.closeAria')}
                onClick={() => onDismissToast(toast.id)}
              >
                <X size={12} aria-hidden="true" />
              </Button>
            ) : null}
          </m.div>
        ))}
      </AnimatePresence>
    </div>
  );
}
