import type { LiveActivityEntry, LiveWorkspaceOutput } from '../types/activity';
import { formatDate, formatTime, t, type LocaleId } from '../i18n';
import {
  classifyWorkspaceFile,
  extractFileExtension,
  type GalleryCategory,
} from '../lib/file-types';
import { normalizeWorkspaceRel } from '../lib/outputs-model';

export { normalizeWorkspaceRel };

export interface ActivityOsUserSummary {
  id: string;
  displayName: string;
  role: 'admin' | 'agent';
  source?: 'builtin' | 'mcp-host' | 'manual';
  enabled: boolean;
  color: string;
  trustLevel: 'collaborator' | 'sandbox' | 'readonly';
  homeDir: string;
  lastSeenAt: number | null;
  actionCount: number;
}

export interface ActivityHostClientSummary {
  id: string;
  userId: string;
  connected: boolean;
}

export interface ActivityRailAgent {
  id: string;
  name: string;
  color: string;
  trustLevel?: ActivityOsUserSummary['trustLevel'];
  homeDir?: string;
  actionCount: number;
  working: boolean;
  lastSeenAt: number;
}

/**
 * Only show genuinely registered & currently connected external OS Users:
 * - Excludes `admin`
 * - Excludes unverified `mcp-host` ghost records with no `lastSeenAt`
 * - If a user corresponds to a built-in host MCP client and that client is NOT connected
 *   (and has no active entries in the current session), exclude it
 * - Excludes disabled users
 * - Never fabricates agents from leftover `/workspace/users/*` output folders
 */
export function selectRegisteredActivityAgents(
  osUsers: readonly ActivityOsUserSummary[],
  entries: readonly LiveActivityEntry[],
  hostClients: readonly ActivityHostClientSummary[] = [],
): ActivityRailAgent[] {
  const clientByUserId = new Map<string, ActivityHostClientSummary>();
  for (const c of hostClients) {
    clientByUserId.set(c.userId, c);
  }
  const activeEntryUserIds = new Set<string>();
  for (const e of entries) {
    if (e.userId) activeEntryUserIds.add(e.userId);
  }

  const map = new Map<string, ActivityRailAgent>();

  for (const u of osUsers) {
    if (u.role !== 'agent' || !u.enabled) continue;
    const hostClient = clientByUserId.get(u.id);
    if (hostClient) {
      if (!hostClient.connected && !activeEntryUserIds.has(u.id)) continue;
    } else {
      const isRegistered = u.source !== 'mcp-host' || Boolean(u.lastSeenAt);
      if (!isRegistered) continue;
    }
    map.set(u.id, {
      id: u.id,
      name: u.displayName || u.id,
      color: u.color || '#4c95f5',
      trustLevel: u.trustLevel,
      homeDir: u.homeDir,
      actionCount: u.actionCount ?? 0,
      working: false,
      lastSeenAt: u.lastSeenAt ?? 0,
    });
  }

  for (const e of entries) {
    const id = e.userId;
    if (!id || id === 'admin') continue;
    const existing = map.get(id);
    if (existing) {
      if (e.status === 'running') existing.working = true;
      existing.lastSeenAt = Math.max(existing.lastSeenAt, e.startedAt);
    }
  }

  return [...map.values()].sort((a, b) => {
    if (a.working !== b.working) return a.working ? -1 : 1;
    return b.lastSeenAt - a.lastSeenAt;
  });
}

export function extOfName(name: string): string {
  return extractFileExtension(name);
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes >= 10 * 1024 ? 0 : 1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatClockTime(
  ts?: number,
  withSeconds = false,
  nowMs = Date.now(),
  localeOverride?: LocaleId,
): string {
  if (!ts || !Number.isFinite(ts)) return '';
  const d = new Date(ts);
  const now = new Date(nowMs);
  const timeOpts: Intl.DateTimeFormatOptions = withSeconds
    ? { hour: '2-digit', minute: '2-digit', second: '2-digit' }
    : { hour: '2-digit', minute: '2-digit' };
  const hm = formatTime(d, timeOpts, localeOverride);

  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) return hm;

  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const isYesterday =
    d.getFullYear() === yesterday.getFullYear() &&
    d.getMonth() === yesterday.getMonth() &&
    d.getDate() === yesterday.getDate();
  if (isYesterday) return t('activity.time.yesterday', { time: hm }, localeOverride);

  if (d.getFullYear() === now.getFullYear()) {
    return formatDate(
      d,
      { month: 'short', day: 'numeric', ...timeOpts },
      localeOverride,
    );
  }
  return formatDate(
    d,
    { year: 'numeric', month: 'short', day: 'numeric', ...timeOpts },
    localeOverride,
  );
}

export function formatFullTimestamp(ts?: number, localeOverride?: LocaleId): string {
  if (!ts || !Number.isFinite(ts)) return '';
  return formatDate(
    ts,
    {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    },
    localeOverride,
  );
}

export function galleryCategoryOf(name: string): GalleryCategory {
  return classifyWorkspaceFile(name).galleryCategory;
}

export function resolveEntryOutputs(
  entry: LiveActivityEntry,
  outputByRel: ReadonlyMap<string, LiveWorkspaceOutput>,
  limit = 3,
): LiveWorkspaceOutput[] {
  const found: LiveWorkspaceOutput[] = [];
  const seen = new Set<string>();
  const rawPaths = [
    ...(entry.savedPath ? [entry.savedPath] : []),
    ...(entry.workspaceDiff ?? []),
  ];
  for (const raw of rawPaths) {
    const cleaned = raw.replace(/^[+-~?]\s+/, '').trim();
    if (!cleaned) continue;
    const rel = normalizeWorkspaceRel(cleaned);
    if (!rel || seen.has(rel)) continue;
    seen.add(rel);
    const hit = outputByRel.get(rel);
    if (hit) {
      found.push(hit);
    } else {
      const name = rel.split('/').pop() || rel;
      found.push({
        path: rel,
        name,
        area: 'out',
        size: 0,
        mtimeMs: entry.finishedAt ?? entry.startedAt,
        isDirectory: false,
        ownerUserId: entry.userId,
        ownerDisplayName: entry.userDisplayName,
        ownerColor: entry.userColor,
      });
    }
    if (found.length >= limit) break;
  }
  return found;
}

export function parseDelimitedRows(text: string, delimiter: ',' | '\t', maxRows = 100): string[][] {
  const rows: string[][] = [];
  const lines = text.split(/\r?\n/);
  for (const rawLine of lines) {
    if (!rawLine.trim()) continue;
    if (delimiter === '\t') {
      rows.push(rawLine.split('\t'));
    } else {
      const cells: string[] = [];
      let cur = '';
      let inQuotes = false;
      for (let i = 0; i < rawLine.length; i += 1) {
        const ch = rawLine[i];
        if (ch === '"') {
          if (inQuotes && rawLine[i + 1] === '"') {
            cur += '"';
            i += 1;
          } else {
            inQuotes = !inQuotes;
          }
        } else if (ch === ',' && !inQuotes) {
          cells.push(cur);
          cur = '';
        } else {
          cur += ch;
        }
      }
      cells.push(cur);
      rows.push(cells);
    }
    if (rows.length >= maxRows) break;
  }
  return rows;
}

export interface SnippetHighlightSegment {
  text: string;
  match: boolean;
}

export function splitSnippetHighlights(
  snippet: string,
  query: string,
): SnippetHighlightSegment[] {
  if (!snippet) return [];
  const cleanQuery = query.trim();
  if (!cleanQuery) return [{ text: snippet, match: false }];

  const rawTerms = [cleanQuery, ...cleanQuery.split(/\s+/).filter(Boolean)];
  const uniqueTerms: string[] = [];
  const seen = new Set<string>();
  for (const term of rawTerms) {
    const key = term.toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    uniqueTerms.push(term);
  }
  if (uniqueTerms.length === 0) return [{ text: snippet, match: false }];

  uniqueTerms.sort((a, b) => b.length - a.length);
  const pattern = uniqueTerms
    .map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');
  const re = new RegExp(`(${pattern})`, 'gi');
  const parts = snippet.split(re);
  const segments: SnippetHighlightSegment[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (!part) continue;
    segments.push({ text: part, match: i % 2 === 1 });
  }
  return segments.length > 0 ? segments : [{ text: snippet, match: false }];
}
