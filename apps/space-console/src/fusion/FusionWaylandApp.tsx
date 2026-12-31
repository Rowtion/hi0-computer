import './fusion-shell.css';
import { lazy, Suspense, useEffect, useMemo } from 'react';
import { useI18n } from '../i18n';
import { useHubStatusAppSlice, useHubStatusPollingLifecycle } from '../stores/hub-status-store';
import { useFusionControlEvents } from './useFusionControlEvents';

const LazyWlandStage = lazy(() =>
  import('../WlandStage').then((m) => ({ default: m.WlandStage })),
);

interface FusionWaylandAppProps {
  surfaceKey: string;
}

/**
 * Layer 2B of Hi0 Native Fusion (`/?fusion=wayland&surface=<key>`).
 * Hosts a single Linux Wayland GUI app inside its own native macOS/Windows window using
 * BLK-04 per-surface unicast filtering (`?surface=<key>`) so zero cross-window bytes decode.
 */
export function FusionWaylandApp({ surfaceKey }: FusionWaylandAppProps) {
  const { t } = useI18n();
  useHubStatusPollingLifecycle(true);
  const hubStatus = useHubStatusAppSlice();
  const control = useFusionControlEvents({
    clientId: surfaceKey ? `fusion-wl-${surfaceKey}` : 'fusion-wayland',
  });

  const aiActive = control.controlState === 'AGENT_CONTROL' && Boolean(control.agentActivity);
  const subscribedSurfaces = useMemo(
    () => (surfaceKey ? [surfaceKey] : undefined),
    [surfaceKey],
  );

  useEffect(() => {
    const title = surfaceKey || t('fusion.wayland.title');
    document.title = surfaceKey ? `${surfaceKey} — Hi0` : t('fusion.wayland.title');
    window.hi0Native?.fusion?.updateWindowState({
      windowId: surfaceKey ? `wayland:${surfaceKey}` : 'wayland',
      title,
      activeAiControl: aiActive,
    });
  }, [aiActive, surfaceKey, t]);

  return (
    <div
      className="hi0-fusion-native-win"
      data-ai-active={aiActive ? 'true' : 'false'}
      data-testid="fusion-wayland-window"
    >
      <div className="hi0-fusion-native-stage">
        <Suspense fallback={null}>
          <LazyWlandStage
            waylandReady={hubStatus.waylandReady}
            vmLifecycleState={hubStatus.vmLifecycleState}
            controlState={control.controlState}
            clientId={surfaceKey ? `fusion-wl-${surfaceKey}` : 'fusion-wayland'}
            apps={hubStatus.apps}
            subscribedSurfaces={subscribedSurfaces}
            passivePreview={false}
          />
        </Suspense>
      </div>
    </div>
  );
}
