/**
 * Authenticated, CSRF-protected Hub HTTP routes for Hi0's Personal Agent subsystem:
 * - `/api/personal/overview`
 * - `/api/personal/memory/*` (pending approve/reject, settings, rollback)
 * - `/api/personal/vault/*` (redacted summaries, offline CSV import, takeover offers, delete)
 * - `/api/personal/budget` (status + owner/monotonic-agent limit updates)
 * - `/api/personal/decisions/:cardId/resolve` & `/api/personal/intents/:intentUuid/resolve`
 * - `/api/personal/watchers*` (list, register, DND quiet hours, morning briefing flush)
 * - `/api/fusion/chrome-clip` (loopback-authenticated tainted active-tab clip intake)
 */

import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { OwnerUnknownResolutionKind, SpendBudgetLimits } from '@hi0/managed-agent';
import {
  hasForbiddenVaultPlaintextKeys,
  isHi0MemoryArea,
  isWatcherKind,
  ProactiveDndConfigDtoSchema,
  WebVaultCsvImportRequestDtoSchema,
  WebVaultItemKindSchema,
  type Hi0MemoryArea,
  type WaitingOnYouActionKind,
} from '@hi0/protocol';
import { PersonalAgentServiceError, type PersonalAgentService } from '../personal-agent-service.js';
import { redactSecretText } from '../redaction.js';
import { WebVaultError } from '../web-vault/web-vault-store.js';
import { WatcherRunnerError } from '../watchers/zero-token-watcher-runner.js';

export interface PersonalAgentRouteDeps {
  service: PersonalAgentService;
  isTrustedHubSession: (req: IncomingMessage, url: URL) => boolean;
  readJsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  sendJson: (res: ServerResponse, status: number, payload: unknown) => void;
}

export interface PersonalAgentRouteController {
  handleRequest: (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<boolean>;
}

const VALID_DECISION_ACTIONS = new Set<string>(['approve', 'deny', 'continue', 'stop', 'open_viewport']);
const VALID_INTENT_RESOLUTIONS = new Set<OwnerUnknownResolutionKind>([
  'confirmed_applied',
  'confirmed_not_executed',
  'aborted',
]);

function decodePathParam(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw).trim();
    return decoded.length > 0 ? decoded : null;
  } catch {
    return null;
  }
}

function sendRouteError(
  sendJson: PersonalAgentRouteDeps['sendJson'],
  res: ServerResponse,
  err: unknown,
): void {
  if (err instanceof PersonalAgentServiceError) {
    sendJson(res, err.statusCode, { ok: false, code: err.code, error: redactSecretText(err.message) });
    return;
  }
  if (err instanceof WebVaultError) {
    const status =
      err.code === 'ITEM_NOT_FOUND' || err.code === 'OFFER_EXPIRED'
        ? 404
        : err.code === 'VAULT_CORRUPT' || err.code === 'VAULT_WRITE_FAILED'
          ? 500
          : 400;
    sendJson(res, status, { ok: false, code: err.code, error: redactSecretText(err.message) });
    return;
  }
  if (err instanceof WatcherRunnerError) {
    sendJson(res, err.code === 'WATCHER_NOT_FOUND' ? 404 : 400, {
      ok: false,
      code: err.code,
      error: redactSecretText(err.message),
      ...(err.details ? { details: err.details } : {}),
    });
    return;
  }
  const typed = err as { statusCode?: number; code?: string; message?: string };
  const rawMsg = err instanceof Error ? err.message : String(err);
  const notFound = /not found/i.test(rawMsg);
  const status =
    typeof typed?.statusCode === 'number' && typed.statusCode >= 400 && typed.statusCode < 600
      ? typed.statusCode
      : notFound
        ? 404
        : 400;
  sendJson(res, status, {
    ok: false,
    code: typeof typed?.code === 'string' ? typed.code : notFound ? 'NOT_FOUND' : 'PERSONAL_AGENT_ERROR',
    error: redactSecretText(rawMsg),
  });
}

function parseFiniteNonNegative(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : Number.NaN;
}

export function createPersonalAgentRouteController(
  deps: PersonalAgentRouteDeps,
): PersonalAgentRouteController {
  const { service, isTrustedHubSession, readJsonBody, sendJson } = deps;

  const rejectMethod = (res: ServerResponse, allowed: string): true => {
    sendJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: `Method not allowed; use ${allowed}.` });
    return true;
  };

  async function readBodyOrRespond(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<Record<string, unknown> | null> {
    try {
      return await readJsonBody(req);
    } catch (err) {
      sendRouteError(sendJson, res, err);
      return null;
    }
  }

  async function handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<boolean> {
    const pathname = url.pathname;
    const isPersonalPath = pathname.startsWith('/api/personal/');
    const isChromeClipPath = pathname === '/api/fusion/chrome-clip';
    if (!isPersonalPath && !isChromeClipPath) return false;

    if (!isTrustedHubSession(req, url)) {
      sendJson(res, 401, { ok: false, code: 'AUTH_REQUIRED', error: 'Hub session authentication required' });
      return true;
    }

    const method = (req.method ?? 'GET').toUpperCase();

    try {
      if (isChromeClipPath) {
        if (method !== 'POST') return rejectMethod(res, 'POST');
        const body = await readBodyOrRespond(req, res);
        if (!body) return true;
        sendJson(res, 200, { ok: true, clip: service.recordChromeClip(body) });
        return true;
      }

      if (pathname === '/api/personal/overview') {
        if (method !== 'GET') return rejectMethod(res, 'GET');
        const rawArea = url.searchParams.get('area');
        const area: Hi0MemoryArea | undefined = rawArea && isHi0MemoryArea(rawArea) ? rawArea : undefined;
        const sessionId = url.searchParams.get('sessionId')?.trim() || undefined;
        const overview = service.getOverview({ area, sessionId });
        if (hasForbiddenVaultPlaintextKeys(overview.vault)) {
          sendJson(res, 500, { ok: false, code: 'VAULT_REDACTION_VIOLATION', error: 'Refused to return unredacted vault payload.' });
          return true;
        }
        sendJson(res, 200, { ok: true, ...overview });
        return true;
      }

      const pendingMemMatch = /^\/api\/personal\/memory\/pending\/([^/]+)\/resolve$/.exec(pathname);
      if (pendingMemMatch) {
        if (method !== 'POST') return rejectMethod(res, 'POST');
        const approvalId = decodePathParam(pendingMemMatch[1]!);
        if (!approvalId) {
          sendJson(res, 400, { ok: false, code: 'INVALID_ID', error: 'Invalid pending memory approval ID.' });
          return true;
        }
        const body = await readBodyOrRespond(req, res);
        if (!body) return true;
        if (body.action !== 'approve' && body.action !== 'reject') {
          sendJson(res, 400, { ok: false, code: 'INVALID_ACTION', error: "action must be 'approve' or 'reject'." });
          return true;
        }
        const result = service.kernel.resolvePendingMemory(approvalId, body.action);
        if (!result.ok) {
          sendJson(res, 404, { ok: false, code: 'PENDING_MEMORY_NOT_FOUND', error: result.reason ?? 'Pending memory write not found.' });
          return true;
        }
        sendJson(res, 200, { ok: true, result, memory: service.kernel.getMemoryOverview() });
        return true;
      }

      if (pathname === '/api/personal/memory/settings') {
        if (method !== 'POST') return rejectMethod(res, 'POST');
        const body = await readBodyOrRespond(req, res);
        if (!body) return true;
        const patch: Partial<{ sensitiveMemoryEnabled: boolean; maxTotalBytes: number; frozenSnapshotEnabled: boolean }> = {};
        if (typeof body.sensitiveMemoryEnabled === 'boolean') patch.sensitiveMemoryEnabled = body.sensitiveMemoryEnabled;
        if (typeof body.maxTotalBytes === 'number' && Number.isFinite(body.maxTotalBytes)) patch.maxTotalBytes = body.maxTotalBytes;
        if (typeof body.frozenSnapshotEnabled === 'boolean') patch.frozenSnapshotEnabled = body.frozenSnapshotEnabled;
        const settings = service.kernel.updateMemorySettings(patch);
        sendJson(res, 200, { ok: true, settings, memory: service.kernel.getMemoryOverview() });
        return true;
      }

      if (pathname === '/api/personal/memory/rollback') {
        if (method !== 'POST') return rejectMethod(res, 'POST');
        const body = await readBodyOrRespond(req, res);
        if (!body) return true;
        const entryId = typeof body.entryId === 'string' ? body.entryId.trim() : '';
        if (!entryId) {
          sendJson(res, 400, { ok: false, code: 'INVALID_ENTRY_ID', error: 'entryId is required.' });
          return true;
        }
        const result = service.kernel.rollbackMemoryEntry(entryId);
        if (!result.ok) {
          sendJson(res, 404, { ok: false, code: 'MEMORY_ENTRY_NOT_FOUND', error: result.reason ?? 'Memory entry not found.' });
          return true;
        }
        sendJson(res, 200, { ok: true, result, memory: service.kernel.getMemoryOverview() });
        return true;
      }

      if (pathname === '/api/personal/vault') {
        if (method !== 'GET') return rejectMethod(res, 'GET');
        const origin = url.searchParams.get('origin')?.trim() || undefined;
        const rawKind = url.searchParams.get('kind')?.trim() || undefined;
        const parsedKind = rawKind ? WebVaultItemKindSchema.safeParse(rawKind) : null;
        if (rawKind && !parsedKind?.success) {
          sendJson(res, 400, { ok: false, code: 'INVALID_VAULT_KIND', error: "kind must be 'login' or 'card'." });
          return true;
        }
        const payload = {
          ok: true,
          items: service.webVault.listSummaries({
            ...(origin ? { origin } : {}),
            ...(parsedKind?.success ? { kind: parsedKind.data } : {}),
          }),
          pendingOffers: service.takeoverCapture.listPendingOffers(),
        };
        if (hasForbiddenVaultPlaintextKeys(payload)) {
          sendJson(res, 500, { ok: false, code: 'VAULT_REDACTION_VIOLATION', error: 'Refused to return unredacted vault payload.' });
          return true;
        }
        sendJson(res, 200, payload);
        return true;
      }

      if (pathname === '/api/personal/vault/import-csv') {
        if (method !== 'POST') return rejectMethod(res, 'POST');
        const body = await readBodyOrRespond(req, res);
        if (!body) return true;
        const parsed = WebVaultCsvImportRequestDtoSchema.safeParse(body);
        if (!parsed.success) {
          sendJson(res, 400, { ok: false, code: 'INVALID_CSV_IMPORT', error: parsed.error.issues.map((i) => i.message).join('; ') });
          return true;
        }
        const receipt = service.webVault.importCsv(parsed.data);
        sendJson(res, 200, { ok: true, receipt, items: service.webVault.listSummaries() });
        return true;
      }

      const offerMatch = /^\/api\/personal\/vault\/offers\/([^/]+)\/resolve$/.exec(pathname);
      if (offerMatch) {
        if (method !== 'POST') return rejectMethod(res, 'POST');
        const offerId = decodePathParam(offerMatch[1]!);
        if (!offerId) {
          sendJson(res, 400, { ok: false, code: 'INVALID_OFFER_ID', error: 'Invalid vault offer ID.' });
          return true;
        }
        const body = await readBodyOrRespond(req, res);
        if (!body) return true;
        if (body.action !== 'save' && body.action !== 'dismiss') {
          sendJson(res, 400, { ok: false, code: 'INVALID_ACTION', error: "action must be 'save' or 'dismiss'." });
          return true;
        }
        const label = typeof body.label === 'string' ? body.label.trim() : undefined;
        const outcome = service.resolveTakeoverOffer(offerId, body.action, label);
        const payload = { ...outcome, pendingOffers: service.takeoverCapture.listPendingOffers(), items: service.webVault.listSummaries() };
        if (hasForbiddenVaultPlaintextKeys(payload)) {
          sendJson(res, 500, { ok: false, code: 'VAULT_REDACTION_VIOLATION', error: 'Refused to return unredacted vault payload.' });
          return true;
        }
        sendJson(res, 200, payload);
        return true;
      }

      const deleteVaultMatch = /^\/api\/personal\/vault\/([^/]+)$/.exec(pathname);
      if (deleteVaultMatch) {
        if (method !== 'DELETE') return rejectMethod(res, 'DELETE');
        const itemId = decodePathParam(deleteVaultMatch[1]!);
        if (!itemId) {
          sendJson(res, 400, { ok: false, code: 'INVALID_ITEM_ID', error: 'Invalid vault item ID.' });
          return true;
        }
        if (!service.webVault.deleteItem(itemId)) {
          sendJson(res, 404, { ok: false, code: 'ITEM_NOT_FOUND', error: `Web Vault item '${itemId}' not found.` });
          return true;
        }
        sendJson(res, 200, { ok: true, deleted: true, itemId, items: service.webVault.listSummaries() });
        return true;
      }

      if (pathname === '/api/personal/budget') {
        if (method === 'GET') {
          sendJson(res, 200, { ok: true, budget: service.kernel.getBudgetStatus(), detailed: service.kernel.getDetailedBudgetStatus() });
          return true;
        }
        if (method !== 'POST') return rejectMethod(res, 'GET or POST');
        const body = await readBodyOrRespond(req, res);
        if (!body) return true;
        const proposed: Partial<SpendBudgetLimits> = {};
        const monthly = parseFiniteNonNegative(body.monthlyLimitUsd);
        const task = parseFiniteNonNegative(body.taskCheckpointUsd);
        const proactive = parseFiniteNonNegative(body.proactiveMonthlyLimitUsd);
        if (Number.isNaN(monthly) || Number.isNaN(task) || Number.isNaN(proactive)) {
          sendJson(res, 400, { ok: false, code: 'INVALID_BUDGET_LIMIT', error: 'Budget limits must be finite non-negative numbers.' });
          return true;
        }
        if (monthly !== undefined) proposed.monthlyLimitUsd = monthly;
        if (task !== undefined) proposed.taskCheckpointUsd = task;
        if (proactive !== undefined) proposed.proactiveMonthlyLimitUsd = proactive;

        const result =
          body.actor === 'agent'
            ? service.kernel.tightenBudgetByAgent(proposed)
            : service.kernel.updateBudgetByOwner(proposed, { ownerVerified: body.ownerVerified !== false });
        if (!result.ok) {
          sendJson(res, result.errorCode === 'INVALID_BUDGET_VALUE' ? 400 : 403, {
            ok: false,
            code: result.errorCode,
            rejectedFields: result.rejectedFields,
            error: `Budget limit update rejected (${result.errorCode}): ${result.rejectedFields.join(', ') || 'invalid values'}.`,
            budget: service.kernel.getBudgetStatus(),
          });
          return true;
        }
        sendJson(res, 200, { ok: true, budget: service.notifyBudgetUpdated(), result });
        return true;
      }

      const decisionMatch = /^\/api\/personal\/decisions\/([^/]+)\/resolve$/.exec(pathname);
      if (decisionMatch) {
        if (method !== 'POST') return rejectMethod(res, 'POST');
        const cardId = decodePathParam(decisionMatch[1]!);
        if (!cardId) {
          sendJson(res, 400, { ok: false, code: 'INVALID_CARD_ID', error: 'Invalid decision card ID.' });
          return true;
        }
        const body = await readBodyOrRespond(req, res);
        if (!body) return true;
        const rawAction = typeof body.action === 'string' ? body.action.trim() : '';
        if (!VALID_DECISION_ACTIONS.has(rawAction)) {
          sendJson(res, 400, {
            ok: false,
            code: 'INVALID_DECISION_ACTION',
            error: "action must be one of 'approve', 'deny', 'continue', 'stop', or 'open_viewport'.",
          });
          return true;
        }
        const result = service.resolveDecisionCard({
          cardId,
          action: rawAction as WaitingOnYouActionKind | 'stop',
          sessionId: typeof body.sessionId === 'string' ? body.sessionId.trim() : undefined,
          note: typeof body.note === 'string' ? body.note.trim() : undefined,
        });
        if (!result.ok) {
          sendJson(res, result.status === 'not_found' ? 404 : 400, {
            ok: false,
            code: result.status === 'not_found' ? 'DECISION_NOT_FOUND' : 'INVALID_DECISION',
            error: result.reason ?? 'Failed to resolve decision card.',
          });
          return true;
        }
        sendJson(res, 200, {
          ok: true,
          result,
          pendingDecisions: service.kernel.getPendingDecisionCards(),
          budget: service.kernel.getBudgetStatus(),
        });
        return true;
      }

      const intentMatch = /^\/api\/personal\/intents\/([^/]+)\/resolve$/.exec(pathname);
      if (intentMatch) {
        if (method !== 'POST') return rejectMethod(res, 'POST');
        const intentUuid = decodePathParam(intentMatch[1]!);
        if (!intentUuid) {
          sendJson(res, 400, { ok: false, code: 'INVALID_INTENT_UUID', error: 'Invalid intent UUID.' });
          return true;
        }
        const body = await readBodyOrRespond(req, res);
        if (!body) return true;
        const rawKind = typeof body.kind === 'string' ? body.kind.trim() : '';
        if (!VALID_INTENT_RESOLUTIONS.has(rawKind as OwnerUnknownResolutionKind)) {
          sendJson(res, 400, {
            ok: false,
            code: 'INVALID_INTENT_RESOLUTION',
            error: "kind must be 'confirmed_applied', 'confirmed_not_executed', or 'aborted'.",
          });
          return true;
        }
        const intent = service.kernel.resolveUnknownIntent(intentUuid, {
          kind: rawKind as OwnerUnknownResolutionKind,
          note: typeof body.note === 'string' ? body.note : undefined,
          receipt: body.receipt,
        });
        sendJson(res, 200, { ok: true, intent });
        return true;
      }

      if (pathname === '/api/personal/watchers') {
        if (method === 'GET') {
          sendJson(res, 200, {
            ok: true,
            watchers: service.watcherRunner.listWatchers(),
            dnd: service.proactiveDeliveryGate.getDndConfig(),
            dndActive: service.proactiveDeliveryGate.isDndActive(),
            morningBriefingQueue: service.proactiveDeliveryGate.getMorningBriefingQueue(),
          });
          return true;
        }
        if (method !== 'POST') return rejectMethod(res, 'GET or POST');
        const body = await readBodyOrRespond(req, res);
        if (!body) return true;
        const name = typeof body.name === 'string' ? body.name.trim() : '';
        const cron = typeof body.cron === 'string' ? body.cron.trim() : '';
        if (!name || !cron) {
          sendJson(res, 400, { ok: false, code: 'INVALID_WATCHER_SPEC', error: 'Watcher name and cron are required.' });
          return true;
        }
        const kind = body.kind === undefined ? 'script_watcher' : body.kind;
        if (!isWatcherKind(kind)) {
          sendJson(res, 400, { ok: false, code: 'INVALID_WATCHER_KIND', error: "kind must be 'script_watcher' or 'prompt_schedule'." });
          return true;
        }
        const id = typeof body.id === 'string' && body.id.trim() ? body.id.trim() : `watch_${randomBytes(6).toString('hex')}`;
        const watcher = service.watcherRunner.register({
          id,
          name,
          cron,
          kind,
          script: typeof body.script === 'string' ? body.script : undefined,
          prompt: typeof body.prompt === 'string' ? body.prompt : undefined,
          cursor: typeof body.cursor === 'string' ? body.cursor : '',
          enabled: typeof body.enabled === 'boolean' ? body.enabled : true,
          sleepAfterDays: typeof body.sleepAfterDays === 'number' ? body.sleepAfterDays : undefined,
          urgent: body.urgent === true,
          readOnlyProbe: body.readOnlyProbe !== false,
          estimatedWakeCostUsd: typeof body.estimatedWakeCostUsd === 'number' ? body.estimatedWakeCostUsd : undefined,
        });
        sendJson(res, 201, { ok: true, watcher, watchers: service.watcherRunner.listWatchers() });
        return true;
      }

      if (pathname === '/api/personal/watchers/dnd') {
        if (method !== 'POST') return rejectMethod(res, 'POST');
        const body = await readBodyOrRespond(req, res);
        if (!body) return true;
        const current = service.proactiveDeliveryGate.getDndConfig();
        const candidate = {
          enabled: typeof body.enabled === 'boolean' ? body.enabled : current.enabled,
          startHour: body.startHour !== undefined ? body.startHour : current.startHour,
          endHour: body.endHour !== undefined ? body.endHour : current.endHour,
          ...(typeof body.timezone === 'string' && body.timezone.trim()
            ? { timezone: body.timezone.trim() }
            : body.timezone === null || body.timezone === ''
              ? {}
              : current.timezone
                ? { timezone: current.timezone }
                : {}),
        };
        const parsed = ProactiveDndConfigDtoSchema.safeParse(candidate);
        if (!parsed.success) {
          sendJson(res, 400, { ok: false, code: 'INVALID_DND_CONFIG', error: parsed.error.issues.map((i) => i.message).join('; ') });
          return true;
        }
        const dnd = service.proactiveDeliveryGate.setDndConfig(parsed.data);
        sendJson(res, 200, { ok: true, dnd, dndActive: service.proactiveDeliveryGate.isDndActive() });
        return true;
      }

      if (pathname === '/api/personal/watchers/flush-morning') {
        if (method !== 'POST') return rejectMethod(res, 'POST');
        const body = await readBodyOrRespond(req, res);
        if (!body) return true;
        const nowMs = typeof body.nowMs === 'number' && Number.isFinite(body.nowMs) ? body.nowMs : undefined;
        const result = await service.proactiveDeliveryGate.flushMorningBriefing(nowMs, { onlyWhenAwake: body.force !== true });
        sendJson(res, 200, { ok: true, result, morningBriefingQueue: service.proactiveDeliveryGate.getMorningBriefingQueue() });
        return true;
      }

      return false;
    } catch (err) {
      sendRouteError(sendJson, res, err);
      return true;
    }
  }

  return { handleRequest };
}
