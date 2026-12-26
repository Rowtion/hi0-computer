import type {
  DesktopNotificationClickTarget,
  PendingHostFolderLinkRequest,
} from '@hi0/protocol';
import { t } from '../i18n';
import { hubFetch } from '../lib/hub-auth';

export type { PendingHostFolderLinkRequest };

declare global {
  interface Window {
    __hi0OpenNotificationTarget?: (target: DesktopNotificationClickTarget) => void;
    hi0Native?: {
      isDesktopShell?: boolean;
      platform?: 'macos' | 'windows' | 'linux';
      secretStorageBackend?: string;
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
      setActiveSession?: (sessionId: string | null) => void;
      notifyConsoleReady?: () => void;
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
  const res = await hubFetch('/api/space/select', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ spaceDir }),
  });
  const data = (await res.json().catch(() => ({ ok: false }))) as SpaceSelectResponse;
  if (!res.ok && !data.error) {
    return { ok: false, error: t('space.switchError') };
  }
  return data;
}

export async function openInFinder(relPath?: string, mode: 'reveal' | 'open' = 'reveal'): Promise<boolean> {
  try {
    const res = await hubFetch('/api/space/open-finder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(relPath ? { path: relPath, mode } : { mode }),
    });
    if (!res.ok) return false;
    const data = (await res.json().catch(() => ({ ok: false }))) as { ok?: boolean };
    return Boolean(data.ok);
  } catch {
    return false;
  }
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
  try {
    const res = await hubFetch(
      `/api/space/linked-folders/requests/${encodeURIComponent(id)}/resolve`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision }),
      },
    );
    const data = (await res.json().catch(() => ({ ok: false }))) as {
      ok?: boolean;
      containerPath?: string;
      reloaded?: boolean;
      mode?: 'external_resumed' | 'external_ready';
      error?: string;
    };
    if (!res.ok || !data.ok) {
      return { ok: false, error: data.error ?? t('space.resolveApprovalError') };
    }
    return { ok: true, ...data };
  } catch {
    return { ok: false, error: t('space.connectError') };
  }
}
