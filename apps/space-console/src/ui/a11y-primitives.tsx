import {
  forwardRef,
  useEffect,
  useLayoutEffect,
  useRef,
  type ButtonHTMLAttributes,
  type HTMLAttributes,
  type MutableRefObject,
  type ReactNode,
  type Ref,
  type RefObject,
} from 'react';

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

const useIsomorphicLayoutEffect = typeof document !== 'undefined' ? useLayoutEffect : useEffect;

const LANDMARK_SELECTOR =
  'main, [role="main"], [role="dialog"], [role="region"], nav, [role="navigation"]';

function isElementVisibleAndFocusable(el: HTMLElement | null, excludedRoot: HTMLElement): el is HTMLElement {
  if (!el || el === excludedRoot) return false;
  if ('isConnected' in el && el.isConnected === false) return false;
  if (typeof excludedRoot.contains === 'function' && excludedRoot.contains(el)) return false;
  if (el.hidden) return false;
  if (el.getAttribute?.('aria-hidden') === 'true') return false;
  if (el.hasAttribute?.('inert') || (el as HTMLElement & { inert?: boolean }).inert) return false;
  if (typeof el.closest === 'function' && el.closest('[inert], [aria-hidden="true"]')) return false;
  if (el.style?.display === 'none' || el.style?.visibility === 'hidden') return false;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    try {
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
        return false;
      }
    } catch {
      // Ignore non-DOM elements in unit tests
    }
  }
  return true;
}

function findNearestVisibleWorkspaceLandmark(container: HTMLElement): HTMLElement | null {
  let ancestor = container.parentElement;
  while (ancestor) {
    if (
      typeof ancestor.matches === 'function' &&
      ancestor.matches(LANDMARK_SELECTOR) &&
      isElementVisibleAndFocusable(ancestor, container)
    ) {
      return ancestor;
    }
    ancestor = ancestor.parentElement;
  }

  const doc = container.ownerDocument ?? (typeof document !== 'undefined' ? document : null);
  if (!doc) return null;

  const mainById = typeof doc.getElementById === 'function' ? doc.getElementById('hi0-main-content') : null;
  if (isElementVisibleAndFocusable(mainById, container)) {
    return mainById;
  }

  if (typeof doc.querySelectorAll === 'function') {
    const candidateSelectors = [
      '[role="dialog"]',
      'main, [role="main"]',
      '[role="region"]',
    ];
    for (const selector of candidateSelectors) {
      const matches = doc.querySelectorAll<HTMLElement>(selector);
      for (const candidate of matches) {
        if (isElementVisibleAndFocusable(candidate, container)) {
          return candidate;
        }
      }
    }
  }

  return null;
}

function focusFallbackTarget(target: HTMLElement): void {
  const isNativelyFocusable =
    typeof target.matches === 'function' &&
    target.matches('button, [href], input, select, textarea, iframe, summary, [tabindex]');
  if (!isNativelyFocusable && typeof target.hasAttribute === 'function' && !target.hasAttribute('tabindex')) {
    target.setAttribute('tabindex', '-1');
  }
  try {
    target.focus({ preventScroll: true });
  } catch {
    target.focus?.();
  }
}

function assignMergedRef<T>(ref: Ref<T> | undefined, value: T | null): void {
  if (!ref) return;
  if (typeof ref === 'function') {
    ref(value);
  } else {
    (ref as MutableRefObject<T | null>).current = value;
  }
}

/**
 * Imperatively synchronizes `inert` and `aria-hidden="true"` on a container element,
 * ejecting trapped focus to `fallbackFocusEl` or the nearest visible workspace landmark
 * before applying `inert`.
 */
export function syncInertSubtree(
  container: HTMLElement | null,
  active: boolean,
  fallbackFocusEl?: HTMLElement | null,
): void {
  if (!container) return;

  if (active) {
    const doc = container.ownerDocument ?? (typeof document !== 'undefined' ? document : null);
    const activeEl = doc?.activeElement as HTMLElement | null | undefined;
    const hasTrappedFocus = Boolean(
      activeEl && typeof container.contains === 'function' && container.contains(activeEl),
    );

    // Eject trapped focus before applying `inert` so browsers do not drop focus to document.body.
    if (hasTrappedFocus) {
      const target = isElementVisibleAndFocusable(fallbackFocusEl ?? null, container)
        ? fallbackFocusEl!
        : findNearestVisibleWorkspaceLandmark(container);

      if (target) {
        focusFallbackTarget(target);
      } else {
        activeEl?.blur?.();
      }
    }

    (container as HTMLElement & { inert: boolean }).inert = true;
    container.setAttribute?.('inert', '');
    container.setAttribute?.('aria-hidden', 'true');
  } else {
    (container as HTMLElement & { inert: boolean }).inert = false;
    container.removeAttribute?.('inert');
    container.removeAttribute?.('aria-hidden');
  }
}

interface UseInertSubtreeOptions {
  /** Optional element to focus when focus is trapped inside the subtree as it becomes inert. */
  fallbackFocusRef?: RefObject<HTMLElement | null>;
}

/**
 * Synchronizes native `inert` and `aria-hidden="true"` on a container element and safely
 * ejects keyboard focus before the subtree becomes inert.
 */
export function useInertSubtree(
  containerRef: RefObject<HTMLElement | null>,
  active: boolean,
  options?: UseInertSubtreeOptions,
): void {
  const fallbackFocusRef = options?.fallbackFocusRef;

  useIsomorphicLayoutEffect(() => {
    syncInertSubtree(containerRef.current, active, fallbackFocusRef?.current ?? null);
  }, [active, containerRef, fallbackFocusRef]);
}

type InertLayerElement = 'div' | 'nav' | 'section' | 'aside';

interface InertLayerProps extends HTMLAttributes<HTMLElement> {
  /** When true, marks the subtree `inert` and `aria-hidden="true"` and ejects trapped focus. */
  active: boolean;
  /** Host element tag (default: `'div'`). */
  as?: InertLayerElement;
  /** Optional fallback element to focus when focus is ejected from the inert subtree. */
  fallbackFocusRef?: RefObject<HTMLElement | null>;
  children?: ReactNode;
}

/**
 * Shared accessibility primitive for receded, covered, or unrevealed UI layers.
 * Keeps mounted subtrees in the DOM for smooth transitions while excluding them
 * from keyboard focus and assistive technology when `active` is true.
 */
export const InertLayer = forwardRef<HTMLElement, InertLayerProps>(function InertLayer(
  { active, as: Component = 'div', fallbackFocusRef, children, ...props },
  forwardedRef,
) {
  const containerRef = useRef<HTMLElement | null>(null);
  useInertSubtree(containerRef, active, { fallbackFocusRef });

  const setRef = (node: HTMLElement | null) => {
    containerRef.current = node;
    assignMergedRef(forwardedRef, node);
  };

  const isSsr = typeof window === 'undefined' || typeof document === 'undefined';

  return (
    <Component
      {...props}
      ref={setRef as Ref<never>}
      inert={isSsr && active ? true : undefined}
      aria-hidden={isSsr && active ? true : undefined}
    >
      {children}
    </Component>
  );
});
