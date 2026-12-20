export const SPATIAL_WINDOW_BODY_WIDTH = 1280;
export const SPATIAL_WINDOW_BODY_HEIGHT = 800;
export const SPATIAL_WINDOW_BASE_HEADER_HEIGHT = 34;
export const SPATIAL_CANVAS_WORLD_GAP = 48;
export const SPATIAL_CANVAS_PADDING = 20;
export const SPATIAL_MIN_ZOOM = 0.06;
export const SPATIAL_MAX_ZOOM = 1.6;

export interface SpatialSafeInsets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface ViewportObstacleBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export function resolveOptimalSafeInsetsForObstacle(
  canvasBounds: ViewportObstacleBox,
  obstacleBounds: ViewportObstacleBox | null | undefined,
  clearance = 14,
): SpatialSafeInsets {
  const zero: SpatialSafeInsets = { top: 0, right: 0, bottom: 0, left: 0 };
  if (!obstacleBounds) return zero;
  const stageW = canvasBounds.right - canvasBounds.left;
  const stageH = canvasBounds.bottom - canvasBounds.top;
  if (stageW <= 0 || stageH <= 0) return zero;
  const obsW = obstacleBounds.right - obstacleBounds.left;
  const obsH = obstacleBounds.bottom - obstacleBounds.top;
  if (obsW <= 0 || obsH <= 0) return zero;

  const expLeft = obstacleBounds.left - clearance;
  const expTop = obstacleBounds.top - clearance;
  const expRight = obstacleBounds.right + clearance;
  const expBottom = obstacleBounds.bottom + clearance;

  if (
    expRight <= canvasBounds.left ||
    expLeft >= canvasBounds.right ||
    expBottom <= canvasBounds.top ||
    expTop >= canvasBounds.bottom
  ) {
    return zero;
  }

  const cutBottom = Math.max(0, Math.round(canvasBounds.bottom - expTop));
  const cutTop = Math.max(0, Math.round(expBottom - canvasBounds.top));
  const cutRight = Math.max(0, Math.round(canvasBounds.right - expLeft));
  const cutLeft = Math.max(0, Math.round(expRight - canvasBounds.left));

  const candidateInsets: SpatialSafeInsets[] = [
    { top: 0, right: 0, bottom: cutBottom, left: 0 },
    { top: cutTop, right: 0, bottom: 0, left: 0 },
    { top: 0, right: cutRight, bottom: 0, left: 0 },
    { top: 0, right: 0, bottom: 0, left: cutLeft },
  ];

  const pad = Math.max(0, Math.min(4, clearance));
  let bestInsets = candidateInsets[0]!;
  let bestOverlap = Infinity;
  let bestScore = -Infinity;

  for (const insets of candidateInsets) {
    const work = computeSpatialWorkArea({ width: stageW, height: stageH }, insets);
    const wLeft = canvasBounds.left + work.left;
    const wTop = canvasBounds.top + work.top;
    const wRight = wLeft + work.width;
    const wBottom = wTop + work.height;
    const ovW = Math.max(
      0,
      Math.min(wRight, obstacleBounds.right + pad) - Math.max(wLeft, obstacleBounds.left - pad),
    );
    const ovH = Math.max(
      0,
      Math.min(wBottom, obstacleBounds.bottom + pad) - Math.max(wTop, obstacleBounds.top - pad),
    );
    const overlapArea = ovW * ovH;
    const aspectWeight = work.width < 440 && stageW >= 720 ? 0.72 : 1;
    const score = work.width * work.height * aspectWeight;

    if (
      overlapArea < bestOverlap ||
      (overlapArea === bestOverlap && score > bestScore)
    ) {
      bestOverlap = overlapArea;
      bestScore = score;
      bestInsets = insets;
    }
  }

  return bestInsets;
}

export interface SpatialWorkArea {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface SpatialWindowPlacement {
  tabId: string;
  index: number;
  row: number;
  col: number;
  x: number;
  y: number;
  width: number;
  height: number;
  headerHeight: number;
  bodyY: number;
  bodyWidth: number;
  bodyHeight: number;
}

export interface SpatialCanvasCamera {
  scale: number;
  translateX: number;
  translateY: number;
}

export interface SpatialCanvasLayout {
  cols: number;
  rows: number;
  worldWidth: number;
  worldHeight: number;
  headerWorldHeight: number;
  headerCounterScale: number;
  fitCamera: SpatialCanvasCamera;
  cards: SpatialWindowPlacement[];
  workArea: SpatialWorkArea;
}

function clampNum(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.max(min, Math.min(max, value));
}

export function computeSpatialWorkArea(
  stageSize: { width: number; height: number },
  safeInsets?: Partial<SpatialSafeInsets> | null,
): SpatialWorkArea {
  const stageW = Math.max(280, Number.isFinite(stageSize.width) ? stageSize.width : 1280);
  const stageH = Math.max(200, Number.isFinite(stageSize.height) ? stageSize.height : 720);

  const rawTop = Math.max(0, Number.isFinite(safeInsets?.top) ? (safeInsets!.top ?? 0) : 0);
  const rawRight = Math.max(0, Number.isFinite(safeInsets?.right) ? (safeInsets!.right ?? 0) : 0);
  const rawBottom = Math.max(0, Number.isFinite(safeInsets?.bottom) ? (safeInsets!.bottom ?? 0) : 0);
  const rawLeft = Math.max(0, Number.isFinite(safeInsets?.left) ? (safeInsets!.left ?? 0) : 0);

  // Keep a guaranteed minimum readable spatial canvas floor while allowing tall/wide floating docks to clear cleanly
  const maxHorizontalInset = Math.max(0, stageW - Math.max(220, stageW * 0.28));
  const maxVerticalInset = Math.max(0, stageH - Math.max(160, stageH * 0.22));

  let left = rawLeft;
  let right = rawRight;
  if (left + right > maxHorizontalInset && left + right > 0) {
    const ratio = maxHorizontalInset / (left + right);
    left = Math.round(left * ratio);
    right = Math.round(right * ratio);
  }

  let top = rawTop;
  let bottom = rawBottom;
  if (top + bottom > maxVerticalInset && top + bottom > 0) {
    const ratio = maxVerticalInset / (top + bottom);
    top = Math.round(top * ratio);
    bottom = Math.round(bottom * ratio);
  }

  return {
    left: Math.round(left),
    top: Math.round(top),
    width: Math.max(200, Math.round(stageW - left - right)),
    height: Math.max(160, Math.round(stageH - top - bottom)),
  };
}

/**
 * Computes aspect-optimal `1280×800` native-desktop window placements and the exact `Fit All`
 * camera transform `(scale, translateX, translateY)` inside the unobstructed stage work area.
 */
export function computeSpatialCanvasLayout(
  tabIds: readonly string[],
  stageSize: { width: number; height: number },
  safeInsets?: Partial<SpatialSafeInsets> | null,
): SpatialCanvasLayout {
  const workArea = computeSpatialWorkArea(stageSize, safeInsets);
  const count = tabIds.length;

  if (count === 0) {
    return {
      cols: 1,
      rows: 1,
      worldWidth: SPATIAL_WINDOW_BODY_WIDTH,
      worldHeight: SPATIAL_WINDOW_BODY_HEIGHT + SPATIAL_WINDOW_BASE_HEADER_HEIGHT,
      headerWorldHeight: SPATIAL_WINDOW_BASE_HEADER_HEIGHT,
      headerCounterScale: 1,
      fitCamera: { scale: 1, translateX: workArea.left, translateY: workArea.top },
      cards: [],
      workArea,
    };
  }

  const availW = Math.max(120, workArea.width - SPATIAL_CANVAS_PADDING * 2);
  const availH = Math.max(100, workArea.height - SPATIAL_CANVAS_PADDING * 2);
  const maxCols = Math.min(count, 10);

  let bestCols = 1;
  let bestScale = -1;

  for (let cols = 1; cols <= maxCols; cols += 1) {
    const rows = Math.ceil(count / cols);
    const worldW =
      cols * SPATIAL_WINDOW_BODY_WIDTH + (cols - 1) * SPATIAL_CANVAS_WORLD_GAP;
    // Two-step fixed-point estimate because counter-scaled headerWorldHeight depends slightly on scale
    const approxWorldH =
      rows * (SPATIAL_WINDOW_BODY_HEIGHT + SPATIAL_WINDOW_BASE_HEADER_HEIGHT * 2) +
      (rows - 1) * SPATIAL_CANVAS_WORLD_GAP;
    const s0 = Math.min(1, availW / worldW, availH / approxWorldH);
    const hScale = clampNum(s0, 0.26, 1);
    const hdrWorld = Math.round(SPATIAL_WINDOW_BASE_HEADER_HEIGHT / hScale);
    const exactWorldH =
      rows * (SPATIAL_WINDOW_BODY_HEIGHT + hdrWorld) + (rows - 1) * SPATIAL_CANVAS_WORLD_GAP;
    const candidateScale = Math.min(1, availW / worldW, availH / exactWorldH);

    // Slight tie-breaker preference for balanced multi-row grids over extreme single-column stacks
    const balanceBonus = rows > 1 && cols >= rows ? 1.015 : 1;
    if (candidateScale * balanceBonus > bestScale) {
      bestScale = candidateScale * balanceBonus;
      bestCols = cols;
    }
  }

  const cols = bestCols;
  const rows = Math.ceil(count / cols);
  const worldWidth =
    cols * SPATIAL_WINDOW_BODY_WIDTH + (cols - 1) * SPATIAL_CANVAS_WORLD_GAP;

  // Converge exact fitScale + counter-scaled headerWorldHeight
  let fitScale = Math.min(
    1,
    availW / worldWidth,
    availH /
      (rows * (SPATIAL_WINDOW_BODY_HEIGHT + SPATIAL_WINDOW_BASE_HEADER_HEIGHT * 2) +
        (rows - 1) * SPATIAL_CANVAS_WORLD_GAP),
  );
  let headerCounterScale = clampNum(fitScale, 0.26, 1);
  let headerWorldHeight = Math.round(SPATIAL_WINDOW_BASE_HEADER_HEIGHT / headerCounterScale);
  let worldHeight =
    rows * (SPATIAL_WINDOW_BODY_HEIGHT + headerWorldHeight) +
    (rows - 1) * SPATIAL_CANVAS_WORLD_GAP;

  fitScale = clampNum(
    Math.min(1, availW / worldWidth, availH / worldHeight),
    SPATIAL_MIN_ZOOM,
    1,
  );
  headerCounterScale = clampNum(fitScale, 0.26, 1);
  headerWorldHeight = Math.round(SPATIAL_WINDOW_BASE_HEADER_HEIGHT / headerCounterScale);
  worldHeight =
    rows * (SPATIAL_WINDOW_BODY_HEIGHT + headerWorldHeight) +
    (rows - 1) * SPATIAL_CANVAS_WORLD_GAP;
  fitScale = clampNum(
    Math.min(1, availW / worldWidth, availH / worldHeight),
    SPATIAL_MIN_ZOOM,
    1,
  );

  const cardTotalHeight = headerWorldHeight + SPATIAL_WINDOW_BODY_HEIGHT;
  const cards: SpatialWindowPlacement[] = [];

  for (let idx = 0; idx < count; idx += 1) {
    const row = Math.floor(idx / cols);
    const col = idx % cols;
    const itemsInRow = row === rows - 1 ? count - row * cols : cols;
    const rowWorldWidth =
      itemsInRow * SPATIAL_WINDOW_BODY_WIDTH + (itemsInRow - 1) * SPATIAL_CANVAS_WORLD_GAP;
    const rowStartX = Math.round((worldWidth - rowWorldWidth) / 2);

    const x = rowStartX + col * (SPATIAL_WINDOW_BODY_WIDTH + SPATIAL_CANVAS_WORLD_GAP);
    const y = row * (cardTotalHeight + SPATIAL_CANVAS_WORLD_GAP);

    cards.push({
      tabId: tabIds[idx]!,
      index: idx,
      row,
      col,
      x,
      y,
      width: SPATIAL_WINDOW_BODY_WIDTH,
      height: cardTotalHeight,
      headerHeight: headerWorldHeight,
      bodyY: y + headerWorldHeight,
      bodyWidth: SPATIAL_WINDOW_BODY_WIDTH,
      bodyHeight: SPATIAL_WINDOW_BODY_HEIGHT,
    });
  }

  const scaledW = worldWidth * fitScale;
  const scaledH = worldHeight * fitScale;
  const translateX = Math.round((workArea.left + (workArea.width - scaledW) / 2) * 10) / 10;
  const translateY = Math.round((workArea.top + (workArea.height - scaledH) / 2) * 10) / 10;

  return {
    cols,
    rows,
    worldWidth,
    worldHeight,
    headerWorldHeight,
    headerCounterScale: Number(headerCounterScale.toFixed(4)),
    fitCamera: {
      scale: Number(fitScale.toFixed(4)),
      translateX,
      translateY,
    },
    cards,
    workArea,
  };
}

export function zoomSpatialCameraAtPoint(
  camera: SpatialCanvasCamera,
  focalPoint: { x: number; y: number },
  rawNextScale: number,
  minScale = SPATIAL_MIN_ZOOM,
  maxScale = SPATIAL_MAX_ZOOM,
): SpatialCanvasCamera {
  const prevScale = camera.scale > 0 ? camera.scale : 1;
  const nextScale = clampNum(rawNextScale, minScale, maxScale);
  const ratio = nextScale / prevScale;
  const translateX = focalPoint.x - (focalPoint.x - camera.translateX) * ratio;
  const translateY = focalPoint.y - (focalPoint.y - camera.translateY) * ratio;
  return {
    scale: Number(nextScale.toFixed(4)),
    translateX: Math.round(translateX * 10) / 10,
    translateY: Math.round(translateY * 10) / 10,
  };
}

export function panSpatialCamera(
  camera: SpatialCanvasCamera,
  dx: number,
  dy: number,
  bounds?: {
    worldWidth: number;
    worldHeight: number;
    viewportWidth: number;
    viewportHeight: number;
  },
): SpatialCanvasCamera {
  let nextX = camera.translateX + dx;
  let nextY = camera.translateY + dy;

  if (
    bounds &&
    bounds.worldWidth > 0 &&
    bounds.worldHeight > 0 &&
    bounds.viewportWidth > 0 &&
    bounds.viewportHeight > 0
  ) {
    const scaledW = bounds.worldWidth * camera.scale;
    const scaledH = bounds.worldHeight * camera.scale;
    const marginX = Math.max(120, bounds.viewportWidth * 0.25);
    const marginY = Math.max(100, bounds.viewportHeight * 0.25);
    const minX = Math.min(marginX, bounds.viewportWidth - scaledW - marginX);
    const maxX = Math.max(bounds.viewportWidth - marginX, marginX);
    const minY = Math.min(marginY, bounds.viewportHeight - scaledH - marginY);
    const maxY = Math.max(bounds.viewportHeight - marginY, marginY);
    nextX = clampNum(nextX, minX, maxX);
    nextY = clampNum(nextY, minY, maxY);
  }

  return {
    scale: camera.scale,
    translateX: Math.round(nextX * 10) / 10,
    translateY: Math.round(nextY * 10) / 10,
  };
}

export function isCameraAtFitAll(
  camera: SpatialCanvasCamera,
  fitCamera: SpatialCanvasCamera,
): boolean {
  return (
    Math.abs(camera.scale - fitCamera.scale) < 0.008 &&
    Math.abs(camera.translateX - fitCamera.translateX) < 3 &&
    Math.abs(camera.translateY - fitCamera.translateY) < 3
  );
}

function normalizeUrlForTabMatch(raw: string): {
  full: string;
  host: string;
  cleanPath: string;
  search: string;
} | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    parsed.hash = '';
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    const cleanPath = (parsed.pathname.replace(/\/+$/, '') || '/').toLowerCase();
    const search = parsed.search;
    return {
      full: `${host}${cleanPath}${search.toLowerCase()}`,
      host,
      cleanPath,
      search,
    };
  } catch {
    return null;
  }
}

export interface MatchBrowserTabOptions {
  /**
   * When true (default, used for hover highlighting on the Spatial Canvas), falls back to matching
   * an open tab on the same host when no exact or path-segment match exists.
   * When false (used when clicking a link to focus vs open), matches ONLY when an open tab already
   * represents the same target URL/path so clicking a deep article/repo URL on an already-open domain
   * opens the clicked URL rather than hijacking focus to the homepage or another article.
   */
  allowHostFallback?: boolean;
}

/**
 * Matches an `https?://` link hovered or clicked in Markdown / `hi0-ui` against open browser tabs
 * so the corresponding `1280×800` window card on the Spatial Canvas can be highlighted or focused.
 */
export function matchBrowserTabBySourceUrl(
  tabs: readonly { id: string; url: string; title?: string }[],
  sourceUrl: string | null | undefined,
  options?: MatchBrowserTabOptions,
): string | null {
  if (!sourceUrl || tabs.length === 0) return null;
  const target = normalizeUrlForTabMatch(sourceUrl);
  if (!target) return null;
  const allowHostFallback = options?.allowHostFallback ?? true;

  let samePageWithoutQueryId: string | null = null;
  let pathMatchId: string | null = null;
  let hostMatchId: string | null = null;

  for (const tab of tabs) {
    const parsed = normalizeUrlForTabMatch(tab.url);
    if (!parsed) continue;
    if (parsed.full === target.full) {
      return tab.id;
    }
    if (parsed.host !== target.host) {
      continue;
    }
    if (
      !samePageWithoutQueryId &&
      parsed.cleanPath === target.cleanPath &&
      !target.search
    ) {
      samePageWithoutQueryId = tab.id;
    }
    if (!hostMatchId) {
      hostMatchId = tab.id;
    }
    if (!allowHostFallback) {
      continue;
    }
    const queryCompatible = !target.search || !parsed.search || parsed.search === target.search;
    const isSegmentPrefix =
      target.cleanPath !== '/' &&
      parsed.cleanPath !== '/' &&
      queryCompatible &&
      (parsed.cleanPath === target.cleanPath ||
        parsed.cleanPath.startsWith(`${target.cleanPath}/`) ||
        target.cleanPath.startsWith(`${parsed.cleanPath}/`));
    if (!pathMatchId && isSegmentPrefix) {
      pathMatchId = tab.id;
    }
  }

  if (!allowHostFallback) {
    if (samePageWithoutQueryId) {
      return samePageWithoutQueryId;
    }
    if (target.cleanPath === '/' && !target.search) {
      return hostMatchId;
    }
    return null;
  }
  return samePageWithoutQueryId ?? pathMatchId ?? hostMatchId;
}
