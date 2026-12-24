"use client";

import { forwardRef, useId } from "react";
import type { ComponentPropsWithoutRef, ElementRef, ReactNode } from "react";
import { Checkbox as CheckboxPrimitive } from "radix-ui";
import { Check, Minus } from "lucide-react";
import styles from "./checkbox.module.css";

export type CheckboxTone = "accent" | "danger";

export interface CheckboxProps
  extends Omit<ComponentPropsWithoutRef<typeof CheckboxPrimitive.Root>, "onCheckedChange"> {
  label?: ReactNode;
  description?: ReactNode;
  tone?: CheckboxTone;
  onCheckedChange?: (checked: boolean) => void;
}

export const Checkbox = forwardRef<ElementRef<typeof CheckboxPrimitive.Root>, CheckboxProps>(
  function Checkbox(
    {
      label,
      description,
      tone = "accent",
      className,
      id,
      checked,
      disabled,
      onCheckedChange,
      ...props
    },
    ref,
  ) {
    const generatedId = useId();
    const controlId = id ?? generatedId;

    const control = (
      <CheckboxPrimitive.Root
        {...props}
        id={controlId}
        ref={ref}
        checked={checked}
        disabled={disabled}
        data-tone={tone}
        className={[styles.box, tone === "danger" ? styles.danger : "", !label && !description ? className : ""]
          .filter(Boolean)
          .join(" ")}
        onCheckedChange={(next) => {
          onCheckedChange?.(next === true);
        }}
      >
        <CheckboxPrimitive.Indicator className={styles.indicator}>
          {checked === "indeterminate" ? (
            <Minus size={11} strokeWidth={2.5} aria-hidden="true" />
          ) : (
            <Check size={11} strokeWidth={2.75} aria-hidden="true" />
          )}
        </CheckboxPrimitive.Indicator>
      </CheckboxPrimitive.Root>
    );

    if (!label && !description) {
      return control;
    }

    return (
      <label
        htmlFor={controlId}
        className={[styles.root, disabled ? styles.disabled : "", className].filter(Boolean).join(" ")}
      >
        {control}
        <span className={styles.copy}>
          {label ? <span className={styles.label}>{label}</span> : null}
          {description ? <span className={styles.description}>{description}</span> : null}
        </span>
      </label>
    );
  },
);

Checkbox.displayName = "Checkbox";
