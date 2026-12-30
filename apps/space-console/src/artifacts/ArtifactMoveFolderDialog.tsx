import { Check, Folder, FolderX } from 'lucide-react';
import { m, useReducedMotion } from 'motion/react';
import { useEffect, useId, useRef, useState } from 'react';
import { useI18n, useI18nNamespace } from '../i18n';
import { ESCAPE_LAYER_PRIORITY, useEscapeLayer } from '../lib/escape-stack';
import { Button, ChromeButton, Input, motionTokens, OverlayDialog, ToggleButton } from '../ui';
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
  const reducedMotion = useReducedMotion() ?? false;
  const titleId = useId();
  const descId = useId();
  const existingFoldersLabelId = useId();
  const [folderInput, setFolderInput] = useState(currentFolder ?? '');
  const inputWrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setFolderInput(currentFolder ?? '');
    const timer = window.setTimeout(() => {
      const inputEl = inputWrapRef.current?.querySelector('input');
      inputEl?.focus();
      inputEl?.select();
    }, 20);
    return () => window.clearTimeout(timer);
  }, [currentFolder, open]);

  useEscapeLayer(open, ESCAPE_LAYER_PRIORITY.LAUNCHER + 25, () => {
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
    <OverlayDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !saving) {
          onClose();
        }
      }}
      aria-labelledby={titleId}
      aria-describedby={descId}
      asChild
    >
      <m.div
        key="overlay-artifact-move-folder"
        className="hi0-art-dialog-overlay arc-ui"
        data-artifact-folder-dialog="true"
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        transition={{ duration: reducedMotion ? 0 : motionTokens.duration.fast }}
        onClick={(ev) => ev.stopPropagation()}
        onPointerDown={(ev) => {
          ev.stopPropagation();
          if (ev.target === ev.currentTarget && !saving) {
            onClose();
          }
        }}
      >
        <m.div
          className="hi0-art-dialog-card"
          initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: 8, scale: 0.97 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: 4, scale: 0.98 }}
          transition={
            reducedMotion
              ? { duration: 0 }
              : {
                  default: motionTokens.spring.smooth,
                  opacity: {
                    duration: motionTokens.duration.fast,
                    ease: [...motionTokens.ease.enter],
                  },
                }
          }
          onClick={(ev) => ev.stopPropagation()}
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

          <div ref={inputWrapRef} className="hi0-art-folder-input-wrap">
            <Input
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
        </m.div>
      </m.div>
    </OverlayDialog>
  );
}
