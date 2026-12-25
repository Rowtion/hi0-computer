import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { saveOnboardingGeminiKey } from '../src/onboarding/gemini-key-save';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ONBOARDING_SRC_PATH = resolve(__dirname, '../src/onboarding/Hi0Onboarding.tsx');

test('saveOnboardingGeminiKey submits only one PUT /api/managed/providers/config request with the Gemini key', async () => {
  const calls: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
  const sampleKey = 'AIzaSyOnboardingSingleWriteKey123456';

  const result = await saveOnboardingGeminiKey(
    sampleKey,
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
  assert.equal(calls.length, 1, 'Act 0 onboarding key save must issue exactly one HTTP save request');
  assert.equal(calls[0].url, '/api/managed/providers/config');
  assert.equal(calls[0].method, 'PUT');
  assert.equal(calls[0].body.provider, 'gemini');
  assert.equal(calls[0].body.activeProvider, 'gemini');
  assert.equal(calls[0].body.model, 'auto');
  assert.equal(calls[0].body.effortMode, 'auto_fast');
  assert.equal(calls[0].body.setActive, true);
  assert.equal(calls[0].body.apiKey, sampleKey);
});

test('saveOnboardingGeminiKey surfaces structured server error messages and fallback errors', async () => {
  const serverErr = await saveOnboardingGeminiKey(
    'AIzaSyKey1',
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
    'AIzaSyKey2',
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

test('Hi0Onboarding Act 0 handleVerifyGeminiKeyAndWake uses saveOnboardingGeminiKey without duplicate POST /api/gemini/key', () => {
  const src = readFileSync(ONBOARDING_SRC_PATH, 'utf8');
  const startIdx = src.indexOf('const handleVerifyGeminiKeyAndWake');
  assert.ok(startIdx >= 0, 'handleVerifyGeminiKeyAndWake must exist');
  const endIdx = src.indexOf('const handleDirectWakeClick', startIdx);
  assert.ok(endIdx > startIdx, 'handleDirectWakeClick must follow handleVerifyGeminiKeyAndWake');
  const fnBody = src.slice(startIdx, endIdx);

  assert.ok(
    fnBody.includes('saveOnboardingGeminiKey('),
    'handleVerifyGeminiKeyAndWake must delegate to saveOnboardingGeminiKey',
  );
  assert.equal(
    fnBody.includes("'/api/gemini/key'"),
    false,
    'handleVerifyGeminiKeyAndWake must not issue a redundant POST /api/gemini/key write',
  );
});
