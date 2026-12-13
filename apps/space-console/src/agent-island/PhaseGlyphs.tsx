import { motion } from 'motion/react';
import {
  Clock,
  Eye,
  FilePenLine,
  FileSearch,
  FileText,
  FlaskConical,
  Globe,
  Hand,
  MousePointerClick,
  Search,
  Terminal,
} from 'lucide-react';
import type { LiveTracePhase, LiveTracePhaseKind } from '../types/activity';
import { PixelStatusMatrix, resolvePixelVariantForPhase } from './MotionPrimitives';

const CHECK_POP_SPRING = { type: 'spring' as const, stiffness: 520, damping: 28, mass: 0.65 };

/**
 * Monochrome semantic action icon for an L3 phase (`read`, `browse`, `gui`, `edit`, `test`, etc.).
 */
export function PhaseKindIcon({
  kind,
  size = 13.5,
  className,
}: {
  kind: LiveTracePhaseKind;
  size?: number;
  className?: string;
}) {
  const props = { size, className, 'aria-hidden': true as const };
  switch (kind) {
    case 'read':
      return <FileSearch {...props} />;
    case 'search':
      return <Search {...props} />;
    case 'edit':
      return <FilePenLine {...props} />;
    case 'test':
      return <FlaskConical {...props} />;
    case 'browse':
      return <Globe {...props} />;
    case 'gui':
      return <MousePointerClick {...props} />;
    case 'inspect':
      return <Eye {...props} />;
    case 'wait':
      return <Clock {...props} />;
    case 'takeover':
      return <Hand {...props} />;
    case 'run':
      return <Terminal {...props} />;
    default:
      return <FileText {...props} />;
  }
}

/**
 * Crisp solid emerald checkmark / error cross / blocked alert circle,
 * or animated semantic PixelStatusMatrix while running.
 */
export function PhaseStatusCircle({
  status,
  kind,
  size = 16,
  reducedMotion,
}: {
  status: LiveTracePhase['status'];
  kind?: LiveTracePhaseKind | null;
  size?: number;
  reducedMotion: boolean;
}) {
  if (status === 'running') {
    return (
      <span
        className="hi0-phase-check-slot"
        style={{ width: size, height: size }}
        aria-hidden="true"
      >
        <PixelStatusMatrix
          variant={resolvePixelVariantForPhase(kind)}
          color="var(--hi0-accent-text, var(--hi0-accent, #1868c4))"
          size={Math.max(12, size - 2)}
        />
      </span>
    );
  }

  const glyphSize = Math.round(size * 0.58);

  if (status === 'error') {
    return (
      <span
        className="hi0-phase-check-circle hi0-phase-check-circle--error"
        style={{ width: size, height: size }}
        aria-hidden="true"
      >
        <svg width={glyphSize} height={glyphSize} viewBox="0 0 10 10" fill="none">
          <path
            d="M2.8 2.8L7.2 7.2M7.2 2.8L2.8 7.2"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinecap="round"
          />
        </svg>
      </span>
    );
  }

  if (status === 'blocked') {
    return (
      <span
        className="hi0-phase-check-circle hi0-phase-check-circle--blocked"
        style={{ width: size, height: size }}
        aria-hidden="true"
      >
        <svg width={glyphSize} height={glyphSize} viewBox="0 0 10 10" fill="none">
          <path
            d="M5 2.4V5.5M5 7.6H5.01"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
          />
        </svg>
      </span>
    );
  }

  return (
    <motion.span
      className="hi0-phase-check-circle hi0-phase-check-circle--ok"
      style={{ width: size, height: size }}
      initial={reducedMotion ? false : { scale: 0.68, opacity: 0 }}
      animate={{ scale: 1, opacity: 1 }}
      transition={reducedMotion ? { duration: 0 } : CHECK_POP_SPRING}
      aria-hidden="true"
    >
      <svg width={glyphSize} height={glyphSize} viewBox="0 0 10 10" fill="none">
        <path
          d="M2.15 5.2L4.1 7.15L7.95 3.1"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </motion.span>
  );
}

/**
 * Segmented circular progress ring while running, morphing cleanly into a soft-filled
 * emerald check badge when completed (or crimson/amber badge on error/blocked).
 */
export function RunCompletionRing({
  segments,
  status,
  size = 22,
  reducedMotion,
}: {
  segments: ReadonlyArray<'done' | 'active' | 'error' | 'pending'>;
  status: 'running' | 'ok' | 'error' | 'blocked';
  size?: number;
  reducedMotion: boolean;
}) {
  if (status === 'ok') {
    return (
      <motion.span
        key="ring-done"
        className="hi0-run-ring-badge hi0-run-ring-badge--ok"
        style={{ width: size, height: size }}
        initial={reducedMotion ? false : { scale: 0.76, opacity: 0 }}
        animate={{ scale: 1, opacity: 1 }}
        transition={reducedMotion ? { duration: 0 } : CHECK_POP_SPRING}
        aria-hidden="true"
      >
        <svg width={size} height={size} viewBox="0 0 26 26" fill="none">
          <circle cx="13" cy="13" r="11" fill="currentColor" fillOpacity="0.14" />
          <circle cx="13" cy="13" r="10.25" stroke="currentColor" strokeWidth="1.8" strokeOpacity="0.88" />
          <motion.path
            d="M8.8 13.3L11.6 16.1L17.4 10.2"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            initial={reducedMotion ? false : { pathLength: 0 }}
            animate={{ pathLength: 1 }}
            transition={reducedMotion ? { duration: 0 } : { duration: 0.24, ease: [0.16, 1, 0.3, 1] }}
          />
        </svg>
      </motion.span>
    );
  }

  if (status === 'error' || status === 'blocked') {
    const tone = status === 'error' ? 'error' : 'blocked';
    return (
      <span
        className={`hi0-run-ring-badge hi0-run-ring-badge--${tone}`}
        style={{ width: size, height: size }}
        aria-hidden="true"
      >
        <svg width={size} height={size} viewBox="0 0 26 26" fill="none">
          <circle cx="13" cy="13" r="11" fill="currentColor" fillOpacity="0.14" />
          <circle cx="13" cy="13" r="10.25" stroke="currentColor" strokeWidth="1.8" strokeOpacity="0.88" />
          {status === 'error' ? (
            <path
              d="M10 10L16 16M16 10L10 16"
              stroke="currentColor"
              strokeWidth="1.9"
              strokeLinecap="round"
            />
          ) : (
            <path
              d="M13 9V13.6M13 16.8H13.01"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
            />
          )}
        </svg>
      </span>
    );
  }

  const count = Math.max(1, Math.min(8, segments.length || 1));
  const r = 10.25;
  const c = 2 * Math.PI * r;
  const gapDeg = count === 1 ? 72 : Math.min(28, 128 / count);
  const segDeg = 360 / count - gapDeg;
  const segLen = Math.max(2.5, (segDeg / 360) * c);

  return (
    <span className="hi0-run-ring" style={{ width: size, height: size }} aria-hidden="true">
      <svg width={size} height={size} viewBox="0 0 26 26" fill="none">
        {Array.from({ length: count }, (_, idx) => {
          const segState = segments[idx] ?? 'pending';
          const rot = -90 + idx * (360 / count) + gapDeg / 2;
          return (
            <circle
              key={idx}
              cx="13"
              cy="13"
              r={r}
              fill="none"
              strokeWidth="2.35"
              strokeLinecap="round"
              strokeDasharray={`${segLen} ${c}`}
              transform={`rotate(${rot} 13 13)`}
              className={`hi0-run-ring__seg hi0-run-ring__seg--${segState}`}
            />
          );
        })}
      </svg>
    </span>
  );
}
