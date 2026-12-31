import assert from 'node:assert/strict';
import { createCipheriv, generateKeyPairSync, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { PassThrough } from 'node:stream';
import { afterEach, describe, it } from 'node:test';
import {
  createConnectorSubsystem,
  GitHubAutonomyWorkflow,
  HostConnectorVault,
  TELEGRAM_SECRET_AAD,
} from '../src/connectors/index.js';
import type { WindowsVaultProtectionRuntime } from '../src/windows-vault-protection.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `hi0-cursor-sidecar-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

const TEST_RSA = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

const SAMPLE_XAPP = 'xapp-1-A0987654321-1760000000000-abcdef0123456789abcdef0123456789';
const SAMPLE_XOXB = ['xoxb', '123456789012', '987654321098', 'AbCdEfGhIjKlMnOpQrStUvWx'].join('-');
const SAMPLE_BOT_TOKEN = '7788990011:AAH_CursorSidecarSecretToken_0123456789abc';
const SAMPLE_WEBHOOK_SECRET = 'whsec_cursor_sidecar_secret_987654';

function seedConnectedVault(dataDir: string, masterKey: Buffer): HostConnectorVault {
  const vault = new HostConnectorVault({ dataDir, masterKey });
  vault.setGitHubConnection({
    appId: 424242,
    appSlug: 'hi0-agent',
    allowedRepos: ['acme/webapp'],
    autoTriageMentions: true,
    etagPollerEnabled: true,
    secrets: {
      pem: TEST_RSA.privateKey,
      webhookSecret: SAMPLE_WEBHOOK_SECRET,
    },
  });
  vault.setSlackConnection({
    identityLabel: '@Hi0',
    teamName: 'Acme',
    botUserId: 'U01TEST',
    allowedChannels: ['C01GENERAL'],
    secrets: {
      xappToken: SAMPLE_XAPP,
      xoxbToken: SAMPLE_XOXB,
    },
  });
  vault.setTelegramConnection({
    botId: 7788990011,
    botUsername: 'hi0_sidecar_bot',
    allowedChatIds: ['123456789'],
    secrets: { botToken: SAMPLE_BOT_TOKEN },
  });
  return vault;
}

describe('Connector poll cursor async sidecar', () => {
  it('coalesces a 20-update cursor burst with zero AES-256-GCM seals, at most one async write, <0.2ms main-thread block, and immediate in-memory consistency', async () => {
    const dataDir = makeTempDir('burst');
    const masterKey = randomBytes(32);
    const vault = seedConnectedVault(dataDir, masterKey);
    const paths = vault.getVaultPaths();
    assert.ok(paths.vaultFilePath && paths.cursorsFilePath);

    const vaultBefore = readFileSync(paths.vaultFilePath, 'utf8');

    // Count AES-256-GCM seals on this vault instance
    let sealCalls = 0;
    const origSealBox = (
      vault as unknown as { sealBox: (...args: unknown[]) => unknown }
    ).sealBox.bind(vault);
    (vault as unknown as { sealBox: (...args: unknown[]) => unknown }).sealBox = (
      ...args: unknown[]
    ) => {
      sealCalls += 1;
      return origSealBox(...args);
    };

    // Count async disk writes on the internal cursor store
    const cursorStore = (
      vault as unknown as {
        cursorStore: { writeSnapshotAsync: (snap: unknown) => Promise<void> };
      }
    ).cursorStore;
    let cursorWrites = 0;
    const origWriteSnapshotAsync = cursorStore.writeSnapshotAsync.bind(cursorStore);
    cursorStore.writeSnapshotAsync = async (snap: unknown) => {
      cursorWrites += 1;
      return origWriteSnapshotAsync(snap);
    };

    const runBurst = (baseOffset: number): number => {
      const t0 = performance.now();
      for (let i = 0; i < 20; i += 1) {
        if (i % 3 === 0) {
          vault.updateTelegramMetadata({ lastUpdateOffset: baseOffset + i + 1 });
        } else if (i % 3 === 1) {
          vault.updateGitHubMetadata({ lastEtag: `"etag-burst-${baseOffset + i}"` });
        } else {
          vault.recordProcessedGitHubMention(`mention:acme/webapp#1:${baseOffset + i}`);
        }
      }
      return performance.now() - t0;
    };

    // Warm up JIT, then measure coalescing and mean main-thread blocking time
    for (let w = 0; w < 5; w += 1) {
      runBurst(w * 20);
    }
    await vault.flushCursors();
    sealCalls = 0;
    cursorWrites = 0;

    // Single burst: verify coalescing into at most 1 async write after debounce
    runBurst(100);
    assert.equal(sealCalls, 0, '20-update cursor burst must perform zero AES-256-GCM seals');
    assert.equal(cursorWrites, 0, 'cursor write must be debounced, not synchronous');

    // Immediate in-memory consistency BEFORE flush
    const snap = vault.getPublicSnapshot();
    assert.equal(snap.telegram.lastUpdateOffset, 119);
    assert.equal(snap.github.lastEtag, '"etag-burst-119"');
    assert.equal(vault.hasProcessedGitHubMention('mention:acme/webapp#1:117'), true);

    // Wait for debounce timer (100ms) to settle naturally
    await new Promise((r) => setTimeout(r, 180));
    await vault.flushCursors();

    assert.equal(cursorWrites, 1, '20-update cursor burst must coalesce into 1 async write');
    assert.equal(sealCalls, 0, 'Still zero AES-256-GCM seals after async flush');

    const vaultAfter = readFileSync(paths.vaultFilePath, 'utf8');
    assert.equal(vaultAfter, vaultBefore, 'vault.enc.json must not be rewritten on cursor updates');

    // Verify cursors.json contains ZERO secrets
    const rawCursors = readFileSync(paths.cursorsFilePath, 'utf8');
    assert.equal(rawCursors.includes('PRIVATE KEY'), false);
    assert.equal(rawCursors.includes(SAMPLE_XAPP), false);
    assert.equal(rawCursors.includes(SAMPLE_XOXB), false);
    assert.equal(rawCursors.includes(SAMPLE_BOT_TOKEN), false);
    assert.equal(rawCursors.includes(SAMPLE_WEBHOOK_SECRET), false);

    // Measure mean main-thread blocking time across 20 warm bursts on Linux
    const samples: number[] = [];
    for (let run = 0; run < 20; run += 1) {
      samples.push(runBurst(200 + run * 20));
    }
    const meanMs = samples.reduce((a, b) => a + b, 0) / samples.length;
    await vault.flushCursors();
    if (process.platform === 'linux') {
      assert.ok(
        meanMs < 0.2,
        `Expected 20-update burst mean main-thread block < 0.2ms on Linux, got ${meanMs.toFixed(4)}ms`,
      );
    }

    // Reload fresh instance and verify persisted cursors
    const reloaded = new HostConnectorVault({ dataDir, masterKey });
    assert.equal(reloaded.getPublicSnapshot().telegram.lastUpdateOffset, 599);
    assert.equal(reloaded.getPublicSnapshot().github.lastEtag, '"etag-burst-599"');
    assert.equal(reloaded.hasProcessedGitHubMention('mention:acme/webapp#1:597'), true);
  });

  it('loads legacy v1 vault.enc.json envelopes with all secrets and cursors, and migrates cursors into cursors.json on next cursor write', async () => {
    const dataDir = makeTempDir('v1-upgrade');
    const masterKey = randomBytes(32);
    const connectorsDir = join(dataDir, 'connectors');
    mkdirSync(connectorsDir, { recursive: true, mode: 0o700 });

    const now = Date.now();
    const v1Metadata = {
      github: {
        id: 'github' as const,
        connected: true,
        actorType: 'agent' as const,
        identityLabel: 'hi0-agent[bot]',
        appId: 424242,
        appSlug: 'hi0-agent',
        htmlUrl: 'https://github.com/apps/hi0-agent',
        gitAuthor: {
          name: 'hi0-agent[bot]',
          email: '424242+hi0-agent[bot]@users.noreply.github.com',
        },
        installationId: 9001,
        allowedRepos: ['acme/webapp'],
        etagPollerEnabled: true,
        autoTriageMentions: true,
        processedMentionIds: ['legacy:mention:1', 'legacy:mention:2'],
        lastEtag: '"legacy-etag-v1"',
        lastVerifiedAt: now,
        updatedAt: now,
      },
      slack: {
        id: 'slack' as const,
        connected: true,
        actorType: 'agent' as const,
        identityLabel: '@Hi0',
        botUserId: 'U01LEGACY',
        teamName: 'LegacyTeam',
        socketConnected: false,
        allowedChannels: ['C01LEGACY'],
        lastVerifiedAt: now,
        updatedAt: now,
      },
      telegram: {
        id: 'telegram' as const,
        connected: true,
        actorType: 'agent' as const,
        identityLabel: '@legacy_bot',
        botUsername: 'legacy_bot',
        botId: 7788990011,
        allowedChatIds: ['987654321'],
        pollingActive: false,
        lastUpdateOffset: 42,
        pairingCodeExpiresAt: null,
        lastVerifiedAt: now,
        updatedAt: now,
      },
      policy: {
        requireApprovalForMergePr: true,
        requireApprovalForPushBranch: false,
        requireApprovalForUninvitedChannel: true,
        requireApprovalForAllWrites: false,
      },
    };

    const sealWithAad = (plaintext: string, aad: Buffer) => {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', masterKey, iv);
      cipher.setAAD(aad);
      const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      return {
        alg: 'aes-256-gcm' as const,
        iv: iv.toString('base64'),
        tag: cipher.getAuthTag().toString('base64'),
        ciphertext: ct.toString('base64'),
      };
    };

    const v1Aad = Buffer.from(`hi0-connector-vault:v1:${JSON.stringify(v1Metadata)}`, 'utf8');
    const v1Envelope = {
      version: 1,
      updatedAt: now,
      metadata: v1Metadata,
      sealed: sealWithAad(
        JSON.stringify({
          github: { pem: TEST_RSA.privateKey.trim(), webhookSecret: SAMPLE_WEBHOOK_SECRET },
          slack: { xappToken: SAMPLE_XAPP, xoxbToken: SAMPLE_XOXB },
        }),
        v1Aad,
      ),
      sealedTelegram: sealWithAad(
        JSON.stringify({ botToken: SAMPLE_BOT_TOKEN }),
        Buffer.from(TELEGRAM_SECRET_AAD, 'utf8'),
      ),
    };

    const vaultFilePath = join(connectorsDir, 'vault.enc.json');
    writeFileSync(vaultFilePath, `${JSON.stringify(v1Envelope, null, 2)}\n`, { mode: 0o600 });

    // Load v1 vault transparently
    const vault = new HostConnectorVault({ dataDir, masterKey });
    const snap = vault.getPublicSnapshot();
    assert.equal(snap.github.connected, true);
    assert.equal(snap.github.lastEtag, '"legacy-etag-v1"');
    assert.deepEqual(snap.github.processedMentionIds, ['legacy:mention:1', 'legacy:mention:2']);
    assert.equal(snap.telegram.lastUpdateOffset, 42);
    assert.equal(snap.policy.requireApprovalForPushBranch, false);
    assert.equal(vault.getGitHubSecrets()?.pem, TEST_RSA.privateKey.trim());
    assert.equal(vault.getSlackSecrets()?.xappToken, SAMPLE_XAPP);
    assert.equal(vault.getTelegramSecrets()?.botToken, SAMPLE_BOT_TOKEN);

    // Next cursor write migrates cursors into cursors.json without breaking v1 vault.enc.json
    vault.updateTelegramMetadata({ lastUpdateOffset: 55 });
    await vault.flushCursors();

    const cursorsFilePath = vault.getVaultPaths().cursorsFilePath;
    assert.ok(cursorsFilePath && existsSync(cursorsFilePath));

    // Fresh load merges v1 vault secrets with migrated cursors.json
    const reloaded = new HostConnectorVault({ dataDir, masterKey });
    assert.equal(reloaded.getPublicSnapshot().telegram.lastUpdateOffset, 55);
    assert.equal(reloaded.getPublicSnapshot().github.lastEtag, '"legacy-etag-v1"');
    assert.deepEqual(reloaded.getPublicSnapshot().github.processedMentionIds, [
      'legacy:mention:1',
      'legacy:mention:2',
    ]);

    // Policy mutation upgrades vault.enc.json to v2 while preserving cursors
    reloaded.updateApprovalPolicy({ requireApprovalForAllWrites: true });
    const upgradedEnvelope = JSON.parse(readFileSync(vaultFilePath, 'utf8')) as { version: number };
    assert.equal(upgradedEnvelope.version, 2);

    const reloadedV2 = new HostConnectorVault({ dataDir, masterKey });
    assert.equal(reloadedV2.getPublicSnapshot().policy.requireApprovalForAllWrites, true);
    assert.equal(reloadedV2.getPublicSnapshot().telegram.lastUpdateOffset, 55);
    assert.equal(reloadedV2.getPublicSnapshot().github.lastEtag, '"legacy-etag-v1"');
  });

  it('rejects v2 vault.enc.json AAD tampering on allowedRepos, allowedChannels, allowedChatIds, policy, and sealedTelegram', () => {
    const dataDir = makeTempDir('tamper');
    const masterKey = randomBytes(32);
    const vault = seedConnectedVault(dataDir, masterKey);
    const vaultFilePath = vault.getVaultPaths().vaultFilePath!;
    const originalRaw = readFileSync(vaultFilePath, 'utf8');
    const parsedOrig = JSON.parse(originalRaw) as { version: number };
    assert.equal(parsedOrig.version, 2);

    const tamperAndAssert = (mutator: (env: Record<string, unknown>) => void, label: string) => {
      const env = JSON.parse(originalRaw) as Record<string, unknown>;
      mutator(env);
      writeFileSync(vaultFilePath, JSON.stringify(env), { mode: 0o600 });
      assert.throws(
        () => new HostConnectorVault({ dataDir, masterKey }),
        /HostConnectorVault authentication failed/,
        `Tampering with ${label} must fail closed`,
      );
    };

    tamperAndAssert((env) => {
      const meta = env.metadata as { github: { allowedRepos: string[] } };
      meta.github.allowedRepos.push('evil/injected');
    }, 'allowedRepos');

    tamperAndAssert((env) => {
      const meta = env.metadata as { slack: { allowedChannels: string[] } };
      meta.slack.allowedChannels.push('C99EVIL');
    }, 'allowedChannels');

    tamperAndAssert((env) => {
      const meta = env.metadata as { telegram: { allowedChatIds: string[] } };
      meta.telegram.allowedChatIds.push('666666');
    }, 'allowedChatIds');

    tamperAndAssert((env) => {
      const meta = env.metadata as { policy: { requireApprovalForMergePr: boolean } };
      meta.policy.requireApprovalForMergePr = false;
    }, 'policy');

    tamperAndAssert((env) => {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', masterKey, iv);
      cipher.setAAD(Buffer.from('connector:wrong', 'utf8'));
      const ct = Buffer.concat([
        cipher.update(JSON.stringify({ botToken: SAMPLE_BOT_TOKEN }), 'utf8'),
        cipher.final(),
      ]);
      env.sealedTelegram = {
        alg: 'aes-256-gcm',
        iv: iv.toString('base64'),
        tag: cipher.getAuthTag().toString('base64'),
        ciphertext: ct.toString('base64'),
      };
    }, 'sealedTelegram AAD');
  });

  it('logs a redacted warning and falls back to safe default cursors when cursors.json is corrupted without blocking secret decryption', () => {
    const dataDir = makeTempDir('corrupt-cursors');
    const masterKey = randomBytes(32);
    const vault = seedConnectedVault(dataDir, masterKey);
    const cursorsFilePath = vault.getVaultPaths().cursorsFilePath!;

    writeFileSync(cursorsFilePath, `{invalid-json ${SAMPLE_BOT_TOKEN}`, { mode: 0o600 });

    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    };
    try {
      const reloaded = new HostConnectorVault({ dataDir, masterKey });
      assert.equal(reloaded.getGitHubSecrets()?.pem, TEST_RSA.privateKey.trim());
      assert.equal(reloaded.getTelegramSecrets()?.botToken, SAMPLE_BOT_TOKEN);
      assert.equal(reloaded.getPublicSnapshot().github.lastEtag, null);
      assert.deepEqual(reloaded.getPublicSnapshot().github.processedMentionIds, []);
      assert.equal(reloaded.getPublicSnapshot().telegram.lastUpdateOffset, 0);
    } finally {
      console.warn = origWarn;
    }

    assert.ok(warnings.length >= 1, 'Expected warning on corrupted cursors.json');
    for (const w of warnings) {
      assert.equal(w.includes(SAMPLE_BOT_TOKEN), false, 'Warning must be redacted');
    }
  });

  it('clears persisted cursors on disconnectGitHub/disconnectTelegram and round-trips cursors via exportNonSecretMetadata/restoreNonSecretMetadata', async () => {
    const dataDir = makeTempDir('disconnect-restore');
    const masterKey = randomBytes(32);
    const vault = seedConnectedVault(dataDir, masterKey);

    vault.updateGitHubMetadata({ lastEtag: '"etag-99"' });
    vault.recordProcessedGitHubMention(['m1', 'm2']);
    vault.updateTelegramMetadata({ lastUpdateOffset: 777 });
    await vault.flushCursors();

    // Backup export includes cursors
    const exported = vault.exportNonSecretMetadata();
    assert.equal(exported.github.lastEtag, '"etag-99"');
    assert.deepEqual(exported.github.processedMentionIds, ['m1', 'm2']);
    assert.equal(exported.telegram.lastUpdateOffset, 777);

    // Disconnect GitHub clears GitHub cursors in memory and on disk, keeps Telegram cursor
    vault.disconnectGitHub();
    assert.equal(vault.getPublicSnapshot().github.lastEtag, null);
    assert.deepEqual(vault.getPublicSnapshot().github.processedMentionIds, []);
    const afterGhDisconnect = new HostConnectorVault({ dataDir, masterKey });
    assert.equal(afterGhDisconnect.getPublicSnapshot().github.lastEtag, null);
    assert.deepEqual(afterGhDisconnect.getPublicSnapshot().github.processedMentionIds, []);
    assert.equal(afterGhDisconnect.getPublicSnapshot().telegram.lastUpdateOffset, 777);

    // Disconnect Telegram clears Telegram cursor in memory and on disk
    vault.disconnectTelegram();
    assert.equal(vault.getPublicSnapshot().telegram.lastUpdateOffset, 0);
    const afterTgDisconnect = new HostConnectorVault({ dataDir, masterKey });
    assert.equal(afterTgDisconnect.getPublicSnapshot().telegram.lastUpdateOffset, 0);

    // Restore from backup recovers all cursors across restart
    const restoreDir = makeTempDir('restore-target');
    const restoredVault = new HostConnectorVault({ dataDir: restoreDir, masterKey });
    restoredVault.restoreNonSecretMetadata(exported);
    const reloadedRestored = new HostConnectorVault({ dataDir: restoreDir, masterKey });
    assert.equal(reloadedRestored.getPublicSnapshot().github.lastEtag, '"etag-99"');
    assert.deepEqual(reloadedRestored.getPublicSnapshot().github.processedMentionIds, ['m1', 'm2']);
    assert.equal(reloadedRestored.getPublicSnapshot().telegram.lastUpdateOffset, 777);
  });

  it('flushes dirty cursors during connectorSubsystem.close() and before GitHubAutonomyWorkflow dispatches an agent turn', async () => {
    const dataDir = makeTempDir('close-flush');
    const masterKey = randomBytes(32);

    const wsDir = makeTempDir('ws');
    const subsystem = createConnectorSubsystem({
      dataDir,
      masterKey,
      getWorkspaceDir: () => wsDir,
    });
    subsystem.vault.setTelegramConnection({
      botId: 7788990011,
      botUsername: 'hi0_close_bot',
      allowedChatIds: ['12345'],
      secrets: { botToken: SAMPLE_BOT_TOKEN },
    });
    subsystem.vault.updateTelegramMetadata({ lastUpdateOffset: 909 });
    subsystem.vault.updateGitHubMetadata({ lastEtag: '"etag-close"' });
    subsystem.vault.recordProcessedGitHubMention('mention:close:1');

    // Close must flush dirty cursors before resolving
    await subsystem.close();

    const reloaded = new HostConnectorVault({ dataDir, masterKey });
    assert.equal(reloaded.getPublicSnapshot().telegram.lastUpdateOffset, 909);
    assert.equal(reloaded.getPublicSnapshot().github.lastEtag, '"etag-close"');
    assert.equal(reloaded.hasProcessedGitHubMention('mention:close:1'), true);

    // Verify GitHubAutonomyWorkflow flushes cursors BEFORE host.submitInput runs
    const autoDir = makeTempDir('autonomy-flush');
    const autoVault = seedConnectedVault(autoDir, masterKey);
    let persistedBeforeSubmit = false;
    const workflow = new GitHubAutonomyWorkflow({
      vault: autoVault,
      github: {
        subscribeNotifications: () => () => undefined,
        fetchIssueOrPrContext: async () => ({
          repo: 'acme/webapp',
          owner: 'acme',
          repoName: 'webapp',
          number: 7,
          title: 'Fix bug',
          body: 'Please help @hi0-agent',
          author: 'octocat',
          authorAssociation: 'OWNER',
          isPullRequest: false,
          htmlUrl: 'https://github.com/acme/webapp/issues/7',
          latestComment: null,
        }),
      } as never,
    });
    workflow.bindManagedAgentHost({
      listSessions: () => ({ ok: true as const, sessions: [], activeSessionId: null }),
      createSession: () => ({ id: 'sess-1' }),
      submitInput: async () => {
        // Inspect disk state at the exact moment submitInput is called
        const checkVault = new HostConnectorVault({ dataDir: autoDir, masterKey });
        persistedBeforeSubmit = checkVault.hasProcessedGitHubMention('issue:acme/webapp#7');
        return { ok: true };
      },
    } as never);

    const batch = await workflow.processNotifications([
      {
        id: 'notif-77',
        reason: 'mention',
        repository: 'acme/webapp',
        title: 'Fix bug',
        subjectType: 'Issue',
        url: 'https://api.github.com/repos/acme/webapp/issues/7',
        latestCommentUrl: null,
        updatedAt: '2026-12-31T00:00:00Z',
      },
    ]);
    assert.equal(batch.processed.length, 1);
    assert.equal(
      persistedBeforeSubmit,
      true,
      'Accepted mention must be flushed to cursors.json BEFORE host.submitInput dispatches',
    );
  });

  it('enforces POSIX 0700/0600 permissions and Windows async owner-only NTFS ACLs on cursors.json without sync subprocess calls', async () => {
    // 1. POSIX check
    if (process.platform !== 'win32') {
      const posixDir = makeTempDir('posix-acl');
      const vault = new HostConnectorVault({ dataDir: posixDir, masterKey: randomBytes(32) });
      vault.updateTelegramMetadata({ lastUpdateOffset: 12 });
      await vault.flushCursors();
      const paths = vault.getVaultPaths();
      assert.ok(paths.connectorsDir && paths.cursorsFilePath);
      assert.equal(statSync(paths.connectorsDir).mode & 0o777, 0o700);
      assert.equal(statSync(paths.cursorsFilePath).mode & 0o777, 0o600);
    }

    // 2. Simulated Windows runtime check: async icacls only, zero sync calls during cursor flush
    const winDir = makeTempDir('win-acl');
    const testSid = 'S-1-5-21-3623811015-3361044348-30300820-1013';
    const asyncIcaclsTargets: string[] = [];
    let syncCallsDuringCursorFlush = 0;
    let forbidSync = false;

    const runtime: WindowsVaultProtectionRuntime = {
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows' },
      execFileSync: ((file: string, args: readonly string[] = []) => {
        if (forbidSync) {
          syncCallsDuringCursorFlush += 1;
          throw new Error(`Unexpected sync call during async cursor flush: ${file} ${args.join(' ')}`);
        }
        if (file.toLowerCase().endsWith('whoami.exe')) {
          return `"WORKSTATION\\User","${testSid}"\r\n`;
        }
        return 'Successfully processed 1 files\r\n';
      }) as WindowsVaultProtectionRuntime['execFileSync'],
      execFile: ((
        file: string,
        args: readonly string[],
        _options: unknown,
        cb: (err: Error | null, stdout: string, stderr: string) => void,
      ) => {
        const stdin = new PassThrough();
        setImmediate(() => {
          if (file.toLowerCase().endsWith('whoami.exe')) {
            cb(null, `"WORKSTATION\\User","${testSid}"\r\n`, '');
            return;
          }
          if (file.toLowerCase().endsWith('icacls.exe')) {
            const target = args[0] ?? '';
            asyncIcaclsTargets.push(target);
            assert.ok(args.includes('/inheritance:r'), 'Expected /inheritance:r');
            assert.ok(
              args.some((a) => a.startsWith(`*${testSid}:`)),
              `Expected owner-only SID grant for ${testSid}`,
            );
            cb(null, 'Successfully processed 1 files\r\n', '');
            return;
          }
          cb(null, '', '');
        });
        return { stdin } as unknown as ReturnType<
          NonNullable<WindowsVaultProtectionRuntime['execFile']>
        >;
      }) as WindowsVaultProtectionRuntime['execFile'],
    };

    const winVault = new HostConnectorVault({
      dataDir: winDir,
      masterKey: randomBytes(32),
      vaultProtection: runtime,
    });
    forbidSync = true;
    winVault.updateTelegramMetadata({ lastUpdateOffset: 88 });
    winVault.updateGitHubMetadata({ lastEtag: '"etag-win"' });
    await winVault.flushCursors();

    const paths = winVault.getVaultPaths();
    assert.ok(paths.connectorsDir && paths.cursorsFilePath);
    assert.equal(syncCallsDuringCursorFlush, 0, 'Cursor flush must not invoke sync subprocesses');
    assert.ok(
      asyncIcaclsTargets.includes(paths.connectorsDir),
      'Expected hardenVaultDirectoryAsync to apply NTFS ACL to connectorsDir',
    );
    assert.ok(
      asyncIcaclsTargets.some((t) => t.startsWith(`${paths.cursorsFilePath}.`) && t.endsWith('.tmp')),
      'Expected writeAtomicSecureAsync to apply NTFS ACL to cursors.json temp file before atomic rename',
    );
  });
});
