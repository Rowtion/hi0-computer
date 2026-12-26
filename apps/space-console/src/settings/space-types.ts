import type { PendingHostFolderLinkRequest } from '@hi0/protocol';
import { t } from '../i18n';
import { hubFetch } from '../lib/hub-auth';

export type { PendingHostFolderLinkRequest };

declare global {
  interface Window {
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

export type SpaceNetworkEgressMode = 'all' | 'allowlist' | 'none';

export interface SpaceProfileNetworkEgress {
  mode: SpaceNetworkEgressMode;
  allowedDomains: string[];
}

export interface SpaceProfile {
  id: string;
  name: string;
  spaceDir: string;
  linkedFolders: LinkedHostFolder[];
  networkEgress: SpaceProfileNetworkEgress;
  preferredModelProvider: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SpacesListResponse {
  ok: boolean;
  activeSpaceId?: string;
  activeSpace?: SpaceProfile;
  spaces?: SpaceProfile[];
  switching?: boolean;
  code?: string;
  busyReasons?: string[];
  error?: string;
}

export interface SpaceMutationResponse extends SpacesListResponse {
  space?: SpaceProfile;
  deletedId?: string;
}

export interface SpaceStatusResponse {
  ok: boolean;
  initialized: boolean;
  spaceDir: string;
  defaultSpaceDir: string;
  activeSpaceId?: string;
  activeSpace?: SpaceProfile;
  spaces?: SpaceProfile[];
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

export async function fetchSpaces(): Promise<SpacesListResponse> {
  try {
    const res = await hubFetch('/api/spaces');
    const data = (await res.json().catch(() => ({ ok: false }))) as SpacesListResponse;
    if (!res.ok && !data.error) {
      return { ok: false, error: t('space.connectError') };
    }
    return data;
  } catch {
    return { ok: false, error: t('space.connectError') };
  }
}

export async function createSpaceProfile(input: {
  name: string;
  spaceDir: string;
  networkEgress?: SpaceProfileNetworkEgress;
  preferredModelProvider?: string | null;
}): Promise<SpaceMutationResponse> {
  try {
    const res = await hubFetch('/api/spaces', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    const data = (await res.json().catch(() => ({ ok: false }))) as SpaceMutationResponse;
    if (!res.ok && !data.error) {
      return { ok: false, error: t('space.switchError') };
    }
    return data;
  } catch {
    return { ok: false, error: t('space.connectError') };
  }
}

export async function updateSpaceProfile(
  id: string,
  patch: {
    name?: string;
    spaceDir?: string;
    networkEgress?: SpaceProfileNetworkEgress;
    preferredModelProvider?: string | null;
  },
): Promise<SpaceMutationResponse> {
  try {
    const res = await hubFetch(`/api/spaces/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    const data = (await res.json().catch(() => ({ ok: false }))) as SpaceMutationResponse;
    if (!res.ok && !data.error) {
      return { ok: false, error: t('space.switchError') };
    }
    return data;
  } catch {
    return { ok: false, error: t('space.connectError') };
  }
}

export async function deleteSpaceProfile(id: string): Promise<SpaceMutationResponse> {
  try {
    const res = await hubFetch(`/api/spaces/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    const data = (await res.json().catch(() => ({ ok: false }))) as SpaceMutationResponse;
    if (!res.ok && !data.error) {
      return { ok: false, error: t('space.switchError') };
    }
    return data;
  } catch {
    return { ok: false, error: t('space.connectError') };
  }
}

export async function switchSpaceProfile(
  id: string,
  opts?: { force?: boolean },
): Promise<SpaceMutationResponse> {
  try {
    const res = await hubFetch(`/api/spaces/${encodeURIComponent(id)}/switch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ force: Boolean(opts?.force) }),
    });
    const data = (await res.json().catch(() => ({ ok: false }))) as SpaceMutationResponse;
    if (!res.ok && !data.error) {
      return { ok: false, error: t('space.switchError') };
    }
    return data;
  } catch {
    return { ok: false, error: t('space.connectError') };
  }
}

export async function stopActiveSpace(opts?: { force?: boolean }): Promise<SpaceMutationResponse> {
  try {
    const res = await hubFetch('/api/spaces/stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ force: Boolean(opts?.force) }),
    });
    const data = (await res.json().catch(() => ({ ok: false }))) as SpaceMutationResponse;
    if (!res.ok && !data.error) {
      return { ok: false, error: t('space.switchError') };
    }
    return data;
  } catch {
    return { ok: false, error: t('space.connectError') };
  }
}

export async function startActiveSpace(): Promise<SpaceMutationResponse> {
  try {
    const res = await hubFetch('/api/spaces/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const data = (await res.json().catch(() => ({ ok: false }))) as SpaceMutationResponse;
    if (!res.ok && !data.error) {
      return { ok: false, error: t('space.switchError') };
    }
    return data;
  } catch {
    return { ok: false, error: t('space.connectError') };
  }
}

export async function openInFinder(
  relPath?: string,
  mode: 'reveal' | 'open' = 'reveal',
  spaceId?: string,
): Promise<boolean> {
  try {
    const payload: Record<string, string> = { mode };
    if (relPath) payload.path = relPath;
    if (spaceId) payload.spaceId = spaceId;
    const res = await hubFetch('/api/space/open-finder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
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
