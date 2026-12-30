import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readUserProfileEntries, rememberUserProfileFact, USER_PROFILE_REL_PATH } from '@hi0/managed-agent';
import { ArtifactService } from '../src/artifacts/artifact-service.js';
import { HostConnectorVault } from '../src/connectors/connector-vault.js';
import { createDurableManagedAgentBackend } from '../src/managed-agent-durable-backend.js';
import type { ManagedAgentHost } from '../src/managed-agent-host.js';
import { createSystemRouteHandler, type SystemPreferences } from '../src/routes/system-routes.js';
import {
  exportWorkspaceBackupArchive,
  getWorkspaceBackupSummary,
  inspectWorkspaceBackupArchive,
  restoreWorkspaceBackupArchive,
  WorkspaceBackupError,
  type WorkspaceBackupDeps,
} from '../src/workspace-backup.js';

function makeDefaultPreferences(overrides: Partial<SystemPreferences> = {}): SystemPreferences {
  return {
    language: 'en',
    externalAgentAccess: true,
    resourceQuotaMode: 'auto',
    resourceQuota: { cpuCores: 4, memoryGb: 8 },
    network: {
      mode: 'all',
      allowedDomains: [],
      followHostProxy: true,
      cnMirror: false,
    },
    scenes: ['dev'],
    theme: 'light',
    themePreference: 'light',
    ...overrides,
  };
}

function createWorkspaceHarness(label: string, initialPrefs?: Partial<SystemPreferences>) {
  const rootDir = mkdtempSync(join(tmpdir(), `hi0-backup-test-${label}-`));
  const baseDataDir = join(rootDir, 'data');
  const spaceDir = join(rootDir, 'space');
  mkdirSync(baseDataDir, { recursive: true });
  mkdirSync(spaceDir, { recursive: true });

  let prefs = makeDefaultPreferences(initialPrefs);
  const preferencesStorePath = join(baseDataDir, 'preferences.json');
  writeFileSync(preferencesStorePath, JSON.stringify(prefs, null, 2), 'utf8');

  const vault = new HostConnectorVault({ dataDir: baseDataDir });
  const artifactService = new ArtifactService({
    getSpaceDir: () => spaceDir,
    hostStateDir: join(baseDataDir, 'artifact-state'),
    getPreviewOrigin: () => 'http://127.0.0.1:17788',
    getTheme: () => 'light',
  });
  const backend = createDurableManagedAgentBackend(
    {
      tools: [],
      baseDataDir,
      getSpaceDir: () => spaceDir,
      onTurnStarted: () => undefined,
      onTurnFinished: () => undefined,
    },
    {
      dbPath: join(baseDataDir, 'managed-agent', 'managed-agent.sqlite'),
    },
  );

  const managedHostShim = {
    listSessions: (limit = 100) => ({ ok: true as const, sessions: backend.listSessions(limit) }),
    getProviders: () => ({
      ok: true as const,
      presets: [],
      config: backend.getPublicConfig(),
      customProfiles: [],
      configured: backend.isConfigured(),
    }),
    exportSqliteSnapshot: (destPath: string) => backend.exportSqliteSnapshot!(destPath),
    restoreSqliteSnapshot: (srcPath: string) => backend.restoreSqliteSnapshot!(srcPath),
  } as unknown as ManagedAgentHost;

  const deps: WorkspaceBackupDeps = {
    baseDataDir,
    preferencesStorePath,
    getSystemPreferences: () => prefs,
    saveSystemPreferences: (next) => {
      prefs = next;
      writeFileSync(preferencesStorePath, JSON.stringify(next, null, 2), 'utf8');
    },
    normalizeLanguage: (val, fallback) =>
      val === 'zh-Hans' || val === 'en' ? val : fallback,
    normalizeNetworkPrefs: (val, fallback) => {
      if (!val || typeof val !== 'object') return fallback;
      const obj = val as Record<string, unknown>;
      return {
        mode:
          obj.mode === 'all' || obj.mode === 'allowlist' || obj.mode === 'none'
            ? obj.mode
            : fallback.mode,
        allowedDomains: Array.isArray(obj.allowedDomains)
          ? obj.allowedDomains.filter((d): d is string => typeof d === 'string')
          : fallback.allowedDomains,
        followHostProxy:
          typeof obj.followHostProxy === 'boolean' ? obj.followHostProxy : fallback.followHostProxy,
        cnMirror: typeof obj.cnMirror === 'boolean' ? obj.cnMirror : fallback.cnMirror,
      };
    },
    normalizeScenes: (val, fallback) => (Array.isArray(val) ? val : fallback),
    getConnectorVault: () => vault,
    getArtifactService: () => artifactService,
    getManagedAgentHost: () => managedHostShim,
  };

  return {
    rootDir,
    baseDataDir,
    spaceDir,
    preferencesStorePath,
    vault,
    artifactService,
    backend,
    managedHost: managedHostShim,
    deps,
    getPrefs: () => prefs,
    async cleanup() {
      await backend.close();
      await artifactService.close();
      rmSync(rootDir, { recursive: true, force: true });
    },
  };
}

test('export -> inspect -> restore round-trip recovers all workspace state with zero leaked secrets', async () => {
  const src = createWorkspaceHarness('src', {
    language: 'zh-Hans',
    theme: 'dark',
    themePreference: 'dark',
    resourceQuotaMode: 'manual',
    resourceQuota: { cpuCores: 6, memoryGb: 12 },
    network: {
      mode: 'allowlist',
      allowedDomains: ['github.com', 'api.openai.com'],
      followHostProxy: false,
      cnMirror: true,
    },
  });
  const dest = createWorkspaceHarness('dest');

  const rawApiKey = 'sk-live-secret-api-key-998877665544332211';
  const rawGithubPem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA-SUPER-SECRET-PEM\n-----END RSA PRIVATE KEY-----';
  const rawGithubWebhookSecret = 'whsec_super_secret_webhook_token_12345';
  const rawSlackXapp = 'xapp-1-A0123456789-9988776655-supersecretapp';
  const rawSlackXoxb = 'xoxb-9988776655-1122334455-supersecretbot';
  const rawTelegramToken = '123456789:AAHsuperSecretTelegramBotToken987654321';

  try {
    // Seed provider profile with secret API key (including plaintext in SQLite to prove scrubbing)
    src.backend.updateProviderConfig({
      provider: 'openai',
      model: 'gpt-4o',
      apiKey: rawApiKey,
    });

    // Seed conversations
    const sess1 = src.backend.createSession({ title: 'Migrate Workspace Plan' });
    const sess2 = src.backend.createSession({ title: 'Quarterly Budget Notes' });
    assert.ok(sess1.id);
    assert.ok(sess2.id);

    // Seed user memories
    rememberUserProfileFact(src.baseDataDir, 'Prefers TypeScript and concise code reviews');
    rememberUserProfileFact(src.baseDataDir, 'Lives in Pacific timezone');

    // Seed connectors with real secrets & allowlists
    src.vault.setGitHubConnection({
      appId: 4242,
      appSlug: 'hi0-bot',
      htmlUrl: 'https://github.com/apps/hi0-bot',
      installationId: 9001,
      allowedRepos: ['Rowtion/hi0-computer'],
      autoTriageMentions: true,
      secrets: {
        pem: rawGithubPem,
        clientId: 'Iv1.1234567890abcdef',
        clientSecret: 'gh_client_secret_never_export',
        webhookSecret: rawGithubWebhookSecret,
      },
    });
    src.vault.setSlackConnection({
      identityLabel: '@Hi0',
      botUserId: 'U012345',
      teamName: 'Rowtion Labs',
      allowedChannels: ['C01GENERAL', 'C02ENG'],
      secrets: {
        xappToken: rawSlackXapp,
        xoxbToken: rawSlackXoxb,
      },
    });
    src.vault.setTelegramConnection({
      botId: 123456789,
      botUsername: 'hi0_agent_bot',
      allowedChatIds: ['987654321'],
      secrets: {
        botToken: rawTelegramToken,
      },
    });
    src.vault.updateApprovalPolicy({
      requireApprovalForMergePr: true,
      requireApprovalForPushBranch: false,
      requireApprovalForAllWrites: true,
    });

    // Seed published artifact
    const published = await src.artifactService.publish({
      title: 'Sales Dashboard',
      html: '<!doctype html><html><head><title>Sales Dashboard</title></head><body><h1>Q4</h1></body></html>',
      files: {
        'data.json': '{"revenue": 42000}',
      },
    });
    assert.ok(src.artifactService.store.getArtifactsRootDir());
    assert.ok(src.artifactService.store.getHostArtifactStateDir());
    src.artifactService.store.mintPageToken(published.artifact.id);
    const artifactSecretPath = join(src.artifactService.store.getHostArtifactStateDir()!, '.secret');
    assert.equal(existsSync(artifactSecretPath), true);
    assert.equal(existsSync(join(src.artifactService.store.getArtifactsRootDir()!, '.secret')), false);
    const destTokenBeforeRestore = dest.artifactService.store.mintPageToken(published.artifact.id);
    const destSecretBeforeRestore = readFileSync(
      join(dest.artifactService.store.getHostArtifactStateDir()!, '.secret'),
    );

    // Summary check
    const summary = getWorkspaceBackupSummary(src.deps);
    assert.equal(summary.counts.preferences, 1);
    assert.ok(summary.counts.conversations >= 2);
    assert.equal(summary.counts.memories, 2);
    assert.equal(summary.counts.connectorConfigs, 3);
    assert.equal(summary.counts.artifacts, 1);

    // Export backup archive
    const exported = exportWorkspaceBackupArchive(src.deps);
    assert.match(exported.filename, /^hi0-workspace-\d{4}-\d{2}-\d{2}\.hi0backup$/);
    assert.equal(exported.manifest.excludedSecrets, true);
    assert.ok(exported.manifest.files.length >= 5);

    // Scan entire raw archive buffer for zero leaked secrets
    const rawLatin1 = exported.archive.toString('latin1');
    for (const secret of [
      rawApiKey,
      'SUPER-SECRET-PEM',
      'gh_client_secret_never_export',
      rawGithubWebhookSecret,
      rawSlackXapp,
      rawSlackXoxb,
      rawTelegramToken,
      'ARTIFACT-HMAC-SECRET-DO-NOT-EXPORT',
    ]) {
      assert.equal(
        rawLatin1.includes(secret),
        false,
        `Exported archive must never contain raw secret: ${secret}`,
      );
    }

    // Inspect archive
    const inspection = inspectWorkspaceBackupArchive(exported.archive);
    assert.equal(inspection.valid, true);
    assert.equal(inspection.checksumVerified, true);
    assert.equal(inspection.excludedSecrets, true);
    assert.equal(inspection.counts.preferences, 1);
    assert.ok(inspection.counts.conversations >= 2);
    assert.equal(inspection.counts.memories, 2);
    assert.equal(inspection.counts.connectorConfigs, 3);
    assert.equal(inspection.counts.artifacts, 1);
    assert.equal(inspection.requiresCredentialReconnect, true);

    // Restore onto clean destination workspace
    const restored = await restoreWorkspaceBackupArchive(exported.archive, dest.deps);
    assert.equal(restored.restored, true);
    assert.equal(restored.requiresCredentialReconnect, true);

    // Verify preferences recovered
    const destPrefs = dest.getPrefs();
    assert.equal(destPrefs.language, 'zh-Hans');
    assert.equal(destPrefs.theme, 'dark');
    assert.equal(destPrefs.resourceQuota.cpuCores, 6);
    assert.equal(destPrefs.network.mode, 'allowlist');
    assert.deepEqual(destPrefs.network.allowedDomains, ['github.com', 'api.openai.com']);

    // Verify conversations recovered & provider secrets NOT imported
    const destSessions = dest.backend.listSessions(50);
    const titles = destSessions.map((s) => s.title);
    assert.ok(titles.includes('Migrate Workspace Plan'));
    assert.ok(titles.includes('Quarterly Budget Notes'));
    const destProviderConfig = dest.backend.getPublicConfig();
    assert.equal(destProviderConfig.hasApiKey, false);

    // Verify memories recovered
    const destMemories = readUserProfileEntries(dest.baseDataDir);
    assert.equal(destMemories.length, 2);
    assert.ok(destMemories.some((m) => m.includes('TypeScript')));

    // Verify non-secret connector metadata recovered with connected=false
    const destConnectors = dest.vault.getPublicSnapshot();
    assert.equal(destConnectors.github.connected, false);
    assert.equal(destConnectors.github.appSlug, 'hi0-bot');
    assert.deepEqual(destConnectors.github.allowedRepos, ['Rowtion/hi0-computer']);
    assert.equal(destConnectors.slack.connected, false);
    assert.equal(destConnectors.slack.teamName, 'Rowtion Labs');
    assert.deepEqual(destConnectors.slack.allowedChannels, ['C01GENERAL', 'C02ENG']);
    assert.equal(destConnectors.telegram.connected, false);
    assert.equal(destConnectors.telegram.botUsername, 'hi0_agent_bot');
    assert.deepEqual(destConnectors.telegram.allowedChatIds, ['987654321']);
    assert.equal(destConnectors.policy.requireApprovalForPushBranch, false);
    assert.equal(destConnectors.policy.requireApprovalForAllWrites, true);

    // Verify artifact recovered in host-only metadata storage and .secret rotated without leaking into spaceDir
    const destArtifact = dest.artifactService.store.get(published.artifact.id);
    assert.ok(destArtifact);
    assert.equal(destArtifact.title, 'Sales Dashboard');
    const destArtifactsRoot = dest.artifactService.store.getArtifactsRootDir()!;
    const destHostStateDir = dest.artifactService.store.getHostArtifactStateDir()!;
    assert.equal(existsSync(join(destArtifactsRoot, '.secret')), false);
    assert.equal(existsSync(join(destArtifactsRoot, published.artifact.id, 'meta.json')), false);
    assert.equal(existsSync(join(destHostStateDir, published.artifact.id, 'meta.json')), true);
    const destSecretAfterRestore = readFileSync(join(destHostStateDir, '.secret'));
    assert.notEqual(
      destSecretAfterRestore.toString('hex'),
      destSecretBeforeRestore.toString('hex'),
      'Restore must rotate host-only .secret',
    );
    assert.equal(
      dest.artifactService.store.verifyPageToken(published.artifact.id, destTokenBeforeRestore),
      false,
      'Pre-restore page token must be invalidated after restore secret rotation',
    );
    const restoredDataFile = dest.artifactService.store.readVersionFile(
      published.artifact.id,
      published.version.n,
      'data.json',
    );
    assert.equal(restoredDataFile.ok, true);
    if (restoredDataFile.ok) {
      assert.equal(restoredDataFile.data.toString('utf8'), '{"revenue": 42000}');
    }
  } finally {
    await src.cleanup();
    await dest.cleanup();
  }
});

test('inspect and restore reject diagnostic support bundles and corrupted archives without mutating local state', async () => {
  const harness = createWorkspaceHarness('invalid', { language: 'en' });
  try {
    harness.backend.createSession({ title: 'Existing Important Chat' });
    const exported = exportWorkspaceBackupArchive(harness.deps);

    // 1. Diagnostic support bundle JSON
    const supportBundle = Buffer.from(
      JSON.stringify({
        ok: true,
        schemaVersion: 1,
        generatedAt: new Date().toISOString(),
        redacted: true,
        doctor: { ok: true, checks: [] },
        logs: {},
      }),
      'utf8',
    );
    assert.throws(
      () => inspectWorkspaceBackupArchive(supportBundle),
      (err: unknown) =>
        err instanceof WorkspaceBackupError && err.code === 'SUPPORT_BUNDLE_NOT_BACKUP',
    );
    await assert.rejects(
      () => restoreWorkspaceBackupArchive(supportBundle, harness.deps),
      (err: unknown) =>
        err instanceof WorkspaceBackupError && err.code === 'SUPPORT_BUNDLE_NOT_BACKUP',
    );

    // 2. Corrupted archive (flip a byte inside payload)
    const corrupted = Buffer.from(exported.archive);
    const flipIdx = Math.floor(corrupted.length / 2);
    corrupted[flipIdx] = corrupted[flipIdx]! ^ 0xff;
    assert.throws(
      () => inspectWorkspaceBackupArchive(corrupted),
      (err: unknown) => err instanceof WorkspaceBackupError,
    );
    await assert.rejects(
      () => restoreWorkspaceBackupArchive(corrupted, harness.deps),
      (err: unknown) => err instanceof WorkspaceBackupError,
    );

    // Verify existing data is untouched
    const sessions = harness.backend.listSessions(50);
    assert.ok(sessions.some((s) => s.title === 'Existing Important Chat'));
    assert.equal(harness.getPrefs().language, 'en');
  } finally {
    await harness.cleanup();
  }
});

test('restore rolls back SQLite, memories, and preferences automatically when a mid-restore write fails', async () => {
  const src = createWorkspaceHarness('rb-src', { language: 'zh-Hans' });
  const dest = createWorkspaceHarness('rb-dest', { language: 'en' });

  try {
    src.backend.createSession({ title: 'Backup Chat' });
    rememberUserProfileFact(src.baseDataDir, 'Backup memory fact');
    const exported = exportWorkspaceBackupArchive(src.deps);

    dest.backend.createSession({ title: 'Original Local Chat' });
    rememberUserProfileFact(dest.baseDataDir, 'Original local memory');

    const failingDeps: WorkspaceBackupDeps = {
      ...dest.deps,
      saveSystemPreferences: () => {
        throw new Error('Simulated disk full while saving preferences');
      },
    };

    await assert.rejects(
      () => restoreWorkspaceBackupArchive(exported.archive, failingDeps),
      (err: unknown) => err instanceof WorkspaceBackupError && err.code === 'RESTORE_FAILED',
    );

    // Verify SQLite rolled back to Original Local Chat
    const destTitles = dest.backend.listSessions(50).map((s) => s.title);
    assert.ok(destTitles.includes('Original Local Chat'));
    assert.equal(destTitles.includes('Backup Chat'), false);

    // Verify USER_PROFILE.md rolled back
    const destProfilePath = join(dest.baseDataDir, USER_PROFILE_REL_PATH);
    assert.equal(existsSync(destProfilePath), true);
    assert.match(readFileSync(destProfilePath, 'utf8'), /Original local memory/);
    assert.doesNotMatch(readFileSync(destProfilePath, 'utf8'), /Backup memory fact/);

    // Verify preferences intact
    assert.equal(dest.getPrefs().language, 'en');
  } finally {
    await src.cleanup();
    await dest.cleanup();
  }
});

test('system-routes exposes GET summary and POST export/inspect/restore backup endpoints', async () => {
  const harness = createWorkspaceHarness('http', { language: 'en' });

  const handler = createSystemRouteHandler({
    baseDataDir: harness.baseDataDir,
    wallpaperDir: null,
    preferencesStorePath: harness.preferencesStorePath,
    getConnectorVault: () => harness.vault,
    getArtifactService: () => harness.artifactService,
    getManagedAgentHost: () => harness.managedHost,
    hostCpuCores: 8,
    hostMemoryGb: 16,
    appUpdater: {} as never,
    egressProxy: null,
    spaceConfig: null,
    devPortProxy: {} as never,
    recentMcpClients: new Map(),
    getSystemPreferences: harness.deps.getSystemPreferences,
    saveSystemPreferences: harness.deps.saveSystemPreferences,
    normalizeLanguage: harness.deps.normalizeLanguage,
    normalizeNetworkPrefs: harness.deps.normalizeNetworkPrefs,
    normalizeScenes: harness.deps.normalizeScenes,
    getAppliedQuota: () => harness.getPrefs().resourceQuota,
    getLastEgressStatus: () => ({
      ok: true,
      firewallActive: false,
      mode: 'all',
      allowedDomains: [],
    }),
    isQuotaRestartRequired: () => false,
    applyAndRecordEgressPolicy: async (policy) => ({
      ok: true,
      firewallActive: false,
      mode: policy.mode,
      allowedDomains: policy.allowedDomains,
    }),
    buildUninstallerDeps: () => ({}),
    abortActiveCodeModeRuns: () => undefined,
    setCurrentSpaceState: () => undefined,
    readJsonBody: async () => ({}),
    sendJson: (res, status, payload) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    },
  });

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const handled = await handler(req, res, url);
    if (!handled) {
      res.writeHead(404);
      res.end();
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    harness.backend.createSession({ title: 'HTTP Backup Test Chat' });

    // 1. Summary
    const sumRes = await fetch(`${baseUrl}/api/system/backup/summary`);
    assert.equal(sumRes.status, 200);
    const sumBody = (await sumRes.json()) as { ok: boolean; counts: { conversations: number } };
    assert.equal(sumBody.ok, true);
    assert.ok(sumBody.counts.conversations >= 1);

    // 2. Export
    const expRes = await fetch(`${baseUrl}/api/system/backup/export`, { method: 'POST' });
    assert.equal(expRes.status, 200);
    assert.equal(expRes.headers.get('x-content-type-options'), 'nosniff');
    assert.match(
      expRes.headers.get('content-disposition') ?? '',
      /attachment; filename="hi0-workspace-\d{4}-\d{2}-\d{2}\.hi0backup"/,
    );
    const archiveBuf = Buffer.from(await expRes.arrayBuffer());
    assert.ok(archiveBuf.length > 100);

    // 3. Inspect
    const inspRes = await fetch(`${baseUrl}/api/system/backup/inspect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: archiveBuf,
    });
    assert.equal(inspRes.status, 200);
    const inspBody = (await inspRes.json()) as {
      ok: boolean;
      valid: boolean;
      counts: { conversations: number };
    };
    assert.equal(inspBody.ok, true);
    assert.equal(inspBody.valid, true);
    assert.ok(inspBody.counts.conversations >= 1);

    // 4. Restore
    const restRes = await fetch(`${baseUrl}/api/system/backup/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: archiveBuf,
    });
    assert.equal(restRes.status, 200);
    const restBody = (await restRes.json()) as { ok: boolean; restored: boolean };
    assert.equal(restBody.ok, true);
    assert.equal(restBody.restored, true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await harness.cleanup();
  }
});

test('backup export redacts outbound proxy credentials and restore invalidates ArtifactStore metaCache', async () => {
  const harness = createWorkspaceHarness('proxy-and-cache', {
    network: {
      mode: 'all',
      allowedDomains: [],
      followHostProxy: false,
      cnMirror: false,
      proxyMode: 'custom',
      proxyUrl: 'http://alice:proxy-secret-999@proxy.corp.local:8080',
      proxyBypass: 'localhost, 127.0.0.1',
    },
  });

  try {
    // Publish artifact v1 and prime ArtifactStore.metaCache
    const pub1 = await harness.artifactService.publish({
      title: 'Original Backup Title',
      html: '<!doctype html><html><body>v1</body></html>',
    });
    const artId = pub1.artifact.id;
    assert.equal(harness.artifactService.store.get(artId)?.title, 'Original Backup Title');

    // Export backup and assert proxy password is NEVER present in the archive bytes
    const exported = exportWorkspaceBackupArchive(harness.deps);
    assert.equal(
      exported.archive.toString('latin1').includes('proxy-secret-999'),
      false,
      'Backup archive must never leak raw outbound proxy credentials',
    );

    // Mutate artifact on disk to v2 and prime metaCache with v2
    await harness.artifactService.store.updateMetadataAsync(artId, {
      title: 'Mutated After Backup',
    });
    assert.equal(harness.artifactService.store.get(artId)?.title, 'Mutated After Backup');

    // Restore backup -> metaCache MUST be invalidated so get immediately reflects v1
    await restoreWorkspaceBackupArchive(exported.archive, harness.deps);
    assert.equal(
      harness.artifactService.store.get(artId)?.title,
      'Original Backup Title',
      'ArtifactStore.metaCache must be invalidated on workspace restore',
    );
  } finally {
    await harness.cleanup();
  }
});
