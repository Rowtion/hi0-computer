'use client';

import { useId } from 'react';
import type { ComponentProps, Ref, SelectHTMLAttributes } from 'react';
import { Select as SelectPrimitive } from 'radix-ui';
import { ChevronDown } from 'lucide-react';
import styles from './select.module.css';

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface SelectProps
  extends Omit<SelectHTMLAttributes<HTMLSelectElement>, 'size' | 'onChange'> {
  label: string;
  hideLabel?: boolean;
  options: readonly SelectOption[];
  value: string;
  onValueChange: (value: string) => void;
  size?: 'sm' | 'md' | 'lg';
  description?: string;
  error?: string;
  ref?: Ref<HTMLSelectElement>;
}

function SelectField({
  label,
  hideLabel = false,
  options,
  value,
  onValueChange,
  size = 'md',
  description,
  error,
  id,
  className,
  ref,
  ...props
}: SelectProps) {
  const generatedId = useId();
  const controlId = id ?? generatedId;

  const hintId = description ? `${controlId}-description` : undefined;
  const errorId = error ? `${controlId}-error` : undefined;
  const describedBy =
    [props['aria-describedby'], hintId, errorId].filter(Boolean).join(' ') || undefined;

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
          className={[styles.select, styles[size], className].filter(Boolean).join(' ')}
          aria-invalid={error ? true : props['aria-invalid']}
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
}

function SelectTrigger(props: ComponentProps<typeof SelectPrimitive.Trigger>) {
  return <SelectPrimitive.Trigger {...props} />;
}

function SelectContent({
  position = 'popper',
  ...props
}: ComponentProps<typeof SelectPrimitive.Content>) {
  return <SelectPrimitive.Content position={position} {...props} />;
}

function SelectViewport(props: ComponentProps<typeof SelectPrimitive.Viewport>) {
  return <SelectPrimitive.Viewport {...props} />;
}

function SelectItem(props: ComponentProps<typeof SelectPrimitive.Item>) {
  return <SelectPrimitive.Item {...props} />;
}

function SelectItemText(props: ComponentProps<typeof SelectPrimitive.ItemText>) {
  return <SelectPrimitive.ItemText {...props} />;
}

function SelectItemIndicator(props: ComponentProps<typeof SelectPrimitive.ItemIndicator>) {
  return <SelectPrimitive.ItemIndicator {...props} />;
}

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
