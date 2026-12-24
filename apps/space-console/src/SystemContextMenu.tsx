import { useEffect, useRef, type ReactNode } from 'react';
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
  ariaLabel?: string;
}

export interface SystemContextMenuProps {
  menu: ContextMenuState | null;
  onClose: () => void;
}

export function SystemContextMenu({ menu, onClose }: SystemContextMenuProps) {
  const { t } = useI18n();
  const contentRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const selectedRef = useRef(false);

  useEscapeLayer(Boolean(menu), ESCAPE_LAYER_PRIORITY.SYSTEM_CONTEXT_MENU, onClose);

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
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          ref={contentRef}
          className="hi0-ctx-menu arc-ui"
          aria-label={menuLabel}
          side="bottom"
          align="start"
          collisionPadding={10}
          style={{ zIndex: 5400 }}
          onContextMenu={(ev) => ev.preventDefault()}
          onCloseAutoFocus={(ev) => {
            ev.preventDefault();
            if (!selectedRef.current && previousFocusRef.current?.isConnected) {
              previousFocusRef.current.focus({ preventScroll: true });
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
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
