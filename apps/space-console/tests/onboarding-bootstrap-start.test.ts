import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import {
  awaitAgentChangedRefresh,
  computeOnboardingErrorVisibility,
  ensureOnboardingSpaceInitialized,
  parseBootstrapStartResponse,
  requestBootstrapStart,
  runOnboardingPrewarm,
  shouldClearBootstrapStartError,
  type RuntimeBootstrapSnapshot,
} from '../src/onboarding/bootstrap-start';

const FALLBACK_ERROR = 'Failed to start runtime';

function makeSnapshot(overrides: Partial<RuntimeBootstrapSnapshot> = {}): RuntimeBootstrapSnapshot {
  return {
    phase: 'idle',
    ready: false,
    downloadedBytes: 0,
    totalBytes: 0,
    percent: 0,
    speedBps: 0,
    error: null,
    ...overrides,
  };
}

test('parseBootstrapStartResponse rejects HTTP 501 with server error message', () => {
  const result = parseBootstrapStartResponse(
    false,
    { ok: false, error: 'Bootstrap manager not configured' },
    FALLBACK_ERROR,
  );
  assert.deepEqual(result, {
    ok: false,
    error: 'Bootstrap manager not configured',
  });
});

test('parseBootstrapStartResponse rejects HTTP 200 { ok: false } and non-2xx { ok: true }', () => {
  const payloadFalseWithError = parseBootstrapStartResponse(
    true,
    { ok: false, error: 'Engine unavailable' },
    FALLBACK_ERROR,
  );
  assert.deepEqual(payloadFalseWithError, {
    ok: false,
    error: 'Engine unavailable',
  });

  const payloadFalseWithoutError = parseBootstrapStartResponse(
    true,
    { ok: false },
    FALLBACK_ERROR,
  );
  assert.deepEqual(payloadFalseWithoutError, {
    ok: false,
    error: FALLBACK_ERROR,
  });

  const non2xxWithOkTrue = parseBootstrapStartResponse(
    false,
    { ok: true },
    FALLBACK_ERROR,
  );
  assert.deepEqual(non2xxWithOkTrue, {
    ok: false,
    error: FALLBACK_ERROR,
  });

  const malformedBody = parseBootstrapStartResponse(false, null, FALLBACK_ERROR);
  assert.deepEqual(malformedBody, {
    ok: false,
    error: FALLBACK_ERROR,
  });
});

test('parseBootstrapStartResponse accepts VM-only HTTP 200 { ok: true } without bootstrap snapshot', () => {
  const result = parseBootstrapStartResponse(true, { ok: true }, FALLBACK_ERROR);
  assert.deepEqual(result, {
    ok: true,
    bootstrap: null,
  });
});

test('parseBootstrapStartResponse accepts HTTP 200 { ok: true, bootstrap } with snapshot', () => {
  const snapshot = makeSnapshot({ phase: 'checking' });
  const result = parseBootstrapStartResponse(
    true,
    { ok: true, bootstrap: snapshot },
    FALLBACK_ERROR,
  );
  assert.deepEqual(result, {
    ok: true,
    bootstrap: snapshot,
  });
});

test('requestBootstrapStart returns explicit error on 501, network failure, and non-JSON response', async () => {
  const res501 = await requestBootstrapStart(
    async () => ({
      ok: false,
      json: async () => ({ ok: false, error: 'Bootstrap manager not configured' }),
    }),
    FALLBACK_ERROR,
  );
  assert.deepEqual(res501, {
    ok: false,
    error: 'Bootstrap manager not configured',
  });

  const networkErr = await requestBootstrapStart(async () => {
    throw new TypeError('Failed to fetch');
  }, FALLBACK_ERROR);
  assert.deepEqual(networkErr, {
    ok: false,
    error: 'Failed to fetch',
  });

  const emptyThrownErr = await requestBootstrapStart(async () => {
    throw new Error('   ');
  }, FALLBACK_ERROR);
  assert.deepEqual(emptyThrownErr, {
    ok: false,
    error: FALLBACK_ERROR,
  });

  const invalidJson500 = await requestBootstrapStart(
    async () => ({
      ok: false,
      json: async () => {
        throw new SyntaxError('Unexpected token <');
      },
    }),
    FALLBACK_ERROR,
  );
  assert.deepEqual(invalidJson500, {
    ok: false,
    error: FALLBACK_ERROR,
  });
});

test('requestBootstrapStart succeeds in VM-only mode and passes POST forceRetry payload', async () => {
  let capturedUrl = '';
  let capturedInit: RequestInit | undefined;
  const result = await requestBootstrapStart(async (url, init) => {
    capturedUrl = url;
    capturedInit = init;
    return {
      ok: true,
      json: async () => ({ ok: true }),
    };
  }, FALLBACK_ERROR);

  assert.equal(capturedUrl, '/api/system/bootstrap/start');
  assert.equal(capturedInit?.method, 'POST');
  assert.equal(capturedInit?.body, JSON.stringify({ forceRetry: true }));
  assert.deepEqual(result, { ok: true, bootstrap: null });
});

test('computeOnboardingErrorVisibility keeps CTA and wsError visible when pre-confirm start fails', () => {
  const ui = computeOnboardingErrorVisibility({
    reconfigureMode: false,
    confirmed: false,
    bootstrap: makeSnapshot({ phase: 'idle' }),
    bootstrapStartError: null,
    wsError: 'Bootstrap manager not configured',
    setupStep: 'login',
  });

  assert.equal(ui.isReady, false);
  assert.equal(ui.isError, false);
  assert.equal(ui.hidePrimaryFooterCta, false);
  assert.equal(ui.hideWorkspaceFooter, false);
  assert.equal(ui.showWorkspaceError, true);
});

test('computeOnboardingErrorVisibility surfaces post-confirmation retry failure in error bar and keeps Retry CTA visible', () => {
  const retryFailOverIdle = computeOnboardingErrorVisibility({
    reconfigureMode: false,
    confirmed: true,
    bootstrap: makeSnapshot({ phase: 'need_container_cli', error: null }),
    bootstrapStartError: 'Bootstrap manager not configured',
    wsError: null,
    setupStep: 'login',
  });

  assert.equal(retryFailOverIdle.isReady, false);
  assert.equal(retryFailOverIdle.isError, true);
  assert.equal(retryFailOverIdle.errorBarMessage, 'Bootstrap manager not configured');
  assert.equal(retryFailOverIdle.hidePrimaryFooterCta, false);

  const retryFailOverridesPriorError = computeOnboardingErrorVisibility({
    reconfigureMode: false,
    confirmed: true,
    bootstrap: makeSnapshot({ phase: 'error', error: 'Previous download error' }),
    bootstrapStartError: 'Failed to fetch',
    wsError: null,
    setupStep: 'login',
  });

  assert.equal(retryFailOverridesPriorError.isError, true);
  assert.equal(retryFailOverridesPriorError.errorBarMessage, 'Failed to fetch');
  assert.equal(retryFailOverridesPriorError.hidePrimaryFooterCta, false);
});

test('computeOnboardingErrorVisibility hides CTA during active startup and clears error when ready', () => {
  const running = computeOnboardingErrorVisibility({
    reconfigureMode: false,
    confirmed: true,
    bootstrap: makeSnapshot({ phase: 'downloading' }),
    bootstrapStartError: null,
    wsError: null,
    setupStep: 'login',
  });
  assert.equal(running.isReady, false);
  assert.equal(running.isError, false);
  assert.equal(running.errorBarMessage, null);
  assert.equal(running.hidePrimaryFooterCta, true);

  const ready = computeOnboardingErrorVisibility({
    reconfigureMode: false,
    confirmed: true,
    bootstrap: makeSnapshot({ phase: 'ready', ready: true }),
    bootstrapStartError: 'Stale error',
    wsError: null,
    setupStep: 'login',
  });
  assert.equal(ready.isReady, true);
  assert.equal(ready.isError, false);
  assert.equal(ready.errorBarMessage, null);
});

test('shouldClearBootstrapStartError clears on active or ready phases and preserves on idle/error/need_container_cli', () => {
  assert.equal(shouldClearBootstrapStartError(null), false);
  assert.equal(shouldClearBootstrapStartError(makeSnapshot({ phase: 'idle' })), false);
  assert.equal(shouldClearBootstrapStartError(makeSnapshot({ phase: 'error' })), false);
  assert.equal(
    shouldClearBootstrapStartError(makeSnapshot({ phase: 'need_container_cli' })),
    false,
  );
  assert.equal(shouldClearBootstrapStartError(makeSnapshot({ phase: 'checking' })), true);
  assert.equal(shouldClearBootstrapStartError(makeSnapshot({ phase: 'downloading' })), true);
  assert.equal(shouldClearBootstrapStartError(makeSnapshot({ phase: 'starting_vm' })), true);
  assert.equal(
    shouldClearBootstrapStartError(makeSnapshot({ phase: 'ready', ready: true })),
    true,
  );
});

test('awaitAgentChangedRefresh awaits async status refresh before unlocking wake controls', async () => {
  let configured = false;
  let savingVoiceKey = true;
  let resolveRefresh!: () => void;
  const refreshPromise = new Promise<void>((resolve) => {
    resolveRefresh = () => {
      configured = true;
      resolve();
    };
  });

  const verificationFlow = (async () => {
    try {
      await awaitAgentChangedRefresh(() => refreshPromise);
    } finally {
      savingVoiceKey = false;
    }
  })();

  // Still awaiting refreshStatus(): wake controls remain locked until configured updates
  await Promise.resolve();
  assert.equal(savingVoiceKey, true);
  assert.equal(configured, false);

  resolveRefresh();
  await verificationFlow;
  assert.equal(savingVoiceKey, false);
  assert.equal(configured, true);
});

test('awaitAgentChangedRefresh handles missing, sync, and failing refreshStatus gracefully', async () => {
  await awaitAgentChangedRefresh(undefined);

  let syncCalled = false;
  await awaitAgentChangedRefresh(() => {
    syncCalled = true;
  });
  assert.equal(syncCalled, true);

  let unlocked = false;
  try {
    await awaitAgentChangedRefresh(() => Promise.reject(new Error('network timeout')));
  } finally {
    unlocked = true;
  }
  assert.equal(unlocked, true);

  let unlockedAfterThrow = false;
  try {
    await awaitAgentChangedRefresh(() => {
      throw new Error('sync failure');
    });
  } finally {
    unlockedAfterThrow = true;
  }
  assert.equal(unlockedAfterThrow, true);
});

test('runOnboardingPrewarm fires POST /api/system/bootstrap/start before slow GET /api/status resolves', async () => {
  const events: string[] = [];
  let resolveStatus!: (res: { ok: boolean; json: () => Promise<unknown> }) => void;
  const statusPromise = new Promise<{ ok: boolean; json: () => Promise<unknown> }>((resolve) => {
    resolveStatus = resolve;
  });

  let prewarmStarted = false;
  let confirmed = false;
  let latestBootstrap: RuntimeBootstrapSnapshot | null = null;
  let selectedDir = '';
  let vmAlreadyLiveCalls = 0;

  await runOnboardingPrewarm({
    fetchFn: async (input, init) => {
      events.push(`${init?.method ?? 'GET'} ${input}`);
      if (input === '/api/status') {
        return statusPromise;
      }
      if (input === '/api/system/bootstrap') {
        return {
          ok: true,
          json: async () => ({ ok: true, bootstrap: makeSnapshot({ phase: 'idle', ready: false }) }),
        };
      }
      if (input === '/api/system/bootstrap/start') {
        assert.equal(init?.method, 'POST');
        assert.equal(init?.body, JSON.stringify({ forceRetry: false }));
        return {
          ok: true,
          json: async () => ({
            ok: true,
            bootstrap: makeSnapshot({ phase: 'checking', ready: false }),
          }),
        };
      }
      throw new Error(`Unexpected fetch: ${input}`);
    },
    isCancelled: () => false,
    hasStartedPrewarm: () => prewarmStarted,
    markPrewarmStarted: () => {
      prewarmStarted = true;
    },
    spaceInitialized: false,
    targetDir: '/Users/alice/Hi0',
    selectSpaceDir: async (dir) => {
      events.push(`selectSpaceDir ${dir}`);
      return { ok: true, spaceDir: dir };
    },
    onSpaceSelected: (dir) => {
      selectedDir = dir;
    },
    onBootstrap: (snap) => {
      latestBootstrap = snap;
    },
    onClearWsError: () => {},
    onClearBootstrapStartError: () => {},
    onConfirmed: () => {
      confirmed = true;
    },
    onVmAlreadyLive: () => {
      vmAlreadyLiveCalls += 1;
    },
  });

  // POST /api/system/bootstrap/start MUST have already fired while GET /api/status is still pending
  assert.ok(events.includes('POST /api/system/bootstrap/start'));
  assert.equal(selectedDir, '/Users/alice/Hi0');
  assert.equal(confirmed, true);
  assert.equal((latestBootstrap as RuntimeBootstrapSnapshot | null)?.phase, 'checking');
  assert.equal(vmAlreadyLiveCalls, 0);

  // When slow GET /api/status later resolves reporting a live VM, onboarding transitions directly to ready
  resolveStatus({
    ok: true,
    json: async () => ({ ok: true, vm: { waylandReady: true, vmRunning: true } }),
  });
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(vmAlreadyLiveCalls, 1);
  assert.equal(
    events.filter((e) => e === 'POST /api/system/bootstrap/start').length,
    1,
    'must never duplicate POST /api/system/bootstrap/start',
  );
});

test('runOnboardingPrewarm skips POST /api/system/bootstrap/start when blocked for recovery or already started', async () => {
  const startCalls: string[] = [];
  let prewarmStarted = false;

  await runOnboardingPrewarm({
    fetchFn: async (input, init) => {
      if (input === '/api/system/bootstrap/start') {
        startCalls.push(`${init?.method ?? 'GET'} ${input}`);
        return { ok: true, json: async () => ({ ok: true }) };
      }
      if (input === '/api/system/bootstrap') {
        return {
          ok: true,
          json: async () => ({
            ok: true,
            bootstrap: makeSnapshot({ phase: 'need_container_cli', ready: false }),
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({ ok: true, vm: { waylandReady: false, vmRunning: false } }),
      };
    },
    isCancelled: () => false,
    hasStartedPrewarm: () => prewarmStarted,
    markPrewarmStarted: () => {
      prewarmStarted = true;
    },
    spaceInitialized: true,
    targetDir: '/Users/alice/Hi0',
    selectSpaceDir: async (dir) => ({ ok: true, spaceDir: dir }),
    onSpaceSelected: () => {},
    onBootstrap: () => {},
    onClearWsError: () => {},
    onClearBootstrapStartError: () => {},
    onConfirmed: () => {},
    onVmAlreadyLive: () => {
      throw new Error('should not transition to ready when blocked for recovery');
    },
  });

  assert.equal(startCalls.length, 0);
  assert.equal(prewarmStarted, true);
});

test('runOnboardingPrewarm does not prematurely jump to ready when slow GET /api/status observes mid-boot vmRunning=true with waylandReady=false', async () => {
  let resolveStatus!: (res: { ok: boolean; json: () => Promise<unknown> }) => void;
  const statusPromise = new Promise<{ ok: boolean; json: () => Promise<unknown> }>((resolve) => {
    resolveStatus = resolve;
  });
  let prewarmStarted = false;
  let vmAlreadyLiveCalls = 0;

  await runOnboardingPrewarm({
    fetchFn: async (input) => {
      if (input === '/api/status') return statusPromise;
      if (input === '/api/system/bootstrap') {
        return {
          ok: true,
          json: async () => ({ ok: true, bootstrap: makeSnapshot({ phase: 'idle', ready: false }) }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          ok: true,
          bootstrap: makeSnapshot({ phase: 'starting_vm', ready: false }),
        }),
      };
    },
    isCancelled: () => false,
    hasStartedPrewarm: () => prewarmStarted,
    markPrewarmStarted: () => {
      prewarmStarted = true;
    },
    spaceInitialized: true,
    targetDir: '/Users/alice/Hi0',
    selectSpaceDir: async (dir) => ({ ok: true, spaceDir: dir }),
    onSpaceSelected: () => {},
    onBootstrap: () => {},
    onClearWsError: () => {},
    onClearBootstrapStartError: () => {},
    onConfirmed: () => {},
    onVmAlreadyLive: () => {
      vmAlreadyLiveCalls += 1;
    },
  });

  resolveStatus({
    ok: true,
    json: async () => ({ ok: true, vm: { vmRunning: true, waylandReady: false } }),
  });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(vmAlreadyLiveCalls, 0, 'mid-boot vmRunning=true with waylandReady=false must not mark bootstrap ready');
});

test('runOnboardingPrewarm applies ready state even when GET /api/status resolves with waylandReady=true before GET /api/system/bootstrap resolves with ready=true', async () => {
  let resolveBootstrap!: (res: { ok: boolean; json: () => Promise<unknown> }) => void;
  const bootstrapPromise = new Promise<{ ok: boolean; json: () => Promise<unknown> }>((resolve) => {
    resolveBootstrap = resolve;
  });
  let prewarmStarted = false;
  const appliedBootstraps: Array<RuntimeBootstrapSnapshot | null> = [];
  let confirmed = false;

  const runPromise = runOnboardingPrewarm({
    fetchFn: async (input) => {
      if (input === '/api/status') {
        return {
          ok: true,
          json: async () => ({ ok: true, vm: { vmRunning: true, waylandReady: true } }),
        };
      }
      if (input === '/api/system/bootstrap') {
        return bootstrapPromise;
      }
      throw new Error(`Unexpected call to ${input}`);
    },
    isCancelled: () => false,
    hasStartedPrewarm: () => prewarmStarted,
    markPrewarmStarted: () => {
      prewarmStarted = true;
    },
    spaceInitialized: true,
    targetDir: '/Users/alice/Hi0',
    selectSpaceDir: async (dir) => ({ ok: true, spaceDir: dir }),
    onSpaceSelected: () => {},
    onBootstrap: (snap) => {
      appliedBootstraps.push(snap);
    },
    onClearWsError: () => {},
    onClearBootstrapStartError: () => {},
    onConfirmed: () => {
      confirmed = true;
    },
    onVmAlreadyLive: (snap) => {
      appliedBootstraps.push(snap);
      confirmed = true;
    },
  });

  // Let /api/status resolve first so vmAlreadyLive=true before /api/system/bootstrap returns ready=true
  await new Promise((r) => setTimeout(r, 0));
  resolveBootstrap({
    ok: true,
    json: async () => ({ ok: true, bootstrap: makeSnapshot({ phase: 'ready', ready: true }) }),
  });
  await runPromise;

  assert.equal(confirmed, true, 'Act 0 must confirm ready instead of staying stuck on Checking...');
  assert.equal(
    appliedBootstraps[appliedBootstraps.length - 1]?.ready,
    true,
    'Act 0 must receive ready bootstrap snapshot',
  );
});

test('runOnboardingPrewarm selects space dir after empty targetDir on mount hydrates without duplicating bootstrap start', async () => {
  const startCalls: string[] = [];
  const selectedDirs: string[] = [];
  let prewarmStarted = false;
  let spaceSelectStarted = false;
  let spaceInitialized = false;

  const makeFetch = () => async (input: string, init?: RequestInit) => {
    if (input === '/api/status') {
      return {
        ok: true,
        json: async () => ({ ok: true, vm: { waylandReady: false, vmRunning: false } }),
      };
    }
    if (input === '/api/system/bootstrap') {
      return {
        ok: true,
        json: async () => ({
          ok: true,
          bootstrap: makeSnapshot({ phase: prewarmStarted ? 'checking' : 'idle', ready: false }),
        }),
      };
    }
    if (input === '/api/system/bootstrap/start') {
      startCalls.push(`${init?.method ?? 'GET'} ${input}`);
      return {
        ok: true,
        json: async () => ({
          ok: true,
          bootstrap: makeSnapshot({ phase: 'checking', ready: false }),
        }),
      };
    }
    throw new Error(`Unexpected fetch: ${input}`);
  };

  // Run 1: mount before /api/space hydrates defaultSpaceDir
  await runOnboardingPrewarm({
    fetchFn: makeFetch(),
    isCancelled: () => false,
    hasStartedPrewarm: () => prewarmStarted,
    markPrewarmStarted: () => {
      prewarmStarted = true;
    },
    hasStartedSpaceSelect: () => spaceSelectStarted,
    markSpaceSelectStarted: () => {
      spaceSelectStarted = true;
    },
    resetSpaceSelectStarted: () => {
      spaceSelectStarted = false;
    },
    spaceInitialized,
    targetDir: '',
    selectSpaceDir: async (dir) => {
      selectedDirs.push(dir);
      return { ok: true, spaceDir: dir };
    },
    onSpaceSelected: () => {
      spaceInitialized = true;
    },
    onBootstrap: () => {},
    onClearWsError: () => {},
    onClearBootstrapStartError: () => {},
    onConfirmed: () => {},
    onVmAlreadyLive: () => {},
  });

  assert.equal(prewarmStarted, true);
  assert.equal(spaceSelectStarted, false);
  assert.equal(spaceInitialized, false);
  assert.equal(selectedDirs.length, 0);
  assert.equal(startCalls.length, 1);

  // Run 2: /api/space hydrates defaultSpaceDir; selectSpaceDir must run while bootstrap/start stays latched
  await runOnboardingPrewarm({
    fetchFn: makeFetch(),
    isCancelled: () => false,
    hasStartedPrewarm: () => prewarmStarted,
    markPrewarmStarted: () => {
      prewarmStarted = true;
    },
    hasStartedSpaceSelect: () => spaceSelectStarted,
    markSpaceSelectStarted: () => {
      spaceSelectStarted = true;
    },
    resetSpaceSelectStarted: () => {
      spaceSelectStarted = false;
    },
    spaceInitialized,
    targetDir: '/Users/alice/Hi0',
    selectSpaceDir: async (dir) => {
      selectedDirs.push(dir);
      return { ok: true, spaceDir: dir };
    },
    onSpaceSelected: () => {
      spaceInitialized = true;
    },
    onBootstrap: () => {},
    onClearWsError: () => {},
    onClearBootstrapStartError: () => {},
    onConfirmed: () => {},
    onVmAlreadyLive: () => {},
  });

  assert.deepEqual(selectedDirs, ['/Users/alice/Hi0']);
  assert.equal(spaceInitialized, true);
  assert.equal(spaceSelectStarted, true);
  assert.equal(startCalls.length, 1, 'POST /api/system/bootstrap/start must only fire once');
});

test('runOnboardingPrewarm retries failed selectSpaceDir without latching failure or duplicating bootstrap start', async () => {
  const startCalls: string[] = [];
  let selectAttempts = 0;
  let prewarmStarted = false;
  let spaceSelectStarted = false;
  let spaceInitialized = false;
  let resolvedDir = '';

  const baseOptions = () => ({
    fetchFn: async (input: string, init?: RequestInit) => {
      if (input === '/api/status') {
        return {
          ok: true,
          json: async () => ({ ok: true, vm: { waylandReady: false, vmRunning: false } }),
        };
      }
      if (input === '/api/system/bootstrap') {
        return {
          ok: true,
          json: async () => ({
            ok: true,
            bootstrap: makeSnapshot({ phase: prewarmStarted ? 'checking' : 'idle', ready: false }),
          }),
        };
      }
      if (input === '/api/system/bootstrap/start') {
        startCalls.push(`${init?.method ?? 'GET'} ${input}`);
        return {
          ok: true,
          json: async () => ({
            ok: true,
            bootstrap: makeSnapshot({ phase: 'checking', ready: false }),
          }),
        };
      }
      throw new Error(`Unexpected fetch: ${input}`);
    },
    isCancelled: () => false,
    hasStartedPrewarm: () => prewarmStarted,
    markPrewarmStarted: () => {
      prewarmStarted = true;
    },
    hasStartedSpaceSelect: () => spaceSelectStarted,
    markSpaceSelectStarted: () => {
      spaceSelectStarted = true;
    },
    resetSpaceSelectStarted: () => {
      spaceSelectStarted = false;
    },
    spaceInitialized,
    targetDir: '/Users/alice/Hi0',
    selectSpaceDir: async (dir: string) => {
      selectAttempts += 1;
      if (selectAttempts === 1) {
        return { ok: false };
      }
      return { ok: true, spaceDir: dir };
    },
    onSpaceSelected: (dir: string) => {
      spaceInitialized = true;
      resolvedDir = dir;
    },
    onBootstrap: () => {},
    onClearWsError: () => {},
    onClearBootstrapStartError: () => {},
    onConfirmed: () => {},
    onVmAlreadyLive: () => {},
  });

  // Attempt 1 fails selectSpaceDir -> guard resets so retry is allowed, bootstrap/start still runs once
  await runOnboardingPrewarm(baseOptions());
  assert.equal(selectAttempts, 1);
  assert.equal(spaceInitialized, false);
  assert.equal(spaceSelectStarted, false);
  assert.equal(startCalls.length, 1);

  // Attempt 2 retries selectSpaceDir -> succeeds without re-invoking bootstrap/start
  await runOnboardingPrewarm(baseOptions());
  assert.equal(selectAttempts, 2);
  assert.equal(spaceInitialized, true);
  assert.equal(resolvedDir, '/Users/alice/Hi0');
  assert.equal(spaceSelectStarted, true);
  assert.equal(startCalls.length, 1);
});

test('runOnboardingPrewarm deduplicates concurrent selectSpaceDir calls and still initializes when VM is already live', async () => {
  let resolveSelect!: (res: { ok: boolean; spaceDir?: string }) => void;
  const pendingSelect = new Promise<{ ok: boolean; spaceDir?: string }>((resolve) => {
    resolveSelect = resolve;
  });

  let selectCalls = 0;
  let prewarmStarted = false;
  let spaceSelectStarted = false;
  let spaceInitialized = false;
  let vmLiveCalls = 0;

  const opts = () => ({
    fetchFn: async (input: string) => {
      if (input === '/api/status') {
        return {
          ok: true,
          json: async () => ({ ok: true, vm: { waylandReady: true, vmRunning: true } }),
        };
      }
      return {
        ok: true,
        json: async () => ({ ok: true, bootstrap: makeSnapshot({ phase: 'ready', ready: true }) }),
      };
    },
    isCancelled: () => false,
    hasStartedPrewarm: () => prewarmStarted,
    markPrewarmStarted: () => {
      prewarmStarted = true;
    },
    hasStartedSpaceSelect: () => spaceSelectStarted,
    markSpaceSelectStarted: () => {
      spaceSelectStarted = true;
    },
    resetSpaceSelectStarted: () => {
      spaceSelectStarted = false;
    },
    spaceInitialized,
    targetDir: '/Users/alice/Hi0',
    selectSpaceDir: async () => {
      selectCalls += 1;
      return pendingSelect;
    },
    onSpaceSelected: () => {
      spaceInitialized = true;
    },
    onBootstrap: () => {},
    onClearWsError: () => {},
    onClearBootstrapStartError: () => {},
    onConfirmed: () => {},
    onVmAlreadyLive: () => {
      vmLiveCalls += 1;
    },
  });

  const run1 = runOnboardingPrewarm(opts());
  const run2 = runOnboardingPrewarm(opts());
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(selectCalls, 1, 'concurrent prewarm runs must deduplicate selectSpaceDir');
  resolveSelect({ ok: true, spaceDir: '/Users/alice/Hi0' });
  await Promise.all([run1, run2]);

  assert.equal(spaceInitialized, true);
  assert.equal(selectCalls, 1);
  assert.equal(vmLiveCalls, 2);
});

test('runOnboardingPrewarm still calls onSpaceSelected if selectSpaceDir succeeds after effect cleanup', async () => {
  let resolveSelect!: (res: { ok: boolean; spaceDir?: string }) => void;
  const pendingSelect = new Promise<{ ok: boolean; spaceDir?: string }>((resolve) => {
    resolveSelect = resolve;
  });

  let cancelled = false;
  let spaceSelectStarted = false;
  let resetCalls = 0;
  let selectedDir = '';

  const runPromise = runOnboardingPrewarm({
    fetchFn: async (input) => {
      if (input === '/api/status') {
        return {
          ok: true,
          json: async () => ({ ok: true, vm: { waylandReady: false, vmRunning: false } }),
        };
      }
      return {
        ok: true,
        json: async () => ({ ok: true, bootstrap: makeSnapshot({ phase: 'idle', ready: false }) }),
      };
    },
    isCancelled: () => cancelled,
    hasStartedPrewarm: () => true,
    markPrewarmStarted: () => {},
    hasStartedSpaceSelect: () => spaceSelectStarted,
    markSpaceSelectStarted: () => {
      spaceSelectStarted = true;
    },
    resetSpaceSelectStarted: () => {
      resetCalls += 1;
      spaceSelectStarted = false;
    },
    spaceInitialized: false,
    targetDir: '/Users/alice/Hi0',
    selectSpaceDir: () => pendingSelect,
    onSpaceSelected: (dir) => {
      selectedDir = dir;
    },
    onBootstrap: () => {},
    onClearWsError: () => {},
    onClearBootstrapStartError: () => {},
    onConfirmed: () => {},
    onVmAlreadyLive: () => {},
  });

  await new Promise((r) => setTimeout(r, 0));
  // Simulate prewarm effect cleanup before selectSpaceDir settles
  cancelled = true;
  resolveSelect({ ok: true, spaceDir: '/Users/alice/Hi0' });
  await runPromise;

  assert.equal(selectedDir, '/Users/alice/Hi0');
  assert.equal(resetCalls, 0);
});

test('ensureOnboardingSpaceInitialized returns early in reconfigureMode or when already initialized', async () => {
  let fetchCalls = 0;
  let selectCalls = 0;

  const inReconfigure = await ensureOnboardingSpaceInitialized({
    reconfigureMode: true,
    isSpaceInitialized: () => false,
    candidateDir: '',
    fetchFn: async () => {
      fetchCalls += 1;
      return { ok: true, json: async () => ({ ok: true }) };
    },
    selectSpaceDir: async () => {
      selectCalls += 1;
      return { ok: true };
    },
    onSpaceSelected: () => {},
    onClearWsError: () => {},
    onError: () => {
      throw new Error('should not set error');
    },
    fallbackError: FALLBACK_ERROR,
  });

  const alreadyInit = await ensureOnboardingSpaceInitialized({
    reconfigureMode: false,
    isSpaceInitialized: () => true,
    candidateDir: '',
    fetchFn: async () => {
      fetchCalls += 1;
      return { ok: true, json: async () => ({ ok: true }) };
    },
    selectSpaceDir: async () => {
      selectCalls += 1;
      return { ok: true };
    },
    onSpaceSelected: () => {},
    onClearWsError: () => {},
    onError: () => {
      throw new Error('should not set error');
    },
    fallbackError: FALLBACK_ERROR,
  });

  assert.equal(inReconfigure, true);
  assert.equal(alreadyInit, true);
  assert.equal(fetchCalls, 0);
  assert.equal(selectCalls, 0);
});

test('ensureOnboardingSpaceInitialized fetches GET /api/space when candidateDir is empty and fails when unresolved', async () => {
  const selectedDirs: string[] = [];
  const errors: string[] = [];

  // Fallback GET /api/space supplies defaultSpaceDir -> selects it
  const fromDefault = await ensureOnboardingSpaceInitialized({
    reconfigureMode: false,
    isSpaceInitialized: () => false,
    candidateDir: '   ',
    fetchFn: async (input) => {
      assert.equal(input, '/api/space');
      return {
        ok: true,
        json: async () => ({
          ok: true,
          initialized: false,
          spaceDir: '',
          defaultSpaceDir: '/Users/alice/Hi0-Computer',
        }),
      };
    },
    selectSpaceDir: async (dir) => ({ ok: true, spaceDir: dir }),
    onSpaceSelected: (dir) => selectedDirs.push(dir),
    onClearWsError: () => {},
    onError: (msg) => errors.push(msg),
    fallbackError: FALLBACK_ERROR,
  });

  assert.equal(fromDefault, true);
  assert.deepEqual(selectedDirs, ['/Users/alice/Hi0-Computer']);
  assert.equal(errors.length, 0);

  // Fallback GET /api/space reports already initialized -> adopts spaceDir without POST /api/space/select
  let selectCalled = false;
  const alreadyInitializedOnHub = await ensureOnboardingSpaceInitialized({
    reconfigureMode: false,
    isSpaceInitialized: () => false,
    candidateDir: '',
    fetchFn: async () => ({
      ok: true,
      json: async () => ({
        ok: true,
        initialized: true,
        spaceDir: '/Users/alice/Existing',
        defaultSpaceDir: '/Users/alice/Hi0-Computer',
      }),
    }),
    selectSpaceDir: async () => {
      selectCalled = true;
      return { ok: true };
    },
    onSpaceSelected: (dir) => selectedDirs.push(dir),
    onClearWsError: () => {},
    onError: (msg) => errors.push(msg),
    fallbackError: FALLBACK_ERROR,
  });

  assert.equal(alreadyInitializedOnHub, true);
  assert.equal(selectCalled, false);
  assert.deepEqual(selectedDirs, ['/Users/alice/Hi0-Computer', '/Users/alice/Existing']);

  // Fallback GET /api/space fails -> sets fallbackError and returns false
  const emptyFail = await ensureOnboardingSpaceInitialized({
    reconfigureMode: false,
    isSpaceInitialized: () => false,
    candidateDir: '',
    fetchFn: async () => ({
      ok: false,
      json: async () => ({ ok: false }),
    }),
    selectSpaceDir: async () => ({ ok: true }),
    onSpaceSelected: () => {},
    onClearWsError: () => {},
    onError: (msg) => errors.push(msg),
    fallbackError: FALLBACK_ERROR,
  });

  assert.equal(emptyFail, false);
  assert.deepEqual(errors, [FALLBACK_ERROR]);
});

test('ensureOnboardingSpaceInitialized deduplicates in-flight prewarm selectSpaceDir and allows retry after transient failure', async () => {
  let resolveFirst!: (res: { ok: boolean; spaceDir?: string; error?: string }) => void;
  const firstPromise = new Promise<{ ok: boolean; spaceDir?: string; error?: string }>((resolve) => {
    resolveFirst = resolve;
  });

  let selectCalls = 0;
  let spaceSelectStarted = false;
  let spaceInitialized = false;
  let inFlight: {
    dir: string;
    promise: Promise<{ ok: boolean; spaceDir?: string; error?: string }>;
  } | null = null;
  const errors: string[] = [];
  const selectedDirs: string[] = [];

  const selectSpaceDirDeduped = (dir: string) => {
    const trimmed = dir.trim();
    if (inFlight && inFlight.dir === trimmed) {
      return inFlight.promise;
    }
    selectCalls += 1;
    const rawPromise =
      selectCalls === 1
        ? firstPromise
        : Promise.resolve({ ok: true, spaceDir: trimmed });
    const promise = rawPromise.finally(() => {
      if (inFlight?.promise === promise) {
        inFlight = null;
      }
    });
    inFlight = { dir: trimmed, promise };
    return promise;
  };

  // Start prewarm which begins selectSpaceDir('/Users/alice/Hi0')
  const prewarmPromise = runOnboardingPrewarm({
    fetchFn: async (input) => {
      if (input === '/api/status') {
        return {
          ok: true,
          json: async () => ({ ok: true, vm: { waylandReady: false, vmRunning: false } }),
        };
      }
      return {
        ok: true,
        json: async () => ({ ok: true, bootstrap: makeSnapshot({ phase: 'idle', ready: false }) }),
      };
    },
    isCancelled: () => false,
    hasStartedPrewarm: () => true,
    markPrewarmStarted: () => {},
    hasStartedSpaceSelect: () => spaceSelectStarted,
    markSpaceSelectStarted: () => {
      spaceSelectStarted = true;
    },
    resetSpaceSelectStarted: () => {
      spaceSelectStarted = false;
    },
    spaceInitialized,
    targetDir: '/Users/alice/Hi0',
    selectSpaceDir: selectSpaceDirDeduped,
    onSpaceSelected: (dir) => {
      spaceInitialized = true;
      selectedDirs.push(dir);
    },
    onBootstrap: () => {},
    onClearWsError: () => {},
    onClearBootstrapStartError: () => {},
    onConfirmed: () => {},
    onVmAlreadyLive: () => {},
  });

  await new Promise((r) => setTimeout(r, 0));
  assert.equal(selectCalls, 1);

  // User clicks Wake while prewarm's selectSpaceDir is in-flight -> deduplicates onto firstPromise
  const ensureFirstPromise = ensureOnboardingSpaceInitialized({
    reconfigureMode: false,
    isSpaceInitialized: () => spaceInitialized,
    candidateDir: '/Users/alice/Hi0',
    fetchFn: async () => {
      throw new Error('should not fetch /api/space when candidateDir is present');
    },
    selectSpaceDir: selectSpaceDirDeduped,
    onSpaceSelected: (dir) => {
      spaceInitialized = true;
      selectedDirs.push(dir);
    },
    onClearWsError: () => {},
    onError: (msg) => errors.push(msg),
    fallbackError: FALLBACK_ERROR,
  });

  assert.equal(selectCalls, 1, 'ensureOnboardingSpaceInitialized must reuse in-flight prewarm selectSpaceDir');

  // Transient failure blocks wake, surfaces error, and clears inFlight ref for immediate retry
  resolveFirst({ ok: false, error: 'Permission denied' });
  const [firstOk] = await Promise.all([ensureFirstPromise, prewarmPromise]);
  assert.equal(firstOk, false);
  assert.equal(spaceInitialized, false);
  assert.equal(inFlight, null);
  assert.deepEqual(errors, ['Permission denied']);

  // Immediate retry succeeds without reloading
  const retryOk = await ensureOnboardingSpaceInitialized({
    reconfigureMode: false,
    isSpaceInitialized: () => spaceInitialized,
    candidateDir: '/Users/alice/Hi0',
    fetchFn: async () => {
      throw new Error('should not fetch /api/space');
    },
    selectSpaceDir: selectSpaceDirDeduped,
    onSpaceSelected: (dir) => {
      spaceInitialized = true;
      selectedDirs.push(dir);
    },
    onClearWsError: () => {},
    onError: (msg) => errors.push(msg),
    fallbackError: FALLBACK_ERROR,
  });

  assert.equal(retryOk, true);
  assert.equal(selectCalls, 2);
  assert.equal(spaceInitialized, true);
  assert.deepEqual(selectedDirs, ['/Users/alice/Hi0']);
});

test('runOnboardingPrewarm retries transient HTTP 401 AUTH_REQUIRED with backoff and recovers', async () => {
  let startAttempts = 0;
  let prewarmStarted = false;
  let resetCalls = 0;
  const sleepDelays: number[] = [];
  const startErrors: string[] = [];
  let clearErrorCalls = 0;
  let latestBootstrap: RuntimeBootstrapSnapshot | null = null;

  await runOnboardingPrewarm({
    fetchFn: async (input) => {
      if (input === '/api/status') {
        return { ok: true, status: 200, json: async () => ({ ok: true, vm: { waylandReady: false } }) };
      }
      if (input === '/api/system/bootstrap') {
        return { ok: false, status: 401, json: async () => ({ ok: false, code: 'AUTH_REQUIRED', error: 'Authentication required' }) };
      }
      if (input === '/api/system/bootstrap/start') {
        startAttempts += 1;
        if (startAttempts === 1) {
          return { ok: false, status: 401, json: async () => ({ ok: false, code: 'AUTH_REQUIRED', error: 'Authentication required' }) };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true, bootstrap: makeSnapshot({ phase: 'checking', ready: false }) }) };
      }
      throw new Error(`Unexpected fetch: ${input}`);
    },
    isCancelled: () => false,
    hasStartedPrewarm: () => prewarmStarted,
    markPrewarmStarted: () => {
      prewarmStarted = true;
    },
    resetPrewarmStarted: () => {
      resetCalls += 1;
      prewarmStarted = false;
    },
    spaceInitialized: true,
    targetDir: '/Users/alice/Hi0',
    selectSpaceDir: async (dir) => ({ ok: true, spaceDir: dir }),
    onSpaceSelected: () => {},
    onBootstrap: (snap) => {
      latestBootstrap = snap;
    },
    onClearWsError: () => {},
    onClearBootstrapStartError: () => {
      clearErrorCalls += 1;
    },
    onBootstrapStartError: (msg) => {
      startErrors.push(msg);
    },
    fallbackError: FALLBACK_ERROR,
    sleep: async (ms) => {
      sleepDelays.push(ms);
    },
    onConfirmed: () => {},
    onVmAlreadyLive: () => {},
  });

  assert.equal(startAttempts, 2);
  assert.deepEqual(sleepDelays, [300]);
  assert.equal(prewarmStarted, true);
  assert.equal(resetCalls, 0);
  assert.equal(startErrors.length, 0);
  assert.equal(clearErrorCalls, 1);
  assert.equal((latestBootstrap as RuntimeBootstrapSnapshot | null)?.phase, 'checking');
});

test('runOnboardingPrewarm treats HTTP 501 Bootstrap manager not configured as ready without retrying or erroring', async () => {
  let startAttempts = 0;
  let prewarmStarted = false;
  let resetCalls = 0;
  const sleepDelays: number[] = [];
  const startErrors: string[] = [];
  let latestBootstrap: RuntimeBootstrapSnapshot | null = null;

  await runOnboardingPrewarm({
    fetchFn: async (input) => {
      if (input === '/api/status') {
        return { ok: true, status: 200, json: async () => ({ ok: true, vm: { waylandReady: false } }) };
      }
      if (input === '/api/system/bootstrap') {
        return { ok: true, status: 200, json: async () => ({ ok: true, bootstrap: makeSnapshot({ phase: 'idle', ready: false }) }) };
      }
      if (input === '/api/system/bootstrap/start') {
        startAttempts += 1;
        return { ok: false, status: 501, json: async () => ({ ok: false, error: 'Bootstrap manager not configured' }) };
      }
      throw new Error(`Unexpected fetch: ${input}`);
    },
    isCancelled: () => false,
    hasStartedPrewarm: () => prewarmStarted,
    markPrewarmStarted: () => {
      prewarmStarted = true;
    },
    resetPrewarmStarted: () => {
      resetCalls += 1;
      prewarmStarted = false;
    },
    spaceInitialized: true,
    targetDir: '/Users/alice/Hi0',
    selectSpaceDir: async (dir) => ({ ok: true, spaceDir: dir }),
    onSpaceSelected: () => {},
    onBootstrap: (snap) => {
      latestBootstrap = snap;
    },
    onClearWsError: () => {},
    onClearBootstrapStartError: () => {},
    onBootstrapStartError: (msg) => {
      startErrors.push(msg);
    },
    fallbackError: FALLBACK_ERROR,
    sleep: async (ms) => {
      sleepDelays.push(ms);
    },
    onConfirmed: () => {},
    onVmAlreadyLive: () => {},
  });

  assert.equal(startAttempts, 1);
  assert.deepEqual(sleepDelays, []);
  assert.equal(prewarmStarted, true);
  assert.equal(resetCalls, 0);
  assert.equal(startErrors.length, 0);
  assert.equal((latestBootstrap as RuntimeBootstrapSnapshot | null)?.phase, 'ready');
  assert.equal((latestBootstrap as RuntimeBootstrapSnapshot | null)?.ready, true);
});

test('runOnboardingPrewarm exhausts bounded retries on persistent HTTP 5xx and network failures, resets latch, and reports error', async () => {
  // Case 1: Persistent HTTP 503 with server error payload
  let attempts5xx = 0;
  let prewarmStarted = false;
  const delays5xx: number[] = [];
  const errors5xx: string[] = [];

  await runOnboardingPrewarm({
    fetchFn: async (input) => {
      if (input === '/api/status') {
        return { ok: true, status: 200, json: async () => ({ ok: true, vm: { waylandReady: false } }) };
      }
      if (input === '/api/system/bootstrap') {
        return { ok: true, status: 200, json: async () => ({ ok: true, bootstrap: makeSnapshot({ phase: 'idle' }) }) };
      }
      attempts5xx += 1;
      return { ok: false, status: 503, json: async () => ({ ok: false, error: 'Hub starting up' }) };
    },
    isCancelled: () => false,
    hasStartedPrewarm: () => prewarmStarted,
    markPrewarmStarted: () => {
      prewarmStarted = true;
    },
    resetPrewarmStarted: () => {
      prewarmStarted = false;
    },
    spaceInitialized: true,
    targetDir: '/Users/alice/Hi0',
    selectSpaceDir: async (dir) => ({ ok: true, spaceDir: dir }),
    onSpaceSelected: () => {},
    onBootstrap: () => {},
    onClearWsError: () => {},
    onClearBootstrapStartError: () => {},
    onBootstrapStartError: (msg) => errors5xx.push(msg),
    fallbackError: FALLBACK_ERROR,
    sleep: async (ms) => {
      delays5xx.push(ms);
    },
    onConfirmed: () => {},
    onVmAlreadyLive: () => {},
  });

  assert.equal(attempts5xx, 3);
  assert.deepEqual(delays5xx, [300, 600]);
  assert.equal(prewarmStarted, false);
  assert.deepEqual(errors5xx, ['Hub starting up']);

  // Case 2: Persistent network failure
  let attemptsNet = 0;
  const delaysNet: number[] = [];
  const errorsNet: string[] = [];

  await runOnboardingPrewarm({
    fetchFn: async (input) => {
      if (input === '/api/status') {
        return { ok: true, status: 200, json: async () => ({ ok: true, vm: { waylandReady: false } }) };
      }
      if (input === '/api/system/bootstrap') {
        return { ok: true, status: 200, json: async () => ({ ok: true, bootstrap: makeSnapshot({ phase: 'idle' }) }) };
      }
      attemptsNet += 1;
      throw new TypeError('Failed to fetch');
    },
    isCancelled: () => false,
    hasStartedPrewarm: () => prewarmStarted,
    markPrewarmStarted: () => {
      prewarmStarted = true;
    },
    resetPrewarmStarted: () => {
      prewarmStarted = false;
    },
    spaceInitialized: true,
    targetDir: '/Users/alice/Hi0',
    selectSpaceDir: async (dir) => ({ ok: true, spaceDir: dir }),
    onSpaceSelected: () => {},
    onBootstrap: () => {},
    onClearWsError: () => {},
    onClearBootstrapStartError: () => {},
    onBootstrapStartError: (msg) => errorsNet.push(msg),
    fallbackError: FALLBACK_ERROR,
    sleep: async (ms) => {
      delaysNet.push(ms);
    },
    onConfirmed: () => {},
    onVmAlreadyLive: () => {},
  });

  assert.equal(attemptsNet, 3);
  assert.deepEqual(delaysNet, [300, 600]);
  assert.equal(prewarmStarted, false);
  assert.deepEqual(errorsNet, ['Failed to fetch']);

  // Case 3: Non-retryable HTTP 400 fails immediately without backoff sleep
  let attempts400 = 0;
  const delays400: number[] = [];
  const errors400: string[] = [];

  await runOnboardingPrewarm({
    fetchFn: async (input) => {
      if (input === '/api/status') {
        return { ok: true, status: 200, json: async () => ({ ok: true, vm: { waylandReady: false } }) };
      }
      if (input === '/api/system/bootstrap') {
        return { ok: true, status: 200, json: async () => ({ ok: true, bootstrap: makeSnapshot({ phase: 'idle' }) }) };
      }
      attempts400 += 1;
      return { ok: false, status: 400, json: async () => ({ ok: false, error: 'Invalid runtime configuration' }) };
    },
    isCancelled: () => false,
    hasStartedPrewarm: () => prewarmStarted,
    markPrewarmStarted: () => {
      prewarmStarted = true;
    },
    resetPrewarmStarted: () => {
      prewarmStarted = false;
    },
    spaceInitialized: true,
    targetDir: '/Users/alice/Hi0',
    selectSpaceDir: async (dir) => ({ ok: true, spaceDir: dir }),
    onSpaceSelected: () => {},
    onBootstrap: () => {},
    onClearWsError: () => {},
    onClearBootstrapStartError: () => {},
    onBootstrapStartError: (msg) => errors400.push(msg),
    fallbackError: FALLBACK_ERROR,
    sleep: async (ms) => {
      delays400.push(ms);
    },
    onConfirmed: () => {},
    onVmAlreadyLive: () => {},
  });

  assert.equal(attempts400, 1);
  assert.deepEqual(delays400, []);
  assert.equal(prewarmStarted, false);
  assert.deepEqual(errors400, ['Invalid runtime configuration']);
});

test('runOnboardingPrewarm keeps start single-flight during retry backoff and aborts cleanly on cancellation', async () => {
  let resolveSleep!: () => void;
  const sleepPromise = new Promise<void>((resolve) => {
    resolveSleep = resolve;
  });

  let startAttempts = 0;
  let prewarmStarted = false;
  let cancelled = false;
  const startErrors: string[] = [];

  const makeOpts = (isCancelled: () => boolean) => ({
    fetchFn: async (input: string) => {
      if (input === '/api/status') {
        return { ok: true, status: 200, json: async () => ({ ok: true, vm: { waylandReady: false } }) };
      }
      if (input === '/api/system/bootstrap') {
        return { ok: true, status: 200, json: async () => ({ ok: true, bootstrap: makeSnapshot({ phase: 'idle' }) }) };
      }
      startAttempts += 1;
      return { ok: false, status: 401, json: async () => ({ ok: false, code: 'AUTH_REQUIRED', error: 'Authentication required' }) };
    },
    isCancelled,
    hasStartedPrewarm: () => prewarmStarted,
    markPrewarmStarted: () => {
      prewarmStarted = true;
    },
    resetPrewarmStarted: () => {
      prewarmStarted = false;
    },
    spaceInitialized: true,
    targetDir: '/Users/alice/Hi0',
    selectSpaceDir: async (dir: string) => ({ ok: true, spaceDir: dir }),
    onSpaceSelected: () => {},
    onBootstrap: () => {},
    onClearWsError: () => {},
    onClearBootstrapStartError: () => {},
    onBootstrapStartError: (msg: string) => startErrors.push(msg),
    fallbackError: FALLBACK_ERROR,
    sleep: () => sleepPromise,
    onConfirmed: () => {},
    onVmAlreadyLive: () => {},
  });

  const run1 = runOnboardingPrewarm(makeOpts(() => cancelled));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(startAttempts, 1);
  assert.equal(prewarmStarted, true);

  // Concurrent run while attempt 1 is sleeping must not issue duplicate POST /api/system/bootstrap/start
  await runOnboardingPrewarm(makeOpts(() => false));
  assert.equal(startAttempts, 1);

  // Cancel during backoff sleep -> must reset latch and avoid mutating error state
  cancelled = true;
  resolveSleep();
  await run1;
  assert.equal(startAttempts, 1);
  assert.equal(prewarmStarted, false);
  assert.equal(startErrors.length, 0);
});

test('showAct0KeyGate exits to error card when prewarm sets bootstrapStartError over idle phase and returns after recovery', () => {
  const onboardingSrc = readFileSync(
    resolve(import.meta.dirname, '../src/onboarding/Hi0Onboarding.tsx'),
    'utf8',
  );
  const gateIdx = onboardingSrc.indexOf('const showAct0KeyGate');
  assert.ok(gateIdx >= 0);
  const gateSlice = onboardingSrc.slice(gateIdx, gateIdx + 240);
  assert.ok(gateSlice.includes('!isError'), 'showAct0KeyGate must require !isError');

  const failedUi = computeOnboardingErrorVisibility({
    reconfigureMode: false,
    confirmed: true,
    bootstrap: makeSnapshot({ phase: 'idle', ready: false }),
    bootstrapStartError: 'Hub starting up',
    wsError: null,
    setupStep: 'login',
  });
  assert.equal(failedUi.isError, true);
  assert.equal(failedUi.errorBarMessage, 'Hub starting up');
  assert.equal(failedUi.hidePrimaryFooterCta, false);

  // Once Retry or the 450ms poller observes progress past idle, error clears and key gate resumes
  const checkingSnap = makeSnapshot({ phase: 'checking', ready: false });
  assert.equal(shouldClearBootstrapStartError(checkingSnap), true);
  const recoveredUi = computeOnboardingErrorVisibility({
    reconfigureMode: false,
    confirmed: true,
    bootstrap: checkingSnap,
    bootstrapStartError: null,
    wsError: null,
    setupStep: 'login',
  });
  assert.equal(recoveredUi.isError, false);
  assert.equal(recoveredUi.errorBarMessage, null);
});
