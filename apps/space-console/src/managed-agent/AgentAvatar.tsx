import { useId } from 'react';
import {
  DEFAULT_ORB_STYLE,
  perceivedLuma,
  resolveThemeAwareOrbStyle,
  type AgentOrbStyle,
} from './orb-style';

export function AgentAvatar({
  orbStyle,
  shape = 'circle',
  theme,
}: {
  orbStyle?: AgentOrbStyle | null;
  shape?: 'circle' | 'square';
  theme?: 'light' | 'dark' | null;
}) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const clip = `hi0-av-clip-${uid}`;
  const grad = `hi0-av-grad-${uid}`;
  const rimGrad = `hi0-av-rim-${uid}`;
  const eyeBlur = `hi0-av-blur-${uid}`;
  const radius = shape === 'circle' ? 50 : 18;

  const style = resolveThemeAwareOrbStyle(orbStyle ?? DEFAULT_ORB_STYLE, theme);
  const isLight = perceivedLuma(style.bodyColor) > 0.55;
  const shadowColor = isLight ? 'rgba(13, 18, 30, 0.22)' : 'rgba(140, 210, 255, 0.30)';

  return (
    <span
      className="agent-avatar"
      data-silhouette={style.silhouette}
      data-tone={isLight ? 'light' : 'dark'}
      aria-hidden="true"
    >
      <svg viewBox="0 0 100 100" focusable="false">
        <defs>
          <clipPath id={clip}>
            <rect width="100" height="100" rx={radius} />
          </clipPath>
          <radialGradient id={grad} cx="36%" cy="28%" r="76%">
            <stop
              offset="0%"
              stopColor={isLight ? '#ffffff' : style.accentColor}
              stopOpacity={isLight ? 0.96 : 0.28}
            />
            <stop offset="52%" stopColor={style.bodyColor} stopOpacity="1" />
            <stop
              offset="100%"
              stopColor={isLight ? style.accentColor : style.bodyColor}
              stopOpacity={isLight ? 0.55 : 1}
            />
          </radialGradient>
          <linearGradient id={rimGrad} x1="0" y1="0.52" x2="0" y2="1">
            <stop offset="0%" stopColor="rgb(96 165 250)" stopOpacity="0" />
            <stop
              offset="100%"
              stopColor={style.silhouette === 'nebula' ? 'rgb(96 185 255)' : 'rgb(139 92 246)'}
              stopOpacity={String(
                Math.min(0.32, style.mistSoftness * (style.silhouette === 'nebula' ? 0.36 : 0.20)),
              )}
            />
          </linearGradient>
          <filter id={eyeBlur} x="-50%" y="-50%" width="200%" height="200%">
            <feGaussianBlur stdDeviation="1.6" />
          </filter>
        </defs>

        <g clipPath={`url(#${clip})`}>
          <rect width="100" height="100" rx={radius} fill={style.bodyColor} />
          <rect width="100" height="100" rx={radius} fill={`url(#${grad})`} />
          <rect width="100" height="100" rx={radius} fill={`url(#${rimGrad})`} />

          {style.silhouette === 'nebula' ? (
            <path
              d="M 10 61 Q 51 77 91 49"
              fill="none"
              stroke="rgba(120, 206, 255, 0.72)"
              strokeWidth="4.2"
              strokeLinecap="round"
            />
          ) : null}

          <rect
            x="1.25"
            y="1.25"
            width="97.5"
            height="97.5"
            rx={Math.max(12, radius - 1.25)}
            fill="none"
            stroke={isLight ? 'rgba(15, 23, 42, 0.12)' : 'rgba(255, 255, 255, 0.10)'}
            strokeWidth="2.4"
          />

          {/* 3D Floating Eye Cushion Shadow */}
          <g filter={`url(#${eyeBlur})`} opacity="0.76">
            <rect x="35.8" y="42.4" width="8.6" height="15.2" rx="4.3" fill={shadowColor} />
            <rect x="57.8" y="42.4" width="8.6" height="15.2" rx="4.3" fill={shadowColor} />
          </g>

          {/* Pure Vertical Rounded Capsule Eyes (|  |) */}
          <rect x="35.0" y="40.8" width="8.2" height="14.6" rx="4.1" fill={style.eyeColor} />
          <rect x="57.0" y="40.8" width="8.2" height="14.6" rx="4.1" fill={style.eyeColor} />
        </g>
      </svg>
    </span>
  );
}
