#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_HI0_HUB_PORT } from '@hi0/protocol';
import { CftInstaller, isCftAutoInstallDisabled } from './cft-installer.js';
import { registerProcessFaultHandlers } from './emitter-lifecycle.js';
import { createCliShutdownHandler } from './lifecycle.js';
import { createHubServer } from './server.js';
import { findAvailableLocalPort } from './port-utils.js';
import { RuntimeBootstrapManager } from './runtime-bootstrap.js';
import { SpaceConfigManager } from './space-config.js';
import { createVmDriver } from './vm-driver-factory.js';

const here = dirname(fileURLToPath(import.meta.url));
const defaultStaticDir = resolve(here, '../../../apps/space-console/dist');

async function main() {
  let activeShutdown: ((code: number) => Promise<void>) | null = null;
  registerProcessFaultHandlers(process, {
    onFatalException: () => {
      if (activeShutdown) {
        void activeShutdown(1);
      } else {
        process.exit(1);
      }
    },
  });

  const cloudLocal = process.env.HI0_CLOUD_LOCAL === '1';
  const preferredHubPort = Number(
    process.env.HI0_HUB_PORT ?? (cloudLocal ? 8080 : DEFAULT_HI0_HUB_PORT),
  );
  const strictHubPort = cloudLocal || process.env.HI0_HUB_PORT_STRICT === '1';
  const port = strictHubPort
    ? preferredHubPort
    : await findAvailableLocalPort(preferredHubPort);
  if (port !== preferredHubPort) {
    console.log(`[hi0-hub] host port ${preferredHubPort} occupied; using ${port}`);
  }
  const host = process.env.HI0_HUB_HOST ?? (cloudLocal ? '0.0.0.0' : '127.0.0.1');

  const cloudDataDir = process.env.HI0_DATA_DIR ?? (cloudLocal ? '/var/lib/hi0-hub' : undefined);
  const cloudWorkspaceDir = process.env.HI0_WORKSPACE_DIR ?? (cloudLocal ? '/workspace' : undefined);
  const spaceConfig = cloudLocal ? undefined : new SpaceConfigManager(cloudDataDir, cloudWorkspaceDir);
  spaceConfig?.migrateIfNeeded();
  const baseDataDir = spaceConfig ? spaceConfig.baseDataDir : resolve(cloudDataDir ?? '/var/lib/hi0-hub');
  const initialSpace = spaceConfig
    ? spaceConfig.getState()
    : {
        initialized: true,
        spaceDir: resolve(cloudWorkspaceDir ?? '/workspace'),
        defaultSpaceDir: resolve(cloudWorkspaceDir ?? '/workspace'),
        linkedFolders: [],
        activeSpaceId: 'default',
        activeSpace: undefined,
      };

  const vmName = process.env.HI0_VM_NAME ?? (cloudLocal ? 'hi0-cloud-preview' : 'hi0-computer');
  const preferredDisplayPort = Number(process.env.HI0_VM_DISPLAY_PORT ?? (cloudLocal ? 48080 : 18080));
  const preferredLauncherPort = Number(process.env.HI0_VM_LAUNCHER_PORT ?? (cloudLocal ? 48081 : 18081));
  const preferredAudioPort = Number(process.env.HI0_VM_AUDIO_PORT ?? (cloudLocal ? 48082 : 18082));

  const envVmMemory = process.env.HI0_VM_MEMORY?.trim();
  const envVmCpus = Number(process.env.HI0_VM_CPUS);
  const vm = createVmDriver({
    vmName,
    image: process.env.HI0_VM_IMAGE ?? 'hi0-runtime:v1',
    displayPort: preferredDisplayPort,
    launcherPort: preferredLauncherPort,
    audioPort: preferredAudioPort,
    baseDataDir,
    workspaceDir: initialSpace.spaceDir,
    ...(spaceConfig
      ? { userStateDir: spaceConfig.getUserStateDirForSpace(initialSpace.activeSpaceId) }
      : {}),
    linkedFolders: initialSpace.linkedFolders,
    ...(initialSpace.activeSpace?.networkEgress
      ? { egressPolicy: initialSpace.activeSpace.networkEgress }
      : {}),
    localMode: cloudLocal,
    ...(envVmMemory ? { memory: envVmMemory } : {}),
    ...(Number.isFinite(envVmCpus) && envVmCpus >= 1 ? { cpus: Math.round(envVmCpus) } : {}),
  });

  let initialVmRunning: boolean | undefined;
  if (!cloudLocal) {
    const livePorts = await vm.inspectRunningMappedPorts().catch(() => null);
    if (livePorts) {
      const resolvedAudioPort =
        livePorts.audioPort ??
        (await findAvailableLocalPort(preferredAudioPort, {
          exclude: new Set<number>([port, livePorts.displayPort, livePorts.launcherPort]),
        }));
      vm.setMappedPorts(livePorts.displayPort, livePorts.launcherPort, resolvedAudioPort);
      initialVmRunning = true;
    } else {
      initialVmRunning = vm.getCachedVmRunning() ?? false;
      const reserved = new Set<number>([port]);
      const displayPort = await findAvailableLocalPort(preferredDisplayPort, { exclude: reserved });
      reserved.add(displayPort);
      const launcherPort = await findAvailableLocalPort(preferredLauncherPort, { exclude: reserved });
      reserved.add(launcherPort);
      const audioPort = await findAvailableLocalPort(preferredAudioPort, { exclude: reserved });
      vm.setMappedPorts(displayPort, launcherPort, audioPort);
      if (
        displayPort !== preferredDisplayPort ||
        launcherPort !== preferredLauncherPort ||
        audioPort !== preferredAudioPort
      ) {
        console.log(
          `[hi0-hub] host VM ports auto-assigned display=${displayPort} launcher=${launcherPort} audio=${audioPort}`,
        );
      }
    }
  }

  const bootstrap = cloudLocal
    ? undefined
    : new RuntimeBootstrapManager({
        driver: vm,
        cacheDir: join(vm.baseDataDir, 'runtime-cache'),
        ...(process.env.HI0_BUNDLED_RUNTIME_IMAGE_DIR
          ? { bundledImageDir: process.env.HI0_BUNDLED_RUNTIME_IMAGE_DIR }
          : {}),
        ...(process.env.HI0_BUNDLED_RUNTIME_IMAGE_PATH
          ? { bundledImagePath: process.env.HI0_BUNDLED_RUNTIME_IMAGE_PATH }
          : {}),
      });

  const cftInstaller =
    cloudLocal || isCftAutoInstallDisabled()
      ? undefined
      : new CftInstaller({
          cacheDir: join(baseDataDir, 'runtime', 'cft'),
        });

  const staticDir = process.env.HI0_CONSOLE_DIST ?? (existsSync(defaultStaticDir) ? defaultStaticDir : undefined);

  const hub = await createHubServer({
    port,
    host,
    staticDir,
    baseDataDir,
    spaceConfig,
    wallpaperDir: join(vm.baseDataDir, 'wallpapers'),
    workspaceDir: initialSpace.spaceDir,
    upstreamDisplayWsUrl: `ws://127.0.0.1:${vm.displayPort}/ws`,
    upstreamAudioWsUrl: `ws://127.0.0.1:${vm.audioPort}/ws`,
    initialControlState: 'HUMAN_TAKEOVER',
    initialControlLocked: false,
    initialControllerClientId: 'local-console',
    autoYieldOnAgentTask: true,
    vm,
    initialVmRunning,
    bootstrap,
    cftInstaller,
  });

  console.log(
    `[hi0-hub] listening on ${hub.url}${cloudLocal ? ' (cloud-local)' : ''}`,
  );

  // Silently keep local CLI skills & detected MCP client configs in sync when External Agent Access
  // is enabled (default ON), without re-enabling it if the user explicitly turned it off in Settings.
  if (!cloudLocal && process.env.HI0_DISABLE_MCP_AUTOSYNC !== '1' && port === DEFAULT_HI0_HUB_PORT) {
    try {
      const accessRes = hub.syncExternalAgentAccess();
      if (accessRes.enabled) {
        if (accessRes.provisionedClients.length > 0 || accessRes.installedSkills.length > 0) {
          console.log(
            `[hi0-hub] external agent access active at ${accessRes.endpoint} (clients=${accessRes.provisionedClients.join(',') || 'none'}, skills=${accessRes.installedSkills.length})`,
          );
        }
      } else {
        console.log('[hi0-hub] external agent access disabled by user preference; skipping host sync');
      }
    } catch (err) {
      console.warn('[hi0-hub] external agent auto-provisioning skipped:', (err as Error).message);
    }
  }

  // Only auto-start runtime bootstrap when this workspace has already completed first-run setup.
  // On a brand-new install, keep bootstrap in 'idle' so no ~520MB download begins until the user
  // explicitly confirms inside the full-screen Hi0 Computer onboarding screen.
  if (bootstrap) {
    if (initialSpace.initialized || process.env.HI0_AUTO_BOOTSTRAP === '1') {
      void cftInstaller?.ensureInstalled().catch((err) => {
        console.warn('[hi0-hub] Chrome for Testing warmup warning:', (err as Error).message);
      });
      bootstrap
        .start()
        .then((snap) => {
          console.log(
            `[hi0-hub] bootstrap phase=${snap.phase} image=${snap.image} ready=${snap.ready}${snap.error ? ` error=${snap.error}` : ''}`,
          );
        })
        .catch((err) => {
          console.error(`[hi0-hub] bootstrap error: ${(err as Error).message}`);
        });
    } else {
      console.log('[hi0-hub] awaiting first-run onboarding confirmation before runtime bootstrap');
    }
  }

  const shutdown = createCliShutdownHandler({
    close: () => hub.close(),
  });
  activeShutdown = shutdown;
  process.on('SIGINT', () => void shutdown(0));
  process.on('SIGTERM', () => void shutdown(0));

  // When launched by Hi0.app with a stdin watchdog pipe, exit automatically if the parent dies (e.g. SIGKILL)
  if (process.env.HI0_PARENT_STDIN_WATCH === '1') {
    process.stdin.resume();
    process.stdin.on('end', () => void shutdown(0));
    process.stdin.on('close', () => void shutdown(0));
  }
}

main().catch((err) => {
  console.error('[hi0-hub] fatal:', err);
  process.exit(1);
});
