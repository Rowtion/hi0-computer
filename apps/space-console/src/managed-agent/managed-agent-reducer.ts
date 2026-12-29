import type { ManagedDesktopDigestItem } from '@hi0/protocol';
import { t } from '../i18n';
import { formatSessionTitlePreview } from './managed-agent-sse';
import {
  reconcileOptimisticMessage,
  sharedThreadStateLedger,
} from './thread-state-ledger';
import type {
  ManagedMessage,
  ManagedModelInfo,
  ManagedProviderPreset,
  ManagedProviderPublicConfig,
  ManagedQueuedTask,
  ManagedQueuedTaskStatus,
  ManagedSessionDetail,
  ManagedSessionEvent,
  ManagedSessionStatus,
  ManagedSessionSummary,
  ManagedSidecarStreamEntry,
  ManagedStreamingTurnState,
  ManagedTaskPriority,
  ManagedTaskSchedule,
  ManagedTaskScheduleStatus,
  ManagedToolTrace,
  ManagedTurnHeartbeat,
  ManagedTurnUsage,
} from './types';

export interface ManagedAgentSnapshot {
  loaded: boolean;
  available: boolean;
  configured: boolean;
  config: ManagedProviderPublicConfig;
  presets: readonly ManagedProviderPreset[];
  discoveredModelsByProvider: Readonly<Record<string, readonly ManagedModelInfo[]>>;
  latencyByProvider: Readonly<Record<string, number>>;
  sessions: readonly ManagedSessionSummary[];
  mainSessionId: string | null;
  externalDesktops: readonly ManagedDesktopDigestItem[];
  selectedSessionId: string | null;
  stageSessionId: string | null;
  stageDismissedUpdatedAt: number | null;
  activeSession: ManagedSessionSummary | null;
  sessionDetails: Readonly<Record<string, ManagedSessionDetail>>;
  streamingBySession: Readonly<Record<string, ManagedStreamingTurnState>>;
  heartbeatsBySession: Readonly<Record<string, ManagedTurnHeartbeat>>;
  sidecarBySession: Readonly<Record<string, readonly ManagedSidecarStreamEntry[]>>;
  queuedTasks: readonly ManagedQueuedTask[];
  schedules: readonly ManagedTaskSchedule[];
  queueBlockedByHumanLock: boolean;
  sending: boolean;
  lastError: string | null;
  lastSeq: number;
}

const QUEUE_PRIORITY_RANK: Readonly<Record<ManagedTaskPriority, number>> = {
  URGENT: 0,
  HIGH: 1,
  MEDIUM: 2,
  LOW: 3,
};

const QUEUE_STATUS_RANK: Readonly<Record<ManagedQueuedTaskStatus, number>> = {
  running: 0,
  queued: 1,
  paused: 2,
  completed: 3,
  failed: 4,
  cancelled: 5,
};

export function sortQueuedTasks(list: readonly ManagedQueuedTask[]): ManagedQueuedTask[] {
  return [...list].sort((a, b) => {
    const sr = QUEUE_STATUS_RANK[a.status] - QUEUE_STATUS_RANK[b.status];
    if (sr !== 0) return sr;
    const pr = QUEUE_PRIORITY_RANK[a.priority] - QUEUE_PRIORITY_RANK[b.priority];
    if (pr !== 0) return pr;
    if (a.queuedAt !== b.queuedAt) return a.queuedAt - b.queuedAt;
    return a.createdAt - b.createdAt;
  });
}

export function upsertQueuedTaskList(
  list: readonly ManagedQueuedTask[],
  task: ManagedQueuedTask,
): ManagedQueuedTask[] {
  const next = list.filter((item) => item.id !== task.id);
  next.push(task);
  return sortQueuedTasks(next);
}

export function sortSchedules(list: readonly ManagedTaskSchedule[]): ManagedTaskSchedule[] {
  const rank = (s: ManagedTaskScheduleStatus) => (s === 'active' ? 0 : s === 'paused' ? 1 : 2);
  return [...list].sort((a, b) => {
    const r = rank(a.status) - rank(b.status);
    if (r !== 0) return r;
    if (a.nextRunAt !== null && b.nextRunAt !== null && a.nextRunAt !== b.nextRunAt) {
      return a.nextRunAt - b.nextRunAt;
    }
    return b.createdAt - a.createdAt;
  });
}

export function upsertScheduleList(
  list: readonly ManagedTaskSchedule[],
  schedule: ManagedTaskSchedule,
): ManagedTaskSchedule[] {
  const next = list.filter((item) => item.id !== schedule.id);
  next.push(schedule);
  return sortSchedules(next);
}

export function upsertSessionSummary(
  list: readonly ManagedSessionSummary[],
  summary: ManagedSessionSummary,
): ManagedSessionSummary[] {
  const existingIdx = list.findIndex((s) => s.id === summary.id);
  if (existingIdx >= 0) {
    const prevOk = existingIdx === 0 || list[existingIdx - 1]!.updatedAt >= summary.updatedAt;
    const nextOk =
      existingIdx === list.length - 1 || summary.updatedAt >= list[existingIdx + 1]!.updatedAt;
    if (prevOk && nextOk) {
      const next = list.slice();
      next[existingIdx] = summary;
      return next;
    }
  }
  const filtered = existingIdx >= 0 ? list.filter((s) => s.id !== summary.id) : list;
  const next = [summary, ...filtered];
  return next.sort((a, b) => b.updatedAt - a.updatedAt);
}

function ensureStreamingState(
  prev: ManagedStreamingTurnState | undefined,
  sessionId: string,
  timestamp: number,
): ManagedStreamingTurnState {
  if (prev) return prev;
  return {
    sessionId,
    text: '',
    thought: '',
    tools: [],
    startedAt: timestamp || Date.now(),
    lastError: null,
  };
}

function formatManagedTurnFailureMessage(code?: string, rawError?: string): string {
  const upperCode = (code ?? '').trim().toUpperCase();
  const raw = (rawError ?? '').trim();
  if (
    upperCode === 'CONTENT_BLOCKED' ||
    /blocked by gemini's filters|content_blocked/i.test(raw)
  ) {
    return t('errors.managed.contentBlocked');
  }
  if (
    upperCode === 'CONTEXT_OVERFLOW' ||
    /context limit exceeded|exceeds the maximum number of tokens|request_too_large/i.test(raw)
  ) {
    return t('errors.managed.contextOverflow');
  }
  if (
    upperCode === 'PROVIDER_REFUSED' ||
    /The provider refused a request with \d+ new images?, so fx sent it again/i.test(raw)
  ) {
    return t('errors.managed.providerRefused');
  }
  return raw || 'Turn failed';
}

/**
 * Pure deterministic event reducer for Managed Agent SSE frames.
 */
export function applyManagedEventToSnapshot(
  snap: ManagedAgentSnapshot,
  ev: ManagedSessionEvent,
): ManagedAgentSnapshot {
  if (typeof ev.seq === 'number' && ev.seq > 0 && ev.seq <= snap.lastSeq) {
    return snap;
  }
  const nextSeq = typeof ev.seq === 'number' && ev.seq > snap.lastSeq ? ev.seq : snap.lastSeq;
  const sid = ev.sessionId;
  const ts = ev.timestamp || Date.now();

  const existingSummary =
    snap.sessions.find((s) => s.id === sid) ??
    (snap.activeSession?.id === sid ? snap.activeSession : null);

  const baseSummary: ManagedSessionSummary = existingSummary ?? {
    id: sid,
    agentId: 'default-operator',
    title: '',
    status: 'running',
    provider: snap.config.activeProvider,
    model: snap.config.model,
    createdAt: ts,
    updatedAt: ts,
  };

  let sessions = snap.sessions;
  let mainSessionId = snap.mainSessionId;
  let sessionDetails = snap.sessionDetails;
  let streamingBySession = snap.streamingBySession;
  let heartbeatsBySession = snap.heartbeatsBySession;
  let sidecarBySession = snap.sidecarBySession;
  let queuedTasks = snap.queuedTasks;
  let schedules = snap.schedules;
  let activeSession = snap.activeSession;
  let stageSessionId = snap.stageSessionId;
  let stageDismissedUpdatedAt = snap.stageDismissedUpdatedAt;
  let lastError = snap.lastError;

  const clearSessionHeartbeat = () => {
    if (!heartbeatsBySession[sid]) return;
    const nextHb = { ...heartbeatsBySession };
    delete nextHb[sid];
    heartbeatsBySession = nextHb;
  };

  const patchSummary = (
    patch: Partial<ManagedSessionSummary>,
    options?: { skipDetailClone?: boolean },
  ) => {
    const updated: ManagedSessionSummary = {
      ...baseSummary,
      ...patch,
      updatedAt: Math.max(baseSummary.updatedAt, patch.updatedAt ?? ts),
    };
    sessions = upsertSessionSummary(sessions, updated);
    if (activeSession?.id === sid || updated.status === 'running' || updated.status === 'waiting_question') {
      activeSession = updated;
    }
    const existingDetail = sessionDetails[sid];
    if (existingDetail && !(options?.skipDetailClone && existingDetail.status === updated.status)) {
      sessionDetails = {
        ...sessionDetails,
        [sid]: {
          ...existingDetail,
          ...updated,
          messages: existingDetail.messages,
        },
      };
    }
    return updated;
  };

  const appendMessageToDetail = (msg: ManagedMessage) => {
    const existingDetail = sessionDetails[sid];
    if (!existingDetail) {
      sessionDetails = {
        ...sessionDetails,
        [sid]: {
          ...baseSummary,
          updatedAt: Math.max(baseSummary.updatedAt, msg.createdAt || ts),
          messages: [msg],
        },
      };
      return;
    }
    if (existingDetail.messages.some((m) => m.id === msg.id)) return;
    const nextMessages = reconcileOptimisticMessage(existingDetail.messages, msg);
    // Record live-write watermark on client clock so `requestedAt > lastLiveWriteAt` is clock-domain consistent
    sharedThreadStateLedger.recordLiveWrite(sid);
    sessionDetails = {
      ...sessionDetails,
      [sid]: {
        ...existingDetail,
        updatedAt: Math.max(baseSummary.updatedAt, msg.createdAt || ts),
        messages: nextMessages,
      },
    };
  };

  switch (ev.type) {
    case 'session.updated': {
      const nextStatus = ev.session.status;
      if (nextStatus === 'idle' || nextStatus === 'error' || nextStatus === 'cancelled') {
        clearSessionHeartbeat();
      }
      if (ev.session.sessionKind === 'main') {
        mainSessionId = ev.session.id;
      }
      const updatedSummary = patchSummary(ev.session);
      if (Array.isArray(ev.messages)) {
        sharedThreadStateLedger.recordLiveWrite(sid);
        const existingDetail = sessionDetails[sid];
        sessionDetails = {
          ...sessionDetails,
          [sid]: {
            ...(existingDetail ?? updatedSummary),
            ...updatedSummary,
            messages: ev.messages,
          },
        };
      } else if (ev.appendedMessage) {
        appendMessageToDetail(ev.appendedMessage);
      }
      break;
    }

    case 'turn.started': {
      clearSessionHeartbeat();
      sharedThreadStateLedger.setStreaming(sid, true);
      const promptText = ev.userMessage?.text || '';
      patchSummary({
        status: 'running',
        pendingQuestion: null,
        ...(promptText && (!baseSummary.title || baseSummary.title === 'New Session')
          ? { title: formatSessionTitlePreview(promptText) }
          : {}),
        ...(promptText ? { lastMessagePreview: promptText.slice(0, 140) } : {}),
      });
      if (ev.userMessage) {
        appendMessageToDetail(ev.userMessage);
      }
      streamingBySession = {
        ...streamingBySession,
        [sid]: {
          sessionId: sid,
          text: '',
          thought: '',
          tools: [],
          startedAt: ts,
          lastError: null,
        },
      };
      // Never hijack the user's current focused Virtual Desktop when a background task starts!
      if (!stageSessionId) {
        stageSessionId = sid;
        stageDismissedUpdatedAt = null;
      }
      lastError = null;
      break;
    }

    case 'text.delta': {
      const chunk = ev.delta;
      if (chunk) {
        const cur = ensureStreamingState(streamingBySession[sid], sid, ts);
        const nextText = cur.text + chunk;
        streamingBySession = {
          ...streamingBySession,
          [sid]: { ...cur, text: nextText },
        };
        if (
          !existingSummary ||
          (existingSummary.status !== 'running' && existingSummary.status !== 'waiting_question')
        ) {
          patchSummary(
            {
              status: 'running',
            },
            { skipDetailClone: true },
          );
        }
      }
      break;
    }

    case 'thought.delta': {
      const chunk = ev.delta;
      if (chunk) {
        const cur = ensureStreamingState(streamingBySession[sid], sid, ts);
        const nextThought = cur.thought + chunk;
        // Incrementally scan only the newly appended tail (240 chars) for bold `**Heading**`
        // instead of running regex across the entire growing thought buffer at 60Hz.
        let latestThoughtHeading = cur.latestThoughtHeading ?? '';
        const tail = nextThought.length > 240 ? nextThought.slice(-240) : nextThought;
        const tailHeadings = tail.match(/\*\*([^*\n]{2,80})\*\*/g);
        if (tailHeadings && tailHeadings.length > 0) {
          latestThoughtHeading = tailHeadings[tailHeadings.length - 1]!
            .replace(/^\*\*|\*\*$/g, '')
            .trim();
        } else if (!latestThoughtHeading && nextThought.trim()) {
          latestThoughtHeading = nextThought.trim().slice(0, 64);
        }
        streamingBySession = {
          ...streamingBySession,
          [sid]: {
            ...cur,
            thought: nextThought,
            latestThoughtHeading,
          },
        };
      }
      break;
    }

    case 'tool.started': {
      const cur = ensureStreamingState(streamingBySession[sid], sid, ts);
      const trace: ManagedToolTrace = ev.tool;
      const filteredTools = cur.tools.filter((item) => item.callId !== trace.callId);
      streamingBySession = {
        ...streamingBySession,
        [sid]: { ...cur, tools: [...filteredTools, trace] },
      };
      patchSummary({ status: 'running' });
      break;
    }

    case 'tool.completed': {
      const cur = ensureStreamingState(streamingBySession[sid], sid, ts);
      const incoming = ev.tool;
      const targetCallId = incoming.callId;
      const nextTools = cur.tools.some((item) => item.callId === targetCallId)
        ? cur.tools.map((item) =>
            item.callId === targetCallId
              ? {
                  ...item,
                  ...incoming,
                  endedAt: incoming.endedAt ?? ts,
                  outputPreview: incoming.outputPreview ?? item.outputPreview,
                  isError: incoming.isError ?? item.isError,
                }
              : item,
          )
        : [...cur.tools, incoming];
      streamingBySession = {
        ...streamingBySession,
        [sid]: { ...cur, tools: nextTools },
      };
      if (heartbeatsBySession[sid]?.phase === 'executing_tool') {
        clearSessionHeartbeat();
      }
      break;
    }

    case 'question.asked': {
      patchSummary({
        status: 'waiting_question',
        pendingQuestion: ev.question,
      });
      if (!stageSessionId) {
        stageSessionId = sid;
        stageDismissedUpdatedAt = null;
      }
      break;
    }

    case 'question.answered': {
      patchSummary({
        status: 'running',
        pendingQuestion: null,
      });
      break;
    }

    case 'steer.accepted': {
      if (ev.text) {
        appendMessageToDetail({
          id: ev.messageId ?? `steer_${nextSeq || ts}`,
          sessionId: sid,
          role: 'user',
          text: ev.text,
          mode: ev.queuedAs ?? 'steer',
          createdAt: ts,
        });
      }
      break;
    }

    case 'turn.completed': {
      sharedThreadStateLedger.setStreaming(sid, false);
      const curStream = streamingBySession[sid];
      const finalText = ev.message?.text ?? curStream?.text ?? '';
      const turnUsage = ev.usage ?? ev.message?.usage;
      const turnCostUsd =
        ev.estimatedCostUsd !== undefined
          ? ev.estimatedCostUsd
          : ev.message?.estimatedCostUsd;
      const assistantMsg: ManagedMessage | null = ev.message
        ? {
            ...ev.message,
            ...(turnUsage && !ev.message.usage ? { usage: turnUsage } : {}),
            ...(turnCostUsd !== undefined && ev.message.estimatedCostUsd === undefined
              ? { estimatedCostUsd: turnCostUsd }
              : {}),
          }
        : finalText || (curStream && curStream.tools.length > 0) || turnUsage
          ? {
              id: `asst_${nextSeq || ts}`,
              sessionId: sid,
              role: 'assistant',
              text: finalText,
              thought: curStream?.thought || undefined,
              toolTraces: curStream && curStream.tools.length > 0 ? curStream.tools : undefined,
              ...(turnUsage ? { usage: turnUsage } : {}),
              ...(turnCostUsd !== undefined ? { estimatedCostUsd: turnCostUsd } : {}),
              createdAt: ts,
              stopReason: ev.stopReason,
            }
          : null;
      if (assistantMsg) {
        appendMessageToDetail(assistantMsg);
      }
      const nextStreaming = { ...streamingBySession };
      delete nextStreaming[sid];
      streamingBySession = nextStreaming;
      clearSessionHeartbeat();

      const mergedUsage: ManagedTurnUsage | undefined = turnUsage
        ? {
            inputTokens: (baseSummary.usage?.inputTokens ?? 0) + (turnUsage.inputTokens ?? 0),
            outputTokens: (baseSummary.usage?.outputTokens ?? 0) + (turnUsage.outputTokens ?? 0),
            ...((baseSummary.usage?.cacheReadTokens ?? 0) + (turnUsage.cacheReadTokens ?? 0) > 0
              ? {
                  cacheReadTokens:
                    (baseSummary.usage?.cacheReadTokens ?? 0) + (turnUsage.cacheReadTokens ?? 0),
                }
              : {}),
            ...((baseSummary.usage?.cacheWriteTokens ?? 0) + (turnUsage.cacheWriteTokens ?? 0) > 0
              ? {
                  cacheWriteTokens:
                    (baseSummary.usage?.cacheWriteTokens ?? 0) + (turnUsage.cacheWriteTokens ?? 0),
                }
              : {}),
            ...((baseSummary.usage?.reasoningTokens ?? 0) + (turnUsage.reasoningTokens ?? 0) > 0
              ? {
                  reasoningTokens:
                    (baseSummary.usage?.reasoningTokens ?? 0) + (turnUsage.reasoningTokens ?? 0),
                }
              : {}),
          }
        : undefined;
      const mergedCostUsd =
        typeof turnCostUsd === 'number' && Number.isFinite(turnCostUsd)
          ? Math.round(((baseSummary.estimatedCostUsd ?? 0) + turnCostUsd) * 1_000_000) / 1_000_000
          : undefined;
      const stepsDelta = assistantMsg?.toolTraces
        ? assistantMsg.toolTraces.filter((item) => item.toolName !== 'ask_user_questions').length
        : 0;

      patchSummary({
        status: ev.status ?? 'idle',
        pendingQuestion: null,
        ...(finalText ? { lastMessagePreview: finalText.slice(0, 180) } : {}),
        ...(mergedUsage ? { usage: mergedUsage } : {}),
        ...(mergedCostUsd !== undefined ? { estimatedCostUsd: mergedCostUsd } : {}),
        ...(stepsDelta > 0 ? { stepCount: (baseSummary.stepCount ?? 0) + stepsDelta } : {}),
      });
      stageSessionId = stageSessionId ?? sid;
      break;
    }

    case 'turn.failed': {
      sharedThreadStateLedger.setStreaming(sid, false);
      const errMsg = formatManagedTurnFailureMessage(ev.code, ev.error);
      const isCancelled = Boolean(ev.cancelled) || /cancel|abort/i.test(ev.error || '');
      const nextStatus: ManagedSessionStatus = isCancelled ? 'cancelled' : 'error';
      const curStream = streamingBySession[sid];

      const partialUsage = ev.usage;
      const partialCostUsd = ev.estimatedCostUsd;
      const partialAssistantMsg: ManagedMessage | null =
        curStream && (curStream.text || curStream.thought || curStream.tools.length > 0 || partialUsage)
          ? {
              id: `asst_${nextSeq || ts}`,
              sessionId: sid,
              role: 'assistant',
              text: curStream.text,
              thought: curStream.thought || undefined,
              toolTraces: curStream.tools.length > 0 ? curStream.tools : undefined,
              ...(partialUsage ? { usage: partialUsage } : {}),
              ...(partialCostUsd !== undefined ? { estimatedCostUsd: partialCostUsd } : {}),
              createdAt: ts,
              stopReason: isCancelled ? 'cancelled' : 'error',
            }
          : null;
      if (partialAssistantMsg) {
        appendMessageToDetail(partialAssistantMsg);
      }

      const nextStreaming = { ...streamingBySession };
      delete nextStreaming[sid];
      streamingBySession = nextStreaming;
      clearSessionHeartbeat();
      const mergedUsage: ManagedTurnUsage | undefined = partialUsage
        ? {
            inputTokens: (baseSummary.usage?.inputTokens ?? 0) + (partialUsage.inputTokens ?? 0),
            outputTokens: (baseSummary.usage?.outputTokens ?? 0) + (partialUsage.outputTokens ?? 0),
            ...((baseSummary.usage?.cacheReadTokens ?? 0) + (partialUsage.cacheReadTokens ?? 0) > 0
              ? {
                  cacheReadTokens:
                    (baseSummary.usage?.cacheReadTokens ?? 0) + (partialUsage.cacheReadTokens ?? 0),
                }
              : {}),
            ...((baseSummary.usage?.cacheWriteTokens ?? 0) + (partialUsage.cacheWriteTokens ?? 0) > 0
              ? {
                  cacheWriteTokens:
                    (baseSummary.usage?.cacheWriteTokens ?? 0) +
                    (partialUsage.cacheWriteTokens ?? 0),
                }
              : {}),
            ...((baseSummary.usage?.reasoningTokens ?? 0) + (partialUsage.reasoningTokens ?? 0) > 0
              ? {
                  reasoningTokens:
                    (baseSummary.usage?.reasoningTokens ?? 0) + (partialUsage.reasoningTokens ?? 0),
                }
              : {}),
          }
        : undefined;
      const mergedCostUsd =
        typeof partialCostUsd === 'number' && Number.isFinite(partialCostUsd)
          ? Math.round(((baseSummary.estimatedCostUsd ?? 0) + partialCostUsd) * 1_000_000) /
            1_000_000
          : undefined;

      const stepsDelta = partialAssistantMsg?.toolTraces
        ? partialAssistantMsg.toolTraces.filter((item) => item.toolName !== 'ask_user_questions').length
        : 0;

      patchSummary({
        status: nextStatus,
        pendingQuestion: null,
        ...(!isCancelled
          ? { lastMessagePreview: errMsg.slice(0, 180) }
          : partialAssistantMsg?.text
            ? { lastMessagePreview: partialAssistantMsg.text.slice(0, 180) }
            : {}),
        ...(mergedUsage ? { usage: mergedUsage } : {}),
        ...(mergedCostUsd !== undefined ? { estimatedCostUsd: mergedCostUsd } : {}),
        ...(stepsDelta > 0 ? { stepCount: (baseSummary.stepCount ?? 0) + stepsDelta } : {}),
      });
      if (!isCancelled) {
        lastError = errMsg;
      }
      break;
    }

    case 'turn.heartbeat': {
      heartbeatsBySession = {
        ...heartbeatsBySession,
        [sid]: {
          ...(ev.turnId ? { turnId: ev.turnId } : {}),
          phase: ev.phase,
          elapsedMs: ev.elapsedMs,
          ...(ev.activeToolName ? { activeToolName: ev.activeToolName } : {}),
          ...(ev.detail ? { detail: ev.detail } : {}),
          timestamp: ts,
        },
      };
      break;
    }

    case 'sidecar.started': {
      const prevList = sidecarBySession[sid] ?? [];
      const existingIdx = prevList.findIndex(
        (item) =>
          item.queryId === ev.queryId ||
          (item.queryId.startsWith('local_ask_') &&
            item.status === 'streaming' &&
            item.question === ev.question),
      );
      const nextEntry: ManagedSidecarStreamEntry = {
        queryId: ev.queryId,
        sessionId: sid,
        question: ev.question,
        answer: existingIdx >= 0 ? prevList[existingIdx]!.answer : '',
        status: 'streaming',
        timestamp: ts,
      };
      const nextList =
        existingIdx >= 0
          ? prevList.map((item, idx) => (idx === existingIdx ? nextEntry : item))
          : [...prevList.slice(-7), nextEntry];
      sidecarBySession = {
        ...sidecarBySession,
        [sid]: nextList,
      };
      break;
    }

    case 'sidecar.delta': {
      const prevList = sidecarBySession[sid] ?? [];
      const existingIdx = prevList.findIndex((item) => item.queryId === ev.queryId);
      const nextList =
        existingIdx >= 0
          ? prevList.map((item, idx) =>
              idx === existingIdx
                ? { ...item, answer: item.answer + ev.delta, timestamp: ts }
                : item,
            )
          : [
              ...prevList.slice(-7),
              {
                queryId: ev.queryId,
                sessionId: sid,
                question: '',
                answer: ev.delta,
                status: 'streaming' as const,
                timestamp: ts,
              },
            ];
      sidecarBySession = {
        ...sidecarBySession,
        [sid]: nextList,
      };
      break;
    }

    case 'sidecar.completed': {
      const prevList = sidecarBySession[sid] ?? [];
      const existingIdx = prevList.findIndex(
        (item) =>
          item.queryId === ev.queryId ||
          (item.queryId.startsWith('local_ask_') && item.question === ev.question),
      );
      const baseEntry = existingIdx >= 0 ? prevList[existingIdx]! : null;
      const completedEntry: ManagedSidecarStreamEntry = {
        queryId: ev.queryId,
        sessionId: sid,
        question: ev.question || baseEntry?.question || '',
        answer: ev.answer || baseEntry?.answer || '',
        status: 'completed',
        durationMs: ev.durationMs,
        timestamp: ts,
      };
      const nextList =
        existingIdx >= 0
          ? prevList.map((item, idx) => (idx === existingIdx ? completedEntry : item))
          : [...prevList.slice(-7), completedEntry];
      sidecarBySession = {
        ...sidecarBySession,
        [sid]: nextList,
      };
      break;
    }

    case 'sidecar.failed': {
      const prevList = sidecarBySession[sid] ?? [];
      const existingIdx = prevList.findIndex(
        (item) =>
          item.queryId === ev.queryId ||
          (item.queryId.startsWith('local_ask_') && item.status === 'streaming'),
      );
      const baseEntry = existingIdx >= 0 ? prevList[existingIdx]! : null;
      const failedEntry: ManagedSidecarStreamEntry = {
        queryId: ev.queryId,
        sessionId: sid,
        question: baseEntry?.question ?? '',
        answer: baseEntry?.answer ?? '',
        status: 'failed',
        error: ev.error,
        timestamp: ts,
      };
      const nextList =
        existingIdx >= 0
          ? prevList.map((item, idx) => (idx === existingIdx ? failedEntry : item))
          : [...prevList.slice(-7), failedEntry];
      sidecarBySession = {
        ...sidecarBySession,
        [sid]: nextList,
      };
      break;
    }

    case 'queue.updated': {
      if (ev.deletedTaskId) {
        queuedTasks = queuedTasks.filter((item) => item.id !== ev.deletedTaskId);
      } else if (ev.task) {
        queuedTasks = upsertQueuedTaskList(queuedTasks, ev.task);
      }
      break;
    }

    case 'schedule.updated': {
      if (ev.deletedScheduleId) {
        schedules = schedules.filter((item) => item.id !== ev.deletedScheduleId);
      } else if (ev.schedule) {
        schedules = upsertScheduleList(schedules, ev.schedule);
      }
      break;
    }
  }

  return {
    ...snap,
    sessions,
    mainSessionId,
    sessionDetails,
    streamingBySession,
    heartbeatsBySession,
    sidecarBySession,
    queuedTasks,
    schedules,
    activeSession,
    stageSessionId,
    stageDismissedUpdatedAt,
    lastError,
    lastSeq: nextSeq,
  };
}
