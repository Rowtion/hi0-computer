import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { join } from 'node:path';

function isDisallowedSessionHostname(host: string): boolean {
  const h = host.toLowerCase();
  if (isIP(h) !== 0) return true;
  if (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h.endsWith('.local') ||
    h.endsWith('.internal') ||
    h.endsWith('.home.arpa')
  ) {
    return true;
  }
  return false;
}

export const MAX_BROWSER_SESSION_IMPORT_BYTES = 5 * 1024 * 1024;
const IMPORTED_SESSION_METADATA_FILENAME = 'hi0-imported-session.json';
const PENDING_SESSION_PURGE_FILENAME = '.hi0-session-purge.json';
const MAX_COOKIES_COUNT = 5_000;
const MAX_ORIGINS_COUNT = 500;
const MAX_STORAGE_ENTRIES_PER_ORIGIN = 2_000;
const MAX_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days hard ceiling

type SameSitePolicy = 'Strict' | 'Lax' | 'None';

interface PlaywrightStorageCookie {
  name: string;
  value: string;
  domain: string;
  path?: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: SameSitePolicy;
  url?: string;
}

interface PlaywrightStorageEntry {
  name: string;
  value: string;
}

interface PlaywrightStorageOrigin {
  origin: string;
  localStorage?: PlaywrightStorageEntry[];
  sessionStorage?: PlaywrightStorageEntry[];
}

interface PlaywrightStorageState {
  cookies?: PlaywrightStorageCookie[];
  origins?: PlaywrightStorageOrigin[];
}

export interface HostBrowserSessionImportInput {
  storageState: PlaywrightStorageState | string;
  allowedDomains: readonly string[];
  ttlSeconds?: number | null;
  sourceLabel?: string;
  allowInsecure?: boolean;
}

export interface HostBrowserImportedSessionStatus {
  state: 'none' | 'active' | 'expired';
  sourceLabel: string | null;
  allowedDomains: string[];
  importedAt: string | null;
  expiresAt: string | null;
  ttlSeconds: number | null;
  cookieCount: number;
  originCount: number;
  expiredAt: string | null;
}

export interface HostBrowserSessionImportResult {
  ok: boolean;
  statusCode?: number;
  error?: string;
  session?: HostBrowserImportedSessionStatus;
  importedCookies?: number;
  importedOrigins?: number;
}

export interface HostBrowserSessionWipeResult {
  ok: boolean;
  error?: string;
  session: HostBrowserImportedSessionStatus;
  clearedDomains: string[];
}

export interface ImportedSessionMetadataFile {
  version: 1;
  status: 'active' | 'expired';
  sourceLabel: string;
  allowedDomains: string[];
  importedAt: string;
  expiresAt: string | null;
  ttlSeconds: number | null;
  cookieCount: number;
  originCount: number;
  expiredAt: string | null;
}

export interface PreparedCdpCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite?: SameSitePolicy;
  expires?: number;
}

export interface PreparedOriginStorage {
  origin: string;
  hostname: string;
  localStorage: PlaywrightStorageEntry[];
  sessionStorage: PlaywrightStorageEntry[];
}

export interface PreparedSessionImport {
  allowedDomains: string[];
  sourceLabel: string;
  ttlSeconds: number | null;
  importedAt: string;
  expiresAt: string | null;
  cookies: PreparedCdpCookie[];
  origins: PreparedOriginStorage[];
}

const VALID_HOSTNAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

export function emptyImportedSessionStatus(): HostBrowserImportedSessionStatus {
  return {
    state: 'none',
    sourceLabel: null,
    allowedDomains: [],
    importedAt: null,
    expiresAt: null,
    ttlSeconds: null,
    cookieCount: 0,
    originCount: 0,
    expiredAt: null,
  };
}

function normalizeSessionDomain(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  let cleaned = raw.trim().toLowerCase();
  if (!cleaned) return null;
  if (/[\x00-\x1f\x7f\s/*?]/.test(cleaned)) return null;
  if (cleaned.startsWith('.')) {
    cleaned = cleaned.replace(/^\.+/, '');
  }
  if (cleaned.endsWith('.')) {
    cleaned = cleaned.slice(0, -1);
  }
  if (!cleaned || cleaned.length > 253) return null;
  if (!VALID_HOSTNAME_RE.test(cleaned)) return null;
  if (isDisallowedSessionHostname(cleaned)) return null;
  return cleaned;
}

export function domainMatchesAllowlist(
  candidateDomain: string,
  allowedDomains: readonly string[],
): boolean {
  const norm = normalizeSessionDomain(candidateDomain);
  if (!norm) return false;
  for (const allowed of allowedDomains) {
    if (norm === allowed || norm.endsWith(`.${allowed}`)) {
      return true;
    }
  }
  return false;
}

function sanitizeSourceLabel(raw: unknown): string {
  if (typeof raw !== 'string') return 'storageState.json';
  const cleaned = raw.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 120);
  return cleaned || 'storageState.json';
}

function normalizeTtlSeconds(raw: unknown): { ok: true; value: number | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, value: null };
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return { ok: false, error: 'ttlSeconds must be a positive number or null for manual expiry' };
  }
  const rounded = Math.round(raw);
  if (rounded > MAX_TTL_SECONDS) {
    return { ok: false, error: `ttlSeconds cannot exceed ${MAX_TTL_SECONDS} seconds` };
  }
  return { ok: true, value: rounded };
}

function parseStorageEntries(
  raw: unknown,
  label: 'localStorage' | 'sessionStorage',
): { ok: true; entries: PlaywrightStorageEntry[] } | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, entries: [] };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, error: `${label} must be an array of { name, value } entries` };
  }
  if (raw.length > MAX_STORAGE_ENTRIES_PER_ORIGIN) {
    return { ok: false, error: `${label} exceeds ${MAX_STORAGE_ENTRIES_PER_ORIGIN} entries per origin` };
  }
  const entries: PlaywrightStorageEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, error: `Invalid ${label} entry; expected an object with name and value` };
    }
    const rec = item as Record<string, unknown>;
    if (typeof rec.name !== 'string' || typeof rec.value !== 'string') {
      return { ok: false, error: `Each ${label} entry must have string name and value fields` };
    }
    entries.push({ name: rec.name, value: rec.value });
  }
  return { ok: true, entries };
}

export function parseAndFilterSessionImport(
  input: HostBrowserSessionImportInput,
  nowMs = Date.now(),
): { ok: true; prepared: PreparedSessionImport } | { ok: false; statusCode: number; error: string } {
  if (!input || typeof input !== 'object') {
    return { ok: false, statusCode: 400, error: 'Session import payload must be a JSON object' };
  }

  let rawStateObj: unknown;
  if (typeof input.storageState === 'string') {
    const byteLen = Buffer.byteLength(input.storageState, 'utf8');
    if (byteLen > MAX_BROWSER_SESSION_IMPORT_BYTES) {
      return {
        ok: false,
        statusCode: 413,
        error: `storageState payload exceeds ${MAX_BROWSER_SESSION_IMPORT_BYTES} byte limit`,
      };
    }
    try {
      rawStateObj = JSON.parse(input.storageState);
    } catch {
      return { ok: false, statusCode: 400, error: 'Malformed storageState JSON payload' };
    }
  } else if (input.storageState && typeof input.storageState === 'object' && !Array.isArray(input.storageState)) {
    const serializedBytes = Buffer.byteLength(JSON.stringify(input.storageState), 'utf8');
    if (serializedBytes > MAX_BROWSER_SESSION_IMPORT_BYTES) {
      return {
        ok: false,
        statusCode: 413,
        error: `storageState payload exceeds ${MAX_BROWSER_SESSION_IMPORT_BYTES} byte limit`,
      };
    }
    rawStateObj = input.storageState;
  } else {
    return { ok: false, statusCode: 400, error: 'storageState must be a JSON object or JSON string' };
  }

  if (!rawStateObj || typeof rawStateObj !== 'object' || Array.isArray(rawStateObj)) {
    return { ok: false, statusCode: 400, error: 'storageState must be a JSON object' };
  }

  const stateRec = rawStateObj as Record<string, unknown>;
  if (stateRec.cookies !== undefined && !Array.isArray(stateRec.cookies)) {
    return { ok: false, statusCode: 400, error: 'storageState.cookies must be an array' };
  }
  if (stateRec.origins !== undefined && !Array.isArray(stateRec.origins)) {
    return { ok: false, statusCode: 400, error: 'storageState.origins must be an array' };
  }

  if (!Array.isArray(input.allowedDomains) || input.allowedDomains.length === 0) {
    return { ok: false, statusCode: 400, error: 'Select at least one allowed domain to import' };
  }

  const allowedSet = new Set<string>();
  for (const rawDomain of input.allowedDomains) {
    const norm = normalizeSessionDomain(rawDomain);
    if (!norm) {
      return {
        ok: false,
        statusCode: 400,
        error: 'allowedDomains contains an invalid or disallowed domain',
      };
    }
    allowedSet.add(norm);
  }
  const allowedDomains = Array.from(allowedSet).sort();

  const ttlChecked = normalizeTtlSeconds(input.ttlSeconds);
  if (!ttlChecked.ok) {
    return { ok: false, statusCode: 400, error: ttlChecked.error };
  }

  const allowInsecure = input.allowInsecure === true;
  const importedAt = new Date(nowMs).toISOString();
  const expiresAtMs = ttlChecked.value !== null ? nowMs + ttlChecked.value * 1000 : null;
  const expiresAt = expiresAtMs !== null ? new Date(expiresAtMs).toISOString() : null;
  const expiresAtSec = expiresAtMs !== null ? Math.floor(expiresAtMs / 1000) : null;

  const rawCookies = Array.isArray(stateRec.cookies) ? stateRec.cookies : [];
  if (rawCookies.length > MAX_COOKIES_COUNT) {
    return { ok: false, statusCode: 400, error: `storageState exceeds maximum of ${MAX_COOKIES_COUNT} cookies` };
  }

  const preparedCookies: PreparedCdpCookie[] = [];
  for (const item of rawCookies) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, statusCode: 400, error: 'storageState.cookies contains an invalid entry' };
    }
    const c = item as Record<string, unknown>;
    if (typeof c.name !== 'string' || !c.name.trim() || /[\x00-\x1f\x7f]/.test(c.name)) {
      return { ok: false, statusCode: 400, error: 'Cookie name must be a non-empty string without control characters' };
    }
    if (typeof c.value !== 'string' || /[\x00-\x1f\x7f]/.test(c.value)) {
      return { ok: false, statusCode: 400, error: 'Cookie value must be a string without control characters' };
    }

    let cookieDomainRaw = typeof c.domain === 'string' ? c.domain.trim() : '';
    if (typeof c.url === 'string' && c.url.trim()) {
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(c.url.trim());
      } catch {
        return { ok: false, statusCode: 400, error: 'Cookie url field is malformed' };
      }
      if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
        return { ok: false, statusCode: 400, error: 'Cookie url must use https: protocol' };
      }
      if (parsedUrl.protocol !== 'https:' && !allowInsecure) {
        return {
          ok: false,
          statusCode: 400,
          error: 'Non-HTTPS cookie URLs are rejected unless allowInsecure is explicitly enabled',
        };
      }
      if (!cookieDomainRaw) {
        cookieDomainRaw = parsedUrl.hostname;
      }
    }

    const normDomain = normalizeSessionDomain(cookieDomainRaw);
    if (!normDomain) {
      continue;
    }
    if (!domainMatchesAllowlist(normDomain, allowedDomains)) {
      continue;
    }

    const isSecure = c.secure === undefined ? true : Boolean(c.secure);
    if (!isSecure && !allowInsecure) {
      return {
        ok: false,
        statusCode: 400,
        error: 'Insecure non-HTTPS cookies (secure: false) are rejected unless allowInsecure is explicitly enabled',
      };
    }

    let sameSite: SameSitePolicy | undefined;
    if (c.sameSite !== undefined && c.sameSite !== null && c.sameSite !== '') {
      if (c.sameSite === 'Strict' || c.sameSite === 'Lax' || c.sameSite === 'None') {
        sameSite = c.sameSite;
      } else {
        return { ok: false, statusCode: 400, error: 'Cookie sameSite must be Strict, Lax, or None' };
      }
    }
    if (sameSite === 'None' && !isSecure) {
      return { ok: false, statusCode: 400, error: 'SameSite=None cookies require secure: true' };
    }

    const path = typeof c.path === 'string' && c.path.startsWith('/') ? c.path : '/';
    const httpOnly = Boolean(c.httpOnly);

    let effectiveExpires: number | undefined;
    if (typeof c.expires === 'number' && Number.isFinite(c.expires) && c.expires > 0) {
      effectiveExpires =
        expiresAtSec !== null ? Math.min(Math.floor(c.expires), expiresAtSec) : Math.floor(c.expires);
    } else if (expiresAtSec !== null) {
      effectiveExpires = expiresAtSec;
    }

    // Preserve leading dot for domain cookies if present in original domain
    const preservedDomain = cookieDomainRaw.startsWith('.') ? `.${normDomain}` : normDomain;

    preparedCookies.push({
      name: c.name,
      value: c.value,
      domain: preservedDomain,
      path,
      secure: isSecure,
      httpOnly,
      ...(sameSite ? { sameSite } : {}),
      ...(effectiveExpires !== undefined ? { expires: effectiveExpires } : {}),
    });
  }

  const rawOrigins = Array.isArray(stateRec.origins) ? stateRec.origins : [];
  if (rawOrigins.length > MAX_ORIGINS_COUNT) {
    return { ok: false, statusCode: 400, error: `storageState exceeds maximum of ${MAX_ORIGINS_COUNT} origins` };
  }

  const preparedOrigins: PreparedOriginStorage[] = [];
  for (const item of rawOrigins) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, statusCode: 400, error: 'storageState.origins contains an invalid entry' };
    }
    const o = item as Record<string, unknown>;
    if (typeof o.origin !== 'string' || !o.origin.trim()) {
      return { ok: false, statusCode: 400, error: 'Each origin entry must include a valid origin URL' };
    }
    let parsedOrigin: URL;
    try {
      parsedOrigin = new URL(o.origin.trim());
    } catch {
      return { ok: false, statusCode: 400, error: 'storageState.origins contains a malformed origin URL' };
    }
    if (parsedOrigin.protocol !== 'https:' && parsedOrigin.protocol !== 'http:') {
      return { ok: false, statusCode: 400, error: 'Origin URL must use https: protocol' };
    }

    const normHost = normalizeSessionDomain(parsedOrigin.hostname);
    if (!normHost || !domainMatchesAllowlist(normHost, allowedDomains)) {
      continue;
    }

    if (parsedOrigin.protocol !== 'https:' && !allowInsecure) {
      return {
        ok: false,
        statusCode: 400,
        error: 'Non-HTTPS origins are rejected unless allowInsecure is explicitly enabled',
      };
    }

    const localChecked = parseStorageEntries(o.localStorage, 'localStorage');
    if (!localChecked.ok) {
      return { ok: false, statusCode: 400, error: localChecked.error };
    }
    const sessionChecked = parseStorageEntries(o.sessionStorage, 'sessionStorage');
    if (!sessionChecked.ok) {
      return { ok: false, statusCode: 400, error: sessionChecked.error };
    }

    if (localChecked.entries.length > 0 || sessionChecked.entries.length > 0) {
      preparedOrigins.push({
        origin: parsedOrigin.origin,
        hostname: normHost,
        localStorage: localChecked.entries,
        sessionStorage: sessionChecked.entries,
      });
    }
  }

  if (preparedCookies.length === 0 && preparedOrigins.length === 0) {
    return {
      ok: false,
      statusCode: 400,
      error: 'No cookies or web storage entries matched the selected allowed domains',
    };
  }

  return {
    ok: true,
    prepared: {
      allowedDomains,
      sourceLabel: sanitizeSourceLabel(input.sourceLabel),
      ttlSeconds: ttlChecked.value,
      importedAt,
      expiresAt,
      cookies: preparedCookies,
      origins: preparedOrigins,
    },
  };
}

/**
 * Build a self-contained script suitable for `Page.addScriptToEvaluateOnNewDocument`
 * (or immediate `Runtime.evaluate`) that hydrates `localStorage` and `sessionStorage`
 * strictly when `window.location.origin` matches an allowlisted origin.
 */
export function buildOriginStorageHydrationScript(
  origins: readonly PreparedOriginStorage[],
  revisionToken: string,
): string {
  const payloadByOrigin: Record<
    string,
    { localStorage: PlaywrightStorageEntry[]; sessionStorage: PlaywrightStorageEntry[] }
  > = {};
  for (const item of origins) {
    payloadByOrigin[item.origin] = {
      localStorage: item.localStorage,
      sessionStorage: item.sessionStorage,
    };
  }
  const serializedMap = JSON.stringify(payloadByOrigin);
  const serializedRev = JSON.stringify(revisionToken);
  return `(() => {
    try {
      const origin = window.location && window.location.origin;
      if (!origin) return;
      const map = ${serializedMap};
      const entry = map[origin];
      if (!entry) return;
      const revKey = '__hi0_session_rev__';
      const rev = ${serializedRev};
      if (Array.isArray(entry.localStorage) && entry.localStorage.length > 0) {
        try {
          if (window.localStorage.getItem(revKey) !== rev) {
            for (const pair of entry.localStorage) {
              window.localStorage.setItem(pair.name, pair.value);
            }
            window.localStorage.setItem(revKey, rev);
          }
        } catch {}
      }
      if (Array.isArray(entry.sessionStorage) && entry.sessionStorage.length > 0) {
        try {
          if (window.sessionStorage.getItem(revKey) !== rev) {
            for (const pair of entry.sessionStorage) {
              window.sessionStorage.setItem(pair.name, pair.value);
            }
            window.sessionStorage.setItem(revKey, rev);
          }
        } catch {}
      }
    } catch {}
  })();`;
}

function ensureProfileDirExists(profileDir: string, platform: NodeJS.Platform): void {
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  if (platform !== 'win32') {
    try {
      chmodSync(profileDir, 0o700);
    } catch {
      // Best-effort owner-only permissions
    }
  }
}

export function writeImportedSessionMetadata(
  profileDir: string,
  metadata: ImportedSessionMetadataFile,
  platform: NodeJS.Platform = process.platform,
): void {
  ensureProfileDirExists(profileDir, platform);
  const filePath = join(profileDir, IMPORTED_SESSION_METADATA_FILENAME);
  writeFileSync(filePath, `${JSON.stringify(metadata, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  if (platform !== 'win32') {
    try {
      chmodSync(filePath, 0o600);
    } catch {
      // Best-effort owner-only permissions
    }
  }
}

export function readImportedSessionMetadata(profileDir: string): ImportedSessionMetadataFile | null {
  const filePath = join(profileDir, IMPORTED_SESSION_METADATA_FILENAME);
  if (!existsSync(filePath)) return null;
  try {
    const raw = readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<ImportedSessionMetadataFile> | null;
    if (!parsed || typeof parsed !== 'object' || parsed.version !== 1) return null;
    const status = parsed.status === 'expired' ? 'expired' : 'active';
    const allowedDomains = Array.isArray(parsed.allowedDomains)
      ? parsed.allowedDomains.map((d) => normalizeSessionDomain(String(d))).filter((d): d is string => Boolean(d))
      : [];
    return {
      version: 1,
      status,
      sourceLabel: sanitizeSourceLabel(parsed.sourceLabel),
      allowedDomains,
      importedAt: typeof parsed.importedAt === 'string' ? parsed.importedAt : new Date(0).toISOString(),
      expiresAt: typeof parsed.expiresAt === 'string' ? parsed.expiresAt : null,
      ttlSeconds:
        typeof parsed.ttlSeconds === 'number' && Number.isFinite(parsed.ttlSeconds) && parsed.ttlSeconds > 0
          ? parsed.ttlSeconds
          : null,
      cookieCount:
        typeof parsed.cookieCount === 'number' && Number.isFinite(parsed.cookieCount)
          ? Math.max(0, Math.floor(parsed.cookieCount))
          : 0,
      originCount:
        typeof parsed.originCount === 'number' && Number.isFinite(parsed.originCount)
          ? Math.max(0, Math.floor(parsed.originCount))
          : 0,
      expiredAt: typeof parsed.expiredAt === 'string' ? parsed.expiredAt : null,
    };
  } catch {
    return null;
  }
}

export function deleteImportedSessionMetadata(profileDir: string): void {
  const filePath = join(profileDir, IMPORTED_SESSION_METADATA_FILENAME);
  try {
    rmSync(filePath, { force: true });
  } catch {
    // Ignore missing/unremovable file
  }
}

export function metadataToStatus(meta: ImportedSessionMetadataFile | null): HostBrowserImportedSessionStatus {
  if (!meta) return emptyImportedSessionStatus();
  return {
    state: meta.status,
    sourceLabel: meta.sourceLabel,
    allowedDomains: [...meta.allowedDomains],
    importedAt: meta.importedAt,
    expiresAt: meta.expiresAt,
    ttlSeconds: meta.ttlSeconds,
    cookieCount: meta.cookieCount,
    originCount: meta.originCount,
    expiredAt: meta.expiredAt,
  };
}

export function isImportedSessionExpired(
  meta: ImportedSessionMetadataFile | null,
  nowMs = Date.now(),
): boolean {
  if (!meta || meta.status !== 'active' || !meta.expiresAt) return false;
  const expMs = Date.parse(meta.expiresAt);
  return Number.isFinite(expMs) && nowMs >= expMs;
}

export function writePendingSessionPurgeDomains(
  profileDir: string,
  domains: readonly string[],
  platform: NodeJS.Platform = process.platform,
): void {
  const existing = readPendingSessionPurgeDomains(profileDir);
  const merged = new Set<string>(existing);
  for (const d of domains) {
    const norm = normalizeSessionDomain(d);
    if (norm) merged.add(norm);
  }
  if (merged.size === 0) return;
  ensureProfileDirExists(profileDir, platform);
  const filePath = join(profileDir, PENDING_SESSION_PURGE_FILENAME);
  writeFileSync(filePath, `${JSON.stringify({ domains: Array.from(merged).sort() })}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  if (platform !== 'win32') {
    try {
      chmodSync(filePath, 0o600);
    } catch {
      // Best-effort owner-only permissions
    }
  }
}

export function readPendingSessionPurgeDomains(profileDir: string): string[] {
  const filePath = join(profileDir, PENDING_SESSION_PURGE_FILENAME);
  if (!existsSync(filePath)) return [];
  try {
    const raw = readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as { domains?: unknown } | null;
    if (!parsed || !Array.isArray(parsed.domains)) return [];
    return parsed.domains
      .map((d) => normalizeSessionDomain(String(d)))
      .filter((d): d is string => Boolean(d));
  } catch {
    return [];
  }
}

export function deletePendingSessionPurgeDomains(profileDir: string): void {
  const filePath = join(profileDir, PENDING_SESSION_PURGE_FILENAME);
  try {
    rmSync(filePath, { force: true });
  } catch {
    // Ignore
  }
}
