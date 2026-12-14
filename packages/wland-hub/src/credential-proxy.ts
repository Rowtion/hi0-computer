import { randomBytes, randomUUID } from 'node:crypto';
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import type { Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import {
  canonicalizeHostname,
  matchesAllowedDomain,
  resolveAndGuardHost,
  sanitizeViolationText,
  type DnsLookupFn,
  type EgressViolationReason,
} from './egress-proxy.js';
import { DEFAULT_NETWORK_EGRESS_POLICY, type NetworkEgressPolicy } from './network-egress.js';
import { trimIncompleteUtf8Tail } from './platform.js';

export const CREDENTIAL_SENTINEL_PREFIX = 'hi0_cred_';
const SENTINEL_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789_-';
const VALID_BINDING_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const VALID_ENV_VAR_RE = /^[A-Z_][A-Z0-9_]{0,63}$/;
const VALID_HEADER_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const ALLOWED_HTTP_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
  'x-hi0-target-host',
  'x-hi0-target-port',
  'x-hi0-target-scheme',
]);

const DEFAULT_AUTH_SUBSTITUTION_HEADERS = new Set([
  'authorization',
  'x-api-key',
  'api-key',
  'proxy-authorization',
]);

export function isHostAllowedByEgressPolicy(
  targetHost: string,
  policy: NetworkEgressPolicy,
): { ok: true } | { ok: false; reason: 'egress_offline' | 'domain_not_allowlisted'; error: string } {
  if (policy.mode === 'none') {
    return {
      ok: false,
      reason: 'egress_offline',
      error: 'Blocked: network egress is offline',
    };
  }
  if (policy.mode === 'allowlist' && !matchesAllowedDomain(targetHost, policy.allowedDomains)) {
    return {
      ok: false,
      reason: 'domain_not_allowlisted',
      error: `Blocked by network allowlist: ${targetHost}`,
    };
  }
  return { ok: true };
}

function isTextualContentType(rawContentType: string | undefined): boolean {
  if (!rawContentType) return false;
  const semi = rawContentType.indexOf(';');
  const mime = (semi === -1 ? rawContentType : rawContentType.slice(0, semi)).trim().toLowerCase();
  if (!mime) return false;
  if (mime.startsWith('text/')) return true;
  if (mime.endsWith('+json') || mime.endsWith('+xml')) return true;
  return (
    mime === 'application/json' ||
    mime === 'application/xml' ||
    mime === 'application/javascript' ||
    mime === 'application/ecmascript' ||
    mime === 'application/x-www-form-urlencoded' ||
    mime === 'application/graphql' ||
    mime === 'application/yaml' ||
    mime === 'application/x-yaml' ||
    mime === 'application/x-ndjson' ||
    mime === 'application/jsonl'
  );
}

function buildSecretVariants(realValue: string): string[] {
  if (!realValue) return [];
  const variants = new Set<string>();
  variants.add(realValue);
  variants.add(realValue.replace(/\//g, '\\/'));
  const jsonBody = JSON.stringify(realValue).slice(1, -1);
  if (jsonBody) {
    variants.add(jsonBody);
    variants.add(jsonBody.replace(/\//g, '\\/'));
  }
  const urlEnc = encodeURIComponent(realValue);
  if (urlEnc) variants.add(urlEnc);
  const b64 = Buffer.from(realValue, 'utf8').toString('base64');
  if (b64.length >= 6) {
    variants.add(b64);
    const unpadded = b64.replace(/=+$/, '');
    if (unpadded.length >= 6) variants.add(unpadded);
  }
  const b64Url = Buffer.from(realValue, 'utf8').toString('base64url');
  if (b64Url.length >= 6) variants.add(b64Url);
  return [...variants].filter(Boolean);
}

const REDACTED_SECRET_BYTES = Buffer.from('[REDACTED_HI0_SECRET]', 'utf8');

function scrubBufferWithPatterns(buf: Buffer, patternBuffers: readonly Buffer[]): Buffer {
  if (buf.length === 0 || patternBuffers.length === 0) return buf;
  let current = buf;
  for (const pat of patternBuffers) {
    if (pat.length === 0 || pat.length > current.length) continue;
    let pos = current.indexOf(pat, 0);
    if (pos === -1) continue;
    const parts: Buffer[] = [];
    let lastEnd = 0;
    while (pos !== -1) {
      if (pos > lastEnd) {
        parts.push(current.subarray(lastEnd, pos));
      }
      parts.push(REDACTED_SECRET_BYTES);
      lastEnd = pos + pat.length;
      pos = current.indexOf(pat, lastEnd);
    }
    if (lastEnd < current.length) {
      parts.push(current.subarray(lastEnd));
    }
    current = Buffer.concat(parts);
  }
  return current;
}

function computeBufferPrefixHoldback(buf: Buffer, patternBuffers: readonly Buffer[]): number {
  if (buf.length === 0 || patternBuffers.length === 0) return 0;
  let maxHold = 0;
  for (const pat of patternBuffers) {
    const limit = Math.min(buf.length, pat.length - 1);
    for (let len = limit; len > maxHold; len -= 1) {
      let match = true;
      const start = buf.length - len;
      for (let i = 0; i < len; i += 1) {
        if (buf[start + i] !== pat[i]) {
          match = false;
          break;
        }
      }
      if (match) {
        maxHold = len;
        break;
      }
    }
  }
  return maxHold;
}

function createDecompressionStream(
  rawEnc: string,
  upRes: IncomingMessage,
): { ok: true; stream: Readable; decompressed: boolean } | { ok: false; error: string } {
  const clean = rawEnc.trim().toLowerCase();
  if (!clean || clean === 'identity') {
    return { ok: true, stream: upRes, decompressed: false };
  }
  if (clean === 'gzip' || clean === 'x-gzip') {
    const gunzip = createGunzip();
    upRes.pipe(gunzip);
    return { ok: true, stream: gunzip, decompressed: true };
  }
  if (clean === 'deflate') {
    const inflate = createInflate();
    upRes.pipe(inflate);
    return { ok: true, stream: inflate, decompressed: true };
  }
  if (clean === 'br') {
    const brotli = createBrotliDecompress();
    upRes.pipe(brotli);
    return { ok: true, stream: brotli, decompressed: true };
  }
  return {
    ok: false,
    error: `Unsupported upstream Content-Encoding (${clean}) while credential scrubbing is active`,
  };
}

function scrubTextWithPatterns(text: string, patterns: readonly string[]): string {
  if (!text || patterns.length === 0) return text;
  let out = text;
  for (const pat of patterns) {
    if (pat && out.includes(pat)) {
      out = out.split(pat).join('[REDACTED]');
    }
  }
  return out;
}

function computeSecretPrefixHoldback(text: string, patterns: readonly string[]): number {
  if (!text || patterns.length === 0) return 0;
  let maxLen = 0;
  for (const p of patterns) {
    if (p.length > maxLen) maxLen = p.length;
  }
  if (maxLen <= 1) return 0;
  const maxCheck = Math.min(text.length, maxLen - 1);
  for (let len = maxCheck; len >= 1; len -= 1) {
    const suffix = text.slice(text.length - len);
    for (const pat of patterns) {
      if (pat.length > len && pat.startsWith(suffix)) {
        return len;
      }
    }
  }
  return 0;
}

export interface CredentialBindingInput {
  id: string;
  envVar: string;
  realValue: string;
  allowedHosts: string[];
  methods?: string[];
  /** Optional header name set outright on matching host+method (e.g. `authorization`). */
  setHeader?: string;
}

export interface PublicCredentialBinding {
  id: string;
  envVar: string;
  sentinel: string;
  allowedHosts: string[];
  methods: string[];
  setHeader: string | null;
  configured: boolean;
  updatedAt: number;
}

interface StoredCredentialBinding extends PublicCredentialBinding {
  realValue: string;
}

export interface CredentialAuditEvent {
  id: number;
  timestamp: number;
  outcome: 'substituted' | 'blocked_laundering' | 'blocked_ssrf' | 'blocked_invalid';
  targetHost: string;
  method: string;
  bindingIds: string[];
  detail: string;
}

/**
 * Mint an opaque, shell-safe sentinel `hi0_cred_<uuid4>` padded up to the real value's byte length
 * (adapted from anthropics/sandbox-runtime credential-sentinel.ts).
 */
export function mintCredentialSentinel(realValue: string): string {
  const base = `${CREDENTIAL_SENTINEL_PREFIX}${randomUUID()}`;
  const pad = Buffer.byteLength(realValue, 'utf8') - base.length;
  if (pad <= 0) return base;
  let out = base;
  for (const b of randomBytes(pad)) {
    out += SENTINEL_ALPHABET[b % SENTINEL_ALPHABET.length];
  }
  return out;
}

/**
 * Validate a credential `allowedHosts` entry (adapted from smolvm credential-substitution rules):
 * - lowercase DNS name or whole-label wildcard `*.example.com` (never `*.com`, never IP literals, never ports/schemes).
 */
export function sanitizeCredentialAllowedHost(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase().replace(/\.+$/, '');
  if (!trimmed || trimmed.length > 253) return null;
  if (trimmed.includes('://') || trimmed.includes('/') || trimmed.includes(':') || trimmed.includes('@')) {
    return null;
  }
  if (isIP(trimmed) !== 0) return null;
  if (trimmed === 'localhost' || trimmed.endsWith('.localhost') || trimmed.endsWith('.local')) {
    return null;
  }
  if (trimmed.startsWith('*.')) {
    const rest = trimmed.slice(2);
    // Require at least two labels after `*.` (reject `*.com`, `*.org` public-suffix wildcards)
    if (!rest || !rest.includes('.') || rest.includes('*')) return null;
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(rest)) {
      return null;
    }
    return `*.${rest}`;
  }
  if (trimmed.includes('*')) return null;
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

/**
 * Whole-label wildcard matching: `*.example.com` matches subdomains (`api.example.com`), NOT apex `example.com`
 * (list both explicitly to cover both, matching smolvm's least-privilege contract).
 */
export function matchesCredentialHost(hostname: string, allowedHosts: readonly string[]): boolean {
  const host = canonicalizeHostname(hostname);
  if (!host || isIP(host) !== 0) return false;
  for (const pat of allowedHosts) {
    if (pat.startsWith('*.')) {
      const suffix = pat.slice(1); // `.example.com`
      if (host.endsWith(suffix) && host.length > suffix.length) {
        return true;
      }
    } else if (host === pat) {
      return true;
    }
  }
  return false;
}

/**
 * Per-host in-memory credential sentinel registry.
 * Real values never enter the guest VM, workspace files, checkpoints, or public API responses.
 */
export class CredentialSentinelRegistry {
  private readonly byId = new Map<string, StoredCredentialBinding>();
  private readonly bySentinel = new Map<string, StoredCredentialBinding>();
  private cachedScrubPatterns: string[] | null = null;

  register(input: CredentialBindingInput): { ok: true; binding: PublicCredentialBinding } | { ok: false; error: string } {
    const id = input.id.trim().toLowerCase();
    if (!VALID_BINDING_ID_RE.test(id)) {
      return { ok: false, error: 'Invalid binding id (use lowercase alphanumeric, _ or -)' };
    }
    const envVar = input.envVar.trim().toUpperCase();
    if (!VALID_ENV_VAR_RE.test(envVar)) {
      return { ok: false, error: 'Invalid environment variable name' };
    }
    if (typeof input.realValue !== 'string' || input.realValue.length === 0) {
      return { ok: false, error: 'Credential value must be non-empty' };
    }
    const allowedHosts: string[] = [];
    const seenHosts = new Set<string>();
    for (const rawHost of input.allowedHosts ?? []) {
      if (typeof rawHost !== 'string') continue;
      const clean = sanitizeCredentialAllowedHost(rawHost);
      if (clean && !seenHosts.has(clean)) {
        seenHosts.add(clean);
        allowedHosts.push(clean);
      }
    }
    if (allowedHosts.length === 0) {
      return { ok: false, error: 'At least one valid public allowedHost is required' };
    }

    const methods: string[] = [];
    for (const m of input.methods ?? []) {
      const up = String(m).trim().toUpperCase();
      if (ALLOWED_HTTP_METHODS.has(up) && !methods.includes(up)) {
        methods.push(up);
      }
    }

    let setHeader: string | null = null;
    if (typeof input.setHeader === 'string' && input.setHeader.trim()) {
      const cleanHeader = input.setHeader.trim().toLowerCase();
      if (
        !VALID_HEADER_NAME_RE.test(cleanHeader) ||
        (HOP_BY_HOP_HEADERS.has(cleanHeader) && cleanHeader !== 'proxy-authorization') ||
        cleanHeader === 'host'
      ) {
        return { ok: false, error: `Invalid setHeader: ${input.setHeader}` };
      }
      setHeader = cleanHeader;
    }

    // Ensure envVar uniqueness across distinct bindings
    for (const existing of this.byId.values()) {
      if (existing.id !== id && existing.envVar === envVar) {
        return { ok: false, error: `Environment variable ${envVar} is already bound to ${existing.id}` };
      }
    }

    // Idempotent sentinel retention on re-register so running guest processes keep working
    const existing = this.byId.get(id);
    const sentinel = existing ? existing.sentinel : mintCredentialSentinel(input.realValue);
    const stored: StoredCredentialBinding = {
      id,
      envVar,
      sentinel,
      allowedHosts,
      methods,
      setHeader,
      configured: true,
      updatedAt: Date.now(),
      realValue: input.realValue,
    };
    this.byId.set(id, stored);
    this.bySentinel.set(sentinel, stored);
    this.cachedScrubPatterns = null;
    return { ok: true, binding: this.toPublic(stored) };
  }

  remove(id: string): boolean {
    const cleanId = id.trim().toLowerCase();
    const existing = this.byId.get(cleanId);
    if (!existing) return false;
    this.byId.delete(cleanId);
    this.bySentinel.delete(existing.sentinel);
    this.cachedScrubPatterns = null;
    return true;
  }

  hasBindings(): boolean {
    return this.byId.size > 0;
  }

  getScrubPatterns(): readonly string[] {
    if (this.cachedScrubPatterns !== null) {
      return this.cachedScrubPatterns;
    }
    const all = new Set<string>();
    for (const b of this.byId.values()) {
      for (const variant of buildSecretVariants(b.realValue)) {
        all.add(variant);
      }
    }
    this.cachedScrubPatterns = [...all].sort((a, b) => b.length - a.length);
    return this.cachedScrubPatterns;
  }

  listPublic(): PublicCredentialBinding[] {
    return [...this.byId.values()].map((b) => this.toPublic(b));
  }

  getGuestEnvMap(isAllowed?: (bindingId: string) => boolean): Record<string, string> {
    const out: Record<string, string> = {};
    for (const b of this.byId.values()) {
      if (isAllowed && !isAllowed(b.id)) continue;
      out[b.envVar] = b.sentinel;
    }
    return out;
  }

  /**
   * Substitute matching sentinels inside HTTP request headers ONLY.
   * Rejects cross-host credential laundering when a sentinel for binding A is sent to a host outside A's allowlist,
   * or when the calling agent is not authorized by `isAllowed(bindingId)`.
   */
  applyToHeaders(
    headers: Record<string, string | string[] | undefined>,
    targetHost: string,
    method: string,
    isAllowed?: (bindingId: string) => boolean,
  ): {
    headers: Record<string, string | string[] | undefined>;
    substitutedIds: string[];
    launderingBlockedIds: string[];
    activeRealSecrets: string[];
  } {
    const upperMethod = method.toUpperCase();
    const out: Record<string, string | string[] | undefined> = {};
    const substitutedSet = new Set<string>();
    const launderingSet = new Set<string>();
    const activeSecrets: string[] = [];

    const matchesPolicy = (b: StoredCredentialBinding): boolean => {
      if (isAllowed && !isAllowed(b.id)) return false;
      if (!matchesCredentialHost(targetHost, b.allowedHosts)) return false;
      if (b.methods.length > 0 && !b.methods.includes(upperMethod)) return false;
      return true;
    };

    const transformValue = (lowHeaderName: string, val: string): string => {
      if (!val.includes(CREDENTIAL_SENTINEL_PREFIX)) return val;
      let next = val;
      for (const [sentinel, binding] of this.bySentinel.entries()) {
        if (!next.includes(sentinel)) continue;
        const headerAllowed = binding.setHeader
          ? lowHeaderName === binding.setHeader
          : DEFAULT_AUTH_SUBSTITUTION_HEADERS.has(lowHeaderName);
        if (headerAllowed && matchesPolicy(binding)) {
          next = next.split(sentinel).join(binding.realValue);
          substitutedSet.add(binding.id);
          activeSecrets.push(binding.realValue);
        } else {
          launderingSet.add(binding.id);
        }
      }
      return next;
    };

    for (const [k, v] of Object.entries(headers)) {
      const low = k.toLowerCase();
      if (HOP_BY_HOP_HEADERS.has(low)) {
        const hasSentinel =
          typeof v === 'string'
            ? v.includes(CREDENTIAL_SENTINEL_PREFIX)
            : Array.isArray(v) && v.some((item) => item.includes(CREDENTIAL_SENTINEL_PREFIX));
        if (!(low === 'proxy-authorization' && hasSentinel)) {
          continue;
        }
      }
      if (typeof v === 'string') {
        out[k] = transformValue(low, v);
      } else if (Array.isArray(v)) {
        out[k] = v.map((item) => transformValue(low, item));
      } else {
        out[k] = v;
      }
    }

    // Apply direct `setHeader` bindings matching this host & method
    for (const binding of this.byId.values()) {
      if (!binding.setHeader || !matchesPolicy(binding)) continue;
      // Remove any existing case-variant of that header before setting
      for (const existingKey of Object.keys(out)) {
        if (existingKey.toLowerCase() === binding.setHeader) {
          delete out[existingKey];
        }
      }
      out[binding.setHeader] = binding.realValue;
      substitutedSet.add(binding.id);
      activeSecrets.push(binding.realValue);
    }

    return {
      headers: out,
      substitutedIds: [...substitutedSet],
      launderingBlockedIds: [...launderingSet],
      activeRealSecrets: activeSecrets,
    };
  }

  /**
   * Check whether a URL path or query string attempts to smuggle a sentinel outside headers.
   */
  findSentinelsInText(text: string): string[] {
    if (!text.includes(CREDENTIAL_SENTINEL_PREFIX)) return [];
    const hit: string[] = [];
    for (const [sentinel, binding] of this.bySentinel.entries()) {
      if (text.includes(sentinel)) hit.push(binding.id);
    }
    return hit;
  }

  private toPublic(b: StoredCredentialBinding): PublicCredentialBinding {
    return {
      id: b.id,
      envVar: b.envVar,
      sentinel: b.sentinel,
      allowedHosts: [...b.allowedHosts],
      methods: [...b.methods],
      setHeader: b.setHeader,
      configured: b.configured,
      updatedAt: b.updatedAt,
    };
  }
}

export interface CredentialSubstitutionProxyOptions {
  registry?: CredentialSentinelRegistry;
  host?: string;
  port?: number;
  allowLoopbackForTest?: boolean;
  lookupImpl?: DnsLookupFn;
  egressPolicy?: NetworkEgressPolicy;
  getEgressPolicy?: () => NetworkEgressPolicy;
  onEgressViolation?: (ev: {
    method: 'HTTP';
    host: string;
    port: number;
    reason: EgressViolationReason;
    detail: string;
  }) => void;
  maxTextStreamBytes?: number;
  maxBinaryStreamBytes?: number;
}

/**
 * Host-side Zero-Custody Credential Substitution Proxy (inspired by smolvm & SuperHQ Auth Gateway).
 *
 * Guest requests hit `http://127.0.0.1:<port>/forward/<targetHost>/<path>` (or with `X-Hi0-Target-Host`).
 * The host:
 * 1. Rejects any sentinel smuggled in URL path or query string.
 * 2. Validates `targetHost` against DNS-rebinding SSRF guard (`resolveAndGuardHost`).
 * 3. Substitutes ONLY sentinels whose `allowedHosts` + `methods` authorize `targetHost`.
 * 4. Rejects cross-host credential laundering with HTTP 403 and records an audit entry.
 * 5. Never auto-follows HTTP redirects (prevents secret replay to redirect targets) and scrubs echoed secrets.
 */
export class CredentialSubstitutionProxy {
  readonly registry: CredentialSentinelRegistry;
  private readonly bindHost: string;
  private readonly requestedPort: number;
  private readonly allowLoopbackForTest: boolean;
  private readonly lookupImpl?: DnsLookupFn;
  private readonly getEgressPolicyFn?: () => NetworkEgressPolicy;
  private readonly onEgressViolation?: CredentialSubstitutionProxyOptions['onEgressViolation'];
  private readonly maxTextStreamBytes: number;
  private readonly maxBinaryStreamBytes: number;
  public egressPolicy: NetworkEgressPolicy;
  private server: Server | null = null;
  private boundPort: number | null = null;
  private audit: CredentialAuditEvent[] = [];
  private nextAuditId = 1;

  constructor(options: CredentialSubstitutionProxyOptions = {}) {
    this.registry = options.registry ?? new CredentialSentinelRegistry();
    this.bindHost = options.host ?? '127.0.0.1';
    this.requestedPort = options.port ?? 0;
    this.allowLoopbackForTest = Boolean(options.allowLoopbackForTest);
    this.lookupImpl = options.lookupImpl;
    this.egressPolicy = options.egressPolicy
      ? { mode: options.egressPolicy.mode, allowedDomains: [...options.egressPolicy.allowedDomains] }
      : { mode: DEFAULT_NETWORK_EGRESS_POLICY.mode, allowedDomains: [...DEFAULT_NETWORK_EGRESS_POLICY.allowedDomains] };
    this.getEgressPolicyFn = options.getEgressPolicy;
    this.onEgressViolation = options.onEgressViolation;
    this.maxTextStreamBytes = Math.max(65_536, options.maxTextStreamBytes ?? 16 * 1024 * 1024);
    this.maxBinaryStreamBytes = Math.max(65_536, options.maxBinaryStreamBytes ?? 64 * 1024 * 1024);
  }

  setEgressPolicy(policy: NetworkEgressPolicy): void {
    this.egressPolicy = { mode: policy.mode, allowedDomains: [...policy.allowedDomains] };
  }

  private resolveEgressPolicy(): NetworkEgressPolicy {
    return this.getEgressPolicyFn ? this.getEgressPolicyFn() : this.egressPolicy;
  }

  async start(): Promise<{ port: number; url: string }> {
    if (this.server && this.boundPort !== null) {
      return { port: this.boundPort, url: `http://${this.bindHost}:${this.boundPort}` };
    }
    const server = createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.requestedPort, this.bindHost, () => {
        server.off('error', reject);
        resolve();
      });
    });
    const addr = server.address();
    this.server = server;
    this.boundPort = typeof addr === 'object' && addr ? addr.port : this.requestedPort;
    return { port: this.boundPort, url: `http://${this.bindHost}:${this.boundPort}` };
  }

  async stop(): Promise<void> {
    const srv = this.server;
    this.server = null;
    this.boundPort = null;
    if (!srv) return;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  getStatus() {
    return {
      running: this.server !== null && this.boundPort !== null,
      port: this.boundPort,
      url: this.boundPort !== null ? `http://${this.bindHost}:${this.boundPort}` : null,
      bindingCount: this.registry.listPublic().length,
      auditCount: this.audit.length,
    };
  }

  getAuditEvents(limit?: number): CredentialAuditEvent[] {
    if (limit === undefined) return [...this.audit];
    return this.audit.slice(-Math.max(1, limit));
  }

  /**
   * Direct programmatic host-side fetch for Code Mode (`hi0.net.fetch`), sharing the exact same
   * egress allowlist, DNS-rebinding SSRF guard, header-only sentinel substitution, anti-laundering,
   * and response secret scrubbing as the HTTP proxy — works identically across macOS/WSL2/Docker
   * without exposing any LAN port or rebuilding the container image.
   */
  async executeHostFetch(input: {
    url: string;
    method?: string;
    headers?: Record<string, string>;
    body?: string | null;
    timeoutMs?: number;
    isCredentialAllowed?: (bindingId: string) => boolean;
    egressPolicy: NetworkEgressPolicy;
    onEgressViolation?: (ev: {
      method: 'HTTP';
      host: string;
      port: number;
      reason: EgressViolationReason;
      detail: string;
    }) => void;
  }): Promise<{
    ok: boolean;
    status: number;
    headers: Record<string, string>;
    body: string;
    truncated?: boolean;
    json?: unknown;
    error?: string;
  }> {
    let parsed: URL;
    try {
      parsed = new URL(input.url);
    } catch {
      return { ok: false, status: 400, headers: {}, body: '', error: 'Invalid URL' };
    }
    if (parsed.username || parsed.password) {
      return { ok: false, status: 400, headers: {}, body: '', error: 'URL must not contain embedded credentials' };
    }
    if (parsed.protocol !== 'https:' && !(this.allowLoopbackForTest && parsed.protocol === 'http:')) {
      return { ok: false, status: 400, headers: {}, body: '', error: 'Only https:// URLs are supported' };
    }

    const method = (input.method ?? 'GET').toUpperCase();
    const targetHost = canonicalizeHostname(parsed.hostname);
    if (!targetHost) {
      return { ok: false, status: 400, headers: {}, body: '', error: 'Invalid target host' };
    }
    const targetPort = parsed.port
      ? Number.parseInt(parsed.port, 10)
      : parsed.protocol === 'https:'
        ? 443
        : 80;

    const egressCheck = isHostAllowedByEgressPolicy(targetHost, input.egressPolicy);
    if (!egressCheck.ok) {
      input.onEgressViolation?.({
        method: 'HTTP',
        host: targetHost,
        port: targetPort,
        reason: egressCheck.reason,
        detail:
          egressCheck.reason === 'egress_offline'
            ? 'Network egress is set to offline (none)'
            : `Domain ${targetHost} is not in allowlist`,
      });
      return { ok: false, status: 403, headers: {}, body: '', error: egressCheck.error };
    }

    const forwardPath = `${parsed.pathname}${parsed.search}`;
    const urlHits = this.registry.findSentinelsInText(forwardPath);
    if (urlHits.length > 0) {
      this.recordAudit({
        outcome: 'blocked_laundering',
        targetHost,
        method,
        bindingIds: urlHits,
        detail: 'Credential sentinel is not allowed in URL path or query string',
      });
      return {
        ok: false,
        status: 403,
        headers: {},
        body: '',
        error: 'Credential sentinel rejected in URL path/query',
      };
    }

    const applied = this.registry.applyToHeaders(
      input.headers ?? {},
      targetHost,
      method,
      input.isCredentialAllowed,
    );
    if (applied.launderingBlockedIds.length > 0) {
      this.recordAudit({
        outcome: 'blocked_laundering',
        targetHost,
        method,
        bindingIds: applied.launderingBlockedIds,
        detail: `Sentinel not authorized for host ${targetHost} (${method})`,
      });
      return {
        ok: false,
        status: 403,
        headers: {},
        body: '',
        error: `Credential sentinel is not authorized for ${targetHost}`,
      };
    }

    const guarded = await resolveAndGuardHost(targetHost, {
      allowLoopbackForTest: this.allowLoopbackForTest,
      lookupImpl: this.lookupImpl,
    });
    if (!guarded.ok) {
      this.recordAudit({
        outcome: 'blocked_ssrf',
        targetHost,
        method,
        bindingIds: applied.substitutedIds,
        detail: guarded.detail,
      });
      input.onEgressViolation?.({
        method: 'HTTP',
        host: targetHost,
        port: targetPort,
        reason: guarded.reason,
        detail: guarded.detail,
      });
      return {
        ok: false,
        status: guarded.reason === 'dns_lookup_failed' ? 502 : 403,
        headers: {},
        body: '',
        error: `Target blocked: ${guarded.detail}`,
      };
    }

    if (applied.substitutedIds.length > 0) {
      this.recordAudit({
        outcome: 'substituted',
        targetHost,
        method,
        bindingIds: applied.substitutedIds,
        detail: `Injected ${applied.substitutedIds.length} host-scoped credential(s) via hi0.net.fetch`,
      });
    }

    const outHeaders: Record<string, string | string[] | undefined> = { ...applied.headers };
    if (this.registry.hasBindings()) {
      for (const hk of Object.keys(outHeaders)) {
        if (hk.toLowerCase() === 'accept-encoding') {
          delete outHeaders[hk];
        }
      }
      outHeaders['accept-encoding'] = 'identity';
    }
    outHeaders.host = parsed.host;
    const bodyBuf = typeof input.body === 'string' ? Buffer.from(input.body, 'utf8') : null;
    if (bodyBuf && !Object.keys(outHeaders).some((k) => k.toLowerCase() === 'content-length')) {
      outHeaders['content-length'] = String(bodyBuf.length);
    }

    const patterns = this.registry.getScrubPatterns();
    const scrubStr = (text: string): string => scrubTextWithPatterns(text, patterns);

    const reqFn = parsed.protocol === 'https:' ? httpsRequest : httpRequest;
    const timeoutMs = Math.max(1_000, Math.min(60_000, Math.round(input.timeoutMs ?? 20_000)));
    const MAX_RESP_BYTES = 2 * 1024 * 1024;

    return await new Promise((resolveFetch) => {
      let settled = false;
      const upReq = reqFn(
        {
          host: guarded.resolvedIp,
          port: targetPort,
          family: guarded.family,
          servername: targetHost,
          method,
          path: forwardPath,
          headers: outHeaders,
          timeout: timeoutMs,
        },
        (upRes) => {
          const rawEnc =
            typeof upRes.headers['content-encoding'] === 'string'
              ? upRes.headers['content-encoding']
              : '';
          let sourceStream: Readable = upRes;
          let decompressed = false;
          if (patterns.length > 0 && rawEnc.trim()) {
            const dec = createDecompressionStream(rawEnc, upRes);
            if (!dec.ok) {
              upRes.destroy();
              if (!settled) {
                settled = true;
                resolveFetch({
                  ok: false,
                  status: 502,
                  headers: {},
                  body: '',
                  error: dec.error,
                });
              }
              return;
            }
            sourceStream = dec.stream;
            decompressed = dec.decompressed;
          }

          const patternBuffers = patterns.map((p) => Buffer.from(p, 'utf8'));
          const rawChunks: Buffer[] = [];
          let totalBytes = 0;
          let truncated = false;

          const finalize = () => {
            if (settled) return;
            settled = true;
            const status = upRes.statusCode ?? 502;
            const merged = rawChunks.length > 0 ? Buffer.concat(rawChunks) : Buffer.alloc(0);
            const safeBytes = truncated ? trimIncompleteUtf8Tail(merged) : merged;
            const byteScrubbed =
              patternBuffers.length > 0 ? scrubBufferWithPatterns(safeBytes, patternBuffers) : safeBytes;
            const safeBody = scrubStr(byteScrubbed.toString('utf8'));
            const safeHeaders: Record<string, string> = {};
            for (const [hk, hv] of Object.entries(upRes.headers)) {
              const low = hk.toLowerCase();
              if (decompressed && (low === 'content-encoding' || low === 'content-length')) {
                continue;
              }
              if (typeof hv === 'string') safeHeaders[low] = scrubStr(hv);
              else if (Array.isArray(hv)) safeHeaders[low] = scrubStr(hv.join(', '));
            }
            let parsedJson: unknown;
            if (!truncated && (safeHeaders['content-type'] ?? '').includes('application/json')) {
              try {
                parsedJson = JSON.parse(safeBody);
              } catch {
                // Non-JSON payload
              }
            }
            resolveFetch({
              ok: status >= 200 && status < 300,
              status,
              headers: safeHeaders,
              body: safeBody,
              ...(truncated ? { truncated: true } : {}),
              ...(parsedJson !== undefined ? { json: parsedJson } : {}),
            });
          };

          sourceStream.on('data', (c) => {
            if (settled) return;
            const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
            if (totalBytes + buf.length > MAX_RESP_BYTES) {
              const remaining = MAX_RESP_BYTES - totalBytes;
              if (remaining > 0) {
                rawChunks.push(buf.subarray(0, remaining));
                totalBytes += remaining;
              }
              truncated = true;
              upRes.destroy();
              if (sourceStream !== upRes) sourceStream.destroy();
              finalize();
              return;
            }
            rawChunks.push(buf);
            totalBytes += buf.length;
          });
          sourceStream.on('end', () => {
            finalize();
          });
          sourceStream.on('error', (err) => {
            if (settled) return;
            settled = true;
            upRes.destroy();
            resolveFetch({
              ok: false,
              status: 502,
              headers: {},
              body: '',
              error: scrubStr(err instanceof Error ? err.message : String(err)),
            });
          });
        },
      );
      upReq.once('error', (err) => {
        if (settled) return;
        settled = true;
        resolveFetch({
          ok: false,
          status: 502,
          headers: {},
          body: '',
          error: scrubStr(err instanceof Error ? err.message : String(err)),
        });
      });
      upReq.once('timeout', () => {
        upReq.destroy(new Error('Upstream request timed out'));
      });
      if (bodyBuf) upReq.write(bodyBuf);
      upReq.end();
    });
  }

  private recordAudit(input: Omit<CredentialAuditEvent, 'id' | 'timestamp'>): void {
    this.audit.push({
      id: this.nextAuditId++,
      timestamp: Date.now(),
      outcome: input.outcome,
      targetHost: sanitizeViolationText(input.targetHost, 128),
      method: input.method.toUpperCase(),
      bindingIds: input.bindingIds,
      detail: sanitizeViolationText(input.detail, 200),
    });
    if (this.audit.length > 100) {
      this.audit = this.audit.slice(-100);
    }
  }

  private parseTarget(req: IncomingMessage): {
    targetHost: string;
    targetPort: number;
    scheme: 'https' | 'http';
    forwardPath: string;
  } | null {
    const rawUrl = req.url ?? '/';
    if (/[\r\n\0]/.test(rawUrl)) return null;
    const headerHost =
      typeof req.headers['x-hi0-target-host'] === 'string' ? req.headers['x-hi0-target-host'].trim() : '';
    const headerPortRaw =
      typeof req.headers['x-hi0-target-port'] === 'string' ? req.headers['x-hi0-target-port'].trim() : '';
    const headerSchemeRaw =
      typeof req.headers['x-hi0-target-scheme'] === 'string'
        ? req.headers['x-hi0-target-scheme'].trim().toLowerCase()
        : '';

    let cleanHost: string | null = null;
    let forwardPath = '/';

    if (headerHost) {
      cleanHost = canonicalizeHostname(headerHost);
      if (!cleanHost) return null;
      if (rawUrl.startsWith('//')) return null;
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(rawUrl)) {
        let parsedUrl: URL;
        try {
          parsedUrl = new URL(rawUrl);
        } catch {
          return null;
        }
        if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') return null;
        if (parsedUrl.username || parsedUrl.password) return null;
        if (canonicalizeHostname(parsedUrl.hostname) !== cleanHost) return null;
        forwardPath = `${parsedUrl.pathname || '/'}${parsedUrl.search}`;
      } else {
        try {
          const parsedRel = new URL(rawUrl.startsWith('/') ? rawUrl : `/${rawUrl}`, 'http://hi0.internal');
          forwardPath = `${parsedRel.pathname || '/'}${parsedRel.search}`;
        } catch {
          return null;
        }
      }
    } else {
      const m = rawUrl.match(/^\/forward\/([^/?#]+)(\/.*|\?.*)?$/);
      if (!m) return null;
      let decodedHost: string;
      try {
        decodedHost = decodeURIComponent(m[1]!);
      } catch {
        return null;
      }
      cleanHost = canonicalizeHostname(decodedHost);
      if (!cleanHost) return null;
      let candidatePath = m[2] || '/';
      if (!candidatePath.startsWith('/')) candidatePath = `/${candidatePath}`;
      if (candidatePath.startsWith('//')) return null;
      try {
        const parsedRel = new URL(candidatePath, 'http://hi0.internal');
        forwardPath = `${parsedRel.pathname || '/'}${parsedRel.search}`;
      } catch {
        return null;
      }
    }

    if (!cleanHost || !forwardPath.startsWith('/') || forwardPath.startsWith('//')) return null;

    const scheme: 'https' | 'http' =
      this.allowLoopbackForTest && headerSchemeRaw === 'http' ? 'http' : 'https';
    const defaultPort = scheme === 'https' ? 443 : 80;
    const parsedPort = headerPortRaw ? Number.parseInt(headerPortRaw, 10) : defaultPort;
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) return null;
    if (!this.allowLoopbackForTest && scheme !== 'https') return null;

    return { targetHost: cleanHost, targetPort: parsedPort, scheme, forwardPath };
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();

    // 0. Reject browser Origin requests (CSRF guard: proxy is exclusively for non-browser CLI/container traffic)
    if (req.headers.origin !== undefined) {
      this.recordAudit({
        outcome: 'blocked_invalid',
        targetHost: String(req.headers['x-hi0-target-host'] ?? 'browser-origin'),
        method,
        bindingIds: [],
        detail: 'Browser Origin header rejected on credential substitution proxy',
      });
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'Browser Origin requests are forbidden' }));
      return;
    }

    const target = this.parseTarget(req);
    if (!target) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'Missing or invalid target host (/forward/<host>/<path>)' }));
      return;
    }

    // 0.5. Enforce active NetworkEgressPolicy (`none` / `allowlist`) identically to executeHostFetch
    const egressCheck = isHostAllowedByEgressPolicy(target.targetHost, this.resolveEgressPolicy());
    if (!egressCheck.ok) {
      this.onEgressViolation?.({
        method: 'HTTP',
        host: target.targetHost,
        port: target.targetPort,
        reason: egressCheck.reason,
        detail:
          egressCheck.reason === 'egress_offline'
            ? 'Network egress is set to offline (none)'
            : `Domain ${target.targetHost} is not in allowlist`,
      });
      this.recordAudit({
        outcome: 'blocked_invalid',
        targetHost: target.targetHost,
        method,
        bindingIds: [],
        detail: egressCheck.error,
      });
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: egressCheck.error }));
      return;
    }

    // 1. Reject sentinels smuggled into URL path or query string (headers-only policy)
    const urlHits = this.registry.findSentinelsInText(target.forwardPath);
    if (urlHits.length > 0) {
      this.recordAudit({
        outcome: 'blocked_laundering',
        targetHost: target.targetHost,
        method,
        bindingIds: urlHits,
        detail: 'Credential sentinel is not allowed in URL path or query string',
      });
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'Credential sentinel rejected in URL path/query' }));
      return;
    }

    // 2. Apply header substitution & block cross-host laundering
    const applied = this.registry.applyToHeaders(req.headers, target.targetHost, method);
    if (applied.launderingBlockedIds.length > 0) {
      this.recordAudit({
        outcome: 'blocked_laundering',
        targetHost: target.targetHost,
        method,
        bindingIds: applied.launderingBlockedIds,
        detail: `Sentinel not authorized for host ${target.targetHost} (${method})`,
      });
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          ok: false,
          error: `Credential sentinel is not authorized for ${target.targetHost}`,
        }),
      );
      return;
    }

    // 3. Anti-DNS-rebinding SSRF check before dialing
    const guarded = await resolveAndGuardHost(target.targetHost, {
      allowLoopbackForTest: this.allowLoopbackForTest,
      lookupImpl: this.lookupImpl,
    });
    if (!guarded.ok) {
      this.recordAudit({
        outcome: 'blocked_ssrf',
        targetHost: target.targetHost,
        method,
        bindingIds: applied.substitutedIds,
        detail: guarded.detail,
      });
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: `Target blocked: ${guarded.detail}` }));
      return;
    }

    if (req.destroyed || res.destroyed) {
      return;
    }

    if (applied.substitutedIds.length > 0) {
      this.recordAudit({
        outcome: 'substituted',
        targetHost: target.targetHost,
        method,
        bindingIds: applied.substitutedIds,
        detail: `Injected ${applied.substitutedIds.length} host-scoped credential(s)`,
      });
    }

    const outHeaders = { ...applied.headers };
    if (this.registry.hasBindings()) {
      for (const hk of Object.keys(outHeaders)) {
        if (hk.toLowerCase() === 'accept-encoding') {
          delete outHeaders[hk];
        }
      }
      outHeaders['accept-encoding'] = 'identity';
    }
    outHeaders.host =
      (target.scheme === 'https' && target.targetPort === 443) ||
      (target.scheme === 'http' && target.targetPort === 80)
        ? target.targetHost
        : `${target.targetHost}:${target.targetPort}`;

    const patterns = this.registry.getScrubPatterns();
    const scrubHeaderStr = (val: string): string => scrubTextWithPatterns(val, patterns);

    let activeUpRes: IncomingMessage | null = null;
    const reqFn = target.scheme === 'https' ? httpsRequest : httpRequest;
    const upReq = reqFn(
      {
        host: guarded.resolvedIp,
        port: target.targetPort,
        family: guarded.family,
        servername: target.targetHost,
        method,
        path: target.forwardPath,
        headers: outHeaders,
        timeout: 25_000,
      },
      (upRes) => {
        activeUpRes = upRes;
        const rawCt = typeof upRes.headers['content-type'] === 'string' ? upRes.headers['content-type'] : '';
        const rawEnc =
          typeof upRes.headers['content-encoding'] === 'string'
            ? upRes.headers['content-encoding'].trim().toLowerCase()
            : '';
        const textual = isTextualContentType(rawCt);
        const scrubbingActive = patterns.length > 0;

        let sourceStream: Readable = upRes;
        if (scrubbingActive && rawEnc) {
          const dec = createDecompressionStream(rawEnc, upRes);
          if (!dec.ok) {
            upRes.destroy();
            res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: dec.error }));
            return;
          }
          sourceStream = dec.stream;
        }

        const safeHeaders: Record<string, string | string[] | undefined> = {};
        for (const [hk, hv] of Object.entries(upRes.headers)) {
          const low = hk.toLowerCase();
          if (low === 'transfer-encoding') continue;
          if (
            (textual || scrubbingActive) &&
            (low === 'content-length' || (scrubbingActive && low === 'content-encoding'))
          ) {
            continue;
          }
          if (typeof hv === 'string') {
            safeHeaders[hk] = scrubHeaderStr(hv);
          } else if (Array.isArray(hv)) {
            safeHeaders[hk] = hv.map(scrubHeaderStr);
          } else {
            safeHeaders[hk] = hv;
          }
        }

        res.writeHead(upRes.statusCode ?? 502, safeHeaders);
        if (/^text\/event-stream\b/i.test(rawCt)) {
          res.flushHeaders();
        }
        if (method === 'HEAD') {
          res.end();
          upRes.destroy();
          return;
        }

        // Non-textual / missing Content-Type responses: run raw byte-level sliding-window secret
        // scrubbing whenever secrets exist so arbitrary binary payloads stay intact while secrets
        // can NEVER leak verbatim regardless of upstream Content-Type.
        if (!textual) {
          const patternBuffers = scrubbingActive
            ? patterns.map((p) => Buffer.from(p, 'utf8'))
            : [];
          let carryBuf: Buffer = Buffer.alloc(0);
          let streamedBytes = 0;

          sourceStream.on('data', (chunk: Buffer | string) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            streamedBytes += buf.length;
            if (streamedBytes > this.maxBinaryStreamBytes) {
              upRes.destroy();
              if (sourceStream !== upRes) sourceStream.destroy();
              if (!res.writableEnded) res.end();
              return;
            }
            if (!scrubbingActive) {
              if (!res.writableEnded && !res.write(buf)) {
                sourceStream.pause();
              }
              return;
            }
            const combined = carryBuf.length > 0 ? Buffer.concat([carryBuf, buf]) : buf;
            const scrubbed = scrubBufferWithPatterns(combined, patternBuffers);
            const holdback = computeBufferPrefixHoldback(scrubbed, patternBuffers);
            const emitBuf =
              holdback > 0 ? scrubbed.subarray(0, scrubbed.length - holdback) : scrubbed;
            carryBuf =
              holdback > 0 ? Buffer.from(scrubbed.subarray(scrubbed.length - holdback)) : Buffer.alloc(0);
            if (emitBuf.length > 0 && !res.writableEnded && !res.write(emitBuf)) {
              sourceStream.pause();
            }
          });
          res.on('drain', () => {
            if (!sourceStream.destroyed) sourceStream.resume();
          });
          sourceStream.on('end', () => {
            if (scrubbingActive && carryBuf.length > 0) {
              const tail = scrubBufferWithPatterns(carryBuf, patternBuffers);
              carryBuf = Buffer.alloc(0);
              if (tail.length > 0 && !res.writableEnded) {
                res.write(tail);
              }
            }
            if (!res.writableEnded) res.end();
          });
          sourceStream.on('error', () => {
            upRes.destroy();
            if (!res.writableEnded) res.end();
          });
          return;
        }

        // Textual response: stream via bounded sliding-window scrubber
        const decoder = new StringDecoder('utf8');
        let carry = '';
        let totalTextBytes = 0;

        sourceStream.on('data', (chunk: Buffer | string) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalTextBytes += buf.length;
          if (totalTextBytes > this.maxTextStreamBytes) {
            upRes.destroy();
            if (sourceStream !== upRes) sourceStream.destroy();
            if (!res.writableEnded) res.end();
            return;
          }
          const combined = carry + decoder.write(buf);
          const scrubbed = scrubTextWithPatterns(combined, patterns);
          const holdback = computeSecretPrefixHoldback(scrubbed, patterns);
          const emitPart = holdback > 0 ? scrubbed.slice(0, scrubbed.length - holdback) : scrubbed;
          carry = holdback > 0 ? scrubbed.slice(scrubbed.length - holdback) : '';
          if (emitPart && !res.writableEnded) {
            if (!res.write(emitPart, 'utf8')) {
              sourceStream.pause();
            }
          }
        });

        res.on('drain', () => {
          if (!sourceStream.destroyed) sourceStream.resume();
        });

        sourceStream.on('end', () => {
          const finalText = scrubTextWithPatterns(carry + decoder.end(), patterns);
          carry = '';
          if (!res.writableEnded) {
            if (finalText) res.write(finalText, 'utf8');
            res.end();
          }
        });

        sourceStream.on('error', () => {
          upRes.destroy();
          if (!res.writableEnded) res.end();
        });
      },
    );

    res.once('close', () => {
      if (!res.writableEnded) {
        upReq.destroy();
        activeUpRes?.destroy();
      }
    });

    upReq.once('error', () => {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Upstream request failed' }));
      } else if (!res.writableEnded) {
        res.end();
      }
    });
    upReq.once('timeout', () => upReq.destroy(new Error('Upstream timeout')));
    req.pipe(upReq);
  }
}
