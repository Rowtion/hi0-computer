import { hubFetch } from './hub-auth';

export interface WorkspaceFsEntry {
  name: string;
  relPath: string;
  path: string;
  isDirectory: boolean;
  size: number;
  mtimeMs: number;
}

export type WorkspaceFsSortKey = 'name' | 'size' | 'modified';
export type WorkspaceFsSortDir = 'asc' | 'desc';

export interface WorkspaceBreadcrumb {
  label: string;
  relPath: string;
}

interface WorkspaceFsApiError {
  ok: false;
  status: number;
  code?: string;
  error: string;
  itemCount?: number;
}

export type WorkspaceFsListResult =
  | {
      ok: true;
      path: string;
      displayPath: string;
      entries: WorkspaceFsEntry[];
    }
  | WorkspaceFsApiError;

export type WorkspaceFsMutationResult<T extends Record<string, unknown> = Record<string, unknown>> =
  | ({ ok: true } & T)
  | WorkspaceFsApiError;

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;

export function normalizeWorkspaceDirRel(raw: string): string {
  return raw
    .replace(/\\/g, '/')
    .replace(/^\/workspace\/?/, '')
    .replace(/^\/+/, '')
    .replace(/\/+/g, '/')
    .replace(/\/+$/, '')
    .trim();
}

export function buildWorkspaceBreadcrumbs(relPath: string): WorkspaceBreadcrumb[] {
  const clean = normalizeWorkspaceDirRel(relPath);
  const crumbs: WorkspaceBreadcrumb[] = [{ label: '/workspace', relPath: '' }];
  if (!clean) return crumbs;
  const parts = clean.split('/').filter(Boolean);
  let acc = '';
  for (const part of parts) {
    acc = acc ? `${acc}/${part}` : part;
    crumbs.push({ label: part, relPath: acc });
  }
  return crumbs;
}

export function validateWorkspaceEntryName(
  rawName: string,
  options?: { allowRelativePath?: boolean },
): 'empty' | 'reserved' | 'invalid_chars' | null {
  const trimmed = rawName.trim();
  if (!trimmed) return 'empty';
  if (CONTROL_CHARS_RE.test(trimmed)) return 'invalid_chars';

  if (options?.allowRelativePath) {
    const normalized = trimmed.replace(/\\/g, '/').replace(/^\/workspace\/?/, '').replace(/^\/+/, '').replace(/\/+$/, '');
    if (!normalized) return 'empty';
    const parts = normalized.split('/');
    for (const part of parts) {
      if (!part || part === '.' || part === '..') return 'invalid_chars';
      if (part === '.hi0') return 'reserved';
    }
    return null;
  }

  if (trimmed === '.' || trimmed === '..' || trimmed.includes('/') || trimmed.includes('\\')) {
    return 'invalid_chars';
  }
  if (trimmed === '.hi0') {
    return 'reserved';
  }
  return null;
}

export function sortAndFilterWorkspaceEntries(
  entries: readonly WorkspaceFsEntry[],
  query: string,
  sortKey: WorkspaceFsSortKey,
  sortDir: WorkspaceFsSortDir,
): WorkspaceFsEntry[] {
  const needle = query.trim().toLowerCase();
  const filtered = needle
    ? entries.filter((entry) => entry.name.toLowerCase().includes(needle))
    : [...entries];

  const dirMultiplier = sortDir === 'asc' ? 1 : -1;
  return filtered.sort((a, b) => {
    if (a.isDirectory !== b.isDirectory) {
      return a.isDirectory ? -1 : 1;
    }
    if (sortKey === 'size') {
      const diff = a.size - b.size;
      if (diff !== 0) return diff * dirMultiplier;
    } else if (sortKey === 'modified') {
      const diff = a.mtimeMs - b.mtimeMs;
      if (diff !== 0) return diff * dirMultiplier;
    } else {
      const cmp = a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
      if (cmp !== 0) return cmp * dirMultiplier;
    }
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });
}

async function parseApiError(res: Response, fallback: string): Promise<WorkspaceFsApiError> {
  const data = (await res.json().catch(() => null)) as {
    code?: string;
    error?: string;
    itemCount?: number;
  } | null;
  return {
    ok: false,
    status: res.status,
    code: typeof data?.code === 'string' ? data.code : undefined,
    error: typeof data?.error === 'string' && data.error.trim() ? data.error : fallback,
    itemCount: typeof data?.itemCount === 'number' ? data.itemCount : undefined,
  };
}

export async function listWorkspaceDir(
  relPath: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<WorkspaceFsListResult> {
  try {
    const qs = relPath ? `?path=${encodeURIComponent(relPath)}` : '';
    const res = await hubFetch(`/api/space/fs/list${qs}`, { method: 'GET' }, fetchImpl);
    if (!res.ok) {
      return parseApiError(res, `Failed to list folder (HTTP ${res.status})`);
    }
    const data = (await res.json()) as {
      ok?: boolean;
      path?: string;
      displayPath?: string;
      entries?: WorkspaceFsEntry[];
      error?: string;
    };
    if (!data?.ok || !Array.isArray(data.entries)) {
      return {
        ok: false,
        status: res.status,
        error: data?.error || 'Failed to list folder',
      };
    }
    return {
      ok: true,
      path: typeof data.path === 'string' ? data.path : '',
      displayPath: typeof data.displayPath === 'string' ? data.displayPath : '/workspace',
      entries: data.entries,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: err instanceof Error && err.message ? err.message : 'Network error while listing folder',
    };
  }
}

export async function createWorkspaceFolder(
  parentRel: string,
  name: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<WorkspaceFsMutationResult<{ entry: WorkspaceFsEntry }>> {
  try {
    const res = await hubFetch(
      '/api/space/fs/mkdir',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ parent: parentRel, name: name.trim() }),
      },
      fetchImpl,
    );
    if (!res.ok) {
      return parseApiError(res, `Failed to create folder (HTTP ${res.status})`);
    }
    const data = (await res.json()) as { ok?: boolean; entry?: WorkspaceFsEntry; error?: string };
    if (!data?.ok || !data.entry) {
      return { ok: false, status: res.status, error: data?.error || 'Failed to create folder' };
    }
    return { ok: true, entry: data.entry };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: err instanceof Error && err.message ? err.message : 'Network error while creating folder',
    };
  }
}

export async function moveWorkspaceEntry(
  fromRel: string,
  toRel: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<WorkspaceFsMutationResult<{ from: string; to: string; name: string; path: string; isDirectory: boolean }>> {
  try {
    const res = await hubFetch(
      '/api/space/fs/move',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: fromRel, to: toRel }),
      },
      fetchImpl,
    );
    if (!res.ok) {
      return parseApiError(res, `Failed to rename item (HTTP ${res.status})`);
    }
    const data = (await res.json()) as {
      ok?: boolean;
      from?: string;
      to?: string;
      name?: string;
      path?: string;
      isDirectory?: boolean;
      error?: string;
    };
    if (!data?.ok || typeof data.to !== 'string') {
      return { ok: false, status: res.status, error: data?.error || 'Failed to rename item' };
    }
    return {
      ok: true,
      from: data.from ?? fromRel,
      to: data.to,
      name: data.name ?? data.to.split('/').pop() ?? '',
      path: data.path ?? `/workspace/${data.to}`,
      isDirectory: Boolean(data.isDirectory),
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: err instanceof Error && err.message ? err.message : 'Network error while renaming item',
    };
  }
}

export async function deleteWorkspaceEntry(
  relPath: string,
  recursive = false,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<WorkspaceFsMutationResult<{ deleted: true; path: string; isDirectory: boolean }>> {
  try {
    const query = new URLSearchParams({ path: relPath });
    if (recursive) query.set('recursive', '1');
    const res = await hubFetch(
      `/api/space/fs?${query.toString()}`,
      { method: 'DELETE' },
      fetchImpl,
    );
    if (!res.ok) {
      return parseApiError(res, `Failed to delete item (HTTP ${res.status})`);
    }
    const data = (await res.json()) as {
      ok?: boolean;
      deleted?: boolean;
      path?: string;
      isDirectory?: boolean;
      error?: string;
    };
    if (!data?.ok) {
      return { ok: false, status: res.status, error: data?.error || 'Failed to delete item' };
    }
    return {
      ok: true,
      deleted: true,
      path: data.path ?? relPath,
      isDirectory: Boolean(data.isDirectory),
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: err instanceof Error && err.message ? err.message : 'Network error while deleting item',
    };
  }
}
