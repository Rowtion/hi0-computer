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
 * Live semantic activity matrix while running, or calm neutral marker once recorded
 * (never judges task pass/fail with checkmarks or error crosses).
 */
export function PhaseStatusCircle({
  status,
  kind,
  size = 16,
}: {
  status: LiveTracePhase['status'];
  kind?: LiveTracePhaseKind | null;
  size?: number;
  reducedMotion?: boolean;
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

  return (
    <span
      className="hi0-phase-check-circle hi0-phase-check-circle--done"
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      <span className="hi0-phase-check-dot" />
    </span>
  );
}

/**
 * Segmented neutral/accent activity ring rendered ONLY while a run is actively executing;
 * settled runs omit pass/fail badges altogether.
 */
export function RunCompletionRing({
  segments,
  status,
  size = 22,
}: {
  segments: ReadonlyArray<'done' | 'active' | 'error' | 'pending'>;
  status: 'running' | 'ok' | 'error' | 'blocked';
  size?: number;
  reducedMotion?: boolean;
}) {
  if (status !== 'running') {
    return null;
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
          const rawState = segments[idx] ?? 'pending';
          const segState =
            rawState === 'active' ? 'active' : rawState === 'done' ? 'done' : 'pending';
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
