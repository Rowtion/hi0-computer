import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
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
    registry.install('codex');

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

test('buildDetachedMacCleanupScript waits at least 8 seconds for SIGTERM teardown before removing data dir', async () => {
  const script = buildDetachedMacCleanupScript();
  const limitMatch = script.match(/while \[ "\$i" -lt (\d+) \]; do/);
  assert.ok(limitMatch, 'expected while loop bound in detached macOS cleanup script');
  const iterations = Number(limitMatch[1]);
  assert.ok(iterations >= 32, `expected at least 32 polling iterations (8s), got ${iterations}`);
  assert.match(script, /kill -TERM "\$SHELL_PID"/);
  assert.match(script, /sleep 0\.25/);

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

    // Spawn a simulated Hi0 shell that traps SIGTERM, waits ~900ms, checks DATA_DIR still exists, then exits 0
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
           }, 900);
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
        { timeout: 10_000 },
        (err) => (err ? reject(err) : resolve()),
      );
    });

    assert.equal(await childExitPromise, 0);
    assert.equal(
      readFileSync(teardownResultFile, 'utf8'),
      'intact',
      'DATA_DIR must remain intact until child finishes SIGTERM teardown',
    );
    assert.equal(existsSync(dataDir), false, 'DATA_DIR should be removed after child exits');
    assert.equal(existsSync(scriptPath), false, 'cleanup script should remove itself');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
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
