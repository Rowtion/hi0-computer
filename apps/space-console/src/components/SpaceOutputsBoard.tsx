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
  SlidersHorizontal,
  X,
} from 'lucide-react';
import type { LiveWorkspaceOutput } from '../types/activity';
import { openInFinder } from '../chat/space-types';
import { useI18n, type MessageKey } from '../i18n';
import { detectClientHostOs } from '../lib/host-platform';
import { appendViewerTokenToUrl } from '../lib/hub-auth';
import {
  ACTIVITY_IMAGE_EXTS,
  extOfName,
  normalizeWorkspaceRel,
} from '../native-apps/activity-helpers';
import { classifyWorkspaceFile } from '../native-apps/file-types';
import { Badge, Button, Tooltip } from '../ui';
import './space-outputs-board.css';

export type OutputSortMode = 'created' | 'modified' | 'user' | 'type';

export interface SpaceOutputsBoardProps {
  outputs: readonly LiveWorkspaceOutput[];
  sortMode: OutputSortMode;
  emptyTitle: string;
  onOpenOutput: (item: LiveWorkspaceOutput, orderedSiblings: LiveWorkspaceOutput[]) => void;
  onRemoveOutput?: (item: LiveWorkspaceOutput) => void;
  onOpenHostFileManager?: () => void;
}

type DeliverableKind = 'studio' | 'web' | 'image' | 'doc' | 'data' | 'other';

interface BoardGroup {
  id: string;
  label: string;
  color: string;
  items: LiveWorkspaceOutput[];
}

const SNIPPET_CACHE = new Map<string, string>();

function isStudioDeliverable(item: Pick<LiveWorkspaceOutput, 'kind' | 'path' | 'name'>): boolean {
  return (
    item.kind === 'studio' ||
    item.path.includes('__studio__/') ||
    item.name.endsWith('.studio')
  );
}

function classifyDeliverableItem(item: LiveWorkspaceOutput): DeliverableKind {
  if (isStudioDeliverable(item)) return 'studio';
  return classifyDeliverableKind(item.name);
}

function classifyDeliverableKind(name: string): DeliverableKind {
  const ext = extOfName(name);
  if (ext === '.html' || ext === '.htm') return 'web';
  if (ACTIVITY_IMAGE_EXTS.has(ext)) return 'image';
  if (ext === '.csv' || ext === '.tsv' || ext === '.xlsx' || ext === '.parquet') return 'data';
  if (
    ext === '.pdf' ||
    ext === '.md' ||
    ext === '.markdown' ||
    ext === '.txt' ||
    ext === '.docx' ||
    classifyWorkspaceFile(name).kind === 'editor'
  ) {
    return 'doc';
  }
  return 'other';
}

function deliverableKindMeta(
  kind: DeliverableKind,
  t: (key: MessageKey) => string,
): { label: string; color: string; order: number } {
  switch (kind) {
    case 'studio':
      return { label: t('outputs.kind.studio'), color: '#1868c4', order: -1 };
    case 'web':
      return { label: t('outputs.kind.web'), color: '#1868c4', order: 0 };
    case 'image':
      return { label: t('outputs.kind.image'), color: '#d97706', order: 1 };
    case 'doc':
      return { label: t('outputs.kind.doc'), color: '#6e56cf', order: 2 };
    case 'data':
      return { label: t('outputs.kind.data'), color: '#218358', order: 3 };
    default:
      return { label: t('outputs.kind.other'), color: '#6b7280', order: 4 };
  }
}

function buildThumbUrlForRel(rawPath: string, mtimeMs?: number): string {
  const rel = normalizeWorkspaceRel(rawPath);
  const ext = extOfName(rel);
  const qs = mtimeMs ? `&t=${Math.round(mtimeMs)}` : '';
  if (ext === '.svg') {
    return appendViewerTokenToUrl(`/api/space/file?path=${encodeURIComponent(rel)}${qs}`);
  }
  return appendViewerTokenToUrl(`/api/space/thumb?path=${encodeURIComponent(rel)}&w=520${qs}`);
}

function buildThumbUrl(item: LiveWorkspaceOutput): string {
  return buildThumbUrlForRel(item.previewPath || item.path, item.mtimeMs);
}

function toDisplayPath(rawPath: string): string {
  const clean = normalizeWorkspaceRel(rawPath);
  if (clean.startsWith('host/') || clean.startsWith('projects/')) {
    return `/${clean}`;
  }
  return `/workspace/${clean}`;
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

function timeBucket(
  ms: number,
  todayStart: number,
  yesterdayStart: number,
  t: (key: MessageKey) => string,
): { id: string; label: string; color: string; order: number } {
  if (ms >= todayStart) {
    return { id: 'today', label: t('outputs.time.today'), color: '#1868c4', order: 0 };
  }
  if (ms >= yesterdayStart) {
    return { id: 'yesterday', label: t('outputs.time.yesterday'), color: '#d97706', order: 1 };
  }
  return { id: 'earlier', label: t('outputs.time.earlier'), color: '#6b7280', order: 2 };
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

  // Group and order deliverables strictly by the active sort dimension
  const { groups, orderedFlat } = useMemo(() => {
    const list = outputs.filter((o) => !o.isDirectory);
    if (list.length === 0) return { groups: [] as BoardGroup[], orderedFlat: [] as LiveWorkspaceOutput[] };

    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const yesterdayStart = todayStart - 86_400_000;

    if (sortMode === 'created' || sortMode === 'modified') {
      const getTs = (o: LiveWorkspaceOutput) =>
        sortMode === 'created' ? o.createdAtMs || o.mtimeMs || 0 : o.mtimeMs || o.createdAtMs || 0;
      const sorted = list.slice().sort((a, b) => getTs(b) - getTs(a));
      const map = new Map<string, { order: number; group: BoardGroup }>();
      for (const item of sorted) {
        const b = timeBucket(getTs(item), todayStart, yesterdayStart, t);
        let entry = map.get(b.id);
        if (!entry) {
          entry = { order: b.order, group: { id: b.id, label: b.label, color: b.color, items: [] } };
          map.set(b.id, entry);
        }
        entry.group.items.push(item);
      }
      const gs = Array.from(map.values())
        .sort((a, b) => a.order - b.order)
        .map((x) => x.group);
      return { groups: gs, orderedFlat: gs.flatMap((g) => g.items) };
    }

    if (sortMode === 'user') {
      const sorted = list
        .slice()
        .sort((a, b) => (b.mtimeMs || b.createdAtMs || 0) - (a.mtimeMs || a.createdAtMs || 0));
      const map = new Map<string, BoardGroup>();
      for (const item of sorted) {
        const uid = item.ownerUserId || item.ownerDisplayName || '__unknown__';
        const label = item.ownerDisplayName || t('outputs.ownerFallback');
        const color = item.ownerColor || '#1868c4';
        let g = map.get(uid);
        if (!g) {
          g = { id: uid, label, color, items: [] };
          map.set(uid, g);
        }
        g.items.push(item);
      }
      const gs = Array.from(map.values());
      return { groups: gs, orderedFlat: gs.flatMap((g) => g.items) };
    }

    // sortMode === 'type'
    const sorted = list
      .slice()
      .sort((a, b) => (b.createdAtMs || b.mtimeMs || 0) - (a.createdAtMs || a.mtimeMs || 0));
    const map = new Map<DeliverableKind, { order: number; group: BoardGroup }>();
    for (const item of sorted) {
      const kind = classifyDeliverableItem(item);
      const meta = deliverableKindMeta(kind, t);
      let entry = map.get(kind);
      if (!entry) {
        entry = {
          order: meta.order,
          group: { id: kind, label: meta.label, color: meta.color, items: [] },
        };
        map.set(kind, entry);
      }
      entry.group.items.push(item);
    }
    const gs = Array.from(map.values())
      .sort((a, b) => a.order - b.order)
      .map((x) => x.group);
    return { groups: gs, orderedFlat: gs.flatMap((g) => g.items) };
  }, [outputs, sortMode, t, locale]);

  // Lazily load concise text previews for doc/data deliverables
  useEffect(() => {
    let cancelled = false;
    const targets = orderedFlat
      .filter((item) => {
        const kind = classifyDeliverableItem(item);
        if (kind === 'studio') return false;
        const ext = extOfName(item.name);
        const isBinaryOffice =
          ext === '.pdf' ||
          ext === '.docx' ||
          ext === '.doc' ||
          ext === '.pptx' ||
          ext === '.ppt' ||
          ext === '.odt' ||
          ext === '.xlsx' ||
          ext === '.xls' ||
          ext === '.ods';
        return !isBinaryOffice && (kind === 'doc' || kind === 'data');
      })
      .slice(0, 24);

    const immediate: Record<string, string> = {};
    const toFetch: LiveWorkspaceOutput[] = [];
    for (const item of targets) {
      const rel = normalizeWorkspaceRel(item.path);
      const cached = SNIPPET_CACHE.get(rel);
      if (cached !== undefined) {
        immediate[rel] = cached;
      } else {
        toFetch.push(item);
      }
    }
    if (Object.keys(immediate).length > 0) {
      setSnippets((prev) => ({ ...prev, ...immediate }));
    }
    if (toFetch.length === 0) return;

    let idx = 0;
    const worker = async () => {
      while (!cancelled && idx < toFetch.length) {
        const cur = toFetch[idx++];
        const rel = normalizeWorkspaceRel(cur.path);
        try {
          const res = await fetch(`/api/space/text?path=${encodeURIComponent(rel)}`);
          if (!res.ok || cancelled) continue;
          const body = (await res.json().catch(() => null)) as { ok?: boolean; content?: string } | null;
          const text = body?.ok && typeof body.content === 'string' ? body.content.slice(0, 360) : '';
          SNIPPET_CACHE.set(rel, text);
          if (!cancelled && text) {
            setSnippets((prev) => ({ ...prev, [rel]: text }));
          }
        } catch {
          // Non-fatal
        }
      }
    };
    const workers = Array.from({ length: Math.min(4, toFetch.length) }, () => worker());
    void Promise.all(workers);
    return () => {
      cancelled = true;
    };
  }, [orderedFlat]);

  const handleCopyPath = (rel: string) => {
    void navigator.clipboard?.writeText(toDisplayPath(rel)).then(() => {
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
                const kind = classifyDeliverableItem(item);
                const isStudio = kind === 'studio';
                const actionableRel = isStudio
                  ? item.revealPath
                    ? normalizeWorkspaceRel(item.revealPath)
                    : ''
                  : rel;
                const ext = isStudio ? '' : extOfName(item.name).replace(/^\./, '').toUpperCase();
                const displayTitle = item.title?.trim() || item.name;
                const ts =
                  sortMode === 'created'
                    ? item.createdAtMs || item.mtimeMs
                    : item.mtimeMs || item.createdAtMs || 0;
                const snippet = snippets[rel];
                const isCopied = Boolean(actionableRel && copiedRel === actionableRel);
                const badgeTone: 'info' | 'danger' | 'success' | 'neutral' =
                  kind === 'studio' || kind === 'web'
                    ? 'info'
                    : ext === 'PDF'
                      ? 'danger'
                      : kind === 'data'
                        ? 'success'
                        : 'neutral';
                const pillText =
                  kind === 'studio'
                    ? t('outputs.kind.studioShort')
                    : kind === 'web'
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
                    title={isStudio ? displayTitle : `${displayTitle} (${item.name})`}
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
                      {actionableRel ? (
                        <Tooltip content={isCopied ? t('outputs.copiedPath') : t('outputs.copyPath')}>
                          <button
                            type="button"
                            className="hi0-outboard-act-btn"
                            data-copied={isCopied}
                            aria-label={t('outputs.copyPath')}
                            onClick={() => handleCopyPath(actionableRel)}
                          >
                            {isCopied ? (
                              <Check size={12.5} aria-hidden="true" />
                            ) : (
                              <Copy size={12.5} aria-hidden="true" />
                            )}
                          </button>
                        </Tooltip>
                      ) : null}
                      {onOpenHostFileManager && actionableRel ? (
                        <Tooltip content={hostOsLabels.reveal}>
                          <button
                            type="button"
                            className="hi0-outboard-act-btn"
                            aria-label={hostOsLabels.reveal}
                            onClick={() => void openInFinder(actionableRel)}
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
                    {kind === 'studio' ? (
                      item.previewPath ? (
                        <div className="hi0-outboard-stage hi0-outboard-stage--image">
                          <img
                            src={buildThumbUrl(item)}
                            alt={displayTitle}
                            className="hi0-outboard-img"
                            loading="lazy"
                            decoding="async"
                            draggable={false}
                          />
                          <Badge size="sm" tone={badgeTone} className="hi0-outboard-type-pill">
                            {pillText}
                          </Badge>
                        </div>
                      ) : (
                        <div className="hi0-outboard-stage">
                          <div className="hi0-outboard-web">
                            <div className="hi0-outboard-web__bar" aria-hidden="true">
                              <span className="hi0-outboard-web__dot" />
                              <span className="hi0-outboard-web__dot" />
                              <span className="hi0-outboard-web__dot" />
                            </div>
                            <div className="hi0-outboard-web__body">
                              <SlidersHorizontal size={22} strokeWidth={1.6} aria-hidden="true" />
                              <span className="hi0-outboard-web__hint">
                                {item.subtitle ||
                                  (item.studio?.port
                                    ? `:${item.studio.port}`
                                    : t('outputs.kind.studioShort'))}
                              </span>
                            </div>
                          </div>
                          <Badge size="sm" tone={badgeTone} className="hi0-outboard-type-pill">
                            {pillText}
                          </Badge>
                        </div>
                      )
                    ) : kind === 'image' ? (
                      <div className="hi0-outboard-stage hi0-outboard-stage--image">
                        <img
                          src={buildThumbUrl(item)}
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
                          <span>
                            {item.ownerDisplayName ||
                              (isStudio ? t('outputs.kind.studioShort') : item.name)}
                          </span>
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
