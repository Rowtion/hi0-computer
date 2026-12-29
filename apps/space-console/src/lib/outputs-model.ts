import type { LiveWorkspaceOutput } from '../types/activity';
import type { MessageKey } from '../i18n';
import { appendViewerTokenToUrl, hubFetch } from './hub-auth';
import {
  classifyWorkspaceFile,
  extractFileExtension,
  isImageFile,
  type DeliverableKind,
} from './file-types';

export type OutputSortMode = 'created' | 'modified' | 'user' | 'type';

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

export interface OutputGroup {
  id: string;
  label: string;
  color: string;
  items: LiveWorkspaceOutput[];
}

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
  return timeBucket(ts, todayStart, yesterdayStart, (k) => k).id as Exclude<OutputTimeRange, 'all'>;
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

function deliverableKindMeta(
  kind: Exclude<DeliverableKind, 'code'>,
  t: (key: MessageKey) => string,
): { label: string; color: string; order: number } {
  switch (kind) {
    case 'web':
      return { label: t('outputs.kind.web'), color: '#1868c4', order: 0 };
    case 'image':
      return { label: t('outputs.kind.image'), color: '#d97706', order: 1 };
    case 'doc':
      return { label: t('outputs.kind.doc'), color: '#6e56cf', order: 2 };
    case 'data':
      return { label: t('outputs.kind.data'), color: '#218358', order: 3 };
    default:
      return { label: t('outputs.kind.other'), color: '#6b7280', order: 4 };
  }
}

function timeBucket(
  ms: number,
  todayStart: number,
  yesterdayStart: number,
  t: (key: MessageKey) => string,
): { id: string; label: string; color: string; order: number } {
  if (ms >= todayStart) {
    return { id: 'today', label: t('outputs.time.today'), color: '#1868c4', order: 0 };
  }
  if (ms >= yesterdayStart) {
    return { id: 'yesterday', label: t('outputs.time.yesterday'), color: '#d97706', order: 1 };
  }
  return { id: 'earlier', label: t('outputs.time.earlier'), color: '#6b7280', order: 2 };
}

/**
 * Shared outputs grouping & ordering model used by Files / Outputs board and list surfaces.
 */
export function groupAndSortOutputs(
  outputs: readonly LiveWorkspaceOutput[],
  sortMode: OutputSortMode,
  t: (key: MessageKey) => string,
  nowMs = Date.now(),
): { groups: OutputGroup[]; orderedFlat: LiveWorkspaceOutput[] } {
  const list = outputs.filter((o) => !o.isDirectory);
  if (list.length === 0) return { groups: [], orderedFlat: [] };

  const now = new Date(nowMs);
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const yesterdayStart = todayStart - 86_400_000;

  if (sortMode === 'created' || sortMode === 'modified') {
    const getTs = (o: LiveWorkspaceOutput) =>
      sortMode === 'created' ? o.createdAtMs || o.mtimeMs || 0 : o.mtimeMs || o.createdAtMs || 0;
    const sorted = list.slice().sort((a, b) => getTs(b) - getTs(a));
    const map = new Map<string, { order: number; group: OutputGroup }>();
    for (const item of sorted) {
      const b = timeBucket(getTs(item), todayStart, yesterdayStart, t);
      let entry = map.get(b.id);
      if (!entry) {
        entry = { order: b.order, group: { id: b.id, label: b.label, color: b.color, items: [] } };
        map.set(b.id, entry);
      }
      entry.group.items.push(item);
    }
    const groups = Array.from(map.values())
      .sort((a, b) => a.order - b.order)
      .map((x) => x.group);
    return { groups, orderedFlat: groups.flatMap((g) => g.items) };
  }

  if (sortMode === 'user') {
    const sorted = list
      .slice()
      .sort((a, b) => (b.mtimeMs || b.createdAtMs || 0) - (a.mtimeMs || a.createdAtMs || 0));
    const map = new Map<string, OutputGroup>();
    for (const item of sorted) {
      const uid = item.ownerUserId || item.ownerDisplayName || '__unknown__';
      const label = item.ownerDisplayName || t('outputs.ownerFallback');
      const color = item.ownerColor || '#1868c4';
      let g = map.get(uid);
      if (!g) {
        g = { id: uid, label, color, items: [] };
        map.set(uid, g);
      }
      g.items.push(item);
    }
    const groups = Array.from(map.values());
    return { groups, orderedFlat: groups.flatMap((g) => g.items) };
  }

  const sorted = list
    .slice()
    .sort((a, b) => (b.createdAtMs || b.mtimeMs || 0) - (a.createdAtMs || a.mtimeMs || 0));
  const map = new Map<Exclude<DeliverableKind, 'code'>, { order: number; group: OutputGroup }>();
  for (const item of sorted) {
    const kind = deliverableBoardKind(item.name);
    const meta = deliverableKindMeta(kind, t);
    let entry = map.get(kind);
    if (!entry) {
      entry = {
        order: meta.order,
        group: { id: kind, label: meta.label, color: meta.color, items: [] },
      };
      map.set(kind, entry);
    }
    entry.group.items.push(item);
  }
  const groups = Array.from(map.values())
    .sort((a, b) => a.order - b.order)
    .map((x) => x.group);
  return { groups, orderedFlat: groups.flatMap((g) => g.items) };
}

/**
 * Bounded LRU cache for output text snippets, keyed by `${rel}:${mtimeMs}` so
 * agent edits invalidate stale previews automatically without unbounded memory growth.
 */
export const SNIPPET_CACHE_MAX_ENTRIES = 64;
const SNIPPET_CACHE = new Map<string, string>();

function buildSnippetCacheKey(rel: string, mtimeMs: number): string {
  return `${rel}:${Math.round(mtimeMs || 0)}`;
}

export function getCachedSnippet(rel: string, mtimeMs: number): string | undefined {
  const key = buildSnippetCacheKey(rel, mtimeMs);
  const hit = SNIPPET_CACHE.get(key);
  if (hit !== undefined) {
    SNIPPET_CACHE.delete(key);
    SNIPPET_CACHE.set(key, hit);
  }
  return hit;
}

export function setCachedSnippet(rel: string, mtimeMs: number, text: string): void {
  const key = buildSnippetCacheKey(rel, mtimeMs);
  if (SNIPPET_CACHE.has(key)) {
    SNIPPET_CACHE.delete(key);
  } else if (SNIPPET_CACHE.size >= SNIPPET_CACHE_MAX_ENTRIES) {
    const oldest = SNIPPET_CACHE.keys().next().value;
    if (oldest !== undefined) SNIPPET_CACHE.delete(oldest);
  }
  SNIPPET_CACHE.set(key, text);
}

export function clearSnippetCacheForTest(): void {
  SNIPPET_CACHE.clear();
}

export function getSnippetCacheSizeForTest(): number {
  return SNIPPET_CACHE.size;
}

const HI0_UI_SNIPPET_FENCE_RE = /```(?:hi0-ui|hi0_ui|hi0ui)[ \t]*\r?\n([\s\S]*?)(?:```|$)/i;

function collectHi0UiPreviewLines(rawNode: unknown, out: string[], maxLines = 8): void {
  if (!rawNode || typeof rawNode !== 'object' || out.length >= maxLines) return;
  const node = rawNode as Record<string, unknown>;
  const type = typeof node.type === 'string' ? node.type : '';

  if (type === 'tabs' && Array.isArray(node.tabs)) {
    const labels = node.tabs
      .map((t) =>
        t && typeof t === 'object' && typeof (t as Record<string, unknown>).label === 'string'
          ? ((t as Record<string, unknown>).label as string).trim()
          : '',
      )
      .filter(Boolean);
    if (labels.length > 0) out.push(labels.join(' · '));
    for (const tab of node.tabs) {
      if (out.length >= maxLines) break;
      if (tab && typeof tab === 'object' && Array.isArray((tab as Record<string, unknown>).children)) {
        for (const child of (tab as Record<string, unknown>).children as unknown[]) {
          collectHi0UiPreviewLines(child, out, maxLines);
        }
      }
    }
    return;
  }

  if (type === 'metric' && typeof node.label === 'string' && node.label.trim()) {
    const val =
      node.value !== undefined && node.value !== null ? String(node.value).trim() : '';
    const unit = typeof node.unit === 'string' ? node.unit.trim() : '';
    out.push(val ? `${node.label.trim()}: ${val}${unit ? ` ${unit}` : ''}` : node.label.trim());
  } else if (
    (type === 'slider' || type === 'toggle' || type === 'segmented' || type === 'select') &&
    typeof node.label === 'string' &&
    node.label.trim()
  ) {
    out.push(node.label.trim());
  } else if (type === 'card' && typeof node.title === 'string' && node.title.trim()) {
    out.push(node.title.trim());
  } else if (type === 'table' && Array.isArray(node.columns)) {
    const cols = node.columns
      .map((c) =>
        typeof c === 'string'
          ? c.trim()
          : c && typeof c === 'object' && typeof (c as Record<string, unknown>).label === 'string'
            ? ((c as Record<string, unknown>).label as string).trim()
            : '',
      )
      .filter(Boolean);
    if (cols.length > 0) out.push(cols.join(' · '));
  } else if (type === 'checklist' && Array.isArray(node.items)) {
    for (const item of node.items) {
      if (out.length >= maxLines) break;
      if (item && typeof item === 'object' && typeof (item as Record<string, unknown>).label === 'string') {
        const lbl = ((item as Record<string, unknown>).label as string).trim();
        if (lbl) out.push(`• ${lbl}`);
      }
    }
  } else if (type === 'text' && typeof node.content === 'string' && node.content.trim()) {
    out.push(node.content.trim());
  }

  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      if (out.length >= maxLines) break;
      collectHi0UiPreviewLines(child, out, maxLines);
    }
  }
}

/**
 * Extracts a clean, human-readable text preview from saved deliverable files,
 * converting ```hi0-ui declarative component JSON into readable summary lines
 * so Outputs moodboard cards and sidebar thumbnails never leak raw JSON code syntax.
 */
export function formatOutputPreviewSnippet(rawContent: string, maxChars = 360): string {
  if (!rawContent) return '';
  const match = HI0_UI_SNIPPET_FENCE_RE.exec(rawContent);
  if (!match) {
    return rawContent.slice(0, maxChars);
  }
  const beforeFence = rawContent
    .slice(0, match.index)
    .split(/\r?\n/)
    .map((l) => l.replace(/^#+\s*/, '').trim())
    .filter(Boolean);
  const lines: string[] = [];
  const jsonText = (match[1] ?? '').trim();
  try {
    const parsed = JSON.parse(jsonText) as Record<string, unknown>;
    if (typeof parsed.subtitle === 'string' && parsed.subtitle.trim()) {
      lines.push(parsed.subtitle.trim());
    }
    if (parsed.root) {
      collectHi0UiPreviewLines(parsed.root, lines, 8);
    } else {
      collectHi0UiPreviewLines(parsed, lines, 8);
    }
  } catch {
    for (const m of jsonText.matchAll(/"(?:title|label|subtitle|content)"\s*:\s*"([^"\r\n]{2,120})"/g)) {
      if (m[1]) lines.push(m[1].trim());
      if (lines.length >= 6) break;
    }
  }
  const merged = lines.length > 0 ? lines : beforeFence;
  return merged.join('\n').slice(0, maxChars);
}

/**
 * Fetches text snippets for candidate outputs with bounded concurrency (max 4 in-flight).
 */
export async function fetchOutputSnippetsConcurrently(
  items: readonly LiveWorkspaceOutput[],
  onSnippet: (cacheKey: string, rel: string, text: string) => void,
  signal?: { cancelled: boolean },
  concurrency = 4,
): Promise<void> {
  if (items.length === 0) return;
  let idx = 0;
  const worker = async () => {
    while (!signal?.cancelled && idx < items.length) {
      const cur = items[idx++];
      const rel = normalizeWorkspaceRel(cur.path);
      const key = buildSnippetCacheKey(rel, cur.mtimeMs);
      try {
        const res = await hubFetch(`/api/space/text?path=${encodeURIComponent(rel)}`);
        if (!res.ok || signal?.cancelled) continue;
        const body = (await res.json().catch(() => null)) as { ok?: boolean; content?: string } | null;
        const text =
          body?.ok && typeof body.content === 'string'
            ? formatOutputPreviewSnippet(body.content, 360)
            : '';
        setCachedSnippet(rel, cur.mtimeMs, text);
        if (!signal?.cancelled && text) {
          onSnippet(key, rel, text);
        }
      } catch {
        // Non-fatal
      }
    }
  };
  const limit = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(Array.from({ length: limit }, () => worker()));
}

interface BulkRemoveItemResult {
  rel: string;
  ok: boolean;
  artifactId?: string;
  error?: string;
}

/**
 * Executes bulk DELETE requests for selected outputs/artifacts with bounded
 * concurrency (max 4 in-flight by default) and aggregates results in input order.
 */
export async function removeOutputsConcurrently(
  rels: readonly string[],
  mode: 'gallery' | 'disk',
  fallbackError: string,
  options?: {
    concurrency?: number;
    fetchImpl?: typeof hubFetch;
  },
): Promise<{
  succeeded: Set<string>;
  removedArtifactIds: string[];
  firstError: string | null;
}> {
  const succeeded = new Set<string>();
  const removedArtifactIds: string[] = [];
  if (rels.length === 0) {
    return { succeeded, removedArtifactIds, firstError: null };
  }

  const endpoint = mode === 'disk' ? '/api/space/file' : '/api/outputs';
  const fetchImpl = options?.fetchImpl ?? hubFetch;
  const rawConcurrency = options?.concurrency ?? 4;
  const safeConcurrency =
    Number.isFinite(rawConcurrency) && rawConcurrency >= 1 ? Math.floor(rawConcurrency) : 1;

  const results = new Array<BulkRemoveItemResult>(rels.length);
  let nextIdx = 0;

  const worker = async () => {
    while (nextIdx < rels.length) {
      const i = nextIdx++;
      const rel = rels[i]!;
      try {
        if (rel.startsWith('artifact:')) {
          const artId = rel.slice('artifact:'.length).trim();
          const res = await fetchImpl(`/api/artifacts/${encodeURIComponent(artId)}`, {
            method: 'DELETE',
          });
          const body = (await res.json().catch(() => null)) as {
            ok?: boolean;
            error?: string;
          } | null;
          if (res.ok && body?.ok) {
            results[i] = { rel, ok: true, artifactId: artId };
          } else {
            results[i] = { rel, ok: false, error: body?.error || fallbackError };
          }
          continue;
        }
        const res = await fetchImpl(`${endpoint}?path=${encodeURIComponent(rel)}`, {
          method: 'DELETE',
        });
        const body = (await res.json().catch(() => null)) as {
          ok?: boolean;
          error?: string;
        } | null;
        if (res.ok && body?.ok) {
          results[i] = { rel, ok: true };
        } else {
          results[i] = { rel, ok: false, error: body?.error || fallbackError };
        }
      } catch {
        results[i] = { rel, ok: false, error: fallbackError };
      }
    }
  };

  const limit = Math.max(1, Math.min(safeConcurrency, rels.length));
  await Promise.all(Array.from({ length: limit }, () => worker()));

  let firstError: string | null = null;
  for (const entry of results) {
    if (!entry) continue;
    if (entry.ok) {
      succeeded.add(entry.rel);
      if (entry.artifactId !== undefined) {
        removedArtifactIds.push(entry.artifactId);
      }
    } else if (firstError === null) {
      firstError = entry.error || fallbackError;
    }
  }

  return { succeeded, removedArtifactIds, firstError };
}
