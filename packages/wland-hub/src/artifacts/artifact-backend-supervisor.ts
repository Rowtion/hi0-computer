import * as http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type * as net from 'node:net';
import { consumeTunnelHandoffError } from '../emitter-lifecycle.js';
import {
  assertEpochFence,
  composeEpochSignal,
  createStaleAbortError,
  isStaleEpochError,
  raceWithEpochFence,
  type EpochFenceContext,
  type EpochFenceProvider,
} from '../host-browser-epoch-fence.js';
import {
  ArtifactBackendPortPool,
  sendBackendJsonError,
  shellQuote,
  sleepWithSignal,
} from './artifact-backend-port-pool.js';
import type { ArtifactBackendCapabilityConfig } from './artifact-store.js';

interface RunningArtifactBackend {
  artifactId: string;
  version: number;
  port: number;
  pidFile: string;
  idleSleepMs: number;
  lastActivityAt: number;
  startedAt: number;
  activeRequests: number;
}

type ArtifactLifecyclePhase = 'idle' | 'starting' | 'running' | 'stopping';

interface StartupAttempt {
  version: number;
  port: number;
  pidFile: string;
  cancelled: boolean;
  cancelReason: string | null;
  abortController: AbortController;
  promise: Promise<RunningArtifactBackend>;
}

interface ArtifactLifecycleEntry {
  phase: ArtifactLifecyclePhase;
  running: RunningArtifactBackend | null;
  starting: StartupAttempt | null;
  transitionChain: Promise<void>;
}

export interface ArtifactBackendSupervisorOptions {
  /** Execute a shell command inside the isolated Linux VM container. */
  execInContainer?: (
    command: string,
    opts?: { timeoutMs?: number },
  ) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
  /** Open a raw TCP tunnel to `127.0.0.1:<guestPort>` inside the container (reuses DevPortProxyManager). */
  openGuestTunnel?: (
    guestPort: number,
    timeoutMs?: number,
  ) => Promise<{ socket: net.Socket; initialData: Buffer }>;
  /** Check whether container VM is currently online. */
  isContainerOnline?: () => boolean;
  /** Max time to wait for upstream response headers before returning 504 (default 60_000ms). */
  requestTimeoutMs?: number;
  /** Max inactivity time while streaming upstream response body (default 60_000ms). */
  responseTimeoutMs?: number;
  /** Max startup wait budget for backend port readiness (default 5_000ms). */
  startupWaitMs?: number;
  /** Periodic idle sweep interval (default 20_000ms). */
  sweepIntervalMs?: number;
  /** Minimum idle sleep threshold in ms (default 30_000ms). */
  minIdleSleepMs?: number;
  /** Max time to wait for container pidFile kill confirmation before quarantining port (default 4_000ms). */
  killTimeoutMs?: number;
  /** Max time to wait for container-side port-free probe before keeping port quarantined (default 3_000ms). */
  probeTimeoutMs?: number;
  /** Optional container port range override (default 19100..19499). */
  portRange?: { min: number; max: number };
  /** Optional InputArbiter epoch fence provider for agent-triggered backend requests. */
  epochFence?: EpochFenceProvider;
}

const STARTUP_WAIT_MS = 5_000;
const SWEEP_INTERVAL_MS = 20_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_RESPONSE_TIMEOUT_MS = 60_000;
const DEFAULT_MIN_IDLE_SLEEP_MS = 30_000;

/**
 * Headless, zero-UI-bloat Scale-to-Zero supervisor for Artifact VM backends (`capabilities.backend`).
 *
 * Launches an artifact's declared Python/Node HTTP script inside the isolated Linux VM in its own
 * POSIX session (`setsid`) with `PORT` & `HI0_ARTIFACT_PORT`, proxies `/_api/backend/*` through
 * `DevPortProxyManager`'s guest tunnel, and reaps the entire process group after idle timeout or
 * artifact deletion / version bump.
 */
export class ArtifactBackendSupervisor {
  private readonly options: ArtifactBackendSupervisorOptions;
  private readonly entries = new Map<string, ArtifactLifecycleEntry>();
  private readonly portPool: ArtifactBackendPortPool;
  readonly allocatedPorts: Set<number>;
  readonly quarantinedPorts: Set<number>;
  private readonly requestTimeoutMs: number;
  private readonly responseTimeoutMs: number;
  private readonly startupWaitMs: number;
  private readonly minIdleSleepMs: number;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: ArtifactBackendSupervisorOptions) {
    this.options = options;
    this.portPool = new ArtifactBackendPortPool({
      execInContainer: options.execInContainer,
      isContainerOnline: options.isContainerOnline,
      killTimeoutMs: options.killTimeoutMs,
      probeTimeoutMs: options.probeTimeoutMs,
      portRange: options.portRange,
    });
    this.allocatedPorts = this.portPool.allocatedPorts;
    this.quarantinedPorts = this.portPool.quarantinedPorts;
    this.requestTimeoutMs = Math.max(1, Math.floor(options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS));
    this.responseTimeoutMs = Math.max(1, Math.floor(options.responseTimeoutMs ?? DEFAULT_RESPONSE_TIMEOUT_MS));
    this.startupWaitMs = Math.max(1, Math.floor(options.startupWaitMs ?? STARTUP_WAIT_MS));
    this.minIdleSleepMs = Math.max(1, Math.floor(options.minIdleSleepMs ?? DEFAULT_MIN_IDLE_SLEEP_MS));
    const sweepIntervalMs = Math.max(1, Math.floor(options.sweepIntervalMs ?? SWEEP_INTERVAL_MS));
    this.sweepTimer = setInterval(() => {
      void this.sweepIdle();
    }, sweepIntervalMs);
    if (typeof this.sweepTimer.unref === 'function') {
      this.sweepTimer.unref();
    }
  }

  private releasePortAndSettle(
    artifactId: string,
    entry: ArtifactLifecycleEntry,
    port: number,
    confirmedExited: boolean,
  ): void {
    this.portPool.releaseOrQuarantine(port, confirmedExited);
    if (entry.phase === 'stopping') entry.phase = 'idle';
    this.cleanupEntryIfIdle(artifactId, entry);
  }

  private getOrCreateEntry(artifactId: string): ArtifactLifecycleEntry {
    let entry = this.entries.get(artifactId);
    if (!entry) {
      entry = { phase: 'idle', running: null, starting: null, transitionChain: Promise.resolve() };
      this.entries.set(artifactId, entry);
    }
    return entry;
  }

  private cleanupEntryIfIdle(artifactId: string, entry: ArtifactLifecycleEntry): void {
    if (this.entries.get(artifactId) === entry && entry.phase === 'idle' && entry.running === null && entry.starting === null) {
      this.entries.delete(artifactId);
    }
  }

  private cancelAttempt(attempt: StartupAttempt, reason: string): void {
    if (!attempt.cancelled) {
      attempt.cancelled = true;
      attempt.cancelReason = reason;
      attempt.abortController.abort();
    }
  }

  getQuarantinedPorts(): number[] {
    return this.portPool.getQuarantinedPorts();
  }

  reclaimQuarantinedPorts(): Promise<number[]> {
    return this.portPool.reclaimQuarantinedPorts();
  }

  private killPidFile(pidFile: string): Promise<boolean> {
    return this.portPool.killPidFile(pidFile);
  }

  private evictRunningBackend(artifactId: string, target: RunningArtifactBackend): Promise<void> {
    const entry = this.entries.get(artifactId);
    if (!entry || entry.running !== target) return Promise.resolve();
    entry.running = null;
    entry.phase = 'stopping';
    const runTeardown = async () => {
      let confirmedExited = false;
      try {
        confirmedExited = await this.killPidFile(target.pidFile);
      } catch (err) {
        console.warn(
          `[artifact-backend] Eviction kill failed for ${artifactId} (port ${target.port}): ${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        this.releasePortAndSettle(artifactId, entry, target.port, confirmedExited);
      }
    };
    const next = entry.transitionChain.then(runTeardown, runTeardown);
    entry.transitionChain = next.catch(() => undefined);
    return next;
  }

  async stopArtifact(artifactId: string, fence?: EpochFenceContext): Promise<void> {
    if (fence) assertEpochFence(this.options.epochFence, fence, `artifact.backend.stop:${artifactId}`);
    const entry = this.entries.get(artifactId);
    if (!entry) return;
    if (entry.starting) {
      this.cancelAttempt(entry.starting, `Artifact ${artifactId} stopped during startup`);
    }
    const runStop = async () => {
      if (entry.starting) {
        this.cancelAttempt(entry.starting, `Artifact ${artifactId} stopped during startup`);
        await entry.starting.promise.catch(() => undefined);
      }
      const existing = entry.running;
      if (!existing) {
        if (entry.phase !== 'starting') entry.phase = 'idle';
        this.cleanupEntryIfIdle(artifactId, entry);
        return;
      }
      entry.running = null;
      entry.phase = 'stopping';
      let confirmedExited = false;
      try {
        confirmedExited = await this.killPidFile(existing.pidFile);
      } finally {
        this.releasePortAndSettle(artifactId, entry, existing.port, confirmedExited);
      }
    };
    const next = entry.transitionChain.then(runStop, runStop);
    entry.transitionChain = next.catch(() => undefined);
    await (fence ? raceWithEpochFence(next, this.options.epochFence, fence, `artifact.backend.stop:${artifactId}`) : next);
  }

  async stopAll(): Promise<void> {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    const ids = Array.from(this.entries.keys());
    await Promise.allSettled(ids.map((id) => this.stopArtifact(id)));
  }

  private async stopIfIdle(artifactId: string, target: RunningArtifactBackend): Promise<void> {
    const entry = this.entries.get(artifactId);
    if (!entry) return;

    const runIdleStop = async () => {
      const existing = entry.running;
      if (!existing || existing !== target || existing.activeRequests > 0) {
        return;
      }
      if (Date.now() - existing.lastActivityAt <= existing.idleSleepMs) {
        return;
      }
      entry.running = null;
      entry.phase = 'stopping';
      let confirmedExited = false;
      try {
        confirmedExited = await this.killPidFile(existing.pidFile);
      } catch (err) {
        console.warn(
          `[artifact-backend] Idle stop kill failed for ${artifactId} (port ${existing.port}): ${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        this.releasePortAndSettle(artifactId, entry, existing.port, confirmedExited);
      }
    };

    const next = entry.transitionChain.then(runIdleStop, runIdleStop);
    entry.transitionChain = next.catch(() => undefined);
    await next;
  }

  async sweepIdle(): Promise<void> {
    const now = Date.now();
    for (const [id, entry] of Array.from(this.entries.entries())) {
      const running = entry.running;
      if (!running || entry.phase !== 'running') continue;
      if (running.activeRequests > 0) continue;
      if (now - running.lastActivityAt > running.idleSleepMs) {
        await this.stopIfIdle(id, running);
      }
    }
    if (this.quarantinedPorts.size > 0) {
      await this.reclaimQuarantinedPorts();
    }
  }

  getStatus(artifactId: string): { running: boolean; port?: number; version?: number; idleSeconds?: number } {
    const entry = this.entries.get(artifactId)?.running;
    if (!entry) return { running: false };
    return {
      running: true,
      port: entry.port,
      version: entry.version,
      idleSeconds: Math.max(0, Math.round((Date.now() - entry.lastActivityAt) / 1000)),
    };
  }

  private async openGuestTunnelBounded(
    port: number,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<{ socket: net.Socket; initialData: Buffer }> {
    if (!this.options.openGuestTunnel) {
      throw new Error('Guest TCP tunnel unavailable.');
    }
    if (signal.aborted) {
      throw new Error('Artifact backend startup cancelled');
    }

    const boundedMs = Math.max(1, Math.floor(timeoutMs));
    let settled = false;

    return await new Promise<{ socket: net.Socket; initialData: Buffer }>((resolve, reject) => {
      const onAbort = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error('Artifact backend startup cancelled'));
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(new Error(`Timed out opening tunnel to guest port ${port} after ${boundedMs}ms`));
      }, boundedMs);

      signal.addEventListener('abort', onAbort, { once: true });

      this.options.openGuestTunnel!(port, boundedMs).then(
        (tunnel) => {
          if (settled) {
            tunnel.socket.destroy();
            return;
          }
          settled = true;
          clearTimeout(timer);
          signal.removeEventListener('abort', onAbort);
          resolve(tunnel);
        },
        (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      );
    });
  }

  private async waitUntilListening(port: number, deadlineMs: number, signal: AbortSignal): Promise<void> {
    if (!this.options.openGuestTunnel) {
      throw new Error('Guest TCP tunnel unavailable.');
    }
    let lastErr: Error | null = null;
    while (!signal.aborted) {
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) break;
      try {
        const tunnel = await this.openGuestTunnelBounded(port, remainingMs, signal);
        const handoffErr = consumeTunnelHandoffError(tunnel.socket);
        tunnel.socket.destroy();
        if (handoffErr) {
          throw handoffErr;
        }
        return;
      } catch (err) {
        if (signal.aborted) {
          throw new Error('Artifact backend startup cancelled');
        }
        lastErr = err instanceof Error ? err : new Error(String(err));
        const sleepMs = Math.min(120, Math.max(0, deadlineMs - Date.now()));
        if (sleepMs <= 0) break;
        await sleepWithSignal(sleepMs, signal);
      }
    }
    if (signal.aborted) {
      throw new Error('Artifact backend startup cancelled');
    }
    throw new Error(
      `Artifact backend on port ${port} did not accept connections in time: ${lastErr?.message ?? 'timeout'}`,
    );
  }

  async ensureStarted(
    artifactId: string,
    version: number,
    config: ArtifactBackendCapabilityConfig,
    fence?: EpochFenceContext,
  ): Promise<RunningArtifactBackend> {
    const op = `artifact.backend.ensureStarted:${artifactId}`;
    if (fence) assertEpochFence(this.options.epochFence, fence, op);
    if (this.options.isContainerOnline && !this.options.isContainerOnline()) {
      throw new Error('backend_unavailable: Hi0 Linux VM runtime is offline.');
    }
    if (!this.options.execInContainer || !this.options.openGuestTunnel) {
      throw new Error('backend_unavailable: Container execution backend is not configured.');
    }

    for (;;) {
      if (fence) assertEpochFence(this.options.epochFence, fence, op);
      const entry = this.getOrCreateEntry(artifactId);

      if (entry.phase === 'running' && entry.running) {
        if (entry.running.version === version) {
          entry.running.lastActivityAt = Date.now();
          return entry.running;
        }
        await this.stopArtifact(artifactId, fence);
        continue;
      }

      if (entry.phase === 'starting' && entry.starting) {
        if (entry.starting.version === version && !entry.starting.cancelled) {
          return await (fence
            ? raceWithEpochFence(entry.starting.promise, this.options.epochFence, fence, op)
            : entry.starting.promise);
        }
        this.cancelAttempt(entry.starting, `Artifact ${artifactId} startup superseded by version ${version}`);
        await this.stopArtifact(artifactId, fence);
        continue;
      }

      if (entry.phase === 'stopping') {
        await (fence
          ? raceWithEpochFence(entry.transitionChain, this.options.epochFence, fence, op)
          : entry.transitionChain);
        continue;
      }

      // entry.phase === 'idle' — synchronously transition to 'starting' before any await.
      const port = this.portPool.tryPickPort();
      if (port === null) {
        const reclaimed = await (fence
          ? raceWithEpochFence(this.reclaimQuarantinedPorts(), this.options.epochFence, fence, op)
          : this.reclaimQuarantinedPorts());
        if (reclaimed.length > 0) continue;
        throw new Error('No free container backend ports available.');
      }
      const pidFile = `/tmp/hi0-art-backend-${artifactId}.pid`;
      const logFile = `/tmp/hi0-art-backend-${artifactId}.log`;
      const cwd = `/workspace/.hi0/artifacts/${artifactId}/v${version}`;
      const bin = config.runtime === 'node' ? 'node' : 'python3';
      const entryScript = config.entry;
      const idleSleepMs = Math.max(
        this.minIdleSleepMs,
        Math.min(1_800_000, (config.idleSleepSec ?? 180) * 1000),
      );
      const abortController = new AbortController();

      const attempt: StartupAttempt = {
        version,
        port,
        pidFile,
        cancelled: false,
        cancelReason: null,
        abortController,
        promise: Promise.resolve() as unknown as Promise<RunningArtifactBackend>,
      };

      const checkCancelled = () => {
        if (fence) assertEpochFence(this.options.epochFence, fence, op);
        if (attempt.cancelled) {
          throw new Error(attempt.cancelReason ?? `Artifact ${artifactId} startup cancelled`);
        }
      };

      const composed = fence ? composeEpochSignal(this.options.epochFence, fence) : null;
      const onFenceAbort = () => {
        this.cancelAttempt(attempt, `STALE_EPOCH: Artifact ${artifactId} startup aborted by human takeover`);
      };
      if (composed?.signal) {
        if (composed.signal.aborted) onFenceAbort();
        else composed.signal.addEventListener('abort', onFenceAbort, { once: true });
      }

      const promise = (async (): Promise<RunningArtifactBackend> => {
        let launchAttempted = false;
        try {
          checkCancelled();
          await (fence
            ? raceWithEpochFence(this.killPidFile(pidFile), this.options.epochFence, fence, op)
            : this.killPidFile(pidFile));
          checkCancelled();

          const launchCmd = [
            `cd ${shellQuote(cwd)}`,
            `PORT=${port} HI0_ARTIFACT_PORT=${port} HI0_ARTIFACT_ID=${shellQuote(artifactId)} HI0_ARTIFACT_VERSION=${version} setsid ${bin} ${shellQuote(entryScript)} >${shellQuote(logFile)} 2>&1 < /dev/null &`,
            `echo $! > ${shellQuote(pidFile)}`,
          ].join(' && ');

          launchAttempted = true;
          const execPromise = this.options.execInContainer!(launchCmd, { timeoutMs: 5_000 });
          const launchRes = await (fence
            ? raceWithEpochFence(execPromise, this.options.epochFence, fence, op)
            : execPromise);
          if (launchRes.exitCode !== 0) {
            throw new Error(
              `Failed to start artifact backend (${bin} ${entryScript}): ${launchRes.stderr || launchRes.stdout}`.slice(0, 320),
            );
          }
          checkCancelled();

          await this.waitUntilListening(port, Date.now() + this.startupWaitMs, abortController.signal);
          checkCancelled();

          const now = Date.now();
          const record: RunningArtifactBackend = {
            artifactId,
            version,
            port,
            pidFile,
            idleSleepMs,
            lastActivityAt: now,
            startedAt: now,
            activeRequests: 0,
          };

          entry.running = record;
          entry.starting = null;
          entry.phase = 'running';
          return record;
        } catch (err) {
          let confirmedExited = !launchAttempted;
          try {
            if (launchAttempted || attempt.cancelled) {
              confirmedExited = await this.killPidFile(pidFile);
            }
          } catch (killErr) {
            confirmedExited = false;
            console.warn(
              `[artifact-backend] Startup rollback kill failed for ${artifactId} (port ${port}): ${killErr instanceof Error ? killErr.message : String(killErr)}`,
            );
          } finally {
            this.portPool.releaseOrQuarantine(port, confirmedExited);
            if (entry.starting === attempt) {
              entry.starting = null;
              if (entry.phase === 'starting') entry.phase = 'idle';
            }
            this.cleanupEntryIfIdle(artifactId, entry);
          }
          if (fence) assertEpochFence(this.options.epochFence, fence, op);
          throw err;
        } finally {
          if (composed?.signal) composed.signal.removeEventListener('abort', onFenceAbort);
          composed?.dispose();
        }
      })();

      attempt.promise = promise;
      entry.phase = 'starting';
      entry.starting = attempt;

      return await (fence
        ? raceWithEpochFence(promise, this.options.epochFence, fence, op)
        : promise);
    }
  }

  async proxyRequest(
    req: IncomingMessage,
    res: ServerResponse,
    artifactId: string,
    version: number,
    config: ArtifactBackendCapabilityConfig,
    backendPathWithQuery: string,
    fence?: EpochFenceContext,
  ): Promise<void> {
    const op = `artifact.backend.proxyRequest:${artifactId}`;
    if (fence) {
      try {
        assertEpochFence(this.options.epochFence, fence, op);
      } catch (err) {
        sendBackendJsonError(res, 409, 'STALE_EPOCH', err instanceof Error ? err.message : String(err));
        return;
      }
    }
    const composed = fence ? composeEpochSignal(this.options.epochFence, fence) : null;
    try {
      const needsBody = req.method !== 'GET' && req.method !== 'HEAD';
      if (needsBody && !req.readableEnded) req.pause();

      let earlyReqError: Error | null = null;
      const onEarlyReqError = (err: Error) => {
        earlyReqError = err;
      };
      req.on('error', onEarlyReqError);

      let backend: RunningArtifactBackend;
      try {
        backend = await this.ensureStarted(artifactId, version, config, fence);
      } catch (err) {
        req.removeListener('error', onEarlyReqError);
        const msg = err instanceof Error ? err.message : String(err);
        if (isStaleEpochError(err)) {
          sendBackendJsonError(res, 409, 'STALE_EPOCH', msg);
          return;
        }
        const isOffline = msg.includes('backend_unavailable');
        sendBackendJsonError(res, isOffline ? 503 : 502, isOffline ? 'backend_unavailable' : 'upstream_error', msg);
        return;
      }

      backend.activeRequests += 1;
      backend.lastActivityAt = Date.now();

      let requestReleased = false;
      const releaseRequest = () => {
        if (requestReleased) return;
        requestReleased = true;
        backend.activeRequests = Math.max(0, backend.activeRequests - 1);
        backend.lastActivityAt = Date.now();
      };

      if (earlyReqError || req.destroyed || res.destroyed || res.writableEnded) {
        req.removeListener('error', onEarlyReqError);
        releaseRequest();
        if (!res.writableEnded && !res.destroyed) res.destroy();
        return;
      }

      let tunnel: { socket: net.Socket; initialData: Buffer };
      try {
        if (fence) assertEpochFence(this.options.epochFence, fence, op);
        const tunnelPromise = this.options.openGuestTunnel!(backend.port, Math.min(5_000, this.requestTimeoutMs));
        tunnel = await (fence
          ? raceWithEpochFence(tunnelPromise, this.options.epochFence, fence, op)
          : tunnelPromise);
        const handoffErr = consumeTunnelHandoffError(tunnel.socket);
        if (handoffErr) {
          if (!tunnel.socket.destroyed) tunnel.socket.destroy();
          throw handoffErr;
        }
      } catch (err) {
        req.removeListener('error', onEarlyReqError);
        releaseRequest();
        if (isStaleEpochError(err)) {
          sendBackendJsonError(res, 409, 'STALE_EPOCH', err.message);
          return;
        }
        await this.evictRunningBackend(artifactId, backend);
        sendBackendJsonError(res, 502, 'upstream_error', `Backend tunnel failed: ${(err as Error).message}`);
        return;
      }

      req.removeListener('error', onEarlyReqError);
      if (earlyReqError || req.destroyed || res.destroyed || res.writableEnded) {
        tunnel.socket.destroy();
        releaseRequest();
        if (!res.writableEnded && !res.destroyed) res.destroy();
        return;
      }

      const upstream = tunnel.socket;
      if (tunnel.initialData.length > 0) upstream.unshift(tunnel.initialData);

      const fwdHeaders: http.OutgoingHttpHeaders = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined) continue;
        const low = k.toLowerCase();
        if (
          low === 'host' ||
          low === 'connection' ||
          low === 'cookie' ||
          low === 'authorization' ||
          low === 'x-hi0-page-token' ||
          low === 'x-hi0-agent-epoch'
        ) {
          continue;
        }
        fwdHeaders[k] = v;
      }
      fwdHeaders.host = `127.0.0.1:${backend.port}`;
      fwdHeaders.connection = 'close';

      let evictionPromise: Promise<void> | null = null;
      const triggerEviction = () => {
        if (!evictionPromise) evictionPromise = this.evictRunningBackend(artifactId, backend);
      };

      await new Promise<void>((resolveDone) => {
        let settled = false;
        let timedOut = false;
        let clientAborted = false;
        let epochAborted = false;
        let requestTimer: ReturnType<typeof setTimeout> | null = null;
        let responseTimer: ReturnType<typeof setTimeout> | null = null;

        const clearTimers = () => {
          if (requestTimer) { clearTimeout(requestTimer); requestTimer = null; }
          if (responseTimer) { clearTimeout(responseTimer); responseTimer = null; }
        };

        const done = () => {
          if (settled) return;
          settled = true;
          clearTimers();
          if (composed?.signal) composed.signal.removeEventListener('abort', onEpochAbort);
          req.removeListener('error', onReqError);
          res.removeListener('close', onResClose);
          releaseRequest();
          resolveDone();
        };

        const onEpochAbort = () => {
          if (settled) return;
          epochAborted = true;
          const staleErr = createStaleAbortError(op, composed!.signal!, this.options.epochFence, fence?.expectedEpoch);
          proxyReq.destroy();
          upstream.destroy();
          if (!res.headersSent) sendBackendJsonError(res, 409, 'STALE_EPOCH', staleErr.message);
          else if (!res.writableEnded && !res.destroyed) res.destroy();
          done();
        };

        const onReqError = () => {
          clientAborted = true;
          proxyReq.destroy();
          upstream.destroy();
          if (!res.writableEnded && !res.destroyed) res.destroy();
          done();
        };

        const onResClose = () => {
          if (!res.writableEnded) {
            clientAborted = true;
            proxyReq.destroy();
            upstream.destroy();
          }
          done();
        };

        const handleTimeout = (phase: 'request' | 'response') => {
          if (settled || timedOut) return;
          timedOut = true;
          clearTimers();
          const timeoutMs = phase === 'request' ? this.requestTimeoutMs : this.responseTimeoutMs;
          const msg =
            phase === 'request'
              ? `Artifact backend request timed out after ${timeoutMs}ms`
              : `Artifact backend response timed out after ${timeoutMs}ms`;
          proxyReq.destroy(new Error(msg));
          upstream.destroy();
          if (!res.headersSent) sendBackendJsonError(res, 504, 'gateway_timeout', msg);
          else if (!res.writableEnded && !res.destroyed) res.destroy();
          done();
        };

        const resetResponseTimer = () => {
          if (responseTimer) clearTimeout(responseTimer);
          responseTimer = setTimeout(() => handleTimeout('response'), this.responseTimeoutMs);
        };

        const proxyReq = http.request(
          {
            host: '127.0.0.1',
            port: backend.port,
            method: req.method ?? 'GET',
            path: backendPathWithQuery.startsWith('/') ? backendPathWithQuery : `/${backendPathWithQuery}`,
            headers: fwdHeaders,
            timeout: this.requestTimeoutMs,
            createConnection: () => upstream,
          },
          (proxyRes) => {
            if (requestTimer) { clearTimeout(requestTimer); requestTimer = null; }
            upstream.setTimeout(0);
            backend.lastActivityAt = Date.now();
            resetResponseTimer();

            const outHeaders: http.OutgoingHttpHeaders = {
              'Access-Control-Allow-Origin': '*',
              'Cross-Origin-Resource-Policy': 'cross-origin',
              'X-Content-Type-Options': 'nosniff',
            };
            for (const [k, v] of Object.entries(proxyRes.headers)) {
              if (v === undefined) continue;
              const low = k.toLowerCase();
              if (low === 'set-cookie' || low === 'connection' || low === 'transfer-encoding') continue;
              outHeaders[k] = v;
            }
            res.writeHead(proxyRes.statusCode ?? 502, outHeaders);
            proxyRes.pipe(res);

            proxyRes.on('data', () => {
              backend.lastActivityAt = Date.now();
              resetResponseTimer();
            });
            proxyRes.on('end', () => {
              backend.lastActivityAt = Date.now();
              upstream.destroy();
              done();
            });
            proxyRes.on('error', () => {
              if (!timedOut && !clientAborted && !epochAborted) triggerEviction();
              if (!res.writableEnded && !res.destroyed) res.destroy();
              upstream.destroy();
              done();
            });
            proxyRes.on('close', () => {
              if (settled) return;
              if (!proxyRes.complete && !timedOut && !clientAborted && !epochAborted) triggerEviction();
              if (!res.writableEnded && !res.destroyed) res.destroy();
              proxyReq.destroy();
              upstream.destroy();
              done();
            });
          },
        );

        requestTimer = setTimeout(() => handleTimeout('request'), this.requestTimeoutMs);

        proxyReq.on('error', (err) => {
          if (epochAborted) {
            upstream.destroy();
            done();
            return;
          }
          if (timedOut) {
            if (!res.headersSent) sendBackendJsonError(res, 504, 'gateway_timeout', err.message);
            else if (!res.writableEnded && !res.destroyed) res.destroy();
          } else if (clientAborted) {
            if (!res.writableEnded && !res.destroyed) res.destroy();
          } else {
            triggerEviction();
            if (!res.headersSent) sendBackendJsonError(res, 502, 'upstream_error', err.message);
            else if (!res.writableEnded && !res.destroyed) res.destroy();
          }
          upstream.destroy();
          done();
        });

        proxyReq.on('timeout', () => handleTimeout('request'));
        req.on('error', onReqError);
        res.on('close', onResClose);

        if (composed?.signal) {
          if (composed.signal.aborted) {
            onEpochAbort();
            return;
          }
          composed.signal.addEventListener('abort', onEpochAbort, { once: true });
        }

        if (!needsBody || req.readableEnded) {
          proxyReq.end();
        } else {
          req.resume();
          req.pipe(proxyReq);
        }
      });

      if (evictionPromise) await evictionPromise;
    } finally {
      composed?.dispose();
    }
  }
}
