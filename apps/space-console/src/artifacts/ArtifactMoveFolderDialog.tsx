import { Check, Folder, FolderX } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { useI18n, useI18nNamespace } from '../i18n';
import { ESCAPE_LAYER_PRIORITY, useEscapeLayer } from '../lib/escape-stack';
import { Button, ChromeButton, Dialog, DialogContent, Input, ToggleButton } from '../ui';
import './artifacts-library-window.css';

export interface ArtifactMoveFolderDialogProps {
  open: boolean;
  artifactTitle: string;
  currentFolder?: string;
  existingFolders: readonly string[];
  saving?: boolean;
  onClose: () => void;
  onSave: (folder: string | null) => void;
}

export function ArtifactMoveFolderDialog({
  open,
  artifactTitle,
  currentFolder,
  existingFolders,
  saving = false,
  onClose,
  onSave,
}: ArtifactMoveFolderDialogProps) {
  const { t } = useI18n();
  useI18nNamespace('artifacts');
  const titleId = useId();
  const descId = useId();
  const existingFoldersLabelId = useId();
  const [folderInput, setFolderInput] = useState(currentFolder ?? '');
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setFolderInput(currentFolder ?? '');
    const frame = window.requestAnimationFrame(() => {
      const inputEl = inputRef.current;
      if (!inputEl) return;
      inputEl.focus({ preventScroll: true });
      inputEl.select();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [currentFolder, open]);

  useEscapeLayer(open, ESCAPE_LAYER_PRIORITY.DIALOG_MODAL, () => {
    if (!saving) {
      onClose();
    }
    return true;
  });

  const handleSubmit = () => {
    if (saving) return;
    const trimmed = folderInput.trim();
    onSave(trimmed ? trimmed : null);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !saving) {
          onClose();
        }
      }}
    >
      <DialogContent
        title={t('artifact.gallery.folderDialogTitle')}
        hideHeader
        aria-labelledby={titleId}
        aria-describedby={descId}
        data-artifact-folder-dialog="true"
        className="hi0-art-dialog-card"
        onOpenAutoFocus={(ev) => {
          ev.preventDefault();
          const inputEl = inputRef.current;
          inputEl?.focus({ preventScroll: true });
          inputEl?.select();
        }}
        onPointerDownOutside={(ev) => {
          if (saving) {
            ev.preventDefault();
          }
        }}
        onEscapeKeyDown={(ev) => {
          if (saving) {
            ev.preventDefault();
          }
        }}
      >
        <div className="hi0-art-dialog-head">
          <span className="hi0-art-dialog-ico" aria-hidden="true">
            <Folder size={16} strokeWidth={1.9} />
          </span>
          <div className="hi0-art-dialog-copy">
            <h3 id={titleId} className="hi0-art-dialog-title">
              {t('artifact.gallery.folderDialogTitle')}
            </h3>
            <p id={descId} className="hi0-art-dialog-desc">
              {t('artifact.gallery.folderDialogDesc', { title: artifactTitle })}
            </p>
          </div>
        </div>

        <div className="hi0-art-folder-input-wrap">
          <Input
            ref={inputRef}
            data-autofocus="true"
            label={t('artifact.gallery.folderInputLabel')}
            value={folderInput}
            disabled={saving}
            placeholder={t('artifact.gallery.folderInputPlaceholder')}
            onChange={(ev) => setFolderInput(ev.target.value)}
            onKeyDown={(ev) => {
              if (ev.key === 'Enter') {
                ev.preventDefault();
                handleSubmit();
              }
            }}
          />
        </div>

        {existingFolders.length > 0 || currentFolder ? (
          <div className="hi0-art-folder-choices">
            <div id={existingFoldersLabelId} className="hi0-art-folder-choices__label">
              {t('artifact.gallery.folderExistingLabel')}
            </div>
            <div
              className="hi0-art-folder-choices__list"
              role="group"
              aria-labelledby={existingFoldersLabelId}
            >
              {existingFolders.map((folder) => {
                const isCurrent = (currentFolder ?? '') === folder;
                return (
                  <ToggleButton
                    key={folder}
                    pressed={isCurrent}
                    className="hi0-art-folder-choice"
                    data-active={isCurrent ? 'true' : undefined}
                    disabled={saving}
                    onClick={() => onSave(folder)}
                  >
                    {isCurrent ? (
                      <Check size={12} strokeWidth={2.2} aria-hidden="true" />
                    ) : (
                      <Folder size={12} strokeWidth={1.9} aria-hidden="true" />
                    )}
                    <span>{folder}</span>
                  </ToggleButton>
                );
              })}
              {currentFolder ? (
                <ChromeButton
                  className="hi0-art-folder-choice hi0-art-folder-choice--clear"
                  disabled={saving}
                  onClick={() => onSave(null)}
                >
                  <FolderX size={12} strokeWidth={1.9} aria-hidden="true" />
                  <span>{t('artifact.gallery.folderClear')}</span>
                </ChromeButton>
              ) : null}
            </div>
          </div>
        ) : null}

        <div className="hi0-art-dialog-actions">
          <Button
            size="sm"
            variant="secondary"
            disabled={saving}
            onClick={onClose}
          >
            {t('common.cancel')}
          </Button>
          <Button
            size="sm"
            variant="primary"
            loading={saving}
            data-action="artifact-save-folder"
            onClick={handleSubmit}
          >
            {t('artifact.gallery.folderSave')}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
