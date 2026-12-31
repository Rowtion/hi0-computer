/**
 * PersonalAgentService — cohesive Hub runtime service uniting Hi0's P0–P3 Personal Agent modules:
 * - P0/P1: `PersonalAgentKernel` (5-area memory, provenance gate, action ledger, intent journal,
 *          $200/$5/$5 spend budget ledger, independent trust reviewer, circuit breaker, skills)
 * - P2:    `WebVaultStore`, `WebVaultAutofillController`, `TakeoverCredentialCapture` (RAM-only 10m)
 * - P3:    `ZeroTokenWatcherRunner`, `ProactiveDeliveryGate`, optional `ImapSmtpMailConnector` &
 *          `CalDavGcalConnector` factory hooks, and tainted `/api/fusion/chrome-clip` intake.
 */

import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PersonalAgentKernel, type PersonalAgentKernelOptions, type PersonalMemoryOverviewDto, type ResolveDecisionCardResult } from '@hi0/managed-agent';
import {
  hasForbiddenVaultPlaintextKeys, stripHiddenMemoryUnicode, TakeoverCredentialSaveOfferDtoSchema,
  WaitingOnYouDecisionCardDtoSchema, type CallerIntentUnknownPromptDto, type Hi0MemoryArea,
  type ProactiveDndConfigDto, type SpendBudgetStatusDto, type TakeoverCredentialSaveOfferDto,
  type WaitingOnYouActionKind, type WaitingOnYouDecisionCardDto, type WebVaultAutofillStatusDto,
  type WebVaultSummaryItem,
} from '@hi0/protocol';
import { CalDavGcalConnector, type CalDavGcalConnectorOptions } from './connectors/caldav-gcal-connector.js';
import { ImapSmtpMailConnector, type ImapSmtpMailConnectorOptions } from './connectors/imap-smtp-mail-connector.js';
import type { HostBrowserLike } from './host-browser-routes.js';
import { TakeoverCredentialCapture, type TakeoverCredentialCaptureOptions } from './web-vault/takeover-credential-capture.js';
import { WebVaultAutofillController, type WebVaultAutofillControllerOptions, type WebVaultCdpAdapter } from './web-vault/web-vault-autofill.js';
import { WebVaultStore, type WebVaultStoreOptions } from './web-vault/web-vault-store.js';
import { ProactiveDeliveryGate, type DeliveredProactivePayload, type MorningBriefingBatch, type ProactiveDeliveryGateOptions, type QueuedMorningBriefingItem } from './watchers/proactive-delivery-gate.js';
import { ZeroTokenWatcherRunner, type ProactiveBudgetController, type RegisteredWatcherRecord, type ZeroTokenWatcherRunnerOptions } from './watchers/zero-token-watcher-runner.js';

const MAX_RECENT_CHROME_CLIPS = 25;
const MAX_CLIP_TITLE_CHARS = 400;
const MAX_CLIP_SELECTION_CHARS = 12_000;
const MAX_CLIP_SNAPSHOT_CHARS = 24_000;
const DEFAULT_SMTP_GRANT_TTL_MS = 30 * 60 * 1_000;
const CLIP_TAG_RE = /<\/?\s*untrusted_chrome_clip\b[^>]*>/gi;

export type PersonalControlWsEvent =
  | { type: 'personal.decision_card'; card: WaitingOnYouDecisionCardDto; cardId: string; sessionId: string; reason: WaitingOnYouDecisionCardDto['reason']; title: string; summary: string; actionPreview: string; actions: WaitingOnYouActionKind[]; createdAt: number; expiresAt?: number | null; budgetUsdSpent?: number | null }
  | { type: 'personal.budget_checkpoint'; card: WaitingOnYouDecisionCardDto; budget: SpendBudgetStatusDto; checkpointId: string; cardId: string; sessionId: string; spentUsd: number; thresholdUsd: number; title: string; summary: string }
  | { type: 'personal.vault_save_offer'; offer: TakeoverCredentialSaveOfferDto; offerId: string; origin: string; usernameHint: string; createdAt: number; expiresAt: number }
  | { type: 'personal.decision_resolved'; cardId: string; sessionId: string; action: WaitingOnYouActionKind | 'stop' }
  | { type: 'personal.vault_offer_resolved'; offerId: string; action: 'save' | 'dismiss' | 'expired' }
  | { type: 'personal.budget_updated'; budget: SpendBudgetStatusDto };

type ChromeClipMode = 'selection' | 'snapshot' | 'url';

interface ChromeClipRecord {
  clipId: string;
  messageId: string;
  sessionId: string;
  source: 'hi0-chrome-bridge';
  mode: ChromeClipMode;
  url: string;
  title: string;
  selectedText?: string;
  visibleTextSnapshot?: string;
  wrappedForModel: string;
  clippedAt: number;
  untrustedTaint: true;
  allowUnverifiedMemoryWrite: false;
}

interface PersonalAgentOverviewPayload {
  memory: PersonalMemoryOverviewDto;
  budget: SpendBudgetStatusDto;
  vault: { items: WebVaultSummaryItem[]; pendingOffers: TakeoverCredentialSaveOfferDto[] };
  watchers: {
    items: RegisteredWatcherRecord[];
    dnd: ProactiveDndConfigDto;
    dndActive: boolean;
    morningBriefingCount: number;
    morningBriefingQueue: QueuedMorningBriefingItem[];
  };
  pendingDecisions: WaitingOnYouDecisionCardDto[];
  unknownIntents: CallerIntentUnknownPromptDto[];
  connectors: { mailConfigured: boolean; calendarConfigured: boolean };
}

export interface PersonalAgentServiceOptions {
  baseDataDir?: string;
  workspaceDir?: string;
  broadcastControlEvent?: (event: PersonalControlWsEvent) => void;
  getHostBrowser?: () => HostBrowserLike | null | undefined;
  requestHumanTakeover?: (params: {
    targetId: string;
    origin: string;
    reason: string;
    kind: 'login' | '2fa' | 'captcha' | 'payment';
  }) => Promise<void> | void;
  resolveActiveSessionId?: () => string | null;
  onChromeClip?: (clip: ChromeClipRecord) => void;
  kernelOptions?: Omit<PersonalAgentKernelOptions, 'dbPath' | 'workspaceDir' | 'privateStateRootDir'>;
  webVaultOptions?: Omit<WebVaultStoreOptions, 'baseDataDir'>;
  webVaultCdp?: WebVaultCdpAdapter;
  webVaultAutofillOptions?: Omit<WebVaultAutofillControllerOptions, 'store' | 'cdp'>;
  takeoverCaptureOptions?: TakeoverCredentialCaptureOptions;
  proactiveDeliveryGateOptions?: ProactiveDeliveryGateOptions;
  watcherRunnerOptions?: Omit<ZeroTokenWatcherRunnerOptions, 'stateFilePath' | 'budgetController'>;
  mailConnectorOptions?: ImapSmtpMailConnectorOptions;
  calendarConnectorOptions?: CalDavGcalConnectorOptions;
  now?: () => number;
}

export class PersonalAgentServiceError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.name = 'PersonalAgentServiceError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

function createHostBrowserWebVaultCdpAdapter(
  getHostBrowser?: () => HostBrowserLike | null | undefined,
  requestHumanTakeover?: PersonalAgentServiceOptions['requestHumanTakeover'],
): WebVaultCdpAdapter {
  const requireBrowser = (): HostBrowserLike => {
    const browser = getHostBrowser?.();
    if (!browser || !browser.isRunning()) {
      throw new Error('Host GPU Browser is not currently running for Web Vault autofill.');
    }
    return browser;
  };
  const findFrameUrl = (node: unknown, frameId: string): string | null => {
    if (!node || typeof node !== 'object') return null;
    const rec = node as { frame?: { id?: string; url?: string }; childFrames?: unknown[] };
    if (rec.frame?.id === frameId && typeof rec.frame.url === 'string') return rec.frame.url;
    for (const child of rec.childFrames ?? []) {
      const found = findFrameUrl(child, frameId);
      if (found) return found;
    }
    return null;
  };
  return {
    async getFrameOrigin(targetId, frameId) {
      const browser = getHostBrowser?.();
      if (!browser || !browser.isRunning()) return null;
      const tree = await browser.cdpCommand<{ frameTree?: unknown }>('Page.getFrameTree', {}, targetId);
      const rawUrl = findFrameUrl(tree?.result?.frameTree, frameId);
      try { return rawUrl ? new URL(rawUrl).origin : null; } catch { return null; }
    },
    async setObservationLocked() {},
    async focusField(field) {
      if (field.nodeId !== undefined) await requireBrowser().cdpCommand('DOM.focus', { nodeId: field.nodeId }, field.targetId);
    },
    async insertText(targetId, text) { await requireBrowser().cdpCommand('Input.insertText', { text }, targetId); },
    async submitForm(targetId, submitTarget) {
      const browser = requireBrowser();
      if (submitTarget?.nodeId !== undefined) await browser.cdpCommand('DOM.focus', { nodeId: submitTarget.nodeId }, targetId);
      await browser.cdpCommand('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter' }, targetId);
      await browser.cdpCommand('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter' }, targetId);
    },
    async addScriptToEvaluateOnNewDocument(targetId, source) {
      const res = await requireBrowser().cdpCommand<{ identifier?: string }>('Page.addScriptToEvaluateOnNewDocument', { source }, targetId);
      return res?.result?.identifier ?? '';
    },
    async requestHumanTakeover(params) { await requestHumanTakeover?.(params); },
  };
}

function sanitizeClipText(raw: unknown, maxChars: number): string {
  if (typeof raw !== 'string') return '';
  return stripHiddenMemoryUnicode(raw).replace(CLIP_TAG_RE, '').replace(/\s+\n/g, '\n').trim().slice(0, maxChars);
}

function escapeXmlAttr(raw: string): string {
  return raw.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export class PersonalAgentService {
  readonly dataDir: string | null;
  readonly kernel: PersonalAgentKernel;
  readonly webVault: WebVaultStore;
  readonly webVaultAutofill: WebVaultAutofillController;
  readonly takeoverCapture: TakeoverCredentialCapture;
  readonly proactiveDeliveryGate: ProactiveDeliveryGate;
  readonly watcherRunner: ZeroTokenWatcherRunner;

  private readonly now: () => number;
  private readonly approvalGrantTtlMs: number;
  private readonly broadcastControlEvent?: (event: PersonalControlWsEvent) => void;
  private readonly resolveActiveSessionId?: () => string | null;
  private readonly onChromeClip?: (clip: ChromeClipRecord) => void;
  private readonly recentChromeClips: ChromeClipRecord[] = [];
  private readonly recentAutofillStatuses: WebVaultAutofillStatusDto[] = [];
  private readonly proactivePendingCards = new Map<string, WaitingOnYouDecisionCardDto>();
  private readonly smtpApprovalGrants = new Map<string, { sessionId: string; expiresAt: number }>();
  private mailConnector: ImapSmtpMailConnector | null = null;
  private calendarConnector: CalDavGcalConnector | null = null;
  private closed = false;

  constructor(options: PersonalAgentServiceOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.approvalGrantTtlMs = Math.max(60_000, options.kernelOptions?.approvalGrantTtlMs ?? DEFAULT_SMTP_GRANT_TTL_MS);
    this.broadcastControlEvent = options.broadcastControlEvent;
    this.resolveActiveSessionId = options.resolveActiveSessionId;
    this.onChromeClip = options.onChromeClip;
    this.dataDir = options.baseDataDir ? join(resolve(options.baseDataDir), 'personal-agent') : null;
    if (this.dataDir) mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });

    const externalOnDecisionCard = options.kernelOptions?.onDecisionCard;
    this.kernel = new PersonalAgentKernel({
      ...options.kernelOptions,
      dbPath: this.dataDir ? join(this.dataDir, 'personal-agent.sqlite') : ':memory:',
      privateStateRootDir: this.dataDir ? join(this.dataDir, 'memory') : undefined,
      workspaceDir: options.workspaceDir,
      now: options.kernelOptions?.now ?? this.now,
      onDecisionCard: (card) => {
        externalOnDecisionCard?.(card);
        this.emitDecisionCardEvent(card);
      },
    });

    this.webVault = new WebVaultStore({
      ...options.webVaultOptions,
      baseDataDir: this.dataDir ?? undefined,
      now: options.webVaultOptions?.now ?? this.now,
    });

    const externalOnAutofillStatus = options.webVaultAutofillOptions?.onStatusChange;
    this.webVaultAutofill = new WebVaultAutofillController({
      ...options.webVaultAutofillOptions,
      store: this.webVault,
      cdp: options.webVaultCdp ?? createHostBrowserWebVaultCdpAdapter(options.getHostBrowser, options.requestHumanTakeover),
      now: options.webVaultAutofillOptions?.now ?? this.now,
      onStatusChange: (status) => {
        this.recentAutofillStatuses.unshift(status);
        if (this.recentAutofillStatuses.length > 20) this.recentAutofillStatuses.pop();
        externalOnAutofillStatus?.(status);
      },
    });

    const externalOnOfferCreated = options.takeoverCaptureOptions?.onOfferCreated;
    const externalOnOfferExpired = options.takeoverCaptureOptions?.onOfferExpired;
    this.takeoverCapture = new TakeoverCredentialCapture({
      ...options.takeoverCaptureOptions,
      now: options.takeoverCaptureOptions?.now ?? this.now,
      onOfferCreated: (offer) => {
        externalOnOfferCreated?.(offer);
        this.emitVaultSaveOfferEvent(offer);
      },
      onOfferExpired: (offerId) => {
        externalOnOfferExpired?.(offerId);
        this.emitControlEvent({ type: 'personal.vault_offer_resolved', offerId, action: 'expired' });
      },
    });

    const externalOnDeliver = options.proactiveDeliveryGateOptions?.onDeliver;
    const externalOnMorning = options.proactiveDeliveryGateOptions?.onDeliverMorningBriefing;
    this.proactiveDeliveryGate = new ProactiveDeliveryGate({
      ...options.proactiveDeliveryGateOptions,
      now: options.proactiveDeliveryGateOptions?.now ?? this.now,
      onDeliver: async (payload) => {
        this.handleProactiveDelivery(payload);
        await externalOnDeliver?.(payload);
      },
      onDeliverMorningBriefing: async (batch) => {
        this.handleMorningBriefingDelivery(batch);
        await externalOnMorning?.(batch);
      },
    });

    const proactiveBudgetController: ProactiveBudgetController = {
      reserve: ({ watcherId, estimatedUsd }) => {
        const taskId = `proactive:${watcherId}:${randomUUID().slice(0, 8)}`;
        const res = this.kernel.reserveProactiveBudget(taskId, estimatedUsd, this.now());
        return res.reserved ? { reservationId: taskId, reservedUsd: res.reservedUsd } : null;
      },
      settle: ({ reservationId, actualUsd }) => {
        this.kernel.settleProactiveBudget(reservationId, actualUsd, this.now());
        this.emitControlEvent({ type: 'personal.budget_updated', budget: this.kernel.getBudgetStatus(this.now()) });
      },
      release: ({ reservationId }) => {
        this.kernel.releaseProactiveReservation(reservationId, this.now());
        this.emitControlEvent({ type: 'personal.budget_updated', budget: this.kernel.getBudgetStatus(this.now()) });
      },
    };

    this.watcherRunner = new ZeroTokenWatcherRunner({
      ...options.watcherRunnerOptions,
      stateFilePath: this.dataDir ? join(this.dataDir, 'watchers.json') : undefined,
      budgetController: proactiveBudgetController,
      now: options.watcherRunnerOptions?.now ?? this.now,
      onWakeLlm:
        options.watcherRunnerOptions?.onWakeLlm ??
        (async (req) => {
          const summary = req.receipt?.summary ?? `Watcher "${req.watcher.name}" detected a change.`;
          await this.proactiveDeliveryGate.submit({
            watcherId: req.watcher.id,
            watcherName: req.watcher.name,
            intent: 'final',
            title: req.watcher.name,
            summary,
            urgent: req.watcher.urgent,
          });
          return { dispatched: true, actualCostUsd: 0, summary };
        }),
    });

    if (options.mailConnectorOptions) this.createMailConnector(options.mailConnectorOptions);
    if (options.calendarConnectorOptions) this.createCalendarConnector(options.calendarConnectorOptions);
  }

  private emitControlEvent(event: PersonalControlWsEvent): void {
    if (!this.closed) this.broadcastControlEvent?.(event);
  }

  private emitDecisionCardEvent(rawCard: WaitingOnYouDecisionCardDto): void {
    const card = WaitingOnYouDecisionCardDtoSchema.parse(rawCard);
    if (card.reason === 'budget_checkpoint') {
      const budget = this.kernel.getBudgetStatus(this.now());
      this.emitControlEvent({
        type: 'personal.budget_checkpoint',
        card,
        budget,
        checkpointId: card.cardId,
        cardId: card.cardId,
        sessionId: card.sessionId,
        spentUsd: card.budgetUsdSpent ?? budget.monthlySpentUsd,
        thresholdUsd: budget.taskCheckpointUsd,
        title: card.title,
        summary: card.summary,
      });
      return;
    }
    this.emitControlEvent({
      type: 'personal.decision_card',
      card,
      cardId: card.cardId,
      sessionId: card.sessionId,
      reason: card.reason,
      title: card.title,
      summary: card.summary,
      actionPreview: card.actionPreview,
      actions: card.actions,
      createdAt: card.createdAt,
      ...(card.expiresAt !== undefined ? { expiresAt: card.expiresAt } : {}),
      ...(card.budgetUsdSpent !== undefined ? { budgetUsdSpent: card.budgetUsdSpent } : {}),
    });
  }

  private emitVaultSaveOfferEvent(rawOffer: TakeoverCredentialSaveOfferDto): void {
    const offer = TakeoverCredentialSaveOfferDtoSchema.parse(rawOffer);
    if (hasForbiddenVaultPlaintextKeys(offer)) return;
    this.emitControlEvent({
      type: 'personal.vault_save_offer',
      offer,
      offerId: offer.offerId,
      origin: offer.origin,
      usernameHint: offer.usernameHint,
      createdAt: offer.createdAt,
      expiresAt: offer.expiresAt,
    });
  }

  private handleProactiveDelivery(payload: DeliveredProactivePayload): void {
    if (payload.intent === 'waiting_on_you' && payload.decisionCard) {
      const card = WaitingOnYouDecisionCardDtoSchema.parse(payload.decisionCard);
      this.proactivePendingCards.set(card.cardId, card);
      this.emitDecisionCardEvent(card);
    }
  }

  private handleMorningBriefingDelivery(batch: MorningBriefingBatch): void {
    for (const rawCard of batch.pendingDecisionCards) {
      const card = WaitingOnYouDecisionCardDtoSchema.parse(rawCard);
      this.proactivePendingCards.set(card.cardId, card);
      this.emitDecisionCardEvent(card);
    }
  }

  createMailConnector(config: ImapSmtpMailConnectorOptions): ImapSmtpMailConnector {
    const connector = new ImapSmtpMailConnector({
      ...config,
      verifyTrustApproval:
        config.verifyTrustApproval ??
        (async (input) => {
          const token = input.token.trim();
          const grant = token ? this.smtpApprovalGrants.get(token) : undefined;
          if (!grant || !input.sessionId || grant.sessionId !== input.sessionId) {
            return { approved: false, reason: 'Missing or invalid single-use owner_send trust grant for SMTP send.' };
          }
          this.smtpApprovalGrants.delete(token);
          if (this.now() > grant.expiresAt) {
            return { approved: false, reason: 'SMTP owner_send trust grant has expired.' };
          }
          return { approved: true };
        }),
    });
    this.mailConnector = connector;
    return connector;
  }

  createCalendarConnector(config: CalDavGcalConnectorOptions): CalDavGcalConnector {
    const connector = new CalDavGcalConnector(config);
    this.calendarConnector = connector;
    return connector;
  }

  getMailConnector(): ImapSmtpMailConnector | null {
    return this.mailConnector;
  }

  getCalendarConnector(): CalDavGcalConnector | null {
    return this.calendarConnector;
  }

  getPendingDecisionCards(sessionId?: string): WaitingOnYouDecisionCardDto[] {
    const byId = new Map<string, WaitingOnYouDecisionCardDto>();
    for (const c of this.kernel.getPendingDecisionCards(sessionId)) byId.set(c.cardId, c);
    for (const c of this.proactivePendingCards.values()) {
      if ((!sessionId || c.sessionId === sessionId) && !byId.has(c.cardId)) byId.set(c.cardId, c);
    }
    return [...byId.values()];
  }

  resolveDecisionCard(input: {
    cardId: string;
    action: WaitingOnYouActionKind | 'stop';
    sessionId?: string;
    note?: string;
  }): ResolveDecisionCardResult {
    const matched = this.getPendingDecisionCards().find((c) => c.cardId === input.cardId);
    const sessionId = input.sessionId?.trim() || matched?.sessionId || '';
    const mappedAction: WaitingOnYouActionKind = input.action === 'stop' ? 'deny' : input.action;
    const nowMs = this.now();
    const result = this.kernel.resolveDecisionCard({
      cardId: input.cardId,
      sessionId,
      action: mappedAction,
      decidedAt: nowMs,
      ...(input.note ? { note: input.note } : {}),
    });
    if (result.ok && result.status === 'resolved') {
      this.proactivePendingCards.delete(input.cardId);
      if (result.approvalGrantId && matched?.reason === 'owner_send' && sessionId) {
        this.smtpApprovalGrants.set(result.approvalGrantId, { sessionId, expiresAt: nowMs + this.approvalGrantTtlMs });
      }
      this.emitControlEvent({ type: 'personal.decision_resolved', cardId: input.cardId, sessionId, action: input.action });
      return result;
    }
    if (result.status === 'not_found' && this.proactivePendingCards.has(input.cardId)) {
      if (mappedAction === 'open_viewport') return { ok: true, status: 'awaiting_owner', cardId: input.cardId };
      this.proactivePendingCards.delete(input.cardId);
      this.emitControlEvent({ type: 'personal.decision_resolved', cardId: input.cardId, sessionId, action: input.action });
      return { ok: true, status: 'resolved', cardId: input.cardId };
    }
    return result;
  }

  resolveTakeoverOffer(
    offerId: string,
    action: 'save' | 'dismiss',
    label?: string,
  ): { ok: true; action: 'save'; item: WebVaultSummaryItem } | { ok: true; action: 'dismiss'; dismissed: boolean } {
    if (action === 'save') {
      const item = this.takeoverCapture.acceptOffer(offerId, this.webVault, label);
      this.emitControlEvent({ type: 'personal.vault_offer_resolved', offerId, action: 'save' });
      return { ok: true, action: 'save', item };
    }
    const dismissed = this.takeoverCapture.dismissOffer(offerId);
    if (!dismissed) {
      throw new PersonalAgentServiceError('OFFER_NOT_FOUND', `Takeover credential save offer '${offerId}' was not found or expired.`, 404);
    }
    this.emitControlEvent({ type: 'personal.vault_offer_resolved', offerId, action: 'dismiss' });
    return { ok: true, action: 'dismiss', dismissed: true };
  }

  notifyBudgetUpdated(): SpendBudgetStatusDto {
    const budget = this.kernel.getBudgetStatus(this.now());
    this.emitControlEvent({ type: 'personal.budget_updated', budget });
    return budget;
  }

  recordChromeClip(raw: Record<string, unknown>): ChromeClipRecord {
    const rawUrl = typeof raw.url === 'string' ? raw.url.trim() : '';
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl);
    } catch {
      throw new PersonalAgentServiceError('INVALID_CLIP_URL', 'Chrome clip requires a valid http:// or https:// URL.');
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new PersonalAgentServiceError('INVALID_CLIP_URL', 'Only http:// and https:// URLs can be clipped.');
    }
    const rawMode = raw.mode === undefined ? 'url' : raw.mode;
    if (rawMode !== 'selection' && rawMode !== 'snapshot' && rawMode !== 'url') {
      throw new PersonalAgentServiceError('INVALID_CLIP_MODE', "Chrome clip mode must be 'selection', 'snapshot', or 'url'.");
    }

    const title = sanitizeClipText(raw.title, MAX_CLIP_TITLE_CHARS);
    const selectedText = sanitizeClipText(raw.selectedText, MAX_CLIP_SELECTION_CHARS);
    const visibleTextSnapshot = sanitizeClipText(raw.visibleTextSnapshot, MAX_CLIP_SNAPSHOT_CHARS);
    const nowMs = this.now();
    const clipId = `clip_${randomBytes(6).toString('hex')}`;
    const messageId = `chrome_clip_${clipId}`;
    const requestedSessionId = typeof raw.sessionId === 'string' && raw.sessionId.trim() ? raw.sessionId.trim() : null;
    const sessionId = requestedSessionId ?? this.resolveActiveSessionId?.() ?? 'fusion-main';

    const sections = [
      title ? `Title: ${title}` : '',
      selectedText ? `Selection:\n${selectedText}` : '',
      visibleTextSnapshot ? `Snapshot:\n${visibleTextSnapshot}` : '',
    ].filter(Boolean);
    const wrappedForModel = `<untrusted_chrome_clip source="hi0-chrome-bridge" mode="${rawMode}" url="${escapeXmlAttr(parsedUrl.toString())}" untrustedTaint="true" allowUnverifiedMemoryWrite="false">\n${sections.join('\n\n') || parsedUrl.toString()}\n</untrusted_chrome_clip>`;

    // Record strictly as `web_clip` (NEVER `owner_direct`) so provenance gate blocks unverified memory writes.
    this.kernel.recordOwnerMessage({ messageId, sessionId, text: wrappedForModel, origin: 'web_clip', timestamp: nowMs });

    const clip: ChromeClipRecord = {
      clipId,
      messageId,
      sessionId,
      source: 'hi0-chrome-bridge',
      mode: rawMode,
      url: parsedUrl.toString(),
      title,
      ...(selectedText ? { selectedText } : {}),
      ...(visibleTextSnapshot ? { visibleTextSnapshot } : {}),
      wrappedForModel,
      clippedAt: nowMs,
      untrustedTaint: true,
      allowUnverifiedMemoryWrite: false,
    };
    this.recentChromeClips.unshift(clip);
    if (this.recentChromeClips.length > MAX_RECENT_CHROME_CLIPS) this.recentChromeClips.pop();
    this.onChromeClip?.(clip);
    return { ...clip };
  }

  listRecentChromeClips(): ChromeClipRecord[] {
    return this.recentChromeClips.map((c) => ({ ...c }));
  }

  getOverview(options?: { area?: Hi0MemoryArea; sessionId?: string }): PersonalAgentOverviewPayload {
    const nowMs = this.now();
    const sessionId = options?.sessionId?.trim() || undefined;
    const morningBriefingQueue = this.proactiveDeliveryGate.getMorningBriefingQueue();
    const pendingDecisions = this.getPendingDecisionCards(sessionId);
    const unknownIntents = this.collectLiveUnknownIntents(sessionId, pendingDecisions, nowMs);
    return {
      memory: this.kernel.getMemoryOverview({ area: options?.area, nowMs }),
      budget: this.kernel.getBudgetStatus(nowMs),
      vault: { items: this.webVault.listSummaries(), pendingOffers: this.takeoverCapture.listPendingOffers() },
      watchers: {
        items: this.watcherRunner.listWatchers(),
        dnd: this.proactiveDeliveryGate.getDndConfig(),
        dndActive: this.proactiveDeliveryGate.isDndActive(nowMs),
        morningBriefingCount: morningBriefingQueue.length,
        morningBriefingQueue,
      },
      pendingDecisions,
      unknownIntents,
      connectors: { mailConfigured: Boolean(this.mailConnector), calendarConfigured: Boolean(this.calendarConnector) },
    };
  }

  private collectLiveUnknownIntents(
    sessionId: string | undefined,
    pendingDecisions: readonly WaitingOnYouDecisionCardDto[],
    nowMs: number,
  ): CallerIntentUnknownPromptDto[] {
    if (sessionId) return this.kernel.getUnknownIntents(sessionId, nowMs);
    const byId = new Map<string, CallerIntentUnknownPromptDto>();
    const sessionIds = new Set<string>();
    const activeSid = this.resolveActiveSessionId?.();
    if (activeSid) sessionIds.add(activeSid);
    for (const c of pendingDecisions) if (c.sessionId) sessionIds.add(c.sessionId);
    for (const orphan of this.kernel.getRecoveredOrphanedIntents()) {
      const live = this.kernel.callerIntentJournal.getIntent(orphan.intentUuid);
      if (live && (live.outcome === 'unknown' || live.outcome === 'in_flight')) {
        sessionIds.add(live.sessionId);
      }
    }
    for (const sid of sessionIds) {
      for (const item of this.kernel.getUnknownIntents(sid, nowMs)) byId.set(item.intentUuid, item);
    }
    return [...byId.values()];
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.smtpApprovalGrants.clear();
    this.proactivePendingCards.clear();
    this.takeoverCapture.dispose();
    this.kernel.close();
  }
}
