import { useEffect, useMemo, useState } from 'react';
import {
  Check,
  Copy,
  File,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  Globe,
  Layers,
  X,
} from 'lucide-react';
import type { LiveWorkspaceOutput } from '../types/activity';
import { openInFinder } from '../settings/space-types';
import { useI18n, type MessageKey } from '../i18n';
import { extractFileExtension } from '../lib/file-types';
import { detectClientHostOs } from '../lib/host-platform';
import {
  buildOutputThumbUrl,
  buildSnippetCacheKey,
  canFetchTextSnippet,
  deliverableBoardKind,
  fetchOutputSnippetsConcurrently,
  getCachedSnippet,
  groupAndSortOutputs,
  normalizeWorkspaceRel,
  toWorkspaceDisplayPath,
  type OutputSortMode,
} from '../lib/outputs-model';
import { Badge, Button, Tooltip } from '../ui';
import './space-outputs-board.css';

export type { OutputSortMode };

export interface SpaceOutputsBoardProps {
  outputs: readonly LiveWorkspaceOutput[];
  sortMode: OutputSortMode;
  emptyTitle: string;
  onOpenOutput: (item: LiveWorkspaceOutput, orderedSiblings: LiveWorkspaceOutput[]) => void;
  onRemoveOutput?: (item: LiveWorkspaceOutput) => void;
  onOpenHostFileManager?: () => void;
}

function formatCompactTime(ms: number, locale: string): string {
  if (!ms || !Number.isFinite(ms)) return '';
  try {
    const now = new Date();
    const d = new Date(ms);
    const sameDay =
      now.getFullYear() === d.getFullYear() &&
      now.getMonth() === d.getMonth() &&
      now.getDate() === d.getDate();
    if (sameDay) {
      return new Intl.DateTimeFormat(locale, {
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).format(d);
    }
    return new Intl.DateTimeFormat(locale, {
      month: 'numeric',
      day: 'numeric',
    }).format(d);
  } catch {
    return '';
  }
}

function hostFileManagerLabel(t: (key: MessageKey) => string): { open: string; reveal: string } {
  const os = detectClientHostOs();
  if (os === 'windows') {
    return { open: t('outputs.host.openExplorer'), reveal: t('outputs.host.revealExplorer') };
  }
  if (os === 'linux') {
    return { open: t('outputs.host.openFolder'), reveal: t('outputs.host.revealFolder') };
  }
  return { open: t('outputs.host.openFinder'), reveal: t('outputs.host.revealFinder') };
}

export function SpaceOutputsBoard({
  outputs,
  sortMode,
  emptyTitle,
  onOpenOutput,
  onRemoveOutput,
  onOpenHostFileManager,
}: SpaceOutputsBoardProps) {
  const { locale, t } = useI18n();
  const hostOsLabels = useMemo(() => hostFileManagerLabel(t), [t, locale]);

  const [copiedRel, setCopiedRel] = useState<string | null>(null);
  const [snippets, setSnippets] = useState<Record<string, string>>({});

  const { groups, orderedFlat } = useMemo(
    () => groupAndSortOutputs(outputs, sortMode, t),
    [outputs, sortMode, t, locale],
  );

  // Lazily load concise text previews for doc/data deliverables via mtime-keyed LRU cache (max 4 concurrent)
  useEffect(() => {
    const signal = { cancelled: false };
    const targets = orderedFlat
      .filter((item) => canFetchTextSnippet(item.name))
      .slice(0, 24);

    const immediate: Record<string, string> = {};
    const toFetch: LiveWorkspaceOutput[] = [];
    for (const item of targets) {
      const rel = normalizeWorkspaceRel(item.path);
      const cacheKey = buildSnippetCacheKey(rel, item.mtimeMs);
      const cached = getCachedSnippet(rel, item.mtimeMs);
      if (cached !== undefined) {
        immediate[cacheKey] = cached;
      } else {
        toFetch.push(item);
      }
    }
    if (Object.keys(immediate).length > 0) {
      setSnippets((prev) => ({ ...prev, ...immediate }));
    }
    if (toFetch.length === 0) return;

    void fetchOutputSnippetsConcurrently(
      toFetch,
      (cacheKey, _rel, text) => {
        setSnippets((prev) => ({ ...prev, [cacheKey]: text }));
      },
      signal,
      4,
    );
    return () => {
      signal.cancelled = true;
    };
  }, [orderedFlat]);

  const handleCopyPath = (rel: string) => {
    void navigator.clipboard?.writeText(toWorkspaceDisplayPath(rel)).then(() => {
      setCopiedRel(rel);
      window.setTimeout(() => {
        setCopiedRel((cur) => (cur === rel ? null : cur));
      }, 1200);
    });
  };

  if (groups.length === 0) {
    return (
      <div className="hi0-outboard-scroll">
        <div className="hi0-outboard-empty">
          <div className="hi0-outboard-empty__icon" aria-hidden="true">
            <Layers size={20} strokeWidth={1.6} />
          </div>
          <div className="hi0-outboard-empty__title">{emptyTitle}</div>
          {onOpenHostFileManager ? (
            <Button size="sm" variant="secondary" onClick={onOpenHostFileManager}>
              <FolderOpen size={13} aria-hidden="true" />
              <span>{hostOsLabels.open}</span>
            </Button>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div className="hi0-outboard-scroll">
      <div className="hi0-outboard-inner">
        {groups.map((group) => (
          <section key={group.id} className="hi0-outboard-group" aria-label={group.label}>
            <div className="hi0-outboard-group__head">
              <span
                className="hi0-outboard-group__dot"
                style={{ backgroundColor: group.color }}
                aria-hidden="true"
              />
              <span>{group.label}</span>
              <span className="hi0-outboard-group__count">{group.items.length}</span>
            </div>

            <div className="hi0-outboard-grid">
              {group.items.map((item) => {
                const rel = normalizeWorkspaceRel(item.path);
                const kind = deliverableBoardKind(item.name);
                const ext = extractFileExtension(item.name).replace(/^\./, '').toUpperCase();
                const displayTitle = item.title?.trim() || item.name;
                const ts =
                  sortMode === 'created'
                    ? item.createdAtMs || item.mtimeMs
                    : item.mtimeMs || item.createdAtMs || 0;
                const snippetKey = buildSnippetCacheKey(rel, item.mtimeMs);
                const snippet = snippets[snippetKey];
                const isCopied = copiedRel === rel;
                const badgeTone: 'info' | 'danger' | 'success' | 'neutral' =
                  kind === 'web'
                    ? 'info'
                    : ext === 'PDF'
                      ? 'danger'
                      : kind === 'data'
                        ? 'success'
                        : 'neutral';
                const pillText =
                  kind === 'web'
                    ? t('outputs.kind.webShort')
                    : kind === 'image'
                      ? ext || t('outputs.kind.imageShort')
                      : ext || t('outputs.kind.docShort');

                return (
                  <div
                    key={rel}
                    role="button"
                    tabIndex={0}
                    className="hi0-outboard-card"
                    title={`${displayTitle} (${item.name})`}
                    onClick={() => onOpenOutput(item, orderedFlat)}
                    onKeyDown={(ev) => {
                      if (ev.target !== ev.currentTarget) return;
                      if (ev.key === 'Enter' || ev.key === ' ') {
                        ev.preventDefault();
                        onOpenOutput(item, orderedFlat);
                      }
                    }}
                  >
                    {/* Hover Micro-Actions */}
                    <div
                      className="hi0-outboard-card__actions"
                      data-copied={isCopied}
                      onClick={(ev) => ev.stopPropagation()}
                    >
                      <Tooltip content={isCopied ? t('outputs.copiedPath') : t('outputs.copyPath')}>
                        <button
                          type="button"
                          className="hi0-outboard-act-btn"
                          data-copied={isCopied}
                          aria-label={t('outputs.copyPath')}
                          onClick={() => handleCopyPath(rel)}
                        >
                          {isCopied ? (
                            <Check size={12.5} aria-hidden="true" />
                          ) : (
                            <Copy size={12.5} aria-hidden="true" />
                          )}
                        </button>
                      </Tooltip>
                      {onOpenHostFileManager ? (
                        <Tooltip content={hostOsLabels.reveal}>
                          <button
                            type="button"
                            className="hi0-outboard-act-btn"
                            aria-label={hostOsLabels.reveal}
                            onClick={() => void openInFinder(rel)}
                          >
                            <FolderOpen size={12.5} aria-hidden="true" />
                          </button>
                        </Tooltip>
                      ) : null}
                      {onRemoveOutput ? (
                        <Tooltip content={t('outputs.remove')}>
                          <button
                            type="button"
                            className="hi0-outboard-act-btn"
                            aria-label={t('outputs.remove')}
                            onClick={() => onRemoveOutput(item)}
                          >
                            <X size={12.5} aria-hidden="true" />
                          </button>
                        </Tooltip>
                      ) : null}
                    </div>

                    {/* Visual Stage */}
                    {kind === 'image' ? (
                      <div className="hi0-outboard-stage hi0-outboard-stage--image">
                        <img
                          src={buildOutputThumbUrl(item.previewPath || item.path, item.mtimeMs, 520)}
                          alt={displayTitle}
                          className="hi0-outboard-img"
                          loading="lazy"
                          decoding="async"
                          draggable={false}
                        />
                      </div>
                    ) : kind === 'web' ? (
                      <div className="hi0-outboard-stage">
                        <div className="hi0-outboard-web">
                          <div className="hi0-outboard-web__bar" aria-hidden="true">
                            <span className="hi0-outboard-web__dot" />
                            <span className="hi0-outboard-web__dot" />
                            <span className="hi0-outboard-web__dot" />
                          </div>
                          <div className="hi0-outboard-web__body">
                            <Globe size={22} strokeWidth={1.6} aria-hidden="true" />
                            <span className="hi0-outboard-web__hint">{item.name}</span>
                          </div>
                        </div>
                        <Badge size="sm" tone={badgeTone} className="hi0-outboard-type-pill">
                          {pillText}
                        </Badge>
                      </div>
                    ) : (
                      <div className="hi0-outboard-stage">
                        <div className="hi0-outboard-paper">
                          {snippet ? (
                            snippet
                              .split(/\r?\n/)
                              .map((l) => l.trim())
                              .filter(Boolean)
                              .slice(0, 5)
                              .map((line, i) => (
                                <span
                                  key={i}
                                  className={`hi0-outboard-paper__line ${
                                    kind === 'data' ? 'hi0-outboard-paper__line--mono' : ''
                                  }`}
                                >
                                  {line}
                                </span>
                              ))
                          ) : (
                            <div className="hi0-outboard-paper__placeholder">
                              {kind === 'data' ? (
                                <FileSpreadsheet size={22} strokeWidth={1.5} aria-hidden="true" />
                              ) : kind === 'doc' ? (
                                <FileText size={22} strokeWidth={1.5} aria-hidden="true" />
                              ) : (
                                <File size={22} strokeWidth={1.5} aria-hidden="true" />
                              )}
                            </div>
                          )}
                        </div>
                        <Badge size="sm" tone={badgeTone} className="hi0-outboard-type-pill">
                          {pillText}
                        </Badge>
                      </div>
                    )}

                    {/* Human-Readable Title + Owner / Time Footer */}
                    <div className="hi0-outboard-body">
                      <div className="hi0-outboard-title">{displayTitle}</div>
                      <div className="hi0-outboard-meta">
                        <span className="hi0-outboard-owner">
                          {item.ownerColor ? (
                            <span
                              className="hi0-outboard-group__dot"
                              style={{ backgroundColor: item.ownerColor }}
                              aria-hidden="true"
                            />
                          ) : null}
                          <span>{item.ownerDisplayName || item.name}</span>
                        </span>
                        <span className="hi0-outboard-time">
                          {formatCompactTime(ts, locale)}
                        </span>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}
