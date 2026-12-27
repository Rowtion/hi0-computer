import { lazy, memo, Suspense, useMemo, type CSSProperties } from 'react';
import { Bot, Layers, SlidersHorizontal, Terminal, X } from 'lucide-react';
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

  const customTokenVars = useMemo<CSSProperties>(() => {
    const vars: Record<string, string> = {};
    if (typeof shellStyle.railWidthPx === 'number' && Number.isFinite(shellStyle.railWidthPx)) {
      vars['--hi0-shell-rail-width'] = `${Math.round(Math.max(36, Math.min(64, shellStyle.railWidthPx)))}px`;
    }
    const tk = shellStyle.tokens;
    if (tk) {
      if (tk.plate) vars['--hi0-shell-rail-bg'] = tk.plate;
      if (tk.border) vars['--hi0-shell-rail-border'] = tk.border;
      if (tk.accent) vars['--hi0-shell-rail-accent'] = tk.accent;
      if (tk.ink) vars['--hi0-shell-rail-ink'] = tk.ink;
      if (tk.muted) vars['--hi0-shell-rail-ink-muted'] = tk.muted;
    }
    return vars as CSSProperties;
  }, [shellStyle.railWidthPx, shellStyle.tokens]);

  if (!visible) return null;

  const visibleExternal = externalDesktops.slice(0, 4);

  const renderDesktopsBead = () => (
    <div className="hi0-shell-rail__bead" data-bead="desktops">
      {/* Desktop 0: Pure OS Home */}
      <div className="hi0-shell-rail__slot-wrap">
        <ChromeButton
          className="hi0-shell-rail__item"
          data-desktop-id="home"
          data-active={activeDesktopId === 'home' && !artifactsLibraryOpen ? 'true' : undefined}
          aria-label={t('shellRail.homeAria' as never)}
          aria-current={activeDesktopId === 'home' ? 'page' : undefined}
          onClick={() => onSelectDesktop('home')}
        >
          {shellStyle.markers === 'stroke' ? (
            <span className="hi0-shell-rail__stroke-glyph" aria-hidden="true" />
          ) : (
            <span>{t('shellRail.homeLabel' as never)}</span>
          )}
        </ChromeButton>
      </div>

      {/* Dynamic Virtual Task Desktops (1..N) */}
      {taskDesktops.map((sess, idx) => {
        const slot = sess.desktopSlot && sess.desktopSlot > 0 ? sess.desktopSlot : idx + 1;
        const isActive = activeDesktopId === sess.id;
        const isRunning = sess.status === 'running';
        const hasArtifact = artifactSessionIds.has(sess.id);
        const dotStatus =
          sess.status === 'running'
            ? 'running'
            : sess.status === 'waiting_human'
              ? 'waiting_human'
              : sess.status === 'waiting_question'
                ? 'waiting_question'
                : sess.status === 'error'
                  ? 'error'
                  : hasArtifact || Boolean(sess.lastMessagePreview)
                    ? 'delivered'
                    : 'idle';

        return (
          <div key={sess.id} className="hi0-shell-rail__slot-wrap">
            <ChromeButton
              className="hi0-shell-rail__item"
              data-desktop-id={sess.id}
              data-desktop-slot={slot}
              data-active={isActive ? 'true' : undefined}
              aria-label={t('shellRail.taskDesktopAria' as never, {
                slot,
                title: sess.title,
              })}
              aria-current={isActive ? 'page' : undefined}
              onClick={() => onSelectDesktop(sess.id)}
            >
              {shellStyle.markers === 'stroke' ? (
                <span className="hi0-shell-rail__stroke-glyph" aria-hidden="true" />
              ) : (
                <span>{formatDesktopMarker(slot, shellStyle.markers)}</span>
              )}
              <span className="hi0-shell-rail__dot" data-status={dotStatus} aria-hidden="true" />
            </ChromeButton>
            {!isRunning ? (
              <ChromeButton
                className="hi0-shell-rail__close"
                aria-label={t('shellRail.closeDesktopAria' as never, { slot })}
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

      {/* External MCP Agent Virtual Desktops */}
      {visibleExternal.length > 0 ? (
        <>
          <div className="hi0-shell-rail__divider" aria-hidden="true" />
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
                  className="hi0-shell-rail__item"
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
                    <Suspense fallback={<Bot size={15} strokeWidth={1.9} aria-hidden="true" />}>
                      <ProviderBrandIcon providerId={brandId} size={16} />
                    </Suspense>
                  ) : (ext.client ?? '').toLowerCase().includes('terminal') ? (
                    <Terminal size={15} strokeWidth={1.9} aria-hidden="true" />
                  ) : (
                    <Bot size={15} strokeWidth={1.9} aria-hidden="true" />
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
        </>
      ) : null}
    </div>
  );

  const renderArtifactsBead = () => (
    <div className="hi0-shell-rail__bead" data-bead="artifacts">
      <div className="hi0-shell-rail__slot-wrap">
        <ChromeButton
          className="hi0-shell-rail__item"
          data-rail-action="artifacts-library"
          data-active={artifactsLibraryOpen ? 'true' : undefined}
          aria-label={t('shellRail.artifactsAria' as never)}
          aria-pressed={artifactsLibraryOpen}
          onClick={onToggleArtifactsLibrary}
        >
          <Layers size={16} strokeWidth={1.9} aria-hidden="true" />
        </ChromeButton>
      </div>
    </div>
  );

  const renderControlBead = () => (
    <div className="hi0-shell-rail__bead" data-bead="control">
      <div className="hi0-shell-rail__slot-wrap">
        <ChromeButton
          className="hi0-shell-rail__item"
          data-rail-action="control-center"
          aria-label={t('shellRail.settingsAria' as never)}
          onClick={onOpenControlCenter}
        >
          <SlidersHorizontal size={16} strokeWidth={1.9} aria-hidden="true" />
        </ChromeButton>
      </div>
    </div>
  );

  const safeScopedCss = useMemo(
    () => (shellStyle.scopedCss ? sanitizeShellScopedCss(shellStyle.scopedCss) : ''),
    [shellStyle.scopedCss],
  );

  return (
    <>
      {safeScopedCss ? (
        <style data-hi0-shell-scoped="true">{safeScopedCss}</style>
      ) : null}
      <nav
        className="hi0-shell-rail"
        aria-label={t('shellRail.aria' as never)}
        data-hi0-theme={shellStyle.form === 'paper' ? 'light' : 'dark'}
        data-hi0-scope={shellStyle.form === 'light' ? 'dark-obsidian' : undefined}
        data-shell-form={shellStyle.form}
        data-shell-edge={shellStyle.edge}
        data-shell-layout={shellStyle.layout}
        data-shell-markers={shellStyle.markers}
        data-receded={receded ? 'true' : undefined}
        style={customTokenVars}
      >
        {shellStyle.layout === 'merged' ? (
          <div className="hi0-shell-rail__merged-column">
            {renderDesktopsBead()}
            {renderArtifactsBead()}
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
