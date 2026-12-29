/**
 * Alma ThreadStateLedger — Deterministic IM / Voice Thread State Reconciliation (Phase 2.3)
 *
 * Guarantees four production invariants for live streaming threads (`useManagedAgent` + `Hi0ImPanel`):
 *  1. Polling or cached server snapshots NEVER overwrite an actively streaming turn's status or
 *     in-flight messages (`streamingSessionIds`).
 *  2. Message deletions in a polled snapshot are ONLY honored when either an explicit `tombstone`
 *     exists for that message ID OR `requestedAt > lastLiveWriteAt` (the server request was issued
 *     strictly after the latest live SSE/optimistic write settled).
 *  3. Optimistic rows (`local_user_*` / `local_steer_*`) carry a stable `optimisticId` onto their
 *     reconciled server message so React keys (`getStableMessageRowKey(msg) = optimisticId ?? id`)
 *     never unmount/remount DOM nodes on confirmation.
 *  4. Session resets emit explicit `{ reason: 'reset' }` broadcasts so downstream turn-end listeners
 *     (notifications, sound cues, auto-scroll hooks) never misfire on a reset.
 */

import type { ManagedMessage, ManagedSessionDetail } from '@hi0/protocol';

export interface LedgerManagedMessage extends ManagedMessage {
  optimisticId?: string;
}

export interface ThreadResetBroadcast {
  type: 'thread.reset';
  sessionId: string | null;
  reason: 'reset';
  timestamp: number;
}

interface ReconcileSnapshotOptions {
  /** Timestamp (ms) when the snapshot request was initiated on the client. */
  requestedAt?: number;
  /** Origin of the incoming snapshot. */
  source?: 'poll' | 'cache' | 'live';
  /** Whether this session currently has an active in-flight streaming turn. */
  isStreaming?: boolean;
  /** Explicit message IDs intentionally deleted by the user/server. */
  tombstones?: ReadonlySet<string>;
  /** Latest timestamp (ms) of a live SSE or optimistic write on this session. */
  lastLiveWriteAt?: number;
}

/**
 * Returns the React row key for a thread message (`optimisticId ?? id`),
 * preventing DOM unmount/remount jitter when `local_user_*` confirms to a server message ID.
 */
export function getStableMessageRowKey(msg: Pick<LedgerManagedMessage, 'id' | 'optimisticId'>): string {
  return msg.optimisticId && msg.optimisticId.trim() ? msg.optimisticId : msg.id;
}

/**
 * Attaches an incoming confirmed message to an existing message list while preserving any
 * matched optimistic message's `optimisticId` as the stable React key.
 */
export function reconcileOptimisticMessage(
  existingMessages: readonly LedgerManagedMessage[],
  incoming: ManagedMessage,
): LedgerManagedMessage[] {
  if (existingMessages.some((m) => m.id === incoming.id)) {
    return existingMessages as LedgerManagedMessage[];
  }
  const trimmedIncoming = incoming.text.trim();
  const incomingImageCount = incoming.imageCount ?? 0;
  const optimisticIdx =
    incoming.role === 'user' && !incoming.id.startsWith('local_')
      ? existingMessages.findIndex(
          (m) =>
            (m.id.startsWith('local_user_') || m.id.startsWith('local_steer_')) &&
            m.role === 'user' &&
            m.text.trim() === trimmedIncoming &&
            (m.imageCount ?? 0) === incomingImageCount,
        )
      : -1;
  if (optimisticIdx >= 0) {
    const matched = existingMessages[optimisticIdx]!;
    const stableKey = matched.optimisticId ?? matched.id;
    const confirmed: LedgerManagedMessage = { ...incoming, optimisticId: stableKey };
    return existingMessages.map((m, idx) => (idx === optimisticIdx ? confirmed : m));
  }
  return [...existingMessages, incoming];
}

/**
 * Pure snapshot reconciliation implementing Alma ThreadStateLedger rules.
 */
function reconcileThreadSnapshot(
  prevDetail: ManagedSessionDetail | undefined,
  serverDetail: ManagedSessionDetail,
  options: ReconcileSnapshotOptions = {},
): ManagedSessionDetail {
  if (!prevDetail) return serverDetail;

  const source = options.source ?? 'poll';
  const isStreaming = options.isStreaming === true;
  const tombstones = options.tombstones;
  const lastLiveWriteAt = options.lastLiveWriteAt ?? 0;
  const requestedAt = options.requestedAt ?? 0;

  // Carry forward `optimisticId` from previously-reconciled or pending local user messages
  const prevOptimisticByServerId = new Map<string, string>();
  const prevLocalBySignature = new Map<string, string>();
  const userMessageSig = (m: Pick<ManagedMessage, 'text' | 'imageCount'>): string =>
    `${m.text.trim()}\u0000${m.imageCount ?? 0}`;
  for (const raw of prevDetail.messages as readonly LedgerManagedMessage[]) {
    if (raw.optimisticId) {
      prevOptimisticByServerId.set(raw.id, raw.optimisticId);
    }
    if (
      (raw.id.startsWith('local_user_') || raw.id.startsWith('local_steer_')) &&
      raw.role === 'user'
    ) {
      prevLocalBySignature.set(userMessageSig(raw), raw.optimisticId ?? raw.id);
    }
  }

  const normalizedServerMessages: LedgerManagedMessage[] = serverDetail.messages
    .filter((m) => !tombstones?.has(m.id))
    .map((m) => {
      const carryId =
        prevOptimisticByServerId.get(m.id) ??
        (m.role === 'user' ? prevLocalBySignature.get(userMessageSig(m)) : undefined);
      return carryId ? { ...m, optimisticId: carryId } : m;
    });

  const serverIds = new Set(normalizedServerMessages.map((m) => m.id));
  // Rule 2: A polled/cached snapshot may ONLY delete a previously-known live message when
  // either an explicit tombstone exists OR `requestedAt > lastLiveWriteAt` (and not streaming).
  const allowSnapshotDeletion =
    !isStreaming && source !== 'cache' && requestedAt > 0 && lastLiveWriteAt > 0 && requestedAt > lastLiveWriteAt;

  const preservedLiveMessages = (prevDetail.messages as readonly LedgerManagedMessage[]).filter(
    (m) => {
      if (tombstones?.has(m.id)) return false;
      if (m.id.startsWith('local_')) return false;
      if (serverIds.has(m.id)) return false;
      return !allowSnapshotDeletion;
    },
  );

  // Preserve in-flight optimistic user messages not yet mirrored by serverDetail
  const pendingLocal = (prevDetail.messages as readonly LedgerManagedMessage[]).filter(
    (m) =>
      !tombstones?.has(m.id) &&
      (m.id.startsWith('local_user_') || m.id.startsWith('local_steer_')) &&
      m.role === 'user' &&
      !normalizedServerMessages.some(
        (sm) =>
          sm.role === 'user' &&
          sm.text.trim() === m.text.trim() &&
          (sm.imageCount ?? 0) === (m.imageCount ?? 0),
      ),
  );

  const mergedMessages =
    preservedLiveMessages.length > 0 || pendingLocal.length > 0
      ? [...normalizedServerMessages, ...preservedLiveMessages, ...pendingLocal].sort(
          (a, b) => (a.createdAt || 0) - (b.createdAt || 0),
        )
      : normalizedServerMessages;

  // Rule 1: Polling/cache snapshots MUST NOT overwrite an actively streaming turn's running status
  const protectActiveStreamStatus = isStreaming && (source === 'poll' || source === 'cache');
  const prevIsTerminal =
    prevDetail.status === 'idle' ||
    prevDetail.status === 'error' ||
    prevDetail.status === 'cancelled';
  const keepPrevTerminal =
    !protectActiveStreamStatus &&
    prevIsTerminal &&
    serverDetail.status === 'running' &&
    prevDetail.updatedAt >= serverDetail.updatedAt &&
    preservedLiveMessages.length > 0;

  return {
    ...serverDetail,
    ...(protectActiveStreamStatus
      ? { status: prevDetail.status }
      : keepPrevTerminal
        ? { status: prevDetail.status, updatedAt: prevDetail.updatedAt }
        : {}),
    updatedAt: Math.max(serverDetail.updatedAt || 0, prevDetail.updatedAt || 0),
    messages: mergedMessages,
  };
}

/**
 * Stateful ThreadStateLedger coordinating per-session live-write watermarks,
 * active streaming guards, explicit tombstones, and tagged reset broadcasts.
 */
export class ThreadStateLedger {
  private readonly lastLiveWriteAtBySession = new Map<string, number>();
  private readonly streamingSessions = new Set<string>();
  private readonly tombstonesBySession = new Map<string, Set<string>>();
  private readonly resetListeners = new Set<(ev: ThreadResetBroadcast) => void>();

  recordLiveWrite(sessionId: string, nowMs = Date.now()): void {
    const prev = this.lastLiveWriteAtBySession.get(sessionId) ?? 0;
    this.lastLiveWriteAtBySession.set(sessionId, Math.max(prev, nowMs));
  }

  getLastLiveWriteAt(sessionId: string): number {
    return this.lastLiveWriteAtBySession.get(sessionId) ?? 0;
  }

  setStreaming(sessionId: string, streaming: boolean, nowMs = Date.now()): void {
    if (streaming) {
      this.streamingSessions.add(sessionId);
      this.recordLiveWrite(sessionId, nowMs);
    } else {
      this.streamingSessions.delete(sessionId);
    }
  }

  isStreaming(sessionId: string): boolean {
    return this.streamingSessions.has(sessionId);
  }

  tombstoneMessage(sessionId: string, messageId: string): void {
    let set = this.tombstonesBySession.get(sessionId);
    if (!set) {
      set = new Set<string>();
      this.tombstonesBySession.set(sessionId, set);
    }
    set.add(messageId);
  }

  reconcile(
    prevDetail: ManagedSessionDetail | undefined,
    serverDetail: ManagedSessionDetail,
    options?: { requestedAt?: number; source?: 'poll' | 'cache' | 'live' },
  ): ManagedSessionDetail {
    const sid = serverDetail.id;
    return reconcileThreadSnapshot(prevDetail, serverDetail, {
      requestedAt: options?.requestedAt,
      source: options?.source,
      isStreaming: this.streamingSessions.has(sid),
      tombstones: this.tombstonesBySession.get(sid),
      lastLiveWriteAt: this.lastLiveWriteAtBySession.get(sid) ?? 0,
    });
  }

  /**
   * Emits a reset event tagged strictly with `reason: 'reset'` so downstream turn-end
   * handlers can ignore reset transitions cleanly without misfiring completion side effects.
   */
  broadcastReset(sessionId: string | null = null, nowMs = Date.now()): ThreadResetBroadcast {
    if (sessionId) {
      this.streamingSessions.delete(sessionId);
      this.lastLiveWriteAtBySession.delete(sessionId);
      this.tombstonesBySession.delete(sessionId);
    } else {
      this.streamingSessions.clear();
      this.lastLiveWriteAtBySession.clear();
      this.tombstonesBySession.clear();
    }
    const ev: ThreadResetBroadcast = {
      type: 'thread.reset',
      sessionId,
      reason: 'reset',
      timestamp: nowMs,
    };
    for (const listener of this.resetListeners) {
      listener(ev);
    }
    return ev;
  }

  onReset(listener: (ev: ThreadResetBroadcast) => void): () => void {
    this.resetListeners.add(listener);
    return () => {
      this.resetListeners.delete(listener);
    };
  }
}

export const sharedThreadStateLedger = new ThreadStateLedger();
