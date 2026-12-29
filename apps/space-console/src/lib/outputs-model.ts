import type { LiveWorkspaceOutput } from '../types/activity';
import { getArtifactExportUrl } from '../artifacts/artifact-api';
import { appendViewerTokenToUrl } from './hub-auth';
import {
  classifyWorkspaceFile,
  extractFileExtension,
  isImageFile,
  type DeliverableKind,
} from './file-types';

export type OutputTimeRange = 'all' | 'today' | 'yesterday' | 'earlier';
export type OutputGallerySort = 'modified_desc' | 'modified_asc' | 'created_desc';
export type OutputCategoryFilter = 'all' | Exclude<DeliverableKind, 'code'>;

export const UNASSIGNED_AGENT_ID = '__unassigned__';

export interface OutputAgentOption {
  id: string;
  label: string;
  color: string;
  count: number;
}

export interface OutputsGalleryFilterState {
  category: OutputCategoryFilter;
  agentId: string | null;
  timeRange: OutputTimeRange;
  sort: OutputGallerySort;
  query: string;
}

export const DEFAULT_OUTPUTS_GALLERY_FILTERS: OutputsGalleryFilterState = {
  category: 'all',
  agentId: null,
  timeRange: 'all',
  sort: 'modified_desc',
  query: '',
};

export function normalizeWorkspaceRel(p: string): string {
  return p.replace(/^\/workspace\/?/, '').replace(/^\/+/, '');
}

export function toWorkspaceDisplayPath(rawPath: string): string {
  const clean = normalizeWorkspaceRel(rawPath);
  if (clean.startsWith('host/') || clean.startsWith('projects/')) {
    return `/${clean}`;
  }
  return `/workspace/${clean}`;
}

export function isImageOutputItem(item: Pick<LiveWorkspaceOutput, 'isDirectory' | 'name' | 'path' | 'previewPath'>): boolean {
  if (item.isDirectory) return false;
  return isImageFile(item.previewPath || item.name);
}

export function buildOutputThumbUrl(
  rawPath: string,
  mtimeMs?: number,
  width = 520,
): string {
  const rel = normalizeWorkspaceRel(rawPath);
  const ext = extractFileExtension(rel);
  const qs = mtimeMs ? `&t=${Math.round(mtimeMs)}` : '';
  if (ext === '.svg') {
    return appendViewerTokenToUrl(`/api/space/file?path=${encodeURIComponent(rel)}${qs}`);
  }
  return appendViewerTokenToUrl(
    `/api/space/thumb?path=${encodeURIComponent(rel)}&w=${width}${qs}`,
  );
}

export function buildOutputDownloadUrl(rawPath: string, mtimeMs?: number): string {
  const rel = normalizeWorkspaceRel(rawPath);
  if (rel.startsWith('artifact:')) {
    const artId = rel.slice('artifact:'.length).trim();
    if (artId) {
      return getArtifactExportUrl(artId, 'html');
    }
  }
  const qs = mtimeMs ? `&t=${Math.round(mtimeMs)}` : '';
  return appendViewerTokenToUrl(`/api/space/file?path=${encodeURIComponent(rel)}${qs}&download=1`);
}

function resolveOutputAgentKey(
  item: Pick<LiveWorkspaceOutput, 'ownerUserId' | 'ownerDisplayName'>,
): string {
  return item.ownerUserId?.trim() || item.ownerDisplayName?.trim() || UNASSIGNED_AGENT_ID;
}

export function extractOutputAgents(
  outputs: readonly LiveWorkspaceOutput[],
  fallbackLabel: string,
): OutputAgentOption[] {
  const byId = new Map<string, OutputAgentOption>();
  for (const item of outputs) {
    if (item.isDirectory) continue;
    const id = resolveOutputAgentKey(item);
    const existing = byId.get(id);
    if (existing) {
      existing.count += 1;
    } else {
      byId.set(id, {
        id,
        label: item.ownerDisplayName?.trim() || (id === UNASSIGNED_AGENT_ID ? fallbackLabel : id),
        color: item.ownerColor || '#1868c4',
        count: 1,
      });
    }
  }
  return Array.from(byId.values()).sort((a, b) => {
    if (a.id === UNASSIGNED_AGENT_ID) return 1;
    if (b.id === UNASSIGNED_AGENT_ID) return -1;
    return b.count - a.count || a.label.localeCompare(b.label);
  });
}

export function resolveOutputTimeBucket(
  item: Pick<LiveWorkspaceOutput, 'mtimeMs' | 'createdAtMs'>,
  nowMs = Date.now(),
): Exclude<OutputTimeRange, 'all'> {
  const now = new Date(nowMs);
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const yesterdayStart = todayStart - 86_400_000;
  const ts = item.mtimeMs || item.createdAtMs || 0;
  if (ts >= todayStart) return 'today';
  if (ts >= yesterdayStart) return 'yesterday';
  return 'earlier';
}

export function hasActiveGalleryFilters(filters: OutputsGalleryFilterState): boolean {
  return (
    filters.category !== 'all' ||
    filters.agentId !== null ||
    filters.timeRange !== 'all' ||
    filters.query.trim().length > 0
  );
}

export function filterAndSortGalleryOutputs(
  outputs: readonly LiveWorkspaceOutput[],
  filters: OutputsGalleryFilterState,
  nowMs = Date.now(),
): {
  items: LiveWorkspaceOutput[];
  categoryCounts: Record<OutputCategoryFilter, number>;
  totalNonDir: number;
} {
  const files = outputs.filter((o) => !o.isDirectory);
  const q = filters.query.trim().toLowerCase();

  const preCategory = files.filter((item) => {
    if (filters.agentId !== null && resolveOutputAgentKey(item) !== filters.agentId) {
      return false;
    }
    if (filters.timeRange !== 'all' && resolveOutputTimeBucket(item, nowMs) !== filters.timeRange) {
      return false;
    }
    if (q) {
      const hay = [
        item.title ?? '',
        item.name,
        item.path,
        item.subtitle ?? '',
        item.ownerDisplayName ?? '',
      ]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const categoryCounts: Record<OutputCategoryFilter, number> = {
    all: preCategory.length,
    web: 0,
    image: 0,
    doc: 0,
    data: 0,
    other: 0,
  };
  for (const item of preCategory) {
    const kind = deliverableBoardKind(item.name);
    categoryCounts[kind] += 1;
  }

  const matched =
    filters.category === 'all'
      ? preCategory
      : preCategory.filter((item) => deliverableBoardKind(item.name) === filters.category);

  const items = matched.slice().sort((a, b) => {
    if (filters.sort === 'modified_asc') {
      return (a.mtimeMs || a.createdAtMs || 0) - (b.mtimeMs || b.createdAtMs || 0);
    }
    if (filters.sort === 'created_desc') {
      return (b.createdAtMs || b.mtimeMs || 0) - (a.createdAtMs || a.mtimeMs || 0);
    }
    return (b.mtimeMs || b.createdAtMs || 0) - (a.mtimeMs || a.createdAtMs || 0);
  });

  return { items, categoryCounts, totalNonDir: files.length };
}

export function deliverableBoardKind(name: string): Exclude<DeliverableKind, 'code'> {
  const kind = classifyWorkspaceFile(name).deliverableKind;
  return kind === 'code' ? 'doc' : kind;
}
