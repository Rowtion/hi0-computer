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
  /** Number of attached input images on this turn. */
  imageCount?: number;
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

function isSimpleGeminiPrompt(promptText: string, imageCount = 0): boolean {
  if (imageCount > 0) return false;
  const trimmed = promptText.trim();
  if (!trimmed) return true;
  if (trimmed.length > 240 || trimmed.split(/\r?\n/).length > 4) {
    return false;
  }
  if (/```/.test(trimmed)) {
    return false;
  }
  return !isComplexEngineeringPrompt(trimmed);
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
 * Adaptive Effort Policy aligned with `fx` CLI's native `"default"` dynamic reasoning:
 * - `auto_fast` (foreground default): uses `effort: 'default'` so frontier models dynamically
 *   allocate reasoning tokens per step (instead of throttling visual inspection down to `'low'`),
 *   stepping up explicitly to `'medium'` on heavy architecture/debug prompts. Does not blindly
 *   force `fast: true` on providers that lack a fast lane.
 * - Escalates to `effort: 'high'` for the next retry turn if 2 consecutive tool errors occur,
 *   then relaxes back to `'default'` once tools succeed.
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

    if (input.effortMode === 'low' || input.effortMode === 'medium' || input.effortMode === 'high') {
      desiredEffort = input.effortMode;
    } else if (input.background) {
      desiredEffort = 'high';
    } else if (sessionState.escalated || sessionState.consecutiveToolErrors >= 2) {
      desiredEffort = input.providerId === 'gemini' ? 'medium' : 'high';
    } else if (input.providerId === 'gemini') {
      // On Google `/v1beta/interactions`, `thinking_level: "high"` (or `'default'`) causes 25-33s
      // silent stalls before tool-call JSON finishes streaming. Use `'low'` for brief, simple
      // non-image foreground prompts and `'medium'` for complex, image, or escalated prompts (never `'high'` in foreground `auto_fast`).
      desiredEffort = isSimpleGeminiPrompt(input.promptText, input.imageCount ?? 0)
        ? 'low'
        : 'medium';
    } else if (isComplexEngineeringPrompt(input.promptText)) {
      desiredEffort = 'medium';
    } else {
      desiredEffort = 'default';
    }

    const result: FxModelOptions = { id: modelId };
    if (desiredEffort === 'default' || !this.unsupportedEffort.has(capKey)) {
      result.effort = desiredEffort;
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
