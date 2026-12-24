import type { VmRuntimeKind } from './platform.js';
import {
  AppleContainerVmDriver,
  type BaseHttpGuestVmDriver,
  type VmDriverOptions,
} from './vm-driver.js';
import { DockerVmDriver } from './docker-vm-driver.js';
import { WslVmDriver } from './wsl-vm-driver.js';

export interface VmDriverFactoryOptions extends VmDriverOptions {
  /** Override runtime kind (or via HI0_VM_RUNTIME env: 'apple-container' | 'wsl2' | 'docker' | 'podman'). */
  runtime?: VmRuntimeKind;
  /** Override platform for testing. */
  platform?: NodeJS.Platform;
}

export function resolveVmRuntimeKind(options?: {
  runtime?: string;
  platform?: NodeJS.Platform;
}): VmRuntimeKind {
  const raw = (options?.runtime ?? process.env.HI0_VM_RUNTIME ?? '').trim().toLowerCase();
  if (raw === 'apple-container' || raw === 'apple') return 'apple-container';
  if (raw === 'wsl' || raw === 'wsl2') return 'wsl2';
  if (raw === 'docker') return 'docker';
  if (raw === 'podman') return 'podman';

  const platform = options?.platform ?? process.platform;
  if (platform === 'darwin') return 'apple-container';
  if (platform === 'win32') return 'wsl2';
  return 'docker';
}

export function createVmDriver(options: VmDriverFactoryOptions = {}): BaseHttpGuestVmDriver {
  const kind = resolveVmRuntimeKind({
    runtime: options.runtime,
    platform: options.platform,
  });
  switch (kind) {
    case 'apple-container':
      return new AppleContainerVmDriver(options);
    case 'wsl2':
      return new WslVmDriver(options);
    case 'docker':
      return new DockerVmDriver({ ...options, cliBin: 'docker' });
    case 'podman':
      return new DockerVmDriver({ ...options, cliBin: 'podman' });
  }
}
