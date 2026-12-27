import { lazy, memo, Suspense, useMemo, type CSSProperties } from 'react';
import { Bot, Home, Layers, SlidersHorizontal, Terminal, X } from 'lucide-react';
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

const KANJI_NUMERALS = ['〇', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十'] as const;
const PAPER_SLOT_PITCH_PX = 28;

function formatDesktopMarker(
  slot: number,
  markerStyle: Hi0ShellStyleSpec['markers'],
): string {
  if (markerStyle === 'kanji') {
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

export interface Hi0ShellRailProps {
  visible: boolean;
  receded?: boolean;
  shellStyle?: Hi0ShellStyleSpec;
  activeDesktopId: 'home' | string;
  taskDesktops: readonly ManagedSessionSummary[];
  externalDesktops: readonly ManagedDesktopDigestItem[];
  artifactSessionIds: ReadonlySet<string>;
  artifactsLibraryOpen: boolean;
  onSelectDesktop: (desktopId: 'home' | string) => void;
  onCloseTaskDesktop: (sessionId: string) => void;
  onToggleArtifactsLibrary: () => void;
  onOpenControlCenter: () => void;
}

/**
 * Shibumi-authentic silk cord & top hanging loop SVG for `V3 · Paper`
 * (translated directly from HANCORE-linux/Shibumi-Shell `Paper.js` `drawThread`).
 */
function PaperSilkCordLayer() {
  return (
    <svg
      className="hi0-shell-rail__cord-svg"
      viewBox="0 0 34 1000"
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      {/* Offset drop shadow strand (+0.9, +0.6) matching sheet.frag */}
      <line
        x1="17.9"
        y1="0"
        x2="17.9"
        y2="986"
        className="hi0-shell-rail__cord-shadow"
        vectorEffect="non-scaling-stroke"
      />
      {/* Main warm terracotta-umber silk cord */}
      <line
        x1="17"
        y1="0"
        x2="17"
        y2="986"
        className="hi0-shell-rail__cord-line"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}

/** Subtle top hanging loop & punched eyelet stitch on each V3 · Paper strip */
function PaperStripBinding({ isTop = false }: { isTop?: boolean }) {
  return (
    <span className="hi0-shell-rail__paper-binding" aria-hidden="true">
      {isTop ? (
        <svg className="hi0-shell-rail__top-loop" viewBox="0 0 24 18" aria-hidden="true">
          <path
            d="M12 0 C7.2 5 8.2 13 12 13 C15.8 13 16.8 5 12 0"
            className="hi0-shell-rail__cord-loop-shadow"
          />
          <path
            d="M12 0 C7.2 5 8.2 13 12 13 C15.8 13 16.8 5 12 0"
            className="hi0-shell-rail__cord-loop"
          />
        </svg>
      ) : null}
      <span className="hi0-shell-rail__paper-stitch" />
      <span className="hi0-shell-rail__paper-eyelet" />
    </span>
  );
}

/** Subtle SVG washi fiber overlay per strip (no raw colors; uses currentColor at faint opacity) */
function PaperFiberOverlay() {
  return (
    <svg className="hi0-shell-rail__paper-fiber" aria-hidden="true">
      <defs>
        <pattern
          id="hi0-shibumi-washi-fiber"
          width="16"
          height="16"
          patternUnits="userSpaceOnUse"
        >
          <path
            d="M2 4 L6 3 M10 7 L14 9 M3 13 L8 12 M11 2 L13 5"
            stroke="currentColor"
            strokeWidth="0.6"
            strokeLinecap="round"
            opacity="0.09"
          />
        </pattern>
      </defs>
      <rect width="100%" height="100%" fill="url(#hi0-shibumi-washi-fiber)" />
    </svg>
  );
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
  onSelectDesktop,
  onCloseTaskDesktop,
  onToggleArtifactsLibrary,
  onOpenControlCenter,
}: Hi0ShellRailProps) {
  const { t } = useI18n();

  const isPaper = shellStyle.form === 'paper';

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

  // Active index among [home, ...taskDesktops] for smooth gliding stamp / light stroke slider
  const activePrimaryIndex = useMemo(() => {
    if (activeDesktopId === 'home') return 0;
    const idx = taskDesktops.findIndex((s) => s.id === activeDesktopId);
    return idx >= 0 ? idx + 1 : -1;
  }, [activeDesktopId, taskDesktops]);

  if (!visible) return null;

  const visibleExternal = externalDesktops.slice(0, 4);
  const homeActive = activeDesktopId === 'home';
  const isSingleHomeDesktop = taskDesktops.length === 0 && visibleExternal.length === 0;

  const renderDesktopsBead = () => (
    <div
      className={
        isSingleHomeDesktop && !isPaper
          ? 'hi0-shell-rail__bead hi0-shell-rail__bead--desktops hi0-shell-rail__bead--solo'
          : 'hi0-shell-rail__bead hi0-shell-rail__bead--desktops'
      }
      data-bead="desktops"
      data-solo-desktop={isSingleHomeDesktop ? 'true' : undefined}
    >
      {isPaper ? (
        <>
          <PaperFiberOverlay />
          <PaperStripBinding isTop />
        </>
      ) : null}

      <div className="hi0-shell-rail__primary-stack">
        {/* Gliding hanko ink stamp (V3 · Paper) — exact BarWidget.qml stamp physics */}
        {isPaper && activePrimaryIndex >= 0 ? (
          <span
            className="hi0-shell-rail__paper-stamp"
            style={{
              transform: `translate3d(-50%, ${activePrimaryIndex * PAPER_SLOT_PITCH_PX + 3}px, 0)`,
            }}
            aria-hidden="true"
          />
        ) : null}

        {/* Desktop 0: Home */}
        <div className="hi0-shell-rail__slot-wrap">
          <ChromeButton
            className={
              isSingleHomeDesktop && !isPaper
                ? 'hi0-shell-rail__item hi0-shell-rail__item--desktop hi0-shell-rail__item--solo'
                : 'hi0-shell-rail__item hi0-shell-rail__item--desktop'
            }
            data-desktop-id="home"
            data-active={homeActive ? 'true' : undefined}
            aria-label={t('shellRail.homeAria' as never)}
            aria-current={homeActive ? 'page' : undefined}
            onClick={() => onSelectDesktop('home')}
          >
            {shellStyle.markers === 'stroke' && !isPaper && !isSingleHomeDesktop ? (
              <span className="hi0-shell-rail__stroke-glyph" aria-hidden="true" />
            ) : isPaper ? (
              <span className="hi0-shell-rail__glyph">{t('shellRail.homeLabel' as never)}</span>
            ) : (
              <Home size={13.5} strokeWidth={1.8} aria-hidden="true" />
            )}
          </ChromeButton>
        </div>

        {/* Dynamic Virtual Task Desktops (1..N) */}
        {taskDesktops.map((sess, idx) => {
          const slot = sess.desktopSlot && sess.desktopSlot > 0 ? sess.desktopSlot : idx + 1;
          const isActive = activeDesktopId === sess.id;
          const isRunning = sess.status === 'running';
          const isWaiting =
            sess.status === 'waiting_human' || sess.status === 'waiting_question';
          const hasArtifact = artifactSessionIds.has(sess.id);
          const dotStatus = isRunning
            ? 'running'
            : isWaiting
              ? 'waiting_human'
              : sess.status === 'error'
                ? 'error'
                : hasArtifact
                  ? 'delivered'
                  : 'idle';
          const canClose = !isRunning;

          return (
            <div key={sess.id} className="hi0-shell-rail__slot-wrap">
              <ChromeButton
                className="hi0-shell-rail__item hi0-shell-rail__item--desktop"
                data-desktop-id={sess.id}
                data-desktop-slot={slot}
                data-active={isActive ? 'true' : undefined}
                data-status={dotStatus}
                aria-label={t('shellRail.taskDesktopAria' as never, {
                  slot: String(slot),
                  title: sess.title || t('managed.reopenSessionFallback'),
                })}
                aria-current={isActive ? 'page' : undefined}
                onClick={() => onSelectDesktop(sess.id)}
              >
                {shellStyle.markers === 'stroke' && !isPaper ? (
                  <span className="hi0-shell-rail__stroke-glyph" aria-hidden="true" />
                ) : (
                  <span className="hi0-shell-rail__glyph">
                    {formatDesktopMarker(slot, shellStyle.markers)}
                  </span>
                )}
                {dotStatus !== 'idle' ? (
                  <span
                    className="hi0-shell-rail__dot"
                    data-status={dotStatus}
                    aria-hidden="true"
                  />
                ) : null}
              </ChromeButton>

              {canClose ? (
                <ChromeButton
                  className="hi0-shell-rail__close"
                  aria-label={t('shellRail.closeDesktopAria' as never, {
                    slot: String(slot),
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
                        <ProviderBrandIcon providerId={brandId} size={14} />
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

  const renderArtifactsBead = () => (
    <div
      className="hi0-shell-rail__bead hi0-shell-rail__bead--solo"
      data-bead="artifacts"
      data-active={artifactsLibraryOpen ? 'true' : undefined}
    >
      {isPaper ? (
        <>
          <PaperFiberOverlay />
          <PaperStripBinding />
        </>
      ) : null}
      <div className="hi0-shell-rail__slot-wrap">
        <ChromeButton
          className="hi0-shell-rail__item hi0-shell-rail__item--solo"
          data-rail-action="artifacts-library"
          data-active={artifactsLibraryOpen ? 'true' : undefined}
          aria-label={t('shellRail.artifactsAria' as never)}
          aria-pressed={artifactsLibraryOpen}
          onClick={onToggleArtifactsLibrary}
        >
          <Layers size={13.5} strokeWidth={1.75} aria-hidden="true" />
        </ChromeButton>
      </div>
    </div>
  );

  const renderControlBead = () => (
    <div className="hi0-shell-rail__bead hi0-shell-rail__bead--solo" data-bead="control">
      {isPaper ? (
        <>
          <PaperFiberOverlay />
          <PaperStripBinding />
        </>
      ) : null}
      <div className="hi0-shell-rail__slot-wrap">
        <ChromeButton
          className="hi0-shell-rail__item hi0-shell-rail__item--solo"
          data-rail-action="control-center"
          aria-label={t('shellRail.settingsAria' as never)}
          onClick={onOpenControlCenter}
        >
          <SlidersHorizontal size={13.5} strokeWidth={1.75} aria-hidden="true" />
        </ChromeButton>
      </div>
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
        {isPaper && shellStyle.layout !== 'merged' ? <PaperSilkCordLayer /> : null}

        {shellStyle.layout === 'merged' ? (
          <div className="hi0-shell-rail__merged-column">
            {isPaper ? (
              <>
                <PaperFiberOverlay />
                <PaperStripBinding isTop />
              </>
            ) : null}
            {renderDesktopsBead()}
            <span className="hi0-shell-rail__merged-sep" aria-hidden="true" />
            {renderArtifactsBead()}
            <span className="hi0-shell-rail__merged-sep" aria-hidden="true" />
            {renderControlBead()}
          </div>
        ) : (
          <>
            {renderDesktopsBead()}
            {renderArtifactsBead()}
            {renderControlBead()}
          </>
        )}
      </nav>
    </>
  );
});
