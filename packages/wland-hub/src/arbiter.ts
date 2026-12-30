import {
  parseNodeRef,
  type ControlState,
  type ErrorCode,
  type McpToolName,
  type TakeoverKind,
  type ToolControlContext,
  type ToolResponse,
} from '@hi0/protocol';

export interface TakeoverRequest {
  windowId: string;
  kind: TakeoverKind;
  reason: string;
}

export interface ArbiterSnapshot {
  state: ControlState;
  epoch: number;
  controllerClientId: string | null;
  locked: boolean;
  idleYielded?: boolean;
  takeover: TakeoverRequest | null;
}

export interface TransitionEffects {
  snapshot: ArbiterSnapshot;
  releaseAllPressedInputs: boolean;
  clearClipboard: boolean;
}

const CASUAL_NON_VISUAL_BACKGROUND_TOOLS: ReadonlySet<McpToolName> = new Set([
  'app_list',
  'ui_wait',
  'shell_exec',
  'workspace_files',
  'hi0_search',
  'hi0_execute',
]);

const IDLE_YIELDED_ALLOWED_TOOLS: ReadonlySet<McpToolName> = new Set([
  ...CASUAL_NON_VISUAL_BACKGROUND_TOOLS,
  'ui_observe',
  'ui_screenshot',
  'hi0_screenshot',
]);

/**
 * Returns `true` ONLY when an explicit human takeover or session pause is locked
 * (`AWAITING_HUMAN`, `PAUSED`, or `HUMAN_TAKEOVER` with `locked === true`).
 *
 * Unlocked casual cursor movement (`state === 'HUMAN_TAKEOVER' && locked === false`)
 * returns `false` so first-party Live Duplex Voice `1 FPS` desktop vision and `openWindows`
 * continue working while the human uses the Mic button, while strictly preserving the
 * Human-Takeover Privacy Fence (`runtime-v1.md` §1.2) whenever takeover or pause is locked.
 */
export function isExplicitPrivacyTakeoverActive(
  arbiterOrSnapshot:
    | {
        getSnapshot?: () => Pick<ArbiterSnapshot, 'state' | 'locked'>;
        guardMcpTool?: (tool: McpToolName) => unknown;
      }
    | Pick<ArbiterSnapshot, 'state' | 'locked'>
    | null
    | undefined,
): boolean {
  if (!arbiterOrSnapshot) return false;
  if ('state' in arbiterOrSnapshot && typeof arbiterOrSnapshot.state === 'string') {
    return (
      arbiterOrSnapshot.state === 'AWAITING_HUMAN' ||
      arbiterOrSnapshot.state === 'PAUSED' ||
      (arbiterOrSnapshot.state === 'HUMAN_TAKEOVER' && arbiterOrSnapshot.locked === true)
    );
  }
  const arb = arbiterOrSnapshot as {
    getSnapshot?: () => Pick<ArbiterSnapshot, 'state' | 'locked'>;
    guardMcpTool?: (tool: McpToolName) => unknown;
  };
  if (typeof arb.getSnapshot === 'function') {
    const snap = arb.getSnapshot();
    return (
      snap.state === 'AWAITING_HUMAN' ||
      snap.state === 'PAUSED' ||
      (snap.state === 'HUMAN_TAKEOVER' && snap.locked === true)
    );
  }
  if (typeof arb.guardMcpTool === 'function') {
    return Boolean(arb.guardMcpTool('ui_screenshot'));
  }
  return false;
}

export function describeControlContext(snap: ArbiterSnapshot): ToolControlContext {
  if (snap.state === 'AGENT_CONTROL') {
    return {
      locked: false,
      canRunShell: true,
      canWriteFiles: true,
      canDriveGui: true,
    };
  }
  if (snap.state === 'HUMAN_TAKEOVER' && !snap.locked) {
    if (snap.idleYielded) {
      return {
        locked: false,
        canRunShell: true,
        canWriteFiles: true,
        canDriveGui: true,
        note: 'Desktop is idle and unlocked (not locked by human); any MCP tool call will automatically resume AGENT_CONTROL.',
      };
    }
    return {
      locked: false,
      canRunShell: true,
      canWriteFiles: true,
      canDriveGui: false,
      note: 'Human is casually interacting with the desktop; shell_exec and workspace_files remain active while GUI observation, screenshots, and input pause until idle/handback.',
    };
  }
  if (snap.state === 'AWAITING_HUMAN') {
    const reason = snap.takeover?.reason
      ? `Awaiting human action (${snap.takeover.kind}): ${snap.takeover.reason}`
      : 'Awaiting human action before resuming.';
    return {
      locked: true,
      canRunShell: false,
      canWriteFiles: false,
      canDriveGui: false,
      note: reason,
    };
  }
  if (snap.state === 'PAUSED') {
    return {
      locked: true,
      canRunShell: false,
      canWriteFiles: false,
      canDriveGui: false,
      note: 'Session is paused by the user.',
    };
  }
  return {
    locked: true,
    canRunShell: false,
    canWriteFiles: false,
    canDriveGui: false,
    note: 'Human holds exclusive control; wait for handback before continuing.',
  };
}

/**
 * Full-channel Input Arbiter for wland-hub.
 * Enforces single control authority, input-release safety on state transitions,
 * epoch fencing for semantic references, and strict privacy fencing during active
 * human takeover (blocking agent GUI screenshots & observation whenever !idleYielded).
 */
export class InputArbiter {
  private state: ControlState = 'AGENT_CONTROL';
  private epoch = 0;
  private controllerClientId: string | null = null;
  private locked = false;
  private idleYielded = false;
  private pendingTakeover: TakeoverRequest | null = null;
  private epochAbortController = new AbortController();

  constructor(options?: {
    initialState?: ControlState;
    initialLocked?: boolean;
    initialControllerClientId?: string | null;
    initialIdleYielded?: boolean;
  }) {
    if (options?.initialState === 'PAUSED') {
      this.state = 'PAUSED';
      this.locked = true;
    } else if (options?.initialState === 'HUMAN_TAKEOVER') {
      this.state = 'HUMAN_TAKEOVER';
      this.locked = options.initialLocked ?? true;
      this.controllerClientId = options.initialControllerClientId ?? null;
      this.idleYielded = Boolean(options.initialIdleYielded && !this.locked);
    } else if (options?.initialState === 'AWAITING_HUMAN') {
      this.state = 'AWAITING_HUMAN';
      this.locked = true;
    }
  }

  private rotateEpoch(reason: string): void {
    this.epoch += 1;
    const prev = this.epochAbortController;
    this.epochAbortController = new AbortController();
    const abortErr = new Error(`STALE_EPOCH: ${reason} (epoch ${this.epoch})`);
    (abortErr as Error & { code: ErrorCode }).code = 'STALE_EPOCH';
    prev.abort(abortErr);
  }

  getEpochSignal(): AbortSignal {
    return this.epochAbortController.signal;
  }

  assertAgentEpoch(expectedEpoch: number): ToolResponse<never> | null {
    if (!Number.isInteger(expectedEpoch) || expectedEpoch !== this.epoch) {
      return this.deny(
        'STALE_EPOCH',
        `Expected epoch ${expectedEpoch} does not match current epoch ${this.epoch} (state=${this.state}).`,
      );
    }
    if (this.state !== 'AGENT_CONTROL') {
      return this.deny(
        'STALE_EPOCH',
        `Agent epoch ${expectedEpoch} is fenced because control state is ${this.state}.`,
      );
    }
    return null;
  }

  getSnapshot(): ArbiterSnapshot {
    return {
      state: this.state,
      epoch: this.epoch,
      controllerClientId: this.controllerClientId,
      locked: this.locked,
      ...(this.idleYielded ? { idleYielded: true } : {}),
      takeover: this.pendingTakeover ? { ...this.pendingTakeover } : null,
    };
  }

  takeover(
    clientId: string,
    options?: { locked?: boolean; idleYield?: boolean; bumpEpoch?: boolean },
  ): TransitionEffects {
    const prevState = this.state;
    const prevIdleYielded = this.idleYielded;
    const changed = prevState !== 'HUMAN_TAKEOVER';
    const nextLocked = options?.locked ?? true;
    const nextIdleYielded = Boolean(options?.idleYield && !nextLocked);
    const unlocking = this.locked && !nextLocked;
    const leavingAgentControl = prevState === 'AGENT_CONTROL' && !nextIdleYielded;
    const leavingIdleYield = prevState === 'HUMAN_TAKEOVER' && prevIdleYielded && !nextIdleYielded;
    this.state = 'HUMAN_TAKEOVER';
    this.controllerClientId = clientId;
    this.locked = nextLocked;
    // Only mark idleYielded when an automated idle timer yields control with locked=false.
    // Any explicit human takeover or casual human touch clears idleYielded and immediately
    // bumps epoch + aborts the prior epoch signal so queued/in-flight agent actions fail closed.
    this.idleYielded = nextIdleYielded;
    this.pendingTakeover = null;
    if (options?.bumpEpoch || unlocking || leavingAgentControl || leavingIdleYield) {
      this.rotateEpoch(`control transitioned ${prevState} -> HUMAN_TAKEOVER`);
    }
    return {
      snapshot: this.getSnapshot(),
      releaseAllPressedInputs: changed,
      clearClipboard: false,
    };
  }

  requestHumanTakeover(request: TakeoverRequest): TransitionEffects {
    if (this.state !== 'AGENT_CONTROL') {
      throw new Error(`Cannot request human takeover while state is ${this.state}`);
    }
    this.state = 'AWAITING_HUMAN';
    this.controllerClientId = null;
    this.locked = true;
    this.idleYielded = false;
    this.pendingTakeover = { ...request };
    this.rotateEpoch('control transitioned AGENT_CONTROL -> AWAITING_HUMAN');
    return {
      snapshot: this.getSnapshot(),
      releaseAllPressedInputs: true,
      clearClipboard: false,
    };
  }

  attachHumanController(clientId: string): ArbiterSnapshot {
    if (this.state !== 'HUMAN_TAKEOVER' && this.state !== 'AWAITING_HUMAN') {
      throw new Error(`Cannot attach controller while state is ${this.state}`);
    }
    this.controllerClientId = clientId;
    return this.getSnapshot();
  }

  handback(
    clientId: string,
    options?: { clearClipboard?: boolean; preserveEpochIfIdle?: boolean },
  ): TransitionEffects {
    if (this.state !== 'HUMAN_TAKEOVER' && this.state !== 'AWAITING_HUMAN') {
      throw new Error(`Cannot hand back control from state ${this.state}`);
    }
    if (this.controllerClientId !== null && this.controllerClientId !== clientId) {
      throw new Error(`Client ${clientId} does not hold active control`);
    }
    const preserveEpoch = Boolean(options?.preserveEpochIfIdle && this.idleYielded && !this.locked);
    this.state = 'AGENT_CONTROL';
    this.controllerClientId = null;
    this.locked = false;
    this.idleYielded = false;
    this.pendingTakeover = null;
    if (!preserveEpoch) {
      this.rotateEpoch('human handed control back to AGENT_CONTROL');
    }
    return {
      snapshot: this.getSnapshot(),
      releaseAllPressedInputs: true,
      clearClipboard: options?.clearClipboard ?? true,
    };
  }

  pause(): TransitionEffects {
    const prevState = this.state;
    const prevIdleYielded = this.idleYielded;
    const changed = prevState !== 'PAUSED';
    this.state = 'PAUSED';
    this.controllerClientId = null;
    this.locked = true;
    this.idleYielded = false;
    if (prevState === 'AGENT_CONTROL' || (prevState === 'HUMAN_TAKEOVER' && prevIdleYielded)) {
      this.rotateEpoch(`control transitioned ${prevState} -> PAUSED`);
    }
    return {
      snapshot: this.getSnapshot(),
      releaseAllPressedInputs: changed,
      clearClipboard: false,
    };
  }

  resume(): TransitionEffects {
    if (this.state !== 'PAUSED') {
      throw new Error(`Cannot resume from state ${this.state}`);
    }
    this.state = 'AGENT_CONTROL';
    this.locked = false;
    this.idleYielded = false;
    this.rotateEpoch('control resumed from PAUSED to AGENT_CONTROL');
    return {
      snapshot: this.getSnapshot(),
      releaseAllPressedInputs: true,
      clearClipboard: false,
    };
  }

  canForwardClientDisplayCall(clientId: string): boolean {
    if (this.state === 'PAUSED') {
      return true;
    }
    if (this.state !== 'HUMAN_TAKEOVER' && this.state !== 'AWAITING_HUMAN') {
      return false;
    }
    if (this.state === 'HUMAN_TAKEOVER' && !this.locked) {
      return true;
    }
    return this.controllerClientId === null || this.controllerClientId === clientId;
  }

  guardMcpTool(
    tool: McpToolName,
    options?: { ref?: string },
  ): ToolResponse<never> | null {
    if (this.state !== 'AGENT_CONTROL') {
      const allowedSet = this.idleYielded
        ? IDLE_YIELDED_ALLOWED_TOOLS
        : CASUAL_NON_VISUAL_BACKGROUND_TOOLS;
      // During temporary casual human interaction (locked=false), keep non-visual background tools
      // flowing, while rejecting screenshots/observation unless desktop is idle-yielded.
      if (this.state === 'HUMAN_TAKEOVER' && !this.locked && allowedSet.has(tool)) {
        // Still validate epoch if a ref was supplied
      } else {
        const hint =
          this.state === 'HUMAN_TAKEOVER' && !this.locked
            ? 'Human is briefly interacting with Hi0 Computer; GUI observation and screenshots are paused and control automatically returns to AGENT_CONTROL once they go idle.'
            : 'Ask the user to hand control back to Agent in Hi0 (click the handback check button on the Dynamic Island or POST /api/control/handback) to enter AGENT_CONTROL.';
        return this.deny(
          'HUMAN_IN_CONTROL',
          `Channel locked in state ${this.state}; human holds control.`,
          hint,
        );
      }
    }

    if (options?.ref !== undefined) {
      const parsed = parseNodeRef(options.ref);
      if (!parsed) {
        return this.deny('STALE_REF', `Invalid semantic reference: ${options.ref}`);
      }
      if (parsed.epoch !== this.epoch) {
        return this.deny(
          'STALE_EPOCH',
          `Reference epoch ${parsed.epoch} does not match current epoch ${this.epoch}.`,
        );
      }
    }

    return null;
  }

  private deny(code: ErrorCode, message: string, hint?: string): ToolResponse<never> {
    const snap = this.getSnapshot();
    return {
      ok: false,
      epoch: snap.epoch,
      controlState: snap.state,
      ...(snap.state !== 'AGENT_CONTROL' ? { control: describeControlContext(snap) } : {}),
      error: { code, message, ...(hint ? { hint } : {}) },
      disposition: {
        delivery: 'not_delivered',
        retry: 'reobserve_first',
      },
    };
  }
}
