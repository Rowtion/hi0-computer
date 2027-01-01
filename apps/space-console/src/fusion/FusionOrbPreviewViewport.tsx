import type { ControlState } from '@hi0/protocol';
import { lazy, Suspense } from 'react';
import type { GuestAppInfo } from '../app-catalog';
import type { VmLifecycleState } from '../stores/hub-status-store';

const LazyWlandStage = lazy(() =>
  import('../WlandStage').then((m) => ({ default: m.WlandStage })),
);

const LazyHostBrowserViewport = lazy(() =>
  import('../components/HostBrowserViewport').then((m) => ({ default: m.HostBrowserViewport })),
);

interface FusionOrbPreviewViewportProps {
  waylandReady: boolean;
  vmLifecycleState: VmLifecycleState;
  controlState: ControlState;
  apps: readonly GuestAppInfo[];
  onBrowserTabState: (title: string | null, hasActiveTab: boolean) => void;
}

/**
 * Passive live thumbnail stream rendered inside `FusionLiveViewportCard`.
 * Projects the real full-desktop `WlandStage` (`passivePreview={true}`) scaled 16:10 when the
 * desktop display is ready, and smoothly falls back to `HostBrowserViewport` when only the
 * host browser has an active tab.
 */
export function FusionOrbPreviewViewport({
  waylandReady,
  vmLifecycleState,
  controlState,
  apps,
  onBrowserTabState,
}: FusionOrbPreviewViewportProps) {
  if (waylandReady) {
    return (
      <div className="hi0-fusion-orb-preview-stage" data-testid="fusion-orb-preview-stage">
        <div className="hi0-fusion-orb-preview-stage__inner">
          <Suspense fallback={null}>
            <LazyWlandStage
              waylandReady={waylandReady}
              vmLifecycleState={vmLifecycleState}
              controlState={controlState}
              clientId="fusion-orb-mini-preview"
              apps={apps}
              subscribedSurfaces={undefined}
              passivePreview={true}
            />
          </Suspense>
        </div>
      </div>
    );
  }

  return (
    <Suspense fallback={null}>
      <LazyHostBrowserViewport
        interactive={false}
        passivePreview
        clientId="fusion-mini-preview"
        reconnectWakeKey={controlState}
        onStateChange={(st) => {
          const active = st.tabs?.find((tb) => tb.id === st.activeTabId) ?? st.tabs?.[0];
          onBrowserTabState(active?.title ?? null, Boolean(st.tabs && st.tabs.length > 0));
        }}
      />
    </Suspense>
  );
}
