import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ArtifactService } from '../src/artifacts/artifact-service.js';
import { HostConnectorVault } from '../src/connectors/connector-vault.js';
import { createDurableManagedAgentBackend } from '../src/managed-agent-durable-backend.js';
import type { ManagedAgentHost } from '../src/managed-agent-host.js';
import type { SystemPreferences } from '../src/routes/system-routes.js';
import {
  exportWorkspaceBackupArchive,
  restoreWorkspaceBackupArchive,
  type WorkspaceBackupDeps,
} from '../src/workspace-backup.js';

function makeDefaultPreferences(): SystemPreferences {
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
  };
}

function createHarness(label: string) {
  const rootDir = mkdtempSync(join(tmpdir(), `hi0-post-restore-hub-${label}-`));
  const baseDataDir = join(rootDir, 'data');
  const spaceDir = join(rootDir, 'space');
  mkdirSync(baseDataDir, { recursive: true });
  mkdirSync(spaceDir, { recursive: true });

  let prefs = makeDefaultPreferences();
  const preferencesStorePath = join(baseDataDir, 'preferences.json');
  writeFileSync(preferencesStorePath, JSON.stringify(prefs, null, 2), 'utf8');

  const dbPath = join(baseDataDir, 'managed-agent', 'managed-agent.sqlite');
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
    { dbPath },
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
    normalizeLanguage: (val, fallback) => (val === 'zh-Hans' || val === 'en' ? val : fallback),
    normalizeNetworkPrefs: (_val, fallback) => fallback,
    normalizeScenes: (val, fallback) => (Array.isArray(val) ? val : fallback),
    getConnectorVault: () => vault,
    getArtifactService: () => artifactService,
    getManagedAgentHost: () => managedHostShim,
  };

  return {
    rootDir,
    dbPath,
    backend,
    deps,
    cleanup: async () => {
      await backend.close();
      await artifactService.close();
      rmSync(rootDir, { recursive: true, force: true });
    },
  };
}

test('restoreSqliteSnapshot recovers mid-turn sessions, task queue, foreign boot_id queue rows, and in_flight side-effect intents, and allows back-to-back restores without HTTP 409', async () => {
  const src = createHarness('midturn-src');
  const dst = createHarness('midturn-dst');
  try {
    // Seed sessions and dirty mid-turn rows in src SQLite snapshot
    const sRun = src.backend.createSession({ title: 'Running session' });
    const sWaitQ = src.backend.createSession({ title: 'Waiting question session' });
    const sWaitH = src.backend.createSession({ title: 'Waiting human session' });

    const snapPath = join(src.rootDir, 'midturn.sqlite');
    src.backend.exportSqliteSnapshot!(snapPath);

    // Mutate the exported snapshot to simulate a legacy mid-turn backup captured during active turns
    const snapDb = new DatabaseSync(snapPath);
    try {
      const now = Date.now();
      snapDb
        .prepare(`UPDATE managed_sessions SET status = 'running', updated_at = ? WHERE id = ?`)
        .run(now, sRun.id);
      snapDb
        .prepare(
          `UPDATE managed_sessions SET status = 'waiting_question', pending_question_json = ?, updated_at = ? WHERE id = ?`,
        )
        .run(JSON.stringify({ questionId: 'q1', questions: [] }), now, sWaitQ.id);
      snapDb
        .prepare(`UPDATE managed_sessions SET status = 'waiting_human', updated_at = ? WHERE id = ?`)
        .run(now, sWaitH.id);

      snapDb
        .prepare(
          `INSERT INTO managed_task_queue (id, session_id, title, prompt, status, priority, queued_at, created_at, updated_at)
           VALUES ('tq_run', ?, 'Active task', 'do work', 'running', 'MEDIUM', ?, ?, ?)`,
        )
        .run(sRun.id, now, now, now);
      snapDb
        .prepare(
          `INSERT INTO managed_task_queue (id, session_id, title, prompt, status, priority, queued_at, created_at, updated_at)
           VALUES ('tq_queued', ?, 'Queued task', 'later', 'queued', 'MEDIUM', ?, ?, ?)`,
        )
        .run(sRun.id, now, now, now);

      snapDb
        .prepare(
          `INSERT INTO fx_world_queue (message_id, queue_name, idempotency_key, payload_json, status, attempt, available_at, boot_id, created_at, updated_at)
           VALUES ('q_foreign', 'turn-q', NULL, '{}', 'delivering', 1, ?, 'foreign_boot_xyz', ?, ?)`,
        )
        .run(now, now, now);

      snapDb
        .prepare(
          `INSERT INTO fx_side_effect_ledger (intent_id, session_id, tool_name, args_hash, args_summary, outcome, boot_id, result_summary, error_message, created_at, updated_at)
           VALUES ('se_inflight', ?, 'send_email', 'hash1', '{}', 'in_flight', 'foreign_boot_xyz', NULL, NULL, ?, ?)`,
        )
        .run(sRun.id, now, now);
    } finally {
      snapDb.close();
    }

    // 1st restore into dst
    await dst.backend.restoreSqliteSnapshot!(snapPath, { preserveCredentials: false });

    const sessions = dst.backend.listSessions(20);
    assert.equal(sessions.length, 3);
    for (const s of sessions) {
      assert.equal(s.status, 'idle', `session ${s.id} should be recovered to idle`);
      assert.equal(s.pendingQuestion ?? null, null, `session ${s.id} pendingQuestion should be cleared`);
    }

    // Inspect dst SQLite directly for task queue, fx_world_queue, and fx_side_effect_ledger
    const dstDb = new DatabaseSync(dst.dbPath);
    try {
      const tqRows = (
        dstDb
          .prepare(`SELECT id, status FROM managed_task_queue ORDER BY id ASC`)
          .all() as Array<{ id: string; status: string }>
      ).map((r) => ({ id: r.id, status: r.status }));
      assert.deepEqual(tqRows, [
        { id: 'tq_queued', status: 'queued' },
        { id: 'tq_run', status: 'failed' },
      ]);

      const worldQ = dstDb
        .prepare(`SELECT message_id, status, boot_id FROM fx_world_queue WHERE message_id = 'q_foreign'`)
        .get() as { message_id: string; status: string; boot_id: string | null } | undefined;
      assert.equal(worldQ?.status, 'pending');
      assert.equal(worldQ?.boot_id, null);

      const ledger = dstDb
        .prepare(`SELECT intent_id, outcome FROM fx_side_effect_ledger WHERE intent_id = 'se_inflight'`)
        .get() as { intent_id: string; outcome: string } | undefined;
      assert.equal(ledger?.outcome, 'unknown');
    } finally {
      dstDb.close();
    }

    // 2nd back-to-back restore must succeed without HTTP 409 ACTIVE_AGENT_RUN
    const secondRes = await dst.backend.restoreSqliteSnapshot!(snapPath, { preserveCredentials: false });
    assert.equal(secondRes.conversations, 3);
  } finally {
    await src.cleanup();
    await dst.cleanup();
  }
});

test('restoreSqliteSnapshot scrubs credentials and clears in-memory OAuth credentials when preserveCredentials is false', async () => {
  const h = createHarness('oauth-scrub');
  try {
    h.backend.updateProviderConfig({
      provider: 'anthropic',
      apiKey: 'sk-ant-pre-restore-secret',
      model: 'claude-sonnet-4-20250514',
    });
    assert.equal(h.backend.isConfigured(), true);

    const snapPath = join(h.rootDir, 'with-creds.sqlite');
    h.backend.exportSqliteSnapshot!(snapPath);

    // Inject an OAuth credential row into the snapshot as well
    const snapDb = new DatabaseSync(snapPath);
    try {
      const now = Date.now();
      snapDb
        .prepare(
          `INSERT OR REPLACE INTO provider_credentials (provider_id, api_key, oauth_access_token, oauth_refresh_token, oauth_expires_at, oauth_account_label, base_url, model, updated_at)
           VALUES ('codex', NULL, 'oauth_tok_secret', 'oauth_ref_secret', ?, 'user@example.com', NULL, 'gpt-5', ?)`,
        )
        .run(now + 3_600_000, now);
    } finally {
      snapDb.close();
    }

    await h.backend.restoreSqliteSnapshot!(snapPath, { preserveCredentials: false });

    const checkDb = new DatabaseSync(h.dbPath);
    try {
      const rows = checkDb
        .prepare(
          `SELECT provider_id, api_key, oauth_access_token, oauth_refresh_token FROM provider_credentials`,
        )
        .all() as Array<{
        provider_id: string;
        api_key: string | null;
        oauth_access_token: string | null;
        oauth_refresh_token: string | null;
      }>;
      assert.ok(rows.length >= 2);
      for (const row of rows) {
        assert.equal(row.api_key, null);
        assert.equal(row.oauth_access_token, null);
        assert.equal(row.oauth_refresh_token, null);
      }
    } finally {
      checkDb.close();
    }
    assert.equal(h.backend.isConfigured(), false);
  } finally {
    await h.cleanup();
  }
});

test('exportWorkspaceBackupArchive normalizes transient mid-turn rows in exported snapshot without mutating live DB', async () => {
  const h = createHarness('export-normalize');
  const dst = createHarness('export-restore-dst');
  try {
    const s1 = h.backend.createSession({ title: 'Live active session' });

    // Mark live rows as mid-turn directly in live SQLite
    const liveDb = new DatabaseSync(h.dbPath);
    try {
      const now = Date.now();
      liveDb
        .prepare(
          `UPDATE managed_sessions SET status = 'running', pending_question_json = ?, updated_at = ? WHERE id = ?`,
        )
        .run(JSON.stringify({ questionId: 'q_live', questions: [] }), now, s1.id);
      liveDb
        .prepare(
          `INSERT INTO managed_task_queue (id, session_id, title, prompt, status, priority, queued_at, created_at, updated_at)
           VALUES ('tq_live', ?, 'Live task', 'prompt', 'running', 'MEDIUM', ?, ?, ?)`,
        )
        .run(s1.id, now, now, now);
      liveDb
        .prepare(
          `INSERT INTO fx_world_queue (message_id, queue_name, idempotency_key, payload_json, status, attempt, available_at, boot_id, created_at, updated_at)
           VALUES ('q_live', 'turn-q', NULL, '{}', 'delivering', 1, ?, 'live_boot_1', ?, ?)`,
        )
        .run(now, now, now);
      liveDb
        .prepare(
          `INSERT INTO fx_side_effect_ledger (intent_id, session_id, tool_name, args_hash, args_summary, outcome, boot_id, result_summary, error_message, created_at, updated_at)
           VALUES ('se_live', ?, 'send_email', 'h_live', '{}', 'in_flight', 'live_boot_1', NULL, NULL, ?, ?)`,
        )
        .run(s1.id, now, now);
    } finally {
      liveDb.close();
    }

    // Export backup while session is running (must not block or mutate live DB)
    const exported = exportWorkspaceBackupArchive(h.deps);

    // Live DB must remain untouched
    const verifyLive = new DatabaseSync(h.dbPath);
    try {
      const sess = verifyLive
        .prepare(`SELECT status, pending_question_json FROM managed_sessions WHERE id = ?`)
        .get(s1.id) as { status: string; pending_question_json: string | null };
      assert.equal(sess.status, 'running');
      assert.notEqual(sess.pending_question_json, null);

      const qRow = verifyLive
        .prepare(`SELECT status, boot_id FROM fx_world_queue WHERE message_id = 'q_live'`)
        .get() as { status: string; boot_id: string | null };
      assert.equal(qRow.status, 'delivering');
      assert.equal(qRow.boot_id, 'live_boot_1');
    } finally {
      verifyLive.close();
    }

    // Restore exported archive into clean dst and verify normalized state + back-to-back restore
    await restoreWorkspaceBackupArchive(exported.archive, dst.deps);
    const restoredSessions = dst.backend.listSessions(10);
    assert.equal(restoredSessions.length, 1);
    assert.equal(restoredSessions[0]!.status, 'idle');
    assert.equal(restoredSessions[0]!.pendingQuestion ?? null, null);

    // Second restore of the same archive must also succeed
    await restoreWorkspaceBackupArchive(exported.archive, dst.deps);
  } finally {
    await h.cleanup();
    await dst.cleanup();
  }
});

test('restoreSqliteSnapshot rolls back cleanly on invalid snapshot and resumes normal operation', async () => {
  const h = createHarness('rollback');
  try {
    const existing = h.backend.createSession({ title: 'Existing session before failed restore' });
    const badPath = join(h.rootDir, 'corrupt.sqlite');
    writeFileSync(badPath, 'not a valid sqlite file', 'utf8');

    await assert.rejects(() => h.backend.restoreSqliteSnapshot!(badPath));

    // Previous DB state must be preserved
    const sessions = h.backend.listSessions(10);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]!.id, existing.id);

    // Quiesce must have exited cleanly so a subsequent valid restore works
    const validSnap = join(h.rootDir, 'valid.sqlite');
    h.backend.exportSqliteSnapshot!(validSnap);
    const res = await h.backend.restoreSqliteSnapshot!(validSnap);
    assert.equal(res.conversations, 1);
  } finally {
    await h.cleanup();
  }
});
