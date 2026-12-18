import { Suspense, useEffect } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { Activity, Layers, X } from 'lucide-react';
import { lazyWithReload } from '../lib/lazy-with-reload';
import type {
  LiveActivityEntry,
  LiveActivityHierarchy,
  LiveWorkspaceOutput,
} from '../types/activity';
import { useI18n } from '../i18n';

const Hi0ActivityApp = lazyWithReload(() =>
  import('./Hi0ActivityApp').then((m) => ({ default: m.Hi0ActivityApp })),
);

export type NativeAppId = 'activity';

export interface NativeAppWindowState {
  id: NativeAppId;
  open: boolean;
  minimized: boolean;
  zIndex: number;
  targetPath?: string | null;
}

/**
 * Maps runtime app IDs to host-native full-screen React surfaces.
 * Note: Outputs open in `SpaceOutputsBoard`; Activity opens in the matching full-screen matte canvas.
 */
export function mapRuntimeIdToNativeApp(runtimeAppId: string): NativeAppId | null {
  if (runtimeAppId === 'activity' || runtimeAppId === '__hi0_activity__') return 'activity';
  return null;
}

export interface NativeAppManagerProps {
  windows: Record<NativeAppId, NativeAppWindowState>;
  focusedId: NativeAppId | null;
  recentOutputs: LiveWorkspaceOutput[];
  activityEntries?: LiveActivityEntry[];
  liveHierarchies?: LiveActivityHierarchy[];
  agentControlActive?: boolean;
  /** True when Quick Look or Settings modal sits above the Activity canvas (prevents Esc stealing). */
  overlayAboveActive?: boolean;
  onFocus: (id: NativeAppId) => void;
  onMinimize: (id: NativeAppId) => void;
  onClose: (id: NativeAppId) => void;
  onOpenQuickLook: (relPath: string, siblings?: LiveWorkspaceOutput[]) => void;
  onOpenOutputs?: () => void;
  onOpenMcpSettings?: () => void;
  onOpenAgentSettings?: () => void;
}

export function NativeAppManager({
  windows,
  recentOutputs,
  activityEntries = [],
  liveHierarchies = [],
  overlayAboveActive = false,
  onClose,
  onOpenQuickLook,
  onOpenOutputs,
  onOpenMcpSettings,
  onOpenAgentSettings,
}: NativeAppManagerProps) {
  const { t } = useI18n();
  const reducedMotion = useReducedMotion() ?? false;
  const st = windows.activity;
  const isOpen = Boolean(st?.open && !st.minimized);
  const initialManagedSessionId =
    st?.targetPath && st.targetPath.startsWith('managed:')
      ? st.targetPath.slice('managed:'.length)
      : null;

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape' || overlayAboveActive) return;
      ev.preventDefault();
      onClose('activity');
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, overlayAboveActive, onClose]);

  return (
    <AnimatePresence>
      {isOpen ? (
        <motion.div
          key="hi0-activity-fullscreen"
          className="hi0-act-fullscreen"
          role="dialog"
          aria-modal="true"
          aria-label={t('apps.activity')}
          initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.992 }}
          animate={{ opacity: 1, scale: 1 }}
          exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.992 }}
          transition={{ duration: reducedMotion ? 0.1 : 0.18, ease: [0.22, 1, 0.36, 1] }}
        >
          <header className="hi0-act-fullscreen__header">
            <div className="hi0-act-fullscreen__switcher" role="tablist" aria-label={t('apps.activity')}>
              <span className="hi0-act-fullscreen__tab" data-active="true" role="tab" aria-selected="true">
                <Activity size={13.5} strokeWidth={1.9} aria-hidden="true" />
                <span>{t('apps.activity')}</span>
              </span>
              {onOpenOutputs ? (
                <button
                  type="button"
                  role="tab"
                  aria-selected="false"
                  className="hi0-act-fullscreen__tab"
                  data-active="false"
                  onClick={() => {
                    onClose('activity');
                    onOpenOutputs();
                  }}
                >
                  <Layers size={13.5} strokeWidth={1.85} aria-hidden="true" />
                  <span>{t('dock.outputs.title')}</span>
                  {recentOutputs.length > 0 ? (
                    <span className="hi0-act-fullscreen__badge">{recentOutputs.length}</span>
                  ) : null}
                </button>
              ) : null}
            </div>

            <div className="hi0-act-fullscreen__actions">
              <button
                type="button"
                className="hi0-act-fullscreen__close"
                aria-label={t('activity.fullscreen.closeAria')}
                title={t('activity.fullscreen.closeAria')}
                onClick={() => onClose('activity')}
              >
                <X size={16} strokeWidth={1.9} aria-hidden="true" />
              </button>
            </div>
          </header>

          <div className="hi0-act-fullscreen__body">
            <Suspense
              fallback={
                <div
                  role="status"
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    width: '100%',
                    height: '100%',
                    fontSize: 13,
                    color: 'var(--hi0-ink-secondary)',
                    background: 'var(--hi0-chrome)',
                  }}
                >
                  {t('quickLook.loading')}
                </div>
              }
            >
              <Hi0ActivityApp
                entries={activityEntries}
                liveHierarchies={liveHierarchies}
                recentOutputs={recentOutputs}
                initialManagedSessionId={initialManagedSessionId}
                onOpenOutput={(p) => onOpenQuickLook(p)}
                onOpenMcpSettings={onOpenMcpSettings}
                onOpenAgentSettings={onOpenAgentSettings}
              />
            </Suspense>
          </div>
        </motion.div>
      ) : null}
    </AnimatePresence>
  );
}
