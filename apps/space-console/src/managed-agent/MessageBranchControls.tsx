import { memo, useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Pencil, RefreshCw } from 'lucide-react';
import { useI18n } from '../i18n';
import { Button, ChromeButton, Textarea } from '../ui';
import type { ManagedMessage } from './types';
import './message-branch-controls.css';

interface MessageSiblingSwitcherProps {
  msg: ManagedMessage;
  disabled?: boolean;
  compact?: boolean;
  onSwitchBranch: (targetMessageId: string) => void | Promise<unknown>;
}

const MessageSiblingSwitcher = memo(function MessageSiblingSwitcher({
  msg,
  disabled = false,
  compact = false,
  onSwitchBranch,
}: MessageSiblingSwitcherProps) {
  const { t } = useI18n();
  const siblingIds = msg.siblingIds;
  const siblingCount = msg.siblingCount ?? siblingIds?.length ?? 1;
  const siblingIndex = msg.siblingIndex ?? 0;

  if (!siblingIds || siblingCount <= 1) {
    return null;
  }

  const canPrev = !disabled && siblingIndex > 0;
  const canNext = !disabled && siblingIndex < siblingCount - 1;
  const disabledHint = disabled ? t('managed.branch.stopTurnFirst') : undefined;

  return (
    <div
      className={compact ? 'hi0-branch-switcher hi0-branch-switcher--compact' : 'hi0-branch-switcher'}
      role="group"
      aria-label={t('managed.branch.switcherAria')}
      data-branch-switcher="true"
      title={disabledHint}
    >
      <ChromeButton
        type="button"
        className="hi0-branch-switcher__btn"
        aria-label={t('managed.branch.prevAria')}
        title={disabledHint ?? t('managed.branch.prevAria')}
        disabled={!canPrev}
        onClick={() => {
          const prevId = siblingIds[siblingIndex - 1];
          if (prevId) {
            void onSwitchBranch(prevId);
          }
        }}
      >
        <ChevronLeft size={13} strokeWidth={2} aria-hidden="true" />
      </ChromeButton>
      <span className="hi0-branch-switcher__count" data-branch-count="true">
        {siblingIndex + 1} / {siblingCount}
      </span>
      <ChromeButton
        type="button"
        className="hi0-branch-switcher__btn"
        aria-label={t('managed.branch.nextAria')}
        title={disabledHint ?? t('managed.branch.nextAria')}
        disabled={!canNext}
        onClick={() => {
          const nextId = siblingIds[siblingIndex + 1];
          if (nextId) {
            void onSwitchBranch(nextId);
          }
        }}
      >
        <ChevronRight size={13} strokeWidth={2} aria-hidden="true" />
      </ChromeButton>
    </div>
  );
});

interface MessageInlineEditorProps {
  initialText: string;
  disabled?: boolean;
  compact?: boolean;
  onCancel: () => void;
  onSave: (nextText: string) => void | Promise<unknown>;
}

export const MessageInlineEditor = memo(function MessageInlineEditor({
  initialText,
  disabled = false,
  compact = false,
  onCancel,
  onSave,
}: MessageInlineEditorProps) {
  const { t } = useI18n();
  const [draft, setDraft] = useState(initialText);
  const [submitting, setSubmitting] = useState(false);
  const editorRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = editorRef.current?.querySelector('textarea');
    if (!el) return;
    el.focus();
    const len = el.value.length;
    el.setSelectionRange(len, len);
  }, []);

  const trimmed = draft.trim();
  const canSubmit = !disabled && !submitting && trimmed.length > 0;

  const handleSubmit = async () => {
    if (!canSubmit) return;
    setSubmitting(true);
    try {
      await onSave(trimmed);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      ref={editorRef}
      className={compact ? 'hi0-branch-editor hi0-branch-editor--compact' : 'hi0-branch-editor'}
      data-branch-editor="true"
    >
      <Textarea
        label={t('managed.branch.editTextareaAria')}
        hideLabel
        autoGrow
        maxHeightPx={200}
        className="hi0-branch-editor__textarea"
        rows={3}
        value={draft}
        disabled={submitting}
        onChange={(ev) => setDraft(ev.target.value)}
        onKeyDown={(ev) => {
          if (ev.key === 'Escape') {
            ev.preventDefault();
            onCancel();
            return;
          }
          if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) {
            ev.preventDefault();
            void handleSubmit();
          }
        }}
      />
      <div className="hi0-branch-editor__footer">
        {disabled ? (
          <p className="hi0-branch-editor__hint" role="status">
            {t('managed.branch.stopTurnFirst')}
          </p>
        ) : null}
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={submitting}
          onClick={onCancel}
        >
          {t('managed.branch.cancel')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="primary"
          disabled={!canSubmit}
          title={disabled ? t('managed.branch.stopTurnFirst') : undefined}
          onClick={() => void handleSubmit()}
        >
          {t('managed.branch.saveAndSend')}
        </Button>
      </div>
    </div>
  );
});

interface MessageTurnActionsProps {
  msg: ManagedMessage;
  disabled?: boolean;
  compact?: boolean;
  editing?: boolean;
  onStartEdit?: () => void;
  onRegenerate?: () => void | Promise<unknown>;
  onSwitchBranch?: (targetMessageId: string) => void | Promise<unknown>;
}

export const MessageTurnActions = memo(function MessageTurnActions({
  msg,
  disabled = false,
  compact = false,
  editing = false,
  onStartEdit,
  onRegenerate,
  onSwitchBranch,
}: MessageTurnActionsProps) {
  const { t } = useI18n();
  if (msg.sidecar) return null;

  const hasSiblings = (msg.siblingCount ?? 1) > 1 && Boolean(msg.siblingIds?.length);
  const canShowEdit = msg.role === 'user' && Boolean(onStartEdit) && !editing;
  const canShowRegenerate = msg.role === 'assistant' && Boolean(onRegenerate);

  if (!hasSiblings && !canShowEdit && !canShowRegenerate) {
    return null;
  }

  const disabledHint = disabled ? t('managed.branch.stopTurnFirst') : undefined;
  const isUser = msg.role === 'user';

  return (
    <div
      className={`hi0-branch-actions ${isUser ? 'hi0-branch-actions--user' : 'hi0-branch-actions--assistant'}`}
      data-has-siblings={hasSiblings ? 'true' : 'false'}
      data-branch-actions={msg.role}
    >
      {hasSiblings && onSwitchBranch ? (
        <MessageSiblingSwitcher
          msg={msg}
          disabled={disabled}
          compact={compact}
          onSwitchBranch={onSwitchBranch}
        />
      ) : null}

      {canShowEdit || canShowRegenerate ? (
        <div className="hi0-branch-actions__hover">
          {canShowEdit ? (
            <ChromeButton
              type="button"
              className="hi0-branch-action-btn"
              disabled={disabled}
              title={disabledHint ?? t('managed.branch.edit')}
              aria-label={t('managed.branch.edit')}
              data-branch-edit-btn="true"
              onClick={onStartEdit}
            >
              <Pencil size={12.5} strokeWidth={1.8} aria-hidden="true" />
              <span>{t('managed.branch.edit')}</span>
            </ChromeButton>
          ) : null}

          {canShowRegenerate ? (
            <ChromeButton
              type="button"
              className="hi0-branch-action-btn"
              disabled={disabled}
              title={disabledHint ?? t('managed.branch.regenerate')}
              aria-label={t('managed.branch.regenerate')}
              data-branch-regenerate-btn="true"
              onClick={() => void onRegenerate?.()}
            >
              <RefreshCw size={12.5} strokeWidth={1.8} aria-hidden="true" />
              <span>{t('managed.branch.regenerate')}</span>
            </ChromeButton>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});
