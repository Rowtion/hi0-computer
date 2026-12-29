import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  resolveOnboardingGeminiModel,
  runDirectWakeWithGeminiActivation,
  saveOnboardingGeminiKey,
} from '../src/onboarding/gemini-key-save';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ONBOARDING_SRC_PATH = resolve(__dirname, '../src/onboarding/Hi0Onboarding.tsx');

test('saveOnboardingGeminiKey submits only one PUT /api/managed/providers/config request without re-writing apiKey', async () => {
  const calls: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];

  const result = await saveOnboardingGeminiKey(
    'gemini-2.5-pro',
    async (url, init) => {
      calls.push({
        url,
        method: init.method,
        body: JSON.parse(init.body) as Record<string, unknown>,
      });
      return {
        ok: true,
        json: async () => ({ ok: true }),
      };
    },
    'Failed to save key',
  );

  assert.deepEqual(result, { ok: true });
  assert.equal(calls.length, 1, 'Act 0 onboarding model activation must issue exactly one HTTP request');
  assert.equal(calls[0].url, '/api/managed/providers/config');
  assert.equal(calls[0].method, 'PUT');
  assert.equal(calls[0].body.provider, 'gemini');
  assert.equal(calls[0].body.activeProvider, 'gemini');
  assert.equal(calls[0].body.model, 'gemini-2.5-pro');
  assert.equal(calls[0].body.effortMode, 'auto_fast');
  assert.equal(calls[0].body.setActive, true);
  assert.equal('apiKey' in calls[0].body, false, 'PUT /api/managed/providers/config must omit apiKey to avoid a duplicate vault write');
});

test('saveOnboardingGeminiKey surfaces structured server error messages and fallback errors', async () => {
  const serverErr = await saveOnboardingGeminiKey(
    'gemini-2.5-pro',
    async () => ({
      ok: false,
      json: async () => ({ ok: false, error: 'Unable to save to secure storage.' }),
    }),
    'Fallback save error',
  );
  assert.deepEqual(serverErr, {
    ok: false,
    error: 'Unable to save to secure storage.',
  });

  const malformedErr = await saveOnboardingGeminiKey(
    'gemini-2.5-flash',
    async () => ({
      ok: false,
      json: async () => {
        throw new Error('invalid json');
      },
    }),
    'Fallback save error',
  );
  assert.deepEqual(malformedErr, {
    ok: false,
    error: 'Fallback save error',
  });
});

test('Hi0Onboarding Act 0 handleVerifyGeminiKeyAndWake uses saveOnboardingGeminiKey after single Hub validation write', () => {
  const src = readFileSync(ONBOARDING_SRC_PATH, 'utf8');
  const startIdx = src.indexOf('const handleVerifyGeminiKeyAndWake');
  assert.ok(startIdx >= 0, 'handleVerifyGeminiKeyAndWake must exist');
  const endIdx = src.indexOf('const handleDirectWakeClick', startIdx);
  assert.ok(endIdx > startIdx, 'handleDirectWakeClick must follow handleVerifyGeminiKeyAndWake');
  const fnBody = src.slice(startIdx, endIdx);

  assert.ok(
    fnBody.includes('saveOnboardingGeminiKey('),
    'handleVerifyGeminiKeyAndWake must delegate provider activation to saveOnboardingGeminiKey',
  );
  assert.equal(
    fnBody.includes("'/api/managed/providers/config'"),
    false,
    'handleVerifyGeminiKeyAndWake must not inline a duplicate PUT /api/managed/providers/config with apiKey',
  );
  const geminiKeyPostMatches = fnBody.match(/\/api\/gemini\/key/g) ?? [];
  assert.equal(
    geminiKeyPostMatches.length,
    1,
    'handleVerifyGeminiKeyAndWake must call /api/gemini/key at most once',
  );
  assert.ok(
    fnBody.includes('resolveOnboardingGeminiModel(') && fnBody.includes('keyData.discoveredModels'),
    'handleVerifyGeminiKeyAndWake must reuse discoveredModels from /api/gemini/key before falling back to fetchManagedProviderModels',
  );
});

test('resolveOnboardingGeminiModel skips fallback probe when /api/gemini/key returns discoveredModels', async () => {
  let fallbackCalls = 0;
  const fallbackFetch = async () => {
    fallbackCalls += 1;
    return { ok: true, models: [{ id: 'gemini-2.5-flash' }] };
  };

  const publicModel = await resolveOnboardingGeminiModel(
    ['gemini-2.5-flash', 'gemini-2.5-pro'],
    fallbackFetch,
  );
  assert.equal(publicModel, 'gemini-2.5-pro');
  assert.equal(fallbackCalls, 0);

  const internalModel = await resolveOnboardingGeminiModel(
    ['gemini-4-neon', 'gemini-2.5-pro'],
    fallbackFetch,
  );
  assert.equal(internalModel, 'auto');
  assert.equal(fallbackCalls, 0);
});

test('resolveOnboardingGeminiModel falls back to fetchManagedProviderModels when discoveredModels is absent or empty', async () => {
  let fallbackCalls = 0;
  const fallbackFetch = async () => {
    fallbackCalls += 1;
    return { ok: true, models: [{ id: 'gemini-2.5-flash' }, { id: 'gemini-3-pro' }] };
  };

  const whenUndefined = await resolveOnboardingGeminiModel(undefined, fallbackFetch);
  assert.equal(whenUndefined, 'gemini-3-pro');
  assert.equal(fallbackCalls, 1);

  const whenEmpty = await resolveOnboardingGeminiModel([], fallbackFetch);
  assert.equal(whenEmpty, 'gemini-3-pro');
  assert.equal(fallbackCalls, 2);

  const whenFallbackFails = await resolveOnboardingGeminiModel([], async () => ({
    ok: false,
    models: [],
  }));
  assert.equal(whenFallbackFails, 'gemini-2.5-pro');
});

test('runDirectWakeWithGeminiActivation resolves a public model and activates Gemini when active provider is unconfigured', async () => {
  for (const silent of [false, true]) {
    const events: string[] = [];
    const fetchCalls: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
    let activatedModel: string | null = null;
    let cancelCount = 0;
    const errors: Array<{ error: string; code?: string | null }> = [];

    const promise = runDirectWakeWithGeminiActivation({
      silent,
      reconfigureMode: false,
      geminiVoiceAlreadyReady: true,
      activeProviderConfigured: false,
      onPrepareVoiceBootstrap: (opts) => {
        events.push(`prepare:${String(opts?.silent)}`);
      },
      onCancelVoiceBootstrapPrep: () => {
        cancelCount += 1;
        events.push('cancel');
      },
      onStartSaving: () => {
        events.push('startSaving');
      },
      onFinishSaving: () => {
        events.push('finishSaving');
      },
      onError: (error, code) => {
        errors.push({ error, code });
      },
      fetchModels: async () => {
        events.push('fetchModels');
        return {
          ok: true,
          models: [{ id: 'gemini-2.5-flash' }, { id: 'gemini-2.5-pro' }],
        };
      },
      fetchFn: async (url, init) => {
        events.push('saveConfig');
        fetchCalls.push({
          url,
          method: init.method,
          body: JSON.parse(init.body) as Record<string, unknown>,
        });
        return {
          ok: true,
          json: async () => ({ ok: true }),
        };
      },
      fallbackError: 'Fallback save error',
      networkError: 'Network error',
      onActivated: async (resolvedModel) => {
        activatedModel = resolvedModel;
        events.push(`activated:${resolvedModel}`);
      },
      onProceed: () => {
        events.push('proceed');
      },
    });

    // onPrepareVoiceBootstrap must run synchronously inside the user click gesture before any await
    assert.equal(events[0], `prepare:${String(silent)}`);
    assert.equal(events[1], 'startSaving');

    const ok = await promise;
    assert.equal(ok, true);
    assert.equal(cancelCount, 0);
    assert.deepEqual(errors, []);
    assert.equal(activatedModel, 'gemini-2.5-pro');
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, '/api/managed/providers/config');
    assert.equal(fetchCalls[0].method, 'PUT');
    assert.equal(fetchCalls[0].body.activeProvider, 'gemini');
    assert.equal(fetchCalls[0].body.model, 'gemini-2.5-pro');
    assert.equal(fetchCalls[0].body.setActive, true);
    assert.equal('apiKey' in fetchCalls[0].body, false);
    assert.deepEqual(events, [
      `prepare:${String(silent)}`,
      'startSaving',
      'fetchModels',
      'saveConfig',
      'activated:gemini-2.5-pro',
      'proceed',
      'finishSaving',
    ]);
  }
});

test('runDirectWakeWithGeminiActivation skips activation and preserves active provider when already configured', async () => {
  const events: string[] = [];
  let fetchModelsCalled = false;
  let fetchFnCalled = false;

  const promise = runDirectWakeWithGeminiActivation({
    silent: false,
    reconfigureMode: false,
    geminiVoiceAlreadyReady: true,
    activeProviderConfigured: true,
    onPrepareVoiceBootstrap: () => {
      events.push('prepare');
    },
    onCancelVoiceBootstrapPrep: () => {
      events.push('cancel');
    },
    onStartSaving: () => {
      events.push('startSaving');
    },
    onFinishSaving: () => {
      events.push('finishSaving');
    },
    onError: () => {
      events.push('error');
    },
    fetchModels: async () => {
      fetchModelsCalled = true;
      return { ok: true, models: [{ id: 'gemini-2.5-pro' }] };
    },
    fetchFn: async () => {
      fetchFnCalled = true;
      return { ok: true, json: async () => ({ ok: true }) };
    },
    fallbackError: 'Fallback save error',
    networkError: 'Network error',
    onActivated: () => {
      events.push('activated');
    },
    onProceed: () => {
      events.push('proceed');
    },
  });

  // Immediate wake path must run synchronously before any await
  assert.deepEqual(events, ['proceed']);

  const ok = await promise;
  assert.equal(ok, true);
  assert.equal(fetchModelsCalled, false);
  assert.equal(fetchFnCalled, false);
  assert.deepEqual(events, ['proceed']);
});

test('runDirectWakeWithGeminiActivation cancels voice bootstrap prep and surfaces error on activation failure', async () => {
  const events: string[] = [];
  const errors: Array<{ error: string; code?: string | null }> = [];

  const httpFail = await runDirectWakeWithGeminiActivation({
    silent: false,
    reconfigureMode: false,
    geminiVoiceAlreadyReady: true,
    activeProviderConfigured: false,
    onPrepareVoiceBootstrap: () => {
      events.push('prepare');
    },
    onCancelVoiceBootstrapPrep: () => {
      events.push('cancel');
    },
    onStartSaving: () => {
      events.push('startSaving');
    },
    onFinishSaving: () => {
      events.push('finishSaving');
    },
    onError: (error, code) => {
      errors.push({ error, code });
    },
    fetchModels: async () => ({ ok: false, models: [] }),
    fetchFn: async () => ({
      ok: false,
      json: async () => ({ ok: false, error: 'Hub rejected provider config' }),
    }),
    fallbackError: 'Fallback save error',
    networkError: 'Network error',
    onActivated: () => {
      events.push('activated');
    },
    onProceed: () => {
      events.push('proceed');
    },
  });

  assert.equal(httpFail, false);
  assert.deepEqual(events, ['prepare', 'startSaving', 'cancel', 'finishSaving']);
  assert.deepEqual(errors, [{ error: 'Hub rejected provider config', code: null }]);

  const networkEvents: string[] = [];
  const networkErrors: Array<{ error: string; code?: string | null }> = [];

  const networkFail = await runDirectWakeWithGeminiActivation({
    silent: true,
    reconfigureMode: false,
    geminiVoiceAlreadyReady: true,
    activeProviderConfigured: false,
    onPrepareVoiceBootstrap: () => {
      networkEvents.push('prepare');
    },
    onCancelVoiceBootstrapPrep: () => {
      networkEvents.push('cancel');
    },
    onStartSaving: () => {
      networkEvents.push('startSaving');
    },
    onFinishSaving: () => {
      networkEvents.push('finishSaving');
    },
    onError: (error, code) => {
      networkErrors.push({ error, code });
    },
    fetchModels: async () => {
      throw new Error('ECONNREFUSED');
    },
    fetchFn: async () => ({
      ok: true,
      json: async () => ({ ok: true }),
    }),
    fallbackError: 'Fallback save error',
    networkError: 'Network error',
    onActivated: () => {
      networkEvents.push('activated');
    },
    onProceed: () => {
      networkEvents.push('proceed');
    },
  });

  assert.equal(networkFail, false);
  assert.deepEqual(networkEvents, ['prepare', 'startSaving', 'cancel', 'finishSaving']);
  assert.deepEqual(networkErrors, [{ error: 'Network error', code: 'NETWORK_ERROR' }]);
});

test('runDirectWakeWithGeminiActivation skips voice bootstrap prep callbacks in reconfigureMode', async () => {
  const events: string[] = [];
  const ok = await runDirectWakeWithGeminiActivation({
    silent: false,
    reconfigureMode: true,
    geminiVoiceAlreadyReady: true,
    activeProviderConfigured: false,
    onPrepareVoiceBootstrap: () => {
      events.push('prepare');
    },
    onCancelVoiceBootstrapPrep: () => {
      events.push('cancel');
    },
    onStartSaving: () => {
      events.push('startSaving');
    },
    onFinishSaving: () => {
      events.push('finishSaving');
    },
    onError: () => {
      events.push('error');
    },
    fetchModels: async () => ({ ok: true, models: [{ id: 'gemini-3-pro' }] }),
    fetchFn: async () => ({ ok: true, json: async () => ({ ok: true }) }),
    fallbackError: 'Fallback save error',
    networkError: 'Network error',
    onActivated: (model) => {
      events.push(`activated:${model}`);
    },
    onProceed: () => {
      events.push('proceed');
    },
  });

  assert.equal(ok, true);
  assert.deepEqual(events, ['startSaving', 'activated:gemini-3-pro', 'proceed', 'finishSaving']);
});

test('Hi0Onboarding tracks activeProviderConfigured and wires handleDirectWakeClick to vault Gemini activation', () => {
  const src = readFileSync(ONBOARDING_SRC_PATH, 'utf8');

  assert.ok(
    src.includes('activeProviderConfigured: boolean;'),
    'ManagedStatusProbe must track activeProviderConfigured separately from any configured provider',
  );
  assert.ok(
    src.includes('const activeProviderConfigured = Boolean(data.configured);'),
    'Managed status probe must derive activeProviderConfigured from Boolean(data.configured)',
  );

  const startIdx = src.indexOf('const handleDirectWakeClick');
  assert.ok(startIdx >= 0, 'handleDirectWakeClick must exist');
  const endIdx = src.indexOf('const handleSaveVoiceAndEnter', startIdx);
  assert.ok(endIdx > startIdx, 'handleSaveVoiceAndEnter must follow handleDirectWakeClick');
  const fnBody = src.slice(startIdx, endIdx);

  assert.ok(
    fnBody.includes('async (silent: boolean)'),
    'handleDirectWakeClick must be async',
  );
  assert.ok(
    fnBody.includes('savingVoiceKey') && fnBody.includes('wakingToAbyss'),
    'handleDirectWakeClick must guard against duplicate clicks with savingVoiceKey and wakingToAbyss',
  );
  assert.ok(
    fnBody.includes('runDirectWakeWithGeminiActivation('),
    'handleDirectWakeClick must delegate to runDirectWakeWithGeminiActivation',
  );
  assert.ok(
    fnBody.includes("fetchManagedProviderModels({ providerId: 'gemini' })"),
    'handleDirectWakeClick must discover Gemini models without sending a raw apiKey',
  );
  assert.equal(
    fnBody.includes('apiKey'),
    false,
    'handleDirectWakeClick must never read or resend a raw apiKey',
  );
  assert.ok(
    fnBody.includes('awaitAgentChangedRefresh(onAgentChanged)'),
    'handleDirectWakeClick must await awaitAgentChangedRefresh(onAgentChanged) on activation success',
  );

  const readyPanelIdx = src.indexOf('className="hi0-os-ob__wake-ready"');
  assert.ok(readyPanelIdx >= 0, 'geminiVoiceAlreadyReady panel must exist');
  const keyFormIdx = src.indexOf('className="hi0-os-ob__key-form"', readyPanelIdx);
  assert.ok(keyFormIdx > readyPanelIdx, 'key form must follow wake-ready panel');
  const readyPanelBody = src.slice(readyPanelIdx, keyFormIdx);
  assert.ok(
    readyPanelBody.includes('{voiceKeyError ? ('),
    'geminiVoiceAlreadyReady panel must display voiceKeyError on Act 0 activation failure',
  );
});
