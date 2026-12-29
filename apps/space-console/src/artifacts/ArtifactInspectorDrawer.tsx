import {
  Check,
  Code2,
  Copy,
  Database,
  GitCompare,
  MessageSquare,
  RefreshCw,
  Send,
  Trash2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { useI18n, useI18nNamespace } from '../i18n';
import { useCopyFeedback } from '../lib/clipboard';
import { ESCAPE_LAYER_PRIORITY, hasHigherEscapeLayer, useEscapeLayer } from '../lib/escape-stack';
import { Badge, Button, ChromeButton, OverlayDialog, Select, Textarea } from '../ui';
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

export interface ArtifactInspectorDrawerProps {
  open?: boolean;
  artifactId: string;
  activeVersion: number;
  versions: readonly ArtifactVersionSummary[];
  initialTab?: ArtifactInspectorTab;
  pendingAnchor?: ArtifactCommentAnchor | null;
  onClearPendingAnchor?: () => void;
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

  useEscapeLayer(
    open,
    ESCAPE_LAYER_PRIORITY.ARTIFACT_INSPECTOR,
    () => {
      onClose();
      return true;
    },
  );

  // Source state
  const [sourceFiles, setSourceFiles] = useState<ArtifactSourceFile[]>([]);
  const [selectedFile, setSelectedFile] = useState<string>('index.html');
  const { copied: copiedSrc, copy: copySrc } = useCopyFeedback(1400, {
    announceMessage: () => t('artifact.source.copied'),
  });

  // Diff state
  const latestVer = versions[versions.length - 1]?.n ?? activeVersion;
  const [diffFrom, setDiffFrom] = useState<number>(Math.max(1, latestVer - 1));
  const [diffTo, setDiffTo] = useState<number>(latestVer);
  const [diffFiles, setDiffFiles] = useState<ArtifactDiffFile[]>([]);

  // Comments state
  const [threads, setThreads] = useState<ArtifactCommentThread[]>([]);
  const [draftText, setDraftText] = useState('');
  const [submittingComment, setSubmittingComment] = useState(false);
  const [commentNotice, setCommentNotice] = useState<string | null>(null);
  const [commentError, setCommentError] = useState<string | null>(null);

  // DB state
  const [dbDocs, setDbDocs] = useState<ArtifactDbDoc[]>([]);
  const [editingDocPath, setEditingDocPath] = useState<string | null>(null);
  const [editingDocJson, setEditingDocJson] = useState('');
  const [dbError, setDbError] = useState<string | null>(null);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    if (pendingAnchor) {
      setTab('comments');
    }
  }, [pendingAnchor]);

  useEffect(() => {
    const newest = versions[versions.length - 1]?.n ?? activeVersion;
    setDiffTo(newest);
    setDiffFrom(Math.max(1, newest - 1));
  }, [versions, activeVersion]);

  const loadSources = useCallback(async () => {
    const res = await fetchArtifactSources(artifactId, activeVersion);
    setSourceFiles(res.files);
    if (res.files.length > 0 && !res.files.some((f) => f.path === selectedFile)) {
      setSelectedFile(res.files[0].path);
    }
  }, [artifactId, activeVersion, selectedFile]);

  const loadDiff = useCallback(async () => {
    if (versions.length < 2) {
      setDiffFiles([]);
      return;
    }
    const res = await fetchArtifactDiff(artifactId, diffFrom, diffTo);
    setDiffFiles(res);
  }, [artifactId, diffFrom, diffTo, versions.length]);

  const loadComments = useCallback(async () => {
    const list = await fetchArtifactComments(artifactId);
    setThreads(list);
  }, [artifactId]);

  const loadDb = useCallback(async () => {
    const res = await fetchArtifactDbDocs(artifactId);
    setDbDocs(res.docs);
  }, [artifactId]);

  useEffect(() => {
    if (!open) return;
    if (tab === 'source') void loadSources();
    else if (tab === 'diff') void loadDiff();
    else if (tab === 'comments') void loadComments();
    else if (tab === 'db') void loadDb();
  }, [open, tab, loadSources, loadDiff, loadComments, loadDb]);

  const currentSource = sourceFiles.find((f) => f.path === selectedFile) ?? sourceFiles[0];
  const editingRowActive =
    editingDocPath !== null && dbDocs.some((doc) => doc.path === editingDocPath);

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
        setCommentError(res.error || 'Failed');
        return;
      }
      setDraftText('');
      onClearPendingAnchor?.();
      if (sendToAgent) {
        if (res.agentDispatch?.ok) {
          setCommentNotice(t('artifact.comments.sent'));
        } else if (res.agentDispatch?.error) {
          setCommentError(res.agentDispatch.error);
        }
      }
      await loadComments();
    } finally {
      setSubmittingComment(false);
    }
  };

  const handleSaveDbDoc = async (docPath: string) => {
    setDbError(null);
    let parsed: unknown;
    try {
      parsed = JSON.parse(editingDocJson);
    } catch {
      setDbError(t('artifact.db.invalidJson'));
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      setDbError(t('artifact.db.invalidJson'));
      return;
    }
    const res = await saveArtifactDbDoc(artifactId, docPath, parsed as Record<string, unknown>);
    if (!res.ok) {
      setDbError(res.error || 'Save failed');
      return;
    }
    setEditingDocPath(null);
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
            {currentSource?.text ? (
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
              {diffFiles.filter((f) => f.status !== 'unchanged').length === 0 ? (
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
                      <div className="hi0-art-diff-lines">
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
                          const rendered: Array<
                            | { type: 'gap'; key: string }
                            | { type: 'line'; key: string; kind: 'context' | 'add' | 'del'; text: string }
                          > = [];
                          let skipping = false;
                          for (let i = 0; i < file.lines.length && rendered.length < 220; i += 1) {
                            if (!keep[i]) {
                              if (!skipping && rendered.length > 0) {
                                rendered.push({ type: 'gap', key: `gap-${i}` });
                              }
                              skipping = true;
                              continue;
                            }
                            skipping = false;
                            const row = file.lines[i]!;
                            rendered.push({ type: 'line', key: `l-${i}`, kind: row.kind, text: row.text });
                          }
                          return rendered.map((item) =>
                            item.type === 'gap' ? (
                              <div key={item.key} className="hi0-art-diff-line" data-kind="context">
                                {'  ···'}
                              </div>
                            ) : (
                              <div key={item.key} className="hi0-art-diff-line" data-kind={item.kind}>
                                {`${item.kind === 'add' ? '+' : item.kind === 'del' ? '-' : ' '} ${item.text}`}
                              </div>
                            ),
                          );
                        })()}
                      </div>
                    </div>
                  ))
              )}
            </>
          )
        ) : null}

        {tab === 'comments' ? (
          <>
            {pendingAnchor ? (
              <div className="hi0-art-anchor-pill">
                <span>
                  {`${t('artifact.comments.pinnedTarget')}: ${pendingAnchor.selector || pendingAnchor.label || 'region'}`}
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
                error={commentError ?? undefined}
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

            {threads.length === 0 ? (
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
                    {th.anchor?.selector ? <span>{th.anchor.selector}</span> : null}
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
                        onClick={async () => {
                          await updateArtifactComment(artifactId, th.id, { resolved: !th.resolved });
                          await loadComments();
                        }}
                      >
                        {th.resolved
                          ? t('artifact.comments.reopen')
                          : t('artifact.comments.resolve')}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={async () => {
                          await deleteArtifactComment(artifactId, th.id);
                          await loadComments();
                        }}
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
                    onClick={async () => {
                      await deleteArtifactDbDoc(artifactId);
                      await loadDb();
                    }}
                  >
                    <span>{t('artifact.db.clearAll')}</span>
                  </Button>
                ) : null}
              </div>
            </div>
            {dbError && !editingRowActive ? (
              <div className="hi0-art-error-msg" role="alert">
                {dbError}
              </div>
            ) : null}
            {dbDocs.length === 0 ? (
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
                            <Button
                              size="sm"
                              variant="primary"
                              onClick={() => void handleSaveDbDoc(doc.path)}
                            >
                              {t('artifact.db.saveDoc')}
                            </Button>
                          ) : (
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => {
                                setEditingDocPath(doc.path);
                                setEditingDocJson(JSON.stringify(doc.data, null, 2));
                                setDbError(null);
                              }}
                            >
                              {t('artifact.tabs.source')}
                            </Button>
                          )}
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-label={t('artifact.comments.delete')}
                            onClick={async () => {
                              await deleteArtifactDbDoc(artifactId, doc.path);
                              await loadDb();
                            }}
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
                          error={dbError ?? undefined}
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
          if (!nextOpen) onClose();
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
