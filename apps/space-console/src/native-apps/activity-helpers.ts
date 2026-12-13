import type { LiveActivityEntry, LiveWorkspaceOutput } from '../types/activity';
import { t } from '../i18n';
import { classifyWorkspaceFile } from './file-types';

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

export type ActivityGalleryCategory = 'all' | 'image' | 'doc' | 'data' | 'code';

export const ACTIVITY_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.bmp']);
const DOC_EXTS = new Set(['.md', '.mdx', '.markdown', '.txt', '.pdf', '.html', '.htm']);
const DATA_EXTS = new Set(['.csv', '.tsv', '.json', '.jsonl', '.yaml', '.yml', '.parquet']);

export function normalizeWorkspaceRel(p: string): string {
  return p.replace(/^\/workspace\/?/, '').replace(/^\/+/, '');
}

export function extOfName(name: string): string {
  const idx = name.lastIndexOf('.');
  return idx >= 0 ? name.slice(idx).toLowerCase() : '';
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes >= 10 * 1024 ? 0 : 1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function formatClockTime(ts?: number, withSeconds = false, nowMs = Date.now()): string {
  if (!ts || !Number.isFinite(ts)) return '';
  const d = new Date(ts);
  const now = new Date(nowMs);
  const hm = withSeconds
    ? `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
    : `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;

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
  if (isYesterday) return t('activity.time.yesterday', { time: hm });

  if (d.getFullYear() === now.getFullYear()) {
    return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hm}`;
  }
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hm}`;
}

export function formatFullTimestamp(ts?: number): string {
  if (!ts || !Number.isFinite(ts)) return '';
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

export function galleryCategoryOf(name: string): Exclude<ActivityGalleryCategory, 'all'> | 'other' {
  const ext = extOfName(name);
  if (ACTIVITY_IMAGE_EXTS.has(ext)) return 'image';
  if (DOC_EXTS.has(ext)) return 'doc';
  if (DATA_EXTS.has(ext)) return 'data';
  const cls = classifyWorkspaceFile(name);
  if (cls.isCode) return 'code';
  return 'other';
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
