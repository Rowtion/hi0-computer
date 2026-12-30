import { memo, useEffect, useMemo, useRef, useState } from 'react';
import type { LiveActivityHighlight } from '../types/activity';
import { useI18n } from '../i18n';
import { formatActivitySummary } from '../lib/activity-summary';
import { useAgentCursorStyle } from '../lib/agent-cursor-style';
import {
  CHROMA_PALETTES,
  ChromaticRingGlyph,
  type ChromaticRingState,
} from './ChromaticRingGlyph';
import type {
  AgentCursorMorphMode,
  AgentCursorStyleFamily,
} from './agent-cursor-morph';

const SALTLAKE_PALETTE = CHROMA_PALETTES.saltlake;

/**
 * Maps real Computer Use protocol highlights (`tool`, `kind`, `windowKey`, `summaryI18n`)
 * onto the 8 seamless Australian Salt Lake ChromaticRingGlyph cursor states.
 */
export function resolveSaltLakeCursorState(
  highlight: LiveActivityHighlight,
): ChromaticRingState {
  const tool = (highlight.tool ?? '').trim().toLowerCase();
  const kind = highlight.kind ?? 'element';
  const i18nKey = (highlight.summaryI18n?.key ?? '').toLowerCase();

  if (
    tool === 'human_takeover' ||
    tool === 'waiting_human' ||
    i18nKey.includes('takeover') ||
    i18nKey.includes('waiting_human')
  ) {
    return 'takeover';
  }
  if (kind === 'scroll') return 'scroll';
  if (kind === 'drag' || kind === 'stroke') return 'drag';
  if (kind === 'type' || tool === 'ui_type' || tool === 'type') return 'type';
  if (
    kind === 'inspect' ||
    tool === 'ui_observe' ||
    tool === 'ui_screenshot' ||
    tool === 'hi0_screenshot' ||
    tool === 'read_page' ||
    tool === 'inspect'
  ) {
    return 'inspect';
  }
  if (
    tool === 'hi0_search' ||
    tool === 'ui_wait' ||
    tool === 'thinking' ||
    tool === 'hi0_execute' ||
    tool === 'shell_exec' ||
    tool === 'workspace_files' ||
    (highlight.windowKey === 'stage' && kind === 'move')
  ) {
    return 'wait';
  }
  if (kind === 'click' || kind === 'element' || tool === 'ui_act') {
    return 'click';
  }
  return 'pointer';
}

type AgentCursorMorphModule = typeof import('./agent-cursor-morph');
let cachedMorphModule: AgentCursorMorphModule | null = null;
let morphModulePromise: Promise<AgentCursorMorphModule> | null = null;
export function loadAgentCursorMorphModule(): Promise<AgentCursorMorphModule> {
  if (cachedMorphModule) return Promise.resolve(cachedMorphModule);
  if (!morphModulePromise) {
    morphModulePromise = import('./agent-cursor-morph')
      .then((mod) => {
        cachedMorphModule = mod;
        return mod;
      })
      .catch((err) => {
        morphModulePromise = null;
        throw err;
      });
  }
  return morphModulePromise;
}

interface WindowRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface AgentPointerOverlayProps {
  highlight: LiveActivityHighlight;
  win: WindowRect;
  /** Optional cursor morph strategy (defaults to `'static'` to keep production visual behavior unchanged). */
  cursorMorphMode?: AgentCursorMorphMode;
  /** Optional stylized cursor geometry family (used when `cursorMorphMode !== 'static'`). */
  cursorStyleFamily?: AgentCursorStyleFamily;
}

interface Point2D {
  x: number;
  y: number;
}

interface PrecomputedPolyline {
  points: Point2D[];
  segLengths: number[];
  totalLength: number;
  pointsAttr: string;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

function readPrefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia(REDUCED_MOTION_QUERY).matches
  );
}

function usePrefersReducedMotion(): boolean {
  const [prefersReducedMotion, setPrefersReducedMotion] = useState<boolean>(
    readPrefersReducedMotion,
  );

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const mql = window.matchMedia(REDUCED_MOTION_QUERY);
    setPrefersReducedMotion(mql.matches);
    const onChange = (event: MediaQueryListEvent) => {
      setPrefersReducedMotion(event.matches);
    };
    mql.addEventListener('change', onChange);
    return () => {
      mql.removeEventListener('change', onChange);
    };
  }, []);

  return prefersReducedMotion;
}

export function precomputePolyline(pts: Point2D[]): PrecomputedPolyline {
  const segLengths: number[] = [];
  let totalLength = 0;
  for (let i = 1; i < pts.length; i += 1) {
    const len = Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
    segLengths.push(len);
    totalLength += len;
  }
  const pointsAttr =
    pts.length >= 2 ? pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ') : '';
  return {
    points: pts,
    segLengths,
    totalLength,
    pointsAttr,
  };
}

export function samplePrecomputedPolyline(
  polyline: PrecomputedPolyline,
  progress: number,
): { tip: Point2D; dashOffset: number } {
  const { points, segLengths, totalLength } = polyline;
  if (points.length === 0) return { tip: { x: 0, y: 0 }, dashOffset: 0 };
  if (points.length === 1 || totalLength <= 0.001) {
    return { tip: points[points.length - 1], dashOffset: 0 };
  }

  const p = clamp(progress, 0, 1);
  if (p <= 0) return { tip: points[0], dashOffset: totalLength };
  if (p >= 1) return { tip: points[points.length - 1], dashOffset: 0 };

  const targetDist = totalLength * p;
  const dashOffset = totalLength - targetDist;
  let acc = 0;
  for (let i = 0; i < segLengths.length; i += 1) {
    const segLen = segLengths[i];
    if (acc + segLen >= targetDist) {
      const remain = targetDist - acc;
      const frac = segLen > 0 ? remain / segLen : 1;
      const a = points[i];
      const b = points[i + 1];
      return {
        tip: {
          x: a.x + (b.x - a.x) * frac,
          y: a.y + (b.y - a.y) * frac,
        },
        dashOffset,
      };
    }
    acc += segLen;
  }
  return { tip: points[points.length - 1], dashOffset: 0 };
}

const PILL_MAX_WIDTH = 210;
const PILL_DEFAULT_HEIGHT = 28;
const PILL_OFFSET_X = 14;
const PILL_OFFSET_Y = 15;
const PILL_FLIP_RIGHT_OFFSET = 8;
const PILL_FLIP_BOTTOM_OFFSET = 22;
const PILL_EDGE_MARGIN = 8;
const PILL_BOTTOM_MARGIN = 12;
const CURSOR_ANCHOR_SIZE = 32;
const REF_TOP_FLIP_THRESHOLD_PX = 20;

export interface AgentPillPlacement {
  flipLeft: boolean;
  flipUp: boolean;
  shiftX: number;
  shiftY: number;
}

/**
 * Computes pixel-space flip and clamping offsets for `.hi0-agent-cursor__pill`
 * from cached container and pill dimensions (zero synchronous layout reads).
 */
export function computeAgentPillPlacement(params: {
  cursorXPct: number;
  cursorYPct: number;
  containerWidth: number;
  containerHeight: number;
  pillWidth?: number;
  pillHeight?: number;
  cursorAnchorSize?: number;
}): AgentPillPlacement {
  const containerW = Math.max(1, params.containerWidth);
  const containerH = Math.max(1, params.containerHeight);
  const cursorAnchor = params.cursorAnchorSize ?? CURSOR_ANCHOR_SIZE;
  const maxAllowedW = Math.max(0, containerW - PILL_EDGE_MARGIN * 2);
  const effectivePillW = Math.min(
    PILL_MAX_WIDTH,
    maxAllowedW > 0 ? Math.min(params.pillWidth ?? PILL_MAX_WIDTH, maxAllowedW) : PILL_MAX_WIDTH,
  );
  const effectivePillH = Math.max(1, params.pillHeight ?? PILL_DEFAULT_HEIGHT);

  const cursorX = (clamp(params.cursorXPct, 0, 100) / 100) * containerW;
  const cursorY = (clamp(params.cursorYPct, 0, 100) / 100) * containerH;

  const remainingRight = containerW - cursorX;
  const flipLeft = remainingRight < PILL_OFFSET_X + effectivePillW + PILL_EDGE_MARGIN;

  const naturalLeft = flipLeft
    ? cursorX + cursorAnchor - PILL_FLIP_RIGHT_OFFSET - effectivePillW
    : cursorX + PILL_OFFSET_X;
  const minLeft = PILL_EDGE_MARGIN;
  const maxLeft = Math.max(minLeft, containerW - PILL_EDGE_MARGIN - effectivePillW);
  const clampedLeft = clamp(naturalLeft, minLeft, maxLeft);
  const shiftX = Math.round(clampedLeft - naturalLeft);

  const remainingBottom = containerH - cursorY;
  const flipUpThreshold = PILL_OFFSET_Y + effectivePillH + PILL_BOTTOM_MARGIN;
  const flipUp = remainingBottom < flipUpThreshold && cursorY > remainingBottom;

  const naturalTop = flipUp
    ? cursorY + cursorAnchor - PILL_FLIP_BOTTOM_OFFSET - effectivePillH
    : cursorY + PILL_OFFSET_Y;
  const minTop = PILL_EDGE_MARGIN;
  const maxTop = Math.max(minTop, containerH - PILL_EDGE_MARGIN - effectivePillH);
  const clampedTop = clamp(naturalTop, minTop, maxTop);
  const shiftY = Math.round(clampedTop - naturalTop);

  return { flipLeft, flipUp, shiftX, shiftY };
}

function formatCursorTransform(xPct: number, yPct: number): string {
  return `translate3d(${xPct}cqw, ${yPct}cqh, 0)`;
}

/**
 * Live multiplayer-style Agent cursor + gesture trajectory overlay inside the focused window.
 * Renders element highlights, click ripples, real-time drag glides (start -> end), and freehand strokes.
 */
export const AgentPointerOverlay = memo(function AgentPointerOverlay({
  highlight,
  win,
  cursorMorphMode = 'static',
  cursorStyleFamily = 'volantes-aero',
}: AgentPointerOverlayProps) {
  const [morphMod, setMorphMod] = useState<AgentCursorMorphModule | null>(() =>
    cursorMorphMode === 'static' ? null : cachedMorphModule,
  );
  useEffect(() => {
    if (cursorMorphMode === 'static' || morphMod) return;
    let cancelled = false;
    void loadAgentCursorMorphModule()
      .then((mod) => {
        if (!cancelled) setMorphMod(mod);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [cursorMorphMode, morphMod]);
  const winX = win.x;
  const winY = win.y;
  const winW = Math.max(1, win.width);
  const winH = Math.max(1, win.height);
  const kind = highlight.kind ?? 'element';
  const rawUserColor = (highlight.userColor || '').trim();
  const useSaltLakePalette =
    cursorMorphMode === 'static' &&
    (!rawUserColor || highlight.userId === 'hi0-builtin');
  const accentColor = useSaltLakePalette
    ? SALTLAKE_PALETTE.accent
    : rawUserColor || 'var(--hi0-accent)';
  const pillBgColor = useSaltLakePalette
    ? SALTLAKE_PALETTE.pillBg
    : rawUserColor
      ? `color-mix(in oklch, ${rawUserColor} 78%, var(--md-sys-color-shadow, black))`
      : 'color-mix(in oklch, var(--hi0-accent) 78%, var(--md-sys-color-shadow, black))';
  const { t, locale } = useI18n();
  const agentName = highlight.userDisplayName || t('activity.defaultAgentName');

  // Unique gesture key: dedupes action.intent + activity.highlight metadata updates for the
  // same gesture while cleanly restarting animation for each stroke inside a multi-stroke call.
  const gestureKey = useMemo(() => {
    return [
      highlight.actionId ?? '',
      kind,
      highlight.x,
      highlight.y,
      highlight.width,
      highlight.height,
      highlight.from?.x ?? '',
      highlight.from?.y ?? '',
      highlight.to?.x ?? '',
      highlight.to?.y ?? '',
      highlight.points?.length ?? 0,
    ].join(':');
  }, [
    highlight.actionId,
    kind,
    highlight.x,
    highlight.y,
    highlight.width,
    highlight.height,
    highlight.from?.x,
    highlight.from?.y,
    highlight.to?.x,
    highlight.to?.y,
    highlight.points?.length,
  ]);

  const animationKey = `${gestureKey}:${winX}:${winY}:${winW}:${winH}`;
  const prefersReducedMotion = usePrefersReducedMotion();

  const isAnimatedGesture =
    (kind === 'drag' && Boolean(highlight.from && highlight.to)) ||
    (kind === 'stroke' && Boolean(highlight.points && highlight.points.length >= 2));

  const [completedDragKey, setCompletedDragKey] = useState<string | null>(null);
  const rafRef = useRef<number | null>(null);
  const dragDoneRef = useRef<boolean>(false);

  const layerRef = useRef<HTMLDivElement | null>(null);
  const cursorRef = useRef<HTMLDivElement | null>(null);
  const pillRef = useRef<HTMLSpanElement | null>(null);
  const dragGlowLineRef = useRef<SVGLineElement | null>(null);
  const dragGuideLineRef = useRef<SVGLineElement | null>(null);
  const strokeGlowPolylineRef = useRef<SVGPolylineElement | null>(null);
  const strokeCorePolylineRef = useRef<SVGPolylineElement | null>(null);

  const [observedContainerSize, setObservedContainerSize] = useState<{
    width: number;
    height: number;
  } | null>(null);
  const [observedPillSize, setObservedPillSize] = useState<{
    width: number;
    height: number;
  } | null>(null);
  const containerSizeRef = useRef<{ width: number; height: number }>({
    width: winW,
    height: winH,
  });
  const pillSizeRef = useRef<{ width: number; height: number }>({
    width: PILL_MAX_WIDTH,
    height: PILL_DEFAULT_HEIGHT,
  });

  useEffect(() => {
    const layerEl = layerRef.current;
    const pillEl = pillRef.current;
    if (typeof ResizeObserver !== 'function' || (!layerEl && !pillEl)) {
      return;
    }
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const box = entry.borderBoxSize?.[0];
        const nextW = Math.round(box ? box.inlineSize : entry.contentRect.width);
        const nextH = Math.round(box ? box.blockSize : entry.contentRect.height);
        if (nextW <= 0 || nextH <= 0) continue;
        if (entry.target === layerEl) {
          if (
            containerSizeRef.current.width !== nextW ||
            containerSizeRef.current.height !== nextH
          ) {
            containerSizeRef.current = { width: nextW, height: nextH };
            setObservedContainerSize({ width: nextW, height: nextH });
          }
        } else if (entry.target === pillEl) {
          if (
            pillSizeRef.current.width !== nextW ||
            pillSizeRef.current.height !== nextH
          ) {
            pillSizeRef.current = { width: nextW, height: nextH };
            setObservedPillSize({ width: nextW, height: nextH });
          }
        }
      }
    });
    if (layerEl) observer.observe(layerEl);
    if (pillEl) observer.observe(pillEl);
    return () => {
      observer.disconnect();
    };
  }, []);

  const containerWidth = observedContainerSize?.width ?? winW;
  const containerHeight = observedContainerSize?.height ?? winH;
  if (!observedContainerSize) {
    containerSizeRef.current = { width: winW, height: winH };
  }

  const hasDragEndpoints = Boolean(highlight.from && highlight.to);

  const dragFromLocal = useMemo<Point2D | null>(() => {
    if (kind !== 'drag' || !hasDragEndpoints || !highlight.from) return null;
    return {
      x: clamp(highlight.from.x - winX, 0, winW),
      y: clamp(highlight.from.y - winY, 0, winH),
    };
  }, [kind, hasDragEndpoints, highlight.from?.x, highlight.from?.y, winX, winY, winW, winH]);

  const dragToLocal = useMemo<Point2D | null>(() => {
    if (kind !== 'drag' || !hasDragEndpoints || !highlight.to) return null;
    return {
      x: clamp(highlight.to.x - winX, 0, winW),
      y: clamp(highlight.to.y - winY, 0, winH),
    };
  }, [kind, hasDragEndpoints, highlight.to?.x, highlight.to?.y, winX, winY, winW, winH]);

  const strokePolyline = useMemo<PrecomputedPolyline | null>(() => {
    if (kind !== 'stroke' || !highlight.points || highlight.points.length === 0) {
      return null;
    }
    const localPts = highlight.points.map((p) => ({
      x: clamp(p.x - winX, 0, winW),
      y: clamp(p.y - winY, 0, winH),
    }));
    return precomputePolyline(localPts);
  }, [kind, highlight.points, winX, winY, winW, winH]);

  const staticCursorLocal = useMemo<Point2D>(() => {
    if (strokePolyline && strokePolyline.points.length === 1) {
      return strokePolyline.points[0];
    }
    if (highlight.to) {
      return {
        x: clamp(highlight.to.x - winX, 0, winW),
        y: clamp(highlight.to.y - winY, 0, winH),
      };
    }
    return {
      x: clamp(highlight.x + highlight.width / 2 - winX, 0, winW),
      y: clamp(highlight.y + highlight.height / 2 - winY, 0, winH),
    };
  }, [
    strokePolyline,
    highlight.to?.x,
    highlight.to?.y,
    highlight.x,
    highlight.y,
    highlight.width,
    highlight.height,
    winX,
    winY,
    winW,
    winH,
  ]);

  const geometryRef = useRef({
    dragFromLocal,
    dragToLocal,
    strokePolyline,
    staticCursorLocal,
    winW,
    winH,
  });
  geometryRef.current = {
    dragFromLocal,
    dragToLocal,
    strokePolyline,
    staticCursorLocal,
    winW,
    winH,
  };

  const showDragTrail = Boolean(dragFromLocal && dragToLocal);
  const dragDone = showDragTrail && (prefersReducedMotion || completedDragKey === animationKey);

  useEffect(() => {
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    dragDoneRef.current = false;

    const applyFrame = (progress: number) => {
      const {
        dragFromLocal: fromLocal,
        dragToLocal: toLocal,
        strokePolyline: polyline,
        staticCursorLocal: fallbackCursor,
        winW: width,
        winH: height,
      } = geometryRef.current;

      let cursorLocal: Point2D;
      let strokeDashOffset: number | null = null;

      if (kind === 'drag' && fromLocal && toLocal) {
        cursorLocal = {
          x: fromLocal.x + (toLocal.x - fromLocal.x) * progress,
          y: fromLocal.y + (toLocal.y - fromLocal.y) * progress,
        };
      } else if (kind === 'stroke' && polyline && polyline.points.length >= 2) {
        const sampled = samplePrecomputedPolyline(polyline, progress);
        cursorLocal = sampled.tip;
        strokeDashOffset = sampled.dashOffset;
      } else {
        cursorLocal = fallbackCursor;
      }

      const cursorXPct = clamp((cursorLocal.x / width) * 100, 0, 100);
      const cursorYPct = clamp((cursorLocal.y / height) * 100, 0, 100);
      const placement = computeAgentPillPlacement({
        cursorXPct,
        cursorYPct,
        containerWidth: containerSizeRef.current.width,
        containerHeight: containerSizeRef.current.height,
        pillWidth: pillSizeRef.current.width,
        pillHeight: pillSizeRef.current.height,
      });

      const cursorEl = cursorRef.current;
      if (cursorEl) {
        cursorEl.style.transform = formatCursorTransform(cursorXPct, cursorYPct);
        cursorEl.dataset.dragging = String(kind === 'drag' && progress < 0.99);
      }

      const pillEl = pillRef.current;
      if (pillEl) {
        pillEl.dataset.flipLeft = String(placement.flipLeft);
        pillEl.dataset.flipUp = String(placement.flipUp);
        pillEl.style.setProperty('--hi0-pill-shift-x', `${placement.shiftX}px`);
        pillEl.style.setProperty('--hi0-pill-shift-y', `${placement.shiftY}px`);
      }

      if (kind === 'drag' && fromLocal && toLocal) {
        const x2Str = String(cursorLocal.x);
        const y2Str = String(cursorLocal.y);
        if (dragGlowLineRef.current) {
          dragGlowLineRef.current.setAttribute('x2', x2Str);
          dragGlowLineRef.current.setAttribute('y2', y2Str);
        }
        if (dragGuideLineRef.current) {
          dragGuideLineRef.current.setAttribute('x2', x2Str);
          dragGuideLineRef.current.setAttribute('y2', y2Str);
        }
      }

      if (strokeDashOffset !== null) {
        const offsetStr = String(strokeDashOffset);
        if (strokeGlowPolylineRef.current) {
          strokeGlowPolylineRef.current.setAttribute('stroke-dashoffset', offsetStr);
        }
        if (strokeCorePolylineRef.current) {
          strokeCorePolylineRef.current.setAttribute('stroke-dashoffset', offsetStr);
        }
      }
    };

    if (!isAnimatedGesture || prefersReducedMotion) {
      setCompletedDragKey((prev) => (prev === null ? prev : null));
      applyFrame(1);
      return;
    }

    setCompletedDragKey((prev) => (prev === null ? prev : null));
    applyFrame(0);

    const duration = Math.max(220, Math.min(2000, highlight.durationMs ?? 360));
    const startedAt = performance.now();

    const step = (now: number) => {
      const raw = clamp((now - startedAt) / duration, 0, 1);
      const eased = kind === 'drag' ? easeInOutCubic(raw) : raw;
      applyFrame(eased);

      if (kind === 'drag' && eased >= 0.98 && !dragDoneRef.current) {
        dragDoneRef.current = true;
        setCompletedDragKey(animationKey);
      }

      if (raw < 1) {
        rafRef.current = window.requestAnimationFrame(step);
      } else {
        rafRef.current = null;
      }
    };
    rafRef.current = window.requestAnimationFrame(step);

    return () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      dragDoneRef.current = false;
    };
  }, [animationKey, isAnimatedGesture, prefersReducedMotion, highlight.durationMs, kind]);

  const initialProgress = !isAnimatedGesture || prefersReducedMotion || dragDone ? 1 : 0;

  let renderCursorLocal: Point2D;
  let initialStrokeDashOffset = 0;

  if (kind === 'drag' && dragFromLocal && dragToLocal) {
    renderCursorLocal = initialProgress >= 1 ? dragToLocal : dragFromLocal;
  } else if (kind === 'stroke' && strokePolyline && strokePolyline.points.length >= 2) {
    const sampled = samplePrecomputedPolyline(strokePolyline, initialProgress);
    renderCursorLocal = sampled.tip;
    initialStrokeDashOffset = sampled.dashOffset;
  } else {
    renderCursorLocal = staticCursorLocal;
  }

  const cursorXPct = clamp((renderCursorLocal.x / winW) * 100, 0, 100);
  const cursorYPct = clamp((renderCursorLocal.y / winH) * 100, 0, 100);
  const pillPlacement = computeAgentPillPlacement({
    cursorXPct,
    cursorYPct,
    containerWidth,
    containerHeight,
    pillWidth: observedPillSize?.width,
    pillHeight: observedPillSize?.height,
  });
  const { flipLeft, flipUp, shiftX: pillShiftX, shiftY: pillShiftY } = pillPlacement;

  const rippleLocal = dragDone && dragToLocal ? dragToLocal : renderCursorLocal;
  const rippleXPct = clamp((rippleLocal.x / winW) * 100, 0, 100);
  const rippleYPct = clamp((rippleLocal.y / winH) * 100, 0, 100);

  // Element aiming frame (for semantic element & type actions with concrete bounds)
  const elemTopPct = clamp(((highlight.y - winY) / winH) * 100, 0, 98);
  const elemBox =
    (kind === 'element' || (kind === 'type' && highlight.width > 8 && highlight.height > 8))
      ? {
          left: clamp(((highlight.x - winX) / winW) * 100, 0, 98),
          top: elemTopPct,
          width: clamp((highlight.width / winW) * 100, 2, 100),
          height: clamp((highlight.height / winH) * 100, 2, 100),
          flipRefInside: (elemTopPct / 100) * containerHeight < REF_TOP_FLIP_THRESHOLD_PX,
        }
      : null;

  const strokePathStr = strokePolyline?.pointsAttr ?? '';
  const hasStrokeLength = Boolean(strokePolyline && strokePolyline.totalLength > 0.001);

  const shortSummary = useMemo(() => {
    const localizedSummary = formatActivitySummary(highlight, locale);
    if (!localizedSummary) return '';
    return localizedSummary.length > 26
      ? `${localizedSummary.slice(0, 25)}…`
      : localizedSummary;
  }, [highlight, locale]);

  const agentCursorStyle = useAgentCursorStyle();
  const saltLakeState = useMemo(
    () => resolveSaltLakeCursorState(highlight),
    [highlight],
  );
  const saltLakeHotspot: 'tip' | 'center' =
    agentCursorStyle === 'minimal-dot'
      ? 'center'
      : saltLakeState === 'pointer' || saltLakeState === 'click'
        ? 'tip'
        : 'center';
  const [clickPulse, setClickPulse] = useState(0);
  useEffect(() => {
    if (saltLakeState === 'click') {
      setClickPulse((prev) => prev + 1);
    }
  }, [gestureKey, saltLakeState]);

  const scrollDeltaBadge = useMemo(() => {
    if (typeof highlight.deltaY !== 'number' || !Number.isFinite(highlight.deltaY) || highlight.deltaY === 0) {
      return null;
    }
    const px = Math.round(highlight.deltaY);
    return px > 0 ? `+${px}px` : `${px}px`;
  }, [highlight.deltaY]);
  const keyBadge = useMemo(() => {
    const k = highlight.keyLabel?.trim();
    return k ? k.slice(0, 20) : null;
  }, [highlight.keyLabel]);
  const refBadge = useMemo(() => {
    const r = highlight.refLabel?.trim();
    return r ? r.slice(0, 20) : null;
  }, [highlight.refLabel]);

  const taskIntent = useMemo(
    () =>
      cursorMorphMode === 'static' || !morphMod
        ? null
        : morphMod.resolveCursorTaskIntent(highlight),
    [cursorMorphMode, highlight, morphMod],
  );
  const isBeaconOnly = Boolean(
    cursorMorphMode === 'hybrid' &&
      taskIntent &&
      morphMod?.isNonSpatialTaskIntent(taskIntent),
  );
  const isActivelyDragging = kind === 'drag' && initialProgress < 0.99;

  return (
    <div
      ref={layerRef}
      className="hi0-agent-pointer-layer"
      style={
        {
          '--hi0-agent-ptr-color': accentColor,
          '--hi0-saltlake-c0': SALTLAKE_PALETTE.colors[0],
          '--hi0-saltlake-c1': SALTLAKE_PALETTE.colors[1],
          '--hi0-saltlake-c2': SALTLAKE_PALETTE.colors[2],
          '--hi0-saltlake-c3': SALTLAKE_PALETTE.colors[3],
          '--hi0-saltlake-halo': SALTLAKE_PALETTE.halo,
        } as React.CSSProperties
      }
      aria-hidden="true"
    >
      {/* 1. Semantic element aiming frame (4-color Salt Lake corner brackets + optional @e ref chip) */}
      {elemBox ? (
        <div
          className="hi0-action-highlight"
          data-saltlake="true"
          style={{
            left: `${elemBox.left}%`,
            top: `${elemBox.top}%`,
            width: `${elemBox.width}%`,
            height: `${elemBox.height}%`,
            borderColor: accentColor,
          }}
        >
          <span className="hi0-action-highlight__corner hi0-action-highlight__corner--tl" />
          <span className="hi0-action-highlight__corner hi0-action-highlight__corner--tr" />
          <span className="hi0-action-highlight__corner hi0-action-highlight__corner--br" />
          <span className="hi0-action-highlight__corner hi0-action-highlight__corner--bl" />
          {refBadge ? (
            <span
              className="hi0-action-highlight__ref"
              data-flip-inside={elemBox.flipRefInside ? 'true' : undefined}
            >
              {refBadge}
            </span>
          ) : null}
        </div>
      ) : null}

      {/* 2. SVG trajectory layer for drag & freehand stroke (exact window-local coordinate space) */}
      {showDragTrail || strokePathStr ? (
        <svg
          className="hi0-agent-pointer-svg"
          viewBox={`0 0 ${winW} ${winH}`}
          preserveAspectRatio="none"
        >
          {showDragTrail && dragFromLocal ? (
            <>
              {/* Subtle architectural under-glow */}
              <line
                ref={dragGlowLineRef}
                x1={dragFromLocal.x}
                y1={dragFromLocal.y}
                x2={renderCursorLocal.x}
                y2={renderCursorLocal.y}
                stroke={accentColor}
                strokeOpacity="0.16"
                strokeWidth="4"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              {/* Crisp 1.5px architectural drag hairline */}
              <line
                ref={dragGuideLineRef}
                x1={dragFromLocal.x}
                y1={dragFromLocal.y}
                x2={renderCursorLocal.x}
                y2={renderCursorLocal.y}
                stroke={accentColor}
                strokeOpacity="0.9"
                strokeWidth="1.6"
                strokeDasharray="5 4"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              {/* Start anchor halo + crisp salt-ivory dot */}
              <circle
                cx={dragFromLocal.x}
                cy={dragFromLocal.y}
                r="5.5"
                fill={accentColor}
                fillOpacity="0.16"
              />
              <circle
                cx={dragFromLocal.x}
                cy={dragFromLocal.y}
                r="3"
                fill={SALTLAKE_PALETTE.halo}
                stroke={accentColor}
                strokeWidth="1.75"
              />
              {/* Release anchor dot at end */}
              {dragDone && dragToLocal ? (
                <circle
                  cx={dragToLocal.x}
                  cy={dragToLocal.y}
                  r="3.5"
                  fill={accentColor}
                  fillOpacity="0.88"
                />
              ) : null}
            </>
          ) : null}

          {strokePathStr && strokePolyline ? (
            <>
              <polyline
                ref={strokeGlowPolylineRef}
                points={strokePathStr}
                fill="none"
                stroke={accentColor}
                strokeOpacity="0.18"
                strokeWidth="6"
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeDasharray={hasStrokeLength ? strokePolyline.totalLength : undefined}
                strokeDashoffset={hasStrokeLength ? initialStrokeDashOffset : 0}
              />
              <polyline
                ref={strokeCorePolylineRef}
                points={strokePathStr}
                fill="none"
                stroke={accentColor}
                strokeOpacity="0.9"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeDasharray={hasStrokeLength ? strokePolyline.totalLength : undefined}
                strokeDashoffset={hasStrokeLength ? initialStrokeDashOffset : 0}
              />
            </>
          ) : null}
        </svg>
      ) : null}

      {/* 3. Click ripple / drag release ripple */}
      {kind === 'click' || dragDone ? (
        <span
          key={`ripple-${gestureKey}-${dragDone ? 'end' : 'click'}`}
          className="hi0-agent-pointer-ripple"
          style={{
            left: `${rippleXPct}%`,
            top: `${rippleYPct}%`,
          }}
        />
      ) : null}

      {/* 4. Multiplayer-style Australian Salt Lake 8-State Agent Cursor + Edge-Aware Pill */}
      <div
        ref={cursorRef}
        className="hi0-agent-cursor"
        data-animated={isAnimatedGesture}
        data-ambient={highlight.windowKey === 'stage' ? 'true' : undefined}
        data-dragging={isActivelyDragging}
        data-saltlake-state={cursorMorphMode === 'static' ? saltLakeState : undefined}
        data-morph-mode={cursorMorphMode !== 'static' ? cursorMorphMode : undefined}
        data-style-family={cursorMorphMode !== 'static' ? cursorStyleFamily : undefined}
        data-task-intent={taskIntent ?? undefined}
        data-beacon-only={isBeaconOnly ? 'true' : undefined}
        style={{
          transform: formatCursorTransform(cursorXPct, cursorYPct),
        }}
      >
        {cursorMorphMode === 'static' || !taskIntent || !morphMod ? (
          <span
            className="hi0-agent-cursor__saltlake"
            data-hotspot={saltLakeHotspot}
            data-state={saltLakeState}
            data-cursor-style={agentCursorStyle}
          >
            <ChromaticRingGlyph
              state={saltLakeState}
              palette="saltlake"
              variant={agentCursorStyle}
              size={32}
              burstSeq={clickPulse}
            />
          </span>
        ) : isBeaconOnly ? null : (
          <morphMod.AgentCursorHead
            mode={cursorMorphMode}
            intent={taskIntent}
            styleFamily={cursorStyleFamily}
            accentColor={accentColor}
            isDragging={isActivelyDragging}
          />
        )}
        <span
          ref={pillRef}
          className="hi0-agent-cursor__pill"
          data-flip-left={flipLeft}
          data-flip-up={flipUp}
          style={
            {
              backgroundColor: pillBgColor,
              '--hi0-pill-shift-x': `${pillShiftX}px`,
              '--hi0-pill-shift-y': `${pillShiftY}px`,
            } as React.CSSProperties
          }
        >
          {isBeaconOnly && taskIntent && morphMod ? (
            <morphMod.AgentCursorPillEmblem intent={taskIntent} />
          ) : null}
          <span className="hi0-agent-cursor__name">{agentName}</span>
          {shortSummary ? (
            <>
              <span className="hi0-agent-cursor__sep" aria-hidden="true">
                ·
              </span>
              <span className="hi0-agent-cursor__summary">{shortSummary}</span>
            </>
          ) : null}
          {scrollDeltaBadge ? (
            <span className="hi0-agent-cursor__telemetry">{scrollDeltaBadge}</span>
          ) : null}
          {keyBadge ? (
            <kbd className="hi0-agent-cursor__key">{keyBadge}</kbd>
          ) : null}
        </span>
      </div>
    </div>
  );
});
