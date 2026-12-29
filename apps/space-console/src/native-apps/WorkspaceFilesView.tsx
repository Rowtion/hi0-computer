import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type MouseEvent,
} from 'react';
import {
  ArrowDown,
  ArrowUp,
  ChevronRight,
  Download,
  Eye,
  Folder,
  FolderOpen,
  FolderPlus,
  Pencil,
  RefreshCw,
  Search,
  Trash2,
  Upload,
} from 'lucide-react';
import { OutputFileIcon } from '../components/OutputFileIcon';
import type { QuickLookOriginRect } from '../components/SpaceQuickLookOverlay';
import { useI18n } from '../i18n';
import { buildOutputDownloadUrl } from '../lib/outputs-model';
import {
  hasDraggedFiles,
  uploadSpaceFiles,
  type SpaceUploadProgress,
} from '../lib/space-upload';
import {
  buildWorkspaceBreadcrumbs,
  createWorkspaceFolder,
  deleteWorkspaceEntry,
  listWorkspaceDir,
  moveWorkspaceEntry,
  normalizeWorkspaceDirRel,
  sortAndFilterWorkspaceEntries,
  validateWorkspaceEntryName,
  type WorkspaceFsEntry,
  type WorkspaceFsSortDir,
  type WorkspaceFsSortKey,
} from '../lib/workspace-fs';
import type { LiveWorkspaceOutput } from '../types/activity';
import {
  Alert,
  Button,
  ChromeButton,
  Dialog,
  DialogContent,
  EmptyState,
  IconButton,
  Input,
  useLiveAnnouncer,
} from '../ui';
import { formatByteSize, formatFullTimestamp } from './activity-helpers';

export interface WorkspaceFilesViewProps {
  searchQuery: string;
  onSearchQueryChange: (next: string) => void;
  searchFocusSignal?: number;
  initialDir?: string;
  initialEntries?: readonly WorkspaceFsEntry[];
  onOpenOutput: (
    path: string,
    siblings?: LiveWorkspaceOutput[],
    originRect?: QuickLookOriginRect | null,
  ) => void;
  newFolderSignal?: number;
  uploadSignal?: number;
  onUploadProgressChange?: (progress: SpaceUploadProgress | null) => void;
}

function triggerSingleDownload(entry: WorkspaceFsEntry): void {
  if (typeof document === 'undefined') return;
  const a = document.createElement('a');
  a.href = buildOutputDownloadUrl(entry.path, entry.mtimeMs);
  a.download = entry.name;
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
}

function entryToLiveOutput(entry: WorkspaceFsEntry): LiveWorkspaceOutput {
  return {
    path: entry.path,
    name: entry.name,
    area: 'user',
    size: entry.size,
    mtimeMs: entry.mtimeMs,
    isDirectory: entry.isDirectory,
  };
}

export function WorkspaceFilesView({
  searchQuery,
  onSearchQueryChange,
  initialDir = '',
  initialEntries,
  onOpenOutput,
  newFolderSignal = 0,
  uploadSignal = 0,
  onUploadProgressChange,
}: WorkspaceFilesViewProps) {
  const { t } = useI18n();
  const { announce } = useLiveAnnouncer();

  const [currentDir, setCurrentDir] = useState<string>(() => normalizeWorkspaceDirRel(initialDir));
  const [entries, setEntries] = useState<WorkspaceFsEntry[]>(() =>
    initialEntries ? [...initialEntries] : [],
  );
  const [loading, setLoading] = useState(!initialEntries);
  const [error, setError] = useState<string | null>(null);
  const [sortKey, setSortKey] = useState<WorkspaceFsSortKey>('name');
  const [sortDir, setSortDir] = useState<WorkspaceFsSortDir>('asc');

  // Drag-and-drop state
  const dragDepthRef = useRef(0);
  const [dragActive, setDragActive] = useState(false);
  const [uploading, setUploading] = useState(false);

  // New folder dialog
  const [newFolderOpen, setNewFolderOpen] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [newFolderError, setNewFolderError] = useState<string | null>(null);
  const [newFolderBusy, setNewFolderBusy] = useState(false);

  // Rename / move dialog
  const [renameTarget, setRenameTarget] = useState<WorkspaceFsEntry | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [renameError, setRenameError] = useState<string | null>(null);
  const [renameBusy, setRenameBusy] = useState(false);

  // Delete confirmation dialog
  const [deleteTarget, setDeleteTarget] = useState<WorkspaceFsEntry | null>(null);
  const [deleteNonEmptyCount, setDeleteNonEmptyCount] = useState<number | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  const loadRequestIdRef = useRef(0);

  const loadDirectory = useCallback(async (dirRel: string) => {
    const reqId = ++loadRequestIdRef.current;
    setLoading(true);
    const res = await listWorkspaceDir(dirRel);
    if (reqId !== loadRequestIdRef.current) return;
    setLoading(false);
    if (res.ok) {
      setCurrentDir(res.path);
      setEntries(res.entries);
      setError(null);
    } else {
      setError(res.error);
    }
  }, []);

  useEffect(() => {
    if (initialEntries && currentDir === normalizeWorkspaceDirRel(initialDir)) {
      return;
    }
    void loadDirectory(currentDir);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const displayPath = currentDir ? `/workspace/${currentDir}` : '/workspace';
  const breadcrumbs = useMemo(() => buildWorkspaceBreadcrumbs(currentDir), [currentDir]);

  const visibleEntries = useMemo(
    () => sortAndFilterWorkspaceEntries(entries, searchQuery, sortKey, sortDir),
    [entries, searchQuery, sortKey, sortDir],
  );

  const fileSiblings = useMemo<LiveWorkspaceOutput[]>(
    () => visibleEntries.filter((e) => !e.isDirectory).map(entryToLiveOutput),
    [visibleEntries],
  );

  const navigateToDir = useCallback(
    (nextDir: string) => {
      onSearchQueryChange('');
      void loadDirectory(nextDir);
    },
    [loadDirectory, onSearchQueryChange],
  );

  const handleSortToggle = (key: WorkspaceFsSortKey) => {
    if (sortKey === key) {
      setSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortKey(key);
      setSortDir(key === 'name' ? 'asc' : 'desc');
    }
  };

  const handleUploadFiles = useCallback(
    async (files: FileList | readonly File[]) => {
      if (!files || files.length === 0 || uploading) return;
      setUploading(true);
      setError(null);
      try {
        const result = await uploadSpaceFiles(files, {
          targetDir: currentDir,
          onProgress: (progress) => {
            onUploadProgressChange?.(progress);
          },
        });
        if (result.failed.length > 0) {
          const first = result.failed[0];
          setError(first ? `${first.filename}: ${first.error}` : 'Upload failed');
        }
        if (result.uploaded.length > 0) {
          announce(`Uploaded ${result.uploaded.length} file(s) to ${displayPath}`, {
            politeness: 'polite',
            dedupeKey: 'workspace-files:upload',
          });
          await loadDirectory(currentDir);
        }
      } finally {
        setUploading(false);
        onUploadProgressChange?.(null);
      }
    },
    [announce, currentDir, displayPath, loadDirectory, onUploadProgressChange, uploading],
  );

  const openFilePicker = useCallback(() => {
    if (typeof document === 'undefined' || uploading) return;
    const picker = document.createElement('input');
    picker.type = 'file';
    picker.multiple = true;
    picker.style.display = 'none';
    picker.addEventListener('change', () => {
      const files = picker.files ? Array.from(picker.files) : [];
      picker.remove();
      if (files.length > 0) {
        void handleUploadFiles(files);
      }
    });
    document.body.appendChild(picker);
    picker.click();
  }, [handleUploadFiles, uploading]);

  // Respond to parent toolbar button signals
  const prevNewFolderSignal = useRef(newFolderSignal);
  useEffect(() => {
    if (newFolderSignal !== prevNewFolderSignal.current) {
      prevNewFolderSignal.current = newFolderSignal;
      setNewFolderName('');
      setNewFolderError(null);
      setNewFolderOpen(true);
    }
  }, [newFolderSignal]);

  const prevUploadSignal = useRef(uploadSignal);
  useEffect(() => {
    if (uploadSignal !== prevUploadSignal.current) {
      prevUploadSignal.current = uploadSignal;
      openFilePicker();
    }
  }, [uploadSignal, openFilePicker]);

  const mapValidationError = (code: 'empty' | 'reserved' | 'invalid_chars'): string => {
    if (code === 'empty') return t('outputs.workspace.validationEmpty');
    if (code === 'reserved') return t('outputs.workspace.validationReserved');
    return t('outputs.workspace.validationInvalidChars');
  };

  const submitNewFolder = async () => {
    const validation = validateWorkspaceEntryName(newFolderName);
    if (validation) {
      setNewFolderError(mapValidationError(validation));
      return;
    }
    setNewFolderBusy(true);
    setNewFolderError(null);
    const res = await createWorkspaceFolder(currentDir, newFolderName.trim());
    setNewFolderBusy(false);
    if (res.ok) {
      setNewFolderOpen(false);
      setNewFolderName('');
      await loadDirectory(currentDir);
    } else if (res.status === 403) {
      setNewFolderOpen(false);
      setError(res.error);
    } else {
      setNewFolderError(res.error);
    }
  };

  const openRenameDialog = (entry: WorkspaceFsEntry) => {
    setRenameTarget(entry);
    setRenameValue(entry.name);
    setRenameError(null);
  };

  const submitRename = async () => {
    if (!renameTarget) return;
    const raw = renameValue.trim();
    const allowRelativePath = raw.includes('/') || raw.includes('\\');
    const validation = validateWorkspaceEntryName(raw, { allowRelativePath });
    if (validation) {
      setRenameError(mapValidationError(validation));
      return;
    }
    const nextRel = allowRelativePath
      ? normalizeWorkspaceDirRel(raw)
      : currentDir
        ? `${currentDir}/${raw}`
        : raw;
    if (nextRel === renameTarget.relPath) {
      setRenameTarget(null);
      return;
    }
    setRenameBusy(true);
    setRenameError(null);
    const res = await moveWorkspaceEntry(renameTarget.relPath, nextRel);
    setRenameBusy(false);
    if (res.ok) {
      setRenameTarget(null);
      await loadDirectory(currentDir);
    } else if (res.status === 403) {
      setRenameTarget(null);
      setError(res.error);
    } else {
      setRenameError(res.error);
    }
  };

  const openDeleteDialog = (entry: WorkspaceFsEntry) => {
    setDeleteTarget(entry);
    setDeleteNonEmptyCount(null);
    setDeleteError(null);
  };

  const submitDelete = async (recursive: boolean) => {
    if (!deleteTarget) return;
    setDeleteBusy(true);
    setDeleteError(null);
    const res = await deleteWorkspaceEntry(deleteTarget.relPath, recursive);
    setDeleteBusy(false);
    if (res.ok) {
      setDeleteTarget(null);
      setDeleteNonEmptyCount(null);
      await loadDirectory(currentDir);
      return;
    }
    if (res.code === 'DIR_NOT_EMPTY') {
      setDeleteNonEmptyCount(res.itemCount ?? 1);
      return;
    }
    if (res.status === 403) {
      setDeleteTarget(null);
      setDeleteNonEmptyCount(null);
      setError(res.error);
      return;
    }
    setDeleteError(res.error);
  };

  const handleOpenEntry = (entry: WorkspaceFsEntry, ev: MouseEvent<HTMLElement>) => {
    if (entry.isDirectory) {
      navigateToDir(entry.relPath);
      return;
    }
    const rect = ev.currentTarget.getBoundingClientRect();
    onOpenOutput(entry.path, fileSiblings, {
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
    });
  };

  const handleDragEnter = (ev: DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(ev.dataTransfer)) return;
    ev.preventDefault();
    ev.stopPropagation();
    dragDepthRef.current += 1;
    setDragActive(true);
  };

  const handleDragOver = (ev: DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(ev.dataTransfer)) return;
    ev.preventDefault();
    ev.stopPropagation();
    ev.dataTransfer.dropEffect = 'copy';
  };

  const handleDragLeave = (ev: DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(ev.dataTransfer)) return;
    ev.preventDefault();
    ev.stopPropagation();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setDragActive(false);
    }
  };

  const handleDrop = (ev: DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(ev.dataTransfer)) return;
    ev.preventDefault();
    ev.stopPropagation();
    dragDepthRef.current = 0;
    setDragActive(false);
    const files = ev.dataTransfer?.files;
    if (files && files.length > 0) {
      void handleUploadFiles(files);
    }
  };

  const renderSortIcon = (key: WorkspaceFsSortKey) => {
    if (sortKey !== key) return null;
    return sortDir === 'asc' ? (
      <ArrowUp size={13} aria-hidden="true" />
    ) : (
      <ArrowDown size={13} aria-hidden="true" />
    );
  };

  return (
    <div
      className="hi0-wf-root"
      data-drag-active={dragActive ? 'true' : 'false'}
      data-current-dir={currentDir}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {/* Interactive Breadcrumb Bar */}
      <div className="hi0-wf-breadcrumb-bar">
        <nav className="hi0-wf-breadcrumbs" aria-label={t('outputs.workspace.breadcrumbAria')}>
          {breadcrumbs.map((crumb, index) => {
            const isCurrent = index === breadcrumbs.length - 1;
            return (
              <span key={crumb.relPath || '__root__'} className="hi0-wf-crumb-group">
                {index > 0 ? (
                  <ChevronRight
                    size={14}
                    className="hi0-wf-crumb-sep"
                    aria-hidden="true"
                  />
                ) : null}
                <ChromeButton
                  className="hi0-wf-crumb-btn"
                  data-current={isCurrent ? 'true' : 'false'}
                  data-crumb-path={crumb.relPath}
                  aria-current={isCurrent ? 'page' : undefined}
                  onClick={() => navigateToDir(crumb.relPath)}
                >
                  {crumb.label}
                </ChromeButton>
              </span>
            );
          })}
        </nav>

        <IconButton
          variant="ghost"
          size="sm"
          aria-label={t('outputs.workspace.refreshAria')}
          title={t('outputs.workspace.refreshAria')}
          data-action="workspace-refresh"
          disabled={loading}
          onClick={() => void loadDirectory(currentDir)}
        >
          <RefreshCw
            size={15}
            className={loading ? 'hi0-wf-spin' : undefined}
            aria-hidden="true"
          />
        </IconButton>
      </div>

      {/* Inline Error Banner */}
      {error ? (
        <div className="hi0-wf-alert-wrap" data-workspace-error="true">
          <Alert
            tone="danger"
            title={t('outputs.workspace.errorTitle')}
            onDismiss={() => setError(null)}
          >
            {error}
          </Alert>
        </div>
      ) : null}

      {/* Main Sortable Table Area */}
      <div className="hi0-wf-table-scroll">
        {dragActive ? (
          <div className="hi0-wf-drop-overlay" role="status">
            <Upload size={22} aria-hidden="true" />
            <span>{t('outputs.workspace.dropActive', { path: displayPath })}</span>
          </div>
        ) : null}

        {!loading && entries.length === 0 ? (
          <div className="hi0-og-empty">
            <EmptyState
              icon={<FolderOpen size={24} strokeWidth={1.6} />}
              title={t('outputs.workspace.emptyTitle')}
              description={t('outputs.workspace.emptyHint', { path: displayPath })}
              action={
                <div className="hi0-wf-empty-actions">
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setNewFolderName('');
                      setNewFolderError(null);
                      setNewFolderOpen(true);
                    }}
                  >
                    <FolderPlus size={13} aria-hidden="true" />
                    <span>{t('outputs.workspace.newFolder')}</span>
                  </Button>
                  <Button variant="primary" size="sm" onClick={openFilePicker}>
                    <Upload size={13} aria-hidden="true" />
                    <span>{t('outputs.workspace.uploadHere')}</span>
                  </Button>
                </div>
              }
            />
          </div>
        ) : !loading && visibleEntries.length === 0 ? (
          <div className="hi0-og-empty" data-empty-filter="true">
            <EmptyState
              icon={<Search size={22} strokeWidth={1.6} />}
              title={t('outputs.workspace.noSearchTitle', { query: searchQuery })}
              description={t('outputs.workspace.noSearchHint')}
              action={
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => onSearchQueryChange('')}
                >
                  <span>{t('outputs.gallery.resetFilters')}</span>
                </Button>
              }
            />
          </div>
        ) : (
          <table className="hi0-wf-table" data-workspace-table="true">
            <thead>
              <tr>
                <th scope="col" className="hi0-wf-col-name">
                  <ChromeButton
                    className="hi0-wf-sort-btn"
                    data-sort-key="name"
                    onClick={() => handleSortToggle('name')}
                  >
                    <span>{t('outputs.workspace.colName')}</span>
                    {renderSortIcon('name')}
                  </ChromeButton>
                </th>
                <th scope="col" className="hi0-wf-col-size">
                  <ChromeButton
                    className="hi0-wf-sort-btn"
                    data-sort-key="size"
                    onClick={() => handleSortToggle('size')}
                  >
                    <span>{t('outputs.workspace.colSize')}</span>
                    {renderSortIcon('size')}
                  </ChromeButton>
                </th>
                <th scope="col" className="hi0-wf-col-modified">
                  <ChromeButton
                    className="hi0-wf-sort-btn"
                    data-sort-key="modified"
                    onClick={() => handleSortToggle('modified')}
                  >
                    <span>{t('outputs.workspace.colModified')}</span>
                    {renderSortIcon('modified')}
                  </ChromeButton>
                </th>
                <th scope="col" className="hi0-wf-col-actions">
                  {t('outputs.workspace.colActions')}
                </th>
              </tr>
            </thead>
            <tbody>
              {visibleEntries.map((entry) => (
                <tr
                  key={entry.relPath}
                  className="hi0-wf-row"
                  data-entry-path={entry.relPath}
                  data-entry-kind={entry.isDirectory ? 'dir' : 'file'}
                >
                  <td className="hi0-wf-cell-name">
                    <ChromeButton
                      className="hi0-wf-row-trigger"
                      onClick={(ev) => handleOpenEntry(entry, ev)}
                    >
                      <span
                        className="hi0-wf-row-icon"
                        data-kind={entry.isDirectory ? 'dir' : 'file'}
                        aria-hidden="true"
                      >
                        {entry.isDirectory ? (
                          <Folder size={17} />
                        ) : (
                          <OutputFileIcon name={entry.name} isDirectory={false} size={17} />
                        )}
                      </span>
                      <span className="hi0-wf-row-name" title={entry.name}>
                        {entry.name}
                      </span>
                    </ChromeButton>
                  </td>
                  <td className="hi0-wf-cell-meta tabular-nums">
                    {entry.isDirectory ? '—' : formatByteSize(entry.size)}
                  </td>
                  <td className="hi0-wf-cell-meta tabular-nums">
                    {entry.mtimeMs > 0 ? formatFullTimestamp(entry.mtimeMs) : '—'}
                  </td>
                  <td className="hi0-wf-cell-actions">
                    <div className="hi0-wf-row-actions">
                      {entry.isDirectory ? (
                        <IconButton
                          variant="ghost"
                          size="sm"
                          aria-label={`${t('outputs.workspace.actionOpen')}: ${entry.name}`}
                          title={t('outputs.workspace.actionOpen')}
                          data-row-action="open"
                          onClick={() => navigateToDir(entry.relPath)}
                        >
                          <FolderOpen size={15} aria-hidden="true" />
                        </IconButton>
                      ) : (
                        <IconButton
                          variant="ghost"
                          size="sm"
                          aria-label={`${t('outputs.workspace.actionPreview')}: ${entry.name}`}
                          title={t('outputs.workspace.actionPreview')}
                          data-row-action="preview"
                          onClick={(ev) => handleOpenEntry(entry, ev)}
                        >
                          <Eye size={15} aria-hidden="true" />
                        </IconButton>
                      )}
                      <IconButton
                        variant="ghost"
                        size="sm"
                        aria-label={`${t('outputs.workspace.actionRename')}: ${entry.name}`}
                        title={t('outputs.workspace.actionRename')}
                        data-row-action="rename"
                        onClick={() => openRenameDialog(entry)}
                      >
                        <Pencil size={15} aria-hidden="true" />
                      </IconButton>
                      {!entry.isDirectory ? (
                        <IconButton
                          variant="ghost"
                          size="sm"
                          aria-label={`${t('outputs.workspace.actionDownload')}: ${entry.name}`}
                          title={t('outputs.workspace.actionDownload')}
                          data-row-action="download"
                          onClick={() => triggerSingleDownload(entry)}
                        >
                          <Download size={15} aria-hidden="true" />
                        </IconButton>
                      ) : null}
                      <IconButton
                        variant="ghost"
                        size="sm"
                        className="hi0-wf-delete-icon-btn"
                        aria-label={`${t('outputs.workspace.actionDelete')}: ${entry.name}`}
                        title={t('outputs.workspace.actionDelete')}
                        data-row-action="delete"
                        onClick={() => openDeleteDialog(entry)}
                      >
                        <Trash2 size={15} aria-hidden="true" />
                      </IconButton>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {/* Subtle Drag-and-Drop Footer Hint */}
      <div className="hi0-wf-footer-hint">
        <Upload size={14} aria-hidden="true" />
        <span>{t('outputs.workspace.dropHint', { path: displayPath })}</span>
      </div>

      {/* New Folder Dialog */}
      <Dialog
        open={newFolderOpen}
        onOpenChange={(nextOpen) => {
          if (!newFolderBusy) {
            setNewFolderOpen(nextOpen);
            if (!nextOpen) setNewFolderError(null);
          }
        }}
      >
        <DialogContent
          title={t('outputs.workspace.newFolderTitle')}
          description={t('outputs.workspace.newFolderDescription', { path: displayPath })}
          closeLabel={t('common.cancel')}
        >
          <form
            className="hi0-wf-dialog-form"
            onSubmit={(ev) => {
              ev.preventDefault();
              void submitNewFolder();
            }}
          >
            <Input
              label={t('outputs.workspace.newFolderLabel')}
              placeholder={t('outputs.workspace.newFolderPlaceholder')}
              value={newFolderName}
              error={newFolderError ?? undefined}
              autoFocus
              disabled={newFolderBusy}
              onChange={(ev) => {
                setNewFolderName(ev.target.value);
                if (newFolderError) setNewFolderError(null);
              }}
            />
            <div className="hi0-og-delete-actions">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={newFolderBusy}
                onClick={() => setNewFolderOpen(false)}
              >
                {t('common.cancel')}
              </Button>
              <Button
                type="submit"
                variant="primary"
                size="sm"
                loading={newFolderBusy}
                data-action="confirm-new-folder"
              >
                {t('outputs.workspace.newFolderSubmit')}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* Rename / Move Dialog */}
      <Dialog
        open={Boolean(renameTarget)}
        onOpenChange={(nextOpen) => {
          if (!renameBusy && !nextOpen) {
            setRenameTarget(null);
            setRenameError(null);
          }
        }}
      >
        <DialogContent
          title={t('outputs.workspace.renameTitle')}
          description={t('outputs.workspace.renameDescription', {
            name: renameTarget?.name ?? '',
          })}
          closeLabel={t('common.cancel')}
        >
          <form
            className="hi0-wf-dialog-form"
            onSubmit={(ev) => {
              ev.preventDefault();
              void submitRename();
            }}
          >
            <Input
              label={t('outputs.workspace.renameLabel')}
              value={renameValue}
              error={renameError ?? undefined}
              autoFocus
              disabled={renameBusy}
              onChange={(ev) => {
                setRenameValue(ev.target.value);
                if (renameError) setRenameError(null);
              }}
            />
            <div className="hi0-og-delete-actions">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={renameBusy}
                onClick={() => setRenameTarget(null)}
              >
                {t('common.cancel')}
              </Button>
              <Button
                type="submit"
                variant="primary"
                size="sm"
                loading={renameBusy}
                data-action="confirm-rename-entry"
              >
                {t('outputs.workspace.renameSubmit')}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* Delete Confirmation Dialog */}
      <Dialog
        open={Boolean(deleteTarget)}
        onOpenChange={(nextOpen) => {
          if (!deleteBusy && !nextOpen) {
            setDeleteTarget(null);
            setDeleteNonEmptyCount(null);
            setDeleteError(null);
          }
        }}
      >
        <DialogContent
          title={t('outputs.workspace.deleteTitle')}
          description={
            deleteNonEmptyCount !== null
              ? t('outputs.workspace.deleteNonEmptyDescription', {
                  name: deleteTarget?.name ?? '',
                  count: deleteNonEmptyCount,
                })
              : deleteTarget?.isDirectory
                ? t('outputs.workspace.deleteFolderDescription', {
                    name: deleteTarget.name,
                  })
                : t('outputs.workspace.deleteFileDescription', {
                    name: deleteTarget?.name ?? '',
                  })
          }
          closeLabel={t('common.cancel')}
        >
          {deleteError ? (
            <p className="hi0-og-delete-error" role="alert">
              {deleteError}
            </p>
          ) : null}
          <div className="hi0-og-delete-actions">
            <Button
              variant="ghost"
              size="sm"
              disabled={deleteBusy}
              onClick={() => {
                setDeleteTarget(null);
                setDeleteNonEmptyCount(null);
                setDeleteError(null);
              }}
            >
              {t('common.cancel')}
            </Button>
            <Button
              variant="danger"
              size="sm"
              loading={deleteBusy}
              data-action="confirm-delete-entry"
              onClick={() => void submitDelete(deleteNonEmptyCount !== null)}
            >
              {deleteNonEmptyCount !== null
                ? t('outputs.workspace.deleteNonEmptyConfirm')
                : t('outputs.workspace.deleteConfirm')}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
