"use client";

import { forwardRef, useId } from "react";
import type { ComponentPropsWithoutRef, ElementRef, SelectHTMLAttributes } from "react";
import { Select as SelectPrimitive } from "radix-ui";
import { ChevronDown } from "lucide-react";
import styles from "./select.module.css";

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface SelectProps
  extends Omit<SelectHTMLAttributes<HTMLSelectElement>, "size" | "onChange"> {
  label: string;
  hideLabel?: boolean;
  options: readonly SelectOption[];
  value: string;
  onValueChange: (value: string) => void;
  size?: "sm" | "md" | "lg";
  description?: string;
  error?: string;
}

const SelectField = forwardRef<HTMLSelectElement, SelectProps>(function Select(
  {
    label,
    hideLabel = false,
    options,
    value,
    onValueChange,
    size = "md",
    description,
    error,
    id,
    className,
    ...props
  },
  ref,
) {
  const generatedId = useId();
  const controlId = id ?? generatedId;

  const hintId = description ? `${controlId}-description` : undefined;
  const errorId = error ? `${controlId}-error` : undefined;
  const describedBy =
    [props["aria-describedby"], hintId, errorId].filter(Boolean).join(" ") || undefined;

  return (
    <div className={styles.field}>
      <label className={hideLabel ? styles.srOnly : styles.label} htmlFor={controlId}>
        {label}
      </label>
      <div className={styles.controlWrap}>
        <select
          {...props}
          id={controlId}
          ref={ref}
          value={value}
          onChange={(ev) => onValueChange(ev.target.value)}
          className={[styles.select, styles[size], className].filter(Boolean).join(" ")}
          aria-invalid={error ? true : props["aria-invalid"]}
          aria-describedby={describedBy}
        >
          {options.map((opt) => (
            <option key={opt.value} value={opt.value} disabled={opt.disabled}>
              {opt.label}
            </option>
          ))}
        </select>
        <span className={styles.chevron} aria-hidden="true">
          <ChevronDown size={14} strokeWidth={1.9} />
        </span>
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
});

SelectField.displayName = "Select";

const SelectTrigger = forwardRef<
  ElementRef<typeof SelectPrimitive.Trigger>,
  ComponentPropsWithoutRef<typeof SelectPrimitive.Trigger>
>(function SelectTrigger(props, ref) {
  return <SelectPrimitive.Trigger ref={ref} {...props} />;
});
SelectTrigger.displayName = "Select.Trigger";

const SelectContent = forwardRef<
  ElementRef<typeof SelectPrimitive.Content>,
  ComponentPropsWithoutRef<typeof SelectPrimitive.Content>
>(function SelectContent({ position = "popper", ...props }, ref) {
  return <SelectPrimitive.Content ref={ref} position={position} {...props} />;
});
SelectContent.displayName = "Select.Content";

const SelectViewport = forwardRef<
  ElementRef<typeof SelectPrimitive.Viewport>,
  ComponentPropsWithoutRef<typeof SelectPrimitive.Viewport>
>(function SelectViewport(props, ref) {
  return <SelectPrimitive.Viewport ref={ref} {...props} />;
});
SelectViewport.displayName = "Select.Viewport";

const SelectItem = forwardRef<
  ElementRef<typeof SelectPrimitive.Item>,
  ComponentPropsWithoutRef<typeof SelectPrimitive.Item>
>(function SelectItem(props, ref) {
  return <SelectPrimitive.Item ref={ref} {...props} />;
});
SelectItem.displayName = "Select.Item";

const SelectItemText = forwardRef<
  ElementRef<typeof SelectPrimitive.ItemText>,
  ComponentPropsWithoutRef<typeof SelectPrimitive.ItemText>
>(function SelectItemText(props, ref) {
  return <SelectPrimitive.ItemText ref={ref} {...props} />;
});
SelectItemText.displayName = "Select.ItemText";

const SelectItemIndicator = forwardRef<
  ElementRef<typeof SelectPrimitive.ItemIndicator>,
  ComponentPropsWithoutRef<typeof SelectPrimitive.ItemIndicator>
>(function SelectItemIndicator(props, ref) {
  return <SelectPrimitive.ItemIndicator ref={ref} {...props} />;
});
SelectItemIndicator.displayName = "Select.ItemIndicator";

export const Select = Object.assign(SelectField, {
  Root: SelectPrimitive.Root,
  Trigger: SelectTrigger,
  Value: SelectPrimitive.Value,
  Icon: SelectPrimitive.Icon,
  Portal: SelectPrimitive.Portal,
  Content: SelectContent,
  Viewport: SelectViewport,
  Item: SelectItem,
  ItemText: SelectItemText,
  ItemIndicator: SelectItemIndicator,
});
