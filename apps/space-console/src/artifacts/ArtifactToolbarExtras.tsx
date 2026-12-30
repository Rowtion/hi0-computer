import {
  Archive,
  ArchiveRestore,
  Bot,
  Check,
  Code2,
  Copy,
  Crosshair,
  Database,
  ExternalLink,
  FileArchive,
  FileCode2,
  GitCompare,
  Link2,
  Maximize2,
  Monitor,
  MoreHorizontal,
  Pin,
  PinOff,
  RotateCcw,
  Share2,
  Smartphone,
  Tablet,
  Trash2,
} from 'lucide-react';
import { useEffect, useRef, useState, type MutableRefObject } from 'react';
import { useSystemWindowEscapeLayer } from '../components/SystemWindow';
import { useI18n, useI18nNamespace } from '../i18n';
import { useCopyFeedback } from '../lib/clipboard';
import { ESCAPE_LAYER_PRIORITY } from '../lib/escape-stack';
import { ChromeButton, DropdownMenu, ToggleButton } from '../ui';
import {
  fetchArtifactReference,
  getArtifactExportUrl,
  getArtifactReferenceDownloadUrl,
  getArtifactStandaloneUrl,
  type ArtifactVersionSummary,
  type ArtifactViewportPreset,
} from './artifact-api';
import type { ArtifactInspectorTab } from './ArtifactInspectorDrawer';
import './artifact-shell.css';

export interface ArtifactToolbarExtrasProps {
  artifactId: string;
  versions: readonly ArtifactVersionSummary[];
  selectedVersion: number | null;
  onSelectVersion: (version: number | null) => void;
  onRestoreVersion?: (version: number) => void | Promise<boolean>;
  restoringVersion?: boolean;
  viewport: ArtifactViewportPreset;
  onSelectViewport: (vp: ArtifactViewportPreset) => void;
  inspectorOpen: boolean;
  onToggleInspector: () => void;
  onOpenInspectorTab?: (tab: ArtifactInspectorTab) => void;
  inspectorTriggerRef?: MutableRefObject<HTMLElement | null>;
  annotateMode: boolean;
  onToggleAnnotate: () => void;
  lanShared?: boolean;
  onOpenLanShare: () => void;
  previewUrl?: string | null;
  hasDbCapability?: boolean;
  desktopPinned?: boolean;
  onToggleDesktopPin?: () => void;
  pinned?: boolean;
  onTogglePin?: () => void;
  archived?: boolean;
  onDuplicate?: () => void;
  onToggleArchive?: () => void;
  onDelete?: () => void;
  compact?: boolean;
  hideAnnotate?: boolean;
  menuAlign?: 'left' | 'right';
}

export function ArtifactToolbarExtras({
  artifactId,
  versions,
  selectedVersion,
  onSelectVersion,
  onRestoreVersion,
  restoringVersion = false,
  viewport,
  onSelectViewport,
  inspectorOpen,
  onToggleInspector,
  onOpenInspectorTab,
  inspectorTriggerRef,
  annotateMode,
  onToggleAnnotate,
  lanShared = false,
  onOpenLanShare,
  previewUrl,
  hasDbCapability = false,
  desktopPinned = false,
  onToggleDesktopPin,
  pinned = false,
  onTogglePin,
  archived = false,
  onDuplicate,
  onToggleArchive,
  onDelete,
  compact = false,
  hideAnnotate = false,
  menuAlign = 'right',
}: ArtifactToolbarExtrasProps) {
  const { t } = useI18n();
  useI18nNamespace('artifacts');
  const [menuOpen, setMenuOpen] = useState(false);
  const [versionMenuOpen, setVersionMenuOpen] = useState(false);
  const { copied: linkCopied, copy: copyLink } = useCopyFeedback(1600, {
    announceMessage: () => t('artifact.linkCopied'),
  });
  const { copied: agentRefCopied, copy: copyAgentRef } = useCopyFeedback(1800, {
    announceMessage: () => t('artifact.copiedForAgent'),
  });
  const cachedAgentRef = useRef<{ key: string; markdown: string } | null>(null);
  const versionTriggerRef = useRef<HTMLButtonElement | null>(null);
  const menuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const versionContentRef = useRef<HTMLDivElement | null>(null);
  const menuContentRef = useRef<HTMLDivElement | null>(null);
  const latestVersion = versions[versions.length - 1]?.n ?? 1;
  const activeVersion = selectedVersion ?? latestVersion;
  const isHistoricalVersion =
    selectedVersion !== null && selectedVersion !== latestVersion;
  const refCacheKey = `${artifactId}@${activeVersion}`;
  const contentAlign = menuAlign === 'left' ? 'start' : 'end';

  // Quietly prefetch agent.md so clicking "Copy for Agent" copies synchronously inside the user gesture
  useEffect(() => {
    let cancelled = false;
    void fetchArtifactReference(artifactId, selectedVersion).then((res) => {
      if (!cancelled && res.ok && res.markdown) {
        cachedAgentRef.current = { key: refCacheKey, markdown: res.markdown };
      }
    });
    return () => {
      cancelled = true;
    };
  }, [artifactId, refCacheKey, selectedVersion]);

  const handleCopyForAgent = () => {
    const cached = cachedAgentRef.current;
    if (cached && cached.key === refCacheKey) {
      void copyAgentRef(cached.markdown);
      return;
    }
    void fetchArtifactReference(artifactId, selectedVersion).then((res) => {
      if (res.ok && res.markdown) {
        cachedAgentRef.current = { key: refCacheKey, markdown: res.markdown };
        void copyAgentRef(res.markdown);
      }
    });
  };

  useSystemWindowEscapeLayer(
    menuOpen || versionMenuOpen,
    ESCAPE_LAYER_PRIORITY.ARTIFACT_INSPECTOR + 2,
    () => {
      const returnTarget = versionMenuOpen ? versionTriggerRef.current : menuTriggerRef.current;
      setMenuOpen(false);
      setVersionMenuOpen(false);
      returnTarget?.focus({ preventScroll: true });
      return true;
    },
  );

  // Dismiss open toolbar menus on pointerup outside the menu/triggers (WCAG 2.2 SC 2.5.2)
  // rather than on pointerdown, so accidental down-events can be aborted or released inside.
  useEffect(() => {
    if (!menuOpen && !versionMenuOpen) return;
    const onPointerUp = (ev: PointerEvent) => {
      const target = ev.target as Node | null;
      if (!target) return;
      const isInside = (el: HTMLElement | null) => Boolean(el && el.contains(target));
      if (
        isInside(menuContentRef.current) ||
        isInside(versionContentRef.current) ||
        isInside(menuTriggerRef.current) ||
        isInside(versionTriggerRef.current)
      ) {
        return;
      }
      setMenuOpen(false);
      setVersionMenuOpen(false);
    };
    window.addEventListener('pointerup', onPointerUp, true);
    return () => {
      window.removeEventListener('pointerup', onPointerUp, true);
    };
  }, [menuOpen, versionMenuOpen]);

  const openInspector = (tab: ArtifactInspectorTab, source: 'menu' | 'version' = 'menu') => {
    const triggerEl = source === 'version' ? versionTriggerRef.current : menuTriggerRef.current;
    if (inspectorTriggerRef) {
      inspectorTriggerRef.current = triggerEl;
    }
    triggerEl?.focus({ preventScroll: true });
    if (onOpenInspectorTab) {
      onOpenInspectorTab(tab);
    } else if (!inspectorOpen) {
      onToggleInspector();
    }
    setMenuOpen(false);
    setVersionMenuOpen(false);
  };

  const handleSelectVersionValue = (val: string) => {
    const versionNum = Number(val);
    if (!Number.isFinite(versionNum)) return;
    onSelectVersion(versionNum === latestVersion ? null : versionNum);
  };

  const renderVersionRadioItems = () =>
    [...versions].reverse().map((v) => {
      const isLatest = v.n === latestVersion;
      const baseLabel = isLatest
        ? `v${v.n} · ${t('artifact.latest')}`
        : v.label
          ? `v${v.n} · ${v.label.slice(0, 22)}`
          : `v${v.n}`;
      return (
        <DropdownMenu.RadioItem
          key={v.n}
          value={String(v.n)}
          className="hi0-art-menu-item"
          title={v.label || `v${v.n}`}
        >
          <span className="hi0-art-menu-item__label tabular-nums">{baseLabel}</span>
          <DropdownMenu.ItemIndicator className="hi0-art-menu-indicator" aria-hidden="true">
            <Check size={13} />
          </DropdownMenu.ItemIndicator>
        </DropdownMenu.RadioItem>
      );
    });

  const fullViewerHref = getArtifactStandaloneUrl(artifactId);
  const shareableLink =
    typeof window !== 'undefined'
      ? new URL(fullViewerHref, window.location.origin).href
      : fullViewerHref;

  const versionMenuContent = (
    <DropdownMenu.Content
      ref={versionContentRef}
      className="hi0-art-menu-popover hi0-art-version-popover arc-ui"
      aria-label={t('artifact.versions')}
      side="bottom"
      align={contentAlign}
      sideOffset={6}
      collisionPadding={10}
      onPointerDown={(ev) => ev.stopPropagation()}
      onClick={(ev) => ev.stopPropagation()}
      onPointerDownOutside={(ev) => ev.preventDefault()}
    >
      <DropdownMenu.Group className="hi0-art-menu-section">
        <DropdownMenu.Label className="hi0-art-menu-label">
          {t('artifact.versions')}
        </DropdownMenu.Label>
        <DropdownMenu.RadioGroup
          value={String(activeVersion)}
          onValueChange={handleSelectVersionValue}
        >
          {renderVersionRadioItems()}
        </DropdownMenu.RadioGroup>
      </DropdownMenu.Group>
      <DropdownMenu.Separator className="hi0-art-menu-divider" />
      <DropdownMenu.Group className="hi0-art-menu-section">
        {isHistoricalVersion && selectedVersion !== null && onRestoreVersion ? (
          <DropdownMenu.Item
            className="hi0-art-menu-item tabular-nums"
            data-action="artifact-restore-version"
            disabled={restoringVersion}
            onSelect={() => {
              void onRestoreVersion(selectedVersion);
            }}
          >
            <RotateCcw size={14} aria-hidden="true" />
            <span>
              {restoringVersion
                ? t('artifact.history.restoring')
                : t('artifact.history.restoreVersion', { version: selectedVersion })}
            </span>
          </DropdownMenu.Item>
        ) : null}
        <DropdownMenu.Item
          className="hi0-art-menu-item"
          onSelect={() => openInspector('diff', 'version')}
        >
          <GitCompare size={14} aria-hidden="true" />
          <span>{t('artifact.tabs.diff')}</span>
        </DropdownMenu.Item>
      </DropdownMenu.Group>
    </DropdownMenu.Content>
  );

  const overflowMenuContent = (
    <DropdownMenu.Content
      ref={menuContentRef}
      className="hi0-art-menu-popover arc-ui"
      aria-label={t('artifact.more')}
      side="bottom"
      align={contentAlign}
      sideOffset={6}
      collisionPadding={10}
      onPointerDown={(ev) => ev.stopPropagation()}
      onClick={(ev) => ev.stopPropagation()}
      onPointerDownOutside={(ev) => ev.preventDefault()}
    >
      <DropdownMenu.Group className="hi0-art-menu-section">
        {onToggleDesktopPin ? (
          <DropdownMenu.Item
            className="hi0-art-menu-item"
            data-active={desktopPinned ? 'true' : 'false'}
            data-action="artifact-toggle-desktop-pin"
            onSelect={() => onToggleDesktopPin()}
          >
            {desktopPinned ? (
              <PinOff size={14} aria-hidden="true" />
            ) : (
              <Pin size={14} aria-hidden="true" />
            )}
            <span>
              {desktopPinned ? t('artifact.unpinFromDesktop') : t('artifact.pinToDesktop')}
            </span>
          </DropdownMenu.Item>
        ) : null}
        <DropdownMenu.Item
          className="hi0-art-menu-item"
          data-active={lanShared ? 'true' : 'false'}
          onSelect={() => {
            menuTriggerRef.current?.focus({ preventScroll: true });
            onOpenLanShare();
          }}
        >
          <Share2 size={14} aria-hidden="true" />
          <span>{t('artifact.share')}</span>
        </DropdownMenu.Item>
        {previewUrl ? (
          <DropdownMenu.Item asChild className="hi0-art-menu-item">
            <a href={previewUrl} target="_blank" rel="noopener noreferrer">
              <ExternalLink size={14} aria-hidden="true" />
              <span>{t('artifact.openRawPage')}</span>
            </a>
          </DropdownMenu.Item>
        ) : (
          <DropdownMenu.Item asChild className="hi0-art-menu-item">
            <a href={fullViewerHref} target="_blank" rel="noopener noreferrer">
              <ExternalLink size={14} aria-hidden="true" />
              <span>{t('artifact.openFullViewer')}</span>
            </a>
          </DropdownMenu.Item>
        )}
        <DropdownMenu.Item
          className="hi0-art-menu-item"
          onSelect={(ev) => {
            ev.preventDefault();
            void copyLink(shareableLink);
          }}
        >
          {linkCopied ? (
            <Check size={14} aria-hidden="true" />
          ) : (
            <Link2 size={14} aria-hidden="true" />
          )}
          <span>{linkCopied ? t('artifact.linkCopied') : t('artifact.copyLink')}</span>
        </DropdownMenu.Item>
      </DropdownMenu.Group>

      {!compact ? (
        <>
          <DropdownMenu.Separator className="hi0-art-menu-divider" />
          <DropdownMenu.Group className="hi0-art-menu-section">
            <DropdownMenu.Label className="hi0-art-menu-label">
              {t('artifact.menu.viewport')}
            </DropdownMenu.Label>
            <DropdownMenu.RadioGroup
              value={String(viewport)}
              onValueChange={(val) =>
                onSelectViewport(
                  val === 'full' ? 'full' : (Number(val) as ArtifactViewportPreset),
                )
              }
            >
              <DropdownMenu.RadioItem value="full" className="hi0-art-menu-item">
                <Maximize2 size={13} aria-hidden="true" />
                <span className="hi0-art-menu-item__label">{t('artifact.viewport.full')}</span>
                <DropdownMenu.ItemIndicator className="hi0-art-menu-indicator" aria-hidden="true">
                  <Check size={13} />
                </DropdownMenu.ItemIndicator>
              </DropdownMenu.RadioItem>
              <DropdownMenu.RadioItem value="1280" className="hi0-art-menu-item">
                <Monitor size={13} aria-hidden="true" />
                <span className="hi0-art-menu-item__label">{t('artifact.viewport.desktop')}</span>
                <DropdownMenu.ItemIndicator className="hi0-art-menu-indicator" aria-hidden="true">
                  <Check size={13} />
                </DropdownMenu.ItemIndicator>
              </DropdownMenu.RadioItem>
              <DropdownMenu.RadioItem value="768" className="hi0-art-menu-item">
                <Tablet size={13} aria-hidden="true" />
                <span className="hi0-art-menu-item__label">{t('artifact.viewport.tablet')}</span>
                <DropdownMenu.ItemIndicator className="hi0-art-menu-indicator" aria-hidden="true">
                  <Check size={13} />
                </DropdownMenu.ItemIndicator>
              </DropdownMenu.RadioItem>
              <DropdownMenu.RadioItem value="400" className="hi0-art-menu-item">
                <Smartphone size={13} aria-hidden="true" />
                <span className="hi0-art-menu-item__label">{t('artifact.viewport.mobile')}</span>
                <DropdownMenu.ItemIndicator className="hi0-art-menu-indicator" aria-hidden="true">
                  <Check size={13} />
                </DropdownMenu.ItemIndicator>
              </DropdownMenu.RadioItem>
            </DropdownMenu.RadioGroup>
          </DropdownMenu.Group>
        </>
      ) : null}

      <DropdownMenu.Separator className="hi0-art-menu-divider" />

      <DropdownMenu.Group className="hi0-art-menu-section">
        <DropdownMenu.Item
          className="hi0-art-menu-item"
          onSelect={() => openInspector('source')}
        >
          <Code2 size={14} aria-hidden="true" />
          <span>{t('artifact.tabs.source')}</span>
        </DropdownMenu.Item>
        {hasDbCapability ? (
          <DropdownMenu.Item
            className="hi0-art-menu-item"
            onSelect={() => openInspector('db')}
          >
            <Database size={14} aria-hidden="true" />
            <span>{t('artifact.tabs.db')}</span>
          </DropdownMenu.Item>
        ) : null}
      </DropdownMenu.Group>

      <DropdownMenu.Separator className="hi0-art-menu-divider" />

      <DropdownMenu.Group className="hi0-art-menu-section">
        <DropdownMenu.Label className="hi0-art-menu-label">
          {t('artifact.menu.export')}
        </DropdownMenu.Label>
        <div className="hi0-art-export-strip">
          <DropdownMenu.Item asChild className="hi0-art-export-chip">
            <a
              href={getArtifactExportUrl(artifactId, 'html', selectedVersion)}
              download
              title={t('artifact.exportHtml')}
            >
              <FileCode2 size={13} aria-hidden="true" />
              <span>HTML</span>
            </a>
          </DropdownMenu.Item>
          <DropdownMenu.Item asChild className="hi0-art-export-chip">
            <a
              href={getArtifactExportUrl(artifactId, 'zip', selectedVersion)}
              download
              title={t('artifact.exportZip')}
            >
              <FileArchive size={13} aria-hidden="true" />
              <span>ZIP</span>
            </a>
          </DropdownMenu.Item>
          <DropdownMenu.Item asChild className="hi0-art-export-chip">
            <a
              data-action="artifact-export-agent-md"
              href={getArtifactReferenceDownloadUrl(artifactId, selectedVersion)}
              download
              title={t('artifact.exportAgentMd')}
            >
              <Bot size={13} aria-hidden="true" />
              <span>agent.md</span>
            </a>
          </DropdownMenu.Item>
        </div>
      </DropdownMenu.Group>

      {onDelete || onDuplicate || onToggleArchive || (!onToggleDesktopPin && onTogglePin) ? (
        <>
          <DropdownMenu.Separator className="hi0-art-menu-divider" />
          <DropdownMenu.Group className="hi0-art-menu-section">
            {!onToggleDesktopPin && onTogglePin ? (
              <DropdownMenu.Item
                className="hi0-art-menu-item"
                data-active={pinned ? 'true' : 'false'}
                data-action="artifact-toggle-pin"
                onSelect={() => onTogglePin()}
              >
                {pinned ? (
                  <PinOff size={14} aria-hidden="true" />
                ) : (
                  <Pin size={14} aria-hidden="true" />
                )}
                <span>
                  {pinned ? t('artifact.unpinFromDesktop') : t('artifact.pinToDesktop')}
                </span>
              </DropdownMenu.Item>
            ) : null}
            {onDuplicate ? (
              <DropdownMenu.Item
                className="hi0-art-menu-item"
                data-action="artifact-duplicate"
                onSelect={() => onDuplicate()}
              >
                <Copy size={14} aria-hidden="true" />
                <span>{t('artifact.gallery.duplicate')}</span>
              </DropdownMenu.Item>
            ) : null}
            {onToggleArchive ? (
              <DropdownMenu.Item
                className="hi0-art-menu-item"
                data-action={archived ? 'artifact-unarchive' : 'artifact-archive'}
                onSelect={() => onToggleArchive()}
              >
                {archived ? (
                  <ArchiveRestore size={14} aria-hidden="true" />
                ) : (
                  <Archive size={14} aria-hidden="true" />
                )}
                <span>
                  {archived ? t('artifact.gallery.unarchive') : t('artifact.gallery.archive')}
                </span>
              </DropdownMenu.Item>
            ) : null}
            {onDelete ? (
              <DropdownMenu.Item
                className="hi0-art-menu-item hi0-art-menu-item--danger"
                data-action="artifact-delete"
                onSelect={() => onDelete()}
              >
                <Trash2 size={14} aria-hidden="true" />
                <span>{t('artifact.deleteArtifact')}</span>
              </DropdownMenu.Item>
            ) : null}
          </DropdownMenu.Group>
        </>
      ) : null}
    </DropdownMenu.Content>
  );

  return (
    <div
      className="hi0-art-toolbar"
      onPointerDown={(ev) => ev.stopPropagation()}
      onClick={(ev) => ev.stopPropagation()}
    >
      {versions.length > 1 ? (
        <div className="hi0-art-menu-wrap">
          <DropdownMenu.Root
            open={versionMenuOpen}
            onOpenChange={(next) => {
              if (next) setMenuOpen(false);
              setVersionMenuOpen(next);
            }}
            modal={false}
          >
            <DropdownMenu.Trigger asChild>
              <ChromeButton
                ref={versionTriggerRef}
                className="hi0-art-version-pill tabular-nums"
                data-open={versionMenuOpen ? 'true' : 'false'}
                data-historical={isHistoricalVersion ? 'true' : undefined}
                title={t('artifact.versions')}
                aria-label={`${t('artifact.versions')} v${activeVersion}`}
                onPointerDown={(ev) => ev.stopPropagation()}
                onClick={(ev) => ev.stopPropagation()}
              >
                <span>{t('artifact.versionLabel', { version: activeVersion })}</span>
              </ChromeButton>
            </DropdownMenu.Trigger>
            {typeof document === 'undefined' || !document.body ? (
              versionMenuContent
            ) : (
              <DropdownMenu.Portal>{versionMenuContent}</DropdownMenu.Portal>
            )}
          </DropdownMenu.Root>
        </div>
      ) : null}

      <ChromeButton
        className="hi0-art-icon-btn"
        data-action="artifact-copy-agent-ref"
        data-active={agentRefCopied ? 'true' : 'false'}
        title={t('artifact.copyForAgentTitle')}
        aria-label={
          compact
            ? agentRefCopied
              ? t('artifact.copiedForAgent')
              : t('artifact.copyForAgent')
            : undefined
        }
        onClick={handleCopyForAgent}
      >
        {agentRefCopied ? (
          <Check size={13} aria-hidden="true" />
        ) : (
          <Bot size={13} aria-hidden="true" />
        )}
        {!compact ? (
          <span>{agentRefCopied ? t('artifact.copiedForAgent') : t('artifact.copyForAgent')}</span>
        ) : null}
      </ChromeButton>

      {!hideAnnotate ? (
        <ToggleButton
          pressed={annotateMode}
          className="hi0-art-icon-btn"
          data-active={annotateMode ? 'true' : 'false'}
          aria-label={
            compact ? (annotateMode ? t('artifact.annotateActive') : t('artifact.annotate')) : undefined
          }
          title={annotateMode ? t('artifact.annotateActive') : t('artifact.annotate')}
          onClick={onToggleAnnotate}
        >
          <Crosshair size={13} aria-hidden="true" />
          {!compact ? <span>{t('artifact.annotate')}</span> : null}
        </ToggleButton>
      ) : null}

      <div className="hi0-art-menu-wrap">
        <DropdownMenu.Root
          open={menuOpen}
          onOpenChange={(next) => {
            if (next) setVersionMenuOpen(false);
            setMenuOpen(next);
          }}
          modal={false}
        >
          <DropdownMenu.Trigger asChild>
            <ChromeButton
              ref={menuTriggerRef}
              className="hi0-art-menu-trigger"
              data-open={menuOpen ? 'true' : 'false'}
              aria-label={t('artifact.more')}
              title={t('artifact.more')}
              onPointerDown={(ev) => ev.stopPropagation()}
              onClick={(ev) => ev.stopPropagation()}
            >
              <MoreHorizontal size={15} aria-hidden="true" />
            </ChromeButton>
          </DropdownMenu.Trigger>
          {typeof document === 'undefined' || !document.body ? (
            overflowMenuContent
          ) : (
            <DropdownMenu.Portal>{overflowMenuContent}</DropdownMenu.Portal>
          )}
        </DropdownMenu.Root>
      </div>
    </div>
  );
}
