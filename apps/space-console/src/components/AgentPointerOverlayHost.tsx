import { memo, useEffect, useState, useSyncExternalStore } from 'react';
import type { LiveActivityHighlight } from '../types/activity';
import type { ViewportSize } from '../window-layout';
import { AgentPointerOverlay } from './AgentPointerOverlay';
import {
  computeContainedRect,
  resolveHostBrowserPointerHighlight,
  type HostBrowserViewportSize,
} from './host-browser-helpers';
import {
  observeBrowserViewportBounds,
  observeWaylandTargetBounds,
  type CachedBrowserViewportBounds,
  type CachedWaylandTargetBounds,
  type WlandStageClientLike,
} from './pointer-overlay-bounds';
import {
  hostBrowserCursorStore,
  type HostBrowserCursorStore,
} from '../stores/host-browser-cursor-store';

interface AgentWindowGeometryLike {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface HostBrowserPointerOverlayHostProps {
  isHostBrowserMode: boolean;
  browserVisible: boolean;
  isAgentControl: boolean;
  actionHighlight: LiveActivityHighlight | null;
  targetsNonBrowserWayland: boolean;
  viewportRef: React.RefObject<HTMLDivElement | null>;
  remoteViewport: HostBrowserViewportSize;
  agentLabel?: string;
  agentColor?: string;
  cursorStore?: HostBrowserCursorStore;
}

export interface StagePointerOverlayHostProps {
  actionHighlight: LiveActivityHighlight | null;
  suppressedByBrowserOverlay: boolean;
  stageRef: React.RefObject<HTMLDivElement | null>;
  stageViewport: ViewportSize;
  wlandRef: React.RefObject<WlandStageClientLike | null>;
  agentWindowGeoms: Record<string, AgentWindowGeometryLike>;
}

export const HostBrowserPointerOverlayHost = memo(function HostBrowserPointerOverlayHost({
  isHostBrowserMode,
  browserVisible,
  isAgentControl,
  actionHighlight,
  targetsNonBrowserWayland,
  viewportRef,
  remoteViewport,
  agentLabel,
  agentColor,
  cursorStore = hostBrowserCursorStore,
}: HostBrowserPointerOverlayHostProps) {
  const hostBrowserCursor = useSyncExternalStore(
    cursorStore.subscribe,
    cursorStore.getSnapshot,
    () => null,
  );
  const [cachedBounds, setCachedBounds] = useState<CachedBrowserViewportBounds | null>(null);

  useEffect(() => {
    return () => {
      cursorStore.clear();
    };
  }, [cursorStore]);

  useEffect(() => {
    if (!browserVisible || !isHostBrowserMode) {
      cursorStore.clear();
    }
  }, [browserVisible, isHostBrowserMode, cursorStore]);

  useEffect(() => {
    if (!browserVisible || !isHostBrowserMode) {
      setCachedBounds((prev) => (prev === null ? prev : null));
      return;
    }
    return observeBrowserViewportBounds({
      getViewportEl: () => viewportRef.current,
      onChange: setCachedBounds,
    });
  }, [
    browserVisible,
    isHostBrowserMode,
    viewportRef,
    remoteViewport.width,
    remoteViewport.height,
  ]);

  const highlight = resolveHostBrowserPointerHighlight({
    isHostBrowserMode,
    browserVisible,
    isAgentControl,
    actionHighlight,
    targetsNonBrowserWayland,
    hostBrowserCursor,
    agentLabel,
    agentColor,
  });

  if (!highlight || !cachedBounds) {
    return null;
  }

  const vpW = cachedBounds.viewportWidth;
  const vpH = cachedBounds.viewportHeight;
  const logicalW = remoteViewport.width > 0 ? remoteViewport.width : vpW;
  const logicalH = remoteViewport.height > 0 ? remoteViewport.height : vpH;
  if (vpW <= 0 || vpH <= 0 || logicalW <= 0 || logicalH <= 0) {
    return null;
  }

  const box =
    cachedBounds.canvasBox ??
    (() => {
      const contained = computeContainedRect(vpW, vpH, logicalW, logicalH);
      return {
        left: contained.left,
        top: contained.top,
        width: contained.width,
        height: contained.height,
      };
    })();

  return (
    <div
      style={{
        position: 'absolute',
        left: `${box.left}px`,
        top: `${box.top}px`,
        width: `${box.width}px`,
        height: `${box.height}px`,
        pointerEvents: 'none',
        zIndex: 30,
      }}
    >
      <AgentPointerOverlay
        highlight={highlight}
        win={{ x: 0, y: 0, width: logicalW, height: logicalH }}
      />
    </div>
  );
});

export const StagePointerOverlayHost = memo(function StagePointerOverlayHost({
  actionHighlight,
  suppressedByBrowserOverlay,
  stageRef,
  stageViewport,
  wlandRef,
  agentWindowGeoms,
}: StagePointerOverlayHostProps) {
  const needsWaylandBounds = Boolean(
    actionHighlight &&
      !suppressedByBrowserOverlay &&
      actionHighlight.windowKey !== 'stage',
  );
  const targetKey = actionHighlight?.windowKey ?? null;
  const [cachedWaylandBounds, setCachedWaylandBounds] =
    useState<CachedWaylandTargetBounds | null>(null);

  useEffect(() => {
    if (!needsWaylandBounds) {
      setCachedWaylandBounds((prev) => (prev === null ? prev : null));
      return;
    }
    return observeWaylandTargetBounds({
      getStageEl: () => stageRef.current,
      getWland: () => wlandRef.current,
      targetKey,
      stageViewport,
      onChange: setCachedWaylandBounds,
    });
  }, [
    needsWaylandBounds,
    targetKey,
    actionHighlight?.actionId,
    stageRef,
    wlandRef,
    stageViewport.width,
    stageViewport.height,
  ]);

  if (!actionHighlight || suppressedByBrowserOverlay) {
    return null;
  }

  if (actionHighlight.windowKey === 'stage') {
    const stageW = Math.max(320, stageViewport.width || 1280);
    const stageH = Math.max(240, stageViewport.height || 800);
    return (
      <div
        style={{
          position: 'absolute',
          left: '0px',
          top: '0px',
          width: `${stageW}px`,
          height: `${stageH}px`,
          pointerEvents: 'none',
          zIndex: 4300,
        }}
      >
        <AgentPointerOverlay
          highlight={actionHighlight}
          win={{ x: 0, y: 0, width: 1000, height: 1000 }}
        />
      </div>
    );
  }

  if (!cachedWaylandBounds) {
    return null;
  }

  if (cachedWaylandBounds.kind === 'stage-fallback') {
    return (
      <div
        style={{
          position: 'absolute',
          left: '0px',
          top: '0px',
          width: `${cachedWaylandBounds.width}px`,
          height: `${cachedWaylandBounds.height}px`,
          pointerEvents: 'none',
          zIndex: 4300,
        }}
      >
        <AgentPointerOverlay
          highlight={actionHighlight}
          win={{
            x: 0,
            y: 0,
            width: cachedWaylandBounds.width,
            height: cachedWaylandBounds.height,
          }}
        />
      </div>
    );
  }

  const geom = agentWindowGeoms[cachedWaylandBounds.windowKey];
  const logicalWin = geom
    ? { x: geom.x, y: geom.y, width: geom.width, height: geom.height }
    : cachedWaylandBounds.fallbackLogicalWin;

  return (
    <div
      style={{
        position: 'absolute',
        left: `${cachedWaylandBounds.box.left}px`,
        top: `${cachedWaylandBounds.box.top}px`,
        width: `${cachedWaylandBounds.box.width}px`,
        height: `${cachedWaylandBounds.box.height}px`,
        pointerEvents: 'none',
        zIndex: 4300,
      }}
    >
      <AgentPointerOverlay highlight={actionHighlight} win={logicalWin} />
    </div>
  );
});
