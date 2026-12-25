import assert from 'node:assert/strict';
import test from 'node:test';
import {
  hasModernGoogleStackModels,
  resolveGeminiModelFromDiscovered,
} from '../src/onboarding/gemini-model-resolver';

test('resolveGeminiModelFromDiscovered selects first discovered public model when preview models are absent', () => {
  const discovered = [
    { id: 'gemini-2.5-flash' },
    { id: 'gemini-2.5-pro' },
  ];

  assert.equal(hasModernGoogleStackModels(discovered), false);
  assert.deepEqual(resolveGeminiModelFromDiscovered(discovered), {
    model: 'gemini-2.5-flash',
    supportsFullGoogleStack: false,
  });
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
