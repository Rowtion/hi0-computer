import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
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

export type ArtifactDetailStatus = 'loading' | 'ready' | 'not_found' | 'error';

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
  const [detail, setDetail] = useState<ArtifactDetailResponse | null>(null);
  const [detailStatus, setDetailStatus] = useState<ArtifactDetailStatus>(
    artifactId ? 'loading' : 'ready',
  );
  const [detailError, setDetailError] = useState<string | null>(null);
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
  const [annotateMode, setAnnotateMode] = useState(false);
  const [pendingAnchor, setPendingAnchor] = useState<ArtifactCommentAnchor | null>(null);
  const [lanDialogOpen, setLanDialogOpen] = useState(false);
  const [lanState, setLanState] = useState<ArtifactLanShareState | null>(null);
  const requestSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
    };
  }, []);

  const setViewport = useCallback((next: ArtifactViewportPreset) => {
    setHasExplicitViewport(true);
    setViewportState(next);
  }, []);

  const refreshDetail = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    if (!artifactId) {
      setDetail(null);
      setLanState(null);
      setDetailStatus('ready');
      setDetailError(null);
      return;
    }
    setDetailStatus('loading');
    setDetailError(null);
    const res = await getArtifactDetail(artifactId, selectedVersion ?? undefined);
    if (!mountedRef.current || seq !== requestSeqRef.current) return;
    if (res.ok) {
      setDetail(res.data);
      setLanState(res.data.lan);
      setDetailStatus('ready');
      setDetailError(null);
      return;
    }
    if (res.kind === 'not_found') {
      setDetail(null);
      setLanState(null);
      setDetailStatus('not_found');
      setDetailError(res.error);
      return;
    }
    setDetailStatus('error');
    setDetailError(res.error);
  }, [artifactId, selectedVersion]);

  useEffect(() => {
    requestSeqRef.current += 1;
    setDetail(null);
    setLanState(null);
    setDetailStatus(artifactId ? 'loading' : 'ready');
    setDetailError(null);
    setSelectedVersion(null);
    setViewportState('full');
    setHasExplicitViewport(false);
    setDetectedLayout(null);
    setInspectorOpen(false);
    setAnnotateMode(false);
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
        if (annotateMode) {
          postAnnotateModeToArtifactIframe(iframeRef.current, true);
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
        setAnnotateMode(false);
        return;
      }

      if (data.type === 'hi0-quicklook-escape') {
        onEscapeFromIframe?.();
        return;
      }

      if (data.type === 'hi0-artifact-anchor-picked') {
        const rawAnchor = (data.anchor ?? {}) as ArtifactCommentAnchor;
        setAnnotateMode(false);
        setPendingAnchor(rawAnchor);
        setInspectorTab('comments');
        setInspectorOpen(true);
        onAnchorPicked?.(rawAnchor);
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [artifactId, annotateMode, iframeRef, onAnchorPicked, onEscapeFromIframe, refreshDetail]);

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
    detailStatus,
    detailError,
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
