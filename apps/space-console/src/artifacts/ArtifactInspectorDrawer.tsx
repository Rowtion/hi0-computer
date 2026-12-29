import {
  Check,
  Code2,
  Copy,
  Database,
  GitCompare,
  Loader2,
  MessageSquare,
  Pencil,
  RefreshCw,
  RotateCcw,
  Send,
  Trash2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { useI18n, useI18nNamespace } from '../i18n';
import { useCopyFeedback } from '../lib/clipboard';
import { ESCAPE_LAYER_PRIORITY, hasHigherEscapeLayer, useEscapeLayer } from '../lib/escape-stack';
import { Alert, Badge, Button, ChromeButton, OverlayDialog, Select, Tabs, Textarea } from '../ui';
import {
  createArtifactComment,
  deleteArtifactComment,
  deleteArtifactDbDoc,
  fetchArtifactComments,
  fetchArtifactDbDocs,
  fetchArtifactDiff,
  fetchArtifactSources,
  publishArtifactSourceUpdate,
  saveArtifactDbDoc,
  updateArtifactComment,
  type ArtifactCommentAnchor,
  type ArtifactCommentThread,
  type ArtifactDbDoc,
  type ArtifactDiffFile,
  type ArtifactSourceFile,
  type ArtifactVersionSummary,
} from './artifact-api';
import './artifact-shell.css';

export type ArtifactInspectorTab = 'source' | 'diff' | 'comments' | 'db';

const DIFF_LINE_CAP = 220;

function formatAnchorDisplay(anchor?: ArtifactCommentAnchor | null): string | null {
  if (!anchor) return null;
  const label = anchor.label?.trim();
  if (label && label !== 'region') return label;
  const quote = anchor.quote?.trim();
  if (quote) return quote.length > 48 ? `${quote.slice(0, 47)}…` : quote;
  if (label) return label;
  const selector = anchor.selector?.trim();
  return selector || null;
}

export interface ArtifactInspectorDrawerProps {
  open?: boolean;
  artifactId: string;
  activeVersion: number;
  versions: readonly ArtifactVersionSummary[];
  initialTab?: ArtifactInspectorTab;
  pendingAnchor?: ArtifactCommentAnchor | null;
  onClearPendingAnchor?: () => void;
  onVersionPublished?: (version: number) => void | Promise<void>;
  onRestoreVersion?: (version: number) => void | Promise<boolean>;
  restoringVersion?: boolean;
  overlayMode?: boolean;
  overlayContainer?: HTMLElement | null;
  returnFocusRef?: RefObject<HTMLElement | null>;
  onClose: () => void;
}

export function ArtifactInspectorDrawer({
  open = true,
  artifactId,
  activeVersion,
  versions,
  initialTab = 'source',
  pendingAnchor = null,
  onClearPendingAnchor,
  onVersionPublished,
  onRestoreVersion,
  restoringVersion = false,
  overlayMode = false,
  overlayContainer,
  returnFocusRef,
  onClose,
}: ArtifactInspectorDrawerProps) {
  const { t } = useI18n();
  useI18nNamespace('artifacts');
  const [tab, setTab] = useState<ArtifactInspectorTab>(initialTab);
  const drawerRef = useRef<HTMLElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);

  const focusDrawer = useCallback(() => {
    const el = drawerRef.current;
    if (!el) return;
    const activeTab = el.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    (activeTab ?? el).focus({ preventScroll: true });
  }, []);

  const restoreFocus = useCallback(() => {
    const target =
      (previousFocusRef.current && previousFocusRef.current.isConnected
        ? previousFocusRef.current
        : null) ??
      (returnFocusRef?.current && returnFocusRef.current.isConnected
        ? returnFocusRef.current
        : null);
    previousFocusRef.current = null;
    target?.focus({ preventScroll: true });
  }, [returnFocusRef]);

  useLayoutEffect(() => {
    if (open && !wasOpenRef.current) {
      const active = typeof document !== 'undefined' ? document.activeElement : null;
      previousFocusRef.current =
        active instanceof HTMLElement &&
        active !== document.body &&
        active !== document.documentElement &&
        !drawerRef.current?.contains(active)
          ? active
          : null;
      if (!overlayMode) {
        focusDrawer();
      }
    } else if (!open && wasOpenRef.current) {
      if (!overlayMode) {
        restoreFocus();
      }
    }
    wasOpenRef.current = open;
  }, [focusDrawer, open, overlayMode, restoreFocus]);

  useEffect(() => {
    return () => {
      if (wasOpenRef.current) {
        restoreFocus();
      }
    };
  }, [restoreFocus]);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    if (pendingAnchor) {
      setTab('comments');
    }
  }, [pendingAnchor]);

  // Source state
  const [sourceFiles, setSourceFiles] = useState<ArtifactSourceFile[]>([]);
  const [sourceStatus, setSourceStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [sourceLoadError, setSourceLoadError] = useState<string | null>(null);
  const [selectedFile, setSelectedFile] = useState<string>('index.html');
  const selectedFileRef = useRef(selectedFile);
  selectedFileRef.current = selectedFile;
  const [loadedSourceVersion, setLoadedSourceVersion] = useState<number>(activeVersion);
  const [isEditingSource, setIsEditingSource] = useState(false);
  const [sourceDraft, setSourceDraft] = useState('');
  const [savingSource, setSavingSource] = useState(false);
  const [sourceError, setSourceError] = useState<string | null>(null);
  const [sourceConflict, setSourceConflict] = useState(false);
  const [pendingDiscardAction, setPendingDiscardAction] = useState<
    { kind: 'close' } | { kind: 'select-file'; path: string } | null
  >(null);
  const { copied: copiedSrc, copy: copySrc } = useCopyFeedback(1400, {
    announceMessage: () => t('artifact.source.copied'),
  });

  // Diff state
  const latestVer = versions[versions.length - 1]?.n ?? activeVersion;
  const [diffFrom, setDiffFrom] = useState<number>(Math.max(1, latestVer - 1));
  const [diffTo, setDiffTo] = useState<number>(latestVer);
  const [diffFiles, setDiffFiles] = useState<ArtifactDiffFile[]>([]);
  const [expandedDiffPaths, setExpandedDiffPaths] = useState<Record<string, boolean>>({});
  const [diffStatus, setDiffStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [diffError, setDiffError] = useState<string | null>(null);

  const currentSource = sourceFiles.find((f) => f.path === selectedFile) ?? sourceFiles[0];
  const isHistoricalVersion = activeVersion < latestVer;
  const isBinaryFile = Boolean(currentSource?.binary);
  const isSourceEditable = Boolean(
    currentSource &&
      !isBinaryFile &&
      !isHistoricalVersion &&
      typeof currentSource.text === 'string',
  );
  const hasUnsavedChanges = Boolean(
    isEditingSource &&
      currentSource &&
      typeof currentSource.text === 'string' &&
      sourceDraft !== currentSource.text,
  );
  const hasUnsavedChangesRef = useRef(hasUnsavedChanges);
  hasUnsavedChangesRef.current = hasUnsavedChanges;

  const requestCloseDrawer = useCallback(() => {
    if (hasUnsavedChangesRef.current) {
      setPendingDiscardAction({ kind: 'close' });
      return;
    }
    onClose();
  }, [onClose]);

  useEscapeLayer(
    open,
    ESCAPE_LAYER_PRIORITY.ARTIFACT_INSPECTOR,
    () => {
      if (pendingDiscardAction) {
        setPendingDiscardAction(null);
        return true;
      }
      if (hasUnsavedChangesRef.current) {
        setPendingDiscardAction({ kind: 'close' });
        return true;
      }
      onClose();
      return true;
    },
  );

  // Comments state
  const [threads, setThreads] = useState<ArtifactCommentThread[]>([]);
  const [commentsStatus, setCommentsStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [commentsLoadError, setCommentsLoadError] = useState<string | null>(null);
  const [draftText, setDraftText] = useState('');
  const [submittingComment, setSubmittingComment] = useState(false);
  const [commentNotice, setCommentNotice] = useState<string | null>(null);
  const [commentError, setCommentError] = useState<{
    title: string;
    detail: string;
    retry?: () => void;
  } | null>(null);

  // DB state
  const [dbDocs, setDbDocs] = useState<ArtifactDbDoc[]>([]);
  const [dbStatus, setDbStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [dbLoadError, setDbLoadError] = useState<string | null>(null);
  const [editingDocPath, setEditingDocPath] = useState<string | null>(null);
  const [editingDocJson, setEditingDocJson] = useState('');
  const [dbError, setDbError] = useState<{
    title: string;
    detail: string;
    retry?: () => void;
  } | null>(null);

  const mountedRef = useRef(true);
  const sourceSeqRef = useRef(0);
  const diffSeqRef = useRef(0);
  const commentsSeqRef = useRef(0);
  const dbSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const newest = versions[versions.length - 1]?.n ?? activeVersion;
    setDiffTo(newest);
    setDiffFrom(activeVersion < newest ? activeVersion : Math.max(1, newest - 1));
  }, [versions, activeVersion]);

  useEffect(() => {
    setExpandedDiffPaths({});
  }, [artifactId, diffFrom, diffTo]);

  const loadSources = useCallback(
    async (options?: { version?: number; forceSync?: boolean }) => {
      const seq = ++sourceSeqRef.current;
      const targetVersion = options && 'version' in options ? options.version : activeVersion;
      setSourceStatus('loading');
      setSourceLoadError(null);
      const res = await fetchArtifactSources(artifactId, targetVersion);
      if (!mountedRef.current || seq !== sourceSeqRef.current) return;
      if (!res.ok) {
        setSourceStatus('error');
        setSourceLoadError(res.error);
        return;
      }
      setSourceStatus('ready');
      setSourceLoadError(null);
      if (hasUnsavedChangesRef.current && !options?.forceSync) {
        return;
      }
      setSourceFiles(res.data.files);
      setLoadedSourceVersion(res.data.version);
      if (res.data.files.length > 0) {
        const curSelected = selectedFileRef.current;
        const nextFile =
          res.data.files.find((f) => f.path === curSelected) ?? res.data.files[0]!;
        if (nextFile.path !== curSelected) {
          setSelectedFile(nextFile.path);
        }
        setSourceDraft(nextFile.text ?? '');
      } else {
        setSourceDraft('');
      }
      if (options?.forceSync) {
        setSourceError(null);
        setSourceConflict(false);
        setPendingDiscardAction(null);
      }
    },
    [artifactId, activeVersion],
  );

  const loadDiff = useCallback(async () => {
    const seq = ++diffSeqRef.current;
    if (versions.length < 2) {
      setDiffFiles([]);
      setDiffStatus('ready');
      setDiffError(null);
      return;
    }
    setDiffStatus('loading');
    setDiffError(null);
    const res = await fetchArtifactDiff(artifactId, diffFrom, diffTo);
    if (!mountedRef.current || seq !== diffSeqRef.current) return;
    if (!res.ok) {
      setDiffStatus('error');
      setDiffError(res.error);
      return;
    }
    setDiffFiles(res.data);
    setDiffStatus('ready');
    setDiffError(null);
  }, [artifactId, diffFrom, diffTo, versions.length]);

  const loadComments = useCallback(async () => {
    const seq = ++commentsSeqRef.current;
    setCommentsStatus('loading');
    setCommentsLoadError(null);
    const res = await fetchArtifactComments(artifactId);
    if (!mountedRef.current || seq !== commentsSeqRef.current) return;
    if (!res.ok) {
      setCommentsStatus('error');
      setCommentsLoadError(res.error);
      return;
    }
    setThreads(res.data);
    setCommentsStatus('ready');
    setCommentsLoadError(null);
  }, [artifactId]);

  const loadDb = useCallback(async () => {
    const seq = ++dbSeqRef.current;
    setDbStatus('loading');
    setDbLoadError(null);
    const res = await fetchArtifactDbDocs(artifactId);
    if (!mountedRef.current || seq !== dbSeqRef.current) return;
    if (!res.ok) {
      setDbStatus('error');
      setDbLoadError(res.error);
      return;
    }
    setDbDocs(res.data.docs);
    setDbStatus('ready');
    setDbLoadError(null);
  }, [artifactId]);

  useEffect(() => {
    if (!open) return;
    if (tab === 'source') void loadSources();
    else if (tab === 'diff') void loadDiff();
    else if (tab === 'comments') void loadComments();
    else if (tab === 'db') void loadDb();
  }, [open, tab, loadSources, loadDiff, loadComments, loadDb]);

  useEffect(() => {
    setIsEditingSource(false);
    setSourceError(null);
    setSourceConflict(false);
    setPendingDiscardAction(null);
  }, [artifactId]);

  useEffect(() => {
    if (isHistoricalVersion && isEditingSource && !hasUnsavedChanges) {
      setIsEditingSource(false);
      setSourceError(null);
      setSourceConflict(false);
    }
  }, [isHistoricalVersion, isEditingSource, hasUnsavedChanges]);

  const applySelectFile = useCallback(
    (nextPath: string) => {
      setSelectedFile(nextPath);
      const nextFile = sourceFiles.find((f) => f.path === nextPath);
      setSourceDraft(nextFile?.text ?? '');
      setIsEditingSource(false);
      setSourceError(null);
      setSourceConflict(false);
      setPendingDiscardAction(null);
    },
    [sourceFiles],
  );

  const handleSelectFile = useCallback(
    (nextPath: string) => {
      if (nextPath === selectedFile) return;
      if (hasUnsavedChanges) {
        setPendingDiscardAction({ kind: 'select-file', path: nextPath });
        return;
      }
      applySelectFile(nextPath);
    },
    [applySelectFile, hasUnsavedChanges, selectedFile],
  );

  const handleStartEditSource = useCallback(() => {
    if (!isSourceEditable || !currentSource) return;
    setSourceDraft(currentSource.text ?? '');
    setSourceError(null);
    setSourceConflict(false);
    setPendingDiscardAction(null);
    setIsEditingSource(true);
  }, [currentSource, isSourceEditable]);

  const handleRevertSource = useCallback(() => {
    if (!currentSource) return;
    setSourceDraft(currentSource.text ?? '');
    setSourceError(null);
    setSourceConflict(false);
    setPendingDiscardAction(null);
  }, [currentSource]);

  const handleReloadLatestSource = useCallback(async () => {
    await onVersionPublished?.(latestVer);
    await loadSources({ version: undefined, forceSync: true });
  }, [latestVer, loadSources, onVersionPublished]);

  const handleSaveSource = useCallback(async () => {
    if (!currentSource || !isEditingSource || savingSource || !hasUnsavedChanges) return;
    setSavingSource(true);
    setSourceError(null);
    setSourceConflict(false);
    setPendingDiscardAction(null);
    try {
      const res = await publishArtifactSourceUpdate({
        id: artifactId,
        baseVersion: loadedSourceVersion,
        files: { [currentSource.path]: sourceDraft },
      });
      if (!res.ok) {
        setSourceError(res.error);
        setSourceConflict(res.conflict);
        return;
      }
      const nextVersion = res.version.n;
      setLoadedSourceVersion(nextVersion);
      setSourceFiles((prev) =>
        prev.map((file) =>
          file.path === currentSource.path ? { ...file, text: sourceDraft } : file,
        ),
      );
      await onVersionPublished?.(nextVersion);
      await loadSources({ version: nextVersion, forceSync: true });
    } finally {
      setSavingSource(false);
    }
  }, [
    artifactId,
    currentSource,
    hasUnsavedChanges,
    isEditingSource,
    loadSources,
    loadedSourceVersion,
    onVersionPublished,
    savingSource,
    sourceDraft,
  ]);

  const handleConfirmDiscard = useCallback(() => {
    const action = pendingDiscardAction;
    setPendingDiscardAction(null);
    if (!action) return;
    if (action.kind === 'close') {
      setIsEditingSource(false);
      setSourceError(null);
      setSourceConflict(false);
      onClose();
    } else if (action.kind === 'select-file') {
      applySelectFile(action.path);
    }
  }, [applySelectFile, onClose, pendingDiscardAction]);

  const handleSubmitComment = async (sendToAgent: boolean) => {
    const text = draftText.trim();
    if (!text) return;
    setSubmittingComment(true);
    setCommentError(null);
    setCommentNotice(null);
    try {
      const res = await createArtifactComment(artifactId, {
        text,
        version: activeVersion,
        ...(pendingAnchor ? { anchor: pendingAnchor } : {}),
        sendToAgent,
      });
      if (!res.ok) {
        setCommentError({
          title: t('artifact.comments.saveFailedTitle'),
          detail: res.error || t('artifact.mutationFailedDesc'),
          retry: () => void handleSubmitComment(sendToAgent),
        });
        return;
      }
      setDraftText('');
      onClearPendingAnchor?.();
      if (sendToAgent) {
        if (res.agentDispatch?.ok) {
          setCommentNotice(t('artifact.comments.sent'));
        } else if (res.agentDispatch?.error) {
          setCommentError({
            title: t('artifact.comments.saveFailedTitle'),
            detail: res.agentDispatch.error,
          });
        }
      }
      await loadComments();
    } finally {
      setSubmittingComment(false);
    }
  };

  const handleToggleResolveComment = async (threadId: string, nextResolved: boolean) => {
    setCommentError(null);
    const res = await updateArtifactComment(artifactId, threadId, { resolved: nextResolved });
    if (!res.ok) {
      setCommentError({
        title: t('artifact.comments.resolveFailedTitle'),
        detail: res.error || t('artifact.mutationFailedDesc'),
        retry: () => void handleToggleResolveComment(threadId, nextResolved),
      });
      return;
    }
    await loadComments();
  };

  const handleDeleteComment = async (threadId: string) => {
    setCommentError(null);
    const res = await deleteArtifactComment(artifactId, threadId);
    if (!res.ok) {
      setCommentError({
        title: t('artifact.comments.deleteFailedTitle'),
        detail: res.error || t('artifact.mutationFailedDesc'),
        retry: () => void handleDeleteComment(threadId),
      });
      return;
    }
    await loadComments();
  };

  const handleSaveDbDoc = async (docPath: string) => {
    setDbError(null);
    let parsed: unknown;
    try {
      parsed = JSON.parse(editingDocJson);
    } catch {
      setDbError({
        title: t('artifact.db.saveFailedTitle'),
        detail: t('artifact.db.invalidJson'),
      });
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      setDbError({
        title: t('artifact.db.saveFailedTitle'),
        detail: t('artifact.db.invalidJson'),
      });
      return;
    }
    const res = await saveArtifactDbDoc(artifactId, docPath, parsed as Record<string, unknown>);
    if (!res.ok) {
      setDbError({
        title: t('artifact.db.saveFailedTitle'),
        detail: res.error || t('artifact.mutationFailedDesc'),
        retry: () => void handleSaveDbDoc(docPath),
      });
      return;
    }
    setEditingDocPath(null);
    await loadDb();
  };

  const handleClearDb = async () => {
    setDbError(null);
    const res = await deleteArtifactDbDoc(artifactId);
    if (!res.ok) {
      setDbError({
        title: t('artifact.db.clearFailedTitle'),
        detail: res.error || t('artifact.mutationFailedDesc'),
        retry: () => void handleClearDb(),
      });
      return;
    }
    await loadDb();
  };

  const handleDeleteDbDoc = async (docPath: string) => {
    setDbError(null);
    const res = await deleteArtifactDbDoc(artifactId, docPath);
    if (!res.ok) {
      setDbError({
        title: t('artifact.db.deleteFailedTitle'),
        detail: res.error || t('artifact.mutationFailedDesc'),
        retry: () => void handleDeleteDbDoc(docPath),
      });
      return;
    }
    await loadDb();
  };

  const drawerContent = (
    <aside
      ref={drawerRef}
      className="hi0-art-drawer"
      data-overlay={overlayMode ? 'true' : undefined}
      tabIndex={-1}
      aria-label={t('artifact.inspect')}
    >
      <Tabs.Root
        value={tab}
        onValueChange={(next) => setTab(next as ArtifactInspectorTab)}
        style={{ display: 'contents' }}
      >
        <div className="hi0-art-drawer__head">
          <Tabs.List className="hi0-art-drawer__tabs" aria-label={t('artifact.inspect')}>
            <Tabs.Trigger value="source" className="hi0-art-drawer__tab">
              <Code2 size={13} aria-hidden="true" />
              <span>{t('artifact.tabs.source')}</span>
            </Tabs.Trigger>
            <Tabs.Trigger value="diff" className="hi0-art-drawer__tab">
              <GitCompare size={13} aria-hidden="true" />
              <span>{t('artifact.tabs.diff')}</span>
            </Tabs.Trigger>
            <Tabs.Trigger value="comments" className="hi0-art-drawer__tab">
              <MessageSquare size={13} aria-hidden="true" />
              <span>{t('artifact.tabs.comments')}</span>
            </Tabs.Trigger>
            <Tabs.Trigger value="db" className="hi0-art-drawer__tab">
              <Database size={13} aria-hidden="true" />
              <span>{t('artifact.tabs.db')}</span>
            </Tabs.Trigger>
          </Tabs.List>

          <ChromeButton
            className="hi0-art-vp-btn"
            aria-label={t('artifact.closeInspector')}
            title={t('artifact.closeInspector')}
            onClick={requestCloseDrawer}
          >
            <X size={14} aria-hidden="true" />
          </ChromeButton>
        </div>

        <Tabs.Content value="source" className="hi0-art-drawer__body">
            <div className="hi0-art-code-bar">
              <div className="hi0-art-code-bar__meta">
                <Select
                  label={t('artifact.tabs.source')}
                  hideLabel
                  size="sm"
                  className="hi0-art-version-select"
                  value={currentSource?.path ?? 'index.html'}
                  onValueChange={handleSelectFile}
                  options={
                    sourceFiles.length > 0
                      ? sourceFiles.map((f) => ({ value: f.path, label: f.path }))
                      : [{ value: 'index.html', label: 'index.html' }]
                  }
                />
                {hasUnsavedChanges ? (
                  <span className="hi0-art-source-unsaved" data-testid="source-unsaved-indicator">
                    {t('artifact.source.unsaved')}
                  </span>
                ) : null}
              </div>

              <div className="hi0-art-code-bar__actions">
                {isEditingSource ? (
                  <>
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={!hasUnsavedChanges || savingSource}
                      onClick={handleRevertSource}
                    >
                      <RotateCcw size={12} aria-hidden="true" />
                      <span>{t('artifact.source.revert')}</span>
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      aria-label={copiedSrc ? t('artifact.source.copied') : t('artifact.source.copy')}
                      title={copiedSrc ? t('artifact.source.copied') : t('artifact.source.copy')}
                      onClick={() => void copySrc(sourceDraft)}
                    >
                      {copiedSrc ? (
                        <Check size={12} aria-hidden="true" />
                      ) : (
                        <Copy size={12} aria-hidden="true" />
                      )}
                    </Button>
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={!hasUnsavedChanges || savingSource}
                      onClick={() => void handleSaveSource()}
                    >
                      <span>
                        {savingSource
                          ? t('artifact.source.saving')
                          : t('artifact.source.saveApply')}
                      </span>
                    </Button>
                  </>
                ) : (
                  <>
                    {currentSource ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={!isSourceEditable}
                        onClick={handleStartEditSource}
                      >
                        <Pencil size={12} aria-hidden="true" />
                        <span>{t('artifact.source.edit')}</span>
                      </Button>
                    ) : null}
                    {currentSource && typeof currentSource.text === 'string' ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => void copySrc(currentSource.text!)}
                      >
                        {copiedSrc ? (
                          <Check size={12} aria-hidden="true" />
                        ) : (
                          <Copy size={12} aria-hidden="true" />
                        )}
                        <span>
                          {copiedSrc ? t('artifact.source.copied') : t('artifact.source.copy')}
                        </span>
                      </Button>
                    ) : null}
                  </>
                )}
              </div>
            </div>
            {pendingDiscardAction ? (
              <div className="hi0-art-source-banner" data-tone="warning" role="alert">
                <div className="hi0-art-source-banner__msg">
                  {t('artifact.source.unsavedConfirm')}
                </div>
                <div className="hi0-art-source-banner__actions">
                  <Button size="sm" variant="danger" onClick={handleConfirmDiscard}>
                    {t('artifact.source.discard')}
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => setPendingDiscardAction(null)}
                  >
                    {t('artifact.source.keepEditing')}
                  </Button>
                </div>
              </div>
            ) : null}

            {sourceError ? (
              <div className="hi0-art-source-banner" data-tone="error" role="alert">
                <div className="hi0-art-source-banner__msg">
                  {sourceConflict ? t('artifact.source.conflictHint') : sourceError}
                </div>
                {sourceConflict ? (
                  <>
                    <div className="hi0-art-source-banner__msg">{sourceError}</div>
                    <div className="hi0-art-source-banner__actions">
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => void handleReloadLatestSource()}
                      >
                        <RefreshCw size={12} aria-hidden="true" />
                        <span>{t('artifact.source.reloadLatest')}</span>
                      </Button>
                    </div>
                  </>
                ) : null}
              </div>
            ) : null}

            {currentSource && isBinaryFile ? (
              <div className="hi0-art-source-banner" data-tone="info" role="status">
                <div className="hi0-art-source-banner__msg">
                  {t('artifact.source.readOnlyBinary')}
                </div>
              </div>
            ) : currentSource && isHistoricalVersion ? (
              <div className="hi0-art-source-banner" data-tone="info" role="status">
                <div className="hi0-art-source-banner__msg">
                  {t('artifact.source.readOnlyHistorical', {
                    version: activeVersion,
                    latest: latestVer,
                  })}
                </div>
              </div>
            ) : null}

            {sourceStatus === 'loading' && sourceFiles.length === 0 ? (
              <div className="hi0-art-loading-hint" data-inspector-state="loading" role="status">
                <Loader2 size={14} className="hi0-art-spin" aria-hidden="true" />
                <span>{t('artifact.inspector.loading')}</span>
              </div>
            ) : sourceStatus === 'error' ? (
              <Alert tone="danger" title={t('artifact.source.loadErrorTitle')}>
                <div className="hi0-art-alert-body">
                  <span>{sourceLoadError || t('artifact.loadErrorDesc')}</span>
                  <Button size="sm" variant="secondary" onClick={() => void loadSources()}>
                    {t('artifact.retry')}
                  </Button>
                </div>
              </Alert>
            ) : currentSource && !isBinaryFile && typeof currentSource.text === 'string' ? (
              isEditingSource ? (
                <div className="hi0-art-source-editor-wrap">
                  <Textarea
                    label={t('artifact.source.editorLabel', { file: currentSource.path })}
                    hideLabel
                    className="hi0-art-source-textarea"
                    value={sourceDraft}
                    spellCheck={false}
                    autoCapitalize="off"
                    autoCorrect="off"
                    disabled={savingSource}
                    onChange={(ev) => setSourceDraft(ev.target.value)}
                    onKeyDown={(ev) => {
                      if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 's') {
                        ev.preventDefault();
                        void handleSaveSource();
                      }
                    }}
                  />
                </div>
              ) : (
                <pre className="hi0-art-code-pre">{currentSource.text}</pre>
              )
            ) : !currentSource ? (
              <div className="hi0-art-empty-hint">{t('artifact.source.empty')}</div>
            ) : null}
        </Tabs.Content>

        <Tabs.Content value="diff" className="hi0-art-drawer__body">
          {versions.length < 2 ? (
            <div className="hi0-art-empty-hint">{t('artifact.diff.needTwo')}</div>
          ) : (
            <>
              <div className="hi0-art-diff-controls">
                <div className="hi0-art-diff-controls__pickers">
                  <span>{t('artifact.diff.from')}</span>
                  <Select
                    label={t('artifact.diff.from')}
                    hideLabel
                    size="sm"
                    className="hi0-art-version-select"
                    value={String(diffFrom)}
                    onValueChange={(val) => setDiffFrom(Number(val))}
                    options={versions.map((v) => ({ value: String(v.n), label: `v${v.n}` }))}
                  />
                  <span>{t('artifact.diff.to')}</span>
                  <Select
                    label={t('artifact.diff.to')}
                    hideLabel
                    size="sm"
                    className="hi0-art-version-select"
                    value={String(diffTo)}
                    onValueChange={(val) => setDiffTo(Number(val))}
                    options={versions.map((v) => ({ value: String(v.n), label: `v${v.n}` }))}
                  />
                </div>
                {(() => {
                  const restoreTarget =
                    diffFrom !== latestVer ? diffFrom : diffTo !== latestVer ? diffTo : null;
                  if (!onRestoreVersion || restoreTarget === null) return null;
                  return (
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      className="hi0-art-diff-controls__restore tabular-nums"
                      data-action="artifact-diff-restore"
                      disabled={restoringVersion}
                      onClick={() => void onRestoreVersion(restoreTarget)}
                    >
                      <RotateCcw size={12} aria-hidden="true" />
                      <span>
                        {restoringVersion
                          ? t('artifact.history.restoring')
                          : t('artifact.history.restoreVersion', { version: restoreTarget })}
                      </span>
                    </Button>
                  );
                })()}
              </div>
              {diffStatus === 'loading' && diffFiles.length === 0 ? (
                <div className="hi0-art-loading-hint" data-inspector-state="loading" role="status">
                  <Loader2 size={14} className="hi0-art-spin" aria-hidden="true" />
                  <span>{t('artifact.inspector.loading')}</span>
                </div>
              ) : diffStatus === 'error' ? (
                <Alert tone="danger" title={t('artifact.diff.loadErrorTitle')}>
                  <div className="hi0-art-alert-body">
                    <span>{diffError || t('artifact.loadErrorDesc')}</span>
                    <Button size="sm" variant="secondary" onClick={() => void loadDiff()}>
                      {t('artifact.retry')}
                    </Button>
                  </div>
                </Alert>
              ) : diffFiles.filter((f) => f.status !== 'unchanged').length === 0 ? (
                <div className="hi0-art-empty-hint">{t('artifact.diff.unchanged')}</div>
              ) : (
                diffFiles
                  .filter((f) => f.status !== 'unchanged')
                  .map((file) => (
                    <div key={file.path} className="hi0-art-diff-file">
                      <div className="hi0-art-diff-file__head">
                        <span>{file.path}</span>
                        <span>{file.status}</span>
                      </div>
                      {(() => {
                        const keep = new Uint8Array(file.lines.length);
                        const ctx = 3;
                        for (let i = 0; i < file.lines.length; i += 1) {
                          if (file.lines[i]!.kind !== 'context') {
                            const lo = Math.max(0, i - ctx);
                            const hi = Math.min(file.lines.length - 1, i + ctx);
                            for (let k = lo; k <= hi; k += 1) keep[k] = 1;
                          }
                        }
                        const allItems: Array<
                          | { type: 'gap'; key: string }
                          | { type: 'line'; key: string; kind: 'context' | 'add' | 'del'; text: string }
                        > = [];
                        let skipping = false;
                        for (let i = 0; i < file.lines.length; i += 1) {
                          if (!keep[i]) {
                            if (!skipping && allItems.length > 0) {
                              allItems.push({ type: 'gap', key: `gap-${i}` });
                            }
                            skipping = true;
                            continue;
                          }
                          skipping = false;
                          const row = file.lines[i]!;
                          allItems.push({ type: 'line', key: `l-${i}`, kind: row.kind, text: row.text });
                        }
                        const isExpanded = Boolean(expandedDiffPaths[file.path]);
                        const hiddenCount =
                          !isExpanded && allItems.length > DIFF_LINE_CAP
                            ? allItems.length - DIFF_LINE_CAP
                            : 0;
                        const rendered = hiddenCount > 0 ? allItems.slice(0, DIFF_LINE_CAP) : allItems;
                        return (
                          <>
                            <div className="hi0-art-diff-lines">
                              {rendered.map((item) =>
                                item.type === 'gap' ? (
                                  <div key={item.key} className="hi0-art-diff-line" data-kind="context">
                                    {'  ···'}
                                  </div>
                                ) : (
                                  <div key={item.key} className="hi0-art-diff-line" data-kind={item.kind}>
                                    {`${item.kind === 'add' ? '+' : item.kind === 'del' ? '-' : ' '} ${item.text}`}
                                  </div>
                                ),
                              )}
                            </div>
                            {hiddenCount > 0 ? (
                              <div className="hi0-art-diff-truncated">
                                <span>{t('artifact.diff.truncatedNotice', { count: hiddenCount })}</span>
                                <Button
                                  size="sm"
                                  variant="secondary"
                                  onClick={() =>
                                    setExpandedDiffPaths((prev) => ({ ...prev, [file.path]: true }))
                                  }
                                >
                                  {t('artifact.diff.showAll')}
                                </Button>
                              </div>
                            ) : null}
                          </>
                        );
                      })()}
                    </div>
                  ))
              )}
            </>
          )}
        </Tabs.Content>

        <Tabs.Content value="comments" className="hi0-art-drawer__body">
            {commentError ? (
              <Alert
                tone="danger"
                title={commentError.title}
                onDismiss={() => setCommentError(null)}
              >
                <div className="hi0-art-alert-body">
                  <span>{commentError.detail}</span>
                  {commentError.retry ? (
                    <Button size="sm" variant="secondary" onClick={commentError.retry}>
                      {t('artifact.retry')}
                    </Button>
                  ) : null}
                </div>
              </Alert>
            ) : null}
            {pendingAnchor ? (
              <div className="hi0-art-anchor-pill">
                <span title={pendingAnchor.selector}>
                  {`${t('artifact.comments.pinnedTarget')}: ${formatAnchorDisplay(pendingAnchor) || 'region'}`}
                </span>
                {onClearPendingAnchor ? (
                  <ChromeButton
                    className="hi0-art-vp-btn"
                    aria-label={t('artifact.comments.clearAnchor')}
                    onClick={onClearPendingAnchor}
                  >
                    <X size={12} aria-hidden="true" />
                  </ChromeButton>
                ) : null}
              </div>
            ) : null}

            <div className="hi0-art-composer">
              <Textarea
                label={t('artifact.tabs.comments')}
                hideLabel
                rows={3}
                value={draftText}
                placeholder={t('artifact.comments.placeholder')}
                error={commentError?.detail}
                onChange={(ev) => {
                  setDraftText(ev.target.value);
                  if (commentError) setCommentError(null);
                }}
              />
              <div className="hi0-art-comment-actions">
                <Button
                  size="sm"
                  variant="primary"
                  disabled={submittingComment || !draftText.trim()}
                  onClick={() => void handleSubmitComment(true)}
                >
                  <Send size={12} aria-hidden="true" />
                  <span>
                    {submittingComment
                      ? t('artifact.comments.sending')
                      : t('artifact.comments.askAgent')}
                  </span>
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={submittingComment || !draftText.trim()}
                  onClick={() => void handleSubmitComment(false)}
                >
                  <span>{t('artifact.comments.add')}</span>
                </Button>
              </div>
              {commentNotice ? (
                <div className="hi0-art-status-msg" role="status" aria-live="polite">
                  {commentNotice}
                </div>
              ) : null}
            </div>

            {commentsStatus === 'loading' && threads.length === 0 ? (
              <div className="hi0-art-loading-hint" data-inspector-state="loading" role="status">
                <Loader2 size={14} className="hi0-art-spin" aria-hidden="true" />
                <span>{t('artifact.inspector.loading')}</span>
              </div>
            ) : commentsStatus === 'error' ? (
              <Alert tone="danger" title={t('artifact.comments.loadErrorTitle')}>
                <div className="hi0-art-alert-body">
                  <span>{commentsLoadError || t('artifact.loadErrorDesc')}</span>
                  <Button size="sm" variant="secondary" onClick={() => void loadComments()}>
                    {t('artifact.retry')}
                  </Button>
                </div>
              </Alert>
            ) : threads.length === 0 ? (
              <div className="hi0-art-empty-hint">{t('artifact.comments.empty')}</div>
            ) : (
              threads.map((th) => (
                <div
                  key={th.id}
                  className="hi0-art-comment-card"
                  data-resolved={th.resolved ? 'true' : 'false'}
                >
                  <div className="hi0-art-comment-meta">
                    <span>{`v${th.version}`}</span>
                    {th.visitor ? (
                      <Badge tone="info" size="sm">{t('artifact.comments.visitorBadge')}</Badge>
                    ) : null}
                    {(() => {
                      const anchorText = formatAnchorDisplay(th.anchor);
                      return anchorText ? <span title={th.anchor?.selector}>{anchorText}</span> : null;
                    })()}
                  </div>
                  {th.messages.map((m) => (
                    <div key={m.id} className="hi0-art-comment-body">
                      {m.text}
                    </div>
                  ))}
                  {!th.visitor ? (
                    <div className="hi0-art-comment-actions">
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => void handleToggleResolveComment(th.id, !th.resolved)}
                      >
                        {th.resolved
                          ? t('artifact.comments.reopen')
                          : t('artifact.comments.resolve')}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => void handleDeleteComment(th.id)}
                      >
                        <Trash2 size={12} aria-hidden="true" />
                        <span>{t('artifact.comments.delete')}</span>
                      </Button>
                    </div>
                  ) : null}
                </div>
              ))
            )}
        </Tabs.Content>

        <Tabs.Content value="db" className="hi0-art-drawer__body">
            <div className="hi0-art-code-bar">
              <span className="hi0-art-empty-hint">
                {t('artifact.db.docsCount', { count: dbDocs.length })}
              </span>
              <div className="hi0-art-comment-actions">
                <Button size="sm" variant="secondary" onClick={() => void loadDb()}>
                  <RefreshCw size={12} aria-hidden="true" />
                  <span>{t('artifact.db.refresh')}</span>
                </Button>
                {dbDocs.length > 0 ? (
                  <Button
                    size="sm"
                    variant="danger"
                    onClick={() => void handleClearDb()}
                  >
                    <span>{t('artifact.db.clearAll')}</span>
                  </Button>
                ) : null}
              </div>
            </div>
            {dbError ? (
              <Alert
                tone="danger"
                title={dbError.title}
                onDismiss={() => setDbError(null)}
              >
                <div className="hi0-art-alert-body">
                  <span>{dbError.detail}</span>
                  {dbError.retry ? (
                    <Button size="sm" variant="secondary" onClick={dbError.retry}>
                      {t('artifact.retry')}
                    </Button>
                  ) : null}
                </div>
              </Alert>
            ) : null}
            {dbStatus === 'loading' && dbDocs.length === 0 ? (
              <div className="hi0-art-loading-hint" data-inspector-state="loading" role="status" aria-live="polite">
                <Loader2 size={14} className="hi0-art-spin" aria-hidden="true" />
                <span>{t('artifact.inspector.loading')}</span>
              </div>
            ) : dbStatus === 'error' ? (
              <Alert tone="danger" title={t('artifact.db.loadErrorTitle')}>
                <div className="hi0-art-alert-body">
                  <span>{dbLoadError || t('artifact.loadErrorDesc')}</span>
                  <Button size="sm" variant="secondary" onClick={() => void loadDb()}>
                    {t('artifact.retry')}
                  </Button>
                </div>
              </Alert>
            ) : dbDocs.length === 0 ? (
              <div className="hi0-art-empty-hint">{t('artifact.db.empty')}</div>
            ) : (
              <div className="hi0-art-db-list">
                {dbDocs.map((doc) => {
                  const isEditing = editingDocPath === doc.path;
                  return (
                    <div key={doc.path} className="hi0-art-db-row">
                      <div className="hi0-art-db-row__head">
                        <span>{doc.path}</span>
                        <div className="hi0-art-comment-actions">
                          {isEditing ? (
                            <>
                              <Button
                                size="sm"
                                variant="primary"
                                onClick={() => void handleSaveDbDoc(doc.path)}
                              >
                                {t('artifact.db.saveDoc')}
                              </Button>
                              <Button
                                size="sm"
                                variant="secondary"
                                onClick={() => {
                                  setEditingDocPath(null);
                                  setEditingDocJson('');
                                  setDbError(null);
                                }}
                              >
                                {t('artifact.db.cancelEdit')}
                              </Button>
                            </>
                          ) : (
                            <Button
                              size="sm"
                              variant="secondary"
                              aria-label={t('artifact.db.editDocAria', { path: doc.path })}
                              onClick={() => {
                                setEditingDocPath(doc.path);
                                setEditingDocJson(JSON.stringify(doc.data, null, 2));
                                setDbError(null);
                              }}
                            >
                              {t('artifact.db.editDoc')}
                            </Button>
                          )}
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-label={t('artifact.db.deleteDocAria', { path: doc.path })}
                            title={t('artifact.db.deleteDocAria', { path: doc.path })}
                            onClick={() => void handleDeleteDbDoc(doc.path)}
                          >
                            <Trash2 size={12} aria-hidden="true" />
                          </Button>
                        </div>
                      </div>
                      {isEditing ? (
                        <Textarea
                          label={doc.path}
                          hideLabel
                          rows={6}
                          value={editingDocJson}
                          error={dbError?.detail}
                          onChange={(ev) => {
                            setEditingDocJson(ev.target.value);
                            if (dbError) setDbError(null);
                          }}
                        />
                      ) : (
                        <pre className="hi0-art-code-pre">
                          {JSON.stringify(doc.data, null, 2)}
                        </pre>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
        </Tabs.Content>
      </Tabs.Root>
    </aside>
  );

  if (overlayMode) {
    return (
      <OverlayDialog
        open={open}
        modal={true}
        asChild
        container={overlayContainer}
        aria-label={t('artifact.inspect')}
        returnFocusRef={returnFocusRef}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) requestCloseDrawer();
        }}
        onEscapeKeyDown={(ev) => {
          if (hasHigherEscapeLayer(ESCAPE_LAYER_PRIORITY.ARTIFACT_INSPECTOR)) {
            ev.preventDefault();
          }
        }}
        onPointerDownOutside={(ev) => {
          const target = (ev.detail?.originalEvent?.target ?? ev.target) as Element | null;
          if (
            target?.closest?.(
              '.hi0-art-menu-trigger, .hi0-art-version-pill, [data-artifact-inspector-toggle="true"]',
            )
          ) {
            ev.preventDefault();
          }
        }}
      >
        {open ? drawerContent : null}
      </OverlayDialog>
    );
  }

  if (!open) return null;

  return drawerContent;
}
