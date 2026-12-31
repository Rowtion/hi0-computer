import type { FusionNativeBridge, PendingHostFolderLinkRequest } from '@hi0/protocol';
import { t } from '../i18n';
import { hubMutate } from '../lib/hub-mutation';

export type { PendingHostFolderLinkRequest };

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

interface LinkedHostFolder {
  id: string;
  name: string;
  hostPath: string;
  mountName: string;
  readOnly?: boolean;
  addedAt: string;
  addedBy?: string;
}

export interface SpaceStatusResponse {
  ok: boolean;
  initialized: boolean;
  spaceDir: string;
  defaultSpaceDir: string;
  voiceBootstrapCompletedAt?: string | null;
  linkedFolders?: LinkedHostFolder[];
  pendingFolderLinkRequests?: PendingHostFolderLinkRequest[];
}

export interface SpaceSelectResponse {
  ok: boolean;
  initialized?: boolean;
  spaceDir?: string;
  error?: string;
}

export async function selectSpaceDir(spaceDir: string): Promise<SpaceSelectResponse> {
  const result = await hubMutate<SpaceSelectResponse>('/api/space/select', {
    method: 'POST',
    json: { spaceDir },
    fallbackError: t('space.switchError'),
  });
  if (!result.ok) {
    return { ok: false, error: result.error };
  }
  return result.data;
}

export async function openInFinder(relPath?: string, mode: 'reveal' | 'open' = 'reveal'): Promise<boolean> {
  const result = await hubMutate<{ ok?: boolean }>('/api/space/open-finder', {
    method: 'POST',
    json: relPath ? { path: relPath, mode } : { mode },
    validate: (d) => Boolean(d && typeof d === 'object' && (d as { ok?: unknown }).ok),
  });
  return result.ok;
}

export async function resolveFolderLinkRequest(
  id: string,
  decision: 'allow' | 'deny',
): Promise<{
  ok: boolean;
  containerPath?: string;
  reloaded?: boolean;
  mode?: 'external_resumed' | 'external_ready';
  error?: string;
}> {
  const result = await hubMutate<{
    ok?: boolean;
    containerPath?: string;
    reloaded?: boolean;
    mode?: 'external_resumed' | 'external_ready';
    error?: string;
  }>(`/api/space/linked-folders/requests/${encodeURIComponent(id)}/resolve`, {
    method: 'POST',
    json: { decision },
    fallbackError: (status) =>
      status === 0 ? t('space.connectError') : t('space.resolveApprovalError'),
    validate: (d) => Boolean(d && typeof d === 'object' && (d as { ok?: unknown }).ok),
  });
  if (!result.ok) {
    return { ok: false, error: result.status === 0 ? t('space.connectError') : result.error };
  }
  return { ok: true, ...result.data };
}
