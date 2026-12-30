import type {
  ControlState,
  HubServerEvent,
  McpToolName,
  TakeoverKind,
} from '@hi0/protocol';
import type {
  ActivityEntry,
  ActivitySessionTracker,
  ActivityStreamEvent,
} from './activity.js';
import type { InputArbiter } from './arbiter.js';
import type { ShadowCompositor } from './shadow-compositor.js';
import type { ShellRunRegistry } from './shell-stream.js';

export interface HumanHandoffParams {
  reason: string;
  app?: string;
}

export interface ExternalAgentIdleYieldContext {
  tool: McpToolName;
  hasUnfinishedPlan?: boolean;
  deliveredOutputsCount: number;
  exposedDevPortCount?: number;
  callSucceeded: boolean;
  turnHasOutputs?: boolean;
}

export interface HandbackWaitResolution {
  handedBack: boolean;
  cancelled?: boolean;
  note?: string;
  clipboardCleared: boolean;
}

/**
 * Computes the idle grace period before external MCP `AGENT_CONTROL` smoothly yields back
 * to unlocked Idle.
 */
export function computeExternalAgentIdleYieldMs(ctx: ExternalAgentIdleYieldContext): number {
  if (!ctx.callSucceeded || ctx.hasUnfinishedPlan) {
    return 25_000;
  }
  if (
    ctx.deliveredOutputsCount > 0 ||
    ctx.turnHasOutputs ||
    (ctx.exposedDevPortCount ?? 0) > 0 ||
    ctx.tool === 'hi0_screenshot' ||
    ctx.tool === 'ui_screenshot'
  ) {
    return 5_000;
  }
  if (ctx.tool === 'hi0_search' || ctx.tool === 'app_list' || ctx.tool === 'ui_observe') {
    return 20_000;
  }
  // Intermediate hi0_execute / action steps without final outputs or exposed dev ports keep the
  // focused Agent Stage alive across normal 15-25s LLM reasoning pauses so Hi0 doesn't flicker
  // back to Idle + Dock mid-task.
  return 30_000;
}

function inferTakeoverKind(reason: string): TakeoverKind {
  if (/captcha|验证码/i.test(reason)) return 'captcha';
  if (/2fa|otp|totp|mfa|双重/i.test(reason)) return '2fa';
  if (/payment|checkout|billing|pay\b|支付|付款/i.test(reason)) return 'payment';
  if (/login|sign\s*in|登录|密码/i.test(reason)) return 'login';
  return 'review';
}

export function createControlCoordinator(deps: {
  arbiter: InputArbiter;
  initialControllerClientId?: string;
  initialControlState?: ControlState;
  initialControlLocked?: boolean;
  autoYieldOnAgentTask: boolean;
  getShadow: () => ShadowCompositor | undefined;
  getActiveMcpAppViewerCount: () => number;
  getSessionTracker: () => ActivitySessionTracker | null;
  setGuestClipboard?: (text: string) => Promise<void>;
  abortActiveCodeModeRuns: () => void;
  shellRuns: ShellRunRegistry;
  activityLog: ActivityEntry[];
  nextSeq: () => number;
  makeStateEvent: () => HubServerEvent;
  broadcastControlEvent: (ev: HubServerEvent) => void;
  broadcastActivityEvent: (ev: ActivityStreamEvent) => void;
}) {
  let lastHumanClientId = deps.initialControllerClientId ?? 'local-console';
  const initialSnap = deps.arbiter.getSnapshot();
  if (deps.initialControlState === 'HUMAN_TAKEOVER' && initialSnap.state !== 'HUMAN_TAKEOVER') {
    const initLocked = deps.initialControlLocked ?? true;
    deps.arbiter.takeover(lastHumanClientId, {
      locked: initLocked,
      idleYield: Boolean(deps.autoYieldOnAgentTask && !initLocked),
    });
  } else if (deps.initialControlState === 'PAUSED' && initialSnap.state !== 'PAUSED') {
    deps.arbiter.pause();
  }

  let activeExternalAgentTools = 0;
  let externalAgentIdleTimer: ReturnType<typeof setTimeout> | null = null;
  let externalAgentIdleDelayMs = 180_000;
  let handbackInFlight = false;
  let transitionSeq = 0;

  const handbackWaiters = new Set<{
    resolve: (res: HandbackWaitResolution) => void;
    timer: ReturnType<typeof setTimeout>;
    deadlineAt: number;
  }>();

  function getLastHumanClientId(): string {
    return lastHumanClientId;
  }

  function setLastHumanClientId(clientId: string): void {
    lastHumanClientId = clientId;
  }

  function getActiveExternalAgentTools(): number {
    return activeExternalAgentTools;
  }

  function incrementActiveExternalAgentTools(): void {
    activeExternalAgentTools += 1;
  }

  function decrementActiveExternalAgentTools(): number {
    activeExternalAgentTools = Math.max(0, activeExternalAgentTools - 1);
    return activeExternalAgentTools;
  }

  function clearExternalAgentIdleTimer(): void {
    if (externalAgentIdleTimer) {
      clearTimeout(externalAgentIdleTimer);
      externalAgentIdleTimer = null;
    }
  }

  function settleExternalAgentIdle(): boolean {
    clearExternalAgentIdleTimer();
    if (
      activeExternalAgentTools === 0 &&
      deps.arbiter.getSnapshot().state === 'AGENT_CONTROL'
    ) {
      transitionSeq += 1;
      if (deps.getActiveMcpAppViewerCount() === 0) {
        deps.getShadow()?.disconnect();
      }
      deps.arbiter.takeover(lastHumanClientId, { locked: false, idleYield: true });
      deps.getSessionTracker()?.markTurnBoundary();
      deps.broadcastControlEvent(deps.makeStateEvent());
      return true;
    }
    return false;
  }

  function scheduleExternalAgentIdleYield(delayMs: number): void {
    clearExternalAgentIdleTimer();
    const safeDelay = Math.max(0, delayMs);
    externalAgentIdleDelayMs = safeDelay;
    externalAgentIdleTimer = setTimeout(() => {
      externalAgentIdleTimer = null;
      settleExternalAgentIdle();
    }, safeDelay);
    externalAgentIdleTimer.unref?.();
  }

  function touchExternalAgentIdleTimer(): void {
    if (
      externalAgentIdleTimer &&
      activeExternalAgentTools === 0 &&
      deps.arbiter.getSnapshot().state === 'AGENT_CONTROL'
    ) {
      scheduleExternalAgentIdleYield(externalAgentIdleDelayMs);
    }
  }

  function hasWaitingExternalTakeover(): boolean {
    return handbackWaiters.size > 0;
  }

  function getExternalTakeoverDeadlineAt(): number | null {
    let latest: number | null = null;
    for (const waiter of handbackWaiters) {
      if (latest === null || waiter.deadlineAt > latest) {
        latest = waiter.deadlineAt;
      }
    }
    return latest;
  }

  async function wipeGuestClipboard(): Promise<boolean> {
    if (!deps.setGuestClipboard) return false;
    try {
      await deps.setGuestClipboard('');
      return true;
    } catch {
      return false;
    }
  }

  function resolveHandbackWaiters(res: HandbackWaitResolution): void {
    for (const waiter of [...handbackWaiters]) {
      handbackWaiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.resolve(res);
    }
  }

  function waitForExternalHandback(
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<{
    handedBack: boolean;
    cancelled?: boolean;
    elapsedMs: number;
    note?: string;
    state: ControlState;
    epoch: number;
    clipboardCleared: boolean;
  }> {
    const startedAt = Date.now();
    const deadlineAt = startedAt + timeoutMs;
    return new Promise((resolve) => {
      let settled = false;
      const finish = (res: HandbackWaitResolution) => {
        if (settled) return;
        settled = true;
        handbackWaiters.delete(waiter);
        clearTimeout(waiter.timer);
        signal?.removeEventListener('abort', onAbort);
        const snap = deps.arbiter.getSnapshot();
        resolve({
          handedBack: res.handedBack,
          ...(res.cancelled ? { cancelled: true } : {}),
          elapsedMs: Date.now() - startedAt,
          ...(res.note ? { note: res.note } : {}),
          state: snap.state,
          epoch: snap.epoch,
          clipboardCleared: res.clipboardCleared,
        });
      };
      const onAbort = () => {
        if (settled) return;
        handbackWaiters.delete(waiter);
        clearTimeout(waiter.timer);
        if (
          handbackWaiters.size === 0 &&
          deps.arbiter.getSnapshot().state === 'AWAITING_HUMAN'
        ) {
          transitionSeq += 1;
          if (deps.getActiveMcpAppViewerCount() === 0) {
            deps.getShadow()?.disconnect();
          }
          deps.arbiter.takeover(lastHumanClientId, {
            locked: false,
            idleYield: true,
            bumpEpoch: true,
          });
          deps.getSessionTracker()?.markTurnBoundary();
          deps.broadcastControlEvent(deps.makeStateEvent());
        }
        finish({ handedBack: false, cancelled: true, clipboardCleared: false });
      };
      const waiter = {
        resolve: finish,
        deadlineAt,
        timer: setTimeout(() => {
          if (settled) return;
          finish({ handedBack: false, clipboardCleared: false });
          deps.broadcastControlEvent(deps.makeStateEvent());
        }, timeoutMs),
      };
      waiter.timer.unref?.();
      handbackWaiters.add(waiter);
      if (signal) {
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener('abort', onAbort, { once: true });
          deps.broadcastControlEvent(deps.makeStateEvent());
        }
      } else {
        deps.broadcastControlEvent(deps.makeStateEvent());
      }
    });
  }

  async function performHumanTakeover(clientId: string, locked: boolean | undefined): Promise<void> {
    clearExternalAgentIdleTimer();
    const prevSnap = deps.arbiter.getSnapshot();
    const prevState = prevSnap.state;
    const effectiveLocked = locked ?? true;
    if (!effectiveLocked && prevState === 'AWAITING_HUMAN' && hasWaitingExternalTakeover()) {
      await performHumanHandback(clientId, true);
      return;
    }
    const shadow = deps.getShadow();
    if (clientId.startsWith('mcp-app:')) {
      void shadow?.ensureConnected(2500).catch(() => null);
    } else if (deps.getActiveMcpAppViewerCount() === 0) {
      shadow?.disconnect();
    }
    lastHumanClientId = clientId;
    if (!effectiveLocked && prevSnap.locked) {
      // Unlocking from locked takeover: await clipboard wipe BEFORE clearing lock, guard against
      // concurrent transitions (e.g. re-lock/pause), bump epoch, and return to unlocked Idle.
      const seqBeforeWipe = transitionSeq;
      const epochBeforeWipe = prevSnap.epoch;
      await wipeGuestClipboard().catch(() => false);
      const afterWipe = deps.arbiter.getSnapshot();
      if (
        transitionSeq !== seqBeforeWipe ||
        afterWipe.epoch !== epochBeforeWipe ||
        !afterWipe.locked ||
        (afterWipe.state !== 'HUMAN_TAKEOVER' && afterWipe.state !== 'AWAITING_HUMAN')
      ) {
        return;
      }
      transitionSeq += 1;
      deps.arbiter.takeover(clientId, {
        locked: false,
        idleYield: true,
        bumpEpoch: true,
      });
      deps.broadcastControlEvent(deps.makeStateEvent());
      return;
    }
    transitionSeq += 1;
    if (effectiveLocked && hasWaitingExternalTakeover()) {
      resolveHandbackWaiters({ handedBack: false, cancelled: true, clipboardCleared: false });
    }
    deps.arbiter.takeover(clientId, { locked: effectiveLocked, bumpEpoch: true });
    if (effectiveLocked) {
      deps.abortActiveCodeModeRuns();
      deps.shellRuns.cancelAllRunning();
      deps.getSessionTracker()?.markTurnBoundary();
    }
    if (prevState === 'AGENT_CONTROL') {
      const now = Date.now();
      for (const ent of deps.activityLog) {
        if (ent.status === 'running') {
          ent.status = 'blocked';
          ent.finishedAt = now;
          ent.elapsedMs = now - ent.startedAt;
          ent.errorCode = 'HUMAN_IN_CONTROL';
          deps.broadcastActivityEvent({ type: 'activity.done', entry: { ...ent } });
        }
      }
    }
    deps.broadcastControlEvent(deps.makeStateEvent());
  }

  function performPause(): void {
    clearExternalAgentIdleTimer();
    transitionSeq += 1;
    deps.getShadow()?.disconnect();
    deps.abortActiveCodeModeRuns();
    deps.shellRuns.cancelAllRunning();
    if (hasWaitingExternalTakeover()) {
      resolveHandbackWaiters({ handedBack: false, cancelled: true, clipboardCleared: false });
    }
    deps.arbiter.pause();
    deps.broadcastControlEvent(deps.makeStateEvent());
  }

  function performResume(): void {
    clearExternalAgentIdleTimer();
    if (deps.arbiter.getSnapshot().state !== 'PAUSED') return;
    transitionSeq += 1;
    deps.arbiter.resume();
    if (
      deps.autoYieldOnAgentTask &&
      activeExternalAgentTools === 0 &&
      !hasWaitingExternalTakeover()
    ) {
      // Pausing aborted all active runs; settle cleanly to unlocked Idle so the UI is
      // immediately usable and the next external MCP tool call seamlessly resumes.
      if (deps.getActiveMcpAppViewerCount() === 0) {
        deps.getShadow()?.disconnect();
      }
      deps.arbiter.takeover(lastHumanClientId, { locked: false, idleYield: true });
      deps.getSessionTracker()?.markTurnBoundary();
    } else {
      const shadow = deps.getShadow();
      if (shadow) {
        void shadow.ensureConnected().catch(() => null);
      }
    }
    deps.broadcastControlEvent(deps.makeStateEvent());
  }

  async function performHumanHandback(
    clientId: string,
    clearClipboard?: boolean,
    note?: string,
  ): Promise<{ clipboardCleared: boolean }> {
    if (handbackInFlight) {
      return { clipboardCleared: false };
    }
    handbackInFlight = true;
    try {
      clearExternalAgentIdleTimer();
      const cur = deps.arbiter.getSnapshot();
      const shouldClear = clearClipboard !== false;
      let clipboardCleared = false;
      const shadow = deps.getShadow();
      if (cur.state === 'HUMAN_TAKEOVER' || cur.state === 'AWAITING_HUMAN') {
        const epochBeforeWipe = cur.epoch;
        const seqBeforeWipe = transitionSeq;
        const lockedBeforeWipe = cur.locked;
        if (shouldClear) {
          clipboardCleared = await wipeGuestClipboard().catch(() => false);
        }
        const afterWipe = deps.arbiter.getSnapshot();
        if (
          transitionSeq !== seqBeforeWipe ||
          afterWipe.epoch !== epochBeforeWipe ||
          afterWipe.locked !== lockedBeforeWipe ||
          (afterWipe.state !== 'HUMAN_TAKEOVER' && afterWipe.state !== 'AWAITING_HUMAN')
        ) {
          return { clipboardCleared };
        }
        transitionSeq += 1;
        deps.arbiter.handback(clientId, { clearClipboard: shouldClear });
        if (shadow) {
          void shadow.ensureConnected().catch(() => null);
        }
      } else if (cur.state === 'PAUSED') {
        transitionSeq += 1;
        deps.arbiter.resume();
        if (shadow) {
          void shadow.ensureConnected().catch(() => null);
        }
      }
      if (hasWaitingExternalTakeover()) {
        deps.broadcastControlEvent(deps.makeStateEvent());
        resolveHandbackWaiters({ handedBack: true, note, clipboardCleared });
      } else if (
        deps.autoYieldOnAgentTask &&
        activeExternalAgentTools === 0 &&
        deps.arbiter.getSnapshot().state === 'AGENT_CONTROL'
      ) {
        if (deps.getActiveMcpAppViewerCount() === 0) {
          deps.getShadow()?.disconnect();
        }
        deps.arbiter.takeover(lastHumanClientId, { locked: false, idleYield: true });
        deps.getSessionTracker()?.markTurnBoundary();
        deps.broadcastControlEvent(deps.makeStateEvent());
      } else {
        deps.broadcastControlEvent(deps.makeStateEvent());
      }
      return { clipboardCleared };
    } finally {
      handbackInFlight = false;
    }
  }

  async function requestHumanHandoff(params: HumanHandoffParams): Promise<void> {
    const targetApp = params.app?.trim() || 'chromium';
    const kind = inferTakeoverKind(params.reason);
    const shadow = deps.getShadow();

    if (shadow) {
      if (!shadow.isConnected()) {
        await shadow.ensureConnected(1500).catch(() => null);
      }
      if (shadow.isConnected()) {
        await shadow.windowAction({ app: targetApp }, 'focus').catch(() => null);
      }
      shadow.disconnect();
    }

    const snap = deps.arbiter.getSnapshot();
    if (snap.state === 'HUMAN_TAKEOVER') {
      transitionSeq += 1;
      deps.arbiter.handback(snap.controllerClientId ?? lastHumanClientId, {
        clearClipboard: false,
      });
    }
    if (deps.arbiter.getSnapshot().state === 'AGENT_CONTROL') {
      transitionSeq += 1;
      deps.arbiter.requestHumanTakeover({
        windowId: targetApp,
        kind,
        reason: params.reason,
      });
    }

    deps.broadcastControlEvent({
      type: 'takeover.requested',
      seq: deps.nextSeq(),
      epoch: deps.arbiter.getSnapshot().epoch,
      windowId: targetApp,
      kind,
      reason: params.reason,
    });
    deps.broadcastControlEvent(deps.makeStateEvent());
  }

  function dispose(): void {
    clearExternalAgentIdleTimer();
    resolveHandbackWaiters({ handedBack: false, cancelled: true, clipboardCleared: false });
  }

  return {
    getLastHumanClientId,
    setLastHumanClientId,
    getActiveExternalAgentTools,
    incrementActiveExternalAgentTools,
    decrementActiveExternalAgentTools,
    clearExternalAgentIdleTimer,
    settleExternalAgentIdle,
    scheduleExternalAgentIdleYield,
    touchExternalAgentIdleTimer,
    hasWaitingExternalTakeover,
    getExternalTakeoverDeadlineAt,
    wipeGuestClipboard,
    resolveHandbackWaiters,
    waitForExternalHandback,
    performHumanTakeover,
    performHumanHandback,
    performPause,
    performResume,
    requestHumanHandoff,
    dispose,
  };
}
