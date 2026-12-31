/**
 * RAM-only 10-minute takeover credential capture buffer.
 *
 * When a human finishes a 5-second Live Takeover login and hands control back to Zero,
 * submitted `(origin, username, password)` credentials are held strictly in process RAM
 * as zeroable `Buffer`s for at most 10 minutes (600,000 ms):
 * - ZERO disk writes
 * - ZERO console/file logging of credentials
 * - ZERO exposure to LLM/agent context (only redacted `TakeoverCredentialSaveOfferDto` is emitted)
 * - Immediate `Buffer.fill(0)` on accept, dismiss, TTL expiry, eviction, or dispose.
 */

import { randomBytes } from 'node:crypto';
import {
  isTakeoverCredentialOfferExpired,
  normalizeWebVaultOrigin,
  TAKEOVER_CREDENTIAL_OFFER_TTL_MS,
  TakeoverCredentialSaveOfferDtoSchema,
  type TakeoverCredentialSaveOfferDto,
  type WebVaultSummaryItem,
} from '@hi0/protocol';
import {
  maskUsernameHint,
  WebVaultError,
  type WebVaultStore,
} from './web-vault-store.js';

export interface TakeoverCredentialCaptureInput {
  origin: string;
  username: string | Buffer;
  password: string | Buffer;
  totpSecret?: string | Buffer;
}

export interface TakeoverCredentialCaptureOptions {
  /** Offer TTL in milliseconds (clamped to `1..TAKEOVER_CREDENTIAL_OFFER_TTL_MS`). */
  ttlMs?: number;
  /** Maximum concurrent pending offers in RAM before oldest is evicted and zeroed. */
  maxPendingOffers?: number;
  /** Deterministic clock override for tests. */
  now?: () => number;
  /** Optional hook invoked when a redacted save offer is emitted. */
  onOfferCreated?: (offer: TakeoverCredentialSaveOfferDto) => void;
  /** Optional hook invoked when an offer expires and its RAM buffers are wiped. */
  onOfferExpired?: (offerId: string) => void;
  /**
   * Optional secret buffer allocator (defaults to `Buffer.from`).
   * Allows deterministic tests to verify `buf.fill(0)` on exact secret buffers
   * without exposing any secret getter on the public API.
   */
  allocateSecretBuffer?: (value: string | Buffer) => Buffer;
}

interface CapturedCredentialEntry {
  offer: TakeoverCredentialSaveOfferDto;
  dedupeKey: string;
  usernameBuf: Buffer;
  passwordBuf: Buffer;
  totpBuf?: Buffer;
  expiryTimer: ReturnType<typeof setTimeout> | null;
}

const DEFAULT_MAX_PENDING_OFFERS = 20;

function defaultAllocateBuffer(value: string | Buffer): Buffer {
  return Buffer.isBuffer(value) ? Buffer.from(value) : Buffer.from(value, 'utf8');
}

function defaultLabelFromOrigin(origin: string): string {
  try {
    const parsed = new URL(origin);
    return parsed.host || origin;
  } catch {
    return origin;
  }
}

export class TakeoverCredentialCapture {
  private readonly ttlMs: number;
  private readonly maxPendingOffers: number;
  private readonly now: () => number;
  private readonly onOfferCreated?: (offer: TakeoverCredentialSaveOfferDto) => void;
  private readonly onOfferExpired?: (offerId: string) => void;
  private readonly allocateSecretBuffer: (value: string | Buffer) => Buffer;
  private readonly pending = new Map<string, CapturedCredentialEntry>();

  constructor(options: TakeoverCredentialCaptureOptions = {}) {
    const rawTtl = options.ttlMs ?? TAKEOVER_CREDENTIAL_OFFER_TTL_MS;
    if (!Number.isFinite(rawTtl) || rawTtl <= 0 || rawTtl > TAKEOVER_CREDENTIAL_OFFER_TTL_MS) {
      throw new WebVaultError(
        'INVALID_ITEM',
        `Takeover credential capture TTL must be > 0 and <= ${TAKEOVER_CREDENTIAL_OFFER_TTL_MS}ms.`,
      );
    }
    this.ttlMs = Math.floor(rawTtl);
    this.maxPendingOffers = Math.max(1, Math.floor(options.maxPendingOffers ?? DEFAULT_MAX_PENDING_OFFERS));
    this.now = options.now ?? (() => Date.now());
    this.onOfferCreated = options.onOfferCreated;
    this.onOfferExpired = options.onOfferExpired;
    this.allocateSecretBuffer = options.allocateSecretBuffer ?? defaultAllocateBuffer;
  }

  private wipeEntry(entry: CapturedCredentialEntry): void {
    if (entry.expiryTimer) {
      clearTimeout(entry.expiryTimer);
      entry.expiryTimer = null;
    }
    entry.usernameBuf.fill(0);
    entry.passwordBuf.fill(0);
    entry.totpBuf?.fill(0);
  }

  private expireOfferById(offerId: string): boolean {
    const entry = this.pending.get(offerId);
    if (!entry) return false;
    this.pending.delete(offerId);
    this.wipeEntry(entry);
    this.onOfferExpired?.(offerId);
    return true;
  }

  /**
   * Sweeps all expired pending offers according to `now()`, immediately zeroing their RAM buffers.
   */
  purgeExpired(): number {
    const nowMs = this.now();
    const expiredIds: string[] = [];
    for (const [offerId, entry] of this.pending.entries()) {
      if (isTakeoverCredentialOfferExpired(entry.offer, nowMs)) {
        expiredIds.push(offerId);
      }
    }
    for (const offerId of expiredIds) {
      this.expireOfferById(offerId);
    }
    return expiredIds.length;
  }

  /**
   * Captures submitted takeover login credentials strictly in RAM buffers and emits a
   * redacted `TakeoverCredentialSaveOfferDto` with a <= 10 minute TTL.
   */
  captureFromTakeover(input: TakeoverCredentialCaptureInput): TakeoverCredentialSaveOfferDto {
    this.purgeExpired();

    const origin = normalizeWebVaultOrigin(input.origin);
    if (!origin) {
      throw new WebVaultError(
        'INVALID_ORIGIN',
        'Refusing to capture credentials for an invalid or non-HTTPS origin.',
      );
    }

    const rawUsername = Buffer.isBuffer(input.username)
      ? input.username.toString('utf8')
      : input.username;
    const trimmedUsername = rawUsername.trim();
    const passwordLen = Buffer.isBuffer(input.password)
      ? input.password.length
      : Buffer.byteLength(input.password, 'utf8');

    if (!trimmedUsername || trimmedUsername.length > 256) {
      throw new WebVaultError('INVALID_ITEM', 'Captured takeover username must be non-empty.');
    }
    if (passwordLen === 0) {
      throw new WebVaultError('INVALID_ITEM', 'Captured takeover password must not be empty.');
    }

    const dedupeKey = `${origin}\0${trimmedUsername}`;
    for (const [existingId, existingEntry] of this.pending.entries()) {
      if (existingEntry.dedupeKey === dedupeKey) {
        this.pending.delete(existingId);
        this.wipeEntry(existingEntry);
      }
    }

    while (this.pending.size >= this.maxPendingOffers) {
      const oldestKey = this.pending.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.pending.get(oldestKey);
      this.pending.delete(oldestKey);
      if (oldest) this.wipeEntry(oldest);
    }

    const createdAt = this.now();
    const expiresAt = createdAt + this.ttlMs;
    const offerId = `wvo_${randomBytes(8).toString('hex')}`;
    const offer = TakeoverCredentialSaveOfferDtoSchema.parse({
      offerId,
      origin,
      usernameHint: maskUsernameHint(trimmedUsername),
      createdAt,
      expiresAt,
    });

    const usernameBuf = this.allocateSecretBuffer(trimmedUsername);
    const passwordBuf = this.allocateSecretBuffer(input.password);
    const rawTotp =
      input.totpSecret !== undefined
        ? (Buffer.isBuffer(input.totpSecret)
            ? input.totpSecret.toString('utf8')
            : input.totpSecret
          ).trim()
        : '';
    const totpBuf = rawTotp ? this.allocateSecretBuffer(rawTotp) : undefined;

    const expiryTimer = setTimeout(() => {
      this.expireOfferById(offerId);
    }, this.ttlMs);
    expiryTimer.unref?.();

    this.pending.set(offerId, {
      offer,
      dedupeKey,
      usernameBuf,
      passwordBuf,
      ...(totpBuf ? { totpBuf } : {}),
      expiryTimer,
    });

    this.onOfferCreated?.({ ...offer });
    return { ...offer };
  }

  /**
   * Lists active redacted save offers. Never returns passwords or secrets.
   */
  listPendingOffers(): TakeoverCredentialSaveOfferDto[] {
    this.purgeExpired();
    return [...this.pending.values()].map((entry) => ({ ...entry.offer }));
  }

  getOffer(offerId: string): TakeoverCredentialSaveOfferDto | null {
    this.purgeExpired();
    const entry = this.pending.get(offerId);
    return entry ? { ...entry.offer } : null;
  }

  /**
   * Encrypts the captured RAM credential into `WebVaultStore` and immediately zeroes all RAM buffers.
   */
  acceptOffer(offerId: string, store: WebVaultStore, label?: string): WebVaultSummaryItem {
    this.purgeExpired();
    const entry = this.pending.get(offerId);
    if (!entry) {
      throw new WebVaultError(
        'OFFER_EXPIRED',
        'Takeover credential save offer has expired or does not exist.',
      );
    }
    this.pending.delete(offerId);
    try {
      const username = entry.usernameBuf.toString('utf8');
      const password = entry.passwordBuf.toString('utf8');
      const totpSecret = entry.totpBuf ? entry.totpBuf.toString('utf8') : undefined;
      return store.addLoginItem({
        origin: entry.offer.origin,
        label: label?.trim() || defaultLabelFromOrigin(entry.offer.origin),
        username,
        password,
        ...(totpSecret ? { totpSecret } : {}),
        overwriteExisting: true,
      });
    } finally {
      this.wipeEntry(entry);
    }
  }

  /**
   * Dismisses a pending save offer and immediately zeroes its RAM buffers (`buf.fill(0)`).
   */
  dismissOffer(offerId: string): boolean {
    this.purgeExpired();
    const entry = this.pending.get(offerId);
    if (!entry) return false;
    this.pending.delete(offerId);
    this.wipeEntry(entry);
    return true;
  }

  /**
   * Zeroes all pending RAM buffers and clears all expiry timers immediately.
   */
  dispose(): void {
    for (const entry of this.pending.values()) {
      this.wipeEntry(entry);
    }
    this.pending.clear();
  }
}
