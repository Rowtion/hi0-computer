import { Suspense, useEffect, useMemo, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { FolderOpen, History, X } from 'lucide-react';
import type { QuickLookOriginRect } from '../components/SpaceQuickLookOverlay';
import { useI18n } from '../i18n';
import { detectClientHostOs } from '../lib/host-platform';
import { lazyWithReload } from '../lib/lazy-with-reload';
import type {
  LiveActivityEntry,
  LiveActivityHierarchy,
  LiveWorkspaceOutput,
} from '../types/activity';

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
 * Unified Historical Tasks panel (execution stream + per-step Input/Output + Quick Look preview).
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
  /** True when Quick Look or Settings modal sits above the panel (prevents Esc stealing). */
  overlayAboveActive?: boolean;
  onFocus: (id: NativeAppId) => void;
  onMinimize: (id: NativeAppId) => void;
  onClose: (id: NativeAppId) => void;
  onOpenQuickLook: (
    relPath: string,
    siblings?: LiveWorkspaceOutput[],
    originRect?: QuickLookOriginRect | null,
  ) => void;
  onOpenHostFileManager?: () => void;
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
  onOpenHostFileManager,
  onOpenMcpSettings,
  onOpenAgentSettings,
}: NativeAppManagerProps) {
  const { t, locale } = useI18n();
  const reducedMotion = useReducedMotion() ?? false;
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional trigger dependencies to re-run hook when these values change
  const openHostLabel = useMemo(() => {
    const os = detectClientHostOs();
    if (os === 'macos') return t('outputs.host.openFinder');
    if (os === 'windows') return t('outputs.host.openExplorer');
    return t('outputs.host.openFolder');
  }, [t, locale]);
  const [searchSignal, setSearchSignal] = useState(0);

  const st = windows.activity;
  const isOpen = Boolean(st?.open && !st.minimized);
  const initialManagedSessionId =
    st?.targetPath && st.targetPath.startsWith('managed:')
      ? st.targetPath.slice('managed:'.length)
      : null;

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (overlayAboveActive) return;
      if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'f') {
        ev.preventDefault();
        setSearchSignal((s) => s + 1);
        return;
      }
      if (ev.key === 'Escape') {
        ev.preventDefault();
        onClose('activity');
      }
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
          aria-label={t('activity.historyPanel.title')}
          initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.992 }}
          animate={{ opacity: 1, scale: 1 }}
          exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.992 }}
          transition={{ duration: reducedMotion ? 0.1 : 0.18, ease: [0.22, 1, 0.36, 1] }}
        >
          <header className="hi0-act-fullscreen__header">
            <div className="hi0-act-fullscreen__brand">
              <History size={14.5} strokeWidth={1.9} aria-hidden="true" />
              <span>{t('activity.historyPanel.title')}</span>
            </div>

            <div className="hi0-act-fullscreen__actions">
              {onOpenHostFileManager ? (
                <button
                  type="button"
                  className="hi0-act-fullscreen__pill"
                  title={openHostLabel}
                  onClick={onOpenHostFileManager}
                >
                  <FolderOpen size={13.5} aria-hidden="true" />
                  <span>{openHostLabel}</span>
                </button>
              ) : null}

              <button
                type="button"
                className="hi0-act-fullscreen__close"
                aria-label={t('activity.historyPanel.closeAria')}
                title={t('activity.historyPanel.closeAria')}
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
                searchFocusSignal={searchSignal}
                onOpenOutput={(p, siblings, originRect) => onOpenQuickLook(p, siblings, originRect)}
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
