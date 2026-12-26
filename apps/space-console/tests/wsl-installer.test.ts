import assert from 'node:assert/strict';
import test from 'node:test';
import { setLocale, t } from '../src/i18n';
import {
  deriveWslInstallerState,
  formatWslRowSub,
  requestWslInstall,
  type WslInstallSnapshot,
} from '../src/lib/use-wsl-installer';
import {
  applyHubStatusPayload,
  getHubStatusSnapshot,
} from '../src/stores/hub-status-store';

function makeWslSnapshot(overrides: Partial<WslInstallSnapshot> = {}): WslInstallSnapshot {
  return {
    phase: 'idle',
    version: '2.7.14.0',
    downloadedBytes: 0,
    totalBytes: 0,
    percent: 0,
    speedBps: 0,
    sourceUrl: null,
    msiPath: null,
    needsReboot: false,
    error: null,
    updatedAt: 0,
    ...overrides,
  };
}

test('hub-status-store preserves bootstrap.needsReboot and detects needsReboot transitions', () => {
  applyHubStatusPayload({
    ok: true,
    vm: { waylandReady: false, vmRunning: false },
    bootstrap: {
      phase: 'need_container_cli',
      runtimeEngine: 'wsl2',
      needsReboot: false,
      error: 'WSL2 虚拟化未启用（0x80370102）',
      errorCode: 'CONTAINER_CLI_MISSING',
      containerDownloadUrl: 'https://learn.microsoft.com/windows/wsl/install',
    },
  });

  const before = getHubStatusSnapshot().bootstrapIssue;
  assert.ok(before);
  assert.equal(before.needsReboot, false);
  assert.equal(before.error, 'WSL2 虚拟化未启用（0x80370102）');
  assert.equal(before.runtimeEngine, 'wsl2');

  // Flipping only needsReboot must update the stored bootstrapIssue reference
  applyHubStatusPayload({
    ok: true,
    vm: { waylandReady: false, vmRunning: false },
    bootstrap: {
      phase: 'need_container_cli',
      runtimeEngine: 'wsl2',
      needsReboot: true,
      error: 'WSL2 虚拟化未启用（0x80370102）',
      errorCode: 'CONTAINER_CLI_MISSING',
      containerDownloadUrl: 'https://learn.microsoft.com/windows/wsl/install',
    },
  });

  const after = getHubStatusSnapshot().bootstrapIssue;
  assert.ok(after);
  assert.notEqual(after, before);
  assert.equal(after.needsReboot, true);
});

test('deriveWslInstallerState derives needsReboot and BIOS/kernel diagnostics from Hub bootstrap without local install click', () => {
  const biosError =
    'WSL2 虚拟化未启用（0x80370102）：请在 BIOS/UEFI 中开启虚拟化（Intel VT-x / AMD-V）。';
  const biosState = deriveWslInstallerState({
    installer: null,
    bootstrap: { needsReboot: false, error: biosError },
  });
  assert.equal(biosState.needsReboot, false);
  assert.equal(biosState.busy, false);
  assert.equal(biosState.diagnosticText, biosError);

  const kernelError = 'WSL2 内核组件需要更新（0x800701bc）。';
  const kernelState = deriveWslInstallerState({
    installer: null,
    bootstrap: { needsReboot: false, error: kernelError },
  });
  assert.equal(kernelState.diagnosticText, kernelError);

  const hubRebootState = deriveWslInstallerState({
    installer: null,
    bootstrap: { needsReboot: true, error: null },
  });
  assert.equal(hubRebootState.needsReboot, true);
  assert.equal(hubRebootState.diagnosticText, null);
});

test('deriveWslInstallerState tracks downloading, verifying, installing, needs_reboot, and error transitions', () => {
  const preInstallError = '未检测到已启用的 WSL2，请点击“一键启用 WSL2”完成安装。';

  const downloading = deriveWslInstallerState({
    installer: makeWslSnapshot({
      phase: 'downloading',
      percent: 42.6,
      speedBps: 5_000_000,
      needsReboot: false,
      error: null,
    }),
    bootstrap: { needsReboot: false, error: preInstallError },
  });
  assert.equal(downloading.phase, 'downloading');
  assert.equal(downloading.percent, 43);
  assert.equal(downloading.busy, true);
  assert.equal(downloading.needsReboot, false);

  const installing = deriveWslInstallerState({
    installer: makeWslSnapshot({
      phase: 'installing',
      percent: 100,
      speedBps: 0,
      needsReboot: false,
      error: null,
    }),
    bootstrap: { needsReboot: false, error: preInstallError },
  });
  assert.equal(installing.phase, 'installing');
  assert.equal(installing.busy, true);

  // Local needs_reboot supersedes stale pre-install bootstrap.error so reboot prompt is shown
  const rebooting = deriveWslInstallerState({
    installer: makeWslSnapshot({
      phase: 'needs_reboot',
      percent: 100,
      speedBps: 0,
      needsReboot: true,
      error: null,
    }),
    bootstrap: { needsReboot: false, error: preInstallError },
  });
  assert.equal(rebooting.needsReboot, true);
  assert.equal(rebooting.busy, false);
  assert.equal(rebooting.diagnosticText, null);

  // Installer error overrides bootstrap.error and never triggers reboot even if needsReboot is set
  const failed = deriveWslInstallerState({
    installer: makeWslSnapshot({
      phase: 'error',
      percent: 0,
      speedBps: 0,
      needsReboot: true,
      error: 'UAC elevation cancelled',
    }),
    bootstrap: { needsReboot: false, error: preInstallError },
  });
  assert.equal(failed.busy, false);
  assert.equal(failed.needsReboot, false);
  assert.equal(failed.installerError, 'UAC elevation cancelled');
  assert.equal(failed.diagnosticText, 'UAC elevation cancelled');
});

test('formatWslRowSub displays installing status instead of subNeedInstall during installing phase', async () => {
  await setLocale('en', { persist: false, syncStorage: false });

  assert.equal(
    formatWslRowSub({ phase: 'downloading', percent: 64, speedLabel: '8.0 MB/s' }),
    '64% · 8.0 MB/s',
  );
  assert.equal(
    formatWslRowSub({ phase: 'verifying', percent: 100, speedLabel: '' }),
    t('onboarding.os.subVerifying'),
  );
  assert.equal(
    formatWslRowSub({ phase: 'installing', percent: 100, speedLabel: '' }),
    t('onboarding.os.wslInstalling'),
  );
  assert.notEqual(
    formatWslRowSub({ phase: 'installing', percent: 100, speedLabel: '' }),
    t('onboarding.os.subNeedInstall'),
  );
  assert.equal(
    formatWslRowSub({ phase: 'idle', percent: 0, speedLabel: '' }),
    t('onboarding.os.subNeedInstall'),
  );
});

test('requestWslInstall posts to /api/system/bootstrap/install-wsl and normalizes success, reboot, and error states', async () => {
  let calledUrl = '';
  let calledMethod = '';
  let calledBody = '';

  const okRes = await requestWslInstall((async (input, init) => {
    calledUrl = String(input);
    calledMethod = init?.method ?? '';
    calledBody = String(init?.body ?? '');
    const installer: WslInstallSnapshot = makeWslSnapshot({
      phase: 'downloading',
      percent: 12,
      speedBps: 1024,
      needsReboot: false,
      error: null,
    });
    return new Response(JSON.stringify({ ok: true, installer }), { status: 200 });
  }) as typeof fetch);

  assert.equal(calledUrl, '/api/system/bootstrap/install-wsl');
  assert.equal(calledMethod, 'POST');
  assert.equal(calledBody, JSON.stringify({ async: true }));
  assert.equal(okRes.ok, true);
  assert.equal(okRes.installer?.phase, 'downloading');
  assert.equal(okRes.needsReboot, false);
  assert.equal(okRes.error, null);

  const rebootRes = await requestWslInstall((async () => {
    return new Response(
      JSON.stringify({
        ok: true,
        installer: {
          phase: 'needs_reboot',
          percent: 100,
          speedBps: 0,
          needsReboot: true,
          error: null,
        },
      }),
      { status: 200 },
    );
  }) as typeof fetch);
  assert.equal(rebootRes.ok, true);
  assert.equal(rebootRes.needsReboot, true);

  const errWithRebootFlagRes = await requestWslInstall((async () => {
    return new Response(
      JSON.stringify({
        ok: true,
        installer: {
          phase: 'error',
          percent: 100,
          speedBps: 0,
          needsReboot: true,
          error: 'msiexec failed (exitCode=1618)',
        },
      }),
      { status: 200 },
    );
  }) as typeof fetch);
  assert.equal(errWithRebootFlagRes.ok, false);
  assert.equal(errWithRebootFlagRes.needsReboot, false);
  assert.equal(errWithRebootFlagRes.done, false);
  assert.equal(errWithRebootFlagRes.error, 'msiexec failed (exitCode=1618)');

  const failRes = await requestWslInstall((async () => {
    return new Response(JSON.stringify({ ok: false, error: 'Driver unavailable' }), {
      status: 500,
    });
  }) as typeof fetch);
  assert.equal(failRes.ok, false);
  assert.equal(failRes.error, 'Driver unavailable');

  const netErrRes = await requestWslInstall((async () => {
    throw new Error('network down');
  }) as typeof fetch);
  assert.equal(netErrRes.ok, false);
  assert.ok(netErrRes.error);
});
