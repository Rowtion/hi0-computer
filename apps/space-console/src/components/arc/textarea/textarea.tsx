'use client';

import { forwardRef, useCallback, useEffect, useId, useRef } from 'react';
import type { ChangeEvent, TextareaHTMLAttributes } from 'react';
import styles from './textarea.module.css';

export interface TextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  label: string;
  hideLabel?: boolean;
  description?: string;
  error?: string;
  autoGrow?: boolean;
  maxHeightPx?: number;
}

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaProps>(function Textarea(
  {
    label,
    hideLabel = false,
    description,
    error,
    autoGrow = false,
    maxHeightPx = 168,
    id,
    className,
    value,
    onChange,
    ...props
  },
  ref,
) {
  const generatedId = useId();
  const controlId = id ?? generatedId;
  const innerRef = useRef<HTMLTextAreaElement | null>(null);

  const setRefs = useCallback(
    (node: HTMLTextAreaElement | null) => {
      innerRef.current = node;
      if (typeof ref === 'function') ref(node);
      else if (ref) ref.current = node;
    },
    [ref],
  );

  const syncHeight = useCallback(() => {
    if (!autoGrow) return;
    const el = innerRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const next = Math.min(maxHeightPx, Math.max(36, el.scrollHeight));
    el.style.height = `${next}px`;
    el.style.overflowY = el.scrollHeight > maxHeightPx ? 'auto' : 'hidden';
  }, [autoGrow, maxHeightPx]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional trigger dependencies to re-run hook when these values change
  useEffect(() => {
    syncHeight();
  }, [value, syncHeight]);

  const handleChange = useCallback(
    (ev: ChangeEvent<HTMLTextAreaElement>) => {
      onChange?.(ev);
      if (autoGrow) {
        syncHeight();
      }
    },
    [onChange, autoGrow, syncHeight],
  );

  const hintId = description ? `${controlId}-description` : undefined;
  const errorId = error ? `${controlId}-error` : undefined;
  const describedBy =
    [props['aria-describedby'], hintId, errorId].filter(Boolean).join(' ') || undefined;

  return (
    <div className={styles.field}>
      <label className={hideLabel ? styles.srOnly : styles.label} htmlFor={controlId}>
        {label}
      </label>
      <textarea
        {...props}
        id={controlId}
        ref={setRefs}
        value={value}
        onChange={handleChange}
        className={[styles.textarea, autoGrow ? styles.compact : '', className]
          .filter(Boolean)
          .join(' ')}
        aria-invalid={error ? true : props['aria-invalid']}
        aria-describedby={describedBy}
      />
      {description ? (
        <span id={hintId} className={styles.description}>
          {description}
        </span>
      ) : null}
      {error ? (
        <span id={errorId} className={styles.error} role="alert">
          {error}
        </span>
      ) : null}
    </div>
  );
});

Textarea.displayName = 'Textarea';
