import { AnimatePresence, m, useReducedMotion } from 'motion/react';
import { X } from 'lucide-react';
import { useI18n } from '../i18n';
import { Badge, Button } from '../ui';
import './dynamic-island-morph.css';

export interface DesktopToastItem {
  id: string;
  title: string;
  body?: string;
  tone: 'info' | 'success' | 'warning';
}

interface DesktopStagedRuntimeUpdateBanner {
  version: string | null;
  restarting: boolean;
  disabled?: boolean;
  onRestart: () => void;
  onDismiss: () => void;
}

export type DesktopToastOffset = 'none' | 'island' | 'handoff';

export interface DesktopToastLayerProps {
  toasts: ReadonlyArray<DesktopToastItem>;
  onDismissToast?: (id: string) => void;
  topBarOffset?: DesktopToastOffset;
  stagedRuntimeUpdate?: DesktopStagedRuntimeUpdateBanner | null;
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
  stagedRuntimeUpdate = null,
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
        {stagedRuntimeUpdate ? (
          <m.div
            key={`staged-runtime-update-${stagedRuntimeUpdate.version ?? 'latest'}`}
            layout={reducedMotion ? false : 'position'}
            className="hi0-di-runtime-pill"
            role="status"
            data-testid="desktop-staged-runtime-pill"
            data-restarting={stagedRuntimeUpdate.restarting ? 'true' : 'false'}
            initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: -12, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: -10, scale: 0.94 }}
            transition={
              reducedMotion
                ? { duration: 0.1 }
                : { type: 'spring', stiffness: 380, damping: 30, mass: 0.78 }
            }
          >
            <div className="hi0-di-runtime-pill__lead">
              <span className="hi0-di-runtime-pill__dot" aria-hidden="true" />
              <div className="hi0-di-runtime-pill__copy">
                <div className="hi0-di-runtime-pill__heading">
                  <strong className="hi0-di-runtime-pill__title">
                    {t('desktop.runtimeUpdate.title')}
                  </strong>
                  {stagedRuntimeUpdate.version ? (
                    <Badge
                      size="sm"
                      tone="info"
                      className="hi0-di-runtime-pill__version"
                    >
                      v{stagedRuntimeUpdate.version}
                    </Badge>
                  ) : null}
                </div>
                <span className="hi0-di-runtime-pill__desc">
                  {stagedRuntimeUpdate.restarting
                    ? t('desktop.runtimeUpdate.applying')
                    : stagedRuntimeUpdate.version
                      ? t('desktop.runtimeUpdate.descVersion', {
                          version: stagedRuntimeUpdate.version,
                        })
                      : t('desktop.runtimeUpdate.descReady')}
                </span>
              </div>
            </div>
            <div className="hi0-di-runtime-pill__actions">
              <Button
                variant="primary"
                size="sm"
                loading={stagedRuntimeUpdate.restarting}
                disabled={stagedRuntimeUpdate.restarting || Boolean(stagedRuntimeUpdate.disabled)}
                onClick={stagedRuntimeUpdate.onRestart}
              >
                {stagedRuntimeUpdate.restarting
                  ? t('desktop.runtimeUpdate.restarting')
                  : t('desktop.runtimeUpdate.restartAction')}
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={stagedRuntimeUpdate.restarting}
                onClick={stagedRuntimeUpdate.onDismiss}
              >
                {t('desktop.runtimeUpdate.laterAction')}
              </Button>
            </div>
          </m.div>
        ) : null}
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
