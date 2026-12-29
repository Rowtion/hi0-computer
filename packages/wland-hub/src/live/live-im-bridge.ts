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
 */
export class LiveImBridge {
  private readonly options: LiveImBridgeOptions;
  private readonly delegatedTaskIds = new Set<string>();
  private readonly mirroredMainImMessageIds = new Set<string>();
  private cachedMainSessionId: string | null = null;
  private unsubscribeHost: (() => void) | null = null;

  constructor(options: LiveImBridgeOptions) {
    this.options = options;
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
    if (this.unsubscribeHost) return;
    this.unsubscribeHost = this.options.host.subscribeEvents((ev) => {
      this.handleHostEvent(ev);
    });
  }

  stop(): void {
    if (this.unsubscribeHost) {
      this.unsubscribeHost();
      this.unsubscribeHost = null;
    }
    this.delegatedTaskIds.clear();
    this.mirroredMainImMessageIds.clear();
  }

  private rememberImMessageId(msgId: string | undefined): boolean {
    if (!msgId) return false;
    if (this.mirroredMainImMessageIds.has(msgId)) return true;
    this.mirroredMainImMessageIds.add(msgId);
    if (this.mirroredMainImMessageIds.size > 64) {
      const oldest = this.mirroredMainImMessageIds.values().next().value;
      if (oldest) this.mirroredMainImMessageIds.delete(oldest);
    }
    return false;
  }

  private syncMainImTurnToVoice(
    sessionId: string,
    roleTag: 'IM user' | 'IM assistant',
    rawText: string,
    timestamp: number,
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
      this.options.transport.sendMidSessionInput(notice, 'queue');
    } else {
      // Experimental `gemini-live-duplex-1` fallback (WS only)
      this.options.scheduleLegacySilentContextRefresh?.(roleTag === 'IM assistant' ? 90 : 450);
    }
  }

  private handleHostEvent(ev: ManagedSessionEvent): void {
    if (this.options.isCleanedUp()) return;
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
      if (!this.rememberImMessageId(ev.appendedMessage.id)) {
        const rawImText = ev.appendedMessage.text?.replace(/\s+/g, ' ').trim() ?? '';
        if (rawImText) {
          const roleTag = ev.appendedMessage.role === 'assistant' ? 'IM assistant' : 'IM user';
          this.syncMainImTurnToVoice(ev.sessionId, roleTag, rawImText, ev.timestamp);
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
        if (!this.rememberImMessageId(ev.message?.id)) {
          const rawText = ev.message?.text?.replace(/\s+/g, ' ').trim() ?? '';
          if (rawText) {
            this.syncMainImTurnToVoice(ev.sessionId, 'IM assistant', rawText, ev.timestamp);
          } else if (!this.options.transport.capabilities.supportsMidSessionInput) {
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
        this.options.transport.sendMidSessionInput(
          `[Background task completed: ${taskLabel}] ${summary}`,
          'queue',
        );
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
      if (isDelegated) {
        this.options.onDelegatedTaskTerminal?.(ev.sessionId);
      }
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
        this.options.transport.sendMidSessionInput(
          `[Background task needs your decision: ${taskLabel}] ${summary}`,
          'immediate',
        );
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
        this.options.transport.sendMidSessionInput(
          `[Background task failed: ${taskLabel}] ${summary}`,
          'queue',
        );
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
