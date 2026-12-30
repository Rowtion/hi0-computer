import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  buildSlackManifestUrl,
  handlePhase2ConnectorRoutes,
  normalizeAllowlistChannels,
  normalizeAllowlistRepos,
  type ConnectorSubsystem,
} from '../connectors/index.js';
import { redactSecretText } from '../redaction.js';
import { WindowsVaultProtectionError } from '../windows-vault-protection.js';

export interface ConnectorRouteDeps {
  connectors: ConnectorSubsystem;
  getHubHttpOrigin: () => string;
  isTrustedHubSession: (req: IncomingMessage, url: URL) => boolean;
  readJsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  sendJson: (res: ServerResponse, status: number, payload: unknown) => void;
}

export interface ConnectorRouteController {
  /**
   * Handles browser top-level GET flows where cross-site `SameSite=Strict` cookies are not sent
   * (`GET /api/connectors/github/manifest-callback?code=...&state=...` enforcing single-use CSRF `state`,
   * and `GET /api/connectors/github/manifest-launch?ticket=...` enforcing single-use launch `ticket` or Hub session).
   */
  handleBrowserRedirectFlow: (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ) => Promise<boolean>;
  /**
   * Handles all session-authenticated `/api/connectors/*` REST routes.
   */
  handleRequest: (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<boolean>;
}

function sendConnectorError(
  sendJson: ConnectorRouteDeps['sendJson'],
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

function sendHtml(res: ServerResponse, status: number, html: string): void {
  const buf = Buffer.from(html, 'utf8');
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': buf.byteLength,
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(buf);
}

function parseStringArrayInput(raw: unknown): string[] | undefined {
  if (Array.isArray(raw)) {
    return raw.filter((item): item is string => typeof item === 'string');
  }
  if (typeof raw === 'string') {
    return raw
      .split(/[\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return undefined;
}

export function createConnectorRouteController(
  deps: ConnectorRouteDeps,
): ConnectorRouteController {
  const { connectors, getHubHttpOrigin, isTrustedHubSession, readJsonBody, sendJson } = deps;

  function buildCallbackUrl(): string {
    return `${getHubHttpOrigin().replace(/\/+$/g, '')}/api/connectors/github/manifest-callback`;
  }

  async function handleBrowserRedirectFlow(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<boolean> {
    const method = (req.method ?? 'GET').toUpperCase();
    const pathname = url.pathname;

    // 1. GET /api/connectors/github/manifest-callback?code=...&state=...
    // Validates single-use cryptographic `state` parameter BEFORE exchanging `code`!
    if (method === 'GET' && pathname === '/api/connectors/github/manifest-callback') {
      const code = url.searchParams.get('code')?.trim() ?? '';
      const state = url.searchParams.get('state')?.trim() ?? '';
      try {
        const status = await connectors.github.completeManifestCallback({ code, state });
        const wantsJson =
          url.searchParams.get('format') === 'json' ||
          (typeof req.headers.accept === 'string' &&
            req.headers.accept.includes('application/json') &&
            !req.headers.accept.includes('text/html'));
        if (wantsJson) {
          sendJson(res, 200, { ok: true, github: status });
          return true;
        }
        const redirectTarget = `/?connector=github&connected=1&identity=${encodeURIComponent(status.identityLabel ?? '')}`;
        res.writeHead(302, {
          Location: redirectTarget,
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
        });
        res.end();
      } catch (err) {
        sendConnectorError(sendJson, res, err);
      }
      return true;
    }

    // 2. GET /api/connectors/github/manifest-launch
    // Requires EITHER valid Hub session auth OR a single-use cryptographic `?ticket=...`
    if (method === 'GET' && pathname === '/api/connectors/github/manifest-launch') {
      const secFetchSite =
        typeof req.headers['sec-fetch-site'] === 'string'
          ? req.headers['sec-fetch-site'].trim().toLowerCase()
          : '';
      if (secFetchSite === 'cross-site') {
        sendJson(res, 403, {
          ok: false,
          code: 'CROSS_SITE_FORBIDDEN',
          error: 'Cross-site manifest launch forbidden',
        });
        return true;
      }
      const rawTicket = url.searchParams.get('ticket')?.trim() ?? '';
      let appName = url.searchParams.get('appName')?.trim() || undefined;
      let allowedRepos = parseStringArrayInput(url.searchParams.get('repos') ?? undefined);

      if (rawTicket) {
        const consumed = connectors.github.consumeManifestLaunchTicket(rawTicket);
        if (!consumed) {
          sendJson(res, 403, {
            ok: false,
            code: 'INVALID_LAUNCH_TICKET',
            error: 'Invalid, expired, or already-used GitHub manifest launch ticket.',
          });
          return true;
        }
        appName = consumed.appName ?? appName;
        allowedRepos = consumed.allowedRepos ?? allowedRepos;
      } else if (!isTrustedHubSession(req, url)) {
        sendJson(res, 401, {
          ok: false,
          code: 'AUTH_REQUIRED',
          error: 'Hub session authentication required',
        });
        return true;
      }

      const launched = connectors.github.beginManifestLaunch({
        appName,
        callbackUrl: buildCallbackUrl(),
        allowedRepos,
      });
      sendHtml(res, 200, launched.html);
      return true;
    }

    return false;
  }

  async function handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<boolean> {
    const pathname = url.pathname;
    if (!pathname.startsWith('/api/connectors/') && pathname !== '/api/connectors') {
      return false;
    }

    // Extra defense-in-depth session verification even after server.ts blanket gate
    if (!isTrustedHubSession(req, url)) {
      sendJson(res, 401, {
        ok: false,
        code: 'AUTH_REQUIRED',
        error: 'Hub session authentication required',
      });
      return true;
    }

    const method = (req.method ?? 'GET').toUpperCase();

    // GET /api/connectors/status
    if (method === 'GET' && (pathname === '/api/connectors/status' || pathname === '/api/connectors')) {
      const snap = connectors.vault.getPublicSnapshot();
      const approvals = connectors.broker.approvals.list();
      const vaultError = connectors.getVaultError();
      sendJson(res, 200, {
        ok: true,
        github: snap.github,
        slack: snap.slack,
        telegram: snap.telegram,
        policy: snap.policy,
        pendingApprovalsCount: connectors.broker.approvals.getPendingCount(),
        approvals,
        ...(vaultError ? { degraded: true, vaultError } : {}),
      });
      return true;
    }

    // Phase 2 Zero-Public-IP routes (`/api/connectors/telegram/*` & `/api/connectors/github/autonomy`)
    if (
      await handlePhase2ConnectorRoutes(req, res, url, {
        connectors,
        readJsonBody,
        sendJson,
      })
    ) {
      return true;
    }

    // POST /api/connectors/github/manifest-session (Mints single-use launch URL for external browser)
    if (method === 'POST' && pathname === '/api/connectors/github/manifest-session') {
      try {
        const body = await readJsonBody(req);
        const appName = typeof body.appName === 'string' ? body.appName.trim() : undefined;
        const allowedRepos = parseStringArrayInput(body.allowedRepos);
        if (allowedRepos !== undefined) {
          connectors.vault.updateGitHubMetadata({
            allowedRepos: normalizeAllowlistRepos(allowedRepos),
          });
        }
        const { ticket, expiresAt } = connectors.github.createManifestLaunchTicket({
          appName,
          allowedRepos,
        });
        const origin = getHubHttpOrigin().replace(/\/+$/g, '');
        const launchUrl = `${origin}/api/connectors/github/manifest-launch?ticket=${encodeURIComponent(ticket)}`;
        sendJson(res, 200, {
          ok: true,
          ticket,
          expiresAt,
          launchUrl,
          callbackUrl: buildCallbackUrl(),
        });
      } catch (err) {
        sendConnectorError(sendJson, res, err);
      }
      return true;
    }

    // PUT / POST /api/connectors/github/config
    if ((method === 'PUT' || method === 'POST') && pathname === '/api/connectors/github/config') {
      try {
        const body = await readJsonBody(req);
        const allowedRepos = parseStringArrayInput(body.allowedRepos);
        const hasFullAppCreds =
          body.appId !== undefined &&
          typeof body.appSlug === 'string' &&
          typeof body.pem === 'string' &&
          body.pem.trim().length > 0;

        let githubStatus;
        if (hasFullAppCreds) {
          githubStatus = connectors.vault.setGitHubConnection({
            appId: Number(body.appId),
            appSlug: body.appSlug as string,
            ...(typeof body.htmlUrl === 'string' ? { htmlUrl: body.htmlUrl } : {}),
            ...(typeof body.installationId === 'number'
              ? { installationId: body.installationId }
              : {}),
            ...(allowedRepos !== undefined ? { allowedRepos } : {}),
            ...(typeof body.etagPollerEnabled === 'boolean'
              ? { etagPollerEnabled: body.etagPollerEnabled }
              : {}),
            ...(typeof body.autoTriageMentions === 'boolean'
              ? { autoTriageMentions: body.autoTriageMentions }
              : {}),
            secrets: {
              pem: body.pem as string,
              ...(typeof body.webhookSecret === 'string'
                ? { webhookSecret: body.webhookSecret }
                : {}),
              ...(typeof body.clientId === 'string' ? { clientId: body.clientId } : {}),
              ...(typeof body.clientSecret === 'string'
                ? { clientSecret: body.clientSecret }
                : {}),
            },
          });
        } else {
          githubStatus = connectors.vault.updateGitHubMetadata({
            ...(allowedRepos !== undefined
              ? { allowedRepos: normalizeAllowlistRepos(allowedRepos) }
              : {}),
            ...(body.installationId === null || typeof body.installationId === 'number'
              ? { installationId: body.installationId as number | null }
              : {}),
            ...(typeof body.etagPollerEnabled === 'boolean'
              ? { etagPollerEnabled: body.etagPollerEnabled }
              : {}),
            ...(typeof body.autoTriageMentions === 'boolean'
              ? { autoTriageMentions: body.autoTriageMentions }
              : {}),
          });
        }

        if (
          githubStatus.connected &&
          (githubStatus.etagPollerEnabled || githubStatus.autoTriageMentions)
        ) {
          connectors.github.startPoller();
        } else {
          connectors.github.stopPoller();
        }

        sendJson(res, 200, { ok: true, github: githubStatus });
      } catch (err) {
        sendConnectorError(sendJson, res, err);
      }
      return true;
    }

    // POST /api/connectors/github/test
    if (method === 'POST' && pathname === '/api/connectors/github/test') {
      const probe = await connectors.github.testConnection();
      sendJson(res, 200, {
        ...probe,
        github: connectors.vault.getPublicSnapshot().github,
      });
      return true;
    }

    // POST /api/connectors/github/poll
    if (method === 'POST' && pathname === '/api/connectors/github/poll') {
      try {
        const body = await readJsonBody(req).catch((): Record<string, unknown> => ({}));
        const repo = typeof body.repo === 'string' && body.repo.trim() ? body.repo.trim() : undefined;
        const polled = await connectors.github.pollNotificationsOnce({ repo });
        await connectors.githubAutonomy.flushPendingBatches();
        sendJson(res, 200, polled);
      } catch (err) {
        sendConnectorError(sendJson, res, err);
      }
      return true;
    }

    // DELETE /api/connectors/github (or POST /api/connectors/github/disconnect)
    if (
      (method === 'DELETE' && pathname === '/api/connectors/github') ||
      (method === 'POST' && pathname === '/api/connectors/github/disconnect')
    ) {
      const githubStatus = connectors.github.disconnect();
      sendJson(res, 200, { ok: true, github: githubStatus });
      return true;
    }

    // GET /api/connectors/slack/manifest-url
    if (method === 'GET' && pathname === '/api/connectors/slack/manifest-url') {
      const botDisplayName = url.searchParams.get('botName')?.trim() || 'Hi0';
      const appName = url.searchParams.get('appName')?.trim() || 'Hi0';
      const built = buildSlackManifestUrl({ appName, botDisplayName });
      sendJson(res, 200, {
        ok: true,
        manifestUrl: built.manifestUrl,
        manifestYaml: built.manifestYaml,
      });
      return true;
    }

    // PUT / POST /api/connectors/slack/config
    if ((method === 'PUT' || method === 'POST') && pathname === '/api/connectors/slack/config') {
      try {
        const body = await readJsonBody(req);
        const allowedChannels = parseStringArrayInput(body.allowedChannels);
        const xappToken = typeof body.xappToken === 'string' ? body.xappToken.trim() : '';
        const xoxbToken = typeof body.xoxbToken === 'string' ? body.xoxbToken.trim() : '';
        const identityLabel =
          typeof body.identityLabel === 'string' && body.identityLabel.trim()
            ? body.identityLabel.trim()
            : undefined;

        let slackStatus;
        if (xappToken || xoxbToken) {
          const existing = connectors.vault.getSlackSecrets();
          const finalXapp = xappToken || existing?.xappToken || '';
          const finalXoxb = xoxbToken || existing?.xoxbToken || '';
          slackStatus = connectors.vault.setSlackConnection({
            ...(identityLabel ? { identityLabel } : {}),
            ...(allowedChannels !== undefined ? { allowedChannels } : {}),
            secrets: {
              xappToken: finalXapp,
              xoxbToken: finalXoxb,
            },
          });
          if (body.connectSocket !== false) {
            await connectors.slack.connectSocketMode();
            slackStatus = connectors.vault.getPublicSnapshot().slack;
          }
        } else {
          slackStatus = connectors.vault.updateSlackMetadata({
            ...(identityLabel ? { identityLabel } : {}),
            ...(allowedChannels !== undefined
              ? { allowedChannels: normalizeAllowlistChannels(allowedChannels) }
              : {}),
          });
        }

        sendJson(res, 200, { ok: true, slack: slackStatus });
      } catch (err) {
        sendConnectorError(sendJson, res, err);
      }
      return true;
    }

    // POST /api/connectors/slack/test
    if (method === 'POST' && pathname === '/api/connectors/slack/test') {
      const probe = await connectors.slack.testConnection();
      sendJson(res, 200, {
        ...probe,
        slack: connectors.vault.getPublicSnapshot().slack,
      });
      return true;
    }

    // DELETE /api/connectors/slack (or POST /api/connectors/slack/disconnect)
    if (
      (method === 'DELETE' && pathname === '/api/connectors/slack') ||
      (method === 'POST' && pathname === '/api/connectors/slack/disconnect')
    ) {
      const slackStatus = await connectors.slack.disconnect();
      sendJson(res, 200, { ok: true, slack: slackStatus });
      return true;
    }

    // PUT / POST /api/connectors/policy
    if ((method === 'PUT' || method === 'POST') && pathname === '/api/connectors/policy') {
      try {
        const body = await readJsonBody(req);
        const policy = connectors.vault.updateApprovalPolicy({
          ...(typeof body.requireApprovalForMergePr === 'boolean'
            ? { requireApprovalForMergePr: body.requireApprovalForMergePr }
            : {}),
          ...(typeof body.requireApprovalForPushBranch === 'boolean'
            ? { requireApprovalForPushBranch: body.requireApprovalForPushBranch }
            : {}),
          ...(typeof body.requireApprovalForUninvitedChannel === 'boolean'
            ? { requireApprovalForUninvitedChannel: body.requireApprovalForUninvitedChannel }
            : {}),
          ...(typeof body.requireApprovalForAllWrites === 'boolean'
            ? { requireApprovalForAllWrites: body.requireApprovalForAllWrites }
            : {}),
        });
        sendJson(res, 200, { ok: true, policy });
      } catch (err) {
        sendConnectorError(sendJson, res, err);
      }
      return true;
    }

    // POST /api/connectors/tools/search
    if (method === 'POST' && pathname === '/api/connectors/tools/search') {
      try {
        const body = await readJsonBody(req);
        const query = typeof body.query === 'string' ? body.query : '*';
        const limit = typeof body.limit === 'number' ? body.limit : 8;
        const tools = connectors.broker.searchConnectorTools(query, limit);
        sendJson(res, 200, {
          ok: true,
          summary: connectors.broker.getCompactConnectorSummary(),
          tools,
        });
      } catch (err) {
        sendConnectorError(sendJson, res, err);
      }
      return true;
    }

    // POST /api/connectors/tools/call
    if (method === 'POST' && pathname === '/api/connectors/tools/call') {
      try {
        const body = await readJsonBody(req);
        const tool = typeof body.tool === 'string' ? body.tool.trim() : '';
        if (!tool) {
          sendJson(res, 400, {
            ok: false,
            code: 'MISSING_TOOL_NAME',
            error: 'tool name is required.',
          });
          return true;
        }
        const args =
          body.args && typeof body.args === 'object' && !Array.isArray(body.args)
            ? (body.args as Record<string, unknown>)
            : {};
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId : null;
        const waitForDecision = body.waitForApproval === true;
        const outcome = await connectors.broker.callTool({
          tool,
          args,
          sessionId,
          waitForDecision,
        });
        const statusCode = outcome.ok
          ? 200
          : outcome.status === 'approval_required'
            ? 202
            : outcome.status === 'denied'
              ? 403
              : outcome.statusCode ?? 400;
        sendJson(res, statusCode, outcome);
      } catch (err) {
        sendConnectorError(sendJson, res, err);
      }
      return true;
    }

    // GET /api/connectors/approvals
    if (method === 'GET' && pathname === '/api/connectors/approvals') {
      const rawStatus = url.searchParams.get('status')?.trim();
      const filterStatus =
        rawStatus === 'pending' ||
        rawStatus === 'approved' ||
        rawStatus === 'consumed' ||
        rawStatus === 'denied' ||
        rawStatus === 'invalidated'
          ? rawStatus
          : 'all';
      sendJson(res, 200, {
        ok: true,
        approvals: connectors.broker.approvals.list({ status: filterStatus }),
        pendingCount: connectors.broker.approvals.getPendingCount(),
      });
      return true;
    }

    // POST /api/connectors/approvals/:id/decide
    const decideMatch = pathname.match(/^\/api\/connectors\/approvals\/([^/]+)\/decide$/);
    if (decideMatch && method === 'POST') {
      let approvalId: string;
      try {
        approvalId = decodeURIComponent(decideMatch[1]!).trim();
      } catch {
        sendJson(res, 400, { ok: false, error: 'Malformed approval ID.' });
        return true;
      }
      try {
        const body = await readJsonBody(req);
        const decision = body.decision;
        if (decision !== 'approve' && decision !== 'deny') {
          sendJson(res, 400, {
            ok: false,
            code: 'INVALID_DECISION',
            error: 'decision must be "approve" or "deny".',
          });
          return true;
        }
        const reason = typeof body.reason === 'string' ? body.reason : undefined;
        const approval = connectors.broker.approvals.decide(approvalId, decision, reason);
        sendJson(res, 200, {
          ok: true,
          approval,
          pendingCount: connectors.broker.approvals.getPendingCount(),
        });
      } catch (err) {
        sendConnectorError(sendJson, res, err);
      }
      return true;
    }

    sendJson(res, 404, {
      ok: false,
      code: 'NOT_FOUND',
      error: `Unknown connector endpoint: ${method} ${pathname}`,
    });
    return true;
  }

  return {
    handleBrowserRedirectFlow,
    handleRequest,
  };
}
