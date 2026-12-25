import type { ComponentType } from 'react';
import type { StageModelPopoverProps } from './StageModelPopover';

let registeredPopover: ComponentType<StageModelPopoverProps> | null = null;

export function registerStageModelPopover(
  component: ComponentType<StageModelPopoverProps>,
): void {
  registeredPopover = component;
}

export function getRegisteredStageModelPopover(): ComponentType<StageModelPopoverProps> | null {
  return registeredPopover;
}
