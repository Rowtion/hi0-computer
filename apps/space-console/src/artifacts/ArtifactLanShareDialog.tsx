import { Check, Copy, QrCode, Share2 } from 'lucide-react';
import { useState } from 'react';
import { useI18n, useI18nNamespace } from '../i18n';
import { useCopyFeedback } from '../lib/clipboard';
import { Badge, Button, Dialog, DialogContent } from '../ui';
import {
  toggleArtifactLanShare,
  type ArtifactLanShareState,
} from './artifact-api';
import './artifact-shell.css';

export interface ArtifactLanShareDialogProps {
  artifactId: string;
  open: boolean;
  initialState: ArtifactLanShareState | null;
  onOpenChange: (open: boolean) => void;
  onStateChange?: (next: ArtifactLanShareState) => void;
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
  const [lanState, setLanState] = useState<ArtifactLanShareState | null>(initialState);
  const [busy, setBusy] = useState(false);
  const { copied, copy } = useCopyFeedback(1600);

  const effective = lanState ?? initialState;
  const isShared = Boolean(effective?.shared && effective.primaryUrl);

  const handleToggle = async (enable: boolean) => {
    setBusy(true);
    try {
      const next = await toggleArtifactLanShare(artifactId, enable);
      if (next) {
        setLanState(next);
        onStateChange?.(next);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title={t('artifact.shareLanTitle')}
        description={t('artifact.shareLanDesc')}
        closeLabel={t('common.cancel')}
      >
        <div className="hi0-art-lan-box">
          <div className="hi0-art-code-bar">
            <Badge tone={isShared ? 'success' : 'neutral'} size="sm">
              {isShared ? t('artifact.shareLanLive') : t('artifact.shareLanOff')}
            </Badge>
            <Button
              size="sm"
              variant={isShared ? 'danger' : 'primary'}
              disabled={busy}
              onClick={() => void handleToggle(!isShared)}
            >
              <Share2 size={13} aria-hidden="true" />
              <span>
                {isShared ? t('artifact.shareLanDisable') : t('artifact.shareLanEnable')}
              </span>
            </Button>
          </div>

          {isShared && effective?.primaryUrl ? (
            <>
              {effective.qrSvg ? (
                <div
                  className="hi0-art-lan-qr"
                  role="img"
                  aria-label={t('artifact.shareLanQrAlt')}
                  dangerouslySetInnerHTML={{ __html: effective.qrSvg }}
                />
              ) : (
                <div className="hi0-art-lan-qr">
                  <QrCode size={64} aria-hidden="true" />
                </div>
              )}

              <div className="hi0-art-lan-url">
                <span>{effective.primaryUrl}</span>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => void copy(effective.primaryUrl!)}
                >
                  {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                  <span>
                    {copied ? t('artifact.shareLanCopied') : t('artifact.shareLanCopy')}
                  </span>
                </Button>
              </div>
              <p className="hi0-art-lan-notice">{t('artifact.shareLanVisitorNotice')}</p>
            </>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
