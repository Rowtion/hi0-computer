import { useSyncExternalStore } from 'react';
import { formatActivitySummary } from '../lib/activity-summary';
import { hubFetch } from '../lib/hub-auth';
import { normalizeWorkspaceRel } from '../lib/outputs-model';
import {
  indexOutputsBySession,
  isSubstantiveTask,
  isTrivialVoiceGreetingTitle,
  parseManagedToolTrace,
  resolveTaskDisplayTitle,
} from '../lib/task-history-model';
import type {
  LiveActivityEntry,
  LiveActivityHierarchy,
  LiveTracePhase,
  LiveWorkspaceOutput,
} from '../types/activity';
import type {
  ManagedQuestionRequest,
  ManagedSessionDetail,
  ManagedSessionSummary,
  ManagedStreamingTurnState,
  ManagedToolTrace,
  ManagedTurnHeartbeat,
} from './types';

const ACTIVITY_SIDEBAR_OPEN_KEY = 'hi0.activitySidebar.open.v1';
const ACTIVITY_SCHEDULED_TASKS_KEY = 'hi0.desktopTasks.scheduled.v1';

let sidebarOpenSnapshot = false;
let sidebarOpenHydrated = false;
const sidebarOpenListeners = new Set<() => void>();

function hydrateSidebarOpen(): void {
  if (sidebarOpenHydrated) return;
  sidebarOpenHydrated = true;
  if (typeof window === 'undefined') return;
  try {
    sidebarOpenSnapshot = window.localStorage.getItem(ACTIVITY_SIDEBAR_OPEN_KEY) === 'true';
  } catch {
    // Ignore storage read errors
  }
}

function emitSidebarOpenChange(): void {
  for (const listener of sidebarOpenListeners) {
    listener();
  }
}

export function getActivitySidebarOpenSnapshot(): boolean {
  hydrateSidebarOpen();
  return sidebarOpenSnapshot;
}

export function setActivitySidebarOpen(next: boolean): void {
  hydrateSidebarOpen();
  if (sidebarOpenSnapshot === next) return;
  sidebarOpenSnapshot = next;
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(ACTIVITY_SIDEBAR_OPEN_KEY, String(next));
    } catch {
      // Ignore quota errors
    }
  }
  emitSidebarOpenChange();
}

export function toggleActivitySidebarOpen(): boolean {
  const next = !getActivitySidebarOpenSnapshot();
  setActivitySidebarOpen(next);
  return next;
}

function subscribeSidebarOpen(listener: () => void): () => void {
  hydrateSidebarOpen();
  sidebarOpenListeners.add(listener);
  return () => {
    sidebarOpenListeners.delete(listener);
  };
}

export function useActivitySidebarOpen(): boolean {
  return useSyncExternalStore(
    subscribeSidebarOpen,
    getActivitySidebarOpenSnapshot,
    getActivitySidebarOpenSnapshot,
  );
}

export type ActivityScheduledCadence =
  | 'once'
  | 'hourly'
  | 'daily'
  | 'weekly'
  | 'monthly'
  | 'yearly'
  | 'custom';

export interface ActivityScheduledTaskItem {
  id: string;
  title: string;
  prompt: string;
  cadence: ActivityScheduledCadence;
  scheduleText: string;
  timeOfDay?: string;
  minuteOfHour?: number;
  daysOfWeek?: number[];
  dayOfMonth?: number;
  monthOfYear?: number;
  runDate?: string;
  endDate?: string;
  enabled: boolean;
  lastRunAt?: number;
  lastSessionId?: string;
  createdAt: number;
}

const EMPTY_SCHEDULED: readonly ActivityScheduledTaskItem[] = [];
let scheduledSnapshot: readonly ActivityScheduledTaskItem[] = EMPTY_SCHEDULED;
let scheduledHydrated = false;
let serverSchedulesConnected = false;
const scheduledListeners = new Set<() => void>();
const PLAIN_TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const PLAIN_DATE_RE = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;

function normalizeCadence(raw: unknown): ActivityScheduledCadence {
  if (
    raw === 'once' ||
    raw === 'hourly' ||
    raw === 'daily' ||
    raw === 'weekly' ||
    raw === 'monthly' ||
    raw === 'yearly' ||
    raw === 'custom'
  ) {
    return raw;
  }
  return 'daily';
}

function normalizeStoreTimeOfDay(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = raw.trim();
  return PLAIN_TIME_RE.test(clean) ? clean : undefined;
}

function normalizeStoreMinuteOfHour(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 && raw <= 59
    ? raw
    : undefined;
}

function normalizeStoreDaysOfWeek(raw: unknown): number[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const set = new Set<number>();
  for (const v of raw) {
    if (typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 7) {
      set.add(v);
    }
  }
  return set.size > 0 ? [...set].sort((a, b) => a - b) : undefined;
}

function normalizeStoreDayOfMonth(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 && raw <= 31
    ? raw
    : undefined;
}

function normalizeStoreMonthOfYear(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 && raw <= 12
    ? raw
    : undefined;
}

function normalizeStorePlainDate(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = raw.trim();
  if (!PLAIN_DATE_RE.test(clean)) return undefined;
  const [yStr, mStr, dStr] = clean.split('-');
  const maxDay = new Date(Number(yStr), Number(mStr), 0).getDate();
  return Number(dStr) <= maxDay ? clean : undefined;
}

function mapManagedTaskScheduleToActivityItem(
  rec: Record<string, unknown>,
): ActivityScheduledTaskItem | null {
  if (rec.status === 'cancelled') return null;
  const id = typeof rec.id === 'string' ? rec.id.trim() : '';
  const title = typeof rec.title === 'string' ? rec.title.trim() : '';
  const prompt = typeof rec.prompt === 'string' ? rec.prompt.trim() : '';
  if (!id || !prompt) return null;
  const resolvedTitle = (title || prompt.slice(0, 64)).slice(0, 120);
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const scheduleType = rec.scheduleType === 'cron' ? 'cron' : 'once';
  let cadence: ActivityScheduledCadence = 'daily';
  let scheduleText = '';
  let timeOfDay: string | undefined;
  let minuteOfHour: number | undefined;
  let daysOfWeek: number[] | undefined;
  let dayOfMonth: number | undefined;
  let monthOfYear: number | undefined;
  let runDate: string | undefined;

  if (scheduleType === 'once') {
    cadence = 'once';
    if (typeof rec.scheduledFor === 'number' && Number.isFinite(rec.scheduledFor)) {
      const dt = new Date(rec.scheduledFor);
      runDate = `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`;
      timeOfDay = `${pad2(dt.getHours())}:${pad2(dt.getMinutes())}`;
    }
  } else {
    const cron = typeof rec.cronExpression === 'string' ? rec.cronExpression.trim() : '';
    const fields = cron.split(/\s+/);
    if (fields.length === 5) {
      const [minF, hourF, domF, monF, dowF] = fields as [string, string, string, string, string];
      const minN = /^\d+$/.test(minF) ? Number(minF) : null;
      const hourN = /^\d+$/.test(hourF) ? Number(hourF) : null;
      if (minN !== null && hourF === '*' && domF === '*' && monF === '*' && dowF === '*') {
        cadence = 'hourly';
        minuteOfHour = minN;
      } else if (minN !== null && hourN !== null) {
        timeOfDay = `${pad2(hourN)}:${pad2(minN)}`;
        if (domF === '*' && monF === '*' && dowF === '*') {
          cadence = 'daily';
        } else if (domF === '*' && monF === '*' && /^[\d,]+$/.test(dowF)) {
          cadence = 'weekly';
          daysOfWeek = [
            ...new Set(
              dowF
                .split(',')
                .map((d) => Number(d))
                .filter((d) => Number.isInteger(d) && d >= 0 && d <= 7)
                .map((d) => (d === 0 ? 7 : d)),
            ),
          ].sort((a, b) => a - b);
        } else if (/^\d+$/.test(domF) && monF === '*' && dowF === '*') {
          cadence = 'monthly';
          dayOfMonth = Number(domF);
        } else if (/^\d+$/.test(domF) && /^\d+$/.test(monF) && dowF === '*') {
          cadence = 'yearly';
          dayOfMonth = Number(domF);
          monthOfYear = Number(monF);
        } else {
          cadence = 'custom';
          scheduleText = cron;
        }
      } else {
        cadence = 'custom';
        scheduleText = cron;
      }
    } else {
      cadence = 'custom';
      scheduleText = cron;
    }
  }

  const enabled = rec.status ? rec.status === 'active' : rec.enabled !== false;
  return {
    id,
    title: resolvedTitle,
    prompt: prompt.slice(0, 2000),
    cadence,
    scheduleText,
    ...(timeOfDay !== undefined ? { timeOfDay } : {}),
    ...(minuteOfHour !== undefined ? { minuteOfHour } : {}),
    ...(daysOfWeek !== undefined ? { daysOfWeek } : {}),
    ...(dayOfMonth !== undefined ? { dayOfMonth } : {}),
    ...(monthOfYear !== undefined ? { monthOfYear } : {}),
    ...(runDate !== undefined ? { runDate } : {}),
    enabled,
    ...(typeof rec.lastRunAt === 'number' && Number.isFinite(rec.lastRunAt)
      ? { lastRunAt: rec.lastRunAt }
      : {}),
    ...(typeof rec.lastSessionId === 'string' && rec.lastSessionId.trim()
      ? { lastSessionId: rec.lastSessionId.trim() }
      : {}),
    createdAt:
      typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt)
        ? rec.createdAt
        : Date.now(),
  };
}

function buildSqlSchedulePayload(item: ActivityScheduledTaskItem): {
  title: string;
  prompt: string;
  scheduleType: 'once' | 'cron';
  scheduledFor?: number;
  cronExpression?: string;
  status: 'active' | 'paused';
} {
  const status = item.enabled ? 'active' : 'paused';
  const [hhStr, mmStr] = (item.timeOfDay ?? '09:00').split(':');
  const hh = Number.isFinite(Number(hhStr)) ? Number(hhStr) : 9;
  const mm = Number.isFinite(Number(mmStr)) ? Number(mmStr) : 0;
  if (item.cadence === 'once') {
    let scheduledFor: number;
    if (item.runDate && PLAIN_DATE_RE.test(item.runDate)) {
      const [y, mo, d] = item.runDate.split('-').map(Number);
      scheduledFor = new Date(y!, (mo ?? 1) - 1, d ?? 1, hh, mm, 0, 0).getTime();
    } else {
      const now = new Date();
      const cand = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hh, mm, 0, 0).getTime();
      scheduledFor = cand > now.getTime() ? cand : cand + 86_400_000;
    }
    return { title: item.title, prompt: item.prompt, scheduleType: 'once', scheduledFor, status };
  }
  let cronExpression = `${mm} ${hh} * * *`;
  if (item.cadence === 'hourly') {
    cronExpression = `${item.minuteOfHour ?? 0} * * * *`;
  } else if (item.cadence === 'weekly') {
    const dow =
      item.daysOfWeek && item.daysOfWeek.length > 0
        ? item.daysOfWeek.map((d) => (d === 7 ? 0 : d)).join(',')
        : '1';
    cronExpression = `${mm} ${hh} * * ${dow}`;
  } else if (item.cadence === 'monthly') {
    cronExpression = `${mm} ${hh} ${item.dayOfMonth ?? 1} * *`;
  } else if (item.cadence === 'yearly') {
    cronExpression = `${mm} ${hh} ${item.dayOfMonth ?? 1} ${item.monthOfYear ?? 1} *`;
  } else if (item.cadence === 'custom' && item.scheduleText.trim()) {
    const raw = item.scheduleText.trim();
    if (raw.startsWith('@') || raw.split(/\s+/).length === 5) {
      cronExpression = raw;
    }
  }
  return { title: item.title, prompt: item.prompt, scheduleType: 'cron', cronExpression, status };
}

function parseScheduledTaskList(parsed: unknown): ActivityScheduledTaskItem[] | null {
  if (!Array.isArray(parsed)) return null;
  const clean: ActivityScheduledTaskItem[] = [];
  const seen = new Set<string>();
  for (const entry of parsed.slice(0, 32)) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    if (rec.scheduleType === 'once' || rec.scheduleType === 'cron') {
      const mapped = mapManagedTaskScheduleToActivityItem(rec);
      if (mapped && !seen.has(mapped.id)) {
        seen.add(mapped.id);
        clean.push(mapped);
      }
      continue;
    }
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    const title = typeof rec.title === 'string' ? rec.title.trim() : '';
    const prompt = typeof rec.prompt === 'string' ? rec.prompt.trim() : '';
    if (!id || !title || !prompt || seen.has(id)) continue;
    seen.add(id);
    const cadence = normalizeCadence(rec.cadence);
    const scheduleText =
      typeof rec.scheduleText === 'string' ? rec.scheduleText.trim().slice(0, 600) : '';
    const timeOfDay = normalizeStoreTimeOfDay(rec.timeOfDay);
    const minuteOfHour = normalizeStoreMinuteOfHour(rec.minuteOfHour);
    const daysOfWeek = normalizeStoreDaysOfWeek(rec.daysOfWeek);
    const dayOfMonth = normalizeStoreDayOfMonth(rec.dayOfMonth);
    const monthOfYear = normalizeStoreMonthOfYear(rec.monthOfYear);
    const runDate = normalizeStorePlainDate(rec.runDate);
    const endDate = normalizeStorePlainDate(rec.endDate);
    clean.push({
      id,
      title: title.slice(0, 120),
      prompt: prompt.slice(0, 2000),
      cadence,
      scheduleText,
      ...(timeOfDay !== undefined ? { timeOfDay } : {}),
      ...(minuteOfHour !== undefined ? { minuteOfHour } : {}),
      ...(daysOfWeek !== undefined ? { daysOfWeek } : {}),
      ...(dayOfMonth !== undefined ? { dayOfMonth } : {}),
      ...(monthOfYear !== undefined ? { monthOfYear } : {}),
      ...(runDate !== undefined ? { runDate } : {}),
      ...(endDate !== undefined ? { endDate } : {}),
      enabled: rec.enabled !== false,
      ...(typeof rec.lastRunAt === 'number' && Number.isFinite(rec.lastRunAt)
        ? { lastRunAt: rec.lastRunAt }
        : {}),
      ...(typeof rec.lastSessionId === 'string' && rec.lastSessionId.trim()
        ? { lastSessionId: rec.lastSessionId.trim() }
        : {}),
      createdAt:
        typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt)
          ? rec.createdAt
          : Date.now(),
    });
  }
  return clean;
}

function hydrateScheduledTasks(): void {
  if (scheduledHydrated) return;
  scheduledHydrated = true;
  if (typeof window === 'undefined') return;
  try {
    const raw = window.localStorage.getItem(ACTIVITY_SCHEDULED_TASKS_KEY);
    if (!raw) return;
    const clean = parseScheduledTaskList(JSON.parse(raw));
    if (clean) {
      scheduledSnapshot = clean;
    }
  } catch {
    // Ignore malformed storage
  }
}

function persistScheduledTasks(next: readonly ActivityScheduledTaskItem[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(ACTIVITY_SCHEDULED_TASKS_KEY, JSON.stringify(next));
  } catch {
    // Ignore quota errors
  }
}

function emitScheduledChange(): void {
  for (const listener of scheduledListeners) {
    listener();
  }
}

function shallowEqualDays(a?: readonly number[], b?: readonly number[]): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function shallowEqualScheduledLists(
  a: readonly ActivityScheduledTaskItem[],
  b: readonly ActivityScheduledTaskItem[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.id !== y.id ||
      x.title !== y.title ||
      x.prompt !== y.prompt ||
      x.cadence !== y.cadence ||
      x.scheduleText !== y.scheduleText ||
      x.timeOfDay !== y.timeOfDay ||
      x.minuteOfHour !== y.minuteOfHour ||
      !shallowEqualDays(x.daysOfWeek, y.daysOfWeek) ||
      x.dayOfMonth !== y.dayOfMonth ||
      x.monthOfYear !== y.monthOfYear ||
      x.runDate !== y.runDate ||
      x.endDate !== y.endDate ||
      x.enabled !== y.enabled ||
      x.lastRunAt !== y.lastRunAt ||
      x.lastSessionId !== y.lastSessionId
    ) {
      return false;
    }
  }
  return true;
}

export function applyServerScheduledTasksSnapshot(rawTasks: unknown): void {
  hydrateScheduledTasks();
  const clean = parseScheduledTaskList(rawTasks);
  if (!clean) return;
  serverSchedulesConnected = true;
  if (shallowEqualScheduledLists(scheduledSnapshot, clean)) return;
  scheduledSnapshot = clean;
  persistScheduledTasks(scheduledSnapshot);
  emitScheduledChange();
}

export async function refreshActivityScheduledTasks(): Promise<void> {
  if (typeof window === 'undefined') return;
  hydrateScheduledTasks();
  try {
    const res = await hubFetch('/api/managed/schedules', { cache: 'no-store' });
    if (!res.ok) return;
    const data = (await res.json()) as {
      ok?: boolean;
      schedules?: unknown;
      tasks?: unknown;
    };
    const rawList = Array.isArray(data?.schedules)
      ? data.schedules
      : Array.isArray(data?.tasks)
        ? data.tasks
        : null;
    if (!data?.ok || !rawList) return;
    serverSchedulesConnected = true;
    const serverTasks = parseScheduledTaskList(rawList) ?? [];
    applyServerScheduledTasksSnapshot(serverTasks);
  } catch {
    // Hub offline or running in isolated unit test harness
  }
}

function syncScheduleUpsertToHub(item: ActivityScheduledTaskItem, isExisting: boolean): void {
  if (!serverSchedulesConnected || typeof window === 'undefined') return;
  const sqlPayload = buildSqlSchedulePayload(item);
  if (isExisting) {
    void hubFetch(`/api/managed/schedules/${encodeURIComponent(item.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(sqlPayload),
    })
      .then((res) => {
        if (res.status === 404) {
          return hubFetch('/api/managed/schedules', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(sqlPayload),
          });
        }
        return res;
      })
      .then(() => refreshActivityScheduledTasks())
      .catch(() => null);
    return;
  }
  void hubFetch('/api/managed/schedules', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(sqlPayload),
  })
    .then(() => refreshActivityScheduledTasks())
    .catch(() => null);
}

export function getActivityScheduledTasksSnapshot(): readonly ActivityScheduledTaskItem[] {
  hydrateScheduledTasks();
  return scheduledSnapshot;
}

function subscribeScheduledTasks(listener: () => void): () => void {
  hydrateScheduledTasks();
  scheduledListeners.add(listener);
  return () => {
    scheduledListeners.delete(listener);
  };
}

export function useActivityScheduledTasks(): readonly ActivityScheduledTaskItem[] {
  return useSyncExternalStore(
    subscribeScheduledTasks,
    getActivityScheduledTasksSnapshot,
    getActivityScheduledTasksSnapshot,
  );
}

export function upsertActivityScheduledTask(input: {
  id?: string;
  title: string;
  prompt: string;
  cadence?: ActivityScheduledCadence;
  scheduleText?: string;
  timeOfDay?: string;
  minuteOfHour?: number;
  daysOfWeek?: number[];
  dayOfMonth?: number;
  monthOfYear?: number;
  runDate?: string;
  endDate?: string | null;
  enabled?: boolean;
  lastRunAt?: number;
}): ActivityScheduledTaskItem | null {
  hydrateScheduledTasks();
  const cleanTitle = input.title.trim().slice(0, 120);
  const cleanPrompt = input.prompt.trim().slice(0, 2000);
  if (!cleanTitle || !cleanPrompt) return null;
  const id =
    input.id?.trim() ||
    `sched_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const existingIdx = scheduledSnapshot.findIndex((item) => item.id === id);
  const prev = existingIdx >= 0 ? scheduledSnapshot[existingIdx] : undefined;
  const timeOfDay =
    input.timeOfDay !== undefined
      ? normalizeStoreTimeOfDay(input.timeOfDay)
      : prev?.timeOfDay;
  const minuteOfHour =
    input.minuteOfHour !== undefined
      ? normalizeStoreMinuteOfHour(input.minuteOfHour)
      : prev?.minuteOfHour;
  const daysOfWeek =
    input.daysOfWeek !== undefined
      ? normalizeStoreDaysOfWeek(input.daysOfWeek)
      : prev?.daysOfWeek;
  const dayOfMonth =
    input.dayOfMonth !== undefined
      ? normalizeStoreDayOfMonth(input.dayOfMonth)
      : prev?.dayOfMonth;
  const monthOfYear =
    input.monthOfYear !== undefined
      ? normalizeStoreMonthOfYear(input.monthOfYear)
      : prev?.monthOfYear;
  const runDate =
    input.runDate !== undefined ? normalizeStorePlainDate(input.runDate) : prev?.runDate;
  const endDate =
    input.endDate === null || input.endDate === ''
      ? undefined
      : input.endDate !== undefined
        ? normalizeStorePlainDate(input.endDate)
        : prev?.endDate;
  const item: ActivityScheduledTaskItem = {
    id,
    title: cleanTitle,
    prompt: cleanPrompt,
    cadence: input.cadence ?? prev?.cadence ?? 'daily',
    scheduleText:
      input.scheduleText !== undefined
        ? input.scheduleText.trim().slice(0, 600)
        : (prev?.scheduleText ?? ''),
    ...(timeOfDay !== undefined ? { timeOfDay } : {}),
    ...(minuteOfHour !== undefined ? { minuteOfHour } : {}),
    ...(daysOfWeek !== undefined ? { daysOfWeek } : {}),
    ...(dayOfMonth !== undefined ? { dayOfMonth } : {}),
    ...(monthOfYear !== undefined ? { monthOfYear } : {}),
    ...(runDate !== undefined ? { runDate } : {}),
    ...(endDate !== undefined ? { endDate } : {}),
    enabled: input.enabled ?? prev?.enabled ?? true,
    ...(input.lastRunAt !== undefined
      ? { lastRunAt: input.lastRunAt }
      : prev?.lastRunAt
        ? { lastRunAt: prev.lastRunAt }
        : {}),
    ...(prev?.lastSessionId ? { lastSessionId: prev.lastSessionId } : {}),
    createdAt: prev?.createdAt ?? Date.now(),
  };

  const next = scheduledSnapshot.slice();
  if (existingIdx >= 0) {
    next[existingIdx] = item;
  } else {
    next.unshift(item);
  }
  scheduledSnapshot = next.slice(0, 32);
  persistScheduledTasks(scheduledSnapshot);
  emitScheduledChange();
  syncScheduleUpsertToHub(item, existingIdx >= 0);
  return item;
}

export function toggleActivityScheduledTask(id: string): void {
  hydrateScheduledTasks();
  const cleanId = id.trim();
  const idx = scheduledSnapshot.findIndex((item) => item.id === cleanId);
  if (idx < 0) return;
  const next = scheduledSnapshot.slice();
  const cur = next[idx]!;
  const nextEnabled = !cur.enabled;
  next[idx] = { ...cur, enabled: nextEnabled };
  scheduledSnapshot = next;
  persistScheduledTasks(scheduledSnapshot);
  emitScheduledChange();
  if (serverSchedulesConnected && typeof window !== 'undefined') {
    const action = nextEnabled ? 'resume' : 'pause';
    void hubFetch(`/api/managed/schedules/${encodeURIComponent(cleanId)}/${action}`, {
      method: 'POST',
    })
      .then(() => refreshActivityScheduledTasks())
      .catch(() => null);
  }
}

export function removeActivityScheduledTask(id: string): void {
  hydrateScheduledTasks();
  const cleanId = id.trim();
  if (!scheduledSnapshot.some((item) => item.id === cleanId)) return;
  scheduledSnapshot = scheduledSnapshot.filter((item) => item.id !== cleanId);
  persistScheduledTasks(scheduledSnapshot);
  emitScheduledChange();
  if (serverSchedulesConnected && typeof window !== 'undefined') {
    void hubFetch(`/api/managed/schedules/${encodeURIComponent(cleanId)}`, {
      method: 'DELETE',
    })
      .then(() => refreshActivityScheduledTasks())
      .catch(() => null);
  }
}

export function markActivityScheduledTaskRun(id: string, atMs = Date.now()): void {
  hydrateScheduledTasks();
  const cleanId = id.trim();
  const idx = scheduledSnapshot.findIndex((item) => item.id === cleanId);
  if (idx < 0) return;
  const next = scheduledSnapshot.slice();
  const cur = next[idx]!;
  next[idx] = { ...cur, lastRunAt: atMs };
  scheduledSnapshot = next;
  persistScheduledTasks(scheduledSnapshot);
  emitScheduledChange();
}

export function resetActivitySidebarStoreForTest(): void {
  sidebarOpenHydrated = true;
  sidebarOpenSnapshot = false;
  scheduledHydrated = true;
  serverSchedulesConnected = false;
  scheduledSnapshot = EMPTY_SCHEDULED;
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.removeItem(ACTIVITY_SIDEBAR_OPEN_KEY);
      window.localStorage.removeItem(ACTIVITY_SCHEDULED_TASKS_KEY);
    } catch {
      // Ignore storage errors
    }
  }
  emitSidebarOpenChange();
  emitScheduledChange();
}

export type ActivityCardIconKind = 'running' | 'check' | 'document' | 'search' | 'error';

export interface ActivityTaskCardItem {
  key: string;
  sessionId: string | null;
  traceId: string;
  title: string;
  status: 'running' | 'ok' | 'error' | 'blocked';
  iconKind: ActivityCardIconKind;
  isScheduledRun: boolean;
  startedAt: number;
  latestActivityAt: number;
  hierarchy: LiveActivityHierarchy;
  entries: LiveActivityEntry[];
  outputs: LiveWorkspaceOutput[];
  pendingQuestion: ManagedQuestionRequest | null;
}

export interface SelectActivityTaskCardsInput {
  sessions: readonly ManagedSessionSummary[];
  sessionDetails?: Readonly<Record<string, ManagedSessionDetail>>;
  streamingBySession?: Readonly<Record<string, ManagedStreamingTurnState>>;
  heartbeatsBySession?: Readonly<Record<string, ManagedTurnHeartbeat>>;
  liveHierarchies: readonly LiveActivityHierarchy[];
  activityEntries: readonly LiveActivityEntry[];
  outputs: readonly LiveWorkspaceOutput[];
  scheduledTasks?: readonly ActivityScheduledTaskItem[];
  locale: 'zh-Hans' | 'en';
  fallbackUntitled: string;
  defaultAgentLabel?: string;
  thinkingLabel: string;
  completedStepLabel: string;
  nowMs?: number;
}

function cleanOutputTitle(item: LiveWorkspaceOutput): string {
  const explicit = item.title?.trim();
  if (explicit) return explicit;
  return item.name.replace(/^\d{4}-\d{2}-\d{2}-/, '').replace(/\.[^.]+$/, '') || item.name;
}

const SCRATCH_OUTPUT_BASENAME_RE = /^(?:test(?:_bridge)?\.txt|_probe_api\.txt|tmp[_-].*)$/i;

function isNonScratchOutput(item: LiveWorkspaceOutput): boolean {
  const base = (item.name || item.path.split('/').pop() || '').trim();
  return Boolean(base) && !SCRATCH_OUTPUT_BASENAME_RE.test(base);
}

interface ExtractedTraceDeliverable {
  path: string;
  title?: string;
}

function extractPresentedDeliverablesFromTrace(
  trace: ManagedToolTrace,
): ExtractedTraceDeliverable[] {
  const low = trace.toolName.trim().toLowerCase();
  if (
    low !== 'hi0_present' &&
    low !== 'hi0_artifact_publish' &&
    low !== 'declare_output' &&
    low !== 'present_output'
  ) {
    return [];
  }
  const results: ExtractedTraceDeliverable[] = [];
  const seen = new Set<string>();
  const pushItem = (rawPath?: string, rawTitle?: string) => {
    const cleanPath = rawPath?.trim() ? normalizeWorkspaceRel(rawPath.trim()) : '';
    const cleanTitle = rawTitle?.trim() || undefined;
    if (!cleanPath && !cleanTitle) return;
    const key = cleanPath || `title:${cleanTitle}`;
    if (seen.has(key)) return;
    seen.add(key);
    results.push({ path: cleanPath, ...(cleanTitle ? { title: cleanTitle } : {}) });
  };

  for (const rawJson of [trace.inputPreview, trace.outputPreview]) {
    const trimmed = rawJson?.trim() ?? '';
    if (!trimmed.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const list = Array.isArray(parsed.outputs)
        ? parsed.outputs
        : Array.isArray(parsed.presented)
          ? parsed.presented
          : [];
      for (const entry of list) {
        if (!entry || typeof entry !== 'object') continue;
        const rec = entry as Record<string, unknown>;
        pushItem(
          typeof rec.path === 'string' ? rec.path : undefined,
          typeof rec.title === 'string' ? rec.title : undefined,
        );
      }
      const dataObj =
        parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data)
          ? (parsed.data as Record<string, unknown>)
          : null;
      const artId =
        low === 'hi0_artifact_publish'
          ? (typeof dataObj?.id === 'string' && dataObj.id.trim()) ||
            (typeof parsed.id === 'string' && parsed.id.trim()) ||
            ''
          : '';
      const artTitle =
        (typeof dataObj?.title === 'string' && dataObj.title.trim()) ||
        (typeof parsed.title === 'string' && parsed.title.trim()) ||
        undefined;
      if (artId) {
        pushItem(`artifact:${artId}`, artTitle);
      } else if (low === 'hi0_artifact_publish') {
        if (artTitle) pushItem(undefined, artTitle);
      } else if (typeof parsed.path === 'string' || typeof parsed.title === 'string') {
        pushItem(
          typeof parsed.path === 'string' ? parsed.path : undefined,
          typeof parsed.title === 'string' ? parsed.title : undefined,
        );
      }
    } catch {
      // Handle truncated JSON previews by extracting ordered path/title pairs or artifact id
      if (low !== 'hi0_artifact_publish') {
        const pairRe =
          /"path"\s*:\s*"((?:[^"\\]|\\.)*)"\s*,\s*"title"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
        let m: RegExpExecArray | null;
        while ((m = pairRe.exec(trimmed)) !== null) {
          pushItem(
            m[1]?.replace(/\\"/g, '"').replace(/\\\\/g, '\\'),
            m[2]?.replace(/\\"/g, '"').replace(/\\\\/g, '\\'),
          );
        }
      }
      if (results.length === 0) {
        const titleM = /"title"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(trimmed);
        const pathM =
          low === 'hi0_artifact_publish'
            ? null
            : /"path"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(trimmed);
        const idM =
          low === 'hi0_artifact_publish'
            ? /"id"\s*:\s*"([a-zA-Z0-9_-]{4,64})"/.exec(trimmed)
            : null;
        if (idM?.[1]) {
          pushItem(
            `artifact:${idM[1]}`,
            titleM?.[1]?.replace(/\\"/g, '"').replace(/\\\\/g, '\\'),
          );
        } else if (titleM?.[1] || pathM?.[1]) {
          pushItem(
            pathM?.[1]?.replace(/\\"/g, '"').replace(/\\\\/g, '\\'),
            titleM?.[1]?.replace(/\\"/g, '"').replace(/\\\\/g, '\\'),
          );
        }
      }
    }
  }
  // If hi0_artifact_publish had title in inputPreview and artifact id in outputPreview, merge them
  if (low === 'hi0_artifact_publish' && results.length > 1) {
    const withArtPath = results.find((r) => r.path.startsWith('artifact:'));
    const withTitleOnly = results.find((r) => !r.path && r.title);
    if (withArtPath && withTitleOnly?.title && !withArtPath.title) {
      withArtPath.title = withTitleOnly.title;
    }
    if (withArtPath) {
      return results.filter((r) => Boolean(r.path));
    }
  }
  return results;
}

function extractDocumentHeadingFromWriteTrace(trace: ManagedToolTrace): string {
  const low = trace.toolName.trim().toLowerCase();
  if (low !== 'write_file') return '';
  const pathHit = extractWrittenWorkspaceFileFromEntryOrTrace(
    trace.toolName,
    trace.inputPreview,
    undefined,
    trace.outputPreview,
  );
  if (pathHit && SCRATCH_OUTPUT_BASENAME_RE.test(pathHit.split('/').pop() || '')) {
    return '';
  }
  const raw = trace.inputPreview?.trim() ?? '';
  if (!raw.startsWith('{')) return '';

  let content = '';
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof parsed.content === 'string') content = parsed.content;
  } catch {
    const m = /"content"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(raw);
    if (m?.[1]) {
      content = m[1]
        .replace(/\\n/g, '\n')
        .replace(/\\t/g, '\t')
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\');
    }
  }
  if (!content) return '';

  const mdHeading = content.match(/^\s*#\s+([^\n#]{2,64})/m);
  if (mdHeading?.[1]?.trim()) {
    return mdHeading[1].trim().replace(/[*_`]+/g, '').trim();
  }
  const htmlTitle = content.match(/<title>\s*([^<\n]{2,64})\s*<\/title>/i);
  if (htmlTitle?.[1]?.trim()) {
    return htmlTitle[1].trim();
  }
  return '';
}

function extractSemanticTitleFromTraces(
  traces: readonly ManagedToolTrace[],
  outputs: readonly LiveWorkspaceOutput[],
): string {
  // 1. Explicit human deliverable title from hi0_present / hi0_artifact_publish (prefer latest)
  for (let i = traces.length - 1; i >= 0; i -= 1) {
    const presented = extractPresentedDeliverablesFromTrace(traces[i]!);
    const withTitle = presented.find((p) => p.title && !isTrivialVoiceGreetingTitle(p.title));
    if (withTitle?.title) return withTitle.title;
  }

  // 2. Explicit schedule/timer title when a turn created or updated a scheduled task
  for (let i = traces.length - 1; i >= 0; i -= 1) {
    const tr = traces[i]!;
    if (!/timer|reminder|schedule/i.test(tr.toolName)) continue;
    const raw = tr.inputPreview?.trim() ?? '';
    if (!raw.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (typeof parsed.title === 'string' && parsed.title.trim()) {
        return parsed.title.trim();
      }
    } catch {
      const m = /"title"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(raw);
      if (m?.[1]?.trim()) return m[1].replace(/\\"/g, '"').trim();
    }
  }

  // 3. Explicit non-filename deliverable title on outputs
  const titledOutput = outputs.find(
    (o) => isNonScratchOutput(o) && o.title?.trim() && o.title.trim() !== o.name,
  );
  if (titledOutput?.title?.trim()) {
    return titledOutput.title.trim();
  }

  // 4. Document `# Heading` or HTML `<title>` from substantive `write_file` traces
  for (let i = traces.length - 1; i >= 0; i -= 1) {
    const heading = extractDocumentHeadingFromWriteTrace(traces[i]!);
    if (heading && !isTrivialVoiceGreetingTitle(heading)) {
      return heading;
    }
  }

  return '';
}

function cleanPromptFallbackTitle(rawText: string): string {
  const trimmed = rawText.replace(/\s+/g, ' ').trim();
  if (!trimmed || isTrivialVoiceGreetingTitle(trimmed)) return '';
  const cleaned = trimmed
    .replace(/^(?:请帮我|麻烦帮我|帮我|请给我|给我|请你|请|麻烦)\s*/u, '')
    .replace(/^(?:please\s+)?(?:help me\s+)?(?:can you\s+)?/i, '')
    .replace(/\/workspace\/(?:out|downloads)\/([^\s，,。]+)/g, '$1')
    .replace(/https?:\/\/(?:www\.)?/gi, '')
    .replace(/[，,。；;：:\s]+$/, '')
    .trim();
  const base = cleaned || trimmed;
  return base.length > 48 ? `${base.slice(0, 48).trim()}…` : base;
}

function buildConcisePhaseTitle(
  toolName: string,
  parsed: ReturnType<typeof parseManagedToolTrace>,
  locale: 'zh-Hans' | 'en',
): string {
  const isZh = locale === 'zh-Hans';
  const low = toolName.trim().toLowerCase();
  const summary = parsed.summary.trim();

  if (!summary) {
    return parsed.actionLabel || toolName;
  }

  // Command & Code Mode steps already carry a terminal icon; render the semantic summary directly
  if (
    low === 'shell' ||
    low === 'shell_exec' ||
    low === 'bash' ||
    low === 'run_command' ||
    low === 'hi0_execute' ||
    low === 'execute_code'
  ) {
    return summary;
  }

  if (low === 'read_file') {
    const isImage = /\.(?:png|jpe?g|webp|gif|svg|bmp)$/i.test(summary);
    if (isImage) return isZh ? `查看 ${summary}` : `Inspect ${summary}`;
    return isZh ? `读取 ${summary}` : `Read ${summary}`;
  }
  if (low === 'write_file') {
    return isZh ? `写入 ${summary}` : `Write ${summary}`;
  }
  if (low === 'edit_file' || low === 'patch_file') {
    return isZh ? `编辑 ${summary}` : `Edit ${summary}`;
  }
  if (low === 'glob_files' || low === 'grep_files') {
    if (!summary || /[*?[\]{}]/.test(summary)) {
      return isZh ? '查看工作区文件' : 'Scan workspace files';
    }
    return isZh ? `查找 ${summary}` : `Find ${summary}`;
  }
  if (low === 'search_web') {
    return isZh ? `搜索 ${summary}` : `Search ${summary}`;
  }
  if (low === 'web_fetch') {
    return isZh ? `读取 ${summary}` : `Fetch ${summary}`;
  }
  if (low === 'hi0_present' || low === 'declare_output') {
    return isZh ? `展示 ${summary}` : `Present ${summary}`;
  }
  if (low === 'hi0_artifact_publish') {
    const cleanTarget =
      summary &&
      !/^\/?workspace\//i.test(summary) &&
      !/^[a-z0-9_-]{18,40}$/i.test(summary)
        ? summary
        : '';
    if (!cleanTarget) return isZh ? '发布作品' : 'Publish artifact';
    return isZh ? `发布 ${cleanTarget}` : `Publish ${cleanTarget}`;
  }
  if (low === 'hi0_artifact_read') {
    if (!summary || /^libs?$/i.test(summary) || /guide|capability/i.test(summary)) {
      return isZh ? '准备作品运行环境' : 'Prepare artifact runtime';
    }
    if (/^[a-z0-9_-]{18,40}$/i.test(summary)) {
      return isZh ? '查看作品详情' : 'Inspect artifact';
    }
    return isZh ? `查看作品 ${summary}` : `Inspect ${summary}`;
  }
  if (low === 'hi0_artifact_check') {
    return isZh ? '浏览器画面验收' : 'Verify artifact visuals';
  }
  if (low === 'hi0_artifact_data') {
    return isZh ? '更新作品数据' : 'Update artifact data';
  }
  if (low === 'hi0_screenshot') {
    if (summary.toLowerCase() === 'desktop') {
      return isZh ? '截取桌面画面' : 'Capture desktop';
    }
    return isZh ? `截取画面 ${summary}` : `Capture ${summary}`;
  }
  if (low.includes('timer') || low.includes('reminder') || low.includes('schedule')) {
    return isZh ? `创建计划任务 · ${summary}` : `Schedule · ${summary}`;
  }

  return summary;
}

function resolveLatestTurnTaskTitle(
  detail: ManagedSessionSummary | ManagedSessionDetail,
  linkedOutputs: readonly LiveWorkspaceOutput[],
  fallbackUntitled: string,
): string {
  if ('messages' in detail && Array.isArray(detail.messages)) {
    const allTraces = detail.messages.flatMap((m) => m.toolTraces ?? []);
    const traceTitle = extractSemanticTitleFromTraces(allTraces, linkedOutputs);
    if (traceTitle) return traceTitle;

    const userTurns = detail.messages.filter(
      (m) => m.role === 'user' && m.text.trim() && !isTrivialVoiceGreetingTitle(m.text),
    );
    if (userTurns.length >= 2) {
      const latestUser = userTurns[userTurns.length - 1]!;
      const newerDeliverable = linkedOutputs.find(
        (o) => isNonScratchOutput(o) && (o.mtimeMs ?? 0) >= latestUser.createdAt - 1_000,
      );
      if (newerDeliverable) {
        return cleanOutputTitle(newerDeliverable);
      }
      const cleaned = cleanPromptFallbackTitle(latestUser.text);
      if (cleaned) return cleaned;
    }
  }
  return resolveTaskDisplayTitle(detail, linkedOutputs, fallbackUntitled);
}

function inferPhaseKindFromToolName(
  toolName: string,
): LiveActivityHierarchy['phases'][number]['kind'] {
  const low = toolName.trim().toLowerCase();
  if (low === 'hi0_artifact_check' || low === 'hi0_screenshot') {
    return 'inspect';
  }
  if (low === 'hi0_artifact_publish') {
    return 'custom';
  }
  if (low.includes('search') || low.includes('web_fetch') || low.includes('fetch')) {
    return 'search';
  }
  if (low.includes('browser') || low.includes('open_url') || low.includes('navigate')) {
    return 'browse';
  }
  if (low.includes('read') || low === 'cat' || low === 'ls') {
    return 'read';
  }
  if (
    low.includes('write') ||
    low.includes('edit') ||
    low.includes('doc') ||
    low.includes('synthesize_intelligent_ui') ||
    low.includes('intelligent_ui') ||
    low.includes('deliver') ||
    low.includes('present') ||
    low.includes('declare_output')
  ) {
    return 'edit';
  }
  if (low.includes('test') || low.includes('verify')) {
    return 'test';
  }
  if (
    low.includes('screenshot') ||
    low.includes('observe') ||
    low.includes('desktop') ||
    low.includes('pointer') ||
    low.includes('ui_')
  ) {
    return 'gui';
  }
  if (low.includes('wait') || low.includes('sleep')) {
    return 'wait';
  }
  if (low.includes('takeover') || low.includes('question') || low.includes('ask')) {
    return 'takeover';
  }
  if (
    low === 'shell' ||
    low === 'shell_exec' ||
    low === 'bash' ||
    low === 'run_command' ||
    low === 'hi0_execute' ||
    low.includes('exec') ||
    low.includes('dispatch') ||
    low.includes('worker')
  ) {
    return 'run';
  }
  return 'custom';
}

function stripInlineMarkdown(raw: string): string {
  return raw
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/(?:^|\s)[#>*]+\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const CJK_CHAR_RE = /[\u3400-\u9fff\uf900-\ufaff]/;
const LATIN_WORD_RE = /[A-Za-z]{3,}/;

export function extractLatestThoughtHeading(
  rawThought: string | null | undefined,
  locale?: 'zh-Hans' | 'en',
): string | null {
  const text = (rawThought ?? '').trim();
  if (!text) return null;
  let candidate = '';
  const boldHeadings = text.match(/\*\*([^*\n]{2,80})\*\*/g);
  if (boldHeadings && boldHeadings.length > 0) {
    candidate = boldHeadings[boldHeadings.length - 1]!.replace(/^\*\*|\*\*$/g, '').trim();
  } else {
    const clean = stripInlineMarkdown(text);
    if (!clean) return null;
    candidate = clean.split(/(?<=[。！？.!?])\s+/)[0]?.trim() || clean;
  }
  if (!candidate) return null;
  // In Chinese UI, suppress pure-English internal reasoning fragments (e.g. "Structuring tactical enemy operators")
  // so task cards and desktop pointers show localized active tool steps or calm Chinese thinking states.
  if (locale === 'zh-Hans' && LATIN_WORD_RE.test(candidate) && !CJK_CHAR_RE.test(candidate)) {
    return null;
  }
  return candidate.length > 56 ? `${candidate.slice(0, 56).trim()}…` : candidate;
}

function resolveLiveStatusHint(
  streaming: ManagedStreamingTurnState | null,
  heartbeat: ManagedTurnHeartbeat | null,
  locale: 'zh-Hans' | 'en',
): string | null {
  const heading = extractLatestThoughtHeading(streaming?.thought, locale);
  if (heading) {
    return heading;
  }
  const detail = heartbeat?.detail?.trim();
  if (detail && !(locale === 'zh-Hans' && LATIN_WORD_RE.test(detail) && !CJK_CHAR_RE.test(detail))) {
    return detail;
  }
  return null;
}

function collectExternalOutputsForHierarchy(
  hierarchy: LiveActivityHierarchy,
  entries: readonly LiveActivityEntry[],
  outputsByRel: ReadonlyMap<string, LiveWorkspaceOutput>,
): LiveWorkspaceOutput[] {
  const seen = new Set<string>();
  const found: LiveWorkspaceOutput[] = [];
  const tryPush = (rawPath: string | undefined) => {
    if (!rawPath) return;
    const clean = rawPath.replace(/^[+-~?]\s+/, '').trim();
    if (!clean) return;
    const rel = normalizeWorkspaceRel(clean);
    if (!rel || seen.has(rel)) return;
    const hit = outputsByRel.get(rel);
    if (hit) {
      seen.add(rel);
      found.push(hit);
    }
  };

  for (const phase of hierarchy.phases) {
    for (const outPath of phase.outputs ?? []) {
      tryPush(outPath);
    }
  }
  for (const entry of entries) {
    for (const d of entry.deliveredOutputs ?? []) {
      tryPush(d.path);
    }
    tryPush(entry.savedPath);
    for (const diff of entry.workspaceDiff ?? []) {
      tryPush(diff);
    }
  }
  return found;
}

function collectManagedTraces(
  detail: ManagedSessionSummary | ManagedSessionDetail,
  streaming: ManagedStreamingTurnState | null,
): ManagedToolTrace[] {
  const byCallId = new Map<string, ManagedToolTrace>();
  const order: string[] = [];
  let idx = 0;

  const pushTrace = (trace: ManagedToolTrace) => {
    const id = trace.callId?.trim() || `call_${idx}`;
    idx += 1;
    if (!byCallId.has(id)) order.push(id);
    byCallId.set(id, { ...trace, callId: id });
  };

  if ('messages' in detail && Array.isArray(detail.messages)) {
    for (const msg of detail.messages) {
      for (const tr of msg.toolTraces ?? []) {
        pushTrace(tr);
      }
    }
  }
  for (const tr of streaming?.tools ?? []) {
    pushTrace(tr);
  }
  return order.map((id) => byCallId.get(id)!);
}

interface RawSynthesizedStep {
  actionId: string;
  kind: LiveActivityHierarchy['phases'][number]['kind'];
  phaseTitle: string;
  groupKey: string;
  tool: string;
  summary: string;
  status: 'running' | 'ok' | 'error' | 'blocked';
  startedAt: number;
  finishedAt: number;
  isRunning: boolean;
  elapsedMs: number;
  command?: string;
  inputPreview?: string;
  outputTail: string;
  outputs: string[];
  userId: string;
  userDisplayName: string;
  client: string;
}

function extractWrittenWorkspaceFileFromEntryOrTrace(
  toolName: string,
  inputPreview?: string,
  summary?: string,
  outputPreview?: string,
): string | null {
  const lowerTool = toolName.trim().toLowerCase();
  const isWriteLikeTool =
    lowerTool === 'write_file' ||
    lowerTool === 'edit_file' ||
    lowerTool === 'patch_file' ||
    lowerTool === 'hi0_present' ||
    (lowerTool === 'workspace_files' &&
      Boolean(summary && /^(?:write_file|edit_file|patch_file)\s+/i.test(summary.trim())));
  if (!isWriteLikeTool) return null;

  let rawPath = '';
  const trimmedOut = (outputPreview ?? '').trim();
  if (trimmedOut) {
    const wsMatch = /\/workspace\/([^\s"'`<>|,)}\\;]+)/.exec(trimmedOut);
    if (wsMatch?.[1]) {
      rawPath = wsMatch[1].replace(/[.,;:!?)'"]+$/, '');
    } else {
      const wroteMatch = /^(?:Wrote|Edited|Updated|Created)\s+([^\s"'`<>|,)}\\;]+)/i.exec(
        trimmedOut,
      );
      if (wroteMatch?.[1]) {
        rawPath = wroteMatch[1].replace(/[.,;:!?)'"]+$/, '');
      }
    }
  }
  const trimmedIn = (inputPreview ?? '').trim();
  if (!rawPath && trimmedIn.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmedIn) as Record<string, unknown>;
      const candidate =
        typeof parsed.path === 'string' && parsed.path.trim()
          ? parsed.path.trim()
          : typeof parsed.filePath === 'string' && parsed.filePath.trim()
            ? parsed.filePath.trim()
            : '';
      if (candidate) {
        rawPath = candidate;
      }
    } catch {
      const m = /"(?:path|filePath)"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(trimmedIn);
      if (m?.[1] && !m[1].endsWith('…')) {
        rawPath = m[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim();
      }
    }
  }
  if (!rawPath && summary) {
    const m = /^(?:write_file|edit_file|patch_file)\s+([^\s]+)$/i.exec(summary.trim());
    if (m?.[1] && !m[1].endsWith('…')) rawPath = m[1].trim();
  }
  if (!rawPath) return null;
  const rel = normalizeWorkspaceRel(rawPath).replace(/^\/+/, '');
  if (!rel || rel.split('/').some((seg) => seg === '..')) return null;
  return rel;
}

function coalesceSynthesizedStepsToHierarchy(opts: {
  traceId: string;
  turnId: string;
  sessionId?: string;
  title: string;
  turnTitle: string;
  status: 'running' | 'ok' | 'error' | 'blocked';
  turnStartedAt: number;
  turnEndAt: number;
  steps: readonly RawSynthesizedStep[];
  userId: string;
  userDisplayName: string;
  client: string;
}): { hierarchy: LiveActivityHierarchy; entries: LiveActivityEntry[] } {
  const phases: LiveActivityHierarchy['phases'] = [];
  const entries: LiveActivityEntry[] = [];

  for (let i = 0; i < opts.steps.length; i += 1) {
    const step = opts.steps[i]!;
    const prevPhase = phases[phases.length - 1];
    let targetPhase: LiveActivityHierarchy['phases'][number];

    if (
      prevPhase &&
      prevPhase.kind === step.kind &&
      prevPhase.title === step.phaseTitle &&
      prevPhase.status !== 'error' &&
      step.status !== 'error'
    ) {
      prevPhase.stepCount += 1;
      prevPhase.stepSeqs.push(i + 1);
      prevPhase.finishedAt = Math.max(prevPhase.finishedAt, step.finishedAt);
      prevPhase.elapsedMs += step.elapsedMs;
      if (step.status === 'running') {
        prevPhase.status = 'running';
      }
      for (const outPath of step.outputs) {
        if (!prevPhase.outputs.includes(outPath)) {
          prevPhase.outputs.push(outPath);
        }
        if (!prevPhase.targets.includes(outPath)) {
          prevPhase.targets.push(outPath);
        }
      }
      targetPhase = prevPhase;
    } else {
      const phaseId = `${opts.traceId}:phase:${phases.length}`;
      targetPhase = {
        id: phaseId,
        index: phases.length,
        kind: step.kind,
        title: step.phaseTitle,
        groupKey: step.groupKey,
        source: 'declared',
        status: step.status,
        startedAt: step.startedAt,
        finishedAt: step.finishedAt,
        elapsedMs: step.elapsedMs,
        stepCount: 1,
        stepSeqs: [i + 1],
        targets: [...step.outputs],
        outputs: [...step.outputs],
        userId: step.userId,
        client: step.client,
      };
      phases.push(targetPhase);
    }

    entries.push({
      actionId: step.actionId,
      client: step.client,
      userId: step.userId,
      userDisplayName: step.userDisplayName,
      ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
      traceId: opts.traceId,
      traceTitle: opts.title,
      turnId: opts.turnId,
      turnTitle: opts.turnTitle,
      traceSource: 'declared',
      phaseId: targetPhase.id,
      phaseKind: targetPhase.kind,
      phaseTitle: targetPhase.title,
      phaseStepCount: targetPhase.stepCount,
      phaseElapsedMs: targetPhase.elapsedMs,
      tier: 'T3',
      tool: step.tool,
      summary: step.summary,
      ...(step.command ? { command: step.command } : {}),
      ...(step.inputPreview ? { inputPreview: step.inputPreview } : {}),
      outputTail: step.outputTail,
      ...(step.outputs.length > 0 ? { workspaceDiff: [...step.outputs] } : {}),
      status: step.status,
      startedAt: step.startedAt,
      ...(step.isRunning ? {} : { finishedAt: step.finishedAt }),
      elapsedMs: step.elapsedMs,
    });
  }

  const activeRunningPhase =
    phases.find((p) => p.status === 'running') ?? phases[phases.length - 1];

  return {
    hierarchy: {
      userId: opts.userId,
      userDisplayName: opts.userDisplayName,
      client: opts.client,
      ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
      traceId: opts.traceId,
      traceTitle: opts.title,
      traceSource: 'declared',
      turnId: opts.turnId,
      turnIndex: 1,
      turnTitle: opts.turnTitle,
      turnStartedAt: opts.turnStartedAt,
      turnElapsedMs: Math.max(0, opts.turnEndAt - opts.turnStartedAt),
      turnStatus: opts.status,
      phases,
      ...(activeRunningPhase ? { activePhaseId: activeRunningPhase.id } : {}),
      stepCount: Math.max(entries.length, phases.length),
    },
    entries,
  };
}

function synthesizeManagedHierarchyAndEntries(opts: {
  sessionId: string;
  traceIdOverride?: string;
  turnIdOverride?: string;
  detail: ManagedSessionSummary | ManagedSessionDetail;
  traces: readonly ManagedToolTrace[];
  maxTraceAt: number;
  streaming: ManagedStreamingTurnState | null;
  liveStatusHint: string | null;
  matchedEntries: readonly LiveActivityEntry[];
  linkedOutputs: readonly LiveWorkspaceOutput[];
  outputsByRel: ReadonlyMap<string, LiveWorkspaceOutput>;
  locale: 'zh-Hans' | 'en';
  title: string;
  status: ActivityTaskCardItem['status'];
  isRunning: boolean;
  defaultAgentLabel: string;
  thinkingLabel: string;
  completedStepLabel: string;
  latestActivityAt: number;
  nowMs: number;
  turnStartedAtOverride?: number;
  turnEndAtOverride?: number;
}): { hierarchy: LiveActivityHierarchy; entries: LiveActivityEntry[] } {
  const {
    sessionId,
    traceIdOverride,
    turnIdOverride,
    detail,
    traces,
    maxTraceAt,
    streaming,
    liveStatusHint,
    matchedEntries,
    linkedOutputs,
    outputsByRel,
    locale,
    title,
    status,
    isRunning,
    defaultAgentLabel,
    thinkingLabel,
    completedStepLabel,
    latestActivityAt,
    nowMs,
    turnStartedAtOverride,
    turnEndAtOverride,
  } = opts;

  const traceId = traceIdOverride || `managed-trace:${sessionId}`;
  const turnId = turnIdOverride || `managed-turn:${sessionId}`;
  const turnTitle = isRunning && liveStatusHint ? liveStatusHint : title;
  const rawSteps: RawSynthesizedStep[] = [];
  const coveredOutputRels = new Set<string>();

  if (traces.length > 0) {
    for (let i = 0; i < traces.length; i += 1) {
      const tr = traces[i]!;
      const parsed = parseManagedToolTrace(tr, outputsByRel, locale);
      const kind = inferPhaseKindFromToolName(tr.toolName);
      const stepRunning = tr.status === 'running';
      const stepStatus: RawSynthesizedStep['status'] = stepRunning
        ? 'running'
        : tr.status === 'failed' || tr.isError
          ? 'error'
          : 'ok';
      const stepStart = tr.startedAt || detail.createdAt || nowMs;
      const stepEnd = stepRunning ? nowMs : (tr.endedAt ?? tr.startedAt ?? stepStart);
      const stepElapsed = Math.max(0, stepEnd - stepStart);
      const phaseTitle = buildConcisePhaseTitle(tr.toolName, parsed, locale);
      const producedPaths = parsed.producedOutputs.map((o) => normalizeWorkspaceRel(o.path));
      if (stepStatus !== 'error') {
        for (const presented of extractPresentedDeliverablesFromTrace(tr)) {
          if (presented.path && !producedPaths.includes(presented.path)) {
            producedPaths.push(presented.path);
          }
        }
      }
      const explicitPath =
        stepStatus !== 'error'
          ? extractWrittenWorkspaceFileFromEntryOrTrace(
              tr.toolName,
              tr.inputPreview,
              parsed.summary,
              tr.outputPreview,
            )
          : null;
      if (explicitPath && !producedPaths.includes(explicitPath)) {
        producedPaths.push(explicitPath);
      }
      for (const rel of producedPaths) {
        coveredOutputRels.add(rel);
      }

      rawSteps.push({
        actionId: `${traceId}:step:${tr.callId || i}`,
        kind,
        phaseTitle,
        groupKey: tr.toolName,
        tool: tr.toolName,
        summary: parsed.summary || parsed.actionLabel || tr.toolName,
        status: stepStatus,
        startedAt: stepStart,
        finishedAt: stepEnd,
        isRunning: stepRunning,
        elapsedMs: stepElapsed,
        command: parsed.inputBlock.startsWith('$ ')
          ? parsed.inputBlock.slice(2).trim()
          : undefined,
        inputPreview: parsed.inputBlock || undefined,
        outputTail: parsed.outputBlock || '',
        outputs: producedPaths,
        userId: 'hi0-builtin',
        userDisplayName: defaultAgentLabel,
        client: 'hi0-builtin',
      });
    }
  } else if (matchedEntries.length > 0) {
    const sorted = [...matchedEntries].sort((a, b) => a.startedAt - b.startedAt);
    for (let i = 0; i < sorted.length; i += 1) {
      const ent = sorted[i]!;
      const kind = ent.phaseKind ?? inferPhaseKindFromToolName(ent.tool);
      const stepRunning = ent.status === 'running';
      const stepStart = ent.startedAt || detail.createdAt || nowMs;
      const stepEnd = stepRunning ? nowMs : (ent.finishedAt ?? ent.startedAt ?? stepStart);
      const stepElapsed =
        typeof ent.elapsedMs === 'number' ? ent.elapsedMs : Math.max(0, stepEnd - stepStart);
      const summary = formatActivitySummary(ent, locale);
      const phaseTitle = ent.phaseTitle?.trim() || summary;
      const outPaths: string[] = [];
      if (ent.savedPath) {
        const rel = normalizeWorkspaceRel(ent.savedPath);
        outPaths.push(rel);
        coveredOutputRels.add(rel);
      }
      for (const diff of ent.workspaceDiff ?? []) {
        const clean = diff.replace(/^[+-~?]\s+/, '').trim();
        if (clean) {
          const rel = normalizeWorkspaceRel(clean);
          if (!outPaths.includes(rel)) outPaths.push(rel);
          coveredOutputRels.add(rel);
        }
      }
      const explicitEntryPath =
        ent.status !== 'error'
          ? extractWrittenWorkspaceFileFromEntryOrTrace(
              ent.tool,
              ent.inputPreview,
              ent.summary,
              ent.resultPreview || ent.outputTail,
            )
          : null;
      if (explicitEntryPath && !outPaths.includes(explicitEntryPath)) {
        outPaths.push(explicitEntryPath);
        coveredOutputRels.add(explicitEntryPath);
      }

      rawSteps.push({
        actionId: ent.actionId || `${traceId}:ent:${i}`,
        kind,
        phaseTitle,
        groupKey: ent.tool,
        tool: ent.tool,
        summary,
        status: ent.status,
        startedAt: stepStart,
        finishedAt: stepEnd,
        isRunning: stepRunning,
        elapsedMs: stepElapsed,
        command: ent.command,
        inputPreview: ent.inputPreview,
        outputTail: ent.outputTail || '',
        outputs: outPaths,
        userId: ent.userId || 'hi0-builtin',
        userDisplayName: ent.userDisplayName || defaultAgentLabel,
        client: ent.client || 'hi0-builtin',
      });
    }
  }

  for (let i = 0; i < linkedOutputs.length; i += 1) {
    const outItem = linkedOutputs[i]!;
    const rel = normalizeWorkspaceRel(outItem.path);
    if (coveredOutputRels.has(rel)) continue;
    coveredOutputRels.add(rel);
    const outAt = outItem.mtimeMs || detail.updatedAt || detail.createdAt || latestActivityAt;
    const outTitle = cleanOutputTitle(outItem);
    rawSteps.push({
      actionId: `${traceId}:out:${i}`,
      kind: 'edit',
      phaseTitle: outTitle,
      groupKey: 'deliverable',
      tool: 'declare_output',
      summary: outTitle,
      status: 'ok',
      startedAt: outAt,
      finishedAt: outAt,
      isRunning: false,
      elapsedMs: 0,
      outputTail: '',
      outputs: [rel],
      userId: 'hi0-builtin',
      userDisplayName: defaultAgentLabel,
      client: 'hi0-builtin',
    });
  }

  let lastUserAt = 0;
  let lastAssistantAt = 0;
  if ('messages' in detail && Array.isArray(detail.messages)) {
    for (const msg of detail.messages) {
      if (msg.role === 'user' && msg.createdAt > lastUserAt) {
        lastUserAt = msg.createdAt;
      } else if (msg.role === 'assistant' && msg.createdAt > lastAssistantAt) {
        lastAssistantAt = msg.createdAt;
      }
    }
  }

  const firstStepAt = rawSteps[0]?.startedAt ?? traces[0]?.startedAt ?? 0;
  const turnStartedAt =
    turnStartedAtOverride ??
    (streaming?.startedAt ||
      (lastUserAt > 0 && firstStepAt > 0
        ? Math.min(lastUserAt, firstStepAt)
        : lastUserAt || firstStepAt || detail.createdAt || latestActivityAt));
  const turnEndAt =
    turnEndAtOverride ??
    (isRunning
      ? Math.max(nowMs, turnStartedAt)
      : Math.max(
          turnStartedAt,
          maxTraceAt || lastAssistantAt || detail.updatedAt || turnStartedAt,
        ));

  if (rawSteps.length === 0) {
    if (isRunning) {
      const startAt = streaming?.startedAt || detail.updatedAt || detail.createdAt || nowMs;
      const activeLabel = liveStatusHint || thinkingLabel;
      return {
        hierarchy: {
          userId: 'hi0-builtin',
          userDisplayName: defaultAgentLabel,
          client: 'hi0-builtin',
          sessionId,
          traceId,
          traceTitle: title,
          traceSource: 'declared',
          turnId,
          turnIndex: 1,
          turnTitle: activeLabel,
          turnStartedAt: startAt,
          turnElapsedMs: Math.max(0, nowMs - startAt),
          turnStatus: 'running',
          phases: [
            {
              id: `${traceId}:phase:warming`,
              index: 0,
              kind: 'custom',
              title: activeLabel,
              groupKey: 'thinking',
              source: 'coalesced',
              status: 'running',
              startedAt: startAt,
              finishedAt: nowMs,
              elapsedMs: Math.max(0, nowMs - startAt),
              stepCount: 1,
              stepSeqs: [1],
              targets: [],
              outputs: [],
              userId: 'hi0-builtin',
              client: 'hi0-builtin',
            },
          ],
          activePhaseId: `${traceId}:phase:warming`,
          stepCount: 1,
        },
        entries: [],
      };
    }

    const rawPreview = detail.lastMessagePreview ?? '';
    const preview = stripInlineMarkdown(rawPreview) || completedStepLabel;
    const cleanPreview = preview.length > 72 ? `${preview.slice(0, 72).trim()}…` : preview;
    const doneAt = detail.updatedAt || detail.createdAt || latestActivityAt;
    return {
      hierarchy: {
        userId: 'hi0-builtin',
        userDisplayName: defaultAgentLabel,
        client: 'hi0-builtin',
        sessionId,
        traceId,
        traceTitle: title,
        traceSource: 'declared',
        turnId,
        turnIndex: 1,
        turnTitle: title,
        turnStartedAt,
        turnElapsedMs: Math.max(0, turnEndAt - turnStartedAt),
        turnStatus: status,
        phases: [
          {
            id: `${traceId}:phase:summary`,
            index: 0,
            kind: 'custom',
            title: cleanPreview,
            groupKey: 'summary',
            source: 'coalesced',
            status: status === 'error' ? 'error' : 'ok',
            startedAt: turnStartedAt,
            finishedAt: doneAt,
            elapsedMs: Math.max(0, doneAt - turnStartedAt),
            stepCount: 1,
            stepSeqs: [1],
            targets: [],
            outputs: [],
            userId: 'hi0-builtin',
            client: 'hi0-builtin',
          },
        ],
        activePhaseId: `${traceId}:phase:summary`,
        stepCount: 1,
      },
      entries: [],
    };
  }

  if (isRunning && rawSteps.length > 0 && !rawSteps.some((s) => s.isRunning)) {
    const liveLabel = liveStatusHint || thinkingLabel;
    rawSteps.push({
      actionId: `${traceId}:live:thought`,
      kind: 'custom',
      phaseTitle: liveLabel,
      groupKey: 'live-thinking',
      tool: 'thinking',
      summary: liveLabel,
      status: 'running',
      startedAt: Math.max(turnStartedAt, maxTraceAt || turnStartedAt),
      finishedAt: nowMs,
      isRunning: true,
      elapsedMs: Math.max(0, nowMs - Math.max(turnStartedAt, maxTraceAt || turnStartedAt)),
      outputTail: '',
      outputs: [],
      userId: 'hi0-builtin',
      userDisplayName: defaultAgentLabel,
      client: 'hi0-builtin',
    });
  }

  return coalesceSynthesizedStepsToHierarchy({
    traceId,
    turnId,
    sessionId,
    title,
    turnTitle,
    status,
    turnStartedAt,
    turnEndAt,
    steps: rawSteps,
    userId: 'hi0-builtin',
    userDisplayName: defaultAgentLabel,
    client: 'hi0-builtin',
  });
}

function resolveCardIconKind(opts: {
  status: ActivityTaskCardItem['status'];
  isScheduledRun: boolean;
  outputs: readonly LiveWorkspaceOutput[];
  phases: readonly LiveActivityHierarchy['phases'][number][];
}): ActivityCardIconKind {
  // Strict visual hierarchy: task card header icon represents pure execution status
  // (running / error / completed), while deliverables use content-type icons inside the card.
  if (opts.status === 'running') return 'running';
  if (opts.status === 'error') return 'error';
  return 'check';
}

interface SegmentedManagedTurnBucket {
  anchorId: string;
  userText: string;
  startedAt: number;
  endedAt: number;
  traces: ManagedToolTrace[];
  outputs: LiveWorkspaceOutput[];
  hasError: boolean;
  isLatestBucket: boolean;
  lastPreview: string;
}

const EPHEMERAL_REFLEX_TOOLS = new Set([
  'calculate',
  'get_current_time',
  'get_live_stage_status',
  'get_live_stage_snapshot',
  'quick_web_search',
  'configure_system',
  'orb_appearance',
  'recall_history',
  'remember_preference',
  'stage_control',
  'stop_active_worker',
  'complete_bootstrap_identity',
]);

function hasSubstantiveToolTraces(traces: readonly ManagedToolTrace[]): boolean {
  return traces.some((tr) => !EPHEMERAL_REFLEX_TOOLS.has(tr.toolName.trim().toLowerCase()));
}

function segmentManagedSessionIntoSubstantiveTurns(opts: {
  sessionId: string;
  detail: ManagedSessionDetail;
  streaming: ManagedStreamingTurnState | null;
  isRunning: boolean;
  linkedOutputs: readonly LiveWorkspaceOutput[];
  outputsByRel: ReadonlyMap<string, LiveWorkspaceOutput>;
  locale: 'zh-Hans' | 'en';
}): SegmentedManagedTurnBucket[] {
  const { sessionId, detail, streaming, isRunning, linkedOutputs, outputsByRel, locale } = opts;
  const buckets: SegmentedManagedTurnBucket[] = [];
  let current: SegmentedManagedTurnBucket | null = null;

  for (const msg of detail.messages) {
    if (msg.sidecar) continue;
    if (msg.role === 'user' && msg.mode !== 'steer') {
      current = {
        anchorId: msg.id,
        userText: msg.text.trim(),
        startedAt: msg.createdAt,
        endedAt: msg.createdAt,
        traces: [],
        outputs: [],
        hasError: false,
        isLatestBucket: false,
        lastPreview: msg.text.trim(),
      };
      buckets.push(current);
      continue;
    }

    if (!current) {
      current = {
        anchorId: msg.id,
        userText: '',
        startedAt: msg.createdAt,
        endedAt: msg.createdAt,
        traces: [],
        outputs: [],
        hasError: false,
        isLatestBucket: false,
        lastPreview: msg.text.trim(),
      };
      buckets.push(current);
    }

    if (msg.createdAt > current.endedAt) {
      current.endedAt = msg.createdAt;
    }
    if (msg.role === 'assistant') {
      if (msg.text.trim()) {
        current.lastPreview = msg.text.trim();
      }
      if (msg.stopReason === 'error') {
        current.hasError = true;
      }
      const seenCallIds = new Set(current.traces.map((t) => t.callId).filter(Boolean));
      for (const tr of msg.toolTraces ?? []) {
        if (tr.callId && seenCallIds.has(tr.callId)) continue;
        if (tr.callId) seenCallIds.add(tr.callId);
        current.traces.push(tr);
        const tEnd = tr.endedAt ?? tr.startedAt ?? 0;
        if (tEnd > current.endedAt) current.endedAt = tEnd;
      }
    }
  }

  if (buckets.length === 0) return [];
  const latest = buckets[buckets.length - 1]!;
  latest.isLatestBucket = true;
  if (streaming?.tools && streaming.tools.length > 0) {
    const seen = new Set(latest.traces.map((t) => t.callId).filter(Boolean));
    for (const tr of streaming.tools) {
      if (tr.callId && seen.has(tr.callId)) {
        const idx = latest.traces.findIndex((t) => t.callId === tr.callId);
        if (idx >= 0) latest.traces[idx] = tr;
      } else {
        if (tr.callId) seen.add(tr.callId);
        latest.traces.push(tr);
      }
    }
  }

  // Pass 1: Bind outputs explicitly produced by each turn's tool traces
  const claimedOutputRels = new Set<string>();
  for (const bucket of buckets) {
    const bucketRels = new Set<string>();
    const pushRel = (rawPath: string | undefined, explicitTitle?: string) => {
      if (!rawPath) return;
      const rel = normalizeWorkspaceRel(rawPath.replace(/^[+-~?]\s+/, '').trim());
      if (!rel) return;
      if (bucketRels.has(rel)) {
        if (explicitTitle) {
          const existing = bucket.outputs.find((o) => normalizeWorkspaceRel(o.path) === rel);
          if (existing && !existing.title) {
            existing.title = explicitTitle;
          }
        }
        return;
      }
      bucketRels.add(rel);
      claimedOutputRels.add(rel);
      const hit = outputsByRel.get(rel);
      if (hit) {
        bucket.outputs.push(
          explicitTitle && !hit.title ? { ...hit, title: explicitTitle } : hit,
        );
      } else {
        const area: LiveWorkspaceOutput['area'] = rel.startsWith('out/')
          ? 'out'
          : rel.startsWith('downloads/')
            ? 'downloads'
            : 'user';
        bucket.outputs.push({
          name: rel.split('/').pop() || rel,
          path: rel,
          ...(explicitTitle ? { title: explicitTitle } : {}),
          area,
          size: 0,
          mtimeMs: bucket.endedAt || bucket.startedAt,
          isDirectory: false,
          sessionId,
        });
      }
    };

    for (const tr of bucket.traces) {
      const lowTool = tr.toolName.trim().toLowerCase();
      const isReadOnlyInspection =
        lowTool === 'read_file' || lowTool === 'glob_files' || lowTool === 'grep_files';
      const parsed = parseManagedToolTrace(tr, outputsByRel, locale);
      for (const presented of extractPresentedDeliverablesFromTrace(tr)) {
        if (presented.path) pushRel(presented.path, presented.title);
      }
      if (!isReadOnlyInspection) {
        for (const prod of parsed.producedOutputs) {
          // Heuristic path mentions inside shell/hi0_execute inputs (e.g. `csv_path = "/workspace/out/old.csv"`)
          // are inputs unless the file was actually written/modified during this turn's time window.
          if (
            prod.mtimeMs &&
            bucket.startedAt > 0 &&
            prod.mtimeMs < bucket.startedAt - 2_000
          ) {
            continue;
          }
          pushRel(prod.path);
        }
      }
      if (tr.status !== 'failed' && !tr.isError) {
        const explicit = extractWrittenWorkspaceFileFromEntryOrTrace(
          tr.toolName,
          tr.inputPreview,
          parsed.summary,
          tr.outputPreview,
        );
        if (explicit) {
          const heading = extractDocumentHeadingFromWriteTrace(tr);
          pushRel(explicit, heading || undefined);
        }
      }
    }
  }

  // Pass 2: Assign remaining unclaimed session-linked outputs by turn timestamp window
  for (const out of linkedOutputs) {
    const rel = normalizeWorkspaceRel(out.path);
    if (claimedOutputRels.has(rel)) continue;
    const outMtime = out.mtimeMs ?? 0;
    let target: SegmentedManagedTurnBucket | null = null;
    for (let i = buckets.length - 1; i >= 0; i -= 1) {
      const b = buckets[i]!;
      const nextStart = i + 1 < buckets.length ? buckets[i + 1]!.startedAt : Number.MAX_SAFE_INTEGER;
      if (outMtime >= b.startedAt - 2_000 && outMtime < nextStart) {
        target = b;
        break;
      }
    }
    const resolvedTarget = target ?? (outMtime <= 0 ? latest : null);
    if (!resolvedTarget) continue;
    resolvedTarget.outputs.push(out);
    claimedOutputRels.add(rel);
  }

  return buckets.filter(
    (b) =>
      hasSubstantiveToolTraces(b.traces) ||
      b.outputs.length > 0 ||
      (b.isLatestBucket && isRunning) ||
      b.hasError,
  );
}

export function selectActivityTaskCards(
  input: SelectActivityTaskCardsInput,
): ActivityTaskCardItem[] {
  const {
    sessions,
    sessionDetails = {},
    streamingBySession = {},
    heartbeatsBySession = {},
    liveHierarchies,
    activityEntries,
    outputs,
    scheduledTasks = [],
    locale,
    fallbackUntitled,
    defaultAgentLabel = 'Hi0',
    thinkingLabel,
    completedStepLabel,
    nowMs = Date.now(),
  } = input;

  const outputsBySession = indexOutputsBySession(outputs);
  const outputsByRel = new Map<string, LiveWorkspaceOutput>();
  for (const out of outputs) {
    if (!out.isDirectory && !out.path.endsWith('/')) {
      outputsByRel.set(normalizeWorkspaceRel(out.path), out);
    }
  }

  const scheduledTitleSet = new Set(
    scheduledTasks.map((item) => item.title.trim().toLowerCase()).filter(Boolean),
  );
  const scheduledPromptSet = new Set(
    scheduledTasks.map((item) => item.prompt.trim().toLowerCase()).filter(Boolean),
  );
  const scheduledSessionIdSet = new Set(
    scheduledTasks.map((item) => item.lastSessionId?.trim() ?? '').filter(Boolean),
  );

  // Pre-index activityEntries in a single O(E) pass to avoid O(S * E) scans on large histories
  const entriesBySessionId = new Map<string, LiveActivityEntry[]>();
  const entriesByTraceId = new Map<string, LiveActivityEntry[]>();
  for (const ent of activityEntries) {
    const sid = ent.sessionId?.trim();
    if (sid) {
      const bucket = entriesBySessionId.get(sid);
      if (bucket) bucket.push(ent);
      else entriesBySessionId.set(sid, [ent]);
    }
    const tid = ent.traceId?.trim();
    if (tid) {
      const bucket = entriesByTraceId.get(tid);
      if (bucket) bucket.push(ent);
      else entriesByTraceId.set(tid, [ent]);
    }
  }

  const hierarchyBySessionId = new Map<string, LiveActivityHierarchy>();
  for (const h of liveHierarchies) {
    const sid = h.sessionId?.trim();
    if (!sid) continue;
    const existing = hierarchyBySessionId.get(sid);
    if (
      !existing ||
      (h.turnStatus === 'running' && existing.turnStatus !== 'running') ||
      (h.turnStartedAt || 0) > (existing.turnStartedAt || 0)
    ) {
      hierarchyBySessionId.set(sid, h);
    }
  }

  const cards: ActivityTaskCardItem[] = [];
  const knownSessionIds = new Set<string>();

  for (const sess of sessions) {
    knownSessionIds.add(sess.id);
    const detail = sessionDetails[sess.id] ?? sess;
    const streaming = streamingBySession[sess.id] ?? null;
    const heartbeat = heartbeatsBySession[sess.id] ?? null;
    const linkedOutputs = outputsBySession.get(sess.id) ?? [];
    const matchedHierarchy = hierarchyBySessionId.get(sess.id) ?? null;

    const isRunning =
      sess.status === 'running' ||
      sess.status === 'waiting_question' ||
      sess.status === 'waiting_human' ||
      Boolean(streaming) ||
      matchedHierarchy?.turnStatus === 'running';

    // Single-Stream Personal Agent decoupling:
    // When a continuous session contains multiple substantive task turns, render each
    // substantive turn as its own ActivitySidebar task card (keeping `managed:${sess.id}`
    // on the latest turn for deep links while preserving `sessionId` for quote-replies).
    if ('messages' in detail && Array.isArray(detail.messages) && detail.messages.length > 0) {
      const turnBuckets = segmentManagedSessionIntoSubstantiveTurns({
        sessionId: sess.id,
        detail,
        streaming,
        isRunning,
        linkedOutputs,
        outputsByRel,
        locale,
      });

      if (turnBuckets.length >= 2) {
        const newestSubstantiveIdx = turnBuckets.length - 1;
        const liveStatusHint = isRunning ? resolveLiveStatusHint(streaming, heartbeat, locale) : null;

        for (let bIdx = 0; bIdx < turnBuckets.length; bIdx += 1) {
          const bucket = turnBuckets[bIdx]!;
          const isNewestCard = bIdx === newestSubstantiveIdx;
          const cardRunning = bucket.isLatestBucket && isRunning;
          const cardKey = isNewestCard
            ? `managed:${sess.id}`
            : `managed:${sess.id}:turn:${bucket.anchorId}`;
          const cardTraceId = isNewestCard
            ? `managed-trace:${sess.id}`
            : `managed-trace:${sess.id}:${bucket.anchorId}`;
          const cardTurnId = isNewestCard
            ? `managed-turn:${sess.id}`
            : `managed-turn:${sess.id}:${bucket.anchorId}`;

          let maxTraceAt = 0;
          for (const tr of bucket.traces) {
            const tEnd = tr.endedAt ?? tr.startedAt ?? 0;
            if (tEnd > maxTraceAt) maxTraceAt = tEnd;
          }
          let maxOutMtime = 0;
          for (const out of bucket.outputs) {
            if ((out.mtimeMs ?? 0) > maxOutMtime) maxOutMtime = out.mtimeMs ?? 0;
          }

          const cardLatestActivityAt = Math.max(
            bucket.endedAt,
            bucket.startedAt,
            maxTraceAt,
            maxOutMtime,
            cardRunning ? (streaming?.startedAt || heartbeat?.timestamp || nowMs) : 0,
          );

          const semanticTitle = extractSemanticTitleFromTraces(bucket.traces, bucket.outputs);
          const cleanUserTitle = cleanPromptFallbackTitle(bucket.userText);
          const primaryBucketOutput =
            bucket.outputs.find((o) => isNonScratchOutput(o)) ?? bucket.outputs[0];
          const cardTitle =
            semanticTitle ||
            cleanUserTitle ||
            (primaryBucketOutput ? cleanOutputTitle(primaryBucketOutput) : '') ||
            fallbackUntitled;

          const cardStatus: ActivityTaskCardItem['status'] = cardRunning
            ? 'running'
            : bucket.hasError || (bucket.isLatestBucket && sess.status === 'error')
              ? 'error'
              : 'ok';

          const scopedEntries = (entriesBySessionId.get(sess.id) ?? []).filter((ent) => {
            const nextStart =
              bIdx + 1 < turnBuckets.length
                ? turnBuckets[bIdx + 1]!.startedAt
                : Number.MAX_SAFE_INTEGER;
            return ent.startedAt >= bucket.startedAt - 2_000 && ent.startedAt < nextStart;
          });

          const synth = synthesizeManagedHierarchyAndEntries({
            sessionId: sess.id,
            traceIdOverride: cardTraceId,
            turnIdOverride: cardTurnId,
            detail: {
              ...detail,
              title: cardTitle,
              lastMessagePreview: bucket.lastPreview,
              createdAt: bucket.startedAt,
              updatedAt: cardLatestActivityAt,
            },
            traces: bucket.traces,
            maxTraceAt,
            streaming: cardRunning ? streaming : null,
            liveStatusHint: cardRunning ? liveStatusHint : null,
            matchedEntries: scopedEntries,
            linkedOutputs: bucket.outputs,
            outputsByRel,
            locale,
            title: cardTitle,
            status: cardStatus,
            isRunning: cardRunning,
            defaultAgentLabel,
            thinkingLabel,
            completedStepLabel,
            latestActivityAt: cardLatestActivityAt,
            nowMs,
            turnStartedAtOverride: bucket.startedAt,
            turnEndAtOverride: cardRunning ? Math.max(nowMs, bucket.startedAt) : cardLatestActivityAt,
          });

          const lowCardTitle = cardTitle.trim().toLowerCase();
          const lowUserText = bucket.userText.trim().toLowerCase();
          const createdScheduleInTurn = bucket.traces.some((tr) =>
            /timer|reminder|schedule/i.test(tr.toolName),
          );
          const isScheduledRun =
            !createdScheduleInTurn &&
            (scheduledTitleSet.has(lowCardTitle) ||
              scheduledPromptSet.has(lowCardTitle) ||
              scheduledPromptSet.has(lowUserText));

          cards.push({
            key: cardKey,
            sessionId: sess.id,
            traceId: synth.hierarchy.traceId,
            title: cardTitle,
            status: cardStatus,
            iconKind: resolveCardIconKind({
              status: cardStatus,
              isScheduledRun,
              outputs: bucket.outputs,
              phases: synth.hierarchy.phases,
            }),
            isScheduledRun,
            startedAt: bucket.startedAt,
            latestActivityAt: cardLatestActivityAt,
            hierarchy: synth.hierarchy,
            entries: synth.entries,
            outputs: bucket.outputs,
            pendingQuestion:
              isNewestCard ? (detail.pendingQuestion ?? sess.pendingQuestion ?? null) : null,
          });
        }
        continue;
      }
    }

    const traces = collectManagedTraces(detail, streaming);
    const hasSubstantiveTraces = hasSubstantiveToolTraces(traces);
    const hasHierarchyWork = Boolean(
      matchedHierarchy && (matchedHierarchy.phases.length > 0 || matchedHierarchy.stepCount > 0),
    );
    // Pure ephemeral reflex turns (e.g. `calculate("288 * 17")`, `get_current_time`, wallpaper toggle)
    // with zero outputs and zero substantive work stay in memory/search without cluttering Task List.
    if (
      !isRunning &&
      linkedOutputs.length === 0 &&
      !hasHierarchyWork &&
      traces.length > 0 &&
      !hasSubstantiveTraces &&
      sess.status !== 'error'
    ) {
      continue;
    }
    const substantive =
      isRunning ||
      hasSubstantiveTraces ||
      hasHierarchyWork ||
      isSubstantiveTask(detail, linkedOutputs);

    if (!substantive) continue;

    let maxOutputMtime = 0;
    for (const item of linkedOutputs) {
      if ((item.mtimeMs ?? 0) > maxOutputMtime) maxOutputMtime = item.mtimeMs ?? 0;
    }
    let maxTraceAt = 0;
    for (const tr of traces) {
      const tEnd = tr.endedAt ?? tr.startedAt ?? 0;
      if (tEnd > maxTraceAt) maxTraceAt = tEnd;
    }
    const hierarchyEndAt = matchedHierarchy
      ? (matchedHierarchy.turnStartedAt || 0) + (matchedHierarchy.turnElapsedMs || 0)
      : 0;

    const latestActivityAt = Math.max(
      sess.updatedAt || 0,
      sess.createdAt || 0,
      streaming?.startedAt || 0,
      heartbeat?.timestamp || 0,
      maxOutputMtime,
      maxTraceAt,
      hierarchyEndAt,
    );

    const title = resolveLatestTurnTaskTitle(detail, linkedOutputs, fallbackUntitled);
    const status: ActivityTaskCardItem['status'] = isRunning
      ? 'running'
      : sess.status === 'error' ||
          Boolean(streaming?.lastError) ||
          matchedHierarchy?.turnStatus === 'error'
        ? 'error'
        : matchedHierarchy?.turnStatus === 'blocked'
          ? 'blocked'
          : 'ok';

    const liveStatusHint = isRunning ? resolveLiveStatusHint(streaming, heartbeat, locale) : null;

    let matchedEntries: LiveActivityEntry[];
    if (matchedHierarchy?.traceId) {
      const byTrace = entriesByTraceId.get(matchedHierarchy.traceId) ?? [];
      const bySess = entriesBySessionId.get(sess.id) ?? [];
      if (byTrace.length === 0) {
        matchedEntries = [...bySess];
      } else if (bySess.length === 0) {
        matchedEntries = [...byTrace];
      } else {
        const seenActionIds = new Set<string>();
        const merged: LiveActivityEntry[] = [];
        for (const e of byTrace) {
          seenActionIds.add(e.actionId);
          merged.push(e);
        }
        for (const e of bySess) {
          if (!seenActionIds.has(e.actionId)) {
            seenActionIds.add(e.actionId);
            merged.push(e);
          }
        }
        matchedEntries = merged;
      }
    } else {
      matchedEntries = [...(entriesBySessionId.get(sess.id) ?? [])];
    }

    let mergedOutputs = linkedOutputs;
    if (matchedHierarchy) {
      const extOut = collectExternalOutputsForHierarchy(
        matchedHierarchy,
        matchedEntries,
        outputsByRel,
      );
      if (extOut.length > 0) {
        const seenRels = new Set(linkedOutputs.map((o) => normalizeWorkspaceRel(o.path)));
        const combined = [...linkedOutputs];
        for (const eo of extOut) {
          const r = normalizeWorkspaceRel(eo.path);
          if (!seenRels.has(r)) {
            seenRels.add(r);
            combined.push(eo);
          }
        }
        mergedOutputs = combined;
      }
    }

    let hierarchy: LiveActivityHierarchy;
    let cardEntries: LiveActivityEntry[];

    const preferManagedSynthesis =
      isRunning && (traces.length > 0 || Boolean(streaming?.thought?.trim()));

    if (!preferManagedSynthesis && matchedHierarchy && matchedHierarchy.phases.length > 0) {
      const isBuiltinIdentity =
        matchedHierarchy.client === 'hi0-builtin' ||
        matchedHierarchy.userId === 'hi0-builtin' ||
        matchedHierarchy.userId === 'admin';
      const cleanAgentName =
        !isBuiltinIdentity && matchedHierarchy.userDisplayName
          ? matchedHierarchy.userDisplayName
          : defaultAgentLabel;
      const livePhaseById = new Map<string, LiveTracePhase>(
        matchedHierarchy.phases.map((p) => [p.id, p]),
      );
      const historicalPhaseBuckets = new Map<string, LiveTracePhase>();
      const sortedSessionEntries = [...matchedEntries].sort((a, b) => a.startedAt - b.startedAt);
      for (const entry of sortedSessionEntries) {
        if (!entry.phaseId) continue;
        if (livePhaseById.has(entry.phaseId)) continue;
        const existing = historicalPhaseBuckets.get(entry.phaseId);
        const entryEnd = entry.finishedAt ?? entry.startedAt + (entry.elapsedMs ?? 0);
        const entryTargets = entry.savedPath ? [entry.savedPath] : [];
        const entryOutputs = entry.workspaceDiff ? [...entry.workspaceDiff] : [];
        if (!existing) {
          historicalPhaseBuckets.set(entry.phaseId, {
            id: entry.phaseId,
            index: historicalPhaseBuckets.size,
            kind: entry.phaseKind ?? 'run',
            title: entry.phaseTitle || entry.summary || entry.tool,
            groupKey: entry.phaseKind ?? entry.tool,
            source: 'coalesced',
            status:
              entry.status === 'error'
                ? 'error'
                : entry.status === 'running'
                  ? 'running'
                  : 'ok',
            startedAt: entry.startedAt,
            finishedAt: entryEnd,
            elapsedMs:
              entry.phaseElapsedMs ?? entry.elapsedMs ?? Math.max(0, entryEnd - entry.startedAt),
            stepCount: 1,
            stepSeqs: [],
            targets: entryTargets,
            outputs: entryOutputs,
            userId: entry.userId || matchedHierarchy.userId || 'hi0-builtin',
            client: entry.client || matchedHierarchy.client || 'hi0-builtin',
          });
        } else {
          existing.stepCount += 1;
          if (entry.status === 'error') existing.status = 'error';
          else if (entry.status === 'running' && existing.status !== 'error') {
            existing.status = 'running';
          }
          if (entry.startedAt < existing.startedAt) existing.startedAt = entry.startedAt;
          if (entry.finishedAt && (!existing.finishedAt || entry.finishedAt > existing.finishedAt)) {
            existing.finishedAt = entry.finishedAt;
          }
          existing.elapsedMs = Math.max(
            existing.elapsedMs,
            entry.phaseElapsedMs ?? Math.max(0, entryEnd - existing.startedAt),
          );
          for (const tgt of entryTargets) {
            if (!existing.targets.includes(tgt)) existing.targets.push(tgt);
          }
          for (const out of entryOutputs) {
            if (!existing.outputs.includes(out)) existing.outputs.push(out);
          }
        }
      }
      const mergedPhases: LiveTracePhase[] = [
        ...Array.from(historicalPhaseBuckets.values()).sort((a, b) => a.startedAt - b.startedAt),
        ...matchedHierarchy.phases,
      ].map((p, idx) => ({ ...p, index: idx }));
      const earliestStartedAt =
        mergedPhases.length > 0
          ? Math.min(
              matchedHierarchy.turnStartedAt || Number.MAX_SAFE_INTEGER,
              mergedPhases[0]!.startedAt || Number.MAX_SAFE_INTEGER,
            )
          : matchedHierarchy.turnStartedAt;
      hierarchy = {
        ...matchedHierarchy,
        userId: matchedHierarchy.userId || 'hi0-builtin',
        userDisplayName: cleanAgentName,
        sessionId: sess.id,
        traceTitle: title,
        turnTitle:
          isRunning && liveStatusHint
            ? liveStatusHint
            : matchedHierarchy.turnTitle || title,
        turnStatus: status,
        turnStartedAt:
          earliestStartedAt !== Number.MAX_SAFE_INTEGER
            ? earliestStartedAt
            : matchedHierarchy.turnStartedAt,
        phases: mergedPhases,
      };
      cardEntries = matchedEntries.map((ent) => {
        if (
          (ent.workspaceDiff && ent.workspaceDiff.length > 0) ||
          ent.savedPath ||
          ent.status === 'error'
        ) {
          return ent;
        }
        const explicitPath = extractWrittenWorkspaceFileFromEntryOrTrace(
          ent.tool,
          ent.inputPreview,
          ent.summary,
          ent.resultPreview || ent.outputTail,
        );
        return explicitPath ? { ...ent, savedPath: explicitPath, workspaceDiff: [explicitPath] } : ent;
      });
    } else {
      const synth = synthesizeManagedHierarchyAndEntries({
        sessionId: sess.id,
        detail,
        traces,
        maxTraceAt,
        streaming,
        liveStatusHint,
        matchedEntries,
        linkedOutputs: mergedOutputs,
        outputsByRel,
        locale,
        title,
        status,
        isRunning,
        defaultAgentLabel,
        thinkingLabel,
        completedStepLabel,
        latestActivityAt,
        nowMs,
      });
      hierarchy = synth.hierarchy;
      cardEntries = synth.entries;
    }

    // Ensure published Artifacts & explicitly presented deliverables ALWAYS lead `mergedOutputs`
    // ahead of raw intermediate `write_file` source files so source modules never crowd out the deliverable.
    const existingOutputRels = new Set(mergedOutputs.map((o) => normalizeWorkspaceRel(o.path)));
    const prioritizedPresentedOutputs: LiveWorkspaceOutput[] = [];
    const extraWrittenOutputs: LiveWorkspaceOutput[] = [];
    const registerWrittenRel = (
      rawPath: string | undefined,
      explicitTitle?: string,
      prioritize = false,
    ) => {
      if (!rawPath) return;
      const rel = normalizeWorkspaceRel(rawPath.replace(/^[+-~?]\s+/, '').trim());
      if (!rel) return;
      if (existingOutputRels.has(rel)) {
        const existing =
          prioritizedPresentedOutputs.find((o) => normalizeWorkspaceRel(o.path) === rel) ??
          mergedOutputs.find((o) => normalizeWorkspaceRel(o.path) === rel) ??
          extraWrittenOutputs.find((o) => normalizeWorkspaceRel(o.path) === rel);
        if (existing && explicitTitle) {
          existing.title = explicitTitle;
        }
        return;
      }
      existingOutputRels.add(rel);
      const hit = outputsByRel.get(rel);
      const item: LiveWorkspaceOutput = hit
        ? explicitTitle
          ? { ...hit, title: explicitTitle }
          : hit
        : {
            name: rel.split('/').pop() || rel,
            path: rel,
            ...(explicitTitle ? { title: explicitTitle } : {}),
            area: rel.startsWith('out/')
              ? 'out'
              : rel.startsWith('downloads/')
                ? 'downloads'
                : 'user',
            size: 0,
            mtimeMs: latestActivityAt,
            isDirectory: false,
            sessionId: sess.id,
          };
      if (prioritize) {
        prioritizedPresentedOutputs.push(item);
      } else {
        extraWrittenOutputs.push(item);
      }
    };
    for (let i = traces.length - 1; i >= 0; i -= 1) {
      for (const presented of extractPresentedDeliverablesFromTrace(traces[i]!)) {
        if (presented.path) {
          registerWrittenRel(presented.path, presented.title, true);
        }
      }
    }
    for (const ent of cardEntries) {
      registerWrittenRel(ent.savedPath);
      for (const diff of ent.workspaceDiff ?? []) {
        registerWrittenRel(diff);
      }
    }
    if (prioritizedPresentedOutputs.length > 0 || extraWrittenOutputs.length > 0) {
      mergedOutputs = [...prioritizedPresentedOutputs, ...mergedOutputs, ...extraWrittenOutputs];
    }

    const lowTitle = title.trim().toLowerCase();
    const lowRawTitle = sess.title.trim().toLowerCase();
    const isScheduledRun =
      scheduledSessionIdSet.has(sess.id) ||
      scheduledTitleSet.has(lowTitle) ||
      scheduledTitleSet.has(lowRawTitle) ||
      scheduledPromptSet.has(lowRawTitle);

    cards.push({
      key: `managed:${sess.id}`,
      sessionId: sess.id,
      traceId: hierarchy.traceId,
      title,
      status,
      iconKind: resolveCardIconKind({
        status,
        isScheduledRun,
        outputs: mergedOutputs,
        phases: hierarchy.phases,
      }),
      isScheduledRun,
      startedAt: hierarchy.turnStartedAt || sess.createdAt || latestActivityAt,
      latestActivityAt,
      hierarchy,
      entries: cardEntries,
      outputs: mergedOutputs,
      pendingQuestion: detail.pendingQuestion ?? sess.pendingQuestion ?? null,
    });
  }

  const seenExternalTraceIds = new Set<string>();
  for (const h of liveHierarchies) {
    if (h.sessionId && knownSessionIds.has(h.sessionId)) continue;
    // Built-in managed agent tool telemetry emits `client: "hi0-builtin"` (often with placeholder
    // `sessionId: "managed"`), which is already represented by the real ManagedSession cards above.
    if (
      sessions.length > 0 &&
      (h.client === 'hi0-builtin' || h.sessionId === 'managed')
    ) {
      continue;
    }
    if (!h.traceId || seenExternalTraceIds.has(h.traceId)) continue;
    seenExternalTraceIds.add(h.traceId);

    const matchedEntries = [...(entriesByTraceId.get(h.traceId) ?? [])].sort(
      (a, b) => a.startedAt - b.startedAt,
    );
    const extOutputs = collectExternalOutputsForHierarchy(h, matchedEntries, outputsByRel);

    let maxEntryAt = 0;
    for (const ent of matchedEntries) {
      const tEnd = ent.finishedAt ?? ent.startedAt ?? 0;
      if (tEnd > maxEntryAt) maxEntryAt = tEnd;
    }
    let maxOutAt = 0;
    for (const out of extOutputs) {
      if ((out.mtimeMs ?? 0) > maxOutAt) maxOutAt = out.mtimeMs ?? 0;
    }
    const latestActivityAt = Math.max(
      (h.turnStartedAt || 0) + (h.turnElapsedMs || 0),
      maxEntryAt,
      maxOutAt,
    );

    const title =
      h.traceTitle?.trim() ||
      h.turnTitle?.trim() ||
      h.phases[h.phases.length - 1]?.title ||
      fallbackUntitled;

    const isBuiltinIdentity =
      h.client === 'hi0-builtin' || h.userId === 'hi0-builtin' || h.userId === 'admin';
    const normalizedHierarchy: LiveActivityHierarchy = {
      ...h,
      traceTitle: title,
      ...(isBuiltinIdentity ? { userDisplayName: defaultAgentLabel } : {}),
    };
    const isScheduledRun = scheduledTitleSet.has(title.trim().toLowerCase());

    cards.push({
      key: `trace:${h.traceId}`,
      sessionId: null,
      traceId: h.traceId,
      title,
      status: h.turnStatus,
      iconKind: resolveCardIconKind({
        status: h.turnStatus,
        isScheduledRun,
        outputs: extOutputs,
        phases: normalizedHierarchy.phases,
      }),
      isScheduledRun,
      startedAt: h.turnStartedAt || latestActivityAt,
      latestActivityAt,
      hierarchy: normalizedHierarchy,
      entries: matchedEntries,
      outputs: extOutputs,
      pendingQuestion: null,
    });
  }

  return cards.sort((a, b) => {
    const aRunning = a.status === 'running';
    const bRunning = b.status === 'running';
    if (aRunning !== bRunning) {
      return aRunning ? -1 : 1;
    }
    return b.latestActivityAt - a.latestActivityAt;
  });
}
