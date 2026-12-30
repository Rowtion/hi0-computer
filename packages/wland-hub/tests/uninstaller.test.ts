import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { EXPECTED_BUNDLE_IDENTIFIER } from '../src/app-updater.js';
import { HostMcpRegistry } from '../src/host-mcp.js';
import { createHubServer } from '../src/server.js';
import {
  buildDetachedMacCleanupScript,
  executeUninstall,
  getWorkspaceProtectionReason,
  inspectUninstallPlan,
  makeDefaultExecFn,
  removeAppDataTree,
  resolveHostAppDataPaths,
  resolveRemovableMacAppBundle,
  type UninstallExecResult,
} from '../src/uninstaller.js';

function makeTempDir(prefix = 'hi0-uninstall-test-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function createFakeAppBundle(bundlePath: string, bundleId: string): void {
  mkdirSync(join(bundlePath, 'Contents'), { recursive: true });
  writeFileSync(
    join(bundlePath, 'Contents', 'Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key>
  <string>${bundleId}</string>
</dict></plist>`,
    'utf8',
  );
}

test('getWorkspaceProtectionReason guards home dir, system dirs, symlinks, and source repos', () => {
  const home = makeTempDir();
  try {
    assert.ok(getWorkspaceProtectionReason('/', home, 'darwin'));
    assert.ok(getWorkspaceProtectionReason(home, home, 'darwin'));
    assert.ok(getWorkspaceProtectionReason(join(home, 'Desktop'), home, 'darwin'));

    const gitRepo = join(home, 'Hi0');
    mkdirSync(join(gitRepo, '.git'), { recursive: true });
    assert.match(getWorkspaceProtectionReason(gitRepo, home, 'darwin') ?? '', /\.git/);

    const pkgRepo = join(home, 'my-project');
    mkdirSync(pkgRepo, { recursive: true });
    writeFileSync(join(pkgRepo, 'package.json'), '{"name":"demo"}\n', 'utf8');
    assert.match(getWorkspaceProtectionReason(pkgRepo, home, 'darwin') ?? '', /package\.json/);

    const safeWorkspace = join(home, 'Hi0-Computer');
    mkdirSync(safeWorkspace, { recursive: true });
    assert.equal(getWorkspaceProtectionReason(safeWorkspace, home, 'darwin'), null);

    const linkedWorkspace = join(home, 'linked-space');
    symlinkSync(safeWorkspace, linkedWorkspace);
    assert.match(getWorkspaceProtectionReason(linkedWorkspace, home, 'darwin') ?? '', /symlink/i);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('resolveRemovableMacAppBundle validates bundle identifier and rejects build/volume paths', () => {
  const home = makeTempDir();
  try {
    const validBundle = join(home, 'Applications', 'Hi0.app');
    createFakeAppBundle(validBundle, EXPECTED_BUNDLE_IDENTIFIER);
    assert.equal(
      resolveRemovableMacAppBundle(validBundle, home, 'darwin', { searchSystemApplications: false }),
      validBundle,
    );
    assert.equal(
      resolveRemovableMacAppBundle(validBundle, home, 'linux', { searchSystemApplications: false }),
      null,
    );
    assert.equal(
      resolveRemovableMacAppBundle(null, home, 'darwin', { searchSystemApplications: false }),
      null,
    );

    const wrongIdBundle = join(home, 'Applications', 'Other.app');
    createFakeAppBundle(wrongIdBundle, 'com.example.other');
    assert.equal(
      resolveRemovableMacAppBundle(wrongIdBundle, home, 'darwin', { searchSystemApplications: false }),
      null,
    );

    const distBundle = join(home, 'repo', 'dist', 'Hi0.app');
    createFakeAppBundle(distBundle, EXPECTED_BUNDLE_IDENTIFIER);
    assert.equal(
      resolveRemovableMacAppBundle(distBundle, home, 'darwin', { searchSystemApplications: false }),
      null,
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('inspectUninstallPlan and executeUninstall cleanly remove macOS runtime, MCP, skill, logs/caches and keep workspace by default', async () => {
  const home = makeTempDir();
  try {
    const baseDataDir = join(home, 'Library', 'Application Support', 'Hi0');
    const logsDir = join(home, 'Library', 'Logs', 'Hi0');
    const cacheDir = join(home, 'Library', 'Caches', 'Hi0');
    const workspaceDir = join(home, 'Hi0-Computer');
    const skillDir = join(home, '.agents', 'skills', 'hi0-computer');
    const bundlePath = join(home, 'Applications', 'Hi0.app');

    mkdirSync(baseDataDir, { recursive: true });
    mkdirSync(logsDir, { recursive: true });
    mkdirSync(cacheDir, { recursive: true });
    mkdirSync(workspaceDir, { recursive: true });
    mkdirSync(skillDir, { recursive: true });
    createFakeAppBundle(bundlePath, EXPECTED_BUNDLE_IDENTIFIER);

    writeFileSync(join(baseDataDir, 'space.json'), JSON.stringify({ spaceDir: workspaceDir }), 'utf8');
    writeFileSync(join(logsDir, 'hi0-hub.log'), 'hello log\n', 'utf8');
    writeFileSync(join(cacheDir, 'cache.bin'), '12345', 'utf8');
    writeFileSync(join(workspaceDir, 'report.md'), '# Important User Output\n', 'utf8');
    writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: hi0-computer\n---\n', 'utf8');

    // Seed an installed Codex MCP config
    mkdirSync(join(home, '.codex'), { recursive: true });
    const registry = new HostMcpRegistry({
      homeDir: home,
      hubUrl: 'http://127.0.0.1:1108',
      stdioCommand: process.execPath,
      stdioScriptPath: '/tmp/stdio.js',
    });
    registry.install('codex', { confirmWrite: true });

    const calls: Array<{ file: string; args: string[] }> = [];
    const mockExec = async (file: string, args: string[]): Promise<UninstallExecResult> => {
      calls.push({ file, args });
      if (file === 'container' && args[0] === '--version') {
        return { ok: true, stdout: 'container CLI version 1.7.1', stderr: '' };
      }
      if (file === 'container' && args[0] === 'list') {
        return { ok: true, stdout: 'ID IMAGE STATE\nhi0-computer hi0-runtime:v1 running\n', stderr: '' };
      }
      if (file === 'container' && args[0] === 'image' && args[1] === 'ls') {
        return { ok: true, stdout: 'NAME TAG DIGEST\nhi0-runtime v1 sha256:abc\n', stderr: '' };
      }
      return { ok: true, stdout: '', stderr: '' };
    };

    const plan = await inspectUninstallPlan({
      platform: 'darwin',
      homeDir: home,
      env: {},
      baseDataDir,
      appBundlePath: bundlePath,
      execFn: mockExec,
    });

    assert.equal(plan.runtimeKind, 'apple-container');
    assert.deepEqual(plan.containers, ['hi0-computer']);
    assert.deepEqual(plan.images, ['hi0-runtime:v1']);
    assert.equal(plan.connectedMcpClients.length, 1);
    assert.equal(plan.connectedMcpClients[0]?.id, 'codex');
    assert.deepEqual(plan.installedSkillDirs, [skillDir]);
    assert.equal(plan.workspaceDir, workspaceDir);
    assert.equal(plan.workspaceProtectedReason, null);
    assert.equal(plan.appBundlePath, bundlePath);
    assert.equal(plan.appleContainerInstalled, true);
    assert.ok(plan.estimatedAppDataBytes > 0);

    // Dry run must NOT modify anything
    calls.length = 0;
    const dryRes = await executeUninstall(
      { dryRun: true, removeAppBundle: true, stopContainerEngine: true, removeWorkspace: true },
      {
        platform: 'darwin',
        homeDir: home,
        env: {},
        baseDataDir,
        appBundlePath: bundlePath,
        execFn: mockExec,
      },
    );
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.dryRun, true);
    assert.equal(dryRes.willQuit, false);
    assert.equal(existsSync(skillDir), true);
    assert.equal(existsSync(logsDir), true);
    assert.equal(existsSync(workspaceDir), true);

    // Execute real uninstall (keeping workspace safe by default, scheduling app bundle trash)
    calls.length = 0;
    let detachedArgs: { shellPid: number | null; appBundlePath: string | null; baseDataDir: string | null } | null =
      null;
    const realRes = await executeUninstall(
      {
        removeRuntime: true,
        removeMcpAndSkills: true,
        removeAppData: true,
        removeWorkspace: false,
        stopContainerEngine: true,
        removeAppBundle: true,
      },
      {
        platform: 'darwin',
        homeDir: home,
        env: {},
        baseDataDir,
        appBundlePath: bundlePath,
        shellPid: 4242,
        execFn: mockExec,
        spawnDetachedCleanupFn: (args) => {
          detachedArgs = args;
        },
      },
    );

    assert.equal(realRes.ok, true);
    assert.equal(realRes.willQuit, true);
    assert.ok(calls.some((c) => c.file === 'container' && c.args.join(' ') === 'stop -t 5 hi0-computer'));
    assert.ok(calls.some((c) => c.file === 'container' && c.args.join(' ') === 'delete --force hi0-computer'));
    assert.ok(calls.some((c) => c.file === 'container' && c.args.join(' ') === 'image delete hi0-runtime:v1'));
    assert.ok(calls.some((c) => c.file === 'container' && c.args.join(' ') === 'system stop'));

    // MCP entry, skill, logs & caches are gone; workspace is untouched; baseDataDir deferred to detached helper
    const codexToml = readFileSync(join(home, '.codex', 'config.toml'), 'utf8');
    assert.equal(codexToml.includes('[mcp_servers.hi0]'), false);
    assert.equal(existsSync(skillDir), false);
    assert.equal(existsSync(logsDir), false);
    assert.equal(existsSync(cacheDir), false);
    assert.equal(existsSync(join(workspaceDir, 'report.md')), true);
    assert.deepEqual(detachedArgs, {
      shellPid: 4242,
      appBundlePath: bundlePath,
      baseDataDir,
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('executeUninstall supports WSL 2 on Windows and Docker on Linux', async () => {
  const home = makeTempDir();
  try {
    const winCalls: string[] = [];
    const winRes = await executeUninstall(
      { removeAppData: false, removeMcpAndSkills: false },
      {
        platform: 'win32',
        homeDir: home,
        env: {},
        baseDataDir: join(home, 'AppData', 'Local', 'Hi0'),
        execFn: async (file, args) => {
          winCalls.push(`${file} ${args.join(' ')}`);
          if (args[0] === '-l') return { ok: true, stdout: 'Ubuntu\r\nHi0Computer\r\n', stderr: '' };
          return { ok: true, stdout: '', stderr: '' };
        },
      },
    );
    assert.equal(winRes.ok, true);
    assert.ok(winCalls.includes('wsl.exe --terminate Hi0Computer'));
    assert.ok(winCalls.includes('wsl.exe --unregister Hi0Computer'));

    const linuxCalls: string[] = [];
    const linuxRes = await executeUninstall(
      { removeAppData: false, removeMcpAndSkills: false },
      {
        platform: 'linux',
        homeDir: home,
        env: {},
        baseDataDir: join(home, '.local', 'share', 'hi0'),
        execFn: async (file, args) => {
          linuxCalls.push(`${file} ${args.join(' ')}`);
          if (args[0] === 'ps') return { ok: true, stdout: 'hi0-computer\thi0-runtime:v1\n', stderr: '' };
          if (args[0] === 'images') return { ok: true, stdout: 'hi0-runtime:v1\n', stderr: '' };
          return { ok: true, stdout: '', stderr: '' };
        },
      },
    );
    assert.equal(linuxRes.ok, true);
    assert.ok(linuxCalls.includes('docker rm -f hi0-computer'));
    assert.ok(linuxCalls.includes('docker rmi -f hi0-runtime:v1'));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('Hub uninstall endpoints enforce confirm flag, support dryRun, and clean legacy .hi0.bak & hi0-space artifacts', async () => {
  const home = makeTempDir();
  const baseDataDir = join(home, 'data');
  mkdirSync(baseDataDir, { recursive: true });
  // Seed legacy .hi0.bak artifact to verify cleanup
  const legacyBak = join(home, '.claude.json.hi0.bak');
  writeFileSync(legacyBak, '{}', 'utf8');

  const mockExec = async (): Promise<UninstallExecResult> => ({
    ok: true,
    stdout: '',
    stderr: '',
  });

  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    baseDataDir,
    hostHomeDir: home,
    uninstallerDeps: {
      platform: 'darwin',
      homeDir: home,
      env: {},
      appBundlePath: null,
      execFn: mockExec,
    },
  });

  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };

    const planRes = await fetch(`${hub.url}/api/system/uninstall-plan`, { headers: authHeaders });
    assert.equal(planRes.status, 200);
    const planJson = (await planRes.json()) as { ok: boolean; plan: { runtimeKind: string } };
    assert.equal(planJson.ok, true);
    assert.equal(planJson.plan.runtimeKind, 'apple-container');

    const missingConfirm = await fetch(`${hub.url}/api/system/uninstall`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ dryRun: true }),
    });
    assert.equal(missingConfirm.status, 400);

    const dryExec = await fetch(`${hub.url}/api/system/uninstall`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ confirm: true, dryRun: true }),
    });
    assert.equal(dryExec.status, 200);
    const dryJson = (await dryExec.json()) as { ok: boolean; result: { dryRun: boolean } };
    assert.equal(dryJson.ok, true);
    assert.equal(dryJson.result.dryRun, true);
    assert.equal(existsSync(legacyBak), true);

    const realExec = await fetch(`${hub.url}/api/system/uninstall`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({
        confirm: true,
        removeRuntime: true,
        removeMcpAndSkills: true,
        removeAppData: true,
        removeAppBundle: false,
      }),
    });
    assert.equal(realExec.status, 200);
    assert.equal(existsSync(legacyBak), false, 'Legacy .hi0.bak file must be cleaned on uninstall');
    const bootAfter = await fetch(`${hub.url}/api/system/bootstrap`, { headers: authHeaders });
    assert.equal(bootAfter.status, 200);
    const bootJson = (await bootAfter.json()) as {
      ok: boolean;
      bootstrap: { phase: string; ready: boolean };
    };
    assert.equal(bootJson.ok, true);
    assert.equal(bootJson.bootstrap.phase, 'idle');
    assert.equal(bootJson.bootstrap.ready, false);
  } finally {
    await hub.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('Windows clean uninstall preserves live WebView2 profile and skips locked EBUSY handles cleanly', async () => {
  const home = makeTempDir();
  try {
    const baseDataDir = join(home, 'AppData', 'Local', 'Hi0');
    const crashpadFile = join(baseDataDir, 'webview2', 'EBWebView', 'CrashpadMetrics-active.pma');
    const runtimeArchive = join(baseDataDir, 'downloads', 'hi0-runtime.tar.gz');
    const wslDisk = join(baseDataDir, 'wsl', 'ext4.vhdx');
    const lockedLogFile = join(baseDataDir, 'logs', 'hi0-hub.log');
    const unlockedLogFile = join(baseDataDir, 'logs', 'old-session.log');
    const spaceConfigFile = join(baseDataDir, 'space.json');

    mkdirSync(join(baseDataDir, 'webview2', 'EBWebView'), { recursive: true });
    mkdirSync(join(baseDataDir, 'downloads'), { recursive: true });
    mkdirSync(join(baseDataDir, 'wsl'), { recursive: true });
    mkdirSync(join(baseDataDir, 'logs'), { recursive: true });

    writeFileSync(crashpadFile, 'active-crashpad-pma', 'utf8');
    writeFileSync(runtimeArchive, '1234567890', 'utf8');
    writeFileSync(wslDisk, 'vhdx-bytes', 'utf8');
    writeFileSync(lockedLogFile, 'active log\n', 'utf8');
    writeFileSync(unlockedLogFile, 'stale log\n', 'utf8');
    writeFileSync(spaceConfigFile, '{"initialized":true,"spaceDir":"C:\\\\Users\\\\tester\\\\Hi0"}\n', 'utf8');

    const beforePlan = await inspectUninstallPlan({
      platform: 'win32',
      homeDir: home,
      env: {},
      baseDataDir,
      execFn: async () => ({ ok: true, stdout: '', stderr: '' }),
    });
    assert.equal(beforePlan.appDataPaths[0]?.exists, true);
    // Excludes crashpadFile ('active-crashpad-pma', 19 bytes)
    assert.ok(beforePlan.estimatedAppDataBytes > 0);
    assert.equal(
      beforePlan.estimatedAppDataBytes,
      Buffer.byteLength('1234567890') +
        Buffer.byteLength('vhdx-bytes') +
        Buffer.byteLength('active log\n') +
        Buffer.byteLength('stale log\n') +
        Buffer.byteLength('{"initialized":true,"spaceDir":"C:\\\\Users\\\\tester\\\\Hi0"}\n'),
    );

    const ebusyRm: typeof rmSync = (p, opts) => {
      const target = String(p);
      if (target === crashpadFile || target === lockedLogFile || target === join(baseDataDir, 'logs')) {
        const err = Object.assign(new Error(`EBUSY: resource busy or locked, unlink '${target}'`), {
          code: 'EBUSY',
        });
        throw err;
      }
      rmSync(p, opts);
    };

    const res = await executeUninstall(
      {
        removeRuntime: false,
        removeMcpAndSkills: false,
        removeAppData: true,
        removeWorkspace: false,
        removeAppBundle: false,
      },
      {
        platform: 'win32',
        homeDir: home,
        env: {},
        baseDataDir,
        rmFn: ebusyRm,
        execFn: async () => ({ ok: true, stdout: '', stderr: '' }),
      },
    );

    assert.equal(res.ok, true);
    assert.deepEqual(res.errors, []);
    assert.equal(existsSync(crashpadFile), true);
    assert.equal(existsSync(runtimeArchive), false);
    assert.equal(existsSync(wslDisk), false);
    assert.equal(existsSync(spaceConfigFile), false);
    assert.equal(existsSync(unlockedLogFile), false);
    assert.equal(existsSync(lockedLogFile), true);

    const afterWithLockedLog = await inspectUninstallPlan({
      platform: 'win32',
      homeDir: home,
      env: {},
      baseDataDir,
      execFn: async () => ({ ok: true, stdout: '', stderr: '' }),
    });
    assert.equal(afterWithLockedLog.estimatedAppDataBytes, Buffer.byteLength('active log\n'));

    // Once only the preserved `webview2` profile remains, inspectUninstallPlan reports 0 B
    rmSync(join(baseDataDir, 'logs'), { recursive: true, force: true });
    const afterPlan = await inspectUninstallPlan({
      platform: 'win32',
      homeDir: home,
      env: {},
      baseDataDir,
      execFn: async () => ({ ok: true, stdout: '', stderr: '' }),
    });
    assert.equal(afterPlan.estimatedAppDataBytes, 0);
    assert.equal(afterPlan.appDataPaths[0]?.exists, false);

    // Direct helper check: non-preserved EBUSY directory still cleans unlocked siblings
    mkdirSync(join(baseDataDir, 'logs'), { recursive: true });
    writeFileSync(lockedLogFile, 'active log\n', 'utf8');
    writeFileSync(unlockedLogFile, 'retry stale log\n', 'utf8');
    removeAppDataTree(join(baseDataDir, 'logs'), {
      platform: 'win32',
      rmFn: ebusyRm,
    });
    assert.equal(existsSync(unlockedLogFile), false);
    assert.equal(existsSync(lockedLogFile), true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('Windows externalUninstall mode includes and deletes webview2 and removes %LOCALAPPDATA%\\Hi0 completely', async () => {
  const home = makeTempDir();
  try {
    const baseDataDir = join(home, 'AppData', 'Local', 'Hi0');
    const crashpadFile = join(baseDataDir, 'webview2', 'EBWebView', 'CrashpadMetrics-active.pma');
    const configFile = join(baseDataDir, 'space.json');
    mkdirSync(join(baseDataDir, 'webview2', 'EBWebView'), { recursive: true });
    writeFileSync(crashpadFile, 'active-crashpad-pma', 'utf8');
    writeFileSync(configFile, '{"initialized":true}\n', 'utf8');

    const defaultPlan = await inspectUninstallPlan({
      platform: 'win32',
      homeDir: home,
      env: {},
      baseDataDir,
      execFn: async () => ({ ok: true, stdout: '', stderr: '' }),
    });
    assert.equal(defaultPlan.estimatedAppDataBytes, Buffer.byteLength('{"initialized":true}\n'));

    const externalPlan = await inspectUninstallPlan(
      {
        platform: 'win32',
        homeDir: home,
        env: {},
        baseDataDir,
        execFn: async () => ({ ok: true, stdout: '', stderr: '' }),
      },
      { externalUninstall: true },
    );
    assert.equal(externalPlan.appDataPaths[0]?.exists, true);
    assert.equal(
      externalPlan.estimatedAppDataBytes,
      Buffer.byteLength('active-crashpad-pma') + Buffer.byteLength('{"initialized":true}\n'),
    );

    const res = await executeUninstall(
      {
        removeRuntime: false,
        removeMcpAndSkills: false,
        removeAppData: true,
        removeWorkspace: false,
        removeAppBundle: false,
        externalUninstall: true,
      },
      {
        platform: 'win32',
        homeDir: home,
        env: {},
        baseDataDir,
        execFn: async () => ({ ok: true, stdout: '', stderr: '' }),
      },
    );

    assert.equal(res.ok, true);
    assert.deepEqual(res.errors, []);
    assert.equal(existsSync(crashpadFile), false);
    assert.equal(existsSync(join(baseDataDir, 'webview2')), false);
    assert.equal(existsSync(baseDataDir), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('executeUninstall deletes both hi0-apply-* and hi0-win-update-stage-* staging directories in tmpdir', async () => {
  const home = makeTempDir();
  const applyDir = makeTempDir('hi0-apply-');
  const winStageDir = makeTempDir('hi0-win-update-stage-');
  try {
    const baseDataDir = join(home, 'AppData', 'Local', 'Hi0');
    mkdirSync(baseDataDir, { recursive: true });
    writeFileSync(join(applyDir, 'payload.txt'), 'apply', 'utf8');
    writeFileSync(join(winStageDir, 'Hi0-0.4.0-setup.exe'), 'setup', 'utf8');

    const dryRes = await executeUninstall(
      {
        removeRuntime: false,
        removeMcpAndSkills: false,
        removeAppData: true,
        dryRun: true,
      },
      {
        platform: 'win32',
        homeDir: home,
        env: {},
        baseDataDir,
        execFn: async () => ({ ok: true, stdout: '', stderr: '' }),
      },
    );
    assert.equal(dryRes.ok, true);
    assert.equal(existsSync(applyDir), true);
    assert.equal(existsSync(winStageDir), true);

    const res = await executeUninstall(
      {
        removeRuntime: false,
        removeMcpAndSkills: false,
        removeAppData: true,
        externalUninstall: true,
      },
      {
        platform: 'win32',
        homeDir: home,
        env: {},
        baseDataDir,
        execFn: async () => ({ ok: true, stdout: '', stderr: '' }),
      },
    );
    assert.equal(res.ok, true);
    assert.equal(existsSync(applyDir), false);
    assert.equal(existsSync(winStageDir), false);
  } finally {
    rmSync(applyDir, { recursive: true, force: true });
    rmSync(winStageDir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('inspectUninstallPlan matches Hi0Computer from raw UTF-16LE BOM buffers emitted by wsl.exe', async () => {
  const home = makeTempDir();
  try {
    let seenEncoding: unknown;
    const utf16BomOutput = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('Hi0Computer\r\nUbuntu\r\n', 'utf16le'),
    ]);
    const fakeExecFile = (async (
      _file: string,
      _args: readonly string[],
      options?: { encoding?: unknown },
    ) => {
      seenEncoding = options?.encoding;
      return { stdout: utf16BomOutput, stderr: Buffer.alloc(0) };
    }) as unknown as Parameters<typeof makeDefaultExecFn>[2];

    const execFn = makeDefaultExecFn('win32', {}, fakeExecFile);
    const plan = await inspectUninstallPlan({
      platform: 'win32',
      homeDir: home,
      env: {},
      baseDataDir: join(home, 'AppData', 'Local', 'Hi0'),
      execFn,
    });

    assert.equal(seenEncoding, 'buffer');
    assert.deepEqual(plan.containers, ['Hi0Computer']);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('buildDetachedMacCleanupScript waits at least 15 seconds for SIGTERM teardown before removing data dir', async () => {
  const script = buildDetachedMacCleanupScript();
  const limitMatch = script.match(/while \[ "\$i" -lt (\d+) \]; do/);
  assert.ok(limitMatch, 'expected while loop bound in detached macOS cleanup script');
  const iterations = Number(limitMatch[1]);
  assert.ok(iterations >= 60, `expected at least 60 polling iterations (15s), got ${iterations}`);
  assert.match(script, /kill -TERM "\$SHELL_PID"/);
  assert.match(script, /kill -KILL "\$SHELL_PID"/);
  assert.match(script, /sleep 0\.25/);
  assert.match(script, /\/usr\/bin\/osascript/);
  assert.match(script, /with administrator privileges/);
  assert.doesNotMatch(script, /rm -rf "\$DATA_DIR".*\|\|\s*true/);
  assert.doesNotMatch(script, /mv "\$APP_BUNDLE".*\|\|\s*true/);

  if (process.platform === 'win32') return;

  const tmp = makeTempDir('hi0-mac-cleanup-script-');
  try {
    const scriptPath = join(tmp, 'cleanup.sh');
    const dataDir = join(tmp, 'data');
    const teardownResultFile = join(tmp, 'teardown-result.txt');
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(scriptPath, script, { mode: 0o700 });

    // Syntax check with /bin/sh -n
    execFileSync('/bin/sh', ['-n', scriptPath]);

    // Spawn a simulated Hi0 shell that traps SIGTERM, waits 9.5s (> 9s mac-shell teardown),
    // checks DATA_DIR still exists, then exits 0
    const child = spawn(
      process.execPath,
      [
        '-e',
        `const fs = require('node:fs');
         process.on('SIGTERM', () => {
           setTimeout(() => {
             const intact = fs.existsSync(${JSON.stringify(dataDir)});
             fs.writeFileSync(${JSON.stringify(teardownResultFile)}, intact ? 'intact' : 'missing');
             process.exit(0);
           }, 9500);
         });
         console.log('READY');
         setInterval(() => {}, 1000);`,
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );

    await new Promise<void>((resolve, reject) => {
      child.stdout?.once('data', () => resolve());
      child.once('error', reject);
      child.once('exit', (code) => reject(new Error(`child exited early: ${code}`)));
    });

    const childExitPromise = new Promise<number | null>((resolve) => {
      child.once('exit', (code) => resolve(code));
    });

    // Run cleanup script asynchronously so the parent event loop reaps the child promptly on exit
    await new Promise<void>((resolve, reject) => {
      execFile(
        '/bin/sh',
        [scriptPath, String(child.pid), '', dataDir, scriptPath],
        { timeout: 22_000 },
        (err) => (err ? reject(err) : resolve()),
      );
    });

    assert.equal(await childExitPromise, 0);
    assert.equal(
      readFileSync(teardownResultFile, 'utf8'),
      'intact',
      'DATA_DIR must remain intact until child finishes 9.5s SIGTERM teardown',
    );
    assert.equal(existsSync(dataDir), false, 'DATA_DIR should be removed after child exits');
    assert.equal(existsSync(scriptPath), false, 'cleanup script should remove itself');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('buildDetachedMacCleanupScript escalates to SIGKILL when SIGTERM is ignored and aborts deletion if process stays alive', async () => {
  if (process.platform === 'win32') return;

  const tmp = makeTempDir('hi0-mac-cleanup-sigkill-');
  try {
    // 1. Process ignores SIGTERM -> escalated to SIGKILL before DATA_DIR is removed
    const script = buildDetachedMacCleanupScript({
      initialDelaySec: 0.1,
      pollIntervalSec: 0.1,
      gracefulIterations: 4,
      killWaitIterations: 20,
    });
    const scriptPath = join(tmp, 'cleanup-kill.sh');
    const dataDir = join(tmp, 'data-kill');
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(scriptPath, script, { mode: 0o700 });
    execFileSync('/bin/sh', ['-n', scriptPath]);

    const child = spawn(
      process.execPath,
      [
        '-e',
        `process.on('SIGTERM', () => {});
         console.log('READY');
         setInterval(() => {}, 1000);`,
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );

    await new Promise<void>((resolve, reject) => {
      child.stdout?.once('data', () => resolve());
      child.once('error', reject);
      child.once('exit', (code) => reject(new Error(`child exited early: ${code}`)));
    });

    const childTermination = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve) => {
        child.once('exit', (code, signal) => resolve({ code, signal }));
      },
    );

    await new Promise<void>((resolve, reject) => {
      execFile(
        '/bin/sh',
        [scriptPath, String(child.pid), '', dataDir, scriptPath],
        { timeout: 10_000 },
        (err) => (err ? reject(err) : resolve()),
      );
    });

    const term = await childTermination;
    assert.equal(term.signal, 'SIGKILL', 'shell ignoring SIGTERM must be terminated with SIGKILL');
    assert.equal(existsSync(dataDir), false, 'DATA_DIR should be removed after SIGKILL');

    // 2. Process remains alive even after SIGKILL verification -> abort DATA_DIR and APP_BUNDLE deletion
    const aliveDataDir = join(tmp, 'data-alive');
    const aliveAppBundle = join(tmp, 'Applications', 'Hi0.app');
    const killLogFile = join(tmp, 'kill-log.txt');
    mkdirSync(aliveDataDir, { recursive: true });
    createFakeAppBundle(aliveAppBundle, EXPECTED_BUNDLE_IDENTIFIER);

    const baseScript = buildDetachedMacCleanupScript({
      initialDelaySec: 0,
      pollIntervalSec: 0.05,
      gracefulIterations: 2,
      killWaitIterations: 2,
    });
    const wrappedScript = [
      '#!/bin/sh',
      `kill() { printf '%s\\n' "$*" >> ${JSON.stringify(killLogFile)}; return 0; }`,
      ...baseScript.split('\n').slice(1),
    ].join('\n');
    const aliveScriptPath = join(tmp, 'cleanup-alive.sh');
    writeFileSync(aliveScriptPath, wrappedScript, { mode: 0o700 });

    const aliveResult = await new Promise<{ exitCode: number | null }>((resolve) => {
      execFile(
        '/bin/sh',
        [aliveScriptPath, '99999', aliveAppBundle, aliveDataDir, aliveScriptPath],
        { timeout: 10_000 },
        (err) => {
          const code =
            err && typeof (err as { code?: unknown }).code === 'number'
              ? ((err as { code: number }).code as number)
              : err
                ? 1
                : 0;
          resolve({ exitCode: code });
        },
      );
    });

    assert.equal(aliveResult.exitCode, 1, 'script must exit non-zero when SHELL_PID remains alive');
    const killLog = readFileSync(killLogFile, 'utf8');
    assert.match(killLog, /-TERM 99999/);
    assert.match(killLog, /-KILL 99999/);
    assert.equal(existsSync(aliveDataDir), true, 'DATA_DIR must NOT be deleted while process is alive');
    assert.equal(existsSync(aliveAppBundle), true, 'APP_BUNDLE must NOT be moved while process is alive');
    assert.equal(existsSync(aliveScriptPath), false, 'script should still clean up itself on abort');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('buildDetachedMacCleanupScript moves writable bundles directly and invokes elevated osascript for non-writable bundles', async () => {
  if (process.platform === 'win32') return;

  const tmp = makeTempDir('hi0-mac-cleanup-perm-');
  const roParent = join(tmp, 'ro-apps');
  const roBundle = join(roParent, 'Hi0.app');
  try {
    const fakeHome = join(tmp, 'home');
    mkdirSync(join(fakeHome, '.Trash'), { recursive: true });

    // 1. Writable bundle moves directly to $HOME/.Trash without osascript
    const rwBundle = join(tmp, 'rw-apps', 'Hi0.app');
    createFakeAppBundle(rwBundle, EXPECTED_BUNDLE_IDENTIFIER);
    const osascriptLog = join(tmp, 'osascript-args.txt');
    const osascriptStdin = join(tmp, 'osascript-stdin.txt');
    const mockOsascript = join(tmp, 'mock-osascript.sh');
    writeFileSync(
      mockOsascript,
      [
        '#!/bin/sh',
        `printf '%s\\n' "$@" > ${JSON.stringify(osascriptLog)}`,
        `cat > ${JSON.stringify(osascriptStdin)}`,
        'exit "${MOCK_OSASCRIPT_EXIT:-0}"',
        '',
      ].join('\n'),
      { mode: 0o700 },
    );

    const rwScript = buildDetachedMacCleanupScript({
      initialDelaySec: 0,
      osascriptPath: mockOsascript,
    });
    const rwScriptPath = join(tmp, 'cleanup-rw.sh');
    writeFileSync(rwScriptPath, rwScript, { mode: 0o700 });

    await new Promise<void>((resolve, reject) => {
      execFile(
        '/bin/sh',
        [rwScriptPath, '', rwBundle, '', rwScriptPath],
        { timeout: 10_000, env: { ...process.env, HOME: fakeHome } },
        (err) => (err ? reject(err) : resolve()),
      );
    });

    assert.equal(existsSync(rwBundle), false, 'writable bundle should be moved out of original path');
    assert.equal(existsSync(osascriptLog), false, 'osascript must not run for writable bundle');
    const trashed = readdirSync(join(fakeHome, '.Trash')).filter((f) => f.startsWith('Hi0-') && f.endsWith('.app'));
    assert.equal(trashed.length, 1, 'writable bundle should be moved into ~/.Trash');

    // 2. Non-writable bundle triggers elevated osascript path
    createFakeAppBundle(roBundle, EXPECTED_BUNDLE_IDENTIFIER);
    chmodSync(roBundle, 0o555);
    chmodSync(roParent, 0o555);

    const roScript = buildDetachedMacCleanupScript({
      initialDelaySec: 0,
      osascriptPath: mockOsascript,
    });
    const roScriptPath = join(tmp, 'cleanup-ro.sh');
    writeFileSync(roScriptPath, roScript, { mode: 0o700 });

    await new Promise<void>((resolve, reject) => {
      execFile(
        '/bin/sh',
        [roScriptPath, '', roBundle, '', roScriptPath],
        { timeout: 10_000, env: { ...process.env, HOME: fakeHome, MOCK_OSASCRIPT_EXIT: '0' } },
        (err) => (err ? reject(err) : resolve()),
      );
    });

    assert.equal(existsSync(osascriptLog), true, 'osascript must be invoked for non-writable bundle');
    const capturedArgs = readFileSync(osascriptLog, 'utf8').trim().split('\n');
    assert.equal(capturedArgs[0], '-');
    assert.equal(capturedArgs[1], roBundle);
    assert.equal(capturedArgs[2], join(fakeHome, '.Trash'));
    assert.match(capturedArgs[3] ?? '', /Hi0-\d+-\d+\.app$/);

    const capturedScript = readFileSync(osascriptStdin, 'utf8');
    assert.match(capturedScript, /quoted form of \(item 1 of argv\)/);
    assert.match(capturedScript, /\[ ! -L \\"\$APP_BUNDLE\\" \] && \[ -d \\"\$APP_BUNDLE\\" \]/);
    assert.match(capturedScript, /do shell script trashCmd with administrator privileges/);

    // 3. Elevated osascript failure propagates non-zero exit code (not swallowed by || true)
    const roFailScriptPath = join(tmp, 'cleanup-ro-fail.sh');
    writeFileSync(roFailScriptPath, roScript, { mode: 0o700 });
    const failExitCode = await new Promise<number>((resolve) => {
      execFile(
        '/bin/sh',
        [roFailScriptPath, '', roBundle, '', roFailScriptPath],
        { timeout: 10_000, env: { ...process.env, HOME: fakeHome, MOCK_OSASCRIPT_EXIT: '1' } },
        (err) => resolve(err ? 1 : 0),
      );
    });
    assert.equal(failExitCode, 1, 'osascript elevation failure must propagate non-zero exit code');
  } finally {
    try {
      chmodSync(roParent, 0o755);
      chmodSync(roBundle, 0o755);
    } catch {
      // Ignore if not created
    }
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('executeUninstall reports administrator elevation requirement when macOS app bundle is not writable', async () => {
  const home = makeTempDir();
  try {
    const baseDataDir = join(home, 'Library', 'Application Support', 'Hi0');
    const bundlePath = join(home, 'Applications', 'Hi0.app');
    mkdirSync(baseDataDir, { recursive: true });
    createFakeAppBundle(bundlePath, EXPECTED_BUNDLE_IDENTIFIER);

    const dryRes = await executeUninstall(
      {
        removeRuntime: false,
        removeMcpAndSkills: false,
        removeAppData: false,
        removeAppBundle: true,
        dryRun: true,
      },
      {
        platform: 'darwin',
        homeDir: home,
        env: {},
        baseDataDir,
        appBundlePath: bundlePath,
        isPathWritableFn: () => false,
        execFn: async () => ({ ok: true, stdout: '', stderr: '' }),
      },
    );
    assert.equal(dryRes.ok, true);
    const dryBundleStep = dryRes.steps.find((s) => s.id === 'app-bundle');
    assert.equal(dryBundleStep?.status, 'dry_run');
    assert.match(dryBundleStep?.detail ?? '', /administrator privileges required/i);

    let spawned = false;
    const realRes = await executeUninstall(
      {
        removeRuntime: false,
        removeMcpAndSkills: false,
        removeAppData: false,
        removeAppBundle: true,
      },
      {
        platform: 'darwin',
        homeDir: home,
        env: {},
        baseDataDir,
        appBundlePath: bundlePath,
        isPathWritableFn: () => false,
        execFn: async () => ({ ok: true, stdout: '', stderr: '' }),
        spawnDetachedCleanupFn: () => {
          spawned = true;
        },
      },
    );
    assert.equal(realRes.ok, true);
    assert.equal(realRes.willQuit, true);
    assert.equal(spawned, true);
    const realBundleStep = realRes.steps.find((s) => s.id === 'app-bundle');
    assert.equal(realBundleStep?.status, 'removed');
    assert.match(realBundleStep?.detail ?? '', /administrator privileges required/i);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('executeUninstall deletes macOS Keychain secrets before detached cleanup, scopes custom data dir, supports dryRun, and reports errors', async () => {
  const home = makeTempDir();
  try {
    const defaultDataDir = join(home, 'Library', 'Application Support', 'Hi0');
    const customDataDir = join(home, 'custom-hi0-data');
    const bundlePath = join(home, 'Applications', 'Hi0.app');
    const bundledHelperPath = join(bundlePath, 'Contents', 'MacOS', 'Hi0');
    const envHelperPath = join(home, 'custom-vault-helper');

    mkdirSync(defaultDataDir, { recursive: true });
    mkdirSync(customDataDir, { recursive: true });
    createFakeAppBundle(bundlePath, EXPECTED_BUNDLE_IDENTIFIER);
    mkdirSync(join(bundlePath, 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(bundledHelperPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    writeFileSync(envHelperPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    // 1. Default data dir + bundled helper: runs before spawnDetachedCleanupFn, omits --data-dir
    const events: string[] = [];
    const defaultRes = await executeUninstall(
      {
        removeRuntime: false,
        removeMcpAndSkills: false,
        removeAppData: true,
        removeAppBundle: true,
      },
      {
        platform: 'darwin',
        homeDir: home,
        env: {},
        baseDataDir: defaultDataDir,
        appBundlePath: bundlePath,
        execFn: async (file, args) => {
          if (file !== 'container') {
            events.push(`exec:${file}:${args.join(' ')}`);
          }
          return { ok: true, stdout: '', stderr: '' };
        },
        spawnDetachedCleanupFn: () => {
          events.push('spawn-detached');
        },
      },
    );

    assert.equal(defaultRes.ok, true);
    assert.deepEqual(defaultRes.errors, []);
    assert.deepEqual(events, [
      `exec:${bundledHelperPath}:--hi0-vault delete gemini-api-key`,
      `exec:${bundledHelperPath}:--hi0-vault delete provider-secrets-v1`,
      'spawn-detached',
    ]);
    assert.deepEqual(
      defaultRes.steps.find((s) => s.id === 'keychain-secrets'),
      {
        id: 'keychain-secrets',
        status: 'removed',
        detail: 'Removed macOS Keychain secrets (gemini-api-key, provider-secrets-v1)',
      },
    );

    // 2. Custom data dir + HI0_SECRET_VAULT_HELPER env override: passes --data-dir <customDataDir>
    const customCalls: Array<{ file: string; args: string[] }> = [];
    const customRes = await executeUninstall(
      {
        removeRuntime: false,
        removeMcpAndSkills: false,
        removeAppData: true,
        removeAppBundle: false,
      },
      {
        platform: 'darwin',
        homeDir: home,
        env: { HI0_SECRET_VAULT_HELPER: envHelperPath },
        baseDataDir: customDataDir,
        appBundlePath: null,
        execFn: async (file, args) => {
          if (file !== 'container') {
            customCalls.push({ file, args });
          }
          return { ok: true, stdout: '', stderr: '' };
        },
      },
    );
    assert.equal(customRes.ok, true);
    assert.deepEqual(customCalls, [
      {
        file: envHelperPath,
        args: ['--hi0-vault', 'delete', 'gemini-api-key', '--data-dir', customDataDir],
      },
      {
        file: envHelperPath,
        args: ['--hi0-vault', 'delete', 'provider-secrets-v1', '--data-dir', customDataDir],
      },
    ]);

    // 3. Dry-run reports keychain-secrets without executing helper
    let dryExecCalled = false;
    const dryRes = await executeUninstall(
      {
        removeRuntime: false,
        removeMcpAndSkills: false,
        removeAppData: true,
        removeAppBundle: false,
        dryRun: true,
      },
      {
        platform: 'darwin',
        homeDir: home,
        env: { HI0_SECRET_VAULT_HELPER: envHelperPath },
        baseDataDir: defaultDataDir,
        appBundlePath: null,
        execFn: async (file) => {
          if (file !== 'container') {
            dryExecCalled = true;
          }
          return { ok: true, stdout: '', stderr: '' };
        },
      },
    );
    assert.equal(dryRes.ok, true);
    assert.equal(dryExecCalled, false);
    assert.deepEqual(
      dryRes.steps.find((s) => s.id === 'keychain-secrets'),
      {
        id: 'keychain-secrets',
        status: 'dry_run',
        detail: 'Would delete macOS Keychain secrets (gemini-api-key, provider-secrets-v1)',
      },
    );

    // 4. Keychain deletion failure is recorded in errors and steps
    const failRes = await executeUninstall(
      {
        removeRuntime: false,
        removeMcpAndSkills: false,
        removeAppData: true,
        removeAppBundle: false,
      },
      {
        platform: 'darwin',
        homeDir: home,
        env: { HI0_SECRET_VAULT_HELPER: envHelperPath },
        baseDataDir: defaultDataDir,
        appBundlePath: null,
        execFn: async (_file, args) => {
          if (args[2] === 'provider-secrets-v1') {
            return { ok: false, stdout: '', stderr: 'keychain locked', error: 'exit code 1' };
          }
          return { ok: true, stdout: '', stderr: '' };
        },
      },
    );
    assert.equal(failRes.ok, false);
    assert.ok(failRes.errors.some((e) => e.includes('provider-secrets-v1')));
    const failStep = failRes.steps.find((s) => s.id === 'keychain-secrets');
    assert.equal(failStep?.status, 'error');
    assert.match(failStep?.detail ?? '', /provider-secrets-v1/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('macOS uninstall discovers and removes hi0-runtime, hi0-snapshot, and hi0-rollback images across two-column and single-column formats', async () => {
  const home = makeTempDir();
  try {
    const baseDataDir = join(home, 'Library', 'Application Support', 'Hi0');
    mkdirSync(baseDataDir, { recursive: true });

    const calls: Array<{ file: string; args: string[] }> = [];
    const mockExec = async (file: string, args: string[]): Promise<UninstallExecResult> => {
      calls.push({ file, args });
      if (file === 'container' && args[0] === '--version') {
        return { ok: true, stdout: 'container CLI version 1.7.1', stderr: '' };
      }
      if (file === 'container' && args[0] === 'list') {
        return {
          ok: true,
          stdout: [
            'ID               IMAGE                                  STATE',
            'hi0-computer     hi0-runtime:v1                         running',
            'snap-restored    hi0-snapshot:snap-01                   stopped',
            'rb-temp          ghcr.io/rowtion/hi0-rollback:1700-abc  stopped',
            'user-alpine      alpine:latest                          running',
            '',
          ].join('\n'),
          stderr: '',
        };
      }
      if (file === 'container' && args[0] === 'image' && args[1] === 'ls') {
        return {
          ok: true,
          stdout: [
            'NAME                           TAG          DIGEST',
            'hi0-runtime                    v1           sha256:111',
            'hi0-runtime:v1                 sha256:111',
            'hi0-snapshot                   snap-01      sha256:222',
            'hi0-snapshot:snap-02           sha256:333',
            'HI0-ROLLBACK                   1700-abc     sha256:444',
            'hi0-rollback:1700-def          sha256:555',
            'localhost:5000/hi0-runtime     v2           sha256:666',
            'localhost:5000/hi0-runtime:v2  sha256:666',
            'ghcr.io/rowtion/hi0-snapshot   <none>       sha256:777',
            'hi0-runtime:<none>             sha256:888',
            'alpine                         latest       sha256:999',
            'ubuntu:24.04                   sha256:aaa',
            'my-hi0-runtime                 v1           sha256:bbb',
            'hi0-runtime-fork               v1           sha256:ccc',
            'hi0-runtime:5000/ubuntu        latest       sha256:ddd',
            '',
          ].join('\n'),
          stderr: '',
        };
      }
      return { ok: true, stdout: '', stderr: '' };
    };

    const plan = await inspectUninstallPlan({
      platform: 'darwin',
      homeDir: home,
      env: {},
      baseDataDir,
      appBundlePath: null,
      execFn: mockExec,
    });

    assert.deepEqual(plan.containers, ['hi0-computer', 'snap-restored', 'rb-temp']);
    assert.deepEqual(plan.images, [
      'hi0-runtime:v1',
      'hi0-snapshot:snap-01',
      'hi0-snapshot:snap-02',
      'HI0-ROLLBACK:1700-abc',
      'hi0-rollback:1700-def',
      'localhost:5000/hi0-runtime:v2',
      'ghcr.io/rowtion/hi0-snapshot',
      'hi0-runtime',
    ]);

    calls.length = 0;
    const res = await executeUninstall(
      {
        removeRuntime: true,
        removeMcpAndSkills: false,
        removeAppData: false,
        removeWorkspace: false,
        removeAppBundle: false,
      },
      {
        platform: 'darwin',
        homeDir: home,
        env: {},
        baseDataDir,
        appBundlePath: null,
        execFn: mockExec,
      },
    );

    assert.equal(res.ok, true);
    const deletedContainers = calls
      .filter((c) => c.file === 'container' && c.args[0] === 'delete')
      .map((c) => c.args[2]);
    assert.deepEqual(deletedContainers, ['hi0-computer', 'snap-restored', 'rb-temp']);

    const deletedImages = calls
      .filter((c) => c.file === 'container' && c.args[0] === 'image' && c.args[1] === 'delete')
      .map((c) => c.args[2]);
    assert.deepEqual(deletedImages, [
      'hi0-runtime:v1',
      'hi0-snapshot:snap-01',
      'hi0-snapshot:snap-02',
      'HI0-ROLLBACK:1700-abc',
      'hi0-rollback:1700-def',
      'localhost:5000/hi0-runtime:v2',
      'ghcr.io/rowtion/hi0-snapshot',
      'hi0-runtime',
    ]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('macOS uninstall reports generic empty-state detail when no managed Hi0 images exist', async () => {
  const home = makeTempDir();
  try {
    const baseDataDir = join(home, 'Library', 'Application Support', 'Hi0');
    mkdirSync(baseDataDir, { recursive: true });

    const res = await executeUninstall(
      {
        removeRuntime: true,
        removeMcpAndSkills: false,
        removeAppData: false,
        removeWorkspace: false,
        removeAppBundle: false,
      },
      {
        platform: 'darwin',
        homeDir: home,
        env: {},
        baseDataDir,
        appBundlePath: null,
        execFn: async (file, args) => {
          if (file === 'container' && args[0] === '--version') {
            return { ok: true, stdout: 'container CLI version 1.7.1', stderr: '' };
          }
          if (file === 'container' && args[0] === 'list') {
            return { ok: true, stdout: 'ID IMAGE STATE\nuser-app alpine:latest running\n', stderr: '' };
          }
          if (file === 'container' && args[0] === 'image' && args[1] === 'ls') {
            return { ok: true, stdout: 'NAME TAG DIGEST\nalpine latest sha256:999\n', stderr: '' };
          }
          return { ok: true, stdout: '', stderr: '' };
        },
      },
    );

    assert.equal(res.ok, true);
    const imgStep = res.steps.find((s) => s.id === 'runtime-images');
    assert.deepEqual(imgStep, {
      id: 'runtime-images',
      status: 'skipped',
      detail: 'No Hi0 images found',
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('inspectUninstallPlan and executeUninstall skip wsl.exe when precheck reports absent WSL 2, and use resolved modern binary when present', async () => {
  const home = makeTempDir();
  try {
    const baseDataDir = join(home, 'AppData', 'Local', 'Hi0');

    // 1. Absent WSL 2 -> empty containers, runtime-wsl skipped, ZERO wsl.exe calls
    const absentCalls: Array<{ file: string; args: string[] }> = [];
    const absentDeps = {
      platform: 'win32' as const,
      homeDir: home,
      env: {},
      baseDataDir,
      precheckWslRuntimeFn: async () => ({
        hasModernWsl: false,
        hasLegacyWin10Kernel: false,
      }),
      execFn: async (file: string, args: string[]): Promise<UninstallExecResult> => {
        absentCalls.push({ file, args });
        return { ok: true, stdout: 'Hi0Computer\n', stderr: '' };
      },
    };
    const absentPlan = await inspectUninstallPlan(absentDeps);
    assert.deepEqual(absentPlan.containers, []);
    assert.equal(absentCalls.length, 0);

    const absentRes = await executeUninstall(
      { removeAppData: false, removeMcpAndSkills: false },
      absentDeps,
    );
    assert.equal(absentRes.ok, true);
    const wslStep = absentRes.steps.find((s) => s.id === 'runtime-wsl');
    assert.equal(wslStep?.status, 'skipped');
    assert.equal(absentCalls.length, 0, 'executeUninstall must not invoke wsl.exe when WSL 2 is absent');

    // 2. Modern WSL 2 detected with explicit %ProgramFiles%\WSL\wsl.exe path -> invokes resolved binary everywhere
    const modernWslPath = 'C:\\Program Files\\WSL\\wsl.exe';
    const modernCalls: Array<{ file: string; args: string[] }> = [];
    let seenEncoding: unknown;
    let seenWslUtf8: unknown;
    const modernExecFn = makeDefaultExecFn('win32', {}, async (file, args, options) => {
      modernCalls.push({ file, args: [...args] });
      seenEncoding = options?.encoding;
      seenWslUtf8 = options?.env?.WSL_UTF8;
      if (args[0] === '-l') {
        return {
          stdout: Buffer.from('Hi0Computer\r\nUbuntu\r\n', 'utf16le'),
          stderr: Buffer.alloc(0),
        };
      }
      return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    });

    const modernRes = await executeUninstall(
      { removeAppData: false, removeMcpAndSkills: false },
      {
        platform: 'win32',
        homeDir: home,
        env: {},
        baseDataDir,
        precheckWslRuntimeFn: async () => ({
          hasModernWsl: true,
          hasLegacyWin10Kernel: false,
          modernWslExePath: modernWslPath,
        }),
        execFn: modernExecFn,
      },
    );
    assert.equal(modernRes.ok, true);
    assert.equal(seenEncoding, 'buffer');
    assert.equal(seenWslUtf8, '1');
    assert.deepEqual(
      modernCalls.map((c) => `${c.file} ${c.args.join(' ')}`),
      [
        `${modernWslPath} -l -q`,
        `${modernWslPath} --terminate Hi0Computer`,
        `${modernWslPath} --unregister Hi0Computer`,
      ],
    );

    // 3. Legacy Windows 10 kernel -> invokes bare wsl.exe
    const legacyCalls: Array<{ file: string; args: string[] }> = [];
    const legacyPlan = await inspectUninstallPlan({
      platform: 'win32',
      homeDir: home,
      env: {},
      baseDataDir,
      precheckWslRuntimeFn: async () => ({
        hasModernWsl: false,
        hasLegacyWin10Kernel: true,
      }),
      execFn: async (file, args) => {
        legacyCalls.push({ file, args });
        return { ok: true, stdout: 'Hi0Computer\r\n', stderr: '' };
      },
    });
    assert.deepEqual(legacyPlan.containers, ['Hi0Computer']);
    assert.deepEqual(legacyCalls, [{ file: 'wsl.exe', args: ['-l', '-q'] }]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('resolveHostAppDataPaths on win32 includes both %LOCALAPPDATA%\\Hi0 and legacy %LOCALAPPDATA%\\Hi0Computer without duplicates', () => {
  const home = makeTempDir();
  try {
    const defaultLocalAppData = join(home, 'AppData', 'Local');
    const defaultBase = join(defaultLocalAppData, 'Hi0');
    const defaultLegacy = join(defaultLocalAppData, 'Hi0Computer');

    // Fallback to homeDir\AppData\Local when LOCALAPPDATA is unset
    assert.deepEqual(
      resolveHostAppDataPaths({
        platform: 'win32',
        homeDir: home,
        baseDataDir: defaultBase,
        env: {},
      }),
      [defaultBase, defaultLegacy],
    );

    // Respects explicit env.LOCALAPPDATA
    const customLocalAppData = join(home, 'CustomLocal');
    const customBase = join(customLocalAppData, 'Hi0');
    const customLegacy = join(customLocalAppData, 'Hi0Computer');
    assert.deepEqual(
      resolveHostAppDataPaths({
        platform: 'win32',
        homeDir: home,
        baseDataDir: customBase,
        env: { LOCALAPPDATA: customLocalAppData },
      }),
      [customBase, customLegacy],
    );

    // Deduplicates case-insensitively when baseDataDir already points to legacy Hi0Computer
    const lowerLegacy = join(customLocalAppData, 'hi0computer');
    assert.deepEqual(
      resolveHostAppDataPaths({
        platform: 'win32',
        homeDir: home,
        baseDataDir: lowerLegacy,
        env: { LOCALAPPDATA: customLocalAppData },
      }),
      [lowerLegacy],
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('Windows uninstall removes legacy %LOCALAPPDATA%\\Hi0Computer and does not follow symlinks', async () => {
  const home = makeTempDir();
  const outsideDir = makeTempDir('hi0-outside-target-');
  try {
    const localAppData = join(home, 'AppData', 'Local');
    const baseDataDir = join(localAppData, 'Hi0');
    const legacyDir = join(localAppData, 'Hi0Computer');
    const legacyLog = join(legacyDir, 'logs', 'hi0-hub.log');

    mkdirSync(baseDataDir, { recursive: true });
    mkdirSync(join(legacyDir, 'logs'), { recursive: true });
    writeFileSync(join(baseDataDir, 'space.json'), '{"initialized":true}\n', 'utf8');
    writeFileSync(legacyLog, 'legacy windows log\n', 'utf8');

    const plan = await inspectUninstallPlan(
      {
        platform: 'win32',
        homeDir: home,
        env: { LOCALAPPDATA: localAppData },
        baseDataDir,
        execFn: async () => ({ ok: true, stdout: '', stderr: '' }),
      },
      { externalUninstall: true },
    );
    assert.deepEqual(
      plan.appDataPaths.map((p) => p.path),
      [baseDataDir, legacyDir],
    );
    assert.equal(plan.appDataPaths[1]?.exists, true);
    assert.equal(plan.appDataPaths[1]?.bytes, Buffer.byteLength('legacy windows log\n'));

    const res = await executeUninstall(
      {
        removeRuntime: false,
        removeMcpAndSkills: false,
        removeAppData: true,
        removeWorkspace: false,
        removeAppBundle: false,
        externalUninstall: true,
      },
      {
        platform: 'win32',
        homeDir: home,
        env: { LOCALAPPDATA: localAppData },
        baseDataDir,
        execFn: async () => ({ ok: true, stdout: '', stderr: '' }),
      },
    );
    assert.equal(res.ok, true);
    assert.equal(existsSync(baseDataDir), false);
    assert.equal(existsSync(legacyDir), false);

    // Symlinked legacy Hi0Computer must never be followed or delete its target
    const outsideSentinel = join(outsideDir, 'keep.txt');
    writeFileSync(outsideSentinel, 'do-not-delete', 'utf8');
    symlinkSync(outsideDir, legacyDir);

    const symlinkPlan = await inspectUninstallPlan(
      {
        platform: 'win32',
        homeDir: home,
        env: { LOCALAPPDATA: localAppData },
        baseDataDir,
        execFn: async () => ({ ok: true, stdout: '', stderr: '' }),
      },
      { externalUninstall: true },
    );
    const legacyEntry = symlinkPlan.appDataPaths.find((p) => p.path === legacyDir);
    assert.equal(legacyEntry?.exists, false);

    const symlinkRes = await executeUninstall(
      {
        removeRuntime: false,
        removeMcpAndSkills: false,
        removeAppData: true,
        removeWorkspace: false,
        removeAppBundle: false,
        externalUninstall: true,
      },
      {
        platform: 'win32',
        homeDir: home,
        env: { LOCALAPPDATA: localAppData },
        baseDataDir,
        execFn: async () => ({ ok: true, stdout: '', stderr: '' }),
      },
    );
    assert.equal(symlinkRes.ok, true);
    assert.equal(existsSync(outsideSentinel), true, 'symlink target outside Hi0 data dir must remain untouched');
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('inspectUninstallPlan and executeUninstall discover and remove macOS Apple container slot containers by prefix', async () => {
  const home = makeTempDir();
  try {
    const baseDataDir = join(home, 'Library', 'Application Support', 'Hi0');
    mkdirSync(baseDataDir, { recursive: true });

    const calls: Array<{ file: string; args: string[] }> = [];
    const mockExec = async (file: string, args: string[]): Promise<UninstallExecResult> => {
      calls.push({ file, args });
      if (file === 'container' && args[0] === '--version') {
        return { ok: true, stdout: 'container CLI version 1.7.1', stderr: '' };
      }
      if (file === 'container' && args[0] === 'list') {
        return {
          ok: true,
          stdout: [
            'ID IMAGE STATE',
            'custom-vm-slot-1700000000-abcd1234 custom/image:latest running',
            'hi0-computer-slot-1700000001-ef567890 other/image:v1 stopped',
            'unrelated-app ubuntu:latest running',
          ].join('\n'),
          stderr: '',
        };
      }
      if (file === 'container' && args[0] === 'image' && args[1] === 'ls') {
        return { ok: true, stdout: 'NAME TAG DIGEST\n', stderr: '' };
      }
      return { ok: true, stdout: '', stderr: '' };
    };

    const plan = await inspectUninstallPlan({
      platform: 'darwin',
      homeDir: home,
      env: {},
      baseDataDir,
      vmName: 'custom-vm',
      execFn: mockExec,
    });
    assert.deepEqual(plan.containers.sort(), [
      'custom-vm-slot-1700000000-abcd1234',
      'hi0-computer-slot-1700000001-ef567890',
    ]);

    calls.length = 0;
    const res = await executeUninstall(
      { removeRuntime: true, removeMcpAndSkills: false, removeAppData: false, removeWorkspace: false },
      {
        platform: 'darwin',
        homeDir: home,
        env: {},
        baseDataDir,
        vmName: 'custom-vm',
        execFn: mockExec,
      },
    );
    assert.equal(res.ok, true);
    assert.ok(
      calls.some(
        (c) => c.file === 'container' && c.args.join(' ') === 'delete --force custom-vm-slot-1700000000-abcd1234',
      ),
    );
    assert.ok(
      calls.some(
        (c) => c.file === 'container' && c.args.join(' ') === 'delete --force hi0-computer-slot-1700000001-ef567890',
      ),
    );
    assert.equal(
      calls.some((c) => c.args.includes('unrelated-app')),
      false,
      'uninstaller must not touch unrelated containers',
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
