import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MacAppUpdater } from '../src/app-updater.js';
import { createHubServer } from '../src/server.js';

describe('Windows reused Hub shellPid sync', () => {
  it('updates shellPid written into pending-update.json after setShellPid', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'hi0-shell-pid-sync-'));
    try {
      const installDir = join(tmp, 'Hi0');
      mkdirSync(join(installDir, 'runtime'), { recursive: true });
      writeFileSync(join(installDir, 'Hi0.exe'), 'MZ_SHELL');
      writeFileSync(join(installDir, 'hi0-updater.exe'), 'MZ_UPDATER');
      writeFileSync(join(installDir, 'unins000.exe'), 'MZ_UNINS');
      const handoffFile = join(tmp, 'pending-update.json');

      const updater = new MacAppUpdater({
        cacheDir: tmp,
        platform: 'win32',
        targetAppPath: installDir,
        shellPid: 1111,
        windowsUpdateHandoffFile: handoffFile,
        verifyWindowsAuthenticode: false,
      });

      assert.equal(updater.setShellPid(4242), 4242);
      assert.throws(() => updater.setShellPid(1), /integer greater than 1/);
      assert.throws(() => updater.setShellPid(-5), /integer greater than 1/);

      const stageDir = join(tmp, 'downloads', 'updates', 'hi0-win-update-stage-test');
      mkdirSync(stageDir, { recursive: true });
      const stagedExe = join(stageDir, 'Hi0-0.4.2-setup.exe');
      writeFileSync(stagedExe, 'MZ_SETUP');

      const internal = updater as unknown as {
        stagingRootDir: string | null;
        snapshot: { phase: string; stagedAppPath: string | null };
      };
      internal.stagingRootDir = stageDir;
      internal.snapshot.phase = 'ready_to_restart';
      internal.snapshot.stagedAppPath = stagedExe;

      updater.applyUpdateAndRestart();
      assert.equal(existsSync(handoffFile), true);
      const manifest = JSON.parse(readFileSync(handoffFile, 'utf8')) as { shellPid: number };
      assert.equal(manifest.shellPid, 4242);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('syncs shellPid via POST /api/system/shell-pid with session token', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'hi0-shell-pid-route-'));
    const sessionToken = 'a'.repeat(64);
    const installDir = join(tmp, 'Hi0');
    mkdirSync(installDir, { recursive: true });
    writeFileSync(join(installDir, 'Hi0.exe'), 'MZ_SHELL');
    const handoffFile = join(tmp, 'pending-update.json');

    const updater = new MacAppUpdater({
      cacheDir: tmp,
      platform: 'win32',
      targetAppPath: installDir,
      shellPid: 1111,
      windowsUpdateHandoffFile: handoffFile,
      verifyWindowsAuthenticode: false,
    });

    const hub = await createHubServer({
      port: 0,
      host: '127.0.0.1',
      sessionToken,
      hostBrowser: null,
      appUpdater: updater,
    });

    try {
      const baseUrl = hub.url;

      // Reject unauthenticated request
      const unauthRes = await fetch(`${baseUrl}/api/system/shell-pid`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ shellPid: 5678 }),
      });
      assert.equal(unauthRes.status, 401);

      // Reject invalid shellPid
      const badRes = await fetch(`${baseUrl}/api/system/shell-pid`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hi0-Session-Token': sessionToken,
        },
        body: JSON.stringify({ shellPid: 0 }),
      });
      assert.equal(badRes.status, 400);

      // Accept valid shellPid
      const okRes = await fetch(`${baseUrl}/api/system/shell-pid`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hi0-Session-Token': sessionToken,
        },
        body: JSON.stringify({ shellPid: 5678 }),
      });
      assert.equal(okRes.status, 200);
      const body = (await okRes.json()) as { ok: boolean; shellPid: number };
      assert.equal(body.ok, true);
      assert.equal(body.shellPid, 5678);
    } finally {
      await hub.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
