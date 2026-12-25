import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { saveOnboardingGeminiKey } from '../src/onboarding/gemini-key-save';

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
});
