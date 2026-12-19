import { useId } from 'react';
import {
  DEFAULT_ORB_STYLE,
  normalizeClientOrbStyle,
  perceivedLuma,
  type AgentOrbStyle,
} from './orb-style';

function miniSparkPath(cx: number, cy: number, rx: number, ry: number): string {
  const inner = 0.34;
  return [
    `M ${cx} ${cy - ry}`,
    `Q ${cx + rx * inner} ${cy - ry * inner} ${cx + rx} ${cy}`,
    `Q ${cx + rx * inner} ${cy + ry * inner} ${cx} ${cy + ry}`,
    `Q ${cx - rx * inner} ${cy + ry * inner} ${cx - rx} ${cy}`,
    `Q ${cx - rx * inner} ${cy - ry * inner} ${cx} ${cy - ry} Z`,
  ].join(' ');
}

export function AgentAvatar({
  orbStyle,
  shape = 'circle',
}: {
  orbStyle?: AgentOrbStyle | null;
  shape?: 'circle' | 'square';
}) {
  const uid = useId();
  const clip = `${uid}-clip`;
  const grad = `${uid}-grad`;
  const rimGrad = `${uid}-rim`;
  const radius = shape === 'circle' ? 50 : 18;

  const style = normalizeClientOrbStyle(orbStyle ?? DEFAULT_ORB_STYLE);
  const isLight = perceivedLuma(style.bodyColor) > 0.55;

  return (
    <span className="agent-avatar" aria-hidden="true">
      <svg viewBox="0 0 100 100" focusable="false">
        <defs>
          <clipPath id={clip}>
            <rect width="100" height="100" rx={radius} />
          </clipPath>
          <radialGradient id={grad} cx="34%" cy="28%" r="76%">
            <stop
              offset="0%"
              stopColor={isLight ? '#ffffff' : style.accentColor}
              stopOpacity={isLight ? 0.92 : 0.24}
            />
            <stop offset="48%" stopColor={style.bodyColor} stopOpacity="1" />
            <stop offset="100%" stopColor={style.bodyColor} stopOpacity="1" />
          </radialGradient>
          <linearGradient id={rimGrad} x1="0" y1="0.45" x2="0" y2="1">
            <stop offset="0%" stopColor={isLight ? '#ffffff' : style.accentColor} stopOpacity="0" />
            <stop
              offset="100%"
              stopColor={isLight ? '#ffffff' : style.accentColor}
              stopOpacity={String(
                Math.min(0.22, style.mistSoftness * (isLight ? 0.22 : 0.16)),
              )}
            />
          </linearGradient>
        </defs>

        <g clipPath={`url(#${clip})`}>
          <rect width="100" height="100" rx={radius} fill={style.bodyColor} />
          <rect width="100" height="100" rx={radius} fill={`url(#${grad})`} />
          <rect width="100" height="100" rx={radius} fill={`url(#${rimGrad})`} />
          <rect
            x="1.25"
            y="1.25"
            width="97.5"
            height="97.5"
            rx={Math.max(12, radius - 1.25)}
            fill="none"
            stroke={isLight ? 'rgba(15, 23, 42, 0.12)' : 'rgba(255, 255, 255, 0.09)'}
            strokeWidth="2.5"
          />
          {style.eyeStyle === 'happy' ? (
            <>
              <path
                d="M 32 52 Q 39 44 46 52"
                fill="none"
                stroke={style.eyeColor}
                strokeWidth="4.8"
                strokeLinecap="round"
              />
              <path
                d="M 59 52 Q 66 44 73 52"
                fill="none"
                stroke={style.eyeColor}
                strokeWidth="4.8"
                strokeLinecap="round"
              />
            </>
          ) : style.eyeStyle === 'spark' ? (
            <>
              <path d={miniSparkPath(39, 48.5, 7.6, 8.8)} fill={style.eyeColor} />
              <path d={miniSparkPath(65.5, 48.5, 7.6, 8.8)} fill={style.eyeColor} />
            </>
          ) : style.eyeStyle === 'oval' ? (
            <>
              <ellipse cx="39.5" cy="48.5" rx="5.2" ry="8.4" fill={style.eyeColor} />
              <ellipse cx="65.5" cy="48.5" rx="5.2" ry="8.4" fill={style.eyeColor} />
            </>
          ) : style.eyeStyle === 'calm' ? (
            <>
              <ellipse cx="39.5" cy="50" rx="7.2" ry="3.2" fill={style.eyeColor} />
              <ellipse cx="65.5" cy="50" rx="7.2" ry="3.2" fill={style.eyeColor} />
            </>
          ) : (
            <>
              <ellipse cx="39.5" cy="48.5" rx="5.4" ry="6.7" fill={style.eyeColor} opacity="0.96" />
              <ellipse cx="65.5" cy="48.5" rx="5.4" ry="6.7" fill={style.eyeColor} opacity="0.96" />
            </>
          )}
        </g>
      </svg>
    </span>
  );
}
