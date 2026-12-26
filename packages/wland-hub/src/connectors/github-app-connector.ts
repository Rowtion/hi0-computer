import { execFile } from 'node:child_process';
import { createSign, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { redactSecretText } from '../redaction.js';
import { resolveSafeSpacePath } from '../space-config.js';
import type { ConnectorToolDefinition } from './connector-broker.js';
import {
  ConnectorHttpError,
  DEFAULT_CONNECTOR_HTTP_TIMEOUT_MS,
  fetchWithConnectorTimeout,
} from './connector-http.js';
import { reportConnectorError, type ConnectorErrorReporter } from './connector-telemetry.js';
import {
  buildBotGitAuthor,
  normalizeAllowlistRepos,
  type BotGitAuthor,
  type GitHubConnectorPublicStatus,
  type HostConnectorVault,
} from './connector-vault.js';

export const DEFAULT_GITHUB_API_BASE = 'https://api.github.com';
export const DEFAULT_GITHUB_WEB_BASE = 'https://github.com';
const MANIFEST_FLOW_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_FLOWS = 64;
const TOKEN_EXPIRY_BUFFER_MS = 5 * 60 * 1000;
const DEFAULT_GITHUB_POLLER_BACKOFF_MAX_MS = 60_000;
const PERMANENT_GITHUB_AUTH_ERRORS = ['bad credentials', 'invalid_token', 'token_revoked'];

function isPermanentGitHubAuthError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const typed = err as { code?: unknown; statusCode?: unknown; message?: unknown };
  if (typed.code === 'GITHUB_NOT_CONNECTED') return true;
  if (typed.statusCode === 401) return true;
  if (typed.statusCode === 403 && typeof typed.message === 'string') {
    const msg = typed.message.toLowerCase();
    return PERMANENT_GITHUB_AUTH_ERRORS.some((token) => msg.includes(token));
  }
  return false;
}

export { ConnectorHttpError };

export interface GitHubAppManifest {
  name: string;
  url: string;
  hook_attributes: {
    url: string;
    active: boolean;
  };
  redirect_url: string;
  public: false;
  default_permissions: {
    contents: 'write';
    pull_requests: 'write';
    issues: 'write';
    metadata: 'read';
  };
  default_events: string[];
}

export interface BuildGitHubAppManifestInput {
  appName?: string;
  callbackUrl: string;
  homepageUrl?: string;
  webhookUrl?: string;
}

export function sanitizeGitHubAppName(raw?: string): string {
  const cleaned = (raw ?? 'hi0-agent')
    .trim()
    .replace(/\[bot\]$/i, '')
    .replace(/[^A-Za-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  const base = cleaned || 'hi0-agent';
  // GitHub App names have a 34-character maximum
  return base.slice(0, 34).replace(/-$/g, '') || 'hi0-agent';
}

/**
 * Builds a least-privilege GitHub App Manifest for `<user>-hi0[bot]`.
 * Strictly omits `workflows` permission to prevent CI/CD supply-chain privilege escalation,
 * and sets `public: false`.
 */
export function buildGitHubAppManifest(input: BuildGitHubAppManifestInput): GitHubAppManifest {
  const name = sanitizeGitHubAppName(input.appName);
  let derivedWebhookUrl = input.webhookUrl ?? '';
  if (!derivedWebhookUrl) {
    try {
      const cb = new URL(input.callbackUrl);
      derivedWebhookUrl = `${cb.origin}/api/connectors/github/webhook`;
    } catch {
      derivedWebhookUrl = 'http://127.0.0.1:17700/api/connectors/github/webhook';
    }
  }

  return {
    name,
    url: input.homepageUrl?.trim() || 'https://hi0.app',
    hook_attributes: {
      url: derivedWebhookUrl,
      active: false,
    },
    redirect_url: input.callbackUrl,
    public: false,
    default_permissions: {
      contents: 'write',
      pull_requests: 'write',
      issues: 'write',
      metadata: 'read',
    },
    default_events: ['issues', 'issue_comment', 'pull_request'],
  };
}

/**
 * Signs a short-lived RS256 GitHub App JWT using pure `node:crypto` (`createSign('RSA-SHA256')`).
 */
export function signGitHubAppJwt(input: {
  appId: number | string;
  pem: string;
  nowSec?: number;
}): string {
  const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
  const headerB64 = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' }), 'utf8').toString(
    'base64url',
  );
  const payloadB64 = Buffer.from(
    JSON.stringify({
      iat: nowSec - 60,
      exp: nowSec + 540,
      iss: String(input.appId),
    }),
    'utf8',
  ).toString('base64url');
  const signingInput = `${headerB64}.${payloadB64}`;
  const signer = createSign('RSA-SHA256');
  signer.update(signingInput, 'utf8');
  signer.end();
  const sigB64 = signer.sign(input.pem, 'base64url');
  return `${signingInput}.${sigB64}`;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function renderGitHubManifestLaunchHtml(input: {
  manifest: GitHubAppManifest;
  state: string;
  githubWebBase?: string;
}): string {
  const webBase = (input.githubWebBase ?? DEFAULT_GITHUB_WEB_BASE).replace(/\/+$/g, '');
  const actionUrl = `${webBase}/settings/apps/new?state=${encodeURIComponent(input.state)}`;
  const manifestJson = JSON.stringify(input.manifest);

  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '  <meta charset="utf-8" />',
    '  <meta name="referrer" content="no-referrer" />',
    '  <title>Redirecting to GitHub App Manifest Setup</title>',
    '  <style>',
    '    :root { color-scheme: light dark; }',
    '    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 0; min-height: 100vh; display: grid; place-items: center; background: Canvas; color: CanvasText; }',
    '    .card { padding: 24px 28px; border-radius: 12px; text-align: center; font-size: 14px; }',
    '    button { margin-top: 12px; height: 32px; padding: 0 14px; border-radius: 8px; border: 1px solid GrayText; background: ButtonFace; color: ButtonText; font-size: 13px; cursor: pointer; }',
    '  </style>',
    '</head>',
    '<body>',
    '  <div class="card">',
    `    <div>Continuing to GitHub to create <strong>${escapeHtml(input.manifest.name)}[bot]</strong>&hellip;</div>`,
    `    <form id="hi0-gh-manifest-form" method="post" action="${escapeHtml(actionUrl)}">`,
    `      <input type="hidden" name="manifest" value="${escapeHtml(manifestJson)}" />`,
    '      <noscript><button type="submit">Continue to GitHub</button></noscript>',
    '    </form>',
    '  </div>',
    '  <script>',
    '    document.getElementById("hi0-gh-manifest-form").submit();',
    '  </script>',
    '</body>',
    '</html>',
  ].join('\n');
}

function parseOwnerRepo(raw: string): { owner: string; repo: string; fullName: string } {
  const cleaned = raw
    .trim()
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+|\/+$/g, '');
  const parts = cleaned.split('/').filter(Boolean);
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new ConnectorHttpError(
      'INVALID_REPO_NAME',
      400,
      `Invalid repository identifier "${raw}". Expected "owner/repo".`,
    );
  }
  const owner = parts[0]!;
  const repo = parts[1]!;
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new ConnectorHttpError(
      'INVALID_REPO_NAME',
      400,
      `Invalid characters in repository identifier "${raw}".`,
    );
  }
  return { owner, repo, fullName: `${owner}/${repo}` };
}

export function isRepoInAllowlist(fullName: string, allowedRepos: readonly string[]): boolean {
  if (allowedRepos.length === 0) return false;
  const { owner, repo } = parseOwnerRepo(fullName);
  const lowOwner = owner.toLowerCase();
  const lowRepo = repo.toLowerCase();
  for (const entry of allowedRepos) {
    const parts = entry.trim().split('/');
    if (parts.length !== 2) continue;
    const allowOwner = parts[0]!.toLowerCase();
    const allowRepo = parts[1]!.toLowerCase();
    if (allowOwner === lowOwner && (allowRepo === lowRepo || allowRepo === '*')) {
      return true;
    }
  }
  return false;
}

export interface GitHubInstallationSummary {
  id: number;
  accountLogin: string | null;
  targetType: string | null;
  repositorySelection: string | null;
}

export interface GitHubNotificationPollResult {
  ok: true;
  status: 200 | 304;
  modified: boolean;
  rateLimitCost: 0 | 1;
  etag: string | null;
  items: Array<{
    id: string;
    reason: string;
    title: string;
    repository: string | null;
    updatedAt: string | null;
    url: string | null;
    subjectType?: string | null;
    latestCommentUrl?: string | null;
  }>;
}

export interface GitHubIssueCommentSnapshot {
  id: string;
  body: string;
  author: string | null;
  authorType: string | null;
  authorAssociation: string | null;
  htmlUrl: string | null;
  createdAt: string | null;
}

export interface GitHubIssueThreadContext {
  repo: string;
  owner: string;
  repoName: string;
  number: number;
  title: string;
  body: string;
  state: string;
  isPullRequest: boolean;
  htmlUrl: string | null;
  author: string | null;
  authorAssociation: string | null;
  latestComment: GitHubIssueCommentSnapshot | null;
}

export interface GitPushExecInput {
  cwd: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

export type GitPushExecFn = (
  input: GitPushExecInput,
) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

function defaultGitExec(
  input: GitPushExecInput,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      input.args,
      {
        cwd: input.cwd,
        env: input.env,
        timeout: 45_000,
        maxBuffer: 4 * 1024 * 1024,
        signal: input.signal,
      },
      (err, stdout, stderr) => {
        if (err && typeof (err as { code?: unknown }).code === 'string') {
          reject(err);
          return;
        }
        const exitCode =
          err && typeof (err as { code?: unknown }).code === 'number'
            ? ((err as { code: number }).code ?? 1)
            : err
              ? 1
              : 0;
        resolve({
          exitCode,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
        });
      },
    );
  });
}

interface PendingManifestTicket {
  ticket: string;
  appName?: string;
  allowedRepos?: string[];
  createdAt: number;
  expiresAt: number;
}

interface PendingManifestState {
  state: string;
  appName: string;
  allowedRepos?: string[];
  createdAt: number;
  expiresAt: number;
}

interface CachedInstallationToken {
  token: string;
  expiresAtMs: number;
  installationId: number;
  repositories: string[];
}

export interface GitHubAppConnectorOptions {
  vault: HostConnectorVault;
  githubApiBase?: string;
  githubWebBase?: string;
  gitRemoteBase?: string;
  fetchImpl?: typeof fetch;
  httpTimeoutMs?: number;
  pollerBackoffMaxMs?: number;
  gitExecImpl?: GitPushExecFn;
  getWorkspaceDir?: () => string | undefined;
  onInboundNotifications?: (items: GitHubNotificationPollResult['items']) => Promise<void> | void;
  onError?: ConnectorErrorReporter;
}

export class GitHubAppConnector {
  private readonly vault: HostConnectorVault;
  private githubApiBase: string;
  private githubWebBase: string;
  private gitRemoteBase: string;
  private readonly fetchImpl: typeof fetch;
  private readonly httpTimeoutMs: number;
  private readonly pollerBackoffMaxMs: number;
  private readonly gitExecImpl: GitPushExecFn;
  private readonly getWorkspaceDir?: () => string | undefined;
  private readonly onInboundNotifications?: (
    items: GitHubNotificationPollResult['items'],
  ) => Promise<void> | void;
  private readonly onError?: ConnectorErrorReporter;

  private readonly pendingTickets = new Map<string, PendingManifestTicket>();
  private readonly pendingStates = new Map<string, PendingManifestState>();
  private readonly tokenCache = new Map<string, CachedInstallationToken>();
  private readonly etagByEndpoint = new Map<string, string>();
  private readonly seenNotificationIds = new Set<string>();
  private readonly notificationListeners = new Set<
    (items: GitHubNotificationPollResult['items']) => Promise<void> | void
  >();
  private pollerTimer: ReturnType<typeof setTimeout> | null = null;
  private pollerAbortController: AbortController | null = null;
  private pollerInFlight = false;
  private pollerGeneration = 0;
  private pollerConsecutiveFailures = 0;

  constructor(options: GitHubAppConnectorOptions) {
    this.vault = options.vault;
    this.githubApiBase = (options.githubApiBase ?? DEFAULT_GITHUB_API_BASE).replace(/\/+$/g, '');
    this.githubWebBase = (options.githubWebBase ?? DEFAULT_GITHUB_WEB_BASE).replace(/\/+$/g, '');
    this.gitRemoteBase = (options.gitRemoteBase ?? this.githubWebBase).replace(/\/+$/g, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.httpTimeoutMs = Math.max(
      1,
      Math.floor(options.httpTimeoutMs ?? DEFAULT_CONNECTOR_HTTP_TIMEOUT_MS),
    );
    this.pollerBackoffMaxMs = Math.max(
      10,
      Math.floor(options.pollerBackoffMaxMs ?? DEFAULT_GITHUB_POLLER_BACKOFF_MAX_MS),
    );
    this.gitExecImpl = options.gitExecImpl ?? defaultGitExec;
    this.getWorkspaceDir = options.getWorkspaceDir;
    this.onInboundNotifications = options.onInboundNotifications;
    this.onError = options.onError;
  }

  private reportError(
    operation: string,
    err: unknown,
    fallbackCode: string,
    options?: { isDispatch?: boolean; fatal?: boolean },
  ): void {
    reportConnectorError({
      vault: this.vault,
      connector: 'github',
      operation,
      err,
      fallbackCode,
      isDispatch: options?.isDispatch,
      fatal: options?.fatal,
      onError: this.onError,
    });
  }

  subscribeNotifications(
    listener: (items: GitHubNotificationPollResult['items']) => Promise<void> | void,
  ): () => void {
    this.notificationListeners.add(listener);
    return () => {
      this.notificationListeners.delete(listener);
    };
  }

  setEndpoints(endpoints: {
    githubApiBase?: string;
    githubWebBase?: string;
    gitRemoteBase?: string;
  }): void {
    if (endpoints.githubApiBase) {
      this.githubApiBase = endpoints.githubApiBase.replace(/\/+$/g, '');
    }
    if (endpoints.githubWebBase) {
      this.githubWebBase = endpoints.githubWebBase.replace(/\/+$/g, '');
    }
    if (endpoints.gitRemoteBase) {
      this.gitRemoteBase = endpoints.gitRemoteBase.replace(/\/+$/g, '');
    }
    this.tokenCache.clear();
  }

  private pruneExpiredFlows(): void {
    const now = Date.now();
    for (const [k, v] of this.pendingTickets.entries()) {
      if (v.expiresAt <= now) this.pendingTickets.delete(k);
    }
    for (const [k, v] of this.pendingStates.entries()) {
      if (v.expiresAt <= now) this.pendingStates.delete(k);
    }
    while (this.pendingTickets.size > MAX_PENDING_FLOWS) {
      const oldest = this.pendingTickets.keys().next().value;
      if (!oldest) break;
      this.pendingTickets.delete(oldest);
    }
    while (this.pendingStates.size > MAX_PENDING_FLOWS) {
      const oldest = this.pendingStates.keys().next().value;
      if (!oldest) break;
      this.pendingStates.delete(oldest);
    }
  }

  /**
   * Mints a single-use short-lived launch ticket for opening `/api/connectors/github/manifest-launch`
   * in an external system browser without exposing the Hub session token in URL query history.
   */
  createManifestLaunchTicket(input?: {
    appName?: string;
    allowedRepos?: readonly string[];
  }): { ticket: string; expiresAt: number } {
    this.pruneExpiredFlows();
    const ticket = randomBytes(24).toString('base64url');
    const now = Date.now();
    const expiresAt = now + MANIFEST_FLOW_TTL_MS;
    this.pendingTickets.set(ticket, {
      ticket,
      ...(input?.appName ? { appName: input.appName } : {}),
      ...(input?.allowedRepos ? { allowedRepos: normalizeAllowlistRepos(input.allowedRepos) } : {}),
      createdAt: now,
      expiresAt,
    });
    return { ticket, expiresAt };
  }

  consumeManifestLaunchTicket(ticket: string): {
    appName?: string;
    allowedRepos?: string[];
  } | null {
    this.pruneExpiredFlows();
    const trimmed = ticket.trim();
    if (!trimmed) return null;
    for (const [storedKey, entry] of this.pendingTickets.entries()) {
      const a = Buffer.from(storedKey, 'utf8');
      const b = Buffer.from(trimmed, 'utf8');
      if (a.length === b.length && timingSafeEqual(a, b)) {
        this.pendingTickets.delete(storedKey);
        if (entry.expiresAt <= Date.now()) return null;
        return {
          ...(entry.appName ? { appName: entry.appName } : {}),
          ...(entry.allowedRepos ? { allowedRepos: entry.allowedRepos } : {}),
        };
      }
    }
    return null;
  }

  beginManifestLaunch(input: {
    appName?: string;
    callbackUrl: string;
    allowedRepos?: readonly string[];
    homepageUrl?: string;
  }): {
    manifest: GitHubAppManifest;
    state: string;
    html: string;
    actionUrl: string;
  } {
    this.pruneExpiredFlows();
    const manifest = buildGitHubAppManifest({
      appName: input.appName,
      callbackUrl: input.callbackUrl,
      homepageUrl: input.homepageUrl,
    });
    const state = randomBytes(24).toString('base64url');
    const now = Date.now();
    this.pendingStates.set(state, {
      state,
      appName: manifest.name,
      ...(input.allowedRepos
        ? { allowedRepos: normalizeAllowlistRepos(input.allowedRepos) }
        : {}),
      createdAt: now,
      expiresAt: now + MANIFEST_FLOW_TTL_MS,
    });
    const html = renderGitHubManifestLaunchHtml({
      manifest,
      state,
      githubWebBase: this.githubWebBase,
    });
    return {
      manifest,
      state,
      html,
      actionUrl: `${this.githubWebBase}/settings/apps/new?state=${encodeURIComponent(state)}`,
    };
  }

  private consumeSingleUseState(providedState: string): PendingManifestState {
    this.pruneExpiredFlows();
    const trimmed = providedState.trim();
    if (!trimmed) {
      throw new ConnectorHttpError(
        'INVALID_MANIFEST_STATE',
        403,
        'Missing GitHub App manifest CSRF state parameter.',
      );
    }

    let matched: PendingManifestState | null = null;
    for (const [storedKey, entry] of this.pendingStates.entries()) {
      const a = Buffer.from(storedKey, 'utf8');
      const b = Buffer.from(trimmed, 'utf8');
      if (a.length === b.length && timingSafeEqual(a, b)) {
        this.pendingStates.delete(storedKey);
        if (entry.expiresAt > Date.now()) {
          matched = entry;
        }
        break;
      }
    }

    if (!matched) {
      throw new ConnectorHttpError(
        'INVALID_MANIFEST_STATE',
        403,
        'Invalid, expired, or already-used GitHub App manifest state.',
      );
    }
    return matched;
  }

  /**
   * Validates single-use CSRF `state`, exchanges temporary `code` via
   * `POST /app-manifests/{code}/conversions`, and seals `.pem` + `webhook_secret` in `HostConnectorVault`.
   */
  async completeManifestCallback(input: {
    code: string;
    state: string;
  }): Promise<GitHubConnectorPublicStatus> {
    // MUST validate single-use cryptographic state BEFORE making any outbound code conversion call!
    const flowState = this.consumeSingleUseState(input.state);

    const code = input.code.trim();
    if (!code) {
      throw new ConnectorHttpError(
        'MISSING_MANIFEST_CODE',
        400,
        'Missing GitHub App manifest conversion code.',
      );
    }

    const res = await fetchWithConnectorTimeout(
      this.fetchImpl,
      `${this.githubApiBase}/app-manifests/${encodeURIComponent(code)}/conversions`,
      {
        method: 'POST',
        headers: {
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'Hi0-Agent-Connector/0.4',
        },
      },
      {
        timeoutMs: this.httpTimeoutMs,
        label: 'GitHub manifest conversion',
        errorCode: 'GITHUB_HTTP_TIMEOUT',
      },
    );

    const payload = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const msg =
        typeof payload.message === 'string'
          ? payload.message
          : `GitHub manifest conversion failed with HTTP ${res.status}`;
      throw new ConnectorHttpError('MANIFEST_CONVERSION_FAILED', 502, redactSecretText(msg));
    }

    const appId = Number(payload.id);
    const pem = typeof payload.pem === 'string' ? payload.pem : '';
    const slug =
      typeof payload.slug === 'string' && payload.slug.trim()
        ? payload.slug.trim()
        : typeof payload.name === 'string' && payload.name.trim()
          ? sanitizeGitHubAppName(payload.name)
          : flowState.appName;
    const htmlUrl = typeof payload.html_url === 'string' ? payload.html_url : null;
    const webhookSecret =
      typeof payload.webhook_secret === 'string' ? payload.webhook_secret : undefined;
    const clientId = typeof payload.client_id === 'string' ? payload.client_id : undefined;
    const clientSecret =
      typeof payload.client_secret === 'string' ? payload.client_secret : undefined;

    if (!Number.isInteger(appId) || appId <= 0 || !pem.includes('PRIVATE KEY-----')) {
      throw new ConnectorHttpError(
        'INVALID_MANIFEST_RESPONSE',
        502,
        'GitHub manifest conversion response did not include a valid App ID and PEM key.',
      );
    }

    this.tokenCache.clear();
    const status = this.vault.setGitHubConnection({
      appId,
      appSlug: slug,
      htmlUrl,
      ...(flowState.allowedRepos ? { allowedRepos: flowState.allowedRepos } : {}),
      secrets: {
        pem,
        ...(clientId ? { clientId } : {}),
        ...(clientSecret ? { clientSecret } : {}),
        ...(webhookSecret ? { webhookSecret } : {}),
      },
      verifiedAt: Date.now(),
    });

    if (status.etagPollerEnabled) {
      this.startPoller();
    }

    return status;
  }

  getBotGitAuthor(): BotGitAuthor | null {
    const snap = this.vault.getPublicSnapshot().github;
    if (!snap.connected || !snap.appId || !snap.appSlug) return null;
    return buildBotGitAuthor(snap.appId, snap.appSlug);
  }

  private requireAppJwt(): { jwt: string; status: GitHubConnectorPublicStatus } {
    const status = this.vault.getPublicSnapshot().github;
    const secrets = this.vault.getGitHubSecrets();
    if (!status.connected || !status.appId || !status.appSlug || !secrets?.pem) {
      throw new ConnectorHttpError(
        'GITHUB_NOT_CONNECTED',
        400,
        'GitHub App [bot] connector is not configured.',
      );
    }
    const jwt = signGitHubAppJwt({
      appId: status.appId,
      pem: secrets.pem,
    });
    return { jwt, status };
  }

  assertRepoAllowlisted(repoFullName: string): { owner: string; repo: string; fullName: string } {
    const parsed = parseOwnerRepo(repoFullName);
    const allowed = this.vault.getPublicSnapshot().github.allowedRepos;
    if (!isRepoInAllowlist(parsed.fullName, allowed)) {
      throw new ConnectorHttpError(
        'REPO_NOT_ALLOWLISTED',
        403,
        `Repository "${parsed.fullName}" is not in the GitHub connector allowlist.`,
      );
    }
    return parsed;
  }

  async listInstallations(signal?: AbortSignal): Promise<GitHubInstallationSummary[]> {
    const { jwt } = this.requireAppJwt();
    const res = await fetchWithConnectorTimeout(
      this.fetchImpl,
      `${this.githubApiBase}/app/installations`,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${jwt}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'Hi0-Agent-Connector/0.4',
        },
      },
      {
        timeoutMs: this.httpTimeoutMs,
        signal,
        label: 'GitHub list installations',
        errorCode: 'GITHUB_HTTP_TIMEOUT',
      },
    );
    const payload = (await res.json().catch(() => [])) as unknown;
    if (!res.ok) {
      const msg =
        payload && typeof payload === 'object' && 'message' in payload
          ? String((payload as { message?: unknown }).message)
          : `Failed to list GitHub App installations (HTTP ${res.status})`;
      throw new ConnectorHttpError('GITHUB_API_ERROR', res.status, redactSecretText(msg));
    }
    if (!Array.isArray(payload)) return [];
    return payload
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
      .map((item) => {
        const account =
          item.account && typeof item.account === 'object'
            ? (item.account as Record<string, unknown>)
            : null;
        return {
          id: Number(item.id),
          accountLogin: typeof account?.login === 'string' ? account.login : null,
          targetType: typeof item.target_type === 'string' ? item.target_type : null,
          repositorySelection:
            typeof item.repository_selection === 'string' ? item.repository_selection : null,
        };
      })
      .filter((inst) => Number.isInteger(inst.id) && inst.id > 0);
  }

  private async resolveInstallationIdForOwner(
    owner: string,
    jwt: string,
    signal?: AbortSignal,
  ): Promise<number> {
    const cur = this.vault.getPublicSnapshot().github;
    if (cur.installationId && cur.installationId > 0) {
      return cur.installationId;
    }

    const installations = await this.listInstallations(signal);
    const matched =
      installations.find(
        (inst) => inst.accountLogin && inst.accountLogin.toLowerCase() === owner.toLowerCase(),
      ) ?? (installations.length === 1 ? installations[0] : undefined);

    if (matched) {
      this.vault.updateGitHubMetadata({ installationId: matched.id });
      return matched.id;
    }

    // Fallback to per-repo installation lookup
    const allowed = cur.allowedRepos.find((r) =>
      r.toLowerCase().startsWith(`${owner.toLowerCase()}/`),
    );
    const sampleRepo = allowed ? allowed.split('/')[1]! : '';
    if (sampleRepo && sampleRepo !== '*') {
      const res = await fetchWithConnectorTimeout(
        this.fetchImpl,
        `${this.githubApiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(sampleRepo)}/installation`,
        {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${jwt}`,
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
            'User-Agent': 'Hi0-Agent-Connector/0.4',
          },
        },
        {
          timeoutMs: this.httpTimeoutMs,
          signal,
          label: 'GitHub repo installation lookup',
          errorCode: 'GITHUB_HTTP_TIMEOUT',
        },
      );
      if (res.ok) {
        const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        const instId = Number(data.id);
        if (Number.isInteger(instId) && instId > 0) {
          this.vault.updateGitHubMetadata({ installationId: instId });
          return instId;
        }
      }
    }

    throw new ConnectorHttpError(
      'INSTALLATION_NOT_FOUND',
      404,
      `No GitHub App installation found for owner "${owner}". Install the GitHub App on your target repository first.`,
    );
  }

  /**
   * Host-only repository-scoped 1-hour `ghs_` Installation Token broker.
   * Enforces Cloudflare Gatekeeper-style per-repo allowlist BEFORE calling GitHub:
   * any unallowlisted repository fails closed immediately with `403 REPO_NOT_ALLOWLISTED`.
   */
  async mintInstallationToken(
    targetRepos: string | readonly string[],
    options?: { signal?: AbortSignal },
  ): Promise<{ token: string; expiresAt: string; repositories: string[]; installationId: number }> {
    const repoList = typeof targetRepos === 'string' ? [targetRepos] : Array.from(targetRepos);
    if (repoList.length === 0) {
      throw new ConnectorHttpError(
        'INVALID_REPO_NAME',
        400,
        'At least one target repository ("owner/repo") is required to mint an installation token.',
      );
    }

    // Fail-closed Gatekeeper check for EVERY requested repository first
    const parsedList = repoList.map((r) => this.assertRepoAllowlisted(r));
    const owner = parsedList[0]!.owner;
    for (const p of parsedList) {
      if (p.owner.toLowerCase() !== owner.toLowerCase()) {
        throw new ConnectorHttpError(
          'CROSS_OWNER_TOKEN_REQUEST',
          400,
          'Repository-scoped installation tokens must target a single repository owner per call.',
        );
      }
    }

    const shortRepoNames = Array.from(new Set(parsedList.map((p) => p.repo))).sort();
    const cacheKey = `${owner.toLowerCase()}:${shortRepoNames.join(',').toLowerCase()}`;
    const cached = this.tokenCache.get(cacheKey);
    if (cached && cached.expiresAtMs - TOKEN_EXPIRY_BUFFER_MS > Date.now()) {
      return {
        token: cached.token,
        expiresAt: new Date(cached.expiresAtMs).toISOString(),
        repositories: cached.repositories,
        installationId: cached.installationId,
      };
    }

    const { jwt } = this.requireAppJwt();
    const installationId = await this.resolveInstallationIdForOwner(owner, jwt, options?.signal);

    const res = await fetchWithConnectorTimeout(
      this.fetchImpl,
      `${this.githubApiBase}/app/installations/${installationId}/access_tokens`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${jwt}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'Hi0-Agent-Connector/0.4',
        },
        body: JSON.stringify({
          repositories: shortRepoNames,
        }),
      },
      {
        timeoutMs: this.httpTimeoutMs,
        signal: options?.signal,
        label: 'GitHub mint installation token',
        errorCode: 'GITHUB_HTTP_TIMEOUT',
      },
    );

    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok || typeof data.token !== 'string' || !data.token) {
      const msg =
        typeof data.message === 'string'
          ? data.message
          : `Failed to mint installation access token (HTTP ${res.status})`;
      throw new ConnectorHttpError('INSTALLATION_TOKEN_FAILED', res.status || 502, redactSecretText(msg));
    }

    const expiresAtStr =
      typeof data.expires_at === 'string'
        ? data.expires_at
        : new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const parsedExp = Date.parse(expiresAtStr);
    const expiresAtMs = Number.isFinite(parsedExp) ? parsedExp : Date.now() + 60 * 60 * 1000;

    this.tokenCache.set(cacheKey, {
      token: data.token,
      expiresAtMs,
      installationId,
      repositories: shortRepoNames,
    });

    return {
      token: data.token,
      expiresAt: expiresAtStr,
      repositories: shortRepoNames,
      installationId,
    };
  }

  private async githubRepoFetch(
    repoFullName: string,
    subpath: string,
    init: { method?: string; body?: Record<string, unknown>; signal?: AbortSignal } = {},
  ): Promise<{ owner: string; repo: string; data: unknown; status: number }> {
    const { owner, repo, fullName } = this.assertRepoAllowlisted(repoFullName);
    const { token } = await this.mintInstallationToken(fullName, { signal: init.signal });
    const url = `${this.githubApiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}${subpath}`;
    const res = await fetchWithConnectorTimeout(
      this.fetchImpl,
      url,
      {
        method: init.method ?? 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          ...(init.body ? { 'Content-Type': 'application/json' } : {}),
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'Hi0-Agent-Connector/0.4',
        },
        ...(init.body ? { body: JSON.stringify(init.body) } : {}),
      },
      {
        timeoutMs: this.httpTimeoutMs,
        signal: init.signal,
        label: `GitHub API ${init.method ?? 'GET'} ${subpath}`,
        errorCode: 'GITHUB_HTTP_TIMEOUT',
      },
    );
    const data = (await res.json().catch(() => ({}))) as unknown;
    if (!res.ok) {
      const msg =
        data && typeof data === 'object' && 'message' in data
          ? String((data as { message?: unknown }).message)
          : `GitHub API ${init.method ?? 'GET'} ${subpath} failed with HTTP ${res.status}`;
      throw new ConnectorHttpError('GITHUB_API_ERROR', res.status, redactSecretText(msg));
    }
    return { owner, repo, data, status: res.status };
  }

  async testConnection(): Promise<{
    ok: boolean;
    latencyMs: number;
    identityLabel: string | null;
    appSlug: string | null;
    installationsCount: number;
    gitAuthor: BotGitAuthor | null;
    error?: string;
  }> {
    const started = Date.now();
    try {
      const { jwt, status } = this.requireAppJwt();
      const appRes = await fetchWithConnectorTimeout(
        this.fetchImpl,
        `${this.githubApiBase}/app`,
        {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${jwt}`,
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
            'User-Agent': 'Hi0-Agent-Connector/0.4',
          },
        },
        {
          timeoutMs: this.httpTimeoutMs,
          label: 'GitHub /app probe',
          errorCode: 'GITHUB_HTTP_TIMEOUT',
        },
      );
      const appData = (await appRes.json().catch(() => ({}))) as Record<string, unknown>;
      if (!appRes.ok) {
        const msg =
          typeof appData.message === 'string'
            ? appData.message
            : `GitHub /app probe failed (HTTP ${appRes.status})`;
        return {
          ok: false,
          latencyMs: Date.now() - started,
          identityLabel: status.identityLabel,
          appSlug: status.appSlug,
          installationsCount: 0,
          gitAuthor: this.getBotGitAuthor(),
          error: redactSecretText(msg),
        };
      }
      const installations = await this.listInstallations().catch(() => []);
      const firstInstId = installations[0]?.id ?? status.installationId;
      const updated = this.vault.updateGitHubMetadata({
        lastVerifiedAt: Date.now(),
        ...(firstInstId ? { installationId: firstInstId } : {}),
        ...(typeof appData.html_url === 'string' ? { htmlUrl: appData.html_url } : {}),
      });
      return {
        ok: true,
        latencyMs: Date.now() - started,
        identityLabel: updated.identityLabel,
        appSlug: updated.appSlug,
        installationsCount: installations.length,
        gitAuthor: this.getBotGitAuthor(),
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        identityLabel: this.vault.getPublicSnapshot().github.identityLabel,
        appSlug: this.vault.getPublicSnapshot().github.appSlug,
        installationsCount: 0,
        gitAuthor: this.getBotGitAuthor(),
        error: redactSecretText(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  /**
   * Conditional `ETag` (`If-None-Match`) notifications/mentions poller.
   * When GitHub returns `304 Not Modified`, consumes 0 REST API rate-limit quota.
   */
  async pollNotificationsOnce(options?: {
    repo?: string;
    endpointPath?: string;
    signal?: AbortSignal;
  }): Promise<GitHubNotificationPollResult> {
    let authToken: string;
    let endpointPath: string;

    if (options?.repo) {
      const parsed = this.assertRepoAllowlisted(options.repo);
      const minted = await this.mintInstallationToken(parsed.fullName, {
        signal: options.signal,
      });
      authToken = minted.token;
      endpointPath =
        options.endpointPath ??
        `/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/notifications`;
    } else {
      const snap = this.vault.getPublicSnapshot().github;
      if (snap.allowedRepos.length > 0) {
        try {
          const minted = await this.mintInstallationToken(snap.allowedRepos[0]!, {
            signal: options?.signal,
          });
          authToken = minted.token;
        } catch (err) {
          if (options?.signal?.aborted) {
            throw err;
          }
          authToken = this.requireAppJwt().jwt;
        }
      } else {
        authToken = this.requireAppJwt().jwt;
      }
      endpointPath = options?.endpointPath ?? '/notifications';
    }

    const prevEtag =
      this.etagByEndpoint.get(endpointPath) ??
      (endpointPath === '/notifications'
        ? this.vault.getPublicSnapshot().github.lastEtag ?? undefined
        : undefined);

    const headers: Record<string, string> = {
      Authorization: `Bearer ${authToken}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'Hi0-Agent-Connector/0.4',
    };
    if (prevEtag) {
      headers['If-None-Match'] = prevEtag;
    }

    let res: Response;
    try {
      res = await fetchWithConnectorTimeout(
        this.fetchImpl,
        `${this.githubApiBase}${endpointPath}`,
        {
          method: 'GET',
          headers,
        },
        {
          timeoutMs: this.httpTimeoutMs,
          signal: options?.signal,
          label: `GitHub notifications poll (${endpointPath})`,
          errorCode: 'GITHUB_HTTP_TIMEOUT',
        },
      );
    } catch (err) {
      if (!options?.signal?.aborted) {
        this.reportError('poll.notifications', err, 'GITHUB_POLL_FAILED', {
          fatal: isPermanentGitHubAuthError(err),
        });
      }
      throw err;
    }

    if (res.status === 304) {
      this.vault.clearRuntimeConsecutiveErrors('github');
      return {
        ok: true,
        status: 304,
        modified: false,
        rateLimitCost: 0,
        etag: prevEtag ?? null,
        items: [],
      };
    }

    const payload = (await res.json().catch(() => [])) as unknown;
    if (!res.ok) {
      const msg =
        payload && typeof payload === 'object' && 'message' in payload
          ? String((payload as { message?: unknown }).message)
          : `GitHub notifications poll failed with HTTP ${res.status}`;
      const httpErr = new ConnectorHttpError('GITHUB_POLL_FAILED', res.status, redactSecretText(msg));
      if (!options?.signal?.aborted) {
        this.reportError('poll.notifications', httpErr, 'GITHUB_POLL_FAILED', {
          fatal: isPermanentGitHubAuthError(httpErr),
        });
      }
      throw httpErr;
    }

    const nextEtag = res.headers.get('etag')?.trim() || prevEtag || null;

    const rawItems = Array.isArray(payload) ? payload : [];
    const freshItems: GitHubNotificationPollResult['items'] = [];
    const batchIds = new Set<string>();
    for (const raw of rawItems) {
      if (!raw || typeof raw !== 'object') continue;
      const obj = raw as Record<string, unknown>;
      const id = String(obj.id ?? '');
      if (!id) continue;
      const subject =
        obj.subject && typeof obj.subject === 'object'
          ? (obj.subject as Record<string, unknown>)
          : null;
      const repoObj =
        obj.repository && typeof obj.repository === 'object'
          ? (obj.repository as Record<string, unknown>)
          : null;
      const item = {
        id,
        reason: typeof obj.reason === 'string' ? obj.reason : 'mention',
        title:
          typeof subject?.title === 'string'
            ? subject.title
            : typeof obj.title === 'string'
              ? obj.title
              : 'GitHub Notification',
        repository: typeof repoObj?.full_name === 'string' ? repoObj.full_name : null,
        updatedAt: typeof obj.updated_at === 'string' ? obj.updated_at : null,
        url:
          typeof subject?.url === 'string'
            ? subject.url
            : typeof obj.html_url === 'string'
              ? obj.html_url
              : null,
        subjectType: typeof subject?.type === 'string' ? subject.type : null,
        latestCommentUrl:
          typeof subject?.latest_comment_url === 'string' ? subject.latest_comment_url : null,
      };
      if (!this.seenNotificationIds.has(id) && !batchIds.has(id)) {
        batchIds.add(id);
        freshItems.push(item);
      }
    }

    let dispatchFailed = false;
    if (freshItems.length > 0) {
      if (this.onInboundNotifications) {
        try {
          await this.onInboundNotifications(freshItems);
        } catch (err) {
          dispatchFailed = true;
          this.reportError('notifications.dispatch', err, 'GITHUB_NOTIFICATION_DISPATCH_FAILED', {
            isDispatch: true,
          });
        }
      }
      for (const listener of Array.from(this.notificationListeners)) {
        try {
          await listener(freshItems);
        } catch (err) {
          dispatchFailed = true;
          this.reportError('notifications.listener', err, 'GITHUB_NOTIFICATION_LISTENER_FAILED', {
            isDispatch: true,
          });
        }
      }
    }

    if (!dispatchFailed) {
      for (const item of freshItems) {
        this.seenNotificationIds.add(item.id);
        if (this.seenNotificationIds.size > 1024) {
          const first = this.seenNotificationIds.values().next().value;
          if (first) this.seenNotificationIds.delete(first);
        }
      }
      if (nextEtag) {
        this.etagByEndpoint.set(endpointPath, nextEtag);
        if (endpointPath === '/notifications') {
          this.vault.updateGitHubMetadata({ lastEtag: nextEtag });
        }
      }
      this.vault.clearRuntimeConsecutiveErrors('github');
    }

    return {
      ok: true,
      status: 200,
      modified: true,
      rateLimitCost: 1,
      etag: dispatchFailed ? prevEtag ?? null : nextEtag,
      items: freshItems,
    };
  }

  startPoller(intervalMs = 15_000): void {
    this.stopPoller();
    const safeInterval = Math.max(10, Math.floor(intervalMs));
    const maxBackoffMs = Math.max(safeInterval, this.pollerBackoffMaxMs);
    this.pollerGeneration += 1;
    const gen = this.pollerGeneration;
    const ac = new AbortController();
    this.pollerAbortController = ac;
    this.pollerInFlight = false;
    this.pollerConsecutiveFailures = 0;

    const scheduleNext = (delayMs: number): void => {
      if (ac.signal.aborted || this.pollerGeneration !== gen) return;
      this.pollerTimer = setTimeout(() => {
        this.pollerTimer = null;
        if (ac.signal.aborted || this.pollerGeneration !== gen || this.pollerInFlight) return;
        if (!this.vault.getPublicSnapshot().github.connected) {
          scheduleNext(safeInterval);
          return;
        }
        this.pollerInFlight = true;
        void this.pollNotificationsOnce({ signal: ac.signal })
          .then(() => {
            this.pollerConsecutiveFailures = 0;
            if (this.pollerAbortController === ac) {
              this.pollerInFlight = false;
            }
            scheduleNext(safeInterval);
          })
          .catch((err) => {
            if (this.pollerAbortController === ac) {
              this.pollerInFlight = false;
            }
            if (ac.signal.aborted || this.pollerGeneration !== gen) {
              return;
            }
            if (isPermanentGitHubAuthError(err)) {
              this.stopPoller();
              return;
            }
            this.pollerConsecutiveFailures += 1;
            const exp = Math.min(this.pollerConsecutiveFailures, 16);
            const nextDelay = Math.min(maxBackoffMs, safeInterval * 2 ** exp);
            scheduleNext(nextDelay);
          });
      }, delayMs);
      this.pollerTimer.unref?.();
    };

    scheduleNext(safeInterval);
  }

  stopPoller(): void {
    this.pollerGeneration += 1;
    if (this.pollerTimer) {
      clearTimeout(this.pollerTimer);
      this.pollerTimer = null;
    }
    if (this.pollerAbortController) {
      this.pollerAbortController.abort();
      this.pollerAbortController = null;
    }
    this.pollerInFlight = false;
    this.pollerConsecutiveFailures = 0;
  }

  /**
   * Fetches an allowlisted repository Issue or Pull Request context together with its latest comment
   * for autonomous `@<slug>[bot]` mention triage.
   */
  async fetchIssueOrPrContext(
    repoFullName: string,
    issueNumber: number,
    options?: { latestCommentUrl?: string | null; signal?: AbortSignal },
  ): Promise<GitHubIssueThreadContext> {
    if (!Number.isInteger(issueNumber) || issueNumber <= 0) {
      throw new ConnectorHttpError('INVALID_ISSUE_NUMBER', 400, 'Valid issueNumber is required.');
    }
    const { owner, repo, fullName } = this.assertRepoAllowlisted(repoFullName);

    const { data: issueData } = await this.githubRepoFetch(fullName, `/issues/${issueNumber}`, {
      signal: options?.signal,
    });
    const issueObj = (
      issueData && typeof issueData === 'object' ? issueData : {}
    ) as Record<string, unknown>;
    const issueUser =
      issueObj.user && typeof issueObj.user === 'object'
        ? (issueObj.user as Record<string, unknown>)
        : null;

    let latestComment: GitHubIssueCommentSnapshot | null = null;
    const expectedRepoPrefix = `/repos/${encodeURIComponent(owner).toLowerCase()}/${encodeURIComponent(repo).toLowerCase()}/`;

    if (options?.latestCommentUrl) {
      try {
        const parsedCommentUrl = new URL(options.latestCommentUrl);
        if (parsedCommentUrl.pathname.toLowerCase().startsWith(expectedRepoPrefix)) {
          const subpath = parsedCommentUrl.pathname.slice(
            `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`.length,
          );
          if (/^\/(?:issues|pulls)\/comments\/\d+$/.test(subpath)) {
            const { data: commentData } = await this.githubRepoFetch(fullName, subpath, {
              signal: options.signal,
            });
            if (commentData && typeof commentData === 'object' && !Array.isArray(commentData)) {
              const cObj = commentData as Record<string, unknown>;
              const cUser =
                cObj.user && typeof cObj.user === 'object'
                  ? (cObj.user as Record<string, unknown>)
                  : null;
              if (cObj.id !== undefined) {
                latestComment = {
                  id: String(cObj.id),
                  body: typeof cObj.body === 'string' ? cObj.body : '',
                  author: typeof cUser?.login === 'string' ? cUser.login : null,
                  authorType: typeof cUser?.type === 'string' ? cUser.type : null,
                  authorAssociation:
                    typeof cObj.author_association === 'string' ? cObj.author_association : null,
                  htmlUrl: typeof cObj.html_url === 'string' ? cObj.html_url : null,
                  createdAt: typeof cObj.created_at === 'string' ? cObj.created_at : null,
                };
              }
            }
          }
        }
      } catch {
        // Fall back to listing issue comments below
      }
    }

    if (!latestComment) {
      const { data: commentsList } = await this.githubRepoFetch(
        fullName,
        `/issues/${issueNumber}/comments?per_page=20`,
        { signal: options?.signal },
      ).catch(() => ({ data: [] }));
      if (Array.isArray(commentsList) && commentsList.length > 0) {
        const cleanSlug = (this.vault.getPublicSnapshot().github.appSlug ?? '').toLowerCase();
        for (let i = commentsList.length - 1; i >= 0; i -= 1) {
          const raw = commentsList[i];
          if (!raw || typeof raw !== 'object') continue;
          const cObj = raw as Record<string, unknown>;
          const cUser =
            cObj.user && typeof cObj.user === 'object'
              ? (cObj.user as Record<string, unknown>)
              : null;
          const login = typeof cUser?.login === 'string' ? cUser.login : null;
          if (
            cleanSlug &&
            login &&
            (login.toLowerCase() === cleanSlug || login.toLowerCase() === `${cleanSlug}[bot]`)
          ) {
            continue;
          }
          if (cObj.id !== undefined) {
            latestComment = {
              id: String(cObj.id),
              body: typeof cObj.body === 'string' ? cObj.body : '',
              author: login,
              authorType: typeof cUser?.type === 'string' ? cUser.type : null,
              authorAssociation:
                typeof cObj.author_association === 'string' ? cObj.author_association : null,
              htmlUrl: typeof cObj.html_url === 'string' ? cObj.html_url : null,
              createdAt: typeof cObj.created_at === 'string' ? cObj.created_at : null,
            };
            break;
          }
        }
      }
    }

    return {
      repo: fullName,
      owner,
      repoName: repo,
      number: Number(issueObj.number ?? issueNumber),
      title: typeof issueObj.title === 'string' ? issueObj.title : `Issue #${issueNumber}`,
      body: typeof issueObj.body === 'string' ? issueObj.body : '',
      state: typeof issueObj.state === 'string' ? issueObj.state : 'open',
      isPullRequest: Boolean(issueObj.pull_request),
      htmlUrl: typeof issueObj.html_url === 'string' ? issueObj.html_url : null,
      author: typeof issueUser?.login === 'string' ? issueUser.login : null,
      authorAssociation:
        typeof issueObj.author_association === 'string' ? issueObj.author_association : null,
      latestComment,
    };
  }

  /**
   * Host-side branch push using an ephemeral `0700` `GIT_ASKPASS` helper and `[bot]` author identity.
   * Never writes `.pem` or persistent tokens into `/workspace/.git/config` or container env vars.
   */
  async pushBranchFromWorkspace(input: {
    repo: string;
    branch: string;
    cwd?: string;
    force?: boolean;
    signal?: AbortSignal;
  }): Promise<{
    ok: true;
    repo: string;
    branch: string;
    gitAuthor: BotGitAuthor;
    output: string;
  }> {
    const { owner, repo, fullName } = this.assertRepoAllowlisted(input.repo);
    const branch = input.branch.trim();
    if (!branch || !/^[A-Za-z0-9._/-]+$/.test(branch) || branch.includes('..')) {
      throw new ConnectorHttpError('INVALID_BRANCH_NAME', 400, `Invalid branch name "${input.branch}".`);
    }

    const wsRoot = this.getWorkspaceDir?.();
    if (!wsRoot) {
      throw new ConnectorHttpError(
        'WORKSPACE_UNAVAILABLE',
        400,
        'Workspace directory is not initialized on host.',
      );
    }
    const relCwd = (input.cwd ?? '')
      .trim()
      .replace(/^\/workspace\/?/, '')
      .replace(/^\/+/, '');
    let hostRepoDir: string;
    let dotGitPath: string;
    try {
      hostRepoDir = relCwd ? resolveSafeSpacePath(wsRoot, relCwd) : resolveSafeSpacePath(wsRoot, '.');
      const dotGitRel = relCwd ? join(relCwd, '.git') : '.git';
      dotGitPath = resolveSafeSpacePath(wsRoot, dotGitRel);
    } catch (pathErr) {
      throw new ConnectorHttpError(
        'UNSAFE_GIT_DIRECTORY',
        403,
        `Refusing git push: ${pathErr instanceof Error ? pathErr.message : 'repository path escapes /workspace'}`,
      );
    }

    // Security Gate (P0): Verify `hostRepoDir` and `hostRepoDir/.git` are real directories inside `wsRoot`
    // (rejecting `.git` symlinks, plain `gitdir: /outside/...` redirect files, `.git/commondir` escapes, or `.git/config` symlinks).
    const repoDirStat = lstatSync(hostRepoDir, { throwIfNoEntry: false });
    if (!repoDirStat || repoDirStat.isSymbolicLink() || !repoDirStat.isDirectory()) {
      throw new ConnectorHttpError(
        'UNSAFE_GIT_DIRECTORY',
        403,
        'Refusing git push: target repository path must be a real directory inside /workspace.',
      );
    }
    const dotGitStat = lstatSync(dotGitPath, { throwIfNoEntry: false });
    if (!dotGitStat || dotGitStat.isSymbolicLink() || !dotGitStat.isDirectory()) {
      throw new ConnectorHttpError(
        'UNSAFE_GIT_DIRECTORY',
        403,
        'Refusing git push: repository .git must be a real directory inside /workspace (symlinks and gitdir redirect files are forbidden).',
      );
    }
    const commonDirStat = lstatSync(join(dotGitPath, 'commondir'), { throwIfNoEntry: false });
    if (commonDirStat) {
      throw new ConnectorHttpError(
        'UNSAFE_GIT_DIRECTORY',
        403,
        'Refusing git push: .git/commondir redirects are forbidden inside untrusted workspaces.',
      );
    }
    const alternatesStat = lstatSync(join(dotGitPath, 'objects', 'info', 'alternates'), {
      throwIfNoEntry: false,
    });
    if (alternatesStat) {
      throw new ConnectorHttpError(
        'UNSAFE_GIT_DIRECTORY',
        403,
        'Refusing git push: .git/objects/info/alternates redirects are forbidden inside untrusted workspaces.',
      );
    }
    const gitConfigStat = lstatSync(join(dotGitPath, 'config'), { throwIfNoEntry: false });
    if (gitConfigStat && gitConfigStat.isSymbolicLink()) {
      throw new ConnectorHttpError(
        'UNSAFE_GIT_DIRECTORY',
        403,
        'Refusing git push: .git/config must not be a symbolic link.',
      );
    }

    const author = this.getBotGitAuthor();
    if (!author) {
      throw new ConnectorHttpError(
        'GITHUB_NOT_CONNECTED',
        400,
        'GitHub App [bot] connector is not connected.',
      );
    }

    const { token } = await this.mintInstallationToken(fullName);
    const remoteUrl = `${this.gitRemoteBase}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}.git`;

    const askPassDir = mkdtempSync(join(tmpdir(), 'hi0-git-askpass-'));
    try {
      if (process.platform !== 'win32') {
        chmodSync(askPassDir, 0o700);
      }

      // Security Gate (P0-2): Stage a host-private bare mirror of ONLY refs/HEAD/objects
      // using O_NOFOLLOW (rejecting any symlink or TOCTOU swap) and write a fresh host-owned
      // minimal `config`. Host `git` NEVER reads `/workspace/.git/config` or `/workspace/.git/hooks`,
      // neutralizing URL-scoped `[credential "..."] helper = !...`, `url.*.pushInsteadOf`, and `http.*.proxy`.
      const stagedGitDir = join(askPassDir, 'repo.git');
      mkdirSync(stagedGitDir, { recursive: true, mode: 0o700 });
      const MAX_STAGED_FILES = 50_000;
      const MAX_STAGED_BYTES = 256 * 1024 * 1024;
      let stagedFiles = 0;
      let stagedBytes = 0;

      const copySafeFileNoFollow = (srcFile: string, dstFile: string): void => {
        const noFollowFlag =
          typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
        let fd: number;
        try {
          fd = openSync(srcFile, fsConstants.O_RDONLY | noFollowFlag);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code === 'ELOOP') {
            throw new ConnectorHttpError(
              'UNSAFE_GIT_DIRECTORY',
              403,
              'Refusing git push: symlink detected inside repository .git metadata.',
            );
          }
          throw err;
        }
        try {
          const st = fstatSync(fd);
          if (!st.isFile()) {
            throw new ConnectorHttpError(
              'UNSAFE_GIT_DIRECTORY',
              403,
              'Refusing git push: non-regular file detected inside repository .git metadata.',
            );
          }
          stagedFiles += 1;
          stagedBytes += st.size;
          if (stagedFiles > MAX_STAGED_FILES || stagedBytes > MAX_STAGED_BYTES) {
            throw new ConnectorHttpError(
              'UNSAFE_GIT_DIRECTORY',
              413,
              'Refusing git push: repository .git metadata exceeds safe host staging limit.',
            );
          }
          const buf = readFileSync(fd);
          writeFileSync(dstFile, buf, { mode: 0o600 });
        } finally {
          closeSync(fd);
        }
      };

      const copySafeTreeNoFollow = (srcDir: string, dstDir: string, depth = 0): void => {
        if (depth > 16) {
          throw new ConnectorHttpError(
            'UNSAFE_GIT_DIRECTORY',
            403,
            'Refusing git push: excessive nesting inside repository .git directory.',
          );
        }
        const st = lstatSync(srcDir, { throwIfNoEntry: false });
        if (!st) return;
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new ConnectorHttpError(
            'UNSAFE_GIT_DIRECTORY',
            403,
            'Refusing git push: symlink or invalid entry detected inside repository .git directory.',
          );
        }
        mkdirSync(dstDir, { recursive: true, mode: 0o700 });
        for (const entry of readdirSync(srcDir)) {
          if (entry === 'alternates' && srcDir.endsWith(join('objects', 'info'))) {
            throw new ConnectorHttpError(
              'UNSAFE_GIT_DIRECTORY',
              403,
              'Refusing git push: .git/objects/info/alternates redirects are forbidden.',
            );
          }
          const childSrc = join(srcDir, entry);
          const childDst = join(dstDir, entry);
          const childStat = lstatSync(childSrc, { throwIfNoEntry: false });
          if (!childStat) continue;
          if (childStat.isSymbolicLink()) {
            throw new ConnectorHttpError(
              'UNSAFE_GIT_DIRECTORY',
              403,
              'Refusing git push: symlink detected inside repository .git directory.',
            );
          }
          if (childStat.isDirectory()) {
            copySafeTreeNoFollow(childSrc, childDst, depth + 1);
          } else if (childStat.isFile()) {
            copySafeFileNoFollow(childSrc, childDst);
          }
        }
      };

      for (const topFile of ['HEAD', 'packed-refs']) {
        const src = join(dotGitPath, topFile);
        const st = lstatSync(src, { throwIfNoEntry: false });
        if (!st) continue;
        if (st.isSymbolicLink() || !st.isFile()) {
          throw new ConnectorHttpError(
            'UNSAFE_GIT_DIRECTORY',
            403,
            `Refusing git push: invalid .git/${topFile} entry.`,
          );
        }
        copySafeFileNoFollow(src, join(stagedGitDir, topFile));
      }
      copySafeTreeNoFollow(join(dotGitPath, 'refs'), join(stagedGitDir, 'refs'));
      copySafeTreeNoFollow(join(dotGitPath, 'objects'), join(stagedGitDir, 'objects'));
      writeFileSync(
        join(stagedGitDir, 'config'),
        '[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = true\n',
        { mode: 0o600 },
      );

      const isWin = process.platform === 'win32';
      const askPassScript = join(askPassDir, isWin ? 'askpass.cmd' : 'askpass.sh');
      if (isWin) {
        writeFileSync(
          askPassScript,
          '@echo off\r\nif "%~1"=="Username" (echo x-access-token) else (echo %HI0_GIT_EPHEMERAL_TOKEN%)\r\n',
          { mode: 0o700 },
        );
      } else {
        writeFileSync(
          askPassScript,
          '#!/bin/sh\ncase "$1" in\n  *Username*|*username*) printf "%s\\n" "x-access-token" ;;\n  *) printf "%s\\n" "$HI0_GIT_EPHEMERAL_TOKEN" ;;\nesac\n',
          { mode: 0o700 },
        );
        chmodSync(askPassScript, 0o700);
      }

      const allowLoopbackHttp =
        /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(this.gitRemoteBase);

      const args = [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.sshCommand=false',
        '-c',
        'core.askPass=',
        '-c',
        'protocol.allow=never',
        '-c',
        'protocol.https.allow=always',
        ...(allowLoopbackHttp ? ['-c', 'protocol.http.allow=always'] : []),
        '-c',
        'credential.helper=',
        '-c',
        'http.proxy=',
        '-c',
        'https.proxy=',
        '-c',
        'http.extraHeader=',
        '-c',
        'http.cookieFile=',
        '-c',
        `user.name=${author.name}`,
        '-c',
        `user.email=${author.email}`,
        'push',
        '--no-verify',
        ...(input.force ? ['--force-with-lease'] : []),
        remoteUrl,
        `HEAD:refs/heads/${branch}`,
      ];

      const execRes = await this.gitExecImpl({
        cwd: askPassDir,
        args,
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin',
          HOME: askPassDir,
          TMPDIR: askPassDir,
          LANG: process.env.LANG ?? 'C.UTF-8',
          GIT_DIR: stagedGitDir,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_TERMINAL_PROMPT: '0',
          GIT_ASKPASS: askPassScript,
          SSH_ASKPASS: askPassScript,
          HI0_GIT_EPHEMERAL_TOKEN: token,
        },
        signal: input.signal,
      });

      const scrubbedOut = redactSecretText(
        `${execRes.stdout}\n${execRes.stderr}`.trim(),
      );

      if (execRes.exitCode !== 0) {
        throw new ConnectorHttpError(
          'GIT_PUSH_FAILED',
          502,
          `git push failed (exit ${execRes.exitCode}): ${scrubbedOut || 'unknown error'}`,
        );
      }

      return {
        ok: true,
        repo: fullName,
        branch,
        gitAuthor: author,
        output: scrubbedOut,
      };
    } finally {
      try {
        rmSync(askPassDir, { recursive: true, force: true });
      } catch {
        // Ignore temp cleanup failure
      }
    }
  }

  buildToolDefinitions(): ConnectorToolDefinition[] {
    return [
      {
        name: 'github_list_prs',
        connector: 'github',
        title: 'List GitHub Pull Requests',
        description:
          'List open or closed pull requests on an allowlisted GitHub repository using the <slug>[bot] installation identity.',
        keywords: ['github', 'pr', 'pull', 'request', 'list', 'review', 'bot'],
        writes: false,
        idempotent: true,
        inputSchema: {
          type: 'object',
          properties: {
            repo: { type: 'string', description: 'Allowlisted repository in "owner/repo" format.' },
            state: {
              type: 'string',
              enum: ['open', 'closed', 'all'],
              description: 'Pull request state filter (default "open").',
            },
            limit: { type: 'number', description: 'Max PRs to return (1-50, default 20).' },
          },
          required: ['repo'],
          additionalProperties: false,
        },
        execute: async (args, ctx) => {
          const repo = typeof args.repo === 'string' ? args.repo : '';
          const state =
            args.state === 'closed' || args.state === 'all' ? args.state : 'open';
          const limit =
            typeof args.limit === 'number' && Number.isFinite(args.limit)
              ? Math.max(1, Math.min(50, Math.floor(args.limit)))
              : 20;
          const { data } = await this.githubRepoFetch(
            repo,
            `/pulls?state=${encodeURIComponent(state)}&per_page=${limit}`,
            { signal: ctx.signal },
          );
          const list = Array.isArray(data) ? data : [];
          return list
            .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
            .map((pr) => ({
              number: pr.number,
              title: pr.title,
              state: pr.state,
              draft: Boolean(pr.draft),
              htmlUrl: pr.html_url,
              user:
                pr.user && typeof pr.user === 'object'
                  ? (pr.user as Record<string, unknown>).login
                  : null,
              head:
                pr.head && typeof pr.head === 'object'
                  ? (pr.head as Record<string, unknown>).ref
                  : null,
              base:
                pr.base && typeof pr.base === 'object'
                  ? (pr.base as Record<string, unknown>).ref
                  : null,
            }));
        },
      },
      {
        name: 'github_get_issue',
        connector: 'github',
        title: 'Get GitHub Issue or PR Details',
        description:
          'Fetch a single GitHub issue or pull request by number from an allowlisted repository.',
        keywords: ['github', 'issue', 'bug', 'ticket', 'read', 'get', 'details'],
        writes: false,
        idempotent: true,
        inputSchema: {
          type: 'object',
          properties: {
            repo: { type: 'string', description: 'Allowlisted repository in "owner/repo" format.' },
            issueNumber: { type: 'number', description: 'Issue or pull request number.' },
          },
          required: ['repo', 'issueNumber'],
          additionalProperties: false,
        },
        execute: async (args, ctx) => {
          const repo = typeof args.repo === 'string' ? args.repo : '';
          const issueNumber = Number(args.issueNumber);
          if (!Number.isInteger(issueNumber) || issueNumber <= 0) {
            throw new ConnectorHttpError('INVALID_ISSUE_NUMBER', 400, 'Valid issueNumber is required.');
          }
          const { data } = await this.githubRepoFetch(repo, `/issues/${issueNumber}`, {
            signal: ctx.signal,
          });
          const obj = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
          return {
            number: obj.number,
            title: obj.title,
            state: obj.state,
            body: obj.body ?? '',
            htmlUrl: obj.html_url ?? null,
            author:
              obj.user && typeof obj.user === 'object'
                ? (obj.user as Record<string, unknown>).login
                : null,
            labels: Array.isArray(obj.labels)
              ? obj.labels.map((l) =>
                  typeof l === 'string'
                    ? l
                    : l && typeof l === 'object'
                      ? (l as Record<string, unknown>).name
                      : null,
                )
              : [],
          };
        },
      },
      {
        name: 'github_create_pull_request',
        connector: 'github',
        title: 'Create GitHub Pull Request as [bot] (Approval Gated)',
        description:
          'Open a pull request authored by <slug>[bot] via POST /repos/{owner}/{repo}/pulls using a 1-hour repo-scoped ghs_ installation token. Enforces repository allowlist and SHA-256 argument-hash human approval in Needs You.',
        keywords: [
          'github',
          'create',
          'open',
          'pull',
          'request',
          'pr',
          'bot',
          'approval',
          'branch',
        ],
        writes: true,
        idempotent: false,
        alwaysRequireApproval: true,
        defaultApprovalPolicy: 'needs_approval',
        validateBeforeApproval: (args) => {
          const rawRepo =
            typeof args.owner === 'string' &&
            args.owner.trim() &&
            typeof args.repo === 'string' &&
            !args.repo.includes('/')
              ? `${args.owner.trim()}/${args.repo.trim()}`
              : typeof args.repo === 'string'
                ? args.repo
                : '';
          this.assertRepoAllowlisted(rawRepo);
        },
        summarizeCall: (args) => {
          const repoLabel =
            typeof args.owner === 'string' &&
            args.owner.trim() &&
            typeof args.repo === 'string' &&
            !args.repo.includes('/')
              ? `${args.owner.trim()}/${args.repo.trim()}`
              : String(args.repo ?? '');
          return `Open PR on ${repoLabel}: "${String(args.title ?? '')}" (${String(args.head ?? '')} -> ${String(args.base ?? '')})`;
        },
        inputSchema: {
          type: 'object',
          properties: {
            repo: {
              type: 'string',
              description:
                'Allowlisted repository in "owner/repo" format (or short repo name when owner is also provided).',
            },
            owner: {
              type: 'string',
              description: 'Optional repository owner when repo is a short repository name.',
            },
            title: { type: 'string', description: 'Pull request title.' },
            head: { type: 'string', description: 'Source branch name (e.g. "hi0/fix-42").' },
            base: { type: 'string', description: 'Target base branch name (e.g. "main").' },
            body: { type: 'string', description: 'Markdown pull request description.' },
            draft: { type: 'boolean', description: 'Create as draft pull request.' },
          },
          required: ['repo', 'title', 'head', 'base'],
          additionalProperties: false,
        },
        execute: async (args, ctx) => {
          const repo =
            typeof args.owner === 'string' &&
            args.owner.trim() &&
            typeof args.repo === 'string' &&
            !args.repo.includes('/')
              ? `${args.owner.trim()}/${args.repo.trim()}`
              : typeof args.repo === 'string'
                ? args.repo
                : '';
          const title = typeof args.title === 'string' ? args.title.trim() : '';
          const head = typeof args.head === 'string' ? args.head.trim() : '';
          const base = typeof args.base === 'string' ? args.base.trim() : '';
          if (!title || !head || !base) {
            throw new ConnectorHttpError(
              'INVALID_PR_INPUT',
              400,
              'title, head, and base are required to create a pull request.',
            );
          }
          const { data } = await this.githubRepoFetch(repo, '/pulls', {
            method: 'POST',
            body: {
              title,
              head,
              base,
              ...(typeof args.body === 'string' ? { body: args.body } : {}),
              ...(typeof args.draft === 'boolean' ? { draft: args.draft } : {}),
            },
            signal: ctx.signal,
          });
          const obj = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
          return {
            number: obj.number,
            title: obj.title,
            state: obj.state,
            htmlUrl: obj.html_url ?? null,
            head,
            base,
            authorIdentity: this.vault.getPublicSnapshot().github.identityLabel,
          };
        },
      },
      {
        name: 'github_git_push',
        connector: 'github',
        title: 'Push Workspace Branch to GitHub (Approval Gated)',
        description:
          'Approval-gated host-side Git branch push to an allowlisted GitHub repository as <slug>[bot] before opening a pull request.',
        keywords: ['github', 'git', 'push', 'branch', 'approval', 'bot', 'remote'],
        writes: true,
        idempotent: false,
        alwaysRequireApproval: true,
        defaultApprovalPolicy: 'needs_approval',
        validateBeforeApproval: (args) => {
          const repo = typeof args.repo === 'string' ? args.repo : '';
          this.assertRepoAllowlisted(repo);
        },
        summarizeCall: (args) =>
          `Push branch "${String(args.branch ?? '')}" to ${String(args.repo ?? '')}${args.force ? ' (force-with-lease)' : ''}`,
        inputSchema: {
          type: 'object',
          properties: {
            repo: { type: 'string', description: 'Allowlisted repository in "owner/repo" format.' },
            branch: { type: 'string', description: 'Target remote branch name (e.g. "hi0/fix-42").' },
            cwd: {
              type: 'string',
              description: 'Optional workspace subdirectory path (e.g. "/workspace/gh-acme-webapp-42").',
            },
            force: {
              type: 'boolean',
              description: 'Use --force-with-lease.',
            },
          },
          required: ['repo', 'branch'],
          additionalProperties: false,
        },
        execute: async (args, ctx) => {
          return await this.pushBranchFromWorkspace({
            repo: typeof args.repo === 'string' ? args.repo : '',
            branch: typeof args.branch === 'string' ? args.branch : '',
            ...(typeof args.cwd === 'string' ? { cwd: args.cwd } : {}),
            ...(typeof args.force === 'boolean' ? { force: args.force } : {}),
            signal: ctx.signal,
          });
        },
      },
      {
        name: 'github_comment_issue',
        connector: 'github',
        title: 'Comment on GitHub Issue or PR as [bot]',
        description:
          'Post a Markdown comment authored by <slug>[bot] on an allowlisted GitHub issue or pull request.',
        keywords: ['github', 'comment', 'reply', 'issue', 'pr', 'pull', 'request', 'bot'],
        writes: true,
        idempotent: false,
        summarizeCall: (args) =>
          `Comment on ${String(args.repo ?? '')}#${String(args.issueNumber ?? '')}`,
        inputSchema: {
          type: 'object',
          properties: {
            repo: { type: 'string', description: 'Allowlisted repository in "owner/repo" format.' },
            issueNumber: { type: 'number', description: 'Issue or pull request number.' },
            body: { type: 'string', description: 'Comment Markdown body.' },
          },
          required: ['repo', 'issueNumber', 'body'],
          additionalProperties: false,
        },
        execute: async (args, ctx) => {
          const repo = typeof args.repo === 'string' ? args.repo : '';
          const issueNumber = Number(args.issueNumber);
          const body = typeof args.body === 'string' ? args.body.trim() : '';
          if (!Number.isInteger(issueNumber) || issueNumber <= 0 || !body) {
            throw new ConnectorHttpError(
              'INVALID_COMMENT_INPUT',
              400,
              'Valid issueNumber and non-empty body are required.',
            );
          }
          const { data } = await this.githubRepoFetch(repo, `/issues/${issueNumber}/comments`, {
            method: 'POST',
            body: { body },
            signal: ctx.signal,
          });
          const obj = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
          return {
            id: obj.id,
            htmlUrl: obj.html_url ?? null,
            authorIdentity: this.vault.getPublicSnapshot().github.identityLabel,
          };
        },
      },
      {
        name: 'github_merge_pr',
        connector: 'github',
        title: 'Merge GitHub Pull Request (Approval Gated)',
        description:
          'Merge an approved pull request on an allowlisted GitHub repository. Bound to SHA-256 argument-hash human approval in Needs You by default.',
        keywords: ['github', 'merge', 'pr', 'pull', 'request', 'squash', 'rebase', 'land'],
        writes: true,
        idempotent: false,
        summarizeCall: (args) =>
          `Merge PR ${String(args.repo ?? '')}#${String(args.pullNumber ?? '')} (${String(args.mergeMethod ?? 'squash')})`,
        inputSchema: {
          type: 'object',
          properties: {
            repo: { type: 'string', description: 'Allowlisted repository in "owner/repo" format.' },
            pullNumber: { type: 'number', description: 'Pull request number to merge.' },
            mergeMethod: {
              type: 'string',
              enum: ['merge', 'squash', 'rebase'],
              description: 'Merge strategy (default "squash").',
            },
            commitTitle: { type: 'string', description: 'Optional merge commit title.' },
          },
          required: ['repo', 'pullNumber'],
          additionalProperties: false,
        },
        execute: async (args, ctx) => {
          const repo = typeof args.repo === 'string' ? args.repo : '';
          const pullNumber = Number(args.pullNumber);
          if (!Number.isInteger(pullNumber) || pullNumber <= 0) {
            throw new ConnectorHttpError('INVALID_PR_NUMBER', 400, 'Valid pullNumber is required.');
          }
          const mergeMethod =
            args.mergeMethod === 'merge' || args.mergeMethod === 'rebase'
              ? args.mergeMethod
              : 'squash';
          const { data } = await this.githubRepoFetch(repo, `/pulls/${pullNumber}/merge`, {
            method: 'PUT',
            body: {
              merge_method: mergeMethod,
              ...(typeof args.commitTitle === 'string' && args.commitTitle.trim()
                ? { commit_title: args.commitTitle.trim() }
                : {}),
            },
            signal: ctx.signal,
          });
          const obj = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
          return {
            merged: Boolean(obj.merged),
            sha: obj.sha ?? null,
            message: obj.message ?? null,
          };
        },
      },
      {
        name: 'github_push_branch',
        connector: 'github',
        title: 'Push Workspace Branch to GitHub as [bot]',
        description:
          'Push the current workspace Git HEAD to a branch on an allowlisted GitHub repository using host-side short-lived HTTPS installation auth without writing tokens into /workspace/.git/config.',
        keywords: ['github', 'git', 'push', 'branch', 'commit', 'remote', 'bot'],
        writes: true,
        idempotent: false,
        summarizeCall: (args) =>
          `Push branch "${String(args.branch ?? '')}" to ${String(args.repo ?? '')}${args.force ? ' (force-with-lease)' : ''}`,
        inputSchema: {
          type: 'object',
          properties: {
            repo: { type: 'string', description: 'Allowlisted repository in "owner/repo" format.' },
            branch: { type: 'string', description: 'Target remote branch name (e.g. "hi0/fix-123").' },
            cwd: {
              type: 'string',
              description: 'Optional workspace subdirectory path (e.g. "/workspace/repo").',
            },
            force: {
              type: 'boolean',
              description: 'Use --force-with-lease (always triggers Needs You approval).',
            },
          },
          required: ['repo', 'branch'],
          additionalProperties: false,
        },
        execute: async (args, ctx) => {
          return await this.pushBranchFromWorkspace({
            repo: typeof args.repo === 'string' ? args.repo : '',
            branch: typeof args.branch === 'string' ? args.branch : '',
            ...(typeof args.cwd === 'string' ? { cwd: args.cwd } : {}),
            ...(typeof args.force === 'boolean' ? { force: args.force } : {}),
            signal: ctx.signal,
          });
        },
      },
    ];
  }

  disconnect(): GitHubConnectorPublicStatus {
    this.stopPoller();
    this.tokenCache.clear();
    this.etagByEndpoint.clear();
    this.seenNotificationIds.clear();
    return this.vault.disconnectGitHub();
  }

  close(): void {
    this.stopPoller();
    this.tokenCache.clear();
    this.pendingTickets.clear();
    this.pendingStates.clear();
    this.notificationListeners.clear();
  }
}
