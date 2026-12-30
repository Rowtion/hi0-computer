import type { ManagedSessionEvent } from '@hi0/protocol';
import type { GeminiLiveWorkerMilestone, LiveMidSessionInputMode } from '@hi0/managed-agent';
import { redactSecretText } from '../redaction.js';

interface LiveImBridgeTransportLike {
  readonly connected: boolean;
  readonly capabilities: {
    readonly supportsMidSessionInput: boolean;
  };
  sendMidSessionInput(text: string, mode?: LiveMidSessionInputMode): boolean;
  notifySystemEvent(text: string, options?: { immediate?: boolean }): boolean;
  pushWorkerMilestone(milestone: GeminiLiveWorkerMilestone): void;
}

interface LiveImBridgeHostLike {
  getOrCreateMainSession(): { id: string; sessionKind?: string };
  getSession(sessionId: string): { id: string; sessionKind?: string; title?: string } | null | undefined;
  getSessionSummary?(sessionId: string): { id: string; sessionKind?: string; title?: string } | null | undefined;
  subscribeEvents(listener: (ev: ManagedSessionEvent) => void): () => void;
  appendLiveMessage?(
    sessionId: string,
    input: {
      role: 'user' | 'assistant' | 'system';
      text: string;
      titleHint?: string;
      channel?: 'voice' | 'text';
      linkedSessionId?: string;
    },
  ): unknown;
}

const DEFAULT_MAX_PENDING_INPUTS = 32;
const DEFAULT_PENDING_QUEUE_TTL_MS = 5 * 60_000;

interface PendingMidSessionInput {
  readonly text: string;
  readonly mode: LiveMidSessionInputMode;
  readonly enqueuedAt: number;
  readonly dedupKey?: string;
  readonly imMessageId?: string;
  readonly triggerModelReply?: boolean;
}

export interface LiveImBridgeOptions {
  host: LiveImBridgeHostLike;
  transport: LiveImBridgeTransportLike;
  getActiveSessionId: () => string;
  isBootstrapMode: () => boolean;
  isCleanedUp: () => boolean;
  onAllowedModelReplyTrigger?: () => void;
  onMilestoneClientEvent?: (payload: {
    sessionId: string;
    kind: 'turn.completed' | 'turn.failed' | 'question.asked';
    summary: string;
    timestamp: number;
  }) => void;
  /** Legacy make-before-break scheduler ONLY used when experimental `gemini-live-duplex-1` is active. */
  scheduleLegacySilentContextRefresh?: (delayMs: number) => void;
  onDelegatedTaskTerminal?: (taskSessionId: string) => void;
  /** Maximum number of unsent mid-session notices retained across reconnects (default: 32). */
  maxPendingInputs?: number;
  /** TTL in ms for non-urgent `queue` notices waiting for reconnect (default: 5 minutes). */
  pendingQueueTtlMs?: number;
  /** Optional clock override for deterministic tests. */
  now?: () => number;
}

/**
 * Unified `main` Main Timeline Bridge:
 * 1. Anchors Live voice & IM strictly on `mainSession.id`, tracking spawned Task Desktops
 *    in `delegatedTaskIds` WITHOUT hijacking Live voice's `activeSessionId`.
 * 2. Mirrors non-voice IM turns on `main` straight into `gemini-live-1` via native
 *    `sendMidSessionInput(..., 'queue')` (< 100ms, 0 reconnects, WebRTC & WS identical).
 * 3. Surfaces delegated background task completions, failures, and approval questions
 *    back into `main` AND into the live voice mouth (`mode: 'immediate'` for `question.asked`,
 *    `mode: 'queue'` for `turn.completed`/`turn.failed`).
 * 4. Buffers rejected mid-session inputs in a bounded priority replay queue when the
 *    transport is reconnecting or switching voices, and replays them on `audio.ready`.
 */
export class LiveImBridge {
  private readonly options: LiveImBridgeOptions;
  private readonly maxPendingInputs: number;
  private readonly pendingQueueTtlMs: number;
  private readonly now: () => number;
  private readonly delegatedTaskIds = new Set<string>();
  private readonly mirroredMainImMessageIds = new Set<string>();
  private readonly pendingImmediate: PendingMidSessionInput[] = [];
  private readonly pendingQueue: PendingMidSessionInput[] = [];
  private readonly queuedDedupKeys = new Set<string>();
  private cachedMainSessionId: string | null = null;
  private unsubscribeHost: (() => void) | null = null;
  private stopped = false;

  constructor(options: LiveImBridgeOptions) {
    this.options = options;
    this.maxPendingInputs = Math.max(
      1,
      Math.floor(options.maxPendingInputs ?? DEFAULT_MAX_PENDING_INPUTS),
    );
    this.pendingQueueTtlMs = Math.max(
      0,
      Math.floor(options.pendingQueueTtlMs ?? DEFAULT_PENDING_QUEUE_TTL_MS),
    );
    this.now = options.now ?? Date.now;
  }

  private resolveMainSessionId(): string {
    if (this.cachedMainSessionId) {
      return this.cachedMainSessionId;
    }
    const id = this.options.host.getOrCreateMainSession().id;
    this.cachedMainSessionId = id;
    return id;
  }

  registerDelegatedTask(taskSessionId: string): void {
    const clean = taskSessionId.trim();
    if (!clean) return;
    this.delegatedTaskIds.add(clean);
  }

  hasDelegatedTask(taskSessionId: string): boolean {
    return this.delegatedTaskIds.has(taskSessionId);
  }

  getDelegatedTaskIds(): readonly string[] {
    return [...this.delegatedTaskIds];
  }

  start(): void {
    this.stopped = false;
    if (this.unsubscribeHost) return;
    this.unsubscribeHost = this.options.host.subscribeEvents((ev) => {
      this.handleHostEvent(ev);
    });
  }

  stop(): void {
    this.stopped = true;
    if (this.unsubscribeHost) {
      this.unsubscribeHost();
      this.unsubscribeHost = null;
    }
    this.delegatedTaskIds.clear();
    this.mirroredMainImMessageIds.clear();
    this.pendingImmediate.length = 0;
    this.pendingQueue.length = 0;
    this.queuedDedupKeys.clear();
  }

  flushPendingInputs(): number {
    if (
      this.stopped ||
      this.options.isCleanedUp() ||
      this.options.isBootstrapMode() ||
      !this.options.transport.capabilities.supportsMidSessionInput
    ) {
      return 0;
    }

    this.pruneExpiredPendingQueue(this.now());

    let flushed = 0;
    const drainTier = (tier: PendingMidSessionInput[]): boolean => {
      while (tier.length > 0) {
        if (
          this.stopped ||
          this.options.isCleanedUp() ||
          this.options.isBootstrapMode()
        ) {
          return false;
        }
        const next = tier[0]!;
        const sent = this.options.transport.sendMidSessionInput(next.text, next.mode);
        if (!sent) {
          return false;
        }
        tier.shift();
        if (next.dedupKey) {
          this.queuedDedupKeys.delete(next.dedupKey);
        }
        if (next.imMessageId) {
          this.markImMessageDelivered(next.imMessageId);
        }
        if (next.triggerModelReply) {
          this.options.onAllowedModelReplyTrigger?.();
        }
        flushed += 1;
      }
      return true;
    };

    if (!drainTier(this.pendingImmediate)) {
      return flushed;
    }
    drainTier(this.pendingQueue);
    return flushed;
  }

  private hasSeenOrQueuedImMessageId(msgId: string | undefined): boolean {
    if (!msgId) return false;
    return this.mirroredMainImMessageIds.has(msgId) || this.queuedDedupKeys.has(`im:${msgId}`);
  }

  private markImMessageDelivered(msgId: string | undefined): void {
    if (!msgId || this.mirroredMainImMessageIds.has(msgId)) return;
    this.mirroredMainImMessageIds.add(msgId);
    if (this.mirroredMainImMessageIds.size > 64) {
      const oldest = this.mirroredMainImMessageIds.values().next().value;
      if (oldest) this.mirroredMainImMessageIds.delete(oldest);
    }
  }

  private pruneExpiredPendingQueue(nowMs: number): void {
    if (this.pendingQueue.length === 0) return;
    let writeIdx = 0;
    for (let i = 0; i < this.pendingQueue.length; i += 1) {
      const item = this.pendingQueue[i]!;
      if (nowMs - item.enqueuedAt > this.pendingQueueTtlMs) {
        if (item.dedupKey) {
          this.queuedDedupKeys.delete(item.dedupKey);
        }
      } else {
        this.pendingQueue[writeIdx] = item;
        writeIdx += 1;
      }
    }
    this.pendingQueue.length = writeIdx;
  }

  private enqueuePendingInput(item: PendingMidSessionInput): void {
    if (this.stopped || this.options.isCleanedUp()) return;
    this.pruneExpiredPendingQueue(item.enqueuedAt);

    if (item.dedupKey && this.queuedDedupKeys.has(item.dedupKey)) {
      return;
    }

    const totalPending = this.pendingImmediate.length + this.pendingQueue.length;
    if (totalPending >= this.maxPendingInputs) {
      if (this.pendingQueue.length > 0) {
        const evicted = this.pendingQueue.shift();
        if (evicted?.dedupKey) {
          this.queuedDedupKeys.delete(evicted.dedupKey);
        }
      } else if (item.mode === 'queue') {
        // Protect urgent `immediate` prompts from eviction by non-urgent notices
        return;
      } else {
        const evicted = this.pendingImmediate.shift();
        if (evicted?.dedupKey) {
          this.queuedDedupKeys.delete(evicted.dedupKey);
        }
      }
    }

    if (item.mode === 'immediate') {
      this.pendingImmediate.push(item);
    } else {
      this.pendingQueue.push(item);
    }
    if (item.dedupKey) {
      this.queuedDedupKeys.add(item.dedupKey);
    }
  }

  private sendOrQueueMidSessionInput(input: {
    text: string;
    mode: LiveMidSessionInputMode;
    dedupKey?: string;
    imMessageId?: string;
    triggerModelReply?: boolean;
  }): boolean {
    if (this.stopped || this.options.isCleanedUp()) return false;
    const sent = this.options.transport.sendMidSessionInput(input.text, input.mode);
    if (sent) {
      if (input.imMessageId) {
        this.markImMessageDelivered(input.imMessageId);
      }
      return true;
    }
    this.enqueuePendingInput({
      text: input.text,
      mode: input.mode,
      enqueuedAt: this.now(),
      dedupKey: input.dedupKey,
      imMessageId: input.imMessageId,
      triggerModelReply: input.triggerModelReply,
    });
    return false;
  }

  private syncMainImTurnToVoice(
    sessionId: string,
    roleTag: 'IM user' | 'IM assistant',
    rawText: string,
    timestamp: number,
    msgId?: string,
  ): void {
    const clean = redactSecretText(rawText).replace(/\s+/g, ' ').trim().slice(0, 260);
    if (!clean) return;
    const notice = `[${roleTag}] ${clean}`;

    this.options.transport.pushWorkerMilestone({
      kind: 'tool.completed',
      sessionId,
      summary: notice,
      timestamp,
    });

    if (this.options.transport.capabilities.supportsMidSessionInput) {
      // Native `gemini-live-1` path: direct mid-session `input (mode: 'queue')` across WebRTC & WS, 0 reconnects!
      this.sendOrQueueMidSessionInput({
        text: notice,
        mode: 'queue',
        dedupKey: msgId ? `im:${msgId}` : undefined,
        imMessageId: msgId,
      });
    } else {
      // Experimental `gemini-live-duplex-1` fallback (WS only)
      this.markImMessageDelivered(msgId);
      this.options.scheduleLegacySilentContextRefresh?.(roleTag === 'IM assistant' ? 90 : 450);
    }
  }

  private handleHostEvent(ev: ManagedSessionEvent): void {
    if (this.stopped || this.options.isCleanedUp()) return;
    const bootstrapMode = this.options.isBootstrapMode();

    // 1. Voice <-> Text continuity: mirror non-voice IM turns on `main` into Live voice
    if (
      !bootstrapMode &&
      ev.type === 'session.updated' &&
      ev.session?.sessionKind === 'main' &&
      ev.appendedMessage &&
      ev.appendedMessage.channel !== 'voice' &&
      (ev.appendedMessage.role === 'user' || ev.appendedMessage.role === 'assistant')
    ) {
      const msgId = ev.appendedMessage.id;
      if (!this.hasSeenOrQueuedImMessageId(msgId)) {
        const rawImText = ev.appendedMessage.text?.replace(/\s+/g, ' ').trim() ?? '';
        if (rawImText) {
          const roleTag = ev.appendedMessage.role === 'assistant' ? 'IM assistant' : 'IM user';
          this.syncMainImTurnToVoice(ev.sessionId, roleTag, rawImText, ev.timestamp, msgId);
        }
      }
    }

    const getSessMeta = (id: string) =>
      this.options.host.getSessionSummary
        ? this.options.host.getSessionSummary(id)
        : this.options.host.getSession(id);

    let completedSessionMeta: ReturnType<typeof getSessMeta> | undefined;
    let hasCompletedSessionMeta = false;
    if (ev.type === 'turn.completed' && !bootstrapMode && ev.message?.channel !== 'voice') {
      completedSessionMeta = getSessMeta(ev.sessionId);
      hasCompletedSessionMeta = true;
      if (completedSessionMeta?.sessionKind === 'main') {
        const msgId = ev.message?.id;
        if (!this.hasSeenOrQueuedImMessageId(msgId)) {
          const rawText = ev.message?.text?.replace(/\s+/g, ' ').trim() ?? '';
          if (rawText) {
            this.syncMainImTurnToVoice(ev.sessionId, 'IM assistant', rawText, ev.timestamp, msgId);
          } else if (!this.options.transport.capabilities.supportsMidSessionInput) {
            this.markImMessageDelivered(msgId);
            this.options.scheduleLegacySilentContextRefresh?.(90);
          }
        }
      }
    }

    if (
      ev.type !== 'turn.completed' &&
      ev.type !== 'question.asked' &&
      ev.type !== 'turn.failed'
    ) {
      return;
    }

    // 2. Delegated background Task Desktop milestones & active-session worker events
    const isDelegated = this.delegatedTaskIds.has(ev.sessionId);
    const activeSessionId = this.options.getActiveSessionId();
    const isActiveSession = ev.sessionId === activeSessionId;
    if (!isDelegated && !isActiveSession) {
      return;
    }

    const taskSession = hasCompletedSessionMeta
      ? completedSessionMeta
      : getSessMeta(ev.sessionId);
    const taskLabel = taskSession?.title ? `"${redactSecretText(taskSession.title).slice(0, 48)}"` : 'Background task';

    if (ev.type === 'turn.completed') {
      if (isDelegated) {
        this.delegatedTaskIds.delete(ev.sessionId);
        this.options.onDelegatedTaskTerminal?.(ev.sessionId);
      }
      this.options.onAllowedModelReplyTrigger?.();
      const rawText = ev.message?.text?.replace(/\s+/g, ' ').trim() ?? '';
      const summary = redactSecretText(rawText || 'Background task completed.').slice(0, 260);

      // Note: `ManagedAgentHost.onTurnFinished` already mirrors the completed Task Desktop's
      // assistant reply (`linkedSessionId: ev.sessionId, channel: 'text'`) into `main` so we
      // avoid appending a duplicate `[Task completed ...]` system bubble here.

      this.options.transport.pushWorkerMilestone({
        kind: 'turn.completed',
        sessionId: ev.sessionId,
        summary,
        timestamp: ev.timestamp,
      });
      if (this.options.transport.capabilities.supportsMidSessionInput && isDelegated) {
        this.sendOrQueueMidSessionInput({
          text: `[Background task completed: ${taskLabel}] ${summary}`,
          mode: 'queue',
          dedupKey: ev.message?.id ? `task-completed:${ev.sessionId}:${ev.message.id}` : undefined,
          triggerModelReply: true,
        });
      }
      this.options.onMilestoneClientEvent?.({
        sessionId: ev.sessionId,
        kind: 'turn.completed',
        summary,
        timestamp: ev.timestamp,
      });
      return;
    }

    if (ev.type === 'question.asked') {
      this.options.onAllowedModelReplyTrigger?.();
      const firstPrompt = ev.question?.questions?.[0]?.question ?? 'Worker needs confirmation.';
      const summary = redactSecretText(firstPrompt).slice(0, 260);

      const mainSessionId = isDelegated ? this.resolveMainSessionId() : '';
      if (isDelegated && mainSessionId && ev.sessionId !== mainSessionId) {
        try {
          this.options.host.appendLiveMessage?.(mainSessionId, {
            role: 'system',
            text: `[Task needs approval · ${taskLabel}] ${summary}`,
            linkedSessionId: ev.sessionId,
          });
        } catch {
          // Non-fatal
        }
      }

      this.options.transport.pushWorkerMilestone({
        kind: 'question.asked',
        sessionId: ev.sessionId,
        summary,
        timestamp: ev.timestamp,
      });
      if (this.options.transport.capabilities.supportsMidSessionInput) {
        // Urgent approval question -> immediate mode so Live voice alerts the user promptly!
        this.sendOrQueueMidSessionInput({
          text: `[Background task needs your decision: ${taskLabel}] ${summary}`,
          mode: 'immediate',
          dedupKey: ev.question?.requestId
            ? `question:${ev.sessionId}:${ev.question.requestId}`
            : undefined,
          triggerModelReply: true,
        });
      }
      this.options.onMilestoneClientEvent?.({
        sessionId: ev.sessionId,
        kind: 'question.asked',
        summary,
        timestamp: ev.timestamp,
      });
      return;
    }

    if (ev.type === 'turn.failed') {
      if (isDelegated) {
        this.delegatedTaskIds.delete(ev.sessionId);
        this.options.onDelegatedTaskTerminal?.(ev.sessionId);
      }
      this.options.onAllowedModelReplyTrigger?.();
      const summary = redactSecretText(ev.error || 'Background task failed.').slice(0, 260);

      const mainSessionId = isDelegated ? this.resolveMainSessionId() : '';
      if (isDelegated && mainSessionId && ev.sessionId !== mainSessionId) {
        try {
          this.options.host.appendLiveMessage?.(mainSessionId, {
            role: 'system',
            text: `[Task failed · ${taskLabel}] ${summary}`,
            linkedSessionId: ev.sessionId,
          });
        } catch {
          // Non-fatal
        }
      }

      this.options.transport.pushWorkerMilestone({
        kind: 'turn.failed',
        sessionId: ev.sessionId,
        summary,
        timestamp: ev.timestamp,
      });
      if (this.options.transport.capabilities.supportsMidSessionInput && isDelegated) {
        this.sendOrQueueMidSessionInput({
          text: `[Background task failed: ${taskLabel}] ${summary}`,
          mode: 'queue',
          triggerModelReply: true,
        });
      }
      this.options.onMilestoneClientEvent?.({
        sessionId: ev.sessionId,
        kind: 'turn.failed',
        summary,
        timestamp: ev.timestamp,
      });
    }
  }
}
