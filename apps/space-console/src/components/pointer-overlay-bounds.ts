import { createRafCoalescer, type RafScheduler, type ViewportSize } from '../window-layout';

interface OverlayBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface LogicalWindowRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CachedBrowserViewportBounds {
  viewportWidth: number;
  viewportHeight: number;
  canvasBox: OverlayBox | null;
}

export type CachedWaylandTargetBounds =
  | {
      kind: 'stage-fallback';
      width: number;
      height: number;
    }
  | {
      kind: 'window';
      windowKey: string;
      box: OverlayBox;
      fallbackLogicalWin: LogicalWindowRect;
    };

interface WlandViewWindowLike {
  key: string;
  element: HTMLElement;
}

export interface WlandStageClientLike {
  view: {
    windows: () => readonly WlandViewWindowLike[];
  };
}

interface ResizeObserverLike {
  observe: (target: Element) => void;
  unobserve: (target: Element) => void;
  disconnect: () => void;
}

interface MutationObserverLike {
  observe: (target: Node, options?: MutationObserverInit) => void;
  disconnect: () => void;
}

export interface BoundsObserverEnv {
  createResizeObserver?: (cb: () => void) => ResizeObserverLike | null;
  createMutationObserver?: (cb: () => void) => MutationObserverLike | null;
  rafScheduler?: RafScheduler;
  addWindowResizeListener?: (cb: () => void) => () => void;
}

function boxesEqual(a: OverlayBox | null, b: OverlayBox | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.left === b.left &&
    a.top === b.top &&
    a.width === b.width &&
    a.height === b.height
  );
}

function browserBoundsEqual(
  a: CachedBrowserViewportBounds | null,
  b: CachedBrowserViewportBounds | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.viewportWidth === b.viewportWidth &&
    a.viewportHeight === b.viewportHeight &&
    boxesEqual(a.canvasBox, b.canvasBox)
  );
}

function logicalRectsEqual(a: LogicalWindowRect, b: LogicalWindowRect): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function waylandBoundsEqual(
  a: CachedWaylandTargetBounds | null,
  b: CachedWaylandTargetBounds | null,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === 'stage-fallback' && b.kind === 'stage-fallback') {
    return a.width === b.width && a.height === b.height;
  }
  if (a.kind === 'window' && b.kind === 'window') {
    return (
      a.windowKey === b.windowKey &&
      boxesEqual(a.box, b.box) &&
      logicalRectsEqual(a.fallbackLogicalWin, b.fallbackLogicalWin)
    );
  }
  return false;
}

function defaultCreateResizeObserver(cb: () => void): ResizeObserverLike | null {
  return typeof ResizeObserver !== 'undefined' ? new ResizeObserver(cb) : null;
}

function defaultCreateMutationObserver(cb: () => void): MutationObserverLike | null {
  return typeof MutationObserver !== 'undefined' ? new MutationObserver(cb) : null;
}

function defaultAddWindowResizeListener(cb: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  window.addEventListener('resize', cb);
  return () => {
    window.removeEventListener('resize', cb);
  };
}

function measureBrowserViewportBounds(
  vpEl: HTMLDivElement | null,
): { bounds: CachedBrowserViewportBounds | null; canvasEl: HTMLCanvasElement | null } {
  if (!vpEl) {
    return { bounds: null, canvasEl: null };
  }
  const viewportWidth = vpEl.clientWidth;
  const viewportHeight = vpEl.clientHeight;
  const canvasEl = vpEl.querySelector<HTMLCanvasElement>('.hi0-host-browser-canvas');
  const canvasBox: OverlayBox | null =
    canvasEl && canvasEl.offsetWidth > 0 && canvasEl.offsetHeight > 0
      ? {
          left: canvasEl.offsetLeft,
          top: canvasEl.offsetTop,
          width: canvasEl.offsetWidth,
          height: canvasEl.offsetHeight,
        }
      : null;
  return {
    bounds: { viewportWidth, viewportHeight, canvasBox },
    canvasEl,
  };
}

function measureWaylandTargetBounds(
  stageEl: HTMLDivElement | null,
  wland: WlandStageClientLike | null,
  targetKey: string | null,
  stageViewport: ViewportSize,
): { bounds: CachedWaylandTargetBounds | null; targetEl: HTMLElement | null } {
  if (!stageEl) {
    return { bounds: null, targetEl: null };
  }
  const allViewWins = wland ? wland.view.windows() : [];
  const targetVw =
    (targetKey ? allViewWins.find((v) => v.key === targetKey) : undefined) ??
    allViewWins.find((v) => v.element.style.display !== 'none');

  if (!targetVw) {
    const stageW = Math.max(320, stageEl.clientWidth || stageViewport.width || 1280);
    const stageH = Math.max(240, stageEl.clientHeight || stageViewport.height || 800);
    return {
      bounds: { kind: 'stage-fallback', width: stageW, height: stageH },
      targetEl: null,
    };
  }

  const stageRect = stageEl.getBoundingClientRect();
  const winRect = targetVw.element.getBoundingClientRect();
  if (winRect.width <= 0 || winRect.height <= 0) {
    return { bounds: null, targetEl: targetVw.element };
  }

  return {
    bounds: {
      kind: 'window',
      windowKey: targetVw.key,
      box: {
        left: Math.round(winRect.left - stageRect.left),
        top: Math.round(winRect.top - stageRect.top),
        width: Math.round(winRect.width),
        height: Math.round(winRect.height),
      },
      fallbackLogicalWin: {
        x: targetVw.element.offsetLeft,
        y: targetVw.element.offsetTop,
        width: targetVw.element.offsetWidth || Math.round(winRect.width),
        height: targetVw.element.offsetHeight || Math.round(winRect.height),
      },
    },
    targetEl: targetVw.element,
  };
}

export function observeBrowserViewportBounds(opts: {
  getViewportEl: () => HTMLDivElement | null;
  onChange: (next: CachedBrowserViewportBounds | null) => void;
  env?: BoundsObserverEnv;
}): () => void {
  const vpEl = opts.getViewportEl();
  if (!vpEl) {
    opts.onChange(null);
    return () => {};
  }

  const createRO = opts.env?.createResizeObserver ?? defaultCreateResizeObserver;
  const createMO = opts.env?.createMutationObserver ?? defaultCreateMutationObserver;
  let lastBounds: CachedBrowserViewportBounds | null = null;
  let hasEmitted = false;
  let observedCanvas: HTMLCanvasElement | null = null;
  let resizeObserver: ResizeObserverLike | null = null;

  const syncBounds = () => {
    const { bounds, canvasEl } = measureBrowserViewportBounds(opts.getViewportEl());
    if (resizeObserver && observedCanvas !== canvasEl) {
      if (observedCanvas) {
        resizeObserver.unobserve(observedCanvas);
      }
      observedCanvas = canvasEl;
      if (observedCanvas) {
        resizeObserver.observe(observedCanvas);
      }
    }
    if (!hasEmitted || !browserBoundsEqual(lastBounds, bounds)) {
      hasEmitted = true;
      lastBounds = bounds;
      opts.onChange(bounds);
    }
  };

  const coalescer = createRafCoalescer<void>(() => {
    syncBounds();
  }, opts.env?.rafScheduler);
  const scheduleSync = () => {
    coalescer.schedule(undefined);
  };

  resizeObserver = createRO(scheduleSync);
  resizeObserver?.observe(vpEl);

  const mutationObserver = createMO(scheduleSync);
  mutationObserver?.observe(vpEl, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['style', 'class'],
  });

  syncBounds();

  return () => {
    coalescer.cancel();
    resizeObserver?.disconnect();
    mutationObserver?.disconnect();
  };
}

export function observeWaylandTargetBounds(opts: {
  getStageEl: () => HTMLDivElement | null;
  getWland: () => WlandStageClientLike | null;
  targetKey: string | null;
  stageViewport: ViewportSize;
  onChange: (next: CachedWaylandTargetBounds | null) => void;
  env?: BoundsObserverEnv;
}): () => void {
  const stageEl = opts.getStageEl();
  if (!stageEl) {
    opts.onChange(null);
    return () => {};
  }

  const createRO = opts.env?.createResizeObserver ?? defaultCreateResizeObserver;
  const createMO = opts.env?.createMutationObserver ?? defaultCreateMutationObserver;
  const addWindowResize = opts.env?.addWindowResizeListener ?? defaultAddWindowResizeListener;
  let lastBounds: CachedWaylandTargetBounds | null = null;
  let hasEmitted = false;
  let observedTarget: HTMLElement | null = null;
  let resizeObserver: ResizeObserverLike | null = null;
  let mutationObserver: MutationObserverLike | null = null;

  const syncTargetBounds = () => {
    const { bounds, targetEl } = measureWaylandTargetBounds(
      opts.getStageEl(),
      opts.getWland(),
      opts.targetKey,
      opts.stageViewport,
    );
    if (observedTarget !== targetEl) {
      if (observedTarget && resizeObserver) {
        resizeObserver.unobserve(observedTarget);
      }
      mutationObserver?.disconnect();
      observedTarget = targetEl;
      if (observedTarget) {
        resizeObserver?.observe(observedTarget);
        mutationObserver?.observe(observedTarget, {
          attributes: true,
          attributeFilter: ['style', 'class'],
        });
      }
    }
    if (!hasEmitted || !waylandBoundsEqual(lastBounds, bounds)) {
      hasEmitted = true;
      lastBounds = bounds;
      opts.onChange(bounds);
    }
  };

  const coalescer = createRafCoalescer<void>(() => {
    syncTargetBounds();
  }, opts.env?.rafScheduler);
  const scheduleSync = () => {
    coalescer.schedule(undefined);
  };

  resizeObserver = createRO(scheduleSync);
  resizeObserver?.observe(stageEl);
  mutationObserver = createMO(scheduleSync);
  const removeResizeListener = addWindowResize(scheduleSync);

  syncTargetBounds();

  return () => {
    coalescer.cancel();
    resizeObserver?.disconnect();
    mutationObserver?.disconnect();
    removeResizeListener();
  };
}
