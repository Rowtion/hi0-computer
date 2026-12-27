import { lazy, memo, Suspense, useId, useMemo, type CSSProperties } from 'react';
import {
  Bot,
  Cpu,
  FolderOpen,
  Layers,
  LayoutGrid,
  SlidersHorizontal,
  Terminal,
  Wifi,
  X,
} from 'lucide-react';
import {
  DEFAULT_SHELL_STYLE,
  sanitizeShellScopedCss,
  type Hi0ShellStyleSpec,
  type ManagedDesktopDigestItem,
  type ManagedSessionSummary,
} from '@hi0/protocol';
import { useI18n } from '../i18n';
import { ChromeButton } from '../ui';
import './hi0-shell-rail.css';

const ProviderBrandIcon = lazy(() =>
  import('./ProviderBrandIcon').then((mod) => ({ default: mod.ProviderBrandIcon })),
);

const KANJI_NUMERALS = ['主', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十'] as const;
const MIN_PERSISTENT_TASK_SLOTS = 3;

// Deterministic geometry matching Shibumi-Shell (`island.frag` r=15..16, `Paper.js` pitch=26..29)
const LIGHT_W = 32;
const LIGHT_RIM_INSET = 2.5;
const LIGHT_STROKE_ACTIVE_H = 30;
const LIGHT_STROKE_DOT_H = 18;
const LIGHT_GLYPH_ROW_H = 24;
const LIGHT_GLYPH_GAP = 2;
const LIGHT_WS_PAD_Y = 10;
const LIGHT_EXT_ROW_H = 26;
const LIGHT_EXT_DIV_H = 11;
const LIGHT_SPACE_PAD_Y = 7;
const LIGHT_UTILITY_ROW_H = 28;
const LIGHT_SYSTEM_PAD_Y = 6;
const PAPER_WS_ROW_H = 26;

interface PrimaryDesktopSlot {
  slot: number;
  id: 'home' | string;
  session: ManagedSessionSummary | null;
  empty: boolean;
}

function formatDesktopMarker(
  slot: number,
  markerStyle: Hi0ShellStyleSpec['markers'],
  isPaper: boolean,
  homeLabel: string,
): string {
  const useKanji = markerStyle === 'kanji' || (isPaper && markerStyle === 'stroke');
  if (slot === 0) {
    return useKanji ? homeLabel : '0';
  }
  if (useKanji) {
    return KANJI_NUMERALS[slot] ?? String(slot);
  }
  return String(slot);
}

function mapExternalClientToProviderIcon(client: string): string | null {
  const low = client.trim().toLowerCase();
  if (low.includes('claude')) return 'anthropic';
  if (low.includes('codex')) return 'codex';
  if (low.includes('openai') || low.includes('chatgpt')) return 'openai';
  if (low.includes('gemini') || low.includes('antigravity')) return 'gemini';
  if (low.includes('grok')) return 'grok';
  if (low.includes('deepseek')) return 'deepseek';
  if (low.includes('qwen')) return 'qwen';
  return null;
}

function buildStadiumPath(width: number, height: number, inset: number): {
  d: string;
  perimeter: number;
} {
  const cx = width / 2;
  const r = Math.max(1, (width - inset * 2) / 2);
  const topY = inset;
  const botY = Math.max(inset + r * 2, height - inset);
  const topArcY = topY + r;
  const botArcY = botY - r;
  const straight = Math.max(0, botArcY - topArcY);
  const leftX = cx - r;
  const rightX = cx + r;
  const d =
    straight > 0.01
      ? `M ${cx} ${topY} A ${r} ${r} 0 0 1 ${rightX} ${topArcY} V ${botArcY} A ${r} ${r} 0 0 1 ${cx} ${botY} A ${r} ${r} 0 0 1 ${leftX} ${botArcY} V ${topArcY} A ${r} ${r} 0 0 1 ${cx} ${topY} Z`
      : `M ${cx} ${topY} A ${r} ${r} 0 1 1 ${cx} ${botY} A ${r} ${r} 0 1 1 ${cx} ${topY} Z`;
  const perimeter = 2 * Math.PI * r + 2 * straight;
  return { d, perimeter };
}

/**
 * Exact SVG translation of HANCORE-linux/Shibumi-Shell `island.frag`:
 * draws a crisp 2px-inset perimeter track (`d = -2`) and overlays either:
 *   - `full`: complete luminous silver ring (active top emblem / active control circle),
 *   - `position`: vertical-gradient illuminated rim arc beside the active slot (`16px` cosine fade),
 *   - `progress`: clockwise arc starting at 12 o'clock (live VM/system status),
 *   - `track`: quiet recessed perimeter ring (brightens on hover).
 * Zero raw colors: every stroke & gradient stop uses canonical `--shibumi-light-ring-*` tokens.
 */
function LightCapsuleRim({
  width = LIGHT_W,
  height,
  mode,
  activeRange,
  progress = 0,
}: {
  width?: number;
  height: number;
  mode: 'track' | 'full' | 'position' | 'progress';
  activeRange?: readonly [number, number] | null;
  progress?: number;
}) {
  const uid = useId().replace(/:/g, '');
  const gradId = `hi0-rim-${uid}`;
  const { d, perimeter } = buildStadiumPath(width, height, LIGHT_RIM_INSET);

  const clampedProgress = Math.max(0, Math.min(1, progress));
  const arcLen = perimeter * clampedProgress;

  const y0 = activeRange ? activeRange[0] : 0;
  const y1 = activeRange ? activeRange[1] : 0;
  const fade = 16;
  const s0 = Math.max(0, Math.min(1, (y0 - fade) / Math.max(1, height)));
  const s1 = Math.max(s0, Math.min(1, y0 / Math.max(1, height)));
  const s2 = Math.max(s1, Math.min(1, y1 / Math.max(1, height)));
  const s3 = Math.max(s2, Math.min(1, (y1 + fade) / Math.max(1, height)));

  return (
    <svg
      className="hi0-shell-rail__rim-svg"
      viewBox={`0 0 ${width} ${height}`}
      fill="none"
      aria-hidden="true"
    >
      {mode === 'position' && activeRange ? (
        <defs>
          <linearGradient
            id={gradId}
            gradientUnits="userSpaceOnUse"
            x1="0"
            y1="0"
            x2="0"
            y2={height}
          >
            <stop offset={`${(s0 * 100).toFixed(2)}%`} stopColor="var(--shibumi-light-ring-bright)" stopOpacity="0" />
            <stop offset={`${(s1 * 100).toFixed(2)}%`} stopColor="var(--shibumi-light-ring-bright)" stopOpacity="0.96" />
            <stop offset={`${(s2 * 100).toFixed(2)}%`} stopColor="var(--shibumi-light-ring-bright)" stopOpacity="0.96" />
            <stop offset={`${(s3 * 100).toFixed(2)}%`} stopColor="var(--shibumi-light-ring-bright)" stopOpacity="0" />
          </linearGradient>
        </defs>
      ) : null}

      {/* Continuous recessed perimeter track */}
      <path d={d} className="hi0-shell-rail__rim-track" />

      {/* Illuminated light arc */}
      {mode === 'full' ? (
        <path d={d} className="hi0-shell-rail__rim-lit hi0-shell-rail__rim-lit--solid" />
      ) : mode === 'position' && activeRange ? (
        <path
          d={d}
          className="hi0-shell-rail__rim-lit"
          style={{ stroke: `url(#${gradId})` }}
        />
      ) : mode === 'progress' && clampedProgress > 0.01 ? (
        <path
          d={d}
          className="hi0-shell-rail__rim-lit hi0-shell-rail__rim-lit--solid"
          strokeDasharray={`${arcLen.toFixed(2)} ${perimeter.toFixed(2)}`}
        />
      ) : null}
    </svg>
  );
}

/** Crisp 3-stroke Shibumi/Hi0 architectural emblem inside the top circular V3 · Light bead */
function Hi0EmblemGlyph() {
  return (
    <svg
      className="hi0-shell-rail__emblem-svg"
      width="14"
      height="14"
      viewBox="0 0 14 14"
      fill="none"
      aria-hidden="true"
    >
      <line x1="3.4" y1="4" x2="10.6" y2="4" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
      <line x1="2.2" y1="7" x2="11.8" y2="7" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
      <line x1="3.9" y1="10" x2="10.1" y2="10" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
    </svg>
  );
}

/**
 * Continuous rose-terracotta silk cord for `V3 · Paper`
 * (translated from HANCORE-linux/Shibumi-Shell `Paper.js` + `sheet.frag`).
 */
function PaperSilkCordLayer() {
  return (
    <svg
      className="hi0-shell-rail__cord-svg"
      viewBox="0 0 34 1000"
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      <line
        x1="17.9"
        y1="0"
        x2="17.9"
        y2="988"
        className="hi0-shell-rail__cord-shadow"
        vectorEffect="non-scaling-stroke"
      />
      <line
        x1="17"
        y1="0"
        x2="17"
        y2="988"
        className="hi0-shell-rail__cord-line"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}

/** Top punched circular eyelet & vertical front cord stitch on every V3 · Paper slip */
function PaperStripBinding() {
  return (
    <span className="hi0-shell-rail__paper-binding" aria-hidden="true">
      <span className="hi0-shell-rail__paper-stitch" />
      <span className="hi0-shell-rail__paper-eyelet" />
    </span>
  );
}

/** Subtle organic washi surface veil (matches clean velvety Shibumi Paper stock) */
function PaperFiberOverlay() {
  const uid = useId().replace(/:/g, '');
  const patId = `hi0-washi-${uid}`;
  return (
    <svg className="hi0-shell-rail__paper-fiber" aria-hidden="true">
      <defs>
        <pattern id={patId} width="32" height="32" patternUnits="userSpaceOnUse">
          <circle cx="5" cy="7" r="0.55" fill="currentColor" opacity="0.03" />
          <circle cx="21" cy="13" r="0.45" fill="currentColor" opacity="0.025" />
          <circle cx="12" cy="25" r="0.5" fill="currentColor" opacity="0.03" />
          <circle cx="27" cy="28" r="0.45" fill="currentColor" opacity="0.025" />
        </pattern>
      </defs>
      <rect width="100%" height="100%" fill={`url(#${patId})`} />
    </svg>
  );
}

export interface Hi0ShellRailProps {
  visible: boolean;
  receded?: boolean;
  shellStyle?: Hi0ShellStyleSpec;
  activeDesktopId: 'home' | string;
  taskDesktops: readonly ManagedSessionSummary[];
  externalDesktops: readonly ManagedDesktopDigestItem[];
  artifactSessionIds: ReadonlySet<string>;
  artifactsLibraryOpen: boolean;
  filesOpen?: boolean;
  launchpadOpen?: boolean;
  settingsOpen?: boolean;
  vmReady?: boolean;
  onSelectDesktop: (desktopId: 'home' | string) => void;
  onCloseTaskDesktop: (sessionId: string) => void;
  onStartNewDesktop?: () => void;
  onToggleArtifactsLibrary: () => void;
  onOpenFiles?: () => void;
  onToggleLaunchpad?: () => void;
  onOpenSystem?: () => void;
  onOpenNetwork?: () => void;
  onOpenControlCenter: () => void;
}

export const Hi0ShellRail = memo(function Hi0ShellRail({
  visible,
  receded = false,
  shellStyle = DEFAULT_SHELL_STYLE,
  activeDesktopId,
  taskDesktops,
  externalDesktops,
  artifactSessionIds,
  artifactsLibraryOpen,
  filesOpen = false,
  launchpadOpen = false,
  settingsOpen = false,
  vmReady = false,
  onSelectDesktop,
  onCloseTaskDesktop,
  onStartNewDesktop,
  onToggleArtifactsLibrary,
  onOpenFiles,
  onToggleLaunchpad,
  onOpenSystem,
  onOpenNetwork,
  onOpenControlCenter,
}: Hi0ShellRailProps) {
  const { t } = useI18n();
  const isPaper = shellStyle.form === 'paper';
  const isMerged = shellStyle.layout === 'merged';
  const useLightStrokes = !isPaper && shellStyle.markers === 'stroke';

  const customTokenVars = useMemo<CSSProperties>(() => {
    const vars: Record<string, string> = {};
    if (
      typeof shellStyle.railWidthPx === 'number' &&
      Number.isFinite(shellStyle.railWidthPx) &&
      shellStyle.railWidthPx !== DEFAULT_SHELL_STYLE.railWidthPx
    ) {
      vars['--hi0-shell-rail-width'] = `${Math.round(Math.max(30, Math.min(52, shellStyle.railWidthPx)))}px`;
    }
    const tk = shellStyle.tokens;
    if (tk) {
      if (tk.plate) vars['--hi0-shell-rail-bg'] = tk.plate;
      if (tk.border) vars['--hi0-shell-rail-border'] = tk.border;
      if (tk.accent) vars['--hi0-shell-rail-accent'] = tk.accent;
      if (tk.ink) vars['--hi0-shell-rail-ink'] = tk.ink;
      if (tk.muted) vars['--hi0-shell-rail-ink-muted'] = tk.muted;
      if (tk.cord) vars['--hi0-shell-rail-cord'] = tk.cord;
    }
    return vars as CSSProperties;
  }, [shellStyle.railWidthPx, shellStyle.tokens]);

  const safeScopedCss = useMemo(
    () => (shellStyle.scopedCss ? sanitizeShellScopedCss(shellStyle.scopedCss) : ''),
    [shellStyle.scopedCss],
  );

  // Build persistent virtual desktop slots: Home (0) + Slots 1..3 (matching MAX_CONCURRENT_TASK_DESKTOPS)
  // plus any extra open task desktops beyond slot 3.
  const primarySlots = useMemo<PrimaryDesktopSlot[]>(() => {
    const bySlot = new Map<number, ManagedSessionSummary>();
    const overflow: ManagedSessionSummary[] = [];
    for (const sess of taskDesktops) {
      const s = sess.desktopSlot && sess.desktopSlot > 0 ? sess.desktopSlot : 0;
      if (s >= 1 && !bySlot.has(s)) {
        bySlot.set(s, sess);
      } else {
        overflow.push(sess);
      }
    }
    let nextFree = 1;
    for (const sess of overflow) {
      while (bySlot.has(nextFree)) nextFree += 1;
      bySlot.set(nextFree, sess);
    }
    const maxSlot = Math.max(MIN_PERSISTENT_TASK_SLOTS, ...Array.from(bySlot.keys()));
    const result: PrimaryDesktopSlot[] = [
      { slot: 0, id: 'home', session: null, empty: false },
    ];
    for (let slot = 1; slot <= maxSlot; slot += 1) {
      const sess = bySlot.get(slot) ?? null;
      result.push({
        slot,
        id: sess ? sess.id : `empty:${slot}`,
        session: sess,
        empty: !sess,
      });
    }
    return result;
  }, [taskDesktops]);

  const visibleExternal = useMemo(() => externalDesktops.slice(0, 4), [externalDesktops]);

  const activePrimaryIndex = useMemo(() => {
    if (activeDesktopId === 'home') return 0;
    return primarySlots.findIndex((entry) => !entry.empty && entry.id === activeDesktopId);
  }, [activeDesktopId, primarySlots]);

  const activeExternalIndex = useMemo(() => {
    if (activePrimaryIndex >= 0) return -1;
    return visibleExternal.findIndex((ext) => {
      const extId = ext.sessionId.startsWith('ext:')
        ? ext.sessionId
        : `ext:${ext.client ?? ext.sessionId}`;
      return extId === activeDesktopId;
    });
  }, [activeDesktopId, activePrimaryIndex, visibleExternal]);

  // Exact deterministic geometry for V3 · Light SVG perimeter rims (`island.frag`)
  const workspacesMetrics = useMemo(() => {
    let cursorY = LIGHT_WS_PAD_Y;
    let activeRange: [number, number] | null = null;

    for (let i = 0; i < primarySlots.length; i += 1) {
      const isAct = i === activePrimaryIndex;
      const rowH = useLightStrokes
        ? isAct
          ? LIGHT_STROKE_ACTIVE_H
          : LIGHT_STROKE_DOT_H
        : LIGHT_GLYPH_ROW_H;
      if (isAct) {
        activeRange = [cursorY + 4, cursorY + rowH - 4];
      }
      cursorY += rowH;
      if (!useLightStrokes && i < primarySlots.length - 1) {
        cursorY += LIGHT_GLYPH_GAP;
      }
    }

    if (visibleExternal.length > 0) {
      cursorY += LIGHT_EXT_DIV_H;
      for (let i = 0; i < visibleExternal.length; i += 1) {
        if (i === activeExternalIndex) {
          activeRange = [cursorY + 4, cursorY + LIGHT_EXT_ROW_H - 4];
        }
        cursorY += LIGHT_EXT_ROW_H;
      }
    }

    return {
      height: cursorY + LIGHT_WS_PAD_Y,
      activeRange,
    };
  }, [activeExternalIndex, activePrimaryIndex, primarySlots.length, useLightStrokes, visibleExternal.length]);

  if (!visible) return null;

  const homeActive = activeDesktopId === 'home';
  const homeLabel = t('shellRail.homeLabel' as never);
  const paperBrandSeal = t('shellRail.brandSeal' as never);

  const spaceHeight = LIGHT_SPACE_PAD_Y * 2 + LIGHT_UTILITY_ROW_H * 3; // 98px
  const activeSpaceIdx = artifactsLibraryOpen ? 0 : filesOpen ? 1 : launchpadOpen ? 2 : -1;
  const spaceActiveRange: [number, number] | null =
    activeSpaceIdx >= 0
      ? [
          LIGHT_SPACE_PAD_Y + activeSpaceIdx * LIGHT_UTILITY_ROW_H + 5,
          LIGHT_SPACE_PAD_Y + (activeSpaceIdx + 1) * LIGHT_UTILITY_ROW_H - 5,
        ]
      : null;

  const systemLightHeight = LIGHT_SYSTEM_PAD_Y * 2 + LIGHT_UTILITY_ROW_H * 2; // 68px

  const renderEmblemBead = () => (
    <div
      className="hi0-shell-rail__bead hi0-shell-rail__bead--circle"
      data-bead="emblem"
      data-active={homeActive ? 'true' : undefined}
    >
      {!isPaper && !isMerged ? (
        <LightCapsuleRim height={LIGHT_W} mode={homeActive ? 'full' : 'track'} />
      ) : null}
      <ChromeButton
        className="hi0-shell-rail__item hi0-shell-rail__item--emblem"
        data-rail-action="home-emblem"
        data-active={homeActive ? 'true' : undefined}
        aria-label={t('shellRail.homeAria' as never)}
        onClick={() => onSelectDesktop('home')}
      >
        <Hi0EmblemGlyph />
      </ChromeButton>
    </div>
  );

  const renderDesktopsBead = () => (
    <div
      className="hi0-shell-rail__bead hi0-shell-rail__bead--desktops"
      data-bead="desktops"
      style={
        !isPaper && !isMerged
          ? ({ minHeight: `${workspacesMetrics.height}px` } as CSSProperties)
          : undefined
      }
    >
      {isPaper ? (
        <>
          <PaperFiberOverlay />
          <PaperStripBinding />
          <ChromeButton
            className="hi0-shell-rail__paper-seal"
            data-rail-action="home-emblem"
            aria-label={t('shellRail.homeAria' as never)}
            onClick={() => onSelectDesktop('home')}
          >
            <span>{paperBrandSeal}</span>
          </ChromeButton>
        </>
      ) : !isMerged ? (
        <LightCapsuleRim
          height={workspacesMetrics.height}
          mode={workspacesMetrics.activeRange ? 'position' : 'track'}
          activeRange={workspacesMetrics.activeRange}
        />
      ) : null}

      <div className="hi0-shell-rail__primary-stack">
        {/* Gliding deep-jade hanko ink stamp (V3 · Paper) */}
        {isPaper && activePrimaryIndex >= 0 ? (
          <span
            className="hi0-shell-rail__paper-stamp"
            style={{
              transform: `translate3d(-50%, ${activePrimaryIndex * PAPER_WS_ROW_H + 1}px, 0)`,
            }}
            aria-hidden="true"
          />
        ) : null}

        {primarySlots.map((entry) => {
          const isHome = entry.slot === 0;
          const sess = entry.session;
          const isActive = isHome ? homeActive : Boolean(sess && activeDesktopId === sess.id);
          const isRunning = sess?.status === 'running';
          const isWaiting =
            sess?.status === 'waiting_human' || sess?.status === 'waiting_question';
          const hasArtifact = Boolean(sess && artifactSessionIds.has(sess.id));
          const dotStatus = !sess
            ? 'idle'
            : isRunning
              ? 'running'
              : isWaiting
                ? 'waiting_human'
                : sess.status === 'error'
                  ? 'error'
                  : hasArtifact
                    ? 'delivered'
                    : 'idle';
          const canClose = Boolean(sess && !isRunning);

          const ariaLabel = isHome
            ? t('shellRail.homeAria' as never)
            : sess
              ? t('shellRail.taskDesktopAria' as never, {
                  slot: String(entry.slot),
                  title: sess.title || t('managed.reopenSessionFallback'),
                })
              : t('shellRail.emptySlotAria' as never, {
                  slot: String(entry.slot),
                });

          return (
            <div
              key={entry.id}
              className="hi0-shell-rail__slot-wrap"
              data-slot-active={isActive ? 'true' : undefined}
              data-slot-empty={entry.empty ? 'true' : undefined}
            >
              <ChromeButton
                className="hi0-shell-rail__item hi0-shell-rail__item--desktop"
                data-desktop-id={isHome ? 'home' : sess ? sess.id : undefined}
                data-desktop-slot={entry.slot}
                data-desktop-empty={entry.empty ? 'true' : undefined}
                data-active={isActive ? 'true' : undefined}
                data-status={dotStatus !== 'idle' ? dotStatus : undefined}
                aria-label={ariaLabel}
                aria-current={isActive ? 'page' : undefined}
                onClick={() => {
                  if (isHome) {
                    onSelectDesktop('home');
                  } else if (sess) {
                    onSelectDesktop(sess.id);
                  } else if (onStartNewDesktop) {
                    onStartNewDesktop();
                  } else {
                    onSelectDesktop('home');
                  }
                }}
              >
                {useLightStrokes ? (
                  <span
                    className="hi0-shell-rail__stroke-glyph"
                    data-occupied={!entry.empty ? 'true' : undefined}
                    data-status={dotStatus !== 'idle' ? dotStatus : undefined}
                    aria-hidden="true"
                  />
                ) : (
                  <span className="hi0-shell-rail__glyph">
                    {formatDesktopMarker(entry.slot, shellStyle.markers, isPaper, homeLabel)}
                  </span>
                )}
                {!useLightStrokes && dotStatus !== 'idle' ? (
                  <span
                    className="hi0-shell-rail__dot"
                    data-status={dotStatus}
                    aria-hidden="true"
                  />
                ) : null}
              </ChromeButton>

              {canClose && sess ? (
                <ChromeButton
                  className="hi0-shell-rail__close"
                  aria-label={t('shellRail.closeDesktopAria' as never, {
                    slot: String(entry.slot),
                  })}
                  onClick={(ev) => {
                    ev.stopPropagation();
                    onCloseTaskDesktop(sess.id);
                  }}
                >
                  <X size={9} strokeWidth={2.4} aria-hidden="true" />
                </ChromeButton>
              ) : null}
            </div>
          );
        })}
      </div>

      {/* External MCP Agent Virtual Desktops (with brand glyphs) */}
      {visibleExternal.length > 0 ? (
        <>
          <span className="hi0-shell-rail__divider" aria-hidden="true" />
          <div className="hi0-shell-rail__external-stack">
            {visibleExternal.map((ext) => {
              const extId = ext.sessionId.startsWith('ext:')
                ? ext.sessionId
                : `ext:${ext.client ?? ext.sessionId}`;
              const isActive = activeDesktopId === extId;
              const brandId = mapExternalClientToProviderIcon(ext.client ?? ext.title);
              const dotStyle = ext.color
                ? ({ '--hi0-ext-dot-color': ext.color } as CSSProperties)
                : undefined;
              return (
                <div key={extId} className="hi0-shell-rail__slot-wrap">
                  <ChromeButton
                    className="hi0-shell-rail__item hi0-shell-rail__item--external"
                    data-desktop-id={extId}
                    data-external-client={ext.client ?? ext.title}
                    data-active={isActive ? 'true' : undefined}
                    aria-label={t('shellRail.externalDesktopAria' as never, {
                      name: ext.displayName || ext.title,
                    })}
                    aria-current={isActive ? 'page' : undefined}
                    onClick={() => onSelectDesktop(extId)}
                  >
                    {brandId ? (
                      <Suspense fallback={<Bot size={13} strokeWidth={1.7} aria-hidden="true" />}>
                        <ProviderBrandIcon providerId={brandId} size={13.5} />
                      </Suspense>
                    ) : (ext.client ?? '').toLowerCase().includes('terminal') ? (
                      <Terminal size={13} strokeWidth={1.7} aria-hidden="true" />
                    ) : (
                      <Bot size={13} strokeWidth={1.7} aria-hidden="true" />
                    )}
                    <span
                      className="hi0-shell-rail__dot"
                      data-status={ext.status === 'running' ? 'running' : 'external'}
                      style={dotStyle}
                      aria-hidden="true"
                    />
                  </ChromeButton>
                </div>
              );
            })}
          </div>
        </>
      ) : null}
    </div>
  );

  const renderSpaceBead = () => (
    <div
      className="hi0-shell-rail__bead hi0-shell-rail__bead--space"
      data-bead="space"
      data-active={activeSpaceIdx >= 0 ? 'true' : undefined}
      style={!isPaper && !isMerged ? ({ minHeight: `${spaceHeight}px` } as CSSProperties) : undefined}
    >
      {isPaper ? (
        <>
          <PaperFiberOverlay />
          <PaperStripBinding />
        </>
      ) : !isMerged ? (
        <LightCapsuleRim
          height={spaceHeight}
          mode={spaceActiveRange ? 'position' : 'track'}
          activeRange={spaceActiveRange}
        />
      ) : null}

      <div className="hi0-shell-rail__utility-stack">
        <ChromeButton
          className="hi0-shell-rail__item hi0-shell-rail__item--utility"
          data-rail-action="artifacts-library"
          data-active={artifactsLibraryOpen ? 'true' : undefined}
          aria-label={t('shellRail.artifactsAria' as never)}
          aria-pressed={artifactsLibraryOpen}
          onClick={onToggleArtifactsLibrary}
        >
          <Layers size={14} strokeWidth={1.65} aria-hidden="true" />
        </ChromeButton>

        <ChromeButton
          className="hi0-shell-rail__item hi0-shell-rail__item--utility"
          data-rail-action="files"
          data-active={filesOpen ? 'true' : undefined}
          aria-label={t('shellRail.filesAria' as never)}
          aria-pressed={filesOpen}
          onClick={() => (onOpenFiles ? onOpenFiles() : onToggleArtifactsLibrary())}
        >
          <FolderOpen size={14} strokeWidth={1.65} aria-hidden="true" />
        </ChromeButton>

        <ChromeButton
          className="hi0-shell-rail__item hi0-shell-rail__item--utility"
          data-rail-action="launchpad"
          data-active={launchpadOpen ? 'true' : undefined}
          aria-label={t('shellRail.appsAria' as never)}
          aria-pressed={launchpadOpen}
          onClick={() => (onToggleLaunchpad ? onToggleLaunchpad() : onOpenControlCenter())}
        >
          <LayoutGrid size={14} strokeWidth={1.65} aria-hidden="true" />
        </ChromeButton>
      </div>
    </div>
  );

  const renderSystemBead = () => (
    <div
      className="hi0-shell-rail__bead hi0-shell-rail__bead--system"
      data-bead="system"
      style={
        !isPaper && !isMerged
          ? ({ minHeight: `${systemLightHeight}px` } as CSSProperties)
          : undefined
      }
    >
      {isPaper ? (
        <>
          <PaperFiberOverlay />
          <PaperStripBinding />
        </>
      ) : !isMerged ? (
        <LightCapsuleRim
          height={systemLightHeight}
          mode="progress"
          progress={vmReady ? 0.56 : 0.18}
        />
      ) : null}

      <div className="hi0-shell-rail__utility-stack">
        <ChromeButton
          className="hi0-shell-rail__item hi0-shell-rail__item--utility"
          data-rail-action="system"
          data-vm-ready={vmReady ? 'true' : undefined}
          aria-label={t('shellRail.systemAria' as never)}
          onClick={() => (onOpenSystem ? onOpenSystem() : onOpenControlCenter())}
        >
          <Cpu size={14} strokeWidth={1.65} aria-hidden="true" />
        </ChromeButton>

        <ChromeButton
          className="hi0-shell-rail__item hi0-shell-rail__item--utility"
          data-rail-action="network"
          aria-label={t('shellRail.networkAria' as never)}
          onClick={() => (onOpenNetwork ? onOpenNetwork() : onOpenControlCenter())}
        >
          <Wifi size={14} strokeWidth={1.65} aria-hidden="true" />
        </ChromeButton>

        {isPaper ? (
          <ChromeButton
            className="hi0-shell-rail__item hi0-shell-rail__item--utility"
            data-rail-action="control-center"
            data-active={settingsOpen ? 'true' : undefined}
            aria-label={t('shellRail.settingsAria' as never)}
            aria-pressed={settingsOpen}
            onClick={onOpenControlCenter}
          >
            <SlidersHorizontal size={14} strokeWidth={1.65} aria-hidden="true" />
          </ChromeButton>
        ) : null}
      </div>
    </div>
  );

  const renderControlCircleBead = () => (
    <div
      className="hi0-shell-rail__bead hi0-shell-rail__bead--circle"
      data-bead="control"
      data-active={settingsOpen ? 'true' : undefined}
    >
      {!isPaper && !isMerged ? (
        <LightCapsuleRim height={LIGHT_W} mode={settingsOpen ? 'full' : 'track'} />
      ) : null}
      <ChromeButton
        className="hi0-shell-rail__item hi0-shell-rail__item--circle"
        data-rail-action="control-center"
        data-active={settingsOpen ? 'true' : undefined}
        aria-label={t('shellRail.settingsAria' as never)}
        aria-pressed={settingsOpen}
        onClick={onOpenControlCenter}
      >
        <SlidersHorizontal size={13.5} strokeWidth={1.65} aria-hidden="true" />
      </ChromeButton>
    </div>
  );

  return (
    <>
      {safeScopedCss ? (
        <style data-hi0-shell-scoped="true">{safeScopedCss}</style>
      ) : null}
      <nav
        className="hi0-shell-rail"
        aria-label={t('shellRail.aria' as never)}
        data-hi0-theme={isPaper ? 'light' : 'dark'}
        data-hi0-scope={isPaper ? undefined : 'dark-obsidian'}
        data-shell-form={shellStyle.form}
        data-shell-edge={shellStyle.edge}
        data-shell-layout={shellStyle.layout}
        data-shell-markers={shellStyle.markers}
        data-receded={receded ? 'true' : undefined}
        style={customTokenVars}
      >
        {isPaper && !isMerged ? <PaperSilkCordLayer /> : null}

        {isMerged ? (
          <div className="hi0-shell-rail__merged-column">
            {isPaper ? (
              <>
                <PaperFiberOverlay />
                <PaperStripBinding />
              </>
            ) : null}
            {!isPaper ? renderEmblemBead() : null}
            {renderDesktopsBead()}
            <span className="hi0-shell-rail__merged-sep" aria-hidden="true" />
            {renderSpaceBead()}
            <span className="hi0-shell-rail__merged-sep" aria-hidden="true" />
            {renderSystemBead()}
            {!isPaper ? renderControlCircleBead() : null}
          </div>
        ) : (
          <>
            <div className="hi0-shell-rail__group hi0-shell-rail__group--top">
              {!isPaper ? renderEmblemBead() : null}
              {renderDesktopsBead()}
              {renderSpaceBead()}
            </div>
            <div className="hi0-shell-rail__group hi0-shell-rail__group--bottom">
              {renderSystemBead()}
              {!isPaper ? renderControlCircleBead() : null}
            </div>
          </>
        )}
      </nav>
    </>
  );
});
