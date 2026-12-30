import {
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  FileText,
  Globe,
  Lock,
  Plus,
  RotateCw,
  Search,
  Terminal,
  X,
} from 'lucide-react';
import { useEffect, useId, useRef, useState, type CSSProperties } from 'react';
import { AppIcon } from '../AppIcon';
import type { GuestAppInfo } from '../app-catalog';
import { useI18n } from '../i18n';
import { ChromeButton, InertLayer } from '../ui';
import './hi0-browser.css';
import './desktop-windows-card.css';

interface ParkedDesktopWindowItem {
  id: string;
  kind: 'browser-tab' | 'wayland' | 'deliverable';
  title: string;
  subtitle?: string;
  url?: string;
  canGoBack?: boolean;
  canGoForward?: boolean;
  appId: string;
  app?: GuestAppInfo | null;
  tabId?: string;
  waylandKey?: string;
  outputId?: string;
  snapshotUrl?: string | null;
  isNewTab?: boolean;
}

interface DesktopWindowsCardProps {
  visible: boolean;
  receded?: boolean;
  items: readonly ParkedDesktopWindowItem[];
  onRestoreItem: (item: ParkedDesktopWindowItem) => void;
  onCloseItem: (item: ParkedDesktopWindowItem) => void;
}

// Exact 1:1 miniature optical scale of a real 1040 × 698 foreground spatial window (44px bar + 654px body)
const VIRTUAL_WIN_WIDTH_PX = 1040;
const VIRTUAL_WIN_HEIGHT_PX = 698;
const MINI_WIN_WIDTH_PX = 244;
const MINI_WIN_SCALE = MINI_WIN_WIDTH_PX / VIRTUAL_WIN_WIDTH_PX;
const MINI_WIN_HEIGHT_PX = Math.round(VIRTUAL_WIN_HEIGHT_PX * MINI_WIN_SCALE); // 164px
const STACK_PEEK_STEP_Y_PX = 14;
const STACK_PEEK_STEP_X_PX = 10;
const FANNED_WIN_GAP_PX = 10;
const MAX_VISIBLE_STACK_WINS = 4;

function parseMiniOmnibarUrl(rawUrl?: string, isNewTab?: boolean): {
  isNew: boolean;
  isHttps: boolean;
  host: string;
  path: string;
} {
  if (isNewTab || !rawUrl || rawUrl === 'about:blank') {
    return { isNew: true, isHttps: false, host: '', path: '' };
  }
  try {
    const parsed = new URL(rawUrl);
    const rawPath = `${parsed.pathname}${parsed.search}`;
    return {
      isNew: false,
      isHttps: parsed.protocol === 'https:',
      host: parsed.host,
      path: rawPath && rawPath !== '/' ? rawPath : '',
    };
  } catch {
    return { isNew: false, isHttps: false, host: rawUrl, path: '' };
  }
}

function ScaledRealWindowReplica({ item }: { item: ParkedDesktopWindowItem }) {
  const { t } = useI18n();
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const src = item.snapshotUrl ?? null;

  useEffect(() => {
    setFailedSrc(null);
  }, [src]);

  const showSnapshot = Boolean(src) && failedSrc !== src;
  const isTerminalApp =
    item.kind === 'wayland' &&
    (item.appId === 'foot' ||
      item.appId.includes('terminal') ||
      item.appId.includes('foot'));
  const omnibar = parseMiniOmnibarUrl(item.url, item.isNewTab);

  return (
    <div className="hi0-desktop-windows-card__scale-clip" aria-hidden="true">
      <div
        className="hi0-desktop-windows-card__virtual-win"
        style={
          {
            width: `${VIRTUAL_WIN_WIDTH_PX}px`,
            height: `${VIRTUAL_WIN_HEIGHT_PX}px`,
            transform: `scale(${MINI_WIN_SCALE.toFixed(6)})`,
          } as CSSProperties
        }
      >
        {item.kind === 'browser-tab' ? (
          <div className="hi0-browser-navbar hi0-browser-navbar--card">
            <div className="hi0-browser-nav-group">
              <span
                className="hi0-browser-nav-btn"
                data-disabled={!item.canGoBack ? 'true' : undefined}
              >
                <ChevronLeft size={15} strokeWidth={1.85} />
              </span>
              <span
                className="hi0-browser-nav-btn"
                data-disabled={!item.canGoForward ? 'true' : undefined}
              >
                <ChevronRight size={15} strokeWidth={1.85} />
              </span>
              <span className="hi0-browser-nav-btn">
                <RotateCw size={13} strokeWidth={1.9} />
              </span>
            </div>

            <div className="hi0-browser-url-wrap">
              <span
                className="hi0-browser-omnibar"
                data-placeholder={String(omnibar.isNew)}
              >
                <span className="hi0-browser-omnibar__lead">
                  {omnibar.isNew ? (
                    <Search size={12} strokeWidth={1.9} />
                  ) : omnibar.isHttps ? (
                    <Lock size={11.5} strokeWidth={1.9} />
                  ) : (
                    <Globe size={12} strokeWidth={1.85} />
                  )}
                </span>
                <span className="hi0-browser-url-host">
                  {omnibar.isNew ? t('browser.urlPlaceholder') : omnibar.host || item.title}
                </span>
                {omnibar.path ? (
                  <span className="hi0-browser-url-path">{omnibar.path}</span>
                ) : null}
              </span>
            </div>

            <div className="hi0-browser-window-actions">
              <span className="hi0-browser-newtab-btn">
                <Plus size={14} strokeWidth={2} />
              </span>
              <div className="hi0-win-controls">
                <span className="hi0-win-ghost hi0-win-ghost--close">
                  <svg viewBox="0 0 14 14" width="12" height="12" fill="none">
                    <path
                      d="M3.25 3.25l7.5 7.5M10.75 3.25l-7.5 7.5"
                      stroke="currentColor"
                      strokeWidth="1.35"
                      strokeLinecap="round"
                    />
                  </svg>
                </span>
              </div>
            </div>
          </div>
        ) : (
          <div className="hi0-browser-navbar hi0-browser-navbar--card hi0-browser-navbar--wayland">
            <div className="hi0-browser-nav-group">
              <span className="hi0-browser-brand">
                {isTerminalApp ? (
                  <Terminal size={15} strokeWidth={2} />
                ) : item.kind === 'wayland' ? (
                  <AppIcon
                    app={
                      item.app ?? {
                        id: item.appId,
                        title: item.title,
                        kind: 'desktop',
                        installed: true,
                      }
                    }
                    size={16}
                  />
                ) : (
                  <FileText size={15} strokeWidth={1.9} />
                )}
              </span>
              <span className="hi0-browser-guide-bar-title">{item.title}</span>
            </div>
            <div />
            <div className="hi0-browser-window-actions">
              <div className="hi0-win-controls">
                <span className="hi0-win-ghost hi0-win-ghost--close">
                  <svg viewBox="0 0 14 14" width="12" height="12" fill="none">
                    <path
                      d="M3.25 3.25l7.5 7.5M10.75 3.25l-7.5 7.5"
                      stroke="currentColor"
                      strokeWidth="1.35"
                      strokeLinecap="round"
                    />
                  </svg>
                </span>
              </div>
            </div>
          </div>
        )}

        <div className="hi0-desktop-windows-card__virtual-body">
          {showSnapshot && src ? (
            <img
              src={src}
              alt=""
              className="hi0-desktop-windows-card__snapshot"
              draggable={false}
              onError={() => setFailedSrc(src)}
            />
          ) : item.kind === 'browser-tab' && omnibar.isNew ? (
            <div className="hi0-browser-newtab hi0-desktop-windows-card__newtab">
              <div className="hi0-browser-newtab__form">
                <span className="hi0-browser-newtab__icon">
                  <Search size={17} strokeWidth={1.9} />
                </span>
                <span className="hi0-browser-newtab__input hi0-browser-newtab__input--placeholder">
                  {t('browser.urlPlaceholder')}
                </span>
                <span className="hi0-browser-newtab__submit" data-ready="false">
                  <ArrowRight size={15} strokeWidth={2.1} />
                </span>
              </div>
            </div>
          ) : isTerminalApp ? (
            <div className="hi0-desktop-windows-card__term-fallback">
              <span className="hi0-desktop-windows-card__term-tilde">~</span>
              <span className="hi0-desktop-windows-card__term-chevron">❯</span>
              <span className="hi0-desktop-windows-card__term-cursor" />
            </div>
          ) : (
            <div className="hi0-desktop-windows-card__emblem">
              {item.kind === 'wayland' ? (
                <AppIcon
                  app={
                    item.app ?? {
                      id: item.appId,
                      title: item.title,
                      kind: 'desktop',
                      installed: true,
                    }
                  }
                  size={64}
                />
              ) : item.kind === 'browser-tab' ? (
                <Globe size={56} strokeWidth={1.6} />
              ) : (
                <FileText size={56} strokeWidth={1.6} />
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export function DesktopWindowsCard({
  visible,
  receded = false,
  items,
  onRestoreItem,
  onCloseItem,
}: DesktopWindowsCardProps) {
  const { t } = useI18n();
  const headingId = useId();
  const listRef = useRef<HTMLUListElement | null>(null);
  const [hovered, setHovered] = useState(false);
  const [focusWithin, setFocusWithin] = useState(false);

  const visibleItems = items.slice(0, MAX_VISIBLE_STACK_WINS);
  const isFanned = visible && !receded && visibleItems.length >= 2 && (hovered || focusWithin);

  useEffect(() => {
    if (!visible || receded || items.length <= 1) {
      setHovered(false);
      setFocusWithin(false);
    }
  }, [items.length, receded, visible]);

  useEffect(() => {
    if (!isFanned && listRef.current) {
      listRef.current.scrollTop = 0;
    }
  }, [isFanned]);

  if (!visible || items.length === 0) {
    return null;
  }

  const maxDepth = Math.max(0, visibleItems.length - 1);

  const collapsedDeckHeight = MINI_WIN_HEIGHT_PX + maxDepth * STACK_PEEK_STEP_Y_PX;
  const fannedDeckHeight =
    visibleItems.length * MINI_WIN_HEIGHT_PX +
    Math.max(0, visibleItems.length - 1) * FANNED_WIN_GAP_PX;
  const deckHeight = isFanned ? fannedDeckHeight : collapsedDeckHeight;

  return (
    <InertLayer
      as="aside"
      active={Boolean(receded)}
      className="hi0-desktop-windows-card"
      data-fanned={isFanned ? 'true' : 'false'}
      data-stacked={visibleItems.length >= 2 ? 'true' : 'false'}
      data-receded={receded ? 'true' : undefined}
      aria-labelledby={headingId}
      onMouseEnter={() => {
        if (!receded && visibleItems.length >= 2) setHovered(true);
      }}
      onMouseLeave={() => setHovered(false)}
      onFocusCapture={() => {
        if (!receded && visibleItems.length >= 2) setFocusWithin(true);
      }}
      onBlurCapture={(ev) => {
        const nextTarget = ev.relatedTarget as Node | null;
        if (nextTarget && ev.currentTarget.contains(nextTarget)) return;
        setFocusWithin(false);
      }}
    >
      <h2 id={headingId} className="hi0-desktop-windows-card__sr-title">
        {t('desktop.windowsCard.title')}
      </h2>

      <ul
        ref={listRef}
        className="hi0-desktop-windows-card__list"
        role="list"
        style={{ height: `${deckHeight}px` }}
      >
        {visibleItems.map((item, depth) => {
          const stackY = (maxDepth - depth) * STACK_PEEK_STEP_Y_PX;
          const stackX = -depth * STACK_PEEK_STEP_X_PX;
          const stackScale = Math.max(0.85, 1 - depth * 0.048);
          const stackRotate = -depth * 1.85;
          const fanY = depth * (MINI_WIN_HEIGHT_PX + FANNED_WIN_GAP_PX);

          const tx = isFanned ? 0 : stackX;
          const ty = isFanned ? fanY : stackY;
          const sc = isFanned ? 1 : stackScale;
          const rot = isFanned ? 0 : stackRotate;
          const zIndex = visibleItems.length - depth;

          const cardStyle = {
            '--hi0-stack-tx': `${tx}px`,
            '--hi0-stack-ty': `${ty}px`,
            '--hi0-stack-scale': String(sc),
            '--hi0-stack-rot': `${rot}deg`,
            zIndex,
          } as CSSProperties;

          return (
            <li
              key={item.id}
              className="hi0-desktop-windows-card__win"
              data-depth={depth}
              data-front={depth === 0 ? 'true' : 'false'}
              style={cardStyle}
            >
              <ChromeButton
                type="button"
                className="hi0-desktop-windows-card__restore"
                aria-label={t('desktop.windowsCard.restoreItemAria', { title: item.title })}
                onClick={() => onRestoreItem(item)}
              >
                <ScaledRealWindowReplica item={item} />
              </ChromeButton>

              <ChromeButton
                type="button"
                className="hi0-desktop-windows-card__close"
                aria-label={t('desktop.windowsCard.closeItemAria', { title: item.title })}
                title={t('desktop.windowsCard.closeItemAria', { title: item.title })}
                onClick={(ev) => {
                  ev.stopPropagation();
                  onCloseItem(item);
                }}
              >
                <X size={12.5} strokeWidth={2.2} aria-hidden="true" />
              </ChromeButton>
            </li>
          );
        })}
      </ul>
    </InertLayer>
  );
}
