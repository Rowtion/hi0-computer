export type SnapSide = 'left' | 'right' | 'center';

export interface ViewportSize {
  width: number;
  height: number;
}

export interface WindowRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const LAYOUT_INSETS = {
  top: 94,
  bottom: 76,
  gutter: 16,
  gap: 12,
} as const;

interface WorkArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

function computeWorkArea(viewport: ViewportSize): WorkArea {
  const vw = Number.isFinite(viewport.width) ? Math.floor(viewport.width) : 0;
  const vh = Number.isFinite(viewport.height) ? Math.floor(viewport.height) : 0;
  const x = Math.min(LAYOUT_INSETS.gutter, Math.max(0, Math.floor(vw / 4)));
  const y = Math.min(LAYOUT_INSETS.top, Math.max(0, Math.floor(vh / 4)));
  const bottom = Math.min(LAYOUT_INSETS.bottom, Math.max(0, Math.floor(vh / 3)));
  const width = Math.max(1, vw - x * 2);
  const height = Math.max(1, vh - y - bottom);
  return { x, y, width, height };
}

function splitSpan(total: number, parts: number, gap: number): Array<{ offset: number; size: number }> {
  if (parts <= 0) return [];
  if (parts === 1) return [{ offset: 0, size: Math.max(1, total) }];

  const totalGap = gap * (parts - 1);
  const usable = Math.max(parts, total - totalGap);
  const base = Math.floor(usable / parts);
  let remainder = usable - base * parts;

  const result: Array<{ offset: number; size: number }> = [];
  let cursor = 0;
  for (let i = 0; i < parts; i++) {
    const extra = remainder > 0 ? 1 : 0;
    if (remainder > 0) remainder--;
    const size = base + extra;
    result.push({ offset: cursor, size });
    cursor += size + gap;
  }
  return result;
}

/**
 * Compute target geometry for snapping a window to the left half, right half,
 * or centered comfortable frame inside the usable desktop work area.
 */
export function computeSnapRect(side: SnapSide, viewport: ViewportSize): WindowRect {
  const work = computeWorkArea(viewport);
  const gap = Math.min(LAYOUT_INSETS.gap, Math.max(0, work.width - 2));

  if (side === 'left' || side === 'right') {
    const [leftCol, rightCol] = splitSpan(work.width, 2, gap);
    const col = side === 'left' ? leftCol : rightCol;
    return {
      x: work.x + col.offset,
      y: work.y,
      width: col.size,
      height: work.height,
    };
  }

  const width = Math.min(work.width, Math.max(Math.min(work.width, 640), Math.round(work.width * 0.72)));
  const height = Math.min(work.height, Math.max(Math.min(work.height, 440), Math.round(work.height * 0.86)));
  return {
    x: work.x + Math.floor((work.width - width) / 2),
    y: work.y + Math.floor((work.height - height) / 2),
    width,
    height,
  };
}

/**
 * Compute non-overlapping tiled rectangles for 1, 2, or 3+ windows
 * within the desktop work area (clear of titlebar margin and bottom Dock).
 */
export function computeAutoTileRects(count: number, viewport: ViewportSize): WindowRect[] {
  if (!Number.isFinite(count) || count <= 0) return [];
  const n = Math.floor(count);
  const work = computeWorkArea(viewport);
  const gap = LAYOUT_INSETS.gap;

  if (n === 1) {
    return [{ x: work.x, y: work.y, width: work.width, height: work.height }];
  }

  if (n === 2) {
    return [computeSnapRect('left', viewport), computeSnapRect('right', viewport)];
  }

  if (n === 3) {
    const [leftCol, rightCol] = splitSpan(work.width, 2, Math.min(gap, Math.max(0, work.width - 2)));
    const [topRow, bottomRow] = splitSpan(work.height, 2, Math.min(gap, Math.max(0, work.height - 2)));
    return [
      {
        x: work.x + leftCol.offset,
        y: work.y,
        width: leftCol.size,
        height: work.height,
      },
      {
        x: work.x + rightCol.offset,
        y: work.y + topRow.offset,
        width: rightCol.size,
        height: topRow.size,
      },
      {
        x: work.x + rightCol.offset,
        y: work.y + bottomRow.offset,
        width: rightCol.size,
        height: bottomRow.size,
      },
    ];
  }

  const cols = Math.ceil(Math.sqrt(n));
  const rows = Math.ceil(n / cols);
  const rowSlices = splitSpan(work.height, rows, Math.min(gap, Math.max(0, Math.floor((work.height - rows) / Math.max(1, rows - 1)))));

  const rects: WindowRect[] = [];
  for (let r = 0; r < rows; r++) {
    const remaining = n - r * cols;
    const colsInRow = Math.min(cols, remaining);
    const colSlices = splitSpan(
      work.width,
      colsInRow,
      Math.min(gap, Math.max(0, Math.floor((work.width - colsInRow) / Math.max(1, colsInRow - 1)))),
    );
    const rowSlice = rowSlices[r];
    for (let c = 0; c < colsInRow; c++) {
      const colSlice = colSlices[c];
      rects.push({
        x: work.x + colSlice.offset,
        y: work.y + rowSlice.offset,
        width: colSlice.size,
        height: rowSlice.size,
      });
    }
  }
  return rects;
}

export const AGENT_STAGE_FIT_INSETS = {
  side: 12,
  top: 60,
  bottom: 76,
} as const;

export interface AgentStageFitInsets {
  side: number;
  top: number;
  bottom: number;
}

export interface AgentStageWindowInput {
  key: string;
  x: number;
  y: number;
  width: number;
  height: number;
  /** Visual server titlebar height sitting directly above the surface content box (0 if fullscreen/undecorated). */
  titlebarHeight?: number;
}

export interface AgentStageWindowFit {
  key: string;
  scale: number;
  translateX: number;
  translateY: number;
  renderedX: number;
  renderedY: number;
  renderedWidth: number;
  renderedHeight: number;
  renderedVisualTop: number;
  needsTransform: boolean;
}

function roundSubpixel(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Fit one or more visible Wayland windows into the read-only AGENT_CONTROL stage viewport
 * using a single uniform affine transform computed over their combined visual bounding box.
 *
 * Unlike per-window centering (which drags split-screen left/right windows onto the same
 * center point), transforming the combined bounding box uniformly preserves relative
 * left/right/top/bottom positions and inter-window gaps across both desktop and narrow side panes.
 */
export function computeAgentStageWindowFits(
  windows: readonly AgentStageWindowInput[],
  stageViewport: ViewportSize,
  insets?: Partial<AgentStageFitInsets>,
): Map<string, AgentStageWindowFit> {
  const result = new Map<string, AgentStageWindowFit>();
  if (
    !Number.isFinite(stageViewport.width) ||
    !Number.isFinite(stageViewport.height) ||
    stageViewport.width <= 0 ||
    stageViewport.height <= 0
  ) {
    return result;
  }

  const valid = windows.filter(
    (w) =>
      Number.isFinite(w.x) &&
      Number.isFinite(w.y) &&
      Number.isFinite(w.width) &&
      Number.isFinite(w.height) &&
      w.width > 0 &&
      w.height > 0,
  );
  if (valid.length === 0) return result;

  const sideRaw = insets?.side ?? AGENT_STAGE_FIT_INSETS.side;
  const topRaw = insets?.top ?? AGENT_STAGE_FIT_INSETS.top;
  const bottomRaw = insets?.bottom ?? AGENT_STAGE_FIT_INSETS.bottom;

  const safeLeft = Math.min(sideRaw, Math.max(0, Math.floor(stageViewport.width / 8)));
  const safeTop = Math.min(topRaw, Math.max(0, Math.floor(stageViewport.height / 4)));
  const safeBottom = Math.min(bottomRaw, Math.max(0, Math.floor(stageViewport.height / 3)));
  const availW = Math.max(1, stageViewport.width - safeLeft * 2);
  const availH = Math.max(1, stageViewport.height - safeTop - safeBottom);
  const safeRight = safeLeft + availW;
  const safeBottomY = safeTop + availH;

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  for (const w of valid) {
    const tb =
      typeof w.titlebarHeight === 'number' && Number.isFinite(w.titlebarHeight) && w.titlebarHeight > 0
        ? w.titlebarHeight
        : 0;
    const visLeft = w.x;
    const visTop = w.y - tb;
    const visRight = w.x + w.width;
    const visBottom = w.y + w.height;
    if (visLeft < minX) minX = visLeft;
    if (visTop < minY) minY = visTop;
    if (visRight > maxX) maxX = visRight;
    if (visBottom > maxY) maxY = visBottom;
  }

  const boundsW = Math.max(1, maxX - minX);
  const boundsH = Math.max(1, maxY - minY);
  const alreadyFits =
    minX >= safeLeft - 0.5 &&
    maxX <= safeRight + 0.5 &&
    minY >= safeTop - 0.5 &&
    maxY <= safeBottomY + 0.5;

  if (alreadyFits) {
    for (const w of valid) {
      const tb =
        typeof w.titlebarHeight === 'number' && Number.isFinite(w.titlebarHeight) && w.titlebarHeight > 0
          ? w.titlebarHeight
          : 0;
      result.set(w.key, {
        key: w.key,
        scale: 1,
        translateX: 0,
        translateY: 0,
        renderedX: w.x,
        renderedY: w.y,
        renderedWidth: w.width,
        renderedHeight: w.height,
        renderedVisualTop: w.y - tb,
        needsTransform: false,
      });
    }
    return result;
  }

  const scale = Math.min(1, availW / boundsW, availH / boundsH);
  const scaledW = boundsW * scale;
  const scaledH = boundsH * scale;
  const targetBoxLeft = safeLeft + (availW - scaledW) / 2;
  const targetBoxTop = safeTop + (availH - scaledH) / 2;

  for (const w of valid) {
    const tb =
      typeof w.titlebarHeight === 'number' && Number.isFinite(w.titlebarHeight) && w.titlebarHeight > 0
        ? w.titlebarHeight
        : 0;
    const rawTargetX = targetBoxLeft + (w.x - minX) * scale;
    const rawTargetY = targetBoxTop + (w.y - minY) * scale;
    const translateX = roundSubpixel(rawTargetX - w.x);
    const translateY = roundSubpixel(rawTargetY - w.y);
    const renderedX = w.x + translateX;
    const renderedY = w.y + translateY;
    result.set(w.key, {
      key: w.key,
      scale,
      translateX,
      translateY,
      renderedX,
      renderedY,
      renderedWidth: w.width * scale,
      renderedHeight: w.height * scale,
      renderedVisualTop: renderedY - tb * scale,
      needsTransform: scale !== 1 || translateX !== 0 || translateY !== 0,
    });
  }

  return result;
}

export type ResizeEdge = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';

export interface MultiEdgeResizeBounds {
  minX?: number;
  minY?: number;
  maxRight?: number;
  maxBottom?: number;
}

export interface MultiEdgeResizeOptions {
  minWidth: number;
  minHeight: number;
  bounds?: MultiEdgeResizeBounds;
  round?: boolean;
}

/**
 * Compute clamped window bounds for single-edge or corner resizes (`n`, `s`, `e`, `w`,
 * `ne`, `nw`, `se`, `sw`) given explicit minimum dimensions and optional work-area limits.
 */
export function computeMultiEdgeResizeRect(
  origin: WindowRect,
  edge: ResizeEdge,
  dx: number,
  dy: number,
  options: MultiEdgeResizeOptions,
): WindowRect {
  const { minWidth, minHeight, bounds, round = false } = options;
  let nextX = origin.x;
  let nextY = origin.y;
  let nextW = origin.width;
  let nextH = origin.height;

  if (edge.includes('e')) {
    const proposedW = origin.width + dx;
    const clampedMax =
      bounds?.maxRight !== undefined ? Math.min(bounds.maxRight - origin.x, proposedW) : proposedW;
    nextW = Math.max(minWidth, clampedMax);
  }
  if (edge.includes('s')) {
    const proposedH = origin.height + dy;
    const clampedMax =
      bounds?.maxBottom !== undefined ? Math.min(bounds.maxBottom - origin.y, proposedH) : proposedH;
    nextH = Math.max(minHeight, clampedMax);
  }
  if (edge.includes('w')) {
    const right = origin.x + origin.width;
    const proposedW = origin.width - dx;
    const clampedMax =
      bounds?.minX !== undefined ? Math.min(right - bounds.minX, proposedW) : proposedW;
    const finalW = Math.max(minWidth, clampedMax);
    nextX = right - finalW;
    nextW = finalW;
  }
  if (edge.includes('n')) {
    const bottom = origin.y + origin.height;
    const proposedH = origin.height - dy;
    const clampedMax =
      bounds?.minY !== undefined ? Math.min(bottom - bounds.minY, proposedH) : proposedH;
    const finalH = Math.max(minHeight, clampedMax);
    nextY = bottom - finalH;
    nextH = finalH;
  }

  if (round) {
    return {
      x: Math.round(nextX),
      y: Math.round(nextY),
      width: Math.round(nextW),
      height: Math.round(nextH),
    };
  }
  return { x: nextX, y: nextY, width: nextW, height: nextH };
}

export type DragSnapZone = 'left' | 'right' | 'maximize' | null;

export interface WaylandDragSnapshot {
  startX: number;
  startY: number;
  startLeft: number;
  startTop: number;
  elWidth: number;
  hostWidth: number | null;
  hostHeight: number | null;
  viewportWidth: number;
  minContentTop: number;
}

export interface WaylandDragFrame {
  left: number;
  top: number;
  translateX: number;
  translateY: number;
  snapZone: DragSnapZone;
}

/**
 * Compute clamped Wayland window position, GPU drag translation delta, and edge snap zone
 * from a pointerdown layout snapshot without reading DOM layout properties during pointermove.
 */
export function computeWaylandDragFrame(
  snapshot: WaylandDragSnapshot,
  clientX: number,
  clientY: number,
): WaylandDragFrame {
  const rawLeft = snapshot.startLeft + (clientX - snapshot.startX);
  const rawTop = snapshot.startTop + (clientY - snapshot.startY);
  const minTop = Math.max(48, snapshot.minContentTop);
  const maxLeft =
    snapshot.hostWidth !== null ? Math.max(16, snapshot.hostWidth - 80) : rawLeft;
  const maxTop =
    snapshot.hostHeight !== null
      ? Math.max(minTop, snapshot.hostHeight - 40)
      : rawTop;
  const left = Math.min(Math.max(rawLeft, 16), maxLeft);
  const top = Math.min(Math.max(rawTop, minTop), maxTop);
  const snapZone: DragSnapZone =
    clientX <= 18
      ? 'left'
      : clientX >= snapshot.viewportWidth - 18
        ? 'right'
        : clientY <= 12
          ? 'maximize'
          : null;
  return {
    left,
    top,
    translateX: left - snapshot.startLeft,
    translateY: top - snapshot.startTop,
    snapZone,
  };
}

export interface RafScheduler {
  requestAnimationFrame: (callback: FrameRequestCallback) => number;
  cancelAnimationFrame: (handle: number) => void;
}

export interface RafCoalescer<T> {
  schedule: (value: T) => void;
  flush: () => boolean;
  cancel: () => void;
}

/**
 * Coalesce high-frequency pointer bursts to at most one callback per animation frame,
 * with synchronous flush on pointerup and clean cancellation on pointercancel or unmount.
 */
export function createRafCoalescer<T>(
  onFrame: (value: T) => void,
  scheduler?: RafScheduler,
): RafCoalescer<T> {
  const raf = scheduler?.requestAnimationFrame ?? ((cb: FrameRequestCallback) => globalThis.requestAnimationFrame(cb));
  const caf = scheduler?.cancelAnimationFrame ?? ((id: number) => globalThis.cancelAnimationFrame(id));

  let frameId: number | null = null;
  let hasPending = false;
  let pendingValue: T | undefined;

  const schedule = (value: T) => {
    pendingValue = value;
    hasPending = true;
    if (frameId === null) {
      frameId = raf(() => {
        frameId = null;
        if (!hasPending) return;
        const next = pendingValue as T;
        hasPending = false;
        pendingValue = undefined;
        onFrame(next);
      });
    }
  };

  const flush = (): boolean => {
    if (frameId !== null) {
      caf(frameId);
      frameId = null;
    }
    if (!hasPending) return false;
    const next = pendingValue as T;
    hasPending = false;
    pendingValue = undefined;
    onFrame(next);
    return true;
  };

  const cancel = () => {
    if (frameId !== null) {
      caf(frameId);
      frameId = null;
    }
    hasPending = false;
    pendingValue = undefined;
  };

  return { schedule, flush, cancel };
}

/**
 * Return the previous viewport reference when dimensions are unchanged so React
 * bails out of redundant state updates and downstream layout effects.
 */
export function resolveNextViewportSize(prev: ViewportSize, next: ViewportSize): ViewportSize {
  return prev.width === next.width && prev.height === next.height ? prev : next;
}

interface StageBoundsTarget {
  engine: {
    setBounds(width: number, height: number, decoratedWidth: number, decoratedHeight: number): void;
  };
}

/**
 * Track the last applied (workW, decoratedWorkH) bounds per Wland instance in a WeakMap
 * so redundant resize ticks skip duplicate synchronous engine.setBounds calls while
 * reconnections with a fresh instance always apply initial bounds.
 */
export function createStageBoundsGuard<T extends StageBoundsTarget = StageBoundsTarget>() {
  const lastAppliedBounds = new WeakMap<T, string>();
  return (target: T, workW: number, decoratedWorkH: number): boolean => {
    const boundsKey = `${workW}x${decoratedWorkH}`;
    if (lastAppliedBounds.get(target) === boundsKey) {
      return false;
    }
    target.engine.setBounds(workW, decoratedWorkH, workW, decoratedWorkH);
    lastAppliedBounds.set(target, boundsKey);
    return true;
  };
}
