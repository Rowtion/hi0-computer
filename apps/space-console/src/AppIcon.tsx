import { useEffect, useId, useRef, useState, type ReactElement } from 'react';
import { AppWindow, Layers, Terminal } from 'lucide-react';
import {
  siAudacity,
  siBlender,
  siDbeaver,
  siGimp,
  siInkscape,
  siKeepassxc,
  siLibreofficecalc,
  siLibreofficeimpress,
  siLibreofficewriter,
  siObsidian,
  siSqlite,
  siThunderbird,
  siZotero,
} from 'simple-icons';
import type { GuestAppInfo } from './app-catalog';

export interface AppIconProps {
  app: Pick<GuestAppInfo, 'id' | 'title' | 'kind' | 'url' | 'installed'>;
  size?: number;
}

/**
 * Hi0 HIG v2.0 — Borderless Sculpted Object Icon System.
 *
 * Rules:
 *  - ZERO outer wrapper plate / universal squircle box. Each icon is its own sculpted object.
 *  - Rich, full-bodied matte-tactile fills with unified top-left soft lighting (NO thin wireframe line art).
 *  - Balanced 64×64 optical footprint (4px–6px outer margin) & strict optical centering.
 */

function buildPrecisionGearPath(
  cx = 32,
  cy = 32,
  teeth = 8,
  outerR = 26.5,
  innerR = 20.0,
): string {
  const pts: Array<[number, number]> = [];
  const step = (Math.PI * 2) / teeth;
  const halfTip = step * 0.185;
  const halfValley = step * 0.305;
  for (let i = 0; i < teeth; i += 1) {
    const a = -Math.PI / 2 + i * step;
    const angles: Array<[number, number]> = [
      [a - halfValley, innerR],
      [a - halfTip, outerR],
      [a + halfTip, outerR],
      [a + halfValley, innerR],
    ];
    for (const [ang, r] of angles) {
      pts.push([cx + Math.cos(ang) * r, cy + Math.sin(ang) * r]);
    }
  }
  const n = pts.length;
  const blend = 0.24;
  const segs: string[] = [];
  for (let i = 0; i < n; i += 1) {
    const prev = pts[(i - 1 + n) % n];
    const curr = pts[i];
    const next = pts[(i + 1) % n];
    const ax = curr[0] + (prev[0] - curr[0]) * blend;
    const ay = curr[1] + (prev[1] - curr[1]) * blend;
    const bx = curr[0] + (next[0] - curr[0]) * blend;
    const by = curr[1] + (next[1] - curr[1]) * blend;
    segs.push(
      `${i === 0 ? `M ${ax.toFixed(2)},${ay.toFixed(2)}` : `L ${ax.toFixed(2)},${ay.toFixed(2)}`} Q ${curr[0].toFixed(2)},${curr[1].toFixed(2)} ${bx.toFixed(2)},${by.toFixed(2)}`,
    );
  }
  return `${segs.join(' ')} Z`;
}

const PRECISION_GEAR_PATH = buildPrecisionGearPath();

interface BrandMarkSpec {
  path: string;
  colorFrom: string;
  colorTo: string;
  adaptiveInk?: boolean;
  scale?: number;
}

const BRAND_BY_APP_ID: Record<string, BrandMarkSpec> = {
  gimp: { path: siGimp.path, colorFrom: '#7C7065', colorTo: '#4F463F', scale: 2.2 },
  blender: { path: siBlender.path, colorFrom: '#F59E0B', colorTo: '#E87D0D', scale: 2.15 },
  inkscape: {
    path: siInkscape.path,
    colorFrom: '#3B4252',
    colorTo: '#1E2330',
    adaptiveInk: true,
    scale: 2.18,
  },
  obsidian: { path: siObsidian.path, colorFrom: '#A78BFA', colorTo: '#6D28D9', scale: 2.18 },
  zotero: { path: siZotero.path, colorFrom: '#EF4444', colorTo: '#B91C1C', scale: 2.1 },
  'libreoffice-startcenter': {
    path: siLibreofficewriter.path,
    colorFrom: '#3B82F6',
    colorTo: '#1D4ED8',
    scale: 2.12,
  },
  'libreoffice-writer': {
    path: siLibreofficewriter.path,
    colorFrom: '#3B82F6',
    colorTo: '#1D4ED8',
    scale: 2.12,
  },
  'libreoffice-calc': {
    path: siLibreofficecalc.path,
    colorFrom: '#22C55E',
    colorTo: '#15803D',
    scale: 2.12,
  },
  'libreoffice-impress': {
    path: siLibreofficeimpress.path,
    colorFrom: '#FB923C',
    colorTo: '#EA580C',
    scale: 2.12,
  },
  sqlitebrowser: { path: siSqlite.path, colorFrom: '#38BDF8', colorTo: '#0369A1', scale: 2.14 },
  dbeaver: { path: siDbeaver.path, colorFrom: '#8D6E63', colorTo: '#4E342E', scale: 2.16 },
  audacity: { path: siAudacity.path, colorFrom: '#3B82F6', colorTo: '#1E40AF', scale: 2.16 },
  keepassxc: { path: siKeepassxc.path, colorFrom: '#4ADE80', colorTo: '#15803D', scale: 2.15 },
  thunderbird: { path: siThunderbird.path, colorFrom: '#38BDF8', colorTo: '#1D4ED8', scale: 2.18 },
};

const FALLBACK_TONES: ReadonlyArray<readonly [string, string]> = [
  ['#4F8FF7', '#2563EB'],
  ['#8B7CF6', '#5B4EE6'],
  ['#22B8A6', '#0F766E'],
  ['#F59E0B', '#D97706'],
  ['#64748B', '#334155'],
];

function hashSeed(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

function BorderlessBrandIcon({ size, spec }: { size: number; spec: BrandMarkSpec }) {
  const uid = useId();
  const scale = spec.scale ?? 2.1;
  const glyphSize = 24 * scale;
  const offset = (64 - glyphSize) / 2;
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true">
      {!spec.adaptiveInk ? (
        <defs>
          <linearGradient id={uid} x1="8" y1="6" x2="56" y2="58" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor={spec.colorFrom} />
            <stop offset="100%" stopColor={spec.colorTo} />
          </linearGradient>
        </defs>
      ) : null}
      <g transform={`translate(${offset} ${offset}) scale(${scale})`}>
        <path
          d={spec.path}
          fill={spec.adaptiveInk ? undefined : `url(#${uid})`}
          style={spec.adaptiveInk ? { fill: 'var(--hi0-ink-strong, #1B1E25)' } : undefined}
        />
      </g>
    </svg>
  );
}

function OfficialChromiumIcon({ size }: { size: number }) {
  const uid = useId();
  const topId = `${uid}-top`;
  const leftId = `${uid}-left`;
  const rightId = `${uid}-right`;
  const coreId = `${uid}-core`;
  const clipId = `${uid}-clip`;
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id={topId} x1="14" y1="6" x2="50" y2="28" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#1B66D1" />
          <stop offset="100%" stopColor="#3582F2" />
        </linearGradient>
        <linearGradient id={leftId} x1="8" y1="22" x2="36" y2="58" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#4285F4" />
          <stop offset="100%" stopColor="#6AA5FA" />
        </linearGradient>
        <linearGradient id={rightId} x1="36" y1="18" x2="56" y2="54" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#A6CBFF" />
          <stop offset="100%" stopColor="#7AB0FA" />
        </linearGradient>
        <linearGradient id={coreId} x1="22" y1="22" x2="42" y2="42" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#569BFF" />
          <stop offset="100%" stopColor="#1A6AD8" />
        </linearGradient>
        <clipPath id={clipId}>
          <circle cx="32" cy="32" r="27" />
        </clipPath>
      </defs>
      <g clipPath={`url(#${clipId})`}>
        <circle cx="32" cy="32" r="27" fill={`url(#${rightId})`} />
        <path d="M 43.69,38.75 L 32,59 A 27,27 0 0 1 8.62,18.5 L 20.31,38.75 Z" fill={`url(#${leftId})`} />
        <path d="M 20.31,38.75 L 8.62,18.5 A 27,27 0 0 1 55.38,18.5 L 32,18.5 Z" fill={`url(#${topId})`} />
      </g>
      <circle cx="32" cy="32" r="13.4" fill="#FFFFFF" />
      <circle cx="32" cy="32" r="10.2" fill={`url(#${coreId})`} />
      <circle cx="32" cy="32" r="26.4" stroke="#FFFFFF" strokeOpacity="0.22" strokeWidth="1.2" />
    </svg>
  );
}

function OfficialVsCodeIcon({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true">
      <path d="M46.5 6.8L56.8 11.8C58.1 12.4 59 13.8 59 15.3V48.7C59 50.2 58.1 51.6 56.8 52.2L46.5 57.2C44.9 58 43 57.7 41.7 56.5L11.2 29.8C9.9 28.6 9.9 26.6 11.2 25.4L15.1 21.8C16.2 20.8 17.9 20.7 19.1 21.6L46.5 42.3V6.8Z" fill="#007ACC" />
      <path d="M46.5 57.2L56.8 52.2C58.1 51.6 59 50.2 59 48.7V15.3C59 13.8 58.1 12.4 56.8 11.8L46.5 6.8C44.9 6 43 6.3 41.7 7.5L11.2 34.2C9.9 35.4 9.9 37.4 11.2 38.6L15.1 42.2C16.2 43.2 17.9 43.3 19.1 42.4L46.5 21.7V57.2Z" fill="#1F9CF0" />
      <path d="M46.5 6.8C47.7 6.2 49.1 6.3 50.2 7L57.2 11.9C58.3 12.6 59 13.9 59 15.3V48.7C58.3 51.4 57.2 52.1 57.2 52.1L50.2 57C49.1 57.7 47.7 57.8 46.5 57.2V6.8Z" fill="#38BDF8" />
    </svg>
  );
}

/* ── First-Party Hi0 System Icons (Borderless Full-Bodied Sculpted Objects) ── */

function BuiltinFilesIcon({ size }: { size: number }) {
  const uid = useId();
  const backId = `${uid}-back`;
  const frontId = `${uid}-front`;
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id={backId} x1="6" y1="9" x2="58" y2="55" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#48A0FF" />
          <stop offset="100%" stopColor="#1B6BE0" />
        </linearGradient>
        <linearGradient id={frontId} x1="6" y1="21" x2="58" y2="56" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#7AC5FF" />
          <stop offset="100%" stopColor="#2680F5" />
        </linearGradient>
      </defs>
      <path
        d="M 6,17.5 C 6,13.6 9.1,10.5 13,10.5 H 24.4 C 26.2,10.5 27.9,11.3 29.1,12.7 L 31.8,15.8 C 32.7,16.9 34.1,17.5 35.6,17.5 H 51 C 54.9,17.5 58,20.6 58,24.5 V 48.5 C 58,52.4 54.9,55.5 51,55.5 H 13 C 9.1,55.5 6,52.4 6,48.5 Z"
        fill={`url(#${backId})`}
      />
      <rect x="11" y="19.5" width="42" height="6" rx="2.5" fill="#FFFFFF" fillOpacity="0.9" />
      <rect x="6" y="22.5" width="52" height="33" rx="7.5" fill={`url(#${frontId})`} />
      <rect x="11" y="26" width="42" height="2" rx="1" fill="#FFFFFF" fillOpacity="0.34" />
    </svg>
  );
}

function BuiltinTerminalIcon({ size }: { size: number }) {
  const uid = useId();
  const bezelId = `${uid}-bezel`;
  const screenId = `${uid}-screen`;
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id={bezelId} x1="6" y1="9" x2="58" y2="55" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#4B5568" />
          <stop offset="100%" stopColor="#272D3A" />
        </linearGradient>
        <linearGradient id={screenId} x1="8" y1="13" x2="56" y2="52" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#262C3B" />
          <stop offset="100%" stopColor="#161A24" />
        </linearGradient>
      </defs>
      <rect x="5" y="10" width="54" height="44" rx="11" fill={`url(#${bezelId})`} />
      <rect x="7.5" y="12.5" width="49" height="39" rx="8.8" fill={`url(#${screenId})`} />
      <path d="M 15,11.2 H 49" stroke="#FFFFFF" strokeOpacity="0.28" strokeWidth="1.4" strokeLinecap="round" />
      <path
        d="M 16.5,24.5 L 26.5,32 L 16.5,39.5"
        stroke="#60A5FA"
        strokeWidth="4.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path d="M 31.5,39.5 H 46" stroke="#EFF3FA" strokeWidth="4.4" strokeLinecap="round" />
    </svg>
  );
}

function BuiltinPreviewIcon({ size }: { size: number }) {
  const uid = useId();
  const clipId = `${uid}-clip`;
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id={uid} x1="6" y1="10" x2="58" y2="54" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#32C8E5" />
          <stop offset="100%" stopColor="#0E9384" />
        </linearGradient>
        <clipPath id={clipId}>
          <rect x="5" y="10" width="54" height="44" rx="11" />
        </clipPath>
      </defs>
      <g clipPath={`url(#${clipId})`}>
        <rect x="5" y="10" width="54" height="44" fill={`url(#${uid})`} />
        <circle cx="20.5" cy="22.5" r="5.4" fill="#FEF08A" />
        <path d="M 24,54 L 40.5,33 C 41.8,31.4 44.2,31.4 45.5,33 L 62,54 Z" fill="#FFFFFF" fillOpacity="0.62" />
        <path d="M 1,54 L 20.5,30.5 C 21.8,28.9 24.2,28.9 25.5,30.5 L 44.5,54 Z" fill="#FFFFFF" fillOpacity="0.95" />
      </g>
      <rect x="5.75" y="10.75" width="52.5" height="42.5" rx="10.25" stroke="#FFFFFF" strokeOpacity="0.24" strokeWidth="1.5" />
    </svg>
  );
}

export function SystemLauncherIcon({ size = 34 }: { size?: number }) {
  const uid = useId();
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id={`${uid}-tl`} x1="7.5" y1="7.5" x2="29" y2="29" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#62BCFF" />
          <stop offset="100%" stopColor="#1D72E8" />
        </linearGradient>
        <linearGradient id={`${uid}-tr`} x1="35" y1="7.5" x2="56.5" y2="29" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#52DCF2" />
          <stop offset="100%" stopColor="#1296C8" />
        </linearGradient>
        <linearGradient id={`${uid}-bl`} x1="7.5" y1="35" x2="29" y2="56.5" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#728EFF" />
          <stop offset="100%" stopColor="#3F56D8" />
        </linearGradient>
        <linearGradient id={`${uid}-br`} x1="35" y1="35" x2="56.5" y2="56.5" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#7A90AC" />
          <stop offset="100%" stopColor="#3C4C63" />
        </linearGradient>
      </defs>
      <rect x="7.5" y="7.5" width="21.5" height="21.5" rx="6.8" fill={`url(#${uid}-tl)`} />
      <rect x="8.25" y="8.25" width="20" height="20" rx="6.1" stroke="#FFFFFF" strokeOpacity="0.28" strokeWidth="1" />
      <rect x="35" y="7.5" width="21.5" height="21.5" rx="6.8" fill={`url(#${uid}-tr)`} />
      <rect x="35.75" y="8.25" width="20" height="20" rx="6.1" stroke="#FFFFFF" strokeOpacity="0.28" strokeWidth="1" />
      <rect x="7.5" y="35" width="21.5" height="21.5" rx="6.8" fill={`url(#${uid}-bl)`} />
      <rect x="8.25" y="35.75" width="20" height="20" rx="6.1" stroke="#FFFFFF" strokeOpacity="0.24" strokeWidth="1" />
      <rect x="35" y="35" width="21.5" height="21.5" rx="6.8" fill={`url(#${uid}-br)`} />
      <rect x="35.75" y="35.75" width="20" height="20" rx="6.1" stroke="#FFFFFF" strokeOpacity="0.22" strokeWidth="1" />
    </svg>
  );
}

export function SystemSettingsIcon({ size = 34 }: { size?: number }) {
  const uid = useId();
  const bodyId = `${uid}-body`;
  const ringId = `${uid}-ring`;
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id={bodyId} x1="8" y1="6" x2="56" y2="58" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#94A0B4" />
          <stop offset="100%" stopColor="#525C6E" />
        </linearGradient>
        <linearGradient id={ringId} x1="16" y1="16" x2="48" y2="48" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#E2E8F0" />
          <stop offset="100%" stopColor="#9AA6BA" />
        </linearGradient>
      </defs>
      <path d={PRECISION_GEAR_PATH} fill={`url(#${bodyId})`} />
      <circle cx="32" cy="32" r="14.5" stroke={`url(#${ringId})`} strokeWidth="3.2" fill="#3B4354" />
      <circle cx="32" cy="32" r="7.2" fill="#E6ECF5" />
    </svg>
  );
}

function SystemActivityIcon({ size = 34 }: { size?: number }) {
  const uid = useId();
  const pulseId = `${uid}-pulse`;
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id={uid} x1="8" y1="6" x2="56" y2="58" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#262A36" />
          <stop offset="100%" stopColor="#141720" />
        </linearGradient>
        <linearGradient id={pulseId} x1="14" y1="32" x2="50" y2="32" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#4C95F5" />
          <stop offset="100%" stopColor="#34C77B" />
        </linearGradient>
      </defs>
      <rect x="6" y="6" width="52" height="52" rx="14" fill={`url(#${uid})`} />
      <rect x="6.5" y="6.5" width="51" height="51" rx="13.5" stroke="#FFFFFF" strokeOpacity="0.14" />
      <path
        d="M15 35H23L27.5 22L34.5 42L39.5 31L42.5 35H49"
        stroke={`url(#${pulseId})`}
        strokeWidth="4.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

const TITLEBAR_SVG_CACHE = new Map<string, string>();

function buildTitlebarSvgMarkup(appId: string, size: number, prefix: string): string | null {
  const id = appId.trim().toLowerCase();
  const svgOpen = `<svg width="${size}" height="${size}" viewBox="0 0 64 64" fill="none" aria-hidden="true">`;

  if (id === 'foot' || id === 'terminal') {
    return `${svgOpen}<defs><linearGradient id="${prefix}b" x1="6" y1="9" x2="58" y2="55" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#4B5568"/><stop offset="100%" stop-color="#272D3A"/></linearGradient><linearGradient id="${prefix}s" x1="8" y1="13" x2="56" y2="52" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#262C3B"/><stop offset="100%" stop-color="#161A24"/></linearGradient></defs><rect x="5" y="10" width="54" height="44" rx="11" fill="url(#${prefix}b)"/><rect x="7.5" y="12.5" width="49" height="39" rx="8.8" fill="url(#${prefix}s)"/><path d="M 15,11.2 H 49" stroke="#FFFFFF" stroke-opacity="0.28" stroke-width="1.4" stroke-linecap="round"/><path d="M 16.5,24.5 L 26.5,32 L 16.5,39.5" stroke="#60A5FA" stroke-width="4.4" stroke-linecap="round" stroke-linejoin="round"/><path d="M 31.5,39.5 H 46" stroke="#EFF3FA" stroke-width="4.4" stroke-linecap="round"/></svg>`;
  }

  if (id === 'files') {
    return `${svgOpen}<defs><linearGradient id="${prefix}b" x1="6" y1="9" x2="58" y2="55" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#48A0FF"/><stop offset="100%" stop-color="#1B6BE0"/></linearGradient><linearGradient id="${prefix}f" x1="6" y1="21" x2="58" y2="56" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#7AC5FF"/><stop offset="100%" stop-color="#2680F5"/></linearGradient></defs><path d="M 6,17.5 C 6,13.6 9.1,10.5 13,10.5 H 24.4 C 26.2,10.5 27.9,11.3 29.1,12.7 L 31.8,15.8 C 32.7,16.9 34.1,17.5 35.6,17.5 H 51 C 54.9,17.5 58,20.6 58,24.5 V 48.5 C 58,52.4 54.9,55.5 51,55.5 H 13 C 9.1,55.5 6,52.4 6,48.5 Z" fill="url(#${prefix}b)"/><rect x="11" y="19.5" width="42" height="6" rx="2.5" fill="#FFFFFF" fill-opacity="0.9"/><rect x="6" y="22.5" width="52" height="33" rx="7.5" fill="url(#${prefix}f)"/><rect x="11" y="26" width="42" height="2" rx="1" fill="#FFFFFF" fill-opacity="0.34"/></svg>`;
  }

  if (id === 'chromium' || id === 'chromium-browser') {
    return `${svgOpen}<defs><linearGradient id="${prefix}t" x1="14" y1="6" x2="50" y2="28" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#1B66D1"/><stop offset="100%" stop-color="#3582F2"/></linearGradient><linearGradient id="${prefix}l" x1="8" y1="22" x2="36" y2="58" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#4285F4"/><stop offset="100%" stop-color="#6AA5FA"/></linearGradient><linearGradient id="${prefix}r" x1="36" y1="18" x2="56" y2="54" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#A6CBFF"/><stop offset="100%" stop-color="#7AB0FA"/></linearGradient><linearGradient id="${prefix}c" x1="22" y1="22" x2="42" y2="42" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#569BFF"/><stop offset="100%" stop-color="#1A6AD8"/></linearGradient><clipPath id="${prefix}k"><circle cx="32" cy="32" r="27"/></clipPath></defs><g clip-path="url(#${prefix}k)"><circle cx="32" cy="32" r="27" fill="url(#${prefix}r)"/><path d="M 43.69,38.75 L 32,59 A 27,27 0 0 1 8.62,18.5 L 20.31,38.75 Z" fill="url(#${prefix}l)"/><path d="M 20.31,38.75 L 8.62,18.5 A 27,27 0 0 1 55.38,18.5 L 32,18.5 Z" fill="url(#${prefix}t)"/></g><circle cx="32" cy="32" r="13.4" fill="#FFFFFF"/><circle cx="32" cy="32" r="10.2" fill="url(#${prefix}c)"/><circle cx="32" cy="32" r="26.4" stroke="#FFFFFF" stroke-opacity="0.22" stroke-width="1.2"/></svg>`;
  }

  if (id === 'vscode' || id === 'code') {
    return `${svgOpen}<path d="M46.5 6.8L56.8 11.8C58.1 12.4 59 13.8 59 15.3V48.7C59 50.2 58.1 51.6 56.8 52.2L46.5 57.2C44.9 58 43 57.7 41.7 56.5L11.2 29.8C9.9 28.6 9.9 26.6 11.2 25.4L15.1 21.8C16.2 20.8 17.9 20.7 19.1 21.6L46.5 42.3V6.8Z" fill="#007ACC"/><path d="M46.5 57.2L56.8 52.2C58.1 51.6 59 50.2 59 48.7V15.3C59 13.8 58.1 12.4 56.8 11.8L46.5 6.8C44.9 6 43 6.3 41.7 7.5L11.2 34.2C9.9 35.4 9.9 37.4 11.2 38.6L15.1 42.2C16.2 43.2 17.9 43.3 19.1 42.4L46.5 21.7V57.2Z" fill="#1F9CF0"/><path d="M46.5 6.8C47.7 6.2 49.1 6.3 50.2 7L57.2 11.9C58.3 12.6 59 13.9 59 15.3V48.7C58.3 51.4 57.2 52.1 57.2 52.1L50.2 57C49.1 57.7 47.7 57.8 46.5 57.2V6.8Z" fill="#38BDF8"/></svg>`;
  }

  if (id === '__hi0_activity__' || id === 'activity') {
    return `${svgOpen}<defs><linearGradient id="${prefix}bg" x1="8" y1="6" x2="56" y2="58" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#262A36"/><stop offset="100%" stop-color="#141720"/></linearGradient><linearGradient id="${prefix}p" x1="14" y1="32" x2="50" y2="32" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#4C95F5"/><stop offset="100%" stop-color="#34C77B"/></linearGradient></defs><rect x="6" y="6" width="52" height="52" rx="14" fill="url(#${prefix}bg)"/><rect x="6.5" y="6.5" width="51" height="51" rx="13.5" stroke="#FFFFFF" stroke-opacity="0.14"/><path d="M15 35H23L27.5 22L34.5 42L39.5 31L42.5 35H49" stroke="url(#${prefix}p)" stroke-width="4.2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  }

  if (id === '__hi0_artifacts__' || id === 'artifacts') {
    return `${svgOpen}<defs><linearGradient id="${prefix}abg" x1="8" y1="6" x2="56" y2="58" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#1E6FD9"/><stop offset="100%" stop-color="#124799"/></linearGradient></defs><rect x="6" y="6" width="52" height="52" rx="14" fill="url(#${prefix}abg)"/><rect x="6.5" y="6.5" width="51" height="51" rx="13.5" stroke="#FFFFFF" stroke-opacity="0.22"/><path d="M32 18L47 25.5L32 33L17 25.5L32 18Z" fill="#FFFFFF" fill-opacity="0.95"/><path d="M17 32.5L32 40L47 32.5" stroke="#FFFFFF" stroke-opacity="0.82" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/><path d="M17 39.5L32 47L47 39.5" stroke="#FFFFFF" stroke-opacity="0.62" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  }

  if (id === '__hi0_settings__' || id === 'settings') {
    return `${svgOpen}<defs><linearGradient id="${prefix}b" x1="8" y1="6" x2="56" y2="58" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#94A0B4"/><stop offset="100%" stop-color="#525C6E"/></linearGradient><linearGradient id="${prefix}r" x1="16" y1="16" x2="48" y2="48" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#E2E8F0"/><stop offset="100%" stop-color="#9AA6BA"/></linearGradient></defs><path d="${PRECISION_GEAR_PATH}" fill="url(#${prefix}b)"/><circle cx="32" cy="32" r="14.5" stroke="url(#${prefix}r)" stroke-width="3.2" fill="#3B4354"/><circle cx="32" cy="32" r="7.2" fill="#E6ECF5"/></svg>`;
  }

  if (id === 'preview') {
    return `${svgOpen}<defs><linearGradient id="${prefix}g" x1="6" y1="10" x2="58" y2="54" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#32C8E5"/><stop offset="100%" stop-color="#0E9384"/></linearGradient><clipPath id="${prefix}k"><rect x="5" y="10" width="54" height="44" rx="11"/></clipPath></defs><g clip-path="url(#${prefix}k)"><rect x="5" y="10" width="54" height="44" fill="url(#${prefix}g)"/><circle cx="20.5" cy="22.5" r="5.4" fill="#FEF08A"/><path d="M 24,54 L 40.5,33 C 41.8,31.4 44.2,31.4 45.5,33 L 62,54 Z" fill="#FFFFFF" fill-opacity="0.62"/><path d="M 1,54 L 20.5,30.5 C 21.8,28.9 24.2,28.9 25.5,30.5 L 44.5,54 Z" fill="#FFFFFF" fill-opacity="0.95"/></g><rect x="5.75" y="10.75" width="52.5" height="42.5" rx="10.25" stroke="#FFFFFF" stroke-opacity="0.24" stroke-width="1.5"/></svg>`;
  }

  const spec = BRAND_BY_APP_ID[id] ?? BRAND_BY_APP_ID[appId];
  if (spec) {
    const scale = spec.scale ?? 2.1;
    const offset = (64 - 24 * scale) / 2;
    const defs = spec.adaptiveInk
      ? ''
      : `<defs><linearGradient id="${prefix}g" x1="8" y1="6" x2="56" y2="58" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="${spec.colorFrom}"/><stop offset="100%" stop-color="${spec.colorTo}"/></linearGradient></defs>`;
    const fillAttr = spec.adaptiveInk
      ? `style="fill:var(--hi0-ink-strong, #1B1E25)"`
      : `fill="url(#${prefix}g)"`;
    return `${svgOpen}${defs}<g transform="translate(${offset} ${offset}) scale(${scale})"><path d="${spec.path}" ${fillAttr}/></g></svg>`;
  }

  return null;
}

/**
 * Lightweight zero-dependency inline SVG string renderer for imperative DOM titlebars
 * (WlandStage Wayland windows). Uses direct inline SVG templates (no SSR serializer) while
 * preserving exact icon artwork and collision-free gradient IDs.
 */
export function renderFirstPartyTitlebarIconSvg(
  appId: string,
  size = 18,
  url?: string,
): string | null {
  const key = `${appId.trim().toLowerCase()}|${url ?? ''}|${size}`;
  const cached = TITLEBAR_SVG_CACHE.get(key);
  if (cached) return cached;

  const prefix = `hi0-tb-${key.replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '')}-`;
  const markup = buildTitlebarSvgMarkup(appId, size, prefix);
  if (!markup) return null;

  TITLEBAR_SVG_CACHE.set(key, markup);
  return markup;
}

function SystemArtifactsIcon({ size }: { size: number }) {
  const uid = useId();
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id={`${uid}-bg`} x1="8" y1="6" x2="56" y2="58" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#2A7CE6" />
          <stop offset="100%" stopColor="#134B9E" />
        </linearGradient>
      </defs>
      <rect x="6" y="6" width="52" height="52" rx="14" fill={`url(#${uid}-bg)`} />
      <rect x="6.5" y="6.5" width="51" height="51" rx="13.5" stroke="#FFFFFF" strokeOpacity="0.2" />
      <path d="M32 18L47 25.5L32 33L17 25.5L32 18Z" fill="#FFFFFF" fillOpacity="0.96" />
      <path d="M17 32.5L32 40L47 32.5" stroke="#FFFFFF" strokeOpacity="0.84" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M17 39.5L32 47L47 39.5" stroke="#FFFFFF" strokeOpacity="0.62" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function resolveKnownVectorIconElement(
  app: { id: string; url?: string },
  size: number,
): ReactElement | null {
  const id = app.id.trim().toLowerCase();
  if (id === 'files') return <BuiltinFilesIcon size={size} />;
  if (id === 'foot' || id === 'terminal') return <BuiltinTerminalIcon size={size} />;
  if (id === 'preview') return <BuiltinPreviewIcon size={size} />;
  if (id === 'vscode' || id === 'code') return <OfficialVsCodeIcon size={size} />;
  if (id === '__hi0_activity__' || id === 'activity') return <SystemActivityIcon size={size} />;
  if (id === '__hi0_artifacts__' || id === 'artifacts') return <SystemArtifactsIcon size={size} />;
  if (id === '__hi0_settings__' || id === 'settings') return <SystemSettingsIcon size={size} />;
  if (id === '__hi0_launcher__' || id === 'launcher') return <SystemLauncherIcon size={size} />;
  if (id === 'chromium' || id === 'chromium-browser') return <OfficialChromiumIcon size={size} />;
  const curatedSpec = BRAND_BY_APP_ID[id] ?? BRAND_BY_APP_ID[app.id];
  if (curatedSpec) {
    return <BorderlessBrandIcon size={size} spec={curatedSpec} />;
  }
  return null;
}

export function AppIcon({ app, size = 64 }: AppIconProps) {
  const knownVector = resolveKnownVectorIconElement(app, size);
  if (knownVector) {
    return knownVector;
  }

  const isPinnedArtifact = app.id.startsWith('__hi0_artifact__:');
  const canHaveRealIcon = Boolean(
    isPinnedArtifact ? app.url : app.installed && app.kind !== 'cli',
  );
  const iconUrl = canHaveRealIcon
    ? isPinnedArtifact
      ? (app.url ?? null)
      : `/api/apps/${encodeURIComponent(app.id)}/icon?v=8&i=1`
    : null;

  const imgRef = useRef<HTMLImageElement | null>(null);
  const [imgFailed, setImgFailed] = useState(false);
  const [imgLoaded, setImgLoaded] = useState(false);

  useEffect(() => {
    setImgFailed(false);
    const el = imgRef.current;
    if (el && el.complete && el.naturalWidth > 0) {
      setImgLoaded(true);
    } else {
      setImgLoaded(false);
    }
  }, [iconUrl]);

  const radius = Math.max(6, Math.round(size * 0.22));
  const [bg1, bg2] = FALLBACK_TONES[hashSeed(app.id) % FALLBACK_TONES.length];
  const monogram = (app.title?.trim() || app.id).slice(0, 2).toUpperCase();

  if (iconUrl && !imgFailed) {
    return (
      <span
        className="hi0-real-icon"
        data-loaded={imgLoaded}
        style={{
          width: `${size}px`,
          height: `${size}px`,
          ...(isPinnedArtifact ? { borderRadius: `${radius}px`, overflow: 'hidden' } : {}),
        }}
      >
        <img
          key={iconUrl}
          ref={imgRef}
          src={iconUrl}
          alt=""
          className="hi0-real-icon__img"
          style={isPinnedArtifact ? { objectFit: 'cover', width: '100%', height: '100%' } : undefined}
          loading="lazy"
          decoding="async"
          draggable={false}
          onLoad={() => setImgLoaded(true)}
          onError={() => setImgFailed(true)}
        />
      </span>
    );
  }

  return (
    <span
      className="hi0-fallback-icon"
      style={{
        width: `${size}px`,
        height: `${size}px`,
        borderRadius: `${radius}px`,
        background: `linear-gradient(180deg, ${bg1} 0%, ${bg2} 100%)`,
      }}
      aria-hidden="true"
    >
      {isPinnedArtifact ? (
        <Layers size={Math.round(size * 0.44)} strokeWidth={1.75} />
      ) : app.kind === 'cli' ? (
        <Terminal size={Math.round(size * 0.44)} strokeWidth={1.8} />
      ) : app.kind === 'desktop' ? (
        <AppWindow size={Math.round(size * 0.44)} strokeWidth={1.75} />
      ) : (
        <span
          className="hi0-fallback-icon__text"
          style={{ fontSize: `${Math.max(12, Math.round(size * 0.34))}px` }}
        >
          {monogram}
        </span>
      )}
    </span>
  );
}
