import { Bot, Check, Copy, ExternalLink, Globe, QrCode, RefreshCw, Wifi } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { useI18n, useI18nNamespace } from '../i18n';
import { useCopyFeedback } from '../lib/clipboard';
import { ESCAPE_LAYER_PRIORITY, useEscapeLayer } from '../lib/escape-stack';
import { Alert, Button, ChromeButton, Dialog, DialogContent, Input } from '../ui';
import {
  getArtifactPublicShare,
  mutateArtifactPublicShare,
  toggleArtifactLanShare,
  type ArtifactLanShareState,
  type ArtifactPublicShareState,
} from './artifact-api';
import './artifact-shell.css';

export interface ArtifactLanShareDialogProps {
  artifactId: string;
  open: boolean;
  initialState: ArtifactLanShareState | null;
  onOpenChange: (open: boolean) => void;
  onStateChange?: (next: ArtifactLanShareState) => void;
}

function extractEndpointHost(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    return new URL(trimmed).host;
  } catch {
    return trimmed.replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
  }
}

export function ArtifactLanShareDialog({
  artifactId,
  open,
  initialState,
  onOpenChange,
  onStateChange,
}: ArtifactLanShareDialogProps) {
  const { t } = useI18n();
  useI18nNamespace('artifacts');
  const tabIdPrefix = useId();
  const [mode, setMode] = useState<'lan' | 'web'>('lan');
  const [lanState, setLanState] = useState<ArtifactLanShareState | null>(initialState);
  const [pubState, setPubState] = useState<ArtifactPublicShareState | null>(null);
  const [slugInput, setSlugInput] = useState('');
  const [endpointInput, setEndpointInput] = useState('');
  const [editingEndpoint, setEditingEndpoint] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [endpointError, setEndpointError] = useState<string | null>(null);
  const endpointInputRef = useRef<HTMLInputElement | null>(null);
  const { copied: lanCopied, copy: copyLan } = useCopyFeedback(1600);
  const { copied: webCopied, copy: copyWeb } = useCopyFeedback(1600);
  const { copied: agentCopied, copy: copyAgent } = useCopyFeedback(1600);

  useEscapeLayer(open, ESCAPE_LAYER_PRIORITY.DIALOG_MODAL, () => {
    onOpenChange(false);
    return true;
  });

  useEffect(() => {
    if (!open) return;
    setErrorMsg(null);
    setEndpointError(null);
    let cancelled = false;
    void getArtifactPublicShare(artifactId).then((res) => {
      if (cancelled || !res.ok) return;
      const st = res.data;
      setPubState(st);
      setSlugInput(st.slug || st.suggestedSlug || '');
      const savedEndpoint = st.endpoint || st.configuredEndpoint || '';
      setEndpointInput(savedEndpoint);
      setEditingEndpoint(!savedEndpoint && !st.shared);
      // Open directly on the ready-to-use tab: Public Web if live or configured, otherwise instant Local Network.
      setMode(st.shared || Boolean(savedEndpoint) ? 'web' : 'lan');
    });
    return () => {
      cancelled = true;
    };
  }, [artifactId, open]);

  const effectiveLan = lanState ?? initialState;
  const isLanShared = Boolean(effectiveLan?.shared && effectiveLan.primaryUrl);
  const isWebShared = Boolean(pubState?.shared && pubState.url);
  const hasEndpoint = Boolean(endpointInput.trim());
  const endpointHost = extractEndpointHost(endpointInput);

  const handleToggleLan = async (enable: boolean) => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await toggleArtifactLanShare(artifactId, enable);
      if (res.ok) {
        setLanState(res.data);
        onStateChange?.(res.data);
      } else {
        setErrorMsg(res.error || t('artifact.shareLanFailed'));
      }
    } finally {
      setBusy(false);
    }
  };

  const handlePublishWeb = async () => {
    const cleanEndpoint = endpointInput.trim();
    if (!cleanEndpoint) {
      setEditingEndpoint(true);
      setEndpointError(t('artifact.shareWebEndpointRequired'));
      requestAnimationFrame(() => endpointInputRef.current?.focus());
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    setEndpointError(null);
    try {
      const res = await mutateArtifactPublicShare(artifactId, {
        action: 'publish',
        slug: slugInput.trim() || undefined,
        endpoint: cleanEndpoint,
      });
      if (!res.ok) {
        setErrorMsg(res.error);
      } else {
        setPubState(res.publicShare);
        setSlugInput(res.publicShare.slug || '');
        setEndpointInput(res.publicShare.endpoint || cleanEndpoint);
        setEditingEndpoint(false);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleRenameWeb = async () => {
    const clean = slugInput.trim().toLowerCase();
    if (!clean || clean === pubState?.slug) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await mutateArtifactPublicShare(artifactId, {
        action: 'rename',
        slug: clean,
      });
      if (!res.ok) {
        setErrorMsg(res.error);
      } else {
        setPubState(res.publicShare);
        setSlugInput(res.publicShare.slug || '');
      }
    } finally {
      setBusy(false);
    }
  };

  const handleUnpublishWeb = async () => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await mutateArtifactPublicShare(artifactId, { action: 'unpublish' });
      if (!res.ok) {
        setErrorMsg(res.error);
      } else {
        setPubState(res.publicShare);
        setSlugInput(res.publicShare.suggestedSlug || '');
      }
    } finally {
      setBusy(false);
    }
  };

  const slugDirty = Boolean(
    isWebShared && slugInput.trim().toLowerCase() && slugInput.trim().toLowerCase() !== pubState?.slug,
  );

  const handleTabKeyDown = (ev: React.KeyboardEvent<HTMLDivElement>) => {
    if (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight') {
      ev.preventDefault();
      setMode((prev) => (prev === 'lan' ? 'web' : 'lan'));
      setErrorMsg(null);
      setEndpointError(null);
    }
  };

  const lanTabId = `${tabIdPrefix}-tab-lan`;
  const webTabId = `${tabIdPrefix}-tab-web`;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title={t('artifact.shareDialogTitle')}
        closeLabel={t('common.cancel')}
        className="hi0-art-share-dialog"
      >
        <div className="hi0-art-lan-box">
          <div
            className="hi0-art-share-tabs"
            role="tablist"
            aria-label={t('artifact.shareDialogTitle')}
            onKeyDown={handleTabKeyDown}
          >
            <ChromeButton
              id={lanTabId}
              role="tab"
              aria-selected={mode === 'lan'}
              tabIndex={mode === 'lan' ? 0 : -1}
              className="hi0-art-share-tab"
              onClick={() => {
                setMode('lan');
                setErrorMsg(null);
                setEndpointError(null);
              }}
            >
              <Wifi size={14} aria-hidden="true" />
              <span>{t('artifact.shareTabLan')}</span>
            </ChromeButton>
            <ChromeButton
              id={webTabId}
              role="tab"
              aria-selected={mode === 'web'}
              tabIndex={mode === 'web' ? 0 : -1}
              className="hi0-art-share-tab"
              onClick={() => {
                setMode('web');
                setErrorMsg(null);
              }}
            >
              <Globe size={14} aria-hidden="true" />
              <span>{t('artifact.shareTabWeb')}</span>
            </ChromeButton>
          </div>

          {mode === 'lan' ? (
            <div
              role="tabpanel"
              aria-labelledby={lanTabId}
              className="hi0-art-share-panel"
            >
              <p className="hi0-art-share-lead">{t('artifact.shareLanDesc')}</p>

              <div className="hi0-art-share-status-card">
                <div className="hi0-art-share-status">
                  <span
                    className="hi0-art-share-dot"
                    data-state={isLanShared ? 'live' : 'off'}
                    aria-hidden="true"
                  />
                  <span>
                    {isLanShared ? t('artifact.shareLanLive') : t('artifact.shareLanOff')}
                  </span>
                </div>
                <Button
                  size="sm"
                  variant={isLanShared ? 'secondary' : 'primary'}
                  disabled={busy}
                  onClick={() => void handleToggleLan(!isLanShared)}
                >
                  <span>
                    {isLanShared ? t('artifact.shareLanDisable') : t('artifact.shareLanEnable')}
                  </span>
                </Button>
              </div>

              {isLanShared && effectiveLan?.primaryUrl ? (
                <div className="hi0-art-share-links">
                  {effectiveLan.qrSvg ? (
                    <div
                      className="hi0-art-lan-qr"
                      role="img"
                      aria-label={t('artifact.shareLanQrAlt')}
                      dangerouslySetInnerHTML={{ __html: effectiveLan.qrSvg }}
                    />
                  ) : (
                    <div className="hi0-art-lan-qr">
                      <QrCode size={64} aria-hidden="true" />
                    </div>
                  )}

                  <div className="hi0-art-lan-url">
                    <span className="hi0-art-lan-url__text" title={effectiveLan.primaryUrl}>
                      {effectiveLan.primaryUrl}
                    </span>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => void copyLan(effectiveLan.primaryUrl!)}
                    >
                      {lanCopied ? (
                        <Check size={13} aria-hidden="true" />
                      ) : (
                        <Copy size={13} aria-hidden="true" />
                      )}
                      <span>
                        {lanCopied ? t('artifact.shareLanCopied') : t('artifact.copyLink')}
                      </span>
                    </Button>
                  </div>
                  <p className="hi0-art-lan-notice">{t('artifact.shareLanVisitorNotice')}</p>
                </div>
              ) : null}

              {errorMsg ? (
                <Alert tone="danger" title={t('artifact.shareErrorTitle')}>
                  {errorMsg}
                </Alert>
              ) : null}
            </div>
          ) : (
            <div
              role="tabpanel"
              aria-labelledby={webTabId}
              className="hi0-art-share-panel"
            >
              <p className="hi0-art-share-lead">{t('artifact.shareWebDesc')}</p>

              {isWebShared ? (
                <>
                  <div className="hi0-art-share-status-card">
                    <div className="hi0-art-share-status">
                      <span
                        className="hi0-art-share-dot"
                        data-state={pubState?.outdated ? 'warn' : 'live'}
                        aria-hidden="true"
                      />
                      <span>
                        {pubState?.outdated
                          ? t('artifact.shareWebOutdated')
                          : t('artifact.shareWebLive')}
                      </span>
                    </div>
                    <div className="hi0-art-share-actions">
                      <Button
                        size="sm"
                        variant={pubState?.outdated ? 'primary' : 'secondary'}
                        disabled={busy}
                        onClick={() => void handlePublishWeb()}
                      >
                        <RefreshCw size={13} aria-hidden="true" />
                        <span>{t('artifact.shareWebUpdate')}</span>
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => void handleUnpublishWeb()}
                      >
                        <span>{t('artifact.shareWebUnpublish')}</span>
                      </Button>
                    </div>
                  </div>

                  {pubState?.url ? (
                    <div className="hi0-art-share-links">
                      <div className="hi0-art-lan-url">
                        <Globe size={14} className="hi0-art-lan-url__icon" aria-hidden="true" />
                        <span className="hi0-art-lan-url__text" title={pubState.url}>
                          {pubState.url}
                        </span>
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() => void copyWeb(pubState.url!)}
                        >
                          {webCopied ? (
                            <Check size={13} aria-hidden="true" />
                          ) : (
                            <Copy size={13} aria-hidden="true" />
                          )}
                          <span>
                            {webCopied ? t('artifact.shareLanCopied') : t('artifact.copyLink')}
                          </span>
                        </Button>
                        <a
                          className="hi0-art-share-open-link"
                          href={pubState.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          aria-label={t('artifact.openRawPage')}
                          title={t('artifact.openRawPage')}
                        >
                          <ExternalLink size={13} aria-hidden="true" />
                        </a>
                      </div>

                      {pubState.referenceUrl ? (
                        <div className="hi0-art-lan-url">
                          <Bot size={14} className="hi0-art-lan-url__icon" aria-hidden="true" />
                          <span className="hi0-art-lan-url__text" title={pubState.referenceUrl}>
                            {pubState.referenceUrl}
                          </span>
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={() => void copyAgent(pubState.referenceUrl!)}
                          >
                            {agentCopied ? (
                              <Check size={13} aria-hidden="true" />
                            ) : (
                              <Copy size={13} aria-hidden="true" />
                            )}
                            <span>
                              {agentCopied
                                ? t('artifact.shareLanCopied')
                                : t('artifact.shareWebCopyAgentUrl')}
                            </span>
                          </Button>
                        </div>
                      ) : null}
                    </div>
                  ) : null}

                  <div className="hi0-art-share-field-row">
                    <Input
                      label={t('artifact.shareWebSlugLabel')}
                      value={slugInput}
                      placeholder="my-app"
                      spellCheck={false}
                      autoComplete="off"
                      onChange={(ev) => setSlugInput(ev.target.value)}
                    />
                    {slugDirty ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={busy}
                        onClick={() => void handleRenameWeb()}
                      >
                        <span>{t('artifact.shareWebRename')}</span>
                      </Button>
                    ) : null}
                  </div>
                </>
              ) : (
                <>
                  {hasEndpoint && !editingEndpoint ? (
                    <div className="hi0-art-share-form">
                      <Input
                        label={t('artifact.shareWebSlugLabel')}
                        value={slugInput}
                        placeholder="my-app…"
                        spellCheck={false}
                        autoComplete="off"
                        description={
                          endpointHost && slugInput.trim()
                            ? `https://${slugInput.trim().toLowerCase()}.${endpointHost}`
                            : undefined
                        }
                        onChange={(ev) => setSlugInput(ev.target.value)}
                      />
                      <div className="hi0-art-share-cta-row">
                        <ChromeButton
                          className="hi0-art-share-text-btn"
                          onClick={() => setEditingEndpoint(true)}
                        >
                          {t('artifact.shareWebEndpointEdit')} · {endpointHost}
                        </ChromeButton>
                        <Button
                          size="sm"
                          variant="primary"
                          disabled={busy}
                          onClick={() => void handlePublishWeb()}
                        >
                          <Globe size={13} aria-hidden="true" />
                          <span>
                            {busy ? t('artifact.shareWebPublishing') : t('artifact.shareWebPublish')}
                          </span>
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <div className="hi0-art-share-form">
                      <Input
                        ref={endpointInputRef}
                        type="url"
                        label={t('artifact.shareWebEndpointLabel')}
                        value={endpointInput}
                        placeholder="https://hi0.app"
                        spellCheck={false}
                        autoComplete="off"
                        description={endpointError ? undefined : t('artifact.shareWebEndpointHint')}
                        error={endpointError ?? undefined}
                        onChange={(ev) => {
                          setEndpointInput(ev.target.value);
                          if (endpointError) setEndpointError(null);
                        }}
                      />
                      <div className="hi0-art-share-cta-row hi0-art-share-cta-row--end">
                        <Button
                          size="sm"
                          variant="primary"
                          disabled={busy}
                          onClick={() => void handlePublishWeb()}
                        >
                          <Globe size={13} aria-hidden="true" />
                          <span>
                            {busy ? t('artifact.shareWebPublishing') : t('artifact.shareWebPublish')}
                          </span>
                        </Button>
                      </div>
                    </div>
                  )}
                </>
              )}

              {isWebShared ? (
                <div className="hi0-art-share-footer">
                  {editingEndpoint ? (
                    <Input
                      ref={endpointInputRef}
                      type="url"
                      label={t('artifact.shareWebEndpointLabel')}
                      value={endpointInput}
                      placeholder="https://hi0.app"
                      spellCheck={false}
                      autoComplete="off"
                      onChange={(ev) => setEndpointInput(ev.target.value)}
                    />
                  ) : (
                    <ChromeButton
                      className="hi0-art-share-text-btn"
                      onClick={() => setEditingEndpoint(true)}
                    >
                      {t('artifact.shareWebEndpointEdit')}
                      {endpointHost ? ` · ${endpointHost}` : ''}
                    </ChromeButton>
                  )}
                </div>
              ) : null}

              {errorMsg ? (
                <Alert tone="danger" title={t('artifact.shareErrorTitle')}>
                  {errorMsg}
                </Alert>
              ) : null}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
