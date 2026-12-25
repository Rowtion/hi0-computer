import { useSyncExternalStore } from 'react';
import { formatActivitySummary } from '../lib/activity-summary';
import { classifyWorkspaceFile } from '../lib/file-types';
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

export type ActivityScheduledCadence = 'hourly' | 'daily' | 'weekly' | 'custom';

export interface ActivityScheduledTaskItem {
  id: string;
  title: string;
  prompt: string;
  cadence: ActivityScheduledCadence;
  scheduleText: string;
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

function normalizeCadence(raw: unknown): ActivityScheduledCadence {
  if (raw === 'hourly' || raw === 'daily' || raw === 'weekly' || raw === 'custom') {
    return raw;
  }
  return 'daily';
}

function parseScheduledTaskList(parsed: unknown): ActivityScheduledTaskItem[] | null {
  if (!Array.isArray(parsed)) return null;
  const clean: ActivityScheduledTaskItem[] = [];
  const seen = new Set<string>();
  for (const entry of parsed.slice(0, 32)) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    const title = typeof rec.title === 'string' ? rec.title.trim() : '';
    const prompt = typeof rec.prompt === 'string' ? rec.prompt.trim() : '';
    if (!id || !title || !prompt || seen.has(id)) continue;
    seen.add(id);
    const cadence = normalizeCadence(rec.cadence);
    const scheduleText =
      typeof rec.scheduleText === 'string' ? rec.scheduleText.trim().slice(0, 600) : '';
    clean.push({
      id,
      title: title.slice(0, 120),
      prompt: prompt.slice(0, 2000),
      cadence,
      scheduleText,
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
    const data = (await res.json()) as { ok?: boolean; tasks?: unknown };
    if (!data?.ok || !Array.isArray(data.tasks)) return;
    serverSchedulesConnected = true;
    const serverTasks = parseScheduledTaskList(data.tasks) ?? [];
    // One-time seamless migration if browser localStorage had pre-existing schedules and Hub store is empty
    if (serverTasks.length === 0 && scheduledSnapshot.length > 0) {
      for (const localItem of [...scheduledSnapshot].reverse()) {
        await hubFetch('/api/managed/schedules', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(localItem),
        }).catch(() => null);
      }
      return;
    }
    applyServerScheduledTasksSnapshot(serverTasks);
  } catch {
    // Hub offline or running in isolated unit test harness
  }
}

function syncScheduleMutationToHub(payload: Record<string, unknown>): void {
  if (!serverSchedulesConnected || typeof window === 'undefined') return;
  void hubFetch('/api/managed/schedules', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
    .then((res) => (res.ok ? res.json() : null))
    .then((data: { ok?: boolean; tasks?: unknown } | null) => {
      if (data?.ok && Array.isArray(data.tasks)) {
        applyServerScheduledTasksSnapshot(data.tasks);
      }
    })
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
  const item: ActivityScheduledTaskItem = {
    id,
    title: cleanTitle,
    prompt: cleanPrompt,
    cadence: input.cadence ?? prev?.cadence ?? 'daily',
    scheduleText:
      input.scheduleText !== undefined
        ? input.scheduleText.trim().slice(0, 600)
        : (prev?.scheduleText ?? ''),
    enabled: input.enabled ?? prev?.enabled ?? true,
    ...(input.lastRunAt !== undefined
      ? { lastRunAt: input.lastRunAt }
      : prev?.lastRunAt
        ? { lastRunAt: prev.lastRunAt }
        : {}),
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
  syncScheduleMutationToHub({ ...item });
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
  syncScheduleMutationToHub({
    action: nextEnabled ? 'resume' : 'pause',
    id: cleanId,
  });
}

export function removeActivityScheduledTask(id: string): void {
  hydrateScheduledTasks();
  const cleanId = id.trim();
  if (!scheduledSnapshot.some((item) => item.id === cleanId)) return;
  scheduledSnapshot = scheduledSnapshot.filter((item) => item.id !== cleanId);
  persistScheduledTasks(scheduledSnapshot);
  emitScheduledChange();
  syncScheduleMutationToHub({ action: 'delete', id: cleanId });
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

export type ActivityStepGlyph =
  | 'thought'
  | 'terminal'
  | 'document'
  | 'search'
  | 'workspace'
  | 'memory';

export interface ActivityDetailStepItem {
  id: string;
  glyph: ActivityStepGlyph;
  text: string;
  timestampMs: number;
  repeatCount: number;
  outputPath?: string;
}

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
  steps: ActivityDetailStepItem[];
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
  thinkingLabel: string;
  completedStepLabel: string;
  nowMs?: number;
}

function cleanOutputTitle(item: LiveWorkspaceOutput): string {
  const explicit = item.title?.trim();
  if (explicit) return explicit;
  return item.name.replace(/^\d{4}-\d{2}-\d{2}-/, '').replace(/\.[^.]+$/, '') || item.name;
}

function resolveLatestTurnTaskTitle(
  detail: ManagedSessionSummary | ManagedSessionDetail,
  linkedOutputs: readonly LiveWorkspaceOutput[],
  fallbackUntitled: string,
): string {
  if ('messages' in detail && Array.isArray(detail.messages)) {
    const userTurns = detail.messages.filter(
      (m) => m.role === 'user' && m.text.trim() && !isTrivialVoiceGreetingTitle(m.text),
    );
    if (userTurns.length >= 2) {
      const latestUser = userTurns[userTurns.length - 1]!;
      const newerDeliverable = linkedOutputs.find(
        (o) => (o.mtimeMs ?? 0) >= latestUser.createdAt - 1_000,
      );
      if (newerDeliverable) {
        return cleanOutputTitle(newerDeliverable);
      }
      const oneLine = latestUser.text.trim().replace(/\s+/g, ' ');
      return oneLine.length > 56 ? `${oneLine.slice(0, 56)}…` : oneLine;
    }
  }
  return resolveTaskDisplayTitle(detail, linkedOutputs, fallbackUntitled);
}

function inferStepGlyphFromTool(toolName: string): ActivityStepGlyph {
  const low = toolName.trim().toLowerCase();
  if (low.includes('memory') || low.includes('recall') || low.includes('profile')) {
    return 'memory';
  }
  if (
    low.includes('search') ||
    low.includes('web_fetch') ||
    low.includes('fetch') ||
    low.includes('browser') ||
    low.includes('navigate') ||
    low.includes('open_url')
  ) {
    return 'search';
  }
  if (
    low.includes('write') ||
    low.includes('edit') ||
    low.includes('read') ||
    low.includes('doc') ||
    low.includes('synthesize_intelligent_ui') ||
    low.includes('intelligent_ui') ||
    low.includes('declare_output')
  ) {
    return 'document';
  }
  if (
    low.includes('drive') ||
    low.includes('connector') ||
    low.includes('github') ||
    low.includes('slack') ||
    low.includes('telegram') ||
    low.includes('files') ||
    low.includes('space')
  ) {
    return 'workspace';
  }
  if (
    low === 'shell' ||
    low === 'shell_exec' ||
    low === 'bash' ||
    low === 'run_command' ||
    low === 'hi0_execute' ||
    low.includes('exec') ||
    low.includes('terminal')
  ) {
    return 'terminal';
  }
  return 'thought';
}

function extractThoughtMilestones(rawThought: string): string[] {
  const lines = rawThought
    .split(/\n+/)
    .map((line) =>
      line
        .replace(/^(?:[-*•]|\d+\.)\s*/, '')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/`([^`]+)`/g, '$1')
        .replace(/\s+/g, ' ')
        .trim(),
    )
    .filter((line) => line.length >= 6);
  if (lines.length === 0) return [];
  const picked: string[] = [];
  for (const line of lines) {
    const clean = line.length > 120 ? `${line.slice(0, 120).trim()}…` : line;
    if (picked[picked.length - 1] !== clean) {
      picked.push(clean);
    }
    if (picked.length >= 3) break;
  }
  return picked;
}

function coalesceTimelineSteps(rawSteps: readonly ActivityDetailStepItem[]): ActivityDetailStepItem[] {
  const out: ActivityDetailStepItem[] = [];
  for (const step of rawSteps) {
    const cleanText = step.text.trim();
    if (!cleanText) continue;
    const prev = out[out.length - 1];
    if (
      prev &&
      prev.glyph === step.glyph &&
      prev.text === cleanText &&
      !prev.outputPath &&
      !step.outputPath
    ) {
      out[out.length - 1] = {
        ...prev,
        repeatCount: prev.repeatCount + step.repeatCount,
        timestampMs: Math.max(prev.timestampMs, step.timestampMs),
      };
    } else {
      out.push({ ...step, text: cleanText });
    }
  }
  return out;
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

function buildStepsForManagedSession(opts: {
  sessionId: string;
  detail: ManagedSessionSummary | ManagedSessionDetail;
  streaming: ManagedStreamingTurnState | null;
  heartbeat: ManagedTurnHeartbeat | null;
  matchedEntries: readonly LiveActivityEntry[];
  matchedHierarchy: LiveActivityHierarchy | null;
  linkedOutputs: readonly LiveWorkspaceOutput[];
  outputsByRel: ReadonlyMap<string, LiveWorkspaceOutput>;
  locale: 'zh-Hans' | 'en';
  isRunning: boolean;
  thinkingLabel: string;
  completedStepLabel: string;
  fallbackAtMs: number;
}): ActivityDetailStepItem[] {
  const {
    sessionId,
    detail,
    streaming,
    heartbeat,
    matchedEntries,
    matchedHierarchy,
    linkedOutputs,
    outputsByRel,
    locale,
    isRunning,
    thinkingLabel,
    completedStepLabel,
    fallbackAtMs,
  } = opts;

  const rawSteps: ActivityDetailStepItem[] = [];

  if ('messages' in detail && Array.isArray(detail.messages)) {
    for (const msg of detail.messages) {
      if (msg.role !== 'assistant') continue;
      if (msg.thought?.trim()) {
        const milestones = extractThoughtMilestones(msg.thought);
        milestones.forEach((mText, mIdx) => {
          rawSteps.push({
            id: `${msg.id}:thought:${mIdx}`,
            glyph: 'thought',
            text: mText,
            timestampMs: msg.createdAt || fallbackAtMs,
            repeatCount: 1,
          });
        });
      }
      for (let tIdx = 0; tIdx < (msg.toolTraces?.length ?? 0); tIdx += 1) {
        const tr = msg.toolTraces![tIdx]!;
        const parsed = parseManagedToolTrace(tr, outputsByRel, locale);
        const stepLabel = parsed.summary
          ? `${parsed.actionLabel} · ${parsed.summary}`
          : parsed.actionLabel || tr.toolName;
        const firstOutput = parsed.producedOutputs[0];
        rawSteps.push({
          id: `${msg.id}:tool:${tr.callId || tIdx}`,
          glyph: inferStepGlyphFromTool(tr.toolName),
          text: stepLabel,
          timestampMs: tr.endedAt || tr.startedAt || msg.createdAt || fallbackAtMs,
          repeatCount: 1,
          ...(firstOutput ? { outputPath: normalizeWorkspaceRel(firstOutput.path) } : {}),
        });
      }
    }
  }

  if (streaming) {
    if (streaming.thought.trim()) {
      const milestones = extractThoughtMilestones(streaming.thought);
      milestones.forEach((mText, mIdx) => {
        rawSteps.push({
          id: `${sessionId}:stream-thought:${mIdx}`,
          glyph: 'thought',
          text: mText,
          timestampMs: streaming.startedAt || fallbackAtMs,
          repeatCount: 1,
        });
      });
    }
    for (let tIdx = 0; tIdx < streaming.tools.length; tIdx += 1) {
      const tr = streaming.tools[tIdx]!;
      const parsed = parseManagedToolTrace(tr, outputsByRel, locale);
      const stepLabel = parsed.summary
        ? `${parsed.actionLabel} · ${parsed.summary}`
        : parsed.actionLabel || tr.toolName;
      const firstOutput = parsed.producedOutputs[0];
      rawSteps.push({
        id: `${sessionId}:stream-tool:${tr.callId || tIdx}`,
        glyph: inferStepGlyphFromTool(tr.toolName),
        text: stepLabel,
        timestampMs: tr.endedAt || tr.startedAt || streaming.startedAt || fallbackAtMs,
        repeatCount: 1,
        ...(firstOutput ? { outputPath: normalizeWorkspaceRel(firstOutput.path) } : {}),
      });
    }
  }

  if (rawSteps.length === 0 && matchedEntries.length > 0) {
    const sortedEntries = [...matchedEntries].sort((a, b) => a.startedAt - b.startedAt);
    for (const ent of sortedEntries) {
      rawSteps.push({
        id: `ent:${ent.actionId}`,
        glyph: inferStepGlyphFromTool(ent.tool),
        text: ent.phaseTitle?.trim() || formatActivitySummary(ent, locale),
        timestampMs: ent.finishedAt || ent.startedAt || fallbackAtMs,
        repeatCount: 1,
        ...(ent.savedPath ? { outputPath: normalizeWorkspaceRel(ent.savedPath) } : {}),
      });
    }
  }

  if (rawSteps.length === 0 && matchedHierarchy && matchedHierarchy.phases.length > 0) {
    for (const phase of matchedHierarchy.phases) {
      rawSteps.push({
        id: `phase:${phase.id}`,
        glyph:
          phase.kind === 'search' || phase.kind === 'browse'
            ? 'search'
            : phase.kind === 'edit' || phase.kind === 'read'
              ? 'document'
              : phase.kind === 'run' || phase.kind === 'test'
                ? 'terminal'
                : 'thought',
        text: phase.title,
        timestampMs: phase.finishedAt || phase.startedAt || fallbackAtMs,
        repeatCount: Math.max(1, phase.stepCount || 1),
      });
    }
  }

  const seenStepOutputRels = new Set<string>();
  for (const step of rawSteps) {
    if (step.outputPath) {
      seenStepOutputRels.add(step.outputPath);
    }
  }
  for (const outItem of linkedOutputs) {
    const rel = normalizeWorkspaceRel(outItem.path);
    if (!seenStepOutputRels.has(rel)) {
      seenStepOutputRels.add(rel);
      rawSteps.push({
        id: `${sessionId}:out:${rel}`,
        glyph: 'document',
        text: cleanOutputTitle(outItem),
        timestampMs: outItem.mtimeMs || fallbackAtMs,
        repeatCount: 1,
        outputPath: rel,
      });
    }
  }

  if (rawSteps.length === 0) {
    if (isRunning) {
      const hint =
        heartbeat?.detail?.trim() ||
        heartbeat?.activeToolName?.trim() ||
        thinkingLabel;
      rawSteps.push({
        id: `${sessionId}:running`,
        glyph: 'thought',
        text: hint,
        timestampMs: fallbackAtMs,
        repeatCount: 1,
      });
    } else {
      const preview = detail.lastMessagePreview
        ?.replace(/[*_`#>]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      rawSteps.push({
        id: `${sessionId}:done`,
        glyph: 'thought',
        text:
          preview && preview.length > 0
            ? preview.length > 140
              ? `${preview.slice(0, 140).trim()}…`
              : preview
            : completedStepLabel,
        timestampMs: fallbackAtMs,
        repeatCount: 1,
      });
    }
  }

  return coalesceTimelineSteps(rawSteps);
}

function resolveCardIconKind(opts: {
  status: ActivityTaskCardItem['status'];
  isScheduledRun: boolean;
  outputs: readonly LiveWorkspaceOutput[];
  steps: readonly ActivityDetailStepItem[];
}): ActivityCardIconKind {
  if (opts.status === 'running') return 'running';
  if (opts.status === 'error') return 'error';
  if (opts.outputs.length > 0) {
    const primary = opts.outputs[0]!;
    const cls = classifyWorkspaceFile(primary.name);
    if (
      cls.deliverableKind === 'doc' ||
      cls.deliverableKind === 'code' ||
      cls.deliverableKind === 'data' ||
      cls.deliverableKind === 'web'
    ) {
      return 'document';
    }
  }
  if (opts.isScheduledRun) {
    const hasSearch = opts.steps.some((s) => s.glyph === 'search');
    return hasSearch ? 'search' : 'check';
  }
  return 'check';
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

    const traces = collectManagedTraces(detail, streaming);
    const hasHierarchyWork = Boolean(
      matchedHierarchy && (matchedHierarchy.phases.length > 0 || matchedHierarchy.stepCount > 0),
    );
    const substantive =
      isRunning ||
      traces.length > 0 ||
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

    let matchedEntries: readonly LiveActivityEntry[];
    if (matchedHierarchy?.traceId) {
      const byTrace = entriesByTraceId.get(matchedHierarchy.traceId) ?? [];
      const bySess = entriesBySessionId.get(sess.id) ?? [];
      if (byTrace.length === 0) {
        matchedEntries = bySess;
      } else if (bySess.length === 0) {
        matchedEntries = byTrace;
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
      matchedEntries = entriesBySessionId.get(sess.id) ?? [];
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

    const lowTitle = title.trim().toLowerCase();
    const lowRawTitle = sess.title.trim().toLowerCase();
    const isScheduledRun =
      scheduledSessionIdSet.has(sess.id) ||
      scheduledTitleSet.has(lowTitle) ||
      scheduledTitleSet.has(lowRawTitle) ||
      scheduledPromptSet.has(lowRawTitle);

    const steps = buildStepsForManagedSession({
      sessionId: sess.id,
      detail,
      streaming,
      heartbeat,
      matchedEntries,
      matchedHierarchy,
      linkedOutputs: mergedOutputs,
      outputsByRel,
      locale,
      isRunning,
      thinkingLabel,
      completedStepLabel,
      fallbackAtMs: latestActivityAt || nowMs,
    });

    cards.push({
      key: `managed:${sess.id}`,
      sessionId: sess.id,
      traceId: matchedHierarchy?.traceId ?? `managed-trace:${sess.id}`,
      title,
      status,
      iconKind: resolveCardIconKind({
        status,
        isScheduledRun,
        outputs: mergedOutputs,
        steps,
      }),
      isScheduledRun,
      startedAt: matchedHierarchy?.turnStartedAt || sess.createdAt || latestActivityAt,
      latestActivityAt,
      steps,
      outputs: mergedOutputs,
      pendingQuestion: detail.pendingQuestion ?? sess.pendingQuestion ?? null,
    });
  }

  const seenExternalTraceIds = new Set<string>();
  for (const h of liveHierarchies) {
    if (h.sessionId && knownSessionIds.has(h.sessionId)) continue;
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

    const rawSteps: ActivityDetailStepItem[] =
      matchedEntries.length > 0
        ? matchedEntries.map((ent) => ({
            id: `ext-ent:${ent.actionId}`,
            glyph: inferStepGlyphFromTool(ent.tool),
            text: ent.phaseTitle?.trim() || formatActivitySummary(ent, locale),
            timestampMs: ent.finishedAt || ent.startedAt || latestActivityAt || nowMs,
            repeatCount: 1,
            ...(ent.savedPath ? { outputPath: normalizeWorkspaceRel(ent.savedPath) } : {}),
          }))
        : h.phases.map((phase) => ({
            id: `ext-phase:${phase.id}`,
            glyph:
              phase.kind === 'search' || phase.kind === 'browse'
                ? 'search'
                : phase.kind === 'edit' || phase.kind === 'read'
                  ? 'document'
                  : phase.kind === 'run' || phase.kind === 'test'
                    ? 'terminal'
                    : 'thought',
            text: phase.title,
            timestampMs: phase.finishedAt || phase.startedAt || latestActivityAt || nowMs,
            repeatCount: Math.max(1, phase.stepCount || 1),
          }));

    const steps = coalesceTimelineSteps(rawSteps);
    const isScheduledRun = scheduledTitleSet.has(title.trim().toLowerCase());

    cards.push({
      key: `trace:${h.traceId}`,
      sessionId: h.sessionId ?? null,
      traceId: h.traceId,
      title,
      status: h.turnStatus,
      iconKind: resolveCardIconKind({
        status: h.turnStatus,
        isScheduledRun,
        outputs: extOutputs,
        steps,
      }),
      isScheduledRun,
      startedAt: h.turnStartedAt || latestActivityAt,
      latestActivityAt,
      steps,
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
