import { useEffect, useRef, type ReactNode, type RefObject } from 'react';
import { useEscapeLayer } from '../lib/escape-stack';
import { ChromeButton, Input } from '../ui';
import type { ChromeButtonProps } from '../ui/a11y-primitives';

interface ArtifactInlineRenameProps {
  /** Whether inline editing is currently active. */
  editing: boolean;
  /** Current draft title value while editing. */
  value: string;
  /** Accessible label for the inline rename input (visually hidden). */
  inputLabel: string;
  /** Priority for registering the active rename session in the Escape stack. */
  escapePriority: number;
  /** Caller-supplied ref attached to the non-editing trigger button for focus restoration. */
  triggerRef: RefObject<HTMLButtonElement | null>;
  /** Class name applied to the editing wrapper element. */
  editWrapClassName?: string;
  /** Prevents window titlebar drag handling while editing. */
  noDrag?: boolean;
  /** Optional prefix rendered inside the edit wrapper (e.g. visually hidden heading). */
  editPrefix?: ReactNode;
  /** Optional wrapper around the edit block (e.g. list-row editing layout). */
  renderEditContainer?: (editNode: ReactNode) => ReactNode;
  /** Optional wrapper around the non-editing trigger button (e.g. semantic `<h2>`). */
  renderTriggerContainer?: (triggerNode: ReactNode) => ReactNode;
  /** Optional `data-action` attribute forwarded to the trigger `ChromeButton`. */
  'data-action'?: string;
  /** Props forwarded to the non-editing `ChromeButton` trigger. */
  triggerProps: Omit<ChromeButtonProps, 'ref' | 'children'>;
  /** Visible content rendered inside the non-editing `ChromeButton` trigger. */
  children: ReactNode;
  /** Called as the user edits the draft value. */
  onChange: (nextValue: string) => void;
  /** Called when editing commits via Enter or blur. */
  onCommit: () => void | Promise<void>;
  /** Called when editing is cancelled via Escape. */
  onCancel: () => void;
}

/**
 * Shared inline-rename primitive for Artifacts views.
 * Wraps Arc `Input` and `ChromeButton`, registers Escape dismissal via `useEscapeLayer`,
 * and restores keyboard focus to `triggerRef` on Enter commit or Escape cancel without
 * stealing focus on deliberate pointer blur to another control.
 */
export function ArtifactInlineRename({
  editing,
  value,
  inputLabel,
  escapePriority,
  triggerRef,
  editWrapClassName,
  noDrag = false,
  editPrefix,
  renderEditContainer,
  renderTriggerContainer,
  'data-action': dataAction,
  triggerProps,
  children,
  onChange,
  onCommit,
  onCancel,
}: ArtifactInlineRenameProps) {
  const editWrapRef = useRef<HTMLDivElement | null>(null);
  const doneRef = useRef(false);
  const shouldRestoreFocusRef = useRef(false);
  const wasEditingRef = useRef(editing);

  const handleCancel = (restoreFocus: boolean) => {
    if (doneRef.current) return;
    doneRef.current = true;
    shouldRestoreFocusRef.current = restoreFocus;
    onCancel();
  };

  const handleCommit = (restoreFocus: boolean) => {
    if (doneRef.current) return;
    doneRef.current = true;
    shouldRestoreFocusRef.current = restoreFocus;
    void onCommit();
  };

  useEscapeLayer(editing, escapePriority, () => {
    handleCancel(true);
    return true;
  });

  useEffect(() => {
    const wasEditing = wasEditingRef.current;
    wasEditingRef.current = editing;

    if (editing) {
      doneRef.current = false;
      shouldRestoreFocusRef.current = false;
      const timer = window.setTimeout(() => {
        const inputEl = editWrapRef.current?.querySelector('input');
        inputEl?.focus();
        inputEl?.select();
      }, 10);
      return () => window.clearTimeout(timer);
    }

    if (wasEditing && shouldRestoreFocusRef.current) {
      shouldRestoreFocusRef.current = false;
      const restoreFocus = () => {
        const target = triggerRef.current;
        if (!target || !target.isConnected) return;
        const active = document.activeElement;
        if (
          !active ||
          active === document.body ||
          active === document.documentElement ||
          active === target
        ) {
          target.focus();
        }
      };
      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        const raf = window.requestAnimationFrame(restoreFocus);
        return () => window.cancelAnimationFrame(raf);
      }
      restoreFocus();
    }
    return undefined;
  }, [editing, triggerRef]);

  if (editing) {
    const editNode = (
      <div
        ref={editWrapRef}
        className={editWrapClassName}
        data-no-drag={noDrag ? 'true' : undefined}
        onClick={(ev) => ev.stopPropagation()}
      >
        {editPrefix}
        <Input
          label={inputLabel}
          hideLabel
          value={value}
          onChange={(ev) => onChange(ev.target.value)}
          onBlur={() => handleCommit(false)}
          onKeyDown={(ev) => {
            if (ev.key === 'Enter' && !ev.nativeEvent.isComposing) {
              ev.preventDefault();
              handleCommit(true);
            } else if (ev.key === 'Escape') {
              ev.preventDefault();
              ev.stopPropagation();
              handleCancel(true);
            }
          }}
        />
      </div>
    );
    return renderEditContainer ? renderEditContainer(editNode) : editNode;
  }

  const triggerNode = (
    <ChromeButton ref={triggerRef} data-action={dataAction} {...triggerProps}>
      {children}
    </ChromeButton>
  );

  return renderTriggerContainer ? renderTriggerContainer(triggerNode) : triggerNode;
}
