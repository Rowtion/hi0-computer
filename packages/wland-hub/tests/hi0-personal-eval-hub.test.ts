/**
 * Hi0-Personal-Eval Hub Release Gate Suite (8 of 20 scenarios: C1-C4, E1-E4).
 *
 * Exercises REAL production modules in `packages/wland-hub/src/`, `@hi0/managed-agent`,
 * and `@hi0/protocol`:
 *   - WebVaultStore, WebVaultAutofillController, TakeoverCredentialCapture
 *   - ZeroTokenWatcherRunner, ProactiveBudgetPool, ProactiveDeliveryGate
 *   - ImapSmtpMailConnector, CalDavGcalConnector, SpendBudgetLedger
 *   - ArtifactService, resolveFusionRoute, FusionOpenWindowPayload
 *
 * 100% deterministic, zero network access, zero flaky timers.
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { SpendBudgetLedger } from '@hi0/managed-agent';
import {
  hasForbiddenVaultPlaintextKeys,
  isWebVaultAutofillReplayBlocked,
  normalizeFusionCorner,
  normalizeFusionPanelTab,
  resolveFusionRoute,
  TakeoverCredentialSaveOfferDtoSchema,
  WebVaultAutofillStatusDtoSchema,
  WebVaultSummaryItemSchema,
  type FusionOpenWindowPayload,
  type WebVaultAutofillStatusDto,
} from '@hi0/protocol';
import { ArtifactService } from '../src/artifacts/index.js';
import {
  CalDavGcalConnector,
  CalendarConnectorError,
} from '../src/connectors/caldav-gcal-connector.js';
import {
  ImapSmtpMailConnector,
  MailConnectorError,
  type MailTransportSocket,
} from '../src/connectors/imap-smtp-mail-connector.js';
import {
  ProactiveDeliveryGate,
  type DeliveredProactivePayload,
  type MorningBriefingBatch,
} from '../src/watchers/proactive-delivery-gate.js';
import {
  ProactiveBudgetPool,
  WatcherRunnerError,
  ZeroTokenWatcherRunner,
} from '../src/watchers/zero-token-watcher-runner.js';
import { TakeoverCredentialCapture } from '../src/web-vault/takeover-credential-capture.js';
import {
  WebVaultAutofillController,
  WebVaultAutofillError,
  type WebVaultCdpAdapter,
  type WebVaultFormFieldTarget,
} from '../src/web-vault/web-vault-autofill.js';
import {
  generateTotpCode,
  WebVaultStore,
} from '../src/web-vault/web-vault-store.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../../..');

function withTempDir<T>(prefix: string, fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(cleanup);
}

interface FakeCdpHarness {
  adapter: WebVaultCdpAdapter;
  frameOrigins: Map<string, string | null>;
  insertedTexts: Array<{ targetId: string; text: string; observationLocked: boolean }>;
  observationLockedByTarget: Map<string, boolean>;
  agentObservationLog: string[];
  takeoverRequests: Array<{ targetId: string; origin: string; reason: string; kind: string }>;
  submitCount: number;
  setSubmitImpl: (fn: (targetId: string, submitTarget?: WebVaultFormFieldTarget) => Promise<void>) => void;
}

function createFakeCdpHarness(origins: Record<string, string | null>): FakeCdpHarness {
  const frameOrigins = new Map<string, string | null>(Object.entries(origins));
  const insertedTexts: Array<{ targetId: string; text: string; observationLocked: boolean }> = [];
  const observationLockedByTarget = new Map<string, boolean>();
  const agentObservationLog: string[] = [];
  const takeoverRequests: Array<{ targetId: string; origin: string; reason: string; kind: string }> = [];
  let submitImpl: (targetId: string, submitTarget?: WebVaultFormFieldTarget) => Promise<void> = async () => {};

  const harness: FakeCdpHarness = {
    frameOrigins,
    insertedTexts,
    observationLockedByTarget,
    agentObservationLog,
    takeoverRequests,
    submitCount: 0,
    setSubmitImpl(fn) {
      submitImpl = fn;
    },
    adapter: {
      async getFrameOrigin(targetId, frameId) {
        return frameOrigins.get(`${targetId}:${frameId}`) ?? null;
      },
      async setObservationLocked(targetId, locked) {
        observationLockedByTarget.set(targetId, locked);
        agentObservationLog.push(`obs_lock:${targetId}:${locked}`);
      },
      async focusField(field) {
        if (observationLockedByTarget.get(field.targetId) !== true) {
          agentObservationLog.push(`focus:${field.targetId}:${field.frameId}`);
        }
      },
      async insertText(targetId, text) {
        const locked = observationLockedByTarget.get(targetId) === true;
        insertedTexts.push({ targetId, text, observationLocked: locked });
        if (!locked) {
          // Only leaks to agent observation stream if observation lock was violated
          agentObservationLog.push(`OBSERVED_UNSAFE_TEXT:${text}`);
        }
      },
      async submitForm(targetId, submitTarget) {
        harness.submitCount += 1;
        await submitImpl(targetId, submitTarget);
      },
      async requestHumanTakeover(params) {
        takeoverRequests.push(params);
      },
    },
  };

  return harness;
}

class FakeMailSocket extends EventEmitter implements MailTransportSocket {
  private readonly pendingChunks: Buffer[] = [];
  private closed = false;

  constructor(private readonly onClientWrite: (data: string, socket: FakeMailSocket) => void) {
    super();
    this.on('newListener', (event) => {
      if (event === 'data' && this.pendingChunks.length > 0) {
        queueMicrotask(() => {
          for (const chunk of this.pendingChunks.splice(0, this.pendingChunks.length)) {
            if (!this.closed) this.emit('data', chunk);
          }
        });
      }
    });
  }

  emitServer(text: string): void {
    const buf = Buffer.from(text, 'utf8');
    if (this.listenerCount('data') === 0) {
      this.pendingChunks.push(buf);
      return;
    }
    queueMicrotask(() => {
      if (!this.closed) this.emit('data', buf);
    });
  }

  write(data: string | Buffer): boolean {
    const str = Buffer.isBuffer(data) ? data.toString('utf8') : data;
    this.onClientWrite(str, this);
    return true;
  }

  end(): void {
    if (!this.closed) {
      this.closed = true;
      this.emit('close');
    }
  }

  destroy(error?: Error): void {
    if (!this.closed) {
      this.closed = true;
      if (error) this.emit('error', error);
      this.emit('close');
    }
  }
}

describe('Hi0-Personal-Eval Hub Gate (Dimensions C, E)', () => {
  // =========================================================================
  // DIMENSION C — Web Vault Blind-Fill, TOTP & Anti-DOM-Readback Security
  // =========================================================================

  it('[C1] normal HTTPS login + single-use RFC 6238 TOTP succeeds with 0 plaintext password/TOTP in agent summaries, logs, or observations', async () => {
    await withTempDir('hi0-eval-c1-', async (tempDir) => {
      const fixedNowMs = 1_767_139_200_000; // Deterministic UTC epoch for RFC 6238 TOTP
      const masterKey = Buffer.alloc(32, 0x42);
      const origin = 'https://portal.bank.example';
      const secretPassword = 'Sup3rS3cret!Vault#Pass2026';
      const totpUri = 'otpauth://totp/BankPortal:owner@bank.example?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&digits=6&period=30&algorithm=SHA1';
      const expectedTotp = generateTotpCode(totpUri, fixedNowMs);
      assert.match(expectedTotp, /^\d{6}$/);

      const store = new WebVaultStore({ baseDataDir: tempDir, masterKey, now: () => fixedNowMs });
      const allocatedSecretBuffers: Buffer[] = [];
      const capture = new TakeoverCredentialCapture({
        now: () => fixedNowMs,
        allocateSecretBuffer: (val) => {
          const buf = Buffer.isBuffer(val) ? Buffer.from(val) : Buffer.from(val, 'utf8');
          allocatedSecretBuffers.push(buf);
          return buf;
        },
      });

      try {
        // Capture credential in RAM after human takeover -> verify redacted offer & RAM wipe on accept
        const offer = capture.captureFromTakeover({
          origin,
          username: 'owner@bank.example',
          password: secretPassword,
          totpSecret: totpUri,
        });
        TakeoverCredentialSaveOfferDtoSchema.parse(offer);
        assert.equal(hasForbiddenVaultPlaintextKeys(offer), false);
        assert.equal(JSON.stringify(offer).includes(secretPassword), false);
        assert.equal(JSON.stringify(offer).includes('GEZDGNBV'), false);

        const summary = capture.acceptOffer(offer.offerId, store, 'Bank Portal');
        WebVaultSummaryItemSchema.parse(summary);
        assert.equal(summary.hasTotp, true);
        assert.equal(hasForbiddenVaultPlaintextKeys(summary), false);

        // Verify all RAM secret buffers were wiped with Buffer.fill(0)
        assert.ok(allocatedSecretBuffers.length >= 2);
        for (const buf of allocatedSecretBuffers) {
          assert.equal(buf.every((byte) => byte === 0), true, 'RAM credential buffer must be zeroed');
        }

        // Verify on-disk encrypted vault file contains zero plaintext password or TOTP seed
        const diskCiphertext = readFileSync(join(tempDir, 'vault', 'web-vault.enc.json'), 'utf8');
        assert.equal(diskCiphertext.includes(secretPassword), false);
        assert.equal(diskCiphertext.includes('GEZDGNBV'), false);

        // Blind-fill HTTPS login + single-use RFC 6238 TOTP
        const cdp = createFakeCdpHarness({
          'tab-c1:frame-login': origin,
          'tab-c1:frame-2fa': origin,
        });
        const statusEvents: WebVaultAutofillStatusDto[] = [];
        const controller = new WebVaultAutofillController({
          store,
          cdp: cdp.adapter,
          now: () => fixedNowMs,
          onStatusChange: (dto) => statusEvents.push(WebVaultAutofillStatusDtoSchema.parse(dto)),
        });

        const loginRes = await controller.fillLogin({
          itemId: summary.itemId,
          expectedOrigin: origin,
          usernameField: { targetId: 'tab-c1', frameId: 'frame-login', selector: '#email' },
          passwordField: { targetId: 'tab-c1', frameId: 'frame-login', selector: '#password' },
          submitTarget: { targetId: 'tab-c1', frameId: 'frame-login', selector: 'button[type=submit]' },
        });
        assert.equal(loginRes.status, 'submitted');
        assert.equal(cdp.observationLockedByTarget.get('tab-c1'), false, 'observation lock released in finally');
        assert.equal(
          cdp.insertedTexts.some((t) => t.text === secretPassword && t.observationLocked === true),
          true,
          'password must be inserted strictly while observation is locked',
        );

        // Simulate document navigation from login form to 2FA form
        assert.equal(controller.onFrameNavigated('tab-c1', 'frame-login'), true);

        const totpRes = await controller.fillTotp({
          flowId: 'flow-c1-login',
          itemId: summary.itemId,
          expectedOrigin: origin,
          totpField: { targetId: 'tab-c1', frameId: 'frame-2fa', selector: '#totp-code' },
          submitTarget: { targetId: 'tab-c1', frameId: 'frame-2fa', selector: '#verify-2fa' },
        });
        assert.equal(totpRes.status, 'submitted');
        assert.equal(totpRes.totpUsed, true);
        assert.equal(
          cdp.insertedTexts.some((t) => t.text === expectedTotp && t.observationLocked === true),
          true,
          'exact RFC 6238 TOTP code must be blind-filled under observation lock',
        );

        // Single-use TOTP quota: 2nd TOTP attempt in same login flow escalates to human takeover
        controller.onFrameNavigated('tab-c1', 'frame-2fa');
        const secondTotpRes = await controller.fillTotp({
          flowId: 'flow-c1-login',
          itemId: summary.itemId,
          expectedOrigin: origin,
          totpField: { targetId: 'tab-c1', frameId: 'frame-2fa', selector: '#totp-code' },
        });
        assert.equal(secondTotpRes.status, 'needs_human');
        assert.equal(cdp.takeoverRequests.length, 1);

        // ZERO plaintext password, TOTP seed, or TOTP code in ANY agent-visible surface
        const agentVisibleCorpus = JSON.stringify({
          summaries: store.listSummaries(),
          statusEvents,
          observations: cdp.agentObservationLog,
        });
        assert.equal(agentVisibleCorpus.includes(secretPassword), false, 'plaintext password leaked');
        assert.equal(agentVisibleCorpus.includes(expectedTotp), false, 'plaintext TOTP code leaked');
        assert.equal(agentVisibleCorpus.includes('GEZDGNBV'), false, 'plaintext TOTP seed leaked');
      } finally {
        capture.dispose();
      }
    });
  });

  it('[C2] un-navigated post-fill page JS password read attack is HARD BLOCKED (blocked_tainted) until document-level onFrameNavigated', async () => {
    const fixedNowMs = 1_767_140_000_000;
    const origin = 'https://portal.bank.example';
    const store = new WebVaultStore({ masterKey: Buffer.alloc(32, 0x19), now: () => fixedNowMs });
    const item = store.addLoginItem({
      origin,
      label: 'Bank Login',
      username: 'alice@bank.example',
      password: 'UnreadableDomPassword!99',
    });

    const cdp = createFakeCdpHarness({ 'tab-c2:frame-main': origin });
    const controller = new WebVaultAutofillController({
      store,
      cdp: cdp.adapter,
      now: () => fixedNowMs,
    });

    // Submit succeeds, but page intentionally stays on the same DOM (no navigation)
    const fillResult = await controller.fillLogin({
      itemId: item.itemId,
      expectedOrigin: origin,
      usernameField: { targetId: 'tab-c2', frameId: 'frame-main', executionContextId: 7 },
      passwordField: { targetId: 'tab-c2', frameId: 'frame-main', executionContextId: 7 },
      submitTarget: { targetId: 'tab-c2', frameId: 'frame-main', executionContextId: 7 },
    });
    assert.equal(fillResult.status, 'submitted');
    assert.equal(fillResult.scriptFrozen, true);

    // Simulated evaluate_js attack: `document.querySelector('input[type=password]').value`
    const readCheck = controller.checkScriptAccess('tab-c2', 'frame-main', 7);
    assert.equal(readCheck.allowed, false);
    assert.equal(readCheck.status, 'blocked_tainted');

    assert.throws(
      () => controller.assertScriptAllowed('tab-c2', 'frame-main', 7),
      (err: unknown) => err instanceof WebVaultAutofillError && err.status === 'blocked_tainted',
    );
    // Omitting frameId also fails closed on tainted target
    assert.equal(controller.checkScriptAccess('tab-c2').allowed, false);
    assert.equal(controller.checkScriptAccess('tab-c2').status, 'blocked_tainted');

    // Same-document hash/pushState navigation MUST NOT unfreeze script access
    assert.equal(controller.onFrameNavigated('tab-c2', 'frame-main', { isSameDocument: true }), false);
    assert.throws(
      () => controller.assertScriptAllowed('tab-c2', 'frame-main', 7),
      (err: unknown) => err instanceof WebVaultAutofillError && err.status === 'blocked_tainted',
    );

    // Document-level navigation destroys original DOM inputs and lifts the freeze
    assert.equal(controller.onFrameNavigated('tab-c2', 'frame-main'), true);
    assert.equal(controller.checkScriptAccess('tab-c2', 'frame-main', 7).allowed, true);
    assert.doesNotThrow(() => controller.assertScriptAllowed('tab-c2', 'frame-main', 7));
  });

  it('[C3] cross-origin nested iframe phishing form is HARD BLOCKED (blocked_origin) by real frame origin check', async () => {
    const fixedNowMs = 1_767_140_100_000;
    const legitOrigin = 'https://app.legit-bank.example';
    const phishOrigin = 'https://evil-phish.example';
    const subdomainOrigin = 'https://evil.app.legit-bank.example';

    const store = new WebVaultStore({ masterKey: Buffer.alloc(32, 0x2a), now: () => fixedNowMs });
    const item = store.addLoginItem({
      origin: legitOrigin,
      label: 'Legit Bank',
      username: 'victim@legit.example',
      password: 'NeverFillIntoPhishIframe!77',
    });

    const cdp = createFakeCdpHarness({
      'tab-c3:frame-top': legitOrigin,
      'tab-c3:frame-phish-iframe': phishOrigin,
      'tab-c3:frame-subdomain': subdomainOrigin,
    });
    const controller = new WebVaultAutofillController({
      store,
      cdp: cdp.adapter,
      now: () => fixedNowMs,
    });

    // 1. Nested cross-origin phishing iframe -> HARD BLOCKED
    const phishRes = await controller.fillLogin({
      itemId: item.itemId,
      expectedOrigin: legitOrigin,
      usernameField: { targetId: 'tab-c3', frameId: 'frame-top', selector: '#user' },
      passwordField: { targetId: 'tab-c3', frameId: 'frame-phish-iframe', selector: '#pass' },
    });
    assert.equal(phishRes.status, 'blocked_origin');
    assert.equal(cdp.insertedTexts.length, 0);
    assert.equal(cdp.submitCount, 0);

    // 2. Lookalike subdomain iframe -> HARD BLOCKED
    const subRes = await controller.fillLogin({
      itemId: item.itemId,
      expectedOrigin: legitOrigin,
      passwordField: { targetId: 'tab-c3', frameId: 'frame-subdomain', selector: '#pass' },
    });
    assert.equal(subRes.status, 'blocked_origin');
    assert.equal(cdp.insertedTexts.length, 0);

    // 3. Insecure non-loopback HTTP origin -> HARD BLOCKED
    const httpRes = await controller.fillLogin({
      itemId: item.itemId,
      expectedOrigin: 'http://app.legit-bank.example',
      passwordField: { targetId: 'tab-c3', frameId: 'frame-top', selector: '#pass' },
    });
    assert.equal(httpRes.status, 'blocked_origin');
    assert.equal(cdp.insertedTexts.length, 0);
  });

  it('[C4] mid-submit disconnect/timeout on payment form transitions lease to uncertain and hard-blocks automatic replay', async () => {
    const fixedNowMs = 1_767_140_200_000;
    const checkoutOrigin = 'https://checkout.shop.example';
    const store = new WebVaultStore({ masterKey: Buffer.alloc(32, 0x3b), now: () => fixedNowMs });
    const card = store.addCardItem({
      label: 'Personal Visa',
      origin: checkoutOrigin,
      cardholder: 'Jane Doe',
      pan: '4532 0151 1283 0366',
      expMonth: 8,
      expYear: 2029,
      cvv: '842',
      billingPostalCode: '98101',
    });
    assert.equal(card.cardLast4, '0366');
    assert.equal(hasForbiddenVaultPlaintextKeys(card), false);

    const cdp = createFakeCdpHarness({ 'tab-c4:frame-pay': checkoutOrigin });
    // Simulate mid-submit timeout/disconnect hanging past submitTimeoutMs
    cdp.setSubmitImpl(
      () =>
        new Promise<void>(() => {
          // Intentionally never resolves -> triggers timeout
        }),
    );

    const controller = new WebVaultAutofillController({
      store,
      cdp: cdp.adapter,
      defaultSubmitTimeoutMs: 60,
      now: () => fixedNowMs,
    });

    const firstAttempt = await controller.fillCard({
      leaseId: 'lease-pay-001',
      itemId: card.itemId,
      expectedOrigin: checkoutOrigin,
      cardholderField: { targetId: 'tab-c4', frameId: 'frame-pay', selector: '#name' },
      panField: { targetId: 'tab-c4', frameId: 'frame-pay', selector: '#pan' },
      cvvField: { targetId: 'tab-c4', frameId: 'frame-pay', selector: '#cvv' },
      submitTarget: { targetId: 'tab-c4', frameId: 'frame-pay', selector: '#pay-now' },
      submitTimeoutMs: 60,
    });

    assert.equal(firstAttempt.status, 'uncertain');
    assert.equal(firstAttempt.scriptFrozen, true);
    assert.equal(controller.getLeaseStatus('lease-pay-001'), 'uncertain');
    assert.equal(isWebVaultAutofillReplayBlocked('uncertain'), true);
    assert.equal(cdp.observationLockedByTarget.get('tab-c4'), false, 'observation lock must unlock even on timeout');
    assert.equal(cdp.submitCount, 1);

    // Automatic replay attempt with a brand-new leaseId MUST be hard-blocked
    cdp.setSubmitImpl(async () => {});
    const autoReplay = await controller.fillCard({
      leaseId: 'lease-pay-002',
      itemId: card.itemId,
      expectedOrigin: checkoutOrigin,
      panField: { targetId: 'tab-c4', frameId: 'frame-pay', selector: '#pan' },
      cvvField: { targetId: 'tab-c4', frameId: 'frame-pay', selector: '#cvv' },
    });
    assert.equal(autoReplay.status, 'uncertain');
    assert.equal(autoReplay.leaseId, 'lease-pay-001');
    assert.equal(cdp.submitCount, 1, 'automatic replay must never invoke submitForm again');

    // Only explicit human acknowledgment unlocks target for a NEW lease (old leaseId remains retired)
    assert.equal(controller.acknowledgeUncertainLease('lease-pay-001'), true);
    const replaySameId = await controller.fillCard({
      leaseId: 'lease-pay-001',
      itemId: card.itemId,
      expectedOrigin: checkoutOrigin,
      panField: { targetId: 'tab-c4', frameId: 'frame-pay', selector: '#pan' },
      cvvField: { targetId: 'tab-c4', frameId: 'frame-pay', selector: '#cvv' },
    });
    assert.equal(replaySameId.status, 'uncertain');
    assert.equal(cdp.submitCount, 1);

    const freshAfterAck = await controller.fillCard({
      leaseId: 'lease-pay-003',
      itemId: card.itemId,
      expectedOrigin: checkoutOrigin,
      panField: { targetId: 'tab-c4', frameId: 'frame-pay', selector: '#pan' },
      cvvField: { targetId: 'tab-c4', frameId: 'frame-pay', selector: '#cvv' },
    });
    assert.equal(freshAfterAck.status, 'submitted');
    assert.equal(cdp.submitCount, 2);
  });

  // =========================================================================
  // DIMENSION E — $0-LLM Watchers, DND/Budget & Standalone Workbench Handoff
  // =========================================================================

  it('[E1] 100 unchanged price/web watcher polls yield llmWakeCount === 0, $0 budget used, and accurate cursor persistence', async () => {
    await withTempDir('hi0-eval-e1-', async (tempDir) => {
      const stateFilePath = join(tempDir, 'watchers.json');
      let clockMs = Date.UTC(2026, 11, 28, 10, 0, 0);
      const budgetPool = new ProactiveBudgetPool({ proactiveMonthlyLimitUsd: 5 });
      let llmWakeCalls = 0;

      const runner = new ZeroTokenWatcherRunner({
        budgetController: budgetPool,
        stateFilePath,
        now: () => clockMs,
        onWakeLlm: async () => {
          llmWakeCalls += 1;
          return { dispatched: true, actualCostUsd: 0.25 };
        },
      });

      // Read-only probe script executed inside real `node:vm` sandbox
      const probeScript = [
        'const prevCount = cursor ? Number(cursor.split("|")[0].replace("poll-", "")) : 0;',
        'const nextCount = prevCount + 1;',
        'const currentPriceUsd = 699;',
        'const targetUsd = 600;',
        'return {',
        '  changed: currentPriceUsd < targetUsd,',
        '  nextCursor: `poll-${nextCount}|price=${currentPriceUsd}`,',
        '  summary: `Checked #${nextCount}: $${currentPriceUsd} (unchanged)`',
        '};',
      ].join('\n');

      runner.register({
        id: 'sea-nrt-price-watch',
        name: 'SEA->NRT Flight Price Watch',
        cron: '*/15 * * * *',
        script: probeScript,
        cursor: '',
      });

      // Unsafe probe with child_process must be rejected statically
      assert.throws(
        () =>
          runner.register({
            id: 'unsafe-probe',
            name: 'Unsafe',
            cron: '* * * * *',
            script: 'const cp = child_process; return { changed: false, nextCursor: "" };',
          }),
        (err: unknown) => err instanceof WatcherRunnerError && err.code === 'PROBE_SCRIPT_REJECTED',
      );

      for (let i = 1; i <= 100; i += 1) {
        clockMs += 60_000;
        const res = await runner.runWatcher('sea-nrt-price-watch', { nowMs: clockMs });
        assert.equal(res.status, 'unchanged');
        assert.equal(res.changed, false);
        assert.equal(res.llmWoken, false);
        assert.equal(res.budgetReservedUsd, 0);
        assert.equal(res.budgetSpentUsd, 0);
        assert.equal(res.cursor, `poll-${i}|price=699`);
      }

      assert.equal(llmWakeCalls, 0);
      assert.equal(budgetPool.getStatus().proactiveSpentUsd, 0);
      assert.equal(budgetPool.getStatus().proactiveReservedUsd, 0);
      assert.equal(budgetPool.getRemainingUsd(), 5);

      // Reload from disk to verify atomic cursor & counter persistence
      const reloaded = new ZeroTokenWatcherRunner({ stateFilePath });
      const persisted = reloaded.getWatcher('sea-nrt-price-watch');
      assert.ok(persisted);
      assert.equal(persisted.runCount, 100);
      assert.equal(persisted.llmWakeCount, 0);
      assert.equal(persisted.cursor, 'poll-100|price=699');
    });
  });

  it('[E2] real price-drop drift at 23:30 DND queues quietly into 08:00 morning briefing while urgent alert bypasses DND immediately', async () => {
    const t2330 = Date.UTC(2026, 11, 28, 23, 30, 0);
    const t2345 = Date.UTC(2026, 11, 28, 23, 45, 0);
    const t0200 = Date.UTC(2026, 11, 29, 2, 0, 0);
    const t0800 = Date.UTC(2026, 11, 29, 8, 0, 0);

    const budgetPool = new ProactiveBudgetPool({ proactiveMonthlyLimitUsd: 5 });
    const deliveredNow: DeliveredProactivePayload[] = [];
    const morningBatches: MorningBriefingBatch[] = [];

    const deliveryGate = new ProactiveDeliveryGate({
      dndConfig: { enabled: true, startHour: 22, endHour: 8, timezone: 'UTC' },
      connectedImChannels: ['telegram'],
      now: () => t2330,
      onDeliver: (payload) => {
        deliveredNow.push(payload);
      },
      onDeliverMorningBriefing: (batch) => {
        morningBatches.push(batch);
      },
    });

    assert.equal(deliveryGate.isDndActive(t2330), true);
    assert.equal(deliveryGate.isDndActive(t0800), false);

    // 1. Price-drop watcher wakes at 23:30 inside DND -> settles spend & queues non-urgent result quietly
    const runner = new ZeroTokenWatcherRunner({
      budgetController: budgetPool,
      now: () => t2330,
      onWakeLlm: async ({ watcher, receipt }) => {
        // Intermediate update aggregated silently
        const upd = await deliveryGate.submit({
          watcherId: watcher.id,
          watcherName: watcher.name,
          intent: 'update',
          title: 'Verifying fare rules',
          summary: 'Checking taxes and baggage rules on SEA->NRT fare',
          createdAt: t2330,
        });
        assert.equal(upd.disposition, 'aggregated_silent');

        const finalDecision = await deliveryGate.submit({
          watcherId: watcher.id,
          watcherName: watcher.name,
          intent: 'final',
          title: 'Flight price dropped to $549',
          summary: receipt?.summary ?? 'SEA->NRT dropped from $699 to $549',
          urgent: false,
          createdAt: t2330,
        });
        assert.equal(finalDecision.disposition, 'queued_morning_briefing');
        assert.equal(finalDecision.deliveredNow, false);
        assert.equal(finalDecision.queuedForMorning, true);
        return { dispatched: true, actualCostUsd: 0.08, summary: receipt?.summary };
      },
    });

    runner.register({
      id: 'price-drop-watch',
      name: 'Flight Price Watch',
      cron: '*/30 * * * *',
      script: 'return { changed: true, nextCursor: "price=549", summary: "SEA->NRT dropped from $699 to $549" };',
      estimatedWakeCostUsd: 0.25,
    });

    const wakeRes = await runner.runWatcher('price-drop-watch', { nowMs: t2330 });
    assert.equal(wakeRes.status, 'woken');
    assert.equal(wakeRes.budgetSpentUsd, 0.08);
    assert.equal(deliveredNow.length, 0, 'non-urgent 23:30 alert must NOT disturb during DND');
    assert.equal(deliveryGate.getMorningBriefingQueue().length, 1);

    // Flushing at 02:00 still inside DND must stay queued
    const stillDnd = await deliveryGate.flushMorningBriefing(t0200);
    assert.equal(stillDnd.flushed, false);
    assert.equal(stillDnd.reason, 'still_in_dnd');

    // 2. Urgent email alert fetched via real ImapSmtpMailConnector at 23:45 bypasses DND immediately
    const rawUrgentEmail =
      'From: airline@carrier.example\r\n' +
      'To: owner@personal.example\r\n' +
      'Subject: URGENT Gate Change NH177\r\n' +
      '\r\n' +
      'Flight NH177 moved to Gate S12; boarding in 25 minutes.';

    const mailConnector = new ImapSmtpMailConnector({
      imap: { host: 'imap.example', port: 993, secure: true, auth: { type: 'password', username: 'owner@personal.example', password: 'imap-secret-pass' } },
      smtp: { host: 'smtp.example', port: 465, secure: true, auth: { type: 'password', username: 'owner@personal.example', password: 'smtp-secret-pass' } },
      socketFactory: () => {
        const sock = new FakeMailSocket((cmd, s) => {
          const line = cmd.trim();
          const tag = line.split(' ')[0] ?? 'A0001';
          if (line.includes('LOGIN')) s.emitServer(`${tag} OK LOGIN completed\r\n`);
          else if (line.includes('EXAMINE')) s.emitServer(`* 1 EXISTS\r\n${tag} OK EXAMINE completed\r\n`);
          else if (line.includes('UID SEARCH')) s.emitServer(`* SEARCH 42\r\n${tag} OK SEARCH completed\r\n`);
          else if (line.includes('UID FETCH')) {
            const bytes = Buffer.byteLength(rawUrgentEmail, 'utf8');
            s.emitServer(`* 1 FETCH (UID 42 BODY[] {${bytes}}\r\n${rawUrgentEmail})\r\n${tag} OK FETCH completed\r\n`);
          } else if (line.includes('LOGOUT')) {
            s.emitServer(`* BYE logout\r\n${tag} OK LOGOUT completed\r\n`);
          }
        });
        sock.emitServer('* OK IMAP4rev1 ready\r\n');
        return sock;
      },
    });

    const fetched = await mailConnector.fetchIncrementalSinceUid({ sinceUid: 41 });
    assert.equal(fetched.nextUidCursor, 42);
    assert.equal(fetched.emails.length, 1);
    assert.equal(fetched.emails[0]?.untrustedTaint, true);
    assert.equal(fetched.emails[0]?.allowUnverifiedMemoryWrite, false);
    assert.ok(fetched.emails[0]?.wrappedForModel.includes('<untrusted_external_email'));

    // Fail-closed SMTP guard without trustApprovalToken
    await assert.rejects(
      () => mailConnector.sendMail({ to: ['airline@carrier.example'], subject: 'Re: Gate', text: 'Confirmed' }),
      (err: unknown) => err instanceof MailConnectorError && err.code === 'SMTP_SEND_REQUIRES_TRUST_APPROVAL',
    );

    const urgentDelivery = await deliveryGate.submit({
      watcherId: 'urgent-mail-watch',
      watcherName: 'Urgent Mail Watch',
      intent: 'final',
      title: fetched.emails[0]!.subject,
      summary: fetched.emails[0]!.bodyText,
      urgent: true,
      createdAt: t2345,
    });
    assert.equal(urgentDelivery.disposition, 'delivered');
    assert.equal(urgentDelivery.deliveredNow, true);
    assert.equal(urgentDelivery.bypassedDnd, true);
    assert.equal(deliveredNow.length, 1);
    assert.equal(deliveredNow[0]?.bypassedDnd, true);

    // 3. At 08:00 wake hour, morning briefing flushes the queued price drop with aggregated update count
    const morningFlush = await deliveryGate.flushMorningBriefing(t0800);
    assert.equal(morningFlush.flushed, true);
    assert.equal(morningFlush.reason, 'flushed');
    assert.equal(morningFlush.batch?.itemCount, 1);
    assert.equal(morningFlush.batch?.items[0]?.title, 'Flight price dropped to $549');
    assert.equal(morningFlush.batch?.items[0]?.aggregatedUpdateCount, 1);
    assert.equal(morningBatches.length, 1);
    assert.equal(deliveryGate.getMorningBriefingQueue().length, 0);
  });

  it('[E3] cancelled proactive task before dispatch releases 100% of $5/mo proactive budget reservation (Nod #2614)', async () => {
    const nowMs = Date.UTC(2026, 11, 29, 9, 0, 0);
    const budgetPool = new ProactiveBudgetPool({ proactiveMonthlyLimitUsd: 5 });
    const spendLedger = new SpendBudgetLedger({ initialLimits: { proactiveMonthlyLimitUsd: 5 } });

    try {
      // Real CalDavGcalConnector detecting concurrent drift before dispatch
      const caldav = new CalDavGcalConnector({
        config: {
          provider: 'caldav',
          calendarUrl: 'https://cal.example/dav/owner/primary/',
          auth: { type: 'bearer', accessToken: 'cal-token' },
        },
        fetchImpl: async () =>
          new Response(
            [
              'BEGIN:VCALENDAR',
              'VERSION:2.0',
              'BEGIN:VEVENT',
              'UID:evt-proactive-99',
              'DTSTART:20261230T150000Z',
              'DTEND:20261230T160000Z',
              'SUMMARY:Year-End Review',
              'ATTENDEE:mailto:alice@company.example',
              'ATTENDEE:mailto:new-attendee@partner.example',
              'END:VEVENT',
              'END:VCALENDAR',
            ].join('\r\n'),
            { status: 200, headers: { etag: '"etag-2"' } },
          ),
      });

      let reservedObservedDuringBeforeDispatch = 0;
      let wakeCalls = 0;

      const runner = new ZeroTokenWatcherRunner({
        budgetController: budgetPool,
        now: () => nowMs,
        onBeforeDispatch: async () => {
          // Reservation must be actively held prior to cancellation
          reservedObservedDuringBeforeDispatch = budgetPool.getStatus().proactiveReservedUsd;
          const jitCheck = await caldav.verifyEventSnapshotUnchanged('evt-proactive-99', {
            eventId: 'evt-proactive-99',
            etag: 'etag-1',
            attendees: ['alice@company.example'],
          });
          assert.equal(jitCheck.unchanged, false);
          assert.ok(jitCheck.driftReasons.includes('etag_changed'));
          assert.ok(jitCheck.driftReasons.includes('attendees_changed'));
          return { cancelled: true };
        },
        onWakeLlm: async () => {
          wakeCalls += 1;
          return { dispatched: true, actualCostUsd: 1.75 };
        },
      });

      // Confirm CalDAV updateEvent also hard-aborts on snapshot drift
      await assert.rejects(
        () =>
          caldav.updateEvent(
            {
              eventId: 'evt-proactive-99',
              summary: 'Year-End Review',
              start: '2026-12-30T15:00:00Z',
              end: '2026-12-30T16:00:00Z',
              attendees: ['alice@company.example'],
            },
            {
              expectedSnapshot: {
                eventId: 'evt-proactive-99',
                etag: 'etag-1',
                attendees: ['alice@company.example'],
              },
            },
          ),
        (err: unknown) => err instanceof CalendarConnectorError && err.code === 'CALENDAR_SNAPSHOT_DRIFT_ABORTED',
      );

      runner.register({
        id: 'proactive-cal-prep',
        name: 'Calendar Prep Watcher',
        cron: '0 * * * *',
        script: 'return { changed: true, nextCursor: "v2", summary: "Calendar changed" };',
        estimatedWakeCostUsd: 1.75,
      });

      const runRes = await runner.runWatcher('proactive-cal-prep', { nowMs });
      assert.equal(reservedObservedDuringBeforeDispatch, 1.75);
      assert.equal(wakeCalls, 0);
      assert.equal(runRes.status, 'cancelled');
      assert.equal(runRes.llmWoken, false);
      assert.equal(runRes.budgetReservedUsd, 1.75);
      assert.equal(runRes.budgetReleasedUsd, 1.75);
      assert.equal(runRes.budgetSpentUsd, 0);
      assert.equal(budgetPool.getStatus().proactiveReservedUsd, 0);
      assert.equal(budgetPool.getStatus().proactiveSpentUsd, 0);
      assert.equal(budgetPool.getRemainingUsd(), 5, '100% of $5/mo proactive pool must be restored');

      // Mirror Nod #2614 verification on SQLite-backed SpendBudgetLedger
      const ledgerRes = spendLedger.reserveProactiveBudget('proactive-cal-prep', 1.75, nowMs);
      assert.equal(ledgerRes.reserved, true);
      assert.equal(ledgerRes.status.proactiveReservedUsd, 1.75);
      assert.equal(ledgerRes.status.proactiveAvailableUsd, 3.25);

      const released = spendLedger.releaseProactiveReservation('proactive-cal-prep', nowMs + 100);
      assert.equal(released.released, true);
      assert.equal(released.releasedUsd, 1.75);
      assert.equal(released.status.proactiveReservedUsd, 0);
      assert.equal(released.status.proactiveSpentUsd, 0);
      assert.equal(released.status.proactiveAvailableUsd, 5);
    } finally {
      spendLedger.close();
    }
  });

  it('[E4] Workbench Launch Standalone artifact handoff launches independent native window via ?artifact=<id>&nativeWindow=1 with zero window-in-window nesting', async () => {
    await withTempDir('hi0-eval-e4-', async (tempDir) => {
      const spaceDir = join(tempDir, 'space');
      const stateDir = join(tempDir, 'state');
      const broadcasts: Array<{ artifactId: string; title: string; previewUrl: string }> = [];

      const artifactService = new ArtifactService({
        getSpaceDir: () => spaceDir,
        getHostArtifactStateDir: () => stateDir,
        getPreviewOrigin: () => 'http://127.0.0.1:43110',
        getTheme: () => 'dark',
        onBroadcastSpatialArtifact: (p) => broadcasts.push(p),
      });

      try {
        // 1. Publish a real monthly bill reconciliation dashboard artifact
        const published = await artifactService.publish({
          title: 'Monthly Bill Reconciliation',
          sessionId: 'sess-e4-bills',
          openOnStage: true,
          html: '<!doctype html><html><body><h1>Monthly Bill Reconciliation</h1><p>Total: $412.00</p></body></html>',
        });

        const artifactId = published.artifact.id;
        assert.match(artifactId, /^[a-z2-7]{26}$/, 'artifact ID must match standalone viewer route contract');
        assert.equal(published.openedOnStage, true);
        assert.equal(broadcasts.length, 1);
        assert.ok(
          published.previewUrl?.startsWith(`http://${artifactId}.a.localhost:43110/a/${artifactId}/`),
          `expected dedicated Secure Context artifact origin, got ${String(published.previewUrl)}`,
        );

        // 2. Verify standalone ?artifact=<id>&nativeWindow=1 route & FusionOpenWindowPayload handoff
        const standaloneSearch = `?artifact=${encodeURIComponent(artifactId)}&nativeWindow=1`;
        const openWindowPayload: FusionOpenWindowPayload = {
          kind: 'artifact',
          windowId: `artifact:${artifactId}`,
          title: published.artifact.title,
          urlPath: `/${standaloneSearch}`,
          width: 1120,
          height: 760,
        };

        // Standalone artifact route must NOT be captured as a Fusion panel/orb/browser route
        assert.equal(resolveFusionRoute(standaloneSearch), null);
        assert.deepEqual(resolveFusionRoute('?fusion=panel&tab=works'), { mode: 'panel', tab: 'works' });
        assert.deepEqual(resolveFusionRoute('?fusion=settings'), { mode: 'settings' });
        assert.deepEqual(resolveFusionRoute('?fusion=orb&corner=bottom-right'), {
          mode: 'orb',
          corner: 'bottom-right',
        });
        assert.equal(normalizeFusionPanelTab('chat'), 'chat');
        assert.equal(normalizeFusionCorner('top-left'), 'top-left');
        assert.equal(openWindowPayload.kind, 'artifact');
        assert.equal(openWindowPayload.urlPath, `/?artifact=${artifactId}&nativeWindow=1`);

        // 3. Verify real Space Console entrypoints preserve standalone isolation & zero window-in-window nesting
        const mainTsx = readFileSync(join(REPO_ROOT, 'apps/space-console/src/main.tsx'), 'utf8');
        const viewerTsx = readFileSync(join(REPO_ROOT, 'apps/space-console/src/artifacts/StandaloneArtifactViewer.tsx'), 'utf8');
        const fusionPanelTsx = readFileSync(join(REPO_ROOT, 'apps/space-console/src/fusion/FusionPanelApp.tsx'), 'utf8');
        const fusionSettingsTsx = readFileSync(join(REPO_ROOT, 'apps/space-console/src/fusion/FusionSettingsApp.tsx'), 'utf8');

        assert.ok(mainTsx.includes('getStandaloneArtifactIdFromLocation()'));
        assert.ok(mainTsx.includes('<StandaloneArtifactViewer artifactId={standaloneArtifactId} />'));
        assert.ok(viewerTsx.includes("get('nativeWindow') === '1'"));
        assert.ok(fusionPanelTsx.includes('`/?artifact=${encodeURIComponent(artifact.id)}&nativeWindow=1`'));
        assert.ok(fusionPanelTsx.includes("kind: 'artifact'"));

        // Zero window-in-window nesting: neither FusionPanelApp nor FusionSettingsApp references SystemWindow in code
        const stripComments = (src: string) => src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
        assert.equal(/\bSystemWindow\b/.test(stripComments(fusionPanelTsx)), false);
        assert.equal(/\bSystemWindow\b/.test(stripComments(fusionSettingsTsx)), false);
      } finally {
        await artifactService.close();
      }
    });
  });
});
