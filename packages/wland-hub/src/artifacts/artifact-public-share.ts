import { createHmac, randomBytes } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { isIP } from 'node:net';
import { extname, join } from 'node:path';
import {
  classifyResolvedAddress,
  getBlockedLocalOrRebindHostnameReason,
  type DnsLookupFn,
} from '../egress-proxy.js';
import { proxyFetch } from '../proxy-fetch.js';
import { redactSecretText } from '../redaction.js';
import type { ResolvedAgentReference } from './artifact-reference.js';
import { ARTIFACT_PAGE_FILE, type ArtifactMeta, type ArtifactStore } from './artifact-store.js';
import { readConfiguredShareEndpointAsync, readPublicShareRecordAsync } from './artifact-public-share-async.js';

export interface ArtifactPublicShareRecord {
  slug: string;
  url: string;
  referenceUrl: string;
  version: number;
  endpoint: string;
  sharedAt: number;
  updatedAt: number;
}

export interface ArtifactPublicShareState {
  shared: boolean;
  slug: string | null;
  url: string | null;
  referenceUrl: string | null;
  sharedVersion: number | null;
  latestVersion: number;
  outdated: boolean;
  updatedAt: number | null;
  endpoint: string | null;
  configuredEndpoint: string | null;
  suggestedSlug: string;
}

export interface PendingPublicShareTakedown {
  artifactId: string;
  slug: string;
  endpoint: string;
  queuedAt: number;
  attempts: number;
  lastAttemptAt: number | null;
  lastError?: string;
}

export interface ArtifactPublicShareManagerOptions {
  store: ArtifactStore;
  getAgentReference: (id: string, version?: number) => ResolvedAgentReference | null;
  defaultEndpoint?: string | null;
  fetchImpl?: typeof fetch;
  /** Test-only DNS lookup override (never controllable from HTTP requests). */
  lookupImpl?: DnsLookupFn;
  /** Test-only escape hatch allowing loopback endpoints in unit tests (never controllable from HTTP requests). */
  allowLoopbackForTest?: boolean;
  publishTimeoutMs?: number;
  renameTimeoutMs?: number;
  unpublishTimeoutMs?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
}

export class ArtifactPublicShareError extends Error {
  readonly code: 'TIMEOUT' | 'UPSTREAM_TRANSPORT' | 'UPSTREAM_HTTP';
  readonly upstreamStatus?: number;

  constructor(
    code: 'TIMEOUT' | 'UPSTREAM_TRANSPORT' | 'UPSTREAM_HTTP',
    message: string,
    options?: { upstreamStatus?: number; cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'ArtifactPublicShareError';
    this.code = code;
    this.upstreamStatus = options?.upstreamStatus;
  }
}

const DEFAULT_PUBLIC_SHARE_ENDPOINT = 'https://hi0.app';
const DEFAULT_PUBLIC_SHARE_ORIGIN = new URL(DEFAULT_PUBLIC_SHARE_ENDPOINT).origin;
const DEFAULT_PUBLISH_TIMEOUT_MS = 30_000;
const DEFAULT_RENAME_TIMEOUT_MS = 10_000;
const DEFAULT_UNPUBLISH_TIMEOUT_MS = 5_000;
const DEFAULT_RETRY_BASE_DELAY_MS = 5_000;
const DEFAULT_RETRY_MAX_DELAY_MS = 60_000;

const OWNER_KEY_FILE = '.share-owner-key';
const SHARE_CONFIG_FILE = '.share-config.json';
const PENDING_TAKEDOWNS_FILE = '.pending-share-takedowns.json';
const PUBLIC_SHARE_RECORD_FILE = 'public-share.json';
const TEXT_EXTS = new Set([
  '.html',
  '.htm',
  '.js',
  '.mjs',
  '.cjs',
  '.css',
  '.json',
  '.md',
  '.txt',
  '.svg',
  '.csv',
  '.xml',
]);

function resolvePositiveMs(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function sanitizeTakedownError(raw: unknown): string {
  const msg = raw instanceof Error ? raw.message : typeof raw === 'string' ? raw : String(raw);
  const cleaned = redactSecretText(msg).replace(/\s+/g, ' ').trim();
  return cleaned.length > 300 ? `${cleaned.slice(0, 299)}…` : cleaned || 'Unknown error';
}

interface ValidatedShareEndpoint {
  ok: true;
  endpoint: string;
  origin: string;
  hostname: string;
}

interface InvalidShareEndpoint {
  ok: false;
  error: string;
}

function validateShareEndpoint(
  raw: string | null | undefined,
  options?: { allowLoopbackForTest?: boolean },
): ValidatedShareEndpoint | InvalidShareEndpoint {
  const trimmed = (raw ?? '').trim().replace(/\/+$/, '');
  if (!trimmed) {
    return { ok: false, error: 'Share server URL is required.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Invalid share server URL. Must be a valid https:// URL.' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'Invalid share server URL. Must start with https://.' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Invalid share server URL. Embedded credentials are not allowed.' };
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!hostname) {
    return { ok: false, error: 'Invalid share server URL. Hostname is required.' };
  }
  if (isIP(hostname) !== 0) {
    const ipCheck = classifyResolvedAddress(hostname, {
      allowLoopbackForTest: options?.allowLoopbackForTest,
    });
    if (!ipCheck.allowed) {
      return { ok: false, error: `Blocked share server host: ${ipCheck.reason}.` };
    }
  } else {
    const blockedReason = getBlockedLocalOrRebindHostnameReason(hostname);
    if (
      blockedReason &&
      !(options?.allowLoopbackForTest && (hostname === 'localhost' || hostname.endsWith('.localhost')))
    ) {
      return { ok: false, error: `Blocked share server host: ${blockedReason} (${hostname}).` };
    }
  }
  return {
    ok: true,
    endpoint: `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`,
    origin: parsed.origin,
    hostname,
  };
}

function normalizeShareEndpoint(
  raw: string | null | undefined,
  options?: { allowLoopbackForTest?: boolean },
): string | null {
  const res = validateShareEndpoint(raw, options);
  return res.ok ? res.endpoint : null;
}

function validateHttpsShareUrl(raw: unknown, fieldName: string): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error(`Share server returned an invalid ${fieldName}. Must use https://.`);
  }
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error(`Share server returned an invalid ${fieldName}. Must use https://.`);
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new Error(`Share server returned an invalid ${fieldName}. Must use https://.`);
  }
  return parsed.toString();
}

function buildSuggestedSlug(title: string, artifactId: string): string {
  const ascii = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 26)
    .replace(/-+$/g, '');
  const tail = artifactId
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 6)
    .padEnd(6, '0');
  const candidate = ascii ? `${ascii}-${tail}` : `work-${tail}`;
  return candidate.length >= 6 ? candidate : `hi0-${tail}`;
}

/**
 * Manages public web sharing of Hi0 Artifacts to a Cloudflare Workers edge (`@hi0/share-worker`).
 * Zero account signup required: generates a per-device local owner secret (`0600`) to authenticate
 * in-place version updates, custom subdomain renames, and one-click takedowns.
 */
export class ArtifactPublicShareManager {
  private readonly store: ArtifactStore;
  private readonly getAgentReference: (id: string, version?: number) => ResolvedAgentReference | null;
  private readonly defaultEndpoint: string | null;
  private readonly fetchImpl: typeof fetch;
  private readonly hasCustomFetch: boolean;
  private readonly lookupImpl?: DnsLookupFn;
  private readonly allowLoopbackForTest: boolean;
  private readonly publishTimeoutMs: number;
  private readonly renameTimeoutMs: number;
  private readonly unpublishTimeoutMs: number;
  private readonly retryBaseDelayMs: number;
  private readonly retryMaxDelayMs: number;
  private readonly closeAbortController = new AbortController();
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private drainPromise: Promise<{ drained: number; remaining: number }> | null = null;
  private consecutiveFailedDrains = 0;
  private closed = false;

  constructor(options: ArtifactPublicShareManagerOptions) {
    this.store = options.store;
    this.getAgentReference = options.getAgentReference;
    this.allowLoopbackForTest = Boolean(options.allowLoopbackForTest);
    this.defaultEndpoint = normalizeShareEndpoint(
      options.defaultEndpoint !== undefined
        ? options.defaultEndpoint
        : (process.env.HI0_SHARE_ENDPOINT ?? DEFAULT_PUBLIC_SHARE_ENDPOINT),
      { allowLoopbackForTest: this.allowLoopbackForTest },
    );
    this.fetchImpl = options.fetchImpl ?? proxyFetch;
    this.hasCustomFetch = Boolean(options.fetchImpl);
    this.lookupImpl = options.lookupImpl;
    this.publishTimeoutMs = resolvePositiveMs(options.publishTimeoutMs, DEFAULT_PUBLISH_TIMEOUT_MS);
    this.renameTimeoutMs = resolvePositiveMs(options.renameTimeoutMs, DEFAULT_RENAME_TIMEOUT_MS);
    this.unpublishTimeoutMs = resolvePositiveMs(options.unpublishTimeoutMs, DEFAULT_UNPUBLISH_TIMEOUT_MS);
    this.retryBaseDelayMs = resolvePositiveMs(options.retryBaseDelayMs, DEFAULT_RETRY_BASE_DELAY_MS);
    this.retryMaxDelayMs = Math.max(
      this.retryBaseDelayMs,
      resolvePositiveMs(options.retryMaxDelayMs, DEFAULT_RETRY_MAX_DELAY_MS),
    );

    if (this.readPendingTakedowns().length > 0) {
      this.scheduleRetry();
    }
  }

  private async fetchWithTimeout(
    url: string,
    init: RequestInit,
    timeoutMs: number,
    extraSignal?: AbortSignal,
  ): Promise<Response> {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = extraSignal ? AbortSignal.any([timeoutSignal, extraSignal]) : timeoutSignal;

    let onAbort: (() => void) | null = null;
    try {
      const fetchPromise = this.fetchImpl(url, { ...init, signal });
      void fetchPromise.catch(() => undefined);

      return await Promise.race([
        fetchPromise,
        new Promise<never>((_, reject) => {
          if (signal.aborted) {
            reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
            return;
          }
          onAbort = () => {
            reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
          };
          signal.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
    } catch (err) {
      if (extraSignal?.aborted && !timeoutSignal.aborted) {
        throw new ArtifactPublicShareError(
          'UPSTREAM_TRANSPORT',
          'Public share request aborted during shutdown.',
          { cause: err },
        );
      }
      const isTimeout =
        timeoutSignal.aborted ||
        (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError'));
      if (isTimeout) {
        throw new ArtifactPublicShareError(
          'TIMEOUT',
          `Public share request timed out after ${timeoutMs}ms.`,
          { cause: err },
        );
      }
      throw new ArtifactPublicShareError(
        'UPSTREAM_TRANSPORT',
        err instanceof Error ? err.message : String(err),
        { cause: err },
      );
    } finally {
      if (onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    }
  }

  private getPendingTakedownsPath(): string | null {
    const root = this.store.getArtifactsRootDir();
    return root ? join(root, PENDING_TAKEDOWNS_FILE) : null;
  }

  private readPendingTakedowns(): PendingPublicShareTakedown[] {
    const journalPath = this.getPendingTakedownsPath();
    if (!journalPath || !existsSync(journalPath)) return [];
    try {
      const parsed = JSON.parse(readFileSync(journalPath, 'utf8')) as unknown;
      if (!Array.isArray(parsed)) return [];
      const out: PendingPublicShareTakedown[] = [];
      for (const item of parsed) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Partial<PendingPublicShareTakedown>;
        const endpoint = normalizeShareEndpoint(typeof rec.endpoint === 'string' ? rec.endpoint : null, {
          allowLoopbackForTest: this.allowLoopbackForTest,
        });
        if (typeof rec.slug !== 'string' || !rec.slug.trim() || !endpoint) continue;
        out.push({
          artifactId: typeof rec.artifactId === 'string' ? rec.artifactId : '',
          slug: rec.slug.trim(),
          endpoint,
          queuedAt: typeof rec.queuedAt === 'number' && Number.isFinite(rec.queuedAt) ? rec.queuedAt : Date.now(),
          attempts: typeof rec.attempts === 'number' && Number.isFinite(rec.attempts) && rec.attempts >= 0 ? rec.attempts : 0,
          lastAttemptAt:
            typeof rec.lastAttemptAt === 'number' && Number.isFinite(rec.lastAttemptAt)
              ? rec.lastAttemptAt
              : null,
          ...(typeof rec.lastError === 'string' && rec.lastError ? { lastError: rec.lastError } : {}),
        });
      }
      return out;
    } catch {
      return [];
    }
  }

  private writePendingTakedowns(entries: PendingPublicShareTakedown[]): void {
    const root = this.store.getArtifactsRootDir();
    if (!root) return;
    const journalPath = join(root, PENDING_TAKEDOWNS_FILE);
    if (entries.length === 0) {
      rmSync(journalPath, { force: true });
      return;
    }
    mkdirSync(root, { recursive: true });
    const tmpPath = join(root, `${PENDING_TAKEDOWNS_FILE}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`);
    const payload = `${JSON.stringify(entries, null, 2)}\n`;
    writeFileSync(tmpPath, payload, { mode: 0o600 });
    try {
      chmodSync(tmpPath, 0o600);
    } catch {
      // Ignore on filesystems that do not support POSIX chmod
    }
    renameSync(tmpPath, journalPath);
  }

  private enqueuePendingTakedown(input: {
    artifactId: string;
    slug: string;
    endpoint: string;
    lastError?: string;
  }): PendingPublicShareTakedown {
    const now = Date.now();
    const entries = this.readPendingTakedowns();
    const idx = entries.findIndex(
      (e) => e.endpoint === input.endpoint && e.slug === input.slug,
    );
    const sanitizedErr = input.lastError ? sanitizeTakedownError(input.lastError) : undefined;
    let saved: PendingPublicShareTakedown;
    if (idx >= 0) {
      const prev = entries[idx]!;
      saved = {
        ...prev,
        artifactId: input.artifactId || prev.artifactId,
        attempts: prev.attempts + 1,
        lastAttemptAt: now,
        ...(sanitizedErr ? { lastError: sanitizedErr } : {}),
      };
      entries[idx] = saved;
    } else {
      saved = {
        artifactId: input.artifactId,
        slug: input.slug,
        endpoint: input.endpoint,
        queuedAt: now,
        attempts: 1,
        lastAttemptAt: now,
        ...(sanitizedErr ? { lastError: sanitizedErr } : {}),
      };
      entries.push(saved);
    }
    this.writePendingTakedowns(entries);
    this.scheduleRetry();
    return saved;
  }

  private removePendingTakedown(endpoint: string, slug: string): void {
    const entries = this.readPendingTakedowns();
    const filtered = entries.filter(
      (e) => !(e.endpoint === endpoint && e.slug === slug),
    );
    if (filtered.length !== entries.length) {
      this.writePendingTakedowns(filtered);
    }
  }

  private updatePendingTakedownFailure(endpoint: string, slug: string, lastError: string): void {
    const entries = this.readPendingTakedowns();
    const idx = entries.findIndex((e) => e.endpoint === endpoint && e.slug === slug);
    if (idx < 0) return;
    const prev = entries[idx]!;
    entries[idx] = {
      ...prev,
      attempts: prev.attempts + 1,
      lastAttemptAt: Date.now(),
      lastError: sanitizeTakedownError(lastError),
    };
    this.writePendingTakedowns(entries);
  }

  private clearRetryTimer(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private scheduleRetry(): void {
    if (this.closed || this.retryTimer !== null) return;
    const exponent = Math.min(this.consecutiveFailedDrains, 6);
    const delayMs = Math.min(this.retryBaseDelayMs * 2 ** exponent, this.retryMaxDelayMs);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.drainPendingTakedowns().catch(() => undefined);
    }, delayMs);
    this.retryTimer.unref?.();
  }

  private triggerBackgroundDrain(): void {
    if (this.closed) return;
    if (this.readPendingTakedowns().length === 0) return;
    void this.drainPendingTakedowns().catch(() => undefined);
  }

  listPendingTakedowns(): PendingPublicShareTakedown[] {
    return this.readPendingTakedowns();
  }

  async drainPendingTakedowns(): Promise<{ drained: number; remaining: number }> {
    if (this.closed) {
      return { drained: 0, remaining: this.readPendingTakedowns().length };
    }
    if (this.drainPromise) {
      return this.drainPromise;
    }

    const task = (async () => {
      const snapshot = this.readPendingTakedowns();
      if (snapshot.length === 0) {
        this.consecutiveFailedDrains = 0;
        this.clearRetryTimer();
        return { drained: 0, remaining: 0 };
      }

      let drained = 0;

      for (const entry of snapshot) {
        if (this.closed) break;
        try {
          const safeEndpoint = await this.assertSafeShareTarget(entry.endpoint);
          const ownerKey = this.getOwnerKeyForEndpoint(safeEndpoint);
          const res = await this.fetchWithTimeout(
            `${safeEndpoint}/api/v1/shares/${encodeURIComponent(entry.slug)}`,
            {
              method: 'DELETE',
              redirect: 'error',
              headers: { 'x-hi0-owner-key': ownerKey },
            },
            this.unpublishTimeoutMs,
            this.closeAbortController.signal,
          );
          if (res.ok || res.status === 404 || res.status === 410) {
            this.removePendingTakedown(entry.endpoint, entry.slug);
            drained += 1;
          } else {
            const body = (await res.json().catch(() => null)) as { error?: string } | null;
            this.updatePendingTakedownFailure(
              entry.endpoint,
              entry.slug,
              body?.error || `Failed to unpublish share (HTTP ${res.status}).`,
            );
          }
        } catch (err) {
          if (this.closed) break;
          this.updatePendingTakedownFailure(
            entry.endpoint,
            entry.slug,
            err instanceof Error ? err.message : String(err),
          );
        }
      }

      const remaining = this.readPendingTakedowns().length;
      if (remaining === 0) {
        this.consecutiveFailedDrains = 0;
        this.clearRetryTimer();
      } else if (!this.closed) {
        this.consecutiveFailedDrains = drained > 0 ? 0 : this.consecutiveFailedDrains + 1;
        this.scheduleRetry();
      }
      return { drained, remaining };
    })().finally(() => {
      this.drainPromise = null;
    });

    this.drainPromise = task;
    return task;
  }

  close(): void {
    this.closed = true;
    this.clearRetryTimer();
    if (!this.closeAbortController.signal.aborted) {
      this.closeAbortController.abort(new Error('ArtifactPublicShareManager closed'));
    }
  }

  private getOrCreateOwnerKey(): string {
    const hostRoot = this.store.getHostArtifactStateDir();
    if (!hostRoot) {
      throw new Error('Artifact host state directory is unavailable.');
    }
    mkdirSync(hostRoot, { recursive: true, mode: 0o700 });
    try {
      if (process.platform !== 'win32') chmodSync(hostRoot, 0o700);
    } catch {
      // Non-fatal
    }
    // Never trust or retain a legacy owner key under <spaceDir>/.hi0/artifacts/
    const legacyRoot = this.store.getArtifactsRootDir();
    if (legacyRoot) {
      const legacyKeyPath = join(legacyRoot, OWNER_KEY_FILE);
      if (existsSync(legacyKeyPath)) {
        try {
          rmSync(legacyKeyPath, { force: true });
        } catch {
          // Non-fatal
        }
      }
    }
    const keyPath = join(hostRoot, OWNER_KEY_FILE);
    if (existsSync(keyPath)) {
      const existing = readFileSync(keyPath, 'utf8').trim();
      if (existing.length >= 32) return existing;
    }
    const fresh = randomBytes(32).toString('hex');
    writeFileSync(keyPath, `${fresh}\n`, { mode: 0o600 });
    try {
      if (process.platform !== 'win32') chmodSync(keyPath, 0o600);
    } catch {
      // Non-fatal
    }
    return fresh;
  }

  private getOwnerKeyForEndpoint(endpoint: string): string {
    const rootKey = this.getOrCreateOwnerKey();
    const origin = new URL(endpoint).origin;
    if (origin === DEFAULT_PUBLIC_SHARE_ORIGIN) {
      return rootKey;
    }
    return createHmac('sha256', rootKey)
      .update(`hi0-public-share-owner-key:v1:${origin}`)
      .digest('hex');
  }

  private async assertSafeShareTarget(rawEndpoint: string): Promise<string> {
    const validated = validateShareEndpoint(rawEndpoint, {
      allowLoopbackForTest: this.allowLoopbackForTest,
    });
    if (!validated.ok) {
      throw new Error(validated.error);
    }
    if (isIP(validated.hostname) === 0 && (!this.hasCustomFetch || this.lookupImpl)) {
      let answers: Array<{ address: string; family: number }>;
      try {
        answers = this.lookupImpl
          ? await this.lookupImpl(validated.hostname)
          : await dnsLookup(validated.hostname, { all: true, verbatim: true });
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(`Failed to resolve share server host (${validated.hostname}): ${detail}`);
      }
      if (!answers || answers.length === 0) {
        throw new Error(`Failed to resolve share server host (${validated.hostname}): no DNS records.`);
      }
      for (const ans of answers) {
        const check = classifyResolvedAddress(ans.address, {
          allowLoopbackForTest: this.allowLoopbackForTest,
        });
        if (!check.allowed) {
          throw new Error(`Blocked share server target (${validated.hostname}): ${check.reason}.`);
        }
      }
    }
    return validated.endpoint;
  }

  getConfiguredEndpoint(): string | null {
    const root = this.store.getArtifactsRootDir();
    if (root) {
      const cfgPath = join(root, SHARE_CONFIG_FILE);
      if (existsSync(cfgPath)) {
        try {
          const parsed = JSON.parse(readFileSync(cfgPath, 'utf8')) as { endpoint?: unknown };
          const saved = normalizeShareEndpoint(
            typeof parsed.endpoint === 'string' ? parsed.endpoint : null,
            { allowLoopbackForTest: this.allowLoopbackForTest },
          );
          if (saved) return saved;
        } catch {
          // Fall back to default
        }
      }
    }
    return this.defaultEndpoint;
  }

  setConfiguredEndpoint(rawEndpoint: string | null): string | null {
    const root = this.store.getArtifactsRootDir();
    if (!root) return null;
    mkdirSync(root, { recursive: true });
    const cfgPath = join(root, SHARE_CONFIG_FILE);
    if (rawEndpoint === null || rawEndpoint.trim() === '') {
      rmSync(cfgPath, { force: true });
      return this.defaultEndpoint;
    }
    const validated = validateShareEndpoint(rawEndpoint, {
      allowLoopbackForTest: this.allowLoopbackForTest,
    });
    if (!validated.ok) {
      throw new Error(validated.error);
    }
    writeFileSync(cfgPath, `${JSON.stringify({ endpoint: validated.endpoint }, null, 2)}\n`, {
      mode: 0o600,
    });
    return validated.endpoint;
  }

  private readRecord(id: string): ArtifactPublicShareRecord | null {
    const dir = this.store.getArtifactDir(id);
    if (!dir) return null;
    const recPath = join(dir, PUBLIC_SHARE_RECORD_FILE);
    if (!existsSync(recPath)) return null;
    try {
      const parsed = JSON.parse(readFileSync(recPath, 'utf8')) as Partial<ArtifactPublicShareRecord>;
      if (
        typeof parsed.slug === 'string' &&
        typeof parsed.url === 'string' &&
        typeof parsed.endpoint === 'string'
      ) {
        return {
          slug: parsed.slug,
          url: parsed.url,
          referenceUrl:
            typeof parsed.referenceUrl === 'string'
              ? parsed.referenceUrl
              : `${parsed.url.replace(/\/+$/, '')}/agent.md`,
          version: typeof parsed.version === 'number' ? parsed.version : 1,
          endpoint: parsed.endpoint,
          sharedAt: typeof parsed.sharedAt === 'number' ? parsed.sharedAt : Date.now(),
          updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
        };
      }
    } catch {
      // Ignore malformed local record
    }
    return null;
  }

  private writeRecord(id: string, record: ArtifactPublicShareRecord): void {
    const dir = this.store.getArtifactDir(id);
    if (!dir) return;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, PUBLIC_SHARE_RECORD_FILE), `${JSON.stringify(record, null, 2)}\n`);
  }

  private removeRecord(id: string): void {
    const dir = this.store.getArtifactDir(id);
    if (!dir) return;
    rmSync(join(dir, PUBLIC_SHARE_RECORD_FILE), { force: true });
  }

  getState(id: string): ArtifactPublicShareState {
    const meta = this.store.get(id);
    const latest = meta ? this.store.getLatestVersion(meta) : null;
    const latestVersion = latest?.n ?? 0;
    const rec = this.readRecord(id);
    const configuredEndpoint = this.getConfiguredEndpoint();
    return {
      shared: Boolean(rec),
      slug: rec?.slug ?? null,
      url: rec?.url ?? null,
      referenceUrl: rec?.referenceUrl ?? null,
      sharedVersion: rec?.version ?? null,
      latestVersion,
      outdated: Boolean(rec && latestVersion > 0 && rec.version < latestVersion),
      updatedAt: rec?.updatedAt ?? null,
      endpoint: rec?.endpoint ?? configuredEndpoint,
      configuredEndpoint,
      suggestedSlug: buildSuggestedSlug(meta?.title ?? id, id),
    };
  }

  async getStateAsync(id: string, knownMeta?: ArtifactMeta): Promise<ArtifactPublicShareState> {
    const [meta, rec, configuredEndpoint] = await Promise.all([
      knownMeta !== undefined ? Promise.resolve(knownMeta) : this.store.getAsync(id),
      readPublicShareRecordAsync(this.store.getArtifactDir(id), PUBLIC_SHARE_RECORD_FILE),
      readConfiguredShareEndpointAsync(this.store.getArtifactsRootDir(), SHARE_CONFIG_FILE, this.defaultEndpoint, (raw) => normalizeShareEndpoint(raw, { allowLoopbackForTest: this.allowLoopbackForTest })),
    ]);
    const latestVersion = (meta ? this.store.getLatestVersion(meta) : null)?.n ?? 0;
    return {
      shared: Boolean(rec), slug: rec?.slug ?? null, url: rec?.url ?? null, referenceUrl: rec?.referenceUrl ?? null,
      sharedVersion: rec?.version ?? null, latestVersion,
      outdated: Boolean(rec && latestVersion > 0 && rec.version < latestVersion),
      updatedAt: rec?.updatedAt ?? null, endpoint: rec?.endpoint ?? configuredEndpoint, configuredEndpoint,
      suggestedSlug: buildSuggestedSlug(meta?.title ?? id, id),
    };
  }

  async publish(
    id: string,
    options?: { slug?: string; endpoint?: string; version?: number },
  ): Promise<ArtifactPublicShareState> {
    const meta = this.store.get(id);
    if (!meta) throw new Error('Artifact not found.');
    const ver = this.store.getVersion(meta, options?.version);
    if (!ver) throw new Error('Artifact version not found.');

    const rawExplicitEndpoint = options?.endpoint?.trim();
    let explicitEndpoint: string | null = null;
    if (rawExplicitEndpoint) {
      const validated = validateShareEndpoint(rawExplicitEndpoint, {
        allowLoopbackForTest: this.allowLoopbackForTest,
      });
      if (!validated.ok) {
        throw new Error(validated.error);
      }
      explicitEndpoint = validated.endpoint;
    }

    const existing = this.readRecord(id);
    const rawTargetEndpoint = explicitEndpoint ?? existing?.endpoint ?? this.getConfiguredEndpoint();
    if (!rawTargetEndpoint) {
      throw new Error('Public share server URL is not configured.');
    }

    const endpoint = await this.assertSafeShareTarget(rawTargetEndpoint);
    if (explicitEndpoint) {
      this.setConfiguredEndpoint(endpoint);
    }

    const ownerKey = this.getOwnerKeyForEndpoint(endpoint);
    const files: Array<{ path: string; encoding: 'utf8' | 'base64'; data: string }> = [];
    const allPaths = Array.from(new Set([ARTIFACT_PAGE_FILE, ...ver.files]));
    for (const relPath of allPaths) {
      if (relPath === 'agent.md') continue; // sent separately as scrubbed referenceMarkdown
      const readRes = this.store.readVersionFile(id, ver.n, relPath);
      if (!readRes.ok) continue;
      const ext = extname(relPath).toLowerCase();
      if (TEXT_EXTS.has(ext)) {
        files.push({
          path: relPath,
          encoding: 'utf8',
          data: readRes.data.toString('utf8'),
        });
      } else {
        files.push({
          path: relPath,
          encoding: 'base64',
          data: readRes.data.toString('base64'),
        });
      }
    }

    if (files.length === 0) {
      throw new Error('Artifact has no files to publish.');
    }

    const ref = this.getAgentReference(id, ver.n);
    const thumb = this.store.readThumbnail(id);
    const requestedSlug = options?.slug?.trim() || existing?.slug || undefined;

    const res = await this.fetchWithTimeout(
      `${endpoint}/api/v1/shares`,
      {
        method: 'POST',
        redirect: 'error',
        headers: {
          'content-type': 'application/json',
          'x-hi0-owner-key': ownerKey,
        },
        body: JSON.stringify({
          artifactId: meta.id,
          ...(requestedSlug ? { slug: requestedSlug } : {}),
          title: meta.title,
          description: meta.description ?? '',
          files,
          ...(ref?.markdown ? { referenceMarkdown: ref.markdown } : {}),
          ...(thumb?.data ? { thumbBase64: thumb.data.toString('base64') } : {}),
        }),
      },
      this.publishTimeoutMs,
    );

    const body = (await res.json().catch(() => null)) as {
      ok?: boolean;
      error?: string;
      slug?: string;
      url?: string;
      referenceUrl?: string;
      updatedAt?: number;
    } | null;

    if (!res.ok || !body?.ok || !body.slug || !body.url) {
      throw new ArtifactPublicShareError(
        'UPSTREAM_HTTP',
        body?.error || `Public share failed (HTTP ${res.status}).`,
        { upstreamStatus: res.status },
      );
    }

    const validatedUrl = validateHttpsShareUrl(body.url, 'url');
    const validatedReferenceUrl =
      typeof body.referenceUrl === 'string' && body.referenceUrl.trim()
        ? validateHttpsShareUrl(body.referenceUrl, 'referenceUrl')
        : `${validatedUrl.replace(/\/+$/, '')}/agent.md`;

    const now = Date.now();
    this.writeRecord(id, {
      slug: body.slug,
      url: validatedUrl,
      referenceUrl: validatedReferenceUrl,
      version: ver.n,
      endpoint,
      sharedAt: existing?.sharedAt ?? now,
      updatedAt: typeof body.updatedAt === 'number' ? body.updatedAt : now,
    });
    this.removePendingTakedown(endpoint, body.slug);
    this.triggerBackgroundDrain();
    return this.getState(id);
  }

  async rename(id: string, nextSlug: string): Promise<ArtifactPublicShareState> {
    const existing = this.readRecord(id);
    if (!existing) {
      throw new Error('Artifact is not currently published.');
    }
    const cleanSlug = nextSlug.trim().toLowerCase();
    if (!cleanSlug) throw new Error('Subdomain slug is required.');
    if (cleanSlug === existing.slug) return this.getState(id);

    const endpoint = await this.assertSafeShareTarget(existing.endpoint);
    const ownerKey = this.getOwnerKeyForEndpoint(endpoint);
    const res = await this.fetchWithTimeout(
      `${endpoint}/api/v1/shares/${encodeURIComponent(existing.slug)}`,
      {
        method: 'PATCH',
        redirect: 'error',
        headers: {
          'content-type': 'application/json',
          'x-hi0-owner-key': ownerKey,
        },
        body: JSON.stringify({ slug: cleanSlug }),
      },
      this.renameTimeoutMs,
    );
    const body = (await res.json().catch(() => null)) as {
      ok?: boolean;
      error?: string;
      slug?: string;
      url?: string;
      referenceUrl?: string;
      updatedAt?: number;
    } | null;
    if (!res.ok || !body?.ok || !body.slug || !body.url) {
      throw new ArtifactPublicShareError(
        'UPSTREAM_HTTP',
        body?.error || `Failed to rename subdomain (HTTP ${res.status}).`,
        { upstreamStatus: res.status },
      );
    }

    const validatedUrl = validateHttpsShareUrl(body.url, 'url');
    const validatedReferenceUrl =
      typeof body.referenceUrl === 'string' && body.referenceUrl.trim()
        ? validateHttpsShareUrl(body.referenceUrl, 'referenceUrl')
        : `${validatedUrl.replace(/\/+$/, '')}/agent.md`;

    this.writeRecord(id, {
      ...existing,
      endpoint,
      slug: body.slug,
      url: validatedUrl,
      referenceUrl: validatedReferenceUrl,
      updatedAt: typeof body.updatedAt === 'number' ? body.updatedAt : Date.now(),
    });
    this.removePendingTakedown(existing.endpoint, body.slug);
    this.triggerBackgroundDrain();
    return this.getState(id);
  }

  async unpublish(id: string): Promise<ArtifactPublicShareState> {
    const existing = this.readRecord(id);
    if (!existing) {
      this.triggerBackgroundDrain();
      return this.getState(id);
    }

    const endpoint = await this.assertSafeShareTarget(existing.endpoint);
    const ownerKey = this.getOwnerKeyForEndpoint(endpoint);
    const res = await this.fetchWithTimeout(
      `${endpoint}/api/v1/shares/${encodeURIComponent(existing.slug)}`,
      {
        method: 'DELETE',
        redirect: 'error',
        headers: { 'x-hi0-owner-key': ownerKey },
      },
      this.unpublishTimeoutMs,
    );
    // Treat 404/410 as already unpublished remotely
    if (!res.ok && res.status !== 404 && res.status !== 410) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      throw new ArtifactPublicShareError(
        'UPSTREAM_HTTP',
        body?.error || `Failed to unpublish share (HTTP ${res.status}).`,
        { upstreamStatus: res.status },
      );
    }
    this.removeRecord(id);
    this.removePendingTakedown(existing.endpoint, existing.slug);
    this.triggerBackgroundDrain();
    return this.getState(id);
  }

  async unpublishForDeletion(id: string): Promise<{
    status: 'none' | 'completed' | 'queued';
    pendingTakedown: PendingPublicShareTakedown | null;
  }> {
    const existing = this.readRecord(id);
    if (!existing) {
      return { status: 'none', pendingTakedown: null };
    }

    try {
      const endpoint = await this.assertSafeShareTarget(existing.endpoint);
      const ownerKey = this.getOwnerKeyForEndpoint(endpoint);
      const res = await this.fetchWithTimeout(
        `${endpoint}/api/v1/shares/${encodeURIComponent(existing.slug)}`,
        {
          method: 'DELETE',
          redirect: 'error',
          headers: { 'x-hi0-owner-key': ownerKey },
        },
        this.unpublishTimeoutMs,
      );
      if (res.ok || res.status === 404 || res.status === 410) {
        this.removeRecord(id);
        this.removePendingTakedown(endpoint, existing.slug);
        this.triggerBackgroundDrain();
        return { status: 'completed', pendingTakedown: null };
      }
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      const pending = this.enqueuePendingTakedown({
        artifactId: id,
        slug: existing.slug,
        endpoint,
        lastError: body?.error || `Failed to unpublish share (HTTP ${res.status}).`,
      });
      this.removeRecord(id);
      return { status: 'queued', pendingTakedown: pending };
    } catch (err) {
      const pending = this.enqueuePendingTakedown({
        artifactId: id,
        slug: existing.slug,
        endpoint: existing.endpoint,
        lastError: err instanceof Error ? err.message : String(err),
      });
      this.removeRecord(id);
      return { status: 'queued', pendingTakedown: pending };
    }
  }
}
