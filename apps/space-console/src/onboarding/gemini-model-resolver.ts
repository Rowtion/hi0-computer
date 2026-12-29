import type { ManagedModelInfo } from '../managed-agent/types';

const GEMINI_PUBLIC_FALLBACK_MODEL = 'gemini-2.5-pro';

interface ResolvedGeminiModel {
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

export function resolveSupportsModernGoogleStack(options: {
  isGemini: boolean;
  savedBrainSupportsFullGoogleStack?: boolean;
  discoveredLive?: readonly Pick<ManagedModelInfo, 'id'>[];
  savedModelInfos?: readonly Pick<ManagedModelInfo, 'id'>[];
  savedModels?: readonly string[];
}): boolean {
  if (!options.isGemini) return false;
  if (options.savedBrainSupportsFullGoogleStack !== undefined) {
    return options.savedBrainSupportsFullGoogleStack;
  }
  if (options.discoveredLive && options.discoveredLive.length > 0) {
    return hasModernGoogleStackModels(options.discoveredLive);
  }
  if (options.savedModelInfos && options.savedModelInfos.length > 0) {
    return hasModernGoogleStackModels(options.savedModelInfos);
  }
  if (options.savedModels && options.savedModels.length > 0) {
    return hasModernGoogleStackModels(options.savedModels.map((id) => ({ id })));
  }
  return true;
}

function scorePublicGeminiChatModel(id: string): number {
  const lower = id.toLowerCase();
  if (/^gemini-3(?:\.\d+)?-pro\b/.test(lower)) return 0;
  if (/^gemini-3(?:\.\d+)?-flash(?!-lite)\b/.test(lower)) return 1;
  if (/^gemini-3\b|^gemini-3\./.test(lower)) return 2;
  if (/^gemini-2\.5-pro\b/.test(lower)) return 10;
  if (/^gemini-2\.5-flash(?!-lite)\b/.test(lower)) return 11;
  if (/^gemini-2\.5-flash-lite\b/.test(lower)) return 12;
  if (/^gemini-2\.5\b/.test(lower)) return 13;
  if (/^gemini-2\.0\b/.test(lower)) return 20;
  return 30;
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
  const geminiChatModels = cleanDiscovered
    .map((m, idx) => ({ id: m.id.trim(), idx }))
    .filter(
      ({ id }) =>
        /^gemini-/i.test(id) &&
        !/(?:-tts\b|embedding|imagen|veo|-live\b|^gemini-aqa\b|robotics)/i.test(id),
    )
    .sort((a, b) => {
      const diff = scorePublicGeminiChatModel(a.id) - scorePublicGeminiChatModel(b.id);
      return diff !== 0 ? diff : a.idx - b.idx;
    });
  const bestAvailable = geminiChatModels[0]?.id || GEMINI_PUBLIC_FALLBACK_MODEL;
  return { model: bestAvailable, supportsFullGoogleStack: false };
}
