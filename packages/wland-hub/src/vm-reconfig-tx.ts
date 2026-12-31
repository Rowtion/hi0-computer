import { randomBytes } from 'node:crypto';
import type { RuntimeBootstrapManager } from './runtime-bootstrap.js';
import {
  validateAndPrepareSpaceDir,
  type SpaceConfigManager,
  type SpaceState,
} from './space-config.js';

export interface VmReconfigurationResult {
  changed: boolean;
  recreated: boolean;
}

export interface VmReconfigurationOptions {
  /**
   * When true, holds the serialized lifecycle lock and returns a transaction
   * handle whose `commit()` finalizes the replacement slot (and retires the
   * previous slot) or whose `rollback()` restores the previous slot and config.
   */
  staged?: boolean;
}

export interface VmReconfigurationTransaction extends VmReconfigurationResult {
  commit: () => Promise<void>;
  rollback: () => Promise<void>;
}

export interface StagedGuestReconfiguration {
  commit: () => Promise<void>;
  rollback: () => Promise<void>;
}

export async function stageFallbackReconfiguration(
  recreate: () => Promise<{ vmRunning: boolean; waylandReady: boolean }>,
  restoreConfig: () => void,
  rollbackRestart: () => Promise<void>,
): Promise<StagedGuestReconfiguration> {
  try {
    const status = await recreate();
    if (!status.vmRunning || !status.waylandReady) {
      throw new Error('Replacement guest failed to reach Wayland readiness');
    }
  } catch (err) {
    restoreConfig();
    await rollbackRestart();
    throw err;
  }
  let finalized = false;
  return {
    commit: async () => {
      finalized = true;
    },
    rollback: async () => {
      if (finalized) return;
      finalized = true;
      restoreConfig();
      await rollbackRestart();
    },
  };
}

export async function stageMountReconfiguration(params: {
  changed: boolean;
  prepareHost?: () => void;
  restoreConfig: () => void;
  invalidateProbeCache: () => void;
  isVmRunning: () => Promise<boolean>;
  stageRecreate: (restoreConfig: () => void) => Promise<StagedGuestReconfiguration>;
  removeStoppedGuest: () => Promise<void>;
}): Promise<{
  result: VmReconfigurationResult;
  commitUnlocked: () => Promise<void>;
  rollbackUnlocked: () => Promise<void>;
}> {
  try {
    params.prepareHost?.();
    if (!params.changed) {
      return {
        result: { changed: false, recreated: false },
        commitUnlocked: async () => {},
        rollbackUnlocked: async () => {},
      };
    }
    params.invalidateProbeCache();
    const running = await params.isVmRunning();
    if (running) {
      const staged = await params.stageRecreate(params.restoreConfig);
      return {
        result: { changed: true, recreated: true },
        commitUnlocked: () => staged.commit(),
        rollbackUnlocked: () => staged.rollback(),
      };
    }
    return {
      result: { changed: true, recreated: false },
      commitUnlocked: async () => {
        try {
          await params.removeStoppedGuest();
        } catch (err) {
          params.restoreConfig();
          params.invalidateProbeCache();
          throw err;
        }
      },
      rollbackUnlocked: async () => {
        params.restoreConfig();
        params.invalidateProbeCache();
      },
    };
  } catch (err) {
    params.restoreConfig();
    params.invalidateProbeCache();
    throw err;
  }
}

function isVmReconfigurationTransaction(
  value: unknown,
): value is VmReconfigurationTransaction {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    typeof (value as VmReconfigurationTransaction).commit === 'function' &&
    typeof (value as VmReconfigurationTransaction).rollback === 'function'
  );
}

export async function runStagedReconfiguration(
  runSerialized: <R>(task: () => Promise<R>) => Promise<R>,
  stageUnlocked: () => Promise<{
    result: VmReconfigurationResult;
    commitUnlocked: () => Promise<void>;
    rollbackUnlocked: () => Promise<void>;
  }>,
  staged: boolean,
): Promise<VmReconfigurationResult | VmReconfigurationTransaction> {
  if (!staged) {
    return runSerialized(async () => {
      const handle = await stageUnlocked();
      try {
        await handle.commitUnlocked();
      } catch (err) {
        await handle.rollbackUnlocked().catch(() => {});
        throw err;
      }
      return handle.result;
    });
  }

  return new Promise<VmReconfigurationTransaction>((resolveStage, rejectStage) => {
    void runSerialized(async () => {
      let releaseLock!: () => void;
      const lockReleased = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });

      let handle: {
        result: VmReconfigurationResult;
        commitUnlocked: () => Promise<void>;
        rollbackUnlocked: () => Promise<void>;
      };
      try {
        handle = await stageUnlocked();
      } catch (err) {
        rejectStage(err);
        return;
      }

      if (!handle.result.changed) {
        resolveStage({
          ...handle.result,
          commit: async () => {},
          rollback: async () => {},
        });
        return;
      }

      let finalizePromise: Promise<void> | null = null;
      const finalize = (action: () => Promise<void>): Promise<void> => {
        if (finalizePromise) return finalizePromise;
        finalizePromise = (async () => {
          try {
            await action();
          } finally {
            releaseLock();
          }
        })();
        return finalizePromise;
      };

      resolveStage({
        ...handle.result,
        commit: () => finalize(handle.commitUnlocked),
        rollback: () => finalize(handle.rollbackUnlocked),
      });

      await lockReleased;
    });
  });
}

export interface OciSlotSwapContext {
  localMode: boolean;
  vmName: string;
  stopCommandArgs: readonly string[];
  removeCommandArgs: readonly string[];
  getAppliedQuota: () => { cpus: number; memory: string };
  setAppliedQuota: (cpus: number, memory: string) => void;
  getDesiredQuota: () => { cpus: number; memory: string };
  invalidateForLifecycleChange: () => void;
  resetShellPromptApplied: () => void;
  ensureHostDirs: () => void;
  ensureSystemStarted: () => Promise<void>;
  inspectContainerStateUncached: () => Promise<{ exists: boolean; running: boolean }>;
  getActiveContainerName: () => string;
  setActiveContainerName: (name: string | null, opts?: { persist?: boolean }) => void;
  readPersistedFingerprint: () => string | null;
  writePersistedFingerprint: (fp: string) => void;
  clearPersistedFingerprint: () => void;
  computeFingerprint: () => string;
  invalidateContainerStateCache: () => void;
  invalidateStatusAndProbeCache: () => void;
  rotateLauncherToken: () => void;
  writeLauncherSecretFile: () => void;
  cleanupLauncherSecretFile: () => void;
  refreshEgressProxyEndpoint: () => Promise<unknown>;
  buildContainerRunArgs: (imageOverride: string | undefined, containerNameOverride: string) => string[];
  execContainerCli: (args: string[], timeoutMs?: number) => Promise<string>;
  waitForGuestReadyUnlocked: () => Promise<{ vmRunning: boolean; waylandReady: boolean }>;
  pruneStartupOrphansUnlocked: () => Promise<void>;
}

export interface OciSlotSwapOptions {
  restoreConfig?: () => void;
  imageOverride?: {
    nextImageRef: string;
    prevOverride: string | null;
    setRawImageOverride: (ref: string | null) => void;
    persistImageOverride: (ref: string | null) => void;
  };
  prepareLifecycle?: boolean;
  waitForReady?: boolean;
}

export async function stageOciSlotSwap(
  ctx: OciSlotSwapContext,
  options: OciSlotSwapOptions = {},
): Promise<StagedGuestReconfiguration & { commitSync: () => void }> {
  const prepareLifecycle = options.prepareLifecycle !== false;
  const waitForReady = options.waitForReady !== false;

  if (prepareLifecycle) {
    if (ctx.localMode) {
      throw new Error('Container restart is disabled in cloud local mode');
    }
    ctx.invalidateForLifecycleChange();
    ctx.resetShellPromptApplied();
    ctx.ensureHostDirs();
    await ctx.ensureSystemStarted();
  }

  const currentState = await ctx.inspectContainerStateUncached();
  const wasRunning = currentState.running;
  const hadPrevContainer = currentState.exists;
  const prevSlotName = ctx.getActiveContainerName();
  const prevFingerprint = ctx.readPersistedFingerprint();
  const prevQuota = ctx.getAppliedQuota();
  const token = `${Date.now()}-${randomBytes(4).toString('hex')}`;
  const nextSlotName = `${ctx.vmName}-slot-${token}`;

  let finalized = false;
  let nextSlotAttempted = false;

  const performRollback = async (): Promise<void> => {
    if (finalized) return;
    finalized = true;
    options.restoreConfig?.();
    if (options.imageOverride) {
      options.imageOverride.persistImageOverride(options.imageOverride.prevOverride);
    }
    if (prepareLifecycle) {
      ctx.setAppliedQuota(prevQuota.cpus, prevQuota.memory);
      ctx.invalidateForLifecycleChange();
    }
    ctx.cleanupLauncherSecretFile();
    ctx.invalidateContainerStateCache();

    if (nextSlotAttempted) {
      if (waitForReady) {
        try {
          await ctx.execContainerCli([...ctx.stopCommandArgs, nextSlotName], 15_000);
        } catch {
          // Best-effort stop of failed/rolled-back replacement slot
        }
      }
      try {
        await ctx.execContainerCli([...ctx.removeCommandArgs, nextSlotName], 15_000);
      } catch {
        // Best-effort removal of failed/rolled-back replacement slot
      }
    }

    ctx.setActiveContainerName(prevSlotName, { persist: true });
    if (prevFingerprint) {
      ctx.writePersistedFingerprint(prevFingerprint);
    } else {
      ctx.clearPersistedFingerprint();
    }
    ctx.invalidateContainerStateCache();

    if (hadPrevContainer && wasRunning) {
      ctx.rotateLauncherToken();
      ctx.writeLauncherSecretFile();
      try {
        await ctx.execContainerCli(['start', prevSlotName], 60_000);
        ctx.invalidateContainerStateCache();
        if (waitForReady) {
          ctx.resetShellPromptApplied();
          await ctx.waitForGuestReadyUnlocked();
        }
      } catch {
        ctx.cleanupLauncherSecretFile();
        ctx.invalidateContainerStateCache();
        ctx.invalidateStatusAndProbeCache();
      }
    } else if (prepareLifecycle) {
      ctx.invalidateStatusAndProbeCache();
    }
  };

  let createdFingerprint = '';
  try {
    // Stop (without deleting) the previous container slot so the replacement slot can bind ports cleanly.
    if (hadPrevContainer && wasRunning) {
      try {
        await ctx.execContainerCli([...ctx.stopCommandArgs, prevSlotName], 20_000);
      } catch {
        // Proceed even if previous slot was already stopped
      }
    }
    ctx.invalidateContainerStateCache();
    ctx.rotateLauncherToken();
    ctx.writeLauncherSecretFile();
    await ctx.refreshEgressProxyEndpoint();
    if (options.imageOverride) {
      options.imageOverride.setRawImageOverride(options.imageOverride.nextImageRef);
    }
    createdFingerprint = ctx.computeFingerprint();
    const runArgs = ctx.buildContainerRunArgs(options.imageOverride?.nextImageRef, nextSlotName);
    ctx.setActiveContainerName(nextSlotName, { persist: false });
    nextSlotAttempted = true;
    await ctx.execContainerCli(runArgs, 60_000);
    ctx.invalidateContainerStateCache();

    if (waitForReady) {
      const desiredQuota = ctx.getDesiredQuota();
      ctx.setAppliedQuota(desiredQuota.cpus, desiredQuota.memory);
      const status = await ctx.waitForGuestReadyUnlocked();
      if (!status.vmRunning || !status.waylandReady) {
        throw new Error('Replacement container failed to reach Wayland readiness');
      }
    }
  } catch (err) {
    await performRollback();
    throw err;
  }

  const persistCommittedState = () => {
    ctx.setActiveContainerName(nextSlotName, { persist: true });
    if (options.imageOverride) {
      options.imageOverride.persistImageOverride(options.imageOverride.nextImageRef);
    }
    ctx.writePersistedFingerprint(createdFingerprint);
  };

  return {
    commitSync: () => {
      if (finalized) return;
      persistCommittedState();
    },
    commit: async () => {
      if (finalized) return;
      finalized = true;
      persistCommittedState();
      if (
        hadPrevContainer &&
        prevSlotName !== nextSlotName &&
        prevSlotName !== ctx.getActiveContainerName()
      ) {
        try {
          await ctx.execContainerCli([...ctx.removeCommandArgs, prevSlotName], 15_000);
        } catch {
          // Best-effort removal of retired container slot
        }
      }
      if (prepareLifecycle) {
        await ctx.pruneStartupOrphansUnlocked().catch(() => {});
      }
    },
    rollback: async () => {
      await performRollback();
    },
  };
}

export async function reconcileHubVmStatus(
  vm?: {
    status: () => Promise<{
      vmRunning: boolean;
      waylandReady: boolean;
      lifecycleState?: string;
    }>;
  },
  bootstrap?: Pick<RuntimeBootstrapManager, 'reconcileVmStatus'>,
): Promise<void> {
  if (!vm || !bootstrap?.reconcileVmStatus) return;
  const latestVm = await vm.status().catch(() => null);
  if (latestVm) {
    bootstrap.reconcileVmStatus(latestVm);
  }
}

export async function executeCoordinatedSpaceSelect(params: {
  requestedDir: string;
  currentSpaceState: SpaceState;
  spaceConfig: SpaceConfigManager | null;
  setCurrentSpaceState: (next: SpaceState) => void;
  onSpaceSelected: (spaceDir: string) => Promise<void> | void;
  vm?: {
    setWorkspaceDir?: (
      dir: string,
      options?: VmReconfigurationOptions,
    ) => Promise<VmReconfigurationResult | VmReconfigurationTransaction | void>;
    status: () => Promise<{
      vmRunning: boolean;
      waylandReady: boolean;
      lifecycleState?: string;
    }>;
  };
  bootstrap?: Pick<RuntimeBootstrapManager, 'setVmReconfiguring' | 'reconcileVmStatus'>;
}): Promise<SpaceState> {
  const prevState: SpaceState = {
    ...params.currentSpaceState,
    linkedFolders: params.currentSpaceState.linkedFolders.map((f) => ({ ...f })),
  };
  const resolved = validateAndPrepareSpaceDir(params.requestedDir);

  let vmReconfiguringSet = false;
  let vmAttempted = false;
  let vmTx: VmReconfigurationTransaction | null = null;
  let vmLegacyMutated = false;
  let spaceConfigMutated = false;
  let hubStateMutated = false;

  try {
    if (params.vm?.setWorkspaceDir && prevState.spaceDir !== resolved) {
      params.bootstrap?.setVmReconfiguring?.(true);
      vmReconfiguringSet = true;
      vmAttempted = true;
      const vmRes = await params.vm.setWorkspaceDir(resolved, { staged: true });
      if (isVmReconfigurationTransaction(vmRes)) {
        vmTx = vmRes;
      } else {
        vmLegacyMutated = true;
      }
    }

    let nextState: SpaceState;
    if (params.spaceConfig) {
      const selected = params.spaceConfig.selectSpace(resolved);
      spaceConfigMutated = true;
      nextState = {
        initialized: selected.initialized,
        spaceDir: selected.spaceDir,
        defaultSpaceDir: selected.defaultSpaceDir,
        linkedFolders: selected.linkedFolders ?? [],
      };
    } else {
      nextState = {
        initialized: true,
        spaceDir: resolved,
        defaultSpaceDir: prevState.defaultSpaceDir || resolved,
        linkedFolders: prevState.linkedFolders ?? [],
      };
    }

    params.setCurrentSpaceState(nextState);
    hubStateMutated = true;
    await Promise.resolve(params.onSpaceSelected(nextState.spaceDir));

    if (vmTx) {
      await vmTx.commit();
      vmTx = null;
    }

    if (vmReconfiguringSet) {
      params.bootstrap?.setVmReconfiguring?.(false);
      vmReconfiguringSet = false;
    }
    if (vmAttempted) {
      await reconcileHubVmStatus(params.vm, params.bootstrap);
    }

    return nextState;
  } catch (err) {
    if (vmTx) {
      await vmTx.rollback().catch(() => {});
      vmTx = null;
    } else if (vmLegacyMutated && params.vm?.setWorkspaceDir) {
      await params.vm.setWorkspaceDir(prevState.spaceDir).catch(() => {});
    }

    if (spaceConfigMutated && params.spaceConfig) {
      try {
        const restored = params.spaceConfig.restoreState(prevState);
        params.setCurrentSpaceState(restored);
      } catch {
        if (hubStateMutated) {
          params.setCurrentSpaceState(prevState);
        }
      }
    } else if (hubStateMutated) {
      params.setCurrentSpaceState(prevState);
    }

    if (vmReconfiguringSet) {
      params.bootstrap?.setVmReconfiguring?.(false);
      vmReconfiguringSet = false;
    }
    await reconcileHubVmStatus(params.vm, params.bootstrap);
    throw err;
  }
}
