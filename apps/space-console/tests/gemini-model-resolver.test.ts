import assert from 'node:assert/strict';
import test from 'node:test';
import {
  hasModernGoogleStackModels,
  resolveGeminiModelFromDiscovered,
  resolveSupportsModernGoogleStack,
} from '../src/onboarding/gemini-model-resolver';

test('resolveGeminiModelFromDiscovered ranks public Gemini tool-capable models over gemma and legacy 2.0 models', () => {
  const publicAiStudioList = [
    { id: 'gemma-3-1b-it' },
    { id: 'gemma-3-27b-it' },
    { id: 'gemini-2.0-flash' },
    { id: 'gemini-2.5-flash-lite' },
    { id: 'gemini-2.5-flash' },
    { id: 'gemini-2.5-pro' },
  ];

  assert.equal(hasModernGoogleStackModels(publicAiStudioList), false);
  assert.deepEqual(resolveGeminiModelFromDiscovered(publicAiStudioList), {
    model: 'gemini-2.5-pro',
    supportsFullGoogleStack: false,
  });

  assert.deepEqual(
    resolveGeminiModelFromDiscovered([{ id: 'gemma-3-1b-it' }, { id: 'gemini-2.5-flash' }]),
    {
      model: 'gemini-2.5-flash',
      supportsFullGoogleStack: false,
    },
  );
});

test('resolveGeminiModelFromDiscovered selects auto when gemini-helium or gemini-4-* preview models exist', () => {
  const withHelium = [
    { id: 'gemini-helium' },
    { id: 'gemini-2.5-pro' },
  ];
  assert.equal(hasModernGoogleStackModels(withHelium), true);
  assert.deepEqual(resolveGeminiModelFromDiscovered(withHelium), {
    model: 'auto',
    supportsFullGoogleStack: true,
  });

  const withGemini4 = [
    { id: 'gemini-2.5-flash' },
    { id: 'gemini-4-neon' },
  ];
  assert.equal(hasModernGoogleStackModels(withGemini4), true);
  assert.deepEqual(resolveGeminiModelFromDiscovered(withGemini4), {
    model: 'auto',
    supportsFullGoogleStack: true,
  });

  const withGemini4Carbon = [{ id: 'gemini-4-carbon' }];
  assert.equal(hasModernGoogleStackModels(withGemini4Carbon), true);
  assert.deepEqual(resolveGeminiModelFromDiscovered(withGemini4Carbon), {
    model: 'auto',
    supportsFullGoogleStack: true,
  });
});

test('resolveGeminiModelFromDiscovered falls back to gemini-2.5-pro for empty or auto-only model lists', () => {
  assert.equal(hasModernGoogleStackModels([]), false);
  assert.deepEqual(resolveGeminiModelFromDiscovered([]), {
    model: 'gemini-2.5-pro',
    supportsFullGoogleStack: false,
  });

  assert.deepEqual(
    resolveGeminiModelFromDiscovered([{ id: 'auto' }, { id: '   ' }]),
    {
      model: 'gemini-2.5-pro',
      supportsFullGoogleStack: false,
    },
  );
});

test('resolveSupportsModernGoogleStack consults savedModelInfos and savedModels when discoveredLive is empty', () => {
  assert.equal(
    resolveSupportsModernGoogleStack({
      isGemini: true,
      discoveredLive: [],
      savedModelInfos: [{ id: 'gemini-2.5-pro' }, { id: 'gemini-2.5-flash' }],
    }),
    false,
  );

  assert.equal(
    resolveSupportsModernGoogleStack({
      isGemini: true,
      discoveredLive: undefined,
      savedModels: ['gemini-2.5-pro', 'gemini-2.5-flash'],
    }),
    false,
  );

  assert.equal(
    resolveSupportsModernGoogleStack({
      isGemini: true,
      discoveredLive: [],
      savedModelInfos: [{ id: 'gemini-4-neon' }, { id: 'gemini-2.5-pro' }],
    }),
    true,
  );

  assert.equal(
    resolveSupportsModernGoogleStack({
      isGemini: true,
      discoveredLive: [],
      savedModelInfos: [],
      savedModels: [],
    }),
    true,
  );

  assert.equal(
    resolveSupportsModernGoogleStack({
      isGemini: false,
      savedModels: ['gemini-4-neon'],
    }),
    false,
  );
});
