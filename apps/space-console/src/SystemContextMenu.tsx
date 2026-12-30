import { useCallback, useEffect, useRef, type ReactNode } from 'react';
import { useI18n } from './i18n';
import { ESCAPE_LAYER_PRIORITY, useEscapeLayer } from './lib/escape-stack';
import { DropdownMenu } from './ui';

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
  triggerEl?: HTMLElement | null;
  portalContainer?: HTMLElement | null;
  ariaLabel?: string;
  side?: 'top' | 'bottom';
  align?: 'start' | 'end';
}

export interface SystemContextMenuProps {
  menu: ContextMenuState | null;
  onClose: () => void;
}

export function getNextEnabledMenuIndex(
  enabledFlags: readonly boolean[],
  currentIndex: number,
  key: 'ArrowDown' | 'ArrowUp' | 'Home' | 'End',
): number {
  const count = enabledFlags.length;
  if (count === 0) return -1;

  if (key === 'Home') {
    for (let i = 0; i < count; i++) {
      if (enabledFlags[i]) return i;
    }
    return -1;
  }

  if (key === 'End') {
    for (let i = count - 1; i >= 0; i--) {
      if (enabledFlags[i]) return i;
    }
    return -1;
  }

  const step = key === 'ArrowDown' ? 1 : -1;
  const start = currentIndex < 0 || currentIndex >= count ? (step === 1 ? -1 : count) : currentIndex;
  for (let offset = 1; offset <= count; offset++) {
    const idx = (start + step * offset + count * 2) % count;
    if (enabledFlags[idx]) return idx;
  }
  return -1;
}

export function SystemContextMenu({ menu, onClose }: SystemContextMenuProps) {
  const { t } = useI18n();
  const contentRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const selectedRef = useRef(false);

  const restoreTriggerFocus = useCallback(() => {
    const preferred =
      (menu?.triggerEl && menu.triggerEl.isConnected ? menu.triggerEl : null) ??
      (previousFocusRef.current && previousFocusRef.current.isConnected
        ? previousFocusRef.current
        : null);
    if (!preferred) return;
    const focusNow = () => {
      if (preferred.isConnected) {
        preferred.focus({ preventScroll: true });
      }
    };
    focusNow();
    if (typeof window !== 'undefined') {
      window.requestAnimationFrame(focusNow);
    }
  }, [menu]);

  const handleEscapeDismiss = useCallback(() => {
    onClose();
    restoreTriggerFocus();
  }, [onClose, restoreTriggerFocus]);

  useEscapeLayer(Boolean(menu), ESCAPE_LAYER_PRIORITY.SYSTEM_CONTEXT_MENU, handleEscapeDismiss);

  useEffect(() => {
    if (!menu) return;
    selectedRef.current = false;
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const raf = requestAnimationFrame(() => {
      const firstEnabled = contentRef.current?.querySelector<HTMLElement>(
        '[role="menuitem"]:not([data-disabled])',
      );
      (firstEnabled ?? contentRef.current)?.focus({ preventScroll: true });
    });

    const onScrollOrResize = () => onClose();
    window.addEventListener('resize', onScrollOrResize);
    window.addEventListener('blur', onScrollOrResize);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('resize', onScrollOrResize);
      window.removeEventListener('blur', onScrollOrResize);
    };
  }, [menu, onClose]);

  if (!menu) return null;

  const menuLabel = menu.ariaLabel ?? t('menu.context.aria');
  const portalContainer =
    (menu.portalContainer && menu.portalContainer.isConnected ? menu.portalContainer : null) ??
    (menu.triggerEl && menu.triggerEl.isConnected
      ? menu.triggerEl.closest<HTMLElement>('[role="dialog"][aria-modal="true"]')
      : null) ??
    undefined;

  const contentNode = (
    <DropdownMenu.Content
      ref={contentRef}
      forceMount
      className="hi0-ctx-menu arc-ui"
      aria-label={menuLabel}
      side={menu.side ?? 'bottom'}
      align={menu.align ?? 'start'}
      sideOffset={6}
      collisionPadding={16}
      onContextMenu={(ev) => ev.preventDefault()}
      onCloseAutoFocus={(ev) => {
        ev.preventDefault();
        const preferred =
          (menu.triggerEl && menu.triggerEl.isConnected ? menu.triggerEl : null) ??
          (previousFocusRef.current && previousFocusRef.current.isConnected
            ? previousFocusRef.current
            : null);
        if (!selectedRef.current && preferred) {
          preferred.focus({ preventScroll: true });
        }
      }}
    >
      {menu.items.map((entry) => {
        if (entry.type === 'separator') {
          return <DropdownMenu.Separator key={entry.id} className="hi0-ctx-menu__sep" />;
        }
        return (
          <DropdownMenu.Item
            key={entry.id}
            className="hi0-ctx-menu__item"
            data-tone={entry.tone ?? 'default'}
            disabled={entry.disabled}
            onSelect={() => {
              selectedRef.current = true;
              onClose();
              entry.onSelect();
            }}
          >
            {entry.icon ? <span className="hi0-ctx-menu__icon">{entry.icon}</span> : null}
            <span className="hi0-ctx-menu__label">{entry.label}</span>
          </DropdownMenu.Item>
        );
      })}
    </DropdownMenu.Content>
  );

  return (
    <DropdownMenu.Root
      open
      modal={false}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <DropdownMenu.Trigger asChild>
        <span
          aria-hidden="true"
          style={{
            position: 'fixed',
            left: `${menu.x}px`,
            top: `${menu.y}px`,
            width: 0,
            height: 0,
            pointerEvents: 'none',
          }}
        />
      </DropdownMenu.Trigger>
      {typeof document === 'undefined' ? (
        contentNode
      ) : (
        <DropdownMenu.Portal container={portalContainer}>{contentNode}</DropdownMenu.Portal>
      )}
    </DropdownMenu.Root>
  );
}
