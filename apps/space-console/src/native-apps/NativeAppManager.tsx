import { memo, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { FolderOpen, History, Upload } from 'lucide-react';
import { ModalSuspenseFallback } from '../components/ModalSuspenseFallback';
import type { QuickLookOriginRect } from '../components/quick-look-helpers';
import { SurfaceErrorBoundary } from '../components/SurfaceErrorBoundary';
import { canSystemWindowHandleEscape, SystemWindow } from '../components/SystemWindow';
import { useI18n } from '../i18n';
import { ESCAPE_LAYER_PRIORITY, ESCAPE_PASS_THROUGH, useEscapeLayer } from '../lib/escape-stack';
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
import { ChromeButton } from '../ui';

const Hi0ActivityApp = lazyWithReload(() =>
  import('./Hi0ActivityApp').then((m) => ({ default: m.Hi0ActivityApp })),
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
 * Maps runtime app IDs to first-party desktop window apps.
 * Unified Historical Tasks window (execution stream + Outputs Gallery + Priority Queue & Schedules).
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
  companionOpen?: boolean;
  companionSide?: 'left' | 'right';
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
  focusedId,
  recentOutputs,
  activityEntries,
  liveHierarchies,
  companionOpen = false,
  companionSide = 'right',
  onFocus,
  onClose,
  onOpenQuickLook,
  onOpenHostFileManager,
  onFilesUploaded,
  onOpenMcpSettings,
  onOpenAgentSettings,
}: NativeAppManagerProps) {
  const { t, locale } = useI18n();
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

  const st = windows.activity;
  const isOpen = Boolean(st?.open && !st.minimized);
  const { initialGalleryView, initialManagedSessionId } = parseActivityTarget(st?.targetPath);
  const initialTraceId =
    st?.targetPath && st.targetPath.startsWith('trace:')
      ? st.targetPath.slice('trace:'.length) || null
      : null;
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

  useEscapeLayer(isOpen, ESCAPE_LAYER_PRIORITY.ACTIVITY, () => {
    if (!canSystemWindowHandleEscape('activity')) return ESCAPE_PASS_THROUGH;
    onClose('activity');
    return true;
  });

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

  const titlebarActions = (
    <>
      <input
        ref={uploadInputRef}
        type="file"
        multiple
        style={{ display: 'none' }}
        aria-hidden="true"
        tabIndex={-1}
        onChange={(ev) => void handleUploadInputChange(ev)}
      />
      <ChromeButton
        type="button"
        className="hi0-act-window__pill"
        disabled={uploadProgress !== null}
        title={t('outputs.upload.button')}
        onClick={handleOpenUploadPicker}
      >
        <Upload size={12.5} aria-hidden="true" />
        <span>
          {uploadProgress
            ? t('outputs.upload.uploading', {
                completed: Math.min(uploadProgress.completed + 1, uploadProgress.total),
                total: uploadProgress.total,
              })
            : t('outputs.upload.button')}
        </span>
      </ChromeButton>

      {onOpenHostFileManager ? (
        <ChromeButton
          type="button"
          className="hi0-act-window__pill"
          title={openHostLabel}
          onClick={onOpenHostFileManager}
        >
          <FolderOpen size={12.5} aria-hidden="true" />
          <span>{openHostLabel}</span>
        </ChromeButton>
      ) : null}
    </>
  );

  return (
    <SystemWindow
      windowId="activity"
      open={isOpen}
      title={t('activity.historyPanel.title')}
      icon={<History size={14.5} strokeWidth={1.9} />}
      headerActions={titlebarActions}
      className="hi0-act-window"
      bodyClassName="hi0-act-window__body"
      defaultWidth={1020}
      defaultHeight={630}
      minWidth={580}
      minHeight={440}
      cascadeIndex={0}
      zIndex={st?.zIndex ?? 200}
      focused={focusedId === 'activity'}
      companionOpen={companionOpen}
      companionSide={companionSide}
      onFocus={() => onFocus('activity')}
      onClose={() => onClose('activity')}
      closeAriaLabel={t('activity.historyPanel.closeAria')}
    >
      <SurfaceErrorBoundary
        surfaceName={t('activity.historyPanel.title')}
        presentation="inline"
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
            initialTraceId={initialTraceId}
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
    </SystemWindow>
  );
});
