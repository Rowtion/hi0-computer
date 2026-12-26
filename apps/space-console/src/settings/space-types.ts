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

export interface LinkedHostFolder {
  id: string;
  name: string;
  hostPath: string;
  mountName: string;
  readOnly?: boolean;
  addedAt: string;
  addedBy?: string;
}

export interface LinkedFoldersListResponse {
  ok: boolean;
  spaceDir?: string;
  linkedFolders: LinkedHostFolder[];
  pendingRequests?: PendingHostFolderLinkRequest[];
  error?: string;
}

export interface AddLinkedFolderInput {
  hostPath: string;
  name?: string;
  readOnly?: boolean;
}

export interface AddLinkedFolderResponse {
  ok: boolean;
  folder?: LinkedHostFolder;
  alreadyInSpace?: boolean;
  alreadyLinked?: boolean;
  changed?: boolean;
  reloaded?: boolean;
  hostPath?: string;
  containerPath?: string;
  spaceRelPath?: string;
  linkedFolders?: LinkedHostFolder[];
  error?: string;
}

export interface UpdateLinkedFolderResponse {
  ok: boolean;
  folder?: LinkedHostFolder | null;
  changed?: boolean;
  reloaded?: boolean;
  linkedFolders?: LinkedHostFolder[];
  error?: string;
}

export interface RemoveLinkedFolderResponse {
  ok: boolean;
  removed?: LinkedHostFolder | null;
  changed?: boolean;
  reloaded?: boolean;
  linkedFolders?: LinkedHostFolder[];
  error?: string;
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

export async function listLinkedFolders(): Promise<LinkedFoldersListResponse> {
  try {
    const res = await hubFetch('/api/space/linked-folders');
    const data = (await res.json().catch(() => ({ ok: false }))) as Partial<LinkedFoldersListResponse>;
    if (!res.ok || !data.ok) {
      return {
        ok: false,
        linkedFolders: [],
        error: data.error ?? t('space.connectError'),
      };
    }
    return {
      ok: true,
      spaceDir: data.spaceDir,
      linkedFolders: Array.isArray(data.linkedFolders) ? data.linkedFolders : [],
      pendingRequests: Array.isArray(data.pendingRequests) ? data.pendingRequests : [],
    };
  } catch {
    return { ok: false, linkedFolders: [], error: t('space.connectError') };
  }
}

export async function addLinkedFolder(
  input: AddLinkedFolderInput,
): Promise<AddLinkedFolderResponse> {
  try {
    const res = await hubFetch('/api/space/linked-folders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        hostPath: input.hostPath,
        ...(input.name?.trim() ? { name: input.name.trim() } : {}),
        readOnly: Boolean(input.readOnly),
      }),
    });
    const data = (await res.json().catch(() => ({ ok: false }))) as Partial<AddLinkedFolderResponse>;
    if (!res.ok || !data.ok) {
      return { ok: false, error: data.error ?? t('space.connectError') };
    }
    return {
      ok: true,
      ...data,
      linkedFolders: Array.isArray(data.linkedFolders) ? data.linkedFolders : undefined,
    };
  } catch {
    return { ok: false, error: t('space.connectError') };
  }
}

export async function updateLinkedFolder(
  id: string,
  patch: { readOnly: boolean },
): Promise<UpdateLinkedFolderResponse> {
  try {
    const res = await hubFetch(`/api/space/linked-folders/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ readOnly: patch.readOnly }),
    });
    const data = (await res.json().catch(() => ({ ok: false }))) as Partial<UpdateLinkedFolderResponse>;
    if (!res.ok || !data.ok) {
      return { ok: false, error: data.error ?? t('space.connectError') };
    }
    return {
      ok: true,
      ...data,
      linkedFolders: Array.isArray(data.linkedFolders) ? data.linkedFolders : undefined,
    };
  } catch {
    return { ok: false, error: t('space.connectError') };
  }
}

export async function removeLinkedFolder(id: string): Promise<RemoveLinkedFolderResponse> {
  try {
    const res = await hubFetch(`/api/space/linked-folders/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    const data = (await res.json().catch(() => ({ ok: false }))) as Partial<RemoveLinkedFolderResponse>;
    if (!res.ok || !data.ok) {
      return { ok: false, error: data.error ?? t('space.connectError') };
    }
    return {
      ok: true,
      ...data,
      linkedFolders: Array.isArray(data.linkedFolders) ? data.linkedFolders : undefined,
    };
  } catch {
    return { ok: false, error: t('space.connectError') };
  }
}
