import { memo, useMemo, useState } from 'react';
import { Check, Globe, Layers, Search, X } from 'lucide-react';
import { useI18n } from '../i18n';
import { copyTextToClipboard } from '../lib/clipboard';
import { ESCAPE_LAYER_PRIORITY, useEscapeLayer } from '../lib/escape-stack';
import { ChromeButton, Input } from '../ui';
import {
  buildAuthenticatedArtifactThumbUrl,
  type ArtifactSummaryItem,
} from './artifacts-list-store';
import './artifacts-library-window.css';

export interface ArtifactsLibraryWindowProps {
  open: boolean;
  shellForm?: 'light' | 'paper';
  artifacts: readonly ArtifactSummaryItem[];
  onClose: () => void;
  onOpenArtifact: (artifact: ArtifactSummaryItem) => void;
}

function formatShortUpdated(ts: number, locale: string): string {
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const diffMin = Math.max(0, Math.floor((Date.now() - ts) / 60_000));
  if (diffMin < 1) return locale === 'en' ? 'Just now' : '刚刚';
  if (diffMin < 60) return locale === 'en' ? `${diffMin}m ago` : `${diffMin} 分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return locale === 'en' ? `${diffHr}h ago` : `${diffHr} 小时前`;
  const diffDays = Math.floor(diffHr / 24);
  return locale === 'en' ? `${diffDays}d ago` : `${diffDays} 天前`;
}

export const ArtifactsLibraryWindow = memo(function ArtifactsLibraryWindow({
  open,
  shellForm = 'light',
  artifacts,
  onClose,
  onOpenArtifact,
}: ArtifactsLibraryWindowProps) {
  const { t, locale } = useI18n();
  const [filter, setFilter] = useState<'all' | 'shared'>('all');
  const [query, setQuery] = useState('');
  const [copiedId, setCopiedId] = useState<string | null>(null);

  useEscapeLayer(open, ESCAPE_LAYER_PRIORITY.LAUNCHER, () => {
    onClose();
    return true;
  });

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return artifacts.filter((item) => {
      if (item.archived) return false;
      if (filter === 'shared' && !item.publicShare?.url && !item.lanShared) return false;
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        (item.description ?? '').toLowerCase().includes(q)
      );
    });
  }, [artifacts, filter, query]);

  if (!open) return null;

  const isPaper = shellForm === 'paper';

  return (
    <div
      className="hi0-artlib-backdrop"
      data-artifacts-library="true"
      onClick={(ev) => {
        if (ev.target === ev.currentTarget) onClose();
      }}
    >
      <section
        className="hi0-artlib-window"
        data-shell-form={shellForm}
        data-hi0-theme={isPaper ? 'light' : 'dark'}
        data-hi0-scope={isPaper ? undefined : 'dark-obsidian'}
        aria-label={t('artifactsLibrary.title' as never)}
        onClick={(ev) => ev.stopPropagation()}
      >
        <header className="hi0-artlib-header">
          <div className="hi0-artlib-header__left">
            <span className="hi0-artlib-crumb" aria-hidden="true">
              HI0 <span className="hi0-artlib-crumb__sep">/</span>
            </span>
            <h2 className="hi0-artlib-title">{t('artifactsLibrary.title' as never)}</h2>
            <div className="hi0-artlib-filters">
              <ChromeButton
                className="hi0-artlib-filter-btn"
                data-active={filter === 'all' ? 'true' : undefined}
                onClick={() => setFilter('all')}
              >
                {t('artifactsLibrary.filterAll' as never)}
              </ChromeButton>
              <ChromeButton
                className="hi0-artlib-filter-btn"
                data-active={filter === 'shared' ? 'true' : undefined}
                onClick={() => setFilter('shared')}
              >
                {t('artifactsLibrary.filterShared' as never)}
              </ChromeButton>
            </div>
          </div>
          <div className="hi0-artlib-header__right">
            <div className="hi0-artlib-search">
              <Search size={13} strokeWidth={1.9} className="hi0-artlib-search__icon" aria-hidden="true" />
              <Input
                label={t('artifactsLibrary.searchPlaceholder' as never)}
                hideLabel
                value={query}
                onChange={(ev) => setQuery(ev.target.value)}
                placeholder={t('artifactsLibrary.searchPlaceholder' as never)}
              />
            </div>
            <ChromeButton
              className="hi0-artlib-close"
              aria-label={t('artifactsLibrary.closeAria' as never)}
              onClick={onClose}
            >
              <X size={14} strokeWidth={2} aria-hidden="true" />
            </ChromeButton>
          </div>
        </header>

        <div className="hi0-artlib-body">
          {filtered.length === 0 ? (
            <div className="hi0-artlib-empty">
              {artifacts.length === 0
                ? t('artifactsLibrary.empty' as never)
                : t('artifactsLibrary.emptyFiltered' as never)}
            </div>
          ) : (
            <div className="hi0-artlib-grid">
              {filtered.map((item) => {
                const thumbUrl = buildAuthenticatedArtifactThumbUrl(item);
                const publicUrl = item.publicShare?.url ?? null;
                return (
                  <article key={item.id} className="hi0-artlib-card">
                    <ChromeButton
                      className="hi0-artlib-card__trigger"
                      aria-label={t('artifactsLibrary.openDesktopAria' as never, {
                        title: item.title,
                      })}
                      onClick={() => {
                        onClose();
                        onOpenArtifact(item);
                      }}
                    >
                      <div className="hi0-artlib-thumb-mat">
                        <div className="hi0-artlib-thumb">
                          {thumbUrl ? (
                            <img src={thumbUrl} alt={item.title} loading="lazy" />
                          ) : (
                            <div className="hi0-artlib-thumb__fallback">
                              <Layers size={20} strokeWidth={1.6} aria-hidden="true" />
                            </div>
                          )}
                        </div>
                      </div>
                      <div className="hi0-artlib-card__meta">
                        <div className="hi0-artlib-card__row">
                          <h3 className="hi0-artlib-card__title">{item.title}</h3>
                          <span className="hi0-artlib-card__ver">v{item.latestVersion}</span>
                        </div>
                      </div>
                    </ChromeButton>
                    <div className="hi0-artlib-card__footer">
                      <span className="hi0-artlib-card__time">
                        {formatShortUpdated(item.updatedAt, locale)}
                      </span>
                      {publicUrl ? (
                        <ChromeButton
                          className="hi0-artlib-share-btn"
                          aria-label={t('artifactsLibrary.copyLinkAria' as never)}
                          onClick={(ev) => {
                            ev.stopPropagation();
                            void copyTextToClipboard(publicUrl).then(() => {
                              setCopiedId(item.id);
                              window.setTimeout(() => {
                                setCopiedId((cur) => (cur === item.id ? null : cur));
                              }, 1500);
                            });
                          }}
                        >
                          {copiedId === item.id ? (
                            <>
                              <Check size={11} strokeWidth={2.2} aria-hidden="true" />
                              <span>{t('artifactsLibrary.copied' as never)}</span>
                            </>
                          ) : (
                            <>
                              <Globe size={11} strokeWidth={2} aria-hidden="true" />
                              <span>{t('artifactsLibrary.sharedBadge' as never)}</span>
                            </>
                          )}
                        </ChromeButton>
                      ) : null}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      </section>
    </div>
  );
});
