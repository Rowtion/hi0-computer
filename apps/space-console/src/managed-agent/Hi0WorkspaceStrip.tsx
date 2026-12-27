import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useRef,
  type CSSProperties,
  type KeyboardEvent,
} from 'react';
import { Bot, Home, Terminal, X } from 'lucide-react';
import type { ManagedDesktopDigestItem, ManagedSessionSummary } from '@hi0/protocol';
import { useI18n } from '../i18n';
import { ChromeButton } from '../ui';
import './hi0-workspace-strip.css';

const ProviderBrandIcon = lazy(() =>
  import('./ProviderBrandIcon').then((mod) => ({ default: mod.ProviderBrandIcon })),
);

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

export interface Hi0WorkspaceStripProps {
  visible: boolean;
  companionOpen?: boolean;
  companionSide?: 'left' | 'right';
  activeDesktopId: 'home' | string;
  taskDesktops: readonly ManagedSessionSummary[];
  externalDesktops: readonly ManagedDesktopDigestItem[];
  artifactSessionIds: ReadonlySet<string>;
  artifactTitlesBySessionId?: ReadonlyMap<string, string>;
  onSelectDesktop: (desktopId: 'home' | string) => void;
  onCloseTaskDesktop: (sessionId: string) => void;
}

/**
 * Top Floating Material Design 3 Workspace Strip.
 * - Stays completely hidden when idle on Home Desktop 0 (zero chrome noise).
 * - Automatically reveals whenever >= 1 Task Desktop or External MCP Agent Desktop exists,
 *   showing readable mission titles, live status indicators, and inline close controls.
 */
export const Hi0WorkspaceStrip = memo(function Hi0WorkspaceStrip({
  visible,
  companionOpen = false,
  companionSide = 'right',
  activeDesktopId,
  taskDesktops,
  externalDesktops,
  artifactSessionIds,
  artifactTitlesBySessionId,
  onSelectDesktop,
  onCloseTaskDesktop,
}: Hi0WorkspaceStripProps) {
  const { t } = useI18n();
  const listRef = useRef<HTMLDivElement | null>(null);

  const visibleExternal = externalDesktops.slice(0, 4);
  const hasDynamicDesktops = taskDesktops.length > 0 || visibleExternal.length > 0;

  const handleTabKeyDown = useCallback((ev: KeyboardEvent<HTMLDivElement>) => {
    const key = ev.key;
    if (key !== 'ArrowLeft' && key !== 'ArrowRight' && key !== 'Home' && key !== 'End') {
      return;
    }
    const container = listRef.current;
    if (!container) return;
    const tabs = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[role="tab"]:not(:disabled)'),
    );
    if (tabs.length <= 1) return;
    const currentIdx = tabs.findIndex((el) => el === document.activeElement);
    if (currentIdx < 0) return;

    ev.preventDefault();
    let nextIdx = currentIdx;
    if (key === 'ArrowRight') nextIdx = (currentIdx + 1) % tabs.length;
    else if (key === 'ArrowLeft') nextIdx = (currentIdx - 1 + tabs.length) % tabs.length;
    else if (key === 'Home') nextIdx = 0;
    else if (key === 'End') nextIdx = tabs.length - 1;

    const target = tabs[nextIdx];
    if (target) {
      target.focus();
      target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }, []);

  if (!visible || !hasDynamicDesktops) return null;

  const homeActive = activeDesktopId === 'home';

  return (
    <div
      className="hi0-workspace-strip-host"
      data-workspace-strip="true"
      data-companion-open={companionOpen ? 'true' : undefined}
      data-companion-side={companionSide}
    >
      <div
        ref={listRef}
        className="hi0-workspace-strip"
        role="tablist"
        aria-label={t('workspaceStrip.aria' as never)}
        onKeyDown={handleTabKeyDown}
      >
        <ChromeButton
          role="tab"
          aria-selected={homeActive}
          tabIndex={homeActive ? 0 : -1}
          className="hi0-workspace-strip__tab hi0-workspace-strip__tab--home"
          data-desktop-id="home"
          data-active={homeActive ? 'true' : undefined}
          title={t('shellRail.homeAria' as never)}
          onClick={() => onSelectDesktop('home')}
        >
          <Home size={15} strokeWidth={homeActive ? 2.15 : 1.8} aria-hidden="true" />
          <span className="hi0-workspace-strip__label">
            {t('workspaceStrip.homeLabel' as never)}
          </span>
        </ChromeButton>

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
          const label =
            artifactTitlesBySessionId?.get(sess.id)?.trim() ||
            sess.title?.trim() ||
            t('managed.reopenSessionFallback');

          return (
            <div
              key={sess.id}
              className="hi0-workspace-strip__item"
              data-active={isActive ? 'true' : undefined}
            >
              <ChromeButton
                role="tab"
                aria-selected={isActive}
                tabIndex={isActive ? 0 : -1}
                className="hi0-workspace-strip__tab"
                data-desktop-id={sess.id}
                data-desktop-slot={slot}
                data-active={isActive ? 'true' : undefined}
                data-status={dotStatus !== 'idle' ? dotStatus : undefined}
                title={t('shellRail.taskDesktopAria' as never, {
                  slot: String(slot),
                  title: label,
                })}
                onClick={() => onSelectDesktop(sess.id)}
              >
                <span
                  className="hi0-workspace-strip__dot"
                  data-status={dotStatus}
                  aria-hidden="true"
                />
                <span className="hi0-workspace-strip__label">{label}</span>
              </ChromeButton>

              {canClose ? (
                <ChromeButton
                  className="hi0-workspace-strip__close"
                  aria-label={t('shellRail.closeDesktopAria' as never, {
                    slot: String(slot),
                  })}
                  onClick={(ev) => {
                    ev.stopPropagation();
                    onCloseTaskDesktop(sess.id);
                  }}
                >
                  <X size={12} strokeWidth={2.2} aria-hidden="true" />
                </ChromeButton>
              ) : null}
            </div>
          );
        })}

        {visibleExternal.length > 0 ? (
          <>
            <span className="hi0-workspace-strip__divider" aria-hidden="true" />
            {visibleExternal.map((ext) => {
              const extId = ext.sessionId.startsWith('ext:')
                ? ext.sessionId
                : `ext:${ext.client ?? ext.sessionId}`;
              const isActive = activeDesktopId === extId;
              const brandId = mapExternalClientToProviderIcon(ext.client ?? ext.title);
              const name = ext.displayName || ext.title || ext.client || 'Agent';
              const dotStyle = ext.color
                ? ({ '--hi0-ext-dot-color': ext.color } as CSSProperties)
                : undefined;

              return (
                <ChromeButton
                  key={extId}
                  role="tab"
                  aria-selected={isActive}
                  tabIndex={isActive ? 0 : -1}
                  className="hi0-workspace-strip__tab hi0-workspace-strip__tab--external"
                  data-desktop-id={extId}
                  data-external-client={ext.client ?? ext.title}
                  data-active={isActive ? 'true' : undefined}
                  title={t('shellRail.externalDesktopAria' as never, { name })}
                  onClick={() => onSelectDesktop(extId)}
                >
                  <span className="hi0-workspace-strip__brand" aria-hidden="true">
                    {brandId ? (
                      <Suspense fallback={<Bot size={14} strokeWidth={1.8} aria-hidden="true" />}>
                        <ProviderBrandIcon providerId={brandId} size={14} />
                      </Suspense>
                    ) : (ext.client ?? '').toLowerCase().includes('terminal') ? (
                      <Terminal size={14} strokeWidth={1.8} aria-hidden="true" />
                    ) : (
                      <Bot size={14} strokeWidth={1.8} aria-hidden="true" />
                    )}
                  </span>
                  <span className="hi0-workspace-strip__label">{name}</span>
                  <span
                    className="hi0-workspace-strip__dot"
                    data-status={ext.status === 'running' ? 'running' : 'external'}
                    style={dotStyle}
                    aria-hidden="true"
                  />
                </ChromeButton>
              );
            })}
          </>
        ) : null}
      </div>
    </div>
  );
});
