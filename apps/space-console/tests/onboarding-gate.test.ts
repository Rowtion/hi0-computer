import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FAST_STARTUP_PROBE_ATTEMPTS,
  getStartupProbeDelayMs,
  isOnboardingGateBlocking,
  resolveInitialOnboardingGate,
  resolveOnboardingFromServer,
  resolveStartupProbeTimeout,
  type OnboardingGateState,
} from '../src/onboarding/onboarding-gate';

test('resolveInitialOnboardingGate handles query overrides, embed mode, and doneFlag precedence', () => {
  assert.equal(resolveInitialOnboardingGate({ search: '?embed=1', doneFlag: null }), 'done');
  assert.equal(resolveInitialOnboardingGate({ search: '?embed=1&onboarding=1', doneFlag: null }), 'done');
  assert.equal(resolveInitialOnboardingGate({ search: '?onboarding=1', doneFlag: 'true' }), 'open');
  assert.equal(resolveInitialOnboardingGate({ search: '?onboarding=1', doneFlag: null }), 'open');
  assert.equal(resolveInitialOnboardingGate({ search: '?onboarding=0', doneFlag: null }), 'done');
  assert.equal(resolveInitialOnboardingGate({ search: '?onboarding=0', doneFlag: 'false' }), 'done');
  assert.equal(resolveInitialOnboardingGate({ search: '', doneFlag: 'true' }), 'done');
  assert.equal(resolveInitialOnboardingGate({ search: '', doneFlag: null }), 'checking');
  assert.equal(resolveInitialOnboardingGate({ search: '', doneFlag: 'false' }), 'checking');
});

test('isOnboardingGateBlocking returns true only for checking and waiting_for_hub', () => {
  const cases: Array<[OnboardingGateState, boolean]> = [
    ['checking', true],
    ['waiting_for_hub', true],
    ['open', false],
    ['done', false],
  ];
  for (const [state, expected] of cases) {
    assert.equal(isOnboardingGateBlocking(state), expected, `state=${state}`);
  }
});

test('resolveOnboardingFromServer retries when space or status is missing or not ok', () => {
  assert.equal(resolveOnboardingFromServer({ space: null, status: null }), 'retry');
  assert.equal(resolveOnboardingFromServer({ space: { ok: false, initialized: false }, status: null }), 'retry');
  assert.equal(resolveOnboardingFromServer({ space: { ok: true, initialized: true }, status: null }), 'retry');
  assert.equal(
    resolveOnboardingFromServer({ space: { ok: true, initialized: true }, status: { ok: false } }),
    'retry',
  );
});

test('resolveOnboardingFromServer opens onboarding when space is uninitialized regardless of status', () => {
  assert.equal(resolveOnboardingFromServer({ space: { ok: true, initialized: false }, status: null }), 'open');
  assert.equal(
    resolveOnboardingFromServer({
      space: { ok: true, initialized: false },
      status: { ok: true, vm: { waylandReady: true }, bootstrap: { phase: 'ready', ready: true } },
    }),
    'open',
  );
});

test('resolveOnboardingFromServer opens onboarding for active bootstrap download/import/error phases', () => {
  for (const phase of ['downloading', 'verifying', 'importing', 'need_container_cli', 'error']) {
    assert.equal(
      resolveOnboardingFromServer({
        space: { ok: true, initialized: true },
        status: {
          ok: true,
          vm: { waylandReady: true, vmRunning: true },
          bootstrap: { phase, ready: true, imagePresent: true },
        },
      }),
      'open',
      `phase=${phase}`,
    );
  }
});

test('resolveOnboardingFromServer skips onboarding when space is initialized and runtime is ready or provisioned', () => {
  assert.equal(
    resolveOnboardingFromServer({
      space: { ok: true, initialized: true },
      status: { ok: true, vm: { waylandReady: true } },
    }),
    'skip',
  );
  assert.equal(
    resolveOnboardingFromServer({
      space: { ok: true, initialized: true },
      status: { ok: true, vm: { vmRunning: true } },
    }),
    'skip',
  );
  assert.equal(
    resolveOnboardingFromServer({
      space: { ok: true, initialized: true },
      status: { ok: true, bootstrap: { ready: true } },
    }),
    'skip',
  );
  assert.equal(
    resolveOnboardingFromServer({
      space: { ok: true, initialized: true },
      status: { ok: true, bootstrap: { imagePresent: true, phase: 'idle' } },
    }),
    'skip',
  );
  for (const phase of ['ready', 'starting_vm', 'starting_engine']) {
    assert.equal(
      resolveOnboardingFromServer({
        space: { ok: true, initialized: true },
        status: { ok: true, bootstrap: { phase } },
      }),
      'skip',
      `phase=${phase}`,
    );
  }
});

test('resolveOnboardingFromServer retries on checking/idle bootstrap without provisioned runtime and opens on unknown phase', () => {
  assert.equal(
    resolveOnboardingFromServer({
      space: { ok: true, initialized: true },
      status: { ok: true, bootstrap: { phase: 'checking', imagePresent: false } },
    }),
    'retry',
  );
  assert.equal(
    resolveOnboardingFromServer({
      space: { ok: true, initialized: true },
      status: { ok: true, bootstrap: { phase: 'idle', imagePresent: null } },
    }),
    'retry',
  );
  assert.equal(
    resolveOnboardingFromServer({
      space: { ok: true, initialized: true },
      status: { ok: true, bootstrap: { phase: 'not_installed', imagePresent: false } },
    }),
    'open',
  );
  assert.equal(
    resolveOnboardingFromServer({
      space: { ok: true, initialized: true },
      status: { ok: true },
    }),
    'open',
  );
});

test('resolveStartupProbeTimeout never transitions network or non-OK Hub failures to done', () => {
  assert.equal(resolveStartupProbeTimeout(null), 'waiting_for_hub');
  assert.equal(resolveStartupProbeTimeout({ space: null, status: null }), 'waiting_for_hub');
  assert.equal(
    resolveStartupProbeTimeout({ space: { ok: false, initialized: true }, status: { ok: true } }),
    'waiting_for_hub',
  );
  assert.equal(
    resolveStartupProbeTimeout({ space: { ok: true, initialized: false }, status: null }),
    'open',
  );
  assert.equal(
    resolveStartupProbeTimeout({ space: { ok: true, initialized: true }, status: null }),
    'waiting_for_hub',
  );
  assert.equal(
    resolveStartupProbeTimeout({ space: { ok: true, initialized: true }, status: { ok: false } }),
    'waiting_for_hub',
  );
  assert.equal(
    resolveStartupProbeTimeout({
      space: { ok: true, initialized: true },
      status: { ok: true, bootstrap: { phase: 'checking' } },
    }),
    'done',
  );
});

test('getStartupProbeDelayMs uses fast polling in startup window then bounded exponential backoff', () => {
  assert.equal(getStartupProbeDelayMs(1), 250);
  assert.equal(getStartupProbeDelayMs(FAST_STARTUP_PROBE_ATTEMPTS - 1), 250);
  assert.equal(getStartupProbeDelayMs(FAST_STARTUP_PROBE_ATTEMPTS), 500);
  assert.equal(getStartupProbeDelayMs(FAST_STARTUP_PROBE_ATTEMPTS + 1), 1000);
  assert.equal(getStartupProbeDelayMs(FAST_STARTUP_PROBE_ATTEMPTS + 2), 2000);
  assert.equal(getStartupProbeDelayMs(FAST_STARTUP_PROBE_ATTEMPTS + 3), 4000);
  assert.equal(getStartupProbeDelayMs(FAST_STARTUP_PROBE_ATTEMPTS + 4), 5000);
  assert.equal(getStartupProbeDelayMs(FAST_STARTUP_PROBE_ATTEMPTS + 20), 5000);
});
