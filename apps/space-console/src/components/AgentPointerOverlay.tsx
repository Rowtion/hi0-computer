import { useEffect, useMemo, useRef, useState } from 'react';
import type { LiveActivityHighlight } from '../types/activity';
import { useI18n } from '../i18n';
import { formatActivitySummary } from '../lib/activity-summary';

interface WindowRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface AgentPointerOverlayProps {
  highlight: LiveActivityHighlight;
  win: WindowRect;
}

interface Point2D {
  x: number;
  y: number;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

function computePolylineProgress(
  pts: Point2D[],
  progress: number,
): { visible: Point2D[]; tip: Point2D } {
  if (pts.length === 0) return { visible: [], tip: { x: 0, y: 0 } };
  if (pts.length === 1 || progress <= 0) return { visible: [pts[0]], tip: pts[0] };
  if (progress >= 1) return { visible: pts, tip: pts[pts.length - 1] };

  const segLengths: number[] = [];
  let totalLen = 0;
  for (let i = 1; i < pts.length; i += 1) {
    const len = Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
    segLengths.push(len);
    totalLen += len;
  }
  if (totalLen <= 0.001) return { visible: [pts[0]], tip: pts[pts.length - 1] };

  const targetDist = totalLen * progress;
  let acc = 0;
  const visible: Point2D[] = [pts[0]];
  for (let i = 0; i < segLengths.length; i += 1) {
    const segLen = segLengths[i];
    if (acc + segLen >= targetDist) {
      const remain = targetDist - acc;
      const frac = segLen > 0 ? remain / segLen : 1;
      const a = pts[i];
      const b = pts[i + 1];
      const tip = {
        x: a.x + (b.x - a.x) * frac,
        y: a.y + (b.y - a.y) * frac,
      };
      visible.push(tip);
      return { visible, tip };
    }
    acc += segLen;
    visible.push(pts[i + 1]);
  }
  return { visible: pts, tip: pts[pts.length - 1] };
}

/**
 * Live multiplayer-style Agent cursor + gesture trajectory overlay inside the focused window.
 * Renders element highlights, click ripples, real-time drag glides (start -> end), and freehand strokes.
 */
export function AgentPointerOverlay({ highlight, win }: AgentPointerOverlayProps) {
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

  const prefersReducedMotion =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const isAnimatedGesture =
    (kind === 'drag' && Boolean(highlight.from && highlight.to)) ||
    (kind === 'stroke' && Boolean(highlight.points && highlight.points.length >= 2));

  const [progress, setProgress] = useState<number>(() =>
    isAnimatedGesture && !prefersReducedMotion ? 0 : 1,
  );
  const rafRef = useRef<number | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional trigger dependencies to re-run hook when these values change
  useEffect(() => {
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (!isAnimatedGesture || prefersReducedMotion) {
      setProgress(1);
      return;
    }

    const duration = Math.max(220, Math.min(2000, highlight.durationMs ?? 360));
    const startedAt = performance.now();
    setProgress(0);

    const step = (now: number) => {
      const raw = clamp((now - startedAt) / duration, 0, 1);
      const eased = kind === 'drag' ? easeInOutCubic(raw) : raw;
      setProgress(eased);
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
    };
  }, [gestureKey, isAnimatedGesture, prefersReducedMotion, highlight.durationMs, kind]);

  // Convert desktop-logical point into window-local pixel coordinates
  const toLocal = (p: Point2D): Point2D => ({
    x: clamp(p.x - win.x, 0, winW),
    y: clamp(p.y - win.y, 0, winH),
  });

  // Compute live cursor position & optional SVG trajectory in window-local coordinates
  let cursorLocal: Point2D;
  let dragFromLocal: Point2D | null = null;
  let dragToLocal: Point2D | null = null;
  let strokeVisiblePts: Point2D[] = [];

  if (kind === 'drag' && highlight.from && highlight.to) {
    dragFromLocal = toLocal(highlight.from);
    dragToLocal = toLocal(highlight.to);
    cursorLocal = {
      x: dragFromLocal.x + (dragToLocal.x - dragFromLocal.x) * progress,
      y: dragFromLocal.y + (dragToLocal.y - dragFromLocal.y) * progress,
    };
  } else if (kind === 'stroke' && highlight.points && highlight.points.length >= 2) {
    const localPts = highlight.points.map(toLocal);
    const res = computePolylineProgress(localPts, progress);
    strokeVisiblePts = res.visible;
    cursorLocal = res.tip;
  } else if (highlight.to) {
    cursorLocal = toLocal(highlight.to);
  } else {
    cursorLocal = toLocal({
      x: highlight.x + highlight.width / 2,
      y: highlight.y + highlight.height / 2,
    });
  }

  const cursorXPct = clamp((cursorLocal.x / winW) * 100, 0, 100);
  const cursorYPct = clamp((cursorLocal.y / winH) * 100, 0, 100);
  const flipLeft = cursorXPct > 70;
  const flipUp = cursorYPct > 84;

  // Element bounding box (only for semantic element actions like ui_act)
  const elemBox =
    kind === 'element'
      ? {
          left: clamp(((highlight.x - win.x) / winW) * 100, 0, 98),
          top: clamp(((highlight.y - win.y) / winH) * 100, 0, 98),
          width: clamp((highlight.width / winW) * 100, 2, 100),
          height: clamp((highlight.height / winH) * 100, 2, 100),
        }
      : null;

  const strokePathStr =
    strokeVisiblePts.length >= 2
      ? strokeVisiblePts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')
      : '';

  const showDragTrail = Boolean(dragFromLocal && dragToLocal);
  const dragDone = showDragTrail && progress >= 0.98;
  const localizedSummary = formatActivitySummary(highlight, locale);
  const shortSummary = localizedSummary
    ? localizedSummary.length > 26
      ? `${localizedSummary.slice(0, 25)}…`
      : localizedSummary
    : '';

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
                x1={dragFromLocal.x}
                y1={dragFromLocal.y}
                x2={cursorLocal.x}
                y2={cursorLocal.y}
                stroke={accentColor}
                strokeOpacity="0.24"
                strokeWidth="6"
                strokeLinecap="round"
              />
              {/* Crisp dashed directional guide */}
              <line
                x1={dragFromLocal.x}
                y1={dragFromLocal.y}
                x2={cursorLocal.x}
                y2={cursorLocal.y}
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

          {strokePathStr ? (
            <>
              <polyline
                points={strokePathStr}
                fill="none"
                stroke={accentColor}
                strokeOpacity="0.22"
                strokeWidth="8"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              <polyline
                points={strokePathStr}
                fill="none"
                stroke={accentColor}
                strokeOpacity="0.9"
                strokeWidth="2.6"
                strokeLinecap="round"
                strokeLinejoin="round"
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
            left: `${cursorXPct}%`,
            top: `${cursorYPct}%`,
          }}
        />
      ) : null}

      {/* 4. Multiplayer-style Agent Cursor + Edge-Aware Pill */}
      <div
        className="hi0-agent-cursor"
        data-animated={isAnimatedGesture}
        data-dragging={kind === 'drag' && progress < 0.99}
        style={{
          left: `${cursorXPct}%`,
          top: `${cursorYPct}%`,
        }}
      >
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
        <span
          className="hi0-agent-cursor__pill"
          data-flip-left={flipLeft}
          data-flip-up={flipUp}
          style={{ backgroundColor: accentColor }}
        >
          <span className="hi0-agent-cursor__name">{agentName}</span>
          {shortSummary ? (
            <span className="hi0-agent-cursor__summary">· {shortSummary}</span>
          ) : null}
        </span>
      </div>
    </div>
  );
}
