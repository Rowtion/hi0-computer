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
    fetchModels: async () => ({ ok: true, models: [] }),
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

test('runDirectWakeWithGeminiActivation aborts activation when Gemini model probe returns ok: false', async () => {
  // 1. Server error string returned by probe
  const events: string[] = [];
  const errors: Array<{ error: string; code?: string | null }> = [];
  let fetchFnCalled = false;
  let ensureSpaceCalled = false;

  const probeFail = await runDirectWakeWithGeminiActivation({
    silent: false,
    reconfigureMode: false,
    geminiVoiceAlreadyReady: true,
    activeProviderConfigured: false,
    spaceInitialized: false,
    ensureSpaceInitialized: async () => {
      ensureSpaceCalled = true;
      events.push('ensureSpace');
      return true;
    },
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
    fetchModels: async () => {
      events.push('fetchModels');
      return { ok: false, models: [], error: '  API key not valid. Please pass a valid API key.  ' };
    },
    fetchFn: async () => {
      fetchFnCalled = true;
      events.push('saveConfig');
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

  assert.equal(probeFail, false);
  assert.equal(fetchFnCalled, false);
  assert.equal(ensureSpaceCalled, false);
  assert.deepEqual(events, ['prepare', 'startSaving', 'fetchModels', 'cancel', 'finishSaving']);
  assert.deepEqual(errors, [
    { error: 'API key not valid. Please pass a valid API key.', code: null },
  ]);

  // 2. Omitted or whitespace-only error falls back to fallbackError
  for (const probeError of [undefined, '', '   ']) {
    const fallbackEvents: string[] = [];
    const fallbackErrors: Array<{ error: string; code?: string | null }> = [];
    let saveCalled = false;

    const ok = await runDirectWakeWithGeminiActivation({
      silent: true,
      reconfigureMode: false,
      geminiVoiceAlreadyReady: true,
      activeProviderConfigured: false,
      onPrepareVoiceBootstrap: () => {
        fallbackEvents.push('prepare');
      },
      onCancelVoiceBootstrapPrep: () => {
        fallbackEvents.push('cancel');
      },
      onStartSaving: () => {
        fallbackEvents.push('startSaving');
      },
      onFinishSaving: () => {
        fallbackEvents.push('finishSaving');
      },
      onError: (error, code) => {
        fallbackErrors.push({ error, code });
      },
      fetchModels: async () => ({
        ok: false,
        models: [],
        ...(probeError !== undefined ? { error: probeError } : {}),
      }),
      fetchFn: async () => {
        saveCalled = true;
        return { ok: true, json: async () => ({ ok: true }) };
      },
      fallbackError: 'Fallback save error',
      networkError: 'Network error',
      onActivated: () => {
        fallbackEvents.push('activated');
      },
      onProceed: () => {
        fallbackEvents.push('proceed');
      },
    });

    assert.equal(ok, false);
    assert.equal(saveCalled, false);
    assert.deepEqual(fallbackEvents, ['prepare', 'startSaving', 'cancel', 'finishSaving']);
    assert.deepEqual(fallbackErrors, [{ error: 'Fallback save error', code: null }]);
  }

  // 3. reconfigureMode skips onCancelVoiceBootstrapPrep on probe failure
  const reconfigEvents: string[] = [];
  const reconfigErrors: Array<{ error: string; code?: string | null }> = [];
  let reconfigSaveCalled = false;

  const reconfigFail = await runDirectWakeWithGeminiActivation({
    silent: false,
    reconfigureMode: true,
    geminiVoiceAlreadyReady: true,
    activeProviderConfigured: false,
    onPrepareVoiceBootstrap: () => {
      reconfigEvents.push('prepare');
    },
    onCancelVoiceBootstrapPrep: () => {
      reconfigEvents.push('cancel');
    },
    onStartSaving: () => {
      reconfigEvents.push('startSaving');
    },
    onFinishSaving: () => {
      reconfigEvents.push('finishSaving');
    },
    onError: (error, code) => {
      reconfigErrors.push({ error, code });
    },
    fetchModels: async () => ({
      ok: false,
      models: [],
      error: 'Gemini quota exceeded',
    }),
    fetchFn: async () => {
      reconfigSaveCalled = true;
      return { ok: true, json: async () => ({ ok: true }) };
    },
    fallbackError: 'Fallback save error',
    networkError: 'Network error',
    onActivated: () => {
      reconfigEvents.push('activated');
    },
    onProceed: () => {
      reconfigEvents.push('proceed');
    },
  });

  assert.equal(reconfigFail, false);
  assert.equal(reconfigSaveCalled, false);
  assert.deepEqual(reconfigEvents, ['startSaving', 'finishSaving']);
  assert.deepEqual(reconfigErrors, [{ error: 'Gemini quota exceeded', code: null }]);
});

test('runDirectWakeWithGeminiActivation resolves fallback model and completes activation when probe succeeds with empty models', async () => {
  const events: string[] = [];
  const savedBodies: Array<Record<string, unknown>> = [];
  let activatedModel: string | null = null;

  const ok = await runDirectWakeWithGeminiActivation({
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
    onError: () => {
      events.push('error');
    },
    fetchModels: async () => {
      events.push('fetchModels');
      return { ok: true, models: [] };
    },
    fetchFn: async (_url, init) => {
      events.push('saveConfig');
      savedBodies.push(JSON.parse(init.body) as Record<string, unknown>);
      return { ok: true, json: async () => ({ ok: true }) };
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

  assert.equal(ok, true);
  assert.equal(activatedModel, 'gemini-2.5-pro');
  assert.equal(savedBodies.length, 1);
  assert.equal(savedBodies[0].model, 'gemini-2.5-pro');
  assert.deepEqual(events, [
    'prepare',
    'startSaving',
    'fetchModels',
    'saveConfig',
    'activated:gemini-2.5-pro',
    'proceed',
    'finishSaving',
  ]);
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

test('runDirectWakeWithGeminiActivation prepares audio synchronously before awaiting ensureSpaceInitialized and cancels on failure', async () => {
  const failEvents: string[] = [];
  let resolveSpace!: (ok: boolean) => void;
  const pendingSpace = new Promise<boolean>((resolve) => {
    resolveSpace = resolve;
  });

  const failPromise = runDirectWakeWithGeminiActivation({
    silent: false,
    reconfigureMode: false,
    geminiVoiceAlreadyReady: true,
    activeProviderConfigured: true,
    spaceInitialized: false,
    ensureSpaceInitialized: () => {
      failEvents.push('ensureSpace');
      return pendingSpace;
    },
    onPrepareVoiceBootstrap: (opts) => {
      failEvents.push(`prepare:${String(opts?.silent)}`);
    },
    onCancelVoiceBootstrapPrep: () => {
      failEvents.push('cancel');
    },
    onStartSaving: () => {
      failEvents.push('startSaving');
    },
    onFinishSaving: () => {
      failEvents.push('finishSaving');
    },
    onError: () => {
      failEvents.push('error');
    },
    fetchModels: async () => {
      throw new Error('should not fetch models when active provider is configured');
    },
    fetchFn: async () => {
      throw new Error('should not save provider config when active provider is configured');
    },
    fallbackError: 'Fallback save error',
    networkError: 'Network error',
    onActivated: () => {
      failEvents.push('activated');
    },
    onProceed: () => {
      failEvents.push('proceed');
    },
  });

  // Audio prep must run synchronously inside the click handler before awaiting space init
  assert.deepEqual(failEvents, ['prepare:false', 'startSaving', 'ensureSpace']);

  resolveSpace(false);
  const failOk = await failPromise;
  assert.equal(failOk, false);
  assert.deepEqual(failEvents, ['prepare:false', 'startSaving', 'ensureSpace', 'cancel', 'finishSaving']);

  // Succeeding ensureSpaceInitialized proceeds to wake without cancelling prep
  const okEvents: string[] = [];
  const ok = await runDirectWakeWithGeminiActivation({
    silent: true,
    reconfigureMode: false,
    geminiVoiceAlreadyReady: true,
    activeProviderConfigured: true,
    spaceInitialized: false,
    ensureSpaceInitialized: async () => {
      okEvents.push('ensureSpace');
      return true;
    },
    onPrepareVoiceBootstrap: (opts) => {
      okEvents.push(`prepare:${String(opts?.silent)}`);
    },
    onCancelVoiceBootstrapPrep: () => {
      okEvents.push('cancel');
    },
    onStartSaving: () => {
      okEvents.push('startSaving');
    },
    onFinishSaving: () => {
      okEvents.push('finishSaving');
    },
    onError: () => {
      okEvents.push('error');
    },
    fetchModels: async () => ({ ok: true, models: [] }),
    fetchFn: async () => ({ ok: true, json: async () => ({ ok: true }) }),
    fallbackError: 'Fallback save error',
    networkError: 'Network error',
    onActivated: () => {},
    onProceed: () => {
      okEvents.push('proceed');
    },
  });

  assert.equal(ok, true);
  assert.deepEqual(okEvents, ['prepare:true', 'startSaving', 'ensureSpace', 'proceed', 'finishSaving']);

  // Failed ensureSpaceInitialized after Gemini activation also cancels prep and blocks wake
  const afterActivationEvents: string[] = [];
  const afterActivationOk = await runDirectWakeWithGeminiActivation({
    silent: false,
    reconfigureMode: false,
    geminiVoiceAlreadyReady: true,
    activeProviderConfigured: false,
    spaceInitialized: false,
    ensureSpaceInitialized: async () => {
      afterActivationEvents.push('ensureSpace');
      return false;
    },
    onPrepareVoiceBootstrap: () => {
      afterActivationEvents.push('prepare');
    },
    onCancelVoiceBootstrapPrep: () => {
      afterActivationEvents.push('cancel');
    },
    onStartSaving: () => {
      afterActivationEvents.push('startSaving');
    },
    onFinishSaving: () => {
      afterActivationEvents.push('finishSaving');
    },
    onError: () => {
      afterActivationEvents.push('error');
    },
    fetchModels: async () => ({ ok: true, models: [{ id: 'gemini-2.5-pro' }] }),
    fetchFn: async () => ({ ok: true, json: async () => ({ ok: true }) }),
    fallbackError: 'Fallback save error',
    networkError: 'Network error',
    onActivated: () => {
      afterActivationEvents.push('activated');
    },
    onProceed: () => {
      afterActivationEvents.push('proceed');
    },
  });

  assert.equal(afterActivationOk, false);
  assert.deepEqual(afterActivationEvents, [
    'prepare',
    'startSaving',
    'activated',
    'ensureSpace',
    'cancel',
    'finishSaving',
  ]);
});

test('Hi0Onboarding gates all four Act 0 exits on ensureSpaceInitialized via runCoordinatedExit, shows wsError in Act 0 footer, and App.tsx guards dismissal', () => {
  const onboardingSrc = readFileSync(ONBOARDING_SRC_PATH, 'utf8');
  const coordinatorSrc = readFileSync(resolve(__dirname, '../src/onboarding/exit-coordinator.ts'), 'utf8');
  const appSrc = readFileSync(resolve(__dirname, '../src/App.tsx'), 'utf8');

  // Shared coordinator awaits ensureSpaceInitialized and cancels prepared audio on failure
  assert.ok(coordinatorSrc.includes('await ensureSpaceInitialized()'));
  assert.ok(coordinatorSrc.includes('onCancelVoiceBootstrapPrep?.()'));
  const coordIdx = onboardingSrc.indexOf('const runCoordinatedExit = useCallback(');
  const enterIdx = onboardingSrc.indexOf('const handleEnterDesktop = useCallback(', coordIdx);
  assert.ok(coordIdx >= 0 && enterIdx > coordIdx);
  const coordBody = onboardingSrc.slice(coordIdx, enterIdx);
  assert.ok(coordBody.includes('executeOnboardingExit('));
  assert.ok(coordBody.includes('ensureSpaceInitialized'));
  assert.ok(coordBody.includes('onCancelVoiceBootstrapPrep'));

  // 1. handleAct0BrainSaved
  const brainSavedIdx = onboardingSrc.indexOf('const handleAct0BrainSaved = useCallback(');
  const skipAct0Idx = onboardingSrc.indexOf('const handleSkipAct0 = useCallback(', brainSavedIdx);
  assert.ok(brainSavedIdx >= 0 && skipAct0Idx > brainSavedIdx);
  const brainSavedBody = onboardingSrc.slice(brainSavedIdx, skipAct0Idx);
  assert.ok(brainSavedBody.includes('runCoordinatedExit('));
  assert.ok(brainSavedBody.includes('cancelVoicePrepOnFailure: true'));

  // 2. handleSkipAct0
  const verifyIdx = onboardingSrc.indexOf('const handleVerifyGeminiKeyAndWake = useCallback(', skipAct0Idx);
  assert.ok(verifyIdx > skipAct0Idx);
  const skipAct0Body = onboardingSrc.slice(skipAct0Idx, verifyIdx);
  assert.ok(skipAct0Body.includes('runCoordinatedExit('));
  assert.ok(skipAct0Body.includes('cancelVoicePrepOnFailure: true'));

  // 3. handleVerifyGeminiKeyAndWake
  const directWakeIdx = onboardingSrc.indexOf('const handleDirectWakeClick = useCallback(', verifyIdx);
  assert.ok(directWakeIdx > verifyIdx);
  const verifyBody = onboardingSrc.slice(verifyIdx, directWakeIdx);
  assert.ok(verifyBody.includes('runCoordinatedExit('));
  assert.ok(verifyBody.includes('cancelVoicePrepOnFailure: true'));

  // 4. handleDirectWakeClick
  const saveVoiceIdx = onboardingSrc.indexOf('const handleSaveVoiceAndEnter = useCallback(', directWakeIdx);
  assert.ok(saveVoiceIdx > directWakeIdx);
  const directWakeBody = onboardingSrc.slice(directWakeIdx, saveVoiceIdx);
  assert.ok(directWakeBody.includes('runCoordinatedExit('));
  assert.ok(directWakeBody.includes('ensureSpaceInitialized'));
  assert.ok(directWakeBody.includes('spaceInitialized:'));

  // Footer renders wsError outside the showAct0KeyGate conditional
  const footerIdx = onboardingSrc.indexOf('<footer className="hi0-os-ob__bottom">');
  const footerEndIdx = onboardingSrc.indexOf('</footer>', footerIdx);
  assert.ok(footerIdx >= 0 && footerEndIdx > footerIdx);
  const footerBody = onboardingSrc.slice(footerIdx, footerEndIdx);
  const wsErrIdx = footerBody.indexOf('className="hi0-os-ob__ws-err"');
  const conditionalEndIdx = footerBody.indexOf(') : null}');
  assert.ok(conditionalEndIdx >= 0 && wsErrIdx > conditionalEndIdx, 'wsError must render outside the showAct0KeyGate / !isReady ternary');

  // App.tsx tracks spaceInitializedRef and guards handleStartVoiceBootstrap dismissal
  assert.ok(appSrc.includes('const spaceInitializedRef = useRef(false);'));
  assert.ok(appSrc.includes('spaceInitializedRef.current = initialized;'));
  assert.ok(appSrc.includes('spaceInitializedRef.current = true;'));
  const startVoiceIdx = appSrc.indexOf('const handleStartVoiceBootstrap = useCallback(');
  const replayVoiceIdx = appSrc.indexOf('const handleReplayVoiceBootstrap = useCallback(', startVoiceIdx);
  assert.ok(startVoiceIdx >= 0 && replayVoiceIdx > startVoiceIdx);
  const startVoiceBody = appSrc.slice(startVoiceIdx, replayVoiceIdx);
  assert.ok(startVoiceBody.includes('if (!spaceInitializedRef.current) return false;'));
});

test('Hi0Onboarding Act 0 handleVerifyGeminiKeyAndWake unlocks audio with skipHubPrewarm before POST /api/gemini/key and triggers Hub prewarm after key save succeeds', () => {
  const src = readFileSync(ONBOARDING_SRC_PATH, 'utf8');
  const startIdx = src.indexOf('const handleVerifyGeminiKeyAndWake');
  assert.ok(startIdx >= 0, 'handleVerifyGeminiKeyAndWake must exist');
  const endIdx = src.indexOf('const handleDirectWakeClick', startIdx);
  assert.ok(endIdx > startIdx, 'handleDirectWakeClick must follow handleVerifyGeminiKeyAndWake');
  const fnBody = src.slice(startIdx, endIdx);

  const preSavePrepIdx = fnBody.indexOf('onPrepareVoiceBootstrap?.({ silent, skipHubPrewarm: true })');
  const keyPostIdx = fnBody.indexOf("hubFetch('/api/gemini/key'");
  const keyFailGuardIdx = fnBody.indexOf('if (!keyRes.ok || keyData.ok === false)');
  const postSavePrepIdx = fnBody.indexOf('onPrepareVoiceBootstrap?.({ silent })');
  const resolveModelIdx = fnBody.indexOf('resolveOnboardingGeminiModel(');

  assert.ok(preSavePrepIdx >= 0, 'must synchronously call onPrepareVoiceBootstrap with skipHubPrewarm: true');
  assert.ok(keyPostIdx > preSavePrepIdx, 'skipHubPrewarm audio unlock must run before POST /api/gemini/key');
  assert.ok(keyFailGuardIdx > keyPostIdx, 'key failure guard must follow POST /api/gemini/key');
  assert.ok(postSavePrepIdx > keyFailGuardIdx, 'post-save Hub prewarm must run only after POST /api/gemini/key succeeds');
  assert.ok(
    resolveModelIdx > postSavePrepIdx,
    'post-save Hub prewarm must start before awaiting resolveOnboardingGeminiModel so Hub prewarm runs in parallel',
  );
});

test('runDirectWakeWithGeminiActivation cancels voice prep and blocks wake if canProceed flips false during activation or space init', async () => {
  // 1. canProceed flips false during Gemini activation -> skips ensureSpaceInitialized and onProceed
  let allowedDuringActivation = true;
  const activationEvents: string[] = [];
  const activationBlocked = await runDirectWakeWithGeminiActivation({
    silent: false,
    reconfigureMode: false,
    geminiVoiceAlreadyReady: true,
    activeProviderConfigured: false,
    spaceInitialized: false,
    canProceed: () => allowedDuringActivation,
    ensureSpaceInitialized: async () => {
      activationEvents.push('ensureSpace');
      return true;
    },
    onPrepareVoiceBootstrap: () => {
      activationEvents.push('prepare');
    },
    onCancelVoiceBootstrapPrep: () => {
      activationEvents.push('cancel');
    },
    onStartSaving: () => {
      activationEvents.push('startSaving');
    },
    onFinishSaving: () => {
      activationEvents.push('finishSaving');
    },
    onError: () => {
      activationEvents.push('error');
    },
    fetchModels: async () => {
      activationEvents.push('fetchModels');
      return { ok: true, models: [{ id: 'gemini-2.5-pro' }] };
    },
    fetchFn: async () => {
      activationEvents.push('saveConfig');
      return { ok: true, json: async () => ({ ok: true }) };
    },
    fallbackError: 'Fallback save error',
    networkError: 'Network error',
    onActivated: async () => {
      activationEvents.push('activated');
      // Simulate engine error or modal close arriving during activation
      allowedDuringActivation = false;
    },
    onProceed: () => {
      activationEvents.push('proceed');
    },
  });

  assert.equal(activationBlocked, false);
  assert.deepEqual(activationEvents, [
    'prepare',
    'startSaving',
    'fetchModels',
    'saveConfig',
    'activated',
    'cancel',
    'finishSaving',
  ]);

  // 2. canProceed flips false during ensureSpaceInitialized -> cancels prep and skips onProceed
  let allowedDuringSpaceInit = true;
  const spaceInitEvents: string[] = [];
  const spaceInitBlocked = await runDirectWakeWithGeminiActivation({
    silent: true,
    reconfigureMode: false,
    geminiVoiceAlreadyReady: true,
    activeProviderConfigured: true,
    spaceInitialized: false,
    canProceed: () => allowedDuringSpaceInit,
    ensureSpaceInitialized: async () => {
      spaceInitEvents.push('ensureSpace');
      // Simulate modal close or runtime failure while space init is in flight
      allowedDuringSpaceInit = false;
      return true;
    },
    onPrepareVoiceBootstrap: () => {
      spaceInitEvents.push('prepare');
    },
    onCancelVoiceBootstrapPrep: () => {
      spaceInitEvents.push('cancel');
    },
    onStartSaving: () => {
      spaceInitEvents.push('startSaving');
    },
    onFinishSaving: () => {
      spaceInitEvents.push('finishSaving');
    },
    onError: () => {
      spaceInitEvents.push('error');
    },
    fetchModels: async () => ({ ok: true, models: [] }),
    fetchFn: async () => ({ ok: true, json: async () => ({ ok: true }) }),
    fallbackError: 'Fallback save error',
    networkError: 'Network error',
    onActivated: () => {
      spaceInitEvents.push('activated');
    },
    onProceed: () => {
      spaceInitEvents.push('proceed');
    },
  });

  assert.equal(spaceInitBlocked, false);
  assert.deepEqual(spaceInitEvents, [
    'prepare',
    'startSaving',
    'ensureSpace',
    'cancel',
    'finishSaving',
  ]);

  // 3. reconfigureMode skips onProceed without calling onCancelVoiceBootstrapPrep when modal closes
  let allowedReconfigure = true;
  const reconfigureEvents: string[] = [];
  const reconfigureBlocked = await runDirectWakeWithGeminiActivation({
    silent: false,
    reconfigureMode: true,
    geminiVoiceAlreadyReady: true,
    activeProviderConfigured: false,
    canProceed: () => allowedReconfigure,
    onPrepareVoiceBootstrap: () => {
      reconfigureEvents.push('prepare');
    },
    onCancelVoiceBootstrapPrep: () => {
      reconfigureEvents.push('cancel');
    },
    onStartSaving: () => {
      reconfigureEvents.push('startSaving');
    },
    onFinishSaving: () => {
      reconfigureEvents.push('finishSaving');
    },
    onError: () => {
      reconfigureEvents.push('error');
    },
    fetchModels: async () => ({ ok: true, models: [{ id: 'gemini-2.5-pro' }] }),
    fetchFn: async () => ({ ok: true, json: async () => ({ ok: true }) }),
    fallbackError: 'Fallback save error',
    networkError: 'Network error',
    onActivated: () => {
      reconfigureEvents.push('activated');
      allowedReconfigure = false;
    },
    onProceed: () => {
      reconfigureEvents.push('proceed');
    },
  });

  assert.equal(reconfigureBlocked, false);
  assert.deepEqual(reconfigureEvents, ['startSaving', 'activated', 'finishSaving']);

  // 4. Synchronous fast path respects canProceed synchronously inside click gesture
  const syncEvents: string[] = [];
  const syncBlocked = await runDirectWakeWithGeminiActivation({
    silent: false,
    reconfigureMode: false,
    geminiVoiceAlreadyReady: true,
    activeProviderConfigured: true,
    spaceInitialized: true,
    canProceed: () => false,
    onStartSaving: () => {
      syncEvents.push('startSaving');
    },
    onFinishSaving: () => {
      syncEvents.push('finishSaving');
    },
    onError: () => {
      syncEvents.push('error');
    },
    fetchModels: async () => ({ ok: true, models: [] }),
    fetchFn: async () => ({ ok: true, json: async () => ({ ok: true }) }),
    fallbackError: 'Fallback save error',
    networkError: 'Network error',
    onActivated: () => {
      syncEvents.push('activated');
    },
    onProceed: () => {
      syncEvents.push('proceed');
    },
  });
  assert.equal(syncBlocked, false);
  assert.deepEqual(syncEvents, []);
});

test('Hi0Onboarding Act 0 Gemini wake handlers re-read openRef, directWakeAllowedRef, and isReadyRef after awaits', () => {
  const src = readFileSync(ONBOARDING_SRC_PATH, 'utf8');
  const exitCoordSrc = readFileSync(
    resolve(dirname(ONBOARDING_SRC_PATH), 'exit-coordinator.ts'),
    'utf8',
  );

  // isReadyRef is tracked alongside directWakeAllowedRef and openRef and wired into runCoordinatedExit
  assert.ok(src.includes('const isReadyRef = useRef(isReady);'));
  assert.ok(src.includes('isReadyRef.current = isReady;'));
  assert.ok(src.includes('directWakeAllowed: () => directWakeAllowedRef.current'));
  assert.ok(src.includes('isReady: () => isReadyRef.current'));

  // executeOnboardingExit re-reads directWakeAllowed & open state after ensureSpaceInitialized and reads fresh isReady
  const afterSpaceInitIdx = exitCoordSrc.indexOf('await ensureSpaceInitialized()');
  assert.ok(afterSpaceInitIdx >= 0);
  const coordAfterSpaceInit = exitCoordSrc.slice(afterSpaceInitIdx);
  assert.ok(
    coordAfterSpaceInit.includes('isStillOpen') &&
      coordAfterSpaceInit.includes('readDirectWakeAllowed()'),
    'executeOnboardingExit must re-check isStillOpen and directWakeAllowed after ensureSpaceInitialized()',
  );
  assert.ok(
    coordAfterSpaceInit.includes('runtimeReady: preferAbyssWhenReady ? readIsReady() : false'),
    'executeOnboardingExit must pass fresh readIsReady() to onStartVoiceBootstrap',
  );

  // handleVerifyGeminiKeyAndWake guards post-await transitions with refs
  const verifyIdx = src.indexOf('const handleVerifyGeminiKeyAndWake = useCallback(');
  const directWakeIdx = src.indexOf('const handleDirectWakeClick = useCallback(', verifyIdx);
  assert.ok(verifyIdx >= 0 && directWakeIdx > verifyIdx);
  const verifyBody = src.slice(verifyIdx, directWakeIdx);

  const afterAgentRefreshIdx = verifyBody.indexOf('await awaitAgentChangedRefresh(onAgentChanged);');
  assert.ok(afterAgentRefreshIdx >= 0);
  const verifyPostAwait = verifyBody.slice(afterAgentRefreshIdx);
  assert.ok(
    verifyPostAwait.includes('openRef.current'),
    'handleVerifyGeminiKeyAndWake must check openRef.current after awaits',
  );
  assert.ok(
    verifyPostAwait.includes('directWakeAllowedRef.current'),
    'handleVerifyGeminiKeyAndWake must check directWakeAllowedRef.current after awaits',
  );
  assert.equal(
    verifyPostAwait.includes('runtimeReady: isReady,'),
    false,
    'handleVerifyGeminiKeyAndWake must not pass stale isReady closure to onStartVoiceBootstrap',
  );

  // handleDirectWakeClick wires ref-backed canProceed and routes through runCoordinatedExit
  const saveVoiceIdx = src.indexOf('const handleSaveVoiceAndEnter = useCallback(', directWakeIdx);
  assert.ok(saveVoiceIdx > directWakeIdx);
  const directWakeBody = src.slice(directWakeIdx, saveVoiceIdx);

  assert.ok(
    directWakeBody.includes('openRef.current') && directWakeBody.includes('directWakeAllowedRef.current'),
    'handleDirectWakeClick must check openRef.current and directWakeAllowedRef.current',
  );
  assert.ok(
    directWakeBody.includes('canProceed:'),
    'handleDirectWakeClick must pass a ref-backed canProceed check to runDirectWakeWithGeminiActivation',
  );
  assert.equal(
    directWakeBody.includes('runtimeReady: isReady,'),
    false,
    'handleDirectWakeClick proceedToWake must not pass stale isReady closure to onStartVoiceBootstrap',
  );
});

