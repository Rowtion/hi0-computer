import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Maximize2,
  Minimize2,
  MoveHorizontal,
  MoveVertical,
  PanelLeft,
  PanelRight,
  Square,
  X,
} from 'lucide-react';
import type { ContextMenuEntry } from '../SystemContextMenu';
import type { SnapSide, ViewportSize, WindowRect } from '../window-layout';

export const WINDOW_NUDGE_STEP = 48;
export const WINDOW_RESIZE_STEP = 64;

export interface WindowBoundsConstraints {
  minTop: number;
  minWidth: number;
  minHeight: number;
  bottomInset?: number;
  sideInset?: number;
}

export function computeNudgedWindowRect(
  rect: WindowRect,
  dx: number,
  dy: number,
  viewport: ViewportSize,
  constraints: WindowBoundsConstraints,
): WindowRect {
  const minLeft = 16;
  const minTop = Math.max(48, constraints.minTop);
  const maxLeft = Math.max(minLeft, viewport.width - 80);
  const maxTop = Math.max(minTop, viewport.height - (constraints.bottomInset ?? 40));
  return {
    ...rect,
    x: Math.round(Math.min(Math.max(rect.x + dx, minLeft), maxLeft)),
    y: Math.round(Math.min(Math.max(rect.y + dy, minTop), maxTop)),
  };
}

export function computeResizedWindowRect(
  rect: WindowRect,
  dw: number,
  dh: number,
  viewport: ViewportSize,
  constraints: WindowBoundsConstraints,
): WindowRect {
  const sideInset = constraints.sideInset ?? 8;
  const bottomInset = constraints.bottomInset ?? 96;
  const maxWidth = Math.max(constraints.minWidth, viewport.width - Math.max(0, rect.x) - sideInset);
  const maxHeight = Math.max(constraints.minHeight, viewport.height - Math.max(0, rect.y) - bottomInset);
  return {
    ...rect,
    width: Math.round(Math.min(Math.max(rect.width + dw, constraints.minWidth), maxWidth)),
    height: Math.round(Math.min(Math.max(rect.height + dh, constraints.minHeight), maxHeight)),
  };
}

export interface WindowActionMenuCallbacks {
  maximized: boolean;
  fullscreen?: boolean;
  t: (key: string) => string;
  onSnap: (side: SnapSide) => void;
  onNudge: (dx: number, dy: number) => void;
  onResize: (dw: number, dh: number) => void;
  onToggleMaximize: () => void;
  onMinimize: () => void;
  onClose: () => void;
}

export function buildWindowActionMenuItems(callbacks: WindowActionMenuCallbacks): ContextMenuEntry[] {
  const { maximized, fullscreen = false, t } = callbacks;
  const geometryLocked = maximized || fullscreen;

  return [
    {
      type: 'item',
      id: 'snap-left',
      label: t('stage.window.snapLeft'),
      icon: <PanelLeft size={14} aria-hidden="true" />,
      onSelect: () => callbacks.onSnap('left'),
    },
    {
      type: 'item',
      id: 'snap-right',
      label: t('stage.window.snapRight'),
      icon: <PanelRight size={14} aria-hidden="true" />,
      onSelect: () => callbacks.onSnap('right'),
    },
    {
      type: 'item',
      id: 'snap-center',
      label: t('stage.window.center'),
      icon: <Square size={14} aria-hidden="true" />,
      onSelect: () => callbacks.onSnap('center'),
    },
    { type: 'separator', id: 'sep-move' },
    {
      type: 'item',
      id: 'move-left',
      label: t('stage.window.moveLeft'),
      icon: <ArrowLeft size={14} aria-hidden="true" />,
      disabled: geometryLocked,
      onSelect: () => callbacks.onNudge(-WINDOW_NUDGE_STEP, 0),
    },
    {
      type: 'item',
      id: 'move-right',
      label: t('stage.window.moveRight'),
      icon: <ArrowRight size={14} aria-hidden="true" />,
      disabled: geometryLocked,
      onSelect: () => callbacks.onNudge(WINDOW_NUDGE_STEP, 0),
    },
    {
      type: 'item',
      id: 'move-up',
      label: t('stage.window.moveUp'),
      icon: <ArrowUp size={14} aria-hidden="true" />,
      disabled: geometryLocked,
      onSelect: () => callbacks.onNudge(0, -WINDOW_NUDGE_STEP),
    },
    {
      type: 'item',
      id: 'move-down',
      label: t('stage.window.moveDown'),
      icon: <ArrowDown size={14} aria-hidden="true" />,
      disabled: geometryLocked,
      onSelect: () => callbacks.onNudge(0, WINDOW_NUDGE_STEP),
    },
    { type: 'separator', id: 'sep-resize' },
    {
      type: 'item',
      id: 'resize-wider',
      label: t('stage.window.wider'),
      icon: <MoveHorizontal size={14} aria-hidden="true" />,
      disabled: geometryLocked,
      onSelect: () => callbacks.onResize(WINDOW_RESIZE_STEP, 0),
    },
    {
      type: 'item',
      id: 'resize-narrower',
      label: t('stage.window.narrower'),
      icon: <MoveHorizontal size={14} aria-hidden="true" />,
      disabled: geometryLocked,
      onSelect: () => callbacks.onResize(-WINDOW_RESIZE_STEP, 0),
    },
    {
      type: 'item',
      id: 'resize-taller',
      label: t('stage.window.taller'),
      icon: <MoveVertical size={14} aria-hidden="true" />,
      disabled: geometryLocked,
      onSelect: () => callbacks.onResize(0, WINDOW_RESIZE_STEP),
    },
    {
      type: 'item',
      id: 'resize-shorter',
      label: t('stage.window.shorter'),
      icon: <MoveVertical size={14} aria-hidden="true" />,
      disabled: geometryLocked,
      onSelect: () => callbacks.onResize(0, -WINDOW_RESIZE_STEP),
    },
    { type: 'separator', id: 'sep-state' },
    {
      type: 'item',
      id: 'toggle-maximize',
      label: maximized ? t('stage.window.restore') : t('stage.window.maximize'),
      icon: <Maximize2 size={14} aria-hidden="true" />,
      onSelect: callbacks.onToggleMaximize,
    },
    {
      type: 'item',
      id: 'minimize',
      label: t('stage.window.minimize'),
      icon: <Minimize2 size={14} aria-hidden="true" />,
      onSelect: callbacks.onMinimize,
    },
    {
      type: 'item',
      id: 'close',
      label: t('common.close'),
      icon: <X size={14} aria-hidden="true" />,
      tone: 'danger',
      onSelect: callbacks.onClose,
    },
  ];
}
