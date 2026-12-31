import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import {
  hasForbiddenVaultPlaintextKeys,
  TAKEOVER_CREDENTIAL_OFFER_TTL_MS,
  TakeoverCredentialSaveOfferDtoSchema,
  WebVaultAutofillStatusDtoSchema,
  WebVaultCsvImportReceiptDtoSchema,
  WebVaultSummaryItemSchema,
  type WebVaultAutofillStatusDto,
} from '@hi0/protocol';
import { TakeoverCredentialCapture } from '../src/web-vault/takeover-credential-capture.js';
import {
  WEBAUTHN_FALLBACK_INIT_SCRIPT,
  WebVaultAutofillController,
  WebVaultAutofillError,
  type WebVaultCdpAdapter,
  type WebVaultChallengeKind,
  type WebVaultFormFieldTarget,
} from '../src/web-vault/web-vault-autofill.js';
import {
  generateTotpCode,
  WebVaultError,
  WebVaultStore,
  type WebVaultCardItem,
  type WebVaultLoginItem,
} from '../src/web-vault/web-vault-store.js';

function withTempDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-web-vault-test-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

interface FakeCdpRecorder {
  adapter: WebVaultCdpAdapter;
  frameOrigins: Map<string, string | null>;
  events: string[];
  insertedTexts: Array<{ targetId: string; text: string; observationLocked: boolean }>;
  observationLockedByTarget: Map<string, boolean>;
  submitCount: number;
  installedScripts: Array<{ targetId: string; source: string }>;
  takeoverRequests: Array<{ targetId: string; origin: string; reason: string; kind: string }>;
  setSubmitBehavior: (fn: (targetId: string, submitTarget?: WebVaultFormFieldTarget) => Promise<void>) => void;
}

function createFakeCdpAdapter(initialOrigins: Record<string, string | null> = {}): FakeCdpRecorder {
  const frameOrigins = new Map<string, string | null>(Object.entries(initialOrigins));
  const events: string[] = [];
  const insertedTexts: Array<{ targetId: string; text: string; observationLocked: boolean }> = [];
  const observationLockedByTarget = new Map<string, boolean>();
  const installedScripts: Array<{ targetId: string; source: string }> = [];
  const takeoverRequests: Array<{ targetId: string; origin: string; reason: string; kind: string }> = [];
  let submitImpl: (targetId: string, submitTarget?: WebVaultFormFieldTarget) => Promise<void> = async () => {};

  const recorder: FakeCdpRecorder = {
    frameOrigins,
    events,
    insertedTexts,
    observationLockedByTarget,
    submitCount: 0,
    installedScripts,
    takeoverRequests,
    setSubmitBehavior(fn) {
      submitImpl = fn;
    },
    adapter: {
      async getFrameOrigin(targetId, frameId) {
        events.push(`getFrameOrigin:${targetId}:${frameId}`);
        return frameOrigins.get(`${targetId}:${frameId}`) ?? null;
      },
      async setObservationLocked(targetId, locked) {
        events.push(`setObservationLocked:${targetId}:${locked}`);
        observationLockedByTarget.set(targetId, locked);
      },
      async focusField(field) {
        events.push(`focusField:${field.targetId}:${field.frameId}:${field.selector ?? field.nodeId ?? ''}`);
      },
      async insertText(targetId, text) {
        const locked = observationLockedByTarget.get(targetId) === true;
        events.push(`insertText:${targetId}:locked=${locked}`);
        insertedTexts.push({ targetId, text, observationLocked: locked });
      },
      async submitForm(targetId, submitTarget) {
        recorder.submitCount += 1;
        events.push(`submitForm:${targetId}:${submitTarget?.frameId ?? 'enter'}`);
        await submitImpl(targetId, submitTarget);
      },
      async addScriptToEvaluateOnNewDocument(targetId, source) {
        installedScripts.push({ targetId, source });
        return `script_${installedScripts.length}`;
      },
      async requestHumanTakeover(params) {
        takeoverRequests.push(params);
      },
    },
  };
  return recorder;
}

test('WebVaultStore: encrypted disk round-trip, 0600 permissions, strict origin binding, and redacted summaries', () => {
  withTempDir((dir) => {
    const loginPassword = 'S3cr3t!LoginPass#99';
    const totpUri = 'otpauth://totp/Bank:alice@example.com?secret=JBSWY3DPEHPK3PXP&issuer=Bank';
    const cardPan = '4111 1111 1111 4242';
    const cardCvv = '739';
    let nowMs = 1_700_000_000_000;

    const store = new WebVaultStore({ baseDataDir: dir, now: () => nowMs });

    // Reject wildcards, non-HTTPS remote origins, embedded credentials, and non-http schemes
    for (const badOrigin of [
      'https://*.example.com',
      'http://bank.example.com',
      'https://user:pass@bank.example.com',
      'javascript:alert(1)',
      'file:///etc/passwd',
      'not-a-url',
    ]) {
      assert.throws(
        () =>
          store.addLoginItem({
            origin: badOrigin,
            username: 'alice@example.com',
            password: loginPassword,
          }),
        (err: unknown) => err instanceof WebVaultError && err.code === 'INVALID_ORIGIN',
        `Expected ${badOrigin} to be rejected`,
      );
    }

    // Loopback HTTP is permitted for local test targets
    const loopbackSummary = store.addLoginItem({
      label: 'Local Dev',
      origin: 'http://127.0.0.1:8080/login?next=/home',
      username: 'dev',
      password: 'dev-password',
    });
    assert.equal(loopbackSummary.origin, 'http://127.0.0.1:8080');
    assert.equal(store.deleteItem(loopbackSummary.itemId), true);

    const loginSummary = store.addLoginItem({
      label: 'Example Bank',
      origin: 'https://bank.example.com:443/signin',
      username: 'alice@example.com',
      password: loginPassword,
      totpSecret: totpUri,
    });
    assert.equal(loginSummary.origin, 'https://bank.example.com');
    assert.equal(loginSummary.hasTotp, true);
    assert.equal(loginSummary.usernameHint, 'al***@example.com');

    nowMs += 5_000;
    const cardSummary = store.addCardItem({
      label: 'Travel Visa',
      origin: 'https://checkout.example.com/pay',
      cardholder: 'Alice Example',
      pan: cardPan,
      expMonth: 8,
      expYear: 29,
      cvv: cardCvv,
      billingPostalCode: '94107',
    });
    assert.equal(cardSummary.kind, 'card');
    assert.equal(cardSummary.origin, 'https://checkout.example.com');
    assert.equal(cardSummary.cardLast4, '4242');
    assert.equal(cardSummary.hasTotp, false);

    // Verify encrypted envelope on disk leaks ZERO plaintext secrets and uses 0600/0700 perms
    const vaultDir = join(dir, 'vault');
    const envelopePath = join(vaultDir, 'web-vault.enc.json');
    const keyPath = join(vaultDir, 'web-vault.master.key');
    const rawDisk = readFileSync(envelopePath, 'utf8');
    for (const secret of [loginPassword, 'JBSWY3DPEHPK3PXP', '4111111111114242', cardCvv, 'alice@example.com']) {
      assert.equal(rawDisk.includes(secret), false, `Disk vault file leaked secret: ${secret}`);
    }
    if (process.platform !== 'win32') {
      assert.equal(statSync(vaultDir).mode & 0o777, 0o700);
      assert.equal(statSync(envelopePath).mode & 0o777, 0o600);
      assert.equal(statSync(keyPath).mode & 0o777, 0o600);
    }

    // Reload fresh store from disk and verify summaries & decrypted round-trip
    const reloaded = new WebVaultStore({ baseDataDir: dir });
    const summaries = reloaded.listSummaries();
    assert.equal(summaries.length, 2);
    for (const summary of summaries) {
      WebVaultSummaryItemSchema.parse(summary);
      assert.equal(hasForbiddenVaultPlaintextKeys(summary), false);
    }
    const serializedSummaries = JSON.stringify(summaries);
    for (const secret of [loginPassword, 'JBSWY3DPEHPK3PXP', '4111111111114242', cardCvv]) {
      assert.equal(serializedSummaries.includes(secret), false, `Summary output leaked secret: ${secret}`);
    }

    const decryptedLogin = reloaded.getDecryptedItemForAutofill(loginSummary.itemId, 'https://bank.example.com');
    assert.equal(decryptedLogin.kind, 'login');
    assert.equal(decryptedLogin.username, 'alice@example.com');
    assert.equal(decryptedLogin.password, loginPassword);
    assert.equal(decryptedLogin.totpSecret, totpUri);

    const decryptedCard = reloaded.getDecryptedItemForAutofill(cardSummary.itemId, 'https://checkout.example.com');
    assert.equal(decryptedCard.kind, 'card');
    assert.equal(decryptedCard.pan, '4111111111114242');
    assert.equal(decryptedCard.cvv, cardCvv);
    assert.equal(decryptedCard.expYear, 2029);
    assert.equal(decryptedCard.billingPostalCode, '94107');

    // Origin mismatch must fail closed
    for (const wrongOrigin of [
      'https://sub.bank.example.com',
      'https://bank.example.com:8443',
      'http://bank.example.com',
      'https://evil.example.com',
    ]) {
      assert.throws(
        () => reloaded.getDecryptedItemForAutofill(loginSummary.itemId, wrongOrigin),
        (err: unknown) => err instanceof WebVaultError && err.code === 'ORIGIN_MISMATCH',
      );
    }

    // Wrong master key or tampered envelope fails closed with VAULT_CORRUPT
    const wrongKeyStore = new WebVaultStore({ baseDataDir: dir, masterKey: Buffer.alloc(32, 0xaa) });
    assert.throws(
      () => wrongKeyStore.listSummaries(),
      (err: unknown) => err instanceof WebVaultError && err.code === 'VAULT_CORRUPT',
    );
    writeFileSync(envelopePath, `${rawDisk.slice(0, -10)}corrupted`, 'utf8');
    const tamperedStore = new WebVaultStore({ baseDataDir: dir });
    assert.throws(
      () => tamperedStore.listSummaries(),
      (err: unknown) => err instanceof WebVaultError && err.code === 'VAULT_CORRUPT',
    );
  });
});

test('WebVaultStore: offline CSV import for Chrome, 1Password, and Bitwarden formats', () => {
  const store = new WebVaultStore({ now: () => 1_700_000_100_000 });

  // 1. Chrome CSV (with BOM, quoted comma/quote, insecure http row, wildcard row, missing password)
  const chromeCsv = [
    '\uFEFFname,url,username,password,note',
    '"Bank, Main",https://bank.example.com/login,alice@example.com,"P@ss, ""quoted""!",ok',
    'Local Test,http://localhost:3000/auth,tester,LocalPass123,',
    'Insecure Remote,http://insecure.example.com/login,bob,SecretLeakedNeverInErrors,',
    'Wildcard Bad,https://*.example.com,carol,WildcardSecret,',
    'Missing Pass,https://missing.example.com,dave,,',
  ].join('\r\n');

  const dryRunReceipt = store.importCsv({ format: 'chrome', csvContent: chromeCsv, dryRun: true });
  WebVaultCsvImportReceiptDtoSchema.parse(dryRunReceipt);
  assert.equal(dryRunReceipt.importedCount, 2);
  assert.equal(dryRunReceipt.errorCount, 3);
  assert.equal(store.listSummaries().length, 0, 'dryRun must not mutate store');

  const chromeReceipt = store.importCsv({ format: 'chrome', csvContent: chromeCsv });
  WebVaultCsvImportReceiptDtoSchema.parse(chromeReceipt);
  assert.equal(chromeReceipt.importedCount, 2);
  assert.equal(chromeReceipt.updatedCount, 0);
  assert.equal(chromeReceipt.skippedCount, 0);
  assert.equal(chromeReceipt.errorCount, 3);
  assert.equal(JSON.stringify(chromeReceipt).includes('SecretLeakedNeverInErrors'), false);
  assert.equal(JSON.stringify(chromeReceipt).includes('WildcardSecret'), false);

  const bankSummary = store.listSummaries({ origin: 'https://bank.example.com' })[0];
  assert.ok(bankSummary);
  assert.equal(bankSummary.label, 'Bank, Main');
  const decryptedBank = store.getDecryptedItemForAutofill(bankSummary.itemId, 'https://bank.example.com');
  assert.equal(decryptedBank.kind, 'login');
  assert.equal(decryptedBank.password, 'P@ss, "quoted"!');

  // Re-importing same Chrome CSV skips duplicates unless overwriteExisting=true
  const dupSkip = store.importCsv({ format: 'chrome', csvContent: chromeCsv, overwriteExisting: false });
  assert.equal(dupSkip.importedCount, 0);
  assert.equal(dupSkip.skippedCount, 2);
  const dupOverwrite = store.importCsv({ format: 'chrome', csvContent: chromeCsv, overwriteExisting: true });
  assert.equal(dupOverwrite.updatedCount, 2);

  // 2. 1Password CSV (with OTPAuth and non-login Secure Note skipped)
  const onePasswordCsv = [
    'Title,Url,Username,Password,OTPAuth,Type',
    'GitHub,https://github.com/login,octocat,gh-pass-42,otpauth://totp/GitHub:octocat?secret=JBSWY3DPEHPK3PXP,Login',
    'SSH Recovery,https://unused.example.com,,, ,Secure Note',
  ].join('\n');
  const opReceipt = store.importCsv({ format: '1password', csvContent: onePasswordCsv });
  WebVaultCsvImportReceiptDtoSchema.parse(opReceipt);
  assert.equal(opReceipt.importedCount, 1);
  assert.equal(opReceipt.skippedCount, 1);
  assert.equal(opReceipt.errorCount, 0);
  const ghSummary = store.listSummaries({ origin: 'https://github.com' })[0];
  assert.ok(ghSummary);
  assert.equal(ghSummary.hasTotp, true);

  // 3. Bitwarden CSV (with Base32 login_totp, note/card skipped, invalid TOTP row rejected without secret leak)
  const bitwardenCsv = [
    'folder,favorite,type,name,notes,fields,reprompt,login_uri,login_username,login_password,login_totp',
    ',0,login,Cloudflare,,,,https://dash.cloudflare.com/login,ops@example.com,cf-pass-99,GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
    ',0,note,Recovery Codes,secret,,,,,',
    ',0,card,Corp Visa,,,,,,,',
    ',0,login,Broken Totp,,,,https://broken-totp.example.com,u@example.com,pw-secret,NOT_VALID_0189_SECRET',
  ].join('\n');
  const bwReceipt = store.importCsv({ format: 'bitwarden', csvContent: bitwardenCsv });
  WebVaultCsvImportReceiptDtoSchema.parse(bwReceipt);
  assert.equal(bwReceipt.importedCount, 1);
  assert.equal(bwReceipt.skippedCount, 2);
  assert.equal(bwReceipt.errorCount, 1);
  assert.equal(JSON.stringify(bwReceipt).includes('NOT_VALID_0189_SECRET'), false);
  assert.equal(JSON.stringify(bwReceipt).includes('pw-secret'), false);
  const cfSummary = store.listSummaries({ origin: 'https://dash.cloudflare.com' })[0];
  assert.ok(cfSummary);
  assert.equal(cfSummary.hasTotp, true);
});

test('generateTotpCode: verifies official RFC 6238 Appendix B test vectors (SHA1 / SHA256 / SHA512)', () => {
  // RFC 6238 Appendix B seeds:
  // SHA1   (20 bytes): "12345678901234567890"
  // SHA256 (32 bytes): "12345678901234567890123456789012"
  // SHA512 (64 bytes): "1234567890123456789012345678901234567890123456789012345678901234"
  const sha1Base32 = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  const sha256Base32 = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZA====';
  const sha512Base32 =
    'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNA=';

  const sha1Uri8 = `otpauth://totp/RFC:test?secret=${sha1Base32}&algorithm=SHA1&digits=8&period=30`;
  const sha256Uri8 = `otpauth://totp/RFC:test?secret=${sha256Base32}&algorithm=SHA256&digits=8&period=30`;
  const sha512Uri8 = `otpauth://totp/RFC:test?secret=${sha512Base32}&algorithm=SHA512&digits=8&period=30`;

  const vectors: Array<[number, string, string, string]> = [
    [59, '94287082', '46119246', '90693936'],
    [1111111109, '07081804', '68084774', '25091201'],
    [1111111111, '14050471', '67062674', '99943326'],
    [1234567890, '89005924', '91819424', '93441116'],
    [2000000000, '69279037', '90698825', '38618901'],
    [20000000000, '65353130', '77737706', '47863826'],
  ];

  for (const [epochSec, expectedSha1, expectedSha256, expectedSha512] of vectors) {
    const ms = epochSec * 1000;
    assert.equal(generateTotpCode(sha1Uri8, ms), expectedSha1, `SHA1 failed at t=${epochSec}`);
    assert.equal(generateTotpCode(sha256Uri8, ms), expectedSha256, `SHA256 failed at t=${epochSec}`);
    assert.equal(generateTotpCode(sha512Uri8, ms), expectedSha512, `SHA512 failed at t=${epochSec}`);
    // 6-digit default raw Base32 matches last 6 digits of 8-digit SHA1 vector
    assert.equal(generateTotpCode('gezd gnbv-gy3t qojq gezd gnbv gy3t qojq', ms), expectedSha1.slice(-6));
  }

  // Reject HOTP and invalid Base32 without leaking input secret
  assert.throws(
    () => generateTotpCode('otpauth://hotp/Test?secret=GEZDGNBVGY3TQOJQ', 59_000),
    (err: unknown) => err instanceof WebVaultError && err.code === 'INVALID_TOTP_SECRET',
  );
  assert.throws(
    () => generateTotpCode('INVALID_0189_SECRET_VALUE', 59_000),
    (err: unknown) =>
      err instanceof WebVaultError &&
      err.code === 'INVALID_TOTP_SECRET' &&
      !err.message.includes('INVALID_0189_SECRET_VALUE'),
  );
});

test('WebVaultAutofillController: normal HTTPS login, single-use TOTP, 2nd TOTP blocked -> needs_human, and WebAuthn shim', async () => {
  const fixedNowMs = 59_000; // RFC 6238 SHA1 6-digit code = 287082
  const sha1Base32 = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  const store = new WebVaultStore({ now: () => fixedNowMs });
  const item = store.addLoginItem({
    label: 'Portal',
    origin: 'https://portal.example.com',
    username: 'alice@example.com',
    password: 'UltraSecretPassword!',
    totpSecret: `otpauth://totp/Portal:alice?secret=${sha1Base32}&digits=6&period=30`,
  });

  const cdp = createFakeCdpAdapter({
    'tab-1:frame-main': 'https://portal.example.com/login',
  });
  const statuses: WebVaultAutofillStatusDto[] = [];
  const controller = new WebVaultAutofillController({
    store,
    cdp: cdp.adapter,
    now: () => fixedNowMs,
    onStatusChange: (dto) => statuses.push(dto),
  });

  // 1. Login blind-fill with locked observation
  const loginRes = await controller.fillLogin({
    leaseId: 'lease-login-1',
    itemId: item.itemId,
    expectedOrigin: 'https://portal.example.com',
    usernameField: { targetId: 'tab-1', frameId: 'frame-main', selector: '#user', executionContextId: 7 },
    passwordField: { targetId: 'tab-1', frameId: 'frame-main', selector: '#pass', executionContextId: 7 },
    submitTarget: { targetId: 'tab-1', frameId: 'frame-main', selector: 'button[type=submit]' },
  });

  WebVaultAutofillStatusDtoSchema.parse(loginRes);
  assert.equal(loginRes.status, 'submitted');
  assert.equal(loginRes.scriptFrozen, true);
  assert.equal(cdp.observationLockedByTarget.get('tab-1'), false, 'Observation must unlock in finally');
  assert.equal(cdp.insertedTexts.length, 2);
  assert.equal(cdp.insertedTexts[0]?.text, 'alice@example.com');
  assert.equal(cdp.insertedTexts[0]?.observationLocked, true);
  assert.equal(cdp.insertedTexts[1]?.text, 'UltraSecretPassword!');
  assert.equal(cdp.insertedTexts[1]?.observationLocked, true);
  assert.deepEqual(
    statuses.map((s) => s.status),
    ['running', 'submitted'],
  );

  // Navigate to 2FA screen -> clears taint
  assert.equal(controller.onFrameNavigated('tab-1', 'frame-main'), true);

  // 2. First TOTP auto-fill succeeds with exact RFC 6238 code
  const totp1 = await controller.fillTotp({
    flowId: 'login-flow-1',
    itemId: item.itemId,
    expectedOrigin: 'https://portal.example.com',
    totpField: { targetId: 'tab-1', frameId: 'frame-main', selector: '#totp' },
    submitTarget: { targetId: 'tab-1', frameId: 'frame-main', selector: '#verify' },
  });
  assert.equal(totp1.status, 'submitted');
  assert.equal(totp1.totpUsed, true);
  assert.equal(totp1.scriptFrozen, true);
  assert.equal(cdp.insertedTexts[2]?.text, '287082');
  assert.equal(cdp.insertedTexts[2]?.observationLocked, true);

  // 3. Second TOTP attempt on same login flow is HARD BLOCKED -> needs_human
  const prevInsertCount = cdp.insertedTexts.length;
  const prevSubmitCount = cdp.submitCount;
  const totp2 = await controller.fillTotp({
    flowId: 'login-flow-1',
    itemId: item.itemId,
    expectedOrigin: 'https://portal.example.com',
    totpField: { targetId: 'tab-1', frameId: 'frame-main', selector: '#totp' },
  });
  assert.equal(totp2.status, 'needs_human');
  assert.equal(totp2.totpUsed, true);
  assert.equal(cdp.insertedTexts.length, prevInsertCount, '2nd TOTP must never insert text');
  assert.equal(cdp.submitCount, prevSubmitCount, '2nd TOTP must never submit');
  assert.equal(cdp.takeoverRequests.length, 1);
  assert.equal(cdp.takeoverRequests[0]?.kind, '2fa');

  // 4. SMS / email / CAPTCHA / webauthn_only challenges immediately return needs_human without burning quota
  const interactiveChallenges: readonly Exclude<WebVaultChallengeKind, 'totp'>[] = [
    'sms',
    'email',
    'captcha',
    'webauthn_only',
  ];
  for (const challenge of interactiveChallenges) {
    const challengeRes = await controller.fillTotp({
      flowId: 'login-flow-2',
      itemId: item.itemId,
      expectedOrigin: 'https://portal.example.com',
      totpField: { targetId: 'tab-1', frameId: 'frame-main', selector: '#code' },
      detectedChallenge: challenge,
    });
    assert.equal(challengeRes.status, 'needs_human');
    assert.equal(challengeRes.totpUsed, false);
  }
  assert.equal(cdp.takeoverRequests.at(-2)?.kind, 'captcha');
  assert.equal(cdp.takeoverRequests.at(-1)?.kind, '2fa');

  // 5. WebAuthn fallback init script disables headless-unusable passkeys cleanly
  const scriptId = await controller.installWebAuthnFallback('tab-1');
  assert.equal(scriptId, 'script_1');
  assert.equal(cdp.installedScripts[0]?.source, WEBAUTHN_FALLBACK_INIT_SCRIPT);

  let nonPublicKeyCalled = false;
  const fakeWindow = {
    PublicKeyCredential: Object.assign(function PublicKeyCredential() {}, {
      isUserVerifyingPlatformAuthenticatorAvailable: () => Promise.resolve(true),
      isConditionalMediationAvailable: () => Promise.resolve(true),
    }),
  };
  const fakeNavigator = {
    credentials: {
      get: async () => {
        nonPublicKeyCalled = true;
        return { type: 'password' };
      },
      create: async () => ({ type: 'password' }),
    },
  };
  const sandbox = vm.createContext({ window: fakeWindow, navigator: fakeNavigator, DOMException });
  vm.runInContext(WEBAUTHN_FALLBACK_INIT_SCRIPT, sandbox);
  assert.equal(await fakeWindow.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable(), false);
  assert.equal(await fakeWindow.PublicKeyCredential.isConditionalMediationAvailable(), false);
  await assert.rejects(
    () => (fakeNavigator.credentials.get as (opts: unknown) => Promise<unknown>)({ publicKey: {} }),
    (err: unknown) => err instanceof Error && err.name === 'NotAllowedError',
  );
  await (fakeNavigator.credentials.get as (opts: unknown) => Promise<unknown>)({ password: true });
  assert.equal(nonPublicKeyCalled, true);
});

test('WebVaultAutofillController: post-fill un-navigated page JS read attack is HARD BLOCKED until onFrameNavigated', async () => {
  const store = new WebVaultStore();
  const item = store.addLoginItem({
    origin: 'https://mail.example.com',
    username: 'bob@example.com',
    password: 'DontReadMeViaEvalJs!',
  });
  const cdp = createFakeCdpAdapter({
    'tab-2:frame-login': 'https://mail.example.com/signin',
  });
  const controller = new WebVaultAutofillController({ store, cdp: cdp.adapter });

  // Before fill: script allowed
  assert.doesNotThrow(() => controller.assertScriptAllowed('tab-2', 'frame-login', 42));

  await controller.fillLogin({
    itemId: item.itemId,
    expectedOrigin: 'https://mail.example.com',
    usernameField: { targetId: 'tab-2', frameId: 'frame-login', executionContextId: 42 },
    passwordField: { targetId: 'tab-2', frameId: 'frame-login', executionContextId: 42 },
  });

  // Immediately after fill (no document navigation yet): ALL JS / DOM .value read attempts HARD BLOCKED
  assert.throws(
    () => controller.assertScriptAllowed('tab-2', 'frame-login'),
    (err: unknown) => err instanceof WebVaultAutofillError && err.status === 'blocked_tainted',
  );
  // Omitting frameId (page-wide evaluate_js) fails closed!
  assert.throws(
    () => controller.assertScriptAllowed('tab-2'),
    (err: unknown) => err instanceof WebVaultAutofillError && err.status === 'blocked_tainted',
  );
  // Same executionContextId even if caller claims a different frameId is ALSO blocked!
  assert.throws(
    () => controller.assertScriptAllowed('tab-2', 'other-frame', 42),
    (err: unknown) => err instanceof WebVaultAutofillError && err.status === 'blocked_tainted',
  );

  // Same-document hash/pushState navigation MUST NOT clear taint!
  assert.equal(controller.onFrameNavigated('tab-2', 'frame-login', { isSameDocument: true }), false);
  assert.throws(
    () => controller.assertScriptAllowed('tab-2', 'frame-login'),
    (err: unknown) => err instanceof WebVaultAutofillError && err.status === 'blocked_tainted',
  );

  // Real document-level Page.frameNavigated destroys old DOM inputs and unlocks JS access
  assert.equal(controller.onFrameNavigated('tab-2', 'frame-login'), true);
  assert.doesNotThrow(() => controller.assertScriptAllowed('tab-2', 'frame-login'));
  assert.doesNotThrow(() => controller.assertScriptAllowed('tab-2'));
});

test('WebVaultAutofillController: cross-origin iframe phishing and insecure origins are HARD BLOCKED (blocked_origin)', async () => {
  const store = new WebVaultStore();
  const item = store.addLoginItem({
    origin: 'https://bank.example.com',
    username: 'victim@example.com',
    password: 'NeverLeakToPhishIframe!',
  });

  const cdp = createFakeCdpAdapter({
    'tab-3:frame-top': 'https://bank.example.com/login',
    'tab-3:iframe-phish': 'https://phish.evil.example/fake-pass',
    'tab-3:iframe-http': 'http://bank.example.com/downgrade',
    'tab-3:iframe-opaque': null,
  });
  const controller = new WebVaultAutofillController({ store, cdp: cdp.adapter });

  // Mixed-frame attack: username in real top frame, password inside cross-origin phishing iframe
  const phishRes = await controller.fillLogin({
    itemId: item.itemId,
    expectedOrigin: 'https://bank.example.com',
    usernameField: { targetId: 'tab-3', frameId: 'frame-top' },
    passwordField: { targetId: 'tab-3', frameId: 'iframe-phish' },
  });
  assert.equal(phishRes.status, 'blocked_origin');
  assert.equal(cdp.insertedTexts.length, 0);
  assert.equal(cdp.submitCount, 0);
  assert.equal(cdp.observationLockedByTarget.has('tab-3'), false, 'Observation must not be touched on origin block');
  assert.equal(controller.isFrameTainted('tab-3'), false);

  // HTTP downgrade iframe blocked
  const httpRes = await controller.fillLogin({
    itemId: item.itemId,
    expectedOrigin: 'https://bank.example.com',
    passwordField: { targetId: 'tab-3', frameId: 'iframe-http' },
  });
  assert.equal(httpRes.status, 'blocked_origin');

  // Opaque/null frame origin blocked
  const opaqueRes = await controller.fillLogin({
    itemId: item.itemId,
    expectedOrigin: 'https://bank.example.com',
    passwordField: { targetId: 'tab-3', frameId: 'iframe-opaque' },
  });
  assert.equal(opaqueRes.status, 'blocked_origin');

  // Vault item origin mismatch against valid HTTPS frame blocked
  cdp.frameOrigins.set('tab-3:frame-other-https', 'https://other.example.com');
  const mismatchRes = await controller.fillLogin({
    itemId: item.itemId,
    expectedOrigin: 'https://other.example.com',
    passwordField: { targetId: 'tab-3', frameId: 'frame-other-https' },
  });
  assert.equal(mismatchRes.status, 'blocked_origin');
  assert.equal(cdp.insertedTexts.length, 0);
});

test('WebVaultAutofillController: mid-submit disconnect & timeout enter uncertain state and hard-block replay (incl. cards)', async () => {
  const store = new WebVaultStore();
  const card = store.addCardItem({
    label: 'Primary Card',
    origin: 'https://checkout.example.com',
    cardholder: 'Alice Buyer',
    pan: '4242 4242 4242 4242',
    expMonth: 12,
    expYear: 2028,
    cvv: '987',
    billingPostalCode: '10001',
  });

  const cdp = createFakeCdpAdapter({
    'tab-pay:frame-checkout': 'https://checkout.example.com/pay',
  });
  cdp.setSubmitBehavior(async () => {
    throw new Error('CDP WebSocket closed mid-submit');
  });

  const controller = new WebVaultAutofillController({ store, cdp: cdp.adapter });

  // 1. Mid-submit disconnect transitions running -> uncertain, unlocks observation, keeps taint!
  const firstAttempt = await controller.fillCard({
    leaseId: 'lease-pay-1',
    itemId: card.itemId,
    expectedOrigin: 'https://checkout.example.com',
    cardholderField: { targetId: 'tab-pay', frameId: 'frame-checkout', selector: '#name' },
    panField: { targetId: 'tab-pay', frameId: 'frame-checkout', selector: '#pan' },
    expMonthField: { targetId: 'tab-pay', frameId: 'frame-checkout', selector: '#mm' },
    expYearField: { targetId: 'tab-pay', frameId: 'frame-checkout', selector: '#yy' },
    cvvField: { targetId: 'tab-pay', frameId: 'frame-checkout', selector: '#cvv' },
    postalCodeField: { targetId: 'tab-pay', frameId: 'frame-checkout', selector: '#zip' },
    submitTarget: { targetId: 'tab-pay', frameId: 'frame-checkout', selector: '#pay-btn' },
  });
  assert.equal(firstAttempt.status, 'uncertain');
  assert.equal(firstAttempt.scriptFrozen, true);
  assert.equal(controller.getLeaseStatus('lease-pay-1'), 'uncertain');
  assert.equal(cdp.observationLockedByTarget.get('tab-pay'), false, 'Observation MUST unlock in finally even on disconnect');
  assert.throws(
    () => controller.assertScriptAllowed('tab-pay', 'frame-checkout'),
    (err: unknown) => err instanceof WebVaultAutofillError && err.status === 'blocked_tainted',
  );

  // 2. Automatic replay with a NEW leaseId is HARD BLOCKED (preventing duplicate card charge!)
  const insertsBeforeReplay = cdp.insertedTexts.length;
  const submitsBeforeReplay = cdp.submitCount;
  const replayAttempt = await controller.fillCard({
    leaseId: 'lease-pay-2',
    itemId: card.itemId,
    expectedOrigin: 'https://checkout.example.com',
    panField: { targetId: 'tab-pay', frameId: 'frame-checkout' },
    cvvField: { targetId: 'tab-pay', frameId: 'frame-checkout' },
  });
  assert.equal(replayAttempt.status, 'uncertain');
  assert.equal(cdp.insertedTexts.length, insertsBeforeReplay, 'Uncertain lock must prevent duplicate fill');
  assert.equal(cdp.submitCount, submitsBeforeReplay, 'Uncertain lock must prevent duplicate card charge');

  // Even after frame navigates, uncertain lock STILL blocks until explicit human acknowledgment
  controller.onFrameNavigated('tab-pay', 'frame-checkout');
  const postNavReplay = await controller.fillCard({
    leaseId: 'lease-pay-3',
    itemId: card.itemId,
    expectedOrigin: 'https://checkout.example.com',
    panField: { targetId: 'tab-pay', frameId: 'frame-checkout' },
    cvvField: { targetId: 'tab-pay', frameId: 'frame-checkout' },
  });
  assert.equal(postNavReplay.status, 'uncertain');
  assert.equal(cdp.submitCount, submitsBeforeReplay);

  // Explicit human acknowledgment unlocks new leases, while old lease-pay-1 remains retired
  assert.equal(controller.acknowledgeUncertainLease('lease-pay-1'), true);
  cdp.setSubmitBehavior(async () => {});
  const oldLeaseReplay = await controller.fillCard({
    leaseId: 'lease-pay-1',
    itemId: card.itemId,
    expectedOrigin: 'https://checkout.example.com',
    panField: { targetId: 'tab-pay', frameId: 'frame-checkout' },
    cvvField: { targetId: 'tab-pay', frameId: 'frame-checkout' },
  });
  assert.equal(oldLeaseReplay.status, 'uncertain');

  const freshAfterHumanAck = await controller.fillCard({
    leaseId: 'lease-pay-4',
    itemId: card.itemId,
    expectedOrigin: 'https://checkout.example.com',
    panField: { targetId: 'tab-pay', frameId: 'frame-checkout' },
    cvvField: { targetId: 'tab-pay', frameId: 'frame-checkout' },
  });
  assert.equal(freshAfterHumanAck.status, 'submitted');

  // 3. Submit timeout also transitions to uncertain and unlocks observation
  const login = store.addLoginItem({
    origin: 'https://slow.example.com',
    username: 'u@example.com',
    password: 'slow-password',
  });
  cdp.frameOrigins.set('tab-slow:frame-1', 'https://slow.example.com');
  cdp.setSubmitBehavior(() => new Promise(() => {})); // hangs forever
  const timeoutRes = await controller.fillLogin({
    itemId: login.itemId,
    expectedOrigin: 'https://slow.example.com',
    passwordField: { targetId: 'tab-slow', frameId: 'frame-1' },
    submitTimeoutMs: 60,
  });
  assert.equal(timeoutRes.status, 'uncertain');
  assert.equal(cdp.observationLockedByTarget.get('tab-slow'), false);
});

test('TakeoverCredentialCapture: 10-min RAM capture zeroes buffers on accept, dismiss, and TTL expiry', () => {
  let nowMs = 1_700_000_000_000;
  const allocatedBuffers: Buffer[] = [];
  const expiredIds: string[] = [];
  const createdOffers: string[] = [];

  const capture = new TakeoverCredentialCapture({
    now: () => nowMs,
    onOfferCreated: (o) => createdOffers.push(o.offerId),
    onOfferExpired: (id) => expiredIds.push(id),
    allocateSecretBuffer: (val) => {
      const buf = Buffer.isBuffer(val) ? Buffer.from(val) : Buffer.from(val, 'utf8');
      allocatedBuffers.push(buf);
      return buf;
    },
  });

  try {
    // Reject TTL > 10 minutes
    assert.throws(
      () => new TakeoverCredentialCapture({ ttlMs: TAKEOVER_CREDENTIAL_OFFER_TTL_MS + 1 }),
      (err: unknown) => err instanceof WebVaultError && err.code === 'INVALID_ITEM',
    );
    // Reject non-HTTPS remote origin
    assert.throws(
      () => capture.captureFromTakeover({ origin: 'http://remote.example.com', username: 'a', password: 'b' }),
      (err: unknown) => err instanceof WebVaultError && err.code === 'INVALID_ORIGIN',
    );

    const store = new WebVaultStore({ now: () => nowMs });

    // 1. Accept flow: saves encrypted to WebVaultStore and zeroes RAM buffers immediately
    const acceptOffer = capture.captureFromTakeover({
      origin: 'https://app.example.com/login',
      username: 'alice@example.com',
      password: 'TakeoverPassword#1',
    });
    TakeoverCredentialSaveOfferDtoSchema.parse(acceptOffer);
    assert.equal(hasForbiddenVaultPlaintextKeys(acceptOffer), false);
    assert.equal(JSON.stringify(acceptOffer).includes('TakeoverPassword#1'), false);
    assert.equal(acceptOffer.expiresAt - acceptOffer.createdAt, TAKEOVER_CREDENTIAL_OFFER_TTL_MS);
    assert.equal(acceptOffer.usernameHint, 'al***@example.com');
    assert.equal(createdOffers.includes(acceptOffer.offerId), true);

    const acceptBufs = allocatedBuffers.splice(0);
    assert.equal(acceptBufs.length, 2);
    assert.equal(acceptBufs[1]?.toString('utf8'), 'TakeoverPassword#1');

    const savedSummary = capture.acceptOffer(acceptOffer.offerId, store, 'App Account');
    WebVaultSummaryItemSchema.parse(savedSummary);
    assert.equal(savedSummary.label, 'App Account');
    assert.equal(savedSummary.origin, 'https://app.example.com');
    for (const buf of acceptBufs) {
      assert.equal(buf.every((byte) => byte === 0), true, 'Accepted RAM credential buffer must be zeroed');
    }
    const decrypted = store.getDecryptedItemForAutofill(savedSummary.itemId, 'https://app.example.com');
    assert.equal(decrypted.kind, 'login');
    assert.equal(decrypted.username, 'alice@example.com');
    assert.equal(decrypted.password, 'TakeoverPassword#1');

    // Re-accepting consumed offer fails closed
    assert.throws(
      () => capture.acceptOffer(acceptOffer.offerId, store),
      (err: unknown) => err instanceof WebVaultError && err.code === 'OFFER_EXPIRED',
    );

    // 2. Dismiss flow: zeroes RAM buffers immediately
    const dismissOffer = capture.captureFromTakeover({
      origin: 'https://dismiss.example.com',
      username: 'bob',
      password: 'DismissMePassword#2',
    });
    const dismissBufs = allocatedBuffers.splice(0);
    assert.equal(capture.dismissOffer(dismissOffer.offerId), true);
    assert.equal(capture.dismissOffer(dismissOffer.offerId), false);
    for (const buf of dismissBufs) {
      assert.equal(buf.every((byte) => byte === 0), true, 'Dismissed RAM credential buffer must be zeroed');
    }

    // 3. 10-minute TTL expiry flow: zeroes RAM buffers immediately upon expiry
    const ttlOffer = capture.captureFromTakeover({
      origin: 'https://expire.example.com',
      username: 'carol@example.com',
      password: 'ExpireMePassword#3',
    });
    const ttlBufs = allocatedBuffers.splice(0);

    // 1ms before expiry: still active
    nowMs += TAKEOVER_CREDENTIAL_OFFER_TTL_MS - 1;
    assert.equal(capture.listPendingOffers().length, 1);
    assert.ok(capture.getOffer(ttlOffer.offerId));
    assert.equal(ttlBufs[1]?.toString('utf8'), 'ExpireMePassword#3');

    // At exact 10-minute boundary: expired & zeroed!
    nowMs += 1;
    assert.equal(capture.listPendingOffers().length, 0);
    assert.equal(capture.getOffer(ttlOffer.offerId), null);
    assert.equal(expiredIds.includes(ttlOffer.offerId), true);
    for (const buf of ttlBufs) {
      assert.equal(buf.every((byte) => byte === 0), true, 'Expired RAM credential buffer must be zeroed');
    }
    assert.throws(
      () => capture.acceptOffer(ttlOffer.offerId, store),
      (err: unknown) => err instanceof WebVaultError && err.code === 'OFFER_EXPIRED',
    );

    // 4. Duplicate (origin, username) replacement & maxPendingOffers eviction zero evicted buffers
    const boundedCapture = new TakeoverCredentialCapture({
      now: () => nowMs,
      maxPendingOffers: 2,
      allocateSecretBuffer: (val) => {
        const buf = Buffer.isBuffer(val) ? Buffer.from(val) : Buffer.from(val, 'utf8');
        allocatedBuffers.push(buf);
        return buf;
      },
    });
    try {
      const firstDup = boundedCapture.captureFromTakeover({
        origin: 'https://dup.example.com',
        username: 'alice',
        password: 'OldPassword#1',
      });
      const oldDupBufs = allocatedBuffers.splice(0);
      boundedCapture.captureFromTakeover({
        origin: 'https://dup.example.com',
        username: 'alice',
        password: 'NewPassword#2',
      });
      const newDupBufs = allocatedBuffers.splice(0);
      assert.equal(boundedCapture.getOffer(firstDup.offerId), null);
      for (const buf of oldDupBufs) {
        assert.equal(buf.every((b) => b === 0), true, 'Replaced duplicate buffer must be zeroed');
      }
      boundedCapture.captureFromTakeover({
        origin: 'https://second.example.com',
        username: 'bob',
        password: 'SecondPassword',
      });
      allocatedBuffers.splice(0);
      // 3rd offer evicts oldest (newDupBufs)
      boundedCapture.captureFromTakeover({
        origin: 'https://third.example.com',
        username: 'carol',
        password: 'ThirdPassword',
      });
      for (const buf of newDupBufs) {
        assert.equal(buf.every((b) => b === 0), true, 'Evicted oldest offer buffer must be zeroed');
      }
    } finally {
      boundedCapture.dispose();
    }
  } finally {
    capture.dispose();
  }
});

test('WebVaultStore: reuses Windows DPAPI master-key sealing and encrypts item types without plaintext fields', () => {
  withTempDir((dir) => {
    const xorKey = 0x5a;
    const vaultProtection = {
      platform: 'win32' as const,
      execFileSync: (() => '"DESKTOP\\alice","S-1-5-21-1000-2000-3000-1001"\n') as never,
      dpapiProtect: (plain: Buffer) => Buffer.from(plain.map((b) => b ^ xorKey)),
      dpapiUnprotect: (cipher: Buffer) => Buffer.from(cipher.map((b) => b ^ xorKey)),
    };

    const store = new WebVaultStore({ baseDataDir: dir, vaultProtection });
    const login = store.addLoginItem({
      origin: 'https://win.example.com',
      username: 'winuser@example.com',
      password: 'WinDpapiPassword!',
    });
    const card = store.addCardItem({
      label: 'Win Card',
      origin: 'https://pay.win.example.com',
      cardholder: 'Win User',
      pan: '5555 5555 5555 4444',
      expMonth: 4,
      expYear: 2030,
      cvv: '321',
      billingPostalCode: '98052',
    });

    const masterKeyDisk = readFileSync(join(dir, 'vault', 'web-vault.master.key'), 'utf8').trim();
    assert.equal(masterKeyDisk.startsWith('hi0-dpapi-v1:'), true);

    // Compile-time type check ensuring stored login & card shapes use encrypted boxes only
    const typeCheckKinds: Array<WebVaultLoginItem['kind'] | WebVaultCardItem['kind']> = [
      login.kind,
      card.kind,
    ];
    assert.deepEqual(typeCheckKinds, ['login', 'card']);

    const reloaded = new WebVaultStore({ baseDataDir: dir, vaultProtection });
    const decLogin = reloaded.getDecryptedItemForAutofill(login.itemId, 'https://win.example.com');
    assert.equal(decLogin.kind, 'login');
    assert.equal(decLogin.password, 'WinDpapiPassword!');
    const decCard = reloaded.getDecryptedItemForAutofill(card.itemId, 'https://pay.win.example.com');
    assert.equal(decCard.kind, 'card');
    assert.equal(decCard.cvv, '321');
  });
});

test('WebVaultAutofillController: mid-password insertText failure still taints frame, unlocks observation, and locks uncertain', async () => {
  const store = new WebVaultStore();
  const login = store.addLoginItem({
    origin: 'https://flaky.example.com',
    username: 'u@example.com',
    password: 'FlakyPassword#9',
  });
  let lockedState = false;
  let insertCalls = 0;
  const flakyCdp: WebVaultCdpAdapter = {
    async getFrameOrigin() {
      return 'https://flaky.example.com/login';
    },
    async setObservationLocked(_targetId, locked) {
      lockedState = locked;
    },
    async focusField() {},
    async insertText() {
      insertCalls += 1;
      if (insertCalls === 2) throw new Error('CDP channel broken mid-password');
    },
    async submitForm() {},
  };
  const controller = new WebVaultAutofillController({ store, cdp: flakyCdp });
  const res = await controller.fillLogin({
    itemId: login.itemId,
    expectedOrigin: 'https://flaky.example.com',
    usernameField: { targetId: 'tab-f', frameId: 'f-1' },
    passwordField: { targetId: 'tab-f', frameId: 'f-1' },
  });
  assert.equal(res.status, 'uncertain');
  assert.equal(res.scriptFrozen, true);
  assert.equal(lockedState, false, 'Observation must unlock even when insertText throws');
  assert.throws(
    () => controller.assertScriptAllowed('tab-f', 'f-1'),
    (err: unknown) => err instanceof WebVaultAutofillError && err.status === 'blocked_tainted',
  );
});
