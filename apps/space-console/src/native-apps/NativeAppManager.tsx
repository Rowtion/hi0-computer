import { memo, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { m, useReducedMotion } from 'motion/react';
import { FolderOpen, History, Upload, X } from 'lucide-react';
import { ModalSuspenseFallback } from '../components/ModalSuspenseFallback';
import type { QuickLookOriginRect } from '../components/quick-look-helpers';
import { useWindowDrag } from '../components/OverlayDragStrip';
import { SurfaceErrorBoundary } from '../components/SurfaceErrorBoundary';
import { loadI18nNamespace, useI18n } from '../i18n';
import { ESCAPE_LAYER_PRIORITY, hasHigherEscapeLayer, useEscapeLayer } from '../lib/escape-stack';
import { detectClientHostOs } from '../lib/host-platform';
import { lazyWithReload } from '../lib/lazy-with-reload';
import {
  uploadSpaceFiles,
  type SpaceUploadBatchResult,
  type SpaceUploadProgress,
} from '../lib/space-upload';
import type {
  LiveActivityEntry,
  LiveActivityHierarchy,
  LiveWorkspaceOutput,
} from '../types/activity';
import { OverlayDialog } from '../ui';

const Hi0ActivityApp = lazyWithReload(() =>
  Promise.all([
    import('./Hi0ActivityApp'),
    loadI18nNamespace('settings'),
  ]).then(([m]) => ({ default: m.Hi0ActivityApp })),
);

export type NativeAppId = 'activity';

export const ACTIVITY_OUTPUTS_TARGET = 'outputs';

export function parseActivityTarget(targetPath?: string | null): {
  initialGalleryView: boolean;
  initialManagedSessionId: string | null;
} {
  if (targetPath === ACTIVITY_OUTPUTS_TARGET) {
    return { initialGalleryView: true, initialManagedSessionId: null };
  }
  if (targetPath && targetPath.startsWith('managed:')) {
    const sessionId = targetPath.slice('managed:'.length);
    return {
      initialGalleryView: false,
      initialManagedSessionId: sessionId.length > 0 ? sessionId : null,
    };
  }
  return { initialGalleryView: false, initialManagedSessionId: null };
}

export interface NativeAppWindowState {
  id: NativeAppId;
  open: boolean;
  minimized: boolean;
  zIndex: number;
  targetPath?: string | null;
}

/**
 * Maps runtime app IDs to host-native full-screen React surfaces.
 * Unified Historical Tasks panel (execution stream + per-step Input/Output + Quick Look preview).
 */
export function mapRuntimeIdToNativeApp(runtimeAppId: string): NativeAppId | null {
  if (runtimeAppId === 'activity' || runtimeAppId === '__hi0_activity__') return 'activity';
  return null;
}

export interface NativeAppManagerProps {
  windows: Record<NativeAppId, NativeAppWindowState>;
  focusedId: NativeAppId | null;
  recentOutputs: LiveWorkspaceOutput[];
  activityEntries?: readonly LiveActivityEntry[];
  liveHierarchies?: readonly LiveActivityHierarchy[];
  agentControlActive?: boolean;
  onFocus: (id: NativeAppId) => void;
  onMinimize: (id: NativeAppId) => void;
  onClose: (id: NativeAppId) => void;
  onOpenQuickLook: (
    relPath: string,
    siblings?: LiveWorkspaceOutput[],
    originRect?: QuickLookOriginRect | null,
  ) => void;
  onOpenHostFileManager?: () => void;
  onFilesUploaded?: (result: SpaceUploadBatchResult) => void;
  onOpenMcpSettings?: () => void;
  onOpenAgentSettings?: () => void;
}

export const NativeAppManager = memo(function NativeAppManager({
  windows,
  recentOutputs,
  activityEntries,
  liveHierarchies,
  onClose,
  onOpenQuickLook,
  onOpenHostFileManager,
  onFilesUploaded,
  onOpenMcpSettings,
  onOpenAgentSettings,
}: NativeAppManagerProps) {
  const { t, locale } = useI18n();
  const reducedMotion = useReducedMotion() ?? false;
  const uploadInputRef = useRef<HTMLInputElement | null>(null);
  const [uploadProgress, setUploadProgress] = useState<SpaceUploadProgress | null>(null);

  const handleOpenUploadPicker = useCallback(() => {
    uploadInputRef.current?.click();
  }, []);

  const handleUploadInputChange = useCallback(
    async (ev: ChangeEvent<HTMLInputElement>) => {
      const files = ev.target.files;
      if (!files || files.length === 0) return;
      const picked = Array.from(files);
      ev.target.value = '';
      setUploadProgress({
        completed: 0,
        total: picked.length,
        currentFile: picked[0]?.name || 'upload',
      });
      try {
        const result = await uploadSpaceFiles(picked, {
          onProgress: (progress) => setUploadProgress(progress),
        });
        onFilesUploaded?.(result);
      } finally {
        setUploadProgress(null);
      }
    },
    [onFilesUploaded],
  );
  const openHostLabel = useMemo(() => {
    const os = detectClientHostOs();
    if (os === 'macos') return t('outputs.host.openFinder');
    if (os === 'windows') return t('outputs.host.openExplorer');
    return t('outputs.host.openFolder');
  }, [t, locale]);
  const [searchSignal, setSearchSignal] = useState(0);
  const [gallerySignal, setGallerySignal] = useState(0);
  const headerDragProps = useWindowDrag({
    excludeSelector: 'button, a, input, [role="tab"], .hi0-act-fullscreen__actions',
  });

  const st = windows.activity;
  const isOpen = Boolean(st?.open && !st.minimized);
  const { initialGalleryView, initialManagedSessionId } = parseActivityTarget(st?.targetPath);
  const prevActivityZRef = useRef<number | undefined>(st?.zIndex);

  useEffect(() => {
    if (isOpen && initialGalleryView && st?.zIndex !== prevActivityZRef.current) {
      setGallerySignal((s) => s + 1);
    }
    prevActivityZRef.current = st?.zIndex;
  }, [isOpen, initialGalleryView, st?.zIndex]);

  const handleOpenOutputs = useCallback(() => {
    setGallerySignal((s) => s + 1);
  }, []);

  useEscapeLayer(isOpen, ESCAPE_LAYER_PRIORITY.ACTIVITY, () => onClose('activity'));

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'f') {
        ev.preventDefault();
        setSearchSignal((s) => s + 1);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen]);

  return (
    <OverlayDialog
      open={isOpen}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose('activity');
      }}
      aria-label={t('activity.historyPanel.title')}
      onEscapeKeyDown={(ev) => {
        if (hasHigherEscapeLayer(ESCAPE_LAYER_PRIORITY.ACTIVITY)) {
          ev.preventDefault();
        }
      }}
      onPointerDownOutside={(ev) => ev.preventDefault()}
      asChild
    >
      <m.div
        key="hi0-activity-fullscreen"
        className="hi0-act-fullscreen"
        initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.992 }}
        animate={{ opacity: 1, scale: 1 }}
        exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.992 }}
        transition={{ duration: reducedMotion ? 0.1 : 0.18, ease: [0.22, 1, 0.36, 1] }}
      >
        <header className="hi0-act-fullscreen__header" {...headerDragProps}>
            <div className="hi0-act-fullscreen__brand">
              <History size={14.5} strokeWidth={1.9} aria-hidden="true" />
              <span>{t('activity.historyPanel.title')}</span>
            </div>

            <div className="hi0-act-fullscreen__actions">
              <input
                ref={uploadInputRef}
                type="file"
                multiple
                style={{ display: 'none' }}
                aria-hidden="true"
                tabIndex={-1}
                onChange={(ev) => void handleUploadInputChange(ev)}
              />
              <button
                type="button"
                className="hi0-act-fullscreen__pill"
                disabled={uploadProgress !== null}
                title={t('outputs.upload.button')}
                onClick={handleOpenUploadPicker}
              >
                <Upload size={13.5} aria-hidden="true" />
                <span>
                  {uploadProgress
                    ? t('outputs.upload.uploading', {
                        completed: Math.min(uploadProgress.completed + 1, uploadProgress.total),
                        total: uploadProgress.total,
                      })
                    : t('outputs.upload.button')}
                </span>
              </button>

              {onOpenHostFileManager ? (
                <button
                  type="button"
                  className="hi0-act-fullscreen__pill"
                  title={openHostLabel}
                  onClick={onOpenHostFileManager}
                >
                  <FolderOpen size={13.5} aria-hidden="true" />
                  <span>{openHostLabel}</span>
                </button>
              ) : null}

              <button
                type="button"
                className="hi0-act-fullscreen__close"
                aria-label={t('activity.historyPanel.closeAria')}
                title={t('activity.historyPanel.closeAria')}
                onClick={() => onClose('activity')}
              >
                <X size={16} strokeWidth={1.9} aria-hidden="true" />
              </button>
            </div>
          </header>

          <div className="hi0-act-fullscreen__body">
            <SurfaceErrorBoundary
              surfaceName={t('activity.historyPanel.title')}
              resetKey={initialManagedSessionId ?? ''}
              onClose={() => onClose('activity')}
            >
              <Suspense fallback={<ModalSuspenseFallback variant="inline" />}>
                <Hi0ActivityApp
                  entries={activityEntries}
                  liveHierarchies={liveHierarchies}
                  recentOutputs={recentOutputs}
                  initialGalleryView={initialGalleryView}
                  galleryFocusSignal={gallerySignal}
                  initialManagedSessionId={initialManagedSessionId}
                  searchFocusSignal={searchSignal}
                  onOpenOutput={(p, siblings, originRect) => onOpenQuickLook(p, siblings, originRect)}
                  onOpenOutputs={handleOpenOutputs}
                  onUploadFiles={handleOpenUploadPicker}
                  uploadingFiles={uploadProgress !== null}
                  onOpenMcpSettings={onOpenMcpSettings}
                  onOpenAgentSettings={onOpenAgentSettings}
                />
              </Suspense>
            </SurfaceErrorBoundary>
          </div>
      </m.div>
    </OverlayDialog>
  );
});
