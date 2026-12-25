import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react';
import { ESCAPE_LAYER_PRIORITY, useEscapeLayer } from '../lib/escape-stack';
import { ChromeButton } from '../ui';

interface PlacementMenuItem {
  id: string;
  label: string;
  /** When defined, renders `role="menuitemradio"` with `aria-checked`; otherwise renders `role="menuitem"`. */
  checked?: boolean;
  /** Spans all grid columns (e.g. for a Reset action below corner presets). */
  fullWidth?: boolean;
  dataSlot?: string;
  dataAction?: string;
  onSelect: () => void;
}

interface PlacementMenuProps {
  id?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  triggerRef?: RefObject<HTMLButtonElement | null>;
  ariaLabel: string;
  items: readonly PlacementMenuItem[];
  columns?: number;
  className?: string;
  itemClassName?: string;
  /** Additional data attributes on the menu root (e.g. `data-placement`). */
  dataPlacement?: string;
  dataAlign?: string;
  /** Restore focus to `triggerRef` after selecting an item (default: true). */
  restoreFocusOnSelect?: boolean;
}

type PlacementMenuNavKey =
  | 'ArrowRight'
  | 'ArrowLeft'
  | 'ArrowDown'
  | 'ArrowUp'
  | 'Home'
  | 'End';

/**
 * Pure grid-aware roving-focus index resolver for `PlacementMenu`.
 * Supports 1D and multi-column 2D positioning menus with wrap-around navigation.
 */
export function getNextPlacementMenuIndex(
  count: number,
  currentIndex: number,
  key: PlacementMenuNavKey,
  columns = 2,
): number {
  if (count <= 0) return -1;
  const cols = Math.max(1, columns);
  const current = currentIndex >= 0 && currentIndex < count ? currentIndex : 0;

  switch (key) {
    case 'Home':
      return 0;
    case 'End':
      return count - 1;
    case 'ArrowRight':
      return (current + 1) % count;
    case 'ArrowLeft':
      return (current - 1 + count) % count;
    case 'ArrowDown': {
      const next = current + cols;
      if (next < count) return next;
      // If we're on a partial/full-width tail row or bottom row, wrap cleanly
      return current === count - 1 ? 0 : Math.min(count - 1, current % cols);
    }
    case 'ArrowUp': {
      const prev = current - cols;
      if (prev >= 0) return prev;
      if (current === 0) return count - 1;
      const col = current % cols;
      const lastRowStart = Math.floor((count - 1) / cols) * cols;
      return Math.min(count - 1, lastRowStart + col);
    }
  }
}

export function PlacementMenu({
  id,
  open,
  onOpenChange,
  triggerRef,
  ariaLabel,
  items,
  columns = 2,
  className,
  itemClassName,
  dataPlacement,
  dataAlign,
  restoreFocusOnSelect = true,
}: PlacementMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const wasOpenRef = useRef(false);
  const [activeIndex, setActiveIndex] = useState(0);

  const restoreTriggerFocus = useCallback(() => {
    const trigger = triggerRef?.current;
    if (!trigger) return;
    const focusNow = () => {
      if (trigger.isConnected) {
        trigger.focus({ preventScroll: true });
      }
    };
    focusNow();
    if (typeof window !== 'undefined') {
      window.requestAnimationFrame(focusNow);
    }
  }, [triggerRef]);

  const dismissWithFocusReturn = useCallback(() => {
    onOpenChange(false);
    restoreTriggerFocus();
  }, [onOpenChange, restoreTriggerFocus]);

  useEscapeLayer(open, ESCAPE_LAYER_PRIORITY.SYSTEM_CONTEXT_MENU - 10, dismissWithFocusReturn);

  // Move focus into the menu when opened (preferring the currently checked item).
  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    if (wasOpenRef.current || items.length === 0) return;
    wasOpenRef.current = true;
    const checkedIdx = items.findIndex((item) => item.checked === true);
    const initialIdx = checkedIdx >= 0 ? checkedIdx : 0;
    setActiveIndex(initialIdx);

    const raf =
      typeof window !== 'undefined'
        ? window.requestAnimationFrame(() => {
            itemRefs.current[initialIdx]?.focus({ preventScroll: true });
          })
        : null;
    return () => {
      if (raf !== null && typeof window !== 'undefined') {
        window.cancelAnimationFrame(raf);
      }
    };
  }, [open, items]);

  // Dismiss on outside pointerdown without stealing focus from the clicked target.
  useEffect(() => {
    if (!open || typeof document === 'undefined') return;
    const onPointerDown = (ev: PointerEvent) => {
      const target = ev.target as Node | null;
      if (!target) return;
      if (menuRef.current?.contains(target)) return;
      if (triggerRef?.current?.contains(target)) return;
      onOpenChange(false);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [open, onOpenChange, triggerRef]);

  if (!open) return null;

  const handleKeyDown = (ev: ReactKeyboardEvent<HTMLDivElement>) => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      dismissWithFocusReturn();
      return;
    }
    if (ev.key === 'Tab') {
      onOpenChange(false);
      return;
    }
    if (
      ev.key === 'ArrowRight' ||
      ev.key === 'ArrowLeft' ||
      ev.key === 'ArrowDown' ||
      ev.key === 'ArrowUp' ||
      ev.key === 'Home' ||
      ev.key === 'End'
    ) {
      ev.preventDefault();
      ev.stopPropagation();
      const nextIdx = getNextPlacementMenuIndex(items.length, activeIndex, ev.key, columns);
      if (nextIdx >= 0) {
        setActiveIndex(nextIdx);
        itemRefs.current[nextIdx]?.focus({ preventScroll: true });
      }
    }
  };

  return (
    <div
      ref={menuRef}
      id={id}
      className={className}
      role="menu"
      aria-label={ariaLabel}
      data-placement={dataPlacement}
      data-align={dataAlign}
      onKeyDown={handleKeyDown}
      onPointerDown={(ev) => ev.stopPropagation()}
    >
      {items.map((item, idx) => {
        const isRadio = typeof item.checked === 'boolean';
        return (
          <ChromeButton
            key={item.id}
            ref={(el) => {
              itemRefs.current[idx] = el;
            }}
            type="button"
            role={isRadio ? 'menuitemradio' : 'menuitem'}
            aria-checked={isRadio ? item.checked : undefined}
            tabIndex={idx === activeIndex ? 0 : -1}
            className={itemClassName}
            data-slot={item.dataSlot}
            data-action={item.dataAction}
            data-active={item.checked ? 'true' : undefined}
            data-full-width={item.fullWidth ? 'true' : undefined}
            onFocus={() => setActiveIndex(idx)}
            onClick={(ev) => {
              ev.stopPropagation();
              onOpenChange(false);
              item.onSelect();
              if (restoreFocusOnSelect) {
                restoreTriggerFocus();
              }
            }}
          >
            {item.label}
          </ChromeButton>
        );
      })}
    </div>
  );
}
