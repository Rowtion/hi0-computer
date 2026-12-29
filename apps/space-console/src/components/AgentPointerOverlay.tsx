import { memo, useEffect, useMemo, useRef, useState } from 'react';
import type { LiveActivityHighlight } from '../types/activity';
import { useI18n } from '../i18n';
import { formatActivitySummary } from '../lib/activity-summary';
import type {
  AgentCursorMorphMode,
  AgentCursorStyleFamily,
} from './agent-cursor-morph';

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
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', onChange);
      return () => {
        mql.removeEventListener('change', onChange);
      };
    }
    if (typeof mql.addListener === 'function') {
      mql.addListener(onChange);
      return () => {
        mql.removeListener(onChange);
      };
    }
    return undefined;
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
  const accentColor = highlight.userColor || 'var(--hi0-accent)';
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

  const cursorRef = useRef<HTMLDivElement | null>(null);
  const pillRef = useRef<HTMLSpanElement | null>(null);
  const dragGlowLineRef = useRef<SVGLineElement | null>(null);
  const dragGuideLineRef = useRef<SVGLineElement | null>(null);
  const strokeGlowPolylineRef = useRef<SVGPolylineElement | null>(null);
  const strokeCorePolylineRef = useRef<SVGPolylineElement | null>(null);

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
      const flipLeft = cursorXPct > 70;
      const flipUp = cursorYPct > 84;

      const cursorEl = cursorRef.current;
      if (cursorEl) {
        cursorEl.style.transform = formatCursorTransform(cursorXPct, cursorYPct);
        cursorEl.dataset.dragging = String(kind === 'drag' && progress < 0.99);
      }

      const pillEl = pillRef.current;
      if (pillEl) {
        pillEl.dataset.flipLeft = String(flipLeft);
        pillEl.dataset.flipUp = String(flipUp);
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
  const flipLeft = cursorXPct > 70;
  const flipUp = cursorYPct > 84;

  const rippleLocal = dragDone && dragToLocal ? dragToLocal : renderCursorLocal;
  const rippleXPct = clamp((rippleLocal.x / winW) * 100, 0, 100);
  const rippleYPct = clamp((rippleLocal.y / winH) * 100, 0, 100);

  // Element bounding box (only for semantic element actions like ui_act)
  const elemBox =
    kind === 'element'
      ? {
          left: clamp(((highlight.x - winX) / winW) * 100, 0, 98),
          top: clamp(((highlight.y - winY) / winH) * 100, 0, 98),
          width: clamp((highlight.width / winW) * 100, 2, 100),
          height: clamp((highlight.height / winH) * 100, 2, 100),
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
      className="hi0-agent-pointer-layer"
      style={{ '--hi0-agent-ptr-color': accentColor } as React.CSSProperties}
      aria-hidden="true"
    >
      {/* 1. Semantic element highlight box (ui_act) */}
      {elemBox ? (
        <div
          className="hi0-action-highlight"
          style={{
            left: `${elemBox.left}%`,
            top: `${elemBox.top}%`,
            width: `${elemBox.width}%`,
            height: `${elemBox.height}%`,
            borderColor: accentColor,
          }}
        />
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
              {/* Soft glow trail */}
              <line
                ref={dragGlowLineRef}
                x1={dragFromLocal.x}
                y1={dragFromLocal.y}
                x2={renderCursorLocal.x}
                y2={renderCursorLocal.y}
                stroke={accentColor}
                strokeOpacity="0.24"
                strokeWidth="6"
                strokeLinecap="round"
              />
              {/* Crisp dashed directional guide */}
              <line
                ref={dragGuideLineRef}
                x1={dragFromLocal.x}
                y1={dragFromLocal.y}
                x2={renderCursorLocal.x}
                y2={renderCursorLocal.y}
                stroke={accentColor}
                strokeOpacity="0.88"
                strokeWidth="2.2"
                strokeDasharray="6 5"
                strokeLinecap="round"
              />
              {/* Start anchor halo + dot */}
              <circle
                cx={dragFromLocal.x}
                cy={dragFromLocal.y}
                r="6.5"
                fill={accentColor}
                fillOpacity="0.18"
              />
              <circle
                cx={dragFromLocal.x}
                cy={dragFromLocal.y}
                r="3.2"
                fill="#ffffff"
                stroke={accentColor}
                strokeWidth="2"
              />
              {/* Release anchor dot at end */}
              {dragDone && dragToLocal ? (
                <circle
                  cx={dragToLocal.x}
                  cy={dragToLocal.y}
                  r="4"
                  fill={accentColor}
                  fillOpacity="0.85"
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
                strokeOpacity="0.22"
                strokeWidth="8"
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
                strokeWidth="2.6"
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

      {/* 4. Multiplayer-style Agent Cursor + Edge-Aware Pill */}
      <div
        ref={cursorRef}
        className="hi0-agent-cursor"
        data-animated={isAnimatedGesture}
        data-ambient={highlight.windowKey === 'stage' ? 'true' : undefined}
        data-dragging={isActivelyDragging}
        data-morph-mode={cursorMorphMode !== 'static' ? cursorMorphMode : undefined}
        data-style-family={cursorMorphMode !== 'static' ? cursorStyleFamily : undefined}
        data-task-intent={taskIntent ?? undefined}
        data-beacon-only={isBeaconOnly ? 'true' : undefined}
        style={{
          transform: formatCursorTransform(cursorXPct, cursorYPct),
        }}
      >
        {cursorMorphMode === 'static' || !taskIntent || !morphMod ? (
          <svg
            className="hi0-agent-cursor__arrow"
            width="20"
            height="22"
            viewBox="0 0 20 22"
            fill="none"
          >
            <path
              d="M2.2 1.8L17.4 11.4L10.3 12.7L7.3 19.6L2.2 1.8Z"
              fill={accentColor}
              stroke="#ffffff"
              strokeWidth="1.65"
              strokeLinejoin="round"
            />
          </svg>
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
          style={{ backgroundColor: accentColor }}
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
        </span>
      </div>
    </div>
  );
});
