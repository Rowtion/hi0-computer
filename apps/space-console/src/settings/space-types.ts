import type { FusionNativeBridge } from '@hi0/protocol';
import { hubMutate } from '../lib/hub-mutation';

export interface RuntimeResourcesInfo {
  cpuCores: number;
  memoryTotalMb: number;
  memoryAvailableMb: number;
  diskTotalGb: number;
  diskFreeGb: number;
}

export interface RuntimeGpuInfo {
  mode: string;
  available: boolean;
  active: boolean;
  backend: string;
  cudaAvailable?: boolean;
  adapter?: string | null;
  chromiumGpu?: boolean;
  fallbackActive?: boolean;
  reason?: string;
}

declare global {
  interface Window {
    hi0Native?: {
      isDesktopShell?: boolean;
      platform?: 'macos' | 'windows' | 'linux';
      secretStorageBackend?: string;
      fusion?: FusionNativeBridge;
      startWindowDrag?: () => void;
      toggleWindowZoom?: () => void;
      minimizeWindow?: () => void;
      closeWindow?: () => void;
      pickFolder?: () => Promise<string | null>;
      setLocale?: (locale: string) => void;
      setTheme?: (theme: 'light' | 'dark' | 'system') => void;
      quitForUpdate?: () => void;
      requestAttention?: () => void;
      openLogsFolder?: () => void;
    };
  }
}

export async function openInFinder(relPath?: string, mode: 'reveal' | 'open' = 'reveal'): Promise<boolean> {
  const result = await hubMutate<{ ok?: boolean }>('/api/space/open-finder', {
    method: 'POST',
    json: relPath ? { path: relPath, mode } : { mode },
    validate: (d) => Boolean(d && typeof d === 'object' && (d as { ok?: unknown }).ok),
  });
  return result.ok;
}
