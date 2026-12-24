import type { CSSProperties, ReactNode, WheelEventHandler } from 'react';
import { OverlayScrollbarsComponent } from 'overlayscrollbars-react';
import 'overlayscrollbars/overlayscrollbars.css';

export interface MacScrollAreaProps {
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
  ariaLabel?: string;
  onWheel?: WheelEventHandler<HTMLDivElement>;
  onScrollNearBottom?: () => void;
  nearBottomThreshold?: number;
}

export function MacScrollArea({
  className,
  style,
  children,
  ariaLabel,
  onWheel,
  onScrollNearBottom,
  nearBottomThreshold = 120,
}: MacScrollAreaProps) {
  const applyViewportA11y = (viewport: HTMLElement | null | undefined) => {
    if (!viewport) return;
    if (viewport.tabIndex !== 0) {
      viewport.tabIndex = 0;
    }
    if (ariaLabel) {
      viewport.setAttribute('role', 'region');
      viewport.setAttribute('aria-label', ariaLabel);
    } else if (viewport.getAttribute('role') === 'region') {
      viewport.removeAttribute('role');
      viewport.removeAttribute('aria-label');
    }
  };

  return (
    <OverlayScrollbarsComponent
      defer
      className={className}
      style={style}
      onWheel={onWheel}
      options={{
        overflow: {
          x: 'hidden',
          y: 'scroll',
        },
        scrollbars: {
          theme: 'os-theme-hi0',
          visibility: 'auto',
          autoHide: 'scroll',
          autoHideDelay: 800,
          autoHideSuspend: false,
          dragScroll: true,
          clickScroll: true,
        },
      }}
      events={{
        initialized: (instance) => {
          applyViewportA11y(instance.elements().viewport);
        },
        updated: (instance) => {
          applyViewportA11y(instance.elements().viewport);
        },
        ...(onScrollNearBottom
          ? {
              scroll: (instance) => {
                const viewport = instance.elements().viewport;
                if (
                  viewport.scrollTop + viewport.clientHeight >=
                  viewport.scrollHeight - nearBottomThreshold
                ) {
                  onScrollNearBottom();
                }
              },
            }
          : {}),
      }}
    >
      {children}
    </OverlayScrollbarsComponent>
  );
}
