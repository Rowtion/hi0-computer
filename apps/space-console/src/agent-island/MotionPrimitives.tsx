import { useEffect, useRef } from 'react';
import { AnimatePresence, m, useReducedMotion } from 'motion/react';
import './motion-primitives.css';

export type PixelStatusVariant = 'ring' | 'scan' | 'ripple' | 'pulse' | 'breathe';

export function resolvePixelVariantForPhase(kind?: string | null): PixelStatusVariant {
  switch (kind) {
    case 'read':
    case 'search':
    case 'browse':
    case 'inspect':
      return 'scan';
    case 'run':
    case 'test':
      return 'pulse';
    case 'gui':
    case 'edit':
      return 'ripple';
    case 'takeover':
    case 'wait':
      return 'breathe';
    default:
      return 'ring';
  }
}

function samplePixelIntensity(
  variant: PixelStatusVariant,
  x: number,
  y: number,
  t: number,
): number {
  const cx = 2;
  const cy = 2;
  const dx = x - cx;
  const dy = y - cy;
  const dist = Math.hypot(dx, dy);

  switch (variant) {
    case 'scan': {
      // Horizontal sweeping scanner beam with soft row falloff
      const beam = ((t * 2.6) % 6.5) - 0.75;
      const d = Math.abs(x - beam);
      if (d < 0.7) return 1 - d * 0.65;
      if (y === 2 && d < 1.5) return 0.35;
      return 0.08;
    }
    case 'pulse': {
      // Crisp equalizer / terminal heartbeat columns
      const phase = t * 4.2 + x * 0.85;
      const height = 1.2 + Math.sin(phase) * 1.15 + Math.cos(phase * 0.6) * 0.55;
      const fromBottom = 4 - y;
      if (fromBottom <= height) return 0.45 + (fromBottom / 4) * 0.55;
      return 0.08;
    }
    case 'ripple': {
      // Concentric wave expanding from center
      const wave = (t * 2.8) % 3.4;
      const ringDist = Math.abs(dist - wave);
      if (ringDist < 0.65) return 1 - ringDist * 1.1;
      return dist < 0.5 ? 0.35 : 0.08;
    }
    case 'breathe': {
      // Calm breathing inner 3x3 square for takeover / awaiting human
      const breath = 0.5 + 0.5 * Math.sin(t * 2.4);
      if (x >= 1 && x <= 3 && y >= 1 && y <= 3) {
        return dist < 0.5 ? 0.55 + breath * 0.45 : 0.25 + breath * 0.6;
      }
      return 0.07;
    }
    case 'ring':
    default: {
      // Smooth 5x5 perimeter orbit chase
      const perimeter: ReadonlyArray<readonly [number, number]> = [
        [1, 0], [2, 0], [3, 0],
        [4, 1], [4, 2], [4, 3],
        [3, 4], [2, 4], [1, 4],
        [0, 3], [0, 2], [0, 1],
      ];
      const idx = perimeter.findIndex(([px, py]) => px === x && py === y);
      if (idx === -1) {
        return dist < 0.5 ? 0.32 + 0.16 * Math.sin(t * 3.2) : 0.05;
      }
      const head = (t * 9.5) % perimeter.length;
      const delta = (head - idx + perimeter.length) % perimeter.length;
      if (delta < 3.6) return Math.max(0.12, 1 - delta / 3.6);
      return 0.12;
    }
  }
}

export interface PixelStatusMatrixProps {
  variant?: PixelStatusVariant;
  color?: string;
  size?: number;
  active?: boolean;
  className?: string;
}

/**
 * 5×5 crisp pixel status matrix driven by a lightweight rAF canvas with 0.85/frame phosphor decay.
 * Zero DOM churn per frame, full prefers-reduced-motion compliance.
 */
export function PixelStatusMatrix({
  variant = 'ring',
  color = '#60a5fa',
  size = 15,
  active = true,
  className,
}: PixelStatusMatrixProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const reducedMotion = useReducedMotion() ?? false;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(size * dpr);
    canvas.height = Math.round(size * dpr);

    const grid = 5;
    const gap = Math.max(1, size * 0.08);
    const cell = (size - gap * (grid - 1)) / grid;
    const radius = Math.max(0.6, cell * 0.28);
    const trail = new Float32Array(grid * grid);

    // Resolve CSS custom property once outside rAF and refresh only on theme attribute changes
    // so the animation loop causes zero per-frame getComputedStyle forced reflows.
    const resolveFillColor = (): string => {
      if (!color.startsWith('var(')) return color;
      const inner = color.slice(4, -1);
      const commaIdx = inner.indexOf(',');
      const varName = (commaIdx >= 0 ? inner.slice(0, commaIdx) : inner).trim();
      const fallback = (commaIdx >= 0 ? inner.slice(commaIdx + 1) : '#60a5fa').trim() || '#60a5fa';
      return getComputedStyle(canvas).getPropertyValue(varName).trim() || fallback;
    };
    let cachedFillColor = resolveFillColor();

    let themeObserver: MutationObserver | null = null;
    if (color.startsWith('var(') && typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
      themeObserver = new MutationObserver(() => {
        cachedFillColor = resolveFillColor();
      });
      themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-theme', 'data-hi0-theme'],
      });
    }

    const drawGrid = (values: Float32Array) => {
      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, size, size);
      ctx.fillStyle = cachedFillColor;

      for (let y = 0; y < grid; y += 1) {
        for (let x = 0; x < grid; x += 1) {
          const v = Math.max(0.08, Math.min(1, values[y * grid + x]));
          ctx.globalAlpha = v;
          const px = x * (cell + gap);
          const py = y * (cell + gap);
          ctx.beginPath();
          if (typeof ctx.roundRect === 'function') {
            ctx.roundRect(px, py, cell, cell, radius);
          } else {
            ctx.rect(px, py, cell, cell);
          }
          ctx.fill();
        }
      }
      ctx.restore();
    };

    if (reducedMotion || !active) {
      for (let y = 0; y < grid; y += 1) {
        for (let x = 0; x < grid; x += 1) {
          trail[y * grid + x] = samplePixelIntensity(variant, x, y, 0.8);
        }
      }
      drawGrid(trail);
      return () => {
        themeObserver?.disconnect();
      };
    }

    const isDocumentHidden = () =>
      typeof document !== 'undefined' && document.visibilityState === 'hidden';

    let rafId = 0;
    const start = performance.now();
    const tick = (now: number) => {
      rafId = 0;
      if (isDocumentHidden()) return;
      const t = (now - start) / 1000;
      for (let y = 0; y < grid; y += 1) {
        for (let x = 0; x < grid; x += 1) {
          const i = y * grid + x;
          const target = samplePixelIntensity(variant, x, y, t);
          trail[i] = Math.max(target, trail[i] * 0.85);
        }
      }
      drawGrid(trail);
      if (!isDocumentHidden()) {
        rafId = requestAnimationFrame(tick);
      }
    };

    const onVisibilityChange = () => {
      if (isDocumentHidden()) {
        if (rafId) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        }
        return;
      }
      if (!rafId) {
        rafId = requestAnimationFrame(tick);
      }
    };

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    if (!isDocumentHidden()) {
      rafId = requestAnimationFrame(tick);
    }
    return () => {
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      if (rafId) cancelAnimationFrame(rafId);
      themeObserver?.disconnect();
    };
  }, [active, color, reducedMotion, size, variant]);

  return (
    <canvas
      ref={canvasRef}
      className={className ? `hi0-pixel-matrix ${className}` : 'hi0-pixel-matrix'}
      style={{ width: size, height: size }}
      aria-hidden="true"
    />
  );
}

const DIGITS = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'] as const;

export interface RollingNumberProps {
  value: string | number;
  className?: string;
}

/**
 * NumberFlow-style rolling digit wheels with tabular-nums stability.
 * Animates only compositor transform; falls back to instant text under prefers-reduced-motion.
 */
export function RollingNumber({ value, className }: RollingNumberProps) {
  const reducedMotion = useReducedMotion() ?? false;
  const text = String(value);

  if (reducedMotion) {
    return <span className={className ? `hi0-roll-num ${className}` : 'hi0-roll-num'}>{text}</span>;
  }

  const chars = Array.from(text);

  return (
    <span
      className={className ? `hi0-roll-num ${className}` : 'hi0-roll-num'}
      aria-label={text}
    >
      {chars.map((ch, idx) => {
        const digit = ch >= '0' && ch <= '9' ? Number(ch) : -1;
        // Anchor key from right for numeric stability when digit count changes (e.g. 9 -> 10)
        const rightIdx = chars.length - 1 - idx;
        if (digit < 0) {
          return (
            <span key={`s-${rightIdx}-${ch}`} className="hi0-roll-num__sep" aria-hidden="true">
              {ch}
            </span>
          );
        }
        return (
          <span key={`d-${rightIdx}`} className="hi0-roll-num__slot" aria-hidden="true">
            <m.span
              className="hi0-roll-num__wheel"
              initial={false}
              animate={{ y: `${-digit * 10}%` }}
              transition={{ type: 'spring', stiffness: 360, damping: 32, mass: 0.72 }}
            >
              {DIGITS.map((d) => (
                <span key={d} className="hi0-roll-num__digit">
                  {d}
                </span>
              ))}
            </m.span>
          </span>
        );
      })}
    </span>
  );
}

export interface MorphingLabelProps {
  text: string;
  className?: string;
  title?: string;
  multiline?: boolean;
}

/**
 * Vertical-roll text swap with subtle 3px blur cross-fade for live Dynamic Island & button status changes.
 */
export function MorphingLabel({ text, className, title, multiline = false }: MorphingLabelProps) {
  const reducedMotion = useReducedMotion() ?? false;

  if (reducedMotion) {
    return (
      <span
        className={className}
        data-multiline={multiline ? 'true' : undefined}
        title={title ?? text}
      >
        {text}
      </span>
    );
  }

  return (
    <span
      className={className ? `hi0-morph-label ${className}` : 'hi0-morph-label'}
      data-multiline={multiline ? 'true' : undefined}
      title={title ?? text}
    >
      <AnimatePresence mode="popLayout" initial={false}>
        <m.span
          key={text}
          className="hi0-morph-label__inner"
          initial={{ opacity: 0, y: 6, filter: 'blur(3px)' }}
          animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
          exit={{ opacity: 0, y: -6, filter: 'blur(3px)' }}
          transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
        >
          {text}
        </m.span>
      </AnimatePresence>
    </span>
  );
}

