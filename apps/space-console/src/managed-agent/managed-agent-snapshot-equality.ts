import type { ManagedDesktopDigestItem } from '@hi0/protocol';
import {
  sortQueuedTasks,
  sortSchedules,
  type ManagedAgentSnapshot,
} from './managed-agent-reducer';
import type {
  ManagedProviderPublicConfig,
  ManagedQueueSnapshot,
  ManagedSessionSummary,
} from './types';

interface SingleFlightSlot {
  run(task: () => Promise<void>): Promise<void>;
  reset(): void;
}

export function createSingleFlightSlot(): SingleFlightSlot {
  let inflight: Promise<void> | null = null;
  return {
    run(task) {
      if (inflight) return inflight;
      const promise = task().finally(() => {
        if (inflight === promise) {
          inflight = null;
        }
      });
      inflight = promise;
      return promise;
    },
    reset() {
      inflight = null;
    },
  };
}

function countDefinedOwnKeys(obj: Record<string, unknown>): number {
  let count = 0;
  for (const key in obj) {
    if (Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined) {
      count += 1;
    }
  }
  return count;
}

function areManagedValuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }

  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i += 1) {
      if (!areManagedValuesEqual(a[i], b[i])) return false;
    }
    return true;
  }

  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  if (countDefinedOwnKeys(objA) !== countDefinedOwnKeys(objB)) {
    return false;
  }
  for (const key in objA) {
    if (!Object.prototype.hasOwnProperty.call(objA, key)) continue;
    const valA = objA[key];
    if (valA === undefined) continue;
    if (!Object.prototype.hasOwnProperty.call(objB, key)) return false;
    if (!areManagedValuesEqual(valA, objB[key])) return false;
  }
  return true;
}

interface ManagedStatusReconcileInput {
  configured: boolean;
  config: ManagedProviderPublicConfig;
  activeSession: ManagedSessionSummary | null;
  mergedSessions: readonly ManagedSessionSummary[];
  runningOrWaitingId: string | null;
  activeId: string | null;
  restoredStageId: string | null;
}

export function reconcileManagedStatusSnapshot(
  prev: ManagedAgentSnapshot,
  input: ManagedStatusReconcileInput,
): ManagedAgentSnapshot {
  const {
    configured,
    config,
    activeSession,
    mergedSessions,
    runningOrWaitingId,
    activeId,
    restoredStageId,
  } = input;

  const candidateSessions = mergedSessions.length > 0 ? mergedSessions : prev.sessions;
  const nextSelectedSessionId =
    prev.selectedSessionId && mergedSessions.some((s) => s.id === prev.selectedSessionId)
      ? prev.selectedSessionId
      : runningOrWaitingId ?? activeId ?? mergedSessions[0]?.id ?? prev.selectedSessionId;
  const nextStageSessionId =
    runningOrWaitingId ??
    (prev.stageSessionId && mergedSessions.some((s) => s.id === prev.stageSessionId)
      ? prev.stageSessionId
      : restoredStageId);

  const configEqual = areManagedValuesEqual(prev.config, config);
  const activeSessionEqual = areManagedValuesEqual(prev.activeSession, activeSession);
  const sessionsEqual =
    candidateSessions === prev.sessions || areManagedValuesEqual(prev.sessions, candidateSessions);

  if (
    prev.loaded &&
    prev.available &&
    prev.configured === configured &&
    configEqual &&
    activeSessionEqual &&
    sessionsEqual &&
    prev.selectedSessionId === nextSelectedSessionId &&
    prev.stageSessionId === nextStageSessionId
  ) {
    return prev;
  }

  return {
    ...prev,
    loaded: true,
    available: true,
    configured,
    config: configEqual ? prev.config : config,
    activeSession: activeSessionEqual ? prev.activeSession : activeSession,
    sessions: sessionsEqual ? prev.sessions : candidateSessions,
    selectedSessionId: nextSelectedSessionId,
    stageSessionId: nextStageSessionId,
  };
}

export function reconcileManagedQueueSnapshot(
  prev: ManagedAgentSnapshot,
  data: Partial<ManagedQueueSnapshot>,
): ManagedAgentSnapshot {
  const nextQueuedTasks = Array.isArray(data.tasks) ? sortQueuedTasks(data.tasks) : prev.queuedTasks;
  const nextSchedules = Array.isArray(data.schedules) ? sortSchedules(data.schedules) : prev.schedules;
  const nextBlockedByHumanLock = Boolean(data.blockedByHumanLock);

  const tasksEqual =
    nextQueuedTasks === prev.queuedTasks ||
    areManagedValuesEqual(prev.queuedTasks, nextQueuedTasks);
  const schedulesEqual =
    nextSchedules === prev.schedules || areManagedValuesEqual(prev.schedules, nextSchedules);

  if (
    tasksEqual &&
    schedulesEqual &&
    prev.queueBlockedByHumanLock === nextBlockedByHumanLock
  ) {
    return prev;
  }

  return {
    ...prev,
    queuedTasks: tasksEqual ? prev.queuedTasks : nextQueuedTasks,
    schedules: schedulesEqual ? prev.schedules : nextSchedules,
    queueBlockedByHumanLock: nextBlockedByHumanLock,
  };
}

export interface ManagedDesktopsResponsePayload {
  ok?: boolean;
  mainSession?: ManagedSessionSummary;
  taskDesktops?: ManagedSessionSummary[];
  externalDesktops?: ManagedDesktopDigestItem[];
}

export function reconcileManagedDesktopsSnapshot(
  prev: ManagedAgentSnapshot,
  data: ManagedDesktopsResponsePayload,
): ManagedAgentSnapshot {
  const mergedById = new Map<string, ManagedSessionSummary>();
  for (const s of prev.sessions) mergedById.set(s.id, s);
  if (data.mainSession) mergedById.set(data.mainSession.id, data.mainSession);
  for (const t of data.taskDesktops ?? []) mergedById.set(t.id, t);

  const nextMainSessionId = data.mainSession?.id ?? prev.mainSessionId;
  const nextExternalDesktops = Array.isArray(data.externalDesktops)
    ? data.externalDesktops
    : prev.externalDesktops;
  const nextSessions = Array.from(mergedById.values()).sort((a, b) => b.updatedAt - a.updatedAt);

  const externalDesktopsEqual =
    nextExternalDesktops === prev.externalDesktops ||
    areManagedValuesEqual(prev.externalDesktops, nextExternalDesktops);
  const sessionsEqual = areManagedValuesEqual(prev.sessions, nextSessions);

  if (
    prev.mainSessionId === nextMainSessionId &&
    externalDesktopsEqual &&
    sessionsEqual
  ) {
    return prev;
  }

  return {
    ...prev,
    mainSessionId: nextMainSessionId,
    externalDesktops: externalDesktopsEqual ? prev.externalDesktops : nextExternalDesktops,
    sessions: sessionsEqual ? prev.sessions : nextSessions,
  };
}
