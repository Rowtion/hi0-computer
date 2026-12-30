import type { IncomingMessage, ServerResponse } from 'node:http';
import { redactSecretText } from '../redaction.js';
import { WindowsVaultProtectionError } from '../windows-vault-protection.js';
import { normalizeAllowlistChatIds } from './connector-vault.js';
import type { ConnectorSubsystem } from './index.js';

export interface Phase2ConnectorHttpRouteDeps {
  connectors: ConnectorSubsystem;
  readJsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  sendJson: (res: ServerResponse, status: number, payload: unknown) => void;
}

function sendPhase2ConnectorError(
  sendJson: Phase2ConnectorHttpRouteDeps['sendJson'],
  res: ServerResponse,
  err: unknown,
): void {
  if (err instanceof WindowsVaultProtectionError) {
    sendJson(res, 503, {
      ok: false,
      code: 'CONNECTOR_VAULT_UNAVAILABLE',
      error: redactSecretText(err.message),
    });
    return;
  }
  const typed = err as { statusCode?: number; code?: string; message?: string };
  const status =
    typeof typed?.statusCode === 'number' && typed.statusCode >= 400 && typed.statusCode < 600
      ? typed.statusCode
      : 400;
  const code = typeof typed?.code === 'string' ? typed.code : 'CONNECTOR_ERROR';
  const rawMsg = err instanceof Error ? err.message : String(err);
  sendJson(res, status, {
    ok: false,
    code,
    error: redactSecretText(rawMsg),
  });
}

function parseChatIdListInput(raw: unknown): Array<string | number> | undefined {
  if (Array.isArray(raw)) {
    return raw.filter(
      (item): item is string | number => typeof item === 'string' || typeof item === 'number',
    );
  }
  if (typeof raw === 'string') {
    return raw
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return undefined;
}

/**
 * Handles session-authenticated Phase 2 Zero-Public-IP connector HTTP routes:
 * - `POST | PUT /api/connectors/telegram/connect`
 * - `POST /api/connectors/telegram/disconnect` & `DELETE /api/connectors/telegram`
 * - `POST /api/connectors/telegram/pair`
 * - `PUT | POST /api/connectors/telegram/allowlist`
 * - `POST /api/connectors/telegram/test`
 * - `POST /api/connectors/telegram/poll`
 * - `PUT | POST /api/connectors/github/autonomy`
 */
export async function handlePhase2ConnectorRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: Phase2ConnectorHttpRouteDeps,
): Promise<boolean> {
  const method = (req.method ?? 'GET').toUpperCase();
  const pathname = url.pathname;
  const { connectors, readJsonBody, sendJson } = deps;

  // POST | PUT /api/connectors/telegram/connect
  if ((method === 'POST' || method === 'PUT') && pathname === '/api/connectors/telegram/connect') {
    try {
      const body = await readJsonBody(req);
      const botToken = typeof body.botToken === 'string' ? body.botToken.trim() : '';
      const allowedChatIds = parseChatIdListInput(body.allowedChatIds);
      const startPolling = body.startPolling !== false;

      if (!botToken) {
        const existing = connectors.vault.getTelegramSecrets();
        if (!existing?.botToken) {
          sendJson(res, 400, {
            ok: false,
            code: 'MISSING_TELEGRAM_TOKEN',
            error: 'Telegram BotFather token is required.',
          });
          return true;
        }
        const updated = connectors.vault.updateTelegramMetadata({
          ...(allowedChatIds !== undefined
            ? { allowedChatIds: normalizeAllowlistChatIds(allowedChatIds) }
            : {}),
        });
        if (startPolling) {
          connectors.telegram.startPolling();
        }
        sendJson(res, 200, {
          ok: true,
          telegram: connectors.vault.getPublicSnapshot().telegram ?? updated,
        });
        return true;
      }

      const telegram = await connectors.telegram.connect({
        botToken,
        ...(allowedChatIds !== undefined ? { allowedChatIds } : {}),
        startPolling,
      });
      sendJson(res, 200, { ok: true, telegram });
    } catch (err) {
      sendPhase2ConnectorError(sendJson, res, err);
    }
    return true;
  }

  // POST /api/connectors/telegram/disconnect | DELETE /api/connectors/telegram
  if (
    (method === 'POST' && pathname === '/api/connectors/telegram/disconnect') ||
    (method === 'DELETE' && pathname === '/api/connectors/telegram')
  ) {
    try {
      const telegram = await connectors.telegram.disconnect();
      sendJson(res, 200, { ok: true, telegram });
    } catch (err) {
      sendPhase2ConnectorError(sendJson, res, err);
    }
    return true;
  }

  // POST /api/connectors/telegram/pair
  if (method === 'POST' && pathname === '/api/connectors/telegram/pair') {
    try {
      const body = await readJsonBody(req).catch((): Record<string, unknown> => ({}));
      const ttlMs = typeof body.ttlMs === 'number' ? body.ttlMs : undefined;
      const pairing = connectors.telegram.startPairing(ttlMs);
      if (
        body.startPolling !== false &&
        connectors.vault.getPublicSnapshot().telegram.connected &&
        !connectors.telegram.isPollingActive()
      ) {
        connectors.telegram.startPolling();
      }
      sendJson(res, 200, {
        ok: true,
        code: pairing.code,
        expiresAt: pairing.expiresAt,
        botUsername: pairing.botUsername,
        command: `/pair ${pairing.code}`,
        telegram: connectors.vault.getPublicSnapshot().telegram,
      });
    } catch (err) {
      sendPhase2ConnectorError(sendJson, res, err);
    }
    return true;
  }

  // PUT | POST /api/connectors/telegram/allowlist
  if ((method === 'PUT' || method === 'POST') && pathname === '/api/connectors/telegram/allowlist') {
    try {
      const body = await readJsonBody(req);
      const parsed = parseChatIdListInput(body.allowedChatIds) ?? [];
      const telegram = connectors.vault.updateTelegramMetadata({
        allowedChatIds: normalizeAllowlistChatIds(parsed),
      });
      sendJson(res, 200, { ok: true, telegram });
    } catch (err) {
      sendPhase2ConnectorError(sendJson, res, err);
    }
    return true;
  }

  // POST /api/connectors/telegram/test
  if (method === 'POST' && pathname === '/api/connectors/telegram/test') {
    const probe = await connectors.telegram.testConnection();
    sendJson(res, 200, {
      ...probe,
      telegram: connectors.vault.getPublicSnapshot().telegram,
    });
    return true;
  }

  // POST /api/connectors/telegram/poll
  if (method === 'POST' && pathname === '/api/connectors/telegram/poll') {
    try {
      const body = await readJsonBody(req).catch((): Record<string, unknown> => ({}));
      const timeoutSec = typeof body.timeoutSec === 'number' ? body.timeoutSec : 0;
      const tick = await connectors.telegram.pollUpdatesOnce({ timeoutSec });
      sendJson(res, 200, {
        ...tick,
        telegram: connectors.vault.getPublicSnapshot().telegram,
      });
    } catch (err) {
      sendPhase2ConnectorError(sendJson, res, err);
    }
    return true;
  }

  // PUT | POST /api/connectors/github/autonomy
  if ((method === 'PUT' || method === 'POST') && pathname === '/api/connectors/github/autonomy') {
    try {
      const body = await readJsonBody(req);
      if (typeof body.autoTriageMentions !== 'boolean') {
        sendJson(res, 400, {
          ok: false,
          code: 'INVALID_AUTONOMY_CONFIG',
          error: 'autoTriageMentions boolean is required.',
        });
        return true;
      }
      const nextAutoTriage = body.autoTriageMentions;
      const nextEtagEnabled =
        typeof body.etagPollerEnabled === 'boolean'
          ? body.etagPollerEnabled
          : nextAutoTriage
            ? true
            : connectors.vault.getPublicSnapshot().github.etagPollerEnabled;

      const github = connectors.vault.updateGitHubMetadata({
        autoTriageMentions: nextAutoTriage,
        etagPollerEnabled: nextEtagEnabled,
      });

      if (github.connected && (github.etagPollerEnabled || github.autoTriageMentions)) {
        connectors.github.startPoller();
      } else {
        connectors.github.stopPoller();
      }

      sendJson(res, 200, { ok: true, github });
    } catch (err) {
      sendPhase2ConnectorError(sendJson, res, err);
    }
    return true;
  }

  return false;
}
