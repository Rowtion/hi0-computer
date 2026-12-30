import type { ControlState, ErrorCode, ToolResponse } from '@hi0/protocol';
import type { ArbiterSnapshot } from './arbiter.js';
import type { CdpBatchCommand, CdpBatchResult, CdpCallOptions, CdpCommandResult } from './vm-driver.js';

export interface EpochFenceContext {
  /** Expected InputArbiter epoch captured before dispatching an agent action. */
  expectedEpoch?: number;
  /** AbortSignal (e.g. from InputArbiter.getEpochSignal()) that aborts immediately on takeover. */
  signal?: AbortSignal;
}

export interface EpochFenceProvider {
  getSnapshot(): Pick<ArbiterSnapshot, 'state' | 'epoch' | 'locked' | 'idleYielded'>;
  getEpochSignal(): AbortSignal;
  assertAgentEpoch(expectedEpoch: number): ToolResponse<never> | null;
}

export class StaleEpochError extends Error {
  readonly code: ErrorCode = 'STALE_EPOCH';
  readonly expectedEpoch?: number;
  readonly currentEpoch?: number;
  readonly controlState?: ControlState;

  constructor(
    message: string,
    details?: { expectedEpoch?: number; currentEpoch?: number; controlState?: ControlState },
  ) {
    super(message.startsWith('STALE_EPOCH') ? message : `STALE_EPOCH: ${message}`);
    this.name = 'StaleEpochError';
    this.expectedEpoch = details?.expectedEpoch;
    this.currentEpoch = details?.currentEpoch;
    this.controlState = details?.controlState;
  }
}

export function isStaleEpochError(err: unknown): err is StaleEpochError {
  if (err instanceof StaleEpochError) return true;
  return err instanceof Error && (err as Error & { code?: unknown }).code === 'STALE_EPOCH';
}

function describeAbortReason(signal: AbortSignal): string {
  const reason = signal.reason;
  if (reason instanceof Error && reason.message) return reason.message;
  if (typeof reason === 'string' && reason.trim()) return reason.trim();
  return 'aborted by control transition';
}

export function createStaleAbortError(
  operation: string,
  signal: AbortSignal,
  provider?: EpochFenceProvider | null,
  expectedEpoch?: number,
): StaleEpochError {
  const snap = provider?.getSnapshot();
  return new StaleEpochError(`${operation} cancelled (${describeAbortReason(signal)})`, {
    expectedEpoch,
    currentEpoch: snap?.epoch,
    controlState: snap?.state,
  });
}

export function assertEpochFence(
  provider: EpochFenceProvider | null | undefined,
  fence: EpochFenceContext | undefined,
  operation: string,
  options?: { requireAgentControl?: boolean },
): void {
  const snap = provider?.getSnapshot();
  if (fence?.signal?.aborted) {
    throw createStaleAbortError(operation, fence.signal, provider, fence.expectedEpoch);
  }
  if (!provider) return;
  if (fence?.expectedEpoch !== undefined) {
    const denied = provider.assertAgentEpoch(fence.expectedEpoch);
    if (denied) {
      throw new StaleEpochError(
        denied.error?.message ?? `${operation} rejected for stale epoch ${fence.expectedEpoch}`,
        { expectedEpoch: fence.expectedEpoch, currentEpoch: denied.epoch, controlState: denied.controlState },
      );
    }
    return;
  }
  if (options?.requireAgentControl && snap && snap.state !== 'AGENT_CONTROL') {
    throw new StaleEpochError(
      `${operation} rejected because control state is ${snap.state} (epoch ${snap.epoch})`,
      { currentEpoch: snap.epoch, controlState: snap.state },
    );
  }
}

export function composeEpochSignal(
  provider: EpochFenceProvider | null | undefined,
  fence: EpochFenceContext | undefined,
  options?: { includeProviderSignal?: boolean },
): { signal?: AbortSignal; dispose: () => void } {
  const caller = fence?.signal;
  const prov =
    provider && (options?.includeProviderSignal || fence?.expectedEpoch !== undefined)
      ? provider.getEpochSignal()
      : undefined;
  if (!caller || !prov || caller === prov) return { signal: caller ?? prov, dispose: () => undefined };
  const combined = new AbortController();
  const forward = (src: AbortSignal) => {
    if (!combined.signal.aborted) combined.abort(src.reason);
  };
  if (caller.aborted || prov.aborted) {
    forward(caller.aborted ? caller : prov);
    return { signal: combined.signal, dispose: () => undefined };
  }
  const onCaller = () => forward(caller);
  const onProv = () => forward(prov);
  caller.addEventListener('abort', onCaller, { once: true });
  prov.addEventListener('abort', onProv, { once: true });
  return {
    signal: combined.signal,
    dispose: () => {
      caller.removeEventListener('abort', onCaller);
      prov.removeEventListener('abort', onProv);
    },
  };
}

export async function raceWithEpochFence<T>(
  promise: Promise<T>,
  provider: EpochFenceProvider | null | undefined,
  fence: EpochFenceContext | undefined,
  operation: string,
  onAbort?: () => void,
): Promise<T> {
  assertEpochFence(provider, fence, operation);
  const composed = composeEpochSignal(provider, fence);
  const sig = composed.signal;
  if (!sig) {
    try {
      const value = await promise;
      assertEpochFence(provider, fence, operation);
      return value;
    } finally {
      composed.dispose();
    }
  }
  if (sig.aborted) {
    composed.dispose();
    onAbort?.();
    throw createStaleAbortError(operation, sig, provider, fence?.expectedEpoch);
  }
  return await new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (cb: () => void) => {
      if (settled) return;
      settled = true;
      sig.removeEventListener('abort', onSigAbort);
      composed.dispose();
      cb();
    };
    const onSigAbort = () =>
      finish(() => {
        onAbort?.();
        reject(createStaleAbortError(operation, sig, provider, fence?.expectedEpoch));
      });
    sig.addEventListener('abort', onSigAbort, { once: true });
    promise.then(
      (value) =>
        finish(() => {
          try {
            assertEpochFence(provider, fence, operation);
            resolve(value);
          } catch (err) {
            reject(err);
          }
        }),
      (err) => finish(() => reject(err)),
    );
  });
}

export function sleepWithEpochFence(
  ms: number,
  provider: EpochFenceProvider | null | undefined,
  fence: EpochFenceContext | undefined,
  operation: string,
): Promise<void> {
  assertEpochFence(provider, fence, operation);
  const composed = composeEpochSignal(provider, fence);
  const sig = composed.signal;
  if (ms <= 0) {
    composed.dispose();
    return Promise.resolve();
  }
  if (sig?.aborted) {
    composed.dispose();
    return Promise.reject(createStaleAbortError(operation, sig, provider, fence?.expectedEpoch));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      composed.dispose();
      reject(createStaleAbortError(operation, sig!, provider, fence?.expectedEpoch));
    };
    const timer = setTimeout(() => {
      sig?.removeEventListener('abort', onAbort);
      composed.dispose();
      try {
        assertEpochFence(provider, fence, operation);
        resolve();
      } catch (err) {
        reject(err);
      }
    }, ms);
    timer.unref?.();
    sig?.addEventListener('abort', onAbort, { once: true });
  });
}

const READ_ONLY_CDP_METHODS = new Set([
  'Page.captureScreenshot', 'Page.getLayoutMetrics', 'Page.getFrameTree', 'Page.getNavigationHistory',
  'Target.getTargets', 'DOM.getDocument', 'Accessibility.getFullAXTree', 'Browser.getVersion',
]);

export function resolveAgentEpochFence(
  provider: EpochFenceProvider | null | undefined,
  explicitFence: EpochFenceContext | undefined,
  operation: string,
  options?: { allowIdleYieldReadOnly?: boolean },
): EpochFenceContext | undefined {
  if (explicitFence?.expectedEpoch !== undefined || explicitFence?.signal !== undefined) {
    assertEpochFence(provider, explicitFence, operation);
    return explicitFence;
  }
  if (!provider) return undefined;
  const snap = provider.getSnapshot();
  if (snap.state === 'AGENT_CONTROL') {
    return { expectedEpoch: snap.epoch, signal: provider.getEpochSignal() };
  }
  if (options?.allowIdleYieldReadOnly && snap.state === 'HUMAN_TAKEOVER' && !snap.locked && snap.idleYielded) {
    return { signal: provider.getEpochSignal() };
  }
  throw new StaleEpochError(
    `${operation} rejected because control state is ${snap.state} (epoch ${snap.epoch})`,
    { currentEpoch: snap.epoch, controlState: snap.state },
  );
}

const BROWSER_SCOPE_PREFIXES = ['Browser.', 'SystemInfo.'];
const BROWSER_SCOPE_METHODS = new Set([
  'Target.getTargets', 'Target.createTarget', 'Target.closeTarget', 'Target.activateTarget',
  'Target.attachToTarget', 'Target.detachFromTarget', 'Target.setAutoAttach',
  'Target.setDiscoverTargets', 'Target.createBrowserContext', 'Target.disposeBrowserContext',
  'Target.getBrowserContexts',
]);

function isBrowserScopeMethod(method: string): boolean {
  return BROWSER_SCOPE_METHODS.has(method) || BROWSER_SCOPE_PREFIXES.some((prefix) => method.startsWith(prefix));
}

export function extractCdpMouseCursor(
  method: string,
  params?: Record<string, unknown>,
): { x: number; y: number; action: string } | null {
  if (method !== 'Input.dispatchMouseEvent' || !params) return null;
  const x = typeof params.x === 'number' && Number.isFinite(params.x) ? params.x : null;
  const y = typeof params.y === 'number' && Number.isFinite(params.y) ? params.y : null;
  if (x === null || y === null) return null;
  const rawType = typeof params.type === 'string' ? params.type : '';
  if (rawType === 'mousePressed') return { x, y, action: 'click' };
  if (rawType === 'mouseWheel') return { x, y, action: 'scroll' };
  if (rawType === 'mouseMoved') return { x, y, action: 'move' };
  return null;
}

export interface FencedCdpDispatchRuntime {
  readonly epochFence?: EpochFenceProvider;
  validateCommand(method: string, params?: Record<string, unknown>): { ok: true } | { ok: false; error: string };
  getActiveTabId(): string | null;
  isRunning(): boolean;
  isStaleTargetError(error: string): boolean;
  normalizeOptionalTimeoutMs(raw?: number): number | undefined;
  ensureStarted(): Promise<void>;
  touchActivity(): void;
  resolveActiveOrTargetSession(
    targetId?: string,
    timeoutMs?: number,
    owner?: { ownerSessionId?: string | null; ownerClient?: string | null },
  ): Promise<{ targetId: string; sessionId: string }>;
  sendRaw(method: string, params?: Record<string, unknown>, sessionId?: string, timeoutMs?: number, signal?: AbortSignal): Promise<unknown>;
  refreshTargets(): Promise<void>;
}

function makeCdpFailure(targetId: string | null, err: unknown): { ok: false; targetId: string | null; errorCode?: 'STALE_EPOCH'; error: string } {
  return {
    ok: false,
    targetId,
    ...(isStaleEpochError(err) ? { errorCode: 'STALE_EPOCH' as const } : {}),
    error: err instanceof Error ? err.message : String(err),
  };
}

async function dispatchFailure(runtime: FencedCdpDispatchRuntime, targetId: string | null, err: unknown) {
  const failure = makeCdpFailure(targetId, err);
  if (!failure.errorCode && runtime.isRunning() && runtime.isStaleTargetError(failure.error)) {
    await runtime.refreshTargets().catch(() => undefined);
  }
  return failure;
}

export function resolveFencedScriptKeySpec(
  rawKey: string,
  extraModifiers = 0,
): { key: string; code?: string; text?: string; windowsVirtualKeyCode?: number; modifiers: number } {
  let modifiers =
    typeof extraModifiers === 'number' && Number.isFinite(extraModifiers)
      ? Math.max(0, Math.floor(extraModifiers))
      : 0;
  const parts = rawKey.split('+').map((p) => p.trim()).filter(Boolean);
  const baseRaw = parts.length > 0 ? parts[parts.length - 1]! : rawKey;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const mod = parts[i]!.toLowerCase();
    if (mod === 'alt' || mod === 'option') modifiers |= 1;
    else if (mod === 'ctrl' || mod === 'control') modifiers |= 2;
    else if (mod === 'meta' || mod === 'cmd' || mod === 'command' || mod === 'super') modifiers |= 4;
    else if (mod === 'shift') modifiers |= 8;
  }
  const low = baseRaw.toLowerCase();
  const specialMap: Record<string, { key: string; code: string; vk: number; text?: string }> = {
    arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
    left: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
    arrowup: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
    up: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
    arrowright: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
    right: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
    arrowdown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
    down: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
    enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
    return: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
    space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
    ' ': { key: ' ', code: 'Space', vk: 32, text: ' ' },
    escape: { key: 'Escape', code: 'Escape', vk: 27 },
    esc: { key: 'Escape', code: 'Escape', vk: 27 },
    tab: { key: 'Tab', code: 'Tab', vk: 9 },
    backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
    delete: { key: 'Delete', code: 'Delete', vk: 46 },
    home: { key: 'Home', code: 'Home', vk: 36 },
    end: { key: 'End', code: 'End', vk: 35 },
    pageup: { key: 'PageUp', code: 'PageUp', vk: 33 },
    pagedown: { key: 'PageDown', code: 'PageDown', vk: 34 },
  };
  const special = specialMap[low];
  if (special) {
    return {
      key: special.key,
      code: special.code,
      windowsVirtualKeyCode: special.vk,
      ...(special.text !== undefined && (modifiers & (1 | 2 | 4)) === 0 ? { text: special.text } : {}),
      modifiers,
    };
  }
  if (/^f([1-9]|1[0-2])$/i.test(baseRaw)) {
    const n = Number(baseRaw.slice(1));
    return { key: `F${n}`, code: `F${n}`, windowsVirtualKeyCode: 111 + n, modifiers };
  }
  if (baseRaw.length === 1) {
    const ch = baseRaw;
    const upper = ch.toUpperCase();
    const hasCommandMod = (modifiers & (1 | 2 | 4)) !== 0;
    if (/^[A-Z]$/.test(upper)) {
      if (ch !== ch.toLowerCase()) modifiers |= 8;
      return { key: ch, code: `Key${upper}`, windowsVirtualKeyCode: upper.charCodeAt(0), ...(!hasCommandMod ? { text: ch } : {}), modifiers };
    }
    if (/^[0-9]$/.test(ch)) {
      return { key: ch, code: `Digit${ch}`, windowsVirtualKeyCode: ch.charCodeAt(0), ...(!hasCommandMod ? { text: ch } : {}), modifiers };
    }
    return { key: ch, ...(!hasCommandMod ? { text: ch } : {}), modifiers };
  }
  return { key: baseRaw, modifiers };
}

export async function executeFencedCdpCommand<T = unknown>(
  runtime: FencedCdpDispatchRuntime,
  method: string,
  params?: Record<string, unknown>,
  targetId?: string,
  options?: CdpCallOptions & { ownerSessionId?: string | null; ownerClient?: string | null },
): Promise<CdpCommandResult<T>> {
  const check = runtime.validateCommand(method, params);
  if (!check.ok) return { ok: false, targetId: targetId ?? runtime.getActiveTabId(), error: check.error };
  let fence: EpochFenceContext | undefined;
  try {
    fence = resolveAgentEpochFence(runtime.epochFence, options, `cdp:${method}`, {
      allowIdleYieldReadOnly: READ_ONLY_CDP_METHODS.has(method.trim()),
    });
  } catch (err) {
    return makeCdpFailure(targetId ?? runtime.getActiveTabId(), err);
  }
  const timeoutMs = runtime.normalizeOptionalTimeoutMs(options?.timeoutMs);
  const deadlineAt = timeoutMs !== undefined ? Date.now() + timeoutMs : undefined;
  const remMs = (): number | undefined => {
    if (deadlineAt === undefined) return undefined;
    const rem = deadlineAt - Date.now();
    if (rem <= 0) throw new Error(`CDP command timed out after ${timeoutMs}ms: ${method}`);
    return rem;
  };
  const composed = composeEpochSignal(runtime.epochFence, fence);
  try {
    await raceWithEpochFence(runtime.ensureStarted(), runtime.epochFence, fence, `cdp:${method}:start`);
    assertEpochFence(runtime.epochFence, fence, `cdp:${method}`);
    runtime.touchActivity();
    if (!targetId && isBrowserScopeMethod(method)) {
      const result = (await runtime.sendRaw(method, params, undefined, remMs(), composed.signal)) as T;
      return { ok: true, targetId: null, sessionId: null, result };
    }
    const resolved = await raceWithEpochFence(runtime.resolveActiveOrTargetSession(targetId, remMs(), options), runtime.epochFence, fence, `cdp:${method}:session`);
    assertEpochFence(runtime.epochFence, fence, `cdp:${method}`);
    const result = (await runtime.sendRaw(method, params, resolved.sessionId, remMs(), composed.signal)) as T;
    return { ok: true, targetId: resolved.targetId, sessionId: resolved.sessionId, result };
  } catch (err) {
    return await dispatchFailure(runtime, targetId ?? runtime.getActiveTabId(), err);
  } finally {
    composed.dispose();
  }
}

export async function executeFencedCdpBatch(
  runtime: FencedCdpDispatchRuntime,
  commands: readonly CdpBatchCommand[],
  targetId?: string,
  options?: CdpCallOptions & { ownerSessionId?: string | null; ownerClient?: string | null },
): Promise<CdpBatchResult> {
  const timeoutMs = runtime.normalizeOptionalTimeoutMs(options?.timeoutMs);
  let allReadOnly = commands.length > 0;
  for (const cmd of commands) {
    const check = runtime.validateCommand(cmd.method, cmd.params);
    if (!check.ok) return { ok: false, targetId: targetId ?? runtime.getActiveTabId(), error: check.error };
    if (!READ_ONLY_CDP_METHODS.has(cmd.method.trim())) allReadOnly = false;
  }
  let fence: EpochFenceContext | undefined;
  try {
    fence = resolveAgentEpochFence(runtime.epochFence, options, 'cdpBatch', { allowIdleYieldReadOnly: allReadOnly });
  } catch (err) {
    return makeCdpFailure(targetId ?? runtime.getActiveTabId(), err);
  }
  const composed = composeEpochSignal(runtime.epochFence, fence);
  try {
    await raceWithEpochFence(runtime.ensureStarted(), runtime.epochFence, fence, 'cdpBatch:start');
    assertEpochFence(runtime.epochFence, fence, 'cdpBatch');
    runtime.touchActivity();
    const resolved = await raceWithEpochFence(runtime.resolveActiveOrTargetSession(targetId, timeoutMs, options), runtime.epochFence, fence, 'cdpBatch:session');
    assertEpochFence(runtime.epochFence, fence, 'cdpBatch');
    const planned = commands.map((cmd) => ({ cmd, sessionForCmd: !targetId && isBrowserScopeMethod(cmd.method) ? undefined : resolved.sessionId }));
    const hasMixed = planned.length > 1 && planned.some((item) => item.sessionForCmd !== planned[0]!.sessionForCmd);
    let results: unknown[];
    if (hasMixed) {
      results = [];
      for (const { cmd, sessionForCmd } of planned) {
        assertEpochFence(runtime.epochFence, fence, `cdpBatch:${cmd.method}`);
        results.push(await runtime.sendRaw(cmd.method, cmd.params, sessionForCmd, timeoutMs, composed.signal));
      }
    } else {
      results = await Promise.all(planned.map(({ cmd, sessionForCmd }) => runtime.sendRaw(cmd.method, cmd.params, sessionForCmd, timeoutMs, composed.signal)));
    }
    return { ok: true, targetId: resolved.targetId, sessionId: resolved.sessionId, results };
  } catch (err) {
    return await dispatchFailure(runtime, targetId ?? runtime.getActiveTabId(), err);
  } finally {
    composed.dispose();
  }
}
