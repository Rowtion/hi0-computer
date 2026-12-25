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
 * Activates Gemini with the resolved model during Act 0 onboarding via a single
 * `/api/managed/providers/config` request without re-sending `apiKey` (the secret
 * is already persisted once by the preceding `POST /api/gemini/key` validation call).
 */
export async function saveOnboardingGeminiKey(
  model: string,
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
      model,
      effortMode: 'auto_fast',
      setActive: true,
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
