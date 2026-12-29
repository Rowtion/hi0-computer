export const SPATIAL_WINDOW_BODY_WIDTH = 1280;
export const SPATIAL_WINDOW_BODY_HEIGHT = 800;
export const SPATIAL_WINDOW_BASE_HEADER_HEIGHT = 34;
export const SPATIAL_NIRI_STRIP_HEADER_HEIGHT = 44;
export const SPATIAL_NIRI_STRIP_GAP = 24;
const SPATIAL_CANVAS_WORLD_GAP = 48;
const SPATIAL_CANVAS_PADDING = 20;
const SPATIAL_MIN_ZOOM = 0.06;
const SPATIAL_MAX_ZOOM = 1.6;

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

interface SpatialWorkArea {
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
  /** Optional per-card scale factor (< 1 for receded reference cards in Output Spotlight mode). */
  cardScale?: number;
  /** Semantic spotlight role when Output Spotlight composition is active. */
  spotlightRole?: 'hero' | 'reference';
}

export interface SpatialCanvasCamera {
  scale: number;
  translateX: number;
  translateY: number;
}

export interface SpatialCardDimensions {
  width: number;
  height: number;
  /** True for windowless editorial deliverable cards that render without a browser titlebar slot. */
  windowless?: boolean;
  /** True ONLY for media/image cards whose natural aspect ratio should adapt cleanly inside the standard window frame. */
  aspectAdaptive?: boolean;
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
  layoutStyle?: 'grid' | 'spotlight' | 'strip';
}

function clampNum(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.max(min, Math.min(max, value));
}

function computeSpatialWorkArea(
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
 * Computes aspect-optimal window/card placements and the exact `Fit All` camera transform
 * `(scale, translateX, translateY)` inside the unobstructed stage work area.
 * Supports optional intrinsic per-card dimensions (e.g. compact 480×600 Apple Weather cards
 * alongside standard 1280×800 browser tabs) while preserving uniform 1280×800 defaults when omitted.
 */
export interface SpatialLayoutOptions {
  /** When set (e.g. 44px on Unified Spatial Stage), locks window card header height so cards remain true rigid bodies across Strip <-> Overview zoom. */
  fixedHeaderHeight?: number;
  /** Optional per-card dimensions for reference tabs in Output Spotlight mode. */
  cardDimensions?: ReadonlyMap<string, SpatialCardDimensions> | null;
}

export function computeSpatialCanvasLayout(
  tabIds: readonly string[],
  stageSize: { width: number; height: number },
  safeInsets?: Partial<SpatialSafeInsets> | null,
  cardDimensions?: ReadonlyMap<string, SpatialCardDimensions> | null,
  options?: SpatialLayoutOptions | null,
): SpatialCanvasLayout {
  const workArea = computeSpatialWorkArea(stageSize, safeInsets);
  const count = tabIds.length;
  const fixedHeaderH =
    typeof options?.fixedHeaderHeight === 'number' &&
    Number.isFinite(options.fixedHeaderHeight) &&
    options.fixedHeaderHeight >= 0
      ? Math.round(options.fixedHeaderHeight)
      : null;

  if (count === 0) {
    const emptyHdr = fixedHeaderH ?? SPATIAL_WINDOW_BASE_HEADER_HEIGHT;
    return {
      cols: 1,
      rows: 1,
      worldWidth: SPATIAL_WINDOW_BODY_WIDTH,
      worldHeight: SPATIAL_WINDOW_BODY_HEIGHT + emptyHdr,
      headerWorldHeight: emptyHdr,
      headerCounterScale: 1,
      fitCamera: { scale: 1, translateX: workArea.left, translateY: workArea.top },
      cards: [],
      workArea,
    };
  }

  const hasCustomDims =
    fixedHeaderH !== null ||
    (Boolean(cardDimensions && cardDimensions.size > 0) &&
      tabIds.some((id) => cardDimensions!.has(id)));

  if (hasCustomDims) {
    const itemSpecs = tabIds.map((id) => {
      const custom = cardDimensions?.get(id);
      if (custom) {
        return {
          tabId: id,
          bodyWidth: clampNum(Math.round(custom.width), 300, 1440),
          bodyHeight: clampNum(Math.round(custom.height), 260, 1080),
          windowless: Boolean(custom.windowless),
        };
      }
      return {
        tabId: id,
        bodyWidth: SPATIAL_WINDOW_BODY_WIDTH,
        bodyHeight: SPATIAL_WINDOW_BODY_HEIGHT,
        windowless: false,
      };
    });

    const availW = Math.max(120, workArea.width - SPATIAL_CANVAS_PADDING * 2);
    const availH = Math.max(100, workArea.height - SPATIAL_CANVAS_PADDING * 2);
    const maxCols = Math.min(count, 10);

    const measureGrid = (cols: number, hdrWorld: number) => {
      const rows = Math.ceil(count / cols);
      const rowWidths: number[] = [];
      const rowHeights: number[] = [];
      for (let r = 0; r < rows; r += 1) {
        const start = r * cols;
        const end = Math.min(count, start + cols);
        let rw = 0;
        let rh = 0;
        for (let i = start; i < end; i += 1) {
          const spec = itemSpecs[i]!;
          if (i > start) rw += SPATIAL_CANVAS_WORLD_GAP;
          rw += spec.bodyWidth;
          const cardH = spec.bodyHeight + (spec.windowless ? 0 : hdrWorld);
          if (cardH > rh) rh = cardH;
        }
        rowWidths.push(rw);
        rowHeights.push(rh);
      }
      const worldW = Math.max(1, ...rowWidths);
      const worldH =
        rowHeights.reduce((sum, h) => sum + h, 0) +
        Math.max(0, rows - 1) * SPATIAL_CANVAS_WORLD_GAP;
      return { rows, rowWidths, rowHeights, worldW, worldH };
    };

    let bestCols = 1;
    let bestScore = -1;
    for (let cols = 1; cols <= maxCols; cols += 1) {
      if (fixedHeaderH !== null) {
        const exact = measureGrid(cols, fixedHeaderH);
        const candidateScale = Math.min(1, availW / exact.worldW, availH / exact.worldH);
        const balanceBonus = exact.rows > 1 && cols >= exact.rows ? 1.015 : 1;
        if (candidateScale * balanceBonus > bestScore) {
          bestScore = candidateScale * balanceBonus;
          bestCols = cols;
        }
      } else {
        const rough = measureGrid(cols, SPATIAL_WINDOW_BASE_HEADER_HEIGHT * 2);
        const s0 = Math.min(1, availW / rough.worldW, availH / rough.worldH);
        const hScale = clampNum(s0, 0.26, 1);
        const hdrWorld = Math.round(SPATIAL_WINDOW_BASE_HEADER_HEIGHT / hScale);
        const exact = measureGrid(cols, hdrWorld);
        const candidateScale = Math.min(1, availW / exact.worldW, availH / exact.worldH);
        const balanceBonus = exact.rows > 1 && cols >= exact.rows ? 1.015 : 1;
        if (candidateScale * balanceBonus > bestScore) {
          bestScore = candidateScale * balanceBonus;
          bestCols = cols;
        }
      }
    }

    const cols = bestCols;
    let headerCounterScale = 1;
    let headerWorldHeight = fixedHeaderH ?? SPATIAL_WINDOW_BASE_HEADER_HEIGHT;
    let measured = measureGrid(cols, headerWorldHeight);
    let fitScale = clampNum(
      Math.min(1, availW / measured.worldW, availH / measured.worldH),
      SPATIAL_MIN_ZOOM,
      1,
    );
    if (fixedHeaderH === null) {
      for (let pass = 0; pass < 2; pass += 1) {
        headerCounterScale = clampNum(fitScale, 0.26, 1);
        headerWorldHeight = Math.round(SPATIAL_WINDOW_BASE_HEADER_HEIGHT / headerCounterScale);
        measured = measureGrid(cols, headerWorldHeight);
        fitScale = clampNum(
          Math.min(1, availW / measured.worldW, availH / measured.worldH),
          SPATIAL_MIN_ZOOM,
          1,
        );
      }
    } else {
      headerCounterScale = clampNum(fitScale, 0.26, 1);
    }

    const cards: SpatialWindowPlacement[] = [];
    let cursorY = 0;
    for (let r = 0; r < measured.rows; r += 1) {
      const start = r * cols;
      const end = Math.min(count, start + cols);
      const rowW = measured.rowWidths[r]!;
      const rowH = measured.rowHeights[r]!;
      let cursorX = Math.round((measured.worldW - rowW) / 2);

      for (let i = start; i < end; i += 1) {
        const spec = itemSpecs[i]!;
        const cardHeaderH = spec.windowless ? 0 : headerWorldHeight;
        const cardTotalH = spec.bodyHeight + cardHeaderH;
        const cardY = cursorY + Math.round((rowH - cardTotalH) / 2);
        cards.push({
          tabId: spec.tabId,
          index: i,
          row: r,
          col: i - start,
          x: cursorX,
          y: cardY,
          width: spec.bodyWidth,
          height: cardTotalH,
          headerHeight: cardHeaderH,
          bodyY: cardY + cardHeaderH,
          bodyWidth: spec.bodyWidth,
          bodyHeight: spec.bodyHeight,
        });
        cursorX += spec.bodyWidth + SPATIAL_CANVAS_WORLD_GAP;
      }
      cursorY += rowH + SPATIAL_CANVAS_WORLD_GAP;
    }

    const scaledW = measured.worldW * fitScale;
    const scaledH = measured.worldH * fitScale;
    const translateX = Math.round((workArea.left + (workArea.width - scaledW) / 2) * 10) / 10;
    const translateY = Math.round((workArea.top + (workArea.height - scaledH) / 2) * 10) / 10;

    return {
      cols,
      rows: measured.rows,
      worldWidth: measured.worldW,
      worldHeight: measured.worldH,
      headerWorldHeight,
      headerCounterScale: Number(headerCounterScale.toFixed(4)),
      fitCamera: {
        scale: Number(fitScale.toFixed(4)),
        translateX,
        translateY,
      },
      cards,
      workArea,
      layoutStyle: 'grid',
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
    layoutStyle: 'grid',
  };
}

/**
 * Computes the **Output Spotlight** spatial layout:
 * - Elevates the completed Intelligent UI deliverable card as a prominent hero centerpiece (~70% stage visual area)
 * - Gracefully recedes sibling source webpages into a clean dimmed reference stack on the right
 *   (or centered-only when no source webpages are open), preserving true `1280×800` desktop proportion.
 */
export function computeSpotlightCanvasLayout(
  sourceTabIds: readonly string[],
  deliverableCardId: string,
  stageSize: { width: number; height: number },
  safeInsets?: Partial<SpatialSafeInsets> | null,
  heroDimensions?: SpatialCardDimensions | null,
  options?: SpatialLayoutOptions | null,
): SpatialCanvasLayout {
  const workArea = computeSpatialWorkArea(stageSize, safeInsets);
  const availW = Math.max(180, workArea.width - SPATIAL_CANVAS_PADDING * 2);
  const availH = Math.max(140, workArea.height - SPATIAL_CANVAS_PADDING * 2);
  const fixedHeaderH =
    typeof options?.fixedHeaderHeight === 'number' &&
    Number.isFinite(options.fixedHeaderHeight) &&
    options.fixedHeaderHeight >= 0
      ? Math.round(options.fixedHeaderHeight)
      : null;

  const heroBodyW = heroDimensions
    ? clampNum(Math.round(heroDimensions.width), 320, 1440)
    : SPATIAL_WINDOW_BODY_WIDTH;
  const heroBodyH = heroDimensions
    ? clampNum(Math.round(heroDimensions.height), 260, 1080)
    : SPATIAL_WINDOW_BODY_HEIGHT;
  const heroWindowless = Boolean(heroDimensions?.windowless);

  const refCount = sourceTabIds.length;
  const heroHeaderHeight = heroWindowless
    ? 0
    : (fixedHeaderH ?? SPATIAL_WINDOW_BASE_HEADER_HEIGHT + 8);
  const heroTotalH = heroBodyH + heroHeaderHeight;

  if (refCount === 0) {
    const fitScale = clampNum(
      Math.min(1, availW / heroBodyW, availH / heroTotalH),
      SPATIAL_MIN_ZOOM,
      1,
    );
    const headerCounterScale = clampNum(fitScale, 0.4, 1);
    const hdrWorld = heroWindowless
      ? 0
      : (fixedHeaderH ?? Math.round((SPATIAL_WINDOW_BASE_HEADER_HEIGHT + 6) / headerCounterScale));
    const totalH = heroBodyH + hdrWorld;
    const finalScale = clampNum(
      Math.min(1, availW / heroBodyW, availH / totalH),
      SPATIAL_MIN_ZOOM,
      1,
    );
    const scaledW = heroBodyW * finalScale;
    const scaledH = totalH * finalScale;
    return {
      cols: 1,
      rows: 1,
      worldWidth: heroBodyW,
      worldHeight: totalH,
      headerWorldHeight: hdrWorld,
      headerCounterScale: Number(headerCounterScale.toFixed(4)),
      fitCamera: {
        scale: Number(finalScale.toFixed(4)),
        translateX: Math.round((workArea.left + (workArea.width - scaledW) / 2) * 10) / 10,
        translateY: Math.round((workArea.top + (workArea.height - scaledH) / 2) * 10) / 10,
      },
      cards: [
        {
          tabId: deliverableCardId,
          index: 0,
          row: 0,
          col: 0,
          x: 0,
          y: 0,
          width: heroBodyW,
          height: totalH,
          headerHeight: hdrWorld,
          bodyY: hdrWorld,
          bodyWidth: heroBodyW,
          bodyHeight: heroBodyH,
          cardScale: 1,
          spotlightRole: 'hero',
        },
      ],
      workArea,
      layoutStyle: 'spotlight',
    };
  }

  const refSampleDim = sourceTabIds[0] ? options?.cardDimensions?.get(sourceTabIds[0]) : undefined;
  const refBodyW = refSampleDim
    ? clampNum(Math.round(refSampleDim.width), 300, 1440)
    : SPATIAL_WINDOW_BODY_WIDTH;
  const refBodyH = refSampleDim
    ? clampNum(Math.round(refSampleDim.height), 260, 1080)
    : SPATIAL_WINDOW_BODY_HEIGHT;

  const railCols = refCount <= 4 ? 1 : 2;
  const railRows = Math.ceil(refCount / railCols);
  const heroGap = 44;
  const railGap = 24;

  // Estimate hero fit scale first so header counter-scaling stays crisp
  const roughRefScale = clampNum(
    (heroTotalH - (railRows - 1) * railGap) / (railRows * (refBodyH + (fixedHeaderH ?? 84))),
    0.22,
    0.44,
  );
  const roughRailW =
    railCols * (refBodyW * roughRefScale) + (railCols - 1) * railGap;
  const roughWorldW = heroBodyW + heroGap + roughRailW;
  const roughScale = clampNum(
    Math.min(1, availW / roughWorldW, availH / heroTotalH),
    SPATIAL_MIN_ZOOM,
    1,
  );
  const headerCounterScale = clampNum(roughScale, 0.34, 1);
  const headerWorldHeight =
    fixedHeaderH ?? Math.round((SPATIAL_WINDOW_BASE_HEADER_HEIGHT + 4) / headerCounterScale);
  const heroWorldHeaderH = heroWindowless ? 0 : headerWorldHeight;
  const heroWorldTotalH = heroBodyH + heroWorldHeaderH;
  const refCardWorldTotalH = refBodyH + headerWorldHeight;

  const refScale = Number(
    clampNum(
      (heroWorldTotalH - (railRows - 1) * railGap) / (railRows * refCardWorldTotalH),
      0.22,
      0.42,
    ).toFixed(4),
  );
  const refVisualW = Math.round(refBodyW * refScale);
  const refVisualH = Math.round(refCardWorldTotalH * refScale);
  const railWidth = railCols * refVisualW + (railCols - 1) * railGap;
  const railStackH = railRows * refVisualH + (railRows - 1) * railGap;
  const worldHeight = Math.max(heroWorldTotalH, railStackH);
  const heroStartY = Math.max(0, Math.round((worldHeight - heroWorldTotalH) / 2));
  const railStartY = Math.max(0, Math.round((worldHeight - railStackH) / 2));

  const worldWidth = heroBodyW + heroGap + railWidth;
  const fitScale = clampNum(
    Math.min(1, availW / worldWidth, availH / worldHeight),
    SPATIAL_MIN_ZOOM,
    1,
  );

  const cards: SpatialWindowPlacement[] = [];
  const railStartX = heroBodyW + heroGap;

  // Place receded reference source webpages neatly in the right rail
  for (let idx = 0; idx < refCount; idx += 1) {
    const row = Math.floor(idx / railCols);
    const col = idx % railCols;
    const x = railStartX + col * (refVisualW + railGap);
    const y = railStartY + row * (refVisualH + railGap);
    cards.push({
      tabId: sourceTabIds[idx]!,
      index: idx,
      row,
      col: col + 1,
      x,
      y,
      width: refBodyW,
      height: refCardWorldTotalH,
      headerHeight: headerWorldHeight,
      bodyY: y + Math.round(headerWorldHeight * refScale),
      bodyWidth: refBodyW,
      bodyHeight: refBodyH,
      cardScale: refScale,
      spotlightRole: 'reference',
    });
  }

  // Place the Hero Deliverable Card prominently on center-left main stage
  cards.push({
    tabId: deliverableCardId,
    index: refCount,
    row: 0,
    col: 0,
    x: 0,
    y: heroStartY,
    width: heroBodyW,
    height: heroWorldTotalH,
    headerHeight: heroWorldHeaderH,
    bodyY: heroStartY + heroWorldHeaderH,
    bodyWidth: heroBodyW,
    bodyHeight: heroBodyH,
    cardScale: 1,
    spotlightRole: 'hero',
  });

  const scaledW = worldWidth * fitScale;
  const scaledH = worldHeight * fitScale;
  const translateX = Math.round((workArea.left + (workArea.width - scaledW) / 2) * 10) / 10;
  const translateY = Math.round((workArea.top + (workArea.height - scaledH) / 2) * 10) / 10;

  return {
    cols: 1 + railCols,
    rows: railRows,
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
    layoutStyle: 'spotlight',
  };
}

export interface NiriStripLayoutOptions {
  safeInsets?: Partial<SpatialSafeInsets> | null;
  cardDimensions?: ReadonlyMap<string, SpatialCardDimensions> | null;
  /** Widens the focused card while preserving subtle neighbor edge peek when 2+ cards exist. */
  expandedWide?: boolean;
}

/**
 * Computes a Niri / PaperWM-style `1:1` (`scale = 1`) horizontal scrollable strip layout:
 * - Centers the focused card at crisp `1:1` native resolution inside `workArea`
 * - Leaves `~64px–116px` of adjacent left/right neighbor cards visibly peeking into the viewport margins
 *   so spatial continuity and click-to-glide navigation need zero abstract counter pills (`[⊞ 2]`)
 * - Shares the exact `(0..worldWidth, 0..worldHeight)` world coordinate space with `computeSpatialCanvasLayout`
 *   so zooming between the 1D `1:1` Niri Strip and 2D `Fit-All` Panorama Overview animates seamlessly.
 */
export function computeNiriStripLayout(
  cardIds: readonly string[],
  focusedCardId: string | null | undefined,
  stageSize: { width: number; height: number },
  options?: NiriStripLayoutOptions | null,
): SpatialCanvasLayout {
  const workArea = computeSpatialWorkArea(stageSize, options?.safeInsets);
  const count = cardIds.length;

  if (count === 0) {
    return {
      cols: 1,
      rows: 1,
      worldWidth: SPATIAL_WINDOW_BODY_WIDTH,
      worldHeight: SPATIAL_WINDOW_BODY_HEIGHT + SPATIAL_NIRI_STRIP_HEADER_HEIGHT,
      headerWorldHeight: SPATIAL_NIRI_STRIP_HEADER_HEIGHT,
      headerCounterScale: 1,
      fitCamera: { scale: 1, translateX: workArea.left, translateY: workArea.top },
      cards: [],
      workArea,
      layoutStyle: 'strip',
    };
  }

  const cardDimensions = options?.cardDimensions ?? null;
  const expandedWide = Boolean(options?.expandedWide);
  const availW = Math.max(240, workArea.width - 28);
  const availH = Math.max(220, workArea.height - 20);

  const singleWinW = Math.min(
    availW,
    Math.max(360, workArea.width - 140),
    Math.round(workArea.width * 0.88),
    1280,
  );
  const standardWinW =
    count === 1
      ? singleWinW
      : Math.min(
          availW,
          Math.max(320, workArea.width - 176),
          Math.round(workArea.width * 0.82),
          1160,
        );
  const expandedFocusedWinW =
    count === 1
      ? Math.min(availW, Math.max(320, workArea.width - 28))
      : Math.min(availW, Math.max(340, workArea.width - 96));

  const standardWinTotalH = expandedWide
    ? availH
    : count === 1
      ? Math.min(availH, Math.max(420, Math.round(availH * 0.96)), 860)
      : Math.min(availH, Math.max(380, Math.round(availH * 0.94)), 840);

  const resolvedFocusedId =
    focusedCardId && cardIds.includes(focusedCardId)
      ? focusedCardId
      : cardIds[cardIds.length - 1]!;

  const specs = cardIds.map((id) => {
    const custom = cardDimensions?.get(id);
    const isFocused = id === resolvedFocusedId;
    const headerHeight = custom?.windowless ? 0 : SPATIAL_NIRI_STRIP_HEADER_HEIGHT;

    // Only pure image / media cards with mismatched natural aspect ratios adapt their box;
    // all standard windows (Chromium, Wayland, HTML reports, dashboards, Task Windows) share
    // the exact same unified window dimensions so switching/tiling feels calm and consistent.
    if (custom?.aspectAdaptive && custom.width > 0 && custom.height > 0) {
      const maxBoxW = expandedWide && isFocused ? expandedFocusedWinW : standardWinW;
      const maxBoxH = Math.max(200, standardWinTotalH - headerHeight);
      const scaleFit = Math.min(maxBoxW / custom.width, maxBoxH / custom.height);
      const bodyWidth = clampNum(Math.round(custom.width * scaleFit), 320, maxBoxW);
      const bodyHeight = clampNum(Math.round(custom.height * scaleFit), 220, maxBoxH);
      return {
        tabId: id,
        width: bodyWidth,
        totalHeight: headerHeight + bodyHeight,
        headerHeight,
        bodyHeight,
      };
    }

    const width = expandedWide && isFocused ? expandedFocusedWinW : standardWinW;
    const totalHeight = standardWinTotalH;
    const bodyHeight = Math.max(160, totalHeight - headerHeight);
    return {
      tabId: id,
      width,
      totalHeight: headerHeight + bodyHeight,
      headerHeight,
      bodyHeight,
    };
  });

  const rowHeight = Math.max(1, ...specs.map((s) => s.totalHeight));
  const cards: SpatialWindowPlacement[] = [];
  let cursorX = 0;

  for (let idx = 0; idx < count; idx += 1) {
    const spec = specs[idx]!;
    const y = Math.round((rowHeight - spec.totalHeight) / 2);
    cards.push({
      tabId: spec.tabId,
      index: idx,
      row: 0,
      col: idx,
      x: cursorX,
      y,
      width: spec.width,
      height: spec.totalHeight,
      headerHeight: spec.headerHeight,
      bodyY: y + spec.headerHeight,
      bodyWidth: spec.width,
      bodyHeight: spec.bodyHeight,
    });
    cursorX += spec.width + (idx < count - 1 ? SPATIAL_NIRI_STRIP_GAP : 0);
  }

  const worldWidth = Math.max(1, cursorX);
  const worldHeight = rowHeight;
  const focusedPlacement =
    cards.find((c) => c.tabId === resolvedFocusedId) ?? cards[cards.length - 1]!;
  const translateX =
    Math.round(workArea.left + (workArea.width - focusedPlacement.width) / 2) -
    focusedPlacement.x;
  const translateY = Math.round(workArea.top + (workArea.height - worldHeight) / 2);

  return {
    cols: count,
    rows: 1,
    worldWidth,
    worldHeight,
    headerWorldHeight: SPATIAL_NIRI_STRIP_HEADER_HEIGHT,
    headerCounterScale: 1,
    fitCamera: {
      scale: 1,
      translateX,
      translateY,
    },
    cards,
    workArea,
    layoutStyle: 'strip',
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

export interface SpatialFrameSnapshot {
  camera: SpatialCanvasCamera;
  cardsById: Map<string, SpatialWindowPlacement>;
  activeTabId: string | null;
}

interface SpatialTransitionTargetElement {
  style: {
    transition: string;
    transform: string;
  };
  readonly offsetWidth: number;
}

interface SpatialTransitionCardElement extends SpatialTransitionTargetElement {
  dataset: { spatialCardId?: string };
}

type SpatialTransitionWorldElement =
  | Pick<ParentNode, 'querySelectorAll'>
  | { querySelectorAll(selectors: string): ArrayLike<SpatialTransitionCardElement> };

interface SeedSpatialCardEnterTransitionsParams {
  worldEl: SpatialTransitionWorldElement;
  slotEl: SpatialTransitionTargetElement | null;
  prev: SpatialFrameSnapshot;
  cards: readonly SpatialWindowPlacement[];
  activeCamera: SpatialCanvasCamera;
  activeTabId: string | null;
  activeSpatialCard: SpatialWindowPlacement | null;
  skipSlotTransition: boolean;
}

export function formatCardScreenTransform(
  card: SpatialWindowPlacement,
  camera: SpatialCanvasCamera,
): string {
  const cScale = card.cardScale ?? 1;
  const sx = camera.translateX + card.x * camera.scale;
  const sy = camera.translateY + card.y * camera.scale;
  const s = camera.scale * cScale;
  return `translate3d(${sx.toFixed(2)}px, ${sy.toFixed(2)}px, 0) scale(${s.toFixed(5)})`;
}

export function formatBodyScreenTransform(
  card: SpatialWindowPlacement,
  camera: SpatialCanvasCamera,
): string {
  const cScale = card.cardScale ?? 1;
  const sx = camera.translateX + card.x * camera.scale;
  const sy = camera.translateY + card.bodyY * camera.scale;
  const s = camera.scale * cScale;
  return `translate3d(${sx.toFixed(2)}px, ${sy.toFixed(2)}px, 0) scale(${s.toFixed(5)})`;
}

/**
 * Batches DOM lookups and transform seeds for newly mounted spatial cards and the active
 * live-browser viewport slot into at most one `querySelectorAll` scan and one synchronous
 * layout flush (`offsetWidth`) per frame.
 */
export function seedSpatialCardEnterTransitions({
  worldEl,
  slotEl,
  prev,
  cards,
  activeCamera,
  activeTabId,
  activeSpatialCard,
  skipSlotTransition,
}: SeedSpatialCardEnterTransitionsParams): number {
  const pending: Array<{
    el: SpatialTransitionTargetElement;
    enterTransform: string;
    targetTransform: string;
  }> = [];

  const newCards = cards.filter((card) => !prev.cardsById.has(card.tabId));
  if (newCards.length > 0) {
    const cardNodes = worldEl.querySelectorAll(
      '[data-spatial-card-id]',
    ) as ArrayLike<SpatialTransitionCardElement>;
    const cardElementsById = new Map<string, SpatialTransitionCardElement>();
    for (let i = 0; i < cardNodes.length; i += 1) {
      const node = cardNodes[i];
      const cardId = node?.dataset?.spatialCardId;
      if (cardId && !cardElementsById.has(cardId)) {
        cardElementsById.set(cardId, node);
      }
    }

    for (const card of newCards) {
      const cardEl = cardElementsById.get(card.tabId);
      if (!cardEl) continue;
      const enterTransform = formatCardScreenTransform(card, prev.camera);
      const targetTransform = formatCardScreenTransform(card, activeCamera);
      if (enterTransform !== targetTransform) {
        pending.push({ el: cardEl, enterTransform, targetTransform });
      }
    }
  }

  if (
    slotEl &&
    activeTabId &&
    activeSpatialCard &&
    prev.activeTabId !== activeTabId &&
    !skipSlotTransition
  ) {
    const prevTabCard = prev.cardsById.get(activeTabId);
    const enterTransform = prevTabCard
      ? formatBodyScreenTransform(prevTabCard, prev.camera)
      : formatBodyScreenTransform(activeSpatialCard, prev.camera);
    const targetTransform = formatBodyScreenTransform(activeSpatialCard, activeCamera);
    if (enterTransform !== targetTransform) {
      pending.push({ el: slotEl, enterTransform, targetTransform });
    }
  }

  if (pending.length === 0) {
    return 0;
  }

  for (const entry of pending) {
    entry.el.style.transition = 'none';
    entry.el.style.transform = entry.enterTransform;
  }
  // Single synchronous layout flush commits all initial enter transforms before transitioning.
  void pending[0]!.el.offsetWidth;
  for (const entry of pending) {
    entry.el.style.transition = '';
    entry.el.style.transform = entry.targetTransform;
  }

  return pending.length;
}

