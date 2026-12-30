/**
 * Pure TypeScript control-state reconciler for Live Duplex Voice.
 *
 * Separates:
 * - Client-desired state (`desiredSessionId`, `desiredVoice`, `desiredBootstrapActive`)
 * - Per-connection URL-requested state (`connectSessionId`, `connectVoice`, `connectBootstrapActive`)
 * - Server-confirmed state (`confirmedSessionId`, `confirmedVoice`)
 * - Per-connection last-sent switch targets (`lastSentSessionId`, `lastSentVoice`, `bootstrapCompleteSent`)
 *
 * Free of React imports so unit tests can exercise reconnect, backoff coalescing,
 * mid-connect replay, bootstrap completion, deliverable attribution, and delegated-task anchoring directly.
 */

export type LiveControlCommand<TVoice extends string = string> =
  | { type: 'bootstrap.complete'; userTranscript?: string }
  | { type: 'session.switch'; sessionId: string }
  | { type: 'voice.switch'; voice: TVoice; announce: true };

export interface LiveControlConnectParams<TVoice extends string = string> {
  sessionId: string | null;
  voice: TVoice | null;
}

export interface LiveControlReconcileOptions {
  /** Whether the Live Voice control WebSocket is currently OPEN. */
  socketOpen: boolean;
  /** Keep sessionId bound to `null` and suppress `session.switch` while bootstrap is active. */
  bootstrapActive?: boolean;
}

export interface LiveControlStateSnapshot<TVoice extends string = string> {
  desiredSessionId: string | null;
  desiredVoice: TVoice | null;
  desiredBootstrapActive: boolean;
  connectSessionId: string | null;
  connectVoice: TVoice | null;
  connectBootstrapActive: boolean;
  confirmedSessionId: string | null;
  confirmedVoice: TVoice | null;
  lastSentSessionId: string | null;
  lastSentVoice: TVoice | null;
  bootstrapCompleteSent: boolean;
  pendingBootstrapUserTranscript: string | null;
}

function normalizeId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export class LiveControlStateReconciler<TVoice extends string = string> {
  private desiredSessionId: string | null;
  private desiredVoice: TVoice | null;
  private desiredBootstrapActive: boolean;
  private connectSessionId: string | null = null;
  private connectVoice: TVoice | null = null;
  private connectBootstrapActive = false;
  private confirmedSessionId: string | null = null;
  private confirmedVoice: TVoice | null = null;
  private lastSentSessionId: string | null = null;
  private lastSentVoice: TVoice | null = null;
  private bootstrapCompleteSent = false;
  private pendingBootstrapUserTranscript: string | null = null;

  constructor(initial?: {
    sessionId?: string | null;
    voice?: NoInfer<TVoice> | null;
    bootstrapActive?: boolean;
  }) {
    this.desiredSessionId = normalizeId(initial?.sessionId);
    this.desiredVoice = normalizeId(initial?.voice) as TVoice | null;
    this.desiredBootstrapActive = Boolean(initial?.bootstrapActive);
  }

  /** Updates the client's desired session ID (typically from the active workspace session). */
  setDesiredSessionId(sessionId: string | null | undefined): boolean {
    const next = normalizeId(sessionId);
    if (next === this.desiredSessionId) {
      return false;
    }
    this.desiredSessionId = next;
    // If the user navigated back to the already-confirmed session, clear any prior
    // sent target (e.g. an anchored delegated task) so revisiting that task later works.
    if (next !== null && next === this.confirmedSessionId) {
      this.lastSentSessionId = null;
    }
    return true;
  }

  /** Updates the client's desired voice persona (typically from Settings / preferred voice store). */
  setDesiredVoice(voice: TVoice | null | undefined): boolean {
    const next = normalizeId(voice) as TVoice | null;
    if (next === this.desiredVoice) {
      return false;
    }
    this.desiredVoice = next;
    if (next !== null && next === this.confirmedVoice) {
      this.lastSentVoice = null;
    }
    return true;
  }

  /** Updates the client's desired bootstrap onboarding state for a fresh call epoch. */
  setDesiredBootstrapActive(active: boolean): boolean {
    const next = Boolean(active);
    if (next) {
      this.pendingBootstrapUserTranscript = null;
    }
    if (next === this.desiredBootstrapActive) {
      return false;
    }
    this.desiredBootstrapActive = next;
    return true;
  }

  /**
   * Marks bootstrap onboarding as completed on the client and records an optional
   * `userTranscript` payload to deliver with `bootstrap.complete` once the socket is open.
   * Preserves any already-captured pending transcript if a follow-up call omits `userTranscript`.
   */
  completeBootstrap(opts?: { userTranscript?: string | null }): void {
    this.desiredBootstrapActive = false;
    const cleanTranscript = normalizeId(opts?.userTranscript);
    if (cleanTranscript !== null && !this.bootstrapCompleteSent) {
      this.pendingBootstrapUserTranscript = cleanTranscript;
    }
  }

  /**
   * Starts a new WebSocket connection attempt (initial connect, retry after backoff, or
   * WebRTC -> WebSocket fallback). Resets per-connection confirmation and last-sent tracking,
   * and returns the latest desired URL parameters (preserving `sessionId: null` during bootstrap).
   */
  beginConnection(opts?: { bootstrapActive?: boolean }): LiveControlConnectParams<TVoice> {
    this.confirmedSessionId = null;
    this.confirmedVoice = null;
    this.lastSentSessionId = null;
    this.lastSentVoice = null;
    this.bootstrapCompleteSent = false;

    const bootstrapActive =
      opts?.bootstrapActive !== undefined ? Boolean(opts.bootstrapActive) : this.desiredBootstrapActive;
    if (opts?.bootstrapActive !== undefined) {
      this.desiredBootstrapActive = bootstrapActive;
    }
    this.connectBootstrapActive = bootstrapActive;
    if (!bootstrapActive) {
      this.pendingBootstrapUserTranscript = null;
    }

    const sessionId = bootstrapActive ? null : this.desiredSessionId;
    const voice = this.desiredVoice;
    this.connectSessionId = sessionId;
    this.connectVoice = voice;
    return { sessionId, voice };
  }

  /**
   * Clears per-connection tracking and pending bootstrap completion state when tearing down
   * the Live Voice call while preserving desired session/voice state.
   */
  resetConnection(): void {
    this.desiredBootstrapActive = false;
    this.connectSessionId = null;
    this.connectVoice = null;
    this.connectBootstrapActive = false;
    this.confirmedSessionId = null;
    this.confirmedVoice = null;
    this.lastSentSessionId = null;
    this.lastSentVoice = null;
    this.bootstrapCompleteSent = false;
    this.pendingBootstrapUserTranscript = null;
  }

  /**
   * Records server-confirmed state from `live.ready`.
   * Returns whether it is safe to sync the client's persisted voice preference to `voice`
   * without overwriting a newer mid-connect user selection.
   */
  confirmLiveReady(payload: {
    sessionId?: string | null;
    voice?: TVoice | null;
  }): { shouldSyncVoicePreference: boolean } {
    const readySessionId = normalizeId(payload.sessionId);
    if (readySessionId !== null) {
      this.confirmedSessionId = readySessionId;
    }
    const readyVoice = normalizeId(payload.voice) as TVoice | null;
    let shouldSyncVoicePreference = false;
    if (readyVoice !== null) {
      shouldSyncVoicePreference = this.confirmVoice(readyVoice, { serverInitiated: false });
    }
    return { shouldSyncVoicePreference };
  }

  /**
   * Records server-confirmed `sessionId` from `session.switched`.
   * Preserves `lastSentSessionId` so server-anchored delegated task responses
   * (where the hub keeps Live Voice anchored on the main session) stop further retries
   * for the same desired target.
   */
  confirmSessionSwitched(sessionId: string | null | undefined): void {
    const switchedId = normalizeId(sessionId);
    if (switchedId !== null) {
      this.confirmedSessionId = switchedId;
    }
  }

  /**
   * Records a server-confirmed voice from `webrtc.answer`, `live.ready`, or `live.voice.changed`.
   * Returns `true` when the client preference store should be synced to this confirmed voice.
   */
  confirmVoice(
    voice: TVoice | null | undefined,
    opts?: { serverInitiated?: boolean },
  ): boolean {
    const nextVoice = normalizeId(voice) as TVoice | null;
    if (nextVoice === null) {
      return false;
    }

    const prevEffectiveVoice = this.confirmedVoice ?? this.connectVoice;
    const hasPendingClientSwitch =
      this.desiredVoice !== null &&
      this.desiredVoice !== nextVoice &&
      this.desiredVoice !== prevEffectiveVoice;

    this.confirmedVoice = nextVoice;

    if (this.desiredVoice === null || this.desiredVoice === nextVoice) {
      if (this.desiredVoice === null) {
        this.desiredVoice = nextVoice;
      }
      return true;
    }

    // Server-initiated mid-call voice change (e.g. assistant tool call) when the user does not
    // have a different local preference change in flight.
    if (opts?.serverInitiated && !hasPendingClientSwitch) {
      this.desiredVoice = nextVoice;
      this.lastSentVoice = null;
      return true;
    }

    return false;
  }

  /**
   * Computes and optionally dispatches control commands needed to bring the active connection
   * into alignment with desired state.
   *
   * When `send` is provided, each command is only marked as sent if `send(cmd)` returns `true`.
   * When `send` is omitted, returned commands are marked as sent immediately.
   */
  reconcile(
    opts: LiveControlReconcileOptions,
    send?: (command: LiveControlCommand<TVoice>) => boolean,
  ): LiveControlCommand<TVoice>[] {
    if (!opts.socketOpen) {
      return [];
    }

    const dispatched: LiveControlCommand<TVoice>[] = [];
    const effectiveBootstrapActive =
      opts.bootstrapActive !== undefined ? Boolean(opts.bootstrapActive) : this.desiredBootstrapActive;

    let bootstrapCompletionBlocked = false;
    if (this.connectBootstrapActive && !effectiveBootstrapActive && !this.bootstrapCompleteSent) {
      const cmd: LiveControlCommand<TVoice> =
        this.pendingBootstrapUserTranscript !== null
          ? {
              type: 'bootstrap.complete',
              userTranscript: this.pendingBootstrapUserTranscript,
            }
          : { type: 'bootstrap.complete' };
      if (!send || send(cmd)) {
        this.bootstrapCompleteSent = true;
        this.pendingBootstrapUserTranscript = null;
        dispatched.push(cmd);
      } else {
        bootstrapCompletionBlocked = true;
      }
    }

    if (!effectiveBootstrapActive && !bootstrapCompletionBlocked && this.desiredSessionId !== null) {
      const effectiveSessionId = this.confirmedSessionId ?? this.connectSessionId;
      if (
        this.desiredSessionId !== effectiveSessionId &&
        this.desiredSessionId !== this.lastSentSessionId
      ) {
        const cmd: LiveControlCommand<TVoice> = {
          type: 'session.switch',
          sessionId: this.desiredSessionId,
        };
        if (!send || send(cmd)) {
          this.lastSentSessionId = this.desiredSessionId;
          dispatched.push(cmd);
        }
      }
    }

    if (this.desiredVoice !== null) {
      const effectiveVoice = this.confirmedVoice ?? this.connectVoice;
      if (this.desiredVoice !== effectiveVoice && this.desiredVoice !== this.lastSentVoice) {
        const cmd: LiveControlCommand<TVoice> = {
          type: 'voice.switch',
          voice: this.desiredVoice,
          announce: true,
        };
        if (!send || send(cmd)) {
          this.lastSentVoice = this.desiredVoice;
          dispatched.push(cmd);
        }
      }
    }

    return dispatched;
  }

  /**
   * Resolves deliverable session attribution for `live.output`:
   * 1. Explicit `msgSessionId` from the hub frame when present
   * 2. Server-confirmed bound session
   * 3. Latest client-desired session
   */
  resolveDeliverableSessionId(msgSessionId?: unknown): string | null {
    const explicit = normalizeId(msgSessionId);
    if (explicit !== null) {
      return explicit;
    }
    return this.confirmedSessionId ?? this.desiredSessionId;
  }

  getSnapshot(): LiveControlStateSnapshot<TVoice> {
    return {
      desiredSessionId: this.desiredSessionId,
      desiredVoice: this.desiredVoice,
      desiredBootstrapActive: this.desiredBootstrapActive,
      connectSessionId: this.connectSessionId,
      connectVoice: this.connectVoice,
      connectBootstrapActive: this.connectBootstrapActive,
      confirmedSessionId: this.confirmedSessionId,
      confirmedVoice: this.confirmedVoice,
      lastSentSessionId: this.lastSentSessionId,
      lastSentVoice: this.lastSentVoice,
      bootstrapCompleteSent: this.bootstrapCompleteSent,
      pendingBootstrapUserTranscript: this.pendingBootstrapUserTranscript,
    };
  }
}
