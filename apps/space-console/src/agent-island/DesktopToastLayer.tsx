import { AnimatePresence, m, useReducedMotion } from 'motion/react';
import { X } from 'lucide-react';
import { useI18n, type MessageKey } from '../i18n';
import { Button, StatusIndicator } from '../ui';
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

const TOAST_TONE_LABEL_KEY: Record<DesktopToastItem['tone'], MessageKey> = {
  info: 'desktop.notifications.tone.info',
  success: 'desktop.notifications.tone.success',
  warning: 'desktop.notifications.tone.warning',
};

export function DesktopToastLayer({
  toasts,
  onDismissToast,
  topBarOffset = 'none',
}: DesktopToastLayerProps) {
  const { t } = useI18n();
  const reducedMotion = Boolean(useReducedMotion());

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
            initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: -12, scale: 0.94 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: -10, scale: 0.92 }}
            transition={
              reducedMotion
                ? { duration: 0.1 }
                : { type: 'spring', stiffness: 380, damping: 30, mass: 0.78 }
            }
          >
            <StatusIndicator
              kind={toast.tone}
              label={t(TOAST_TONE_LABEL_KEY[toast.tone])}
              size={12}
              className="hi0-di-toast__dot"
              data-tone={toast.tone}
            />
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
