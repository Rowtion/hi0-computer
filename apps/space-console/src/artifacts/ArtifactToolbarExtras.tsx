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
  Share2,
  Smartphone,
  Tablet,
  Trash2,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useI18n, useI18nNamespace } from '../i18n';
import { useCopyFeedback } from '../lib/clipboard';
import { ESCAPE_LAYER_PRIORITY, useEscapeLayer } from '../lib/escape-stack';
import { ChromeButton, Select, ToggleButton } from '../ui';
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
  viewport: ArtifactViewportPreset;
  onSelectViewport: (vp: ArtifactViewportPreset) => void;
  inspectorOpen: boolean;
  onToggleInspector: () => void;
  onOpenInspectorTab?: (tab: ArtifactInspectorTab) => void;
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
  viewport,
  onSelectViewport,
  inspectorOpen,
  onToggleInspector,
  onOpenInspectorTab,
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
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const latestVersion = versions[versions.length - 1]?.n ?? 1;
  const activeVersion = selectedVersion ?? latestVersion;
  const refCacheKey = `${artifactId}@${activeVersion}`;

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

  useEscapeLayer(
    menuOpen || versionMenuOpen,
    ESCAPE_LAYER_PRIORITY.ARTIFACT_INSPECTOR + 2,
    () => {
      setMenuOpen(false);
      setVersionMenuOpen(false);
      return true;
    },
  );

  useEffect(() => {
    if (!menuOpen && !versionMenuOpen) return;
    const onPointerDown = (ev: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(ev.target as Node)) {
        setMenuOpen(false);
        setVersionMenuOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [menuOpen, versionMenuOpen]);

  const openInspector = (tab: ArtifactInspectorTab) => {
    if (onOpenInspectorTab) {
      onOpenInspectorTab(tab);
    } else if (!inspectorOpen) {
      onToggleInspector();
    }
    setMenuOpen(false);
  };

  const fullViewerHref = getArtifactStandaloneUrl(artifactId);
  const shareableLink =
    typeof window !== 'undefined'
      ? new URL(fullViewerHref, window.location.origin).href
      : fullViewerHref;

  return (
    <div
      ref={wrapRef}
      className="hi0-art-toolbar"
      onPointerDown={(ev) => ev.stopPropagation()}
      onClick={(ev) => ev.stopPropagation()}
    >
      {versions.length > 1 ? (
        <div className="hi0-art-menu-wrap">
          <ChromeButton
            className="hi0-art-version-pill tabular-nums"
            data-open={versionMenuOpen ? 'true' : 'false'}
            title={t('artifact.versions')}
            aria-label={`${t('artifact.versions')} v${activeVersion}`}
            aria-expanded={versionMenuOpen}
            aria-haspopup="menu"
            onClick={() => {
              setMenuOpen(false);
              setVersionMenuOpen((v) => !v);
            }}
          >
            <span>{t('artifact.versionLabel', { version: activeVersion })}</span>
          </ChromeButton>
          {versionMenuOpen ? (
            <div
              className="hi0-art-menu-popover hi0-art-version-popover"
              data-align={menuAlign}
              role="menu"
              aria-label={t('artifact.versions')}
            >
              <div className="hi0-art-menu-section">
                <div className="hi0-art-menu-label">{t('artifact.versions')}</div>
                {[...versions].reverse().map((v) => {
                  const isLatest = v.n === latestVersion;
                  const checked = isLatest
                    ? selectedVersion === null || selectedVersion === v.n
                    : selectedVersion === v.n;
                  const baseLabel = isLatest
                    ? `v${v.n} · ${t('artifact.latest')}`
                    : v.label
                      ? `v${v.n} · ${v.label.slice(0, 22)}`
                      : `v${v.n}`;
                  return (
                    <ChromeButton
                      key={v.n}
                      role="menuitemradio"
                      aria-checked={checked}
                      className="hi0-art-menu-item"
                      data-active={checked ? 'true' : 'false'}
                      title={v.label || `v${v.n}`}
                      onClick={() => {
                        onSelectVersion(isLatest ? null : v.n);
                        setVersionMenuOpen(false);
                      }}
                    >
                      <span className="tabular-nums">{baseLabel}</span>
                    </ChromeButton>
                  );
                })}
              </div>
              <div className="hi0-art-menu-divider" />
              <div className="hi0-art-menu-section">
                <ChromeButton
                  role="menuitem"
                  className="hi0-art-menu-item"
                  onClick={() => {
                    setVersionMenuOpen(false);
                    openInspector('diff');
                  }}
                >
                  <GitCompare size={14} aria-hidden="true" />
                  <span>{t('artifact.tabs.diff')}</span>
                </ChromeButton>
              </div>
            </div>
          ) : null}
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
          aria-label={compact ? (annotateMode ? t('artifact.annotateActive') : t('artifact.annotate')) : undefined}
          title={annotateMode ? t('artifact.annotateActive') : t('artifact.annotate')}
          onClick={onToggleAnnotate}
        >
          <Crosshair size={13} aria-hidden="true" />
          {!compact ? <span>{t('artifact.annotate')}</span> : null}
        </ToggleButton>
      ) : null}

      <div className="hi0-art-menu-wrap">
        <ChromeButton
          className="hi0-art-menu-trigger"
          data-open={menuOpen ? 'true' : 'false'}
          aria-label={t('artifact.more')}
          aria-expanded={menuOpen}
          aria-haspopup="menu"
          title={t('artifact.more')}
          onClick={() => {
            setVersionMenuOpen(false);
            setMenuOpen((v) => !v);
          }}
        >
          <MoreHorizontal size={15} aria-hidden="true" />
        </ChromeButton>

        {menuOpen ? (
          <div
            className="hi0-art-menu-popover"
            data-align={menuAlign}
            role="menu"
            aria-label={t('artifact.more')}
          >
            <div className="hi0-art-menu-section">
              {onToggleDesktopPin ? (
                <ChromeButton
                  role="menuitem"
                  className="hi0-art-menu-item"
                  data-active={desktopPinned ? 'true' : 'false'}
                  data-action="artifact-toggle-desktop-pin"
                  onClick={() => {
                    setMenuOpen(false);
                    onToggleDesktopPin();
                  }}
                >
                  {desktopPinned ? (
                    <PinOff size={14} aria-hidden="true" />
                  ) : (
                    <Pin size={14} aria-hidden="true" />
                  )}
                  <span>
                    {desktopPinned
                      ? t('artifact.unpinFromDesktop')
                      : t('artifact.pinToDesktop')}
                  </span>
                </ChromeButton>
              ) : null}
              <ChromeButton
                role="menuitem"
                className="hi0-art-menu-item"
                data-active={lanShared ? 'true' : 'false'}
                onClick={() => {
                  setMenuOpen(false);
                  onOpenLanShare();
                }}
              >
                <Share2 size={14} aria-hidden="true" />
                <span>{t('artifact.share')}</span>
              </ChromeButton>
              {previewUrl ? (
                <a
                  role="menuitem"
                  className="hi0-art-menu-item"
                  href={previewUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={() => setMenuOpen(false)}
                >
                  <ExternalLink size={14} aria-hidden="true" />
                  <span>{t('artifact.openRawPage')}</span>
                </a>
              ) : (
                <a
                  role="menuitem"
                  className="hi0-art-menu-item"
                  href={fullViewerHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={() => setMenuOpen(false)}
                >
                  <ExternalLink size={14} aria-hidden="true" />
                  <span>{t('artifact.openFullViewer')}</span>
                </a>
              )}
              <ChromeButton
                role="menuitem"
                className="hi0-art-menu-item"
                onClick={() => {
                  void copyLink(shareableLink);
                }}
              >
                {linkCopied ? (
                  <Check size={14} aria-hidden="true" />
                ) : (
                  <Link2 size={14} aria-hidden="true" />
                )}
                <span>{linkCopied ? t('artifact.linkCopied') : t('artifact.copyLink')}</span>
              </ChromeButton>
            </div>

            {versions.length > 1 ? (
              <>
                <div className="hi0-art-menu-divider" />
                <div className="hi0-art-menu-section">
                  <div className="hi0-art-menu-label">{t('artifact.versions')}</div>
                  <Select
                    label={t('artifact.versions')}
                    hideLabel
                    size="sm"
                    className="hi0-art-version-select hi0-art-menu-select"
                    value={selectedVersion !== null ? String(selectedVersion) : ''}
                    onValueChange={(val) => {
                      onSelectVersion(val ? Number(val) : null);
                    }}
                    options={[
                      { value: '', label: `${t('artifact.latest')} (v${latestVersion})` },
                      ...[...versions].reverse().map((v) => ({
                        value: String(v.n),
                        label: v.label ? `v${v.n} · ${v.label.slice(0, 24)}` : `v${v.n}`,
                      })),
                    ]}
                  />
                </div>
              </>
            ) : null}

            {!compact ? (
              <>
                <div className="hi0-art-menu-divider" />
                <div className="hi0-art-menu-section">
                  <div className="hi0-art-menu-label">{t('artifact.menu.viewport')}</div>
                  <div className="hi0-art-viewport-group hi0-art-viewport-group--menu" role="group">
                    <ChromeButton
                      className="hi0-art-vp-btn"
                      data-active={viewport === 'full' ? 'true' : 'false'}
                      title={t('artifact.viewport.full')}
                      aria-label={t('artifact.viewport.full')}
                      onClick={() => onSelectViewport('full')}
                    >
                      <Maximize2 size={12.5} aria-hidden="true" />
                    </ChromeButton>
                    <ChromeButton
                      className="hi0-art-vp-btn"
                      data-active={viewport === 1280 ? 'true' : 'false'}
                      title={t('artifact.viewport.desktop')}
                      aria-label={t('artifact.viewport.desktop')}
                      onClick={() => onSelectViewport(1280)}
                    >
                      <Monitor size={12.5} aria-hidden="true" />
                    </ChromeButton>
                    <ChromeButton
                      className="hi0-art-vp-btn"
                      data-active={viewport === 768 ? 'true' : 'false'}
                      title={t('artifact.viewport.tablet')}
                      aria-label={t('artifact.viewport.tablet')}
                      onClick={() => onSelectViewport(768)}
                    >
                      <Tablet size={12.5} aria-hidden="true" />
                    </ChromeButton>
                    <ChromeButton
                      className="hi0-art-vp-btn"
                      data-active={viewport === 400 ? 'true' : 'false'}
                      title={t('artifact.viewport.mobile')}
                      aria-label={t('artifact.viewport.mobile')}
                      onClick={() => onSelectViewport(400)}
                    >
                      <Smartphone size={12.5} aria-hidden="true" />
                    </ChromeButton>
                  </div>
                </div>
              </>
            ) : null}

            <div className="hi0-art-menu-divider" />

            <div className="hi0-art-menu-section">
              <ChromeButton
                role="menuitem"
                className="hi0-art-menu-item"
                onClick={() => openInspector('source')}
              >
                <Code2 size={14} aria-hidden="true" />
                <span>{t('artifact.tabs.source')}</span>
              </ChromeButton>
              {versions.length > 1 ? (
                <ChromeButton
                  role="menuitem"
                  className="hi0-art-menu-item"
                  onClick={() => openInspector('diff')}
                >
                  <GitCompare size={14} aria-hidden="true" />
                  <span>{t('artifact.tabs.diff')}</span>
                </ChromeButton>
              ) : null}
              {hasDbCapability ? (
                <ChromeButton
                  role="menuitem"
                  className="hi0-art-menu-item"
                  onClick={() => openInspector('db')}
                >
                  <Database size={14} aria-hidden="true" />
                  <span>{t('artifact.tabs.db')}</span>
                </ChromeButton>
              ) : null}
            </div>

            <div className="hi0-art-menu-divider" />

            <div className="hi0-art-menu-section">
              <div className="hi0-art-menu-label">{t('artifact.menu.export')}</div>
              <div className="hi0-art-export-strip">
                <a
                  role="menuitem"
                  className="hi0-art-export-chip"
                  href={getArtifactExportUrl(artifactId, 'html', selectedVersion)}
                  download
                  title={t('artifact.exportHtml')}
                  onClick={() => setMenuOpen(false)}
                >
                  <FileCode2 size={13} aria-hidden="true" />
                  <span>HTML</span>
                </a>
                <a
                  role="menuitem"
                  className="hi0-art-export-chip"
                  href={getArtifactExportUrl(artifactId, 'zip', selectedVersion)}
                  download
                  title={t('artifact.exportZip')}
                  onClick={() => setMenuOpen(false)}
                >
                  <FileArchive size={13} aria-hidden="true" />
                  <span>ZIP</span>
                </a>
                <a
                  role="menuitem"
                  className="hi0-art-export-chip"
                  data-action="artifact-export-agent-md"
                  href={getArtifactReferenceDownloadUrl(artifactId, selectedVersion)}
                  download
                  title={t('artifact.exportAgentMd')}
                  onClick={() => setMenuOpen(false)}
                >
                  <Bot size={13} aria-hidden="true" />
                  <span>agent.md</span>
                </a>
              </div>
            </div>

            {onDelete || onDuplicate || onToggleArchive || (!onToggleDesktopPin && onTogglePin) ? (
              <>
                <div className="hi0-art-menu-divider" />
                <div className="hi0-art-menu-section">
                  {!onToggleDesktopPin && onTogglePin ? (
                    <ChromeButton
                      role="menuitem"
                      className="hi0-art-menu-item"
                      data-active={pinned ? 'true' : 'false'}
                      data-action="artifact-toggle-pin"
                      onClick={() => {
                        setMenuOpen(false);
                        onTogglePin();
                      }}
                    >
                      {pinned ? (
                        <PinOff size={14} aria-hidden="true" />
                      ) : (
                        <Pin size={14} aria-hidden="true" />
                      )}
                      <span>
                        {pinned ? t('artifact.unpinFromDesktop') : t('artifact.pinToDesktop')}
                      </span>
                    </ChromeButton>
                  ) : null}
                  {onDuplicate ? (
                    <ChromeButton
                      role="menuitem"
                      className="hi0-art-menu-item"
                      data-action="artifact-duplicate"
                      onClick={() => {
                        setMenuOpen(false);
                        onDuplicate();
                      }}
                    >
                      <Copy size={14} aria-hidden="true" />
                      <span>{t('artifact.gallery.duplicate')}</span>
                    </ChromeButton>
                  ) : null}
                  {onToggleArchive ? (
                    <ChromeButton
                      role="menuitem"
                      className="hi0-art-menu-item"
                      data-action={archived ? 'artifact-unarchive' : 'artifact-archive'}
                      onClick={() => {
                        setMenuOpen(false);
                        onToggleArchive();
                      }}
                    >
                      {archived ? (
                        <ArchiveRestore size={14} aria-hidden="true" />
                      ) : (
                        <Archive size={14} aria-hidden="true" />
                      )}
                      <span>
                        {archived ? t('artifact.gallery.unarchive') : t('artifact.gallery.archive')}
                      </span>
                    </ChromeButton>
                  ) : null}
                  {onDelete ? (
                    <ChromeButton
                      role="menuitem"
                      className="hi0-art-menu-item hi0-art-menu-item--danger"
                      data-action="artifact-delete"
                      onClick={() => {
                        setMenuOpen(false);
                        onDelete();
                      }}
                    >
                      <Trash2 size={14} aria-hidden="true" />
                      <span>{t('artifact.deleteArtifact')}</span>
                    </ChromeButton>
                  ) : null}
                </div>
              </>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
