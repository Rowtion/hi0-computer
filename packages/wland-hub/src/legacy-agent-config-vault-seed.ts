import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ProviderSecretVault } from './provider-secret-vault.js';

interface LegacyAgentConfigShape {
  apiKey?: unknown;
  providers?: {
    gemini?: {
      apiKey?: unknown;
    };
  };
}

function readLegacyGeminiApiKey(baseDataDir: string): string | null {
  const configPath = join(resolve(baseDataDir), 'agent', 'config.json');
  if (!existsSync(configPath)) return null;
  try {
    const stat = lstatSync(configPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 256 * 1024) {
      return null;
    }
    const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as LegacyAgentConfigShape | null;
    if (!parsed || typeof parsed !== 'object') return null;
    const nested =
      typeof parsed.providers?.gemini?.apiKey === 'string'
        ? parsed.providers.gemini.apiKey.trim()
        : '';
    if (nested) return nested;
    const topLevel = typeof parsed.apiKey === 'string' ? parsed.apiKey.trim() : '';
    return topLevel || null;
  } catch {
    return null;
  }
}

export interface LegacyVaultSeedHost {
  isConfigured(): boolean;
  updateProviderConfig(patch: {
    provider: 'gemini';
    activeProvider: 'gemini';
  }): Promise<unknown>;
}

/**
 * Seeds the active encrypted provider vault from a legacy `<baseDataDir>/agent/config.json`
 * Gemini API key when the active vault currently holds no Gemini secret (for example, when a
 * local macOS ad-hoc build transitions off Login Keychain to the zero-prompt `encrypted-vault`).
 * Also activates Gemini if no provider is currently configured.
 * Never overwrites an existing secret and never logs secret material.
 */
export function seedProviderVaultFromLegacyAgentConfig(
  baseDataDir: string | undefined,
  vault: Pick<ProviderSecretVault, 'isLoaded' | 'getApiKey' | 'setApiKey'>,
  host?: LegacyVaultSeedHost,
): boolean {
  if (!baseDataDir?.trim() || !vault.isLoaded()) return false;
  let seeded = false;
  if (!vault.getApiKey('gemini')?.trim()) {
    const legacyKey = readLegacyGeminiApiKey(baseDataDir);
    if (!legacyKey) return false;
    try {
      vault.setApiKey('gemini', legacyKey);
      seeded = true;
    } catch {
      return false;
    }
  }
  if (seeded && host && !host.isConfigured()) {
    void Promise.resolve(
      host.updateProviderConfig({ provider: 'gemini', activeProvider: 'gemini' }),
    ).catch(() => undefined);
  }
  return seeded;
}
