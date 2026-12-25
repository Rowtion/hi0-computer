interface OnboardingGeminiKeySaveResponse {
  ok: boolean;
  json: () => Promise<unknown>;
}

type OnboardingGeminiKeyFetch = (
  input: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
  },
) => Promise<OnboardingGeminiKeySaveResponse>;

type OnboardingGeminiKeySaveResult =
  | { ok: true }
  | { ok: false; error: string };

/**
 * Persists a validated Gemini API key during Act 0 onboarding using a single
 * `/api/managed/providers/config` request (which routes the Gemini secret through
 * `GeminiKeyVault` exactly once without a duplicate `POST /api/gemini/key` write).
 */
export async function saveOnboardingGeminiKey(
  apiKey: string,
  fetchFn: OnboardingGeminiKeyFetch,
  fallbackError: string,
): Promise<OnboardingGeminiKeySaveResult> {
  const saveRes = await fetchFn('/api/managed/providers/config', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      activeProvider: 'gemini',
      provider: 'gemini',
      providerId: 'gemini',
      model: 'auto',
      effortMode: 'auto_fast',
      setActive: true,
      apiKey,
    }),
  });
  const saveData = (await saveRes.json().catch(() => ({ ok: false }))) as {
    ok?: boolean;
    error?: string;
  };
  if (!saveRes.ok || saveData?.ok === false) {
    return {
      ok: false,
      error: saveData?.error || fallbackError,
    };
  }
  return { ok: true };
}
