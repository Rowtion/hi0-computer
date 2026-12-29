import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  ArchiveRestore,
  Check,
  Copy,
  FolderInput,
  Globe,
  Layers,
  LayoutGrid,
  List,
  MoreHorizontal,
  Pencil,
  Plus,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { OverlayDragStrip } from '../components/OverlayDragStrip';
import { useI18n, useI18nNamespace } from '../i18n';
import { copyTextToClipboard } from '../lib/clipboard';
import { ESCAPE_LAYER_PRIORITY, useEscapeLayer } from '../lib/escape-stack';
import { Button, ChromeButton, DropdownMenu, Input, useLiveAnnouncer } from '../ui';
import {
  deleteArtifactById,
  duplicateArtifactById,
  patchArtifactMeta,
} from './artifact-api';
import { ArtifactDeleteConfirmDialog } from './ArtifactDeleteConfirmDialog';
import { ArtifactMoveFolderDialog } from './ArtifactMoveFolderDialog';
import {
  buildAuthenticatedArtifactThumbUrl,
  notifyArtifactsChanged,
  patchArtifactMetaLocally,
  removeArtifactLocally,
  upsertArtifactLocally,
  useArchivedArtifactsList,
  type ArtifactSummaryItem,
} from './artifacts-list-store';
import './artifacts-library-window.css';

export interface ArtifactsLibraryWindowProps {
  open: boolean;
  artifacts: readonly ArtifactSummaryItem[];
  onClose: () => void;
  onOpenArtifact: (artifact: ArtifactSummaryItem) => void;
  onCreateNew?: () => void;
}

type LibraryTab = 'all' | 'recent' | 'shared' | 'archived';
type LibraryView = 'grid' | 'list';
const FOLDER_ALL = '__all__';
const FOLDER_UNCATEGORIZED = '__uncategorized__';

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

function getArtifactPublicUrl(item: ArtifactSummaryItem): string | null {
  return item.publicShare?.url ?? item.publicUrl ?? null;
}

function isArtifactShared(item: ArtifactSummaryItem): boolean {
  return Boolean(item.publicShare?.url || item.publicShared || item.publicUrl || item.lanShared);
}

/**
 * Frameless Material Design 3 + Cloud × Abyss Matte OS Artifacts Library.
 * - Shares unified matte OS surface (`--hi0-os-surface-bg` + `0.5px` top rim light, `glassBlur: 0px`).
 * - Editorial header (`您的作品库`), pill search (`🔍 搜索 ⌘F`), minimal underline tabs (`全部`/`最近`/`已分享`/`已归档`),
 *   horizontal folder filter pills, grid/list toggle, and `+ 新建`.
 * - Frameless 3-column 16:10 gallery with overflow card menus, inline title renaming, folder assignment,
 *   and delete confirmation dialogs.
 */
export const ArtifactsLibraryWindow = memo(function ArtifactsLibraryWindow({
  open,
  artifacts,
  onClose,
  onOpenArtifact,
  onCreateNew,
}: ArtifactsLibraryWindowProps) {
  const { t, locale } = useI18n();
  useI18nNamespace('artifacts');
  const { announce } = useLiveAnnouncer();
  const [tab, setTab] = useState<LibraryTab>('all');
  const [view, setView] = useState<LibraryView>('grid');
  const [query, setQuery] = useState('');
  const [selectedFolder, setSelectedFolder] = useState<string>(FOLDER_ALL);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [folderDialogArtifact, setFolderDialogArtifact] = useState<ArtifactSummaryItem | null>(null);
  const [savingFolder, setSavingFolder] = useState(false);
  const [deleteDialogArtifact, setDeleteDialogArtifact] = useState<ArtifactSummaryItem | null>(null);
  const [deleting, setDeleting] = useState(false);
  const searchWrapRef = useRef<HTMLDivElement | null>(null);
  const renameWrapRef = useRef<HTMLDivElement | null>(null);
  const pendingRenameFocusRef = useRef(false);
  const renameCommittedOrCancelledRef = useRef(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  const { artifacts: archivedArtifacts, loading: archivedLoading } = useArchivedArtifactsList(
    open && tab === 'archived',
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const handleCopyPublicLink = useCallback(
    async (id: string, url: string) => {
      const ok = await copyTextToClipboard(url);
      if (!ok || !mountedRef.current) return;
      setCopiedId(id);
      announce(t('artifactsLibrary.copied' as never), { politeness: 'polite' });
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        if (mountedRef.current) {
          setCopiedId((cur) => (cur === id ? null : cur));
        }
      }, 1500);
    },
    [announce, t],
  );

  useEscapeLayer(open, ESCAPE_LAYER_PRIORITY.LAUNCHER, () => {
    onClose();
    return true;
  });

  useEscapeLayer(open && openMenuId !== null, ESCAPE_LAYER_PRIORITY.LAUNCHER + 10, () => {
    setOpenMenuId(null);
    return true;
  });

  const cancelRename = useCallback(() => {
    renameCommittedOrCancelledRef.current = true;
    setEditingId(null);
    setEditingTitle('');
  }, []);

  useEscapeLayer(open && editingId !== null, ESCAPE_LAYER_PRIORITY.LAUNCHER + 15, () => {
    cancelRename();
    return true;
  });

  // Focus inline rename input when opened
  useEffect(() => {
    if (!editingId) return;
    const timer = window.setTimeout(() => {
      const inputEl = renameWrapRef.current?.querySelector('input');
      inputEl?.focus();
      inputEl?.select();
    }, 10);
    return () => window.clearTimeout(timer);
  }, [editingId]);

  // Reset transient overlays when window closes
  useEffect(() => {
    if (open) return;
    setOpenMenuId(null);
    setEditingId(null);
    setFolderDialogArtifact(null);
    setDeleteDialogArtifact(null);
  }, [open]);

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

  const startRename = useCallback((item: ArtifactSummaryItem) => {
    renameCommittedOrCancelledRef.current = false;
    pendingRenameFocusRef.current = true;
    setOpenMenuId(null);
    setEditingId(item.id);
    setEditingTitle(item.title);
  }, []);

  const commitRename = useCallback(
    async (item: ArtifactSummaryItem) => {
      if (renameCommittedOrCancelledRef.current) return;
      renameCommittedOrCancelledRef.current = true;
      const trimmed = editingTitle.trim();
      setEditingId(null);
      setEditingTitle('');
      if (!trimmed || trimmed === item.title) return;

      const rollback = patchArtifactMetaLocally(item.id, { title: trimmed });
      const res = await patchArtifactMeta(item.id, { title: trimmed });
      if (res.ok) {
        notifyArtifactsChanged();
      } else {
        rollback();
      }
    },
    [editingTitle],
  );

  const handleDuplicateArtifact = useCallback(
    async (item: ArtifactSummaryItem) => {
      setBusyId(item.id);
      try {
        const res = await duplicateArtifactById(item.id);
        if (res.ok && res.artifact) {
          const created = res.artifact;
          upsertArtifactLocally({
            id: created.id,
            title: created.title,
            description: created.description,
            icon: created.icon,
            folder: created.folder,
            pinned: created.pinned,
            archived: created.archived,
            createdAt: created.createdAt,
            updatedAt: created.updatedAt,
            latestVersion: created.versions?.[created.versions.length - 1]?.n ?? 1,
            capabilities: item.capabilities,
            previewUrl: res.previewUrl ?? null,
            hasThumbnail: false,
            thumbUrl: null,
          });
          if (tab === 'archived') {
            setTab('all');
          }
          notifyArtifactsChanged();
        }
      } finally {
        setBusyId((cur) => (cur === item.id ? null : cur));
      }
    },
    [tab],
  );

  const handleToggleArchive = useCallback(async (item: ArtifactSummaryItem) => {
    const nextArchived = !item.archived;
    setBusyId(item.id);
    const rollback = patchArtifactMetaLocally(item.id, { archived: nextArchived });
    try {
      const res = await patchArtifactMeta(item.id, { archived: nextArchived });
      if (res.ok) {
        notifyArtifactsChanged();
      } else {
        rollback();
      }
    } catch {
      rollback();
    } finally {
      setBusyId((cur) => (cur === item.id ? null : cur));
    }
  }, []);

  const handleSaveFolder = useCallback(
    async (folder: string | null) => {
      if (!folderDialogArtifact) return;
      const target = folderDialogArtifact;
      const current = target.folder?.trim() || null;
      const normalized = folder?.trim() || null;
      if (current === normalized) {
        setFolderDialogArtifact(null);
        return;
      }

      setSavingFolder(true);
      const rollback = patchArtifactMetaLocally(target.id, { folder: normalized });
      try {
        const res = await patchArtifactMeta(target.id, { folder: normalized });
        if (res.ok) {
          notifyArtifactsChanged();
          setFolderDialogArtifact(null);
        } else {
          rollback();
        }
      } catch {
        rollback();
      } finally {
        setSavingFolder(false);
      }
    },
    [folderDialogArtifact],
  );

  const handleConfirmDelete = useCallback(async () => {
    if (!deleteDialogArtifact) return;
    const targetId = deleteDialogArtifact.id;
    setDeleting(true);
    try {
      const ok = await deleteArtifactById(targetId);
      if (ok) {
        removeArtifactLocally(targetId);
        notifyArtifactsChanged();
        setDeleteDialogArtifact(null);
      }
    } finally {
      setDeleting(false);
    }
  }, [deleteDialogArtifact]);

  const tabItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    const recentCutoff = Date.now() - 7 * 24 * 60 * 60_000;
    const source = tab === 'archived' ? archivedArtifacts : artifacts;
    return source
      .filter((item) => {
        if (tab === 'archived') {
          if (!item.archived) return false;
        } else {
          if (item.archived) return false;
          if (tab === 'shared' && !isArtifactShared(item)) return false;
          if (tab === 'recent' && item.updatedAt < recentCutoff) return false;
        }
        if (!q) return true;
        return (
          item.title.toLowerCase().includes(q) ||
          (item.description ?? '').toLowerCase().includes(q) ||
          (item.folder ?? '').toLowerCase().includes(q)
        );
      })
      .slice()
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }, [archivedArtifacts, artifacts, query, tab]);

  const folderSummary = useMemo(() => {
    const counts = new Map<string, number>();
    let uncategorizedCount = 0;
    for (const item of tabItems) {
      const folderName = item.folder?.trim();
      if (folderName) {
        counts.set(folderName, (counts.get(folderName) ?? 0) + 1);
      } else {
        uncategorizedCount += 1;
      }
    }
    const folders = Array.from(counts.entries()).sort(([a], [b]) => a.localeCompare(b));
    return {
      folders,
      uncategorizedCount,
      hasFolders: folders.length > 0,
    };
  }, [tabItems]);

  const allExistingFolders = useMemo(() => {
    const set = new Set<string>();
    for (const item of artifacts) {
      const name = item.folder?.trim();
      if (name) set.add(name);
    }
    for (const item of archivedArtifacts) {
      const name = item.folder?.trim();
      if (name) set.add(name);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [archivedArtifacts, artifacts]);

  const effectiveSelectedFolder = useMemo(() => {
    if (!folderSummary.hasFolders) return FOLDER_ALL;
    if (selectedFolder === FOLDER_ALL) return FOLDER_ALL;
    if (selectedFolder === FOLDER_UNCATEGORIZED) {
      return folderSummary.uncategorizedCount > 0 ? FOLDER_UNCATEGORIZED : FOLDER_ALL;
    }
    return folderSummary.folders.some(([name]) => name === selectedFolder)
      ? selectedFolder
      : FOLDER_ALL;
  }, [folderSummary, selectedFolder]);

  useEffect(() => {
    if (effectiveSelectedFolder !== selectedFolder) {
      setSelectedFolder(effectiveSelectedFolder);
    }
  }, [effectiveSelectedFolder, selectedFolder]);

  const filtered = useMemo(() => {
    if (effectiveSelectedFolder === FOLDER_ALL) return tabItems;
    if (effectiveSelectedFolder === FOLDER_UNCATEGORIZED) {
      return tabItems.filter((item) => !item.folder?.trim());
    }
    return tabItems.filter((item) => (item.folder?.trim() ?? '') === effectiveSelectedFolder);
  }, [effectiveSelectedFolder, tabItems]);

  const renderOverflowMenu = (item: ArtifactSummaryItem, variant: 'grid' | 'list') => {
    const isMenuOpen = openMenuId === item.id;
    const isBusy = busyId === item.id;
    return (
      <DropdownMenu.Root
        modal={false}
        open={isMenuOpen}
        onOpenChange={(nextOpen) => {
          setOpenMenuId(nextOpen ? item.id : (cur) => (cur === item.id ? null : cur));
        }}
      >
        <DropdownMenu.Trigger asChild>
          <ChromeButton
            className={variant === 'grid' ? 'hi0-artlib-hover-btn' : 'hi0-artlib-globe-btn'}
            data-action="artifact-card-menu-trigger"
            data-menu-open={isMenuOpen ? 'true' : undefined}
            disabled={isBusy}
            aria-label={t('artifactsLibrary.moreOptionsAria' as never, { title: item.title })}
            onClick={(ev) => ev.stopPropagation()}
          >
            <MoreHorizontal size={14} strokeWidth={1.9} aria-hidden="true" />
          </ChromeButton>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content
            className="hi0-artlib-menu arc-ui"
            side="bottom"
            align="end"
            sideOffset={6}
            collisionPadding={10}
            onClick={(ev) => ev.stopPropagation()}
            onCloseAutoFocus={(ev) => {
              if (pendingRenameFocusRef.current) {
                ev.preventDefault();
                pendingRenameFocusRef.current = false;
              }
            }}
          >
            <DropdownMenu.Item
              className="hi0-artlib-menu-item"
              data-action="artifact-menu-rename"
              onSelect={() => startRename(item)}
            >
              <Pencil size={14} strokeWidth={1.85} aria-hidden="true" />
              <span>{t('artifact.gallery.rename')}</span>
            </DropdownMenu.Item>
            <DropdownMenu.Item
              className="hi0-artlib-menu-item"
              data-action="artifact-menu-move-folder"
              onSelect={() => {
                setOpenMenuId(null);
                setFolderDialogArtifact(item);
              }}
            >
              <FolderInput size={14} strokeWidth={1.85} aria-hidden="true" />
              <span>{t('artifact.gallery.moveToFolder')}</span>
            </DropdownMenu.Item>
            <DropdownMenu.Item
              className="hi0-artlib-menu-item"
              data-action="artifact-menu-duplicate"
              onSelect={() => {
                setOpenMenuId(null);
                void handleDuplicateArtifact(item);
              }}
            >
              <Copy size={14} strokeWidth={1.85} aria-hidden="true" />
              <span>{t('artifact.gallery.duplicate')}</span>
            </DropdownMenu.Item>
            <DropdownMenu.Item
              className="hi0-artlib-menu-item"
              data-action={item.archived ? 'artifact-menu-unarchive' : 'artifact-menu-archive'}
              onSelect={() => {
                setOpenMenuId(null);
                void handleToggleArchive(item);
              }}
            >
              {item.archived ? (
                <ArchiveRestore size={14} strokeWidth={1.85} aria-hidden="true" />
              ) : (
                <Archive size={14} strokeWidth={1.85} aria-hidden="true" />
              )}
              <span>
                {item.archived ? t('artifact.gallery.unarchive') : t('artifact.gallery.archive')}
              </span>
            </DropdownMenu.Item>
            <DropdownMenu.Separator className="hi0-artlib-menu-sep" />
            <DropdownMenu.Item
              className="hi0-artlib-menu-item hi0-artlib-menu-item--danger"
              data-action="artifact-menu-delete"
              onSelect={() => {
                setOpenMenuId(null);
                setDeleteDialogArtifact(item);
              }}
            >
              <Trash2 size={14} strokeWidth={1.85} aria-hidden="true" />
              <span>{t('artifact.gallery.delete')}</span>
            </DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
    );
  };

  if (!open) return null;

  return (
    <div
      className="hi0-artlib-backdrop"
      data-artifacts-library="true"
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
                  ⌘F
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
                ['archived', t('artifactsLibrary.filterArchived' as never)],
              ] as const
            ).map(([key, label]) => (
              <ChromeButton
                key={key}
                role="tab"
                aria-selected={tab === key}
                className="hi0-artlib-tab"
                data-tab={key}
                data-active={tab === key ? 'true' : undefined}
                onClick={() => {
                  setTab(key);
                  setSelectedFolder(FOLDER_ALL);
                }}
              >
                {label}
              </ChromeButton>
            ))}
          </div>

          <div className="hi0-artlib-controls">
            <div
              className="hi0-artlib-view-toggle"
              role="group"
              aria-label={t('artifactsLibrary.viewModeAria' as never)}
            >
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

        {folderSummary.hasFolders ? (
          <div
            className="hi0-artlib-folders"
            role="group"
            aria-label={t('artifactsLibrary.foldersAria' as never)}
          >
            <ChromeButton
              className="hi0-artlib-folder-pill"
              data-active={effectiveSelectedFolder === FOLDER_ALL ? 'true' : undefined}
              aria-pressed={effectiveSelectedFolder === FOLDER_ALL}
              onClick={() => setSelectedFolder(FOLDER_ALL)}
            >
              {t('artifactsLibrary.allFolders' as never)}
            </ChromeButton>
            {folderSummary.folders.map(([folderName, count]) => (
              <ChromeButton
                key={folderName}
                className="hi0-artlib-folder-pill"
                data-active={effectiveSelectedFolder === folderName ? 'true' : undefined}
                aria-pressed={effectiveSelectedFolder === folderName}
                onClick={() => setSelectedFolder(folderName)}
              >
                {`${folderName} (${count})`}
              </ChromeButton>
            ))}
            {folderSummary.uncategorizedCount > 0 ? (
              <ChromeButton
                className="hi0-artlib-folder-pill"
                data-active={effectiveSelectedFolder === FOLDER_UNCATEGORIZED ? 'true' : undefined}
                aria-pressed={effectiveSelectedFolder === FOLDER_UNCATEGORIZED}
                onClick={() => setSelectedFolder(FOLDER_UNCATEGORIZED)}
              >
                {`${t('artifactsLibrary.uncategorized' as never)} (${folderSummary.uncategorizedCount})`}
              </ChromeButton>
            ) : null}
          </div>
        ) : null}

        <div className="hi0-artlib-body-wrap">
          <div className="hi0-artlib-body">
            {tab === 'archived' && archivedLoading && filtered.length === 0 ? (
              <div className="hi0-artlib-empty" role="status" aria-live="polite">
                {t('artifactsLibrary.loadingArchived' as never)}
              </div>
            ) : filtered.length === 0 ? (
              <div className="hi0-artlib-empty" role="status" aria-live="polite">
                {tab === 'archived'
                  ? query.trim()
                    ? t('artifactsLibrary.emptyFiltered' as never)
                    : t('artifactsLibrary.emptyArchived' as never)
                  : artifacts.length === 0
                    ? t('artifactsLibrary.empty' as never)
                    : t('artifactsLibrary.emptyFiltered' as never)}
              </div>
            ) : view === 'grid' ? (
              <div className="hi0-artlib-grid">
                {filtered.map((item) => {
                  const thumbUrl = buildAuthenticatedArtifactThumbUrl(item);
                  const publicUrl = getArtifactPublicUrl(item);
                  const isCopied = copiedId === item.id;
                  const isEditing = editingId === item.id;
                  const isMenuOpen = openMenuId === item.id;
                  return (
                    <article key={item.id} className="hi0-artlib-card">
                      <div
                        className="hi0-artlib-thumb-shell"
                        data-menu-open={isMenuOpen ? 'true' : undefined}
                      >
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
                          {renderOverflowMenu(item, 'grid')}
                        </div>
                      </div>

                      <div className="hi0-artlib-card__info">
                        <div className="hi0-artlib-card__text">
                          {isEditing ? (
                            <div
                              ref={renameWrapRef}
                              className="hi0-artlib-rename-wrap"
                              onClick={(ev) => ev.stopPropagation()}
                            >
                              <Input
                                label={t('artifact.gallery.renameAria')}
                                hideLabel
                                value={editingTitle}
                                onChange={(ev) => setEditingTitle(ev.target.value)}
                                onBlur={() => void commitRename(item)}
                                onKeyDown={(ev) => {
                                  if (ev.key === 'Enter') {
                                    ev.preventDefault();
                                    void commitRename(item);
                                  } else if (ev.key === 'Escape') {
                                    ev.preventDefault();
                                    ev.stopPropagation();
                                    cancelRename();
                                  }
                                }}
                              />
                            </div>
                          ) : (
                            <ChromeButton
                              className="hi0-artlib-card__title-btn"
                              onClick={() => {
                                onClose();
                                onOpenArtifact(item);
                              }}
                            >
                              <span className="hi0-artlib-card__title">{item.title}</span>
                            </ChromeButton>
                          )}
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
                  const publicUrl = getArtifactPublicUrl(item);
                  const isCopied = copiedId === item.id;
                  const isEditing = editingId === item.id;
                  return (
                    <div key={item.id} className="hi0-artlib-list-row">
                      {isEditing ? (
                        <div className="hi0-artlib-list-row__editing">
                          <div className="hi0-artlib-list-thumb">
                            {thumbUrl ? (
                              <img src={thumbUrl} alt={item.title} loading="lazy" />
                            ) : (
                              <Layers size={15} strokeWidth={1.6} aria-hidden="true" />
                            )}
                          </div>
                          <div
                            ref={renameWrapRef}
                            className="hi0-artlib-rename-wrap hi0-artlib-rename-wrap--list"
                            onClick={(ev) => ev.stopPropagation()}
                          >
                            <Input
                              label={t('artifact.gallery.renameAria')}
                              hideLabel
                              value={editingTitle}
                              onChange={(ev) => setEditingTitle(ev.target.value)}
                              onBlur={() => void commitRename(item)}
                              onKeyDown={(ev) => {
                                if (ev.key === 'Enter') {
                                  ev.preventDefault();
                                  void commitRename(item);
                                } else if (ev.key === 'Escape') {
                                  ev.preventDefault();
                                  ev.stopPropagation();
                                  cancelRename();
                                }
                              }}
                            />
                          </div>
                          <span className="hi0-artlib-card__time">
                            {formatOpenedRelative(item.updatedAt, locale)}
                          </span>
                        </div>
                      ) : (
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
                      )}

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
                        {renderOverflowMenu(item, 'list')}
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

      <ArtifactMoveFolderDialog
        open={folderDialogArtifact !== null}
        artifactTitle={folderDialogArtifact?.title ?? ''}
        currentFolder={folderDialogArtifact?.folder}
        existingFolders={allExistingFolders}
        saving={savingFolder}
        onClose={() => {
          if (!savingFolder) setFolderDialogArtifact(null);
        }}
        onSave={(folder) => void handleSaveFolder(folder)}
      />

      <ArtifactDeleteConfirmDialog
        open={deleteDialogArtifact !== null}
        artifactTitle={deleteDialogArtifact?.title ?? ''}
        lanShared={Boolean(deleteDialogArtifact?.lanShared)}
        publicShared={Boolean(
          deleteDialogArtifact?.publicShare?.url ||
            deleteDialogArtifact?.publicShared ||
            deleteDialogArtifact?.publicUrl,
        )}
        deleting={deleting}
        onCancel={() => {
          if (!deleting) setDeleteDialogArtifact(null);
        }}
        onConfirm={() => void handleConfirmDelete()}
      />
    </div>
  );
});
