import type { FxEffort, FxModelOptions } from 'libfx';
import type { ManagedEffortMode, ManagedProviderId } from './types.js';

interface SessionEffortState {
  consecutiveToolErrors: number;
  escalated: boolean;
}

export interface ResolveAdaptiveEffortInput {
  sessionId: string;
  providerId: ManagedProviderId;
  model: string;
  effortMode: ManagedEffortMode;
  promptText: string;
  /** True for background / unwatched runs (uses `effort: 'high'`). */
  background?: boolean;
}

const COMPLEX_PROMPT_PATTERNS: readonly RegExp[] = [
  /\b(?:architect|architecture|refactor|root\s*cause|race\s*condition|deadlock|memory\s*leak|security\s*audit|full[-\s]*stack|migration|optimize|benchmark|investigate|diagnose|debug)\b/i,
  /(?:重构|架构|根因|死锁|内存泄漏|安全审计|全栈|迁移|性能优化|深度排查|调试排查)/,
  /```[\s\S]{120,}```/,
  /(?:Error:|Exception:|Traceback|at\s+\S+\s+\([^)]+:\d+:\d+\))/,
];

export function isComplexEngineeringPrompt(promptText: string): boolean {
  const trimmed = promptText.trim();
  if (!trimmed) return false;
  if (trimmed.length >= 600 && trimmed.split(/\r?\n/).length >= 6) {
    return true;
  }
  return COMPLEX_PROMPT_PATTERNS.some((re) => re.test(trimmed));
}

export function isUnsupportedModelCapabilityCode(code: unknown): code is
  | 'LIBFX_MODEL_UNSUPPORTED_FAST'
  | 'LIBFX_MODEL_UNSUPPORTED_EFFORT'
  | 'LIBFX_MODEL_UNSUPPORTED_ULTRAFAST' {
  return (
    code === 'LIBFX_MODEL_UNSUPPORTED_FAST' ||
    code === 'LIBFX_MODEL_UNSUPPORTED_EFFORT' ||
    code === 'LIBFX_MODEL_UNSUPPORTED_ULTRAFAST'
  );
}

/**
 * Adaptive Effort Policy eliminating slow idle thinking ("雷霆大思考") on interactive turns:
 * - `auto_fast` (foreground stage default): starts at `effort: 'low'` (`'medium'` for explicitly
 *   complex build/debug prompts) with `fast: true` when supported.
 * - Escalates to `effort: 'high'` for the next retry turn if 2 consecutive tool errors occur,
 *   then relaxes back once tools succeed.
 * - Background / unwatched runs use `effort: 'high'`.
 * - Caches per-model `LIBFX_MODEL_UNSUPPORTED_FAST` / `LIBFX_MODEL_UNSUPPORTED_EFFORT` boundaries
 *   and produces stripped fallback `FxModelOptions` for transparent zero-drop retries.
 */
export class AdaptiveEffortPolicy {
  private readonly sessionStates = new Map<string, SessionEffortState>();
  private readonly unsupportedFast = new Set<string>();
  private readonly unsupportedEffort = new Set<string>();

  private capabilityKey(providerId: ManagedProviderId, model: string): string {
    return `${providerId}::${model.trim().toLowerCase()}`;
  }

  private getOrCreateSessionState(sessionId: string): SessionEffortState {
    let state = this.sessionStates.get(sessionId);
    if (!state) {
      state = { consecutiveToolErrors: 0, escalated: false };
      this.sessionStates.set(sessionId, state);
    }
    return state;
  }

  getSessionState(sessionId: string): { consecutiveToolErrors: number; escalated: boolean } {
    const state = this.sessionStates.get(sessionId);
    return state
      ? { consecutiveToolErrors: state.consecutiveToolErrors, escalated: state.escalated }
      : { consecutiveToolErrors: 0, escalated: false };
  }

  clearSession(sessionId: string): void {
    this.sessionStates.delete(sessionId);
  }

  resolveModelOptions(input: ResolveAdaptiveEffortInput): FxModelOptions {
    const modelId = input.model.trim();
    const capKey = this.capabilityKey(input.providerId, modelId);
    const sessionState = this.getOrCreateSessionState(input.sessionId);

    let desiredEffort: FxEffort;
    let desiredFast = false;

    if (input.effortMode === 'low' || input.effortMode === 'medium' || input.effortMode === 'high') {
      desiredEffort = input.effortMode;
      desiredFast = false;
    } else if (input.background) {
      desiredEffort = 'high';
      desiredFast = false;
    } else if (sessionState.escalated || sessionState.consecutiveToolErrors >= 2) {
      desiredEffort = 'high';
      desiredFast = false;
    } else if (isComplexEngineeringPrompt(input.promptText)) {
      desiredEffort = 'medium';
      desiredFast = true;
    } else {
      desiredEffort = 'low';
      desiredFast = true;
    }

    const result: FxModelOptions = { id: modelId };
    if (!this.unsupportedEffort.has(capKey)) {
      result.effort = desiredEffort;
    }
    if (desiredFast && !this.unsupportedFast.has(capKey)) {
      result.fast = true;
    }
    return result;
  }

  recordToolOutcome(
    sessionId: string,
    isError: boolean,
  ): { consecutiveToolErrors: number; escalated: boolean } {
    const state = this.getOrCreateSessionState(sessionId);
    if (isError) {
      state.consecutiveToolErrors += 1;
      if (state.consecutiveToolErrors >= 2) {
        state.escalated = true;
      }
    } else {
      state.consecutiveToolErrors = 0;
      state.escalated = false;
    }
    return {
      consecutiveToolErrors: state.consecutiveToolErrors,
      escalated: state.escalated,
    };
  }

  recordTurnCompleted(
    sessionId: string,
    info: { hadToolError: boolean; usedEffort?: string },
  ): void {
    const state = this.sessionStates.get(sessionId);
    if (!state) return;
    if (!info.hadToolError && info.usedEffort === 'high') {
      state.consecutiveToolErrors = 0;
      state.escalated = false;
    }
  }

  /**
   * Records an unsupported model capability reported by `libfx` and returns downgraded
   * `FxModelOptions` for immediate retry, or `null` if no further downgrade applies.
   */
  recordUnsupportedCapability(
    providerId: ManagedProviderId,
    model: string,
    attempted: FxModelOptions,
    errorCode: string | number | undefined,
  ): FxModelOptions | null {
    const capKey = this.capabilityKey(providerId, model);

    if (errorCode === 'LIBFX_MODEL_UNSUPPORTED_FAST' && attempted.fast) {
      this.unsupportedFast.add(capKey);
      const next: FxModelOptions = { id: attempted.id };
      if (attempted.effort && !this.unsupportedEffort.has(capKey)) {
        next.effort = attempted.effort;
      }
      return next;
    }

    if (errorCode === 'LIBFX_MODEL_UNSUPPORTED_ULTRAFAST' && attempted.ultrafast) {
      const next: FxModelOptions = { id: attempted.id };
      if (attempted.effort && !this.unsupportedEffort.has(capKey)) {
        next.effort = attempted.effort;
      }
      return next;
    }

    if (errorCode === 'LIBFX_MODEL_UNSUPPORTED_EFFORT' && attempted.effort !== undefined) {
      this.unsupportedEffort.add(capKey);
      const next: FxModelOptions = { id: attempted.id };
      if (attempted.fast && !this.unsupportedFast.has(capKey)) {
        next.fast = true;
      }
      return next;
    }

    return null;
  }
}
