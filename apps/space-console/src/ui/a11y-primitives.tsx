import {
  createContext,
  forwardRef,
  useCallback,
  useContext,
  useEffect,
  useId,
  useState,
  type ButtonHTMLAttributes,
  type Dispatch,
  type HTMLAttributes,
  type InputHTMLAttributes,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type SetStateAction,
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
  const innerRef = { current: null as HTMLDivElement | null };
  const [listEl, setListEl] = useState<HTMLDivElement | null>(null);
  const assignRef = useCallback(
    (node: HTMLDivElement | null) => {
      innerRef.current = node;
      setListEl(node);
      if (typeof ref === 'function') {
        ref(node);
      } else if (ref) {
        ref.current = node;
      }
    },
    [ref],
  );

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
