import type { ManagedInputImage } from '@hi0/managed-agent';
import type {
  ManagedMessage,
  ManagedProviderId,
  ManagedToolScreenshot,
  ManagedToolTrace,
} from '@hi0/protocol';

const DEFAULT_MAX_PENDING_SCREENSHOTS = 128;
const DEFAULT_MAX_QUEUED_TASK_IMAGES = 32;

export interface InflightTurnAccumulator {
  assistantMsgId: string;
  provider?: ManagedProviderId;
  model?: string;
  text: string;
  thought: string;
  toolTraces: ManagedToolTrace[];
  toolByCallId: Map<string, ManagedToolTrace>;
}

export interface ManagedTurnStateRegistryOptions {
  /** Maximum number of staged tool screenshot entries retained in FIFO order (default: 128). */
  maxPendingScreenshots?: number;
  /** Maximum number of queued task image batches retained in FIFO order (default: 32). */
  maxQueuedTaskImages?: number;
}

export interface ReleaseSessionResult {
  wasActive: boolean;
  hasRemainingActiveTurns: boolean;
}

export interface FinishTurnResult {
  accumulator: InflightTurnAccumulator | undefined;
  hasRemainingActiveTurns: boolean;
}

export interface ManagedTurnStateStats {
  activeTurnIds: number;
  activeTurnSessions: number;
  inflightTurns: number;
  pendingScreenshotsByCallId: number;
  persistedUserMessages: number;
  queuedTaskImagesById: number;
}

function normalizePositiveLimit(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(1, Math.floor(value));
}

function addToSessionIndex(index: Map<string, Set<string>>, sessionId: string, itemId: string): void {
  let set = index.get(sessionId);
  if (!set) {
    set = new Set<string>();
    index.set(sessionId, set);
  }
  set.add(itemId);
}

function removeFromSessionIndex(
  index: Map<string, Set<string>>,
  sessionId: string,
  itemId: string,
): void {
  const set = index.get(sessionId);
  if (!set) return;
  set.delete(itemId);
  if (set.size === 0) {
    index.delete(sessionId);
  }
}

/**
 * Session-indexed registry for all in-memory managed turn state in `createDurableManagedAgentBackend`.
 *
 * Centralizes `activeTurnIds`, `activeTurnSessions`, `inflightTurns`, `pendingScreenshotsByCallId`,
 * `persistedUserMessages`, and `queuedTaskImagesById` behind atomic lifecycle transitions so
 * cancellations, failures, deletions, and shutdown cannot leave orphaned turn state behind.
 */
export class ManagedTurnStateRegistry {
  private readonly maxPendingScreenshots: number;
  private readonly maxQueuedTaskImages: number;

  private readonly activeTurnIds = new Set<string>();
  private readonly activeTurnSessions = new Set<string>();
  private readonly inflightTurns = new Map<string, InflightTurnAccumulator>();
  private readonly turnIdsBySession = new Map<string, Set<string>>();
  private readonly turnSessionByTurnId = new Map<string, string>();

  private readonly pendingScreenshotsByCallId = new Map<
    string,
    { sessionId: string; screenshots: ManagedToolScreenshot[] }
  >();
  private readonly screenshotCallIdsBySession = new Map<string, Set<string>>();

  private readonly persistedUserMessages = new Map<string, ManagedMessage>();
  private readonly userMessageSessionById = new Map<string, string>();
  private readonly userMessageIdsBySession = new Map<string, Set<string>>();

  private readonly queuedTaskImagesById = new Map<string, ManagedInputImage[]>();

  constructor(options: ManagedTurnStateRegistryOptions = {}) {
    this.maxPendingScreenshots = normalizePositiveLimit(
      options.maxPendingScreenshots,
      DEFAULT_MAX_PENDING_SCREENSHOTS,
    );
    this.maxQueuedTaskImages = normalizePositiveLimit(
      options.maxQueuedTaskImages,
      DEFAULT_MAX_QUEUED_TASK_IMAGES,
    );
  }

  /** Marks a session as having an active turn before `turn.started` is emitted by the driver. */
  beginSessionTurn(sessionId: string): void {
    this.activeTurnSessions.add(sessionId);
  }

  /** Registers an active turn and initializes its in-flight streaming accumulator. */
  startTurn(
    sessionId: string,
    turnId: string,
    init: {
      assistantMsgId: string;
      provider?: ManagedProviderId;
      model?: string;
    },
  ): InflightTurnAccumulator {
    const previousSession = this.turnSessionByTurnId.get(turnId);
    if (previousSession && previousSession !== sessionId) {
      removeFromSessionIndex(this.turnIdsBySession, previousSession, turnId);
    }
    this.activeTurnIds.add(turnId);
    this.activeTurnSessions.add(sessionId);
    this.turnSessionByTurnId.set(turnId, sessionId);
    addToSessionIndex(this.turnIdsBySession, sessionId, turnId);

    const accumulator: InflightTurnAccumulator = {
      assistantMsgId: init.assistantMsgId,
      ...(init.provider !== undefined ? { provider: init.provider } : {}),
      ...(init.model !== undefined ? { model: init.model } : {}),
      text: '',
      thought: '',
      toolTraces: [],
      toolByCallId: new Map(),
    };
    this.inflightTurns.set(turnId, accumulator);
    return accumulator;
  }

  getInflightTurn(turnId: string): InflightTurnAccumulator | undefined {
    return this.inflightTurns.get(turnId);
  }

  /**
   * Completes or fails a turn, returning its accumulator (if any), clearing staged screenshots
   * for the session, and releasing the session's active marker when no other turns remain on it.
   */
  finishTurn(sessionId: string, turnId?: string): FinishTurnResult {
    let accumulator: InflightTurnAccumulator | undefined;

    if (turnId) {
      accumulator = this.inflightTurns.get(turnId);
      this.activeTurnIds.delete(turnId);
      this.inflightTurns.delete(turnId);
      const indexedSession = this.turnSessionByTurnId.get(turnId) ?? sessionId;
      this.turnSessionByTurnId.delete(turnId);
      removeFromSessionIndex(this.turnIdsBySession, indexedSession, turnId);
      if (indexedSession !== sessionId) {
        removeFromSessionIndex(this.turnIdsBySession, sessionId, turnId);
      }
      if (!this.turnIdsBySession.has(sessionId)) {
        this.activeTurnSessions.delete(sessionId);
      }
    } else {
      const sessionTurns = this.turnIdsBySession.get(sessionId);
      if (sessionTurns) {
        for (const tid of sessionTurns) {
          this.activeTurnIds.delete(tid);
          this.inflightTurns.delete(tid);
          this.turnSessionByTurnId.delete(tid);
        }
        this.turnIdsBySession.delete(sessionId);
      }
      this.activeTurnSessions.delete(sessionId);
    }

    this.clearPendingScreenshotsForSession(sessionId);

    return {
      accumulator,
      hasRemainingActiveTurns: this.hasActiveTurn(),
    };
  }

  /**
   * Rolls back pre-submission state when `submitInput` or `startQueuedTaskTurn` throws
   * before a turn successfully starts.
   */
  rollbackSubmission(sessionId: string, messageId?: string): void {
    if (messageId) {
      this.deleteUserMessage(messageId);
    }
    if (!this.turnIdsBySession.has(sessionId)) {
      this.activeTurnSessions.delete(sessionId);
    }
    this.clearPendingScreenshotsForSession(sessionId);
  }

  /**
   * Atomically clears all active turns, inflight accumulators, staged screenshots, and pending
   * user messages belonging to `sessionId` without disturbing other active sessions.
   */
  releaseSession(sessionId: string): ReleaseSessionResult {
    const sessionTurns = this.turnIdsBySession.get(sessionId);
    const wasActive =
      this.activeTurnSessions.has(sessionId) || (sessionTurns !== undefined && sessionTurns.size > 0);

    this.activeTurnSessions.delete(sessionId);

    if (sessionTurns) {
      for (const turnId of sessionTurns) {
        this.activeTurnIds.delete(turnId);
        this.inflightTurns.delete(turnId);
        this.turnSessionByTurnId.delete(turnId);
      }
      this.turnIdsBySession.delete(sessionId);
    }

    this.clearPendingScreenshotsForSession(sessionId);
    this.clearUserMessagesForSession(sessionId);

    return {
      wasActive,
      hasRemainingActiveTurns: this.hasActiveTurn(),
    };
  }

  rememberUserMessage(sessionId: string, messageId: string, message: ManagedMessage): void {
    const previousSession = this.userMessageSessionById.get(messageId);
    if (previousSession && previousSession !== sessionId) {
      removeFromSessionIndex(this.userMessageIdsBySession, previousSession, messageId);
    }
    this.persistedUserMessages.set(messageId, message);
    this.userMessageSessionById.set(messageId, sessionId);
    addToSessionIndex(this.userMessageIdsBySession, sessionId, messageId);
  }

  consumeUserMessage(messageId: string): ManagedMessage | undefined {
    const message = this.persistedUserMessages.get(messageId);
    if (message !== undefined) {
      this.deleteUserMessage(messageId);
    }
    return message;
  }

  deleteUserMessage(messageId: string): boolean {
    const existed = this.persistedUserMessages.delete(messageId);
    const sessionId = this.userMessageSessionById.get(messageId);
    if (sessionId !== undefined) {
      this.userMessageSessionById.delete(messageId);
      removeFromSessionIndex(this.userMessageIdsBySession, sessionId, messageId);
    }
    return existed;
  }

  stageScreenshots(sessionId: string, callId: string, screenshots: ManagedToolScreenshot[]): void {
    if (screenshots.length === 0) return;

    const existing = this.pendingScreenshotsByCallId.get(callId);
    if (existing) {
      removeFromSessionIndex(this.screenshotCallIdsBySession, existing.sessionId, callId);
      this.pendingScreenshotsByCallId.delete(callId);
    }

    while (this.pendingScreenshotsByCallId.size >= this.maxPendingScreenshots) {
      const oldest = this.pendingScreenshotsByCallId.entries().next().value;
      if (!oldest) break;
      const [oldestCallId, oldestEntry] = oldest;
      this.pendingScreenshotsByCallId.delete(oldestCallId);
      removeFromSessionIndex(this.screenshotCallIdsBySession, oldestEntry.sessionId, oldestCallId);
    }

    this.pendingScreenshotsByCallId.set(callId, { sessionId, screenshots });
    addToSessionIndex(this.screenshotCallIdsBySession, sessionId, callId);
  }

  takeScreenshots(sessionId: string, callId: string): ManagedToolScreenshot[] | undefined {
    const entry = this.pendingScreenshotsByCallId.get(callId);
    if (!entry || entry.sessionId !== sessionId) {
      return undefined;
    }
    this.pendingScreenshotsByCallId.delete(callId);
    removeFromSessionIndex(this.screenshotCallIdsBySession, sessionId, callId);
    return entry.screenshots;
  }

  stageQueuedTaskImages(taskId: string, images: ManagedInputImage[]): void {
    if (images.length === 0) return;
    if (this.queuedTaskImagesById.has(taskId)) {
      this.queuedTaskImagesById.delete(taskId);
    }
    while (this.queuedTaskImagesById.size >= this.maxQueuedTaskImages) {
      const oldestKey = this.queuedTaskImagesById.keys().next().value;
      if (oldestKey === undefined) break;
      this.queuedTaskImagesById.delete(oldestKey);
    }
    this.queuedTaskImagesById.set(taskId, images);
  }

  takeQueuedTaskImages(taskId: string): ManagedInputImage[] | undefined {
    const images = this.queuedTaskImagesById.get(taskId);
    this.queuedTaskImagesById.delete(taskId);
    return images;
  }

  deleteQueuedTaskImages(taskId: string): boolean {
    return this.queuedTaskImagesById.delete(taskId);
  }

  hasActiveTurn(): boolean {
    return this.activeTurnIds.size > 0 || this.activeTurnSessions.size > 0;
  }

  isSessionActive(sessionId: string): boolean {
    return this.activeTurnSessions.has(sessionId) || this.turnIdsBySession.has(sessionId);
  }

  getActiveSessionCount(): number {
    if (this.turnIdsBySession.size === 0) {
      return this.activeTurnSessions.size;
    }
    const merged = new Set<string>(this.activeTurnSessions);
    for (const sid of this.turnIdsBySession.keys()) {
      merged.add(sid);
    }
    return merged.size;
  }

  listActiveSessionIds(): string[] {
    const merged = new Set<string>(this.activeTurnSessions);
    for (const sid of this.turnIdsBySession.keys()) {
      merged.add(sid);
    }
    return Array.from(merged);
  }

  getRunningSessionId(): string | null {
    for (const sessionId of this.activeTurnSessions) {
      return sessionId;
    }
    for (const sessionId of this.turnIdsBySession.keys()) {
      return sessionId;
    }
    return null;
  }

  clearAll(): void {
    this.activeTurnIds.clear();
    this.activeTurnSessions.clear();
    this.inflightTurns.clear();
    this.turnIdsBySession.clear();
    this.turnSessionByTurnId.clear();
    this.pendingScreenshotsByCallId.clear();
    this.screenshotCallIdsBySession.clear();
    this.persistedUserMessages.clear();
    this.userMessageSessionById.clear();
    this.userMessageIdsBySession.clear();
    this.queuedTaskImagesById.clear();
  }

  getStats(): ManagedTurnStateStats {
    return {
      activeTurnIds: this.activeTurnIds.size,
      activeTurnSessions: this.activeTurnSessions.size,
      inflightTurns: this.inflightTurns.size,
      pendingScreenshotsByCallId: this.pendingScreenshotsByCallId.size,
      persistedUserMessages: this.persistedUserMessages.size,
      queuedTaskImagesById: this.queuedTaskImagesById.size,
    };
  }

  private clearPendingScreenshotsForSession(sessionId: string): void {
    const callIds = this.screenshotCallIdsBySession.get(sessionId);
    if (!callIds) return;
    for (const callId of callIds) {
      this.pendingScreenshotsByCallId.delete(callId);
    }
    this.screenshotCallIdsBySession.delete(sessionId);
  }

  private clearUserMessagesForSession(sessionId: string): void {
    const messageIds = this.userMessageIdsBySession.get(sessionId);
    if (!messageIds) return;
    for (const messageId of messageIds) {
      this.persistedUserMessages.delete(messageId);
      this.userMessageSessionById.delete(messageId);
    }
    this.userMessageIdsBySession.delete(sessionId);
  }
}
