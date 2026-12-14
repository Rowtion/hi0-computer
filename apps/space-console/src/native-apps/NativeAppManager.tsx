import { Suspense } from 'react';
import { lazyWithReload } from '../lib/lazy-with-reload';
import type {
  LiveActivityEntry,
  LiveActivityHierarchy,
  LiveWorkspaceOutput,
} from '../types/activity';
import { AppIcon } from '../AppIcon';
import type { GuestAppInfo } from '../app-catalog';
import type { RuntimeGpuInfo, RuntimeResourcesInfo } from '../chat/SettingsModal';
import { useI18n, type MessageKey } from '../i18n';
import { Hi0NativeWindow } from './Hi0NativeWindow';

const Hi0ActivityApp = lazyWithReload(() =>
  import('./Hi0ActivityApp').then((m) => ({ default: m.Hi0ActivityApp })),
);
const Hi0FilesApp = lazyWithReload(() =>
  import('./Hi0FilesApp').then((m) => ({ default: m.Hi0FilesApp })),
);

export type NativeAppId = 'files' | 'preview' | 'activity';

export interface NativeAppWindowState {
  id: NativeAppId;
  open: boolean;
  minimized: boolean;
  zIndex: number;
  targetPath?: string | null;
}

const APP_META: Record<
  NativeAppId,
  {
    titleKey: MessageKey;
    iconId: string;
    defaultRect: (vw: number, vh: number) => { x: number; y: number; width: number; height: number };
  }
> = {
  files: {
    titleKey: 'apps.files',
    iconId: 'files',
    defaultRect: (vw, vh) => ({
      x: Math.max(24, Math.round((vw - 980) / 2) - 24),
      y: Math.max(54, Math.round((vh - 640) / 2) - 10),
      width: Math.min(980, vw - 48),
      height: Math.min(640, vh - 136),
    }),
  },
  preview: {
    titleKey: 'apps.preview',
    iconId: 'preview',
    defaultRect: (vw, vh) => ({
      x: Math.max(24, Math.round((vw - 820) / 2) + 18),
      y: Math.max(58, Math.round((vh - 540) / 2) - 10),
      width: Math.min(820, vw - 48),
      height: Math.min(540, vh - 150),
    }),
  },
  activity: {
    titleKey: 'apps.activity',
    iconId: 'activity',
    defaultRect: (vw, vh) => ({
      x: Math.max(20, Math.round((vw - 1080) / 2)),
      y: Math.max(54, Math.round((vh - 660) / 2) - 6),
      width: Math.min(1080, vw - 40),
      height: Math.min(660, vh - 136),
    }),
  },
};

/**
 * Maps runtime app IDs to host-native React apps.
 * Note: Terminal (`foot`) and desktop editors intentionally return `null` so they always launch
 * the real Wayland native applications inside Hi0's unified window chrome.
 */
export function mapRuntimeIdToNativeApp(runtimeAppId: string): NativeAppId | null {
  if (runtimeAppId === 'nautilus' || runtimeAppId === 'files') return 'files';
  if (runtimeAppId === 'eog' || runtimeAppId === 'loupe' || runtimeAppId === 'papers' || runtimeAppId === 'preview') {
    return 'preview';
  }
  if (runtimeAppId === 'activity' || runtimeAppId === '__hi0_activity__') return 'activity';
  return null;
}

export interface NativeAppManagerProps {
  demoMode?: boolean;
  onDemoUnsupported?: (reason?: string) => void;
  windows: Record<NativeAppId, NativeAppWindowState>;
  focusedId: NativeAppId | null;
  apps?: GuestAppInfo[];
  recentOutputs: LiveWorkspaceOutput[];
  activityEntries?: LiveActivityEntry[];
  liveHierarchies?: LiveActivityHierarchy[];
  vmResources?: RuntimeResourcesInfo | null;
  vmGpu?: RuntimeGpuInfo | null;
  resetting?: boolean;
  onResetVm?: () => void;
  agentRevision?: number;
  onAgentChanged?: () => void;
  agentControlActive?: boolean;
  theme?: 'light' | 'dark';
  onThemeChange?: (next: 'light' | 'dark') => void;
  onOpenSettings?: () => void;
  onFocus: (id: NativeAppId) => void;
  onMinimize: (id: NativeAppId) => void;
  onClose: (id: NativeAppId) => void;
  onOpenFileInApp: (
    id: 'preview' | 'files',
    relPath: string,
    siblings?: LiveWorkspaceOutput[],
  ) => void;
  onOpenOutput?: (path: string) => void;
}

export function NativeAppManager({
  demoMode = false,
  windows,
  focusedId,
  recentOutputs,
  activityEntries = [],
  liveHierarchies = [],
  vmResources = null,
  vmGpu = null,
  resetting = false,
  onResetVm,
  agentRevision = 0,
  onAgentChanged,
  agentControlActive = false,
  onFocus,
  onMinimize,
  onClose,
  onOpenFileInApp,
  onOpenOutput,
}: NativeAppManagerProps) {
  const { t } = useI18n();
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800;

  return (
    <>
      {(Object.keys(APP_META) as NativeAppId[]).map((id) => {
        const st = windows[id];
        if (!st?.open || st.minimized) return null;
        // During AGENT_CONTROL, keep the horizontal Agent Stage unobstructed by stepping back
        // non-observability host windows (activity window stays accessible).
        if (agentControlActive && id !== 'activity') return null;
        const meta = APP_META[id];
        const localizedMetaTitle = t(meta.titleKey);
        const icon = (
          <AppIcon app={{ id: meta.iconId, title: localizedMetaTitle, kind: 'builtin', installed: true }} size={18} />
        );
        const resolvedZIndex =
          agentControlActive && id === 'activity'
            ? Math.max(st.zIndex, 4245)
            : st.zIndex;
        return (
          <Hi0NativeWindow
            key={id}
            title={localizedMetaTitle}
            icon={icon}
            focused={focusedId === id}
            zIndex={resolvedZIndex}
            initialRect={meta.defaultRect(vw, vh)}
            onFocus={() => onFocus(id)}
            onMinimize={() => onMinimize(id)}
            onClose={() => onClose(id)}
          >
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
                    background: 'var(--hi0-canvas)',
                  }}
                >
                  {t('quickLook.loading')}
                </div>
              }
            >
              {id === 'files' ? (
                <Hi0FilesApp
                  demoMode={demoMode}
                  initialPath={st.targetPath ?? ''}
                  recentOutputs={recentOutputs}
                  onOpenInPreview={(p, siblings) => onOpenFileInApp('preview', p, siblings)}
                />
              ) : id === 'activity' ? (
                <Hi0ActivityApp
                  entries={activityEntries}
                  liveHierarchies={liveHierarchies}
                  recentOutputs={recentOutputs}
                  resources={vmResources}
                  gpu={vmGpu}
                  demoMode={demoMode}
                  resetting={resetting}
                  onResetVm={onResetVm}
                  agentRevision={agentRevision}
                  onAgentChanged={onAgentChanged}
                  initialTarget={st.targetPath}
                  onOpenOutput={(p) => (onOpenOutput ? onOpenOutput(p) : onOpenFileInApp('preview', p))}
                  onOpenInFiles={(dir) => onOpenFileInApp('files', dir)}
                />
              ) : null}
            </Suspense>
          </Hi0NativeWindow>
        );
      })}
    </>
  );
}
