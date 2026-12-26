import { DEFAULT_HI0_HUB_PORT } from '@hi0/protocol';
import { findAvailableLocalPort } from './port-utils.js';
import type { HubServerOptions } from './server.js';
import { createHubServer } from './server.js';

export interface StartupMappedPortDriver {
  displayPort: number;
  launcherPort: number;
  audioPort: number;
  inspectRunningMappedPorts(): Promise<{
    displayPort: number;
    launcherPort: number;
    audioPort?: number;
  } | null>;
  getCachedVmRunning?(): boolean | undefined;
  setMappedPorts(displayPort: number, launcherPort: number, audioPort?: number): void;
}

interface ResolvedStartupMappedPorts {
  displayPort: number;
  launcherPort: number;
  audioPort: number;
  running: boolean;
  autoAssigned: boolean;
}

interface ResolveStartupMappedPortsOptions {
  vm: StartupMappedPortDriver;
  hubPort: number;
  preferredDisplayPort: number;
  preferredLauncherPort: number;
  preferredAudioPort: number;
  findPort?: typeof findAvailableLocalPort;
}

/**
 * Inspect whether a guest VM is already running with mapped ports, or concurrently
 * allocate distinct fallback host ports for display, launcher, and audio.
 */
export async function resolveStartupMappedPorts(
  options: ResolveStartupMappedPortsOptions,
): Promise<ResolvedStartupMappedPorts> {
  const {
    vm,
    hubPort,
    preferredDisplayPort,
    preferredLauncherPort,
    preferredAudioPort,
  } = options;
  const pickPort = options.findPort ?? findAvailableLocalPort;

  const livePorts = await vm.inspectRunningMappedPorts().catch(() => null);
  if (livePorts) {
    const resolvedAudioPort =
      livePorts.audioPort ??
      (await pickPort(preferredAudioPort, {
        exclude: new Set<number>([hubPort, livePorts.displayPort, livePorts.launcherPort]),
      }));
    return {
      displayPort: livePorts.displayPort,
      launcherPort: livePorts.launcherPort,
      audioPort: resolvedAudioPort,
      running: true,
      autoAssigned: false,
    };
  }

  const running = vm.getCachedVmRunning?.() ?? false;
  const launcherExclude = new Set<number>([hubPort]);
  if (preferredLauncherPort !== preferredDisplayPort) {
    launcherExclude.add(preferredDisplayPort);
  }
  const audioExclude = new Set<number>([hubPort]);
  if (preferredAudioPort !== preferredDisplayPort) {
    audioExclude.add(preferredDisplayPort);
  }
  if (preferredAudioPort !== preferredLauncherPort) {
    audioExclude.add(preferredLauncherPort);
  }

  let [displayPort, launcherPort, audioPort] = await Promise.all([
    pickPort(preferredDisplayPort, { exclude: new Set<number>([hubPort]) }),
    pickPort(preferredLauncherPort, { exclude: launcherExclude }),
    pickPort(preferredAudioPort, { exclude: audioExclude }),
  ]);

  if (launcherPort === displayPort) {
    launcherPort = await pickPort(preferredLauncherPort, {
      exclude: new Set<number>([hubPort, displayPort]),
    });
  }
  if (audioPort === displayPort || audioPort === launcherPort) {
    audioPort = await pickPort(preferredAudioPort, {
      exclude: new Set<number>([hubPort, displayPort, launcherPort]),
    });
  }

  return {
    displayPort,
    launcherPort,
    audioPort,
    running,
    autoAssigned:
      displayPort !== preferredDisplayPort ||
      launcherPort !== preferredLauncherPort ||
      audioPort !== preferredAudioPort,
  };
}

interface StartupBootstrapLike {
  start(): Promise<{ phase: string; image: string; ready: boolean; error?: string | null }>;
}

interface StartupCftInstallerLike {
  ensureInstalled(): Promise<unknown>;
}

interface StartHubWithDeferredPortsOptions {
  cloudLocal: boolean;
  port: number;
  preferredDisplayPort: number;
  preferredLauncherPort: number;
  preferredAudioPort: number;
  vm: StartupMappedPortDriver;
  hubOptions: Omit<HubServerOptions, 'beforeBootstrapStart' | 'initialVmRunning'>;
  bootstrap?: StartupBootstrapLike;
  cftInstaller?: StartupCftInstallerLike;
  shouldAutoBootstrap: boolean;
  disableMcpAutosync?: boolean;
  createHubServerImpl?: typeof createHubServer;
  findPort?: typeof findAvailableLocalPort;
  log?: (msg: string) => void;
  warn?: (msg: string) => void;
  error?: (msg: string) => void;
}

interface StartedHubOrchestration {
  hub: Awaited<ReturnType<typeof createHubServer>>;
  mappedPortsReady: Promise<ResolvedStartupMappedPorts | null>;
  externalSyncDone: Promise<void>;
  cancelPendingExternalSync: () => void;
}

/**
 * Bind and initialize the Hub HTTP server without blocking on `vm.inspectRunningMappedPorts()`,
 * run port resolution concurrently, apply resolved ports to `vm`, `displayMux`, and `audioMux`
 * before `bootstrap.start()`, and run `hub.syncExternalAgentAccess()` asynchronously after
 * `bootstrap.start()` has begun.
 */
export async function startHubWithDeferredPorts(
  options: StartHubWithDeferredPortsOptions,
): Promise<StartedHubOrchestration> {
  const log = options.log ?? ((msg: string) => console.log(msg));
  const warn = options.warn ?? ((msg: string) => console.warn(msg));
  const error = options.error ?? ((msg: string) => console.error(msg));
  const createServerFn = options.createHubServerImpl ?? createHubServer;

  let resolvePortsApplied!: (ports: ResolvedStartupMappedPorts | null) => void;
  const mappedPortsReady = new Promise<ResolvedStartupMappedPorts | null>((resolveReady) => {
    resolvePortsApplied = resolveReady;
  });

  const mappedPortsPromise: Promise<ResolvedStartupMappedPorts | null> = options.cloudLocal
    ? Promise.resolve(null)
    : resolveStartupMappedPorts({
        vm: options.vm,
        hubPort: options.port,
        preferredDisplayPort: options.preferredDisplayPort,
        preferredLauncherPort: options.preferredLauncherPort,
        preferredAudioPort: options.preferredAudioPort,
        findPort: options.findPort,
      });

  let hub: Awaited<ReturnType<typeof createHubServer>>;
  try {
    hub = await createServerFn({
      ...options.hubOptions,
      initialVmRunning: options.cloudLocal ? undefined : false,
      beforeBootstrapStart: async () => {
        await mappedPortsReady;
      },
    });
  } catch (err) {
    resolvePortsApplied(null);
    throw err;
  }

  log(`[hi0-hub] listening on ${hub.url}${options.cloudLocal ? ' (cloud-local)' : ''}`);

  let resolvedPorts: ResolvedStartupMappedPorts | null = null;
  if (!options.cloudLocal) {
    resolvedPorts = await mappedPortsPromise;
    if (resolvedPorts) {
      options.vm.setMappedPorts(
        resolvedPorts.displayPort,
        resolvedPorts.launcherPort,
        resolvedPorts.audioPort,
      );
      hub.setUpstreamDisplayWsUrl(`ws://127.0.0.1:${resolvedPorts.displayPort}/ws`);
      hub.setUpstreamAudioWsUrl(`ws://127.0.0.1:${resolvedPorts.audioPort}/ws`);
      if (resolvedPorts.autoAssigned) {
        log(
          `[hi0-hub] host VM ports auto-assigned display=${resolvedPorts.displayPort} launcher=${resolvedPorts.launcherPort} audio=${resolvedPorts.audioPort}`,
        );
      }
    }
  }
  resolvePortsApplied(resolvedPorts);

  if (options.bootstrap) {
    if (options.shouldAutoBootstrap) {
      void options.cftInstaller?.ensureInstalled().catch((err) => {
        warn(`[hi0-hub] Chrome for Testing warmup warning: ${(err as Error).message}`);
      });
      options.bootstrap
        .start()
        .then((snap) => {
          log(
            `[hi0-hub] bootstrap phase=${snap.phase} image=${snap.image} ready=${snap.ready}${snap.error ? ` error=${snap.error}` : ''}`,
          );
        })
        .catch((err) => {
          error(`[hi0-hub] bootstrap error: ${(err as Error).message}`);
        });
    } else {
      log('[hi0-hub] awaiting first-run onboarding confirmation before runtime bootstrap');
    }
  }

  let syncTimer: ReturnType<typeof setImmediate> | null = null;
  let resolveExternalSync!: () => void;
  const externalSyncDone = new Promise<void>((resolveDone) => {
    resolveExternalSync = resolveDone;
  });

  const shouldSyncExternal =
    !options.cloudLocal &&
    !options.disableMcpAutosync &&
    options.port === DEFAULT_HI0_HUB_PORT;

  if (shouldSyncExternal) {
    syncTimer = setImmediate(() => {
      syncTimer = null;
      try {
        const accessRes = hub.syncExternalAgentAccess();
        if (accessRes.enabled) {
          if (accessRes.provisionedClients.length > 0 || accessRes.installedSkills.length > 0) {
            log(
              `[hi0-hub] external agent access active at ${accessRes.endpoint} (clients=${accessRes.provisionedClients.join(',') || 'none'}, skills=${accessRes.installedSkills.length})`,
            );
          }
        } else {
          log('[hi0-hub] external agent access disabled by user preference; skipping host sync');
        }
      } catch (err) {
        warn(`[hi0-hub] external agent auto-provisioning skipped: ${(err as Error).message}`);
      } finally {
        resolveExternalSync();
      }
    });
  } else {
    resolveExternalSync();
  }

  const cancelPendingExternalSync = () => {
    if (syncTimer !== null) {
      clearImmediate(syncTimer);
      syncTimer = null;
      resolveExternalSync();
    }
  };

  return {
    hub,
    mappedPortsReady,
    externalSyncDone,
    cancelPendingExternalSync,
  };
}
