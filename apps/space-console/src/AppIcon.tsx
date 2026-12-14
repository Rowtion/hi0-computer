import { useEffect, useId, useRef, useState, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AppWindow, Terminal } from 'lucide-react';
import {
  siAirtable,
  siAudacity,
  siBlender,
  siDbeaver,
  siDiscord,
  siExcalidraw,
  siFirefox,
  siGimp,
  siGithub,
  siGoogle,
  siGooglechrome,
  siHoppscotch,
  siInkscape,
  siJupyter,
  siKeepassxc,
  siLibreofficecalc,
  siLibreofficeimpress,
  siLibreofficewriter,
  siLinear,
  siMiro,
  siNotion,
  siObsidian,
  siOverleaf,
  siReddit,
  siSiyuan,
  siSpotify,
  siSqlite,
  siTelegram,
  siThunderbird,
  siWikipedia,
  siYoutube,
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
 *  - Balanced 64×64 optical footprint (4px–6px outer margin) & strict optical centering (Videos centroid at (32, 32)).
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
  'webapp-github': {
    path: siGithub.path,
    colorFrom: '#24292F',
    colorTo: '#24292F',
    adaptiveInk: true,
    scale: 2.15,
  },
  'webapp-notion': {
    path: siNotion.path,
    colorFrom: '#1B1E25',
    colorTo: '#1B1E25',
    adaptiveInk: true,
    scale: 2.08,
  },
  'webapp-linear': {
    path: siLinear.path,
    colorFrom: '#6D78F6',
    colorTo: '#4B55C4',
    scale: 2.1,
  },
  'webapp-excalidraw': {
    path: siExcalidraw.path,
    colorFrom: '#7B77F2',
    colorTo: '#5852CC',
    scale: 2.15,
  },
  'webapp-google-workspace': {
    path: siGoogle.path,
    colorFrom: '#4285F4',
    colorTo: '#1A73E8',
    scale: 2.1,
  },
  'webapp-airtable': {
    path: siAirtable.path,
    colorFrom: '#FCB400',
    colorTo: '#F82B60',
    scale: 2.12,
  },
  'webapp-overleaf': {
    path: siOverleaf.path,
    colorFrom: '#47A141',
    colorTo: '#1B6E22',
    scale: 2.15,
  },
  'webapp-miro': {
    path: siMiro.path,
    colorFrom: '#FFD02F',
    colorTo: '#E5A800',
    scale: 2.12,
  },
  jupyterlab: {
    path: siJupyter.path,
    colorFrom: '#F37626',
    colorTo: '#D9531E',
    scale: 2.15,
  },
  'app-jupyterlab': {
    path: siJupyter.path,
    colorFrom: '#F37626',
    colorTo: '#D9531E',
    scale: 2.15,
  },
  siyuan: {
    path: siSiyuan.path,
    colorFrom: '#EF4444',
    colorTo: '#B91C1C',
    scale: 2.12,
  },
  'app-siyuan': {
    path: siSiyuan.path,
    colorFrom: '#EF4444',
    colorTo: '#B91C1C',
    scale: 2.12,
  },
  marimo: {
    path: 'M12 3a9 9 0 1 0 9 9 9 9 0 0 0-9-9zm0 3.2a5.8 5.8 0 1 1-5.8 5.8A5.8 5.8 0 0 1 12 6.2zm-1.4 3.4l5 2.4-5 2.4V9.6z',
    colorFrom: '#10B981',
    colorTo: '#047857',
    scale: 2.15,
  },
  'app-marimo': {
    path: 'M12 3a9 9 0 1 0 9 9 9 9 0 0 0-9-9zm0 3.2a5.8 5.8 0 1 1-5.8 5.8A5.8 5.8 0 0 1 12 6.2zm-1.4 3.4l5 2.4-5 2.4V9.6z',
    colorFrom: '#10B981',
    colorTo: '#047857',
    scale: 2.15,
  },
  losslesscut: {
    path: 'M12 3L3 18.5C5.6 20.1 8.7 21 12 21s6.4-.9 9-2.5L12 3zm0 5.4l4.7 8.1c-1.4.6-3 1-4.7 1s-3.3-.4-4.7-1L12 8.4z',
    colorFrom: '#F43F5E',
    colorTo: '#16A34A',
    scale: 2.15,
  },
  'app-losslesscut': {
    path: 'M12 3L3 18.5C5.6 20.1 8.7 21 12 21s6.4-.9 9-2.5L12 3zm0 5.4l4.7 8.1c-1.4.6-3 1-4.7 1s-3.3-.4-4.7-1L12 8.4z',
    colorFrom: '#F43F5E',
    colorTo: '#16A34A',
    scale: 2.15,
  },
  gimp: {
    path: siGimp.path,
    colorFrom: '#7C7065',
    colorTo: '#4F463F',
    scale: 2.2,
  },
  'app-gimp': {
    path: siGimp.path,
    colorFrom: '#7C7065',
    colorTo: '#4F463F',
    scale: 2.2,
  },
  blender: {
    path: siBlender.path,
    colorFrom: '#F59E0B',
    colorTo: '#E87D0D',
    scale: 2.15,
  },
  'app-blender': {
    path: siBlender.path,
    colorFrom: '#F59E0B',
    colorTo: '#E87D0D',
    scale: 2.15,
  },
  inkscape: {
    path: siInkscape.path,
    colorFrom: '#3B4252',
    colorTo: '#1E2330',
    adaptiveInk: true,
    scale: 2.18,
  },
  'app-inkscape': {
    path: siInkscape.path,
    colorFrom: '#3B4252',
    colorTo: '#1E2330',
    adaptiveInk: true,
    scale: 2.18,
  },
  chromium: {
    path: siGooglechrome.path,
    colorFrom: '#58A6FF',
    colorTo: '#2563EB',
    scale: 2.18,
  },
  obsidian: {
    path: siObsidian.path,
    colorFrom: '#A78BFA',
    colorTo: '#6D28D9',
    scale: 2.18,
  },
  'app-obsidian': {
    path: siObsidian.path,
    colorFrom: '#A78BFA',
    colorTo: '#6D28D9',
    scale: 2.18,
  },
  zotero: {
    path: siZotero.path,
    colorFrom: '#EF4444',
    colorTo: '#B91C1C',
    scale: 2.1,
  },
  'app-zotero': {
    path: siZotero.path,
    colorFrom: '#EF4444',
    colorTo: '#B91C1C',
    scale: 2.1,
  },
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
  'app-libreoffice-writer': {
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
  'app-libreoffice-calc': {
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
  'app-libreoffice-impress': {
    path: siLibreofficeimpress.path,
    colorFrom: '#FB923C',
    colorTo: '#EA580C',
    scale: 2.12,
  },
  sqlitebrowser: {
    path: siSqlite.path,
    colorFrom: '#38BDF8',
    colorTo: '#0369A1',
    scale: 2.14,
  },
  'app-sqlitebrowser': {
    path: siSqlite.path,
    colorFrom: '#38BDF8',
    colorTo: '#0369A1',
    scale: 2.14,
  },
  'webapp-hoppscotch': {
    path: siHoppscotch.path,
    colorFrom: '#34D399',
    colorTo: '#059669',
    scale: 2.14,
  },
  dbeaver: {
    path: siDbeaver.path,
    colorFrom: '#8D6E63',
    colorTo: '#4E342E',
    scale: 2.16,
  },
  'app-dbeaver': {
    path: siDbeaver.path,
    colorFrom: '#8D6E63',
    colorTo: '#4E342E',
    scale: 2.16,
  },
  audacity: {
    path: siAudacity.path,
    colorFrom: '#3B82F6',
    colorTo: '#1E40AF',
    scale: 2.16,
  },
  'app-audacity': {
    path: siAudacity.path,
    colorFrom: '#3B82F6',
    colorTo: '#1E40AF',
    scale: 2.16,
  },
  keepassxc: {
    path: siKeepassxc.path,
    colorFrom: '#4ADE80',
    colorTo: '#15803D',
    scale: 2.15,
  },
  'app-keepassxc': {
    path: siKeepassxc.path,
    colorFrom: '#4ADE80',
    colorTo: '#15803D',
    scale: 2.15,
  },
  thunderbird: {
    path: siThunderbird.path,
    colorFrom: '#38BDF8',
    colorTo: '#1D4ED8',
    scale: 2.18,
  },
  'app-thunderbird': {
    path: siThunderbird.path,
    colorFrom: '#38BDF8',
    colorTo: '#1D4ED8',
    scale: 2.18,
  },
};

const BRAND_BY_DOMAIN: ReadonlyArray<{ match: RegExp; spec: BrandMarkSpec }> = [
  { match: /(^|\.)github\.com$/i, spec: BRAND_BY_APP_ID['webapp-github'] },
  { match: /(^|\.)notion\.(so|com)$/i, spec: BRAND_BY_APP_ID['webapp-notion'] },
  { match: /(^|\.)linear\.app$/i, spec: BRAND_BY_APP_ID['webapp-linear'] },
  { match: /(^|\.)excalidraw\.com$/i, spec: BRAND_BY_APP_ID['webapp-excalidraw'] },
  {
    match: /(^|\.)(youtube\.com|youtu\.be)$/i,
    spec: { path: siYoutube.path, colorFrom: '#F43F5E', colorTo: '#DC2626', scale: 2.15 },
  },
  {
    match: /(^|\.)discord\.com$/i,
    spec: { path: siDiscord.path, colorFrom: '#6D7AF8', colorTo: '#4F46E5', scale: 2.15 },
  },
  {
    match: /(^|\.)spotify\.com$/i,
    spec: { path: siSpotify.path, colorFrom: '#22C55E', colorTo: '#16A34A', scale: 2.1 },
  },
  {
    match: /(^|\.)reddit\.com$/i,
    spec: { path: siReddit.path, colorFrom: '#FF6B2B', colorTo: '#E11D48', scale: 2.15 },
  },
  {
    match: /(^|\.)obsidian\.md$/i,
    spec: { path: siObsidian.path, colorFrom: '#9E7BFF', colorTo: '#6D28D9', scale: 2.15 },
  },
  {
    match: /(^|\.)(telegram\.org|t\.me)$/i,
    spec: { path: siTelegram.path, colorFrom: '#38BDF8', colorTo: '#0284C7', scale: 2.1 },
  },
  {
    match: /(^|\.)wikipedia\.org$/i,
    spec: { path: siWikipedia.path, colorFrom: '#1B1E25', colorTo: '#1B1E25', adaptiveInk: true, scale: 2.1 },
  },
  {
    match: /(^|\.)mozilla\.org$/i,
    spec: { path: siFirefox.path, colorFrom: '#FB923C', colorTo: '#EA580C', scale: 2.15 },
  },
];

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
        {/* Right petal base (Ice Blue) */}
        <circle cx="32" cy="32" r="27" fill={`url(#${rightId})`} />
        {/* Bottom-left petal (Medium Azure) */}
        <path
          d="M 43.69,38.75 L 32,59 A 27,27 0 0 1 8.62,18.5 L 20.31,38.75 Z"
          fill={`url(#${leftId})`}
        />
        {/* Top petal (Deep Cobalt) */}
        <path
          d="M 20.31,38.75 L 8.62,18.5 A 27,27 0 0 1 55.38,18.5 L 32,18.5 Z"
          fill={`url(#${topId})`}
        />
      </g>
      {/* Crisp white inner ring & sculpted cobalt core */}
      <circle cx="32" cy="32" r="13.4" fill="#FFFFFF" />
      <circle cx="32" cy="32" r="10.2" fill={`url(#${coreId})`} />
      <circle cx="32" cy="32" r="26.4" stroke="#FFFFFF" strokeOpacity="0.22" strokeWidth="1.2" />
    </svg>
  );
}

function OfficialFigmaIcon({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true">
      <g transform="translate(14.5 6) scale(1.44)">
        <path d="M6 36a6 6 0 0 0 6-6v-6H6a6 6 0 1 0 0 12Z" fill="#0ACF83" />
        <path d="M0 18a6 6 0 0 1 6-6h6v12H6a6 6 0 0 1-6-6Z" fill="#A259FF" />
        <path d="M0 6a6 6 0 0 1 6-6h6v12H6a6 6 0 0 1-6-6Z" fill="#F24E1E" />
        <path d="M12 0h6a6 6 0 1 1 0 12h-6V0Z" fill="#FF7262" />
        <path d="M24 18a6 6 0 1 1-12 0 6 6 0 0 1 12 0Z" fill="#1ABCFE" />
      </g>
    </svg>
  );
}

function OfficialVsCodeIcon({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true">
      <path d="M46.5 6.8L56.8 11.8C58.1 12.4 59 13.8 59 15.3V48.7C59 50.2 58.1 51.6 56.8 52.2L46.5 57.2C44.9 58 43 57.7 41.7 56.5L11.2 29.8C9.9 28.6 9.9 26.6 11.2 25.4L15.1 21.8C16.2 20.8 17.9 20.7 19.1 21.6L46.5 42.3V6.8Z" fill="#007ACC" />
      <path d="M46.5 57.2L56.8 52.2C58.1 51.6 59 50.2 59 48.7V15.3C59 13.8 58.1 12.4 56.8 11.8L46.5 6.8C44.9 6 43 6.3 41.7 7.5L11.2 34.2C9.9 35.4 9.9 37.4 11.2 38.6L15.1 42.2C16.2 43.2 17.9 43.3 19.1 42.4L46.5 21.7V57.2Z" fill="#1F9CF0" />
      <path d="M46.5 6.8C47.7 6.2 49.1 6.3 50.2 7L57.2 11.9C58.3 12.6 59 13.9 59 15.3V48.7C59 50.1 58.3 51.4 57.2 52.1L50.2 57C49.1 57.7 47.7 57.8 46.5 57.2V6.8Z" fill="#38BDF8" />
    </svg>
  );
}

function StoreVectorIcon({ id, size }: { id: string; size: number }) {
  const clean = id.replace(/^app-/, '').toLowerCase();
  if (clean === 'okular') {
    return (
      <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true">
        <rect x="10" y="6" width="44" height="52" rx="10" fill="#2563EB" />
        <path d="M22 18H42M22 27H42M22 36H34" stroke="#FFFFFF" strokeWidth="4.2" strokeLinecap="round" />
        <circle cx="42" cy="44" r="10" fill="#38BDF8" />
        <path d="M38 44L41 47L46.5 41" stroke="#FFFFFF" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  if (clean === 'xournalpp') {
    return (
      <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true">
        <rect x="8" y="8" width="48" height="48" rx="12" fill="#0EA5E9" />
        <path d="M19 45L45 19M19 19L45 45" stroke="#FFFFFF" strokeWidth="6" strokeLinecap="round" />
        <circle cx="48" cy="48" r="7" fill="#F59E0B" />
      </svg>
    );
  }
  if (clean === 'meld') {
    return (
      <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true">
        <circle cx="25" cy="32" r="17" fill="#3B82F6" fillOpacity="0.92" />
        <circle cx="39" cy="32" r="17" fill="#F97316" fillOpacity="0.88" />
        <path d="M32 18.5C36.6 21.8 39.5 26.6 39.5 32C39.5 37.4 36.6 42.2 32 45.5C27.4 42.2 24.5 37.4 24.5 32C24.5 26.6 27.4 21.8 32 18.5Z" fill="#FFFFFF" fillOpacity="0.9" />
      </svg>
    );
  }
  if (clean === 'baobab') {
    return (
      <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true">
        <circle cx="32" cy="32" r="24" fill="#E2E8F0" />
        <path d="M32 8A24 24 0 0 1 56 32H32V8Z" fill="#3B82F6" />
        <path d="M56 32A24 24 0 0 1 20 52.8L32 32H56Z" fill="#10B981" />
        <path d="M20 52.8A24 24 0 0 1 32 8V32L20 52.8Z" fill="#F59E0B" />
        <circle cx="32" cy="32" r="9" fill="#1E293B" />
      </svg>
    );
  }
  if (clean === 'file-roller') {
    return (
      <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true">
        <rect x="10" y="10" width="44" height="44" rx="10" fill="#D97706" />
        <rect x="10" y="10" width="44" height="16" rx="8" fill="#F59E0B" />
        <rect x="27" y="10" width="10" height="44" fill="#FEF3C7" fillOpacity="0.92" />
        <path d="M29 18H35M29 26H35M29 34H35M29 42H35" stroke="#92400E" strokeWidth="3" strokeLinecap="round" />
      </svg>
    );
  }
  if (clean === 'gnome-system-monitor') {
    return (
      <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true">
        <rect x="6" y="10" width="52" height="44" rx="11" fill="#1E293B" />
        <path d="M12 36H22L27 21L35 44L41 29L46 36H52" stroke="#34D399" strokeWidth="4.4" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  if (clean === 'btop') {
    return (
      <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true">
        <rect x="6" y="10" width="52" height="44" rx="11" fill="#0F172A" />
        <rect x="14" y="34" width="7" height="12" rx="2" fill="#22C55E" />
        <rect x="24" y="26" width="7" height="20" rx="2" fill="#38BDF8" />
        <rect x="34" y="18" width="7" height="28" rx="2" fill="#A855F7" />
        <rect x="44" y="29" width="7" height="17" rx="2" fill="#F43F5E" />
      </svg>
    );
  }
  if (clean === 'gnome-mines') {
    return (
      <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true">
        <circle cx="32" cy="32" r="15" fill="#1F2937" />
        <path d="M32 8V56M8 32H56M15 15L49 49M49 15L15 49" stroke="#374151" strokeWidth="5.5" strokeLinecap="round" />
        <circle cx="27" cy="27" r="4" fill="#F87171" />
      </svg>
    );
  }
  if (clean === 'aisleriot') {
    return (
      <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true">
        <rect x="13" y="7" width="38" height="50" rx="8" fill="#F8FAFC" stroke="#CBD5E1" strokeWidth="2.5" />
        <path d="M32 19C26 26 20 30.5 20 36C20 40.5 23.8 43 27.5 43C29.7 43 31.1 41.8 32 40.2C32.9 41.8 34.3 43 36.5 43C40.2 43 44 40.5 44 36C44 30.5 38 26 32 19Z" fill="#E11D48" />
        <path d="M29 45L32 39L35 45H29Z" fill="#E11D48" />
      </svg>
    );
  }
  if (clean === 'darktable') {
    return (
      <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true">
        <circle cx="32" cy="32" r="24" fill="#1E293B" />
        <path d="M32 12L41 26H23L32 12Z" fill="#EF4444" />
        <path d="M49 22L44 38L35 28L49 22Z" fill="#F59E0B" />
        <path d="M49 42L33 44L39 33L49 42Z" fill="#22C55E" />
        <path d="M32 52L23 38H41L32 52Z" fill="#06B6D4" />
        <path d="M15 42L20 26L29 36L15 42Z" fill="#3B82F6" />
        <path d="M15 22L31 20L25 31L15 22Z" fill="#A855F7" />
        <circle cx="32" cy="32" r="5" fill="#F8FAFC" />
      </svg>
    );
  }
  if (clean === 'geany') {
    return (
      <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true">
        <path d="M16 20H46V39C46 46.7 39.7 53 32 53H30C22.3 53 16 46.7 16 39V20Z" fill="#F59E0B" />
        <path d="M46 25H51C54.3 25 57 27.7 57 31C57 34.3 54.3 37 51 37H46" stroke="#D97706" strokeWidth="4.5" strokeLinecap="round" />
        <path d="M24 11C24 14 27 14 27 17M32 9C32 12 35 12 35 15M40 11C40 14 43 14 43 17" stroke="#EF4444" strokeWidth="3.2" strokeLinecap="round" />
      </svg>
    );
  }
  return null;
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
      {/* Back folder tab & shell */}
      <path
        d="M 6,17.5 C 6,13.6 9.1,10.5 13,10.5 H 24.4 C 26.2,10.5 27.9,11.3 29.1,12.7 L 31.8,15.8 C 32.7,16.9 34.1,17.5 35.6,17.5 H 51 C 54.9,17.5 58,20.6 58,24.5 V 48.5 C 58,52.4 54.9,55.5 51,55.5 H 13 C 9.1,55.5 6,52.4 6,48.5 Z"
        fill={`url(#${backId})`}
      />
      {/* Crisp white document sheet peek */}
      <rect x="11" y="19.5" width="42" height="6" rx="2.5" fill="#FFFFFF" fillOpacity="0.9" />
      {/* Sculpted front flap */}
      <rect x="6" y="22.5" width="52" height="33" rx="7.5" fill={`url(#${frontId})`} />
      {/* Subtle top edge specular highlight */}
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
      {/* Sleek landscape console shell (natural terminal monitor proportion, not a square tile) */}
      <rect x="5" y="10" width="54" height="44" rx="11" fill={`url(#${bezelId})`} />
      <rect x="7.5" y="12.5" width="49" height="39" rx="8.8" fill={`url(#${screenId})`} />
      {/* Subtle top rim highlight */}
      <path d="M 15,11.2 H 49" stroke="#FFFFFF" strokeOpacity="0.28" strokeWidth="1.4" strokeLinecap="round" />
      {/* Crisp developer prompt chevron & cursor */}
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

function BuiltinVideosIcon({ size }: { size: number }) {
  const uid = useId();
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id={uid} x1="6" y1="10" x2="58" y2="54" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#7C79FF" />
          <stop offset="100%" stopColor="#4842D6" />
        </linearGradient>
      </defs>
      {/* Sculpted widescreen cinema player silhouette (54×42 landscape frame) */}
      <rect x="5" y="11" width="54" height="42" rx="12" fill={`url(#${uid})`} />
      <rect x="5.8" y="11.8" width="52.4" height="40.4" rx="11.2" stroke="#FFFFFF" strokeOpacity="0.22" strokeWidth="1.5" />
      <path d="M 15,13.5 H 49" stroke="#FFFFFF" strokeOpacity="0.32" strokeWidth="1.6" strokeLinecap="round" />
      {/* Mathematically symmetric, optically centered equilateral play triangle
          Vertices: (25.5, 21), (44.55, 32), (25.5, 43) -> exact centroid (31.85, 32.0) */}
      <path
        d="M 25.5,23.9 Q 25.5,21 28.01,22.45 L 42.04,30.55 Q 44.55,32 42.04,33.45 L 28.01,41.55 Q 25.5,43 25.5,40.1 Z"
        fill="#FFFFFF"
      />
    </svg>
  );
}

function BuiltinNotesIcon({ size }: { size: number }) {
  const uid = useId();
  const sheetGrad = `${uid}-sheet`;
  const foldGrad = `${uid}-fold`;
  const accentGrad = `${uid}-accent`;
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id={sheetGrad} x1="10" y1="6" x2="54" y2="58" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FCFDFE" />
          <stop offset="100%" stopColor="#E6ECF5" />
        </linearGradient>
        <linearGradient id={foldGrad} x1="39" y1="6" x2="54" y2="21" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#D5DFEE" />
          <stop offset="100%" stopColor="#BAC8DE" />
        </linearGradient>
        <linearGradient id={accentGrad} x1="17" y1="20" x2="44" y2="48" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#3B8BF6" />
          <stop offset="100%" stopColor="#1D63D8" />
        </linearGradient>
      </defs>
      {/* Sculpted portrait document sheet with folded corner */}
      <path
        d="M 16,6 H 39.5 L 54,20.5 V 50 C 54,54.4 50.4,58 46,58 H 16 C 11.6,58 8,54.4 8,50 V 14 C 8,9.6 11.6,6 16,6 Z"
        fill={`url(#${sheetGrad})`}
      />
      <path
        d="M 16,6.75 H 39.2 L 53.25,20.8 V 50 C 53.25,54 50,57.25 46,57.25 H 16 C 12,57.25 8.75,54 8.75,50 V 14 C 8.75,10 12,6.75 16,6.75 Z"
        stroke="#181B22"
        strokeOpacity="0.12"
        strokeWidth="1.5"
      />
      {/* Dog-ear fold */}
      <path d="M 39.5,6 V 16.5 C 39.5,18.7 41.3,20.5 43.5,20.5 H 54 Z" fill={`url(#${foldGrad})`} />
      {/* Markdown / Code heading accent + clean text lines + cursor */}
      <path d="M 17,22 H 31" stroke={`url(#${accentGrad})`} strokeWidth="4" strokeLinecap="round" />
      <path d="M 17,32.5 H 45 M 17,41 H 41 M 17,49.5 H 31" stroke="#64748B" strokeOpacity="0.72" strokeWidth="3.2" strokeLinecap="round" />
      <rect x="35.5" y="46.2" width="3" height="6.6" rx="1.2" fill={`url(#${accentGrad})`} />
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
      {/* Sculpted landscape photo card */}
      <g clipPath={`url(#${clipId})`}>
        <rect x="5" y="10" width="54" height="44" fill={`url(#${uid})`} />
        <circle cx="20.5" cy="22.5" r="5.4" fill="#FEF08A" />
        {/* Secondary mountain */}
        <path d="M 24,54 L 40.5,33 C 41.8,31.4 44.2,31.4 45.5,33 L 62,54 Z" fill="#FFFFFF" fillOpacity="0.62" />
        {/* Primary mountain */}
        <path d="M 1,54 L 20.5,30.5 C 21.8,28.9 24.2,28.9 25.5,30.5 L 44.5,54 Z" fill="#FFFFFF" fillOpacity="0.95" />
      </g>
      <rect x="5.75" y="10.75" width="52.5" height="42.5" rx="10.25" stroke="#FFFFFF" strokeOpacity="0.24" strokeWidth="1.5" />
    </svg>
  );
}

function BuiltinCalculatorIcon({ size }: { size: number }) {
  const uid = useId();
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id={uid} x1="11" y1="6" x2="53" y2="58" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#4F586C" />
          <stop offset="100%" stopColor="#292E3B" />
        </linearGradient>
      </defs>
      {/* Sculpted handheld calculator body */}
      <rect x="11" y="6" width="42" height="52" rx="10.5" fill={`url(#${uid})`} />
      <rect x="11.75" y="6.75" width="40.5" height="50.5" rx="9.75" stroke="#FFFFFF" strokeOpacity="0.16" strokeWidth="1.5" />
      {/* Recessed LCD screen */}
      <rect x="16.5" y="12" width="31" height="11.5" rx="3.5" fill="#161A23" />
      <rect x="34" y="16.2" width="10" height="3" rx="1.5" fill="#60A5FA" />
      {/* Tactile keypad */}
      <rect x="16.5" y="28.5" width="8.5" height="8.5" rx="2.8" fill="#6B768E" />
      <rect x="27.75" y="28.5" width="8.5" height="8.5" rx="2.8" fill="#6B768E" />
      <rect x="39" y="28.5" width="8.5" height="8.5" rx="2.8" fill="#F59E0B" />
      <rect x="16.5" y="40.5" width="8.5" height="8.5" rx="2.8" fill="#6B768E" />
      <rect x="27.75" y="40.5" width="8.5" height="8.5" rx="2.8" fill="#6B768E" />
      <rect x="39" y="40.5" width="8.5" height="8.5" rx="2.8" fill="#F59E0B" />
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
      {/* 4 harmonious Cloud-to-Abyss sculpted tiles — zero outer box, zero clashing neon */}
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
      {/* Sculpted machined 8-tooth titanium gear */}
      <path d={PRECISION_GEAR_PATH} fill={`url(#${bodyId})`} />
      <circle cx="32" cy="32" r="14.5" stroke={`url(#${ringId})`} strokeWidth="3.2" fill="#3B4354" />
      <circle cx="32" cy="32" r="7.2" fill="#E6ECF5" />
    </svg>
  );
}

function SystemStoreIcon({ size = 34 }: { size?: number }) {
  const uid = useId();
  const topId = `${uid}-top`;
  const midId = `${uid}-mid`;
  const frontId = `${uid}-front`;
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id={topId} x1="16" y1="8" x2="48" y2="20" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#858CFF" />
          <stop offset="100%" stopColor="#4F56E5" />
        </linearGradient>
        <linearGradient id={midId} x1="11" y1="15" x2="53" y2="29" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#66C2FF" />
          <stop offset="100%" stopColor="#2074EC" />
        </linearGradient>
        <linearGradient id={frontId} x1="6" y1="23" x2="58" y2="56" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FAFCFF" />
          <stop offset="100%" stopColor="#DCE5F2" />
        </linearGradient>
      </defs>
      {/* Back app card peek */}
      <rect x="16" y="8" width="32" height="14" rx="5.5" fill={`url(#${topId})`} />
      {/* Middle app card peek */}
      <rect x="11" y="15" width="42" height="16" rx="7" fill={`url(#${midId})`} />
      {/* Front Cloud porcelain drawer body */}
      <rect x="6" y="23" width="52" height="33" rx="10" fill={`url(#${frontId})`} />
      <rect x="6.6" y="23.6" width="50.8" height="31.8" rx="9.4" stroke="#0F172A" strokeOpacity="0.1" strokeWidth="1.2" />
      <path d="M 15,25 H 49" stroke="#FFFFFF" strokeOpacity="0.92" strokeWidth="1.4" strokeLinecap="round" />
      {/* Single clean sapphire drawer handle */}
      <rect x="23" y="37" width="18" height="5" rx="2.5" fill="#2578EC" />
    </svg>
  );
}

function SystemGuideIcon({ size = 34 }: { size?: number }) {
  const uid = useId();
  const shineId = `${uid}-shine`;
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id={uid} x1="16" y1="6" x2="48" y2="48" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFE055" />
          <stop offset="55%" stopColor="#F8B018" />
          <stop offset="100%" stopColor="#E48108" />
        </linearGradient>
        <radialGradient id={shineId} cx="28" cy="20" r="18" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.52" />
          <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0" />
        </radialGradient>
      </defs>
      {/* Sculpted glowing lightbulb directly — ZERO outer box */}
      <path
        d="M 32,6 C 20.6,6 11.8,14.8 11.8,26 C 11.8,33.2 15.7,39.5 21.5,43 C 23.1,44 24.2,45.8 24.2,47.7 V 48.5 C 24.2,50.4 25.8,52 27.7,52 H 36.3 C 38.2,52 39.8,50.4 39.8,48.5 V 47.7 C 39.8,45.8 40.9,44 42.5,43 C 48.3,39.5 52.2,33.2 52.2,26 C 52.2,14.8 43.4,6 32,6 Z"
        fill={`url(#${uid})`}
      />
      <path
        d="M 32,6 C 20.6,6 11.8,14.8 11.8,26 C 11.8,33.2 15.7,39.5 21.5,43 C 23.1,44 24.2,45.8 24.2,47.7 V 48.5 C 24.2,50.4 25.8,52 27.7,52 H 36.3 C 38.2,52 39.8,50.4 39.8,48.5 V 47.7 C 39.8,45.8 40.9,44 42.5,43 C 48.3,39.5 52.2,33.2 52.2,26 C 52.2,14.8 43.4,6 32,6 Z"
        fill={`url(#${shineId})`}
      />
      <path
        d="M 28.2,38.5 V 28.5 C 28.2,26.4 29.9,24.8 32,24.8 C 34.1,24.8 35.8,26.4 35.8,28.5 V 38.5"
        stroke="#FFFFFF"
        strokeOpacity="0.92"
        strokeWidth="3"
        strokeLinecap="round"
      />
      {/* Machined screw base */}
      <rect x="25.5" y="54.5" width="13" height="4.2" rx="2.1" fill="#7D889B" />
    </svg>
  );
}

function matchDomainBrand(url?: string): BrandMarkSpec | null {
  if (!url) return null;
  try {
    const host = new URL(url).hostname;
    const hit = BRAND_BY_DOMAIN.find((entry) => entry.match.test(host));
    return hit ? hit.spec : null;
  } catch {
    return null;
  }
}

const TITLEBAR_SVG_CACHE = new Map<string, string>();

function resolveKnownVectorIconElement(
  app: { id: string; url?: string },
  size: number,
): ReactElement | null {
  const id = app.id.trim().toLowerCase();
  if (id === 'files') return <BuiltinFilesIcon size={size} />;
  if (id === 'foot' || id === 'terminal') return <BuiltinTerminalIcon size={size} />;
  if (id === 'gnome-text-editor' || id === 'notes') return <BuiltinNotesIcon size={size} />;
  if (id === 'eog' || id === 'loupe' || id === 'papers' || id === 'preview') {
    return <BuiltinPreviewIcon size={size} />;
  }
  if (
    id === 'galculator' ||
    id === 'app-galculator' ||
    id === 'gnome-calculator' ||
    id === 'app-gnome-calculator' ||
    id === 'calculator'
  ) {
    return <BuiltinCalculatorIcon size={size} />;
  }
  if (id === 'vscode' || id === 'app-vscode' || id === 'code') {
    return <OfficialVsCodeIcon size={size} />;
  }
  const bespokeStoreIcon = StoreVectorIcon({ id, size });
  if (bespokeStoreIcon) {
    return bespokeStoreIcon;
  }
  if (id === 'celluloid' || id === 'videos') {
    return <BuiltinVideosIcon size={size} />;
  }
  if (id === '__hi0_guide__' || id === 'guide') {
    return <SystemGuideIcon size={size} />;
  }
  if (id === '__hi0_activity__' || id === 'activity') {
    return <SystemActivityIcon size={size} />;
  }
  if (id === '__hi0_store__' || id === 'store') {
    return <SystemStoreIcon size={size} />;
  }
  if (id === '__hi0_settings__' || id === 'settings') {
    return <SystemSettingsIcon size={size} />;
  }
  if (id === '__hi0_launcher__' || id === 'launcher') {
    return <SystemLauncherIcon size={size} />;
  }
  if (id === 'chromium' || id === 'chromium-browser') {
    return <OfficialChromiumIcon size={size} />;
  }
  if (
    id === 'webapp-figma' ||
    (app.url &&
      /(^|\.)figma\.com$/i.test(
        (() => {
          try {
            return new URL(app.url).hostname;
          } catch {
            return '';
          }
        })(),
      ))
  ) {
    return <OfficialFigmaIcon size={size} />;
  }
  const curatedSpec = BRAND_BY_APP_ID[id] ?? BRAND_BY_APP_ID[app.id] ?? matchDomainBrand(app.url);
  if (curatedSpec) {
    return <BorderlessBrandIcon size={size} spec={curatedSpec} />;
  }
  return null;
}

/**
 * Unified sculpted vector SVG renderer for imperative DOM titlebars (WlandStage Wayland windows),
 * sharing the exact icon registry of `<AppIcon />` so every Store app, Builtin, and WebApp
 * renders its real crisp icon with zero 404s and zero SVG gradient ID collisions.
 */
export function renderFirstPartyTitlebarIconSvg(
  appId: string,
  size = 18,
  url?: string,
): string | null {
  const key = `${appId.trim().toLowerCase()}|${url ?? ''}|${size}`;
  const cached = TITLEBAR_SVG_CACHE.get(key);
  if (cached) return cached;

  const el = resolveKnownVectorIconElement({ id: appId, url }, size);
  if (!el) return null;

  const prefix = `hi0-tb-${key.replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '')}-`;
  const raw = renderToStaticMarkup(el);
  const scoped = raw
    .replace(/\bid="([^"]+)"/g, (_, idVal: string) => `id="${prefix}${idVal}"`)
    .replace(/url\(#([^)]+)\)/g, (_, idVal: string) => `url(#${prefix}${idVal})`);
  TITLEBAR_SVG_CACHE.set(key, scoped);
  return scoped;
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

export function AppIcon({ app, size = 64 }: AppIconProps) {
  // 1 & 2. First-party system apps, bespoke store icons, and official simple-icons vector marks
  const knownVector = resolveKnownVectorIconElement(app, size);
  if (knownVector) {
    return knownVector;
  }

  // 3. Installed third-party Linux desktop app icons via Hub cache.
  const canHaveRealIcon = Boolean(app.installed && app.kind !== 'cli');
  const iconUrl = canHaveRealIcon
    ? `/api/apps/${encodeURIComponent(app.id)}/icon?v=8&i=1`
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
        }}
      >
        <img
          key={iconUrl}
          ref={imgRef}
          src={iconUrl}
          alt=""
          className="hi0-real-icon__img"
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
      {app.kind === 'cli' ? (
        <Terminal size={Math.round(size * 0.44)} strokeWidth={1.8} />
      ) : app.kind === 'catalog' || app.kind === 'desktop' ? (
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
