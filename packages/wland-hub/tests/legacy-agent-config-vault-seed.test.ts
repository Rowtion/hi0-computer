import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { seedProviderVaultFromLegacyAgentConfig } from '../src/legacy-agent-config-vault-seed.js';

test('seedProviderVaultFromLegacyAgentConfig migrates missing Gemini key without overwriting existing secrets', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-legacy-vault-seed-'));
  try {
    mkdirSync(join(dir, 'agent'), { recursive: true });
    writeFileSync(
      join(dir, 'agent', 'config.json'),
      JSON.stringify({
        providers: { gemini: { apiKey: 'test-fake-gemini-key-for-unit-test' } },
      }),
      'utf8',
    );

    const store = new Map<string, string>();
    const vault = {
      isLoaded: () => true,
      getApiKey: (id: string) => store.get(id) ?? null,
      setApiKey: (id: string, val: string) => {
        store.set(id, val);
      },
    };

    const activations: Array<{ provider: string; activeProvider: string }> = [];
    const host = {
      isConfigured: () => false,
      updateProviderConfig: async (patch: { provider: 'gemini'; activeProvider: 'gemini' }) => {
        activations.push(patch);
      },
    };

    assert.equal(seedProviderVaultFromLegacyAgentConfig(dir, vault, host), true);
    assert.equal(store.get('gemini'), 'test-fake-gemini-key-for-unit-test');
    assert.deepEqual(activations, [{ provider: 'gemini', activeProvider: 'gemini' }]);

    // Second call must not overwrite an existing vault secret or re-activate
    store.set('gemini', 'existing-vault-secret');
    assert.equal(seedProviderVaultFromLegacyAgentConfig(dir, vault, host), false);
    assert.equal(store.get('gemini'), 'existing-vault-secret');
    assert.equal(activations.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('seedProviderVaultFromLegacyAgentConfig no-ops cleanly when vault is unloaded or config missing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-legacy-vault-empty-'));
  try {
    let called = false;
    const vault = {
      isLoaded: () => false,
      getApiKey: () => null,
      setApiKey: () => {
        called = true;
      },
    };
    assert.equal(seedProviderVaultFromLegacyAgentConfig(dir, vault), false);
    assert.equal(called, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
