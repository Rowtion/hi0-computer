import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildApiErrorPayload, sendApiError } from '../src/api-error.js';
import { MacAppUpdater } from '../src/app-updater.js';
import { createHubServer } from '../src/server.js';

function makeTempDir(prefix = 'hi0-api-error-test-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('buildApiErrorPayload and sendApiError produce structured payload and log cause on server', () => {
  const payload = buildApiErrorPayload({
    errorCode: 'UNINSTALL_PLAN_FAILED',
    error: 'Failed to inspect local uninstall plan',
    retryable: true,
    extra: { hint: 'extra-field' },
  });
  assert.deepEqual(payload, {
    ok: false,
    errorCode: 'UNINSTALL_PLAN_FAILED',
    error: 'Failed to inspect local uninstall plan',
    retryable: true,
    hint: 'extra-field',
  });

  const logged: unknown[][] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args);
  };
  let capturedStatus = 0;
  let capturedPayload: unknown = null;
  try {
    sendApiError(
      (_res, status, body) => {
        capturedStatus = status;
        capturedPayload = body;
      },
      {} as never,
      500,
      {
        errorCode: 'UNINSTALL_FAILED',
        error: 'Failed to execute uninstall',
        retryable: true,
        cause: new Error('EACCES: secret /Users/alice/private/path'),
        context: 'POST /api/system/uninstall',
      },
    );
  } finally {
    console.error = origError;
  }

  assert.equal(capturedStatus, 500);
  assert.deepEqual(capturedPayload, {
    ok: false,
    errorCode: 'UNINSTALL_FAILED',
    error: 'Failed to execute uninstall',
    retryable: true,
  });
  assert.equal(logged.length, 1);
  assert.match(String(logged[0]?.[0] ?? ''), /POST \/api\/system\/uninstall/);
  assert.match(String(logged[0]?.[1] ?? ''), /EACCES: secret \/Users\/alice\/private\/path/);
});

test('system routes return structured errorCode and never leak raw err.message strings', async () => {
  const home = makeTempDir();
  const baseDataDir = join(home, 'data');
  mkdirSync(baseDataDir, { recursive: true });

  // Fake app bundle so canSelfUpdate() is true and we can test UPDATE_NOT_READY & UPDATE_APPLY_FAILED
  const fakeAppBundle = join(home, 'Applications', 'Hi0.app');
  mkdirSync(join(fakeAppBundle, 'Contents'), { recursive: true });
  writeFileSync(
    join(fakeAppBundle, 'Contents', 'Info.plist'),
    '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>app.hi0.desktop</string></dict></plist>',
    'utf8',
  );

  const secretErrorText = 'SENSITIVE_RAW_ERR: /private/var/secret/token.key permission denied';
  const updater = new MacAppUpdater({
    platform: 'darwin',
    targetAppPath: fakeAppBundle,
    cacheDir: join(home, 'cache'),
  });

  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    baseDataDir,
    hostHomeDir: home,
    appUpdater: updater,
    uninstallerDeps: {
      platform: 'darwin',
      homeDir: home,
      env: {},
      appBundlePath: null,
      execFn: async () => {
        throw new Error(secretErrorText);
      },
    },
  });

  const origError = console.error;
  const serverLogs: string[] = [];
  console.error = (...args: unknown[]) => {
    serverLogs.push(args.map((a) => String(a)).join(' '));
  };

  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };

    // 1. /api/system/update-apply when no staged update is ready -> UPDATE_NOT_READY (400, retryable: false)
    const applyNotReady = await fetch(`${hub.url}/api/system/update-apply`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(applyNotReady.status, 400);
    const applyNotReadyJson = (await applyNotReady.json()) as {
      ok: boolean;
      errorCode: string;
      error: string;
      retryable: boolean;
    };
    assert.equal(applyNotReadyJson.ok, false);
    assert.equal(applyNotReadyJson.errorCode, 'UPDATE_NOT_READY');
    assert.equal(applyNotReadyJson.retryable, false);
    assert.ok(typeof applyNotReadyJson.error === 'string' && applyNotReadyJson.error.length > 0);

    // 2. /api/system/update-apply when applyUpdateAndRestart throws unexpected error -> UPDATE_APPLY_FAILED (500, retryable: true, no leak)
    updater.applyUpdateAndRestart = () => {
      throw new Error(secretErrorText);
    };
    const applyCrash = await fetch(`${hub.url}/api/system/update-apply`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(applyCrash.status, 500);
    const applyCrashJson = (await applyCrash.json()) as {
      ok: boolean;
      errorCode: string;
      error: string;
      retryable: boolean;
    };
    assert.equal(applyCrashJson.ok, false);
    assert.equal(applyCrashJson.errorCode, 'UPDATE_APPLY_FAILED');
    assert.equal(applyCrashJson.retryable, true);
    assert.ok(!applyCrashJson.error.includes(secretErrorText));

    // 3. /api/system/uninstall-plan when inspectUninstallPlan throws -> UNINSTALL_PLAN_FAILED (500, retryable: true, no leak)
    const planFail = await fetch(`${hub.url}/api/system/uninstall-plan`, {
      headers: authHeaders,
    });
    assert.equal(planFail.status, 500);
    const planFailJson = (await planFail.json()) as {
      ok: boolean;
      errorCode: string;
      error: string;
      retryable: boolean;
    };
    assert.equal(planFailJson.ok, false);
    assert.equal(planFailJson.errorCode, 'UNINSTALL_PLAN_FAILED');
    assert.equal(planFailJson.retryable, true);
    assert.ok(!planFailJson.error.includes(secretErrorText));

    // 4. /api/system/uninstall without confirm -> UNINSTALL_CONFIRM_REQUIRED (400, retryable: false)
    const missingConfirm = await fetch(`${hub.url}/api/system/uninstall`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ dryRun: true }),
    });
    assert.equal(missingConfirm.status, 400);
    const missingConfirmJson = (await missingConfirm.json()) as {
      ok: boolean;
      errorCode: string;
      error: string;
      retryable: boolean;
    };
    assert.equal(missingConfirmJson.ok, false);
    assert.equal(missingConfirmJson.errorCode, 'UNINSTALL_CONFIRM_REQUIRED');
    assert.equal(missingConfirmJson.retryable, false);

    // 5. /api/system/uninstall when executeUninstall throws -> UNINSTALL_FAILED (500, retryable: true, no leak)
    const execFail = await fetch(`${hub.url}/api/system/uninstall`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ confirm: true, removeRuntime: true, dryRun: true }),
    });
    assert.equal(execFail.status, 500);
    const execFailJson = (await execFail.json()) as {
      ok: boolean;
      errorCode: string;
      error: string;
      retryable: boolean;
    };
    assert.equal(execFailJson.ok, false);
    assert.equal(execFailJson.errorCode, 'UNINSTALL_FAILED');
    assert.equal(execFailJson.retryable, true);
    assert.ok(!execFailJson.error.includes(secretErrorText));

    // Verify full error details were logged on the server
    assert.ok(
      serverLogs.some((line) => line.includes(secretErrorText)),
      'expected raw exception details to be logged on the server',
    );
  } finally {
    console.error = origError;
    await hub.close();
    rmSync(home, { recursive: true, force: true });
  }
});
