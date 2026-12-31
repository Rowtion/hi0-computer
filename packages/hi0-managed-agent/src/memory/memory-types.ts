/**
 * Core types, hard capacity budgets, and deterministic helpers for Hi0's
 * 5-area provenance-gated personal memory kernel.
 */

export const HI0_MEMORY_AREAS = [
  'about',
  'preferences',
  'people',
  'routines',
  'lessons',
] as const;

export type Hi0MemoryArea = (typeof HI0_MEMORY_AREAS)[number];

export const HI0_MEMORY_STATUSES = ['active', 'archived'] as const;
export type Hi0MemoryStatus = (typeof HI0_MEMORY_STATUSES)[number];

export const HI0_MEMORY_MESSAGE_ORIGINS = [
  'owner_direct',
  'owner_manual_edit',
  'owner_import',
  'owner_sent_mail_style',
  'external_email',
  'webhook',
  'tool_output',
  'web_clip',
  'calendar_invite',
  'background_proactive',
  'im_channel',
] as const;

export type Hi0MemoryMessageOrigin = (typeof HI0_MEMORY_MESSAGE_ORIGINS)[number];

export const HI0_MEMORY_WRITE_CHANNELS = [
  'interactive',
  'settings',
  'background',
  'im',
] as const;

export type Hi0MemoryWriteChannel = (typeof HI0_MEMORY_WRITE_CHANNELS)[number];

export type Hi0SensitiveCategory =
  | 'medical_health'
  | 'religion'
  | 'politics'
  | 'sexual_orientation'
  | 'ethnicity'
  | 'immigration'
  | 'government_id'
  | 'financial_key';

export type Hi0MemoryRejectionCode =
  | 'PROVENANCE_REJECTED_NON_OWNER_SOURCE'
  | 'PROVENANCE_REJECTED_QUOTE_MISMATCH'
  | 'PROVENANCE_REJECTED_SENSITIVE_CATEGORY'
  | 'PROVENANCE_REJECTED_INVALID_PAYLOAD'
  | 'MEMORY_BUDGET_EXCEEDED';

/** Hard capacity & frozen hot-tier budgets. */
export const MAX_MEMORY_BYTES = 256 * 1024;
export const MAX_BODY_CHARS = 4_000;
export const MAX_SUPPORT_QUOTE_CHARS = 400;
export const MAX_SLUG_CHARS = 96;

export const FROZEN_PINNED_MAX_ENTRIES = 20;
export const FROZEN_PINNED_MAX_TOKENS = 1_000;
export const FROZEN_ACTIVE_MAX_ENTRIES = 30;
export const FROZEN_ACTIVE_MAX_TOKENS = 1_400;
export const FROZEN_SNAPSHOT_IDLE_REFRESH_MS = 60 * 60 * 1_000;

export const DEFAULT_UPDATE_CHECK_WINDOW_DAYS = 14;
export const PRIVATE_MEMORY_MIRROR_REL_PATH = '.hi0-private/MEMORY.md';

export interface Hi0OwnerSourceMessage {
  messageId: string;
  role: 'user' | 'assistant' | 'system' | 'tool';
  origin: Hi0MemoryMessageOrigin;
  content: string;
  sessionId?: string;
  createdAt?: number;
}

export type Hi0OwnerMessageLookup = (
  messageId: string,
) => Hi0OwnerSourceMessage | null | undefined;

export interface Hi0MemoryEntry {
  id: string;
  area: Hi0MemoryArea;
  slug: string;
  body: string;
  supportQuote: string;
  sourceMessageId: string;
  pinned: boolean;
  sensitive: boolean;
  status: Hi0MemoryStatus;
  expiresAt: string | null;
  replacedById: string | null;
  replacedBySlug: string | null;
  accessCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface Hi0PendingMemoryWrite {
  id: string;
  area: Hi0MemoryArea;
  slug: string;
  body: string;
  supportQuote: string;
  sourceMessageId: string;
  pinned: boolean;
  sensitive: boolean;
  expiresAt: string | null;
  channel: Hi0MemoryWriteChannel;
  reason: string;
  status: 'pending_approval' | 'approved' | 'rejected';
  createdAt: number;
  resolvedAt: number | null;
}

export interface Hi0MemoryWriteRequest {
  area: Hi0MemoryArea;
  slug: string;
  body: string;
  supportQuote: string;
  sourceMessageId: string;
  pinned?: boolean;
  expiresAt?: string | null;
  channel?: Hi0MemoryWriteChannel;
  sensitiveMemoryEnabled?: boolean;
}

export interface Hi0FrozenMemorySnapshot {
  text: string;
  pinnedCount: number;
  activeCount: number;
  estimatedTokens: number;
  version: number;
  compactionEpoch: number;
  builtAt: number;
}

export interface Hi0MemoryMigrationResult {
  importedCount: number;
  skippedCount: number;
  entries: Hi0MemoryEntry[];
  legacyPath: string;
}

export interface CurrencyToken {
  currency: 'usd' | 'eur' | 'cny_jpy' | 'gbp';
  amount: string;
  /** Canonical display/query tag, e.g. `usd:500`, `eur:500`, `cny_jpy:500`. */
  token: string;
  /** SQLite FTS5 unicode61-safe token, e.g. `usd_500`. */
  ftsToken: string;
}

const VALID_AREA_SET = new Set<string>(HI0_MEMORY_AREAS);
const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/g;

export function isValidMemoryArea(value: unknown): value is Hi0MemoryArea {
  return typeof value === 'string' && VALID_AREA_SET.has(value);
}

export function normalizeMemorySlug(raw: string): string {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[\s/\\]+/g, '-')
    .replace(/[^a-z0-9\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '');
  return normalized.slice(0, MAX_SLUG_CHARS);
}

/**
 * Fast zero-dependency token estimate for frozen hot-tier budgeting.
 * Counts CJK characters (~0.75 tokens each) and non-CJK text (~0.25 tokens/char).
 */
export function estimateMemoryTokens(text: string): number {
  if (!text) return 0;
  const cjkMatches = text.match(CJK_CHAR_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const otherCount = Math.max(0, text.length - cjkCount);
  return Math.ceil(cjkCount * 0.75 + otherCount * 0.25);
}

const ISO_DATE_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(?:Z|([+-])(\d{2}):(\d{2}))?)?$/;

export function isValidIsoDateString(value: string): boolean {
  const trimmed = value.trim();
  const match = ISO_DATE_RE.exec(trimmed);
  if (!match) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  // Reject calendar-invalid dates like '2027-02-30' or '2027-02-29' that Date.parse silently rolls over
  const utcDate = new Date(Date.UTC(year, month - 1, day));
  if (
    utcDate.getUTCFullYear() !== year ||
    utcDate.getUTCMonth() !== month - 1 ||
    utcDate.getUTCDate() !== day
  ) {
    return false;
  }
  if (match[4] !== undefined) {
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = match[6] !== undefined ? Number(match[6]) : 0;
    if (hour > 23 || minute > 59 || second > 59) return false;
  }
  if (match[8] !== undefined) {
    const tzHour = Number(match[8]);
    const tzMin = Number(match[9]);
    if (tzHour > 23 || tzMin > 59) return false;
  }
  const parsed = Date.parse(trimmed.length === 10 ? `${trimmed}T23:59:59.999Z` : trimmed);
  return Number.isFinite(parsed);
}

export function parseExpiryMs(expiresAt: string | null | undefined): number | null {
  if (!expiresAt || !expiresAt.trim()) return null;
  const trimmed = expiresAt.trim();
  if (!isValidIsoDateString(trimmed)) return null;
  const iso = trimmed.length === 10 ? `${trimmed}T23:59:59.999Z` : trimmed;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

export function isEntryExpired(
  expiresAt: string | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  const expiryMs = parseExpiryMs(expiresAt);
  return expiryMs !== null && expiryMs < nowMs;
}

function normalizeCurrencyAmount(raw: string): string {
  const cleaned = raw.replace(/,/g, '').trim();
  if (!cleaned) return '';
  if (cleaned.includes('.')) {
    return cleaned.replace(/\.?0+$/, '');
  }
  return cleaned.replace(/^0+(?=\d)/, '');
}

const CURRENCY_PATTERNS: ReadonlyArray<{
  currency: CurrencyToken['currency'];
  regex: RegExp;
}> = [
  {
    currency: 'usd',
    regex: /(?:\$\s*|US\$\s*|\bUSD\s*)(\d[\d,]*(?:\.\d{1,2})?)|(\d[\d,]*(?:\.\d{1,2})?)\s*(?:USD\b|dollars?\b|美元|美金|刀)/gi,
  },
  {
    currency: 'eur',
    regex: /(?:€\s*|\bEUR\s*)(\d[\d,]*(?:\.\d{1,2})?)|(\d[\d,]*(?:\.\d{1,2})?)\s*(?:EUR\b|euros?\b|欧元)/gi,
  },
  {
    currency: 'cny_jpy',
    regex: /(?:[¥￥]\s*|\b(?:CNY|RMB|JPY)\s*)(\d[\d,]*(?:\.\d{1,2})?)|(\d[\d,]*(?:\.\d{1,2})?)\s*(?:CNY\b|RMB\b|JPY\b|人民币|日元|円|元)/gi,
  },
  {
    currency: 'gbp',
    regex: /(?:£\s*|\bGBP\s*)(\d[\d,]*(?:\.\d{1,2})?)|(\d[\d,]*(?:\.\d{1,2})?)\s*(?:GBP\b|pounds?\b|英镑)/gi,
  },
];

/**
 * Extracts currency-tagged money tokens (`$500` -> `usd:500`, `€500` -> `eur:500`,
 * `¥500` -> `cny_jpy:500`) so cross-currency queries never conflate identical figures.
 */
export function extractCurrencyTokens(text: string): CurrencyToken[] {
  if (!text) return [];
  const results: CurrencyToken[] = [];
  const seen = new Set<string>();

  for (const { currency, regex } of CURRENCY_PATTERNS) {
    regex.lastIndex = 0;
    for (const match of text.matchAll(regex)) {
      const rawAmount = match[1] ?? match[2] ?? '';
      const amount = normalizeCurrencyAmount(rawAmount);
      if (!amount) continue;
      const token = `${currency}:${amount}`;
      if (seen.has(token)) continue;
      seen.add(token);
      results.push({
        currency,
        amount,
        token,
        ftsToken: `${currency}_${amount.replace(/\./g, '_')}`,
      });
    }
  }
  return results;
}
