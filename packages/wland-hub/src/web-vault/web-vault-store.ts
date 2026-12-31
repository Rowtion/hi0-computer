/**
 * Encrypted origin-bound Web Vault store for logins, payment cards, offline CSV import
 * (Chrome / 1Password / Bitwarden), and RFC 6238 TOTP generation (zero external deps).
 *
 * Security invariants:
 * - Zero plaintext password, TOTP secret, PAN, or CVV ever appears in agent-facing
 *   summaries, logs, or error messages.
 * - Origins are strictly normalized `(protocol, hostname, port)` HTTPS tuples
 *   (loopback HTTP permitted only for local testing; wildcards & embedded creds rejected).
 * - Decrypted secrets are accessible ONLY via `getDecryptedItemForAutofill` after exact
 *   normalized origin verification.
 */

import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  hasForbiddenVaultPlaintextKeys,
  normalizeWebVaultOrigin,
  WebVaultCsvImportReceiptDtoSchema,
  WebVaultCsvImportRequestDtoSchema,
  WebVaultSummaryItemSchema,
  type WebVaultCsvImportFormat,
  type WebVaultCsvImportReceiptDto,
  type WebVaultCsvImportRequestDto,
  type WebVaultItemKind,
  type WebVaultSummaryItem,
} from '@hi0/protocol';
import { redactSecretText } from '../redaction.js';
import {
  hardenVaultDirectory,
  hardenVaultFile,
  loadOrCreateProtectedMasterKey,
  WindowsVaultProtectionError,
  type WindowsVaultProtectionRuntime,
  writeAtomicSecure,
} from '../windows-vault-protection.js';

export type WebVaultErrorCode =
  | 'INVALID_ORIGIN' | 'ORIGIN_MISMATCH' | 'ITEM_NOT_FOUND' | 'INVALID_ITEM'
  | 'INVALID_TOTP_SECRET' | 'INVALID_CSV' | 'OFFER_EXPIRED' | 'VAULT_CORRUPT' | 'VAULT_WRITE_FAILED';

export class WebVaultError extends Error {
  readonly code: WebVaultErrorCode;
  constructor(code: WebVaultErrorCode, message: string, options?: { cause?: unknown }) {
    super(redactSecretText(message), options);
    this.name = 'WebVaultError';
    this.code = code;
  }
}

interface AesGcmSealedBox { alg: 'aes-256-gcm'; iv: string; tag: string; ciphertext: string }

export interface WebVaultLoginItem {
  itemId: string; kind: 'login'; label: string; origin: string; username: string;
  encryptedPassword: AesGcmSealedBox; encryptedTotpSecret?: AesGcmSealedBox;
  createdAt: number; updatedAt: number;
}

export interface WebVaultCardItem {
  itemId: string; kind: 'card'; label: string; origin: string; cardholder: string;
  encryptedPan: AesGcmSealedBox; cardLast4: string; expMonth: number; expYear: number;
  encryptedCvv: AesGcmSealedBox; billingPostalCode: string;
  createdAt: number; updatedAt: number;
}

export type StoredWebVaultItem = WebVaultLoginItem | WebVaultCardItem;

export interface CreateWebVaultLoginInput {
  itemId?: string; label?: string; origin: string; username: string;
  password: string; totpSecret?: string; overwriteExisting?: boolean;
}

export interface CreateWebVaultCardInput {
  itemId?: string; label: string; origin: string; cardholder: string;
  pan: string; expMonth: number; expYear: number; cvv: string; billingPostalCode: string;
}

export type DecryptedWebVaultItem =
  | { kind: 'login'; itemId: string; label: string; origin: string; username: string; password: string; totpSecret?: string }
  | { kind: 'card'; itemId: string; label: string; origin: string; cardholder: string; pan: string; cardLast4: string; expMonth: number; expYear: number; cvv: string; billingPostalCode: string };

export interface WebVaultStoreOptions {
  baseDataDir?: string; masterKey?: Buffer;
  vaultProtection?: WindowsVaultProtectionRuntime; now?: () => number;
}

interface EncryptedWebVaultEnvelope { version: 1; updatedAt: number; sealed: AesGcmSealedBox }
interface PersistedWebVaultPayload { version: 1; items: StoredWebVaultItem[] }
interface ParsedTotpConfig { secretBytes: Buffer; algorithm: 'sha1' | 'sha256' | 'sha512'; digits: number; period: number }
interface ParsedCsvCandidate { kind: 'login' | 'skip'; label?: string; rawUrl?: string; username?: string; password?: string; totp?: string }

const ENVELOPE_AAD = Buffer.from('hi0-web-vault-envelope:v1', 'utf8');
const FIELD_AAD_PREFIX = 'hi0-web-vault-field:v1';
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const MAX_CSV_ERRORS = 100;

const makeFieldAad = (itemId: string, field: string, origin: string): Buffer =>
  Buffer.from(`${FIELD_AAD_PREFIX}:${itemId}:${field}:${origin}`, 'utf8');

function sealWithAad(plaintext: string, key: Buffer, aad: Buffer): AesGcmSealedBox {
  const iv = randomBytes(12);
  const plainBuf = Buffer.from(plaintext, 'utf8');
  try {
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(aad);
    const encrypted = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
    return { alg: 'aes-256-gcm', iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: encrypted.toString('base64') };
  } finally {
    plainBuf.fill(0);
  }
}

function unsealWithAad(box: AesGcmSealedBox, key: Buffer, aad: Buffer): string {
  if (!box || box.alg !== 'aes-256-gcm') throw new WebVaultError('VAULT_CORRUPT', 'Unsupported web vault ciphertext envelope.');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(box.iv, 'base64'));
  decipher.setAAD(aad);
  decipher.setAuthTag(Buffer.from(box.tag, 'base64'));
  const decrypted = Buffer.concat([decipher.update(Buffer.from(box.ciphertext, 'base64')), decipher.final()]);
  try {
    return decrypted.toString('utf8');
  } finally {
    decrypted.fill(0);
  }
}

function assertStrictOrigin(rawOrigin: string): string {
  const normalized = normalizeWebVaultOrigin(rawOrigin);
  if (!normalized) {
    throw new WebVaultError('INVALID_ORIGIN', 'Web Vault origin must be a strict HTTPS origin (or loopback HTTP) without wildcards or embedded credentials.');
  }
  return normalized;
}

function defaultLabelForOrigin(origin: string): string {
  try { return new URL(origin).host || origin; } catch { return origin; }
}

/** Privacy-preserving hint for agent summaries & takeover save offers (never leaks secrets). */
export function maskUsernameHint(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '*';
  const atIdx = trimmed.indexOf('@');
  if (atIdx > 0 && atIdx < trimmed.length - 1) {
    const local = trimmed.slice(0, atIdx);
    const visible = local.length <= 2 ? local.slice(0, 1) : local.slice(0, 2);
    return `${visible}***@${trimmed.slice(atIdx + 1)}`.slice(0, 200);
  }
  if (trimmed.length === 1) return '*';
  return `${trimmed.length <= 3 ? trimmed.slice(0, 1) : trimmed.slice(0, 2)}***`.slice(0, 200);
}

function decodeBase32(rawSecret: string): Buffer {
  const cleaned = rawSecret.replace(/[\s-]+/g, '').replace(/=+$/g, '').toUpperCase();
  if (!cleaned) throw new WebVaultError('INVALID_TOTP_SECRET', 'TOTP secret must not be empty.');
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (let i = 0; i < cleaned.length; i += 1) {
    const idx = BASE32_ALPHABET.indexOf(cleaned[i]!);
    if (idx === -1) throw new WebVaultError('INVALID_TOTP_SECRET', 'TOTP secret contains invalid Base32 characters.');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 0xff);
    }
  }
  if (bytes.length === 0) throw new WebVaultError('INVALID_TOTP_SECRET', 'TOTP secret decoded to zero bytes.');
  return Buffer.from(bytes);
}

function parseTotpConfig(otpauthOrBase32Secret: string): ParsedTotpConfig {
  const trimmed = otpauthOrBase32Secret.trim();
  if (!trimmed) throw new WebVaultError('INVALID_TOTP_SECRET', 'TOTP secret must not be empty.');
  if (!trimmed.includes('://')) return { secretBytes: decodeBase32(trimmed), algorithm: 'sha1', digits: 6, period: 30 };
  let parsed: URL;
  try { parsed = new URL(trimmed); } catch { throw new WebVaultError('INVALID_TOTP_SECRET', 'Malformed otpauth URI.'); }
  if (parsed.protocol !== 'otpauth:' || parsed.hostname.toLowerCase() !== 'totp') {
    throw new WebVaultError('INVALID_TOTP_SECRET', 'Only otpauth://totp URIs are supported.');
  }
  const rawAlgo = (parsed.searchParams.get('algorithm') ?? 'SHA1').trim().toUpperCase();
  const algorithm = rawAlgo === 'SHA1' ? 'sha1' : rawAlgo === 'SHA256' ? 'sha256' : rawAlgo === 'SHA512' ? 'sha512' : null;
  if (!algorithm) throw new WebVaultError('INVALID_TOTP_SECRET', 'Unsupported TOTP HMAC algorithm.');
  const digits = parsed.searchParams.get('digits') ? Number(parsed.searchParams.get('digits')) : 6;
  if (!Number.isInteger(digits) || digits < 6 || digits > 8) throw new WebVaultError('INVALID_TOTP_SECRET', 'TOTP digits must be 6, 7, or 8.');
  const period = parsed.searchParams.get('period') ? Number(parsed.searchParams.get('period')) : 30;
  if (!Number.isInteger(period) || period < 1 || period > 300) throw new WebVaultError('INVALID_TOTP_SECRET', 'TOTP period must be 1..300s.');
  return { secretBytes: decodeBase32(parsed.searchParams.get('secret') ?? ''), algorithm, digits, period };
}

/** RFC 6238 TOTP generator using Node `node:crypto` HMAC (SHA-1 / SHA-256 / SHA-512). */
export function generateTotpCode(otpauthOrBase32Secret: string, nowMs = Date.now()): string {
  if (!Number.isFinite(nowMs) || nowMs < 0) throw new WebVaultError('INVALID_TOTP_SECRET', 'TOTP timestamp must be finite and non-negative.');
  const config = parseTotpConfig(otpauthOrBase32Secret);
  try {
    const counterBuf = Buffer.alloc(8);
    counterBuf.writeBigUInt64BE(BigInt(Math.floor(nowMs / 1000 / config.period)), 0);
    const digest = createHmac(config.algorithm, config.secretBytes).update(counterBuf).digest();
    const offset = digest[digest.length - 1]! & 0x0f;
    const binary =
      ((digest[offset]! & 0x7f) << 24) | ((digest[offset + 1]! & 0xff) << 16) |
      ((digest[offset + 2]! & 0xff) << 8) | (digest[offset + 3]! & 0xff);
    return (binary % 10 ** config.digits).toString().padStart(config.digits, '0');
  } finally {
    config.secretBytes.fill(0);
  }
}

function parseCsvRows(rawCsv: string): string[][] {
  const text = rawCsv.charCodeAt(0) === 0xfeff ? rawCsv.slice(1) : rawCsv;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i += 1; }
      else if (ch === '"') inQuotes = false;
      else field += ch;
      continue;
    }
    if (ch === '"' && field.length === 0) inQuotes = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += ch;
  }
  if (inQuotes) throw new WebVaultError('INVALID_CSV', 'Unterminated quoted field in CSV import.');
  if (field.length > 0 || row.length > 0) { row.push(field); rows.push(row); }
  return rows;
}

function readCsvCell(row: readonly string[], headers: ReadonlyMap<string, number>, names: readonly string[]): string {
  for (const name of names) {
    const idx = headers.get(name);
    if (idx !== undefined && idx < row.length) return row[idx] ?? '';
  }
  return '';
}

function extractFirstUrlCandidate(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || normalizeWebVaultOrigin(trimmed)) return trimmed;
  const candidates = trimmed.split(/[\s;,]+/).filter(Boolean);
  return candidates.find((c) => normalizeWebVaultOrigin(c)) ?? candidates[0] ?? trimmed;
}

const CSV_COLUMN_MAP: Record<WebVaultCsvImportFormat, { label: string[]; url: string[]; user: string[]; pass: string[]; totp: string[]; checkType: boolean }> = {
  chrome: { label: ['name', 'title'], url: ['url', 'origin_url'], user: ['username', 'username_value'], pass: ['password', 'password_value'], totp: ['totp', 'otpauth'], checkType: false },
  '1password': { label: ['title', 'name'], url: ['url', 'website', 'urls'], user: ['username'], pass: ['password'], totp: ['otpauth', 'one-time password', 'totp'], checkType: true },
  bitwarden: { label: ['name', 'title'], url: ['login_uri', 'uri', 'url'], user: ['login_username', 'username'], pass: ['login_password', 'password'], totp: ['login_totp', 'totp'], checkType: true },
};

function mapCsvRow(format: WebVaultCsvImportFormat, row: readonly string[], headers: ReadonlyMap<string, number>): ParsedCsvCandidate {
  const spec = CSV_COLUMN_MAP[format];
  if (spec.checkType) {
    const typeVal = readCsvCell(row, headers, ['type']).trim().toLowerCase();
    if (typeVal && typeVal !== 'login') return { kind: 'skip' };
  }
  return {
    kind: 'login',
    label: readCsvCell(row, headers, spec.label).trim(),
    rawUrl: extractFirstUrlCandidate(readCsvCell(row, headers, spec.url)),
    username: readCsvCell(row, headers, spec.user).trim(),
    password: readCsvCell(row, headers, spec.pass),
    totp: readCsvCell(row, headers, spec.totp).trim() || undefined,
  };
}

function validateCardDigits(pan: string, cvv: string, expMonth: number, expYear: number) {
  const cleanPan = pan.replace(/[\s-]+/g, '');
  if (!/^\d{12,19}$/.test(cleanPan)) throw new WebVaultError('INVALID_ITEM', 'Card number must contain 12 to 19 digits.');
  const cleanCvv = cvv.trim();
  if (!/^\d{3,4}$/.test(cleanCvv)) throw new WebVaultError('INVALID_ITEM', 'Card security code must contain 3 or 4 digits.');
  if (!Number.isInteger(expMonth) || expMonth < 1 || expMonth > 12) throw new WebVaultError('INVALID_ITEM', 'Card expiration month must be 1..12.');
  const normalizedYear = expYear >= 0 && expYear < 100 ? 2000 + expYear : expYear;
  if (!Number.isInteger(normalizedYear) || normalizedYear < 2000 || normalizedYear > 2100) {
    throw new WebVaultError('INVALID_ITEM', 'Card expiration year must be 2000..2100.');
  }
  return { cleanPan, cardLast4: cleanPan.slice(-4), cleanCvv, normalizedYear };
}

export class WebVaultStore {
  private readonly vaultDir: string | null;
  private readonly envelopePath: string | null;
  private readonly masterKeyPath: string | null;
  private readonly masterKeyOverride?: Buffer;
  private readonly vaultProtection?: WindowsVaultProtectionRuntime;
  private readonly now: () => number;
  private cachedMasterKey?: Buffer;
  private items = new Map<string, StoredWebVaultItem>();
  private loaded = false;

  constructor(options: WebVaultStoreOptions = {}) {
    const baseDataDir = options.baseDataDir ? resolve(options.baseDataDir) : null;
    this.vaultDir = baseDataDir ? join(baseDataDir, 'vault') : null;
    this.envelopePath = this.vaultDir ? join(this.vaultDir, 'web-vault.enc.json') : null;
    this.masterKeyPath = this.vaultDir ? join(this.vaultDir, 'web-vault.master.key') : null;
    this.masterKeyOverride = options.masterKey ? Buffer.from(options.masterKey) : undefined;
    if (this.masterKeyOverride && this.masterKeyOverride.length !== 32) {
      throw new WebVaultError('VAULT_CORRUPT', 'Web Vault master key override must be exactly 32 bytes.');
    }
    this.vaultProtection = options.vaultProtection;
    this.now = options.now ?? (() => Date.now());
  }

  private getOrCreateMasterKey(): Buffer {
    if (this.masterKeyOverride) return this.masterKeyOverride;
    if (this.cachedMasterKey) return this.cachedMasterKey;
    const envMaster = process.env.HI0_VAULT_MASTER_KEY?.trim();
    if (envMaster) {
      this.cachedMasterKey = createHash('sha256').update(envMaster, 'utf8').digest();
      return this.cachedMasterKey;
    }
    if (this.masterKeyPath && this.vaultDir) {
      this.cachedMasterKey = loadOrCreateProtectedMasterKey({
        vaultDir: this.vaultDir, masterKeyPath: this.masterKeyPath, legacyEncoding: 'base64', runtime: this.vaultProtection,
      });
      return this.cachedMasterKey;
    }
    this.cachedMasterKey = randomBytes(32);
    return this.cachedMasterKey;
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    if (!this.envelopePath || !existsSync(this.envelopePath)) { this.loaded = true; return; }
    try {
      if (this.vaultDir && existsSync(this.vaultDir)) hardenVaultDirectory(this.vaultDir, this.vaultProtection);
      hardenVaultFile(this.envelopePath, this.vaultProtection);
      const parsed = JSON.parse(readFileSync(this.envelopePath, 'utf8')) as EncryptedWebVaultEnvelope;
      if (parsed?.version !== 1 || parsed.sealed?.alg !== 'aes-256-gcm') {
        throw new WebVaultError('VAULT_CORRUPT', 'Web Vault envelope format is invalid.');
      }
      const payload = JSON.parse(unsealWithAad(parsed.sealed, this.getOrCreateMasterKey(), ENVELOPE_AAD)) as PersistedWebVaultPayload;
      if (payload?.version !== 1 || !Array.isArray(payload.items)) {
        throw new WebVaultError('VAULT_CORRUPT', 'Web Vault payload structure is invalid.');
      }
      const next = new Map<string, StoredWebVaultItem>();
      for (const item of payload.items) {
        if (!item?.itemId || !normalizeWebVaultOrigin(item.origin)) {
          throw new WebVaultError('VAULT_CORRUPT', 'Web Vault contains an item with an invalid origin.');
        }
        next.set(item.itemId, item);
      }
      this.items = next;
      this.loaded = true;
    } catch (err) {
      if (err instanceof WindowsVaultProtectionError || err instanceof WebVaultError) throw err;
      throw new WebVaultError('VAULT_CORRUPT', 'Failed to decrypt or parse Web Vault storage.', { cause: err });
    }
  }

  private persist(): void {
    if (!this.envelopePath || !this.vaultDir) return;
    try {
      mkdirSync(this.vaultDir, { recursive: true, mode: 0o700 });
      hardenVaultDirectory(this.vaultDir, this.vaultProtection);
      const payload: PersistedWebVaultPayload = { version: 1, items: [...this.items.values()] };
      const envelope: EncryptedWebVaultEnvelope = {
        version: 1, updatedAt: this.now(), sealed: sealWithAad(JSON.stringify(payload), this.getOrCreateMasterKey(), ENVELOPE_AAD),
      };
      writeAtomicSecure(this.envelopePath, `${JSON.stringify(envelope, null, 2)}\n`, this.vaultProtection);
    } catch (err) {
      if (err instanceof WindowsVaultProtectionError || err instanceof WebVaultError) throw err;
      throw new WebVaultError('VAULT_WRITE_FAILED', 'Failed to persist encrypted Web Vault storage.', { cause: err });
    }
  }

  private commitItem(item: StoredWebVaultItem): WebVaultSummaryItem {
    const summary = this.toSummary(item);
    const prev = this.items.get(item.itemId);
    this.items.set(item.itemId, item);
    try {
      this.persist();
    } catch (err) {
      if (prev) this.items.set(item.itemId, prev);
      else this.items.delete(item.itemId);
      throw err;
    }
    return summary;
  }

  private toSummary(item: StoredWebVaultItem): WebVaultSummaryItem {
    const raw: WebVaultSummaryItem = item.kind === 'login'
      ? { itemId: item.itemId, kind: 'login', label: item.label, origin: item.origin, usernameHint: maskUsernameHint(item.username), hasTotp: Boolean(item.encryptedTotpSecret), updatedAt: item.updatedAt }
      : { itemId: item.itemId, kind: 'card', label: item.label, origin: item.origin, usernameHint: maskUsernameHint(item.cardholder), hasTotp: false, cardLast4: item.cardLast4, updatedAt: item.updatedAt };
    if (hasForbiddenVaultPlaintextKeys(raw)) {
      throw new WebVaultError('VAULT_CORRUPT', 'Refusing to emit summary containing forbidden secret keys.');
    }
    return WebVaultSummaryItemSchema.parse(raw);
  }

  private buildEncryptedLoginItem(input: CreateWebVaultLoginInput, existingId?: string): WebVaultLoginItem {
    const origin = assertStrictOrigin(input.origin);
    const username = input.username.trim();
    if (!username || username.length > 256) throw new WebVaultError('INVALID_ITEM', 'Login username must be 1..256 chars.');
    if (!input.password) throw new WebVaultError('INVALID_ITEM', 'Login password must not be empty.');
    const totpTrimmed = input.totpSecret?.trim() || undefined;
    if (totpTrimmed) parseTotpConfig(totpTrimmed).secretBytes.fill(0);
    const label = (input.label?.trim() || defaultLabelForOrigin(origin)).slice(0, 200);
    const itemId = existingId ?? input.itemId?.trim() ?? `wv_login_${randomBytes(8).toString('hex')}`;
    if (!itemId || itemId.length > 128) throw new WebVaultError('INVALID_ITEM', 'Invalid Web Vault itemId.');
    const nowMs = this.now();
    const key = this.getOrCreateMasterKey();
    return {
      itemId, kind: 'login', label, origin, username,
      encryptedPassword: sealWithAad(input.password, key, makeFieldAad(itemId, 'password', origin)),
      ...(totpTrimmed ? { encryptedTotpSecret: sealWithAad(totpTrimmed, key, makeFieldAad(itemId, 'totp', origin)) } : {}),
      createdAt: this.items.get(itemId)?.createdAt ?? nowMs,
      updatedAt: nowMs,
    };
  }

  addLoginItem(input: CreateWebVaultLoginInput): WebVaultSummaryItem {
    this.ensureLoaded();
    const origin = assertStrictOrigin(input.origin);
    const username = input.username.trim();
    let existingId: string | undefined;
    if (input.overwriteExisting) {
      for (const item of this.items.values()) {
        if (item.kind === 'login' && item.origin === origin && item.username === username) { existingId = item.itemId; break; }
      }
    }
    return this.commitItem(this.buildEncryptedLoginItem(input, existingId));
  }

  addCardItem(input: CreateWebVaultCardInput): WebVaultSummaryItem {
    this.ensureLoaded();
    const origin = assertStrictOrigin(input.origin);
    const label = input.label.trim().slice(0, 200);
    const cardholder = input.cardholder.trim().slice(0, 200);
    const billingPostalCode = input.billingPostalCode.trim().slice(0, 32);
    if (!label || !cardholder) throw new WebVaultError('INVALID_ITEM', 'Card label and cardholder must not be empty.');
    const { cleanPan, cardLast4, cleanCvv, normalizedYear } = validateCardDigits(input.pan, input.cvv, input.expMonth, input.expYear);
    const itemId = input.itemId?.trim() || `wv_card_${randomBytes(8).toString('hex')}`;
    if (!itemId || itemId.length > 128) throw new WebVaultError('INVALID_ITEM', 'Invalid Web Vault itemId.');
    const nowMs = this.now();
    const key = this.getOrCreateMasterKey();
    return this.commitItem({
      itemId, kind: 'card', label, origin, cardholder,
      encryptedPan: sealWithAad(cleanPan, key, makeFieldAad(itemId, 'pan', origin)),
      cardLast4, expMonth: input.expMonth, expYear: normalizedYear,
      encryptedCvv: sealWithAad(cleanCvv, key, makeFieldAad(itemId, 'cvv', origin)),
      billingPostalCode,
      createdAt: this.items.get(itemId)?.createdAt ?? nowMs,
      updatedAt: nowMs,
    });
  }

  deleteItem(itemId: string): boolean {
    this.ensureLoaded();
    const prev = this.items.get(itemId);
    if (!prev) return false;
    this.items.delete(itemId);
    try { this.persist(); } catch (err) { this.items.set(itemId, prev); throw err; }
    return true;
  }

  /** Agent-facing strictly redacted summaries validated against `WebVaultSummaryItemSchema`. */
  listSummaries(filter?: { origin?: string; kind?: WebVaultItemKind }): WebVaultSummaryItem[] {
    this.ensureLoaded();
    const normOrigin = filter?.origin !== undefined ? normalizeWebVaultOrigin(filter.origin) : undefined;
    if (filter?.origin !== undefined && !normOrigin) return [];
    const out: WebVaultSummaryItem[] = [];
    for (const item of this.items.values()) {
      if (filter?.kind && item.kind !== filter.kind) continue;
      if (normOrigin && item.origin !== normOrigin) continue;
      out.push(this.toSummary(item));
    }
    return out;
  }

  getSummary(itemId: string): WebVaultSummaryItem | null {
    this.ensureLoaded();
    const item = this.items.get(itemId);
    return item ? this.toSummary(item) : null;
  }

  /** Local offline CSV importer for Chrome, 1Password, and Bitwarden formats. */
  importCsv(request: WebVaultCsvImportRequestDto): WebVaultCsvImportReceiptDto {
    const validated = WebVaultCsvImportRequestDtoSchema.parse(request);
    this.ensureLoaded();
    const rows = parseCsvRows(validated.csvContent);
    if (rows.length === 0) throw new WebVaultError('INVALID_CSV', 'CSV input has no header row.');
    const headers = new Map<string, number>();
    rows[0]!.forEach((h, idx) => { const k = h.trim().toLowerCase(); if (k && !headers.has(k)) headers.set(k, idx); });

    let importedCount = 0;
    let updatedCount = 0;
    let skippedCount = 0;
    let errorCount = 0;
    const errors: string[] = [];
    const staged = new Map<string, StoredWebVaultItem>(this.items);
    const byOriginUser = new Map<string, string>();
    for (const item of staged.values()) {
      if (item.kind === 'login') byOriginUser.set(`${item.origin}\0${item.username}`, item.itemId);
    }
    const pushError = (rowNum: number, message: string): void => {
      errorCount += 1;
      if (errors.length < MAX_CSV_ERRORS) errors.push(`Row ${rowNum}: ${redactSecretText(message)}`.slice(0, 300));
    };

    for (let i = 1; i < rows.length; i += 1) {
      const row = rows[i]!;
      if (row.every((cell) => cell.trim() === '')) continue;
      const cand = mapCsvRow(validated.format, row, headers);
      if (cand.kind === 'skip') { skippedCount += 1; continue; }
      const origin = normalizeWebVaultOrigin(cand.rawUrl ?? '');
      if (!origin) { pushError(i + 1, 'rejected invalid or non-HTTPS origin'); continue; }
      const username = (cand.username ?? '').trim();
      const password = cand.password ?? '';
      if (!username || !password) { pushError(i + 1, 'missing required username or password'); continue; }
      const key = `${origin}\0${username}`;
      const existingId = byOriginUser.get(key);
      if (existingId && !validated.overwriteExisting) { skippedCount += 1; continue; }
      try {
        const encrypted = this.buildEncryptedLoginItem(
          { label: cand.label || defaultLabelForOrigin(origin), origin, username, password, totpSecret: cand.totp },
          existingId,
        );
        staged.set(encrypted.itemId, encrypted);
        byOriginUser.set(key, encrypted.itemId);
        if (existingId) updatedCount += 1; else importedCount += 1;
      } catch (err) {
        pushError(i + 1, err instanceof WebVaultError ? err.message : 'malformed login entry');
      }
    }

    if (!validated.dryRun && (importedCount > 0 || updatedCount > 0)) {
      const prev = this.items;
      this.items = staged;
      try { this.persist(); } catch (err) { this.items = prev; throw err; }
    }
    return WebVaultCsvImportReceiptDtoSchema.parse({
      format: validated.format, importedCount, updatedCount, skippedCount, errorCount,
      ...(errors.length > 0 ? { errors } : {}), importedAt: this.now(),
    });
  }

  /** Internal privileged accessor reserved for `web-vault-autofill.ts`; enforces exact origin match. */
  getDecryptedItemForAutofill(itemId: string, expectedOrigin: string): DecryptedWebVaultItem {
    this.ensureLoaded();
    const normalizedExpected = normalizeWebVaultOrigin(expectedOrigin);
    if (!normalizedExpected) throw new WebVaultError('ORIGIN_MISMATCH', 'Autofill refused: expected origin is invalid or insecure.');
    const item = this.items.get(itemId);
    if (!item) throw new WebVaultError('ITEM_NOT_FOUND', `Web Vault item '${itemId}' does not exist.`);
    if (item.origin !== normalizedExpected) {
      throw new WebVaultError('ORIGIN_MISMATCH', 'Autofill refused: target origin does not exactly match stored Web Vault origin.');
    }
    const key = this.getOrCreateMasterKey();
    if (item.kind === 'login') {
      return {
        kind: 'login', itemId: item.itemId, label: item.label, origin: item.origin, username: item.username,
        password: unsealWithAad(item.encryptedPassword, key, makeFieldAad(item.itemId, 'password', item.origin)),
        ...(item.encryptedTotpSecret ? { totpSecret: unsealWithAad(item.encryptedTotpSecret, key, makeFieldAad(item.itemId, 'totp', item.origin)) } : {}),
      };
    }
    return {
      kind: 'card', itemId: item.itemId, label: item.label, origin: item.origin, cardholder: item.cardholder,
      pan: unsealWithAad(item.encryptedPan, key, makeFieldAad(item.itemId, 'pan', item.origin)),
      cardLast4: item.cardLast4, expMonth: item.expMonth, expYear: item.expYear,
      cvv: unsealWithAad(item.encryptedCvv, key, makeFieldAad(item.itemId, 'cvv', item.origin)),
      billingPostalCode: item.billingPostalCode,
    };
  }
}
