import { AlertTriangle, Trash2 } from 'lucide-react';
import { useId } from 'react';
import { useI18n, useI18nNamespace } from '../i18n';
import { ESCAPE_LAYER_PRIORITY, useEscapeLayer } from '../lib/escape-stack';
import { Button, Dialog, DialogContent } from '../ui';
import './artifacts-library-window.css';

export interface ArtifactDeleteConfirmDialogProps {
  open: boolean;
  artifactTitle: string;
  lanShared?: boolean;
  publicShared?: boolean;
  deleting?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

export function ArtifactDeleteConfirmDialog({
  open,
  artifactTitle,
  lanShared = false,
  publicShared = false,
  deleting = false,
  onCancel,
  onConfirm,
}: ArtifactDeleteConfirmDialogProps) {
  const { t } = useI18n();
  useI18nNamespace('artifacts');
  const titleId = useId();
  const descId = useId();
  const hasActiveShare = Boolean(lanShared || publicShared);

  useEscapeLayer(open, ESCAPE_LAYER_PRIORITY.DIALOG_MODAL, () => {
    if (!deleting) {
      onCancel();
    }
    return true;
  });

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !deleting) {
          onCancel();
        }
      }}
    >
      <DialogContent
        title={t('artifact.gallery.deleteConfirm')}
        hideHeader
        role="alertdialog"
        aria-labelledby={titleId}
        aria-describedby={descId}
        data-artifact-delete-dialog="true"
        className="hi0-art-dialog-card"
        onPointerDownOutside={(ev) => {
          if (deleting) {
            ev.preventDefault();
          }
        }}
        onEscapeKeyDown={(ev) => {
          if (deleting) {
            ev.preventDefault();
          }
        }}
      >
        <div className="hi0-art-dialog-head">
          <span className="hi0-art-dialog-ico hi0-art-dialog-ico--danger" aria-hidden="true">
            <AlertTriangle size={16} strokeWidth={2} />
          </span>
          <div className="hi0-art-dialog-copy">
            <h3 id={titleId} className="hi0-art-dialog-title">
              {t('artifact.gallery.deleteConfirm')}
            </h3>
            <p id={descId} className="hi0-art-dialog-desc">
              {t('artifact.gallery.deleteDialogDesc', { title: artifactTitle })}
            </p>
          </div>
        </div>

        {hasActiveShare ? (
          <div className="hi0-art-dialog-warning" role="note">
            <AlertTriangle size={14} strokeWidth={2} aria-hidden="true" />
            <span>{t('artifact.gallery.deleteShareWarning')}</span>
          </div>
        ) : null}

        <div className="hi0-art-dialog-actions">
          <Button
            size="sm"
            variant="secondary"
            disabled={deleting}
            onClick={onCancel}
          >
            {t('common.cancel')}
          </Button>
          <Button
            size="sm"
            variant="danger"
            loading={deleting}
            data-action="artifact-confirm-delete"
            onClick={onConfirm}
          >
            <Trash2 size={13} aria-hidden="true" />
            <span>{t('artifact.gallery.deleteConfirmAction')}</span>
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
