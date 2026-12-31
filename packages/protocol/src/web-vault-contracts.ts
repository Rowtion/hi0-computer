/**
 * Single-direction cross-layer contracts for Hi0's origin-bound Web Vault blind-fill,
 * single-use TOTP, CSV import, and 10-minute in-memory takeover credential save offer.
 *
 * Security invariant: summary, offer, and autofill status DTOs MUST NEVER expose
 * plaintext passwords, TOTP secrets, CVV codes, or raw card numbers across layers.
 */

import { z } from 'zod';

export const WEB_VAULT_ITEM_KINDS = ['login', 'card'] as const;
export type WebVaultItemKind = (typeof WEB_VAULT_ITEM_KINDS)[number];
export const WebVaultItemKindSchema = z.enum(WEB_VAULT_ITEM_KINDS);

export const WEB_VAULT_CSV_IMPORT_FORMATS = ['chrome', '1password', 'bitwarden'] as const;
export type WebVaultCsvImportFormat = (typeof WEB_VAULT_CSV_IMPORT_FORMATS)[number];
export const WebVaultCsvImportFormatSchema = z.enum(WEB_VAULT_CSV_IMPORT_FORMATS);

export const WEB_VAULT_AUTOFILL_STATUSES = [
  'running',
  'submitted',
  'uncertain',
  'blocked_origin',
  'blocked_tainted',
  'needs_human',
] as const;
export type WebVaultAutofillStatus = (typeof WEB_VAULT_AUTOFILL_STATUSES)[number];
export const WebVaultAutofillStatusSchema = z.enum(WEB_VAULT_AUTOFILL_STATUSES);

/** 10-minute maximum TTL for in-memory credential save offers after human takeover. */
export const TAKEOVER_CREDENTIAL_OFFER_TTL_MS = 10 * 60 * 1000;
export const WEB_VAULT_MAX_CSV_IMPORT_BYTES = 10 * 1024 * 1024;

export const FORBIDDEN_VAULT_PLAINTEXT_KEYS = [
  'password',
  'passcode',
  'pin',
  'totpsecret',
  'totp_secret',
  'otpauth',
  'otpauthurl',
  'otpauth_url',
  'cvv',
  'cvc',
  'cardnumber',
  'card_number',
  'secret',
  'rawsecret',
] as const;

const FORBIDDEN_KEY_SET: ReadonlySet<string> = new Set(FORBIDDEN_VAULT_PLAINTEXT_KEYS);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const CARD_LAST4_RE = /^\d{4}$/;

/**
 * Normalizes a Web Vault origin into a strict `(protocol, hostname, port)` origin string.
 * Rejects wildcards, embedded credentials, non-http(s) schemes, and non-HTTPS remote origins
 * (plain `http:` is permitted only for local loopback test targets).
 */
export function normalizeWebVaultOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('*')) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (parsed.protocol === 'http:' && !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return null;
  }
  if (!parsed.origin || parsed.origin === 'null') return null;
  return parsed.origin;
}

/**
 * Recursively checks whether an object payload contains any forbidden plaintext secret key.
 */
export function hasForbiddenVaultPlaintextKeys(value: unknown, maxDepth = 6): boolean {
  if (maxDepth < 0 || !value || typeof value !== 'object') return false;
  if (Array.isArray(value)) {
    return value.some((item) => hasForbiddenVaultPlaintextKeys(item, maxDepth - 1));
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    const normalized = key.trim().toLowerCase();
    if (FORBIDDEN_KEY_SET.has(normalized)) return true;
    if (nested && typeof nested === 'object' && hasForbiddenVaultPlaintextKeys(nested, maxDepth - 1)) {
      return true;
    }
  }
  return false;
}

const StrictVaultOriginSchema = z
  .string()
  .min(1)
  .max(512)
  .refine((val) => normalizeWebVaultOrigin(val) === val, {
    message: 'origin must be a normalized strict https (or loopback http) origin',
  });

export interface WebVaultSummaryItem {
  itemId: string;
  kind: WebVaultItemKind;
  label: string;
  origin: string;
  usernameHint: string;
  hasTotp: boolean;
  cardLast4?: string;
  updatedAt: number;
}

export const WebVaultSummaryItemSchema: z.ZodType<WebVaultSummaryItem> = z
  .object({
    itemId: z.string().min(1).max(128),
    kind: WebVaultItemKindSchema,
    label: z.string().min(1).max(200),
    origin: StrictVaultOriginSchema,
    usernameHint: z.string().max(200),
    hasTotp: z.boolean(),
    cardLast4: z.string().regex(CARD_LAST4_RE).optional(),
    updatedAt: z.number().finite().nonnegative(),
  })
  .strict()
  .refine((item) => !hasForbiddenVaultPlaintextKeys(item), {
    message: 'WebVaultSummaryItem must never contain plaintext secret fields',
  })
  .refine((item) => item.kind === 'card' || item.cardLast4 === undefined, {
    message: 'cardLast4 is only valid for card vault items',
  });

export interface WebVaultCsvImportRequestDto {
  format: WebVaultCsvImportFormat;
  csvContent: string;
  dryRun?: boolean;
  overwriteExisting?: boolean;
}

export const WebVaultCsvImportRequestDtoSchema: z.ZodType<WebVaultCsvImportRequestDto> = z.object({
  format: WebVaultCsvImportFormatSchema,
  csvContent: z.string().min(1).max(WEB_VAULT_MAX_CSV_IMPORT_BYTES),
  dryRun: z.boolean().optional(),
  overwriteExisting: z.boolean().optional(),
});

export interface WebVaultCsvImportReceiptDto {
  format: WebVaultCsvImportFormat;
  importedCount: number;
  updatedCount: number;
  skippedCount: number;
  errorCount: number;
  errors?: string[];
  importedAt: number;
}

export const WebVaultCsvImportReceiptDtoSchema: z.ZodType<WebVaultCsvImportReceiptDto> = z.object({
  format: WebVaultCsvImportFormatSchema,
  importedCount: z.number().int().nonnegative(),
  updatedCount: z.number().int().nonnegative(),
  skippedCount: z.number().int().nonnegative(),
  errorCount: z.number().int().nonnegative(),
  errors: z.array(z.string().max(300)).max(100).optional(),
  importedAt: z.number().finite().nonnegative(),
});

export interface TakeoverCredentialSaveOfferDto {
  offerId: string;
  origin: string;
  usernameHint: string;
  createdAt: number;
  expiresAt: number;
}

export const TakeoverCredentialSaveOfferDtoSchema: z.ZodType<TakeoverCredentialSaveOfferDto> = z
  .object({
    offerId: z.string().min(1).max(128),
    origin: StrictVaultOriginSchema,
    usernameHint: z.string().min(1).max(200),
    createdAt: z.number().finite().nonnegative(),
    expiresAt: z.number().finite().nonnegative(),
  })
  .strict()
  .refine((offer) => !hasForbiddenVaultPlaintextKeys(offer), {
    message: 'TakeoverCredentialSaveOfferDto must never contain plaintext secret fields',
  })
  .refine(
    (offer) =>
      offer.expiresAt > offer.createdAt &&
      offer.expiresAt - offer.createdAt <= TAKEOVER_CREDENTIAL_OFFER_TTL_MS,
    {
      message: 'TakeoverCredentialSaveOfferDto TTL must be > 0 and <= 10 minutes',
    },
  );

export interface WebVaultAutofillStatusDto {
  leaseId: string;
  itemId: string;
  origin: string;
  status: WebVaultAutofillStatus;
  totpUsed?: boolean;
  scriptFrozen?: boolean;
  reason?: string;
  updatedAt: number;
}

export const WebVaultAutofillStatusDtoSchema: z.ZodType<WebVaultAutofillStatusDto> = z
  .object({
    leaseId: z.string().min(1).max(128),
    itemId: z.string().min(1).max(128),
    origin: StrictVaultOriginSchema,
    status: WebVaultAutofillStatusSchema,
    totpUsed: z.boolean().optional(),
    scriptFrozen: z.boolean().optional(),
    reason: z.string().max(400).optional(),
    updatedAt: z.number().finite().nonnegative(),
  })
  .strict();

export function isTakeoverCredentialOfferExpired(
  offer: Pick<TakeoverCredentialSaveOfferDto, 'expiresAt'>,
  nowMs = Date.now(),
): boolean {
  return !Number.isFinite(offer.expiresAt) || nowMs >= offer.expiresAt;
}

export function isWebVaultAutofillReplayBlocked(status: WebVaultAutofillStatus): boolean {
  return status === 'running' || status === 'uncertain' || status === 'blocked_tainted';
}
