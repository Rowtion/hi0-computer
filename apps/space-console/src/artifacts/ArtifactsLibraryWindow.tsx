import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  Globe,
  Layers,
  LayoutGrid,
  List,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { OverlayDragStrip } from '../components/OverlayDragStrip';
import { useI18n } from '../i18n';
import { useKeyedCopyFeedback } from '../lib/clipboard';
import { ESCAPE_LAYER_PRIORITY, useEscapeLayer } from '../lib/escape-stack';
import { detectClientHostOs } from '../lib/host-platform';
import { Alert, Button, ChromeButton, EmptyState, Input, useLiveAnnouncer } from '../ui';
import { deleteArtifactById } from './artifact-api';
import {
  buildAuthenticatedArtifactThumbUrl,
  notifyArtifactsChanged,
  removeArtifactLocally,
  type ArtifactsListStatus,
  type ArtifactSummaryItem,
} from './artifacts-list-store';
import './artifacts-library-window.css';

export interface ArtifactsLibraryWindowProps {
  open: boolean;
  artifacts: readonly ArtifactSummaryItem[];
  companionOpen?: boolean;
  companionSide?: 'left' | 'right';
  status?: ArtifactsListStatus;
  error?: string | null;
  onRetry?: () => void;
  onClose: () => void;
  onOpenArtifact: (artifact: ArtifactSummaryItem) => void;
  onCreateNew?: () => void;
}

type LibraryTab = 'all' | 'recent' | 'shared';
type LibraryView = 'grid' | 'list';

function formatOpenedRelative(ts: number, locale: string): string {
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const diffMin = Math.max(0, Math.floor((Date.now() - ts) / 60_000));
  if (diffMin < 1) return locale === 'en' ? 'Opened just now' : '打开于 刚刚';
  if (diffMin < 60) {
    return locale === 'en' ? `Opened ${diffMin}m ago` : `打开于 ${diffMin}分钟前`;
  }
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) {
    return locale === 'en' ? `Opened ${diffHr}h ago` : `打开于 ${diffHr}小时前`;
  }
  const diffDays = Math.floor(diffHr / 24);
  if (diffDays === 1) return locale === 'en' ? 'Opened yesterday' : '打开于 昨天';
  const d = new Date(ts);
  return locale === 'en'
    ? `Opened ${d.getMonth() + 1}/${d.getDate()}`
    : `打开于 ${d.getMonth() + 1}月${d.getDate()}日`;
}

/**
 * Frameless Material Design 3 + Cloud × Abyss Matte OS Artifacts Library.
 * - Shares unified matte OS surface (`--hi0-os-surface-bg` + `0.5px` top rim light, `glassBlur: 0px`).
 * - Editorial header (`您的作品库`), pill search (`🔍 搜索 ⌘F`), minimal underline tabs (`全部`/`最近`/`已分享`),
 *   grid/list toggle, and `+ 新建`.
 * - Frameless 3-column 16:10 gallery with crisp light-mode definition, dark-mode bright-thumbnail
 *   glare moderation (`防创可贴`), generous bottom padding (`56px`), and bottom scroll fade.
 */
export const ArtifactsLibraryWindow = memo(function ArtifactsLibraryWindow({
  open,
  artifacts,
  companionOpen = false,
  companionSide = 'right',
  status = 'ready',
  error = null,
  onRetry,
  onClose,
  onOpenArtifact,
  onCreateNew,
}: ArtifactsLibraryWindowProps) {
  const { t, locale } = useI18n();
  const { announce } = useLiveAnnouncer();
  const [tab, setTab] = useState<LibraryTab>('all');
  const [view, setView] = useState<LibraryView>('grid');
  const [query, setQuery] = useState('');
  const { copiedKeys, copyKey } = useKeyedCopyFeedback(1500);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const searchWrapRef = useRef<HTMLDivElement | null>(null);
  const searchShortcut = useMemo(
    () => (detectClientHostOs() === 'macos' ? '⌘F' : 'Ctrl+F'),
    [],
  );
  const hasActiveFilters = query.trim().length > 0 || tab !== 'all';

  const handleCopyPublicLink = useCallback(
    async (id: string, url: string) => {
      const ok = await copyKey(id, url);
      if (ok) {
        announce(t('artifactsLibrary.copied' as never), { politeness: 'polite' });
      }
    },
    [announce, copyKey, t],
  );

  useEscapeLayer(open, ESCAPE_LAYER_PRIORITY.ARTIFACTS_LIBRARY, () => {
    onClose();
    return true;
  });

  // ⌘F / Ctrl+F focuses library search while open
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if ((ev.metaKey || ev.ctrlKey) && !ev.altKey && ev.key.toLowerCase() === 'f') {
        ev.preventDefault();
        const inputEl = searchWrapRef.current?.querySelector('input');
        inputEl?.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open]);

  const handleDeleteArtifact = useCallback(
    async (id: string) => {
      setDeletingId(id);
      setDeleteError(null);
      try {
        const res = await deleteArtifactById(id);
        if (res.ok) {
          removeArtifactLocally(id);
          notifyArtifactsChanged();
        } else {
          setDeleteError(res.error || t('artifactsLibrary.deleteFailedDesc' as never));
        }
      } finally {
        setDeletingId((cur) => (cur === id ? null : cur));
      }
    },
    [t],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const recentCutoff = Date.now() - 7 * 24 * 60 * 60_000;
    const visibleItems = artifacts
      .filter((item) => {
        if (item.archived) return false;
        if (tab === 'shared' && !item.publicShare?.url && !item.lanShared) return false;
        if (tab === 'recent' && item.updatedAt < recentCutoff) return false;
        if (!q) return true;
        return (
          item.title.toLowerCase().includes(q) ||
          (item.description ?? '').toLowerCase().includes(q)
        );
      })
      .slice()
      .sort((a, b) => b.updatedAt - a.updatedAt);
    return visibleItems;
  }, [artifacts, query, tab]);

  if (!open) return null;

  return (
    <div
      className="hi0-artlib-backdrop"
      data-artifacts-library="true"
      data-companion-open={companionOpen ? 'true' : undefined}
      data-companion-side={companionSide}
      onClick={(ev) => {
        if (ev.target === ev.currentTarget) onClose();
      }}
    >
      <OverlayDragStrip zIndex={4236} />

      <section
        className="hi0-artlib-window"
        aria-label={t('artifactsLibrary.editorialTitle' as never)}
        onClick={(ev) => ev.stopPropagation()}
      >
        <header className="hi0-artlib-header">
          <h2 className="hi0-artlib-title">
            {t('artifactsLibrary.editorialTitle' as never)}
          </h2>

          <div className="hi0-artlib-header__right">
            <div ref={searchWrapRef} className="hi0-artlib-search">
              <Search
                size={14}
                strokeWidth={1.9}
                className="hi0-artlib-search__icon"
                aria-hidden="true"
              />
              <Input
                label={t('artifactsLibrary.searchPlaceholder' as never)}
                hideLabel
                value={query}
                onChange={(ev) => setQuery(ev.target.value)}
                placeholder={t('artifactsLibrary.searchPlaceholder' as never)}
              />
              {!query ? (
                <kbd className="hi0-artlib-search__kbd" aria-hidden="true">
                  {searchShortcut}
                </kbd>
              ) : (
                <ChromeButton
                  className="hi0-artlib-search__clear"
                  aria-label={t('desktop.launcher.clearSearchAria')}
                  onClick={() => setQuery('')}
                >
                  <X size={12} strokeWidth={2.2} aria-hidden="true" />
                </ChromeButton>
              )}
            </div>

            <ChromeButton
              className="hi0-artlib-close"
              aria-label={t('artifactsLibrary.closeAria' as never)}
              onClick={onClose}
            >
              <X size={15} strokeWidth={2} aria-hidden="true" />
            </ChromeButton>
          </div>
        </header>

        <div className="hi0-artlib-subbar">
          <div
            className="hi0-artlib-tabs"
            role="tablist"
            aria-label={t('artifactsLibrary.title' as never)}
          >
            {(
              [
                ['all', t('artifactsLibrary.filterAll' as never)],
                ['recent', t('artifactsLibrary.filterRecent' as never)],
                ['shared', t('artifactsLibrary.filterShared' as never)],
              ] as const
            ).map(([key, label]) => (
              <ChromeButton
                key={key}
                role="tab"
                aria-selected={tab === key}
                className="hi0-artlib-tab"
                data-active={tab === key ? 'true' : undefined}
                onClick={() => setTab(key)}
              >
                {label}
              </ChromeButton>
            ))}
          </div>

          <div className="hi0-artlib-controls">
            <div className="hi0-artlib-view-toggle" role="group" aria-label={t('artifactsLibrary.viewModeAria' as never)}>
              <ChromeButton
                className="hi0-artlib-view-btn"
                data-active={view === 'grid' ? 'true' : undefined}
                aria-label={t('artifactsLibrary.viewGridAria' as never)}
                aria-pressed={view === 'grid'}
                onClick={() => setView('grid')}
              >
                <LayoutGrid size={14} strokeWidth={1.9} aria-hidden="true" />
              </ChromeButton>
              <ChromeButton
                className="hi0-artlib-view-btn"
                data-active={view === 'list' ? 'true' : undefined}
                aria-label={t('artifactsLibrary.viewListAria' as never)}
                aria-pressed={view === 'list'}
                onClick={() => setView('list')}
              >
                <List size={14} strokeWidth={1.9} aria-hidden="true" />
              </ChromeButton>
            </div>

            {onCreateNew ? (
              <Button
                size="sm"
                variant="primary"
                onClick={() => {
                  onClose();
                  onCreateNew();
                }}
              >
                <Plus size={14} strokeWidth={2.2} aria-hidden="true" />
                <span>{t('artifactsLibrary.newAction' as never)}</span>
              </Button>
            ) : null}
          </div>
        </div>

        <div className="hi0-artlib-body-wrap">
          <div className="hi0-artlib-body">
            {deleteError ? (
              <div className="hi0-artlib-alert">
                <Alert
                  tone="danger"
                  title={t('artifactsLibrary.deleteFailedTitle' as never)}
                  onDismiss={() => setDeleteError(null)}
                >
                  {deleteError}
                </Alert>
              </div>
            ) : null}

            {(status === 'loading' || status === 'idle') && artifacts.length === 0 ? (
              <div
                className="hi0-artlib-state"
                data-library-state="loading"
                role="status"
                aria-live="polite"
              >
                <EmptyState
                  icon={<Loader2 size={22} strokeWidth={1.75} className="hi0-artlib-spin" aria-hidden="true" />}
                  title={t('artifactsLibrary.loading' as never)}
                />
              </div>
            ) : status === 'error' && artifacts.length === 0 ? (
              <div className="hi0-artlib-state" data-library-state="error">
                <EmptyState
                  icon={<AlertCircle size={22} strokeWidth={1.75} aria-hidden="true" />}
                  title={t('artifactsLibrary.loadErrorTitle' as never)}
                  description={error || t('artifactsLibrary.loadErrorDesc' as never)}
                  action={
                    onRetry ? (
                      <Button size="sm" variant="primary" onClick={onRetry}>
                        <RefreshCw size={14} aria-hidden="true" />
                        <span>{t('artifactsLibrary.retry' as never)}</span>
                      </Button>
                    ) : undefined
                  }
                />
              </div>
            ) : filtered.length === 0 ? (
              <div className="hi0-artlib-empty" role="status" aria-live="polite">
                <p className="hi0-artlib-empty__text">
                  {artifacts.length === 0
                    ? t('artifactsLibrary.empty' as never)
                    : t('artifactsLibrary.emptyFiltered' as never)}
                </p>
                {artifacts.length === 0 ? (
                  onCreateNew ? (
                    <Button
                      size="sm"
                      variant="primary"
                      onClick={() => {
                        onClose();
                        onCreateNew();
                      }}
                    >
                      <Plus size={14} strokeWidth={2.2} aria-hidden="true" />
                      <span>{t('artifactsLibrary.newAction' as never)}</span>
                    </Button>
                  ) : null
                ) : hasActiveFilters ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => {
                      setQuery('');
                      setTab('all');
                    }}
                  >
                    <span>{t('artifactsLibrary.clearFilters' as never)}</span>
                  </Button>
                ) : onCreateNew ? (
                  <Button
                    size="sm"
                    variant="primary"
                    onClick={() => {
                      onClose();
                      onCreateNew();
                    }}
                  >
                    <Plus size={14} strokeWidth={2.2} aria-hidden="true" />
                    <span>{t('artifactsLibrary.newAction' as never)}</span>
                  </Button>
                ) : null}
              </div>
            ) : view === 'grid' ? (
              <div className="hi0-artlib-grid">
                {filtered.map((item) => {
                  const thumbUrl = buildAuthenticatedArtifactThumbUrl(item);
                  const publicUrl = item.publicShare?.url ?? null;
                  const isCopied = Boolean(copiedKeys[item.id]);
                  return (
                    <article key={item.id} className="hi0-artlib-card">
                      <div className="hi0-artlib-thumb-shell">
                        <ChromeButton
                          className="hi0-artlib-thumb-btn"
                          aria-label={t('artifactsLibrary.openDesktopAria' as never, {
                            title: item.title,
                          })}
                          onClick={() => {
                            onClose();
                            onOpenArtifact(item);
                          }}
                        >
                          <div className="hi0-artlib-thumb">
                            {thumbUrl ? (
                              <img src={thumbUrl} alt={item.title} loading="lazy" />
                            ) : (
                              <div className="hi0-artlib-thumb__fallback">
                                <Layers size={22} strokeWidth={1.5} aria-hidden="true" />
                              </div>
                            )}
                          </div>
                        </ChromeButton>

                        <div className="hi0-artlib-hover-actions">
                          <ChromeButton
                            className="hi0-artlib-hover-btn hi0-artlib-hover-btn--danger"
                            disabled={deletingId === item.id}
                            aria-label={t('artifactsLibrary.deleteAria' as never, {
                              title: item.title,
                            })}
                            onClick={(ev) => {
                              ev.stopPropagation();
                              void handleDeleteArtifact(item.id);
                            }}
                          >
                            <Trash2 size={13} strokeWidth={1.9} aria-hidden="true" />
                          </ChromeButton>
                        </div>
                      </div>

                      <div className="hi0-artlib-card__info">
                        <div className="hi0-artlib-card__text">
                          <ChromeButton
                            className="hi0-artlib-card__title-btn"
                            onClick={() => {
                              onClose();
                              onOpenArtifact(item);
                            }}
                          >
                            <span className="hi0-artlib-card__title">{item.title}</span>
                          </ChromeButton>
                          <span className="hi0-artlib-card__time">
                            {formatOpenedRelative(item.updatedAt, locale)}
                          </span>
                        </div>

                        {publicUrl ? (
                          <ChromeButton
                            className="hi0-artlib-globe-btn"
                            data-copied={isCopied ? 'true' : undefined}
                            aria-label={
                              isCopied
                                ? t('artifactsLibrary.copied' as never)
                                : t('artifactsLibrary.copyLinkAria' as never)
                            }
                            title={
                              isCopied
                                ? t('artifactsLibrary.copied' as never)
                                : t('artifactsLibrary.copyLinkAria' as never)
                            }
                            onClick={(ev) => {
                              ev.stopPropagation();
                              void handleCopyPublicLink(item.id, publicUrl);
                            }}
                          >
                            {isCopied ? (
                              <Check size={14} strokeWidth={2.2} aria-hidden="true" />
                            ) : (
                              <Globe size={14} strokeWidth={1.8} aria-hidden="true" />
                            )}
                          </ChromeButton>
                        ) : null}
                      </div>
                    </article>
                  );
                })}
              </div>
            ) : (
              <div className="hi0-artlib-list">
                {filtered.map((item) => {
                  const thumbUrl = buildAuthenticatedArtifactThumbUrl(item);
                  const publicUrl = item.publicShare?.url ?? null;
                  const isCopied = Boolean(copiedKeys[item.id]);
                  return (
                    <div key={item.id} className="hi0-artlib-list-row">
                      <ChromeButton
                        className="hi0-artlib-list-row__main"
                        aria-label={t('artifactsLibrary.openDesktopAria' as never, {
                          title: item.title,
                        })}
                        onClick={() => {
                          onClose();
                          onOpenArtifact(item);
                        }}
                      >
                        <div className="hi0-artlib-list-thumb">
                          {thumbUrl ? (
                            <img src={thumbUrl} alt={item.title} loading="lazy" />
                          ) : (
                            <Layers size={15} strokeWidth={1.6} aria-hidden="true" />
                          )}
                        </div>
                        <span className="hi0-artlib-list-title">{item.title}</span>
                        <span className="hi0-artlib-card__time">
                          {formatOpenedRelative(item.updatedAt, locale)}
                        </span>
                      </ChromeButton>

                      <div className="hi0-artlib-list-actions">
                        {publicUrl ? (
                          <ChromeButton
                            className="hi0-artlib-globe-btn"
                            data-copied={isCopied ? 'true' : undefined}
                            aria-label={
                              isCopied
                                ? t('artifactsLibrary.copied' as never)
                                : t('artifactsLibrary.copyLinkAria' as never)
                            }
                            title={
                              isCopied
                                ? t('artifactsLibrary.copied' as never)
                                : t('artifactsLibrary.copyLinkAria' as never)
                            }
                            onClick={() => {
                              void handleCopyPublicLink(item.id, publicUrl);
                            }}
                          >
                            {isCopied ? (
                              <Check size={14} strokeWidth={2.2} aria-hidden="true" />
                            ) : (
                              <Globe size={14} strokeWidth={1.8} aria-hidden="true" />
                            )}
                          </ChromeButton>
                        ) : null}
                        <ChromeButton
                          className="hi0-artlib-globe-btn hi0-artlib-globe-btn--danger"
                          disabled={deletingId === item.id}
                          aria-label={t('artifactsLibrary.deleteAria' as never, {
                            title: item.title,
                          })}
                          onClick={() => void handleDeleteArtifact(item.id)}
                        >
                          <Trash2 size={14} strokeWidth={1.8} aria-hidden="true" />
                        </ChromeButton>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
          <div className="hi0-artlib-bottom-fade" aria-hidden="true" />
        </div>
      </section>
    </div>
  );
});
