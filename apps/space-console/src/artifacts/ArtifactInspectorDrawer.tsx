import {
  Check,
  Code2,
  Copy,
  Database,
  GitCompare,
  Loader2,
  MessageSquare,
  RefreshCw,
  Send,
  Trash2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useI18n, useI18nNamespace } from '../i18n';
import { useCopyFeedback } from '../lib/clipboard';
import { ESCAPE_LAYER_PRIORITY, useEscapeLayer } from '../lib/escape-stack';
import { Alert, Badge, Button, ChromeButton, Select, Textarea } from '../ui';
import {
  createArtifactComment,
  deleteArtifactComment,
  deleteArtifactDbDoc,
  fetchArtifactComments,
  fetchArtifactDbDocs,
  fetchArtifactDiff,
  fetchArtifactSources,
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
  artifactId: string;
  activeVersion: number;
  versions: readonly ArtifactVersionSummary[];
  initialTab?: ArtifactInspectorTab;
  pendingAnchor?: ArtifactCommentAnchor | null;
  onClearPendingAnchor?: () => void;
  overlayMode?: boolean;
  onClose: () => void;
}

export function ArtifactInspectorDrawer({
  artifactId,
  activeVersion,
  versions,
  initialTab = 'source',
  pendingAnchor = null,
  onClearPendingAnchor,
  overlayMode = false,
  onClose,
}: ArtifactInspectorDrawerProps) {
  const { t } = useI18n();
  useI18nNamespace('artifacts');
  const [tab, setTab] = useState<ArtifactInspectorTab>(initialTab);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    if (pendingAnchor) {
      setTab('comments');
    }
  }, [pendingAnchor]);

  useEscapeLayer(
    true,
    ESCAPE_LAYER_PRIORITY.ARTIFACT_INSPECTOR,
    () => {
      onClose();
      return true;
    },
  );

  // Source state
  const [sourceFiles, setSourceFiles] = useState<ArtifactSourceFile[]>([]);
  const [sourceStatus, setSourceStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [sourceError, setSourceError] = useState<string | null>(null);
  const [selectedFile, setSelectedFile] = useState<string>('index.html');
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
    setDiffFrom(Math.max(1, newest - 1));
  }, [versions, activeVersion]);

  useEffect(() => {
    setExpandedDiffPaths({});
  }, [artifactId, diffFrom, diffTo]);

  const loadSources = useCallback(async () => {
    const seq = ++sourceSeqRef.current;
    setSourceStatus('loading');
    setSourceError(null);
    const res = await fetchArtifactSources(artifactId, activeVersion);
    if (!mountedRef.current || seq !== sourceSeqRef.current) return;
    if (!res.ok) {
      setSourceStatus('error');
      setSourceError(res.error);
      return;
    }
    setSourceFiles(res.data.files);
    setSourceStatus('ready');
    setSourceError(null);
    if (res.data.files.length > 0) {
      setSelectedFile((cur) =>
        res.data.files.some((f) => f.path === cur) ? cur : res.data.files[0]!.path,
      );
    }
  }, [artifactId, activeVersion]);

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
    if (tab === 'source') void loadSources();
    else if (tab === 'diff') void loadDiff();
    else if (tab === 'comments') void loadComments();
    else if (tab === 'db') void loadDb();
  }, [tab, loadSources, loadDiff, loadComments, loadDb]);

  const currentSource = sourceFiles.find((f) => f.path === selectedFile) ?? sourceFiles[0];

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

  return (
    <aside
      className="hi0-art-drawer"
      data-overlay={overlayMode ? 'true' : undefined}
      aria-label={t('artifact.inspect')}
    >
      <div className="hi0-art-drawer__head">
        <div className="hi0-art-drawer__tabs" role="tablist">
          <ChromeButton
            role="tab"
            aria-selected={tab === 'source'}
            className="hi0-art-drawer__tab"
            data-active={tab === 'source' ? 'true' : 'false'}
            onClick={() => setTab('source')}
          >
            <Code2 size={13} aria-hidden="true" />
            <span>{t('artifact.tabs.source')}</span>
          </ChromeButton>
          <ChromeButton
            role="tab"
            aria-selected={tab === 'diff'}
            className="hi0-art-drawer__tab"
            data-active={tab === 'diff' ? 'true' : 'false'}
            onClick={() => setTab('diff')}
          >
            <GitCompare size={13} aria-hidden="true" />
            <span>{t('artifact.tabs.diff')}</span>
          </ChromeButton>
          <ChromeButton
            role="tab"
            aria-selected={tab === 'comments'}
            className="hi0-art-drawer__tab"
            data-active={tab === 'comments' ? 'true' : 'false'}
            onClick={() => setTab('comments')}
          >
            <MessageSquare size={13} aria-hidden="true" />
            <span>{t('artifact.tabs.comments')}</span>
          </ChromeButton>
          <ChromeButton
            role="tab"
            aria-selected={tab === 'db'}
            className="hi0-art-drawer__tab"
            data-active={tab === 'db' ? 'true' : 'false'}
            onClick={() => setTab('db')}
          >
            <Database size={13} aria-hidden="true" />
            <span>{t('artifact.tabs.db')}</span>
          </ChromeButton>
        </div>

        <ChromeButton
          className="hi0-art-vp-btn"
          aria-label={t('artifact.closeInspector')}
          title={t('artifact.closeInspector')}
          onClick={onClose}
        >
          <X size={14} aria-hidden="true" />
        </ChromeButton>
      </div>

      <div className="hi0-art-drawer__body">
        {tab === 'source' ? (
          <>
            <div className="hi0-art-code-bar">
              <Select
                label={t('artifact.tabs.source')}
                hideLabel
                size="sm"
                className="hi0-art-version-select"
                value={currentSource?.path ?? 'index.html'}
                onValueChange={(val) => setSelectedFile(val)}
                options={
                  sourceFiles.length > 0
                    ? sourceFiles.map((f) => ({ value: f.path, label: f.path }))
                    : [{ value: 'index.html', label: 'index.html' }]
                }
              />
              {currentSource?.text ? (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => void copySrc(currentSource.text!)}
                >
                  {copiedSrc ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                  <span>{copiedSrc ? t('artifact.source.copied') : t('artifact.source.copy')}</span>
                </Button>
              ) : null}
            </div>
            {sourceStatus === 'loading' && sourceFiles.length === 0 ? (
              <div className="hi0-art-loading-hint" data-inspector-state="loading" role="status">
                <Loader2 size={14} className="hi0-art-spin" aria-hidden="true" />
                <span>{t('artifact.inspector.loading')}</span>
              </div>
            ) : sourceStatus === 'error' ? (
              <Alert tone="danger" title={t('artifact.source.loadErrorTitle')}>
                <div className="hi0-art-alert-body">
                  <span>{sourceError || t('artifact.loadErrorDesc')}</span>
                  <Button size="sm" variant="secondary" onClick={() => void loadSources()}>
                    {t('artifact.retry')}
                  </Button>
                </div>
              </Alert>
            ) : currentSource?.text ? (
              <pre className="hi0-art-code-pre">{currentSource.text}</pre>
            ) : (
              <div className="hi0-art-empty-hint">{t('artifact.source.empty')}</div>
            )}
          </>
        ) : null}

        {tab === 'diff' ? (
          versions.length < 2 ? (
            <div className="hi0-art-empty-hint">{t('artifact.diff.needTwo')}</div>
          ) : (
            <>
              <div className="hi0-art-diff-controls">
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
          )
        ) : null}

        {tab === 'comments' ? (
          <>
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
          </>
        ) : null}

        {tab === 'db' ? (
          <>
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
                            aria-label={t('artifact.comments.delete')}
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
          </>
        ) : null}
      </div>
    </aside>
  );
}
