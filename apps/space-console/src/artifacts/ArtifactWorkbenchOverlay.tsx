import { Layers, X } from 'lucide-react';
import { m, useReducedMotion } from 'motion/react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useI18n, useI18nNamespace } from '../i18n';
import { ESCAPE_LAYER_PRIORITY, hasHigherEscapeLayer, useEscapeLayer } from '../lib/escape-stack';
import { ChromeButton, Input } from '../ui';
import {
  ARTIFACT_IFRAME_ALLOW,
  deleteArtifactById,
  duplicateArtifactById,
  getArtifactIframeSandbox,
  isDedicatedArtifactSubdomainUrl,
  patchArtifactMeta,
} from './artifact-api';
import { ArtifactDeleteConfirmDialog } from './ArtifactDeleteConfirmDialog';
import {
  notifyArtifactsChanged,
  patchArtifactMetaLocally,
  patchArtifactPinnedLocally,
  removeArtifactLocally,
  upsertArtifactLocally,
} from './artifacts-list-store';
import {
  patchDesktopCustomization,
  useDesktopCustomization,
} from '../managed-agent/useDesktopCustomization';
import { ArtifactInspectorDrawer } from './ArtifactInspectorDrawer';
import { ArtifactLanShareDialog } from './ArtifactLanShareDialog';
import { ArtifactToolbarExtras } from './ArtifactToolbarExtras';
import { useArtifactHostSession } from './useArtifactHostSession';
import './artifact-shell.css';

export interface ArtifactWorkbenchOverlayProps {
  artifactId: string;
  initialTitle?: string;
  initialPreviewUrl?: string | null;
  companionOpen?: boolean;
  topStripVisible?: boolean;
  stageToggle?: {
    hasStage: boolean;
    onShowStage: () => void;
  };
  onClose: () => void;
}

const WORKBENCH_SPRING = { type: 'spring' as const, visualDuration: 0.28, bounce: 0 };

/**
 * Dedicated Human-First Artifact Workbench floating above the Agent's Niri stage
 * while keeping the Spirit Orb & Composer (z-index 4260) and Hi0ShellRail
 * live, unobstructed, and interactive at all times.
 */
export function ArtifactWorkbenchOverlay({
  artifactId,
  initialTitle,
  initialPreviewUrl = null,
  companionOpen = false,
  topStripVisible = false,
  stageToggle,
  onClose,
}: ArtifactWorkbenchOverlayProps) {
  const { t } = useI18n();
  useI18nNamespace('artifacts');
  const reducedMotion = useReducedMotion() ?? false;
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const titleEditWrapRef = useRef<HTMLDivElement | null>(null);
  const titleRenameDoneRef = useRef(false);
  const [bodyWidth, setBodyWidth] = useState<number>(1200);
  const [editingTitleOpen, setEditingTitleOpen] = useState(false);
  const [editingTitleValue, setEditingTitleValue] = useState('');
  const [optimisticTitle, setOptimisticTitle] = useState<string | null>(null);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const desktopCustom = useDesktopCustomization();
  const desktopWidget = desktopCustom.widgets.find(
    (w) => w.kind === 'artifact-card' && w.artifactId === artifactId,
  );
  const desktopPinned = Boolean(desktopWidget);

  const handleEscapeRequest = useCallback(() => {
    if (hasHigherEscapeLayer(ESCAPE_LAYER_PRIORITY.ARTIFACT_WORKBENCH)) {
      return false;
    }
    onClose();
    return true;
  }, [onClose]);

  const session = useArtifactHostSession({
    artifactId,
    basePreviewUrl: initialPreviewUrl,
    iframeRef,
    onEscapeFromIframe: () => {
      if (session.annotateMode) {
        session.setAnnotateMode(false);
        return;
      }
      if (session.inspectorOpen) {
        session.setInspectorOpen(false);
        return;
      }
      handleEscapeRequest();
    },
  });

  useEscapeLayer(
    true,
    ESCAPE_LAYER_PRIORITY.ARTIFACT_WORKBENCH,
    () => {
      if (session.annotateMode) {
        session.setAnnotateMode(false);
        return true;
      }
      if (session.inspectorOpen) {
        session.setInspectorOpen(false);
        return true;
      }
      onClose();
      return true;
    },
  );

  useEffect(() => {
    const el = bodyRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const sync = () => {
      const w = el.getBoundingClientRect().width;
      if (w > 0) setBodyWidth(w);
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const cancelTitleRename = useCallback(() => {
    titleRenameDoneRef.current = true;
    setEditingTitleOpen(false);
    setEditingTitleValue('');
  }, []);

  useEscapeLayer(
    editingTitleOpen,
    ESCAPE_LAYER_PRIORITY.ARTIFACT_WORKBENCH + 15,
    () => {
      cancelTitleRename();
      return true;
    },
  );

  useEffect(() => {
    if (!editingTitleOpen) return;
    const timer = window.setTimeout(() => {
      const inputEl = titleEditWrapRef.current?.querySelector('input');
      inputEl?.focus();
      inputEl?.select();
    }, 10);
    return () => window.clearTimeout(timer);
  }, [editingTitleOpen]);

  useEffect(() => {
    setOptimisticTitle(null);
    setEditingTitleOpen(false);
  }, [artifactId]);

  const title = optimisticTitle ?? session.detail?.artifact.title ?? initialTitle ?? artifactId;
  const previewUrl = session.effectivePreviewUrl;
  const pinned = Boolean(session.detail?.artifact.pinned);
  const archived = Boolean(session.detail?.artifact.archived);
  const hasDbCapability = Boolean(session.detail?.version?.capabilities?.db);

  const startTitleRename = useCallback(() => {
    titleRenameDoneRef.current = false;
    setEditingTitleValue(title);
    setEditingTitleOpen(true);
  }, [title]);

  const commitTitleRename = useCallback(async () => {
    if (titleRenameDoneRef.current) return;
    titleRenameDoneRef.current = true;
    const trimmed = editingTitleValue.trim();
    setEditingTitleOpen(false);
    setEditingTitleValue('');
    if (!trimmed || trimmed === title) return;

    const prevTitle = optimisticTitle;
    setOptimisticTitle(trimmed);
    const rollbackStore = patchArtifactMetaLocally(artifactId, { title: trimmed });
    const res = await patchArtifactMeta(artifactId, { title: trimmed });
    if (res.ok) {
      void session.refreshDetail();
      notifyArtifactsChanged();
    } else {
      setOptimisticTitle(prevTitle);
      rollbackStore();
    }
  }, [artifactId, editingTitleValue, optimisticTitle, session, title]);

  const handleDuplicate = useCallback(async () => {
    const res = await duplicateArtifactById(artifactId);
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
        capabilities: Object.keys(session.detail?.version?.capabilities ?? {}),
        previewUrl: res.previewUrl ?? null,
        hasThumbnail: false,
        thumbUrl: null,
      });
      notifyArtifactsChanged();
    }
  }, [artifactId, session.detail?.version?.capabilities]);

  const handleToggleArchive = useCallback(async () => {
    const nextArchived = !archived;
    const rollback = patchArtifactMetaLocally(artifactId, { archived: nextArchived });
    const res = await patchArtifactMeta(artifactId, { archived: nextArchived });
    if (res.ok) {
      void session.refreshDetail();
      notifyArtifactsChanged();
    } else {
      rollback();
    }
  }, [archived, artifactId, session]);

  const handleConfirmDelete = useCallback(async () => {
    setDeleting(true);
    try {
      const ok = await deleteArtifactById(artifactId);
      if (ok) {
        removeArtifactLocally(artifactId);
        notifyArtifactsChanged();
        setDeleteConfirmOpen(false);
        onClose();
      }
    } finally {
      setDeleting(false);
    }
  }, [artifactId, onClose]);
  const isCompactLayout =
    Boolean(session.detectedLayout?.compact) &&
    !session.hasExplicitViewport &&
    session.viewport === 'full' &&
    !session.inspectorOpen;
  const useOverlayInspector = bodyWidth < 1180 || session.viewport !== 'full';

  // Adapt the outer workbench shell smoothly for compact utility widgets (e.g. Pomodoro timer)
  // so small cards never drown inside a 1240px black void, while full dashboards/3D games stay wide.
  const shellMaxWidth = isCompactLayout
    ? Math.min(540, Math.max(410, (session.detectedLayout?.contentWidth ?? 380) + 56))
    : session.viewport === 400
      ? 432
      : session.viewport === 768
        ? 800
        : session.viewport === 1280
          ? 1280
          : 1240;
  const shellMaxHeight = isCompactLayout
    ? Math.min(720, Math.max(460, (session.detectedLayout?.contentHeight ?? 520) + 92))
    : undefined;

  const handleToggleDesktopPin = useCallback(() => {
    if (desktopWidget) {
      void patchDesktopCustomization({ removeWidgetId: desktopWidget.id });
      return;
    }
    const cw = session.detectedLayout?.compact
      ? Math.min(440, Math.max(320, session.detectedLayout.contentWidth + 24))
      : 390;
    const ch = session.detectedLayout?.compact
      ? Math.min(600, Math.max(360, session.detectedLayout.contentHeight + 24))
      : 480;
    void patchDesktopCustomization({
      upsertWidget: {
        id: `art-${artifactId.slice(0, 14)}`,
        kind: 'artifact-card',
        artifactId,
        title,
        slot: 'top-right',
        tone: 'auto',
        width: cw,
        height: ch,
      },
    });
  }, [artifactId, desktopWidget, session.detectedLayout, title]);

  return (
    <m.div
      className="hi0-art-workbench-backdrop"
      data-artifact-workbench="true"
      data-artifact-id={artifactId}
      data-companion-open={companionOpen ? 'true' : undefined}
      data-top-strip-visible={topStripVisible ? 'true' : undefined}
      role="region"
      aria-label={title}
      initial={reducedMotion ? { opacity: 0 } : { opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.16 }}
      onClick={(ev) => {
        if (ev.target !== ev.currentTarget) return;
        // Never dismiss the Workbench when clicking inside the bottom Spirit Orb rail
        // or the top-left OS safe corner.
        if (typeof window !== 'undefined') {
          const bottomSafeBand = window.innerHeight <= 760 ? 96 : 112;
          if (ev.clientY >= window.innerHeight - bottomSafeBand) return;
          if (ev.clientX <= 72 && ev.clientY <= 72) return;
        }
        onClose();
      }}
    >
      <m.section
        className="hi0-art-workbench-shell"
        data-viewport={String(session.viewport)}
        data-compact-layout={isCompactLayout ? 'true' : undefined}
        style={{
          maxWidth: `${shellMaxWidth}px`,
          ...(shellMaxHeight ? { maxHeight: `${shellMaxHeight}px` } : {}),
        }}
        initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: 12, scale: 0.985 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: 8, scale: 0.988 }}
        transition={reducedMotion ? { duration: 0.12 } : WORKBENCH_SPRING}
        onClick={(ev) => ev.stopPropagation()}
      >
        <header className="hi0-art-workbench-bar">
          <div className="hi0-art-workbench-bar__left">
            <span className="hi0-art-workbench-bar__icon" aria-hidden="true">
              <Layers size={14} strokeWidth={1.9} />
            </span>
            {editingTitleOpen ? (
              <div
                ref={titleEditWrapRef}
                className="hi0-art-workbench-bar__title-edit"
                onClick={(ev) => ev.stopPropagation()}
              >
                <Input
                  label={t('artifact.gallery.renameAria')}
                  hideLabel
                  value={editingTitleValue}
                  onChange={(ev) => setEditingTitleValue(ev.target.value)}
                  onBlur={() => void commitTitleRename()}
                  onKeyDown={(ev) => {
                    if (ev.key === 'Enter') {
                      ev.preventDefault();
                      void commitTitleRename();
                    } else if (ev.key === 'Escape') {
                      ev.preventDefault();
                      ev.stopPropagation();
                      cancelTitleRename();
                    }
                  }}
                />
              </div>
            ) : (
              <ChromeButton
                type="button"
                className="hi0-art-workbench-bar__title-btn"
                data-action="artifact-workbench-rename"
                title={t('artifact.gallery.renameHint')}
                aria-label={t('artifact.gallery.renameAria')}
                onClick={startTitleRename}
              >
                <h2 className="hi0-art-workbench-bar__title" title={title}>
                  {title}
                </h2>
              </ChromeButton>
            )}
            {stageToggle?.hasStage ? (
              <div className="hi0-art-workbench-mode-switch">
                <ChromeButton
                  type="button"
                  className="hi0-art-workbench-mode-btn"
                  data-active="true"
                  aria-pressed={true}
                >
                  {t('desktopView.deliverable' as never)}
                </ChromeButton>
                <ChromeButton
                  type="button"
                  className="hi0-art-workbench-mode-btn"
                  aria-pressed={false}
                  onClick={stageToggle.onShowStage}
                >
                  {t('desktopView.stage' as never)}
                </ChromeButton>
              </div>
            ) : null}
          </div>

          <div className="hi0-art-workbench-bar__right">
            <ArtifactToolbarExtras
              artifactId={artifactId}
              versions={session.versions}
              selectedVersion={session.selectedVersion}
              onSelectVersion={session.setSelectedVersion}
              viewport={session.viewport}
              onSelectViewport={session.setViewport}
              inspectorOpen={session.inspectorOpen}
              onToggleInspector={() => session.setInspectorOpen((v) => !v)}
              onOpenInspectorTab={(tab) => {
                session.setInspectorTab(tab);
                session.setInspectorOpen(true);
              }}
              annotateMode={session.annotateMode}
              onToggleAnnotate={() => session.setAnnotateMode((v) => !v)}
              lanShared={Boolean(session.lanState?.shared)}
              onOpenLanShare={() => session.setLanDialogOpen(true)}
              previewUrl={previewUrl}
              hasDbCapability={hasDbCapability}
              compact={isCompactLayout}
              desktopPinned={desktopPinned}
              onToggleDesktopPin={handleToggleDesktopPin}
              pinned={pinned}
              archived={archived}
              onTogglePin={() => {
                const nextPinned = !pinned;
                patchArtifactPinnedLocally(artifactId, nextPinned);
                void patchArtifactMeta(artifactId, { pinned: nextPinned }).then((res) => {
                  if (res.ok) {
                    void session.refreshDetail();
                    notifyArtifactsChanged();
                  } else {
                    patchArtifactPinnedLocally(artifactId, !nextPinned);
                  }
                });
              }}
              onDuplicate={() => void handleDuplicate()}
              onToggleArchive={() => void handleToggleArchive()}
              onDelete={() => setDeleteConfirmOpen(true)}
            />
            <ChromeButton
              type="button"
              className="hi0-art-workbench-close"
              aria-label={t('artifact.closeWorkbench')}
              title={t('artifact.closeWorkbench')}
              onClick={onClose}
            >
              <X size={14} strokeWidth={2} aria-hidden="true" />
            </ChromeButton>
          </div>
        </header>

        <div ref={bodyRef} className="hi0-art-workbench-body">
          <div className="hi0-art-stage-split hi0-art-stage-split--workbench">
            <div className="hi0-art-viewport-canvas">
              {previewUrl ? (
                <div className="hi0-art-viewport-frame-wrap">
                  <iframe
                    ref={iframeRef}
                    src={previewUrl}
                    title={title}
                    sandbox={getArtifactIframeSandbox(previewUrl)}
                    allow={
                      isDedicatedArtifactSubdomainUrl(previewUrl)
                        ? ARTIFACT_IFRAME_ALLOW
                        : undefined
                    }
                    className="hi0-art-workbench-iframe"
                  />
                </div>
              ) : (
                <div className="hi0-art-viewer__empty">{t('artifact.loading')}</div>
              )}
            </div>

            {session.inspectorOpen ? (
              <ArtifactInspectorDrawer
                artifactId={artifactId}
                activeVersion={session.activeVersion}
                versions={session.versions}
                initialTab={session.inspectorTab}
                pendingAnchor={session.pendingAnchor}
                onClearPendingAnchor={() => session.setPendingAnchor(null)}
                overlayMode={useOverlayInspector}
                onClose={() => session.setInspectorOpen(false)}
              />
            ) : null}
          </div>
        </div>
      </m.section>

      <ArtifactLanShareDialog
        artifactId={artifactId}
        open={session.lanDialogOpen}
        initialState={session.lanState}
        onOpenChange={session.setLanDialogOpen}
        onStateChange={session.setLanState}
      />

      <ArtifactDeleteConfirmDialog
        open={deleteConfirmOpen}
        artifactTitle={title}
        lanShared={Boolean(session.lanState?.shared)}
        publicShared={Boolean(
          session.detail?.publicShare?.shared || session.detail?.publicShare?.url,
        )}
        deleting={deleting}
        onCancel={() => {
          if (!deleting) setDeleteConfirmOpen(false);
        }}
        onConfirm={() => void handleConfirmDelete()}
      />
    </m.div>
  );
}
