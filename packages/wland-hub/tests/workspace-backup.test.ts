import assert from 'node:assert/strict';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { readUserProfileEntries, rememberUserProfileFact, USER_PROFILE_REL_PATH } from '@hi0/managed-agent';
import { ArtifactService } from '../src/artifacts/artifact-service.js';
import { HostConnectorVault } from '../src/connectors/connector-vault.js';
import { createDurableManagedAgentBackend } from '../src/managed-agent-durable-backend.js';
import type { ManagedAgentHost } from '../src/managed-agent-host.js';
import { ManagedTurnStateRegistry } from '../src/managed-turn-state-registry.js';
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
    beginRestoreQuiesce: () => backend.beginRestoreQuiesce!(),
    endRestoreQuiesce: () => backend.endRestoreQuiesce!(),
    restoreSqliteSnapshot: (srcPath: string, options?: { preserveCredentials?: boolean }) =>
      backend.restoreSqliteSnapshot!(srcPath, options),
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

test('mid-restore artifact failure rolls back deleted artifacts, preserves .secret and provider credentials, and reports partial rollback errors', async () => {
  const src = createWorkspaceHarness('art-rb-src', { language: 'zh-Hans' });
  const dest = createWorkspaceHarness('art-rb-dest', { language: 'en' });

  try {
    // Source workspace has one backup artifact
    await src.artifactService.publish({
      title: 'Backup Artifact',
      html: '<!doctype html><html><body>backup</body></html>',
    });
    const exported = exportWorkspaceBackupArchive(src.deps);

    // Destination workspace has a pre-existing artifact, local .secret, and saved API key + OAuth credentials
    const existingArt = await dest.artifactService.publish({
      title: 'Pre-Existing Local Artifact',
      html: '<!doctype html><html><body>local-v1</body></html>',
      files: { 'notes.txt': 'do-not-lose-me' },
    });
    dest.artifactService.db.set(existingArt.artifact.id, 'records/r1', { owner: 'local' });

    const destHostArtifactStateDir = dest.artifactService.store.getHostArtifactStateDir()!;
    const destSecretPath = join(destHostArtifactStateDir, '.secret');
    writeFileSync(destSecretPath, 'LOCAL-HMAC-SECRET-PRESERVED', { mode: 0o600 });

    const localApiKey = 'sk-local-secret-key-must-survive-rollback';
    dest.backend.updateProviderConfig({
      provider: 'openai',
      model: 'gpt-4o',
      apiKey: localApiKey,
    });
    const destDbPath = join(dest.baseDataDir, 'managed-agent', 'managed-agent.sqlite');
    {
      const db = new DatabaseSync(destDbPath);
      try {
        db.prepare(
          `UPDATE provider_credentials
           SET oauth_access_token = ?, oauth_refresh_token = ?
           WHERE provider_id = 'openai'`,
        ).run('oauth-access-local-secret', 'oauth-refresh-local-secret');
      } finally {
        db.close();
      }
    }

    // 1. Inject a failure AFTER existing artifact directories have been deleted & replaced
    const origInvalidate = dest.artifactService.store.invalidateCache.bind(dest.artifactService.store);
    let failOnce = true;
    dest.artifactService.store.invalidateCache = () => {
      if (failOnce) {
        failOnce = false;
        throw new Error('Simulated I/O failure during artifact replacement');
      }
      origInvalidate();
    };

    await assert.rejects(
      () => restoreWorkspaceBackupArchive(exported.archive, dest.deps),
      (err: unknown) =>
        err instanceof WorkspaceBackupError &&
        err.code === 'RESTORE_FAILED' &&
        err.message.includes('rolled back'),
    );

    // Pre-existing artifact directory, files, and SQLite rows must all be restored
    const recoveredArt = dest.artifactService.store.get(existingArt.artifact.id);
    assert.ok(recoveredArt);
    assert.equal(recoveredArt.title, 'Pre-Existing Local Artifact');
    const recoveredFile = dest.artifactService.store.readVersionFile(
      existingArt.artifact.id,
      existingArt.version.n,
      'notes.txt',
    );
    assert.equal(recoveredFile.ok, true);
    if (recoveredFile.ok) {
      assert.equal(recoveredFile.data.toString('utf8'), 'do-not-lose-me');
    }
    const recoveredRow = dest.artifactService.db.get(existingArt.artifact.id, 'records/r1');
    assert.deepEqual(recoveredRow?.data, { owner: 'local' });

    // Local .secret must remain untouched
    assert.equal(readFileSync(destSecretPath, 'utf8'), 'LOCAL-HMAC-SECRET-PRESERVED');

    // Pre-existing provider_credentials secrets MUST be preserved on rollback
    {
      const db = new DatabaseSync(destDbPath, { readOnly: true });
      try {
        const row = db
          .prepare(
            `SELECT api_key, oauth_access_token, oauth_refresh_token
             FROM provider_credentials
             WHERE provider_id = 'openai'`,
          )
          .get() as
          | {
              api_key: string | null;
              oauth_access_token: string | null;
              oauth_refresh_token: string | null;
            }
          | undefined;
        assert.equal(row?.api_key, localApiKey);
        assert.equal(row?.oauth_access_token, 'oauth-access-local-secret');
        assert.equal(row?.oauth_refresh_token, 'oauth-refresh-local-secret');
      } finally {
        db.close();
      }
    }

    // 2. Partial rollback failure must be reported explicitly instead of claiming rollback succeeded
    dest.artifactService.store.invalidateCache = () => {
      throw new Error('Persistent artifact store failure');
    };
    await assert.rejects(
      () => restoreWorkspaceBackupArchive(exported.archive, dest.deps),
      (err: unknown) =>
        err instanceof WorkspaceBackupError &&
        err.code === 'RESTORE_ROLLBACK_PARTIAL' &&
        err.message.includes('artifacts:') &&
        err.message.includes('Persistent artifact store failure'),
    );
    dest.artifactService.store.invalidateCache = origInvalidate;
  } finally {
    await src.cleanup();
    await dest.cleanup();
  }
});

test('export checkpoints WAL artifact DBs without -wal/-shm sidecars and restore closes cached ArtifactDbManager handles', async () => {
  const harness = createWorkspaceHarness('wal-handles');

  try {
    const pub = await harness.artifactService.publish({
      title: 'WAL Stateful App',
      html: '<!doctype html><html><body>app</body></html>',
    });
    const artId = pub.artifact.id;

    // Write rows into WAL-mode artifact data.db and keep handle cached in ArtifactDbManager
    harness.artifactService.db.set(artId, 'tasks/t1', { status: 'from-backup', count: 1 });
    assert.deepEqual(harness.artifactService.db.get(artId, 'tasks/t1')?.data, {
      status: 'from-backup',
      count: 1,
    });

    // Export while WAL handle is open
    const exported = exportWorkspaceBackupArchive(harness.deps);
    const manifestPaths = exported.manifest.files.map((f) => f.path);
    assert.ok(
      manifestPaths.includes(`artifacts/${artId}/data.db`),
      'Exported archive should include checkpointed artifact data.db',
    );
    assert.equal(
      manifestPaths.some((p) => p.endsWith('-wal') || p.endsWith('-shm')),
      false,
      'Exported archive must not contain -wal or -shm sidecar files',
    );

    // Mutate artifact DB after backup so ArtifactDbManager caches a handle to the mutated inode
    harness.artifactService.db.set(artId, 'tasks/t1', { status: 'mutated-live', count: 99 });
    harness.artifactService.db.set(artId, 'tasks/t2', { status: 'extra-live' });
    assert.deepEqual(harness.artifactService.db.get(artId, 'tasks/t1')?.data, {
      status: 'mutated-live',
      count: 99,
    });

    // Restore backup -> ArtifactDbManager handles MUST be closed so reads hit the newly restored data.db inode
    await restoreWorkspaceBackupArchive(exported.archive, harness.deps);

    assert.deepEqual(harness.artifactService.db.get(artId, 'tasks/t1')?.data, {
      status: 'from-backup',
      count: 1,
    });
    assert.equal(harness.artifactService.db.get(artId, 'tasks/t2'), null);

    // Post-restore writes must persist cleanly on the newly restored database
    harness.artifactService.db.set(artId, 'tasks/t3', { status: 'post-restore-write' });
    harness.artifactService.db.closeAll();
    assert.deepEqual(harness.artifactService.db.get(artId, 'tasks/t3')?.data, {
      status: 'post-restore-write',
    });
  } finally {
    await harness.cleanup();
  }
});

test('restore synchronizes fx_side_effect_ledger, enforces quiesce gate, clears turnState, and strips untrusted credentials', async () => {
  const src = createWorkspaceHarness('ledger-src');
  const destRoot = mkdtempSync(join(tmpdir(), 'hi0-backup-ledger-dest-'));
  const destDataDir = join(destRoot, 'data');
  const destSpaceDir = join(destRoot, 'space');
  mkdirSync(destDataDir, { recursive: true });
  mkdirSync(destSpaceDir, { recursive: true });
  const turnState = new ManagedTurnStateRegistry();
  const destDbPath = join(destDataDir, 'managed-agent', 'managed-agent.sqlite');
  const destBackend = createDurableManagedAgentBackend(
    {
      tools: [],
      baseDataDir: destDataDir,
      getSpaceDir: () => destSpaceDir,
      onTurnStarted: () => undefined,
      onTurnFinished: () => undefined,
    },
    { dbPath: destDbPath, turnStateRegistry: turnState },
  );

  try {
    // Seed fx_side_effect_ledger in source workspace
    const srcDbPath = join(src.baseDataDir, 'managed-agent', 'managed-agent.sqlite');
    const now = Date.now();
    {
      const db = new DatabaseSync(srcDbPath);
      try {
        db.prepare(
          `INSERT INTO fx_side_effect_ledger (
             intent_id, session_id, tool_name, args_hash, args_summary,
             outcome, boot_id, result_summary, error_message, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        ).run(
          'intent_from_backup',
          'sess_backup',
          'github_merge_pr',
          'hash_backup',
          '{"pr": 42}',
          'returned',
          'boot_src',
          'merged',
          now,
          now,
        );
      } finally {
        db.close();
      }
    }

    // Export raw snapshot WITH a plaintext secret to verify untrusted restore strips it by default
    const rawSnapshotPath = join(destRoot, 'untrusted.sqlite');
    src.backend.updateProviderConfig({
      provider: 'openai',
      model: 'gpt-4o',
      apiKey: 'sk-untrusted-backup-key-must-be-stripped',
    });
    src.backend.exportSqliteSnapshot!(rawSnapshotPath);

    // Seed a different pre-restore ledger row & session in dest
    const destSess = destBackend.createSession({ title: 'Dest Pre-Restore' });
    {
      const db = new DatabaseSync(destDbPath);
      try {
        db.prepare(
          `INSERT INTO fx_side_effect_ledger (
             intent_id, session_id, tool_name, args_hash, args_summary,
             outcome, boot_id, result_summary, error_message, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        ).run(
          'intent_pre_restore_only',
          destSess.id,
          'slack_post',
          'hash_old',
          '{}',
          'returned',
          'boot_dest',
          'posted',
          now,
          now,
        );
      } finally {
        db.close();
      }
    }

    // 1. Quiesce gate rejects new turns while restore is active
    await destBackend.beginRestoreQuiesce!();
    try {
      await assert.rejects(
        () => destBackend.submitInput(destSess.id, 'hello during restore'),
        (err: unknown) =>
          (err as { statusCode?: number; code?: string })?.statusCode === 409 &&
          (err as { code?: string })?.code === 'RESTORE_IN_PROGRESS',
      );
      await assert.rejects(
        () => destBackend.startQueuedTaskTurn!(destSess.id, 'queued during restore'),
        (err: unknown) =>
          (err as { statusCode?: number; code?: string })?.statusCode === 409 &&
          (err as { code?: string })?.code === 'RESTORE_IN_PROGRESS',
      );
    } finally {
      destBackend.endRestoreQuiesce!();
    }

    // 2. Active turn blocks restore quiesce
    turnState.beginSessionTurn(destSess.id);
    await assert.rejects(
      () => destBackend.restoreSqliteSnapshot!(rawSnapshotPath),
      (err: unknown) => (err as { code?: string })?.code === 'ACTIVE_AGENT_RUN',
    );
    turnState.releaseSession(destSess.id);

    // 3. Stage stale turnState queued images and run untrusted restoreSqliteSnapshot
    turnState.stageQueuedTaskImages('stale_task_1', [{ mimeType: 'image/png', data: 'abc' }]);
    await destBackend.restoreSqliteSnapshot!(rawSnapshotPath);

    // turnState must be cleared after restore
    assert.equal(turnState.takeQueuedTaskImages('stale_task_1'), undefined);

    // fx_side_effect_ledger must match backup snapshot and pre-restore row must be gone;
    // untrusted provider_credentials secret must be scrubbed to NULL
    {
      const db = new DatabaseSync(destDbPath, { readOnly: true });
      try {
        const ledgerRows = (
          db
            .prepare('SELECT intent_id, outcome FROM fx_side_effect_ledger ORDER BY intent_id ASC')
            .all() as Array<{ intent_id: string; outcome: string }>
        ).map((r) => ({ intent_id: r.intent_id, outcome: r.outcome }));
        assert.deepEqual(ledgerRows, [{ intent_id: 'intent_from_backup', outcome: 'returned' }]);

        const credRow = db
          .prepare(
            `SELECT api_key, oauth_access_token, oauth_refresh_token
             FROM provider_credentials
             WHERE provider_id = 'openai'`,
          )
          .get() as
          | {
              api_key: string | null;
              oauth_access_token: string | null;
              oauth_refresh_token: string | null;
            }
          | undefined;
        assert.equal(credRow?.api_key, null);
        assert.equal(credRow?.oauth_access_token, null);
        assert.equal(credRow?.oauth_refresh_token, null);
      } finally {
        db.close();
      }
    }
  } finally {
    await src.cleanup();
    await destBackend.close();
    rmSync(destRoot, { recursive: true, force: true });
  }
});

test('stalled upload to POST /api/system/backup/restore times out with HTTP 408 without locking out concurrent or subsequent restores', async () => {
  const harness = createWorkspaceHarness('stalled-upload', { language: 'en' });
  const exported = exportWorkspaceBackupArchive(harness.deps);

  const handler = createSystemRouteHandler({
    baseDataDir: harness.baseDataDir,
    wallpaperDir: null,
    preferencesStorePath: harness.preferencesStorePath,
    binaryBodyTimeoutMs: 150,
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
  const port = address.port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Start a stalled upload (declares 1024 bytes, sends 8 bytes, never finishes)
    const stalledResponsePromise = new Promise<{ status: number; body: string }>(
      (resolve, reject) => {
        const req = httpRequest(
          {
            hostname: '127.0.0.1',
            port,
            path: '/api/system/backup/restore',
            method: 'POST',
            headers: {
              'Content-Type': 'application/octet-stream',
              'Content-Length': '1024',
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
            res.on('end', () => {
              resolve({
                status: res.statusCode ?? 0,
                body: Buffer.concat(chunks).toString('utf8'),
              });
            });
          },
        );
        req.on('error', reject);
        req.write(Buffer.from('partial!'));
        // Intentionally do not call req.end() so the upload stalls
      },
    );

    // Give the stalled request a moment to reach the server and start reading
    await new Promise((r) => setTimeout(r, 30));

    // 2. Concurrent restore request while the first upload is still stalled MUST NOT get HTTP 409
    const concurrentRes = await fetch(`${baseUrl}/api/system/backup/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: new Uint8Array(exported.archive),
    });
    assert.equal(concurrentRes.status, 200);
    const concurrentBody = (await concurrentRes.json()) as { ok: boolean; restored: boolean };
    assert.equal(concurrentBody.ok, true);
    assert.equal(concurrentBody.restored, true);

    // 3. Stalled upload must fail with HTTP 408
    const stalledRes = await stalledResponsePromise;
    assert.equal(stalledRes.status, 408);
    const stalledJson = JSON.parse(stalledRes.body) as { errorCode?: string };
    assert.equal(stalledJson.errorCode, 'UPLOAD_TIMEOUT');

    // 4. Subsequent restore request after the 408 timeout must succeed with HTTP 200 (not 409)
    const followUpRes = await fetch(`${baseUrl}/api/system/backup/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: new Uint8Array(exported.archive),
    });
    assert.equal(followUpRes.status, 200);
    const followUpBody = (await followUpRes.json()) as { ok: boolean; restored: boolean };
    assert.equal(followUpBody.ok, true);
    assert.equal(followUpBody.restored, true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await harness.cleanup();
  }
});

test('export and restore block guest-planted symlinks at .hi0, .hi0/artifacts, and .hi0/artifacts/<id>', async () => {
  const src = createWorkspaceHarness('symlink-src', { language: 'en' });
  const dest = createWorkspaceHarness('symlink-dest', { language: 'zh-Hans' });
  const outsideRoot = mkdtempSync(join(tmpdir(), 'hi0-backup-outside-'));
  const outsideReadDir = join(outsideRoot, 'outside-read');
  const outsideWriteDir = join(outsideRoot, 'outside-write');
  mkdirSync(outsideReadDir, { recursive: true });
  mkdirSync(outsideWriteDir, { recursive: true });
  writeFileSync(join(outsideReadDir, 'canary.txt'), 'HOST_SECRET_CANARY', 'utf8');
  writeFileSync(join(outsideWriteDir, 'sentinel.txt'), 'KEEP_INTACT', 'utf8');

  try {
    const pub = await src.artifactService.publish({
      title: 'Legit Artifact',
      html: '<!doctype html><html><body>legit-v1</body></html>',
    });
    const artId = pub.artifact.id;

    // Produce a clean backup archive before tampering with source workspace
    const cleanExport = exportWorkspaceBackupArchive(src.deps);
    assert.ok(
      cleanExport.manifest.files.some((f) => f.path === `artifacts/${artId}/v1/index.html`),
      'Clean export should include artifact version HTML',
    );

    // 1. Export check: replace <spaceDir>/.hi0/artifacts/<artId> with symlink to outsideReadDir
    const srcArtifactsRoot = src.artifactService.store.getArtifactsRootDir()!;
    const srcArtDir = join(srcArtifactsRoot, artId);
    rmSync(srcArtDir, { recursive: true, force: true });
    symlinkSync(outsideReadDir, srcArtDir, 'dir');

    const exportedWithArtSymlink = exportWorkspaceBackupArchive(src.deps);
    assert.equal(
      exportedWithArtSymlink.manifest.files.some((f) => f.path.includes('canary.txt')),
      false,
      'Export must not follow symlinked artifact directory to read outside files',
    );
    assert.equal(
      exportedWithArtSymlink.archive.includes(Buffer.from('HOST_SECRET_CANARY')),
      false,
      'Exported archive bytes must not contain outside-workspace canary content',
    );

    // 2. Export check: symlink at .hi0/artifacts itself must abort with WorkspaceBackupError
    rmSync(srcArtifactsRoot, { recursive: true, force: true });
    symlinkSync(outsideReadDir, srcArtifactsRoot, 'dir');
    assert.throws(
      () => exportWorkspaceBackupArchive(src.deps),
      (err: unknown) =>
        err instanceof WorkspaceBackupError && err.code === 'UNSAFE_ARTIFACT_PATH',
      'Export must reject symlinked .hi0/artifacts directory',
    );

    // 3. Export check: symlink at .hi0 itself must abort with WorkspaceBackupError
    const srcHi0Dir = join(src.spaceDir, '.hi0');
    rmSync(srcHi0Dir, { recursive: true, force: true });
    symlinkSync(outsideReadDir, srcHi0Dir, 'dir');
    assert.throws(
      () => exportWorkspaceBackupArchive(src.deps),
      (err: unknown) =>
        err instanceof WorkspaceBackupError && err.code === 'UNSAFE_ARTIFACT_PATH',
      'Export must reject symlinked .hi0 directory',
    );

    // 4. Restore check: plant symlink at <destSpaceDir>/.hi0/artifacts/<artId> -> outsideWriteDir
    //    and a dangling symlink at <destSpaceDir>/.hi0/artifacts/<danglingId>
    const destArtifactsRoot = dest.artifactService.store.getArtifactsRootDir()!;
    mkdirSync(destArtifactsRoot, { recursive: true });
    const destArtLink = join(destArtifactsRoot, artId);
    const danglingId = 'a'.repeat(26);
    const destDanglingLink = join(destArtifactsRoot, danglingId);
    symlinkSync(outsideWriteDir, destArtLink, 'dir');
    symlinkSync(join(outsideRoot, 'does-not-exist'), destDanglingLink, 'dir');

    await restoreWorkspaceBackupArchive(cleanExport.archive, dest.deps);

    assert.equal(
      existsSync(join(outsideWriteDir, 'v1', 'index.html')),
      false,
      'Restore must not write artifact files through a planted symlink into outsideWriteDir',
    );
    assert.equal(readFileSync(join(outsideWriteDir, 'sentinel.txt'), 'utf8'), 'KEEP_INTACT');
    assert.equal(
      lstatSync(destArtLink).isSymbolicLink(),
      false,
      'Planted artifact symlink must be replaced with a real directory',
    );
    assert.equal(lstatSync(destArtLink).isDirectory(), true);
    assert.equal(existsSync(join(destArtLink, 'v1', 'index.html')), true);
    assert.throws(
      () => lstatSync(destDanglingLink),
      (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ENOENT',
      'Dangling artifact symlink must be removed during restore cleanup',
    );

    // 5. Restore check: symlink at .hi0/artifacts itself must abort before any mutation or rmSync
    dest.deps.saveSystemPreferences({ ...dest.getPrefs(), language: 'zh-Hans' });
    rmSync(destArtifactsRoot, { recursive: true, force: true });
    symlinkSync(outsideWriteDir, destArtifactsRoot, 'dir');

    await assert.rejects(
      () => restoreWorkspaceBackupArchive(cleanExport.archive, dest.deps),
      (err: unknown) =>
        err instanceof WorkspaceBackupError && err.code === 'UNSAFE_ARTIFACT_PATH',
      'Restore must reject symlinked .hi0/artifacts directory',
    );
    assert.equal(existsSync(join(outsideWriteDir, 'v1', 'index.html')), false);
    assert.equal(readFileSync(join(outsideWriteDir, 'sentinel.txt'), 'utf8'), 'KEEP_INTACT');
    assert.equal(
      dest.getPrefs().language,
      'zh-Hans',
      'Preferences must remain untouched when restore aborts on unsafe artifact root',
    );

    // 6. Restore check: symlink at .hi0 itself must abort before any mutation
    const destHi0Dir = join(dest.spaceDir, '.hi0');
    rmSync(destHi0Dir, { recursive: true, force: true });
    symlinkSync(outsideWriteDir, destHi0Dir, 'dir');
    await assert.rejects(
      () => restoreWorkspaceBackupArchive(cleanExport.archive, dest.deps),
      (err: unknown) =>
        err instanceof WorkspaceBackupError && err.code === 'UNSAFE_ARTIFACT_PATH',
      'Restore must reject symlinked .hi0 directory',
    );
    assert.equal(readFileSync(join(outsideWriteDir, 'sentinel.txt'), 'utf8'), 'KEEP_INTACT');
  } finally {
    await src.cleanup();
    await dest.cleanup();
    rmSync(outsideRoot, { recursive: true, force: true });
  }
});

test('restore rollback removes planted artifact symlink instead of writing outside workspace', async () => {
  const src = createWorkspaceHarness('rb-sym-src', { language: 'zh-Hans' });
  const dest = createWorkspaceHarness('rb-sym-dest', { language: 'en' });
  const outsideWriteDir = mkdtempSync(join(tmpdir(), 'hi0-backup-rb-outside-'));

  try {
    await src.artifactService.publish({
      title: 'Backup Artifact',
      html: '<!doctype html><html><body>from-backup</body></html>',
    });
    const exported = exportWorkspaceBackupArchive(src.deps);

    const existing = await dest.artifactService.publish({
      title: 'Local Artifact',
      html: '<!doctype html><html><body>local-v1</body></html>',
    });
    const existingId = existing.artifact.id;
    const destArtifactsRoot = dest.artifactService.store.getArtifactsRootDir()!;

    // Inject a failure right after restore writes, planting a symlink at existingId before rollback runs
    const origInvalidate = dest.artifactService.store.invalidateCache.bind(dest.artifactService.store);
    let failOnce = true;
    dest.artifactService.store.invalidateCache = () => {
      if (failOnce) {
        failOnce = false;
        const target = join(destArtifactsRoot, existingId);
        rmSync(target, { recursive: true, force: true });
        symlinkSync(outsideWriteDir, target, 'dir');
        throw new Error('Simulated mid-restore failure with planted rollback symlink');
      }
      origInvalidate();
    };

    await assert.rejects(
      () => restoreWorkspaceBackupArchive(exported.archive, dest.deps),
      (err: unknown) =>
        err instanceof WorkspaceBackupError &&
        err.code === 'RESTORE_FAILED' &&
        err.message.includes('rolled back'),
    );

    assert.equal(
      existsSync(join(outsideWriteDir, 'v1', 'index.html')),
      false,
      'Rollback must not write restored files through a planted symlink into outsideWriteDir',
    );
    const recoveredPath = join(destArtifactsRoot, existingId);
    assert.equal(lstatSync(recoveredPath).isSymbolicLink(), false);
    assert.equal(lstatSync(recoveredPath).isDirectory(), true);
    assert.equal(existsSync(join(recoveredPath, 'v1', 'index.html')), true);
  } finally {
    await src.cleanup();
    await dest.cleanup();
    rmSync(outsideWriteDir, { recursive: true, force: true });
  }
});

