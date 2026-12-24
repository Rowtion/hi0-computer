import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ESCAPE_LAYER_PRIORITY, useEscapeLayer } from './lib/escape-stack';

export type ContextMenuEntry =
  | {
      type: 'item';
      id: string;
      label: string;
      icon?: ReactNode;
      tone?: 'default' | 'danger';
      disabled?: boolean;
      onSelect: () => void;
    }
  | {
      type: 'separator';
      id: string;
    };

export interface ContextMenuState {
  x: number;
  y: number;
  items: ContextMenuEntry[];
}

export interface SystemContextMenuProps {
  menu: ContextMenuState | null;
  onClose: () => void;
}

type MenuOrigin = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';

export function SystemContextMenu({ menu, onClose }: SystemContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number; origin: MenuOrigin } | null>(null);

  useLayoutEffect(() => {
    if (!menu) {
      setPos(null);
      return;
    }
    const el = menuRef.current;
    const width = el?.offsetWidth ?? 208;
    const height = el?.offsetHeight ?? 180;
    const pad = 10;
    const flippedX = menu.x + width + pad > window.innerWidth;
    const flippedY = menu.y + height + pad > window.innerHeight;
    const rawLeft = flippedX ? menu.x - width : menu.x;
    const rawTop = flippedY ? menu.y - height : menu.y;
    const left = Math.max(pad, Math.min(rawLeft, window.innerWidth - width - pad));
    const top = Math.max(pad, Math.min(rawTop, window.innerHeight - height - pad));
    const origin: MenuOrigin = `${flippedY ? 'bottom' : 'top'}-${flippedX ? 'right' : 'left'}`;
    setPos({ left, top, origin });
  }, [menu]);

  useEscapeLayer(Boolean(menu), ESCAPE_LAYER_PRIORITY.SYSTEM_CONTEXT_MENU, onClose);

  useEffect(() => {
    if (!menu) return;
    const getEnabledItems = (): HTMLButtonElement[] => {
      if (!menuRef.current) return [];
      return Array.from(
        menuRef.current.querySelectorAll<HTMLButtonElement>(
          'button[role="menuitem"]:not(:disabled)',
        ),
      );
    };

    const onPointerDown = (ev: PointerEvent) => {
      if (menuRef.current && ev.target instanceof Node && menuRef.current.contains(ev.target)) {
        return;
      }
      onClose();
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (
        ev.key === 'ArrowDown' ||
        ev.key === 'ArrowUp' ||
        ev.key === 'Home' ||
        ev.key === 'End'
      ) {
        const items = getEnabledItems();
        if (items.length === 0) return;
        ev.preventDefault();
        const activeIdx = items.indexOf(document.activeElement as HTMLButtonElement);
        let nextIdx = 0;
        if (ev.key === 'ArrowDown') {
          nextIdx = activeIdx < 0 ? 0 : (activeIdx + 1) % items.length;
        } else if (ev.key === 'ArrowUp') {
          nextIdx = activeIdx <= 0 ? items.length - 1 : activeIdx - 1;
        } else if (ev.key === 'End') {
          nextIdx = items.length - 1;
        }
        items[nextIdx]?.focus({ preventScroll: true });
      }
    };
    const onScrollOrResize = () => onClose();

    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', onScrollOrResize);
    window.addEventListener('blur', onScrollOrResize);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', onScrollOrResize);
      window.removeEventListener('blur', onScrollOrResize);
    };
  }, [menu, onClose]);

  if (!menu) return null;

  return (
    <div
      ref={menuRef}
      role="menu"
      className="hi0-ctx-menu arc-ui"
      data-origin={pos?.origin ?? 'top-left'}
      style={{
        left: `${pos?.left ?? menu.x}px`,
        top: `${pos?.top ?? menu.y}px`,
        visibility: pos ? 'visible' : 'hidden',
      }}
      onContextMenu={(ev) => ev.preventDefault()}
    >
      {menu.items.map((entry) => {
        if (entry.type === 'separator') {
          return <div key={entry.id} role="separator" className="hi0-ctx-menu__sep" />;
        }
        return (
          <button
            key={entry.id}
            type="button"
            role="menuitem"
            className="hi0-ctx-menu__item"
            data-tone={entry.tone ?? 'default'}
            disabled={entry.disabled}
            onClick={() => {
              onClose();
              entry.onSelect();
            }}
          >
            {entry.icon ? <span className="hi0-ctx-menu__icon">{entry.icon}</span> : null}
            <span className="hi0-ctx-menu__label">{entry.label}</span>
          </button>
        );
      })}
    </div>
  );
}
