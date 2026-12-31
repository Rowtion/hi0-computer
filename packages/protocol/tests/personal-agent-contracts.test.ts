import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CALLER_INTENT_OUTCOMES,
  CallerIntentOutcomeSchema,
  CallerIntentUnknownPromptDtoSchema,
  DEFAULT_HI0_MEMORY_SETTINGS,
  DEFAULT_PROACTIVE_DND_CONFIG,
  DEFAULT_PROACTIVE_DND_END_HOUR,
  DEFAULT_PROACTIVE_DND_START_HOUR,
  DEFAULT_PROACTIVE_MONTHLY_LIMIT_USD,
  DEFAULT_MONTHLY_SPEND_LIMIT_USD,
  DEFAULT_SPEND_BUDGET_STATUS,
  DEFAULT_TASK_CHECKPOINT_USD,
  DEFAULT_WATCHER_SLEEP_AFTER_DAYS,
  FORBIDDEN_VAULT_PLAINTEXT_KEYS,
  HI0_MEMORY_APPROVAL_STATUSES,
  HI0_MEMORY_AREAS,
  HI0_MEMORY_ENTRY_STATUSES,
  HI0_MEMORY_MAX_BODY_CHARS,
  HI0_MEMORY_MAX_SUPPORT_QUOTE_CHARS,
  HI0_MEMORY_MAX_TOTAL_BYTES,
  HI0_MEMORY_SOURCE_CHANNELS,
  Hi0MemoryAreaSchema,
  Hi0MemoryEntryDtoSchema,
  Hi0MemoryRecallSummaryDtoSchema,
  Hi0MemorySettingsDtoSchema,
  Hi0PendingMemoryApprovalDtoSchema,
  MAX_WATCHER_SCRIPT_LINES,
  PROACTIVE_DELIVERY_INTENTS,
  ProactiveDeliveryIntentSchema,
  ProactiveDndConfigDtoSchema,
  SpendBudgetStatusDtoSchema,
  TAKEOVER_CREDENTIAL_OFFER_TTL_MS,
  TRUST_ASK_REASONS,
  TakeoverCredentialSaveOfferDtoSchema,
  TrustAskReasonSchema,
  WAITING_ON_YOU_ACTION_KINDS,
  WATCHER_KINDS,
  WEB_VAULT_AUTOFILL_STATUSES,
  WEB_VAULT_CSV_IMPORT_FORMATS,
  WEB_VAULT_ITEM_KINDS,
  WaitingOnYouActionKindSchema,
  WaitingOnYouDecisionCardDtoSchema,
  WaitingOnYouDecisionResponseDtoSchema,
  WatcherKindSchema,
  WatcherProbeReceiptDtoSchema,
  WebVaultAutofillStatusDtoSchema,
  WebVaultAutofillStatusSchema,
  WebVaultCsvImportFormatSchema,
  WebVaultCsvImportReceiptDtoSchema,
  WebVaultCsvImportRequestDtoSchema,
  WebVaultItemKindSchema,
  WebVaultSummaryItemSchema,
  ZeroTokenScriptWatcherSpecDtoSchema,
  canTightenSpendBudgetMonotonically,
  countWatcherScriptLines,
  getRemainingMonthlyBudgetUsd,
  getRemainingProactiveBudgetUsd,
  hasForbiddenVaultPlaintextKeys,
  isCallerIntentOutcome,
  isCallerIntentReplayBlocked,
  isHi0MemoryArea,
  isHourInProactiveDndWindow,
  isProactiveDeliveryIntent,
  isTakeoverCredentialOfferExpired,
  isTrustAskReason,
  isValidMemoryExpiryIso,
  isWatcherIdleAsleep,
  isWatcherKind,
  isWebVaultAutofillReplayBlocked,
  normalizeFusionNativeDropPayload,
  normalizeHi0MemoryArea,
  normalizeHi0MemorySettings,
  normalizeHi0MemorySlug,
  normalizeProactiveDndConfig,
  normalizeSpendBudgetStatus,
  normalizeWebVaultOrigin,
  normalizeZeroTokenScriptWatcherSpec,
  stripHiddenMemoryUnicode,
  type FusionNativeBridge,
  type FusionNativeDragPayload,
  type FusionNativeDropPayload,
  type FusionOrbBoundsPayload,
  type Hi0MemoryEntryDto,
  type SpendBudgetStatusDto,
  type TakeoverCredentialSaveOfferDto,
  type WebVaultSummaryItem,
  type ZeroTokenScriptWatcherSpecDto,
} from '../src/index.js';

// ---------------------------------------------------------------------------
// 1. Personal Memory Contracts
// ---------------------------------------------------------------------------

test('personal-memory-contracts: areas, enums, slug/unicode hygiene, and expiry validation', () => {
  assert.deepEqual([...HI0_MEMORY_AREAS], ['about', 'preferences', 'people', 'routines', 'lessons']);
  assert.deepEqual([...HI0_MEMORY_ENTRY_STATUSES], ['active', 'archived']);
  assert.deepEqual([...HI0_MEMORY_APPROVAL_STATUSES], ['pending', 'approved', 'rejected']);
  assert.deepEqual([...HI0_MEMORY_SOURCE_CHANNELS], ['owner_direct', 'background', 'im', 'proactive']);

  for (const area of HI0_MEMORY_AREAS) {
    assert.equal(Hi0MemoryAreaSchema.parse(area), area);
    assert.equal(isHi0MemoryArea(area), true);
  }
  assert.equal(isHi0MemoryArea('secrets'), false);
  assert.equal(normalizeHi0MemoryArea('  PREFERENCES\u200B '), 'preferences');
  assert.equal(normalizeHi0MemoryArea('unknown', 'lessons'), 'lessons');
  assert.equal(normalizeHi0MemoryArea(null), 'about');

  // Strip zero-width, Bidi overrides, and Unicode Tag characters (U+E0000..U+E007F)
  const poisoned = 'hello\u200B\u202E\uFEFF\u{E0061}\u{E0062}world';
  assert.equal(stripHiddenMemoryUnicode(poisoned), 'helloworld');
  assert.equal(normalizeHi0MemorySlug('  Travel / 航班 Preference!! '), 'travel-航班-preference');

  assert.equal(isValidMemoryExpiryIso('2027-01-15'), true);
  assert.equal(isValidMemoryExpiryIso('2027-01-15T08:30:00Z'), true);
  assert.equal(isValidMemoryExpiryIso('2027-01-15T08:30:00+08:00'), true);
  assert.equal(isValidMemoryExpiryIso('next-tuesday'), false);
  assert.equal(isValidMemoryExpiryIso('2027-99-99'), false);
  assert.equal(isValidMemoryExpiryIso('2027-02-30'), false);
});

test('personal-memory-contracts: Hi0MemoryEntryDto enforces max lengths and supports archiving chain', () => {
  const validEntry: Hi0MemoryEntryDto = {
    id: 'mem_01',
    area: 'preferences',
    slug: 'preferred-airline',
    body: 'Prefers direct ANA or JAL flights to Tokyo.',
    supportQuote: 'I prefer direct ANA or JAL flights whenever I fly to Tokyo.',
    sourceMessageId: 'msg_owner_42',
    pinned: true,
    expiresAt: '2027-06-30',
    replacedBySlug: null,
    status: 'active',
    updatedAt: 1798696451000,
  };
  assert.deepEqual(Hi0MemoryEntryDtoSchema.parse(validEntry), validEntry);

  const archivedEntry: Hi0MemoryEntryDto = {
    ...validEntry,
    id: 'mem_00',
    status: 'archived',
    replacedBySlug: 'preferred-airline-2027',
    expiresAt: null,
  };
  assert.deepEqual(Hi0MemoryEntryDtoSchema.parse(archivedEntry), archivedEntry);

  // Exceeding 4,000-char body or 400-char supportQuote must fail
  assert.equal(
    Hi0MemoryEntryDtoSchema.safeParse({
      ...validEntry,
      body: 'a'.repeat(HI0_MEMORY_MAX_BODY_CHARS + 1),
    }).success,
    false,
  );
  assert.equal(
    Hi0MemoryEntryDtoSchema.safeParse({
      ...validEntry,
      supportQuote: 'q'.repeat(HI0_MEMORY_MAX_SUPPORT_QUOTE_CHARS + 1),
    }).success,
    false,
  );
  assert.equal(
    Hi0MemoryEntryDtoSchema.safeParse({
      ...validEntry,
      expiresAt: 'invalid-date',
    }).success,
    false,
  );
});

test('personal-memory-contracts: pending approval, settings defaults, and recall summary schemas', () => {
  const pending = Hi0PendingMemoryApprovalDtoSchema.parse({
    approvalId: 'apr_1',
    area: 'routines',
    slug: 'weekly-bill-check',
    body: 'Review credit card statement every Friday morning.',
    supportQuote: 'Remind me to check statements on Friday.',
    sourceMessageId: 'msg_99',
    sourceChannel: 'im',
    pinned: false,
    expiresAt: null,
    reason: 'Proposed from Telegram session; requires owner confirmation',
    status: 'pending',
    createdAt: 1798696451000,
  });
  assert.equal(pending.status, 'pending');

  assert.equal(DEFAULT_HI0_MEMORY_SETTINGS.sensitiveMemoryEnabled, false);
  assert.equal(DEFAULT_HI0_MEMORY_SETTINGS.maxTotalBytes, HI0_MEMORY_MAX_TOTAL_BYTES);
  assert.deepEqual(normalizeHi0MemorySettings(null), DEFAULT_HI0_MEMORY_SETTINGS);
  assert.deepEqual(
    normalizeHi0MemorySettings({
      sensitiveMemoryEnabled: true,
      maxTotalBytes: HI0_MEMORY_MAX_TOTAL_BYTES * 10,
      frozenSnapshotEnabled: false,
    }),
    {
      sensitiveMemoryEnabled: true,
      maxTotalBytes: HI0_MEMORY_MAX_TOTAL_BYTES,
      frozenSnapshotEnabled: false,
    },
  );
  assert.equal(Hi0MemorySettingsDtoSchema.safeParse(DEFAULT_HI0_MEMORY_SETTINGS).success, true);

  const recall = Hi0MemoryRecallSummaryDtoSchema.parse({
    recalledCount: 12,
    updateCheckCount: 6,
    historySnippetCount: 20,
    expandedQuota: false,
    precheckHints: ['Verify inbox for recent flight confirmation email'],
    areasMatched: ['preferences', 'people'],
    elapsedMs: 2.4,
  });
  assert.equal(recall.updateCheckCount, 6);
});

// ---------------------------------------------------------------------------
// 2. Web Vault Contracts
// ---------------------------------------------------------------------------

test('web-vault-contracts: origin normalization enforces exact HTTPS or loopback origin', () => {
  assert.equal(normalizeWebVaultOrigin('https://Example.COM/login?next=/home'), 'https://example.com');
  assert.equal(normalizeWebVaultOrigin('https://bank.example.com:8443/signin'), 'https://bank.example.com:8443');
  assert.equal(normalizeWebVaultOrigin('http://127.0.0.1:4173/test'), 'http://127.0.0.1:4173');
  assert.equal(normalizeWebVaultOrigin('http://localhost:3000'), 'http://localhost:3000');
  assert.equal(normalizeWebVaultOrigin('http://[::1]:8080/login'), 'http://[::1]:8080');

  // Reject wildcards, non-loopback HTTP, embedded credentials, non-http schemes
  assert.equal(normalizeWebVaultOrigin('https://*.example.com'), null);
  assert.equal(normalizeWebVaultOrigin('http://example.com'), null);
  assert.equal(normalizeWebVaultOrigin('https://user:pass@example.com'), null);
  assert.equal(normalizeWebVaultOrigin('javascript:alert(1)'), null);
  assert.equal(normalizeWebVaultOrigin(''), null);
});

test('web-vault-contracts: WebVaultSummaryItem strictly rejects plaintext secrets and extra fields', () => {
  assert.deepEqual([...WEB_VAULT_ITEM_KINDS], ['login', 'card']);
  assert.deepEqual([...WEB_VAULT_CSV_IMPORT_FORMATS], ['chrome', '1password', 'bitwarden']);
  assert.deepEqual(
    [...WEB_VAULT_AUTOFILL_STATUSES],
    ['running', 'submitted', 'uncertain', 'blocked_origin', 'blocked_tainted', 'needs_human'],
  );

  for (const kind of WEB_VAULT_ITEM_KINDS) assert.equal(WebVaultItemKindSchema.parse(kind), kind);
  for (const fmt of WEB_VAULT_CSV_IMPORT_FORMATS) {
    assert.equal(WebVaultCsvImportFormatSchema.parse(fmt), fmt);
  }
  for (const st of WEB_VAULT_AUTOFILL_STATUSES) {
    assert.equal(WebVaultAutofillStatusSchema.parse(st), st);
  }

  const loginItem: WebVaultSummaryItem = {
    itemId: 'vault_login_1',
    kind: 'login',
    label: 'Airline Portal',
    origin: 'https://fly.example.com',
    usernameHint: 'a***@example.com',
    hasTotp: true,
    updatedAt: 1798696451000,
  };
  assert.deepEqual(WebVaultSummaryItemSchema.parse(loginItem), loginItem);

  const cardItem: WebVaultSummaryItem = {
    itemId: 'vault_card_1',
    kind: 'card',
    label: 'Travel Visa',
    origin: 'https://checkout.example.com',
    usernameHint: 'Alex Chen',
    hasTotp: false,
    cardLast4: '4242',
    updatedAt: 1798696451000,
  };
  assert.deepEqual(WebVaultSummaryItemSchema.parse(cardItem), cardItem);

  // cardLast4 rejected on login items or invalid length
  assert.equal(WebVaultSummaryItemSchema.safeParse({ ...loginItem, cardLast4: '4242' }).success, false);
  assert.equal(WebVaultSummaryItemSchema.safeParse({ ...cardItem, cardLast4: '12345' }).success, false);

  // Plaintext secrets MUST NEVER pass schema validation
  for (const secretKey of ['password', 'totpSecret', 'cvv', 'cardNumber', 'otpauthUrl']) {
    assert.equal(
      WebVaultSummaryItemSchema.safeParse({ ...loginItem, [secretKey]: 'super-secret' }).success,
      false,
      `WebVaultSummaryItemSchema must reject forbidden field: ${secretKey}`,
    );
  }
  assert.equal(FORBIDDEN_VAULT_PLAINTEXT_KEYS.includes('password'), true);
  assert.equal(hasForbiddenVaultPlaintextKeys({ nested: { totpSecret: 'ABC' } }), true);
  assert.equal(hasForbiddenVaultPlaintextKeys(loginItem), false);
});

test('web-vault-contracts: CSV import, 10-min TakeoverCredentialSaveOffer TTL, and autofill status', () => {
  const req = WebVaultCsvImportRequestDtoSchema.parse({
    format: '1password',
    csvContent: 'Title,Url,Username,Password\nExample,https://example.com,me,secret',
    dryRun: true,
  });
  assert.equal(req.format, '1password');

  const receipt = WebVaultCsvImportReceiptDtoSchema.parse({
    format: 'bitwarden',
    importedCount: 12,
    updatedCount: 2,
    skippedCount: 1,
    errorCount: 0,
    importedAt: 1798696451000,
  });
  assert.equal(receipt.importedCount, 12);

  const createdAt = 1_700_000_000_000;
  const validOffer: TakeoverCredentialSaveOfferDto = {
    offerId: 'offer_1',
    origin: 'https://portal.example.com',
    usernameHint: 'u***@example.com',
    createdAt,
    expiresAt: createdAt + TAKEOVER_CREDENTIAL_OFFER_TTL_MS,
  };
  assert.deepEqual(TakeoverCredentialSaveOfferDtoSchema.parse(validOffer), validOffer);
  assert.equal(isTakeoverCredentialOfferExpired(validOffer, createdAt + 60_000), false);
  assert.equal(
    isTakeoverCredentialOfferExpired(validOffer, createdAt + TAKEOVER_CREDENTIAL_OFFER_TTL_MS),
    true,
  );

  // Reject TTL > 10 minutes or plaintext password attached to offer
  assert.equal(
    TakeoverCredentialSaveOfferDtoSchema.safeParse({
      ...validOffer,
      expiresAt: createdAt + TAKEOVER_CREDENTIAL_OFFER_TTL_MS + 1,
    }).success,
    false,
  );
  assert.equal(
    TakeoverCredentialSaveOfferDtoSchema.safeParse({
      ...validOffer,
      password: 'leaked',
    }).success,
    false,
  );

  const statusDto = WebVaultAutofillStatusDtoSchema.parse({
    leaseId: 'lease_1',
    itemId: 'vault_login_1',
    origin: 'https://portal.example.com',
    status: 'uncertain',
    totpUsed: true,
    scriptFrozen: true,
    reason: 'Network disconnect after submit; blocked against automatic replay',
    updatedAt: createdAt,
  });
  assert.equal(statusDto.status, 'uncertain');
  assert.equal(isWebVaultAutofillReplayBlocked('running'), true);
  assert.equal(isWebVaultAutofillReplayBlocked('uncertain'), true);
  assert.equal(isWebVaultAutofillReplayBlocked('blocked_tainted'), true);
  assert.equal(isWebVaultAutofillReplayBlocked('submitted'), false);
  assert.equal(isWebVaultAutofillReplayBlocked('needs_human'), false);
});

// ---------------------------------------------------------------------------
// 3. Trust & Budget Contracts
// ---------------------------------------------------------------------------

test('trust-and-budget-contracts: TrustAskReason, WaitingOnYouDecisionCard, and CallerIntent replay guard', () => {
  assert.equal(TRUST_ASK_REASONS.length, 12);
  for (const reason of TRUST_ASK_REASONS) {
    assert.equal(TrustAskReasonSchema.parse(reason), reason);
    assert.equal(isTrustAskReason(reason), true);
  }
  assert.equal(isTrustAskReason('auto_allow'), false);

  assert.deepEqual([...WAITING_ON_YOU_ACTION_KINDS], ['approve', 'deny', 'open_viewport', 'continue']);
  for (const action of WAITING_ON_YOU_ACTION_KINDS) {
    assert.equal(WaitingOnYouActionKindSchema.parse(action), action);
  }

  assert.deepEqual([...CALLER_INTENT_OUTCOMES], ['in_flight', 'returned', 'unknown', 'not_executed']);
  for (const outcome of CALLER_INTENT_OUTCOMES) {
    assert.equal(CallerIntentOutcomeSchema.parse(outcome), outcome);
    assert.equal(isCallerIntentOutcome(outcome), true);
  }
  assert.equal(isCallerIntentReplayBlocked('in_flight'), true);
  assert.equal(isCallerIntentReplayBlocked('unknown'), true);
  assert.equal(isCallerIntentReplayBlocked('returned'), false);
  assert.equal(isCallerIntentReplayBlocked('not_executed'), false);

  const card = WaitingOnYouDecisionCardDtoSchema.parse({
    cardId: 'card_1',
    sessionId: 'sess_main',
    reason: 'owner_purchase',
    title: 'Confirm subscription cancellation',
    summary: 'Cancel DesignPro monthly renewal ($29/mo) on billing.example.com.',
    actionPreview: 'POST https://billing.example.com/cancel (account: personal)',
    actions: ['approve', 'deny', 'open_viewport'],
    createdAt: 1_700_000_000_000,
    expiresAt: 1_700_001_800_000,
    budgetUsdSpent: 1.42,
  });
  assert.equal(card.sessionId, 'sess_main');

  // expiresAt <= createdAt or empty actions must fail
  assert.equal(
    WaitingOnYouDecisionCardDtoSchema.safeParse({
      ...card,
      expiresAt: card.createdAt,
    }).success,
    false,
  );
  assert.equal(
    WaitingOnYouDecisionCardDtoSchema.safeParse({
      ...card,
      actions: [],
    }).success,
    false,
  );

  const decision = WaitingOnYouDecisionResponseDtoSchema.parse({
    cardId: 'card_1',
    sessionId: 'sess_main',
    action: 'approve',
    decidedAt: 1_700_000_005_000,
  });
  assert.equal(decision.action, 'approve');

  const unknownPrompt = CallerIntentUnknownPromptDtoSchema.parse({
    intentUuid: 'intent_abc',
    sessionId: 'sess_main',
    target: 'smtp:mail.example.com',
    actionName: 'send_email',
    canonicalArgsSha256: 'a'.repeat(64),
    outcome: 'unknown',
    summary: 'Connection dropped after SMTP DATA; verify whether email was delivered before retrying.',
    createdAt: 1_700_000_000_000,
    detectedAt: 1_700_000_010_000,
  });
  assert.equal(unknownPrompt.outcome, 'unknown');
  assert.equal(
    CallerIntentUnknownPromptDtoSchema.safeParse({
      ...unknownPrompt,
      outcome: 'returned',
    }).success,
    false,
  );
});

test('trust-and-budget-contracts: 3-tier USD SpendBudgetStatus defaults, remaining balance, and monotonic tightening', () => {
  assert.equal(DEFAULT_MONTHLY_SPEND_LIMIT_USD, 200);
  assert.equal(DEFAULT_TASK_CHECKPOINT_USD, 5);
  assert.equal(DEFAULT_PROACTIVE_MONTHLY_LIMIT_USD, 5);

  const defaults = normalizeSpendBudgetStatus(null);
  assert.deepEqual(defaults, DEFAULT_SPEND_BUDGET_STATUS);
  assert.equal(SpendBudgetStatusDtoSchema.safeParse(defaults).success, true);

  const status: SpendBudgetStatusDto = normalizeSpendBudgetStatus({
    monthlyLimitUsd: 200,
    monthlySpentUsd: 42.35,
    taskCheckpointUsd: 5,
    proactiveMonthlyLimitUsd: 5,
    proactiveSpentUsd: 1.25,
    proactiveReservedUsd: 0.75,
    updatedAt: 1_700_000_000_000,
  });
  assert.equal(getRemainingMonthlyBudgetUsd(status), 157.65);
  assert.equal(getRemainingProactiveBudgetUsd(status), 3);

  // Monotonic tightening: agent can only lower or hold limits, never raise
  assert.equal(
    canTightenSpendBudgetMonotonically(status, {
      monthlyLimitUsd: 100,
      taskCheckpointUsd: 3,
      proactiveMonthlyLimitUsd: 2.5,
    }),
    true,
  );
  assert.equal(canTightenSpendBudgetMonotonically(status, { monthlyLimitUsd: 200 }), true);
  assert.equal(canTightenSpendBudgetMonotonically(status, { monthlyLimitUsd: 201 }), false);
  assert.equal(canTightenSpendBudgetMonotonically(status, { taskCheckpointUsd: 6 }), false);
  assert.equal(canTightenSpendBudgetMonotonically(status, { proactiveMonthlyLimitUsd: 5.01 }), false);
  assert.equal(canTightenSpendBudgetMonotonically(status, { proactiveMonthlyLimitUsd: -1 }), false);
});

// ---------------------------------------------------------------------------
// 4. Watcher Contracts
// ---------------------------------------------------------------------------

test('watcher-contracts: ZeroTokenScriptWatcherSpec, probe receipt, DND window, and idle sleep', () => {
  assert.deepEqual([...WATCHER_KINDS], ['prompt_schedule', 'script_watcher']);
  assert.deepEqual([...PROACTIVE_DELIVERY_INTENTS], ['update', 'final', 'waiting_on_you']);
  for (const kind of WATCHER_KINDS) {
    assert.equal(WatcherKindSchema.parse(kind), kind);
    assert.equal(isWatcherKind(kind), true);
  }
  for (const intent of PROACTIVE_DELIVERY_INTENTS) {
    assert.equal(ProactiveDeliveryIntentSchema.parse(intent), intent);
    assert.equal(isProactiveDeliveryIntent(intent), true);
  }
  assert.equal(isWatcherKind('cron_raw'), false);
  assert.equal(isProactiveDeliveryIntent('spam'), false);

  const now = 1_700_000_000_000;
  const spec: ZeroTokenScriptWatcherSpecDto = normalizeZeroTokenScriptWatcherSpec(
    {
      id: 'watch_flight_tyo',
      name: 'Tokyo flight drop below $600',
      cron: '*/30 * * * *',
      script: 'return { changed: false, nextCursor: cursor };',
    },
    now,
  );
  assert.equal(spec.sleepAfterDays, DEFAULT_WATCHER_SLEEP_AFTER_DAYS);
  assert.equal(spec.enabled, true);
  assert.equal(spec.urgent, false);
  assert.equal(spec.cursor, '');
  assert.equal(ZeroTokenScriptWatcherSpecDtoSchema.safeParse(spec).success, true);

  // Enforce <= 80 lines cap on watcher probe script
  const tooLongScript = Array.from({ length: MAX_WATCHER_SCRIPT_LINES + 1 }, () => 'const x = 1;').join('\n');
  assert.equal(countWatcherScriptLines(tooLongScript), MAX_WATCHER_SCRIPT_LINES + 1);
  assert.equal(
    ZeroTokenScriptWatcherSpecDtoSchema.safeParse({ ...spec, script: tooLongScript }).success,
    false,
  );

  // Idle sleep check after 14 days
  const fourteenDaysMs = DEFAULT_WATCHER_SLEEP_AFTER_DAYS * 24 * 60 * 60 * 1000;
  assert.equal(isWatcherIdleAsleep(spec, now + fourteenDaysMs - 1), false);
  assert.equal(isWatcherIdleAsleep(spec, now + fourteenDaysMs), true);

  const receipt = WatcherProbeReceiptDtoSchema.parse({
    changed: true,
    nextCursor: 'etag:abc123',
    summary: 'Price dropped from $740 to $580',
  });
  assert.equal(receipt.changed, true);

  // DND quiet-hours defaults (22:00 - 08:00) and edge cases
  assert.equal(DEFAULT_PROACTIVE_DND_START_HOUR, 22);
  assert.equal(DEFAULT_PROACTIVE_DND_END_HOUR, 8);
  assert.deepEqual(normalizeProactiveDndConfig(null), DEFAULT_PROACTIVE_DND_CONFIG);
  assert.equal(ProactiveDndConfigDtoSchema.safeParse(DEFAULT_PROACTIVE_DND_CONFIG).success, true);

  assert.equal(isHourInProactiveDndWindow(22, DEFAULT_PROACTIVE_DND_CONFIG), true);
  assert.equal(isHourInProactiveDndWindow(23, DEFAULT_PROACTIVE_DND_CONFIG), true);
  assert.equal(isHourInProactiveDndWindow(0, DEFAULT_PROACTIVE_DND_CONFIG), true);
  assert.equal(isHourInProactiveDndWindow(7, DEFAULT_PROACTIVE_DND_CONFIG), true);
  assert.equal(isHourInProactiveDndWindow(8, DEFAULT_PROACTIVE_DND_CONFIG), false);
  assert.equal(isHourInProactiveDndWindow(14, DEFAULT_PROACTIVE_DND_CONFIG), false);
  assert.equal(
    isHourInProactiveDndWindow(23, { enabled: false, startHour: 22, endHour: 8 }),
    false,
  );
  assert.equal(
    isHourInProactiveDndWindow(14, { enabled: true, startHour: 13, endHour: 15, timezone: 'Asia/Tokyo' }),
    true,
  );
  assert.equal(
    isHourInProactiveDndWindow(15, { enabled: true, startHour: 13, endHour: 15 }),
    false,
  );
});

// ---------------------------------------------------------------------------
// 5. Native Fusion Polish Contracts
// ---------------------------------------------------------------------------

test('native-fusion: polish bridge methods, immediate bounds flag, and native drop payload normalization', () => {
  const bounds: FusionOrbBoundsPayload = {
    width: 420,
    height: 580,
    corner: 'bottom-right',
    immediate: true,
  };
  assert.equal(bounds.immediate, true);

  const dragEvent: FusionNativeDragPayload = { active: true };
  assert.equal(dragEvent.active, true);

  // Verify FusionNativeBridge includes focusOrbComposer, blurOrbComposer, and optional polish hooks
  let focused = false;
  let wakeWord = false;
  const bridge: FusionNativeBridge = {
    enabled: true,
    corner: 'bottom-right',
    setOrbBounds: () => {},
    setCorner: () => {},
    openWindow: () => {},
    updateWindowState: () => {},
    closeOrHideWindow: () => {},
    togglePanel: () => {},
    hidePanel: () => {},
    openSettingsWindow: () => {},
    hideOrbToStandby: () => {},
    showOrbContextMenu: () => {},
    openClassicDesktop: () => {},
    focusOrbComposer: () => {
      focused = true;
    },
    blurOrbComposer: () => {
      focused = false;
    },
    setWakeWordEnabled: (enabled) => {
      wakeWord = enabled;
    },
    setVoiceActive: () => {},
    startOrbCornerDrag: () => {},
  };
  bridge.focusOrbComposer();
  assert.equal(focused, true);
  bridge.blurOrbComposer();
  assert.equal(focused, false);
  bridge.setWakeWordEnabled?.(true);
  assert.equal(wakeWord, true);

  // Normalize native drop payloads
  assert.equal(normalizeFusionNativeDropPayload(null), null);
  assert.equal(normalizeFusionNativeDropPayload({ files: [], urls: [], text: '   ' }), null);

  const normalized: FusionNativeDropPayload | null = normalizeFusionNativeDropPayload({
    files: [
      { path: ' /tmp/invoice.pdf ', name: ' invoice.pdf ', size: 12345.9, mimeType: 'application/pdf' },
      { path: '', name: 'missing-path.txt' },
      { path: '/tmp/ok.png', name: 'ok.png', base64: 'iVBORw==' },
    ],
    urls: [' https://example.com/flight ', 'javascript:alert(1)', ''],
    text: '  Check this receipt  ',
  });
  assert.deepEqual(normalized, {
    files: [
      { path: '/tmp/invoice.pdf', name: 'invoice.pdf', size: 12345, mimeType: 'application/pdf' },
      { path: '/tmp/ok.png', name: 'ok.png', base64: 'iVBORw==' },
    ],
    urls: ['https://example.com/flight'],
    text: 'Check this receipt',
  });
});
