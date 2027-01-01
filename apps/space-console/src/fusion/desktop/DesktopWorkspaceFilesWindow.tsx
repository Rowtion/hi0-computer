import type { DesktopFileEntryDto, DesktopFilesListingDto } from '@hi0/protocol';
import {
  ChevronUp,
  Download,
  Eye,
  FileText,
  Folder,
  FolderOpen,
  HardDrive,
  Link2,
  Package,
  Palette,
  RotateCw,
  X,
} from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { useI18n } from '../../i18n';
import { appendViewerTokenToUrl, hubFetch } from '../../lib/hub-auth';
import { ChromeButton } from '../../ui';

const LazySpaceQuickLookOverlay = lazy(() =>
  import('../../components/SpaceQuickLookOverlay').then((m) => ({
    default: m.SpaceQuickLookOverlay,
  })),
);

export interface DesktopWorkspaceFilesWindowProps {
  open: boolean;
  focused: boolean;
  iconRevision: number;
  waylandReady: boolean;
  onFocus: () => void;
  onClose: () => void;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function FolderGlyph({
  iconRevision,
  waylandReady,
}: {
  iconRevision: number;
  waylandReady: boolean;
}) {
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
  }, [iconRevision, waylandReady]);
  if (!failed) {
    return (
      <img
        className="hi0-desk-files__grid-svg"
        src={appendViewerTokenToUrl(`/api/desktop/icon/folder?v=${iconRevision}`)}
        alt=""
        width={44}
        height={44}
        draggable={false}
        onError={() => setFailed(true)}
      />
    );
  }
  return <Folder size={38} className="hi0-desk-files__folder-fallback" aria-hidden="true" />;
}

/**
 * Layer 2 built-in `/workspace` Files window matching the Gruvbox Forest warm charcoal palette.
 * Sidebar focuses strictly on Workspace, Downloads, Outputs, Linked Folders, and `.desktop` themes;
 * pressing Spacebar opens `SpaceQuickLookOverlay` on the selected file.
 */
export function DesktopWorkspaceFilesWindow({
  open,
  focused,
  iconRevision,
  waylandReady,
  onFocus,
  onClose,
}: DesktopWorkspaceFilesWindowProps) {
  const { t } = useI18n();
  const [currentDir, setCurrentDir] = useState('');
  const [listing, setListing] = useState<DesktopFilesListingDto | null>(null);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [quickLookPath, setQuickLookPath] = useState<string | null>(null);
  const [pos, setPos] = useState({ x: 32, y: 52 });
  const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(
    null,
  );

  const loadDirectory = useCallback(async (dir: string) => {
    try {
      const qs = dir ? `?dir=${encodeURIComponent(dir)}` : '';
      const res = await hubFetch(`/api/desktop/files${qs}`);
      if (!res.ok) return;
      const data = (await res.json()) as DesktopFilesListingDto;
      setListing(data);
      setCurrentDir(data.dir);
    } catch {
      // Keep last listing
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    void loadDirectory(currentDir);
  }, [open, currentDir, loadDirectory]);

  useEffect(() => {
    if (!open || !focused) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.code !== 'Space' || ev.repeat) return;
      const target = ev.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;
      if (!selectedPath) return;
      const entry = listing?.entries.find((e) => e.relPath === selectedPath);
      if (entry && entry.kind === 'file') {
        ev.preventDefault();
        setQuickLookPath((prev) => (prev === entry.relPath ? null : entry.relPath));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, focused, selectedPath, listing]);

  const handleDragStart = (ev: React.PointerEvent<HTMLDivElement>) => {
    if (ev.button !== 0) return;
    const target = ev.target as HTMLElement | null;
    if (target?.closest('button')) return;
    onFocus();
    dragRef.current = {
      startX: ev.clientX,
      startY: ev.clientY,
      origX: pos.x,
      origY: pos.y,
    };
    ev.currentTarget.setPointerCapture(ev.pointerId);
  };

  const handleDragMove = (ev: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    const nx = Math.max(8, Math.min(window.innerWidth - 360, drag.origX + (ev.clientX - drag.startX)));
    const ny = Math.max(40, Math.min(window.innerHeight - 160, drag.origY + (ev.clientY - drag.startY)));
    setPos({ x: nx, y: ny });
  };

  const handleDragEnd = () => {
    dragRef.current = null;
  };

  if (!open) return null;

  const parentDir = currentDir.includes('/')
    ? currentDir.slice(0, currentDir.lastIndexOf('/'))
    : '';
  const selectedEntry: DesktopFileEntryDto | undefined = listing?.entries.find(
    (e) => e.relPath === selectedPath,
  );

  const sidebarItems = [
    { dir: '', label: t('fusion.computer.filesWorkspace'), icon: HardDrive },
    { dir: 'downloads', label: t('fusion.computer.filesDownloads'), icon: Download },
    { dir: 'out', label: t('fusion.computer.filesOutputs'), icon: Package },
    { dir: '.desktop', label: t('fusion.computer.filesDesktopTheme'), icon: Palette },
  ];

  return (
    <>
      <section
        className="hi0-desk-files-win"
        data-focused={focused ? 'true' : 'false'}
        data-testid="desktop-files-window"
        style={{ left: `${pos.x}px`, top: `${pos.y}px` }}
        aria-label={t('fusion.computer.filesWindowTitle')}
        onPointerDown={onFocus}
      >
        <div
          className="hi0-desk-files__titlebar"
          onPointerDown={handleDragStart}
          onPointerMove={handleDragMove}
          onPointerUp={handleDragEnd}
        >
          <div className="hi0-desk-files__title-left">
            <FolderOpen size={14} aria-hidden="true" />
            <span>{t('fusion.computer.filesWindowTitle')}</span>
            <span className="hi0-desk-files__path-chip">
              /{currentDir ? `workspace/${currentDir}` : 'workspace'}
            </span>
          </div>
          <div className="hi0-desk-files__title-actions">
            {currentDir ? (
              <ChromeButton
                className="hi0-desk-files__ctrl-btn"
                title={t('fusion.computer.filesUp')}
                aria-label={t('fusion.computer.filesUp')}
                onClick={() => {
                  setSelectedPath(null);
                  setCurrentDir(parentDir);
                }}
              >
                <ChevronUp size={13} aria-hidden="true" />
              </ChromeButton>
            ) : null}
            {selectedEntry?.kind === 'file' ? (
              <ChromeButton
                className="hi0-desk-files__ctrl-btn"
                title={t('fusion.computer.filesQuickLook')}
                aria-label={t('fusion.computer.filesQuickLook')}
                onClick={() => setQuickLookPath(selectedEntry.relPath)}
              >
                <Eye size={13} aria-hidden="true" />
              </ChromeButton>
            ) : null}
            <ChromeButton
              className="hi0-desk-files__ctrl-btn"
              title={t('fusion.computer.reloadTheme')}
              aria-label={t('fusion.computer.reloadTheme')}
              onClick={() => void loadDirectory(currentDir)}
            >
              <RotateCw size={12} aria-hidden="true" />
            </ChromeButton>
            <ChromeButton
              className="hi0-desk-files__ctrl-btn"
              title={t('fusion.computer.collapseWindow')}
              aria-label={t('fusion.computer.collapseWindow')}
              data-testid="desktop-files-close"
              onClick={onClose}
            >
              <X size={13} aria-hidden="true" />
            </ChromeButton>
          </div>
        </div>

        <div className="hi0-desk-files__body">
          <aside className="hi0-desk-files__sidebar">
            {sidebarItems.map(({ dir, label, icon: Icon }) => (
              <ChromeButton
                key={dir || 'root'}
                className="hi0-desk-files__nav-item"
                data-active={currentDir === dir ? 'true' : 'false'}
                onClick={() => {
                  setSelectedPath(null);
                  setCurrentDir(dir);
                }}
              >
                <Icon size={14} aria-hidden="true" />
                <span>{label}</span>
              </ChromeButton>
            ))}

            {(listing?.linkedFolders.length ?? 0) > 0 ? (
              <div className="hi0-desk-files__sidebar-section">
                <span className="hi0-desk-files__sidebar-heading">
                  {t('fusion.computer.filesLinkedFolders')}
                </span>
                {listing!.linkedFolders.map((lf) => (
                  <ChromeButton
                    key={lf.id}
                    className="hi0-desk-files__nav-item"
                    data-active={currentDir === lf.relPath ? 'true' : 'false'}
                    onClick={() => {
                      setSelectedPath(null);
                      setCurrentDir(lf.relPath);
                    }}
                  >
                    <Link2 size={13} aria-hidden="true" />
                    <span>{lf.name}</span>
                  </ChromeButton>
                ))}
              </div>
            ) : null}
          </aside>

          <div className="hi0-desk-files__grid-wrap">
            {!listing || listing.entries.length === 0 ? (
              <div className="hi0-desk-files__empty">{t('fusion.computer.filesEmpty')}</div>
            ) : (
              <div className="hi0-desk-files__grid" role="grid">
                {listing.entries.map((entry) => {
                  const isSelected = selectedPath === entry.relPath;
                  return (
                    <ChromeButton
                      key={entry.relPath}
                      className="hi0-desk-files__card"
                      data-selected={isSelected ? 'true' : 'false'}
                      onClick={() => setSelectedPath(entry.relPath)}
                      onDoubleClick={() => {
                        if (entry.kind === 'dir') {
                          setSelectedPath(null);
                          setCurrentDir(entry.relPath);
                        } else {
                          setQuickLookPath(entry.relPath);
                        }
                      }}
                    >
                      <span className="hi0-desk-files__card-icon">
                        {entry.kind === 'dir' ? (
                          <FolderGlyph
                            iconRevision={iconRevision}
                            waylandReady={waylandReady}
                          />
                        ) : (
                          <FileText size={32} aria-hidden="true" />
                        )}
                      </span>
                      <span className="hi0-desk-files__card-name" title={entry.name}>
                        {entry.name}
                      </span>
                      <span className="hi0-desk-files__card-meta">
                        {entry.kind === 'dir'
                          ? t('fusion.computer.filesFolderKind')
                          : formatSize(entry.size)}
                      </span>
                    </ChromeButton>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </section>

      {quickLookPath ? (
        <Suspense fallback={null}>
          <LazySpaceQuickLookOverlay
            filePath={quickLookPath}
            zIndex={60}
            focused
            onClose={() => setQuickLookPath(null)}
          />
        </Suspense>
      ) : null}
    </>
  );
}
