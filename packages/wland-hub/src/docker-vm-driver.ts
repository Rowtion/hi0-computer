import { spawn, type ChildProcess } from 'node:child_process';
import { createReadStream, existsSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { execHostCommand, getDefaultGuestArch, killProcessTree } from './platform.js';
import {
  BaseOciContainerVmDriver,
  createZstdDecompressorStream,
  detectArchiveCompression,
  extractContainerCliErrorText,
  isContainerNotFoundError,
  VmLifecycleError,
  type OciContainerProbeResult,
  type RuntimeSnapshotRestoreTransaction,
  type VmDriverOptions,
  type VmSnapshotArtifactType,
  type VmSnapshotInfo,
} from './vm-driver.js';

function isContainerAlreadyPausedError(err: unknown): boolean {
  const text = extractContainerCliErrorText(err);
  return /\balready paused\b/i.test(text);
}

function isContainerNotRunningError(err: unknown): boolean {
  const text = extractContainerCliErrorText(err);
  return /\b(?:is not running|not running|can only pause running containers)\b/i.test(text);
}

function isPauseUnsupportedError(err: unknown): boolean {
  const text = extractContainerCliErrorText(err);
  return (
    /\b(?:freezer|cgroup\.freeze|cgroups?\s*v1|cgroups?\s*v2)\b/i.test(text) ||
    /\b(?:not supported|unsupported|cannot pause|unable to (?:pause|freeze)|freeze.*(?:failed|denied|permitted)|pause.*not supported)\b/i.test(
      text,
    )
  );
}

export type DockerExecFn = (
  args: string[],
  timeoutMs?: number,
  signal?: AbortSignal,
) => Promise<string>;

export interface DockerVmDriverOptions extends VmDriverOptions {
  /** CLI binary name: 'docker' (default) or 'podman'. */
  cliBin?: 'docker' | 'podman';
  /** Optional runner override for unit testing. */
  execCli?: DockerExecFn;
  /** Optional spawn override for unit testing streaming image loads. */
  spawnCli?: (args: string[], env: NodeJS.ProcessEnv) => ChildProcess;
  /** Optional timeout override (in ms) for streaming image loads. */
  imageLoadTimeoutMs?: number;
}

/**
 * Cross-platform Docker / Podman OCI container driver.
 * Used as optional fallback backend on Windows (e.g., corporate machines with Docker Desktop/Podman
 * or CI runners) and primary container driver on Linux hosts.
 */
export class DockerVmDriver extends BaseOciContainerVmDriver {
  readonly runtime: 'docker' | 'podman';
  readonly cliBin: 'docker' | 'podman';
  readonly supportsGzipArchive = true as const;
  readonly supportsZstdArchive = true as const;
  protected readonly stopCommandArgs = ['stop', '-t', '5'] as const;
  protected readonly removeCommandArgs = ['rm', '-f'] as const;
  private readonly execCliFn: DockerExecFn;
  private readonly spawnCliFn: (args: string[], env: NodeJS.ProcessEnv) => ChildProcess;
  private readonly imageLoadTimeoutMs: number;
  private nativePauseUnsupported = false;

  constructor(options: DockerVmDriverOptions = {}) {
    super({
      ...options,
      guestArch: options.guestArch ?? getDefaultGuestArch(),
    });
    this.cliBin = options.cliBin ?? 'docker';
    this.runtime = this.cliBin;
    this.imageLoadTimeoutMs =
      typeof options.imageLoadTimeoutMs === 'number' && options.imageLoadTimeoutMs > 0
        ? options.imageLoadTimeoutMs
        : 300_000;
    this.execCliFn =
      options.execCli ??
      (async (args, timeoutMs = 60_000, signal) => {
        const { stdout } = await execHostCommand(this.cliBin, args, {
          env: this.env(),
          timeout: timeoutMs,
          maxBuffer: 4 * 1024 * 1024,
          windowsHide: true,
          signal,
        });
        return stdout;
      });
    this.spawnCliFn =
      options.spawnCli ??
      ((args, env) =>
        spawn(this.cliBin, args, {
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        }));
  }

  protected getContainerCliBin(): string {
    return this.cliBin;
  }

  protected execContainerCli(args: string[], timeoutMs?: number): Promise<string> {
    return this.execCliFn(args, timeoutMs);
  }

  protected getContainerEnvArgs(): string[] {
    return this.buildSharedContainerEnvArgs({ defaultChromiumLodpi: 'auto' });
  }

  protected getEffectiveLinkedFolders(): Array<{
    mountName: string;
    hostPath: string;
    readOnly: boolean;
  }> {
    const result: Array<{ mountName: string; hostPath: string; readOnly: boolean }> = [];
    for (const folder of this.linkedFolders) {
      if (!folder.hostPath || !folder.mountName || !existsSync(folder.hostPath)) continue;
      result.push({
        mountName: folder.mountName,
        hostPath: folder.hostPath,
        readOnly: Boolean(folder.readOnly),
      });
    }
    return result;
  }

  buildContainerRunArgs(imageOverride?: string): string[] {
    const args = [
      'run',
      '-d',
      '--name',
      this.vmName,
      '--cap-add',
      'NET_ADMIN',
      '--cpus',
      String(this.cpus),
      '--memory',
      this.memory,
      '--shm-size',
      this.shmSize,
      '-p',
      `127.0.0.1:${this.displayPort}:48080`,
      '-p',
      `127.0.0.1:${this.launcherPort}:48081`,
      '-p',
      `127.0.0.1:${this.audioPort}:48082`,
      '-v',
      `${this.workspaceDir}:/workspace`,
      '-v',
      `${this.appsDir}:/opt/hi0-apps`,
      '-v',
      `${this.userStateDir}:/var/lib/hi0-state`,
      ...this.getContainerEnvArgs(),
    ];
    if (this.launcherToken) {
      args.push('-v', `${this.getLauncherSecretDirPath()}:/run/hi0-launcher-secrets:ro`);
    }

    for (const folder of this.getEffectiveLinkedFolders()) {
      args.push(
        '-v',
        `${folder.hostPath}:/projects/${folder.mountName}${folder.readOnly ? ':ro' : ''}`,
      );
    }

    args.push(imageOverride ?? this.activeImageOverride ?? this.image);
    return args;
  }

  protected async createRuntimeSnapshotUnlocked(
    snapshotId: string,
    _snapshotDir: string,
  ): Promise<{ artifactType: VmSnapshotArtifactType; artifactRef: string; runtimeBytes: number }> {
    const imageRef = `hi0-snapshot:${snapshotId.toLowerCase()}`;
    await this.execCliFn(['commit', this.vmName, imageRef], 180_000);
    let runtimeBytes = 0;
    try {
      const sizeOut = await this.execCliFn(
        ['image', 'inspect', '--format', '{{.Size}}', imageRef],
        10_000,
      );
      const parsed = Number.parseInt(sizeOut.trim(), 10);
      if (Number.isFinite(parsed) && parsed > 0) {
        runtimeBytes = parsed;
      }
    } catch {
      runtimeBytes = 0;
    }
    return {
      artifactType: 'oci-image',
      artifactRef: imageRef,
      runtimeBytes,
    };
  }

  protected async restoreRuntimeSnapshotUnlocked(
    manifest: VmSnapshotInfo,
    _snapshotDir: string,
  ): Promise<RuntimeSnapshotRestoreTransaction> {
    const imagePresent = await this.hasImage(manifest.artifactRef);
    if (!imagePresent) {
      throw new VmLifecycleError(
        `Checkpoint image "${manifest.artifactRef}" not found`,
        'SNAPSHOT_IMAGE_MISSING',
        404,
      );
    }

    const currentState = await this.inspectContainerState({ bypassCache: true });
    const wasRunning = currentState.running;
    const rollbackName = `${this.vmName}-rollback-${Date.now()}`;
    let renamedForRollback = false;

    if (currentState.exists) {
      if (currentState.paused) {
        try {
          await this.execCliFn(['unpause', this.vmName], 15_000);
        } catch {
          // Best-effort unpause before stopping for rollback rename
        }
      }
      try {
        await this.execCliFn([...this.stopCommandArgs, this.vmName], 20_000);
      } catch {
        // Ignore if already stopped
      }
      await this.execCliFn(['rename', this.vmName, rollbackName], 15_000);
      renamedForRollback = true;
    }

    this.invalidateContainerStateCache();
    this.rotateLauncherToken();
    this.writeLauncherSecretFile();
    const createdFingerprint = this.computeContainerConfigFingerprint();

    const prevOverride = this.activeImageOverride;
    this.activeImageOverride = manifest.artifactRef;

    let finalized = false;
    const performRollback = async (): Promise<void> => {
      if (finalized) return;
      finalized = true;
      this.activeImageOverride = prevOverride;
      this.cleanupLauncherSecretFile();
      this.clearPersistedContainerConfigFingerprint();
      this.invalidateContainerStateCache();
      try {
        await this.execCliFn([...this.removeCommandArgs, this.vmName], 15_000);
      } catch {
        // Ignore cleanup of partial/failed restored container
      }
      if (renamedForRollback) {
        try {
          await this.execCliFn(['rename', rollbackName, this.vmName], 15_000);
        } catch {
          // Best-effort rollback rename
        }
        if (wasRunning) {
          this.rotateLauncherToken();
          this.writeLauncherSecretFile();
          try {
            await this.execCliFn(['start', this.vmName], 60_000);
          } catch {
            this.cleanupLauncherSecretFile();
            // Best-effort restart of previous container
          }
        }
        this.invalidateContainerStateCache();
      }
    };

    try {
      await this.execCliFn(this.buildContainerRunArgs(manifest.artifactRef), 60_000);
      this.writePersistedContainerConfigFingerprint(createdFingerprint);
      this.invalidateContainerStateCache();
    } catch (err) {
      await performRollback();
      throw err;
    }

    return {
      commit: async () => {
        if (finalized) return;
        finalized = true;
        if (renamedForRollback) {
          try {
            await this.execCliFn([...this.removeCommandArgs, rollbackName], 15_000);
          } catch {
            // Best-effort cleanup of retired rollback container
          }
        }
      },
      rollback: async () => {
        await performRollback();
      },
    };
  }

  protected async listManagedSnapshotImagesUnlocked(): Promise<string[]> {
    const out = await this.execCliFn(['images', '--format', '{{.Repository}}:{{.Tag}}'], 10_000);
    const refs = new Set<string>();
    for (const line of out.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const normalized = trimmed.replace(/^localhost\//i, '').toLowerCase();
      if (normalized.startsWith('hi0-snapshot:') || normalized.startsWith('hi0-rollback:')) {
        refs.add(trimmed);
      }
    }
    return Array.from(refs);
  }

  protected async removeSnapshotImageUnlocked(imageRef: string): Promise<void> {
    const normalizedRef = imageRef.replace(/^localhost\//i, '').toLowerCase();
    const normalizedActive = this.activeImageOverride?.replace(/^localhost\//i, '').toLowerCase();
    if (normalizedActive && normalizedActive === normalizedRef) {
      return;
    }
    const rmArgs =
      this.cliBin === 'podman' ? ['image', 'rm', imageRef] : ['image', 'rm', '-f', imageRef];
    await this.execCliFn(rmArgs, 30_000);
  }

  protected async deleteRuntimeSnapshotUnlocked(
    manifest: VmSnapshotInfo,
    _snapshotDir: string,
  ): Promise<void> {
    if (this.activeImageOverride === manifest.artifactRef && this.cliBin === 'podman') {
      // Never pass `podman image rm -f` against the active container's image (Podman force-removes running containers).
      return;
    }
    const rmArgs =
      this.cliBin === 'podman' || this.activeImageOverride === manifest.artifactRef
        ? ['image', 'rm', manifest.artifactRef]
        : ['image', 'rm', '-f', manifest.artifactRef];
    try {
      await this.execCliFn(rmArgs, 30_000);
    } catch {
      // Ignore if snapshot image was already deleted or is still referenced by active container
    }
  }

  protected async ensureSystemStartedUncached(): Promise<void> {
    if (this.localMode) return;
    try {
      await this.execCliFn(['info', '--format', '{{.ServerVersion}}'], 12_000);
    } catch (err) {
      throw new Error(
        `${this.cliBin === 'podman' ? 'Podman' : 'Docker'} 引擎未运行，请先启动后重试：${(err as Error).message}`,
      );
    }
  }

  async loadImageArchive(tarPath: string, signal?: AbortSignal): Promise<void> {
    if (this.localMode) return;
    const toAbortError = (reason: unknown): Error =>
      reason instanceof Error
        ? reason
        : Object.assign(new Error('The operation was aborted'), {
            name: 'AbortError',
            code: 'ABORT_ERR',
          });
    if (signal?.aborted) {
      throw toAbortError(signal.reason);
    }

    const timeoutMs = this.imageLoadTimeoutMs;
    const compression = detectArchiveCompression(tarPath);
    if (compression === 'none') {
      await this.execCliFn(['load', '-i', tarPath], timeoutMs, signal);
      return;
    }

    // Stream decompressed OCI tar bytes directly into `docker load` / `podman load` stdin
    // so compressed `.tar.zst` and `.tar.gz` archives never write a second uncompressed `.tar` file to disk.
    const child = this.spawnCliFn(['load'], this.env());
    if (!child.stdin) {
      child.kill('SIGKILL');
      throw new Error(`${this.cliBin} load process missing writable stdin`);
    }

    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderr.length < 16_384) {
        stderr += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      }
    });
    // Drain stdout so the child process never blocks on a full pipe buffer
    child.stdout?.resume();

    let timedOut = false;
    let aborted = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child, process.platform, { graceMs: 200 });
    }, timeoutMs);

    const onAbort = () => {
      aborted = true;
      killProcessTree(child, process.platform, { graceMs: 200 });
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolveExit, rejectExit) => {
        child.once('error', rejectExit);
        child.once('close', (code, exitSignal) => resolveExit({ code, signal: exitSignal }));
      },
    );
    exitPromise.catch(() => {});

    let pipeError: Error | null = null;
    try {
      await pipeline(
        createReadStream(tarPath, { highWaterMark: 1024 * 1024 }),
        compression === 'zstd'
          ? createZstdDecompressorStream()
          : createGunzip({ chunkSize: 1024 * 1024 }),
        child.stdin,
        ...(signal ? [{ signal }] : []),
      );
    } catch (err) {
      pipeError = err instanceof Error ? err : new Error(String(err));
      if (child.exitCode === null && !child.killed) {
        killProcessTree(child, process.platform, { graceMs: 200 });
      }
    }

    let exitResult: { code: number | null; signal: NodeJS.Signals | null };
    try {
      exitResult = await exitPromise;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }

    if (aborted || signal?.aborted) {
      throw toAbortError(signal?.reason);
    }
    if (timedOut) {
      throw new Error(`${this.cliBin} load timed out after ${timeoutMs}ms`);
    }
    if (exitResult.code !== 0) {
      const detail =
        stderr.trim() ||
        pipeError?.message ||
        `exit code ${exitResult.code ?? exitResult.signal ?? 'unknown'}`;
      throw new Error(`${this.cliBin} load failed: ${detail}`);
    }
    if (pipeError) {
      throw pipeError;
    }
  }

  protected override async pauseGuestUnlocked(): Promise<void> {
    if (this.nativePauseUnsupported) {
      await super.pauseGuestUnlocked();
      return;
    }
    this.clearCachedStatus();
    this.resetShellDispatcher();
    this.invalidateContainerStateCache();
    try {
      await this.execCliFn(['pause', this.vmName], 15_000);
      if (this.readPersistedContainerConfigFingerprint() === null) {
        await this.refreshEgressProxyEndpoint();
        this.writePersistedContainerConfigFingerprint(this.computeContainerConfigFingerprint());
      }
      this.invalidateContainerStateCache();
    } catch (err) {
      if (
        isContainerNotFoundError(err) ||
        isContainerAlreadyPausedError(err) ||
        isContainerNotRunningError(err)
      ) {
        this.invalidateContainerStateCache();
        return;
      }
      if (isPauseUnsupportedError(err)) {
        this.nativePauseUnsupported = true;
        console.warn(
          `[hi0-vm] ${this.cliBin} pause unsupported on this host, falling back to stop: ${extractContainerCliErrorText(err)}`,
        );
        await super.pauseGuestUnlocked();
        return;
      }
      this.invalidateContainerStateCache();
      throw err;
    }
  }

  protected override async resumeGuestUnlocked(): Promise<void> {
    this.clearCachedStatus();
    const state = await this.inspectContainerState({ bypassCache: true });
    if (state.running) {
      return;
    }
    if (state.paused) {
      await this.refreshEgressProxyEndpoint();
      const persistedFingerprint = this.readPersistedContainerConfigFingerprint();
      const portsMatch =
        state.mappedPorts !== null &&
        state.mappedPorts.displayPort === this.displayPort &&
        state.mappedPorts.launcherPort === this.launcherPort;
      if (
        !this.hasPendingQuotaChange() &&
        portsMatch &&
        persistedFingerprint !== null &&
        persistedFingerprint === this.computeContainerConfigFingerprint()
      ) {
        try {
          await this.execCliFn(['unpause', this.vmName], 15_000);
          this.appliedCpus = this.cpus;
          this.appliedMemory = this.memory;
          this.invalidateContainerStateCache();
          return;
        } catch (err) {
          console.warn(
            `[hi0-vm] ${this.cliBin} unpause failed for ${this.vmName}, falling back to cold restart: ${extractContainerCliErrorText(err)}`,
          );
        }
      }
      this.clearPersistedContainerConfigFingerprint();
      this.invalidateContainerStateCache();
      await this.ensureGuestStartedUnlocked();
      this.appliedCpus = this.cpus;
      this.appliedMemory = this.memory;
      return;
    }
    await super.resumeGuestUnlocked();
  }

  protected override async unpauseIfPausedUnlocked(): Promise<void> {
    const state = await this.inspectContainerState({ bypassCache: true });
    if (!state.paused) return;
    try {
      await this.execCliFn(['unpause', this.vmName], 15_000);
    } catch {
      // Best-effort unpause before stop
    }
    this.invalidateContainerStateCache();
  }

  protected override async stopAndRemoveGuestUnlocked(): Promise<void> {
    this.invalidateVerifiedEgressPolicy();
    this.invalidateStatusCache();
    this.resetShellDispatcher();
    this.cleanupLauncherSecretFile();
    this.clearPersistedContainerConfigFingerprint();
    const state = await this.inspectContainerState({ bypassCache: true });
    this.invalidateContainerStateCache();
    if (!state.paused) {
      try {
        await this.execCliFn([...this.stopCommandArgs, this.vmName], 20_000);
      } catch {
        // Proceed to forced remove even if stop fails on a wedged or already-stopped container
      }
    }
    await this.removeContainerUnlocked();
  }

  protected async inspectContainerStateUncached(): Promise<OciContainerProbeResult> {
    try {
      const out = await this.execCliFn(['inspect', this.vmName], 10_000);
      const trimmed = out.trim().toLowerCase();
      if (trimmed === 'true') {
        return {
          state: { exists: true, running: true, paused: false, mappedPorts: null },
          cacheable: false,
        };
      }
      if (trimmed === 'false') {
        return {
          state: { exists: false, running: false, paused: false, mappedPorts: null },
          cacheable: false,
        };
      }
      const parsed = JSON.parse(out) as unknown;
      if (!Array.isArray(parsed) || parsed.length === 0) {
        return {
          state: { exists: false, running: false, paused: false, mappedPorts: null },
          cacheable: false,
        };
      }
      const entry = parsed[0] as {
        State?: { Running?: boolean; Paused?: boolean; Status?: string };
        NetworkSettings?: {
          Ports?: Record<string, Array<{ HostPort?: string }> | null>;
        };
      };
      const paused =
        Boolean(entry?.State?.Paused) ||
        (typeof entry?.State?.Status === 'string' &&
          entry.State.Status.toLowerCase() === 'paused');
      const running = !paused && Boolean(entry?.State?.Running);
      let mappedPorts: { displayPort: number; launcherPort: number; audioPort?: number } | null =
        null;
      if (running || paused) {
        const ports = entry?.NetworkSettings?.Ports;
        const displayPort = Number(ports?.['48080/tcp']?.[0]?.HostPort ?? 0);
        const launcherPort = Number(ports?.['48081/tcp']?.[0]?.HostPort ?? 0);
        const audioPort = Number(ports?.['48082/tcp']?.[0]?.HostPort ?? 0);
        if (displayPort > 0 && launcherPort > 0) {
          mappedPorts = {
            displayPort,
            launcherPort,
            ...(audioPort > 0 ? { audioPort } : {}),
          };
        }
      }
      return {
        state: { exists: true, running, paused, mappedPorts },
        cacheable: true,
        engineActive: true,
      };
    } catch (err) {
      const e = err as { stderr?: string; message?: string };
      const combined = `${e?.stderr ?? ''}\n${e?.message ?? ''}`;
      if (/no such (?:object|container)/i.test(combined)) {
        return {
          state: { exists: false, running: false, paused: false, mappedPorts: null },
          cacheable: true,
          engineActive: true,
        };
      }
      return {
        state: { exists: false, running: false, paused: false, mappedPorts: null },
        cacheable: false,
      };
    }
  }
}
