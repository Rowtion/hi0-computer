import { useCallback, useEffect, useRef, useState, type RefObject, type SetStateAction } from 'react';
import { useI18n, useI18nNamespace } from '../i18n';
import { ESCAPE_LAYER_PRIORITY, useEscapeLayer } from '../lib/escape-stack';
import { useLiveAnnouncer } from '../ui';
import {
  buildArtifactVersionPreviewUrl,
  getArtifactDetail,
  getCurrentConsoleTheme,
  postAnnotateModeToArtifactIframe,
  postThemeToArtifactIframe,
  type ArtifactCommentAnchor,
  type ArtifactDetailResponse,
  type ArtifactLanShareState,
  type ArtifactViewportPreset,
} from './artifact-api';
import type { ArtifactInspectorTab } from './ArtifactInspectorDrawer';

export interface UseArtifactHostSessionOptions {
  artifactId: string | null;
  basePreviewUrl?: string | null;
  iframeRef: RefObject<HTMLIFrameElement | null>;
  onAnchorPicked?: (anchor: ArtifactCommentAnchor) => void;
  onEscapeFromIframe?: () => void;
}

export function useArtifactHostSession({
  artifactId,
  basePreviewUrl,
  iframeRef,
  onAnchorPicked,
  onEscapeFromIframe,
}: UseArtifactHostSessionOptions) {
  const { t } = useI18n();
  useI18nNamespace('artifacts');
  const { announce } = useLiveAnnouncer();

  const [detail, setDetail] = useState<ArtifactDetailResponse | null>(null);
  const [selectedVersion, setSelectedVersion] = useState<number | null>(null);
  const [viewport, setViewportState] = useState<ArtifactViewportPreset>('full');
  const [hasExplicitViewport, setHasExplicitViewport] = useState(false);
  const [detectedLayout, setDetectedLayout] = useState<{
    compact: boolean;
    contentWidth: number;
    contentHeight: number;
  } | null>(null);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [inspectorTab, setInspectorTab] = useState<ArtifactInspectorTab>('source');
  const [annotateMode, setAnnotateModeState] = useState(false);
  const [pendingAnchor, setPendingAnchor] = useState<ArtifactCommentAnchor | null>(null);
  const [lanDialogOpen, setLanDialogOpen] = useState(false);
  const [lanState, setLanState] = useState<ArtifactLanShareState | null>(null);

  const annotateModeRef = useRef(false);
  const annotateTriggerRef = useRef<HTMLElement | null>(null);

  const focusArtifactIframe = useCallback(() => {
    const iframe = iframeRef.current;
    if (!iframe) return;
    try {
      iframe.focus();
    } catch {
      // Ignore focus errors on detached frames
    }
    try {
      iframe.contentWindow?.focus();
    } catch {
      // Cross-origin frame focus may throw in strict environments
    }
  }, [iframeRef]);

  const restoreAnnotateTriggerFocus = useCallback(() => {
    const trigger = annotateTriggerRef.current;
    annotateTriggerRef.current = null;
    if (trigger && trigger.isConnected) {
      try {
        trigger.focus();
      } catch {
        // Ignore focus errors on detached controls
      }
    }
  }, []);

  const setAnnotateMode = useCallback(
    (nextOrUpdater: SetStateAction<boolean>) => {
      const prev = annotateModeRef.current;
      const next =
        typeof nextOrUpdater === 'function' ? nextOrUpdater(prev) : nextOrUpdater;
      if (next === prev) {
        setAnnotateModeState(next);
        return;
      }
      annotateModeRef.current = next;
      setAnnotateModeState(next);
      if (next) {
        if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
          annotateTriggerRef.current = document.activeElement;
        }
        // Synchronously hand focus to the iframe inside the user gesture (required by WebKit).
        focusArtifactIframe();
        postAnnotateModeToArtifactIframe(iframeRef.current, true);
        announce(t('artifact.annotateEntered'), {
          politeness: 'polite',
          dedupeKey: `artifact-annotate-enter:${artifactId ?? ''}`,
        });
      } else {
        postAnnotateModeToArtifactIframe(iframeRef.current, false);
        announce(t('artifact.annotateExited'), {
          politeness: 'polite',
          dedupeKey: `artifact-annotate-exit:${artifactId ?? ''}`,
        });
        restoreAnnotateTriggerFocus();
      }
    },
    [announce, artifactId, focusArtifactIframe, iframeRef, restoreAnnotateTriggerFocus, t],
  );

  useEscapeLayer(
    annotateMode,
    ESCAPE_LAYER_PRIORITY.ARTIFACT_INSPECTOR + 1,
    () => {
      setAnnotateMode(false);
      return true;
    },
  );

  const setViewport = useCallback((next: ArtifactViewportPreset) => {
    setHasExplicitViewport(true);
    setViewportState(next);
  }, []);

  const refreshDetail = useCallback(async () => {
    if (!artifactId) {
      setDetail(null);
      return;
    }
    const res = await getArtifactDetail(artifactId, selectedVersion ?? undefined);
    if (res) {
      setDetail(res);
      setLanState(res.lan);
    }
  }, [artifactId, selectedVersion]);

  useEffect(() => {
    setSelectedVersion(null);
    setViewportState('full');
    setHasExplicitViewport(false);
    setDetectedLayout(null);
    setInspectorOpen(false);
    annotateModeRef.current = false;
    annotateTriggerRef.current = null;
    setAnnotateModeState(false);
    setPendingAnchor(null);
    setLanDialogOpen(false);
  }, [artifactId]);

  useEffect(() => {
    void refreshDetail();
  }, [refreshDetail]);

  // Synchronize Hi0 Console light/dark theme into the sandboxed Artifact iframe
  useEffect(() => {
    if (!artifactId || typeof document === 'undefined') return;
    const sync = () => postThemeToArtifactIframe(iframeRef.current, getCurrentConsoleTheme());
    sync();
    const obs = new MutationObserver(sync);
    obs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
    return () => obs.disconnect();
  }, [artifactId, iframeRef]);

  // Synchronize DOM annotation mode into the sandboxed Artifact iframe
  useEffect(() => {
    if (!artifactId) return;
    postAnnotateModeToArtifactIframe(iframeRef.current, annotateMode);
  }, [artifactId, annotateMode, iframeRef]);

  // Listen to messages from this specific Artifact iframe
  useEffect(() => {
    if (!artifactId || typeof window === 'undefined') return;
    const onMessage = (ev: MessageEvent) => {
      const frameWin = iframeRef.current?.contentWindow;
      if (!frameWin || ev.source !== frameWin) return;
      const data = ev.data as Record<string, unknown> | null;
      if (!data || typeof data !== 'object') return;

      if (data.type === 'hi0-artifact-ready') {
        postThemeToArtifactIframe(iframeRef.current, getCurrentConsoleTheme());
        if (annotateModeRef.current) {
          postAnnotateModeToArtifactIframe(iframeRef.current, true);
          focusArtifactIframe();
        }
        return;
      }

      if (data.type === 'hi0-artifact-layout') {
        const compact = data.compact === true;
        const cw = typeof data.contentWidth === 'number' && Number.isFinite(data.contentWidth) ? data.contentWidth : 0;
        const ch = typeof data.contentHeight === 'number' && Number.isFinite(data.contentHeight) ? data.contentHeight : 0;
        setDetectedLayout(compact && cw > 0 && ch > 0 ? { compact: true, contentWidth: cw, contentHeight: ch } : { compact: false, contentWidth: 0, contentHeight: 0 });
        return;
      }

      if (data.type === 'hi0-artifact-version-updated') {
        void refreshDetail();
        return;
      }

      if (data.type === 'hi0-artifact-annotate-exited') {
        annotateModeRef.current = false;
        setAnnotateModeState(false);
        announce(t('artifact.annotateExited'), {
          politeness: 'polite',
          dedupeKey: `artifact-annotate-exit:${artifactId}`,
        });
        restoreAnnotateTriggerFocus();
        return;
      }

      if (data.type === 'hi0-quicklook-escape') {
        onEscapeFromIframe?.();
        return;
      }

      if (data.type === 'hi0-artifact-anchor-picked') {
        const rawAnchor = (data.anchor ?? {}) as ArtifactCommentAnchor;
        annotateModeRef.current = false;
        annotateTriggerRef.current = null;
        setAnnotateModeState(false);
        setPendingAnchor(rawAnchor);
        setInspectorTab('comments');
        setInspectorOpen(true);
        const targetLabel = rawAnchor.selector || rawAnchor.label || 'region';
        announce(t('artifact.annotatePicked', { target: targetLabel }), {
          politeness: 'polite',
          dedupeKey: `artifact-annotate-picked:${artifactId}:${targetLabel}`,
        });
        onAnchorPicked?.(rawAnchor);
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [
    announce,
    artifactId,
    focusArtifactIframe,
    iframeRef,
    onAnchorPicked,
    onEscapeFromIframe,
    refreshDetail,
    restoreAnnotateTriggerFocus,
    t,
  ]);

  const versions = detail?.artifact.versions ?? [];
  const latestVersion = versions[versions.length - 1]?.n ?? 1;
  const activeVersion = selectedVersion ?? latestVersion;
  const effectivePreviewUrl = artifactId
    ? buildArtifactVersionPreviewUrl(
        detail?.previewUrl ?? basePreviewUrl ?? null,
        artifactId,
        selectedVersion,
      )
    : (basePreviewUrl ?? null);

  return {
    detail,
    versions,
    activeVersion,
    selectedVersion,
    setSelectedVersion,
    viewport,
    setViewport,
    hasExplicitViewport,
    detectedLayout,
    inspectorOpen,
    setInspectorOpen,
    inspectorTab,
    setInspectorTab,
    annotateMode,
    setAnnotateMode,
    pendingAnchor,
    setPendingAnchor,
    lanDialogOpen,
    setLanDialogOpen,
    lanState,
    setLanState,
    effectivePreviewUrl,
    refreshDetail,
  };
}
