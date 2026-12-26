import type { ComponentType } from 'react';
import type { DynamicIslandConnectViewProps } from './DynamicIslandConnectView';

let registeredConnectView: ComponentType<DynamicIslandConnectViewProps> | null = null;

export function registerDynamicIslandConnectView(
  view: ComponentType<DynamicIslandConnectViewProps>,
): void {
  registeredConnectView = view;
}

export function getRegisteredDynamicIslandConnectView(): ComponentType<DynamicIslandConnectViewProps> | null {
  return registeredConnectView;
}
