import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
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
  isPathEqualOrInside,
  isUnsafeDirectOpenFile,
  isWindowsDriveRoot,
  normalizeWindowsDrivePath,
  openExternalUrlOnHost,
  openPathInHostFileManager,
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
  buildWslInstallPowerShellScript,
  evaluateWslInstallOutcome,
  parseWslInstallScriptResult,
  toWslDistroName,
  WSL_ACTIVE_DISTRO_FILENAME,
  WSL2_KERNEL_UPDATE_MSI_URL,
  WSL2_MODERN_MSI_GITHUB_URL,
  WSL2_MODERN_MSI_MIRROR_URL,
  WSL2_MODERN_MSI_SHA256,
  WslVmDriver,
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
    assert.equal(driver.imageFormat, 'wsl-rootfs');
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
            url: 'https://dl.hi0.app/runtime/v1/hi0-runtime-v1-arm64.tar',
            platforms: {
              'linux/amd64:wsl-rootfs': {
                arch: 'amd64',
                format: 'wsl-rootfs',
                url: 'https://dl.hi0.app/runtime/v1/hi0-runtime-v1-amd64-rootfs.tar',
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
      manifestUrl: 'https://dl.hi0.app/runtime/v1/manifest.json',
      fetchFn: fakeFetch,
    });

    const snap = await mgr.start();
    assert.equal(snap.phase, 'ready');
    assert.equal(snap.runtimeEngine, 'wsl2');
    assert.equal(snap.runtimeImageFormat, 'wsl-rootfs');
    assert.equal(snap.guestArch, 'amd64');
    assert.equal(snap.sourceUrl, 'https://dl.hi0.app/runtime/v1/hi0-runtime-v1-amd64-rootfs.tar');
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
    assert.equal(reg.getClient('windsurf'), null);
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

  // 3. Reboot required via postDiag.needsReboot
  const diagReboot = evaluateWslInstallOutcome(
    { ok: false, needsReboot: false, exitCode: 1 },
    { available: false, needsReboot: true, message: 'WSL2 已安装，请重启 Windows 后重新打开 Hi0。' },
  );
  assert.equal(diagReboot.ok, true);
  assert.equal(diagReboot.needsReboot, true);

  // 4. Reboot required via 3010 / reboot text in output
  const textReboot = evaluateWslInstallOutcome(
    { ok: false, needsReboot: false, exitCode: 3010, output: 'DISM returned 3010' },
    { available: false },
  );
  assert.equal(textReboot.ok, true);
  assert.equal(textReboot.needsReboot, true);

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
});

test('MacAppUpdater supports Windows in-app self-update with SHA-256, PE verification, unsigned gating, and JSON handoff manifest', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-win-updater-'));
  const installDir = join(dir, 'Hi0');
  const cacheDir = join(dir, 'cache');
  mkdirSync(join(installDir, 'runtime'), { recursive: true });
  writeFileSync(join(installDir, 'Hi0.exe'), 'MZ_DUMMY');

  try {
    assert.equal(isValidSelfUpdateTargetApp(installDir, 'win32'), true);
    assert.equal(isValidSelfUpdateTargetApp(dir, 'win32'), false);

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
      url: 'https://dl.hi0.app/releases/v0.1.8/Hi0-0.1.8-win-x64-setup.exe',
      sha256: null,
    });
    assert.equal(missingShaSnap.phase, 'error');
    assert.match(missingShaSnap.error ?? '', /SHA-256/i);

    // Valid Cloudflare R2 download + SHA-256 + PE MZ verification succeeds and stages in cacheDir/updates
    const readySnap = await updater.downloadAndStage({
      version: '0.1.8',
      url: 'https://dl.hi0.app/releases/v0.1.8/Hi0-0.1.8-win-x64-setup.exe',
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
      mirrorUrl: 'https://dl.hi0.app/runtime/v1/wsl-test.msi',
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
          return { ok: false, needsReboot: false, output: 'UAC cancelled by user' };
        }
        return { ok: true, needsReboot: false, output: 'installed' };
      },
    });

    // First attempt: parallel Range download -> SHA-256 verified -> UAC fails -> cached MSI preserved
    const snap1 = await installer.installAndWait();
    assert.equal(snap1.phase, 'error');
    assert.ok(downloadCalls > 1, 'Expected multi-chunk parallel Range requests');
    assert.equal(installedPaths.length, 1);

    // Second attempt: 0 HTTP requests, reuses SHA-256 verified cached MSI, succeeds, and deletes MSI cache
    const callsBeforeRetry = downloadCalls;
    const snap2 = await installer.installAndWait();
    assert.equal(snap2.phase, 'done');
    assert.equal(downloadCalls, callsBeforeRetry);
    assert.equal(installedPaths.length, 2);
    assert.equal(snap2.msiPath, null);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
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

    // Old managed distros were retired, while unrelated Ubuntu was never touched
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
        url: 'https://dl.hi0.app/runtime/v1/hi0-runtime-v1-arm64.tar',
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
            url: 'https://dl.hi0.app/runtime/v1/hi0-runtime-v1-arm64.tar',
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
      manifestUrl: 'https://dl.hi0.app/runtime/v1/manifest.json',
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
      manifestUrl: 'https://dl.hi0.app/runtime/v1/manifest.json',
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
      manifestUrl: 'https://dl.hi0.app/runtime/v1/manifest.json',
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
      manifestUrl: 'https://dl.hi0.app/runtime/v1/manifest.json',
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
      manifestUrl: 'https://dl.hi0.app/runtime/v1/manifest.json',
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            image: 'hi0-runtime:v1',
            arch: 'arm64',
            format: 'oci',
            version: '1.0.0',
            url: 'https://dl.hi0.app/runtime/v1/hi0-runtime-v1-arm64.tar',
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

  // README documents Restart Manager shutdown, scoped runtime\node.exe teardown, and {app}\runtime cleanup
  assert.match(readme, /Restart Manager/i);
  assert.match(readme, /WM_QUERYENDSESSION/);
  assert.match(readme, /WM_ENDSESSION/);
  assert.match(readme, /\{app\}\\runtime/);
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

  // 3. release.yml package-windows configures optional PFX signing, exports signer pins, and always cleans up PFX
  const pkgWinMatch = releaseYml.match(/^\s{2}package-windows:([\s\S]*?)^\s{2}publish:/m);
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

function dirOr(p: string): string {
  return p;
}
