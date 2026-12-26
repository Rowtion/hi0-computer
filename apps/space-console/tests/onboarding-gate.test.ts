import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ONBOARDING_PROBE_BUDGET_MS,
  fetchSpaceWithRetry,
  getOnboardingProbeRetryDelayMs,
  resolveInitialOnboardingGate,
  resolveOnboardingFromServer,
  runOnboardingProbe,
  shouldRetrySpaceCheckStatus,
  type OnboardingStatusProbe,
} from '../src/onboarding/onboarding-gate';

test('resolveInitialOnboardingGate honors query overrides and doneFlag', () => {
  assert.equal(resolveInitialOnboardingGate({ search: '?embed=1', doneFlag: null }), 'done');
  assert.equal(resolveInitialOnboardingGate({ search: '?onboarding=0', doneFlag: null }), 'done');
  assert.equal(resolveInitialOnboardingGate({ search: '?onboarding=1', doneFlag: 'true' }), 'open');
  assert.equal(resolveInitialOnboardingGate({ search: '', doneFlag: 'true' }), 'done');
  assert.equal(resolveInitialOnboardingGate({ search: '', doneFlag: null }), 'checking');
});

test('resolveOnboardingFromServer drives gate from /api/status without requiring /api/space', () => {
  assert.equal(resolveOnboardingFromServer({ status: null }), 'retry');
  assert.equal(resolveOnboardingFromServer({ status: { ok: false } }), 'retry');
  assert.equal(resolveOnboardingFromServer({ status: { ok: true } }), 'retry');

  // Uninitialized space always opens onboarding even if /api/space is unavailable (401)
  assert.equal(
    resolveOnboardingFromServer({
      status: { ok: true, spaceInitialized: false, bootstrap: { phase: 'checking' } },
    }),
    'open',
  );

  // Already configured and ready skips onboarding immediately
  assert.equal(
    resolveOnboardingFromServer({
      status: { ok: true, spaceInitialized: true, bootstrap: { phase: 'ready', ready: true } },
    }),
    'skip',
  );
  assert.equal(
    resolveOnboardingFromServer({
      status: { ok: true, spaceInitialized: true, vm: { waylandReady: true } },
    }),
    'skip',
  );
  assert.equal(
    resolveOnboardingFromServer({
      status: { ok: true, spaceInitialized: true, bootstrap: { phase: 'starting_engine' } },
    }),
    'skip',
  );

  // Missing container engine / error / active download opens onboarding
  for (const phase of ['need_container_cli', 'downloading', 'verifying', 'importing', 'error']) {
    assert.equal(
      resolveOnboardingFromServer({
        status: { ok: true, spaceInitialized: true, bootstrap: { phase } },
      }),
      'open',
      `expected phase=${phase} to open onboarding`,
    );
  }

  // Checking / idle waits for Hub diagnostics
  assert.equal(
    resolveOnboardingFromServer({
      status: { ok: true, spaceInitialized: true, bootstrap: { phase: 'checking' } },
    }),
    'retry',
  );
  assert.equal(
    resolveOnboardingFromServer({
      status: { ok: true, spaceInitialized: true, bootstrap: { phase: 'idle' } },
    }),
    'retry',
  );
});

test('resolveOnboardingFromServer requires agentConfigured when present and preserves backward compatibility when omitted', () => {
  // Silent prewarm initializes space and starts/completes bootstrap before key entry:
  // agentConfigured: false must always reopen onboarding across all ready/starting states.
  for (const status of [
    { ok: true, spaceInitialized: true, agentConfigured: false, bootstrap: { phase: 'starting_engine' } },
    { ok: true, spaceInitialized: true, agentConfigured: false, bootstrap: { phase: 'starting_vm' } },
    { ok: true, spaceInitialized: true, agentConfigured: false, bootstrap: { phase: 'ready', ready: true } },
    { ok: true, spaceInitialized: true, agentConfigured: false, bootstrap: { imagePresent: true } },
    { ok: true, spaceInitialized: true, agentConfigured: false, vm: { waylandReady: true } },
    { ok: true, spaceInitialized: true, agentConfigured: false, bootstrap: { phase: 'checking' } },
  ] satisfies OnboardingStatusProbe[]) {
    assert.equal(
      resolveOnboardingFromServer({ status }),
      'open',
      `expected agentConfigured=false to open onboarding for ${JSON.stringify(status)}`,
    );
  }

  // Once Gemini BYOK or an external agent client is configured, ready/starting states skip onboarding
  for (const status of [
    { ok: true, spaceInitialized: true, agentConfigured: true, bootstrap: { phase: 'starting_engine' } },
    { ok: true, spaceInitialized: true, agentConfigured: true, bootstrap: { phase: 'starting_vm' } },
    { ok: true, spaceInitialized: true, agentConfigured: true, bootstrap: { phase: 'ready', ready: true } },
    { ok: true, spaceInitialized: true, agentConfigured: true, bootstrap: { imagePresent: true } },
    { ok: true, spaceInitialized: true, agentConfigured: true, vm: { waylandReady: true } },
  ] satisfies OnboardingStatusProbe[]) {
    assert.equal(
      resolveOnboardingFromServer({ status }),
      'skip',
      `expected agentConfigured=true to skip onboarding for ${JSON.stringify(status)}`,
    );
  }

  // Configured agent still opens onboarding if container engine is missing or errored
  assert.equal(
    resolveOnboardingFromServer({
      status: {
        ok: true,
        spaceInitialized: true,
        agentConfigured: true,
        bootstrap: { phase: 'need_container_cli' },
      },
    }),
    'open',
  );

  // Older Hub omitting agentConfigured falls back to existing behavior
  assert.equal(
    resolveOnboardingFromServer({
      status: { ok: true, spaceInitialized: true, bootstrap: { phase: 'ready', ready: true } },
    }),
    'skip',
  );

  // Explicit persisted Skip for now (onboardingCompleted: true) skips key gate when runtime is ready,
  // while still reopening if container engine is missing or errored.
  assert.equal(
    resolveOnboardingFromServer({
      status: {
        ok: true,
        spaceInitialized: true,
        agentConfigured: false,
        onboardingCompleted: true,
        bootstrap: { phase: 'ready', ready: true },
      },
    }),
    'skip',
  );
  assert.equal(
    resolveOnboardingFromServer({
      status: {
        ok: true,
        spaceInitialized: true,
        agentConfigured: false,
        onboardingCompleted: true,
        bootstrap: { phase: 'need_container_cli' },
      },
    }),
    'open',
  );
});

test('runOnboardingProbe returns open immediately when agentConfigured is false during silent prewarm', async () => {
  let calls = 0;
  const decision = await runOnboardingProbe({
    fetchStatus: async () => {
      calls += 1;
      return {
        ok: true,
        spaceInitialized: true,
        agentConfigured: false,
        bootstrap: { phase: 'ready', ready: true },
      };
    },
  });
  assert.equal(decision, 'open');
  assert.equal(calls, 1);
});

test('runOnboardingProbe waits through a 15-second checking phase until Hub resolves ready or need_container_cli', async () => {
  assert.ok(ONBOARDING_PROBE_BUDGET_MS >= 18_000);

  // Case 1: resolves to ready at 15s -> skip
  {
    let clockMs = 0;
    const delays: number[] = [];
    const decision = await runOnboardingProbe({
      now: () => clockMs,
      sleep: async (ms) => {
        delays.push(ms);
        clockMs += ms;
      },
      fetchStatus: async (): Promise<OnboardingStatusProbe> => {
        if (clockMs < 15_000) {
          return { ok: true, spaceInitialized: true, bootstrap: { phase: 'checking' } };
        }
        return { ok: true, spaceInitialized: true, bootstrap: { phase: 'ready', ready: true } };
      },
    });
    assert.equal(decision, 'skip');
    assert.ok(clockMs >= 15_000, `expected probe to wait >= 15s, got ${clockMs}ms`);
    assert.ok(delays.length > 5, 'expected multiple backoff retries');
    assert.ok(delays[delays.length - 1]! >= delays[0]!, 'expected backoff delay to increase');
  }

  // Case 2: resolves to need_container_cli at 15s -> open
  {
    let clockMs = 0;
    const decision = await runOnboardingProbe({
      now: () => clockMs,
      sleep: async (ms) => {
        clockMs += ms;
      },
      fetchStatus: async (): Promise<OnboardingStatusProbe> => {
        if (clockMs < 15_000) {
          return { ok: true, spaceInitialized: true, bootstrap: { phase: 'checking' } };
        }
        return { ok: true, spaceInitialized: true, bootstrap: { phase: 'need_container_cli' } };
      },
    });
    assert.equal(decision, 'open');
    assert.ok(clockMs >= 15_000);
  }
});

test('runOnboardingProbe opens onboarding on budget exhaustion or network/JSON errors without falling back to done', async () => {
  // Exhausted while still checking
  {
    let clockMs = 0;
    const decision = await runOnboardingProbe({
      now: () => clockMs,
      sleep: async (ms) => {
        clockMs += ms;
      },
      fetchStatus: async () => ({
        ok: true,
        spaceInitialized: true,
        bootstrap: { phase: 'checking' },
      }),
    });
    assert.equal(decision, 'open');
    assert.equal(clockMs, ONBOARDING_PROBE_BUDGET_MS);
  }

  // Persistent network / JSON errors
  {
    let clockMs = 0;
    const decision = await runOnboardingProbe({
      now: () => clockMs,
      sleep: async (ms) => {
        clockMs += ms;
      },
      fetchStatus: async () => {
        throw new Error('ECONNREFUSED');
      },
    });
    assert.equal(decision, 'open');
    assert.equal(clockMs, ONBOARDING_PROBE_BUDGET_MS);
  }

  // Error backoff delay is bounded and >= normal delay
  assert.ok(getOnboardingProbeRetryDelayMs(1, true) >= getOnboardingProbeRetryDelayMs(1, false));
  assert.ok(getOnboardingProbeRetryDelayMs(20, true) <= 1200);
});

test('fetchSpaceWithRetry retries transient HTTP 401 and hydrates defaultSpaceDir once auth succeeds', async () => {
  assert.equal(shouldRetrySpaceCheckStatus(401), true);
  assert.equal(shouldRetrySpaceCheckStatus(503), true);
  assert.equal(shouldRetrySpaceCheckStatus(400), false);

  let calls = 0;
  const delays: number[] = [];
  const data = await fetchSpaceWithRetry<{
    ok: boolean;
    initialized: boolean;
    spaceDir: string;
    defaultSpaceDir: string;
  }>({
    sleep: async (ms) => {
      delays.push(ms);
    },
    fetchSpace: async () => {
      calls += 1;
      if (calls <= 2) {
        return {
          ok: false,
          status: 401,
          json: async () => {
            throw new Error('unauthorized');
          },
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          initialized: false,
          spaceDir: 'C:\\Users\\demo\\hi0',
          defaultSpaceDir: 'C:\\Users\\demo\\hi0',
        }),
      };
    },
  });

  assert.equal(calls, 3);
  assert.equal(delays.length, 2);
  assert.deepEqual(data, {
    ok: true,
    initialized: false,
    spaceDir: 'C:\\Users\\demo\\hi0',
    defaultSpaceDir: 'C:\\Users\\demo\\hi0',
  });
});

test('fetchSpaceWithRetry stops immediately on non-retryable 400 responses', async () => {
  let calls = 0;
  const data = await fetchSpaceWithRetry({
    sleep: async () => undefined,
    fetchSpace: async () => {
      calls += 1;
      return {
        ok: false,
        status: 400,
        json: async () => ({ ok: false }),
      };
    },
  });
  assert.equal(calls, 1);
  assert.equal(data, null);
});

test('resolveOnboardingFromServer supports /api/health top-level vmRunning and vmWaylandReady fields', () => {
  assert.equal(
    resolveOnboardingFromServer({
      status: {
        ok: true,
        spaceInitialized: true,
        agentConfigured: true,
        onboardingCompleted: true,
        vmRunning: true,
        vmWaylandReady: false,
      },
    }),
    'skip',
  );
  assert.equal(
    resolveOnboardingFromServer({
      status: {
        ok: true,
        spaceInitialized: true,
        agentConfigured: true,
        vmRunning: false,
        vmWaylandReady: true,
      },
    }),
    'skip',
  );
  assert.equal(
    resolveOnboardingFromServer({
      status: {
        ok: true,
        spaceInitialized: true,
        agentConfigured: false,
        onboardingCompleted: false,
        vmRunning: true,
        vmWaylandReady: true,
      },
    }),
    'open',
  );
});

test('runOnboardingProbe resolves immediately from pushed /ws/control runtime.readiness during checking sleep', async () => {
  const readinessHolder: {
    emit:
      | ((patch: {
          vm?: { waylandReady?: boolean; vmRunning?: boolean };
          bootstrap?: { phase?: string; ready?: boolean; imagePresent?: boolean | null };
        }) => void)
      | null;
  } = { emit: null };
  let unsubscribed = false;
  let fetchCalls = 0;

  const probePromise = runOnboardingProbe({
    fetchStatus: async () => {
      fetchCalls += 1;
      return {
        ok: true,
        spaceInitialized: true,
        agentConfigured: true,
        vmRunning: false,
        vmWaylandReady: false,
        bootstrap: { phase: 'checking', ready: false },
      };
    },
    subscribeReadiness: (onReadiness) => {
      readinessHolder.emit = onReadiness;
      return () => {
        unsubscribed = true;
      };
    },
    // Long sleep that should be preempted by the WS readiness push
    sleep: () => new Promise<void>(() => undefined),
  });

  // Wait a microtask tick so the first /api/health fetch settles and probe enters sleep
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(fetchCalls, 1);
  assert.ok(readinessHolder.emit, 'expected subscribeReadiness to register listener');

  readinessHolder.emit({
    vm: { vmRunning: true, waylandReady: false },
    bootstrap: { phase: 'starting_vm', ready: false },
  });

  const decision = await probePromise;
  assert.equal(decision, 'skip');
  assert.equal(fetchCalls, 1, 'should resolve from pushed readiness without an extra HTTP poll');
  assert.equal(unsubscribed, true, 'should unsubscribe readiness listener on completion');
});
