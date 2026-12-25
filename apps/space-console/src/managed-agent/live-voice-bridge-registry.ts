import type { ComponentType } from 'react';
import type { LiveVoiceRuntimeBridgeProps } from './LiveVoiceRuntimeBridge';

let registeredBridge: ComponentType<LiveVoiceRuntimeBridgeProps> | null = null;

export function registerLiveVoiceRuntimeBridge(
  bridge: ComponentType<LiveVoiceRuntimeBridgeProps>,
): void {
  registeredBridge = bridge;
}

export function getRegisteredLiveVoiceRuntimeBridge(): ComponentType<LiveVoiceRuntimeBridgeProps> | null {
  return registeredBridge;
}
