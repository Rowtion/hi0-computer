import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import {
  buildLinuxAtomicSwapScript,
  buildMacAtomicSwapScript,
  MacAppUpdater,
  moveFileSyncWithCrossDeviceFallback,
} from '../src/app-updater.js';

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function makeByteResponse(buf: Buffer, status = 200): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(buf));
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { 'content-length': String(buf.byteLength) },
  });
}

function createFakeAppBundle(dir: string, name = 'Hi0.app'): string {
  const appPath = join(dir, name);
  mkdirSync(join(appPath, 'Contents'), { recursive: true });
  writeFileSync(join(appPath, 'Contents', 'Info.plist'), '<plist></plist>');
  return appPath;
}

async function runShellScriptAsync(
  scriptPath: string,
  env?: NodeJS.ProcessEnv,
): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }> {
  return await new Promise((resolve, reject) => {
    const child = spawn('/bin/sh', [scriptPath], {
      env: env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      resolve({ code, signal, stdout, stderr });
    });
  });
}

async function waitForFile(filePath: string, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return existsSync(filePath);
}

async function spawnMockShellProcess(mode: 'ignore-sigterm' | 'exit-on-sigterm'): Promise<{
  pid: number;
  exited: Promise<number | null>;
  forceKill: () => void;
}> {
  const code =
    mode === 'ignore-sigterm'
      ? "process.on('SIGTERM', () => {}); console.log('READY'); setInterval(() => {}, 1000);"
      : "process.on('SIGTERM', () => { process.exit(0); }); console.log('READY'); setInterval(() => {}, 1000);";
  const child = spawn(process.execPath, ['-e', code], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = new Promise<number | null>((resolve) => {
    child.on('exit', (exitCode) => resolve(exitCode));
  });
  await new Promise<void>((resolve, reject) => {
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
      if (out.includes('READY')) {
        resolve();
      }
    });
    child.on('error', reject);
    child.on('exit', (exitCode) => {
      if (!out.includes('READY')) {
        reject(new Error(`Mock shell process exited prematurely with code ${exitCode}`));
      }
    });
  });
  assert.ok(typeof child.pid === 'number' && child.pid > 1, 'expected valid child PID');
  return {
    pid: child.pid,
    exited,
    forceKill: () => {
      try {
        child.kill('SIGKILL');
      } catch {
        // already exited
      }
    },
  };
}

function createFakeLinuxAppImage(filePath: string, logPath: string, tag: string): void {
  const escapedLog = logPath.replace(/'/g, "'\\''");
  writeFileSync(
    filePath,
    `#!/bin/sh\nprintf '%s:%s\\n' '${tag}' "$*" >> '${escapedLog}'\n`,
    'utf8',
  );
  chmodSync(filePath, 0o755);
}

test(
  'buildLinuxAtomicSwapScript escalates with SIGTERM, swaps atomically, cleans up hi0-apply-*, and relaunches',
  { skip: process.platform === 'win32' },
  async () => {
    const mockShell = await spawnMockShellProcess('exit-on-sigterm');
    const root = mkdtempSync(join(tmpdir(), 'hi0-linux-sigterm-ok-'));
    try {
      const targetApp = join(root, 'Hi0.AppImage');
      const stagingRoot = mkdtempSync(join(root, '.hi0-linux-update-stage-'));
      const stagedApp = join(stagingRoot, 'Hi0.AppImage');
      const scriptDir = mkdtempSync(join(root, 'hi0-apply-'));
      const relaunchLog = join(root, 'relaunch.log');

      createFakeLinuxAppImage(targetApp, relaunchLog, 'old');
      createFakeLinuxAppImage(stagedApp, relaunchLog, 'new');

      const script = buildLinuxAtomicSwapScript({
        stagedAppPath: stagedApp,
        targetAppPath: targetApp,
        stagingRootDir: stagingRoot,
        shellPid: mockShell.pid,
        targetKind: 'appimage',
        graceWaitIterations: 2,
        termWaitIterations: 30,
      });
      assert.equal(/SIGKILL|kill\s+-9\b|kill\s+-KILL\b/.test(script), false);

      const scriptPath = join(scriptDir, 'apply-update.sh');
      writeFileSync(scriptPath, script, 'utf8');
      chmodSync(scriptPath, 0o700);

      const res = await runShellScriptAsync(scriptPath);
      assert.equal(res.code, 0, `expected exit 0, stderr: ${res.stderr}`);
      assert.equal(await mockShell.exited, 0, 'mock shell should exit on SIGTERM');
      assert.match(readFileSync(targetApp, 'utf8'), /'new'/);
      assert.equal(existsSync(`${targetApp}.hi0-prev`), false);
      assert.equal(existsSync(stagingRoot), false, 'STAGING_ROOT must be removed');
      assert.equal(existsSync(scriptDir), false, 'hi0-apply-* script dir must be removed');
      assert.equal(await waitForFile(relaunchLog), true, 'new binary must be relaunched');
      assert.equal(readFileSync(relaunchLog, 'utf8').trim(), 'new:--show-window');
    } finally {
      mockShell.forceKill();
      await mockShell.exited;
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  'buildLinuxAtomicSwapScript aborts without mutating target or relaunching when SHELL_PID ignores SIGTERM',
  { skip: process.platform === 'win32' },
  async () => {
    const mockShell = await spawnMockShellProcess('ignore-sigterm');
    const root = mkdtempSync(join(tmpdir(), 'hi0-linux-abort-'));
    try {
      const targetApp = join(root, 'Hi0.AppImage');
      const stagingRoot = mkdtempSync(join(root, '.hi0-linux-update-stage-'));
      const stagedApp = join(stagingRoot, 'Hi0.AppImage');
      const scriptDir = mkdtempSync(join(root, 'hi0-apply-'));
      const relaunchLog = join(root, 'relaunch.log');

      createFakeLinuxAppImage(targetApp, relaunchLog, 'old');
      createFakeLinuxAppImage(stagedApp, relaunchLog, 'new');

      const script = buildLinuxAtomicSwapScript({
        stagedAppPath: stagedApp,
        targetAppPath: targetApp,
        stagingRootDir: stagingRoot,
        shellPid: mockShell.pid,
        targetKind: 'appimage',
        graceWaitIterations: 2,
        termWaitIterations: 3,
      });
      const scriptPath = join(scriptDir, 'apply-update.sh');
      writeFileSync(scriptPath, script, 'utf8');
      chmodSync(scriptPath, 0o700);

      const res = await runShellScriptAsync(scriptPath);
      assert.notEqual(res.code, 0, 'script must exit non-zero when SHELL_PID stays alive');
      assert.match(readFileSync(targetApp, 'utf8'), /'old'/, 'TARGET must remain untouched');
      assert.equal(existsSync(`${targetApp}.hi0-prev`), false, 'BACKUP must not be created');
      assert.equal(existsSync(stagingRoot), false, 'STAGING_ROOT must be cleaned up');
      assert.equal(existsSync(scriptDir), false, 'hi0-apply-* script dir must be removed');
      assert.equal(existsSync(relaunchLog), false, 'must not relaunch while SHELL_PID is running');
    } finally {
      mockShell.forceKill();
      await mockShell.exited;
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  'buildLinuxAtomicSwapScript restores backup on SIGTERM mid-swap, removes partial target, cleans up, and relaunches',
  { skip: process.platform === 'win32' },
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'hi0-linux-signal-trap-'));
    try {
      const targetDir = join(root, 'hi0-install');
      const stagingRoot = mkdtempSync(join(root, '.hi0-linux-update-stage-'));
      const stagedDir = join(stagingRoot, 'extracted');
      const scriptDir = mkdtempSync(join(root, 'hi0-apply-'));
      const mockBinDir = join(root, 'mock-bin');
      const relaunchLog = join(root, 'relaunch.log');
      const midSwapMarker = join(root, 'mid-swap.ready');
      mkdirSync(targetDir, { recursive: true });
      mkdirSync(stagedDir, { recursive: true });
      mkdirSync(mockBinDir, { recursive: true });

      createFakeLinuxAppImage(join(targetDir, 'hi0'), relaunchLog, 'old');
      createFakeLinuxAppImage(join(stagedDir, 'hi0'), relaunchLog, 'new');

      // Mock mv: when moving STAGED -> TARGET, create a partial TARGET dir, signal readiness,
      // and wait briefly so the test can deliver SIGTERM to the parent /bin/sh swap script.
      const realMv = execFileSync('which', ['mv'], { encoding: 'utf8' }).trim();
      const mockMvPath = join(mockBinDir, 'mv');
      writeFileSync(
        mockMvPath,
        `#!/bin/sh
if [ "$1" = '${stagedDir.replace(/'/g, "'\\''")}' ] && [ "$2" = '${targetDir.replace(/'/g, "'\\''")}' ]; then
  mkdir -p "$2"
  printf 'partial-corrupt' > "$2/corrupt.tmp"
  printf 'ready' > '${midSwapMarker.replace(/'/g, "'\\''")}'
  sleep 0.3
  exit 1
fi
exec '${realMv.replace(/'/g, "'\\''")}' "$@"
`,
        'utf8',
      );
      chmodSync(mockMvPath, 0o755);

      const script = buildLinuxAtomicSwapScript({
        stagedAppPath: stagedDir,
        targetAppPath: targetDir,
        stagingRootDir: stagingRoot,
        shellPid: null,
        targetKind: 'directory',
        launchRelPath: 'hi0',
      });
      const scriptPath = join(scriptDir, 'apply-update.sh');
      writeFileSync(scriptPath, script, 'utf8');
      chmodSync(scriptPath, 0o700);

      const child = spawn('/bin/sh', [scriptPath], {
        env: {
          ...process.env,
          PATH: `${mockBinDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const done = new Promise<number | null>((resolve) => {
        child.on('close', (code) => resolve(code));
      });

      assert.equal(await waitForFile(midSwapMarker), true, 'mock mv should reach mid-swap state');
      child.kill('SIGTERM');
      const exitCode = await done;

      assert.notEqual(exitCode, 0, 'script must exit non-zero on SIGTERM');
      assert.equal(existsSync(join(targetDir, 'corrupt.tmp')), false, 'partial TARGET must be removed');
      assert.equal(
        existsSync(join(targetDir, `${targetDir.split('/').pop()}.hi0-prev`)),
        false,
        'BACKUP must not be nested inside TARGET',
      );
      assert.match(readFileSync(join(targetDir, 'hi0'), 'utf8'), /'old'/, 'BACKUP must be restored');
      assert.equal(existsSync(`${targetDir}.hi0-prev`), false, 'BACKUP must be moved back to TARGET');
      assert.equal(existsSync(stagingRoot), false, 'STAGING_ROOT must be cleaned up');
      assert.equal(existsSync(scriptDir), false, 'hi0-apply-* script dir must be removed');
      assert.equal(await waitForFile(relaunchLog), true, 'restored binary must be relaunched');
      assert.equal(readFileSync(relaunchLog, 'utf8').trim(), 'old:--show-window');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  'buildLinuxAtomicSwapScript pre-stages into hidden sibling dir in TARGET_DIR when staging fell back outside TARGET_DIR',
  { skip: process.platform === 'win32' },
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'hi0-linux-xfs-stage-'));
    try {
      const targetParent = join(root, 'install-parent');
      const updatesDir = join(root, 'cache', 'updates');
      mkdirSync(targetParent, { recursive: true });
      mkdirSync(updatesDir, { recursive: true });

      const targetApp = join(targetParent, 'Hi0.AppImage');
      const stagingRoot = mkdtempSync(join(updatesDir, 'hi0-linux-update-stage-'));
      const stagedApp = join(stagingRoot, 'Hi0.AppImage');
      const scriptDir = mkdtempSync(join(root, 'hi0-apply-'));
      const relaunchLog = join(root, 'relaunch.log');

      createFakeLinuxAppImage(targetApp, relaunchLog, 'old');
      createFakeLinuxAppImage(stagedApp, relaunchLog, 'new');

      // Record mv invocations to prove TARGET is swapped from a sibling .hi0-linux-swap-stage.* inside targetParent
      const mockBinDir = join(root, 'mock-bin');
      mkdirSync(mockBinDir, { recursive: true });
      const mvLog = join(root, 'mv.log');
      const realMv = execFileSync('which', ['mv'], { encoding: 'utf8' }).trim();
      const mockMvPath = join(mockBinDir, 'mv');
      writeFileSync(
        mockMvPath,
        `#!/bin/sh
printf '%s -> %s\\n' "$1" "$2" >> '${mvLog.replace(/'/g, "'\\''")}'
exec '${realMv.replace(/'/g, "'\\''")}' "$@"
`,
        'utf8',
      );
      chmodSync(mockMvPath, 0o755);

      const script = buildLinuxAtomicSwapScript({
        stagedAppPath: stagedApp,
        targetAppPath: targetApp,
        stagingRootDir: stagingRoot,
        shellPid: null,
        targetKind: 'appimage',
      });
      const scriptPath = join(scriptDir, 'apply-update.sh');
      writeFileSync(scriptPath, script, 'utf8');
      chmodSync(scriptPath, 0o700);

      const res = await runShellScriptAsync(scriptPath, {
        ...process.env,
        HI0_SKIP_RELAUNCH: '1',
        PATH: `${mockBinDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      });
      assert.equal(res.code, 0, `expected exit 0, stderr: ${res.stderr}`);
      assert.match(readFileSync(targetApp, 'utf8'), /'new'/);
      assert.equal(existsSync(stagingRoot), false, 'STAGING_ROOT must be cleaned up');
      assert.equal(existsSync(scriptDir), false, 'hi0-apply-* script dir must be removed');

      const mvLines = readFileSync(mvLog, 'utf8').trim().split('\n');
      assert.equal(mvLines.length, 2);
      assert.ok(
        mvLines[1]!.includes(`${targetParent}/.hi0-linux-swap-stage.`),
        `expected swap source to be pre-staged inside ${targetParent}, got: ${mvLines[1]}`,
      );
      const remainingEntries = readdirSync(targetParent);
      assert.deepEqual(remainingEntries, ['Hi0.AppImage'], 'no leftover hidden stage dir in TARGET_DIR');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  'buildMacAtomicSwapScript removes partial TARGET before restoring BACKUP in writable and elevated paths',
  { skip: process.platform === 'win32' },
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'hi0-mac-partial-recovery-'));
    try {
      const appsDir = join(root, 'Applications');
      const stagingRoot = join(appsDir, '.hi0-app-stage-test');
      const mockBinDir = join(root, 'mock-bin');
      const scriptDir = mkdtempSync(join(root, 'hi0-apply-'));
      mkdirSync(appsDir, { recursive: true });
      mkdirSync(stagingRoot, { recursive: true });
      mkdirSync(mockBinDir, { recursive: true });

      const targetApp = createFakeAppBundle(appsDir, 'Hi0.app');
      writeFileSync(join(targetApp, 'Contents', 'version.txt'), 'old', 'utf8');
      const stagedApp = createFakeAppBundle(stagingRoot, 'Hi0.app');
      writeFileSync(join(stagedApp, 'Contents', 'version.txt'), 'new', 'utf8');

      const openLog = join(root, 'open.log');
      const mockOpen = join(mockBinDir, 'open');
      writeFileSync(
        mockOpen,
        `#!/bin/sh\nprintf '%s\\n' "$*" >> '${openLog.replace(/'/g, "'\\''")}'\nexit 0\n`,
        'utf8',
      );
      chmodSync(mockOpen, 0o755);

      // Mock mv: leave a partial TARGET directory behind when moving STAGED -> TARGET, then fail
      const realMv = execFileSync('which', ['mv'], { encoding: 'utf8' }).trim();
      const mockMv = join(mockBinDir, 'mv');
      writeFileSync(
        mockMv,
        `#!/bin/sh
if [ "$1" = '${stagedApp.replace(/'/g, "'\\''")}' ] && [ "$2" = '${targetApp.replace(/'/g, "'\\''")}' ]; then
  mkdir -p "$2/Contents"
  printf 'partial-corrupt' > "$2/Contents/broken.txt"
  exit 1
fi
exec '${realMv.replace(/'/g, "'\\''")}' "$@"
`,
        'utf8',
      );
      chmodSync(mockMv, 0o755);

      const rawScript = buildMacAtomicSwapScript({
        stagedAppPath: stagedApp,
        targetAppPath: targetApp,
        stagingRootDir: stagingRoot,
        shellPid: null,
        graceWaitIterations: 1,
        termWaitIterations: 1,
      });

      // Verify elevated AppleScript rollback also clears partial TARGET before restoring BACKUP
      const elevatedMatch = rawScript.match(/osascript[\s\S]*?\nAPPLESCRIPT\b/);
      assert.ok(elevatedMatch, 'expected elevated osascript block');
      const rmIdx = elevatedMatch[0].indexOf('rm -rf \\"$TARGET\\" 2>/dev/null || true');
      const mvIdx = elevatedMatch[0].indexOf('mv \\"$BACKUP\\" \\"$TARGET\\" 2>/dev/null || true');
      assert.ok(rmIdx > 0 && mvIdx > rmIdx, 'elevated rollback must remove partial TARGET before moving BACKUP');

      const testScript = rawScript.replaceAll('/usr/bin/open', mockOpen);
      const scriptPath = join(scriptDir, 'apply-update.sh');
      writeFileSync(scriptPath, testScript, 'utf8');
      chmodSync(scriptPath, 0o700);

      const res = await runShellScriptAsync(scriptPath, {
        ...process.env,
        PATH: `${mockBinDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      });
      assert.notEqual(res.code, 0, 'script must exit non-zero when swap fails');
      assert.equal(existsSync(join(targetApp, 'Contents', 'broken.txt')), false, 'partial TARGET must be removed');
      assert.equal(
        existsSync(join(targetApp, 'Hi0.app.hi0-prev')),
        false,
        'BACKUP must never be nested inside TARGET',
      );
      assert.equal(readFileSync(join(targetApp, 'Contents', 'version.txt'), 'utf8'), 'old');
      assert.equal(existsSync(`${targetApp}.hi0-prev`), false);
      assert.equal(existsSync(stagingRoot), false, 'STAGING_ROOT must be cleaned up');
      assert.equal(existsSync(scriptDir), false, 'hi0-apply-* script dir must be removed');
      assert.equal(readFileSync(openLog, 'utf8').trim(), `-n ${targetApp} --args --show-window`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  'runMacDownloadAndVerify stages inside target parent when writable and falls back to tmpdir() when read-only',
  { skip: process.platform === 'win32' },
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'hi0-mac-stage-vol-'));
    const roAppsDir = join(root, 'ro-apps');
    try {
      const dmgBytes = Buffer.from('fake-dmg-bytes');
      const dmgSha = sha256Hex(dmgBytes);
      const makeExec = () => async (file: string, args: string[]) => {
        if (file === 'hdiutil' && args[0] === 'attach') {
          createFakeAppBundle(args[args.indexOf('-mountpoint') + 1]!, 'Hi0.app');
          return { stdout: '', stderr: '' };
        }
        if (file === 'ditto') {
          createFakeAppBundle(dirname(args[1]!), 'Hi0.app');
          return { stdout: '', stderr: '' };
        }
        if (file === 'codesign' && args[0] === '-dvv') {
          return { stdout: '', stderr: 'Identifier=app.hi0.space\nTeamIdentifier=DCPB7FM7QK\n' };
        }
        return { stdout: 'accepted', stderr: '' };
      };

      // 1. Writable target parent -> staged inside targetParentDir
      const writableAppsDir = join(root, 'writable-apps');
      mkdirSync(writableAppsDir, { recursive: true });
      const writableTarget = createFakeAppBundle(writableAppsDir, 'Hi0.app');
      const updaterWritable = new MacAppUpdater({
        cacheDir: join(root, 'cache-w'),
        targetAppPath: writableTarget,
        platform: 'darwin',
        fetchFn: async () => makeByteResponse(dmgBytes),
        execFileFn: makeExec(),
      });
      const snapW = await updaterWritable.downloadAndStage({
        version: '0.5.0',
        url: 'https://dl.hi0.dev/Hi0-0.5.0.dmg',
        sha256: dmgSha,
      });
      assert.equal(snapW.phase, 'ready_to_restart');
      assert.ok(snapW.stagedAppPath);
      const stageDirW = dirname(snapW.stagedAppPath!);
      assert.equal(dirname(stageDirW), writableAppsDir, 'writable macOS target must stage in target parent dir');
      rmSync(stageDirW, { recursive: true, force: true });

      // 2. Non-writable target parent (when non-root) -> falls back to tmpdir()
      if (typeof process.getuid === 'function' && process.getuid() !== 0) {
        mkdirSync(roAppsDir, { recursive: true });
        const roTarget = createFakeAppBundle(roAppsDir, 'Hi0.app');
        chmodSync(roAppsDir, 0o555);

        const updaterRo = new MacAppUpdater({
          cacheDir: join(root, 'cache-ro'),
          targetAppPath: roTarget,
          platform: 'darwin',
          fetchFn: async () => makeByteResponse(dmgBytes),
          execFileFn: makeExec(),
        });
        const snapRo = await updaterRo.downloadAndStage({
          version: '0.5.0',
          url: 'https://dl.hi0.dev/Hi0-0.5.0.dmg',
          sha256: dmgSha,
        });
        assert.equal(snapRo.phase, 'ready_to_restart');
        assert.ok(snapRo.stagedAppPath);
        const stageDirRo = dirname(snapRo.stagedAppPath!);
        assert.equal(dirname(stageDirRo), tmpdir(), 'non-writable target parent must fall back to tmpdir()');
        rmSync(stageDirRo, { recursive: true, force: true });
      }
    } finally {
      try {
        chmodSync(roAppsDir, 0o755);
      } catch {
        // ignore
      }
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test('moveFileSyncWithCrossDeviceFallback stages to sibling temp file on EXDEV and cleans up temp file on copy or rename failure', () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-exdev-sibling-'));
  try {
    const src = join(root, 'src.bin');
    const dest = join(root, 'dest.bin');
    writeFileSync(src, 'new-payload', 'utf8');
    writeFileSync(dest, 'existing-payload', 'utf8');

    // 1. Copy failure cleans up partial sibling temp file and preserves dest + src
    let capturedCopyDest = '';
    assert.throws(
      () =>
        moveFileSyncWithCrossDeviceFallback(src, dest, {
          rename: () => {
            throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' });
          },
          copyFile: (_s, d) => {
            capturedCopyDest = d;
            writeFileSync(d, 'partial-bytes', 'utf8');
            throw new Error('ENOSPC: simulated copy error');
          },
        }),
      /ENOSPC: simulated copy error/,
    );
    assert.equal(dirname(capturedCopyDest), root, 'temp file must be a sibling in dirname(destPath)');
    assert.notEqual(capturedCopyDest, dest, 'must never copy directly onto destPath');
    assert.equal(existsSync(capturedCopyDest), false, 'partial sibling temp file must be removed on copy error');
    assert.equal(readFileSync(dest, 'utf8'), 'existing-payload', 'destPath must remain untouched');
    assert.equal(existsSync(src), true, 'srcPath must remain intact on failure');

    // 2. Sibling rename failure cleans up sibling temp file and preserves dest + src
    let capturedTempForRename = '';
    assert.throws(
      () =>
        moveFileSyncWithCrossDeviceFallback(src, dest, {
          rename: (oldPath) => {
            if (oldPath === src) {
              throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' });
            }
            capturedTempForRename = oldPath;
            throw new Error('EPERM: simulated rename error');
          },
        }),
      /EPERM: simulated rename error/,
    );
    assert.equal(dirname(capturedTempForRename), root);
    assert.equal(existsSync(capturedTempForRename), false, 'sibling temp file must be removed on rename error');
    assert.equal(readFileSync(dest, 'utf8'), 'existing-payload', 'destPath must remain untouched');
    assert.equal(existsSync(src), true, 'srcPath must remain intact on rename failure');

    // 3. Successful EXDEV copies to sibling temp file, atomically renames to dest, and removes src
    const renameCalls: Array<[string, string]> = [];
    moveFileSyncWithCrossDeviceFallback(src, dest, {
      rename: (oldPath, newPath) => {
        renameCalls.push([oldPath, newPath]);
        if (oldPath === src) {
          throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' });
        }
        renameSync(oldPath, newPath);
      },
    });
    assert.equal(renameCalls.length, 2);
    assert.equal(dirname(renameCalls[1]![0]), root);
    assert.equal(renameCalls[1]![1], dest);
    assert.equal(readFileSync(dest, 'utf8'), 'new-payload');
    assert.equal(existsSync(src), false);
    assert.deepEqual(readdirSync(root), ['dest.bin']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('applyUpdateAndRestart deletes hi0-apply-* script directory if spawnDetachedFn throws on Linux or macOS', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-spawn-fail-cleanup-'));
  try {
    // 1. Linux spawn failure
    const targetAppImage = join(root, 'Hi0.AppImage');
    const elfBytes = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.from('v2-elf')]);
    writeFileSync(targetAppImage, elfBytes);
    chmodSync(targetAppImage, 0o755);

    let linuxScriptDir = '';
    const linuxUpdater = new MacAppUpdater({
      cacheDir: join(root, 'cache-linux'),
      targetAppPath: targetAppImage,
      platform: 'linux',
      fetchFn: async () => makeByteResponse(elfBytes),
      spawnDetachedFn: (scriptPath) => {
        linuxScriptDir = dirname(scriptPath);
        assert.equal(existsSync(linuxScriptDir), true);
        throw new Error('simulated Linux spawn failure');
      },
    });
    const linuxSnap = await linuxUpdater.downloadAndStage({
      version: '0.5.0',
      url: 'https://dl.hi0.dev/Hi0-0.5.0.AppImage',
      sha256: sha256Hex(elfBytes),
      signatureVerified: true,
    });
    assert.equal(linuxSnap.phase, 'ready_to_restart');
    assert.throws(() => linuxUpdater.applyUpdateAndRestart(), /simulated Linux spawn failure/);
    assert.ok(linuxScriptDir.includes('hi0-apply-'));
    assert.equal(existsSync(linuxScriptDir), false, 'Linux hi0-apply-* dir must be deleted on spawn error');

    // 2. macOS spawn failure
    const targetMacApp = createFakeAppBundle(root, 'Hi0.app');
    const dmgBytes = Buffer.from('fake-mac-dmg');
    let macScriptDir = '';
    const macUpdater = new MacAppUpdater({
      cacheDir: join(root, 'cache-mac'),
      targetAppPath: targetMacApp,
      platform: 'darwin',
      fetchFn: async () => makeByteResponse(dmgBytes),
      execFileFn: async (file, args) => {
        if (file === 'hdiutil' && args[0] === 'attach') {
          createFakeAppBundle(args[args.indexOf('-mountpoint') + 1]!, 'Hi0.app');
          return { stdout: '', stderr: '' };
        }
        if (file === 'ditto') {
          createFakeAppBundle(dirname(args[1]!), 'Hi0.app');
          return { stdout: '', stderr: '' };
        }
        if (file === 'codesign' && args[0] === '-dvv') {
          return { stdout: '', stderr: 'Identifier=app.hi0.space\nTeamIdentifier=DCPB7FM7QK\n' };
        }
        return { stdout: 'accepted', stderr: '' };
      },
      spawnDetachedFn: (scriptPath) => {
        macScriptDir = dirname(scriptPath);
        assert.equal(existsSync(macScriptDir), true);
        throw new Error('simulated macOS spawn failure');
      },
    });
    const macSnap = await macUpdater.downloadAndStage({
      version: '0.5.0',
      url: 'https://dl.hi0.dev/Hi0-0.5.0.dmg',
      sha256: sha256Hex(dmgBytes),
    });
    assert.equal(macSnap.phase, 'ready_to_restart');
    assert.throws(() => macUpdater.applyUpdateAndRestart(), /simulated macOS spawn failure/);
    assert.ok(macScriptDir.includes('hi0-apply-'));
    assert.equal(existsSync(macScriptDir), false, 'macOS hi0-apply-* dir must be deleted on spawn error');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
