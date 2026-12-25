import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { redactSecrets } from './untrusted.js';

export type ManagedScheduledCadence = 'hourly' | 'daily' | 'weekly' | 'custom';

export interface ManagedScheduledTask {
  id: string;
  title: string;
  prompt: string;
  cadence: ManagedScheduledCadence;
  scheduleText: string;
  enabled: boolean;
  lastRunAt?: number;
  lastSessionId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface ManagedScheduledTaskUpsertInput {
  id?: string;
  title: string;
  prompt: string;
  cadence?: ManagedScheduledCadence;
  scheduleText?: string;
  enabled?: boolean;
  lastRunAt?: number;
  lastSessionId?: string;
  createdAt?: number;
}

const MAX_SCHEDULED_TASKS = 32;
const MIN_CUSTOM_INTERVAL_MS = 5 * 60_000;

function normalizeScheduledCadence(raw: unknown): ManagedScheduledCadence {
  if (raw === 'hourly' || raw === 'daily' || raw === 'weekly' || raw === 'custom') {
    return raw;
  }
  return 'daily';
}

function sanitizeScheduleId(raw: unknown): string {
  const str = typeof raw === 'string' ? raw.trim() : '';
  const cleaned = str.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64);
  if (cleaned) return cleaned;
  return `sched_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

function parseScheduleClockTime(text: string): { hour: number; minute: number } | null {
  const clean = text.trim();
  if (!clean) return null;

  const colonMatch = clean.match(/(?:(上午|早上|凌晨|下午|晚上|傍晚)\s*)?(\d{1,2})\s*[:：]\s*(\d{2})(?:\s*(am|pm))?/i);
  if (colonMatch) {
    const cnPeriod = colonMatch[1] ?? '';
    let hour = Number(colonMatch[2]);
    const minute = Number(colonMatch[3]);
    const enPeriod = (colonMatch[4] ?? '').toLowerCase();
    if (!Number.isInteger(hour) || !Number.isInteger(minute) || minute < 0 || minute > 59) {
      return null;
    }
    if ((enPeriod === 'pm' || cnPeriod === '下午' || cnPeriod === '晚上' || cnPeriod === '傍晚') && hour < 12) {
      hour += 12;
    } else if ((enPeriod === 'am' || cnPeriod === '凌晨') && hour === 12) {
      hour = 0;
    }
    if (hour >= 0 && hour <= 23) {
      return { hour, minute };
    }
  }

  const cnMatch = clean.match(/(上午|早上|凌晨|下午|晚上|傍晚)?\s*(\d{1,2})\s*(?:点|时)(?:\s*(半|(\d{1,2})\s*分?))?/);
  if (cnMatch) {
    const cnPeriod = cnMatch[1] ?? '';
    let hour = Number(cnMatch[2]);
    const minute = cnMatch[3] === '半' ? 30 : cnMatch[4] ? Number(cnMatch[4]) : 0;
    if (!Number.isInteger(hour) || !Number.isInteger(minute) || minute < 0 || minute > 59) {
      return null;
    }
    if ((cnPeriod === '下午' || cnPeriod === '晚上' || cnPeriod === '傍晚') && hour < 12) {
      hour += 12;
    } else if (cnPeriod === '凌晨' && hour === 12) {
      hour = 0;
    }
    if (hour >= 0 && hour <= 23) {
      return { hour, minute };
    }
  }

  return null;
}

function parseScheduleIntervalMs(text: string): number | null {
  const clean = text.trim().toLowerCase();
  if (!clean) return null;
  if (/每半小时|every\s+half\s+hour/.test(clean)) {
    return 30 * 60_000;
  }
  if (/每小时|every\s+hour\b|hourly\b/.test(clean)) {
    return 60 * 60_000;
  }
  const enMatch = clean.match(/every\s+(\d+)\s*(minute|min|hour|hr)s?\b/);
  if (enMatch) {
    const count = Number(enMatch[1]);
    const unit = enMatch[2]!;
    if (Number.isFinite(count) && count > 0) {
      const ms = unit.startsWith('h') ? count * 3600_000 : count * 60_000;
      return Math.max(MIN_CUSTOM_INTERVAL_MS, ms);
    }
  }
  const cnMatch = clean.match(/每(?:隔)?\s*(\d+)\s*(?:个)?\s*(分钟|分|小时)/);
  if (cnMatch) {
    const count = Number(cnMatch[1]);
    const unit = cnMatch[2]!;
    if (Number.isFinite(count) && count > 0) {
      const ms = unit === '小时' ? count * 3600_000 : count * 60_000;
      return Math.max(MIN_CUSTOM_INTERVAL_MS, ms);
    }
  }
  return null;
}

function parseScheduleWeekday(text: string): number | null {
  const clean = text.trim().toLowerCase();
  if (!clean) return null;
  const cnMatch = clean.match(/(?:每周|周|星期)([一二三四五六日天])/);
  if (cnMatch) {
    const map: Record<string, number> = {
      日: 0,
      天: 0,
      一: 1,
      二: 2,
      三: 3,
      四: 4,
      五: 5,
      六: 6,
    };
    return map[cnMatch[1]!] ?? null;
  }
  const enDays: Array<[RegExp, number]> = [
    [/\bsun(?:day)?\b/, 0],
    [/\bmon(?:day)?\b/, 1],
    [/\btue(?:s(?:day)?)?\b/, 2],
    [/\bwed(?:nesday)?\b/, 3],
    [/\bthu(?:r(?:s(?:day)?)?)?\b/, 4],
    [/\bfri(?:day)?\b/, 5],
    [/\bsat(?:urday)?\b/, 6],
  ];
  for (const [re, dow] of enDays) {
    if (re.test(clean)) return dow;
  }
  return null;
}

export function isScheduledTaskDue(task: ManagedScheduledTask, nowMs = Date.now()): boolean {
  if (!task.enabled) return false;
  const lastRun = task.lastRunAt ?? 0;

  if (task.cadence === 'hourly') {
    const intervalMs = parseScheduleIntervalMs(task.scheduleText) ?? 60 * 60_000;
    const anchorMs = lastRun > 0 ? lastRun : task.createdAt;
    return nowMs - anchorMs >= intervalMs;
  }

  const nowDate = new Date(nowMs);
  const year = nowDate.getFullYear();
  const month = nowDate.getMonth();
  const day = nowDate.getDate();

  if (task.cadence === 'daily') {
    const clock = parseScheduleClockTime(task.scheduleText) ?? { hour: 8, minute: 30 };
    const todayTargetMs = new Date(year, month, day, clock.hour, clock.minute, 0, 0).getTime();
    return nowMs >= todayTargetMs && lastRun < todayTargetMs && task.createdAt <= todayTargetMs;
  }

  if (task.cadence === 'weekly') {
    const targetDow = parseScheduleWeekday(task.scheduleText) ?? 1;
    if (nowDate.getDay() !== targetDow) return false;
    const clock = parseScheduleClockTime(task.scheduleText) ?? { hour: 9, minute: 0 };
    const todayTargetMs = new Date(year, month, day, clock.hour, clock.minute, 0, 0).getTime();
    return nowMs >= todayTargetMs && lastRun < todayTargetMs && task.createdAt <= todayTargetMs;
  }

  // `custom` cadence: honor explicit interval, weekday+clock, or daily clock if present in scheduleText
  const customInterval = parseScheduleIntervalMs(task.scheduleText);
  if (customInterval !== null) {
    const anchorMs = lastRun > 0 ? lastRun : task.createdAt;
    return nowMs - anchorMs >= customInterval;
  }
  const customDow = parseScheduleWeekday(task.scheduleText);
  if (customDow !== null) {
    if (nowDate.getDay() !== customDow) return false;
    const clock = parseScheduleClockTime(task.scheduleText) ?? { hour: 9, minute: 0 };
    const todayTargetMs = new Date(year, month, day, clock.hour, clock.minute, 0, 0).getTime();
    return nowMs >= todayTargetMs && lastRun < todayTargetMs && task.createdAt <= todayTargetMs;
  }
  const customClock = parseScheduleClockTime(task.scheduleText);
  if (customClock !== null) {
    const todayTargetMs = new Date(
      year,
      month,
      day,
      customClock.hour,
      customClock.minute,
      0,
      0,
    ).getTime();
    return nowMs >= todayTargetMs && lastRun < todayTargetMs && task.createdAt <= todayTargetMs;
  }

  return false;
}

function normalizeTaskRecord(
  raw: Partial<ManagedScheduledTaskUpsertInput> & Record<string, unknown>,
  existing?: ManagedScheduledTask,
  nowMs = Date.now(),
): ManagedScheduledTask | null {
  const rawTitle = typeof raw.title === 'string' ? raw.title : existing?.title ?? '';
  const rawPrompt = typeof raw.prompt === 'string' ? raw.prompt : existing?.prompt ?? '';
  const cleanTitle = redactSecrets(rawTitle).replace(/[\r\n]+/g, ' ').trim().slice(0, 120);
  const cleanPrompt = redactSecrets(rawPrompt).trim().slice(0, 2000);
  if (!cleanTitle || !cleanPrompt) return null;

  const id = existing?.id ?? sanitizeScheduleId(raw.id);
  const cadence =
    raw.cadence !== undefined
      ? normalizeScheduledCadence(raw.cadence)
      : (existing?.cadence ?? 'daily');
  const scheduleText =
    typeof raw.scheduleText === 'string'
      ? redactSecrets(raw.scheduleText).trim().slice(0, 600)
      : (existing?.scheduleText ?? '');
  const enabled =
    typeof raw.enabled === 'boolean' ? raw.enabled : (existing?.enabled ?? true);
  const lastRunAt =
    typeof raw.lastRunAt === 'number' && Number.isFinite(raw.lastRunAt)
      ? raw.lastRunAt
      : existing?.lastRunAt;
  const lastSessionId =
    typeof raw.lastSessionId === 'string' && raw.lastSessionId.trim()
      ? raw.lastSessionId.trim()
      : existing?.lastSessionId;
  const createdAt =
    existing?.createdAt ??
    (typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : nowMs);

  return {
    id,
    title: cleanTitle,
    prompt: cleanPrompt,
    cadence,
    scheduleText,
    enabled,
    ...(lastRunAt !== undefined ? { lastRunAt } : {}),
    ...(lastSessionId ? { lastSessionId } : {}),
    createdAt,
    updatedAt: nowMs,
  };
}

export class ScheduledTaskStore {
  private tasks: ManagedScheduledTask[] = [];
  private readonly resolveStateFilePath: () => string | null;
  private readonly now: () => number;
  private lastLoadedPath: string | null = null;
  private readonly listeners = new Set<(tasks: ManagedScheduledTask[]) => void>();

  constructor(
    options: {
      resolveRootDir?: () => string | null | undefined;
      now?: () => number;
    } = {},
  ) {
    this.now = options.now ?? (() => Date.now());
    this.resolveStateFilePath = () => {
      const root = options.resolveRootDir?.();
      if (!root || !root.trim()) return null;
      return join(resolve(root), '.hi0', 'schedules', 'scheduled-tasks.json');
    };
    this.reloadIfPathChanged();
  }

  private reloadIfPathChanged(): void {
    const filePath = this.resolveStateFilePath();
    if (!filePath || filePath === this.lastLoadedPath) return;
    this.lastLoadedPath = filePath;
    if (!existsSync(filePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
      const rawList = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as { tasks?: unknown }).tasks)
          ? (parsed as { tasks: unknown[] }).tasks
          : [];
      const loaded: ManagedScheduledTask[] = [];
      const seen = new Set<string>();
      const nowMs = this.now();
      for (const entry of rawList.slice(0, MAX_SCHEDULED_TASKS)) {
        if (!entry || typeof entry !== 'object') continue;
        const norm = normalizeTaskRecord(entry as Record<string, unknown>, undefined, nowMs);
        if (!norm || seen.has(norm.id)) continue;
        seen.add(norm.id);
        loaded.push(norm);
      }
      this.tasks = loaded;
    } catch {
      // Preserve clean empty list on malformed disk file
    }
  }

  private persistAndNotify(): ManagedScheduledTask[] {
    const filePath = this.resolveStateFilePath();
    if (filePath) {
      this.lastLoadedPath = filePath;
      try {
        mkdirSync(dirname(filePath), { recursive: true });
        const tmpPath = `${filePath}.${process.pid}.${this.now()}.tmp`;
        writeFileSync(
          tmpPath,
          `${JSON.stringify({ version: 1, updatedAt: this.now(), tasks: this.tasks }, null, 2)}\n`,
          'utf8',
        );
        renameSync(tmpPath, filePath);
      } catch {
        // Non-fatal in ephemeral or read-only test directories
      }
    }
    const snap = this.list();
    for (const listener of this.listeners) {
      listener(snap);
    }
    return snap;
  }

  list(): ManagedScheduledTask[] {
    this.reloadIfPathChanged();
    return this.tasks.map((t) => ({ ...t }));
  }

  get(idOrQuery: string): ManagedScheduledTask | null {
    this.reloadIfPathChanged();
    const key = idOrQuery.trim();
    if (!key) return null;
    const exact = this.tasks.find((t) => t.id === key);
    if (exact) return { ...exact };
    const low = key.toLowerCase();
    const byTitle = this.tasks.find(
      (t) => t.title.toLowerCase() === low || t.title.toLowerCase().includes(low),
    );
    return byTitle ? { ...byTitle } : null;
  }

  subscribe(listener: (tasks: ManagedScheduledTask[]) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  upsert(input: Partial<ManagedScheduledTaskUpsertInput> & Record<string, unknown>): ManagedScheduledTask | null {
    this.reloadIfPathChanged();
    const nowMs = this.now();
    const lookupKey = typeof input.id === 'string' ? input.id.trim() : '';
    const existingIdx = lookupKey
      ? this.tasks.findIndex((t) => t.id === lookupKey)
      : -1;
    const existing = existingIdx >= 0 ? this.tasks[existingIdx] : undefined;
    const norm = normalizeTaskRecord(input, existing, nowMs);
    if (!norm) return null;

    const next = [...this.tasks];
    if (existingIdx >= 0) {
      next[existingIdx] = norm;
    } else {
      next.unshift(norm);
    }
    this.tasks = next.slice(0, MAX_SCHEDULED_TASKS);
    this.persistAndNotify();
    return { ...norm };
  }

  setEnabled(idOrQuery: string, enabled: boolean): ManagedScheduledTask | null {
    this.reloadIfPathChanged();
    const found = this.get(idOrQuery);
    if (!found) return null;
    const idx = this.tasks.findIndex((t) => t.id === found.id);
    if (idx < 0) return null;
    const updated: ManagedScheduledTask = {
      ...this.tasks[idx]!,
      enabled,
      updatedAt: this.now(),
    };
    this.tasks = this.tasks.map((t, i) => (i === idx ? updated : t));
    this.persistAndNotify();
    return { ...updated };
  }

  toggleEnabled(idOrQuery: string): ManagedScheduledTask | null {
    const found = this.get(idOrQuery);
    if (!found) return null;
    return this.setEnabled(found.id, !found.enabled);
  }

  remove(idOrQuery: string): ManagedScheduledTask | null {
    this.reloadIfPathChanged();
    const found = this.get(idOrQuery);
    if (!found) return null;
    this.tasks = this.tasks.filter((t) => t.id !== found.id);
    this.persistAndNotify();
    return found;
  }

  markRun(id: string, atMs = this.now(), sessionId?: string): ManagedScheduledTask | null {
    this.reloadIfPathChanged();
    const idx = this.tasks.findIndex((t) => t.id === id.trim());
    if (idx < 0) return null;
    const cur = this.tasks[idx]!;
    const updated: ManagedScheduledTask = {
      ...cur,
      lastRunAt: atMs,
      ...(sessionId ? { lastSessionId: sessionId } : {}),
      updatedAt: atMs,
    };
    this.tasks = this.tasks.map((t, i) => (i === idx ? updated : t));
    this.persistAndNotify();
    return { ...updated };
  }

  findDueTasks(nowMs = this.now()): ManagedScheduledTask[] {
    this.reloadIfPathChanged();
    return this.tasks.filter((t) => isScheduledTaskDue(t, nowMs)).map((t) => ({ ...t }));
  }
}
