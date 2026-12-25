import type { ManagedModelInfo } from '../managed-agent/types';

const GEMINI_PUBLIC_FALLBACK_MODEL = 'gemini-2.5-pro';

export interface ResolvedGeminiModel {
  model: string;
  supportsFullGoogleStack: boolean;
}

export function hasModernGoogleStackModels(
  models: readonly Pick<ManagedModelInfo, 'id'>[],
): boolean {
  return models.some((m) =>
    /^(?:gemini-helium|gemini-4-[a-z0-9-]+)\b/i.test(m.id.trim()),
  );
}

export function resolveGeminiModelFromDiscovered(
  discovered: readonly Pick<ManagedModelInfo, 'id'>[],
): ResolvedGeminiModel {
  const cleanDiscovered = discovered.filter(
    (m) => m.id.trim() !== '' && m.id.trim().toLowerCase() !== 'auto',
  );
  if (hasModernGoogleStackModels(cleanDiscovered)) {
    return { model: 'auto', supportsFullGoogleStack: true };
  }
  const bestAvailable = cleanDiscovered[0]?.id.trim() || GEMINI_PUBLIC_FALLBACK_MODEL;
  return { model: bestAvailable, supportsFullGoogleStack: false };
}
