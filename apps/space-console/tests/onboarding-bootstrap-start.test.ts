import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ONBOARDING_BOOTSTRAP_FALLBACK_POLL_MS,
  awaitAgentChangedRefresh,
  computeOnboardingErrorVisibility,
  mergeBootstrapReadinessSnapshot,
  parseBootstrapStartResponse,
  requestBootstrapStart,
  runOnboardingPrewarm,
  shouldClearBootstrapStartError,
  startOnboardingBootstrapSync,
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

test('mergeBootstrapReadinessSnapshot preserves static metadata while applying pushed progress', () => {
  const prev = makeSnapshot({
    phase: 'downloading',
    runtimeEngine: 'wsl2',
    hostPlatform: 'win32',
    imagePresent: false,
    speedBps: 12_000_000,
    percent: 25,
  });
  const merged = mergeBootstrapReadinessSnapshot(prev, {
    phase: 'importing',
    ready: false,
    percent: 82,
    needsReboot: false,
    error: null,
    errorCode: null,
  });
  assert.equal(merged.phase, 'importing');
  assert.equal(merged.percent, 82);
  assert.equal(merged.runtimeEngine, 'wsl2');
  assert.equal(merged.hostPlatform, 'win32');
  assert.equal(merged.speedBps, 12_000_000);
});

test('startOnboardingBootstrapSync uses pushed /ws/control events without interval polling when connected, and falls back only when disconnected', async () => {
  // Case 1: /ws/control is open with an initial pushed readiness snapshot -> 0 HTTP polls, 0 intervals
  {
    let fetchCalls = 0;
    let intervalCalls = 0;
    let pushListener: ((b: {
      phase: string;
      ready: boolean;
      percent: number;
      needsReboot: boolean;
      error: string | null;
      errorCode: string | null;
    }) => void) | null = null;
    const receivedPhases: string[] = [];

    const stop = startOnboardingBootstrapSync({
      controlWsOpen: true,
      initialPushed: {
        phase: 'downloading',
        ready: false,
        percent: 30,
        needsReboot: false,
        error: null,
        errorCode: null,
      },
      subscribePush: (listener) => {
        pushListener = listener;
        return () => {
          pushListener = null;
        };
      },
      fetchBootstrap: async () => {
        fetchCalls += 1;
        return makeSnapshot({ phase: 'downloading', percent: 30 });
      },
      onSnapshot: () => {},
      onPushed: (pushed) => {
        receivedPhases.push(`${pushed.phase}:${pushed.percent}`);
      },
      setIntervalFn: () => {
        intervalCalls += 1;
        return 1;
      },
      clearIntervalFn: () => {},
    });

    assert.equal(fetchCalls, 0, 'should not poll /api/system/bootstrap when WS is open and has pushed state');
    assert.equal(intervalCalls, 0, 'should not start interval polling while /ws/control is open');
    assert.deepEqual(receivedPhases, ['downloading:30']);

    pushListener!({
      phase: 'ready',
      ready: true,
      percent: 100,
      needsReboot: false,
      error: null,
      errorCode: null,
    });
    assert.deepEqual(receivedPhases, ['downloading:30', 'ready:100']);
    stop();
    assert.equal(pushListener, null);
  }

  // Case 2: /ws/control is disconnected -> runs slower fallback polling (>= 1000ms) and stops on ready
  {
    let fetchCalls = 0;
    let scheduledMs: number | null = null;
    let intervalTick: (() => void) | null = null;
    let clearedTimerId: number | null = null;
    const snapshots: string[] = [];

    const stop = startOnboardingBootstrapSync({
      controlWsOpen: false,
      initialPushed: null,
      subscribePush: () => () => {},
      fetchBootstrap: async () => {
        fetchCalls += 1;
        return fetchCalls === 1
          ? makeSnapshot({ phase: 'starting_vm', percent: 60, ready: false })
          : makeSnapshot({ phase: 'ready', percent: 100, ready: true });
      },
      onSnapshot: (snap) => {
        snapshots.push(`${snap.phase}:${snap.percent}`);
      },
      onPushed: () => {},
      setIntervalFn: (fn, ms) => {
        scheduledMs = ms;
        intervalTick = fn;
        return 42;
      },
      clearIntervalFn: (id) => {
        clearedTimerId = id;
      },
    });

    await new Promise((r) => setTimeout(r, 0));
    assert.equal(fetchCalls, 1);
    assert.equal(scheduledMs, ONBOARDING_BOOTSTRAP_FALLBACK_POLL_MS);
    assert.ok((scheduledMs ?? 0) >= 1_000, 'fallback poll interval must be slower than 450ms');
    assert.deepEqual(snapshots, ['starting_vm:60']);

    intervalTick!();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(fetchCalls, 2);
    assert.deepEqual(snapshots, ['starting_vm:60', 'ready:100']);
    assert.equal(clearedTimerId, 42, 'fallback interval should clear immediately once ready');
    stop();
  }
});
