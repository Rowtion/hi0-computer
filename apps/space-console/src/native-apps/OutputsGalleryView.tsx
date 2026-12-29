import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  Check,
  CheckSquare,
  Download,
  FolderOutput,
  FolderPlus,
  Layers,
  Pin,
  Plus,
  RotateCcw,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { OutputFileIcon } from '../components/OutputFileIcon';
import { OutputThumbnail } from '../components/OutputThumbnail';
import type { QuickLookOriginRect } from '../components/SpaceQuickLookOverlay';
import {
  buildAuthenticatedArtifactThumbUrl,
  useArtifactsList,
  type ArtifactSummaryItem,
} from '../artifacts/artifacts-list-store';
import { useI18n } from '../i18n';
import { extractFileExtension } from '../lib/file-types';
import {
  buildOutputDownloadUrl,
  buildOutputThumbUrl,
  DEFAULT_OUTPUTS_GALLERY_FILTERS,
  extractOutputAgents,
  filterAndSortGalleryOutputs,
  hasActiveGalleryFilters,
  isImageOutputItem,
  normalizeWorkspaceRel,
  type OutputCategoryFilter,
  type OutputGallerySort,
  type OutputsGalleryFilterState,
  type OutputTimeRange,
} from '../lib/outputs-model';
import type { SpaceUploadProgress } from '../lib/space-upload';
import type { WorkspaceFsEntry } from '../lib/workspace-fs';
import type { LiveWorkspaceOutput } from '../types/activity';
import {
  Button,
  ChromeButton,
  Dialog,
  DialogContent,
  EmptyState,
  Input,
  SegmentedControl,
  Select,
  Tabs,
  ToggleButton,
  useLiveAnnouncer,
} from '../ui';
import { formatByteSize, formatFullTimestamp } from './activity-helpers';
import { WorkspaceFilesView } from './WorkspaceFilesView';
import {
  classifyBulkRemovalSelection,
  executeBulkOutputsRemoval,
  resolveBulkRemoveDialogCopy,
  restoreArchivedOutputsArtifacts,
} from './outputs-gallery-actions';
import './outputs-gallery.css';

export type OutputsGalleryMode = 'deliverables' | 'workspace';

export interface OutputsGalleryViewProps {
  outputs: readonly LiveWorkspaceOutput[];
  searchFocusSignal?: number;
  defaultFilters?: Partial<OutputsGalleryFilterState>;
  defaultSelectionMode?: boolean;
  defaultMode?: OutputsGalleryMode;
  defaultWorkspaceDir?: string;
  initialWorkspaceEntries?: readonly WorkspaceFsEntry[];
  defaultArchivedUndoIds?: readonly string[];
  onOpenOutput: (
    path: string,
    siblings?: LiveWorkspaceOutput[],
    originRect?: QuickLookOriginRect | null,
  ) => void;
  onCreateSession?: () => void;
}

const CATEGORY_ORDER: readonly OutputCategoryFilter[] = [
  'all',
  'web',
  'image',
  'doc',
  'data',
  'other',
];

function triggerBulkDownloads(items: readonly LiveWorkspaceOutput[]): void {
  if (typeof document === 'undefined') return;
  items.forEach((item, index) => {
    window.setTimeout(() => {
      const a = document.createElement('a');
      a.href = buildOutputDownloadUrl(item.path, item.mtimeMs);
      a.download = item.name;
      a.rel = 'noopener';
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    }, index * 120);
  });
}

export function OutputsGalleryView({
  outputs,
  searchFocusSignal = 0,
  defaultFilters,
  defaultSelectionMode = false,
  defaultMode = 'deliverables',
  defaultWorkspaceDir = '',
  initialWorkspaceEntries,
  defaultArchivedUndoIds,
  onOpenOutput,
  onCreateSession,
}: OutputsGalleryViewProps) {
  const { t, tp } = useI18n();
  const { announce } = useLiveAnnouncer();
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const workspaceSearchInputRef = useRef<HTMLInputElement | null>(null);

  const [mode, setMode] = useState<OutputsGalleryMode>(defaultMode);
  const [workspaceSearch, setWorkspaceSearch] = useState('');
  const [newFolderSignal, setNewFolderSignal] = useState(0);
  const [uploadSignal, setUploadSignal] = useState(0);
  const [uploadProgress, setUploadProgress] = useState<SpaceUploadProgress | null>(null);

  const [filters, setFilters] = useState<OutputsGalleryFilterState>(() => ({
    ...DEFAULT_OUTPUTS_GALLERY_FILTERS,
    ...defaultFilters,
  }));
  const [selectionMode, setSelectionMode] = useState(defaultSelectionMode);
  const [selectedRels, setSelectedRels] = useState<string[]>([]);
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
  const [bulkDeletingMode, setBulkDeletingMode] = useState<'gallery' | 'disk' | null>(null);
  const [bulkDeleteError, setBulkDeleteError] = useState<string | null>(null);
  const [lastArchivedArtifactIds, setLastArchivedArtifactIds] = useState<string[]>(() =>
    defaultArchivedUndoIds ? [...defaultArchivedUndoIds] : [],
  );
  const [restoringArchived, setRestoringArchived] = useState(false);
  const [undoArchiveError, setUndoArchiveError] = useState<string | null>(null);

  useEffect(() => {
    if (!searchFocusSignal) return;
    window.requestAnimationFrame(() => {
      const target =
        mode === 'workspace' ? workspaceSearchInputRef.current : searchInputRef.current;
      target?.focus();
      target?.select();
    });
  }, [mode, searchFocusSignal]);

  const ownerFallback = t('outputs.ownerFallback');
  const artifacts = useArtifactsList();

  const artifactById = useMemo(() => {
    const map = new Map<string, ArtifactSummaryItem>();
    for (const art of artifacts) {
      if (!art.archived) map.set(art.id, art);
    }
    return map;
  }, [artifacts]);

  const unifiedOutputs = useMemo<readonly LiveWorkspaceOutput[]>(() => {
    const projectedArtifacts: LiveWorkspaceOutput[] = [];
    for (const art of artifactById.values()) {
      projectedArtifacts.push({
        path: `artifact:${art.id}`,
        name: `${art.title || art.id}.html`,
        title: art.title,
        area: 'out',
        size: 0,
        mtimeMs: art.updatedAt || art.createdAt,
        createdAtMs: art.createdAt || art.updatedAt,
        isDirectory: false,
        previewPath: buildAuthenticatedArtifactThumbUrl(art) ?? undefined,
        ownerDisplayName: ownerFallback,
      });
    }
    if (projectedArtifacts.length === 0) return outputs;
    return [...projectedArtifacts, ...outputs];
  }, [artifactById, outputs, ownerFallback]);

  const agentOptions = useMemo(
    () => extractOutputAgents(unifiedOutputs, ownerFallback),
    [unifiedOutputs, ownerFallback],
  );

  // Reset agent filter if the selected agent no longer has any items
  useEffect(() => {
    if (
      filters.agentId !== null &&
      agentOptions.length > 0 &&
      !agentOptions.some((a) => a.id === filters.agentId)
    ) {
      setFilters((prev) => ({ ...prev, agentId: null }));
    }
  }, [agentOptions, filters.agentId]);

  const { items, categoryCounts, totalNonDir } = useMemo(
    () => filterAndSortGalleryOutputs(unifiedOutputs, filters),
    [unifiedOutputs, filters],
  );

  const validRelSet = useMemo(() => {
    const s = new Set<string>();
    for (const o of unifiedOutputs) {
      if (!o.isDirectory) s.add(normalizeWorkspaceRel(o.path));
    }
    return s;
  }, [unifiedOutputs]);

  const activeSelectedRels = useMemo(
    () => selectedRels.filter((rel) => validRelSet.has(rel)),
    [selectedRels, validRelSet],
  );

  const selectedRelSet = useMemo(() => new Set(activeSelectedRels), [activeSelectedRels]);

  const selectedItems = useMemo(
    () =>
      unifiedOutputs.filter(
        (o) => !o.isDirectory && selectedRelSet.has(normalizeWorkspaceRel(o.path)),
      ),
    [unifiedOutputs, selectedRelSet],
  );

  const selectionSummary = useMemo(
    () => classifyBulkRemovalSelection(activeSelectedRels),
    [activeSelectedRels],
  );

  const bulkRemoveDialogCopy = useMemo(
    () => resolveBulkRemoveDialogCopy(selectionSummary, t, tp),
    [selectionSummary, t, tp],
  );

  const filtersActive = hasActiveGalleryFilters(filters);
  const isEmptyFilter = totalNonDir > 0 && items.length === 0;

  const prevSelectionRef = useRef<{ selectionMode: boolean; count: number }>({
    selectionMode,
    count: activeSelectedRels.length,
  });
  const prevEmptyFilterRef = useRef(isEmptyFilter);

  useEffect(() => {
    const prev = prevSelectionRef.current;
    const nextCount = activeSelectedRels.length;
    if (
      selectionMode &&
      (nextCount !== prev.count || (!prev.selectionMode && nextCount > 0))
    ) {
      announce(tp('outputs.gallery.selectedCount', nextCount), {
        politeness: 'polite',
        dedupeKey: 'outputs-gallery:selection',
      });
    }
    prevSelectionRef.current = { selectionMode, count: nextCount };
  }, [activeSelectedRels.length, announce, selectionMode, tp]);

  useEffect(() => {
    if (isEmptyFilter && !prevEmptyFilterRef.current) {
      announce(t('outputs.gallery.noFilterMatch'), {
        politeness: 'polite',
        dedupeKey: 'outputs-gallery:empty-filter',
      });
    }
    prevEmptyFilterRef.current = isEmptyFilter;
  }, [announce, isEmptyFilter, t]);

  const categoryLabel = (cat: OutputCategoryFilter): string => {
    switch (cat) {
      case 'all':
        return t('outputs.gallery.allCategories');
      case 'web':
        return t('outputs.kind.web');
      case 'image':
        return t('outputs.kind.image');
      case 'doc':
        return t('outputs.kind.doc');
      case 'data':
        return t('outputs.kind.data');
      default:
        return t('outputs.kind.other');
    }
  };

  const resetAllFilters = () => {
    setFilters((prev) => ({
      ...DEFAULT_OUTPUTS_GALLERY_FILTERS,
      sort: prev.sort,
    }));
  };

  const toggleSelectRel = (rel: string) => {
    setSelectedRels((prev) =>
      prev.includes(rel) ? prev.filter((r) => r !== rel) : [...prev, rel],
    );
  };

  const executeBulkRemoval = async (mode: 'gallery' | 'disk') => {
    if (activeSelectedRels.length === 0) return;
    setBulkDeletingMode(mode);
    setBulkDeleteError(null);

    const { succeeded, archivedArtifactIds, deletedArtifactIds, firstError } =
      await executeBulkOutputsRemoval({
        rels: activeSelectedRels,
        mode,
        fallbackError: t('quickLook.deleteFailed'),
      });

    setBulkDeletingMode(null);
    if (succeeded.size > 0) {
      setSelectedRels((prev) => prev.filter((r) => !succeeded.has(r)));
    }
    if (archivedArtifactIds.length > 0) {
      setLastArchivedArtifactIds(archivedArtifactIds);
      setUndoArchiveError(null);
      announce(tp('outputs.gallery.archivedUndoBanner', archivedArtifactIds.length), {
        politeness: 'polite',
        dedupeKey: 'outputs-gallery:archived',
      });
    }
    if (deletedArtifactIds.length > 0) {
      const deletedSet = new Set(deletedArtifactIds);
      setLastArchivedArtifactIds((prev) => prev.filter((id) => !deletedSet.has(id)));
    }
    if (firstError) {
      setBulkDeleteError(firstError);
    } else {
      setBulkDeleteOpen(false);
    }
  };

  const handleUndoArchive = async () => {
    if (lastArchivedArtifactIds.length === 0 || restoringArchived) return;
    setRestoringArchived(true);
    setUndoArchiveError(null);
    const { restoredIds, failedIds, firstError } = await restoreArchivedOutputsArtifacts({
      artifactIds: lastArchivedArtifactIds,
      fallbackError: t('outputs.gallery.undoArchiveFailed'),
    });
    setRestoringArchived(false);
    setLastArchivedArtifactIds(failedIds);
    if (restoredIds.length > 0) {
      announce(tp('outputs.gallery.undoArchiveRestored', restoredIds.length), {
        politeness: 'polite',
        dedupeKey: 'outputs-gallery:restored',
      });
    }
    if (firstError) {
      setUndoArchiveError(firstError);
    }
  };

  return (
    <Tabs.Root
      value={filters.category}
      onValueChange={(next) =>
        setFilters((prev) => ({ ...prev, category: next as OutputCategoryFilter }))
      }
      className="hi0-og-shell"
      data-view-mode={mode}
      data-selection-mode={mode === 'deliverables' && selectionMode ? 'true' : 'false'}
    >
      <div className="hi0-og-controls">
        <div className="hi0-og-controls__row">
          <div className="hi0-og-mode-group">
            <SegmentedControl
              className="hi0-og-mode-switch"
              label={t('outputs.mode.label')}
              value={mode}
              onValueChange={(next) => setMode(next as OutputsGalleryMode)}
              options={[
                { value: 'deliverables', label: t('outputs.mode.deliverables') },
                { value: 'workspace', label: t('outputs.mode.workspaceFiles') },
              ]}
            />

            {mode === 'deliverables' ? (
              <Tabs.List className="hi0-og-categories" aria-label={t('apps.files')}>
                {CATEGORY_ORDER.map((cat) => {
                  const count = categoryCounts[cat];
                  const active = filters.category === cat;
                  if (cat !== 'all' && count === 0 && !active) return null;
                  return (
                    <Tabs.Trigger
                      key={cat}
                      value={cat}
                      className="hi0-og-cat-pill"
                      data-category={cat}
                      data-active={active ? 'true' : 'false'}
                    >
                      <span>{categoryLabel(cat)}</span>
                      <span className="hi0-og-cat-pill__count tabular-nums">{count}</span>
                    </Tabs.Trigger>
                  );
                })}
              </Tabs.List>
            ) : null}
          </div>

          {mode === 'workspace' ? (
            <div className="hi0-wf-toolbar-actions">
              <div className="hi0-wf-search-wrap">
                <Search size={13} className="hi0-wf-search-icon" aria-hidden="true" />
                <Input
                  ref={workspaceSearchInputRef}
                  type="search"
                  hideLabel
                  label={t('outputs.workspace.searchLabel')}
                  placeholder={t('outputs.workspace.searchPlaceholder')}
                  className="hi0-wf-search-input"
                  value={workspaceSearch}
                  onChange={(ev) => setWorkspaceSearch(ev.target.value)}
                />
              </div>
              <Button
                variant="secondary"
                size="sm"
                data-action="workspace-new-folder"
                onClick={() => setNewFolderSignal((n) => n + 1)}
              >
                <FolderPlus size={14} aria-hidden="true" />
                <span>{t('outputs.workspace.newFolder')}</span>
              </Button>
              <Button
                variant="primary"
                size="sm"
                data-action="workspace-upload-here"
                loading={Boolean(uploadProgress)}
                onClick={() => setUploadSignal((n) => n + 1)}
              >
                <Upload size={14} aria-hidden="true" />
                <span>
                  {uploadProgress
                    ? t('outputs.workspace.uploading', {
                        completed: Math.min(uploadProgress.completed + 1, uploadProgress.total),
                        total: uploadProgress.total,
                      })
                    : t('outputs.workspace.uploadHere')}
                </span>
              </Button>
            </div>
          ) : (
            <div className="hi0-og-filters">
            <div className="hi0-og-search">
              <Search size={13} className="hi0-og-search__icon" aria-hidden="true" />
              <input
                ref={searchInputRef}
                type="search"
                className="hi0-og-search__input"
                value={filters.query}
                placeholder={t('outputs.search.placeholder')}
                aria-label={t('outputs.search.label')}
                onChange={(ev) => setFilters((prev) => ({ ...prev, query: ev.target.value }))}
              />
              {filters.query ? (
                <button
                  type="button"
                  className="hi0-og-search__clear hi0-icon-hit-24"
                  aria-label={t('desktop.launcher.clearSearchAria')}
                  onClick={() => setFilters((prev) => ({ ...prev, query: '' }))}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              ) : null}
            </div>

            <Select
              size="sm"
              hideLabel
              label={t('outputs.gallery.agentFilterAria')}
              className="hi0-og-select"
              data-filter="agent"
              value={filters.agentId ?? ''}
              options={[
                { value: '', label: t('outputs.gallery.allAgents') },
                ...agentOptions.map((agent) => ({
                  value: agent.id,
                  label: `${agent.label} (${agent.count})`,
                })),
              ]}
              onValueChange={(value) =>
                setFilters((prev) => ({
                  ...prev,
                  agentId: value ? value : null,
                }))
              }
            />

            <Select
              size="sm"
              hideLabel
              label={t('outputs.gallery.timeFilterAria')}
              className="hi0-og-select"
              data-filter="time"
              value={filters.timeRange}
              options={[
                { value: 'all', label: t('outputs.gallery.timeAll') },
                { value: 'today', label: t('outputs.time.today') },
                { value: 'yesterday', label: t('outputs.time.yesterday') },
                { value: 'earlier', label: t('outputs.time.earlier') },
              ]}
              onValueChange={(value) =>
                setFilters((prev) => ({
                  ...prev,
                  timeRange: value as OutputTimeRange,
                }))
              }
            />

            <Select
              size="sm"
              hideLabel
              label={t('outputs.gallery.sortAria')}
              className="hi0-og-select"
              data-filter="sort"
              value={filters.sort}
              options={[
                { value: 'modified_desc', label: t('outputs.gallery.sortModifiedDesc') },
                { value: 'modified_asc', label: t('outputs.gallery.sortModifiedAsc') },
                { value: 'created_desc', label: t('outputs.gallery.sortCreatedDesc') },
              ]}
              onValueChange={(value) =>
                setFilters((prev) => ({
                  ...prev,
                  sort: value as OutputGallerySort,
                }))
              }
            />

            {filtersActive ? (
              <button
                type="button"
                className="hi0-og-action-btn"
                data-action="reset-gallery-filters"
                onClick={resetAllFilters}
              >
                <RotateCcw size={12.5} aria-hidden="true" />
                <span>{t('outputs.gallery.resetFilters')}</span>
              </button>
            ) : null}

            <button
              type="button"
              className="hi0-og-action-btn"
              data-action="toggle-selection-mode"
              data-active={selectionMode ? 'true' : 'false'}
              aria-pressed={selectionMode}
              disabled={totalNonDir === 0}
              onClick={() => {
                setSelectionMode((prev) => {
                  if (prev) setSelectedRels([]);
                  return !prev;
                });
              }}
            >
              <CheckSquare size={13} aria-hidden="true" />
              <span>
                {selectionMode
                  ? t('outputs.gallery.doneSelecting')
                  : t('outputs.gallery.selectMode')}
              </span>
            </button>
          </div>
          )}
        </div>

        {mode === 'deliverables' && selectionMode ? (
          <div className="hi0-og-bulk-bar" role="region" aria-label={t('outputs.gallery.selectMode')}>
            <div className="hi0-og-bulk-bar__left">
              <span className="hi0-og-bulk-bar__count tabular-nums">
                {tp('outputs.gallery.selectedCount', activeSelectedRels.length)}
              </span>
              <button
                type="button"
                className="hi0-og-bulk-link"
                data-action="select-all-outputs"
                disabled={items.length === 0}
                onClick={() =>
                  setSelectedRels(items.map((item) => normalizeWorkspaceRel(item.path)))
                }
              >
                {t('outputs.gallery.selectAll')}
              </button>
              {activeSelectedRels.length > 0 ? (
                <button
                  type="button"
                  className="hi0-og-bulk-link"
                  data-action="clear-selection"
                  onClick={() => setSelectedRels([])}
                >
                  {t('outputs.gallery.clearSelection')}
                </button>
              ) : null}
            </div>

            <div className="hi0-og-bulk-bar__actions">
              <Button
                variant="secondary"
                size="sm"
                data-action="bulk-download"
                disabled={selectedItems.length === 0}
                onClick={() => triggerBulkDownloads(selectedItems)}
              >
                <Download size={13} aria-hidden="true" />
                <span>{t('outputs.gallery.bulkDownload')}</span>
              </Button>
              <Button
                variant="danger"
                size="sm"
                data-action="bulk-remove"
                disabled={selectedItems.length === 0}
                onClick={() => {
                  setBulkDeleteError(null);
                  setBulkDeleteOpen(true);
                }}
              >
                <Trash2 size={13} aria-hidden="true" />
                <span>{t('outputs.gallery.bulkRemove')}</span>
              </Button>
            </div>
          </div>
        ) : null}

        {lastArchivedArtifactIds.length > 0 ? (
          <div
            className="hi0-og-undo-banner"
            role="status"
            aria-live="polite"
            data-banner="archive-undo"
          >
            <div className="hi0-og-undo-banner__left">
              <Archive size={14} className="hi0-og-undo-banner__icon" aria-hidden="true" />
              <span className="hi0-og-undo-banner__text tabular-nums">
                {tp('outputs.gallery.archivedUndoBanner', lastArchivedArtifactIds.length)}
              </span>
              {undoArchiveError ? (
                <span className="hi0-og-undo-banner__error" role="alert">
                  {undoArchiveError}
                </span>
              ) : null}
            </div>
            <div className="hi0-og-undo-banner__actions">
              <ChromeButton
                className="hi0-og-undo-banner__btn"
                data-action="undo-archive-artifacts"
                disabled={restoringArchived}
                onClick={() => void handleUndoArchive()}
              >
                {restoringArchived
                  ? t('outputs.gallery.undoArchiveRestoring')
                  : t('outputs.gallery.undoArchive')}
              </ChromeButton>
              <ChromeButton
                className="hi0-og-undo-banner__dismiss hi0-icon-hit-24"
                data-action="dismiss-archive-undo"
                aria-label={t('outputs.gallery.dismissUndoAria')}
                disabled={restoringArchived}
                onClick={() => {
                  setLastArchivedArtifactIds([]);
                  setUndoArchiveError(null);
                }}
              >
                <X size={12} aria-hidden="true" />
              </ChromeButton>
            </div>
          </div>
        ) : null}
      </div>

      {mode === 'workspace' ? (
        <WorkspaceFilesView
          searchQuery={workspaceSearch}
          onSearchQueryChange={setWorkspaceSearch}
          searchFocusSignal={searchFocusSignal}
          initialDir={defaultWorkspaceDir}
          initialEntries={initialWorkspaceEntries}
          onOpenOutput={onOpenOutput}
          newFolderSignal={newFolderSignal}
          uploadSignal={uploadSignal}
          onUploadProgressChange={setUploadProgress}
        />
      ) : (
      <Tabs.Content value={filters.category} className="hi0-og-scroll">
        {totalNonDir === 0 ? (
          <div className="hi0-og-empty">
            <EmptyState
              icon={<FolderOutput size={24} strokeWidth={1.6} />}
              title={t('outputs.empty.declared')}
              description={t('outputs.empty.declaredHint')}
              action={
                onCreateSession ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    data-action="create-session-empty"
                    onClick={onCreateSession}
                  >
                    <Plus size={13} aria-hidden="true" />
                    <span>{t('activity.managed.newSession')}</span>
                  </Button>
                ) : undefined
              }
            />
          </div>
        ) : items.length === 0 ? (
          <div className="hi0-og-empty" data-empty-filter="true">
            <EmptyState
              icon={<Search size={22} strokeWidth={1.6} />}
              title={t('outputs.gallery.noFilterMatch')}
              description={t('outputs.gallery.noFilterMatchHint')}
              action={
                <Button
                  variant="secondary"
                  size="sm"
                  data-action="reset-gallery-filters-empty"
                  onClick={resetAllFilters}
                >
                  <RotateCcw size={13} aria-hidden="true" />
                  <span>{t('outputs.gallery.resetFilters')}</span>
                </Button>
              }
            />
          </div>
        ) : (
          <div className="hi0-og-grid" role="list">
            {items.map((item) => {
              const rel = normalizeWorkspaceRel(item.path);
              const isSelected = selectedRelSet.has(rel);
              const artId = rel.startsWith('artifact:') ? rel.slice('artifact:'.length).trim() : null;
              const artifactMeta = artId ? artifactById.get(artId) ?? null : null;
              const isImg = !artifactMeta && isImageOutputItem(item);
              const displayTitle = item.title?.trim() || item.name;
              const extBadge = artifactMeta
                ? `v${artifactMeta.latestVersion || 1}`
                : extractFileExtension(item.name).replace(/^\./, '').toUpperCase() || 'FILE';
              const agentLabel = item.ownerDisplayName?.trim() || ownerFallback;
              const ts = item.mtimeMs || item.createdAtMs || 0;

              const cardContent = (
                <>
                  <div className="hi0-og-card__preview">
                    {artifactMeta ? (
                      item.previewPath ? (
                        <OutputThumbnail
                          src={item.previewPath}
                          name={item.name}
                          alt={displayTitle}
                          iconSize={34}
                          fallbackIcon={<Layers size={32} strokeWidth={1.6} aria-hidden="true" />}
                          imgClassName="hi0-og-card__img"
                        />
                      ) : (
                        <div className="hi0-og-card__icon-stage">
                          <Layers size={32} strokeWidth={1.6} aria-hidden="true" />
                        </div>
                      )
                    ) : isImg ? (
                      <OutputThumbnail
                        src={buildOutputThumbUrl(item.previewPath || item.path, item.mtimeMs, 420)}
                        name={item.name}
                        alt={displayTitle}
                        iconSize={34}
                        imgClassName="hi0-og-card__img"
                      />
                    ) : (
                      <div className="hi0-og-card__icon-stage">
                        <OutputFileIcon name={item.name} isDirectory={false} size={34} />
                      </div>
                    )}
                    <span className="hi0-og-card__ext">
                      {artifactMeta?.pinned ? (
                        <Pin size={10} strokeWidth={2.2} style={{ marginRight: 3 }} aria-hidden="true" />
                      ) : null}
                      {extBadge}
                    </span>
                    {selectionMode ? (
                      <span
                        className="hi0-og-card__check"
                        data-checked={isSelected ? 'true' : 'false'}
                        aria-hidden="true"
                      >
                        {isSelected ? <Check size={12} strokeWidth={2.5} /> : null}
                      </span>
                    ) : null}
                  </div>

                  <div className="hi0-og-card__body">
                    <div className="hi0-og-card__title" title={displayTitle}>
                      {displayTitle}
                    </div>
                    <div className="hi0-og-card__meta">
                      <span className="hi0-og-card__agent">
                        <span
                          className="hi0-og-card__agent-dot"
                          style={{ backgroundColor: item.ownerColor || '#1868c4' }}
                          aria-hidden="true"
                        />
                        <span>{agentLabel}</span>
                      </span>
                      {item.size > 0 ? (
                        <span className="tabular-nums">{formatByteSize(item.size)}</span>
                      ) : null}
                      {ts > 0 ? (
                        <span className="tabular-nums">{formatFullTimestamp(ts)}</span>
                      ) : null}
                    </div>
                  </div>
                </>
              );

              return (
                <div key={item.path} role="listitem" className="hi0-og-card-item">
                  {selectionMode ? (
                    <ToggleButton
                      pressed={isSelected}
                      className="hi0-og-card"
                      data-output-path={rel}
                      data-selected={isSelected ? 'true' : undefined}
                      onClick={() => toggleSelectRel(rel)}
                    >
                      {cardContent}
                    </ToggleButton>
                  ) : (
                    <button
                      type="button"
                      className="hi0-og-card"
                      data-output-path={rel}
                      data-selected={isSelected ? 'true' : undefined}
                      onClick={(ev) => {
                        const rect = ev.currentTarget.getBoundingClientRect();
                        onOpenOutput(item.path, items, {
                          left: rect.left,
                          top: rect.top,
                          width: rect.width,
                          height: rect.height,
                        });
                      }}
                    >
                      {cardContent}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </Tabs.Content>
      )}

      <Dialog
        open={bulkDeleteOpen}
        onOpenChange={(nextOpen) => {
          if (!bulkDeletingMode) {
            setBulkDeleteOpen(nextOpen);
            if (!nextOpen) setBulkDeleteError(null);
          }
        }}
      >
        <DialogContent
          title={t('outputs.gallery.bulkRemoveTitle')}
          description={bulkRemoveDialogCopy.description}
          closeLabel={t('common.cancel')}
        >
          {bulkDeleteError ? (
            <p className="hi0-og-delete-error" role="alert">
              {bulkDeleteError}
            </p>
          ) : null}
          <div className="hi0-og-delete-actions">
            <Button
              variant="ghost"
              size="sm"
              disabled={Boolean(bulkDeletingMode)}
              onClick={() => {
                setBulkDeleteOpen(false);
                setBulkDeleteError(null);
              }}
            >
              {t('common.cancel')}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              data-action="bulk-confirm-remove-gallery"
              disabled={Boolean(bulkDeletingMode)}
              onClick={() => void executeBulkRemoval('gallery')}
            >
              {t('quickLook.removeFromGallery')}
            </Button>
            <Button
              variant="danger"
              size="sm"
              data-action="bulk-confirm-delete-disk"
              disabled={Boolean(bulkDeletingMode)}
              onClick={() => void executeBulkRemoval('disk')}
            >
              {bulkRemoveDialogCopy.dangerLabel}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </Tabs.Root>
  );
}
