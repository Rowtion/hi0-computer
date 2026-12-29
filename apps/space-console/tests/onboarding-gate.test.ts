import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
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

  // Already-completed workspace (`onboardingCompleted: true`) or Hub without BootstrapManager (`bootstrap: undefined`)
  // skips onboarding immediately instead of hanging 19s on idle VM or reopening legacy runtime install UI
  assert.equal(
    resolveOnboardingFromServer({
      status: {
        ok: true,
        spaceInitialized: true,
        onboardingCompleted: true,
        agentConfigured: true,
        bootstrap: { phase: 'idle', ready: false },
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
        vm: { waylandReady: false, vmRunning: false },
      },
    }),
    'skip',
  );

  // Explicit persisted Skip for now (`agentConfigured: false, onboardingCompleted: true`) skips key gate when runtime is ready,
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

  // Even when onboardingCompleted is true, active engine recovery or error still surfaces recovery UI
  assert.equal(
    resolveOnboardingFromServer({
      status: {
        ok: true,
        spaceInitialized: true,
        onboardingCompleted: true,
        agentConfigured: true,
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

const consoleRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('App.tsx gates WallpaperLayer, scrim, WallpaperCredit, and desktop main landmark behind !onboardingChecking and uses fullscreen fallback', () => {
  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');

  assert.match(
    appSrc,
    /\{!onboardingChecking\s*\?\s*\(\s*<>\s*<WallpaperLayer\s+theme=\{theme\}\s+overviewActive=\{browserCanvasSummary\.overviewActive\}\s*\/>\s*<div className="hi0-wallpaper-scrim" aria-hidden="true" \/>\s*<\/>\s*\)\s*:\s*null\}/,
    'App.tsx must gate WallpaperLayer and .hi0-wallpaper-scrim behind !onboardingChecking',
  );
  assert.match(
    appSrc,
    /\{!setupModalOpen && !onboardingChecking && voiceBootstrapPhase !== 'abyss' \? <WallpaperCredit \/> : null\}/,
    'App.tsx must gate WallpaperCredit behind !onboardingChecking',
  );
  assert.match(
    appSrc,
    /aria-hidden=\{setupModalOpen \|\| onboardingChecking \|\| undefined\}[\s\S]{0,80}inert=\{setupModalOpen \|\| onboardingChecking \? true : undefined\}/,
    'App.tsx must mark .hi0-desktop-main aria-hidden and inert while onboardingChecking is true',
  );
  assert.match(
    appSrc,
    /\{onboardingChecking \? <ModalSuspenseFallback variant="fullscreen" \/> : null\}/,
    'App.tsx must render fullscreen ModalSuspenseFallback while onboardingChecking is true',
  );
  assert.match(
    appSrc,
    /<Suspense fallback=\{<ModalSuspenseFallback variant="fullscreen" \/>\}>\s*<Hi0Onboarding\b/,
    'App.tsx must pass variant="fullscreen" to ModalSuspenseFallback in Hi0Onboarding Suspense boundary',
  );
});

test('modal-suspense-fallback.css defines opaque fullscreen canvas surface and valid secondary ink token', () => {
  const css = readFileSync(
    resolve(consoleRoot, 'src/components/modal-suspense-fallback.css'),
    'utf8',
  );

  assert.match(
    css,
    /\.hi0-suspense-fallback--fullscreen\s*\{[\s\S]*?z-index:\s*6000;[\s\S]*?background:\s*var\(--hi0-canvas\);/,
    '.hi0-suspense-fallback--fullscreen must set z-index: 6000 and background: var(--hi0-canvas)',
  );
  assert.match(
    css,
    /\.hi0-suspense-fallback__pill\s*\{[\s\S]*?color:\s*var\(--hi0-ink-secondary\);/,
    '.hi0-suspense-fallback__pill must use valid var(--hi0-ink-secondary)',
  );
  assert.doesNotMatch(
    css,
    /--hi0-os-ink-secondary/,
    'modal-suspense-fallback.css must not reference undefined --hi0-os-ink-secondary token',
  );
});

