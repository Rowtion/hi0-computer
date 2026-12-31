import assert from 'node:assert/strict';
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { createHash, createSign, generateKeyPairSync } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gzipSync, zstdCompressSync } from 'node:zlib';
import {
  isValidSelfUpdateTargetApp,
  MacAppUpdater,
  verifyWindowsInstallerPe,
  type WindowsUpdateHandoffManifest,
} from '../src/app-updater.js';
import { DockerVmDriver } from '../src/docker-vm-driver.js';
import {
  findWinStorePackageFamilyName,
  HostMcpRegistry,
} from '../src/host-mcp.js';
import {
  buildHostBrowserLaunchArgs,
  HOST_BROWSER_DISABLED_FEATURES,
} from '../src/host-browser-launcher.js';
import {
  decodeWslOutput,
  getDefaultBaseDataDir,
  type HostCommandError,
  isPathEqualOrInside,
  isUnsafeDirectOpenFile,
  isWindowsDriveRoot,
  killProcessTree,
  normalizeWindowsDrivePath,
  openExternalUrlOnHost,
  openPathInHostFileManager,
  resolveWindowsSystem32Path,
} from '../src/platform.js';
import {
  compareRuntimeVersions,
  computeRuntimeDiskPreflightBytes,
  isRuntimeImageOutdated,
  RUNTIME_IMAGE_STATE_FILENAME,
  RuntimeBootstrapManager,
} from '../src/runtime-bootstrap.js';
import { isDirectoryEmpty, isSensitiveHostRoot } from '../src/space-config.js';
import { selectReleaseDownloadAsset } from '../src/update-checker.js';
import { createVmDriver, resolveVmRuntimeKind } from '../src/vm-driver-factory.js';
import { createHubServer } from '../src/server.js';
import { WslRuntimeInstaller } from '../src/wsl-runtime-installer.js';
import {
  defaultExecWsl as sharedDefaultExecWsl,
  detectWindowsWslRuntime as sharedDetectWindowsWslRuntime,
  execWslCommand,
  isWslBinaryPath,
  resolveModernWslBinary,
} from '../src/wsl-runtime-probe.js';
import {
  buildWslElevationLauncherCommand,
  buildWslExt4CacheEnvEntries,
  buildWslInstallPowerShellScript,
  classifyWslElevationLaunchFailure,
  defaultExecWsl,
  detectWindowsWslRuntime,
  evaluateWslInstallOutcome,
  evaluateWslWorkspacePerformanceAdvisory,
  parseWslInstallScriptResult,
  toWslDistroName,
  WSL_ACTIVE_DISTRO_FILENAME,
  WSL_EXT4_CACHE_ENV,
  WSL2_KERNEL_UPDATE_MSI_URL,
  WSL2_MODERN_MSI_GITHUB_URL,
  WSL2_MODERN_MSI_MIRROR_URL,
  WSL2_MODERN_MSI_SHA256,
  WslVmDriver,
  type WslInstallProxyConfig,
} from '../src/wsl-vm-driver.js';

test('platform helpers handle Windows base paths, drive roots, and case-insensitive containment', () => {
  const winBase = getDefaultBaseDataDir({
    platform: 'win32',
    homeDir: 'C:\\Users\\Alice',
    localAppData: 'C:\\Users\\Alice\\AppData\\Local',
  });
  assert.match(winBase.replace(/\\/g, '/'), /AppData\/Local\/Hi0$/);

  assert.equal(isWindowsDriveRoot('C:\\'), true);
  assert.equal(isWindowsDriveRoot('d:'), true);
  assert.equal(isWindowsDriveRoot('C:\\Users\\Alice'), false);

  assert.equal(isPathEqualOrInside('c:\\users\\alice\\hi0\\out\\a.txt', 'C:\\Users\\Alice\\Hi0', 'win32'), true);
  assert.equal(isPathEqualOrInside('C:\\Users\\Alice\\Hi0-Other\\a.txt', 'C:\\Users\\Alice\\Hi0', 'win32'), false);
});

test('isSensitiveHostRoot blocks Windows system, drive root, and credential directories case-insensitively', () => {
  const env = {
    WINDIR: 'C:\\Windows',
    ProgramFiles: 'C:\\Program Files',
    'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    ProgramData: 'C:\\ProgramData',
    SystemDrive: 'C:',
    APPDATA: 'C:\\Users\\Alice\\AppData\\Roaming',
    LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local',
  };
  const opts = { platform: 'win32' as const, homeDir: 'C:\\Users\\Alice', env };

  assert.equal(isSensitiveHostRoot('C:\\', opts), true);
  assert.equal(isSensitiveHostRoot('c:\\windows\\system32', opts), true);
  assert.equal(isSensitiveHostRoot('C:\\Program Files\\Hi0', opts), true);
  assert.equal(isSensitiveHostRoot('c:\\users\\alice', opts), true);
  assert.equal(isSensitiveHostRoot('c:\\users\\alice\\appdata\\roaming\\microsoft\\protect', opts), true);
  assert.equal(isSensitiveHostRoot('C:\\Users\\Alice\\AppData\\Local\\Google\\Chrome\\User Data', opts), true);
  assert.equal(isSensitiveHostRoot('C:\\Users\\Alice\\Hi0', opts), false);
  assert.equal(isSensitiveHostRoot('D:\\Projects\\Demo', opts), false);
});

test('isDirectoryEmpty ignores Windows Explorer metadata files (desktop.ini, Thumbs.db)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-win-empty-'));
  try {
    writeFileSync(join(dir, 'desktop.ini'), '[.ShellClassInfo]\n', 'utf8');
    writeFileSync(join(dir, 'Thumbs.db'), '', 'utf8');
    assert.equal(isDirectoryEmpty(dir), true);
    writeFileSync(join(dir, 'notes.txt'), 'hello', 'utf8');
    assert.equal(isDirectoryEmpty(dir), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('decodeWslOutput decodes UTF-16LE with BOM, UTF-16LE without BOM, and UTF-8 cleanly', () => {
  const withBom = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Hi0Computer\r\nUbuntu\r\n', 'utf16le')]);
  assert.equal(decodeWslOutput(withBom), 'Hi0Computer\nUbuntu\n');

  const noBom = Buffer.from('Default Version: 2\r\n', 'utf16le');
  assert.equal(decodeWslOutput(noBom), 'Default Version: 2\n');

  const cjkMixedNoBom = Buffer.from('默认版本: 2\r\n内核版本: 5.15.146.1\r\n', 'utf16le');
  assert.equal(decodeWslOutput(cjkMixedNoBom), '默认版本: 2\n内核版本: 5.15.146.1\n');

  const cjkPureNoBom = Buffer.from('请重启计算机以完成安装', 'utf16le');
  assert.equal(decodeWslOutput(cjkPureNoBom), '请重启计算机以完成安装');

  const utf8 = Buffer.from('\uFEFFHi0Computer\r\n', 'utf8');
  assert.equal(decodeWslOutput(utf8), 'Hi0Computer\n');
});

test('Windows file manager & external URL helpers block unsafe scripts and use explorer / rundll32', async () => {
  assert.equal(isUnsafeDirectOpenFile('C:\\Users\\Alice\\Hi0\\run.ps1'), true);
  assert.equal(isUnsafeDirectOpenFile('C:\\Users\\Alice\\Hi0\\drop.lnk'), true);
  assert.equal(isUnsafeDirectOpenFile('C:\\Users\\Alice\\Hi0\\report.pdf'), false);

  const calls: Array<{ cmd: string; args: string[] }> = [];
  const fakeExec = (async (cmd: string, args: readonly string[]) => {
    calls.push({ cmd, args: [...args] });
    // Simulate explorer.exe exit code 1 success quirk
    if (cmd === 'explorer.exe') {
      throw Object.assign(new Error('explorer exit 1'), { code: 1 });
    }
    return { stdout: '', stderr: '' };
  }) as unknown as Parameters<typeof openPathInHostFileManager>[1]['execFn'];

  const mode1 = await openPathInHostFileManager('C:/Users/Alice/Hi0/script.ps1', {
    mode: 'open',
    isFile: true,
    platform: 'win32',
    execFn: fakeExec,
  });
  assert.equal(mode1, 'reveal');
  assert.deepEqual(calls[0], {
    cmd: 'explorer.exe',
    args: ['/select,C:\\Users\\Alice\\Hi0\\script.ps1'],
  });

  const mode2 = await openPathInHostFileManager('C:/Users/Alice/Hi0/report.pdf', {
    mode: 'open',
    isFile: true,
    platform: 'win32',
    execFn: fakeExec,
  });
  assert.equal(mode2, 'open');
  assert.deepEqual(calls[1], {
    cmd: 'rundll32.exe',
    args: ['url.dll,FileProtocolHandler', 'C:\\Users\\Alice\\Hi0\\report.pdf'],
  });

  await openExternalUrlOnHost('https://auth.openai.com/login', {
    platform: 'win32',
    execFn: fakeExec,
  });
  assert.deepEqual(calls[2], {
    cmd: 'rundll32.exe',
    args: ['url.dll,FileProtocolHandler', 'https://auth.openai.com/login'],
  });
});

test('WslVmDriver inspects distros, handles reboot diagnostics, imports rootfs, and builds mount/exec specs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-wsl-driver-'));
  const linkedDir = join(dir, 'project-a');
  mkdirSync(linkedDir, { recursive: true });
  const wslCalls: string[][] = [];

  try {
    const driver = new WslVmDriver({
      baseDataDir: dir,
      workspaceDir: join(dir, 'space'),
      displayPort: 18088,
      launcherPort: 18089,
      linkedFolders: [
        {
          id: 'project-a',
          name: 'project-a',
          hostPath: linkedDir,
          mountName: 'project-a',
          readOnly: true,
          addedAt: new Date().toISOString(),
        },
      ],
      execWsl: async (args) => {
        wslCalls.push(args);
        if (args[0] === '--status') {
          return { stdout: 'Default Version: 2\n', stderr: '' };
        }
        if (args[0] === '--list' && args[1] === '--quiet') {
          return { stdout: 'Ubuntu\nHi0Computer\n', stderr: '' };
        }
        if (args[0] === '--list' && args[1] === '--running') {
          return { stdout: 'Hi0Computer\n', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
    });

    assert.equal(driver.runtime, 'wsl2');
    assert.equal(driver.imageFormat, 'wsl-vhdx');
    assert.equal(driver.supportsVhdxImport(), true);
    assert.equal(driver.distroName, 'Hi0Computer');
    assert.equal(toWslDistroName('hi0-computer'), 'Hi0Computer');
    assert.equal(await driver.checkContainerCli(), true);
    assert.equal(await driver.hasImage(), true);
    assert.equal(await driver.isVmRunning(), true);

    const entryArgs = driver.buildEntrypointCommandArgs();
    assert.equal(entryArgs[0], '-d');
    assert.equal(entryArgs[1], 'Hi0Computer');
    assert.ok(entryArgs.includes('HI0_WSL_MODE=1'));
    assert.ok(entryArgs.some((a) => a.startsWith('HI0_GPU=')));
    assert.ok(entryArgs.some((a) => a.startsWith('HI0_CHROMIUM_GPU=')));
    assert.ok(entryArgs.includes('HI0_DISPLAY_PORT=18088'));
    assert.ok(entryArgs.includes('HI0_LAUNCHER_PORT=18089'));
    const projectsArg = entryArgs.find((a) => a.startsWith('HI0_MOUNT_PROJECTS_B64='));
    assert.ok(projectsArg);
    const decodedProjects = JSON.parse(
      Buffer.from(projectsArg!.slice('HI0_MOUNT_PROJECTS_B64='.length), 'base64').toString('utf8'),
    ) as Array<{ mountName: string; readOnly: boolean }>;
    assert.equal(decodedProjects.length, 1);
    assert.equal(decodedProjects[0].mountName, 'project-a');
    assert.equal(decodedProjects[0].readOnly, true);

    const pySpec = driver.buildGuestPythonSpawnSpec(['/usr/local/lib/hi0/hi0_docker_proxy.py'], {
      cwd: '/workspace',
      user: 'root',
    });
    assert.equal(pySpec.command, 'wsl.exe');
    assert.deepEqual(pySpec.args, [
      '-d',
      'Hi0Computer',
      '-u',
      'root',
      '--cd',
      '/workspace',
      '--',
      'python3',
      '-I',
      '/usr/local/lib/hi0/hi0_docker_proxy.py',
    ]);

    await driver.loadImageArchive(join(dir, 'rootfs.tar'));
    assert.ok(
      wslCalls.some(
        (call) =>
          call[0] === '--import' &&
          call[1] === driver.distroName &&
          call[1]!.startsWith('Hi0Computer-') &&
          call[call.length - 2] === '--version' &&
          call[call.length - 1] === '2',
      ),
    );
    assert.equal(driver.supportsGzipArchive, true);

    const rebootDriver = new WslVmDriver({
      baseDataDir: dir,
      execWsl: async () => ({
        stdout: 'Please restart your machine to finish enabling WSL2.',
        stderr: '',
      }),
    });
    const diag = await rebootDriver.getEngineDiagnostics();
    assert.equal(diag.available, false);
    assert.equal(diag.needsReboot, true);

    // Chinese/space workspace path is base64-encoded for GBK/CP936 immunity
    assert.equal(normalizeWindowsDrivePath('C:\\Users\\张三\\My Hi0 Space'), 'C:\\Users\\张三\\My Hi0 Space');
    const cjkSpaceDir = join(dir, '张三', 'My Hi0 Space');
    mkdirSync(cjkSpaceDir, { recursive: true });
    const cjkSpaceDriver = new WslVmDriver({
      baseDataDir: dir,
      workspaceDir: cjkSpaceDir,
      execWsl: async () => ({ stdout: '', stderr: '' }),
    });
    const cjkArgs = cjkSpaceDriver.buildEntrypointCommandArgs();
    const wsB64Arg = cjkArgs.find((a) => a.startsWith('HI0_MOUNT_WORKSPACE_B64='));
    assert.ok(wsB64Arg);
    assert.equal(
      Buffer.from(wsB64Arg!.slice('HI0_MOUNT_WORKSPACE_B64='.length), 'base64').toString('utf8'),
      normalizeWindowsDrivePath(cjkSpaceDir),
    );

    // BIOS virtualization disabled (0x80370102)
    const biosDriver = new WslVmDriver({
      baseDataDir: dir,
      execWsl: async () => {
        throw new Error('WslRegisterDistribution failed with error: 0x80370102');
      },
    });
    const biosDiag = await biosDriver.getEngineDiagnostics();
    assert.equal(biosDiag.available, false);
    assert.match(biosDiag.message ?? '', /0x80370102|BIOS/i);

    // Kernel update required even when `wsl --status` returns exit code 0
    const kernelDriver = new WslVmDriver({
      baseDataDir: dir,
      execWsl: async () => ({
        stdout: 'WSL 2 需要更新其内核组件。有关信息，请访问 https://aka.ms/wsl2kernel',
        stderr: '',
      }),
    });
    const kernelDiag = await kernelDriver.getEngineDiagnostics();
    assert.equal(kernelDiag.available, false);
    assert.equal(kernelDiag.needsKernelUpdate, true);

    // WSL not enabled/installed on Chinese Windows 11
    const missingDriver = new WslVmDriver({
      baseDataDir: dir,
      execWsl: async () => ({
        stdout: '未安装适用于 Linux 的 Windows 子系统。',
        stderr: '',
      }),
    });
    const missingDiag = await missingDriver.getEngineDiagnostics();
    assert.equal(missingDiag.available, false);

    // Zero-popup pre-check: when WslService is absent on Win11 24H2/25H2, NEVER invoke wsl.exe
    let zeroPopupWslCalled = false;
    const zeroPopupDriver = new WslVmDriver({
      baseDataDir: dir,
      precheckWslRuntime: async () => ({
        hasModernWsl: false,
        hasLegacyWin10Kernel: false,
      }),
      execWsl: async () => {
        zeroPopupWslCalled = true;
        return { stdout: 'Default Version: 2\n', stderr: '' };
      },
    });
    const zeroPopupDiag = await zeroPopupDriver.getEngineDiagnostics();
    assert.equal(zeroPopupDiag.available, false);
    assert.equal(zeroPopupWslCalled, false);

    // Win11 25H2 inbox stub message with `wsl.exe --update`
    const stub25h2Driver = new WslVmDriver({
      baseDataDir: dir,
      execWsl: async () => ({
        stdout:
          "Windows Subsystem for Linux must be updated to the latest version to proceed. You can update by running 'wsl.exe --update'.",
        stderr: '',
      }),
    });
    const stub25h2Diag = await stub25h2Driver.getEngineDiagnostics();
    assert.equal(stub25h2Diag.available, false);
    assert.equal(stub25h2Diag.needsKernelUpdate, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DockerVmDriver builds standard OCI args and inspects running ports', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-docker-driver-'));
  try {
    const driver = new DockerVmDriver({
      baseDataDir: dir,
      workspaceDir: join(dir, 'space'),
      displayPort: 19080,
      launcherPort: 19081,
      execCli: async (args) => {
        if (args[0] === '--version') return 'Docker version 27.0.0\n';
        if (args[0] === 'image' && args[1] === 'inspect') return '[{"Id":"sha256:abc"}]';
        if (args[0] === 'inspect' && args[1] === '--format') return 'true\n';
        if (args[0] === 'inspect') {
          return JSON.stringify([
            {
              State: { Running: true },
              NetworkSettings: {
                Ports: {
                  '48080/tcp': [{ HostPort: '19080' }],
                  '48081/tcp': [{ HostPort: '19081' }],
                },
              },
            },
          ]);
        }
        return '';
      },
    });

    assert.equal(driver.runtime, 'docker');
    assert.equal(await driver.checkContainerCli(), true);
    assert.equal(await driver.hasImage(), true);
    assert.equal(await driver.isVmRunning(), true);
    assert.deepEqual(await driver.inspectRunningMappedPorts(), {
      displayPort: 19080,
      launcherPort: 19081,
    });
    const runArgs = driver.buildContainerRunArgs();
    assert.ok(runArgs.includes('127.0.0.1:19080:48080'));
    assert.ok(runArgs.includes('127.0.0.1:19081:48081'));
    assert.ok(runArgs.includes('NET_ADMIN'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveVmRuntimeKind and createVmDriver select platform-appropriate defaults', () => {
  assert.equal(resolveVmRuntimeKind({ platform: 'darwin', runtime: '' }), 'apple-container');
  assert.equal(resolveVmRuntimeKind({ platform: 'win32', runtime: '' }), 'wsl2');
  assert.equal(resolveVmRuntimeKind({ platform: 'linux', runtime: '' }), 'docker');
  assert.equal(resolveVmRuntimeKind({ platform: 'win32', runtime: 'docker' }), 'docker');
  assert.equal(resolveVmRuntimeKind({ platform: 'win32', runtime: 'podman' }), 'podman');

  const wsl = createVmDriver({ platform: 'win32', runtime: 'wsl2' });
  assert.equal(wsl.runtime, 'wsl2');
  const podman = createVmDriver({ platform: 'win32', runtime: 'podman' });
  assert.equal(podman.runtime, 'podman');
});

test('RuntimeBootstrapManager resolves multi-platform manifest entries for Windows WSL2', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bootstrap-win-'));
  let importedPath = '';
  try {
    const fakeDriver = {
      image: 'hi0-runtime:v1',
      runtime: 'wsl2' as const,
      guestArch: 'amd64' as const,
      imageFormat: 'wsl-rootfs' as const,
      checkContainerCli: async () => true,
      ensureSystemStarted: async () => {},
      hasImage: async () => false,
      loadImageArchive: async (p: string) => {
        importedPath = p;
      },
      ensureRunning: async () => ({ vmRunning: true, waylandReady: true }),
    };

    const payloadBytes = Buffer.from('fake-wsl-rootfs-tar-bytes');
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('manifest.json')) {
        return new Response(
          JSON.stringify({
            image: 'hi0-runtime:v1',
            version: '1.0.0',
            url: 'https://dl.hi0.dev/runtime/v1/hi0-runtime-v1-arm64.tar',
            platforms: {
              'linux/amd64:wsl-rootfs': {
                arch: 'amd64',
                format: 'wsl-rootfs',
                url: 'https://dl.hi0.dev/runtime/v1/hi0-runtime-v1-amd64-rootfs.tar',
                sizeBytes: payloadBytes.length,
                compression: 'none',
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(payloadBytes, {
        status: 200,
        headers: { 'Content-Length': String(payloadBytes.length) },
      });
    };

    const mgr = new RuntimeBootstrapManager({
      driver: fakeDriver,
      cacheDir: dir,
      manifestUrl: 'https://dl.hi0.dev/runtime/v1/manifest.json',
      fetchFn: fakeFetch,
    });

    const snap = await mgr.start();
    assert.equal(snap.phase, 'ready');
    assert.equal(snap.runtimeEngine, 'wsl2');
    assert.equal(snap.runtimeImageFormat, 'wsl-rootfs');
    assert.equal(snap.guestArch, 'amd64');
    assert.equal(snap.sourceUrl, 'https://dl.hi0.dev/runtime/v1/hi0-runtime-v1-amd64-rootfs.tar');
    assert.ok(importedPath.includes('amd64'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('selectReleaseDownloadAsset picks platform-specific installers cleanly', () => {
  const assets = [
    { name: 'Hi0-0.2.0-arm64.dmg', browser_download_url: 'https://example.com/Hi0-0.2.0-arm64.dmg' },
    { name: 'Hi0-0.2.0-win-x64-setup.exe', browser_download_url: 'https://example.com/Hi0-0.2.0-win-x64-setup.exe' },
    { name: 'Hi0-0.2.0-win-arm64-setup.exe', browser_download_url: 'https://example.com/Hi0-0.2.0-win-arm64-setup.exe' },
  ];
  assert.equal(
    selectReleaseDownloadAsset(assets, 'win32', 'x64')?.name,
    'Hi0-0.2.0-win-x64-setup.exe',
  );
  assert.equal(
    selectReleaseDownloadAsset(assets, 'win32', 'arm64')?.name,
    'Hi0-0.2.0-win-arm64-setup.exe',
  );
  assert.equal(
    selectReleaseDownloadAsset(assets, 'darwin', 'arm64')?.name,
    'Hi0-0.2.0-arm64.dmg',
  );
});

test('HostMcpRegistry detects Windows npm shims, LocalAppData IDE binaries, and Microsoft Store MSIX ChatGPT packages', () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'hi0-win-mcp-home-'));
  try {
    const msixPackagesDir = join(fakeHome, 'AppData', 'Local', 'Packages');
    const chatgptPkg = join(msixPackagesDir, 'OpenAI.ChatGPT-Desktop_2p2nqsd0c76g0');
    mkdirSync(chatgptPkg, { recursive: true });

    const existing = new Set<string>([
      join(fakeHome, 'AppData', 'Roaming', 'npm', 'claude.cmd'),
      join(fakeHome, 'AppData', 'Local', 'Programs', 'cursor', 'Cursor.exe'),
      msixPackagesDir,
      chatgptPkg,
    ]);
    const reg = new HostMcpRegistry({
      homeDir: fakeHome,
      hubUrl: 'http://127.0.0.1:1108',
      stdioCommand: 'node.exe',
      stdioScriptPath: 'C:\\Program Files\\Hi0\\runtime\\stdio.js',
      pathExists: (p) => existing.has(p),
    });
    assert.equal(reg.getClient('claude-code')?.detected, true);
    assert.equal(reg.getClient('cursor')?.detected, true);
    assert.equal(reg.getClient('codex')?.detected, true);
    assert.equal(reg.getClient('windsurf')?.detected, false);
    assert.equal(reg.getClient('kiro'), null);
    assert.equal(
      findWinStorePackageFamilyName(fakeHome, ['OpenAI.ChatGPT-Desktop_'], (p) => existing.has(p)),
      'OpenAI.ChatGPT-Desktop_2p2nqsd0c76g0',
    );

    // Host browser launcher disables Edge Startup Boost & background resident mode on Windows
    const args = buildHostBrowserLaunchArgs({
      profileDir: join(fakeHome, 'browser-profile'),
      egressBrowserPort: 17799,
    });
    assert.ok(args.includes('--disable-background-mode'));
    assert.ok(HOST_BROWSER_DISABLED_FEATURES.includes('EdgeStartupBoost'));
    assert.ok(HOST_BROWSER_DISABLED_FEATURES.includes('msEdgeSidebarV2'));
  } finally {
    rmSync(dirOr(fakeHome), { recursive: true, force: true });
  }
});

test('buildWslInstallPowerShellScript builds offline DISM + official WSL 2 MSI CDN script with valid PS syntax', () => {
  const script = buildWslInstallPowerShellScript({
    resultPath: "C:\\Users\\O'Brien\\AppData\\Local\\Temp\\hi0-wsl-result.json",
    msiTempPath: "C:\\Users\\O'Brien\\AppData\\Local\\Temp\\hi0-wsl-update.msi",
    needsKernelUpdate: false,
    preDownloadedMsiPath: "C:\\Users\\O'Brien\\AppData\\Local\\Hi0\\downloads\\wsl-2.7.14.0-x64.msi",
  });
  assert.match(script, /dism\.exe/);
  assert.match(script, /\/get-features/);
  assert.match(script, /Microsoft-Windows-Subsystem-Linux/);
  assert.match(script, /VirtualMachinePlatform/);
  assert.ok(script.includes(WSL2_MODERN_MSI_MIRROR_URL));
  assert.ok(script.includes(WSL2_MODERN_MSI_GITHUB_URL));
  assert.ok(script.includes(WSL2_MODERN_MSI_SHA256));
  assert.match(script, /Get-FileHash/);
  assert.match(script, /msiexec\.exe/);
  assert.match(script, /--web-download/);
  assert.match(script, /--speed-limit/);
  assert.ok(script.includes(WSL2_KERNEL_UPDATE_MSI_URL));
  assert.ok(script.includes("O''Brien"));
  assert.ok(script.includes("wsl-2.7.14.0-x64.msi"));

  const parsed = parseWslInstallScriptResult(
    '\uFEFF{"ok":true,"needsReboot":true,"method":"microsoft-cdn-msi","exitCode":0,"output":"done"}',
  );
  assert.deepEqual(parsed, {
    ok: true,
    needsReboot: true,
    method: 'microsoft-cdn-msi',
    exitCode: 0,
    output: 'done',
  });
  assert.equal(parseWslInstallScriptResult('not-json'), null);

  if (process.platform === 'win32') {
    const dir = mkdtempSync(join(tmpdir(), 'hi0-ps-ast-'));
    const psFile = join(dir, 'check.ps1');
    try {
      writeFileSync(psFile, `\uFEFF${script}`, 'utf8');
      const errors = execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `$t = $null; $e = $null; [System.Management.Automation.Language.Parser]::ParseFile('${psFile.replace(/'/g, "''")}', [ref]$t, [ref]$e) | Out-Null; if ($e.Count -gt 0) { $e | ForEach-Object { $_.Message }; exit 1 }`,
        ],
        { encoding: 'utf8' },
      );
      assert.equal(errors.trim(), '');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('buildWslInstallPowerShellScript quotes spaced/apostrophe MSI paths, allows modern MSI fallback, and gates legacy kernel on OS build < 22000', () => {
  const spacedPath =
    "C:\\Users\\O'Brien Jane\\AppData\\Local\\Hi0\\downloads\\wsl-2.7.14.0-x64.msi";
  const script = buildWslInstallPowerShellScript({
    resultPath: "C:\\Users\\O'Brien Jane\\AppData\\Local\\Temp\\hi0-wsl-result.json",
    msiTempPath: "C:\\Windows\\Temp\\hi0-wsl-update.msi",
    needsKernelUpdate: false,
    preDownloadedMsiPath: spacedPath,
  });

  // Single-quote PowerShell escaping preserved for paths with both spaces and apostrophes
  assert.ok(
    script.includes(
      "$preDownloadedMsi = 'C:\\Users\\O''Brien Jane\\AppData\\Local\\Hi0\\downloads\\wsl-2.7.14.0-x64.msi'",
    ),
  );

  // Pre-downloaded MSI is staged into $msiPath under SystemRoot\Temp before hashing/installing
  assert.ok(
    script.includes(
      'Copy-Item -LiteralPath $preDownloadedMsi -Destination $msiPath -Force -ErrorAction Stop',
    ),
  );

  // All three msiexec invocations use absolute $msiExecBin with a single double-quoted $msiPath argument string
  assert.doesNotMatch(script, /-ArgumentList\s+@\(\s*"\/i"/);
  assert.doesNotMatch(script, /-FilePath\s+"msiexec\.exe"/);
  const quotedMsiExecCalls = script.match(
    /Start-Process -FilePath \$msiExecBin -ArgumentList \('\/i "' \+ \$msiPath \+ '" \/qn \/norestart'\) -Wait -PassThru -WindowStyle Hidden/g,
  );
  assert.equal(quotedMsiExecCalls?.length, 3);

  // No premature $preMsiHandled gate blocking fallback to modern MSI download on pre-downloaded MSI failure
  assert.ok(!script.includes('$preMsiHandled'));
  assert.match(script, /if \(-not \$kernelOk\) \{\r?\n\s+foreach \(\$url in \$modernMsiUrls\)/);

  // Pre-downloaded MSI sets $preMsiVerified only after SHA-256 verification and skips redundant $modernMsiUrls downloads
  assert.match(script, /\$preMsiVerified = \$false/);
  assert.match(script, /\$preMsiVerified = \$true/);
  assert.match(
    script,
    /foreach \(\$url in \$modernMsiUrls\) \{\r?\n\s+if \(\$preMsiVerified\) \{[\s\S]*?break\r?\n\s+\}/,
  );

  // Bounded retry with backoff on transient msiexec exit code 1618 (ERROR_INSTALL_ALREADY_RUNNING)
  assert.match(script, /\$msiRetryDelays = @\(5, 10, 20, 30\)/);
  assert.match(script, /if \(\$mCode -ne 1618 -or \$msiAttempt -eq \$msiRetryDelays\.Length\) \{ break \}/);
  assert.match(script, /Start-Sleep -Seconds \$waitSec/);

  // Legacy Windows 10 kernel fallback is gated on OS build < 22000
  assert.ok(script.includes('[int][System.Environment]::OSVersion.Version.Build'));
  assert.match(script, /if \(-not \$kernelOk -and \$osBuild -gt 0 -and \$osBuild -lt 22000\)/);
});

test('evaluateWslInstallOutcome separates ready, reboot, BIOS virtualization error, and unavailable runtime outcomes', () => {
  // 1. Ready: postDiag.available === true
  const ready = evaluateWslInstallOutcome(
    { ok: true, needsReboot: false, method: 'pre-downloaded-wsl-msi', exitCode: 0 },
    { available: true },
  );
  assert.deepEqual(ready, {
    ok: true,
    needsReboot: false,
    output: 'Windows 隔离沙盒已就绪。',
  });

  // 2. Reboot required via report.needsReboot (e.g. DISM or msiexec exit code 3010)
  const reportReboot = evaluateWslInstallOutcome(
    {
      ok: true,
      needsReboot: true,
      method: 'pre-downloaded-wsl-msi',
      exitCode: 0,
      output: 'pre-downloaded WSL msiexec exit code: 3010',
    },
    { available: false, message: '未检测到 WSL2 运行组件' },
  );
  assert.equal(reportReboot.ok, true);
  assert.equal(reportReboot.needsReboot, true);
  assert.match(reportReboot.output, /重启/);

  // 3. Reboot required via postDiag.needsReboot when report.ok is true
  const diagReboot = evaluateWslInstallOutcome(
    { ok: true, needsReboot: false, method: 'pre-downloaded-wsl-msi', exitCode: 0 },
    { available: false, needsReboot: true, message: 'WSL2 已安装，请重启 Windows 后重新打开 Hi0。' },
  );
  assert.equal(diagReboot.ok, true);
  assert.equal(diagReboot.needsReboot, true);

  // 4. Reboot required via 3010 / reboot text in output when report.ok is true
  const textReboot = evaluateWslInstallOutcome(
    { ok: true, needsReboot: false, exitCode: 0, output: 'DISM returned 3010' },
    { available: false },
  );
  assert.equal(textReboot.ok, true);
  assert.equal(textReboot.needsReboot, true);

  // 4b. Partial failure: report.ok is false even when report.needsReboot, postDiag.needsReboot, and 3010 text are present
  const partialFail = evaluateWslInstallOutcome(
    {
      ok: false,
      needsReboot: true,
      method: '',
      exitCode: 1618,
      output: 'DISM returned 3010\npre-downloaded WSL msiexec exit code: 1618 (attempt 5)',
    },
    { available: false, needsReboot: true, message: '未检测到 WSL2 运行组件' },
  );
  assert.equal(partialFail.ok, false);
  assert.equal(partialFail.needsReboot, false);
  assert.match(partialFail.output, /未检测到 WSL2 运行组件/);
  assert.match(partialFail.output, /exitCode=1618/);
  assert.match(partialFail.output, /msiexec exit code: 1618/);

  // 4c. report.ok is false with postDiag.needsReboot and no postDiag.message
  const partialFailNoDiagMsg = evaluateWslInstallOutcome(
    { ok: false, needsReboot: false, exitCode: 1603, output: 'Fatal error during installation' },
    { available: false, needsReboot: true },
  );
  assert.equal(partialFailNoDiagMsg.ok, false);
  assert.equal(partialFailNoDiagMsg.needsReboot, false);
  assert.match(partialFailNoDiagMsg.output, /exitCode=1603/);
  assert.match(partialFailNoDiagMsg.output, /Fatal error during installation/);

  // 5. BIOS virtualization error (0x80370102) takes precedence over reboot text in postDiag.message
  const bios0x8037 = evaluateWslInstallOutcome(
    { ok: true, needsReboot: false, method: 'microsoft-modern-wsl-msi', exitCode: 0 },
    {
      available: false,
      needsReboot: true,
      message:
        'WSL2 虚拟化未启用（0x80370102）：请在 BIOS/UEFI 中开启虚拟化（Intel VT-x / AMD-V），并在 Windows 功能中启用“虚拟机平台”后重启电脑。',
    },
  );
  assert.equal(bios0x8037.ok, false);
  assert.equal(bios0x8037.needsReboot, false);
  assert.match(bios0x8037.output, /BIOS/);

  // 6. BIOS virtualization error (HCS_E_HYPERV_NOT_INSTALLED) in report.output
  const biosHcs = evaluateWslInstallOutcome(
    { ok: false, needsReboot: false, output: 'Error: HCS_E_HYPERV_NOT_INSTALLED' },
    { available: false },
  );
  assert.equal(biosHcs.ok, false);
  assert.equal(biosHcs.needsReboot, false);
  assert.match(biosHcs.output, /BIOS/);

  // 7. Unavailable runtime when report.ok is true and no reboot is needed -> ok: false with diagnostic message
  const unavailable = evaluateWslInstallOutcome(
    { ok: true, needsReboot: false, method: 'microsoft-cdn-msi', exitCode: 0, output: 'done' },
    {
      available: false,
      message: '未检测到 WSL2 运行组件，点击“一键启用 WSL2”将在后台静默安装，无需手动操作黑框。',
    },
  );
  assert.deepEqual(unavailable, {
    ok: false,
    needsReboot: false,
    output: '未检测到 WSL2 运行组件，点击“一键启用 WSL2”将在后台静默安装，无需手动操作黑框。',
  });

  // 8. Generic failure without diagnostic message or reboot signal
  const genericFail = evaluateWslInstallOutcome(
    { ok: false, needsReboot: false, exitCode: 1, output: 'msiexec failed with /norestart' },
    { available: false },
  );
  assert.equal(genericFail.ok, false);
  assert.equal(genericFail.needsReboot, false);
  assert.match(genericFail.output, /自动配置未完成/);
  assert.match(genericFail.output, /exitCode=1/);
  assert.match(genericFail.output, /msiexec failed with \/norestart/);
});

test('MacAppUpdater supports Windows in-app self-update with SHA-256, PE verification, unsigned gating, and JSON handoff manifest', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-win-updater-'));
  const installDir = join(dir, 'Hi0');
  const cacheDir = join(dir, 'cache');
  mkdirSync(join(installDir, 'runtime'), { recursive: true });
  writeFileSync(join(installDir, 'Hi0.exe'), 'MZ_DUMMY');

  try {
    // Legacy portable folder (Hi0.exe + runtime without unins000.exe) is rejected
    assert.equal(isValidSelfUpdateTargetApp(installDir, 'win32'), false);
    assert.equal(isValidSelfUpdateTargetApp(dir, 'win32'), false);

    // Adding unins000.exe marks a standard Inno Setup installation
    writeFileSync(join(installDir, 'unins000.exe'), 'MZ_UNINS');
    assert.equal(isValidSelfUpdateTargetApp(installDir, 'win32'), true);

    // Presence of hi0-portable.marker disables self-update even if unins000.exe exists
    const portableMarker = join(installDir, 'hi0-portable.marker');
    writeFileSync(portableMarker, 'portable');
    assert.equal(isValidSelfUpdateTargetApp(installDir, 'win32'), false);
    const portableUpdater = new MacAppUpdater({
      cacheDir,
      targetAppPath: installDir,
      shellPid: 4321,
      platform: 'win32',
      verifyWindowsAuthenticode: false,
    });
    assert.equal(portableUpdater.canSelfUpdate(), false);
    assert.equal(portableUpdater.getWindowsTargetFormat(), 'portable');
    rmSync(portableMarker, { force: true });
    assert.equal(isValidSelfUpdateTargetApp(installDir, 'win32'), true);

    // Unsigned Windows builds without configured signer subject/thumbprint return canSelfUpdate=false
    const unsignedUpdater = new MacAppUpdater({
      cacheDir,
      targetAppPath: installDir,
      shellPid: 4321,
      platform: 'win32',
      verifyWindowsAuthenticode: true,
      expectedWindowsSignerSubject: null,
      expectedWindowsSignerThumbprint: null,
    });
    assert.equal(unsignedUpdater.canSelfUpdate(), false);

    // Build a minimal valid PE executable (Inno Setup installer stub)
    const peBytes = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(1024, 0x90)]);
    const sha256 = createHash('sha256').update(peBytes).digest('hex');

    let spawnedManifestPath: string | null = null;
    const updater = new MacAppUpdater({
      cacheDir,
      targetAppPath: installDir,
      shellPid: 4321,
      platform: 'win32',
      verifyWindowsAuthenticode: false,
      fetchFn: async () =>
        new Response(peBytes, {
          status: 200,
          headers: { 'content-length': String(peBytes.length) },
        }),
      spawnDetachedFn: (manifestPath) => {
        spawnedManifestPath = manifestPath;
      },
    });

    assert.equal(updater.canSelfUpdate(), true);

    // Missing SHA-256 is rejected on Windows
    const missingShaSnap = await updater.downloadAndStage({
      version: '0.1.8',
      url: 'https://dl.hi0.dev/releases/v0.1.8/Hi0-0.1.8-win-x64-setup.exe',
      sha256: null,
    });
    assert.equal(missingShaSnap.phase, 'error');
    assert.match(missingShaSnap.error ?? '', /SHA-256/i);

    // Valid Cloudflare R2 download + SHA-256 + PE MZ verification succeeds and stages in cacheDir/updates
    const readySnap = await updater.downloadAndStage({
      version: '0.1.8',
      url: 'https://dl.hi0.dev/releases/v0.1.8/Hi0-0.1.8-win-x64-setup.exe',
      sha256,
      sizeBytes: peBytes.length,
    });
    assert.equal(readySnap.phase, 'ready_to_restart');
    assert.ok(readySnap.stagedAppPath);
    assert.ok(readySnap.stagedAppPath!.startsWith(join(cacheDir, 'updates')));
    verifyWindowsInstallerPe(readySnap.stagedAppPath!);

    // Apply emits JSON handoff manifest (no PowerShell script)
    const applyingSnap = updater.applyUpdateAndRestart();
    assert.equal(applyingSnap.phase, 'applying');
    const capturedManifestPath = spawnedManifestPath as string | null;
    assert.ok(capturedManifestPath);
    assert.ok(capturedManifestPath.endsWith('update-handoff.json'));
    const manifest = JSON.parse(
      readFileSync(capturedManifestPath, 'utf8'),
    ) as WindowsUpdateHandoffManifest;
    assert.equal(manifest.stagedExePath, readySnap.stagedAppPath);
    assert.ok(manifest.stagingRootDir.startsWith(join(cacheDir, 'updates')));
    assert.equal(manifest.targetInstallDir, installDir);
    assert.equal(manifest.shellPid, 4321);
    assert.equal(typeof manifest.createdAt, 'number');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WslRuntimeInstaller downloads via parallel HTTP Range, verifies SHA-256, reuses cache across UAC retries, and cleans up after install', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-wsl-inst-'));
  try {
    const payload = Buffer.alloc(1500, 0x57);
    for (let i = 0; i < payload.length; i += 1) {
      payload[i] = (i * 31) & 0xff;
    }
    const sha256 = createHash('sha256').update(payload).digest('hex');

    let downloadCalls = 0;
    const fakeFetch: typeof fetch = async (_input, init) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: {
            'accept-ranges': 'bytes',
            'content-length': String(payload.length),
          },
        });
      }
      downloadCalls += 1;
      const rangeHeader =
        init?.headers && typeof (init.headers as Record<string, string>).Range === 'string'
          ? (init.headers as Record<string, string>).Range
          : '';
      const m = rangeHeader.match(/^bytes=(\d+)-(\d+)$/);
      if (m) {
        const start = Number(m[1]);
        const end = Number(m[2]);
        const slice = payload.subarray(start, end + 1);
        return new Response(slice, {
          status: 206,
          headers: {
            'content-length': String(slice.length),
            'content-range': `bytes ${start}-${end}/${payload.length}`,
          },
        });
      }
      return new Response(payload, {
        status: 200,
        headers: { 'content-length': String(payload.length) },
      });
    };

    let failFirstInstall = true;
    const installedPaths: string[] = [];
    const installer = new WslRuntimeInstaller({
      cacheDir: dir,
      mirrorUrl: 'https://dl.hi0.dev/runtime/v1/wsl-test.msi',
      upstreamUrl: 'https://github.com/microsoft/WSL/releases/download/2.7.14/wsl.2.7.14.0.x64.msi',
      expectedSha256: sha256,
      expectedSizeBytes: payload.length,
      minParallelBytes: 1024,
      chunkSizeBytes: 256,
      parallelConcurrency: 6,
      fetchFn: fakeFetch,
      installMsiFn: async (msiPath) => {
        installedPaths.push(msiPath);
        if (failFirstInstall) {
          failFirstInstall = false;
          return { ok: false, needsReboot: true, output: 'msiexec failed (exitCode=1618)' };
        }
        return { ok: true, needsReboot: false, output: 'installed' };
      },
    });

    // First attempt: parallel Range download -> SHA-256 verified -> install fails -> cached MSI preserved on disk & needsReboot is false
    const snap1 = await installer.installAndWait();
    assert.equal(snap1.phase, 'error');
    assert.equal(snap1.needsReboot, false);
    assert.equal(snap1.msiPath, installedPaths[0]);
    assert.equal(existsSync(installedPaths[0]), true);
    assert.ok(downloadCalls > 1, 'Expected multi-chunk parallel Range requests');
    assert.equal(installedPaths.length, 1);

    // Second attempt: 0 HTTP requests, reuses SHA-256 verified cached MSI, succeeds, and deletes MSI cache
    const callsBeforeRetry = downloadCalls;
    const snap2 = await installer.installAndWait();
    assert.equal(snap2.phase, 'done');
    assert.equal(downloadCalls, callsBeforeRetry);
    assert.equal(installedPaths.length, 2);
    assert.equal(snap2.msiPath, null);
    assert.equal(existsSync(installedPaths[0]), false);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('WslRuntimeInstaller commits success state before MSI cleanup and retries transient EBUSY errors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-wsl-ebusy-'));
  try {
    const payload = Buffer.from('wsl-msi-ebusy-test-payload');
    const sha256 = createHash('sha256').update(payload).digest('hex');

    let removeAttempts = 0;
    let phaseDuringFirstCleanup: string | null = null;
    let msiPathDuringFirstCleanup: string | null = 'unset';
    let installedPath = '';

    const installer = new WslRuntimeInstaller({
      cacheDir: dir,
      expectedSha256: sha256,
      expectedSizeBytes: payload.length,
      fetchFn: async () => new Response(payload, { status: 200 }),
      installMsiFn: async (msiPath) => {
        installedPath = msiPath;
        return { ok: true, needsReboot: false, output: 'installed' };
      },
      cleanupRetryDelaysMs: [1, 1, 1],
      removeFileFn: async (targetPath) => {
        removeAttempts += 1;
        if (removeAttempts === 1) {
          const midSnap = installer.getSnapshot();
          phaseDuringFirstCleanup = midSnap.phase;
          msiPathDuringFirstCleanup = midSnap.msiPath;
        }
        if (removeAttempts <= 2) {
          const err = new Error('resource busy or locked') as NodeJS.ErrnoException;
          err.code = 'EBUSY';
          throw err;
        }
        rmSync(targetPath, { force: true });
      },
    });

    const snap = await installer.installAndWait();
    assert.equal(phaseDuringFirstCleanup, 'done');
    assert.equal(msiPathDuringFirstCleanup, null);
    assert.equal(removeAttempts, 3);
    assert.equal(snap.phase, 'done');
    assert.equal(snap.needsReboot, false);
    assert.equal(snap.msiPath, null);
    assert.equal(snap.error, null);
    assert.equal(existsSync(installedPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('WslRuntimeInstaller preserves done and needs_reboot state when MSI cleanup fails with persistent EPERM', async () => {
  for (const needsReboot of [false, true]) {
    const dir = mkdtempSync(join(tmpdir(), 'hi0-wsl-eperm-'));
    try {
      const payload = Buffer.from(`wsl-msi-eperm-test-${needsReboot}`);
      const sha256 = createHash('sha256').update(payload).digest('hex');
      const retryDelays = [1, 1, 1];
      let removeAttempts = 0;

      const installer = new WslRuntimeInstaller({
        cacheDir: dir,
        expectedSha256: sha256,
        expectedSizeBytes: payload.length,
        fetchFn: async () => new Response(payload, { status: 200 }),
        installMsiFn: async () => ({
          ok: true,
          needsReboot,
          output: needsReboot ? 'reboot required' : 'installed',
        }),
        cleanupRetryDelaysMs: retryDelays,
        removeFileFn: async () => {
          removeAttempts += 1;
          const err = new Error('operation not permitted') as NodeJS.ErrnoException;
          err.code = 'EPERM';
          throw err;
        },
      });

      const snap = await installer.installAndWait();
      assert.equal(removeAttempts, 1 + retryDelays.length);
      assert.equal(snap.phase, needsReboot ? 'needs_reboot' : 'done');
      assert.equal(snap.needsReboot, needsReboot);
      assert.equal(snap.msiPath, null);
      assert.equal(snap.error, null);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
});

test('Hub exposes GET /api/system/bootstrap/wsl and async POST /api/system/bootstrap/install-wsl', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-wsl-hub-'));
  const installer = new WslRuntimeInstaller({
    cacheDir: join(dir, 'downloads'),
    expectedSizeBytes: 100,
    fetchFn: async () => new Response(Buffer.alloc(100), { status: 200 }),
    expectedSha256: createHash('sha256').update(Buffer.alloc(100)).digest('hex'),
    installMsiFn: async () => ({ ok: true, needsReboot: true, output: 'reboot needed' }),
  });
  const hub = await createHubServer({
    port: 0,
    workspaceDir: dir,
    baseDataDir: dir,
    wslRuntimeInstaller: installer,
  });
  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    const startRes = await fetch(`${hub.url}/api/system/bootstrap/install-wsl`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ async: true }),
    });
    assert.equal(startRes.status, 200);
    const startBody = (await startRes.json()) as { ok: boolean; installer?: { phase: string } };
    assert.equal(startBody.ok, true);
    assert.ok(startBody.installer?.phase);

    await installer.installAndWait();
    const pollRes = await fetch(`${hub.url}/api/system/bootstrap/wsl`, { headers: authHeaders });
    assert.equal(pollRes.status, 200);
    const pollBody = (await pollRes.json()) as {
      ok: boolean;
      installer: { phase: string; needsReboot: boolean };
    };
    assert.equal(pollBody.installer.phase, 'needs_reboot');
    assert.equal(pollBody.installer.needsReboot, true);
  } finally {
    await hub.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('WslVmDriver.loadImageArchive stages into a fresh slot, cleans orphaned ext4.vhdx after swap, and falls back on ERROR_FILE_EXISTS', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-wsl-import-'));
  try {
    // Case 1: wsl --list --quiet does NOT include Hi0Computer, yet ext4.vhdx remains on disk
    const installDir1 = join(dir, 'wsl1', 'Hi0Computer');
    mkdirSync(installDir1, { recursive: true });
    writeFileSync(join(installDir1, 'ext4.vhdx'), 'stale-vhdx', 'utf8');
    let importedIntoDir1 = '';

    const driver1 = new WslVmDriver({
      baseDataDir: dir,
      wslInstallDir: installDir1,
      execWsl: async (args) => {
        if (args[0] === '--list' && args[1] === '--quiet') {
          return { stdout: 'Ubuntu\n', stderr: '' };
        }
        if (args[0] === '--import') {
          importedIntoDir1 = args[2]!;
          return { stdout: '', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
    });
    await driver1.loadImageArchive(join(dir, 'rootfs.tar'));
    assert.notEqual(importedIntoDir1, installDir1);
    assert.ok(existsSync(importedIntoDir1));
    await driver1.waitForPendingRetirement();
    assert.equal(existsSync(join(installDir1, 'ext4.vhdx')), false);

    // Case 2: First --import fails with ERROR_FILE_EXISTS -> cleans failed staged slot and retries into a fresh staged slot
    const installDir2 = join(dir, 'wsl2', 'Hi0Computer');
    const importDirs: string[] = [];
    const driver2 = new WslVmDriver({
      baseDataDir: dir,
      wslInstallDir: installDir2,
      execWsl: async (args) => {
        if (args[0] === '--list' && args[1] === '--quiet') {
          return { stdout: '', stderr: '' };
        }
        if (args[0] === '--import') {
          importDirs.push(args[2]!);
          if (importDirs.length === 1) {
            throw new Error(
              'The supplied install location is already in use. Error code: Wsl/Service/RegisterDistro/ERROR_FILE_EXISTS',
            );
          }
          return { stdout: '', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
    });
    await driver2.loadImageArchive(join(dir, 'rootfs.tar'));
    await driver2.waitForPendingRetirement();
    assert.equal(importDirs.length, 2);
    assert.notEqual(importDirs[0], importDirs[1]);
    assert.equal(existsSync(importDirs[0]!), false);
    assert.ok(existsSync(importDirs[1]!));
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('WslVmDriver stages upgrades side-by-side, preserves active distro on import failure/timeout, and cleans stale directories after swap', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-wsl-staged-'));
  try {
    const wslParent = join(dir, 'wsl');
    const activeDir = join(wslParent, 'Hi0Computer');
    const staleDir1 = join(wslParent, 'Hi0Computer-1700000000001');
    const staleDir2 = join(wslParent, 'Hi0Computer-1700000000002');
    const unrelatedDir = join(wslParent, 'Ubuntu');
    mkdirSync(activeDir, { recursive: true });
    mkdirSync(staleDir1, { recursive: true });
    mkdirSync(staleDir2, { recursive: true });
    mkdirSync(unrelatedDir, { recursive: true });
    writeFileSync(join(activeDir, 'ext4.vhdx'), 'active-user-data', 'utf8');
    writeFileSync(join(staleDir1, 'ext4.vhdx'), 'orphan-1', 'utf8');
    writeFileSync(join(staleDir2, 'ext4.vhdx'), 'orphan-2', 'utf8');
    writeFileSync(join(unrelatedDir, 'ext4.vhdx'), 'ubuntu-user-data', 'utf8');

    // Scenario 1: Failed `wsl --import` during upgrade leaves active Hi0Computer registered, intact, and selected
    const failCalls: string[][] = [];
    let failedStagedDistro = '';
    let failedStagedDir = '';
    const failDriver = new WslVmDriver({
      baseDataDir: dir,
      execWsl: async (args) => {
        failCalls.push(args);
        if (args[0] === '--list' && args[1] === '--quiet') {
          return { stdout: 'Ubuntu\nHi0Computer\n', stderr: '' };
        }
        if (args[0] === '--import') {
          failedStagedDistro = args[1]!;
          failedStagedDir = args[2]!;
          throw new Error('Wsl/Service/RegisterDistro/E_FAIL');
        }
        return { stdout: '', stderr: '' };
      },
    });
    assert.equal(failDriver.distroName, 'Hi0Computer');
    await assert.rejects(() => failDriver.loadImageArchive(join(dir, 'upgrade.tar.gz')), /E_FAIL/);
    assert.equal(failDriver.distroName, 'Hi0Computer', 'active distro must remain selected after failed import');
    assert.equal(existsSync(join(activeDir, 'ext4.vhdx')), true, 'active VHDX must remain untouched');
    assert.equal(existsSync(join(dir, WSL_ACTIVE_DISTRO_FILENAME)), false, 'pointer must not be updated on failure');
    assert.equal(
      failCalls.some((c) => (c[0] === '--unregister' || c[0] === '--terminate') && c[1] === 'Hi0Computer'),
      false,
      'active Hi0Computer distro must never be terminated or unregistered on failed upgrade',
    );
    assert.ok(failCalls.some((c) => c[0] === '--terminate' && c[1] === failedStagedDistro));
    assert.ok(failCalls.some((c) => c[0] === '--unregister' && c[1] === failedStagedDistro));
    assert.equal(existsSync(failedStagedDir), false, 'failed staged directory must be deleted');

    // Scenario 2: Timed-out `wsl --import` terminates + unregisters staged distro and deletes staged directory
    const timeoutCalls: string[][] = [];
    let timedOutStagedDistro = '';
    let timedOutStagedDir = '';
    const timeoutDriver = new WslVmDriver({
      baseDataDir: dir,
      execWsl: async (args) => {
        timeoutCalls.push(args);
        if (args[0] === '--list' && args[1] === '--quiet') {
          return { stdout: 'Ubuntu\nHi0Computer\n', stderr: '' };
        }
        if (args[0] === '--import') {
          timedOutStagedDistro = args[1]!;
          timedOutStagedDir = args[2]!;
          throw new Error('wsl.exe timed out after 300000ms (--import ...)');
        }
        return { stdout: '', stderr: '' };
      },
    });
    await assert.rejects(() => timeoutDriver.loadImageArchive(join(dir, 'upgrade.tar.gz')), /timed out/);
    assert.equal(timeoutDriver.distroName, 'Hi0Computer');
    assert.ok(timeoutCalls.some((c) => c[0] === '--terminate' && c[1] === timedOutStagedDistro));
    assert.ok(timeoutCalls.some((c) => c[0] === '--unregister' && c[1] === timedOutStagedDistro));
    assert.equal(existsSync(timedOutStagedDir), false, 'timed-out staged directory must be deleted');
    assert.equal(
      timeoutCalls.some((c) => (c[0] === '--unregister' || c[0] === '--terminate') && c[1] === 'Hi0Computer'),
      false,
    );

    // Scenario 3: Successful staged swap updates active pointer, retires old distro, and deletes stale Hi0Computer-<timestamp> dirs
    const swapCalls: string[][] = [];
    const swapDriver = new WslVmDriver({
      baseDataDir: dir,
      execWsl: async (args) => {
        swapCalls.push(args);
        if (args[0] === '--list' && args[1] === '--quiet') {
          return { stdout: 'Ubuntu\nHi0Computer\nHi0Computer-1700000000001\n', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
    });
    await swapDriver.loadImageArchive(join(dir, 'upgrade.tar.gz'));
    const newActiveDistro = swapDriver.distroName;
    const newActiveDir = swapDriver.wslInstallDir;
    assert.ok(newActiveDistro.startsWith('Hi0Computer-'));
    assert.ok(existsSync(newActiveDir));
    assert.equal(existsSync(join(dir, WSL_ACTIVE_DISTRO_FILENAME)), true);

    // Active pointer persists across restarts
    const reloadedDriver = new WslVmDriver({ baseDataDir: dir });
    assert.equal(reloadedDriver.distroName, newActiveDistro);
    assert.equal(reloadedDriver.wslInstallDir, newActiveDir);

    // Old managed distros were retired asynchronously, while unrelated Ubuntu was never touched
    await swapDriver.waitForPendingRetirement();
    assert.ok(swapCalls.some((c) => c[0] === '--unregister' && c[1] === 'Hi0Computer'));
    assert.ok(swapCalls.some((c) => c[0] === '--unregister' && c[1] === 'Hi0Computer-1700000000001'));
    assert.equal(swapCalls.some((c) => c[1] === 'Ubuntu'), false);

    // Stale Hi0Computer-* dirs and retired Hi0Computer dir are removed; active dir and unrelated Ubuntu dir remain
    assert.equal(existsSync(activeDir), false);
    assert.equal(existsSync(staleDir1), false);
    assert.equal(existsSync(staleDir2), false);
    assert.equal(existsSync(unrelatedDir), true);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('computeRuntimeDiskPreflightBytes accounts for direct .tar.gz fresh installs and side-by-side WSL2 upgrades', () => {
  const archiveSize = 520 * 1024 * 1024;
  const gunzipFresh = computeRuntimeDiskPreflightBytes({
    sizeBytes: archiveSize,
    isGzip: true,
    supportsGzipArchive: false,
    upgradingExistingImage: false,
    runtimeEngine: 'docker',
    existingPartBytes: 0,
  });
  const wslDirectFresh = computeRuntimeDiskPreflightBytes({
    sizeBytes: archiveSize,
    isGzip: true,
    supportsGzipArchive: true,
    upgradingExistingImage: false,
    runtimeEngine: 'wsl2',
    existingPartBytes: 0,
  });
  const wslSideBySideUpgrade = computeRuntimeDiskPreflightBytes({
    sizeBytes: archiveSize,
    isGzip: true,
    supportsGzipArchive: true,
    upgradingExistingImage: true,
    runtimeEngine: 'wsl2',
    existingPartBytes: 0,
  });
  const wslSideBySideUpgradeCached = computeRuntimeDiskPreflightBytes({
    sizeBytes: archiveSize,
    isGzip: true,
    supportsGzipArchive: true,
    upgradingExistingImage: true,
    runtimeEngine: 'wsl2',
    existingPartBytes: archiveSize,
  });

  assert.equal(gunzipFresh, Math.round(archiveSize * 2.5));
  assert.ok(wslDirectFresh < gunzipFresh, 'direct .tar.gz fresh import should require less space than gunzip');
  assert.ok(
    wslSideBySideUpgrade > wslDirectFresh,
    'side-by-side WSL2 upgrade must reserve headroom for two concurrent VHDX files',
  );
  assert.ok(
    wslSideBySideUpgradeCached < wslSideBySideUpgrade && wslSideBySideUpgradeCached > archiveSize,
    'cached archive reduces download bytes needed while still reserving VHDX space',
  );
});

test('RuntimeBootstrapManager persists image marker, upgrades stale 0.2.2 image on 1.1.0 manifest, and stays offline-safe', async () => {
  assert.equal(compareRuntimeVersions('1.1.0', '1.0.0'), 1);
  assert.equal(compareRuntimeVersions('1.0.0', '1.0.0'), 0);
  assert.equal(compareRuntimeVersions('1.0.5', '1.1.0'), -1);

  assert.equal(
    isRuntimeImageOutdated(
      {
        image: 'hi0-runtime:v1',
        arch: 'arm64',
        format: 'oci',
        version: '1.2.0',
        sha256: 'a'.repeat(64),
        importedAt: new Date().toISOString(),
      },
      {
        image: 'hi0-runtime:v1',
        arch: 'arm64',
        format: 'oci',
        version: '1.1.0',
        sha256: 'b'.repeat(64),
        url: 'https://dl.hi0.dev/runtime/v1/hi0-runtime-v1-arm64.tar',
      },
      { image: 'hi0-runtime:v1', arch: 'arm64', format: 'oci' },
    ),
    false,
    'must not downgrade when installed version is newer than remote manifest',
  );

  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-freshness-'));
  try {
    const payloadV110 = Buffer.from('hardened-v0.3.0-runtime-image-payload');
    const shaV110 = createHash('sha256').update(payloadV110).digest('hex');

    // Case 1: Legacy 0.2.2 user (hasImage=true, NO runtime-image-state.json) + remote 1.1.0 published
    //         -> Boot 1 boots local image immediately via ensureRunning() and stages verified 1.1.0 in background
    //         -> Boot 2 imports staged 1.1.0 with zero network requests, persists state marker, and calls driver.reset()
    let loadCalls = 0;
    let resetCalls = 0;
    let ensureCalls = 0;
    const upgradeDriver = {
      image: 'hi0-runtime:v1',
      runtime: 'apple-container' as const,
      guestArch: 'arm64' as const,
      imageFormat: 'oci' as const,
      checkContainerCli: async () => true,
      ensureSystemStarted: async () => {},
      hasImage: async () => true,
      loadImageArchive: async () => {
        loadCalls += 1;
      },
      ensureRunning: async () => {
        ensureCalls += 1;
        return { vmRunning: true, waylandReady: true };
      },
      reset: async () => {
        resetCalls += 1;
        return { vmRunning: true, waylandReady: true };
      },
    };
    const manifestFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('manifest.json')) {
        return new Response(
          JSON.stringify({
            image: 'hi0-runtime:v1',
            arch: 'arm64',
            format: 'oci',
            version: '1.1.0',
            url: 'https://dl.hi0.dev/runtime/v1/hi0-runtime-v1-arm64.tar',
            sizeBytes: payloadV110.length,
            sha256: shaV110,
            compression: 'none',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(payloadV110, {
        status: 200,
        headers: { 'Content-Length': String(payloadV110.length) },
      });
    };

    const cache1 = join(dir, 'cache1');
    const mgr1 = new RuntimeBootstrapManager({
      driver: upgradeDriver,
      cacheDir: cache1,
      manifestUrl: 'https://dl.hi0.dev/runtime/v1/manifest.json',
      fetchFn: manifestFetch,
    });
    const snap1 = await mgr1.start();
    assert.equal(snap1.phase, 'ready');
    assert.equal(loadCalls, 0);
    assert.equal(resetCalls, 0);
    assert.equal(ensureCalls, 1);

    await mgr1.waitForBackgroundUpdate();
    assert.equal(mgr1.getSnapshot().backgroundUpdateStatus, 'staged');
    assert.equal(mgr1.getSnapshot().stagedUpdateReady, true);
    assert.equal(mgr1.getSnapshot().stagedUpdateVersion, '1.1.0');
    assert.equal(mgr1.getSnapshot().stagedUpdateSha256, shaV110);

    // Next cold boot applies the verified staged 1.1.0 update with zero network requests
    let boot2NetworkCalls = 0;
    const mgr1NextBoot = new RuntimeBootstrapManager({
      driver: upgradeDriver,
      cacheDir: cache1,
      manifestUrl: 'https://dl.hi0.dev/runtime/v1/manifest.json',
      fetchFn: async () => {
        boot2NetworkCalls += 1;
        throw new Error('should not fetch network during staged update import');
      },
    });
    const snap1Next = await mgr1NextBoot.start();
    assert.equal(snap1Next.phase, 'ready');
    assert.equal(boot2NetworkCalls, 0);
    assert.equal(loadCalls, 1);
    assert.equal(resetCalls, 1);
    assert.equal(ensureCalls, 1);
    assert.equal(snap1Next.installedImageVersion, '1.1.0');
    assert.equal(snap1Next.installedImageSha256, shaV110);
    assert.equal(existsSync(join(cache1, RUNTIME_IMAGE_STATE_FILENAME)), true);

    // Case 2: Subsequent launch with matching marker skips download and calls ensureRunning()
    const mgr2 = new RuntimeBootstrapManager({
      driver: upgradeDriver,
      cacheDir: cache1,
      manifestUrl: 'https://dl.hi0.dev/runtime/v1/manifest.json',
      fetchFn: manifestFetch,
    });
    const snap2 = await mgr2.start();
    assert.equal(snap2.phase, 'ready');
    await mgr2.waitForBackgroundUpdate();
    assert.equal(loadCalls, 1, 'should not re-download when version & sha256 match');
    assert.equal(ensureCalls, 2);
    assert.equal(mgr2.getSnapshot().backgroundUpdateStatus, 'up_to_date');

    // Case 3: Offline mode (manifest fetch throws) still boots existing local image cleanly
    const cacheOffline = join(dir, 'cache-offline');
    let offlineLoads = 0;
    let offlineEnsure = 0;
    const offlineMgr = new RuntimeBootstrapManager({
      driver: {
        ...upgradeDriver,
        loadImageArchive: async () => {
          offlineLoads += 1;
        },
        ensureRunning: async () => {
          offlineEnsure += 1;
          return { vmRunning: true, waylandReady: true };
        },
      },
      cacheDir: cacheOffline,
      manifestUrl: 'https://dl.hi0.dev/runtime/v1/manifest.json',
      fetchFn: async () => {
        throw new Error('ENETUNREACH offline');
      },
    });
    const offlineSnap = await offlineMgr.start();
    assert.equal(offlineSnap.phase, 'ready');
    assert.equal(offlineLoads, 0);
    assert.equal(offlineEnsure, 1);

    // Case 4: Legacy image without marker when remote still only publishes 1.0.0 does NOT spuriously re-download
    const cacheOldRemote = join(dir, 'cache-old-remote');
    let oldRemoteLoads = 0;
    const oldRemoteMgr = new RuntimeBootstrapManager({
      driver: {
        ...upgradeDriver,
        loadImageArchive: async () => {
          oldRemoteLoads += 1;
        },
      },
      cacheDir: cacheOldRemote,
      manifestUrl: 'https://dl.hi0.dev/runtime/v1/manifest.json',
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            image: 'hi0-runtime:v1',
            arch: 'arm64',
            format: 'oci',
            version: '1.0.0',
            url: 'https://dl.hi0.dev/runtime/v1/hi0-runtime-v1-arm64.tar',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    });
    const oldRemoteSnap = await oldRemoteMgr.start();
    assert.equal(oldRemoteSnap.phase, 'ready');
    assert.equal(oldRemoteLoads, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Windows Inno Setup script coordinates Restart Manager shutdown, scoped runtime node teardown, and runtime upgrade cleanup', () => {
  const repoRoot = join(import.meta.dirname, '..', '..', '..');
  const iss = readFileSync(join(repoRoot, 'apps', 'win-installer', 'hi0-setup.iss'), 'utf8');
  const readme = readFileSync(join(repoRoot, 'apps', 'win-installer', 'README.md'), 'utf8');

  // Startup AppMutex dead-end must be removed so CloseApplications / Restart Manager can run interactively
  assert.doesNotMatch(iss, /^\s*AppMutex\s*=/m);
  assert.match(iss, /^\s*CloseApplications=yes\s*$/m);
  assert.match(iss, /^\s*CloseApplicationsFilter=\*\.exe,\*\.dll,\*\.node\s*$/m);

  // [InstallDelete] must clear {app}\runtime on in-place upgrades
  const installDeleteMatch = iss.match(/\[InstallDelete\]([\s\S]*?)\n\[/);
  assert.ok(installDeleteMatch, 'expected [InstallDelete] section');
  assert.match(installDeleteMatch[1], /Type:\s*filesandordirs;\s*Name:\s*"\{app\}\\runtime"/);

  // [UninstallRun] is replaced by RunUnifiedUninstallCleanup delegating hi0-cli.js uninstall --yes --external-uninstall
  assert.doesNotMatch(iss, /^\[UninstallRun\]/m);
  assert.match(
    iss,
    /procedure\s+RunUnifiedUninstallCleanup[\s\S]*hi0-cli\.js[\s\S]*uninstall\s+--yes\s+--external-uninstall/,
  );

  // Bilingual wizard messages and silent /RELAUNCH de-elevated launch remain intact
  assert.match(iss, /english\.LaunchHi0=/);
  assert.match(iss, /chinesesimplified\.LaunchHi0=/);
  assert.match(iss, /Flags:\s*nowait\s+runasoriginaluser\s+skipifnotsilent;\s*Check:\s*ShouldRelaunchAfterSilentInstall/);
  assert.match(iss, /\/RELAUNCH/);

  // Silent teardown + mutex release wait + scoped {app}\runtime node.exe teardown in both setup & uninstall
  assert.match(iss, /Hi0SingleInstanceMutex\s*=\s*'Local\\Hi0ComputerSingleInstanceMutex'/);
  assert.match(iss, /CheckForMutexes\(Hi0SingleInstanceMutex\)/);
  assert.match(iss, /procedure\s+StopBundledRuntimeNodeProcesses/);
  assert.match(iss, /ExpandConstant\('\{app\}\\runtime'\)/);
  assert.match(iss, /StartsWith\(\$prefix,\s*\[System\.StringComparison\]::OrdinalIgnoreCase\)/);
  assert.match(iss, /if\s+WizardSilent\s+then[\s\S]*StopRunningHi0Processes/);
  assert.match(iss, /if\s+UninstallSilent\s+then[\s\S]*StopRunningHi0Processes/);
  assert.match(iss, /procedure\s+CurStepChanged\(CurStep:\s*TSetupStep\)[\s\S]*WaitForHi0MutexRelease[\s\S]*StopBundledRuntimeNodeProcesses/);
  assert.match(
    iss,
    /procedure\s+CurUninstallStepChanged\(CurUninstallStep:\s*TUninstallStep\)[\s\S]*WaitForHi0MutexRelease[\s\S]*StopBundledRuntimeNodeProcesses[\s\S]*RunUnifiedUninstallCleanup/,
  );

  // Interactive uninstall must stop Hi0.exe unconditionally in usUninstall (with retry + warning),
  // while InitializeUninstall stays guarded by UninstallSilent so canceling leaves Hi0.exe running.
  const initUninstallMatch = iss.match(/function\s+InitializeUninstall:\s*Boolean;([\s\S]*?)\r?\nend;/);
  assert.ok(initUninstallMatch, 'expected InitializeUninstall function');
  assert.match(initUninstallMatch[1], /if\s+UninstallSilent\s+then[\s\S]*StopRunningHi0Processes/);

  const curUninstallMatch = iss.match(
    /procedure\s+CurUninstallStepChanged\(CurUninstallStep:\s*TUninstallStep\);([\s\S]*?)\r?\nend;/,
  );
  assert.ok(curUninstallMatch, 'expected CurUninstallStepChanged procedure');
  const curUninstallBody = curUninstallMatch[1];
  assert.doesNotMatch(curUninstallBody, /\bUninstallSilent\b/);
  assert.doesNotMatch(curUninstallBody, /CheckForMutexes\(Hi0SingleInstanceMutex\)/);
  assert.match(
    curUninstallBody,
    /StopRunningHi0Processes;[\s\S]*if\s+not\s+WaitForHi0MutexRelease\(5000\)\s+then[\s\S]*StopRunningHi0Processes;[\s\S]*Log\([\s\S]*StopBundledRuntimeNodeProcesses;[\s\S]*RunUnifiedUninstallCleanup;/,
  );

  // Interactive upgrades wait for Restart Manager graceful shutdown first, then enforce fallback teardown regardless of WizardSilent
  const curStepMatch = iss.match(/procedure\s+CurStepChanged\(CurStep:\s*TSetupStep\);([\s\S]*?)\r?\nend;/);
  assert.ok(curStepMatch, 'expected CurStepChanged procedure');
  const curStepBody = curStepMatch[1];
  assert.doesNotMatch(curStepBody, /\bWizardSilent\b/);
  assert.match(
    curStepBody,
    /WaitForHi0MutexRelease\(5000\);[\s\S]*if\s+CheckForMutexes\(Hi0SingleInstanceMutex\)\s+then[\s\S]*StopRunningHi0Processes;[\s\S]*WaitForHi0MutexRelease\(5000\)[\s\S]*StopBundledRuntimeNodeProcesses;/,
  );

  // Windows E2E smoke test verifies live-process uninstall and checks CurUninstallStepChanged contract
  const smokeScript = readFileSync(join(repoRoot, 'scripts', 'e2e-win-smoke.ps1'), 'utf8');
  assert.match(smokeScript, /Relaunching Hi0\.exe/);
  assert.match(smokeScript, /CurUninstallStepChanged/);
  assert.match(smokeScript, /UninstallSilent/);

  // README documents Restart Manager shutdown, scoped runtime\node.exe teardown, and {app}\runtime cleanup
  assert.match(readme, /Restart Manager/i);
  assert.match(readme, /WM_QUERYENDSESSION/);
  assert.match(readme, /WM_ENDSESSION/);
  assert.match(readme, /\{app\}\\runtime/);
});

test('Windows Inno Setup bounds same-user cleanup with CreateProcessW, separates delegation failures, and cleans interactive user Programs\\Hi0', () => {
  const repoRoot = join(import.meta.dirname, '..', '..', '..');
  const iss = readFileSync(join(repoRoot, 'apps', 'win-installer', 'hi0-setup.iss'), 'utf8');

  // 1. Tri-state delegation result enum and TryRunAsInteractiveUser return type
  assert.match(
    iss,
    /TInteractiveRunResult\s*=\s*\(\s*SameUser,\s*Delegated,\s*DelegationFailed\s*\);/,
  );
  const tryRunMatch = iss.match(
    /function\s+TryRunAsInteractiveUser\([^)]*\):\s*TInteractiveRunResult;([\s\S]*?)\r?\nend;/,
  );
  assert.ok(tryRunMatch, 'expected TryRunAsInteractiveUser to return TInteractiveRunResult');
  const tryRunBody = tryRunMatch[1];
  assert.match(tryRunBody, /Result\s*:=\s*DelegationFailed;/);
  assert.match(tryRunBody, /if\s+EqualSid\(SelfUser\.SidPtr,\s*ShellUser\.SidPtr\)\s+then[\s\S]*Result\s*:=\s*SameUser;/);
  assert.match(tryRunBody, /CreateProcessWithTokenW[\s\S]*Result\s*:=\s*Delegated;/);
  assert.match(tryRunBody, /WaitForSingleObject\(ProcInfo\.hProcess,\s*UNINSTALL_CLI_TIMEOUT_MS\)/);
  assert.match(tryRunBody, /TerminateProcess\(ProcInfo\.hProcess,\s*1\)/);

  // 2. Bounded CreateProcessW helper enforces timeout and terminates stalled child processes
  assert.match(iss, /function\s+CreateProcessW\([\s\S]*external\s+'CreateProcessW@kernel32\.dll\s+stdcall';/);
  const boundedMatch = iss.match(
    /function\s+RunBoundedProcess\([^)]*\):\s*Boolean;([\s\S]*?)\r?\nend;/,
  );
  assert.ok(boundedMatch, 'expected RunBoundedProcess helper');
  const boundedBody = boundedMatch[1];
  assert.match(boundedBody, /CreateProcessW\(/);
  assert.match(boundedBody, /WaitForSingleObject\(ProcInfo\.hProcess,\s*TimeoutMs\)/);
  assert.match(boundedBody, /TerminateProcess\(ProcInfo\.hProcess,\s*1\)/);

  // 3. RunUnifiedUninstallCleanup uses tri-state dispatch, never falls back to admin token on DelegationFailed,
  //    never uses unbounded Exec(ewWaitUntilTerminated), and guards interactive warning with UninstallSilent
  const cleanupMatch = iss.match(/procedure\s+RunUnifiedUninstallCleanup;([\s\S]*?)\r?\nend;/);
  assert.ok(cleanupMatch, 'expected RunUnifiedUninstallCleanup procedure');
  const cleanupBody = cleanupMatch[1];
  assert.doesNotMatch(cleanupBody, /\bExec\s*\(/);
  assert.doesNotMatch(cleanupBody, /ewWaitUntilTerminated/);
  assert.match(cleanupBody, /RunResult\s*:=\s*TryRunAsInteractiveUser\(NodeExe,\s*Params,\s*WorkDir\);/);
  assert.match(cleanupBody, /if\s+RunResult\s*=\s*Delegated\s+then\s+Exit;/);
  assert.match(
    cleanupBody,
    /if\s+RunResult\s*=\s*DelegationFailed\s+then[\s\S]*if\s+not\s+UninstallSilent\s+then[\s\S]*SuppressibleMsgBox\(CustomMessage\('UninstallDelegationFailed'\)/,
  );
  assert.match(
    cleanupBody,
    /RunBoundedProcess\(NodeExe,\s*Params,\s*WorkDir,\s*UNINSTALL_CLI_TIMEOUT_MS,\s*ExitCode\)/,
  );

  // 4. Bilingual delegation-failure notice includes manual hi0 uninstall --yes command
  assert.match(iss, /english\.UninstallDelegationFailed=.*hi0 uninstall --yes/);
  assert.match(iss, /chinesesimplified\.UninstallDelegationFailed=.*hi0 uninstall --yes/);

  // 5. [InstallDelete] and [UninstallDelete] do not rely on elevated {localappdata}\Programs\Hi0;
  //    interactive user's %LOCALAPPDATA%\Programs\Hi0 is removed via GetUserProfileDirectoryW in both install and uninstall
  const installDeleteMatch = iss.match(/\[InstallDelete\]([\s\S]*?)\n\[/);
  assert.ok(installDeleteMatch, 'expected [InstallDelete] section');
  assert.doesNotMatch(installDeleteMatch[1], /\{localappdata\}\\Programs\\Hi0/i);

  const uninstallDeleteMatch = iss.match(/\[UninstallDelete\]([\s\S]*?)\n\[/);
  assert.ok(uninstallDeleteMatch, 'expected [UninstallDelete] section');
  assert.doesNotMatch(uninstallDeleteMatch[1], /\{localappdata\}\\Programs\\Hi0/i);

  assert.match(
    iss,
    /function\s+GetUserProfileDirectoryW\([\s\S]*external\s+'GetUserProfileDirectoryW@userenv\.dll\s+stdcall';/,
  );
  const legacyDirMatch = iss.match(
    /procedure\s+RemoveInteractiveUserLegacyProgramsDir;([\s\S]*?)\r?\nend;/,
  );
  assert.ok(legacyDirMatch, 'expected RemoveInteractiveUserLegacyProgramsDir procedure');
  const legacyDirBody = legacyDirMatch[1];
  assert.match(legacyDirBody, /GetUserProfileDirectoryW\(ShellToken,\s*ProfileDir,\s*BufLen\)/);
  assert.match(legacyDirBody, /AppData\\Local\\Programs\\Hi0/);
  assert.match(legacyDirBody, /FILE_ATTRIBUTE_REPARSE_POINT/);
  assert.match(legacyDirBody, /DelTree\(LegacyProgramsDir,\s*True,\s*True,\s*True\)/);

  const curStepMatch = iss.match(/procedure\s+CurStepChanged\(CurStep:\s*TSetupStep\);([\s\S]*?)\r?\nend;/);
  assert.ok(curStepMatch, 'expected CurStepChanged procedure');
  assert.match(curStepMatch[1], /RemoveInteractiveUserLegacyProgramsDir;/);

  const curUninstallMatch = iss.match(
    /procedure\s+CurUninstallStepChanged\(CurUninstallStep:\s*TUninstallStep\);([\s\S]*?)\r?\nend;/,
  );
  assert.ok(curUninstallMatch, 'expected CurUninstallStepChanged procedure');
  assert.match(curUninstallMatch[1], /RemoveInteractiveUserLegacyProgramsDir;/);
});

test('Windows release pipeline signs installer, uninstaller, and binaries with optional CI PFX secrets and signer pins', () => {
  const repoRoot = join(import.meta.dirname, '..', '..', '..');
  const iss = readFileSync(join(repoRoot, 'apps', 'win-installer', 'hi0-setup.iss'), 'utf8');
  const buildWin = readFileSync(join(repoRoot, 'scripts', 'build-win.ps1'), 'utf8');
  const smokeWin = readFileSync(join(repoRoot, 'scripts', 'e2e-win-smoke.ps1'), 'utf8');
  const releaseYml = readFileSync(join(repoRoot, '.github', 'workflows', 'release.yml'), 'utf8');
  const winRuntimeRs = readFileSync(join(repoRoot, 'apps', 'win-shell', 'src', 'runtime.rs'), 'utf8');

  // 1. hi0-setup.iss conditionally enables SignTool and SignedUninstaller=yes inside [Setup]
  const setupSectionMatch = iss.match(/\[Setup\]([\s\S]*?)\n\[/);
  assert.ok(setupSectionMatch, 'expected [Setup] section in hi0-setup.iss');
  assert.match(
    setupSectionMatch[1],
    /#ifdef\s+MySignTool[\s\S]*SignTool=\{#MySignTool\}[\s\S]*SignedUninstaller=yes[\s\S]*#endif/,
  );

  // 2. build-win.ps1 passes /S and /DMySignTool to ISCC via -SignFile without leaking PFX credentials
  assert.match(buildWin, /\[string\]\$SignFile\s*=\s*''/);
  assert.match(buildWin, /'\/fd',\s*'SHA256',\s*'\/tr',\s*\$timestampUrl,\s*'\/td',\s*'SHA256'/);
  assert.match(buildWin, /Windows Kits\\10\\bin/);
  assert.match(buildWin, /\/Shi0sign=\$signToolCmd/);
  assert.match(buildWin, /'\/DMySignTool=hi0sign'/);
  assert.match(buildWin, /-SignFile `\$f/);
  // Must not put PFX password or /p directly in the ISCC SignTool command line
  assert.doesNotMatch(buildWin, /\$signToolCmd\s*=.*HI0_WIN_SIGN_PFX_PASSWORD/);
  assert.doesNotMatch(buildWin, /\$signToolCmd\s*=.*\/p\b/);
  // Must not sign the portable ZIP archive itself
  assert.doesNotMatch(buildWin, /Invoke-AuthenticodeSign\s+-FilePath\s+\$PortableZip/);
  // Must define Invoke-AuthenticodeSign exactly once so staging uses Resolve-SignToolPath and retries
  const signFnDefs = buildWin.match(/\bfunction\s+Invoke-AuthenticodeSign\b/gi) ?? [];
  assert.equal(signFnDefs.length, 1, 'expected exactly one Invoke-AuthenticodeSign definition in scripts/build-win.ps1');

  // 3. release.yml package-windows configures optional PFX signing, exports signer pins, and always cleans up PFX
  const pkgWinMatch = releaseYml.match(/^  package-windows:\r?\n([\s\S]*?)(?=\r?\n  [a-zA-Z0-9_-]+:|(?![\s\S]))/m);
  assert.ok(pkgWinMatch, 'expected package-windows job in release.yml');
  const pkgWin = pkgWinMatch[1];
  assert.match(pkgWin, /WINDOWS_SIGN_PFX_BASE64:\s*\$\{\{\s*secrets\.WINDOWS_SIGN_PFX_BASE64\s*\}\}/);
  assert.match(pkgWin, /WINDOWS_SIGN_PFX_PASSWORD:\s*\$\{\{\s*secrets\.WINDOWS_SIGN_PFX_PASSWORD\s*\}\}/);
  assert.match(pkgWin, /HI0_WINDOWS_SIGNER_SUBJECT:\s*\$\{\{\s*secrets\.HI0_WINDOWS_SIGNER_SUBJECT\s*\}\}/);
  assert.match(pkgWin, /HI0_WINDOWS_SIGNER_THUMBPRINT:\s*\$\{\{\s*secrets\.HI0_WINDOWS_SIGNER_THUMBPRINT\s*\}\}/);
  assert.match(pkgWin, /HI0_WIN_SIGN_PFX=\$pfxPath/);
  assert.match(pkgWin, /HI0_WIN_SIGN_PFX_PASSWORD<<\$delim/);
  assert.match(pkgWin, /if:\s*always\(\)[\s\S]*Remove-Item\s+-Force\s+-Path\s+\$path/);

  // 4. e2e-win-smoke.ps1 verifies Get-AuthenticodeSignature on setup, Hi0.exe, hi0-updater.exe, and unins000.exe when signed
  assert.match(smokeWin, /function\s+Assert-AuthenticodeSignature/);
  assert.match(smokeWin, /Get-AuthenticodeSignature\s+-FilePath\s+\$FilePath/);
  assert.match(smokeWin, /\$sig\.Status\s*-ne\s*'Valid'/);
  assert.match(smokeWin, /\$sig\.TimeStamperCertificate/);
  assert.match(smokeWin, /foreach\s*\(\$signedBinary\s+in\s+@\(\$SetupExe,\s*\$Hi0Exe,\s*\$UpdaterExe,\s*\$UninstallExe\)\)/);

  // 5. win-shell forwards compile-time signer pins to wland-hub when not overridden at runtime
  assert.match(winRuntimeRs, /option_env!\("HI0_WINDOWS_SIGNER_SUBJECT"\)/);
  assert.match(winRuntimeRs, /option_env!\("HI0_WINDOWS_SIGNER_THUMBPRINT"\)/);
});

test('Windows E2E smoke script stages zstd, gzip, and raw VHDX archives with magic-byte detection and validation', () => {
  const repoRoot = join(import.meta.dirname, '..', '..', '..');
  const smokeWin = readFileSync(join(repoRoot, 'scripts', 'e2e-win-smoke.ps1'), 'utf8');

  // Static contract checks for shared Node staging, magic-byte detection, and post-stage validation
  assert.match(smokeWin, /\$stageVhdxScript\s*=\s*@'/);
  assert.match(smokeWin, /0x28[\s\S]*0xb5[\s\S]*0x2f[\s\S]*0xfd/);
  assert.match(smokeWin, /0x1f[\s\S]*0x8b/);
  assert.match(smokeWin, /typeof zlib\.createZstdDecompress !== 'function'/);
  assert.match(smokeWin, /zlib\.createZstdDecompress\(/);
  assert.match(smokeWin, /zlib\.createGunzip\(/);
  assert.match(smokeWin, /&\s+\$BundledNode\s+-e\s+\$stageVhdxScript\s+\$resolvedVhdxArchive\s+\$stagedVhdxPath/);
  assert.match(smokeWin, /\$LASTEXITCODE\s+-ne\s+0\s+-or\s+-not\s+\(Test-Path\s+-LiteralPath\s+\$stagedVhdxPath\)/);
  assert.match(smokeWin, /\$stagedVhdxItem\.Length\s+-le\s+0/);

  // Extract and execute the embedded staging script against real zstd, gzip, raw, and corrupt fixtures
  const scriptMatch = smokeWin.match(/\$stageVhdxScript\s*=\s*@'\r?\n([\s\S]*?)\r?\n'@/);
  assert.ok(scriptMatch, 'expected $stageVhdxScript here-string in scripts/e2e-win-smoke.ps1');
  const stageScript = scriptMatch[1];

  const tempDir = mkdtempSync(join(tmpdir(), 'hi0-smoke-vhdx-stage-'));
  try {
    const rawPayload = Buffer.from('vhdxfile-smoke-test-payload-' + 'x'.repeat(2048), 'utf8');
    const zstdPayload = zstdCompressSync(rawPayload);
    const gzipPayload = gzipSync(rawPayload);

    const cases: Array<{ name: string; content: Buffer }> = [
      { name: 'hi0-runtime-v1-amd64.vhdx.zst', content: zstdPayload },
      { name: 'HI0-RUNTIME-V1-AMD64.VHDX.ZST', content: zstdPayload },
      { name: 'zstd-without-extension', content: zstdPayload },
      { name: 'hi0-runtime-v1-amd64.vhdx.gz', content: gzipPayload },
      { name: 'gzip-without-extension', content: gzipPayload },
      { name: 'ext4.vhdx', content: rawPayload },
    ];

    for (const [idx, testCase] of cases.entries()) {
      const inputPath = join(tempDir, testCase.name);
      const outputPath = join(tempDir, `staged-${idx}.vhdx`);
      writeFileSync(inputPath, testCase.content);
      execFileSync(process.execPath, ['-e', stageScript, inputPath, outputPath], { stdio: 'pipe' });
      const staged = readFileSync(outputPath);
      assert.deepEqual(staged, rawPayload, `expected ${testCase.name} to stage exact raw VHDX bytes`);
    }

    // Truncated zstd stream must fail before wsl.exe --import-in-place runs
    const truncatedZstdPath = join(tempDir, 'truncated.vhdx.zst');
    const truncatedOutPath = join(tempDir, 'truncated-out.vhdx');
    writeFileSync(truncatedZstdPath, zstdPayload.subarray(0, Math.max(8, Math.floor(zstdPayload.length / 2))));
    assert.throws(
      () => execFileSync(process.execPath, ['-e', stageScript, truncatedZstdPath, truncatedOutPath], { stdio: 'pipe' }),
      'expected truncated .vhdx.zst archive to fail staging',
    );

    // Corrupt non-zstd bytes with .vhdx.zst extension must also fail rather than copying verbatim
    const corruptZstdPath = join(tempDir, 'corrupt.vhdx.zst');
    const corruptOutPath = join(tempDir, 'corrupt-out.vhdx');
    writeFileSync(corruptZstdPath, Buffer.from('not-a-valid-zstd-archive', 'utf8'));
    assert.throws(
      () => execFileSync(process.execPath, ['-e', stageScript, corruptZstdPath, corruptOutPath], { stdio: 'pipe' }),
      'expected corrupt .vhdx.zst archive to fail staging',
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

function dirOr(p: string): string {
  return p;
}

function createFakeChildProcess(pid: number): {
  proc: ChildProcess;
  emitter: EventEmitter;
  killCalls: Array<NodeJS.Signals | number | undefined>;
  unrefCalls: number;
  setExitCode: (code: number | null) => void;
} {
  const emitter = new EventEmitter();
  const state = {
    pid,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    killCalls: [] as Array<NodeJS.Signals | number | undefined>,
    unrefCalls: 0,
  };
  const proc = Object.defineProperties(emitter, {
    pid: { get: () => state.pid, enumerable: true },
    exitCode: { get: () => state.exitCode, enumerable: true },
    signalCode: { get: () => state.signalCode, enumerable: true },
    kill: {
      value(signal?: NodeJS.Signals | number) {
        state.killCalls.push(signal);
        return true;
      },
      enumerable: true,
    },
    unref: {
      value() {
        state.unrefCalls += 1;
        return proc;
      },
      enumerable: true,
    },
  }) as unknown as ChildProcess;
  return {
    proc,
    emitter,
    killCalls: state.killCalls,
    get unrefCalls() {
      return state.unrefCalls;
    },
    setExitCode(code: number | null) {
      state.exitCode = code;
    },
  };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code !== 'ESRCH';
  }
}

async function waitForPidExit(pid: number, maxWaitMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 30));
  }
  return !isPidAlive(pid);
}

test('killProcessTree on win32 runs %SystemRoot%\\System32\\taskkill.exe first and only falls back to child.kill() on error, non-zero exit with live child, or timeout', async () => {
  // 1. Happy path: taskkill.exe runs with /PID <pid> /T /F and exits 0 -> child.kill() is NEVER called
  {
    const target = createFakeChildProcess(4242);
    const taskkill = createFakeChildProcess(9001);
    const spawned: Array<{ cmd: string; args: readonly string[] }> = [];
    const fakeSpawn = ((cmd: string, args: readonly string[]) => {
      spawned.push({ cmd, args: [...args] });
      return taskkill.proc;
    }) as unknown as typeof spawn;

    killProcessTree(target.proc, 'win32', {
      graceMs: 80,
      env: { SystemRoot: 'D:\\WinOS' },
      spawnFn: fakeSpawn,
      logger: () => {},
    });

    assert.equal(spawned.length, 1);
    assert.equal(spawned[0]!.cmd, 'D:\\WinOS\\System32\\taskkill.exe');
    assert.deepEqual(spawned[0]!.args, ['/PID', '4242', '/T', '/F']);
    assert.equal(target.killCalls.length, 0, 'child.kill() must NOT run immediately after spawning taskkill');

    taskkill.setExitCode(0);
    taskkill.emitter.emit('exit', 0, null);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(target.killCalls.length, 0, 'child.kill() must NOT run after taskkill exits 0');
  }

  // 2. Async spawn error on taskkill.exe -> triggers fallback child.kill()
  {
    const target = createFakeChildProcess(4243);
    const taskkill = createFakeChildProcess(9002);
    const logged: string[] = [];
    const fakeSpawn = (() => taskkill.proc) as unknown as typeof spawn;

    killProcessTree(target.proc, 'win32', {
      graceMs: 200,
      env: { SystemRoot: 'C:\\Windows' },
      spawnFn: fakeSpawn,
      logger: (msg) => logged.push(msg),
    });

    assert.equal(target.killCalls.length, 0);
    taskkill.emitter.emit('error', Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    assert.equal(target.killCalls.length, 1, 'child.kill() must run when taskkill emits error');
    assert.equal(logged.length, 1);
  }

  // 3. Synchronous spawn throw -> triggers fallback child.kill()
  {
    const target = createFakeChildProcess(4244);
    const fakeSpawn = (() => {
      throw new Error('spawn EACCES');
    }) as unknown as typeof spawn;

    killProcessTree(target.proc, 'win32', {
      graceMs: 200,
      env: {},
      spawnFn: fakeSpawn,
      logger: () => {},
    });

    assert.equal(target.killCalls.length, 1, 'child.kill() must run when taskkill throws synchronously');
  }

  // 4. Non-zero taskkill exit while child is still alive -> triggers fallback child.kill()
  {
    const target = createFakeChildProcess(4245);
    const taskkill = createFakeChildProcess(9003);
    const fakeSpawn = (() => taskkill.proc) as unknown as typeof spawn;

    killProcessTree(target.proc, 'win32', {
      graceMs: 200,
      env: { SystemRoot: 'C:\\Windows' },
      spawnFn: fakeSpawn,
      logger: () => {},
    });

    assert.equal(target.killCalls.length, 0);
    taskkill.setExitCode(1);
    taskkill.emitter.emit('exit', 1, null);
    assert.equal(target.killCalls.length, 1, 'child.kill() must run when taskkill exits non-zero while child is alive');
  }

  // 5. Non-zero taskkill exit after child has already exited -> does NOT call child.kill()
  {
    const target = createFakeChildProcess(4246);
    const taskkill = createFakeChildProcess(9004);
    const fakeSpawn = (() => taskkill.proc) as unknown as typeof spawn;

    killProcessTree(target.proc, 'win32', {
      graceMs: 200,
      env: { SystemRoot: 'C:\\Windows' },
      spawnFn: fakeSpawn,
      logger: () => {},
    });

    target.setExitCode(0);
    target.emitter.emit('exit', 0, null);
    taskkill.setExitCode(128);
    taskkill.emitter.emit('exit', 128, null);
    assert.equal(target.killCalls.length, 0, 'child.kill() must NOT run when child already exited');
  }

  // 6. Hanging taskkill exceeds bounded grace period while child stays alive -> triggers fallback child.kill()
  {
    const target = createFakeChildProcess(4247);
    const taskkill = createFakeChildProcess(9005);
    const fakeSpawn = (() => taskkill.proc) as unknown as typeof spawn;

    killProcessTree(target.proc, 'win32', {
      graceMs: 40,
      env: { SystemRoot: 'C:\\Windows' },
      spawnFn: fakeSpawn,
      logger: () => {},
    });

    assert.equal(target.killCalls.length, 0);
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(target.killCalls.length, 1, 'child.kill() must run after bounded grace period when taskkill hangs');
  }
});

test('defaultExecWsl preserves WSL_UTF8=1, decodes UTF-16LE output, and aborts/times out cleanly with process-tree cleanup', async () => {
  // 1. Preserves WSL_UTF8=1 and decodes UTF-16LE stdout
  const okRes = await defaultExecWsl(
    process.execPath,
    [
      '-e',
      "process.stdout.write(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('WSL_UTF8=' + process.env.WSL_UTF8 + '\\r\\n', 'utf16le')]));",
    ],
    5_000,
  );
  assert.equal(okRes.stdout, 'WSL_UTF8=1\n');

  // 2. Decodes UTF-16LE stderr on non-zero exit
  await assert.rejects(
    () =>
      defaultExecWsl(
        process.execPath,
        [
          '-e',
          "process.stderr.write(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('ERROR_FILE_EXISTS\\r\\n', 'utf16le')])); process.exit(1);",
        ],
        5_000,
      ),
    (err: unknown) => {
      const e = err as Error & { stderr?: string; code?: number };
      assert.match(e.message, /ERROR_FILE_EXISTS/);
      assert.equal(e.stderr, 'ERROR_FILE_EXISTS\n');
      assert.equal(e.code, 1);
      return true;
    },
  );

  // 3. Pre-aborted AbortSignal rejects immediately without spawning
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    () => defaultExecWsl(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], 30_000, preAborted.signal),
    (err: unknown) => {
      const e = err as { name?: string; code?: string };
      return e.name === 'AbortError' || e.code === 'ABORT_ERR';
    },
  );

  // 4. In-flight AbortSignal rejects immediately and terminates child + grandchild process tree
  const dir = mkdtempSync(join(tmpdir(), 'hi0-exec-wsl-abort-'));
  const pidFile = join(dir, 'pids.json');
  try {
    const hangScript = `
      const fs = require('node:fs');
      const { spawn } = require('node:child_process');
      const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000);'], {
        stdio: ['ignore', 'inherit', 'inherit'],
      });
      fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ childPid: process.pid, grandPid: grand.pid }));
      setInterval(() => {}, 10000);
    `;
    const ac = new AbortController();
    const promise = defaultExecWsl(process.execPath, ['-e', hangScript], 30_000, ac.signal);

    // Wait until the child writes its PIDs
    const waitDeadline = Date.now() + 3_000;
    while (!existsSync(pidFile) && Date.now() < waitDeadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(existsSync(pidFile), true, 'child should have written pidFile before abort');

    const abortAt = Date.now();
    ac.abort();
    await assert.rejects(
      () => promise,
      (err: unknown) => {
        const e = err as { name?: string; code?: string };
        return e.name === 'AbortError' || e.code === 'ABORT_ERR';
      },
    );
    const abortLatencyMs = Date.now() - abortAt;
    assert.ok(abortLatencyMs < 1_000, `abort should reject immediately, took ${abortLatencyMs}ms`);

    const { childPid, grandPid } = JSON.parse(readFileSync(pidFile, 'utf8')) as {
      childPid: number;
      grandPid: number;
    };
    assert.equal(await waitForPidExit(childPid, 3_000), true, 'aborted child must exit');
    assert.equal(await waitForPidExit(grandPid, 3_000), true, 'aborted grandchild must exit');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 5. Timeout rejects with ETIMEDOUT and terminates spawned process
  await assert.rejects(
    () => defaultExecWsl(process.execPath, ['-e', 'setInterval(() => {}, 10000);'], 150),
    (err: unknown) => {
      const e = err as HostCommandError;
      assert.equal(e.timedOut, true);
      assert.equal(e.killed, true);
      assert.equal(e.code, 'ETIMEDOUT');
      assert.match(e.message, /wsl\.exe timed out after 150ms/);
      return true;
    },
  );
});

test('WslVmDriver.ensureSystemStarted and loadImageArchive forward AbortSignal, clean up staged import, and skip retry on abort', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-wsl-abort-driver-'));
  try {
    // 1. ensureSystemStarted honors AbortSignal without invoking --set-default-version 2
    let statusStarted = false;
    let resolveStatus!: (val: { stdout: string; stderr: string }) => void;
    let sawSetDefaultVersion = false;
    const startController = new AbortController();
    const startDriver = new WslVmDriver({
      baseDataDir: dir,
      execWsl: async (args) => {
        if (args[0] === '--status') {
          statusStarted = true;
          return new Promise((resolve) => {
            resolveStatus = resolve;
          });
        }
        if (args[0] === '--set-default-version') {
          sawSetDefaultVersion = true;
        }
        return { stdout: '', stderr: '' };
      },
    });

    const startPromise = startDriver.ensureSystemStarted(startController.signal);
    const startWaitDeadline = Date.now() + 2_000;
    while (!statusStarted && Date.now() < startWaitDeadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(statusStarted, true);
    startController.abort();
    resolveStatus({ stdout: 'Default Version: 2\n', stderr: '' });
    await assert.rejects(
      () => startPromise,
      (err: unknown) => {
        const e = err as { name?: string; code?: string };
        return e.name === 'AbortError' || e.code === 'ABORT_ERR';
      },
    );
    assert.equal(sawSetDefaultVersion, false, 'ensureSystemStarted must not call --set-default-version 2');

    // 2. loadImageArchive forwards AbortSignal, skips ERROR_FILE_EXISTS retry on abort, and cleans up staged distro
    const calls: Array<{ args: string[]; signal?: AbortSignal }> = [];
    let stagedDistro = '';
    let stagedDir = '';
    const importController = new AbortController();
    const importDriver = new WslVmDriver({
      baseDataDir: dir,
      execWsl: async (args, _timeoutMs, signal) => {
        calls.push({ args: [...args], signal });
        if (args[0] === '--list' && args[1] === '--quiet') {
          return { stdout: 'Ubuntu\n', stderr: '' };
        }
        if (args[0] === '--import') {
          stagedDistro = args[1]!;
          stagedDir = args[2]!;
          return new Promise((_resolve, reject) => {
            signal?.addEventListener(
              'abort',
              () => {
                // Intentionally include ERROR_FILE_EXISTS in message to prove retry branch is skipped when signal.aborted is true
                reject(
                  Object.assign(new Error('Aborted during ERROR_FILE_EXISTS'), {
                    name: 'AbortError',
                    code: 'ABORT_ERR',
                  }),
                );
              },
              { once: true },
            );
          });
        }
        return { stdout: '', stderr: '' };
      },
    });

    const importPromise = importDriver.loadImageArchive(join(dir, 'rootfs.tar.gz'), importController.signal);
    const importWaitDeadline = Date.now() + 2_000;
    while (!stagedDistro && Date.now() < importWaitDeadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(stagedDistro, 'expected staged distro import to start');
    assert.equal(existsSync(stagedDir), true);

    importController.abort();
    await assert.rejects(
      () => importPromise,
      (err: unknown) => {
        const e = err as { name?: string; code?: string };
        return e.name === 'AbortError' || e.code === 'ABORT_ERR';
      },
    );

    const importCalls = calls.filter((c) => c.args[0] === '--import');
    assert.equal(importCalls.length, 1, 'must NOT trigger a second --import attempt after abort');
    assert.equal(importCalls[0]!.signal, importController.signal);
    assert.ok(calls.some((c) => c.args[0] === '--terminate' && c.args[1] === stagedDistro));
    assert.ok(calls.some((c) => c.args[0] === '--unregister' && c.args[1] === stagedDistro));
    assert.equal(existsSync(stagedDir), false, 'aborted staged directory must be cleaned up');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('RuntimeBootstrapManager.start with forceRetry aborts an in-flight WSL2 import immediately and completes replacement run', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-wsl-force-retry-'));
  try {
    const payload = Buffer.from('fake-wsl-rootfs-archive-bytes');
    const sha256 = createHash('sha256').update(payload).digest('hex');
    let importAttempts = 0;
    let firstImportStarted = false;
    let firstImportAborted = false;
    let firstStagedDistro = '';
    const wslCalls: string[][] = [];

    const driver = new WslVmDriver({
      baseDataDir: join(dir, 'data'),
      workspaceDir: join(dir, 'space'),
      execWsl: async (args, _timeoutMs, signal) => {
        wslCalls.push([...args]);
        if (args[0] === '--status') {
          return { stdout: 'Default Version: 2\n', stderr: '' };
        }
        if (args[0] === '--list' && args[1] === '--quiet') {
          return { stdout: 'Ubuntu\n', stderr: '' };
        }
        if (args[0] === '--import') {
          importAttempts += 1;
          if (importAttempts === 1) {
            firstImportStarted = true;
            firstStagedDistro = args[1]!;
            // Simulate a 300-second stalled wsl.exe --import that respects AbortSignal
            return new Promise((_resolve, reject) => {
              const timer = setTimeout(() => {
                reject(new Error('wsl.exe timed out after 300000ms'));
              }, 300_000);
              timer.unref();
              signal?.addEventListener(
                'abort',
                () => {
                  clearTimeout(timer);
                  firstImportAborted = true;
                  reject(
                    Object.assign(new Error('The operation was aborted'), {
                      name: 'AbortError',
                      code: 'ABORT_ERR',
                    }),
                  );
                },
                { once: true },
              );
            });
          }
          return { stdout: '', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
    });
    driver.ensureRunning = async () => ({
      runtime: 'wsl2',
      vmName: driver.distroName,
      image: driver.image,
      workspaceDir: join(dir, 'space'),
      vmRunning: true,
      waylandReady: true,
      apps: [],
    });

    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('manifest.json')) {
        return new Response(
          JSON.stringify({
            image: 'hi0-runtime:v1',
            version: '1.0.0',
            url: 'https://dl.hi0.dev/runtime/v1/hi0-runtime-v1-amd64-rootfs.tar.gz',
            platforms: {
              [`linux/${driver.guestArch}:wsl-rootfs`]: {
                arch: driver.guestArch,
                format: 'wsl-rootfs',
                url: 'https://dl.hi0.dev/runtime/v1/hi0-runtime-v1-amd64-rootfs.tar.gz',
                sizeBytes: payload.length,
                sha256,
                compression: 'gzip',
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(payload, {
        status: 200,
        headers: { 'Content-Length': String(payload.length) },
      });
    };

    const mgr = new RuntimeBootstrapManager({
      driver,
      cacheDir: join(dir, 'cache'),
      manifestUrl: 'https://dl.hi0.dev/runtime/v1/manifest.json',
      fetchFn: fakeFetch,
    });

    const firstRunPromise = mgr.start();
    const waitDeadline = Date.now() + 3_000;
    while (!firstImportStarted && Date.now() < waitDeadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(firstImportStarted, true, 'first WSL2 import should be in-flight');

    const retryStartedAt = Date.now();
    const retrySnap = await mgr.start({ forceRetry: true });
    const retryElapsedMs = Date.now() - retryStartedAt;

    await firstRunPromise;
    assert.equal(firstImportAborted, true, 'forceRetry must abort the in-flight WSL2 import');
    assert.ok(retryElapsedMs < 5_000, `forceRetry must complete promptly, took ${retryElapsedMs}ms`);
    assert.equal(importAttempts, 2, 'replacement run should execute a fresh import');
    assert.equal(retrySnap.phase, 'ready');
    assert.equal(retrySnap.ready, true);
    assert.ok(
      wslCalls.some((c) => c[0] === '--unregister' && c[1] === firstStagedDistro),
      'aborted first staged distro must be cleaned up',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('WslRuntimeInstaller rejects disallowed redirects and allows official GitHub release CDN redirects', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-wsl-redir-'));
  try {
    const payload = Buffer.alloc(1500, 0x33);
    const sha256 = createHash('sha256').update(payload).digest('hex');
    const requested: string[] = [];

    const installer = new WslRuntimeInstaller({
      cacheDir: dir,
      mirrorUrl: 'https://dl.hi0.dev/runtime/v1/wsl-test.msi',
      upstreamUrl: 'https://github.com/microsoft/WSL/releases/download/2.7.14/wsl.2.7.14.0.x64.msi',
      expectedSha256: sha256,
      expectedSizeBytes: payload.length,
      minParallelBytes: 1024,
      chunkSizeBytes: 512,
      parallelConcurrency: 2,
      fetchFn: async (input, init) => {
        assert.equal(init?.redirect, 'manual');
        const url = String(input);
        requested.push(url);
        if (url.startsWith('https://dl.hi0.dev/')) {
          return new Response(null, {
            status: 302,
            headers: { location: 'http://127.0.0.1:9999/internal-probe-canary' },
          });
        }
        if (url.startsWith('https://github.com/')) {
          return new Response(null, {
            status: 302,
            headers: {
              location: 'https://release-assets.githubusercontent.com/microsoft/wsl.msi',
            },
          });
        }
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'HEAD') {
          return new Response(null, {
            status: 200,
            headers: { 'accept-ranges': 'bytes', 'content-length': String(payload.length) },
          });
        }
        const range = (init?.headers as Record<string, string>)?.Range ?? '';
        const m = range.match(/^bytes=(\d+)-(\d+)$/);
        assert.ok(m);
        const start = Number(m[1]);
        const end = Number(m[2]);
        const slice = payload.subarray(start, end + 1);
        return new Response(slice, {
          status: 206,
          headers: {
            'content-length': String(slice.length),
            'content-range': `bytes ${start}-${end}/${payload.length}`,
          },
        });
      },
      installMsiFn: async () => ({ ok: true, needsReboot: false, output: 'installed' }),
    });

    const snap = await installer.installAndWait();
    assert.equal(snap.phase, 'done');
    assert.equal(
      requested.some((u) => u.includes('127.0.0.1')),
      false,
      'WslRuntimeInstaller must never follow redirects to loopback hosts',
    );
    assert.ok(requested.includes('https://release-assets.githubusercontent.com/microsoft/wsl.msi'));
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function createEphemeralSelfSignedCert(): { key: string; cert: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const encodeLen = (len: number): Buffer => {
    if (len < 0x80) return Buffer.from([len]);
    const bytes: number[] = [];
    let n = len;
    while (n > 0) {
      bytes.unshift(n & 0xff);
      n >>= 8;
    }
    return Buffer.from([0x80 | bytes.length, ...bytes]);
  };
  const tlv = (tag: number, value: Buffer): Buffer =>
    Buffer.concat([Buffer.from([tag]), encodeLen(value.length), value]);
  const seq = (...parts: Buffer[]): Buffer => tlv(0x30, Buffer.concat(parts));
  const oid = (bytes: number[]): Buffer => tlv(0x06, Buffer.from(bytes));
  const bitString = (buf: Buffer): Buffer => tlv(0x03, Buffer.concat([Buffer.from([0x00]), buf]));
  const utcTime = (str: string): Buffer => tlv(0x17, Buffer.from(str, 'ascii'));

  // ecdsa-with-SHA256 (1.2.840.10045.4.3.2)
  const sigAlg = seq(oid([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]));
  // CN=localhost (OID 2.5.4.3)
  const name = seq(tlv(0x31, seq(oid([0x55, 0x04, 0x03]), tlv(0x0c, Buffer.from('localhost', 'utf8')))));
  const validity = seq(utcTime('200101000000Z'), utcTime('491231235959Z'));
  const spki = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;

  const tbs = seq(
    tlv(0xa0, tlv(0x02, Buffer.from([0x02]))), // version v3
    tlv(0x02, Buffer.from([0x01])), // serialNumber
    sigAlg,
    name,
    validity,
    name,
    spki,
  );
  const signature = createSign('SHA256').update(tbs).sign(privateKey);
  const certDer = seq(tbs, sigAlg, bitString(signature));
  const certB64 = certDer.toString('base64').replace(/.{1,64}/g, '$&\n');
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    cert: `-----BEGIN CERTIFICATE-----\n${certB64}-----END CERTIFICATE-----\n`,
  };
}

test('WslRuntimeInstaller defaults fetchFn to proxyFetch: routes via HTTPS_PROXY, honors NO_PROXY, and validates redirects', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-wsl-proxy-'));
  const { key, cert } = createEphemeralSelfSignedCert();
  const payload = Buffer.alloc(1500, 0x5a);
  const sha256 = createHash('sha256').update(payload).digest('hex');

  const serverRequests: Array<{ host: string; method: string; url: string }> = [];
  const httpsServer = https.createServer({ key, cert }, (req, res) => {
    const host = String(req.headers.host ?? '').toLowerCase();
    const method = (req.method ?? 'GET').toUpperCase();
    const urlPath = req.url ?? '/';
    serverRequests.push({ host, method, url: urlPath });

    if (host === 'dl.hi0.dev') {
      res.writeHead(302, { Location: 'http://127.0.0.1:9999/internal-probe-canary' });
      res.end();
      return;
    }
    if (host === 'github.com') {
      res.writeHead(302, {
        Location: 'https://release-assets.githubusercontent.com/microsoft/wsl.msi',
      });
      res.end();
      return;
    }
    if (method === 'HEAD') {
      res.writeHead(200, {
        'Accept-Ranges': 'bytes',
        'Content-Length': String(payload.length),
      });
      res.end();
      return;
    }
    const range = req.headers.range;
    if (range) {
      const m = /^bytes=(\d+)-(\d*)$/.exec(range);
      if (m) {
        const start = Number(m[1]);
        const end = m[2] ? Math.min(payload.length - 1, Number(m[2])) : payload.length - 1;
        const slice = payload.subarray(start, end + 1);
        res.writeHead(206, {
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes ${start}-${end}/${payload.length}`,
          'Content-Length': String(slice.length),
        });
        res.end(slice);
        return;
      }
    }
    res.writeHead(200, {
      'Accept-Ranges': 'bytes',
      'Content-Length': String(payload.length),
    });
    res.end(payload);
  });

  await new Promise<void>((resolve) => httpsServer.listen(0, '127.0.0.1', () => resolve()));
  const httpsPort = (httpsServer.address() as net.AddressInfo).port;

  const connectTargets: string[] = [];
  const proxyHttpRequests: string[] = [];
  const openSockets = new Set<net.Socket>();
  const proxyServer = http.createServer((req, res) => {
    proxyHttpRequests.push(`${req.method ?? 'GET'} ${req.url ?? ''}`);
    res.writeHead(502);
    res.end('Unexpected plain HTTP proxy request');
  });
  proxyServer.on('connect', (req, clientSocket, head) => {
    const authority = req.url ?? '';
    connectTargets.push(authority);
    openSockets.add(clientSocket as net.Socket);
    clientSocket.once('close', () => openSockets.delete(clientSocket as net.Socket));

    // Tunnel all allowed test authorities to our local HTTPS server
    const upstream = net.connect(httpsPort, '127.0.0.1', () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length > 0) {
        upstream.write(head);
      }
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    openSockets.add(upstream);
    upstream.once('close', () => openSockets.delete(upstream));
    upstream.on('error', () => {
      clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      clientSocket.destroy();
    });
    clientSocket.on('error', () => {
      upstream.destroy();
    });
  });

  await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', () => resolve()));
  const proxyPort = (proxyServer.address() as net.AddressInfo).port;
  const proxyUrl = `http://127.0.0.1:${proxyPort}`;

  const envKeys = [
    'HTTPS_PROXY',
    'https_proxy',
    'HTTP_PROXY',
    'http_proxy',
    'ALL_PROXY',
    'all_proxy',
    'NO_PROXY',
    'no_proxy',
    'NODE_TLS_REJECT_UNAUTHORIZED',
  ] as const;
  const savedEnv = new Map<string, string | undefined>(envKeys.map((k) => [k, process.env[k]]));

  try {
    for (const k of envKeys) {
      delete process.env[k];
    }
    process.env.HTTPS_PROXY = proxyUrl;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

    // 1. Construct WslRuntimeInstaller WITHOUT fetchFn: must route via HTTPS_PROXY,
    //    reject the disallowed redirect from dl.hi0.dev, and follow the allowed GitHub CDN redirect.
    const proxiedInstaller = new WslRuntimeInstaller({
      cacheDir: join(dir, 'proxied'),
      mirrorUrl: 'https://dl.hi0.dev/runtime/v1/wsl-test.msi',
      upstreamUrl: 'https://github.com/microsoft/WSL/releases/download/2.7.14/wsl.2.7.14.0.x64.msi',
      expectedSha256: sha256,
      expectedSizeBytes: payload.length,
      minParallelBytes: 1024,
      chunkSizeBytes: 512,
      parallelConcurrency: 2,
      installMsiFn: async () => ({ ok: true, needsReboot: false, output: 'installed' }),
    });

    const proxiedSnap = await proxiedInstaller.installAndWait();
    assert.equal(proxiedSnap.phase, 'done', `expected proxied install to succeed, got: ${proxiedSnap.error}`);
    assert.ok(
      connectTargets.includes('dl.hi0.dev:443'),
      `expected CONNECT tunnel for dl.hi0.dev:443, got ${JSON.stringify(connectTargets)}`,
    );
    assert.ok(
      connectTargets.includes('github.com:443'),
      `expected CONNECT tunnel for github.com:443, got ${JSON.stringify(connectTargets)}`,
    );
    assert.ok(
      connectTargets.includes('release-assets.githubusercontent.com:443'),
      `expected CONNECT tunnel for release-assets.githubusercontent.com:443, got ${JSON.stringify(connectTargets)}`,
    );
    assert.equal(
      connectTargets.some((t) => t.includes('127.0.0.1:9999')),
      false,
      'WslRuntimeInstaller must reject disallowed redirect targets even when routing through HTTPS_PROXY',
    );
    assert.equal(
      proxyHttpRequests.some((r) => r.includes('127.0.0.1:9999')),
      false,
      'WslRuntimeInstaller must never send plain HTTP proxy requests to disallowed redirect targets',
    );

    // 2. Respect NO_PROXY: bypass HTTPS_PROXY completely for excluded host
    connectTargets.length = 0;
    proxyHttpRequests.length = 0;
    serverRequests.length = 0;
    process.env.NO_PROXY = '127.0.0.1';

    const directInstaller = new WslRuntimeInstaller({
      cacheDir: join(dir, 'direct'),
      mirrorUrl: `https://127.0.0.1:${httpsPort}/direct-wsl.msi`,
      upstreamUrl: `https://127.0.0.1:${httpsPort}/direct-wsl-fallback.msi`,
      expectedSha256: sha256,
      expectedSizeBytes: payload.length,
      minParallelBytes: 1024,
      chunkSizeBytes: 512,
      parallelConcurrency: 2,
      installMsiFn: async () => ({ ok: true, needsReboot: false, output: 'installed' }),
    });

    const directSnap = await directInstaller.installAndWait();
    assert.equal(directSnap.phase, 'done', `expected NO_PROXY install to succeed, got: ${directSnap.error}`);
    assert.equal(
      connectTargets.length,
      0,
      `expected NO_PROXY to bypass HTTPS_PROXY CONNECT, got ${JSON.stringify(connectTargets)}`,
    );
    assert.equal(
      proxyHttpRequests.length,
      0,
      `expected NO_PROXY to bypass proxy HTTP requests, got ${JSON.stringify(proxyHttpRequests)}`,
    );
    assert.ok(
      serverRequests.some((r) => r.url === '/direct-wsl.msi'),
      'expected direct HTTPS server to receive /direct-wsl.msi request when NO_PROXY matches',
    );
  } finally {
    for (const k of envKeys) {
      const prev = savedEnv.get(k);
      if (prev === undefined) delete process.env[k];
      else process.env[k] = prev;
    }
    for (const sock of openSockets) {
      sock.destroy();
    }
    openSockets.clear();
    proxyServer.closeAllConnections();
    await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
    httpsServer.closeAllConnections();
    await new Promise<void>((resolve) => httpsServer.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('WslVmDriver.loadImageArchive stream-decompresses .vhdx.gz into staged ext4.vhdx, registers via --import-in-place, retries on slot conflict, and cleans up on error/abort', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-wsl-vhdx-import-'));
  try {
    const rawVhdxContent = Buffer.from('vhdxfile-simulated-ext4-disk-image-'.repeat(256), 'utf8');
    const gzVhdxPath = join(dir, 'hi0-runtime-v1-amd64.vhdx.gz');
    writeFileSync(gzVhdxPath, gzipSync(rawVhdxContent));

    const rawVhdxPath = join(dir, 'hi0-runtime-v1-amd64.vhdx');
    writeFileSync(rawVhdxPath, rawVhdxContent);

    const wslCalls: string[][] = [];
    let conflictThrown = false;
    let firstConflictDir = '';
    let registeredVhdxPath = '';

    const driver = new WslVmDriver({
      baseDataDir: join(dir, 'data'),
      workspaceDir: join(dir, 'space'),
      execWsl: async (args) => {
        wslCalls.push([...args]);
        if (args[0] === '--list' && args[1] === '--quiet') {
          return { stdout: 'Ubuntu\nHi0Computer\n', stderr: '' };
        }
        if (args[0] === '--import-in-place') {
          const vhdxPath = args[2]!;
          assert.equal(existsSync(vhdxPath), true, 'ext4.vhdx must exist before --import-in-place');
          assert.deepEqual(readFileSync(vhdxPath), rawVhdxContent, 'decompressed ext4.vhdx bytes must match');
          if (!conflictThrown) {
            conflictThrown = true;
            firstConflictDir = join(vhdxPath, '..');
            throw new Error('Wsl/Service/RegisterDistro/ERROR_FILE_EXISTS');
          }
          registeredVhdxPath = vhdxPath;
        }
        return { stdout: '', stderr: '' };
      },
    });

    await driver.loadImageArchive(gzVhdxPath);

    const inPlaceCalls = wslCalls.filter((c) => c[0] === '--import-in-place');
    assert.equal(inPlaceCalls.length, 2, 'should retry --import-in-place once on ERROR_FILE_EXISTS');
    assert.equal(
      wslCalls.some((c) => c[0] === '--import'),
      false,
      'must not call tar-based --import for .vhdx.gz',
    );
    assert.equal(existsSync(registeredVhdxPath), true, 'active staged ext4.vhdx must remain on disk');
    assert.equal(existsSync(firstConflictDir), false, 'failed conflict slot directory must be cleaned up');
    assert.equal(existsSync(driver.getActiveDistroPointerPath()), true, 'wsl-active-distro.json must be written');
    const pointer = JSON.parse(readFileSync(driver.getActiveDistroPointerPath(), 'utf8')) as {
      distroName: string;
      installDir: string;
    };
    assert.equal(pointer.distroName, driver.distroName);
    assert.equal(join(pointer.installDir, 'ext4.vhdx'), registeredVhdxPath);

    // Uncompressed .vhdx input also registers in place without mutating source file
    wslCalls.length = 0;
    await driver.loadImageArchive(rawVhdxPath);
    const rawInPlace = wslCalls.filter((c) => c[0] === '--import-in-place');
    assert.equal(rawInPlace.length, 1);
    assert.equal(existsSync(rawVhdxPath), true, 'source .vhdx must not be deleted');

    // Legacy .tar snapshot still uses --import ... --version 2
    const tarPath = join(dir, 'distro.tar');
    writeFileSync(tarPath, Buffer.from('snapshot-tar-bytes'));
    wslCalls.length = 0;
    await driver.loadImageArchive(tarPath);
    const tarImport = wslCalls.filter((c) => c[0] === '--import');
    assert.equal(tarImport.length, 1);
    assert.equal(tarImport[0]![3], tarPath);
    assert.equal(tarImport[0]![4], '--version');
    assert.equal(tarImport[0]![5], '2');

    // Abort during --import-in-place cleans up staged directory and does not retry
    const abortController = new AbortController();
    let abortedStagedDir = '';
    const abortDriver = new WslVmDriver({
      baseDataDir: join(dir, 'abort-data'),
      workspaceDir: join(dir, 'abort-space'),
      execWsl: async (args, _timeout, signal) => {
        if (args[0] === '--list') return { stdout: '', stderr: '' };
        if (args[0] === '--import-in-place') {
          abortedStagedDir = join(args[2]!, '..');
          abortController.abort(new Error('user cancelled'));
          if (signal?.aborted) {
            throw Object.assign(new Error('The operation was aborted'), {
              name: 'AbortError',
              code: 'ABORT_ERR',
            });
          }
        }
        return { stdout: '', stderr: '' };
      },
    });
    await assert.rejects(() => abortDriver.loadImageArchive(gzVhdxPath, abortController.signal), /abort/i);
    assert.ok(abortedStagedDir.length > 0);
    assert.equal(existsSync(abortedStagedDir), false, 'aborted VHDX staged dir must be removed');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('WslVmDriver sets supportsZstdArchive=true, streams .tar.zst via wsl.exe --import stdin, and cleans up staged distro on error/abort', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-wsl-zstd-'));
  try {
    const rawTar = Buffer.from('fake-wsl2-zstd-rootfs-tar-'.repeat(1024), 'utf8');
    const zstPayload = zstdCompressSync(rawTar);
    const zstPath = join(dir, 'hi0-runtime-v1-amd64-rootfs.tar.zst');
    writeFileSync(zstPath, zstPayload);

    const capturedPath = join(dir, 'captured-wsl-stdin.tar');
    const spawnedCalls: string[][] = [];
    const execCalls: string[][] = [];

    const driver = new WslVmDriver({
      baseDataDir: join(dir, 'data'),
      execWsl: async (args) => {
        execCalls.push(args);
        if (args[0] === '--list' && args[1] === '--quiet') {
          return { stdout: 'Ubuntu\n', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
      spawnWsl: (_cmd, args) => {
        spawnedCalls.push(args);
        return spawn(
          process.execPath,
          [
            '-e',
            'const fs=require("node:fs"); const out=fs.createWriteStream(process.argv[1]); process.stdin.pipe(out); out.on("finish",()=>process.exit(0));',
            capturedPath,
          ],
          { stdio: ['pipe', 'ignore', 'pipe'] },
        );
      },
    });

    assert.equal(driver.supportsGzipArchive, true);
    assert.equal(driver.supportsZstdArchive, true);

    await driver.loadImageArchive(zstPath);
    assert.equal(spawnedCalls.length, 1);
    assert.equal(spawnedCalls[0]?.[0], '--import');
    assert.equal(spawnedCalls[0]?.[3], '-');
    assert.equal(spawnedCalls[0]?.[4], '--version');
    assert.equal(spawnedCalls[0]?.[5], '2');
    assert.equal(Buffer.compare(readFileSync(capturedPath), rawTar), 0);
    assert.equal(
      execCalls.some((c) => c[0] === '--import'),
      false,
      'zstd archives must stream via spawnWsl stdin instead of execWsl file path',
    );

    // Direct .tar.gz import still uses execWsl with file path directly
    const gzPath = join(dir, 'legacy-rootfs.tar.gz');
    writeFileSync(gzPath, Buffer.from([0x1f, 0x8b, 0x08, 0x00]));
    await driver.loadImageArchive(gzPath);
    assert.equal(
      execCalls.some((c) => c[0] === '--import' && c[3] === gzPath),
      true,
      '.tar.gz archives must keep direct execWsl --import path',
    );

    // Abort during streaming .tar.zst cleans up staged distro and rejects with AbortError
    const abortExecCalls: string[][] = [];
    const abortDriver = new WslVmDriver({
      baseDataDir: join(dir, 'data-abort'),
      execWsl: async (args) => {
        abortExecCalls.push(args);
        if (args[0] === '--list' && args[1] === '--quiet') {
          return { stdout: '', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
      spawnWsl: () =>
        spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000);'], {
          stdio: ['pipe', 'ignore', 'pipe'],
        }),
    });
    const ac = new AbortController();
    const importPromise = abortDriver.loadImageArchive(zstPath, ac.signal);
    setTimeout(() => ac.abort(new Error('user cancelled')), 40);
    await assert.rejects(importPromise, /user cancelled|aborted/i);
    assert.equal(
      abortExecCalls.some((c) => c[0] === '--unregister'),
      true,
      'aborted zstd stream import must unregister staged distro',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('WslVmDriver.ensureGuestStartedUnlocked handles async ENOENT/EACCES spawn errors cleanly without uncaught exceptions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-wsl-spawn-err-'));
  const uncaughtErrors: unknown[] = [];
  const unhandledRejections: unknown[] = [];
  const onUncaught = (err: unknown) => uncaughtErrors.push(err);
  const onUnhandled = (reason: unknown) => unhandledRejections.push(reason);
  process.on('uncaughtException', onUncaught);
  process.on('unhandledRejection', onUnhandled);

  try {
    // 1. Real ChildProcess async ENOENT spawn failure
    const enoentDriver = new WslVmDriver({
      baseDataDir: join(dir, 'data-enoent'),
      execWsl: async () => ({ stdout: '', stderr: '' }),
      spawnWsl: () =>
        spawn(join(dir, 'nonexistent-wsl.exe'), ['--version'], {
          stdio: ['pipe', 'ignore', 'pipe'],
        }),
    });
    const enoentInternal = enoentDriver as unknown as {
      ensureGuestStartedUnlocked(): Promise<{ recreated: boolean }>;
      fetchGuestHealth(): Promise<unknown>;
      guestEntryProc: ChildProcess | null;
      activeMappedPorts: unknown;
      lastEntryStderr: string;
    };
    enoentInternal.fetchGuestHealth = async () => null;

    await assert.rejects(
      () => enoentInternal.ensureGuestStartedUnlocked(),
      (err: unknown) =>
        err instanceof Error && ((err as NodeJS.ErrnoException).code === 'ENOENT' || /ENOENT/i.test(err.message)),
      'ensureGuestStartedUnlocked must reject with ENOENT when wsl.exe fails to spawn',
    );
    await new Promise((resolve) => setTimeout(resolve, 25));

    assert.equal(enoentInternal.guestEntryProc, null, 'guestEntryProc must remain null after failed spawn');
    assert.equal(enoentInternal.activeMappedPorts, null, 'activeMappedPorts must remain null after failed spawn');
    assert.match(enoentInternal.lastEntryStderr, /ENOENT/i, 'lastEntryStderr must record spawn error message');
    assert.equal(
      existsSync(join(dir, 'data-enoent', 'vm-ports.json')),
      false,
      'persisted ports file must not be written when spawn fails',
    );

    // 2. Async EACCES spawn error on a stub with pid: undefined, plus post-spawn error cleanup
    const emitLateErrorRef: { fn: ((err: Error) => void) | null } = { fn: null };
    const eaccesDriver = new WslVmDriver({
      baseDataDir: join(dir, 'data-eacces'),
      execWsl: async () => ({ stdout: '', stderr: '' }),
      spawnWsl: () => {
        const fakeProc = Object.assign(new EventEmitter(), {
          pid: undefined as number | undefined,
          exitCode: null as number | null,
          stdin: Object.assign(new EventEmitter(), { end: () => undefined }),
          stderr: new EventEmitter(),
          kill: () => true,
        });
        setImmediate(() => {
          const err = Object.assign(new Error('spawn wsl.exe EACCES'), { code: 'EACCES' });
          fakeProc.emit('error', err);
        });
        return fakeProc as unknown as ChildProcess;
      },
    });
    const eaccesInternal = eaccesDriver as unknown as {
      ensureGuestStartedUnlocked(): Promise<{ recreated: boolean }>;
      fetchGuestHealth(): Promise<unknown>;
      guestEntryProc: ChildProcess | null;
      activeMappedPorts: unknown;
      lastEntryStderr: string;
    };
    eaccesInternal.fetchGuestHealth = async () => null;

    await assert.rejects(
      () => eaccesInternal.ensureGuestStartedUnlocked(),
      (err: unknown) => err instanceof Error && (err as NodeJS.ErrnoException).code === 'EACCES',
      'ensureGuestStartedUnlocked must reject with EACCES on async child error',
    );
    assert.equal(eaccesInternal.guestEntryProc, null);
    assert.equal(eaccesInternal.activeMappedPorts, null);
    assert.match(eaccesInternal.lastEntryStderr, /EACCES/i);

    // 3. Post-spawn error on a running child resets driver state without uncaughtException
    const postSpawnDriver = new WslVmDriver({
      baseDataDir: join(dir, 'data-post-spawn'),
      execWsl: async () => ({ stdout: '', stderr: '' }),
      spawnWsl: () => {
        const fakeProc = Object.assign(new EventEmitter(), {
          pid: 42424,
          exitCode: null as number | null,
          stdin: Object.assign(new EventEmitter(), { end: () => undefined }),
          stderr: new EventEmitter(),
          kill: () => true,
        });
        emitLateErrorRef.fn = (err: Error) => fakeProc.emit('error', err);
        return fakeProc as unknown as ChildProcess;
      },
    });
    const postSpawnInternal = postSpawnDriver as unknown as {
      ensureGuestStartedUnlocked(): Promise<{ recreated: boolean }>;
      fetchGuestHealth(): Promise<unknown>;
      guestEntryProc: ChildProcess | null;
      activeMappedPorts: unknown;
      lastEntryStderr: string;
    };
    postSpawnInternal.fetchGuestHealth = async () => null;

    const started = await postSpawnInternal.ensureGuestStartedUnlocked();
    assert.equal(started.recreated, true);
    assert.notEqual(postSpawnInternal.guestEntryProc, null);
    assert.notEqual(postSpawnInternal.activeMappedPorts, null);

    assert.ok(emitLateErrorRef.fn, 'post-spawn mock must expose error emitter');
    emitLateErrorRef.fn(Object.assign(new Error('late wsl.exe EACCES'), { code: 'EACCES' }));
    assert.equal(postSpawnInternal.guestEntryProc, null, 'late error must clear guestEntryProc');
    assert.equal(postSpawnInternal.activeMappedPorts, null, 'late error must clear activeMappedPorts');
    assert.match(postSpawnInternal.lastEntryStderr, /late wsl\.exe EACCES/i);

    assert.equal(uncaughtErrors.length, 0, 'no uncaughtException may be emitted on WSL spawn errors');
    assert.equal(unhandledRejections.length, 0, 'no unhandledRejection may be emitted on WSL spawn errors');
  } finally {
    process.off('uncaughtException', onUncaught);
    process.off('unhandledRejection', onUnhandled);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('WslVmDriver.importStagedArchive (.tar.zst) handles async child ENOENT/EACCES spawn errors without hanging or unhandled rejections', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-wsl-zstd-spawn-err-'));
  const uncaughtErrors: unknown[] = [];
  const unhandledRejections: unknown[] = [];
  const onUncaught = (err: unknown) => uncaughtErrors.push(err);
  const onUnhandled = (reason: unknown) => unhandledRejections.push(reason);
  process.on('uncaughtException', onUncaught);
  process.on('unhandledRejection', onUnhandled);

  try {
    const rawTar = Buffer.from('fake-wsl2-zstd-rootfs-tar-'.repeat(2048), 'utf8');
    const zstPath = join(dir, 'hi0-runtime-v1-amd64-rootfs.tar.zst');
    writeFileSync(zstPath, zstdCompressSync(rawTar));

    // 1. Real ChildProcess async ENOENT during .tar.zst streaming import
    const enoentExecCalls: string[][] = [];
    const enoentDriver = new WslVmDriver({
      baseDataDir: join(dir, 'data-zstd-enoent'),
      execWsl: async (args) => {
        enoentExecCalls.push(args);
        if (args[0] === '--list' && args[1] === '--quiet') {
          return { stdout: '', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
      spawnWsl: () =>
        spawn(join(dir, 'nonexistent-wsl.exe'), ['--import'], {
          stdio: ['pipe', 'ignore', 'pipe'],
        }),
    });

    await assert.rejects(
      () => enoentDriver.loadImageArchive(zstPath),
      (err: unknown) =>
        err instanceof Error && ((err as NodeJS.ErrnoException).code === 'ENOENT' || /ENOENT/i.test(err.message)),
      'zstd import must reject cleanly with ENOENT when wsl.exe fails to spawn',
    );
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(
      enoentExecCalls.some((c) => c[0] === '--unregister'),
      true,
      'failed zstd import on ENOENT must unregister staged distro',
    );

    // 2. Async EACCES error during .tar.zst import with a paused/backpressured stdin must abort pipeline and reject cleanly
    const { Writable } = await import('node:stream');
    const eaccesExecCalls: string[][] = [];
    const eaccesDriver = new WslVmDriver({
      baseDataDir: join(dir, 'data-zstd-eacces'),
      execWsl: async (args) => {
        eaccesExecCalls.push(args);
        if (args[0] === '--list' && args[1] === '--quiet') {
          return { stdout: '', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
      spawnWsl: () => {
        // Stalled writable stdin that never invokes callback to verify pipeAbortController aborts pipeline
        const stalledStdin = new Writable({
          write(_chunk, _enc, _cb) {
            // Intentionally stall until destroyed by AbortSignal
          },
        });
        const fakeProc = Object.assign(new EventEmitter(), {
          pid: undefined as number | undefined,
          exitCode: null as number | null,
          killed: false,
          stdin: stalledStdin,
          stdout: null,
          stderr: new EventEmitter(),
          kill: () => true,
        });
        setTimeout(() => {
          fakeProc.emit('error', Object.assign(new Error('spawn wsl.exe EACCES'), { code: 'EACCES' }));
        }, 20);
        return fakeProc as unknown as ChildProcess;
      },
    });

    await assert.rejects(
      () => eaccesDriver.loadImageArchive(zstPath),
      (err: unknown) => err instanceof Error && (err as NodeJS.ErrnoException).code === 'EACCES',
      'zstd import must abort stalled pipeline and reject with EACCES',
    );
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(
      eaccesExecCalls.some((c) => c[0] === '--unregister'),
      true,
      'failed zstd import on EACCES must unregister staged distro',
    );

    assert.equal(uncaughtErrors.length, 0, 'no uncaughtException may be emitted during zstd import spawn failure');
    assert.equal(
      unhandledRejections.length,
      0,
      'no unhandledRejection may be emitted during zstd import spawn failure',
    );
  } finally {
    process.off('uncaughtException', onUncaught);
    process.off('unhandledRejection', onUnhandled);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('RuntimeBootstrapManager prefers wsl-vhdx on modern WSL2, falls back to wsl-rootfs on legacy Win10 kernel or legacy manifest, and rejects tampered .vhdx.gz before decompression', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-vhdx-'));
  try {
    const rawVhdx = Buffer.from('vhdx-modern-payload-'.repeat(256), 'utf8');
    const gzVhdx = gzipSync(rawVhdx);
    const vhdxSha = createHash('sha256').update(gzVhdx).digest('hex');

    const rootfsTar = Buffer.from('rootfs-fallback-payload-'.repeat(128), 'utf8');
    const rootfsGz = gzipSync(rootfsTar);
    const rootfsSha = createHash('sha256').update(rootfsGz).digest('hex');

    const dualManifest = {
      image: 'hi0-runtime:v1',
      version: '1.2.0',
      url: 'https://dl.hi0.dev/runtime/v1/hi0-runtime-v1-arm64.tar.gz',
      platforms: {
        'linux/amd64:wsl-vhdx': {
          arch: 'amd64',
          format: 'wsl-vhdx',
          url: 'https://dl.hi0.dev/runtime/v1/hi0-runtime-v1-amd64.vhdx.gz',
          sizeBytes: gzVhdx.length,
          uncompressedSizeBytes: rawVhdx.length,
          sha256: vhdxSha,
          compression: 'gzip',
        },
        'linux/amd64:wsl-rootfs': {
          arch: 'amd64',
          format: 'wsl-rootfs',
          url: 'https://dl.hi0.dev/runtime/v1/hi0-runtime-v1-amd64-rootfs.tar.gz',
          sizeBytes: rootfsGz.length,
          sha256: rootfsSha,
          compression: 'gzip',
        },
      },
    };

    // 1. Modern WSL2 prefers linux/amd64:wsl-vhdx and calls --import-in-place
    const modernCalls: string[][] = [];
    const modernDriver = new WslVmDriver({
      baseDataDir: join(dir, 'modern-data'),
      workspaceDir: join(dir, 'modern-space'),
      guestArch: 'amd64',
      precheckWslRuntime: async () => ({
        hasModernWsl: true,
        hasLegacyWin10Kernel: false,
      }),
      execWsl: async (args) => {
        modernCalls.push([...args]);
        if (args[0] === '--status') return { stdout: 'Default Version: 2\n', stderr: '' };
        if (args[0] === '--version') return { stdout: 'WSL version: 2.3.26.0\nKernel version: 5.15.167.4-1\n', stderr: '' };
        if (args[0] === '--list' && args[1] === '--quiet') return { stdout: '', stderr: '' };
        return { stdout: '', stderr: '' };
      },
    });
    modernDriver.ensureRunning = async () => ({
      runtime: 'wsl2',
      vmName: modernDriver.distroName,
      image: modernDriver.image,
      workspaceDir: join(dir, 'modern-space'),
      vmRunning: true,
      waylandReady: true,
      apps: [],
    });

    const dualFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('manifest.json')) {
        return new Response(JSON.stringify(dualManifest), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('.vhdx.gz')) {
        return new Response(gzVhdx, {
          status: 200,
          headers: { 'Content-Length': String(gzVhdx.length) },
        });
      }
      return new Response(rootfsGz, {
        status: 200,
        headers: { 'Content-Length': String(rootfsGz.length) },
      });
    };

    const modernMgr = new RuntimeBootstrapManager({
      driver: modernDriver,
      cacheDir: join(dir, 'modern-cache'),
      manifestUrl: 'https://dl.hi0.dev/runtime/v1/manifest.json',
      fetchFn: dualFetch,
    });
    const modernSnap = await modernMgr.start();
    assert.equal(modernSnap.phase, 'ready');
    assert.equal(modernSnap.sourceUrl, 'https://dl.hi0.dev/runtime/v1/hi0-runtime-v1-amd64.vhdx.gz');
    assert.ok(modernCalls.some((c) => c[0] === '--import-in-place'));
    assert.equal(modernMgr.readInstalledImageState()?.format, 'wsl-vhdx');

    // 2. Legacy Windows 10 kernel falls back to linux/amd64:wsl-rootfs
    const legacyCalls: string[][] = [];
    const legacyDriver = new WslVmDriver({
      baseDataDir: join(dir, 'legacy-data'),
      workspaceDir: join(dir, 'legacy-space'),
      guestArch: 'amd64',
      precheckWslRuntime: async () => ({
        hasModernWsl: false,
        hasLegacyWin10Kernel: true,
      }),
      execWsl: async (args) => {
        legacyCalls.push([...args]);
        if (args[0] === '--status') return { stdout: 'Default Version: 2\n', stderr: '' };
        if (args[0] === '--list' && args[1] === '--quiet') return { stdout: '', stderr: '' };
        return { stdout: '', stderr: '' };
      },
    });
    legacyDriver.ensureRunning = async () => ({
      runtime: 'wsl2',
      vmName: legacyDriver.distroName,
      image: legacyDriver.image,
      workspaceDir: join(dir, 'legacy-space'),
      vmRunning: true,
      waylandReady: true,
      apps: [],
    });

    const legacyMgr = new RuntimeBootstrapManager({
      driver: legacyDriver,
      cacheDir: join(dir, 'legacy-cache'),
      manifestUrl: 'https://dl.hi0.dev/runtime/v1/manifest.json',
      fetchFn: dualFetch,
    });
    const legacySnap = await legacyMgr.start();
    assert.equal(legacySnap.phase, 'ready');
    assert.equal(legacyDriver.imageFormat, 'wsl-rootfs');
    assert.equal(legacyDriver.supportsVhdxImport(), false);
    assert.equal(legacySnap.runtimeImageFormat, 'wsl-rootfs');
    assert.equal(legacySnap.sourceUrl, 'https://dl.hi0.dev/runtime/v1/hi0-runtime-v1-amd64-rootfs.tar.gz');
    assert.ok(legacyCalls.some((c) => c[0] === '--import'));
    assert.equal(legacyCalls.some((c) => c[0] === '--import-in-place'), false);

    // 3. Tampered .vhdx.gz is rejected with CHECKSUM_MISMATCH before driver.loadImageArchive
    let tamperedLoadCalls = 0;
    const tamperedDriver = new WslVmDriver({
      baseDataDir: join(dir, 'tampered-data'),
      workspaceDir: join(dir, 'tampered-space'),
      guestArch: 'amd64',
      execWsl: async (args) => {
        if (args[0] === '--status') return { stdout: 'Default Version: 2\n', stderr: '' };
        if (args[0] === '--version') return { stdout: 'WSL version: 2.3.26.0\n', stderr: '' };
        if (args[0] === '--list' && args[1] === '--quiet') return { stdout: '', stderr: '' };
        return { stdout: '', stderr: '' };
      },
    });
    const origLoad = tamperedDriver.loadImageArchive.bind(tamperedDriver);
    tamperedDriver.loadImageArchive = async (p, s) => {
      tamperedLoadCalls += 1;
      return origLoad(p, s);
    };
    const tamperedBytes = Buffer.from('not-a-valid-vhdx-gz-tampered');
    const tamperedFetch: typeof fetch = async (input) => {
      if (String(input).endsWith('manifest.json')) {
        return new Response(JSON.stringify(dualManifest), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(tamperedBytes, {
        status: 200,
        headers: { 'Content-Length': String(tamperedBytes.length) },
      });
    };
    const tamperedCache = join(dir, 'tampered-cache');
    const tamperedMgr = new RuntimeBootstrapManager({
      driver: tamperedDriver,
      cacheDir: tamperedCache,
      manifestUrl: 'https://dl.hi0.dev/runtime/v1/manifest.json',
      fetchFn: tamperedFetch,
    });
    const tamperedSnap = await tamperedMgr.start();
    assert.equal(tamperedSnap.phase, 'error');
    assert.equal(tamperedSnap.errorCode, 'CHECKSUM_MISMATCH');
    assert.equal(tamperedLoadCalls, 0, 'tampered .vhdx.gz must never reach loadImageArchive/decompression');

    // 4. Disk preflight accounts for uncompressedSizeBytes on single-slot and side-by-side upgrades
    const singleSlotBytes = computeRuntimeDiskPreflightBytes({
      sizeBytes: 1_000_000_000,
      uncompressedSizeBytes: 3_000_000_000,
      format: 'wsl-vhdx',
      isGzip: true,
      supportsGzipArchive: true,
      upgradingExistingImage: false,
      runtimeEngine: 'wsl2',
      existingPartBytes: 0,
    });
    const sideBySideBytes = computeRuntimeDiskPreflightBytes({
      sizeBytes: 1_000_000_000,
      uncompressedSizeBytes: 3_000_000_000,
      format: 'wsl-vhdx',
      isGzip: true,
      supportsGzipArchive: true,
      upgradingExistingImage: true,
      runtimeEngine: 'wsl2',
      existingPartBytes: 0,
    });
    assert.ok(singleSlotBytes > 4_000_000_000, 'single-slot preflight must cover compressed + uncompressed VHDX');
    assert.ok(sideBySideBytes > singleSlotBytes, 'side-by-side upgrade preflight must exceed single-slot');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('computeRuntimeDiskPreflightBytes handles zstd streaming and fallback decompression headroom', () => {
  const archiveSize = 420 * 1024 * 1024;
  const zstdFallbackFresh = computeRuntimeDiskPreflightBytes({
    sizeBytes: archiveSize,
    compression: 'zstd',
    supportsZstdArchive: false,
    upgradingExistingImage: false,
    runtimeEngine: 'docker',
    existingPartBytes: 0,
  });
  const zstdStreamFresh = computeRuntimeDiskPreflightBytes({
    sizeBytes: archiveSize,
    compression: 'zstd',
    supportsZstdArchive: true,
    upgradingExistingImage: false,
    runtimeEngine: 'wsl2',
    existingPartBytes: 0,
  });
  const zstdWslUpgrade = computeRuntimeDiskPreflightBytes({
    sizeBytes: archiveSize,
    compression: 'zstd',
    supportsZstdArchive: true,
    upgradingExistingImage: true,
    runtimeEngine: 'wsl2',
    existingPartBytes: 0,
  });

  assert.equal(zstdFallbackFresh, Math.round(archiveSize * 3.0));
  assert.ok(zstdStreamFresh < zstdFallbackFresh, 'streaming zstd should need less space than temp-file fallback');
  assert.ok(zstdWslUpgrade > zstdStreamFresh, 'side-by-side WSL2 zstd upgrade must reserve VHDX headroom');
});

test('resolveWindowsSystem32Path resolves SystemRoot, falls back to WINDIR, and defaults to C:\\Windows', () => {
  assert.equal(
    resolveWindowsSystem32Path('reg.exe', { SystemRoot: 'D:\\Windows', WINDIR: 'E:\\Win' }),
    'D:\\Windows\\System32\\reg.exe',
  );
  assert.equal(
    resolveWindowsSystem32Path('reg.exe', { SystemRoot: 'D:\\Windows\\' }),
    'D:\\Windows\\System32\\reg.exe',
  );
  assert.equal(
    resolveWindowsSystem32Path('reg.exe', { SystemRoot: '   ', WINDIR: 'E:\\Win' }),
    'E:\\Win\\System32\\reg.exe',
  );
  assert.equal(
    resolveWindowsSystem32Path('reg.exe', {}),
    'C:\\Windows\\System32\\reg.exe',
  );
  assert.equal(
    resolveWindowsSystem32Path(['WindowsPowerShell', 'v1.0', 'powershell.exe'], {}),
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  );
});

test('buildWslInstallPowerShellScript resolves dism.exe and curl.exe from System32 and preserves Invoke-WebRequest fallback', () => {
  const script = buildWslInstallPowerShellScript({
    resultPath: 'C:\\Temp\\hi0-wsl-result.json',
    msiTempPath: 'C:\\Windows\\Temp\\hi0-wsl-update.msi',
    needsKernelUpdate: false,
  });

  assert.ok(script.includes('$system32 = Join-Path $env:SystemRoot "System32"'));
  assert.ok(script.includes('$dismBin = Join-Path $system32 "dism.exe"'));
  assert.ok(script.includes('$curlBin = Join-Path $system32 "curl.exe"'));
  assert.ok(script.includes('if (Test-Path -LiteralPath $curlBin)'));
  assert.ok(script.includes('Invoke-Step ("curl.exe " + $url) $curlBin'));
  assert.ok(script.includes('Invoke-WebRequest -Uri $url -OutFile $dest -UseBasicParsing'));

  // Never invoke bare curl.exe or dism.exe via PATH
  assert.doesNotMatch(script, /Get-Command\s+"curl\.exe"/);
  assert.doesNotMatch(script, /Invoke-Step\s+[^\r\n]+"curl\.exe"/);
  assert.doesNotMatch(script, /Invoke-Step\s+[^\r\n]+"dism\.exe"/);

  // All three DISM calls use $dismBin
  const dismCalls = script.match(/Invoke-Step\s+"DISM[^"]+"\s+\$dismBin\b/g);
  assert.equal(dismCalls?.length, 3);
});

test('WSL elevation launcher isolates Win32 error 1223 and does not report non-1223 launch failures as UAC cancellation', () => {
  const psPath = resolveWindowsSystem32Path(['WindowsPowerShell', 'v1.0', 'powershell.exe'], {
    SystemRoot: 'C:\\Windows',
  });
  const launcherCmd = buildWslElevationLauncherCommand(psPath, 'QQBCAA==');

  assert.ok(
    launcherCmd.includes("-FilePath 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'"),
  );
  assert.ok(launcherCmd.includes('$_.Exception.NativeErrorCode'));
  assert.ok(launcherCmd.includes('$_.Exception.InnerException.NativeErrorCode'));
  assert.ok(launcherCmd.includes('if ($nativeCode -eq 1223) { exit 1223 }'));
  assert.match(launcherCmd, /exit 1\s*\}$/);
  assert.doesNotMatch(launcherCmd, /catch\s*\{\s*\[Console\]::Error\.WriteLine\([^)]+\);\s*exit 1223\s*\}/);

  if (process.platform === 'win32') {
    const errors = execFileSync(
      psPath,
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `$t = $null; $e = $null; [System.Management.Automation.Language.Parser]::ParseInput('${launcherCmd.replace(/'/g, "''")}', [ref]$t, [ref]$e) | Out-Null; if ($e.Count -gt 0) { $e | ForEach-Object { $_.Message }; exit 1 }`,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(errors.trim(), '');
  }

  // Genuine UAC cancellation (Win32 ERROR_CANCELLED = 1223)
  const uacCanceled = classifyWslElevationLaunchFailure({
    exitCode: 1223,
    stdout: '',
    stderr: 'This command cannot be run due to the error: The operation was canceled by the user.',
  });
  assert.equal(uacCanceled.ok, false);
  assert.equal(uacCanceled.needsReboot, false);
  assert.match(uacCanceled.output, /已取消管理员授权/);

  // Non-1223 host launch failure (e.g. missing binary / access denied / policy error) must NOT report UAC cancellation
  const hostLaunchErr = classifyWslElevationLaunchFailure({
    exitCode: 1,
    stdout: '',
    stderr: 'This command cannot be run due to the error: The system cannot find the file specified.',
  });
  assert.equal(hostLaunchErr.ok, false);
  assert.equal(hostLaunchErr.needsReboot, false);
  assert.doesNotMatch(hostLaunchErr.output, /已取消管理员授权/);
  assert.match(hostLaunchErr.output, /未能获取管理员授权/);

  // Non-1223 spawn ENOENT with exit code 1
  const spawnEnoent = classifyWslElevationLaunchFailure({
    exitCode: 1,
    stdout: '',
    stderr: 'spawn C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe ENOENT',
  });
  assert.equal(spawnEnoent.ok, false);
  assert.doesNotMatch(spawnEnoent.output, /已取消管理员授权/);
  assert.match(spawnEnoent.output, /未能获取管理员授权/);
});

test('WslVmDriver gates wsl-vhdx on WSL version >= 0.67.6 across locales and never spawns --version when hasModernWsl is false', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-wsl-ver-gate-'));
  try {
    const versionCases: Array<{
      label: string;
      versionStdout?: string;
      versionThrows?: boolean;
      expectVhdx: boolean;
    }> = [
      {
        label: 'below 0.67.6 (0.66.2.0)',
        versionStdout: 'WSL version: 0.66.2.0\nKernel version: 5.15.57.1\n',
        expectVhdx: false,
      },
      {
        label: 'just below 0.67.6 (0.67.5.0)',
        versionStdout: 'WSL version: 0.67.5.0\nKernel version: 5.15.62.1\n',
        expectVhdx: false,
      },
      {
        label: 'exact 0.67.6',
        versionStdout: 'WSL version: 0.67.6\nKernel version: 5.15.62.1\n',
        expectVhdx: true,
      },
      {
        label: 'exact 0.67.6.0',
        versionStdout: 'WSL version: 0.67.6.0\nKernel version: 5.15.62.1\n',
        expectVhdx: true,
      },
      {
        label: 'newer English (2.3.26.0)',
        versionStdout: 'WSL version: 2.3.26.0\nKernel version: 5.15.167.4-1\nWSLg version: 1.0.65\n',
        expectVhdx: true,
      },
      {
        label: 'newer Simplified Chinese with fullwidth colon',
        versionStdout: 'WSL 版本： 2.1.5.0\n内核版本： 5.15.146.1-2\nWSLg 版本： 1.0.60\n',
        expectVhdx: true,
      },
      {
        label: 'below 0.67.6 Japanese',
        versionStdout: 'WSL バージョン: 0.67.5.0\nカーネル バージョン: 5.15.62.1\n',
        expectVhdx: false,
      },
      {
        label: 'exact 0.67.6 German',
        versionStdout: 'WSL-Version: 0.67.6.0\nKernelversion: 5.15.62.1\n',
        expectVhdx: true,
      },
      {
        label: 'newer French',
        versionStdout: 'Version WSL : 2.0.9.0\nVersion du noyau : 5.15.133.1-1\n',
        expectVhdx: true,
      },
      {
        label: 'unparseable empty output',
        versionStdout: '',
        expectVhdx: false,
      },
      {
        label: 'unparseable garbage output',
        versionStdout: 'unexpected wsl output without version\n',
        expectVhdx: false,
      },
      {
        label: 'Windows version line only (must not misparse as WSL version)',
        versionStdout: 'Windows version: 10.0.22621.1\n',
        expectVhdx: false,
      },
      {
        label: '--version command throws',
        versionThrows: true,
        expectVhdx: false,
      },
    ];

    for (const tc of versionCases) {
      const driver = new WslVmDriver({
        baseDataDir: join(dir, 'data'),
        guestArch: 'amd64',
        precheckWslRuntime: async () => ({
          hasModernWsl: true,
          hasLegacyWin10Kernel: false,
        }),
        execWsl: async (args) => {
          if (args[0] === '--status') return { stdout: 'Default Version: 2\n', stderr: '' };
          if (args[0] === '--version') {
            if (tc.versionThrows) throw new Error('Invalid command line option: --version');
            return { stdout: tc.versionStdout ?? '', stderr: '' };
          }
          return { stdout: '', stderr: '' };
        },
      });
      const diag = await driver.getEngineDiagnostics();
      assert.equal(diag.available, true, `${tc.label}: engine should remain available`);
      assert.equal(
        driver.supportsVhdxImport(),
        tc.expectVhdx,
        `${tc.label}: supportsVhdxImport() mismatch`,
      );
      assert.equal(
        driver.imageFormat,
        tc.expectVhdx ? 'wsl-vhdx' : 'wsl-rootfs',
        `${tc.label}: imageFormat mismatch`,
      );
    }

    // Zero-popup constraint: never spawn wsl.exe --version when hasModernWsl is false
    const legacyCalls: string[][] = [];
    const legacyDriver = new WslVmDriver({
      baseDataDir: join(dir, 'legacy-data'),
      guestArch: 'amd64',
      precheckWslRuntime: async () => ({
        hasModernWsl: false,
        hasLegacyWin10Kernel: true,
      }),
      execWsl: async (args) => {
        legacyCalls.push([...args]);
        if (args[0] === '--status') return { stdout: 'Default Version: 2\n', stderr: '' };
        return { stdout: '', stderr: '' };
      },
    });
    const legacyDiag = await legacyDriver.getEngineDiagnostics();
    assert.equal(legacyDiag.available, true);
    assert.equal(legacyDriver.supportsVhdxImport(), false);
    assert.equal(legacyDriver.imageFormat, 'wsl-rootfs');
    assert.equal(
      legacyCalls.some((c) => c[0] === '--version'),
      false,
      'must never invoke wsl.exe --version when hasModernWsl is false',
    );

    // Even if --status fails on legacy Win10 kernel, never fall back to wsl.exe --version
    const legacyFailCalls: string[][] = [];
    const legacyFailDriver = new WslVmDriver({
      baseDataDir: join(dir, 'legacy-fail-data'),
      guestArch: 'amd64',
      precheckWslRuntime: async () => ({
        hasModernWsl: false,
        hasLegacyWin10Kernel: true,
      }),
      execWsl: async (args) => {
        legacyFailCalls.push([...args]);
        throw new Error('wsl --status exited with code 1');
      },
    });
    const legacyFailDiag = await legacyFailDriver.getEngineDiagnostics();
    assert.equal(legacyFailDiag.available, false);
    assert.equal(
      legacyFailCalls.some((c) => c[0] === '--version'),
      false,
      'must never invoke wsl.exe --version on --status error when hasModernWsl is false',
    );

    // And when neither modern WSL nor legacy Win10 kernel is installed, never spawn wsl.exe at all
    const missingCalls: string[][] = [];
    const missingDriver = new WslVmDriver({
      baseDataDir: join(dir, 'missing-data'),
      guestArch: 'amd64',
      precheckWslRuntime: async () => ({
        hasModernWsl: false,
        hasLegacyWin10Kernel: false,
      }),
      execWsl: async (args) => {
        missingCalls.push([...args]);
        return { stdout: '', stderr: '' };
      },
    });
    const missingDiag = await missingDriver.getEngineDiagnostics();
    assert.equal(missingDiag.available, false);
    assert.equal(missingCalls.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('RuntimeBootstrapManager automatically falls back from wsl-vhdx to wsl-rootfs on import failure and preserves IMPORT_FAILED when fallback fails or is unavailable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-vhdx-fallback-'));
  try {
    const rawVhdx = Buffer.from('vhdx-fallback-payload-'.repeat(256), 'utf8');
    const gzVhdx = gzipSync(rawVhdx);
    const vhdxSha = createHash('sha256').update(gzVhdx).digest('hex');

    const rootfsTar = Buffer.from('rootfs-recovery-payload-'.repeat(128), 'utf8');
    const rootfsGz = gzipSync(rootfsTar);
    const rootfsSha = createHash('sha256').update(rootfsGz).digest('hex');

    const dualManifest = {
      image: 'hi0-runtime:v1',
      version: '1.2.0',
      url: 'https://dl.hi0.dev/runtime/v1/hi0-runtime-v1-arm64.tar.gz',
      platforms: {
        'linux/amd64:wsl-vhdx': {
          arch: 'amd64',
          format: 'wsl-vhdx',
          url: 'https://dl.hi0.dev/runtime/v1/hi0-runtime-v1-amd64.vhdx.gz',
          sizeBytes: gzVhdx.length,
          uncompressedSizeBytes: rawVhdx.length,
          sha256: vhdxSha,
          compression: 'gzip',
        },
        'linux/amd64:wsl-rootfs': {
          arch: 'amd64',
          format: 'wsl-rootfs',
          url: 'https://dl.hi0.dev/runtime/v1/hi0-runtime-v1-amd64-rootfs.tar.gz',
          sizeBytes: rootfsGz.length,
          sha256: rootfsSha,
          compression: 'gzip',
        },
      },
    };

    const makeDualFetch = (manifestObj: unknown, fetchedUrls: string[]): typeof fetch => {
      return async (input) => {
        const url = String(input);
        fetchedUrls.push(url);
        if (url.endsWith('manifest.json')) {
          return new Response(JSON.stringify(manifestObj), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.endsWith('.vhdx.gz')) {
          return new Response(gzVhdx, {
            status: 200,
            headers: { 'Content-Length': String(gzVhdx.length) },
          });
        }
        return new Response(rootfsGz, {
          status: 200,
          headers: { 'Content-Length': String(rootfsGz.length) },
        });
      };
    };

    // 1. VHDX --import-in-place fails -> cleans up failed VHDX cache, disables VHDX for session,
    //    falls back to wsl-rootfs, completes import, and records format: 'wsl-rootfs'.
    const recoverCalls: string[][] = [];
    const recoverFetched: string[] = [];
    const recoverCacheDir = join(dir, 'recover-cache');
    const recoverDriver = new WslVmDriver({
      baseDataDir: join(dir, 'recover-data'),
      workspaceDir: join(dir, 'recover-space'),
      guestArch: 'amd64',
      precheckWslRuntime: async () => ({
        hasModernWsl: true,
        hasLegacyWin10Kernel: false,
      }),
      execWsl: async (args) => {
        recoverCalls.push([...args]);
        if (args[0] === '--status') return { stdout: 'Default Version: 2\n', stderr: '' };
        if (args[0] === '--version') return { stdout: 'WSL version: 2.3.26.0\n', stderr: '' };
        if (args[0] === '--list' && args[1] === '--quiet') return { stdout: '', stderr: '' };
        if (args[0] === '--import-in-place') {
          throw new Error('Invalid command line option: --import-in-place');
        }
        return { stdout: '', stderr: '' };
      },
    });
    recoverDriver.ensureRunning = async () => ({
      runtime: 'wsl2',
      vmName: recoverDriver.distroName,
      image: recoverDriver.image,
      workspaceDir: join(dir, 'recover-space'),
      vmRunning: true,
      waylandReady: true,
      apps: [],
    });

    const recoverMgr = new RuntimeBootstrapManager({
      driver: recoverDriver,
      cacheDir: recoverCacheDir,
      manifestUrl: 'https://dl.hi0.dev/runtime/v1/manifest.json',
      fetchFn: makeDualFetch(dualManifest, recoverFetched),
    });
    const recoverSnap = await recoverMgr.start();
    assert.equal(recoverSnap.phase, 'ready');
    assert.equal(recoverSnap.runtimeImageFormat, 'wsl-rootfs');
    assert.equal(recoverSnap.sourceUrl, 'https://dl.hi0.dev/runtime/v1/hi0-runtime-v1-amd64-rootfs.tar.gz');
    assert.equal(recoverDriver.supportsVhdxImport(), false);
    assert.equal(recoverDriver.imageFormat, 'wsl-rootfs');
    assert.equal(recoverMgr.readInstalledImageState()?.format, 'wsl-rootfs');
    assert.equal(recoverCalls.filter((c) => c[0] === '--import-in-place').length, 1);
    assert.equal(recoverCalls.filter((c) => c[0] === '--import').length, 1);
    assert.equal(
      existsSync(join(recoverCacheDir, 'hi0-runtime_v1-amd64.vhdx.gz.part')),
      false,
      'failed VHDX cache file must be cleaned up',
    );

    // 2. When fallback wsl-rootfs import also fails, limit to one retry and preserve IMPORT_FAILED
    const doubleFailCalls: string[][] = [];
    const doubleFailFetched: string[] = [];
    const doubleFailDriver = new WslVmDriver({
      baseDataDir: join(dir, 'double-fail-data'),
      workspaceDir: join(dir, 'double-fail-space'),
      guestArch: 'amd64',
      precheckWslRuntime: async () => ({
        hasModernWsl: true,
        hasLegacyWin10Kernel: false,
      }),
      execWsl: async (args) => {
        doubleFailCalls.push([...args]);
        if (args[0] === '--status') return { stdout: 'Default Version: 2\n', stderr: '' };
        if (args[0] === '--version') return { stdout: 'WSL version: 2.3.26.0\n', stderr: '' };
        if (args[0] === '--list' && args[1] === '--quiet') return { stdout: '', stderr: '' };
        if (args[0] === '--import-in-place') {
          throw new Error('Invalid command line option: --import-in-place');
        }
        if (args[0] === '--import') {
          throw new Error('wsl --import failed: disk I/O error');
        }
        return { stdout: '', stderr: '' };
      },
    });
    const doubleFailMgr = new RuntimeBootstrapManager({
      driver: doubleFailDriver,
      cacheDir: join(dir, 'double-fail-cache'),
      manifestUrl: 'https://dl.hi0.dev/runtime/v1/manifest.json',
      fetchFn: makeDualFetch(dualManifest, doubleFailFetched),
    });
    const doubleFailSnap = await doubleFailMgr.start();
    assert.equal(doubleFailSnap.phase, 'error');
    assert.equal(doubleFailSnap.errorCode, 'IMPORT_FAILED');
    assert.equal(doubleFailCalls.filter((c) => c[0] === '--import-in-place').length, 1);
    assert.equal(doubleFailCalls.filter((c) => c[0] === '--import').length, 1);
    assert.equal(
      doubleFailFetched.filter((u) => u.endsWith('-rootfs.tar.gz')).length,
      1,
      'must limit fallback to a single wsl-rootfs retry per bootstrap run',
    );

    // 3. When manifest has no wsl-rootfs entry, preserve IMPORT_FAILED without downloading unrelated arch tarballs
    const vhdxOnlyManifest = {
      image: 'hi0-runtime:v1',
      version: '1.2.0',
      url: 'https://dl.hi0.dev/runtime/v1/hi0-runtime-v1-arm64.tar.gz',
      platforms: {
        'linux/amd64:wsl-vhdx': dualManifest.platforms['linux/amd64:wsl-vhdx'],
      },
    };
    const noRootfsFetched: string[] = [];
    const noRootfsDriver = new WslVmDriver({
      baseDataDir: join(dir, 'no-rootfs-data'),
      workspaceDir: join(dir, 'no-rootfs-space'),
      guestArch: 'amd64',
      precheckWslRuntime: async () => ({
        hasModernWsl: true,
        hasLegacyWin10Kernel: false,
      }),
      execWsl: async (args) => {
        if (args[0] === '--status') return { stdout: 'Default Version: 2\n', stderr: '' };
        if (args[0] === '--version') return { stdout: 'WSL version: 2.3.26.0\n', stderr: '' };
        if (args[0] === '--list' && args[1] === '--quiet') return { stdout: '', stderr: '' };
        if (args[0] === '--import-in-place') {
          throw new Error('Invalid command line option: --import-in-place');
        }
        return { stdout: '', stderr: '' };
      },
    });
    const noRootfsMgr = new RuntimeBootstrapManager({
      driver: noRootfsDriver,
      cacheDir: join(dir, 'no-rootfs-cache'),
      manifestUrl: 'https://dl.hi0.dev/runtime/v1/manifest.json',
      fetchFn: makeDualFetch(vhdxOnlyManifest, noRootfsFetched),
    });
    const noRootfsSnap = await noRootfsMgr.start();
    assert.equal(noRootfsSnap.phase, 'error');
    assert.equal(noRootfsSnap.errorCode, 'IMPORT_FAILED');
    assert.equal(
      noRootfsFetched.some((u) => u.endsWith('-arm64.tar.gz')),
      false,
      'must not fall back to an unrelated arm64 top-level tarball when amd64 wsl-rootfs is absent',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('wsl-runtime-probe exports are shared with wsl-vm-driver and resolve modern WSL binaries + decode UTF-16LE', async () => {
  assert.equal(defaultExecWsl, sharedDefaultExecWsl);
  assert.equal(detectWindowsWslRuntime, sharedDetectWindowsWslRuntime);

  assert.equal(isWslBinaryPath('wsl.exe'), true);
  assert.equal(isWslBinaryPath('C:\\Program Files\\WSL\\wsl.exe'), true);
  assert.equal(isWslBinaryPath('/mnt/c/Program Files/WSL/wsl.exe'), true);
  assert.equal(isWslBinaryPath('docker'), false);

  const tmpPf = mkdtempSync(join(tmpdir(), 'hi0-pf-wsl-'));
  try {
    // Missing WSL dir -> falls back to bare wsl.exe
    assert.equal(resolveModernWslBinary({ ProgramFiles: tmpPf }), 'wsl.exe');

    // Present wsl.exe + wslservice.exe -> resolves full path
    const wslDir = join(tmpPf, 'WSL');
    mkdirSync(wslDir, { recursive: true });
    writeFileSync(join(wslDir, 'wsl.exe'), '', 'utf8');
    writeFileSync(join(wslDir, 'wslservice.exe'), '', 'utf8');
    assert.equal(resolveModernWslBinary({ ProgramFiles: tmpPf }), join(wslDir, 'wsl.exe'));
  } finally {
    rmSync(tmpPf, { recursive: true, force: true });
  }

  // execWslCommand decodes BOM-less UTF-16LE stderr on failure and forces WSL_UTF8=1 + buffer + windowsHide
  let seenEnv: NodeJS.ProcessEnv | undefined;
  let seenEncoding: unknown;
  let seenWindowsHide: unknown;
  await assert.rejects(
    () =>
      execWslCommand('C:\\Program Files\\WSL\\wsl.exe', ['--status'], {
        timeoutMs: 3_000,
        env: { CUSTOM_KEY: '1' },
        execFileFn: async (_file, _args, options) => {
          seenEnv = options?.env;
          seenEncoding = options?.encoding;
          seenWindowsHide = options?.windowsHide;
          throw Object.assign(new Error('garbled'), {
            code: 1,
            stdout: Buffer.alloc(0),
            stderr: Buffer.from('Catastrophic failure (0x8000ffff)\r\n', 'utf16le'),
          });
        },
      }),
    (err: unknown) => {
      const e = err as Error & { stderr?: string; code?: number };
      assert.equal(e.message, 'Catastrophic failure (0x8000ffff)');
      assert.equal(e.stderr, 'Catastrophic failure (0x8000ffff)\n');
      assert.equal(e.code, 1);
      return true;
    },
  );
  assert.equal(seenEnv?.WSL_UTF8, '1');
  assert.equal(seenEnv?.CUSTOM_KEY, '1');
  assert.equal(seenEncoding, 'buffer');
  assert.equal(seenWindowsHide, true);
});

test('WslVmDriver injects native ext4 cache env vars and flags drvfs workspace performance advisory', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-wsl-ext4-cache-'));
  try {
    const driver = new WslVmDriver({
      workspaceDir: dir,
      baseDataDir: dir,
      displayPort: 48080,
      launcherPort: 48081,
    });
    const args = driver.buildEntrypointCommandArgs();
    for (const entry of buildWslExt4CacheEnvEntries()) {
      assert.ok(args.includes(entry), `Expected WSL entrypoint args to include ${entry}`);
    }
    assert.equal(WSL_EXT4_CACHE_ENV.NPM_CONFIG_CACHE, '/var/cache/hi0-ext4/npm');
    assert.equal(WSL_EXT4_CACHE_ENV.PNPM_STORE_DIR, '/var/cache/hi0-ext4/pnpm-store');
    assert.equal(WSL_EXT4_CACHE_ENV.UV_CACHE_DIR, '/var/cache/hi0-ext4/uv');
    assert.equal(WSL_EXT4_CACHE_ENV.PIP_CACHE_DIR, '/var/cache/hi0-ext4/pip');
    assert.equal(WSL_EXT4_CACHE_ENV.CARGO_HOME, '/var/cache/hi0-ext4/cargo');
    assert.equal(WSL_EXT4_CACHE_ENV.TMPDIR, '/var/cache/hi0-ext4/tmp');
    assert.equal(WSL_EXT4_CACHE_ENV.HI0_FAST_WORK_DIR, '/home/agent/work');

    const drvfsWin = evaluateWslWorkspacePerformanceAdvisory('C:\\Users\\Alice\\Hi0');
    assert.equal(drvfsWin.isDrvfs, true);
    assert.equal(drvfsWin.severity, 'warn');
    assert.equal(drvfsWin.slowdownFactorEstimate, 8.4);

    const drvfsMnt = evaluateWslWorkspacePerformanceAdvisory('/mnt/c/Users/Alice/Hi0');
    assert.equal(drvfsMnt.isDrvfs, true);

    const nativeExt4 = evaluateWslWorkspacePerformanceAdvisory('/home/agent/work/repo');
    assert.equal(nativeExt4.isDrvfs, false);
    assert.equal(nativeExt4.severity, 'info');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('buildWslInstallPowerShellScript emits proxy flags for custom/system proxies, no-proxy flags for off mode, and redacts proxy credentials from logs', () => {
  const customProxyConfig: WslInstallProxyConfig = {
    mode: 'custom',
    proxyByUrl: {
      [WSL2_MODERN_MSI_MIRROR_URL]: 'http://alice:superSecretPass!@proxy.corp.local:8080/',
      [WSL2_MODERN_MSI_GITHUB_URL]: 'http://user:@proxy.corp.local:8080/',
      [WSL2_KERNEL_UPDATE_MSI_URL]: null,
    },
    wslUpdateProxyUrl: 'http://user@proxy.corp.local:8080/',
    wslUpdateNoProxy: 'dl.hi0.dev, localhost',
  };
  const customScript = buildWslInstallPowerShellScript({
    resultPath: 'C:\\Temp\\hi0-wsl-result.json',
    msiTempPath: 'C:\\Windows\\Temp\\hi0-wsl-update.msi',
    needsKernelUpdate: false,
    proxyConfig: customProxyConfig,
  });

  assert.ok(customScript.includes("$proxyMode = 'custom'"));
  assert.ok(customScript.includes(`'${WSL2_MODERN_MSI_MIRROR_URL}' = 'http://alice:superSecretPass!@proxy.corp.local:8080/'`));
  assert.ok(customScript.includes(`'${WSL2_MODERN_MSI_GITHUB_URL}' = 'http://user:@proxy.corp.local:8080/'`));
  assert.ok(customScript.includes(`'${WSL2_KERNEL_UPDATE_MSI_URL}' = $null`));
  assert.ok(customScript.includes('if ($isDirect) {'));
  assert.ok(customScript.includes('$curlArgs.Add("--proxy")'));
  assert.ok(customScript.includes('$curlArgs.Add($resolvedProxy)'));
  assert.ok(customScript.includes('if ([string]::IsNullOrEmpty($proxyPass)) { New-Object System.Security.SecureString } else { ConvertTo-SecureString $proxyPass -AsPlainText -Force }'));
  assert.ok(customScript.includes('Invoke-WebRequest -Uri $url -OutFile $dest -UseBasicParsing -Proxy $proxyBase -ProxyCredential $proxyCred'));
  assert.ok(customScript.includes('Invoke-WebRequest -Uri $url -OutFile $dest -UseBasicParsing -Proxy $proxyBase'));
  // Fallback wsl.exe --update --web-download applies scoped proxy env and restores in finally
  assert.ok(customScript.includes("$wslUpdateDirect = $false"));
  assert.ok(customScript.includes("$wslUpdateProxyUrl = 'http://user@proxy.corp.local:8080/'"));
  assert.ok(customScript.includes("$wslUpdateNoProxy = 'dl.hi0.dev, localhost'"));
  assert.ok(customScript.includes('Invoke-WithWslUpdateProxy { Invoke-Step ($wslExe + " --update --web-download")'));
  assert.ok(customScript.includes('$proxyEnvNames = @("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY")'));
  // Step labels never include proxy URL or credentials; Add-Log scrubs embedded credentials
  assert.ok(customScript.includes('Invoke-Step ("curl.exe " + $url) $curlBin ($curlArgs.ToArray())'));
  assert.ok(customScript.includes("[regex]::Replace($clean, '([a-z][a-z0-9+.-]*://)([^\\s/@?#]+)@', '$1***@'"));

  // System mode preserves bypassed null URLs and direct wsl.exe handoff
  const systemScript = buildWslInstallPowerShellScript({
    resultPath: 'C:\\Temp\\hi0-wsl-result.json',
    msiTempPath: 'C:\\Windows\\Temp\\hi0-wsl-update.msi',
    needsKernelUpdate: false,
    proxyConfig: {
      mode: 'system',
      proxyByUrl: {
        [WSL2_MODERN_MSI_MIRROR_URL]: null,
        [WSL2_MODERN_MSI_GITHUB_URL]: 'http://127.0.0.1:7890/',
      },
      wslUpdateProxyUrl: null,
    },
  });
  assert.ok(systemScript.includes("$proxyMode = 'system'"));
  assert.ok(systemScript.includes(`'${WSL2_MODERN_MSI_MIRROR_URL}' = $null`));
  assert.ok(systemScript.includes(`'${WSL2_MODERN_MSI_GITHUB_URL}' = 'http://127.0.0.1:7890/'`));
  assert.ok(systemScript.includes('$wslUpdateDirect = $true'));

  // Off mode emits --noproxy *, clears DefaultWebProxy + wsl.exe proxy env, omitting any proxy map entries
  const offScript = buildWslInstallPowerShellScript({
    resultPath: 'C:\\Temp\\hi0-wsl-result.json',
    msiTempPath: 'C:\\Windows\\Temp\\hi0-wsl-update.msi',
    needsKernelUpdate: false,
    proxyConfig: {
      mode: 'off',
      proxyByUrl: {
        [WSL2_MODERN_MSI_MIRROR_URL]: 'http://should-not-appear:8080/',
      },
      wslUpdateProxyUrl: 'http://should-not-appear:8080/',
    },
  });
  assert.ok(offScript.includes("$proxyMode = 'off'"));
  assert.ok(offScript.includes('$proxyByUrl = @{}'));
  assert.ok(offScript.includes('$wslUpdateDirect = $true'));
  assert.ok(!offScript.includes('should-not-appear'));
  assert.ok(offScript.includes('$curlArgs.Add("--noproxy")'));
  assert.ok(offScript.includes('$curlArgs.Add("*")'));
  assert.ok(offScript.includes('[System.Net.WebRequest]::DefaultWebProxy = $null'));

  // parseWslInstallScriptResult redacts passworded and passwordless proxy credentials from output
  const parsed = parseWslInstallScriptResult(
    JSON.stringify({
      ok: false,
      needsReboot: false,
      method: 'microsoft-modern-wsl-msi',
      exitCode: 1,
      output: 'curl failed via http://alice:superSecretPass@proxy.corp.local:8080/ and http://user@proxy.corp.local:8080/ timeout',
    }),
  );
  assert.ok(parsed?.output);
  assert.ok(!parsed.output.includes('superSecretPass'));
  assert.ok(!parsed.output.includes('user@proxy.corp.local'));
  assert.ok(parsed.output.includes('http://***@proxy.corp.local:8080/'));

  if (process.platform === 'win32') {
    const dir = mkdtempSync(join(tmpdir(), 'hi0-ps-proxy-ast-'));
    const psFile = join(dir, 'check-proxy.ps1');
    try {
      writeFileSync(psFile, `\uFEFF${customScript}`, 'utf8');
      const errors = execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `$t = $null; $e = $null; [System.Management.Automation.Language.Parser]::ParseFile('${psFile.replace(/'/g, "''")}', [ref]$t, [ref]$e) | Out-Null; if ($e.Count -gt 0) { $e | ForEach-Object { $_.Message }; exit 1 }`,
        ],
        { encoding: 'utf8' },
      );
      assert.equal(errors.trim(), '');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('WslVmDriver.stageImageArchive defers retirement until commit(), never unregisters unrelated distros, and makes commit()/rollback() idempotent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-wsl-stage-commit-'));
  try {
    const wslRoot = join(dir, 'wsl');
    const prevInstallDir = join(wslRoot, 'Hi0Computer');
    const staleOrphanDir = join(wslRoot, 'Hi0Computer-1111111111111');
    mkdirSync(prevInstallDir, { recursive: true });
    mkdirSync(staleOrphanDir, { recursive: true });
    const prevVhdxPath = join(prevInstallDir, 'ext4.vhdx');
    writeFileSync(prevVhdxPath, 'prior-vhdx-bytes');
    const archivePath = join(dir, 'upgrade.tar.gz');
    writeFileSync(archivePath, gzipSync(Buffer.from('wsl-upgrade-v2')));

    const registeredDistros = new Set<string>(['Hi0Computer', 'Ubuntu']);
    const calls: string[][] = [];
    const driver = new WslVmDriver({
      baseDataDir: dir,
      execWsl: async (args) => {
        calls.push([...args]);
        if (args[0] === '--list' && args[1] === '--quiet') {
          return { stdout: `${Array.from(registeredDistros).join('\n')}\n`, stderr: '' };
        }
        if (args[0] === '--list' && args[1] === '--running') {
          return { stdout: '', stderr: '' };
        }
        if (args[0] === '--import') {
          registeredDistros.add(args[1]!);
          mkdirSync(args[2]!, { recursive: true });
          writeFileSync(join(args[2]!, 'ext4.vhdx'), 'staged-vhdx-bytes');
          return { stdout: '', stderr: '' };
        }
        if (args[0] === '--unregister') {
          registeredDistros.delete(args[1]!);
          return { stdout: '', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
    });

    const tx = await driver.stageImageArchive(archivePath);
    const stagedDistro = driver.distroName;
    const stagedDir = driver.wslInstallDir;
    assert.notEqual(stagedDistro, 'Hi0Computer');
    assert.equal(registeredDistros.has(stagedDistro), true);
    assert.equal(registeredDistros.has('Hi0Computer'), true, 'prior distro must not be unregistered before commit');
    assert.equal(registeredDistros.has('Ubuntu'), true, 'unrelated distro must remain registered');
    assert.equal(existsSync(prevVhdxPath), true, 'prior ext4.vhdx must remain intact before commit');
    assert.ok(
      calls.some((c) => c[0] === '--terminate' && c[1] === 'Hi0Computer'),
      'previous managed distro should be terminated before booting staged distro',
    );
    assert.equal(
      calls.some((c) => c[0] === '--unregister'),
      false,
      'no distro may be unregistered prior to commit()',
    );
    assert.equal(
      calls.some((c) => (c[0] === '--terminate' || c[0] === '--unregister') && c[1] === 'Ubuntu'),
      false,
      'unrelated user distro Ubuntu must never be terminated or unregistered',
    );

    // Commit retires prior managed distro and orphaned dirs
    await tx.commit();
    assert.equal(registeredDistros.has('Hi0Computer'), false, 'commit() must unregister prior managed distro');
    assert.equal(registeredDistros.has(stagedDistro), true, 'commit() must keep active staged distro');
    assert.equal(registeredDistros.has('Ubuntu'), true, 'commit() must never unregister Ubuntu');
    assert.equal(existsSync(staleOrphanDir), false, 'commit() must remove orphaned managed install dirs');
    assert.equal(existsSync(stagedDir), true, 'commit() must keep active staged install dir');

    // Duplicate commit() and post-commit rollback() must be idempotent no-ops
    const callCountAfterCommit = calls.length;
    await tx.commit();
    await tx.rollback();
    assert.equal(calls.length, callCountAfterCommit, 'duplicate commit() and post-commit rollback() must be no-ops');
    assert.equal(driver.distroName, stagedDistro);
    assert.equal(registeredDistros.has(stagedDistro), true);
    assert.equal(existsSync(stagedDir), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WslVmDriver.stageImageArchive rollback() unregisters failed staged distro, deletes staged dir, restores active-distro.json, and restarts previous distro when it was running', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-wsl-stage-rollback-'));
  try {
    const wslRoot = join(dir, 'wsl');
    const prevInstallDir = join(wslRoot, 'Hi0Computer');
    mkdirSync(prevInstallDir, { recursive: true });
    const prevVhdxPath = join(prevInstallDir, 'ext4.vhdx');
    writeFileSync(prevVhdxPath, 'prior-working-vhdx');
    const archivePath = join(dir, 'broken-upgrade.tar.gz');
    writeFileSync(archivePath, gzipSync(Buffer.from('broken-wsl-upgrade')));

    const registeredDistros = new Set<string>(['Hi0Computer', 'Ubuntu']);
    const calls: string[][] = [];
    const spawnedDistros: string[] = [];

    const driver = new WslVmDriver({
      baseDataDir: dir,
      execWsl: async (args) => {
        calls.push([...args]);
        if (args[0] === '--list' && args[1] === '--quiet') {
          return { stdout: `${Array.from(registeredDistros).join('\n')}\n`, stderr: '' };
        }
        if (args[0] === '--list' && args[1] === '--running') {
          // Simulate previous distro actively running before upgrade
          return { stdout: 'Hi0Computer\n', stderr: '' };
        }
        if (args[0] === '--import') {
          registeredDistros.add(args[1]!);
          mkdirSync(args[2]!, { recursive: true });
          writeFileSync(join(args[2]!, 'ext4.vhdx'), 'broken-staged-vhdx');
          return { stdout: '', stderr: '' };
        }
        if (args[0] === '--unregister') {
          registeredDistros.delete(args[1]!);
          return { stdout: '', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
      spawnWsl: (_cmd, args) => {
        const dIdx = args.indexOf('-d');
        if (dIdx >= 0 && args[dIdx + 1]) {
          spawnedDistros.push(args[dIdx + 1]!);
        }
        const fakeChild = new EventEmitter() as ChildProcess;
        Object.assign(fakeChild, {
          pid: 12345,
          exitCode: null,
          stdin: null,
          stdout: null,
          stderr: null,
          kill: () => true,
        });
        return fakeChild;
      },
    });

    const tx = await driver.stageImageArchive(archivePath);
    const stagedDistro = driver.distroName;
    const stagedDir = driver.wslInstallDir;
    assert.notEqual(stagedDistro, 'Hi0Computer');
    assert.equal(existsSync(stagedDir), true);

    await tx.rollback();

    assert.equal(driver.distroName, 'Hi0Computer', 'rollback() must restore in-memory distroName');
    assert.equal(driver.wslInstallDir, prevInstallDir, 'rollback() must restore in-memory installDir');
    const pointer = JSON.parse(readFileSync(join(dir, WSL_ACTIVE_DISTRO_FILENAME), 'utf8')) as {
      distroName: string;
      installDir: string;
    };
    assert.equal(pointer.distroName, 'Hi0Computer', 'rollback() must restore active-distro.json distroName');
    assert.equal(pointer.installDir, prevInstallDir, 'rollback() must restore active-distro.json installDir');
    assert.equal(registeredDistros.has(stagedDistro), false, 'rollback() must unregister failed staged distro');
    assert.equal(registeredDistros.has('Hi0Computer'), true, 'rollback() must keep previous distro registered');
    assert.equal(registeredDistros.has('Ubuntu'), true, 'rollback() must never touch unrelated Ubuntu distro');
    assert.equal(existsSync(stagedDir), false, 'rollback() must delete failed staged install directory');
    assert.equal(existsSync(prevVhdxPath), true, 'rollback() must keep prior ext4.vhdx intact');
    assert.ok(
      spawnedDistros.includes('Hi0Computer'),
      'rollback() must restart previous distro when it was running before staging',
    );

    // Duplicate rollback() and post-rollback commit() must be idempotent no-ops
    const callCountAfterRollback = calls.length;
    await tx.rollback();
    await tx.commit();
    assert.equal(calls.length, callCountAfterRollback, 'duplicate rollback() and post-rollback commit() must be no-ops');
    assert.equal(registeredDistros.has('Hi0Computer'), true);
    assert.equal(existsSync(prevVhdxPath), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test('WslVmDriver.loadImageArchive returns immediately while retiring old distro asynchronously, stops previous guest entrypoint, and skips probe cache invalidation for non-active distros', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-wsl-async-retire-'));
  try {
    const wslParent = join(dir, 'wsl');
    const oldDir = join(wslParent, 'Hi0Computer');
    mkdirSync(oldDir, { recursive: true });
    writeFileSync(join(oldDir, 'ext4.vhdx'), 'old-vhdx', 'utf8');

    let releaseUnregister!: () => void;
    const unregisterBlocked = new Promise<void>((resolve) => {
      releaseUnregister = resolve;
    });
    let unregisterStarted = false;
    let unregisterFinished = false;
    const wslCalls: string[][] = [];

    const driver = new WslVmDriver({
      baseDataDir: dir,
      execWsl: async (args) => {
        wslCalls.push([...args]);
        if (args[0] === '--list' && args[1] === '--quiet') {
          return { stdout: 'Ubuntu\nHi0Computer\n', stderr: '' };
        }
        if (args[0] === '--unregister' && args[1] === 'Hi0Computer') {
          unregisterStarted = true;
          await unregisterBlocked;
          unregisterFinished = true;
        }
        return { stdout: '', stderr: '' };
      },
    });

    // Simulate a running guest entrypoint and active port mapping from the previous distro
    let killed = false;
    const fakeProc = Object.assign(new EventEmitter(), {
      exitCode: null,
      pid: undefined,
      kill: () => {
        killed = true;
        return true;
      },
    });
    const driverInternal = driver as unknown as {
      guestEntryProc: ChildProcess | null;
      activeMappedPorts: { displayPort: number; launcherPort: number } | null;
      invalidateProbeCache: (opts?: { keepEngine?: boolean }) => void;
    };
    driverInternal.guestEntryProc = fakeProc as unknown as ChildProcess;
    driverInternal.activeMappedPorts = { displayPort: 48080, launcherPort: 48081 };

    let probeInvalidationsAfterSwap = 0;
    const origInvalidate = driverInternal.invalidateProbeCache.bind(driver);
    let trackInvalidations = false;
    driverInternal.invalidateProbeCache = (opts?: { keepEngine?: boolean }) => {
      if (trackInvalidations) {
        probeInvalidationsAfterSwap += 1;
      }
      origInvalidate(opts);
    };

    // loadImageArchive must resolve without waiting for --unregister to finish
    await driver.loadImageArchive(join(dir, 'upgrade.tar'));
    trackInvalidations = true;

    assert.ok(driver.distroName.startsWith('Hi0Computer-'));
    assert.equal(unregisterFinished, false, 'loadImageArchive must return before background --unregister completes');
    assert.equal(killed, true, 'loadImageArchive must stop previous guestEntryProc before returning');
    assert.equal(driverInternal.guestEntryProc, null);
    assert.equal(driverInternal.activeMappedPorts, null);
    assert.equal(existsSync(oldDir), true, 'old VHDX dir should not be removed until background retirement runs');

    // Wait a tick to ensure background retirement reaches --unregister
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(unregisterStarted, true, 'background retirement should have started');

    releaseUnregister();
    await driver.waitForPendingRetirement();

    assert.equal(unregisterFinished, true);
    assert.equal(existsSync(oldDir), false, 'old VHDX dir must be removed asynchronously');
    assert.equal(existsSync(driver.wslInstallDir), true, 'new active VHDX dir must remain intact');
    assert.equal(
      probeInvalidationsAfterSwap,
      0,
      'retiring a non-active distro in the background must not invalidate active boot probe cache',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('WslVmDriver serializes concurrent swaps, protects active and staging slots during background retirement, and drains pending retirement in unregisterDistro', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-wsl-retire-queue-'));
  try {
    const wslParent = join(dir, 'wsl');
    const initialDir = join(wslParent, 'Hi0Computer');
    mkdirSync(initialDir, { recursive: true });
    writeFileSync(join(initialDir, 'ext4.vhdx'), 'v0', 'utf8');

    const registeredDistros = new Set<string>(['Ubuntu', 'Hi0Computer']);
    const events: string[] = [];
    let activeUnregisters = 0;
    let maxConcurrentUnregisters = 0;

    let releaseFirstRetire!: () => void;
    const firstRetireGate = new Promise<void>((resolve) => {
      releaseFirstRetire = resolve;
    });
    let firstRetireEntered!: () => void;
    const firstRetireStarted = new Promise<void>((resolve) => {
      firstRetireEntered = resolve;
    });
    let releaseSecondImport!: () => void;
    const secondImportGate = new Promise<void>((resolve) => {
      releaseSecondImport = resolve;
    });
    let secondImportEntered!: () => void;
    const secondImportStarted = new Promise<void>((resolve) => {
      secondImportEntered = resolve;
    });
    let importCount = 0;
    let secondStagedDistro = '';
    let secondStagedDir = '';

    const driver = new WslVmDriver({
      baseDataDir: dir,
      execWsl: async (args) => {
        if (args[0] === '--list' && args[1] === '--quiet') {
          return { stdout: `${[...registeredDistros].join('\n')}\n`, stderr: '' };
        }
        if (args[0] === '--import') {
          importCount += 1;
          const distro = args[1]!;
          const installDir = args[2]!;
          writeFileSync(join(installDir, 'ext4.vhdx'), `v${importCount}`, 'utf8');
          if (importCount === 2) {
            secondStagedDistro = distro;
            secondStagedDir = installDir;
            secondImportEntered();
            await secondImportGate;
          }
          registeredDistros.add(distro);
          return { stdout: '', stderr: '' };
        }
        if (args[0] === '--unregister') {
          const distro = args[1]!;
          activeUnregisters += 1;
          maxConcurrentUnregisters = Math.max(maxConcurrentUnregisters, activeUnregisters);
          events.push(`unregister:start:${distro}`);
          if (distro === 'Hi0Computer') {
            firstRetireEntered();
            await firstRetireGate;
          } else {
            await new Promise((r) => setTimeout(r, 15));
          }
          registeredDistros.delete(distro);
          events.push(`unregister:end:${distro}`);
          activeUnregisters -= 1;
          return { stdout: '', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
    });

    // Swap 1: Hi0Computer -> slot1 (retires Hi0Computer in background, blocked on firstRetireGate)
    await driver.loadImageArchive(join(dir, 'v1.tar'));
    const slot1Distro = driver.distroName;
    const slot1Dir = driver.wslInstallDir;
    await firstRetireStarted;

    // Swap 2 starts while Swap 1's retirement is still in flight; pause inside Swap 2's --import
    const swap2Promise = driver.loadImageArchive(join(dir, 'v2.tar'));
    await secondImportStarted;

    // Release Swap 1's retirement while Swap 2 is actively staging in secondStagedDir!
    // Swap 1's cleanupOrphanedInstallDirs MUST NOT delete secondStagedDir or slot1Dir.
    releaseFirstRetire();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(existsSync(secondStagedDir), true, 'active staging dir must be protected from background cleanup');
    assert.equal(existsSync(slot1Dir), true, 'active slot1 dir must remain intact while swap 2 is staging');
    assert.equal(existsSync(initialDir), false, 'retired initial dir should be deleted by swap 1 cleanup');

    // Finish Swap 2: slot1 -> slot2 (enqueues retirement of slot1)
    releaseSecondImport();
    await swap2Promise;
    assert.equal(driver.distroName, secondStagedDistro);

    // Call unregisterDistro() immediately while Swap 2's retirement is still pending -> must drain first!
    events.push('factory-reset:requested');
    await driver.unregisterDistro();

    assert.equal(maxConcurrentUnregisters, 1, 'background retirements must be strictly serialized');
    const slot1EndIdx = events.indexOf(`unregister:end:${slot1Distro}`);
    const slot2StartIdx = events.indexOf(`unregister:start:${secondStagedDistro}`);
    assert.ok(slot1EndIdx >= 0, 'slot1 must be retired by queued background cleanup');
    assert.ok(slot2StartIdx > slot1EndIdx, 'unregisterDistro must wait for pending background retirement before unregistering active slot2');
    assert.equal(registeredDistros.has('Ubuntu'), true, 'unrelated Ubuntu distro must never be touched');
    assert.equal(registeredDistros.size, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
