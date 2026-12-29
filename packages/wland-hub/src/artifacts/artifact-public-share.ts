import { createHmac, randomBytes } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { extname, join } from 'node:path';
import {
  classifyResolvedAddress,
  getBlockedLocalOrRebindHostnameReason,
  type DnsLookupFn,
} from '../egress-proxy.js';
import type { ResolvedAgentReference } from './artifact-reference.js';
import { ARTIFACT_PAGE_FILE, type ArtifactStore } from './artifact-store.js';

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

export interface ArtifactPublicShareManagerOptions {
  store: ArtifactStore;
  getAgentReference: (id: string, version?: number) => ResolvedAgentReference | null;
  defaultEndpoint?: string | null;
  fetchImpl?: typeof fetch;
  /** Test-only DNS lookup override (never controllable from HTTP requests). */
  lookupImpl?: DnsLookupFn;
  /** Test-only escape hatch allowing loopback endpoints in unit tests (never controllable from HTTP requests). */
  allowLoopbackForTest?: boolean;
}

const DEFAULT_PUBLIC_SHARE_ENDPOINT = 'https://hi0.app';
const DEFAULT_PUBLIC_SHARE_ORIGIN = new URL(DEFAULT_PUBLIC_SHARE_ENDPOINT).origin;

const OWNER_KEY_FILE = '.share-owner-key';
const SHARE_CONFIG_FILE = '.share-config.json';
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
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.hasCustomFetch = Boolean(options.fetchImpl);
    this.lookupImpl = options.lookupImpl;
  }

  private getOrCreateOwnerKey(): string {
    const root = this.store.getArtifactsRootDir();
    if (!root) {
      throw new Error('Artifact storage directory is unavailable.');
    }
    mkdirSync(root, { recursive: true });
    const keyPath = join(root, OWNER_KEY_FILE);
    if (existsSync(keyPath)) {
      const existing = readFileSync(keyPath, 'utf8').trim();
      if (existing.length >= 32) return existing;
    }
    const fresh = randomBytes(32).toString('hex');
    writeFileSync(keyPath, `${fresh}\n`, { mode: 0o600 });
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

    const res = await this.fetchImpl(`${endpoint}/api/v1/shares`, {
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
    });

    const body = (await res.json().catch(() => null)) as {
      ok?: boolean;
      error?: string;
      slug?: string;
      url?: string;
      referenceUrl?: string;
      updatedAt?: number;
    } | null;

    if (!res.ok || !body?.ok || !body.slug || !body.url) {
      throw new Error(body?.error || `Public share failed (HTTP ${res.status}).`);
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
    const res = await this.fetchImpl(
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
      throw new Error(body?.error || `Failed to rename subdomain (HTTP ${res.status}).`);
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
    return this.getState(id);
  }

  async unpublish(id: string): Promise<ArtifactPublicShareState> {
    const existing = this.readRecord(id);
    if (!existing) return this.getState(id);

    const endpoint = await this.assertSafeShareTarget(existing.endpoint);
    const ownerKey = this.getOwnerKeyForEndpoint(endpoint);
    const res = await this.fetchImpl(
      `${endpoint}/api/v1/shares/${encodeURIComponent(existing.slug)}`,
      {
        method: 'DELETE',
        redirect: 'error',
        headers: { 'x-hi0-owner-key': ownerKey },
      },
    );
    // Treat 404/410 as already unpublished remotely
    if (!res.ok && res.status !== 404 && res.status !== 410) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      throw new Error(body?.error || `Failed to unpublish share (HTTP ${res.status}).`);
    }
    this.removeRecord(id);
    return this.getState(id);
  }
}
