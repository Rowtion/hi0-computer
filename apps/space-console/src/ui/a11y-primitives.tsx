import { AlertTriangle } from 'lucide-react';
import { m, useReducedMotion } from 'motion/react';
import {
  createContext,
  forwardRef,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ComponentType,
  type Dispatch,
  type HTMLAttributes,
  type InputHTMLAttributes,
  type KeyboardEvent as ReactKeyboardEvent,
  type MutableRefObject,
  type ReactNode,
  type Ref,
  type RefObject,
  type SetStateAction,
} from 'react';
import { OverlayDialog } from '../components/arc/dialog/overlay-dialog';
import { motionTokens } from '../components/arc/motion-tokens';
import { ESCAPE_LAYER_PRIORITY, useEscapeLayer } from '../lib/escape-stack';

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
    ref?: Ref<HTMLButtonElement>;
  };

/**
 * Semantic disclosure button that always exposes its expanded state via `aria-expanded`
 * and requires an explicit accessible name (`aria-label` or `aria-labelledby`).
 */
export function DisclosureButton({
  expanded,
  controlsId,
  type = 'button',
  'aria-controls': ariaControls,
  ref,
  ...props
}: DisclosureButtonProps) {
  return (
    <button
      type={type}
      ref={ref}
      aria-expanded={expanded}
      aria-controls={controlsId ?? ariaControls}
      {...props}
    />
  );
}

export type ChromeButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  ref?: Ref<HTMLButtonElement>;
};

/**
 * Minimal unstyled native button primitive for custom shell chrome controls
 * (window action menus, dock item menus, host zoom trigger) with forwarded ref.
 */
export function ChromeButton({ type = 'button', ref, ...props }: ChromeButtonProps) {
  return <button type={type} ref={ref} {...props} />;
}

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

interface UseRovingListOptions {
  /** Number of navigable items in the list. */
  count: number;
  /** Whether the associated popup/list is currently open and mounted. */
  open?: boolean;
  /** Initial highlighted index (default: 0). */
  initialIndex?: number;
  /** Wrap around at list boundaries (default: true). */
  loop?: boolean;
  /** Optional deterministic prefix for generated option IDs. */
  idPrefix?: string;
  /** Optional value that resets the active index back to `initialIndex` when changed (e.g. filter query). */
  resetKey?: unknown;
  /** Called when Enter is pressed on the active index. */
  onSelect?: (index: number) => void;
  /** Called when Escape is pressed. */
  onDismiss?: () => void;
}

interface UseRovingListResult {
  activeIndex: number;
  setActiveIndex: Dispatch<SetStateAction<number>>;
  getOptionId: (index: number) => string;
  activeDescendantId: string | undefined;
  handleKeyDown: (ev: ReactKeyboardEvent) => boolean;
}

/**
 * Shared roving active-descendant controller for searchable listboxes and comboboxes.
 * Handles ArrowDown, ArrowUp, Home, End, Enter, and Escape while generating unique option IDs.
 */
export function useRovingList({
  count,
  open = true,
  initialIndex = 0,
  loop = true,
  idPrefix,
  resetKey,
  onSelect,
  onDismiss,
}: UseRovingListOptions): UseRovingListResult {
  const generatedPrefix = useId();
  const prefix = idPrefix ?? generatedPrefix;
  const [activeIndex, setActiveIndex] = useState(initialIndex);

  useEffect(() => {
    setActiveIndex(initialIndex);
  }, [initialIndex, open, resetKey]);

  useEffect(() => {
    setActiveIndex((prev) => {
      if (count <= 0) return 0;
      if (prev < 0) return 0;
      if (prev >= count) return count - 1;
      return prev;
    });
  }, [count]);

  const getOptionId = useCallback((index: number) => `${prefix}-opt-${index}`, [prefix]);

  const safeIndex = count > 0 ? Math.min(Math.max(activeIndex, 0), count - 1) : -1;
  const activeDescendantId = open && safeIndex >= 0 ? getOptionId(safeIndex) : undefined;

  const handleKeyDown = useCallback(
    (ev: ReactKeyboardEvent): boolean => {
      if (ev.key === 'Escape') {
        if (onDismiss) {
          ev.preventDefault();
          ev.stopPropagation();
          onDismiss();
          return true;
        }
        return false;
      }
      if (ev.key === 'ArrowDown') {
        ev.preventDefault();
        if (count > 0) {
          setActiveIndex((idx) => (loop ? (idx + 1) % count : Math.min(count - 1, idx + 1)));
        }
        return true;
      }
      if (ev.key === 'ArrowUp') {
        ev.preventDefault();
        if (count > 0) {
          setActiveIndex((idx) =>
            loop ? (idx - 1 + count) % count : Math.max(0, idx - 1),
          );
        }
        return true;
      }
      if (ev.key === 'Home') {
        ev.preventDefault();
        if (count > 0) setActiveIndex(0);
        return true;
      }
      if (ev.key === 'End') {
        ev.preventDefault();
        if (count > 0) setActiveIndex(count - 1);
        return true;
      }
      if (ev.key === 'Enter' && !ev.nativeEvent.isComposing) {
        if (onSelect) {
          ev.preventDefault();
          onSelect(safeIndex >= 0 ? safeIndex : 0);
          return true;
        }
      }
      return false;
    },
    [count, loop, onDismiss, onSelect, safeIndex],
  );

  return {
    activeIndex: safeIndex >= 0 ? safeIndex : 0,
    setActiveIndex,
    getOptionId,
    activeDescendantId,
    handleKeyDown,
  };
}

interface ComboboxContextValue {
  open: boolean;
  listboxId: string;
  activeIndex: number;
  setActiveIndex: Dispatch<SetStateAction<number>>;
  getOptionId: (index: number) => string;
  activeDescendantId: string | undefined;
  handleKeyDown: (ev: ReactKeyboardEvent) => boolean;
}

const ComboboxContext = createContext<ComboboxContextValue | null>(null);

function useComboboxContext(componentName: string): ComboboxContextValue {
  const ctx = useContext(ComboboxContext);
  if (!ctx) {
    throw new Error(`${componentName} must be rendered inside Combobox.Root`);
  }
  return ctx;
}

interface ComboboxRootProps {
  open: boolean;
  itemCount: number;
  listboxId?: string;
  idPrefix?: string;
  resetKey?: unknown;
  loop?: boolean;
  onSelectIndex?: (index: number) => void;
  onDismiss?: () => void;
  children: ReactNode;
}

function ComboboxRoot({
  open,
  itemCount,
  listboxId: listboxIdProp,
  idPrefix,
  resetKey,
  loop = true,
  onSelectIndex,
  onDismiss,
  children,
}: ComboboxRootProps) {
  const generatedListboxId = useId();
  const listboxId = listboxIdProp ?? generatedListboxId;
  const roving = useRovingList({
    count: itemCount,
    open,
    loop,
    idPrefix: idPrefix ?? listboxId,
    resetKey,
    onSelect: onSelectIndex,
    onDismiss,
  });

  return (
    <ComboboxContext.Provider
      value={{
        open,
        listboxId,
        activeIndex: roving.activeIndex,
        setActiveIndex: roving.setActiveIndex,
        getOptionId: roving.getOptionId,
        activeDescendantId: roving.activeDescendantId,
        handleKeyDown: roving.handleKeyDown,
      }}
    >
      {children}
    </ComboboxContext.Provider>
  );
}

interface ComboboxTriggerProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'aria-expanded' | 'aria-controls'> {
  ariaHasPopup?: ButtonHTMLAttributes<HTMLButtonElement>['aria-haspopup'];
}

const ComboboxTrigger = forwardRef<HTMLButtonElement, ComboboxTriggerProps>(
  function ComboboxTrigger({ type = 'button', ariaHasPopup = 'listbox', ...props }, ref) {
    const { open, listboxId } = useComboboxContext('Combobox.Trigger');
    return (
      <button
        ref={ref}
        type={type}
        aria-haspopup={ariaHasPopup}
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        {...props}
      />
    );
  },
);
ComboboxTrigger.displayName = 'Combobox.Trigger';

type ComboboxInputProps = Omit<
  InputHTMLAttributes<HTMLInputElement>,
  'role' | 'aria-expanded' | 'aria-controls' | 'aria-activedescendant' | 'aria-autocomplete'
>;

const ComboboxInput = forwardRef<HTMLInputElement, ComboboxInputProps>(function ComboboxInput(
  { type = 'text', onKeyDown, ...props },
  ref,
) {
  const { open, listboxId, activeDescendantId, handleKeyDown } =
    useComboboxContext('Combobox.Input');
  return (
    <input
      ref={ref}
      type={type}
      role="combobox"
      aria-autocomplete="list"
      aria-expanded={open}
      aria-controls={open ? listboxId : undefined}
      aria-activedescendant={activeDescendantId}
      onKeyDown={(ev) => {
        onKeyDown?.(ev);
        if (!ev.defaultPrevented) {
          handleKeyDown(ev);
        }
      }}
      {...props}
    />
  );
});
ComboboxInput.displayName = 'Combobox.Input';

interface ComboboxListProps extends Omit<HTMLAttributes<HTMLDivElement>, 'role' | 'id'> {
  /** Non-empty accessible label for the listbox. */
  label: string;
}

const ComboboxList = forwardRef<HTMLDivElement, ComboboxListProps>(function ComboboxList(
  { label, ...props },
  ref,
) {
  const { listboxId, open, activeIndex } = useComboboxContext('Combobox.List');
  const [listEl, setListEl] = useState<HTMLDivElement | null>(null);
  const forwardedRef = useRef(ref);
  forwardedRef.current = ref;
  const assignRef = useCallback((node: HTMLDivElement | null) => {
    setListEl((prev) => (prev === node ? prev : node));
    const currentRef = forwardedRef.current;
    if (typeof currentRef === 'function') {
      currentRef(node);
    } else if (currentRef) {
      (currentRef as MutableRefObject<HTMLDivElement | null>).current = node;
    }
  }, []);

  useEffect(() => {
    if (!open || !listEl) return;
    const highlighted = listEl.querySelector<HTMLElement>('[data-highlighted="true"]');
    highlighted?.scrollIntoView?.({ block: 'nearest' });
  }, [activeIndex, listEl, open]);

  const accessibleLabel = label.trim() || 'Options';
  return (
    <div ref={assignRef} id={listboxId} role="listbox" aria-label={accessibleLabel} {...props} />
  );
});
ComboboxList.displayName = 'Combobox.List';

interface ComboboxOptionProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'role' | 'id' | 'aria-selected' | 'tabIndex'> {
  index: number;
  selected: boolean;
}

const ComboboxOption = forwardRef<HTMLButtonElement, ComboboxOptionProps>(function ComboboxOption(
  { index, selected, type = 'button', onMouseEnter, ...props },
  ref,
) {
  const { activeIndex, setActiveIndex, getOptionId } = useComboboxContext('Combobox.Option');
  const highlighted = index === activeIndex;
  return (
    <button
      ref={ref}
      id={getOptionId(index)}
      type={type}
      role="option"
      tabIndex={-1}
      aria-selected={selected}
      data-highlighted={highlighted ? 'true' : 'false'}
      onMouseEnter={(ev) => {
        setActiveIndex(index);
        onMouseEnter?.(ev);
      }}
      {...props}
    />
  );
});
ComboboxOption.displayName = 'Combobox.Option';

export const Combobox = {
  Root: ComboboxRoot,
  Trigger: ComboboxTrigger,
  Input: ComboboxInput,
  List: ComboboxList,
  Option: ComboboxOption,
};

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

interface ConfirmActionButtonProps {
  ref?: Ref<HTMLButtonElement>;
  size?: 'sm' | 'md' | 'lg';
  variant?: 'danger' | 'primary' | 'secondary' | 'ghost';
  className?: string;
  loading?: boolean;
  disabled?: boolean;
  'data-action'?: string;
  onClick?: () => void;
  children?: ReactNode;
}

const DefaultConfirmActionButton = forwardRef<HTMLButtonElement, ConfirmActionButtonProps>(
  function DefaultConfirmActionButton(
    { size: _size, variant: _variant, loading, disabled, children, ...props },
    ref,
  ) {
    return (
      <ChromeButton ref={ref} disabled={disabled || loading} {...props}>
        {children}
      </ChromeButton>
    );
  },
);

export interface ConfirmAlertDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  description?: ReactNode;
  cancelLabel: ReactNode;
  confirmLabel: ReactNode;
  confirmIcon?: ReactNode;
  onConfirm: () => void;
  confirmVariant?: 'danger' | 'primary' | 'secondary';
  confirmDataAction?: string;
  busy?: boolean;
  returnFocusRef?: RefObject<HTMLElement | null>;
  escapePriority?: number;
  dialogDataAttrs?: Record<string, string | undefined>;
  wide?: boolean;
  titleId?: string;
  descriptionId?: string;
  /** Optional styled Button component (bound by `src/ui/index.tsx` to Arc `Button`). */
  ActionButton?: ComponentType<ConfirmActionButtonProps>;
}

/**
 * Reusable modal confirmation alert dialog built on `OverlayDialog`.
 * Enforces `role="alertdialog"`, `aria-modal="true"`, Escape coordination at
 * `ESCAPE_LAYER_PRIORITY.SETTINGS_CONFIRM`, initial focus on the safe Cancel control,
 * and focus restoration to `returnFocusRef` on close.
 */
export function ConfirmAlertDialog({
  open,
  onOpenChange,
  title,
  description,
  cancelLabel,
  confirmLabel,
  confirmIcon,
  onConfirm,
  confirmVariant = 'danger',
  confirmDataAction,
  busy = false,
  returnFocusRef,
  escapePriority = ESCAPE_LAYER_PRIORITY.SETTINGS_CONFIRM,
  dialogDataAttrs,
  wide = false,
  titleId,
  descriptionId,
  ActionButton = DefaultConfirmActionButton,
}: ConfirmAlertDialogProps) {
  const reactId = useId();
  const resolvedTitleId = titleId ?? `hi0-confirm-title-${reactId}`;
  const resolvedDescId = descriptionId ?? `hi0-confirm-desc-${reactId}`;
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);
  const reducedMotion = useReducedMotion() ?? false;

  useEscapeLayer(open, escapePriority, () => {
    if (!busy) {
      onOpenChange(false);
    }
    return true;
  });

  return (
    <OverlayDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!busy) {
          onOpenChange(nextOpen);
        }
      }}
      role="alertdialog"
      aria-labelledby={resolvedTitleId}
      aria-describedby={description ? resolvedDescId : undefined}
      returnFocusRef={returnFocusRef}
      onOpenAutoFocus={(ev) => {
        ev.preventDefault();
        cancelButtonRef.current?.focus({ preventScroll: true });
      }}
      onEscapeKeyDown={(ev) => {
        ev.preventDefault();
      }}
      asChild
    >
      <m.div
        key={`overlay-confirm-${resolvedTitleId}`}
        className="hi0-macset__confirm-overlay hi0-macset__confirm-modal arc-ui"
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        transition={{ duration: reducedMotion ? 0 : motionTokens.duration.fast }}
        onPointerDown={(ev) => {
          if (ev.target === ev.currentTarget && !busy) {
            onOpenChange(false);
          }
        }}
      >
        <m.div
          className={
            wide
              ? 'hi0-macset__confirm-dialog hi0-macset__confirm-dialog--wide hi0-macset__inline-confirm'
              : 'hi0-macset__confirm-dialog hi0-macset__inline-confirm'
          }
          {...dialogDataAttrs}
          initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: 8, scale: 0.97 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: 4, scale: 0.98 }}
          transition={
            reducedMotion
              ? { duration: 0 }
              : {
                  default: motionTokens.spring.smooth,
                  opacity: {
                    duration: motionTokens.duration.fast,
                    ease: [...motionTokens.ease.enter],
                  },
                }
          }
        >
          <div className="hi0-macset__inline-confirm-head">
            <span className="hi0-macset__inline-confirm-ico" aria-hidden="true">
              <AlertTriangle size={15} />
            </span>
            <div className="hi0-macset__inline-confirm-copy">
              <strong id={resolvedTitleId} className="hi0-macset__inline-confirm-title">
                {title}
              </strong>
              {description ? (
                <p id={resolvedDescId} className="hi0-macset__inline-confirm-desc">
                  {description}
                </p>
              ) : null}
            </div>
          </div>
          <div className="hi0-macset__inline-confirm-actions">
            <ActionButton
              ref={cancelButtonRef}
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() => onOpenChange(false)}
            >
              {cancelLabel}
            </ActionButton>
            <ActionButton
              size="sm"
              variant={confirmVariant}
              loading={busy}
              disabled={busy}
              data-action={confirmDataAction}
              onClick={onConfirm}
            >
              {confirmIcon}
              <span>{confirmLabel}</span>
            </ActionButton>
          </div>
        </m.div>
      </m.div>
    </OverlayDialog>
  );
}

interface UseViewFocusTransitionOptions<TView extends string> {
  /** Whether the surface hosting the views is currently active/open. */
  active: boolean;
  /** Current route or step identifier. */
  viewKey: TView;
  /** Primary target (view heading or container with `tabIndex={-1}`) to focus on forward transitions. */
  targetRef: RefObject<HTMLElement | null>;
  /** Optional fallback container if `targetRef.current` is unavailable. */
  fallbackRef?: RefObject<HTMLElement | null>;
  /**
   * Optional resolver for back navigation when the originating trigger element was
   * unmounted and remounted (for example in keyed route stacks).
   */
  resolveBackTarget?: (fromView: TView, toView: TView) => HTMLElement | null;
}

/**
 * Manages keyboard focus across route switches and multi-step view transitions.
 * Moves programmatic focus to the active view heading or container (`tabIndex={-1}`)
 * when `viewKey` changes, and restores focus to the originating trigger on back navigation.
 */
export function useViewFocusTransition<TView extends string>({
  active,
  viewKey,
  targetRef,
  fallbackRef,
  resolveBackTarget,
}: UseViewFocusTransitionOptions<TView>) {
  const prevViewRef = useRef<TView | null>(null);
  const wasActiveRef = useRef(false);
  const storedTriggerRef = useRef<HTMLElement | null>(null);
  const pendingBackRef = useRef(false);
  const resolveBackTargetRef = useRef(resolveBackTarget);
  resolveBackTargetRef.current = resolveBackTarget;

  const captureTrigger = useCallback((triggerEl?: HTMLElement | null) => {
    const candidate =
      triggerEl ??
      (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null);
    storedTriggerRef.current = candidate;
    pendingBackRef.current = false;
  }, []);

  const markBackNavigation = useCallback(() => {
    pendingBackRef.current = true;
  }, []);

  const reset = useCallback(() => {
    storedTriggerRef.current = null;
    pendingBackRef.current = false;
    prevViewRef.current = null;
  }, []);

  useEffect(() => {
    if (!active) {
      wasActiveRef.current = false;
      prevViewRef.current = null;
      pendingBackRef.current = false;
      storedTriggerRef.current = null;
      return;
    }

    if (!wasActiveRef.current) {
      wasActiveRef.current = true;
      prevViewRef.current = viewKey;
      return;
    }

    const fromView = prevViewRef.current;
    if (fromView === null || fromView === viewKey) {
      prevViewRef.current = viewKey;
      return;
    }

    prevViewRef.current = viewKey;

    if (pendingBackRef.current) {
      pendingBackRef.current = false;
      const stored = storedTriggerRef.current;
      storedTriggerRef.current = null;
      const backTarget =
        (stored && stored.isConnected ? stored : null) ??
        resolveBackTargetRef.current?.(fromView, viewKey) ??
        null;
      if (backTarget && backTarget.isConnected) {
        focusFallbackTarget(backTarget);
        return;
      }
    }

    const forwardTarget =
      (targetRef.current && targetRef.current.isConnected ? targetRef.current : null) ??
      (fallbackRef?.current && fallbackRef.current.isConnected ? fallbackRef.current : null);
    if (forwardTarget) {
      focusFallbackTarget(forwardTarget);
    }
  }, [active, viewKey, targetRef, fallbackRef]);

  return {
    captureTrigger,
    markBackNavigation,
    reset,
  };
}
