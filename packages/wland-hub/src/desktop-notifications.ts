import {
  categoryForNotificationKind,
  DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES,
  type DesktopNotificationEvent,
  type DesktopNotificationEventKind,
  type DesktopNotificationPreferences,
  type DesktopNotificationTargetView,
} from '@hi0/protocol';
import { redactSecretText } from './redaction.js';
import { emitShellNotification, type ShellNotifyCommand } from './shell-wake.js';

export const MAX_INDIVIDUAL_NOTIFICATIONS_PER_WINDOW = 3;
export const NOTIFICATION_BURST_WINDOW_MS = 10_000;
const DEFAULT_DEDUPE_TTL_MS = 5 * 60_000;
const MAX_DEDUPE_ENTRIES = 512;
const DEFAULT_ROLLUP_COALESCE_MS = 200;
const MAX_TITLE_CHARS = 80;
const MAX_BODY_CHARS = 140;
const MAX_SESSION_LABEL_CHARS = 48;

export interface DesktopNotificationInput {
  id: string;
  kind: DesktopNotificationEventKind;
  sessionId?: string;
  sessionTitle?: string;
  approvalId?: string;
  folderName?: string;
  clientName?: string;
  targetView?: DesktopNotificationTargetView;
  timestamp?: number;
}

export interface DesktopFocusState {
  focused: boolean;
  sessionId: string | null;
  updatedAt: number;
}

export interface DesktopNotificationDispatcherOptions {
  getPreferences: () => DesktopNotificationPreferences;
  writeShellCommand?: (line: string) => void;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  burstWindowMs?: number;
  maxIndividualPerWindow?: number;
  dedupeTtlMs?: number;
  rollupCoalesceMs?: number;
}

/**
 * Strip control characters, collapse whitespace, redact secrets, and truncate
 * so OS lock-screen banners never leak sensitive prompt text, tokens, or file contents.
 */
export function sanitizeNotificationLabel(raw: string | undefined | null, maxChars: number): string {
  if (typeof raw !== 'string') return '';
  const collapsed = raw
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!collapsed) return '';
  const redacted = redactSecretText(collapsed).trim();
  if (!redacted) return '';
  if (redacted.length <= maxChars) return redacted;
  return `${redacted.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function buildSafeNotificationCopy(input: DesktopNotificationInput): {
  title: string;
  body: string;
  targetView: DesktopNotificationTargetView;
} {
  const safeSession = sanitizeNotificationLabel(input.sessionTitle, MAX_SESSION_LABEL_CHARS);
  const safeFolder = sanitizeNotificationLabel(input.folderName, MAX_SESSION_LABEL_CHARS);
  const safeClient = sanitizeNotificationLabel(input.clientName, 32);

  switch (input.kind) {
    case 'task_completed':
      return {
        title: sanitizeNotificationLabel('Task completed', MAX_TITLE_CHARS),
        body: sanitizeNotificationLabel(
          safeSession ? `${safeSession} finished.` : 'A background task finished.',
          MAX_BODY_CHARS,
        ),
        targetView: input.targetView ?? 'session',
      };
    case 'task_failed':
      return {
        title: sanitizeNotificationLabel('Task failed', MAX_TITLE_CHARS),
        body: sanitizeNotificationLabel(
          safeSession ? `${safeSession} encountered an error.` : 'A background task failed.',
          MAX_BODY_CHARS,
        ),
        targetView: input.targetView ?? 'session',
      };
    case 'budget_stopped':
      return {
        title: sanitizeNotificationLabel('Budget limit reached', MAX_TITLE_CHARS),
        body: sanitizeNotificationLabel(
          safeSession
            ? `${safeSession} paused at its budget limit.`
            : 'A task paused because it reached its budget limit.',
          MAX_BODY_CHARS,
        ),
        targetView: input.targetView ?? 'session',
      };
    case 'awaiting_human':
      return {
        title: sanitizeNotificationLabel('Human input needed', MAX_TITLE_CHARS),
        body: sanitizeNotificationLabel(
          safeSession
            ? `${safeSession} is waiting for your input.`
            : 'Hi0 is waiting for your input to continue.',
          MAX_BODY_CHARS,
        ),
        targetView: input.targetView ?? (input.sessionId ? 'session' : 'approval'),
      };
    case 'folder_approval':
      return {
        title: sanitizeNotificationLabel('Folder access requested', MAX_TITLE_CHARS),
        body: sanitizeNotificationLabel(
          safeFolder
            ? `${safeClient || 'An agent'} requested access to ${safeFolder}.`
            : 'An agent requested host folder access.',
          MAX_BODY_CHARS,
        ),
        targetView: input.targetView ?? 'folder_approval',
      };
  }
}

export class DesktopNotificationDispatcher {
  private readonly getPreferences: () => DesktopNotificationPreferences;
  private readonly writeShellCommand?: (line: string) => void;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly now: () => number;
  private readonly burstWindowMs: number;
  private readonly maxIndividualPerWindow: number;
  private readonly dedupeTtlMs: number;
  private readonly rollupCoalesceMs: number;

  private readonly seenIds = new Map<string, number>();
  private readonly recentIndividualTimestamps: number[] = [];
  private readonly subscribers = new Set<(ev: DesktopNotificationEvent) => void>();

  private focusState: DesktopFocusState = {
    focused: false,
    sessionId: null,
    updatedAt: 0,
  };

  private rollupSentInWindow = false;
  private pendingRollupCount = 0;
  private pendingRollupLastEvent: DesktopNotificationEvent | null = null;
  private rollupTimer: ReturnType<typeof setTimeout> | null = null;
  private rollupSeq = 0;

  constructor(options: DesktopNotificationDispatcherOptions) {
    this.getPreferences = options.getPreferences;
    this.writeShellCommand = options.writeShellCommand;
    this.env = options.env;
    this.now = options.now ?? (() => Date.now());
    this.burstWindowMs = options.burstWindowMs ?? NOTIFICATION_BURST_WINDOW_MS;
    this.maxIndividualPerWindow =
      options.maxIndividualPerWindow ?? MAX_INDIVIDUAL_NOTIFICATIONS_PER_WINDOW;
    this.dedupeTtlMs = options.dedupeTtlMs ?? DEFAULT_DEDUPE_TTL_MS;
    this.rollupCoalesceMs = options.rollupCoalesceMs ?? DEFAULT_ROLLUP_COALESCE_MS;
  }

  updateFocusState(next: { focused: boolean; sessionId?: string | null }): void {
    this.focusState = {
      focused: Boolean(next.focused),
      sessionId:
        typeof next.sessionId === 'string' && next.sessionId.trim()
          ? next.sessionId.trim()
          : null,
      updatedAt: this.now(),
    };
  }

  getFocusState(): DesktopFocusState {
    return { ...this.focusState };
  }

  subscribe(listener: (ev: DesktopNotificationEvent) => void): () => void {
    this.subscribers.add(listener);
    return () => {
      this.subscribers.delete(listener);
    };
  }

  private pruneState(currentMs: number): void {
    const dedupeCutoff = currentMs - this.dedupeTtlMs;
    for (const [id, seenAt] of this.seenIds) {
      if (seenAt < dedupeCutoff) {
        this.seenIds.delete(id);
      }
    }
    while (this.seenIds.size > MAX_DEDUPE_ENTRIES) {
      const oldestKey = this.seenIds.keys().next().value;
      if (oldestKey === undefined) break;
      this.seenIds.delete(oldestKey);
    }

    const burstCutoff = currentMs - this.burstWindowMs;
    while (
      this.recentIndividualTimestamps.length > 0 &&
      this.recentIndividualTimestamps[0]! < burstCutoff
    ) {
      this.recentIndividualTimestamps.shift();
    }
    if (this.recentIndividualTimestamps.length < this.maxIndividualPerWindow) {
      this.rollupSentInWindow = false;
    }
  }

  private isSuppressedByFocus(ev: DesktopNotificationEvent): boolean {
    if (!this.focusState.focused) return false;
    if (ev.targetView === 'approval' || ev.targetView === 'folder_approval') {
      return true;
    }
    if (ev.sessionId && this.focusState.sessionId && ev.sessionId === this.focusState.sessionId) {
      return true;
    }
    return false;
  }

  private emitToConsumers(ev: DesktopNotificationEvent): void {
    const shellCmd: ShellNotifyCommand = {
      action: 'notify',
      id: ev.id,
      kind: ev.kind,
      title: ev.title,
      body: ev.body,
      ...(ev.sessionId ? { sessionId: ev.sessionId } : {}),
      ...(ev.approvalId ? { approvalId: ev.approvalId } : {}),
      ...(ev.targetView ? { targetView: ev.targetView } : {}),
      timestamp: ev.timestamp,
      ...(ev.isRollup ? { isRollup: true } : {}),
      ...(ev.rollupCount !== undefined ? { rollupCount: ev.rollupCount } : {}),
    };
    emitShellNotification(shellCmd, {
      write: this.writeShellCommand,
      env: this.env,
    });
    for (const listener of this.subscribers) {
      try {
        listener(ev);
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  flushPendingRollup(): DesktopNotificationEvent | null {
    if (this.rollupTimer) {
      clearTimeout(this.rollupTimer);
      this.rollupTimer = null;
    }
    const count = this.pendingRollupCount;
    const last = this.pendingRollupLastEvent;
    this.pendingRollupCount = 0;
    this.pendingRollupLastEvent = null;
    if (count <= 0 || !last || this.rollupSentInWindow) {
      return null;
    }
    this.rollupSentInWindow = true;
    this.rollupSeq += 1;
    const ts = this.now();
    const rollupEvent: DesktopNotificationEvent = {
      id: `rollup:${ts}:${this.rollupSeq}`,
      kind: last.kind,
      category: last.category,
      title: 'Hi0 Computer',
      body:
        count === 1
          ? '1 more update waiting in Hi0.'
          : `${count} more updates waiting in Hi0.`,
      ...(last.sessionId ? { sessionId: last.sessionId } : {}),
      ...(last.approvalId ? { approvalId: last.approvalId } : {}),
      ...(last.targetView ? { targetView: last.targetView } : {}),
      timestamp: ts,
      isRollup: true,
      rollupCount: count,
    };
    this.emitToConsumers(rollupEvent);
    return rollupEvent;
  }

  dispatch(input: DesktopNotificationInput): {
    status: 'dispatched' | 'queued_rollup' | 'suppressed_preferences' | 'suppressed_focus' | 'deduplicated' | 'suppressed_burst';
    event?: DesktopNotificationEvent;
  } {
    const id = input.id.trim();
    if (!id) {
      return { status: 'deduplicated' };
    }
    const currentMs = input.timestamp ?? this.now();
    this.pruneState(currentMs);

    if (this.seenIds.has(id)) {
      return { status: 'deduplicated' };
    }

    const prefs = this.getPreferences() ?? DEFAULT_DESKTOP_NOTIFICATION_PREFERENCES;
    const category = categoryForNotificationKind(input.kind);
    if (!prefs.enabled || !prefs[category]) {
      return { status: 'suppressed_preferences' };
    }

    const { title, body, targetView } = buildSafeNotificationCopy(input);
    const event: DesktopNotificationEvent = {
      id,
      kind: input.kind,
      category,
      title,
      body,
      ...(input.sessionId?.trim() ? { sessionId: input.sessionId.trim() } : {}),
      ...(input.approvalId?.trim() ? { approvalId: input.approvalId.trim() } : {}),
      targetView,
      timestamp: currentMs,
    };

    if (this.isSuppressedByFocus(event)) {
      return { status: 'suppressed_focus' };
    }

    this.seenIds.set(id, currentMs);

    if (this.recentIndividualTimestamps.length < this.maxIndividualPerWindow) {
      this.recentIndividualTimestamps.push(currentMs);
      this.emitToConsumers(event);
      return { status: 'dispatched', event };
    }

    if (this.rollupSentInWindow) {
      return { status: 'suppressed_burst' };
    }

    this.pendingRollupCount += 1;
    this.pendingRollupLastEvent = event;
    if (this.rollupCoalesceMs <= 0) {
      const rollup = this.flushPendingRollup();
      return rollup ? { status: 'dispatched', event: rollup } : { status: 'suppressed_burst' };
    }
    if (!this.rollupTimer) {
      this.rollupTimer = setTimeout(() => {
        this.flushPendingRollup();
      }, this.rollupCoalesceMs);
      this.rollupTimer.unref?.();
    }
    return { status: 'queued_rollup' };
  }

  close(): void {
    if (this.rollupTimer) {
      clearTimeout(this.rollupTimer);
      this.rollupTimer = null;
    }
    this.pendingRollupCount = 0;
    this.pendingRollupLastEvent = null;
    this.subscribers.clear();
  }
}
