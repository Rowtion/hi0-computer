import { useId } from 'react';
import type { LiveActivityHighlight } from '../types/activity';

export type AgentCursorMorphMode = 'static' | 'os-morph' | 'anchor-badge' | 'hybrid';

export type AgentCursorStyleFamily =
  | 'figma-tag'
  | 'aero-prism'
  | 'orb-companion'
  | 'coral-precision'
  | 'bibata-drop'
  | 'volantes-aero'
  | 'hi0-spirit'
  | 'googledot-geo'
  | 'future-cyber'
  | 'catppuccin-kite';

export type AgentCursorTaskIntent =
  | 'move'
  | 'click'
  | 'drag'
  | 'stroke'
  | 'type'
  | 'inspect'
  | 'code'
  | 'thinking'
  | 'takeover';

const NON_SPATIAL_INTENTS = new Set<AgentCursorTaskIntent>(['code', 'thinking', 'takeover']);

export function isNonSpatialTaskIntent(intent: AgentCursorTaskIntent): boolean {
  return NON_SPATIAL_INTENTS.has(intent);
}

/**
 * Derives the semantic cursor intent directly from real protocol fields
 * (`tool`, `kind`, `windowKey`, `summaryI18n`) without requiring extra payload fields.
 */
export function resolveCursorTaskIntent(
  highlight: LiveActivityHighlight,
): AgentCursorTaskIntent {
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
  if (kind === 'drag') return 'drag';
  if (kind === 'stroke') return 'stroke';
  if (tool === 'ui_type' || tool === 'type') return 'type';
  if (
    tool === 'ui_observe' ||
    tool === 'ui_screenshot' ||
    tool === 'hi0_screenshot' ||
    tool === 'read_page' ||
    tool === 'inspect'
  ) {
    return 'inspect';
  }
  if (
    tool === 'hi0_execute' ||
    tool === 'shell_exec' ||
    tool === 'workspace_files' ||
    tool === 'shell' ||
    tool === 'bash' ||
    tool === 'write_file' ||
    tool === 'edit_file'
  ) {
    return 'code';
  }
  if (
    tool === 'hi0_search' ||
    tool === 'ui_wait' ||
    tool === 'thinking' ||
    (highlight.windowKey === 'stage' && kind === 'move')
  ) {
    return 'thinking';
  }
  if (kind === 'click' || kind === 'element' || tool === 'ui_act') {
    return 'click';
  }
  return 'move';
}

interface AgentCursorHeadProps {
  mode: Exclude<AgentCursorMorphMode, 'static'>;
  intent: AgentCursorTaskIntent;
  styleFamily: AgentCursorStyleFamily;
  accentColor: string;
  isDragging: boolean;
}

/**
 * Six distinct stylized primary pointer silhouettes inspired by Bibata Modern,
 * Volantes, Hi0 Spirit Orb + Antigravity, GoogleDot, Future/Cyber HUD, and Catppuccin.
 * Every silhouette intentionally departs from standard black OS system arrows
 * so users separate their physical mouse from the AI Agent cursor in < 100ms.
 */
function renderStylizedPointer(
  family: AgentCursorStyleFamily,
  accentColor: string,
  gradId: string,
) {
  const primary = `var(--hi0-cursor-primary, ${accentColor})`;
  const secondary = `var(--hi0-cursor-secondary, color-mix(in oklch, ${primary} 76%, var(--hi0-accent-on)))`;
  const deep = `color-mix(in oklch, ${primary} 78%, var(--md-sys-color-shadow))`;
  const obsidian = 'color-mix(in srgb, var(--md-sys-color-shadow) 92%, var(--hi0-ink-strong))';

  switch (family) {
    case 'figma-tag':
      /* Curated #1: Figma Multiplayer-grade crisp vector arrow with razor paint-order outer halo */
      return (
        <svg
          className="hi0-agent-cursor__arrow hi0-cursor-glyph hi0-cursor-glyph--arrow hi0-cursor-glyph--figma"
          width="22"
          height="22"
          viewBox="0 0 22 22"
          fill="none"
        >
          <path
            className="hi0-cursor-glyph__body"
            d="M3.2 2.4L17.4 10.1C18.0 10.42 17.86 11.34 17.18 11.48L11.22 12.66C10.65 12.78 10.18 13.2 9.98 13.75L7.95 19.2C7.7 19.86 6.75 19.78 6.62 19.08L3.2 2.4Z"
            fill={primary}
            stroke="var(--hi0-accent-on)"
            strokeWidth="2.2"
            paintOrder="stroke fill"
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        </svg>
      );

    case 'aero-prism':
      /* Curated #2: Antigravity-inspired dual-facet sculptural prism wing with specular upper bevel */
      return (
        <svg
          className="hi0-agent-cursor__arrow hi0-cursor-glyph hi0-cursor-glyph--arrow hi0-cursor-glyph--prism"
          width="23"
          height="23"
          viewBox="0 0 23 23"
          fill="none"
        >
          <defs>
            <linearGradient id={gradId} x1="3" y1="2" x2="18" y2="20" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor={secondary} />
              <stop offset="52%" stopColor={primary} />
              <stop offset="100%" stopColor={deep} />
            </linearGradient>
          </defs>
          <path
            className="hi0-cursor-glyph__body"
            d="M3.0 2.2L18.4 9.75C19.05 10.07 18.92 11.02 18.22 11.18L11.6 12.65L8.25 19.65C7.92 20.32 6.94 20.18 6.8 19.44L3.0 2.2Z"
            fill={`url(#${gradId})`}
            stroke="var(--hi0-accent-on)"
            strokeWidth="2.2"
            paintOrder="stroke fill"
            strokeLinejoin="round"
          />
          <path
            d="M3.7 3.0L17.4 10.25L11.05 11.65L3.7 3.0Z"
            fill="var(--hi0-accent-on)"
            fillOpacity="0.34"
          />
          <circle cx="14.9" cy="15.8" r="1.55" fill={secondary} stroke="var(--hi0-accent-on)" strokeWidth="1.2" paintOrder="stroke fill" />
        </svg>
      );

    case 'orb-companion':
      /* Curated #3: Signature Hi0 Spirit Companion — micro precision tip + trailing obsidian twin-eye Spirit Orb */
      return (
        <svg
          className="hi0-agent-cursor__arrow hi0-cursor-glyph hi0-cursor-glyph--arrow hi0-cursor-glyph--companion"
          width="26"
          height="26"
          viewBox="0 0 26 26"
          fill="none"
        >
          <defs>
            <linearGradient id={gradId} x1="4" y1="3" x2="22" y2="22" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor={secondary} />
              <stop offset="100%" stopColor={primary} />
            </linearGradient>
          </defs>
          {/* Razor precision tip anchored cleanly at (3,2.5) */}
          <path
            d="M3.0 2.5L11.2 6.6L6.8 10.6L3.0 2.5Z"
            fill={primary}
            stroke="var(--hi0-accent-on)"
            strokeWidth="2.0"
            paintOrder="stroke fill"
            strokeLinejoin="round"
          />
          {/* Trailing miniature Hi0 Spirit Orb with vivid electric halo & twin luminous eyes */}
          <circle
            className="hi0-cursor-glyph__body"
            cx="14.2"
            cy="15.0"
            r="6.6"
            fill={obsidian}
            stroke={`url(#${gradId})`}
            strokeWidth="2.6"
            paintOrder="stroke fill"
          />
          <circle
            cx="14.2"
            cy="15.0"
            r="7.9"
            stroke="var(--hi0-accent-on)"
            strokeOpacity="0.92"
            strokeWidth="1.2"
          />
          <ellipse cx="12.3" cy="14.8" rx="1.05" ry="1.7" fill="var(--hi0-accent-on)" />
          <ellipse cx="16.1" cy="14.8" rx="1.05" ry="1.7" fill="var(--hi0-accent-on)" />
        </svg>
      );

    case 'coral-precision':
      /* Curated #4: High-contrast sculpted warm teardrop dart with crisp outer halo — pops over blue/white apps & 2048 */
      return (
        <svg
          className="hi0-agent-cursor__arrow hi0-cursor-glyph hi0-cursor-glyph--arrow hi0-cursor-glyph--coral"
          width="22"
          height="22"
          viewBox="0 0 22 22"
          fill="none"
        >
          <defs>
            <linearGradient id={gradId} x1="3" y1="2" x2="17" y2="19" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor={secondary} />
              <stop offset="55%" stopColor={primary} />
              <stop offset="100%" stopColor={deep} />
            </linearGradient>
          </defs>
          <path
            className="hi0-cursor-glyph__body"
            d="M3.5 2.7C3.42 2.0 4.18 1.56 4.8 1.94L16.9 9.55C17.88 10.16 17.64 11.62 16.52 11.94L12.1 13.18C11.42 13.38 10.88 13.9 10.64 14.56L8.95 19.05C8.5 20.22 6.84 20.06 6.62 18.82L3.5 2.7Z"
            fill={`url(#${gradId})`}
            stroke="var(--hi0-accent-on)"
            strokeWidth="2.3"
            paintOrder="stroke fill"
            strokeLinejoin="round"
            strokeLinecap="round"
          />
          <path
            d="M5.4 4.8L12.4 9.2"
            stroke="var(--hi0-accent-on)"
            strokeOpacity="0.42"
            strokeWidth="1.25"
            strokeLinecap="round"
          />
        </svg>
      );

    case 'bibata-drop':
      /* Bibata Modern inspired: lush G2-continuous rounded teardrop with soft inner crescent sheen */
      return (
        <svg
          className="hi0-agent-cursor__arrow hi0-cursor-glyph hi0-cursor-glyph--arrow hi0-cursor-glyph--bibata"
          width="24"
          height="24"
          viewBox="0 0 24 24"
          fill="none"
        >
          <defs>
            <linearGradient id={gradId} x1="3" y1="2" x2="18" y2="21" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor={secondary} />
              <stop offset="55%" stopColor={primary} />
              <stop offset="100%" stopColor={deep} />
            </linearGradient>
          </defs>
          <path
            className="hi0-cursor-glyph__body"
            d="M4.2 3.1C4.2 2.25 5.08 1.78 5.82 2.22L18.1 9.85C19.35 10.62 19.08 12.48 17.68 12.92L13.15 14.32C12.35 14.56 11.72 15.18 11.42 15.96L9.75 20.18C9.2 21.56 7.2 21.38 6.86 19.92L4.2 3.1Z"
            fill={`url(#${gradId})`}
            stroke="var(--hi0-accent-on)"
            strokeWidth="2.4"
            paintOrder="stroke fill"
            strokeLinejoin="round"
            strokeLinecap="round"
          />
          <path
            d="M6.4 5.5L13.5 10.1"
            stroke="var(--hi0-accent-on)"
            strokeOpacity="0.46"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </svg>
      );

    case 'volantes-aero':
      /* Volantes inspired: swept aerodynamic swallowtail dart with concave crescent tail & bright upper facet */
      return (
        <svg
          className="hi0-agent-cursor__arrow hi0-cursor-glyph hi0-cursor-glyph--arrow hi0-cursor-glyph--volantes"
          width="24"
          height="24"
          viewBox="0 0 24 24"
          fill="none"
        >
          <defs>
            <linearGradient id={gradId} x1="3" y1="2" x2="20" y2="19" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor={secondary} />
              <stop offset="100%" stopColor={primary} />
            </linearGradient>
          </defs>
          <path
            className="hi0-cursor-glyph__body"
            d="M3.2 2.2L19.4 10.5C20.05 10.84 19.92 11.82 19.2 11.96L12.75 13.2C11.75 13.4 10.95 14.18 10.74 15.18L9.32 21.1C9.15 21.82 8.18 21.96 7.82 21.3L3.2 2.2Z"
            fill={`url(#${gradId})`}
            stroke="var(--hi0-accent-on)"
            strokeWidth="2.4"
            paintOrder="stroke fill"
            strokeLinejoin="round"
          />
          {/* Aerodynamic upper wing bevel facet */}
          <path
            d="M4.6 3.5L17.9 10.9L11.8 12.1L4.6 3.5Z"
            fill="var(--hi0-accent-on)"
            fillOpacity="0.26"
          />
        </svg>
      );

    case 'hi0-spirit':
      /* Hi0 Spirit Orb + Google Antigravity inspired: obsidian living core wrapped in vivid luminous cobalt-cyan rim + twin micro eyes */
      return (
        <svg
          className="hi0-agent-cursor__arrow hi0-cursor-glyph hi0-cursor-glyph--arrow hi0-cursor-glyph--spirit"
          width="26"
          height="26"
          viewBox="0 0 26 26"
          fill="none"
        >
          <defs>
            <linearGradient id={gradId} x1="3" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor={secondary} />
              <stop offset="100%" stopColor={primary} />
            </linearGradient>
          </defs>
          {/* Outer vibrant glowing shell (unmistakable electric aura separating from OS black arrow) */}
          <path
            className="hi0-cursor-glyph__spirit-aura"
            d="M3.6 2.8C3.5 2.0 4.35 1.55 5.05 1.98L20.5 11.1C21.55 11.72 21.32 13.32 20.12 13.64L14.2 15.22C13.38 15.44 12.74 16.08 12.5 16.9L10.75 22.15C10.35 23.34 8.65 23.22 8.38 22.0L3.6 2.8Z"
            fill={obsidian}
            stroke={`url(#${gradId})`}
            strokeWidth="3.6"
            strokeLinejoin="round"
          />
          {/* Razor white outer rim for contrast on dark surfaces */}
          <path
            d="M3.6 2.8C3.5 2.0 4.35 1.55 5.05 1.98L20.5 11.1C21.55 11.72 21.32 13.32 20.12 13.64L14.2 15.22C13.38 15.44 12.74 16.08 12.5 16.9L10.75 22.15C10.35 23.34 8.65 23.22 8.38 22.0L3.6 2.8Z"
            fill={obsidian}
            stroke={`url(#${gradId})`}
            strokeWidth="1.9"
            strokeLinejoin="round"
          />
          {/* Twin signature Hi0 Spirit eyes glowing softly inside the obsidian dart */}
          <ellipse cx="9.2" cy="11.2" rx="1.05" ry="1.65" fill="var(--hi0-accent-on)" />
          <ellipse cx="12.2" cy="11.6" rx="1.05" ry="1.65" fill="var(--hi0-accent-on)" />
        </svg>
      );

    case 'googledot-geo':
      /* GoogleDot inspired: clean geometric dart + floating vibrant satellite orb nested in its tail notch */
      return (
        <svg
          className="hi0-agent-cursor__arrow hi0-cursor-glyph hi0-cursor-glyph--arrow hi0-cursor-glyph--googledot"
          width="25"
          height="25"
          viewBox="0 0 25 25"
          fill="none"
        >
          <path
            className="hi0-cursor-glyph__body"
            d="M3.6 2.6L18.4 10.6C19.1 11.0 18.95 12.05 18.18 12.24L11.55 13.85L8.6 19.65C8.22 20.38 7.12 20.22 6.96 19.4L3.6 2.6Z"
            fill={primary}
            stroke="var(--hi0-accent-on)"
            strokeWidth="2.7"
            strokeLinejoin="round"
          />
          {/* Floating GoogleDot jewel orb nested cleanly in the concave tail */}
          <circle
            className="hi0-cursor-glyph__satellite"
            cx="15.8"
            cy="17.8"
            r="3.35"
            fill={secondary}
            stroke="var(--hi0-accent-on)"
            strokeWidth="1.8"
          />
        </svg>
      );

    case 'future-cyber':
      /* Future / VisionOS HUD inspired: split-chevron tactical hollow frame + floating vivid diamond energy core */
      return (
        <svg
          className="hi0-agent-cursor__arrow hi0-cursor-glyph hi0-cursor-glyph--arrow hi0-cursor-glyph--future"
          width="25"
          height="25"
          viewBox="0 0 25 25"
          fill="none"
        >
          <defs>
            <linearGradient id={gradId} x1="3" y1="2" x2="21" y2="20" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor={secondary} />
              <stop offset="100%" stopColor={primary} />
            </linearGradient>
          </defs>
          {/* Hollow geometric chevron outer blade */}
          <path
            className="hi0-cursor-glyph__body"
            d="M3.4 2.4L20.0 10.2L15.2 12.3L6.6 7.5L9.2 16.8L6.8 20.8L3.4 2.4Z"
            fill={`url(#${gradId})`}
            stroke="var(--hi0-accent-on)"
            strokeWidth="2.4"
            strokeLinejoin="round"
          />
          {/* Floating glowing diamond core inside the open chevron */}
          <path
            className="hi0-cursor-glyph__core"
            d="M14.2 13.4L17.4 16.6L14.2 19.8L11.0 16.6L14.2 13.4Z"
            fill={secondary}
            stroke="var(--hi0-accent-on)"
            strokeWidth="1.45"
            strokeLinejoin="round"
          />
        </svg>
      );

    case 'catppuccin-kite':
      /* Catppuccin / Origami Candy inspired: two-tone faceted origami kite with bright pastel-vivid split */
      return (
        <svg
          className="hi0-agent-cursor__arrow hi0-cursor-glyph hi0-cursor-glyph--arrow hi0-cursor-glyph--catppuccin"
          width="24"
          height="24"
          viewBox="0 0 24 24"
          fill="none"
        >
          <path
            className="hi0-cursor-glyph__body"
            d="M4.0 2.6C3.9 1.95 4.65 1.55 5.22 1.92L18.6 10.5C19.45 11.05 19.2 12.35 18.22 12.56L12.6 13.75L9.65 20.1C9.22 21.02 7.85 20.85 7.65 19.85L4.0 2.6Z"
            fill={primary}
            stroke="var(--hi0-accent-on)"
            strokeWidth="2.7"
            strokeLinejoin="round"
          />
          {/* Bright pastel-vivid origami top-left wing */}
          <path
            d="M4.6 2.8L18.1 11.4L12.0 12.8L4.6 2.8Z"
            fill={secondary}
          />
          {/* Subtle spine highlight ridge */}
          <path
            d="M4.8 3.2L12.1 13.0"
            stroke="var(--hi0-accent-on)"
            strokeOpacity="0.52"
            strokeWidth="1.15"
            strokeLinecap="round"
          />
        </svg>
      );
  }
}

function renderMorphGlyph(
  intent: AgentCursorTaskIntent,
  family: AgentCursorStyleFamily,
  accentColor: string,
  isDragging: boolean,
  gradId: string,
) {
  const primary = `var(--hi0-cursor-primary, ${accentColor})`;
  const secondary = `var(--hi0-cursor-secondary, color-mix(in oklch, ${primary} 76%, var(--hi0-accent-on)))`;
  const isSpirit = family === 'hi0-spirit';
  const obsidian = 'color-mix(in srgb, var(--md-sys-color-shadow) 92%, var(--hi0-ink-strong))';
  const bodyFill = isSpirit ? obsidian : `url(#${gradId})`;
  const bodyStroke = isSpirit ? primary : 'var(--hi0-accent-on)';

  switch (intent) {
    case 'move':
      return renderStylizedPointer(family, accentColor, gradId);

    case 'click':
      return (
        <svg
          className="hi0-agent-cursor__arrow hi0-cursor-glyph hi0-cursor-glyph--click"
          width="24"
          height="24"
          viewBox="0 0 24 24"
          fill="none"
        >
          <defs>
            <linearGradient id={gradId} x1="4" y1="2" x2="18" y2="21" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor={secondary} />
              <stop offset="100%" stopColor={primary} />
            </linearGradient>
          </defs>
          {/* Stylized vivid pointing hand — fingertip hotspot aligned at (9.2, 2.8) */}
          <path
            className="hi0-cursor-glyph__body"
            d="M9.2 2.8C10.05 2.8 10.7 3.45 10.7 4.3V10.05C11.15 9.65 11.8 9.55 12.35 9.85C12.75 10.05 13.0 10.4 13.15 10.8C13.65 10.45 14.35 10.45 14.85 10.85C15.15 11.1 15.35 11.45 15.45 11.85C15.95 11.6 16.6 11.7 17.0 12.1C17.35 12.45 17.55 12.95 17.55 13.5V16.1C17.55 18.85 15.4 21.0 12.65 21.0H10.55C8.8 21.0 7.25 20.0 6.45 18.45L4.25 14.35C3.85 13.6 4.1 12.65 4.82 12.22C5.52 11.8 6.42 12.02 6.88 12.68L7.7 13.85V4.3C7.7 3.45 8.35 2.8 9.2 2.8Z"
            fill={bodyFill}
            stroke={bodyStroke}
            strokeWidth={isSpirit ? '2.9' : '2.6'}
            strokeLinejoin="round"
            strokeLinecap="round"
          />
          <path
            className="hi0-cursor-glyph__seam"
            d="M10.7 11.1V13.4M13.15 11.4V13.7M15.45 12.2V14.2"
            stroke="var(--hi0-accent-on)"
            strokeWidth="1.05"
            strokeLinecap="round"
          />
          {family === 'googledot-geo' ? (
            <circle cx="17.8" cy="6.2" r="2.2" fill={secondary} stroke="var(--hi0-accent-on)" strokeWidth="1.3" />
          ) : null}
        </svg>
      );

    case 'drag':
      return (
        <svg
          className="hi0-agent-cursor__arrow hi0-cursor-glyph hi0-cursor-glyph--drag"
          width="24"
          height="24"
          viewBox="0 0 24 24"
          fill="none"
        >
          <defs>
            <linearGradient id={gradId} x1="4" y1="3" x2="19" y2="21" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor={secondary} />
              <stop offset="100%" stopColor={primary} />
            </linearGradient>
          </defs>
          {isDragging ? (
            <>
              <path
                className="hi0-cursor-glyph__body"
                d="M7.6 10.2C7.6 9.35 8.28 8.7 9.1 8.7C9.68 8.7 10.18 9.02 10.42 9.48C10.68 8.9 11.25 8.5 11.92 8.5C12.62 8.5 13.22 8.92 13.45 9.52C13.75 9.1 14.25 8.85 14.82 8.88C15.62 8.92 16.25 9.52 16.32 10.3C17.08 10.45 17.65 11.12 17.65 11.92V15.3C17.65 18.2 15.35 20.4 12.45 20.4H10.75C8.35 20.4 6.42 18.62 6.18 16.25L5.85 13.05C5.76 12.18 6.4 11.42 7.26 11.35L7.6 11.32V10.2Z"
                fill={bodyFill}
                stroke={bodyStroke}
                strokeWidth={isSpirit ? '2.8' : '2.5'}
                strokeLinejoin="round"
                strokeLinecap="round"
              />
              <path
                className="hi0-cursor-glyph__seam"
                d="M10.4 10.2V12.6M13.4 10.1V12.6M16.25 11.0V13.1"
                stroke="var(--hi0-accent-on)"
                strokeWidth="1.05"
                strokeLinecap="round"
              />
            </>
          ) : (
            <>
              <path
                className="hi0-cursor-glyph__body"
                d="M9.1 5.1C9.82 5.1 10.4 5.68 10.4 6.4V10.5H11.05V4.45C11.05 3.72 11.62 3.15 12.35 3.15C13.08 3.15 13.65 3.72 13.65 4.45V10.55H14.3V5.75C14.3 5.02 14.88 4.45 15.6 4.45C16.32 4.45 16.9 5.02 16.9 5.75V10.9H17.35C18.02 10.9 18.55 11.45 18.55 12.12V15.2C18.55 18.35 16.05 20.75 12.9 20.75H10.95C9.0 20.75 7.25 19.6 6.42 17.85L4.75 14.3C4.4 13.58 4.7 12.7 5.42 12.34C6.1 12.0 6.92 12.26 7.3 12.9L7.8 13.72V6.4C7.8 5.68 8.38 5.1 9.1 5.1Z"
                fill={bodyFill}
                stroke={bodyStroke}
                strokeWidth={isSpirit ? '2.8' : '2.5'}
                strokeLinejoin="round"
                strokeLinecap="round"
              />
              <path
                className="hi0-cursor-glyph__seam"
                d="M10.4 10.7V12.8M13.65 10.7V12.8M16.9 11.0V12.9"
                stroke="var(--hi0-accent-on)"
                strokeWidth="1.05"
                strokeLinecap="round"
              />
            </>
          )}
        </svg>
      );

    case 'stroke':
      return (
        <svg
          className="hi0-agent-cursor__arrow hi0-cursor-glyph hi0-cursor-glyph--stroke"
          width="24"
          height="24"
          viewBox="0 0 24 24"
          fill="none"
        >
          <defs>
            <linearGradient id={gradId} x1="3" y1="21" x2="20" y2="3" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor={primary} />
              <stop offset="100%" stopColor={secondary} />
            </linearGradient>
          </defs>
          <path
            className="hi0-cursor-glyph__body"
            d="M3.2 20.8L5.35 14.55L16.25 3.65C17.05 2.85 18.35 2.85 19.15 3.65L20.35 4.85C21.15 5.65 21.15 6.95 20.35 7.75L9.45 18.65L3.2 20.8Z"
            fill={bodyFill}
            stroke={bodyStroke}
            strokeWidth={isSpirit ? '2.8' : '2.5'}
            strokeLinejoin="round"
            strokeLinecap="round"
          />
          <path
            className="hi0-cursor-glyph__seam"
            d="M14.3 5.6L18.4 9.7M5.75 14.8L9.2 18.25"
            stroke="var(--hi0-accent-on)"
            strokeWidth="1.2"
            strokeLinecap="round"
          />
        </svg>
      );

    case 'type':
      return (
        <svg
          className="hi0-agent-cursor__arrow hi0-cursor-glyph hi0-cursor-glyph--type"
          width="20"
          height="24"
          viewBox="0 0 20 24"
          fill="none"
        >
          {/* Vibrant AI I-Beam — unmistakably color-coded so user sees AI typing vs their black I-beam */}
          <path
            className="hi0-cursor-glyph__halo"
            d="M6.4 3.6C8.1 3.6 9.5 4.2 10 5.3C10.5 4.2 11.9 3.6 13.6 3.6M10 5.1V18.9M6.4 20.4C8.1 20.4 9.5 19.8 10 18.7C10.5 19.8 11.9 20.4 13.6 20.4"
            stroke="var(--hi0-accent-on)"
            strokeWidth="4.0"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            className="hi0-cursor-glyph__stroke"
            d="M6.4 3.6C8.1 3.6 9.5 4.2 10 5.3C10.5 4.2 11.9 3.6 13.6 3.6M10 5.1V18.9M6.4 20.4C8.1 20.4 9.5 19.8 10 18.7C10.5 19.8 11.9 20.4 13.6 20.4"
            stroke={primary}
            strokeWidth="1.95"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );

    case 'inspect':
      return (
        <svg
          className="hi0-agent-cursor__arrow hi0-cursor-glyph hi0-cursor-glyph--inspect"
          width="26"
          height="26"
          viewBox="0 0 26 26"
          fill="none"
        >
          {/* Stylized vivid optical viewfinder reticle + calm scan sweep */}
          <path
            className="hi0-cursor-glyph__halo"
            d="M4.2 9.2V6.2C4.2 5.1 5.1 4.2 6.2 4.2H9.2M16.8 4.2H19.8C20.9 4.2 21.8 5.1 21.8 6.2V9.2M21.8 16.8V19.8C21.8 20.9 20.9 21.8 19.8 21.8H16.8M9.2 21.8H6.2C5.1 21.8 4.2 20.9 4.2 19.8V16.8M13 10.2V15.8M10.2 13H15.8"
            stroke="var(--hi0-accent-on)"
            strokeWidth="3.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            className="hi0-cursor-glyph__stroke"
            d="M4.2 9.2V6.2C4.2 5.1 5.1 4.2 6.2 4.2H9.2M16.8 4.2H19.8C20.9 4.2 21.8 5.1 21.8 6.2V9.2M21.8 16.8V19.8C21.8 20.9 20.9 21.8 19.8 21.8H16.8M9.2 21.8H6.2C5.1 21.8 4.2 20.9 4.2 19.8V16.8M13 10.2V15.8M10.2 13H15.8"
            stroke={primary}
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <line
            className="hi0-cursor-glyph__scanline"
            x1="6.4"
            y1="13"
            x2="19.6"
            y2="13"
            stroke={secondary}
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </svg>
      );

    case 'code':
      return (
        <svg
          className="hi0-agent-cursor__arrow hi0-cursor-glyph hi0-cursor-glyph--code"
          width="24"
          height="24"
          viewBox="0 0 24 24"
          fill="none"
        >
          <circle
            className="hi0-cursor-glyph__body"
            cx="12"
            cy="12"
            r="9.4"
            fill={isSpirit ? obsidian : primary}
            stroke={isSpirit ? primary : 'var(--hi0-accent-on)'}
            strokeWidth="2.4"
          />
          <path
            className="hi0-cursor-glyph__spin-arc hi0-cursor-glyph__detail"
            d="M12 2.6A9.4 9.4 0 0 1 20.6 8.3"
            stroke={secondary}
            strokeWidth="2"
            strokeLinecap="round"
          />
          <path
            className="hi0-cursor-glyph__detail"
            d="M8.3 9.5L11.0 12L8.3 14.5M12.4 14.5H15.7"
            stroke="var(--hi0-accent-on)"
            strokeWidth="1.65"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );

    case 'thinking':
      return (
        <svg
          className="hi0-agent-cursor__arrow hi0-cursor-glyph hi0-cursor-glyph--thinking"
          width="24"
          height="24"
          viewBox="0 0 24 24"
          fill="none"
        >
          <circle
            cx="12"
            cy="12"
            r="9.2"
            fill="var(--hi0-card)"
            fillOpacity="0.92"
            stroke={primary}
            strokeOpacity="0.32"
            strokeWidth="1.4"
          />
          <g className="hi0-cursor-glyph__orbit">
            <path
              d="M12 3.1A8.9 8.9 0 0 1 20.4 9.2"
              stroke={primary}
              strokeWidth="2"
              strokeLinecap="round"
            />
            <path
              d="M12 20.9A8.9 8.9 0 0 1 3.6 14.8"
              stroke={secondary}
              strokeWidth="1.8"
              strokeLinecap="round"
            />
          </g>
          <circle
            className="hi0-cursor-glyph__core"
            cx="12"
            cy="12"
            r="3"
            fill={primary}
          />
        </svg>
      );

    case 'takeover':
      return (
        <svg
          className="hi0-agent-cursor__arrow hi0-cursor-glyph hi0-cursor-glyph--takeover"
          width="24"
          height="24"
          viewBox="0 0 24 24"
          fill="none"
        >
          <circle
            className="hi0-cursor-glyph__pulse-ring"
            cx="12"
            cy="12"
            r="10.4"
            stroke="var(--hi0-warning)"
            strokeWidth="1.5"
          />
          <circle
            cx="12"
            cy="12"
            r="8.4"
            fill="var(--hi0-warning)"
            stroke="var(--hi0-accent-on)"
            strokeWidth="2.2"
          />
          <path
            d="M9.8 8.8V15.2M14.2 8.8V15.2"
            stroke="var(--hi0-accent-on)"
            strokeWidth="1.9"
            strokeLinecap="round"
          />
        </svg>
      );
  }
}

function renderMiniStateIcon(intent: AgentCursorTaskIntent) {
  switch (intent) {
    case 'move':
      return <circle cx="8" cy="8" r="2.1" fill="currentColor" />;
    case 'click':
      return (
        <>
          <circle cx="8" cy="8" r="4.1" stroke="currentColor" strokeWidth="1.4" strokeOpacity="0.4" />
          <circle cx="8" cy="8" r="2" fill="currentColor" />
        </>
      );
    case 'drag':
      return (
        <path
          d="M4.6 6.2H11.4M4.6 9.8H11.4"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
        />
      );
    case 'stroke':
      return (
        <path
          d="M4.2 11.8L5.4 8.5L9.9 4.0L12.0 6.1L7.5 10.6L4.2 11.8Z"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinejoin="round"
        />
      );
    case 'type':
      return (
        <path
          d="M5.8 4H10.2M5.8 12H10.2M8 4V12"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
      );
    case 'inspect':
      return (
        <>
          <path
            d="M3.8 6.2V4.5C3.8 4.1 4.1 3.8 4.5 3.8H6.2M9.8 3.8H11.5C11.9 3.8 12.2 4.1 12.2 4.5V6.2M12.2 9.8V11.5C12.2 11.9 11.9 12.2 11.5 12.2H9.8M6.2 12.2H4.5C4.1 12.2 3.8 11.9 3.8 11.5V9.8"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
          />
          <circle cx="8" cy="8" r="1.3" fill="currentColor" />
        </>
      );
    case 'code':
      return (
        <path
          d="M4.2 5.4L6.9 8L4.2 10.6M8.5 10.6H11.8"
          stroke="currentColor"
          strokeWidth="1.55"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      );
    case 'thinking':
      return (
        <g className="hi0-cursor-glyph__orbit">
          <circle
            cx="8"
            cy="8"
            r="4.7"
            stroke="currentColor"
            strokeOpacity="0.22"
            strokeWidth="1.5"
          />
          <path
            d="M8 3.3A4.7 4.7 0 0 1 12.5 6.7"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
          />
        </g>
      );
    case 'takeover':
      return (
        <>
          <circle
            className="hi0-cursor-glyph__pulse-ring"
            cx="8"
            cy="8"
            r="5.2"
            stroke="currentColor"
            strokeOpacity="0.45"
            strokeWidth="1.25"
          />
          <circle cx="8" cy="8" r="2.8" fill="currentColor" />
        </>
      );
  }
}

export function AgentCursorHead({
  mode,
  intent,
  styleFamily,
  accentColor,
  isDragging,
}: AgentCursorHeadProps) {
  const gradId = useId();

  if (mode === 'anchor-badge') {
    return (
      <span
        className="hi0-cursor-anchor-wrap"
        data-style-family={styleFamily}
        data-task-intent={intent}
        data-dragging={isDragging ? 'true' : undefined}
      >
        {renderStylizedPointer(styleFamily, accentColor, gradId)}
        <span
          key={`badge-${intent}`}
          className="hi0-cursor-anchor-badge"
          data-task-intent={intent}
          aria-hidden="true"
        >
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
            {renderMiniStateIcon(intent)}
          </svg>
        </span>
      </span>
    );
  }

  return (
    <span
      key={`morph-${mode}-${styleFamily}-${intent}`}
      className="hi0-cursor-morph-wrap"
      data-style-family={styleFamily}
      data-task-intent={intent}
      data-dragging={isDragging ? 'true' : undefined}
    >
      {renderMorphGlyph(intent, styleFamily, accentColor, isDragging, gradId)}
    </span>
  );
}

export function AgentCursorPillEmblem({ intent }: { intent: AgentCursorTaskIntent }) {
  return (
    <span
      key={`emblem-${intent}`}
      className="hi0-cursor-pill-emblem"
      data-task-intent={intent}
      aria-hidden="true"
    >
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
        {renderMiniStateIcon(intent)}
      </svg>
    </span>
  );
}
