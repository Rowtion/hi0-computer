import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  GEMINI_PUBLIC_FALLBACK_MODEL,
  hasModernGoogleStackModels,
  resolveBestGeminiModelFromDiscovered,
} from '@hi0/managed-agent';
import type { ManagedModelInfo } from '@hi0/protocol';
import {
  type GeminiKeyPublicStatus,
  type GeminiKeyVault,
  GeminiVaultError,
  type GeminiVaultErrorCode,
  validateGeminiApiKey,
} from '../gemini-key-vault.js';
import type { ManagedAgentHost } from '../managed-agent-host.js';

export interface GeminiKeyRouteDeps {
  vault: GeminiKeyVault;
  host: ManagedAgentHost;
  readJsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  sendJson: (res: ServerResponse, status: number, payload: unknown) => void;
  fetchImpl?: typeof fetch;
}

export interface GeminiKeyRouteController {
  handleRequest: (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<boolean>;
}

/**
 * Handles `/api/gemini/key` (`GET`, `POST`, `PUT`, `DELETE`) for Hub-proxied Gemini BYOK:
 * - Validates keys against the Gemini API with distinct error codes (`INVALID_KEY`, `QUOTA_EXCEEDED`, `NETWORK_ERROR`).
 * - Persists keys strictly inside `GeminiKeyVault` (macOS Keychain / Windows DPAPI / AES-256-GCM encrypted vault).
 * - Never returns the raw Gemini API key in any HTTP response.
 */
export function createGeminiKeyRouteController(
  deps: GeminiKeyRouteDeps,
): GeminiKeyRouteController {
  const { vault, host, readJsonBody, sendJson, fetchImpl } = deps;

  async function handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<boolean> {
    if (url.pathname !== '/api/gemini/key') {
      return false;
    }

    const method = (req.method ?? 'GET').toUpperCase();

    // GET /api/gemini/key — check status (masked key + storage backend, never raw secret)
    if (method === 'GET') {
      await vault.ensureLoadedAsync();
      const status = vault.getStatus();
      sendJson(res, 200, {
        ok: true,
        ...status,
      });
      return true;
    }

    // POST / PUT /api/gemini/key — validate against Gemini API & save to OS vault
    if (method === 'POST' || method === 'PUT') {
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        sendJson(res, 400, {
          ok: false,
          code: 'INVALID_BODY',
          error: err instanceof Error ? err.message : 'Invalid JSON request body.',
        });
        return true;
      }

      const rawKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
      const explicitModel = typeof body.model === 'string' ? body.model.trim() : '';
      const shouldValidate = body.validate !== false;
      const setActive = typeof body.setActive === 'boolean' ? body.setActive : false;

      if (!rawKey) {
        sendJson(res, 400, {
          ok: false,
          code: 'MISSING_KEY',
          error: 'Please enter a Gemini API key.',
        });
        return true;
      }

      let latencyMs: number | undefined;
      let modelsCount: number | undefined;
      let discoveredModels: string[] | undefined;
      let discoveredModelInfos: ManagedModelInfo[] | undefined;
      let verified = false;

      if (shouldValidate) {
        const validation = await validateGeminiApiKey(rawKey, { fetchImpl });
        if (!validation.ok) {
          sendJson(res, validation.status, {
            ok: false,
            code: validation.code,
            error: validation.error,
            latencyMs: validation.latencyMs,
          });
          return true;
        }
        verified = true;
        latencyMs = validation.latencyMs;
        modelsCount = validation.modelsCount;
        discoveredModels = validation.discoveredModels;
        discoveredModelInfos = validation.discoveredModelInfos;
      }

      // Inspect any previously saved Gemini model before writing to the vault,
      // because writing to the shared secretStore causes getProviders() to
      // synthesize a default Gemini entry with preset.defaultModel when no
      // persisted provider row exists yet.
      let existingGeminiModel: string | undefined;
      try {
        const existingCfg = host.getProviders().config;
        const savedGemini = existingCfg.configuredProviders?.gemini;
        if (savedGemini?.model?.trim()) {
          existingGeminiModel = savedGemini.model.trim();
        } else if (existingCfg.activeProvider === 'gemini' && existingCfg.model?.trim()) {
          existingGeminiModel = existingCfg.model.trim();
        }
      } catch {
        // Ignore if host cannot inspect existing provider config
      }

      const verifiedAt = verified ? Date.now() : undefined;
      let status: GeminiKeyPublicStatus;
      try {
        status = vault.setKey(rawKey, { verifiedAt });
      } catch (err) {
        if (err instanceof GeminiVaultError) {
          sendJson(res, err.status, {
            ok: false,
            code: err.code,
            error: err.message,
          });
          return true;
        }
        const fallbackCode: GeminiVaultErrorCode = 'VAULT_WRITE_FAILED';
        sendJson(res, 500, {
          ok: false,
          code: fallbackCode,
          error:
            'Unable to save your Gemini API key to secure storage. Check disk space and permissions for the Hi0 data directory, then try again.',
        });
        return true;
      }

      // Synchronize managed agent provider metadata (GeminiKeyVault.setKey deduplicates
      // identical writes so passing apiKey here performs zero extra native helper calls
      // while keeping in-memory test/hook hosts configured).
      let resolvedModel: string;
      if (explicitModel) {
        resolvedModel = explicitModel;
      } else if (discoveredModels && discoveredModels.length > 0) {
        const existingCompatible =
          Boolean(existingGeminiModel) &&
          (hasModernGoogleStackModels(discoveredModels) ||
            discoveredModels.some(
              (id) => id.toLowerCase() === existingGeminiModel!.toLowerCase(),
            ));
        resolvedModel = existingCompatible
          ? existingGeminiModel!
          : resolveBestGeminiModelFromDiscovered(discoveredModels);
      } else {
        resolvedModel = existingGeminiModel || GEMINI_PUBLIC_FALLBACK_MODEL;
      }

      try {
        await host.updateProviderConfig({
          provider: 'gemini',
          apiKey: rawKey,
          model: resolvedModel,
          setActive,
          ...(discoveredModels && discoveredModels.length > 0
            ? {
                discoveredModels,
                ...(discoveredModelInfos && discoveredModelInfos.length > 0
                  ? { discoveredModelInfos }
                  : {}),
                ...(latencyMs !== undefined ? { latencyMs } : {}),
              }
            : {}),
        });
      } catch {
        // Vault write already succeeded; managed host will resolve from vault directly.
      }

      sendJson(res, 200, {
        ok: true,
        verified,
        ...(latencyMs !== undefined ? { latencyMs } : {}),
        ...(modelsCount !== undefined ? { modelsCount } : {}),
        ...(discoveredModels !== undefined ? { discoveredModels } : {}),
        ...status,
      });
      return true;
    }

    // DELETE /api/gemini/key — clear stored Gemini key from OS vault and managed agent
    if (method === 'DELETE') {
      const status = vault.clearKey();
      try {
        await host.updateProviderConfig({
          provider: 'gemini',
          clearApiKey: true,
          setActive: false,
        });
      } catch {
        // Ignore if managed agent has no provider row yet
      }

      sendJson(res, 200, {
        ok: true,
        ...status,
      });
      return true;
    }

    sendJson(res, 405, {
      ok: false,
      code: 'METHOD_NOT_ALLOWED',
      error: `Method ${method} not allowed on /api/gemini/key.`,
    });
    return true;
  }

  return { handleRequest };
}
