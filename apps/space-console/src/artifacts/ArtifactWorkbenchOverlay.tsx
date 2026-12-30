import { AlertCircle, FileX2, Layers, Loader2, MonitorPlay, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState, type RefObject } from 'react';
import { canSystemWindowHandleEscape, SystemWindow } from '../components/SystemWindow';
import { useI18n, useI18nNamespace } from '../i18n';
import { useActionFeedback } from '../lib/action-feedback';
import {
  dispatchEscape,
  ESCAPE_LAYER_PRIORITY,
  ESCAPE_PASS_THROUGH,
  useEscapeLayer,
} from '../lib/escape-stack';
import { Alert, Button, ChromeButton, EmptyState, InertLayer, Input } from '../ui';
import { createRafCoalescer } from '../window-layout';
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
import { ArtifactHistoryBanner } from './ArtifactHistoryBanner';
import { ArtifactInspectorDrawer } from './ArtifactInspectorDrawer';
import { ArtifactLanShareDialog } from './ArtifactLanShareDialog';
import { ArtifactToolbarExtras } from './ArtifactToolbarExtras';
import { useArtifactHostSession } from './useArtifactHostSession';
import './artifact-shell.css';

export interface ArtifactWorkbenchOverlayProps {
  open?: boolean;
  artifactId: string | null;
  initialTitle?: string;
  initialPreviewUrl?: string | null;
  companionOpen?: boolean;
  companionSide?: 'left' | 'right';
  topStripVisible?: boolean;
  zIndex?: number;
  focused?: boolean;
  stageToggle?: {
    hasStage: boolean;
    onShowStage: () => void;
  };
  returnFocusRef?: RefObject<HTMLElement | null>;
  onFocus?: () => void;
  onClose: () => void;
}

/**
 * First-party Interactive Artifact Workbench running as a native desktop SystemWindow
 * (draggable, 8-edge resizable, maximizable, zero full-screen scrim).
 */
export function ArtifactWorkbenchOverlay(props: ArtifactWorkbenchOverlayProps) {
  const titleId = useId();
  const isOpen = Boolean((props.open ?? true) && props.artifactId);

  if (!isOpen || !props.artifactId) return null;

  return (
    <ArtifactWorkbenchOverlayBody
      key={props.artifactId}
      {...props}
      artifactId={props.artifactId}
      titleId={titleId}
    />
  );
}

type ArtifactWorkbenchOverlayBodyProps = Omit<ArtifactWorkbenchOverlayProps, 'artifactId' | 'open'> & {
  artifactId: string;
  titleId: string;
};

function ArtifactWorkbenchOverlayBody({
  artifactId,
  initialTitle,
  initialPreviewUrl = null,
  companionOpen = false,
  companionSide = 'right',
  zIndex = 230,
  focused = true,
  stageToggle,
  returnFocusRef,
  onFocus,
  onClose,
  titleId,
}: ArtifactWorkbenchOverlayBodyProps) {
  const { t } = useI18n();
  useI18nNamespace('artifacts');
  const { notifyWarning } = useActionFeedback();
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const [stageSplitEl, setStageSplitEl] = useState<HTMLDivElement | null>(null);
  const inspectorTriggerRef = useRef<HTMLElement | null>(null);
  const titleEditWrapRef = useRef<HTMLDivElement | null>(null);
  const titleRenameDoneRef = useRef(false);
  const [bodyWidth, setBodyWidth] = useState<number>(1200);
  const [editingTitleOpen, setEditingTitleOpen] = useState(false);
  const [editingTitleValue, setEditingTitleValue] = useState('');
  const [optimisticTitle, setOptimisticTitle] = useState<string | null>(null);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const desktopCustom = useDesktopCustomization();
  const desktopWidget = desktopCustom.widgets.find(
    (w) => w.kind === 'artifact-card' && w.artifactId === artifactId,
  );
  const desktopPinned = Boolean(desktopWidget);

  const handleEscapeFromIframe = useCallback(() => {
    dispatchEscape();
  }, []);

  const session = useArtifactHostSession({
    artifactId,
    basePreviewUrl: initialPreviewUrl,
    iframeRef,
    onEscapeFromIframe: handleEscapeFromIframe,
  });

  useEscapeLayer(
    true,
    ESCAPE_LAYER_PRIORITY.ARTIFACT_WORKBENCH,
    () => {
      if (!canSystemWindowHandleEscape(`artifact-workbench:${artifactId}`)) return ESCAPE_PASS_THROUGH;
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
    const applyWidth = (width: number) => {
      if (width > 0) {
        setBodyWidth((prev) => (prev === width ? prev : width));
      }
    };
    applyWidth(el.getBoundingClientRect().width);
    const widthCoalescer = createRafCoalescer<number>(applyWidth);
    const ro = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (!entry) return;
      widthCoalescer.schedule(entry.contentRect.width);
    });
    ro.observe(el);
    return () => {
      widthCoalescer.cancel();
      ro.disconnect();
    };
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
    setDeleteError(null);
    try {
      const res = await deleteArtifactById(artifactId);
      if (res.ok) {
        removeArtifactLocally(artifactId);
        notifyArtifactsChanged();
        setDeleteConfirmOpen(false);
        onClose();
        return;
      }
      const detailMsg = res.error || t('artifact.deleteFailedDesc');
      setDeleteError(detailMsg);
      notifyWarning(t('artifact.deleteFailedTitle'), detailMsg);
      setDeleteConfirmOpen(false);
    } finally {
      setDeleting(false);
    }
  }, [artifactId, notifyWarning, onClose, t]);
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

  const workbenchLeading = (
    <div className="hi0-art-workbench-bar__left">
      <span className="hi0-art-workbench-bar__icon" aria-hidden="true">
        <Layers size={14} strokeWidth={1.9} />
      </span>
      {editingTitleOpen ? (
        <div
          ref={titleEditWrapRef}
          className="hi0-art-workbench-bar__title-edit"
          data-no-drag="true"
          onClick={(ev) => ev.stopPropagation()}
        >
          <h2 id={titleId} className="sr-only">
            {title}
          </h2>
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
          <h2 id={titleId} className="hi0-art-workbench-bar__title" title={title}>
            {title}
          </h2>
        </ChromeButton>
      )}
      {stageToggle?.hasStage ? (
        <div className="hi0-art-workbench-mode-switch" data-no-drag="true">
          <ChromeButton
            type="button"
            className="hi0-art-workbench-mode-btn"
            title={t('desktopView.stage' as never)}
            onClick={stageToggle.onShowStage}
          >
            <MonitorPlay size={13} strokeWidth={1.9} aria-hidden="true" />
            <span>{t('desktopView.viewStage' as never)}</span>
          </ChromeButton>
        </div>
      ) : null}
    </div>
  );

  const workbenchActions = (
    <ArtifactToolbarExtras
      artifactId={artifactId}
      versions={session.versions}
      selectedVersion={session.selectedVersion}
      onSelectVersion={session.setSelectedVersion}
      onRestoreVersion={session.restoreVersion}
      restoringVersion={session.restoringVersion}
      viewport={session.viewport}
      onSelectViewport={session.setViewport}
      inspectorOpen={session.inspectorOpen}
      onToggleInspector={() => session.setInspectorOpen((v) => !v)}
      inspectorTriggerRef={inspectorTriggerRef}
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
  );

  return (
    <>
      <SystemWindow
        windowId={`artifact-workbench:${artifactId}`}
        open
        title=""
        ariaLabelledBy={titleId}
        headerLeading={workbenchLeading}
        headerActions={workbenchActions}
        className="hi0-art-workbench-shell"
        bodyClassName="hi0-art-workbench-window__body"
        defaultWidth={Math.min(1120, Math.max(680, shellMaxWidth))}
        defaultHeight={shellMaxHeight ? Math.min(720, Math.max(480, shellMaxHeight)) : 690}
        minWidth={600}
        minHeight={420}
        cascadeIndex={1}
        zIndex={zIndex}
        focused={focused}
        companionOpen={companionOpen}
        companionSide={companionSide}
        onFocus={onFocus}
        onClose={onClose}
        closeAriaLabel={t('artifact.closeWorkbench')}
        returnFocusRef={returnFocusRef}
        dataAttributes={{
          'data-artifact-workbench': 'true',
          'data-artifact-id': artifactId,
          'data-viewport': String(session.viewport),
          'data-compact-layout': isCompactLayout ? 'true' : undefined,
        }}
      >

        {deleteError ? (
          <div className="hi0-art-workbench-alert">
            <Alert
              tone="danger"
              title={t('artifact.deleteFailedTitle')}
              onDismiss={() => setDeleteError(null)}
            >
              {deleteError}
            </Alert>
          </div>
        ) : null}

        {session.isViewingHistoricalVersion && session.selectedVersion !== null ? (
          <ArtifactHistoryBanner
            viewingVersion={session.selectedVersion}
            latestVersion={session.latestVersion}
            restoring={session.restoringVersion}
            error={session.restoreError}
            onCompare={() => {
              session.setInspectorTab('diff');
              session.setInspectorOpen(true);
            }}
            onBackToLatest={() => session.setSelectedVersion(null)}
            onRestore={() => void session.restoreVersion(session.selectedVersion ?? undefined)}
          />
        ) : null}

        <div ref={bodyRef} className="hi0-art-workbench-body">
          <div ref={setStageSplitEl} className="hi0-art-stage-split hi0-art-stage-split--workbench">
            <InertLayer
              active={session.inspectorOpen && useOverlayInspector}
              className="hi0-art-viewport-canvas"
            >
              {session.detailStatus === 'not_found' ? (
                <div className="hi0-art-viewer__empty" data-artifact-state="not-found">
                  <EmptyState
                    icon={<FileX2 size={22} strokeWidth={1.75} aria-hidden="true" />}
                    title={t('artifact.notFoundTitle')}
                    description={t('artifact.notFoundDesc')}
                    action={
                      <div className="hi0-art-empty-actions">
                        <Button size="sm" variant="secondary" onClick={onClose}>
                          {t('common.close')}
                        </Button>
                      </div>
                    }
                  />
                </div>
              ) : session.detailStatus === 'error' ? (
                <div className="hi0-art-viewer__empty" data-artifact-state="error">
                  <EmptyState
                    icon={<AlertCircle size={22} strokeWidth={1.75} aria-hidden="true" />}
                    title={t('artifact.loadErrorTitle')}
                    description={session.detailError || t('artifact.loadErrorDesc')}
                    action={
                      <div className="hi0-art-empty-actions">
                        <Button
                          size="sm"
                          variant="primary"
                          onClick={() => void session.refreshDetail()}
                        >
                          <RefreshCw size={14} aria-hidden="true" />
                          <span>{t('artifact.retry')}</span>
                        </Button>
                        <Button size="sm" variant="secondary" onClick={onClose}>
                          {t('common.close')}
                        </Button>
                      </div>
                    }
                  />
                </div>
              ) : previewUrl ? (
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
                <div
                  className="hi0-art-viewer__empty"
                  data-artifact-state="loading"
                  role="status"
                  aria-live="polite"
                >
                  <EmptyState
                    icon={<Loader2 size={22} strokeWidth={1.75} className="hi0-art-spin" aria-hidden="true" />}
                    title={t('artifact.loading')}
                  />
                </div>
              )}
            </InertLayer>

            <ArtifactInspectorDrawer
              open={session.inspectorOpen}
              artifactId={artifactId}
              activeVersion={session.activeVersion}
              versions={session.versions}
              initialTab={session.inspectorTab}
              pendingAnchor={session.pendingAnchor}
              onClearPendingAnchor={() => session.setPendingAnchor(null)}
              onRestoreVersion={session.restoreVersion}
              restoringVersion={session.restoringVersion}
              overlayMode={useOverlayInspector}
              overlayContainer={stageSplitEl}
              returnFocusRef={inspectorTriggerRef}
              onClose={() => session.setInspectorOpen(false)}
            />
          </div>
        </div>
      </SystemWindow>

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
    </>
  );
}
