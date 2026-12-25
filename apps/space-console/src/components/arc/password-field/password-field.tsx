"use client";

import { useId, useState } from "react";
import type { InputHTMLAttributes, ReactNode, Ref } from "react";
import { Eye, EyeOff } from "lucide-react";
import styles from "./password-field.module.css";

export interface PasswordFieldProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "type"> {
  label: string;
  hideLabel?: boolean;
  labelAccessory?: ReactNode;
  description?: string;
  error?: string;
  errorDataCode?: string;
  revealAriaLabel?: string;
  concealAriaLabel?: string;
  ref?: Ref<HTMLInputElement>;
}

export function PasswordField({
  label,
  hideLabel = false,
  labelAccessory,
  description,
  error,
  errorDataCode,
  revealAriaLabel = "Show secret",
  concealAriaLabel = "Hide secret",
  id,
  className,
  disabled,
  ref,
  ...props
}: PasswordFieldProps) {
    const generatedId = useId();
    const controlId = id ?? generatedId;
    const [revealed, setRevealed] = useState(false);

    const hintId = description ? `${controlId}-description` : undefined;
    const errorId = error ? `${controlId}-error` : undefined;
    const describedBy =
      [props["aria-describedby"], hintId, errorId].filter(Boolean).join(" ") || undefined;

    return (
      <div className={styles.field}>
        {labelAccessory && !hideLabel ? (
          <div className={styles.labelRow}>
            <label className={styles.label} htmlFor={controlId}>
              {label}
            </label>
            {labelAccessory}
          </div>
        ) : (
          <label className={hideLabel ? styles.srOnly : styles.label} htmlFor={controlId}>
            {label}
          </label>
        )}
        <div className={styles.controlWrap}>
          <input
            {...props}
            id={controlId}
            ref={ref}
            type={revealed ? "text" : "password"}
            disabled={disabled}
            autoComplete={props.autoComplete ?? "off"}
            spellCheck={false}
            className={[styles.input, className].filter(Boolean).join(" ")}
            aria-invalid={error ? true : props["aria-invalid"]}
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
          <span
            id={errorId}
            className={styles.error}
            role="alert"
            data-error-code={errorDataCode || undefined}
          >
            {error}
          </span>
        ) : null}
      </div>
    );
}
