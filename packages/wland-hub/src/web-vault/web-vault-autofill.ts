/**
 * Zero-plaintext-leak blind-fill controller implementing the 5-step Web Vault autofill protocol:
 * 1. Single-use lease state machine (`running -> submitted | uncertain`) blocking uncertain replay.
 * 2. Real CDP frame origin verification (defeating cross-origin iframe phishing & insecure origins).
 * 3. Locked-observation atomic blind-fill via low-level CDP insert, always unlocking in `finally`.
 * 4. Post-fill page script freeze (`vaultSecretTainted`) blocking JS/DOM reads until document navigation.
 * 5. Single-use TOTP quota (max 1 auto-fill per login flow) + graceful WebAuthn fallback init script.
 */

import { randomBytes } from 'node:crypto';
import {
  isWebVaultAutofillReplayBlocked,
  normalizeWebVaultOrigin,
  WebVaultAutofillStatusDtoSchema,
  type WebVaultAutofillStatus,
  type WebVaultAutofillStatusDto,
} from '@hi0/protocol';
import {
  generateTotpCode,
  WebVaultError,
  type DecryptedWebVaultItem,
  type WebVaultStore,
} from './web-vault-store.js';

/** Optional `Page.addScriptToEvaluateOnNewDocument` shim disabling headless-unusable WebAuthn prompts. */
export const WEBAUTHN_FALLBACK_INIT_SCRIPT = `(() => {
  'use strict';
  try {
    if (typeof window !== 'undefined' && typeof window.PublicKeyCredential === 'function') {
      Object.defineProperty(window.PublicKeyCredential, 'isUserVerifyingPlatformAuthenticatorAvailable', {
        configurable: true, value: () => Promise.resolve(false),
      });
      if ('isConditionalMediationAvailable' in window.PublicKeyCredential) {
        Object.defineProperty(window.PublicKeyCredential, 'isConditionalMediationAvailable', {
          configurable: true, value: () => Promise.resolve(false),
        });
      }
    }
    const creds = typeof navigator !== 'undefined' ? navigator.credentials : null;
    if (creds) {
      const origGet = typeof creds.get === 'function' ? creds.get.bind(creds) : null;
      const origCreate = typeof creds.create === 'function' ? creds.create.bind(creds) : null;
      const err = () => (typeof DOMException === 'function' ? new DOMException('WebAuthn disabled in headless session; use password + TOTP.', 'NotAllowedError') : Object.assign(new Error('WebAuthn disabled in headless session; use password + TOTP.'), { name: 'NotAllowedError' }));
      for (const [m, orig] of [['get', origGet], ['create', origCreate]]) {
        Object.defineProperty(creds, m, {
          configurable: true,
          value: (opts) => (opts && typeof opts === 'object' && 'publicKey' in opts ? Promise.reject(err()) : orig ? orig(opts) : Promise.resolve(null)),
        });
      }
    }
  } catch { /* best-effort fallback shim */ }
})();`;

export interface WebVaultFormFieldTarget {
  targetId: string; frameId: string; nodeId?: number; selector?: string; executionContextId?: number;
}

export type WebVaultChallengeKind = 'totp' | 'sms' | 'email' | 'captcha' | 'webauthn_only';

export interface WebVaultLoginFillRequest {
  leaseId?: string; itemId: string; expectedOrigin: string;
  usernameField?: WebVaultFormFieldTarget; passwordField: WebVaultFormFieldTarget;
  submitTarget?: WebVaultFormFieldTarget; submitTimeoutMs?: number;
}

export interface WebVaultCardFillRequest {
  leaseId?: string; itemId: string; expectedOrigin: string;
  cardholderField?: WebVaultFormFieldTarget; panField: WebVaultFormFieldTarget;
  expMonthField?: WebVaultFormFieldTarget; expYearField?: WebVaultFormFieldTarget;
  cvvField: WebVaultFormFieldTarget; postalCodeField?: WebVaultFormFieldTarget;
  submitTarget?: WebVaultFormFieldTarget; submitTimeoutMs?: number;
}

export interface WebVaultTotpFillRequest {
  leaseId?: string; flowId: string; itemId: string; expectedOrigin: string;
  totpField: WebVaultFormFieldTarget; submitTarget?: WebVaultFormFieldTarget;
  submitTimeoutMs?: number; detectedChallenge?: WebVaultChallengeKind;
}

export interface WebVaultCdpAdapter {
  getFrameOrigin(targetId: string, frameId: string): Promise<string | null>;
  setObservationLocked(targetId: string, locked: boolean): Promise<void>;
  focusField(field: WebVaultFormFieldTarget): Promise<void>;
  insertText(targetId: string, text: string): Promise<void>;
  submitForm(targetId: string, submitTarget?: WebVaultFormFieldTarget): Promise<void>;
  addScriptToEvaluateOnNewDocument?(targetId: string, source: string): Promise<string>;
  requestHumanTakeover?(params: { targetId: string; origin: string; reason: string; kind: 'login' | '2fa' | 'captcha' | 'payment' }): Promise<void>;
}

export interface WebVaultAutofillControllerOptions {
  store: WebVaultStore; cdp: WebVaultCdpAdapter;
  defaultSubmitTimeoutMs?: number; now?: () => number;
  onStatusChange?: (status: WebVaultAutofillStatusDto) => void;
}

export class WebVaultAutofillError extends Error {
  readonly status: WebVaultAutofillStatus;
  readonly leaseId?: string;
  constructor(status: WebVaultAutofillStatus, message: string, leaseId?: string) {
    super(message);
    this.name = 'WebVaultAutofillError';
    this.status = status;
    this.leaseId = leaseId;
  }
}

interface LeaseRecord {
  leaseId: string; itemId: string; origin: string; targetId: string;
  replayKey: string; status: WebVaultAutofillStatus; totpUsed: boolean; updatedAt: number;
}

interface TaintedFrameRecord {
  targetId: string; frameId: string; executionContextIds: Set<number>; leaseId: string; taintedAt: number;
}

interface ScriptAccessCheckResult { allowed: boolean; status?: 'blocked_tainted'; leaseId?: string; reason?: string }
interface FillStep { field: WebVaultFormFieldTarget; value: string; isSecret: boolean }

type PreflightResult =
  | { ok: true; leaseId: string; origin: string; targetId: string; decrypted?: DecryptedWebVaultItem }
  | { ok: false; dto: WebVaultAutofillStatusDto };

const DEFAULT_SUBMIT_TIMEOUT_MS = 15_000;
const FALLBACK_BLOCKED_ORIGIN = 'https://invalid.local';
const makeFrameKey = (targetId: string, frameId: string): string => `${targetId}\0${frameId}`;
const makeReplayKey = (itemId: string, origin: string, targetId: string): string => `${itemId}\0${origin}\0${targetId}`;

function runWithTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolvePromise, rejectPromise) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      rejectPromise(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
    promise.then(
      (value) => { if (!settled) { settled = true; clearTimeout(timer); resolvePromise(value); } },
      (err) => { if (!settled) { settled = true; clearTimeout(timer); rejectPromise(err); } },
    );
  });
}

export class WebVaultAutofillController {
  private readonly store: WebVaultStore;
  private readonly cdp: WebVaultCdpAdapter;
  private readonly defaultSubmitTimeoutMs: number;
  private readonly now: () => number;
  private readonly onStatusChange?: (status: WebVaultAutofillStatusDto) => void;
  private readonly leases = new Map<string, LeaseRecord>();
  private readonly replayLocks = new Map<string, string>();
  private readonly taintedFrames = new Map<string, TaintedFrameRecord>();
  private readonly totpUsedFlows = new Set<string>();

  constructor(options: WebVaultAutofillControllerOptions) {
    this.store = options.store;
    this.cdp = options.cdp;
    this.defaultSubmitTimeoutMs = Math.max(50, options.defaultSubmitTimeoutMs ?? DEFAULT_SUBMIT_TIMEOUT_MS);
    this.now = options.now ?? (() => Date.now());
    this.onStatusChange = options.onStatusChange;
  }

  private emitStatus(
    leaseId: string,
    itemId: string,
    origin: string,
    status: WebVaultAutofillStatus,
    targetId: string,
    opts?: { totpUsed?: boolean; reason?: string },
  ): WebVaultAutofillStatusDto {
    const dto = WebVaultAutofillStatusDtoSchema.parse({
      leaseId,
      itemId,
      origin: normalizeWebVaultOrigin(origin) ?? FALLBACK_BLOCKED_ORIGIN,
      status,
      ...(opts?.totpUsed !== undefined ? { totpUsed: opts.totpUsed } : {}),
      scriptFrozen: this.isFrameTainted(targetId),
      ...(opts?.reason ? { reason: opts.reason.slice(0, 400) } : {}),
      updatedAt: this.now(),
    });
    this.onStatusChange?.(dto);
    return dto;
  }

  private markFrameTainted(field: WebVaultFormFieldTarget, leaseId: string): void {
    const key = makeFrameKey(field.targetId, field.frameId);
    const existing = this.taintedFrames.get(key);
    if (existing) {
      existing.leaseId = leaseId;
      existing.taintedAt = this.now();
      if (field.executionContextId !== undefined) existing.executionContextIds.add(field.executionContextId);
      return;
    }
    this.taintedFrames.set(key, {
      targetId: field.targetId,
      frameId: field.frameId,
      executionContextIds: new Set<number>(field.executionContextId !== undefined ? [field.executionContextId] : []),
      leaseId,
      taintedAt: this.now(),
    });
  }

  /** Checks whether agent-side JS/DOM reads are permitted (fail-closed if frameId is omitted). */
  checkScriptAccess(targetId: string, frameId?: string, executionContextId?: number): ScriptAccessCheckResult {
    if (frameId !== undefined) {
      const record = this.taintedFrames.get(makeFrameKey(targetId, frameId));
      if (record) {
        return {
          allowed: false, status: 'blocked_tainted', leaseId: record.leaseId,
          reason: 'Page script and DOM value access is frozen after Web Vault blind-fill until document-level navigation.',
        };
      }
      if (executionContextId !== undefined) {
        for (const rec of this.taintedFrames.values()) {
          if (rec.targetId === targetId && rec.executionContextIds.has(executionContextId)) {
            return {
              allowed: false, status: 'blocked_tainted', leaseId: rec.leaseId,
              reason: 'Execution context is tainted after Web Vault blind-fill until document-level navigation completes.',
            };
          }
        }
      }
      return { allowed: true };
    }
    for (const rec of this.taintedFrames.values()) {
      if (rec.targetId === targetId) {
        return {
          allowed: false, status: 'blocked_tainted', leaseId: rec.leaseId,
          reason: 'Target contains a vault-secret-tainted frame; agent JS/DOM reads are blocked until document navigation.',
        };
      }
    }
    return { allowed: true };
  }

  /** Hard gate for `evaluate_js`, DOM `.value` reads, and form extraction until `onFrameNavigated`. */
  assertScriptAllowed(targetId: string, frameId?: string, executionContextId?: number): void {
    const check = this.checkScriptAccess(targetId, frameId, executionContextId);
    if (!check.allowed) {
      throw new WebVaultAutofillError('blocked_tainted', check.reason ?? 'Frame is vault-secret tainted.', check.leaseId);
    }
  }

  isFrameTainted(targetId: string, frameId?: string): boolean {
    return !this.checkScriptAccess(targetId, frameId).allowed;
  }

  /** Clears `vaultSecretTainted` ONLY on document-level navigation (never same-document hash/pushState). */
  onFrameNavigated(targetId: string, frameId: string, options?: { isSameDocument?: boolean }): boolean {
    if (options?.isSameDocument) return false;
    return this.taintedFrames.delete(makeFrameKey(targetId, frameId));
  }

  onFrameDetached(targetId: string, frameId: string): boolean {
    return this.taintedFrames.delete(makeFrameKey(targetId, frameId));
  }

  onTargetClosed(targetId: string): number {
    let cleared = 0;
    for (const [key, rec] of this.taintedFrames.entries()) {
      if (rec.targetId === targetId) { this.taintedFrames.delete(key); cleared += 1; }
    }
    return cleared;
  }

  getLeaseStatus(leaseId: string): WebVaultAutofillStatus | null {
    return this.leases.get(leaseId)?.status ?? null;
  }

  /** Explicitly unlocks an `uncertain` target after human verification; consumed leaseId stays retired. */
  acknowledgeUncertainLease(leaseId: string): boolean {
    const lease = this.leases.get(leaseId);
    if (!lease || lease.status !== 'uncertain') return false;
    if (this.replayLocks.get(lease.replayKey) === leaseId) this.replayLocks.delete(lease.replayKey);
    return true;
  }

  async installWebAuthnFallback(targetId: string): Promise<string | null> {
    if (!this.cdp.addScriptToEvaluateOnNewDocument) return null;
    return this.cdp.addScriptToEvaluateOnNewDocument(targetId, WEBAUTHN_FALLBACK_INIT_SCRIPT);
  }

  private checkReplayBlock(leaseId: string, itemId: string, origin: string, targetId: string, totpUsed?: boolean): WebVaultAutofillStatusDto | null {
    const existing = this.leases.get(leaseId);
    if (existing) {
      return this.emitStatus(leaseId, itemId, origin, existing.status === 'running' ? 'running' : 'uncertain', targetId, {
        totpUsed,
        reason: `Single-use autofill lease '${leaseId}' cannot be replayed (prior state: ${existing.status}).`,
      });
    }
    const lockedId = this.replayLocks.get(makeReplayKey(itemId, origin, targetId));
    const locked = lockedId ? this.leases.get(lockedId) : undefined;
    if (locked && isWebVaultAutofillReplayBlocked(locked.status)) {
      return this.emitStatus(locked.leaseId, itemId, origin, locked.status, targetId, {
        totpUsed,
        reason:
          locked.status === 'uncertain'
            ? 'Automatic replay is hard-blocked because a previous submission ended in an uncertain state.'
            : 'Another autofill lease is currently running for this item and target.',
      });
    }
    return null;
  }

  private async verifyFieldOrigins(expectedOrigin: string, fields: readonly WebVaultFormFieldTarget[]): Promise<string | null> {
    const primaryTargetId = fields[0]?.targetId;
    if (!primaryTargetId) return 'No target form fields supplied.';
    for (const field of fields) {
      if (field.targetId !== primaryTargetId) return 'All fields in an autofill operation must belong to the same target.';
      let rawFrameOrigin: string | null;
      try { rawFrameOrigin = await this.cdp.getFrameOrigin(field.targetId, field.frameId); } catch {
        return 'Failed to verify real CDP frame origin; failing closed.';
      }
      const norm = rawFrameOrigin ? normalizeWebVaultOrigin(rawFrameOrigin) : null;
      if (!norm || norm !== expectedOrigin) {
        return `Real frame origin mismatch for frame '${field.frameId}'; blocked cross-origin or insecure autofill.`;
      }
    }
    return null;
  }

  private async preflightFill(params: {
    leaseId?: string; itemId: string; expectedOrigin: string;
    fields: readonly WebVaultFormFieldTarget[]; totpUsed?: boolean; skipDecrypt?: boolean;
  }): Promise<PreflightResult> {
    const leaseId = params.leaseId?.trim() || `wvl_${randomBytes(8).toString('hex')}`;
    const targetId = params.fields[0]?.targetId ?? '';
    const normOrigin = normalizeWebVaultOrigin(params.expectedOrigin);
    if (!normOrigin) {
      return { ok: false, dto: this.emitStatus(leaseId, params.itemId, params.expectedOrigin, 'blocked_origin', targetId, { totpUsed: params.totpUsed, reason: 'Expected origin is invalid or non-HTTPS.' }) };
    }
    const replayBlocked = this.checkReplayBlock(leaseId, params.itemId, normOrigin, targetId, params.totpUsed);
    if (replayBlocked) return { ok: false, dto: replayBlocked };

    const frameOriginErr = await this.verifyFieldOrigins(normOrigin, params.fields);
    if (frameOriginErr) {
      return { ok: false, dto: this.emitStatus(leaseId, params.itemId, normOrigin, 'blocked_origin', targetId, { totpUsed: params.totpUsed, reason: frameOriginErr }) };
    }
    if (params.skipDecrypt) return { ok: true, leaseId, origin: normOrigin, targetId };

    try {
      return { ok: true, leaseId, origin: normOrigin, targetId, decrypted: this.store.getDecryptedItemForAutofill(params.itemId, normOrigin) };
    } catch (err) {
      if (err instanceof WebVaultError && err.code === 'ORIGIN_MISMATCH') {
        return { ok: false, dto: this.emitStatus(leaseId, params.itemId, normOrigin, 'blocked_origin', targetId, { totpUsed: params.totpUsed, reason: err.message }) };
      }
      throw err;
    }
  }

  private async escalateNeedsHuman(
    leaseId: string, itemId: string, origin: string, targetId: string,
    totpUsed: boolean, reason: string, kind: 'login' | '2fa' | 'captcha' | 'payment',
  ): Promise<WebVaultAutofillStatusDto> {
    await this.cdp.requestHumanTakeover?.({ targetId, origin, reason, kind }).catch(() => {});
    return this.emitStatus(leaseId, itemId, origin, 'needs_human', targetId, { totpUsed, reason });
  }

  private async executeLockedFill(params: {
    leaseId: string; itemId: string; origin: string; targetId: string; totpUsed: boolean;
    submitTarget?: WebVaultFormFieldTarget; submitTimeoutMs?: number;
    taintFields: readonly WebVaultFormFieldTarget[]; fillSteps: readonly FillStep[];
  }): Promise<WebVaultAutofillStatusDto> {
    const replayKey = makeReplayKey(params.itemId, params.origin, params.targetId);
    const lease: LeaseRecord = {
      leaseId: params.leaseId, itemId: params.itemId, origin: params.origin, targetId: params.targetId,
      replayKey, status: 'running', totpUsed: params.totpUsed, updatedAt: this.now(),
    };
    this.leases.set(lease.leaseId, lease);
    this.replayLocks.set(replayKey, lease.leaseId);
    this.emitStatus(lease.leaseId, lease.itemId, lease.origin, 'running', params.targetId, { totpUsed: lease.totpUsed });

    const timeoutMs = Math.max(50, params.submitTimeoutMs ?? this.defaultSubmitTimeoutMs);
    let observationLocked = false;
    let secretTouched = false;
    try {
      await this.cdp.setObservationLocked(params.targetId, true);
      observationLocked = true;
      for (const step of params.fillSteps) {
        if (step.isSecret) {
          for (const field of params.taintFields) this.markFrameTainted(field, lease.leaseId);
          secretTouched = true;
        }
        await this.cdp.focusField(step.field);
        await this.cdp.insertText(params.targetId, step.value);
      }
      await runWithTimeout(this.cdp.submitForm(params.targetId, params.submitTarget), timeoutMs, 'Web Vault form submit');
      lease.status = 'submitted';
      lease.updatedAt = this.now();
      if (this.replayLocks.get(replayKey) === lease.leaseId) this.replayLocks.delete(replayKey);
      return this.emitStatus(lease.leaseId, lease.itemId, lease.origin, 'submitted', params.targetId, { totpUsed: lease.totpUsed });
    } catch {
      lease.status = 'uncertain';
      lease.updatedAt = this.now();
      this.replayLocks.set(replayKey, lease.leaseId);
      if (secretTouched) {
        for (const field of params.taintFields) this.markFrameTainted(field, lease.leaseId);
      }
      return this.emitStatus(lease.leaseId, lease.itemId, lease.origin, 'uncertain', params.targetId, {
        totpUsed: lease.totpUsed,
        reason: 'Blind-fill submission failed, disconnected, or timed out; lease locked in uncertain state to prevent replay.',
      });
    } finally {
      if (observationLocked) await this.cdp.setObservationLocked(params.targetId, false).catch(() => {});
    }
  }

  async fillLogin(request: WebVaultLoginFillRequest): Promise<WebVaultAutofillStatusDto> {
    const allFields = [
      ...(request.usernameField ? [request.usernameField] : []),
      request.passwordField,
      ...(request.submitTarget ? [request.submitTarget] : []),
    ];
    const pre = await this.preflightFill({ leaseId: request.leaseId, itemId: request.itemId, expectedOrigin: request.expectedOrigin, fields: allFields });
    if (!pre.ok) return pre.dto;
    if (!pre.decrypted || pre.decrypted.kind !== 'login') throw new WebVaultError('INVALID_ITEM', 'Requested Web Vault item is not a login.');

    const fillSteps: FillStep[] = [];
    if (request.usernameField) fillSteps.push({ field: request.usernameField, value: pre.decrypted.username, isSecret: false });
    fillSteps.push({ field: request.passwordField, value: pre.decrypted.password, isSecret: true });
    return this.executeLockedFill({
      leaseId: pre.leaseId, itemId: request.itemId, origin: pre.origin, targetId: pre.targetId, totpUsed: false,
      submitTarget: request.submitTarget, submitTimeoutMs: request.submitTimeoutMs, taintFields: allFields, fillSteps,
    });
  }

  async fillCard(request: WebVaultCardFillRequest): Promise<WebVaultAutofillStatusDto> {
    const allFields = [
      ...(request.cardholderField ? [request.cardholderField] : []),
      request.panField,
      ...(request.expMonthField ? [request.expMonthField] : []),
      ...(request.expYearField ? [request.expYearField] : []),
      request.cvvField,
      ...(request.postalCodeField ? [request.postalCodeField] : []),
      ...(request.submitTarget ? [request.submitTarget] : []),
    ];
    const pre = await this.preflightFill({ leaseId: request.leaseId, itemId: request.itemId, expectedOrigin: request.expectedOrigin, fields: allFields });
    if (!pre.ok) return pre.dto;
    if (!pre.decrypted || pre.decrypted.kind !== 'card') throw new WebVaultError('INVALID_ITEM', 'Requested Web Vault item is not a payment card.');

    const fillSteps: FillStep[] = [];
    if (request.cardholderField) fillSteps.push({ field: request.cardholderField, value: pre.decrypted.cardholder, isSecret: false });
    fillSteps.push({ field: request.panField, value: pre.decrypted.pan, isSecret: true });
    if (request.expMonthField) fillSteps.push({ field: request.expMonthField, value: String(pre.decrypted.expMonth).padStart(2, '0'), isSecret: false });
    if (request.expYearField) fillSteps.push({ field: request.expYearField, value: String(pre.decrypted.expYear), isSecret: false });
    fillSteps.push({ field: request.cvvField, value: pre.decrypted.cvv, isSecret: true });
    if (request.postalCodeField) fillSteps.push({ field: request.postalCodeField, value: pre.decrypted.billingPostalCode, isSecret: false });
    return this.executeLockedFill({
      leaseId: pre.leaseId, itemId: request.itemId, origin: pre.origin, targetId: pre.targetId, totpUsed: false,
      submitTarget: request.submitTarget, submitTimeoutMs: request.submitTimeoutMs, taintFields: allFields, fillSteps,
    });
  }

  async fillTotp(request: WebVaultTotpFillRequest): Promise<WebVaultAutofillStatusDto> {
    const flowId = request.flowId.trim();
    if (!flowId) throw new WebVaultError('INVALID_ITEM', 'TOTP autofill requires a non-empty flowId.');
    const allFields = [request.totpField, ...(request.submitTarget ? [request.submitTarget] : [])];
    const alreadyUsed = this.totpUsedFlows.has(flowId);
    const skipDecrypt = Boolean(request.detectedChallenge && request.detectedChallenge !== 'totp') || alreadyUsed;

    const pre = await this.preflightFill({
      leaseId: request.leaseId, itemId: request.itemId, expectedOrigin: request.expectedOrigin,
      fields: allFields, totpUsed: alreadyUsed, skipDecrypt,
    });
    if (!pre.ok) return pre.dto;

    if (request.detectedChallenge && request.detectedChallenge !== 'totp') {
      return this.escalateNeedsHuman(
        pre.leaseId, request.itemId, pre.origin, pre.targetId, alreadyUsed,
        `Interactive '${request.detectedChallenge}' verification requires live human takeover.`,
        request.detectedChallenge === 'captcha' ? 'captcha' : '2fa',
      );
    }
    if (alreadyUsed) {
      return this.escalateNeedsHuman(
        pre.leaseId, request.itemId, pre.origin, pre.targetId, true,
        'Single-use TOTP quota (1 attempt per login flow) exhausted; escalating to live human takeover.',
        '2fa',
      );
    }
    if (!pre.decrypted || pre.decrypted.kind !== 'login') throw new WebVaultError('INVALID_ITEM', 'TOTP autofill requires a login item.');
    if (!pre.decrypted.totpSecret) {
      return this.escalateNeedsHuman(
        pre.leaseId, request.itemId, pre.origin, pre.targetId, false,
        'No TOTP secret stored for this login item; escalating to live human takeover.',
        '2fa',
      );
    }

    this.totpUsedFlows.add(flowId);
    const totpCode = generateTotpCode(pre.decrypted.totpSecret, this.now());
    return this.executeLockedFill({
      leaseId: pre.leaseId, itemId: request.itemId, origin: pre.origin, targetId: pre.targetId, totpUsed: true,
      submitTarget: request.submitTarget, submitTimeoutMs: request.submitTimeoutMs,
      taintFields: allFields, fillSteps: [{ field: request.totpField, value: totpCode, isSecret: true }],
    });
  }
}
