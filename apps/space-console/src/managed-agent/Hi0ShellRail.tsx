import { lazy, memo, Suspense, useMemo, type CSSProperties } from 'react';
import {
  Bot,
  FolderOpen,
  Home,
  Layers,
  LayoutGrid,
  Plus,
  Settings,
  Terminal,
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

function formatTaskDesktopMarker(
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
  filesOpen?: boolean;
  launchpadOpen?: boolean;
  settingsOpen?: boolean;
  onSelectDesktop: (desktopId: 'home' | string) => void;
  onCloseTaskDesktop: (sessionId: string) => void;
  onStartNewDesktop?: () => void;
  onToggleArtifactsLibrary: () => void;
  onOpenFiles?: () => void;
  onToggleLaunchpad?: () => void;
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
  onSelectDesktop,
  onCloseTaskDesktop,
  onStartNewDesktop,
  onToggleArtifactsLibrary,
  onOpenFiles,
  onToggleLaunchpad,
  onOpenControlCenter,
}: Hi0ShellRailProps) {
  const { t } = useI18n();

  const customTokenVars = useMemo<CSSProperties>(() => {
    const vars: Record<string, string> = {};
    if (
      typeof shellStyle.railWidthPx === 'number' &&
      Number.isFinite(shellStyle.railWidthPx) &&
      shellStyle.railWidthPx !== DEFAULT_SHELL_STYLE.railWidthPx
    ) {
      vars['--hi0-shell-rail-width'] = `${Math.round(Math.max(48, Math.min(72, shellStyle.railWidthPx)))}px`;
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

  const safeScopedCss = useMemo(
    () => (shellStyle.scopedCss ? sanitizeShellScopedCss(shellStyle.scopedCss) : ''),
    [shellStyle.scopedCss],
  );

  if (!visible) return null;

  const homeActive = activeDesktopId === 'home';
  const visibleExternal = externalDesktops.slice(0, 4);
  const isSplit = shellStyle.layout === 'split';

  const renderDesktopsGroup = () => (
    <div className="hi0-m3-rail__group hi0-m3-rail__group--primary" data-rail-section="desktops">
      {/* M3 Small FAB (+): start a new task via Spirit Orb */}
      <ChromeButton
        className="hi0-m3-rail__fab"
        data-rail-action="new-task"
        aria-label={t('shellRail.newTaskAria' as never)}
        onClick={() => {
          if (onStartNewDesktop) onStartNewDesktop();
          else onSelectDesktop('home');
        }}
      >
        <Plus size={19} strokeWidth={2.2} aria-hidden="true" />
      </ChromeButton>

      {/* Desktop 0: Home */}
      <div className="hi0-m3-rail__slot">
        <ChromeButton
          className="hi0-m3-rail__dest"
          data-desktop-id="home"
          data-active={homeActive ? 'true' : undefined}
          aria-label={t('shellRail.homeAria' as never)}
          aria-current={homeActive ? 'page' : undefined}
          onClick={() => onSelectDesktop('home')}
        >
          <Home size={18} strokeWidth={homeActive ? 2.1 : 1.75} aria-hidden="true" />
        </ChromeButton>
      </div>

      {/* Real open Virtual Task Desktops (1..N, zero placeholder empty slots) */}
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
          <div key={sess.id} className="hi0-m3-rail__slot">
            <ChromeButton
              className="hi0-m3-rail__dest hi0-m3-rail__dest--task"
              data-desktop-id={sess.id}
              data-desktop-slot={slot}
              data-active={isActive ? 'true' : undefined}
              data-status={dotStatus !== 'idle' ? dotStatus : undefined}
              aria-label={t('shellRail.taskDesktopAria' as never, {
                slot: String(slot),
                title: sess.title || t('managed.reopenSessionFallback'),
              })}
              aria-current={isActive ? 'page' : undefined}
              onClick={() => onSelectDesktop(sess.id)}
            >
              {shellStyle.markers === 'dot' ? (
                <span className="hi0-m3-rail__marker-dot" aria-hidden="true" />
              ) : (
                <span className="hi0-m3-rail__marker">
                  {formatTaskDesktopMarker(slot, shellStyle.markers)}
                </span>
              )}
              {dotStatus !== 'idle' ? (
                <span className="hi0-m3-rail__status-dot" data-status={dotStatus} aria-hidden="true" />
              ) : null}
            </ChromeButton>

            {canClose ? (
              <ChromeButton
                className="hi0-m3-rail__close"
                aria-label={t('shellRail.closeDesktopAria' as never, {
                  slot: String(slot),
                })}
                onClick={(ev) => {
                  ev.stopPropagation();
                  onCloseTaskDesktop(sess.id);
                }}
              >
                <X size={10} strokeWidth={2.4} aria-hidden="true" />
              </ChromeButton>
            ) : null}
          </div>
        );
      })}

      {/* External MCP Agent Virtual Desktops (with brand glyphs) */}
      {visibleExternal.length > 0 ? (
        <>
          <span className="hi0-m3-rail__subdivider" aria-hidden="true" />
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
              <div key={extId} className="hi0-m3-rail__slot">
                <ChromeButton
                  className="hi0-m3-rail__dest hi0-m3-rail__dest--external"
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
                    <Suspense fallback={<Bot size={16} strokeWidth={1.8} aria-hidden="true" />}>
                      <ProviderBrandIcon providerId={brandId} size={16} />
                    </Suspense>
                  ) : (ext.client ?? '').toLowerCase().includes('terminal') ? (
                    <Terminal size={16} strokeWidth={1.8} aria-hidden="true" />
                  ) : (
                    <Bot size={16} strokeWidth={1.8} aria-hidden="true" />
                  )}
                  <span
                    className="hi0-m3-rail__status-dot"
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

  const renderSpaceGroup = () => (
    <div className="hi0-m3-rail__group" data-rail-section="space">
      <ChromeButton
        className="hi0-m3-rail__dest"
        data-rail-action="artifacts-library"
        data-active={artifactsLibraryOpen ? 'true' : undefined}
        aria-label={t('shellRail.artifactsAria' as never)}
        aria-pressed={artifactsLibraryOpen}
        onClick={onToggleArtifactsLibrary}
      >
        <Layers size={18} strokeWidth={artifactsLibraryOpen ? 2.1 : 1.75} aria-hidden="true" />
      </ChromeButton>

      <ChromeButton
        className="hi0-m3-rail__dest"
        data-rail-action="files"
        data-active={filesOpen ? 'true' : undefined}
        aria-label={t('shellRail.filesAria' as never)}
        aria-pressed={filesOpen}
        onClick={() => (onOpenFiles ? onOpenFiles() : onToggleArtifactsLibrary())}
      >
        <FolderOpen size={18} strokeWidth={filesOpen ? 2.1 : 1.75} aria-hidden="true" />
      </ChromeButton>

      <ChromeButton
        className="hi0-m3-rail__dest"
        data-rail-action="launchpad"
        data-active={launchpadOpen ? 'true' : undefined}
        aria-label={t('shellRail.appsAria' as never)}
        aria-pressed={launchpadOpen}
        onClick={() => (onToggleLaunchpad ? onToggleLaunchpad() : onOpenControlCenter())}
      >
        <LayoutGrid size={18} strokeWidth={launchpadOpen ? 2.1 : 1.75} aria-hidden="true" />
      </ChromeButton>
    </div>
  );

  const renderSettingsGroup = () => (
    <div className="hi0-m3-rail__group hi0-m3-rail__group--footer" data-rail-section="settings">
      <ChromeButton
        className="hi0-m3-rail__dest"
        data-rail-action="control-center"
        data-active={settingsOpen ? 'true' : undefined}
        aria-label={t('shellRail.settingsAria' as never)}
        aria-pressed={settingsOpen}
        onClick={onOpenControlCenter}
      >
        <Settings size={18} strokeWidth={settingsOpen ? 2.1 : 1.75} aria-hidden="true" />
      </ChromeButton>
    </div>
  );

  return (
    <>
      {safeScopedCss ? (
        <style data-hi0-shell-scoped="true">{safeScopedCss}</style>
      ) : null}
      <nav
        className="hi0-m3-rail"
        data-hi0-shell="true"
        aria-label={t('shellRail.aria' as never)}
        data-shell-form={shellStyle.form}
        data-shell-edge={shellStyle.edge}
        data-shell-layout={shellStyle.layout}
        data-shell-markers={shellStyle.markers}
        data-receded={receded ? 'true' : undefined}
        style={customTokenVars}
      >
        {isSplit ? (
          <>
            <div className="hi0-m3-rail__surface" data-rail-card="desktops">
              {renderDesktopsGroup()}
            </div>
            <div className="hi0-m3-rail__surface" data-rail-card="utilities">
              {renderSpaceGroup()}
              <span className="hi0-m3-rail__divider" aria-hidden="true" />
              {renderSettingsGroup()}
            </div>
          </>
        ) : (
          <div className="hi0-m3-rail__surface" data-rail-card="main">
            <div className="hi0-m3-rail__upper">
              {renderDesktopsGroup()}
              <span className="hi0-m3-rail__divider" aria-hidden="true" />
              {renderSpaceGroup()}
            </div>
            <div className="hi0-m3-rail__lower">
              <span className="hi0-m3-rail__divider" aria-hidden="true" />
              {renderSettingsGroup()}
            </div>
          </div>
        )}
      </nav>
    </>
  );
});
