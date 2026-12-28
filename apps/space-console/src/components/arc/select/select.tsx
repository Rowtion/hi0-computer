"use client";

import { useId, useRef, useState } from "react";
import type { ComponentProps, HTMLAttributes, Ref } from "react";
import { Select as SelectPrimitive } from "radix-ui";
import { Check, ChevronDown } from "lucide-react";
import styles from "./select.module.css";

const EMPTY_VALUE_SENTINEL = "__hi0_empty_select_value__";

function encodeSelectValue(raw: string): string {
  return raw === "" ? EMPTY_VALUE_SENTINEL : raw;
}

function decodeSelectValue(encoded: string): string {
  return encoded === EMPTY_VALUE_SENTINEL ? "" : encoded;
}

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface SelectProps
  extends Omit<HTMLAttributes<HTMLButtonElement>, "onChange"> {
  label: string;
  hideLabel?: boolean;
  options: readonly SelectOption[];
  value: string;
  onValueChange: (value: string) => void;
  size?: "sm" | "md" | "lg";
  disabled?: boolean;
  name?: string;
  description?: string;
  error?: string;
  ref?: Ref<HTMLButtonElement>;
}

function SelectField({
  label,
  hideLabel = false,
  options,
  value,
  onValueChange,
  size = "md",
  disabled = false,
  name,
  description,
  error,
  id,
  className,
  ref,
  ...props
}: SelectProps) {
  const generatedId = useId();
  const controlId = id ?? generatedId;
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [darkScoped, setDarkScoped] = useState(false);

  const hintId = description ? `${controlId}-description` : undefined;
  const errorId = error ? `${controlId}-error` : undefined;
  const describedBy =
    [props["aria-describedby"], hintId, errorId].filter(Boolean).join(" ") || undefined;

  const selectedOption = options.find((opt) => opt.value === value);

  return (
    <div ref={wrapRef} className={styles.field}>
      <label className={hideLabel ? styles.srOnly : styles.label} htmlFor={controlId}>
        {label}
      </label>
      <span hidden aria-hidden="true">
        {options.map((opt) => opt.label).join(" · ")}
      </span>
      <SelectPrimitive.Root
        value={encodeSelectValue(value)}
        disabled={disabled}
        name={name}
        onOpenChange={(nextOpen) => {
          if (nextOpen && wrapRef.current) {
            const docDark =
              typeof document !== "undefined" &&
              document.documentElement.getAttribute("data-theme") === "dark";
            setDarkScoped(
              Boolean(
                docDark ||
                  wrapRef.current.closest(
                    '[data-hi0-scope="dark-obsidian"], [data-hi0-theme="dark"], [data-theme="dark"]',
                  ),
              ),
            );
          }
        }}
        onValueChange={(nextEncoded) => onValueChange(decodeSelectValue(nextEncoded))}
      >
        <div className={styles.controlWrap}>
          <SelectPrimitive.Trigger
            {...props}
            id={controlId}
            ref={ref}
            aria-label={props["aria-label"] ?? (hideLabel ? label : undefined)}
            aria-invalid={error ? true : props["aria-invalid"]}
            aria-describedby={describedBy}
            className={[styles.select, styles[size], className].filter(Boolean).join(" ")}
          >
            <span className={styles.valueText}>
              <SelectPrimitive.Value>
                {selectedOption ? selectedOption.label : ""}
              </SelectPrimitive.Value>
            </span>
            <SelectPrimitive.Icon asChild>
              <span className={styles.chevron} aria-hidden="true">
                <ChevronDown size={14} strokeWidth={1.9} />
              </span>
            </SelectPrimitive.Icon>
          </SelectPrimitive.Trigger>
        </div>

        <SelectPrimitive.Portal>
          <SelectPrimitive.Content
            position="popper"
            sideOffset={6}
            collisionPadding={12}
            align="end"
            className={`${styles.content} arc-ui`}
            data-hi0-scope={darkScoped ? "dark-obsidian" : undefined}
            data-hi0-theme={darkScoped ? "dark" : undefined}
          >
            <SelectPrimitive.Viewport className={styles.viewport}>
              {options.map((opt) => (
                <SelectPrimitive.Item
                  key={encodeSelectValue(opt.value)}
                  value={encodeSelectValue(opt.value)}
                  disabled={opt.disabled}
                  className={styles.item}
                >
                  <span className={styles.itemIndicatorSlot} aria-hidden="true">
                    <SelectPrimitive.ItemIndicator>
                      <Check size={14} strokeWidth={2.2} />
                    </SelectPrimitive.ItemIndicator>
                  </span>
                  <SelectPrimitive.ItemText>{opt.label}</SelectPrimitive.ItemText>
                </SelectPrimitive.Item>
              ))}
            </SelectPrimitive.Viewport>
          </SelectPrimitive.Content>
        </SelectPrimitive.Portal>
      </SelectPrimitive.Root>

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
  position = "popper",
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
