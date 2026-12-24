'use client';

import { forwardRef, useId, useState } from 'react';
import type { InputHTMLAttributes } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import styles from './password-field.module.css';

export interface PasswordFieldProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> {
  label: string;
  description?: string;
  error?: string;
  revealAriaLabel?: string;
  concealAriaLabel?: string;
}

export const PasswordField = forwardRef<HTMLInputElement, PasswordFieldProps>(
  function PasswordField(
    {
      label,
      description,
      error,
      revealAriaLabel = 'Show secret',
      concealAriaLabel = 'Hide secret',
      id,
      className,
      disabled,
      ...props
    },
    ref,
  ) {
    const generatedId = useId();
    const controlId = id ?? generatedId;
    const [revealed, setRevealed] = useState(false);

    const hintId = description ? `${controlId}-description` : undefined;
    const errorId = error ? `${controlId}-error` : undefined;
    const describedBy =
      [props['aria-describedby'], hintId, errorId].filter(Boolean).join(' ') || undefined;

    return (
      <div className={styles.field}>
        <label className={styles.label} htmlFor={controlId}>
          {label}
        </label>
        <div className={styles.controlWrap}>
          <input
            {...props}
            id={controlId}
            ref={ref}
            type={revealed ? 'text' : 'password'}
            disabled={disabled}
            autoComplete={props.autoComplete ?? 'off'}
            spellCheck={false}
            className={[styles.input, className].filter(Boolean).join(' ')}
            aria-invalid={error ? true : props['aria-invalid']}
            aria-describedby={describedBy}
          />
          <button
            type="button"
            className={styles.toggle}
            disabled={disabled}
            aria-label={revealed ? concealAriaLabel : revealAriaLabel}
            aria-pressed={revealed}
            onClick={() => setRevealed((prev) => !prev)}
          >
            {revealed ? (
              <EyeOff size={14} strokeWidth={1.85} aria-hidden="true" />
            ) : (
              <Eye size={14} strokeWidth={1.85} aria-hidden="true" />
            )}
          </button>
        </div>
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
  },
);

PasswordField.displayName = 'PasswordField';
