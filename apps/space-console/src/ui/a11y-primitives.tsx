import { forwardRef, type ButtonHTMLAttributes, type HTMLAttributes, type ReactNode } from 'react';

type VisuallyHiddenElement = 'span' | 'div' | 'h1' | 'h2' | 'p';

export interface VisuallyHiddenProps extends HTMLAttributes<HTMLElement> {
  as?: VisuallyHiddenElement;
  children?: ReactNode;
}

/**
 * Renders content that is visually hidden while remaining accessible to screen readers.
 */
export function VisuallyHidden({
  as: Component = 'span',
  className,
  children,
  ...props
}: VisuallyHiddenProps) {
  return (
    <Component {...props} className={['hi0-sr-only', className].filter(Boolean).join(' ')}>
      {children}
    </Component>
  );
}

export interface StatusBadgeProps extends HTMLAttributes<HTMLSpanElement> {
  /** Accessible text alternative announced by assistive technology. */
  label: string;
  /** Optional visual indicator (count, dot, glyph). Hidden from AT to avoid duplication. */
  children?: ReactNode;
}

/**
 * Renders a visual status indicator (badge, count, live dot, or checkbox glyph) paired
 * with a screen-reader text alternative so status is never hidden from assistive technology.
 */
export function StatusBadge({ label, children, className, ...props }: StatusBadgeProps) {
  return (
    <span {...props} className={className}>
      {children !== undefined && children !== null ? (
        <span aria-hidden="true">{children}</span>
      ) : null}
      <VisuallyHidden>{label}</VisuallyHidden>
    </span>
  );
}

export interface ToggleButtonProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'aria-pressed'> {
  pressed: boolean;
}

/**
 * Semantic toggle button that always exposes its pressed state via `aria-pressed`.
 */
export function ToggleButton({
  pressed,
  type = 'button',
  ...props
}: ToggleButtonProps) {
  return <button type={type} aria-pressed={pressed} {...props} />;
}

export type DisclosureButtonProps = Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  'aria-expanded'
> &
  (
    | { 'aria-label': string; 'aria-labelledby'?: string }
    | { 'aria-label'?: string; 'aria-labelledby': string }
  ) & {
    expanded: boolean;
    controlsId?: string;
  };

/**
 * Semantic disclosure button that always exposes its expanded state via `aria-expanded`
 * and requires an explicit accessible name (`aria-label` or `aria-labelledby`).
 */
export const DisclosureButton = forwardRef<HTMLButtonElement, DisclosureButtonProps>(
  function DisclosureButton(
    { expanded, controlsId, type = 'button', 'aria-controls': ariaControls, ...props },
    ref,
  ) {
    return (
      <button
        type={type}
        ref={ref}
        aria-expanded={expanded}
        aria-controls={controlsId ?? ariaControls}
        {...props}
      />
    );
  },
);

export type ChromeButtonProps = ButtonHTMLAttributes<HTMLButtonElement>;

/**
 * Minimal unstyled native button primitive for custom shell chrome controls
 * (window action menus, dock item menus, host zoom trigger) with forwarded ref.
 */
export const ChromeButton = forwardRef<HTMLButtonElement, ChromeButtonProps>(
  function ChromeButton({ type = 'button', ...props }, ref) {
    return <button type={type} ref={ref} {...props} />;
  },
);

export interface ResourceMeterProps {
  /** Accessible name for the resource meter (e.g., "Memory Usage"). */
  label: string;
  /** Current numeric value. */
  value: number;
  /** Minimum value (default: 0). */
  min?: number;
  /** Maximum value (default: 100). */
  max?: number;
  /** True when the meter has crossed its warning threshold. */
  warn?: boolean;
  /** Explicit warning text rendered visibly and included in aria-valuetext when `warn` is true. */
  warningText?: string;
  /** Optional custom aria-valuetext override. */
  valueText?: string;
  className?: string;
  trackClassName?: string;
  fillClassName?: string;
  warningClassName?: string;
}

/**
 * Accessible resource usage meter exposing `role="meter"`, numeric bounds,
 * descriptive `aria-valuetext`, and non-color warning text when thresholds are exceeded.
 */
export function ResourceMeter({
  label,
  value,
  min = 0,
  max = 100,
  warn = false,
  warningText,
  valueText,
  className,
  trackClassName = 'hi0-macset__meter',
  fillClassName = 'hi0-macset__meter-fill',
  warningClassName = 'hi0-resource-meter__warning',
}: ResourceMeterProps) {
  const safeValue = Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : min;
  const span = max - min;
  const pct = span > 0 ? Math.round(((safeValue - min) / span) * 100) : 0;

  const baseValueText = valueText ?? `${pct}%`;
  const computedValueText =
    warn && warningText && !baseValueText.includes(warningText)
      ? `${baseValueText} — ${warningText}`
      : baseValueText;

  return (
    <div className={['hi0-resource-meter', className].filter(Boolean).join(' ')}>
      <div
        role="meter"
        aria-label={label}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={safeValue}
        aria-valuetext={computedValueText}
        className={trackClassName}
      >
        <div
          className={fillClassName}
          data-warn={warn}
          style={{ width: `${pct}%` }}
        />
      </div>
      {warn && warningText ? (
        <span className={warningClassName} role="status">
          {warningText}
        </span>
      ) : null}
    </div>
  );
}
