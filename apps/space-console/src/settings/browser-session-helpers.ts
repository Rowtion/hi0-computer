export const MAX_CLIENT_SESSION_BUNDLE_BYTES = 5 * 1024 * 1024;

export type BrowserSessionTtlOption = '1h' | '24h' | '7d' | 'manual';

export const BROWSER_SESSION_TTL_SECONDS: Record<BrowserSessionTtlOption, number | null> = {
  '1h': 3_600,
  '24h': 86_400,
  '7d': 604_800,
  manual: null,
};

export interface BrowserSessionStatus {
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

export interface ParsedSessionBundle {
  storageState: Record<string, unknown>;
  domains: string[];
  cookieCount: number;
  originCount: number;
}

export type ParseSessionBundleErrorCode =
  | 'too_large'
  | 'invalid_json'
  | 'invalid_shape'
  | 'no_domains';

const VALID_DOMAIN_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

function normalizeDomain(raw: string): string | null {
  const cleaned = raw.trim().toLowerCase().replace(/^\.+/, '').replace(/\.$/, '');
  if (!cleaned || cleaned.length > 253) return null;
  if (!VALID_DOMAIN_RE.test(cleaned)) return null;
  if (
    cleaned === 'localhost' ||
    cleaned.endsWith('.localhost') ||
    cleaned.endsWith('.local') ||
    cleaned.endsWith('.internal')
  ) {
    return null;
  }
  return cleaned;
}

export function parseStorageStateBundle(
  rawText: string,
): { ok: true; bundle: ParsedSessionBundle } | { ok: false; code: ParseSessionBundleErrorCode } {
  if (new TextEncoder().encode(rawText).byteLength > MAX_CLIENT_SESSION_BUNDLE_BYTES) {
    return { ok: false, code: 'too_large' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, code: 'invalid_json' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, code: 'invalid_shape' };
  }
  const rec = parsed as Record<string, unknown>;
  const cookies = Array.isArray(rec.cookies) ? rec.cookies : [];
  const origins = Array.isArray(rec.origins) ? rec.origins : [];
  if (
    (rec.cookies !== undefined && !Array.isArray(rec.cookies)) ||
    (rec.origins !== undefined && !Array.isArray(rec.origins))
  ) {
    return { ok: false, code: 'invalid_shape' };
  }

  const domainSet = new Set<string>();
  for (const item of cookies) {
    if (!item || typeof item !== 'object') continue;
    const c = item as Record<string, unknown>;
    if (typeof c.domain === 'string') {
      const norm = normalizeDomain(c.domain);
      if (norm) domainSet.add(norm);
    } else if (typeof c.url === 'string') {
      try {
        const norm = normalizeDomain(new URL(c.url).hostname);
        if (norm) domainSet.add(norm);
      } catch {
        // Skip malformed url
      }
    }
  }
  for (const item of origins) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    if (typeof o.origin === 'string') {
      try {
        const norm = normalizeDomain(new URL(o.origin).hostname);
        if (norm) domainSet.add(norm);
      } catch {
        // Skip malformed origin
      }
    }
  }

  const domains = Array.from(domainSet).sort();
  if (domains.length === 0) {
    return { ok: false, code: 'no_domains' };
  }
  return {
    ok: true,
    bundle: {
      storageState: rec,
      domains,
      cookieCount: cookies.length,
      originCount: origins.length,
    },
  };
}

export function formatSessionExpiryRemaining(
  expiresAt: string | null,
  nowMs = Date.now(),
): { kind: 'manual' } | { kind: 'expired' } | { kind: 'remaining'; text: string } {
  if (!expiresAt) return { kind: 'manual' };
  const expMs = Date.parse(expiresAt);
  if (!Number.isFinite(expMs)) return { kind: 'manual' };
  const diffMs = expMs - nowMs;
  if (diffMs <= 0) return { kind: 'expired' };

  const totalMinutes = Math.floor(diffMs / 60_000);
  if (totalMinutes < 1) return { kind: 'remaining', text: '<1m' };
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) {
    return { kind: 'remaining', text: hours > 0 ? `${days}d ${hours}h` : `${days}d` };
  }
  if (hours > 0) {
    return { kind: 'remaining', text: minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h` };
  }
  return { kind: 'remaining', text: `${minutes}m` };
}

export function pickJsonFile(onSelected: (file: File) => void): void {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.json,application/json';
  input.addEventListener(
    'change',
    () => {
      const file = input.files?.[0];
      if (file) onSelected(file);
    },
    { once: true },
  );
  input.click();
}
