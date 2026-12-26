import { spawn, type ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { spawnDetachedSafely } from './emitter-lifecycle.js';
import type { GuestExecSpec } from './vm-driver.js';

export const MAX_LINE_BUF_CHARS = 4 * 1024 * 1024;
const OVERSIZED_LINE_HEAD_CHARS = 2048;
const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_BOOT_TIMEOUT_MS = 12_000;

interface RefableHandle {
  ref?: () => void;
  unref?: () => void;
}

export interface GuestSupervisorExitTarget {
  once(event: 'exit', listener: () => void): unknown;
}

export interface PersistentGuestSupervisorStats {
  spawns: number;
  alive: boolean;
}

export interface PersistentGuestSupervisorOptions {
  /** Human-readable name used in lifecycle/error messages (e.g. "Shell dispatcher"). */
  name: string;
  /** Diagnostic subsystem name passed to `spawnDetachedSafely` on Windows `taskkill`. */
  subsystem: string;
  /** Ready handshake frame prefix emitted by the Python supervisor on stdout. */
  readyPrefix: string;
  /** Idle inactivity timeout before reaping the persistent supervisor (default: 30 minutes). */
  idleTimeoutMs?: number;
  /** Startup timeout waiting for the ready frame (default: 12 seconds). */
  bootTimeoutMs?: number;
  /** Builds the guest spawn command/args/env for the Python supervisor. */
  buildSpawnSpec: () => GuestExecSpec;
  /** Builds the initial NDJSON init payload written to stdin right after spawning. */
  createInitPayload: () => Record<string, unknown>;
  /** Optional error factory for startup/closed errors (default: `new Error(msg)`). */
  createBootError?: (message: string) => Error;
  /** Returns true while at least one active run is executing on this supervisor. */
  hasActiveRuns: () => boolean;
  /** Handles a complete framed stdout line (excluding ready handshake lines). */
  onFramedLine: (line: string) => void;
  /** Optional handler invoked with a 2048-char head sample when a line exceeds 4 MiB. */
  onOversizedLine?: (headSample: string) => void;
  /** Optional handler for raw UTF-8 stderr text emitted by the supervisor process. */
  onStderrText?: (text: string) => void;
  /** Optional callback invoked during teardown/unexpected exit to fail active runs. */
  onTeardown?: (reason: string, isFailure: boolean) => void;
  /** Optional callback invoked when the persistent supervisor fails or exits unexpectedly. */
  onFailure?: (reason: string) => void;
  /** Optional spawn override (primarily for deterministic unit testing). */
  spawnFn?: typeof spawn;
  /** Optional platform override (primarily for deterministic Windows teardown testing). */
  platform?: NodeJS.Platform;
  /** Optional diagnostic logger forwarded to `spawnDetachedSafely`. */
  logger?: (message: string) => void;
  /** Optional process exit emitter override (defaults to `process`). */
  exitTarget?: GuestSupervisorExitTarget;
}

const activeSupervisorsByTarget = new WeakMap<
  GuestSupervisorExitTarget,
  Set<PersistentGuestSupervisor>
>();
const registeredExitTargets = new WeakSet<GuestSupervisorExitTarget>();

function registerSupervisorForExitCleanup(
  target: GuestSupervisorExitTarget,
  supervisor: PersistentGuestSupervisor,
): void {
  let set = activeSupervisorsByTarget.get(target);
  if (!set) {
    set = new Set<PersistentGuestSupervisor>();
    activeSupervisorsByTarget.set(target, set);
  }
  set.add(supervisor);
  if (!registeredExitTargets.has(target)) {
    registeredExitTargets.add(target);
    target.once('exit', () => {
      const liveSet = activeSupervisorsByTarget.get(target);
      if (!liveSet) return;
      for (const sup of Array.from(liveSet)) {
        sup.close();
      }
    });
  }
}

function unregisterSupervisorForExitCleanup(
  target: GuestSupervisorExitTarget,
  supervisor: PersistentGuestSupervisor,
): void {
  activeSupervisorsByTarget.get(target)?.delete(supervisor);
}

function terminateSupervisorChild(
  child: ChildProcess,
  opts: {
    subsystem: string;
    platform: NodeJS.Platform;
    spawnFn: typeof spawn;
    logger?: (message: string) => void;
  },
): void {
  if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
    try {
      child.stdin.write(`${JSON.stringify({ type: 'shutdown' })}\n`);
    } catch {
      // Ignore broken pipe
    }
  }
  try {
    child.stdin?.end();
  } catch {
    // Ignore
  }
  setTimeout(() => {
    try {
      if (child.exitCode === null && child.signalCode === null) {
        if (opts.platform === 'win32' && child.pid) {
          spawnDetachedSafely(
            'taskkill',
            ['/PID', String(child.pid), '/T', '/F'],
            {
              stdio: 'ignore',
              windowsHide: true,
              spawnFn: opts.spawnFn,
              logger: opts.logger,
            },
            {
              subsystem: opts.subsystem,
              operation: 'terminate-child-taskkill',
              detail: `pid=${child.pid}`,
            },
          );
        } else {
          child.kill('SIGTERM');
        }
      }
    } catch {
      // Ignore
    }
  }, 150).unref();
  setTimeout(() => {
    try {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    } catch {
      // Ignore
    }
  }, 650).unref();
}

/**
 * Shared persistent guest Python supervisor controller.
 *
 * Manages child spawning, ready-prefix handshake, boot timeout handling, bounded 4 MiB
 * NDJSON line framing, idle reaping, child stdio ref balancing, process exit cleanup,
 * and safe Windows/POSIX hard termination.
 */
export class PersistentGuestSupervisor {
  private readonly name: string;
  private readonly subsystem: string;
  private readonly readyPrefix: string;
  private readonly idleTimeoutMs: number;
  private readonly bootTimeoutMs: number;
  private readonly buildSpawnSpec: () => GuestExecSpec;
  private readonly createInitPayload: () => Record<string, unknown>;
  private readonly createBootError: (message: string) => Error;
  private readonly hasActiveRuns: () => boolean;
  private readonly onFramedLine: (line: string) => void;
  private readonly onOversizedLine?: (headSample: string) => void;
  private readonly onStderrText?: (text: string) => void;
  private readonly onTeardown?: (reason: string, isFailure: boolean) => void;
  private readonly onFailure?: (reason: string) => void;
  private readonly spawnFn: typeof spawn;
  private readonly platform: NodeJS.Platform;
  private readonly logger?: (message: string) => void;
  private readonly exitTarget: GuestSupervisorExitTarget;

  private child: ChildProcess | null = null;
  private readyPromise: Promise<void> | null = null;
  private resolveReady: (() => void) | null = null;
  private rejectReady: ((err: Error) => void) | null = null;
  private lineBuf = '';
  private discardingOversizedLine = false;
  private stdoutDecoder = new StringDecoder('utf8');
  private stderrDecoder = new StringDecoder('utf8');
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private spawnCount = 0;
  private closed = false;

  constructor(options: PersistentGuestSupervisorOptions) {
    this.name = options.name;
    this.subsystem = options.subsystem;
    this.readyPrefix = options.readyPrefix;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.bootTimeoutMs = options.bootTimeoutMs ?? DEFAULT_BOOT_TIMEOUT_MS;
    this.buildSpawnSpec = options.buildSpawnSpec;
    this.createInitPayload = options.createInitPayload;
    this.createBootError = options.createBootError ?? ((msg) => new Error(msg));
    this.hasActiveRuns = options.hasActiveRuns;
    this.onFramedLine = options.onFramedLine;
    this.onOversizedLine = options.onOversizedLine;
    this.onStderrText = options.onStderrText;
    this.onTeardown = options.onTeardown;
    this.onFailure = options.onFailure;
    this.spawnFn = options.spawnFn ?? spawn;
    this.platform = options.platform ?? process.platform;
    this.logger = options.logger;
    this.exitTarget = options.exitTarget ?? process;
  }

  stats(): PersistentGuestSupervisorStats {
    return {
      spawns: this.spawnCount,
      alive: this.child !== null && this.child.exitCode === null && this.child.signalCode === null,
    };
  }

  clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  syncChildRef(): void {
    const child = this.child;
    if (!child) return;
    if (this.hasActiveRuns() || this.resolveReady !== null) {
      child.ref();
      (child.stdin as unknown as RefableHandle | null)?.ref?.();
      (child.stdout as unknown as RefableHandle | null)?.ref?.();
      (child.stderr as unknown as RefableHandle | null)?.ref?.();
    } else {
      child.unref();
      (child.stdin as unknown as RefableHandle | null)?.unref?.();
      (child.stdout as unknown as RefableHandle | null)?.unref?.();
      (child.stderr as unknown as RefableHandle | null)?.unref?.();
    }
  }

  scheduleIdleReap(): void {
    this.clearIdleTimer();
    this.syncChildRef();
    if (this.closed || this.hasActiveRuns() || !this.child || this.idleTimeoutMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      if (!this.hasActiveRuns()) {
        this.teardown('Idle timeout reached', false);
      }
    }, this.idleTimeoutMs);
    this.idleTimer.unref();
  }

  writeStdin(payload: Record<string, unknown>): boolean {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed || !this.child.stdin.writable) {
      return false;
    }
    try {
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  teardown(reason: string, isFailure: boolean): void {
    this.clearIdleTimer();
    const child = this.child;
    this.child = null;
    this.lineBuf = '';
    this.discardingOversizedLine = false;
    const rej = this.rejectReady;
    this.readyPromise = null;
    this.resolveReady = null;
    this.rejectReady = null;
    unregisterSupervisorForExitCleanup(this.exitTarget, this);
    if (rej) {
      rej(this.createBootError(reason));
    }
    this.onTeardown?.(reason, isFailure);
    if (isFailure) {
      this.onFailure?.(reason);
    }
    if (child) {
      terminateSupervisorChild(child, {
        subsystem: this.subsystem,
        platform: this.platform,
        spawnFn: this.spawnFn,
        logger: this.logger,
      });
    }
  }

  reset(): void {
    this.teardown(`${this.name} reset`, false);
  }

  close(): void {
    this.closed = true;
    this.teardown(`${this.name} closed`, false);
  }

  /**
   * Eagerly boots the persistent supervisor in the background so the first
   * execution avoids cold-start latency. Swallows startup errors so background
   * warmup never crashes the hub.
   */
  async warmup(): Promise<void> {
    if (this.closed) return;
    try {
      await this.ensureReady();
      if (!this.closed && !this.hasActiveRuns()) {
        this.scheduleIdleReap();
      }
    } catch {
      // Non-fatal: next execute() will retry ensureReady() on demand
    }
  }

  async ensureReady(): Promise<void> {
    if (this.closed) {
      throw this.createBootError(`${this.name} is closed`);
    }
    if (this.child && this.child.exitCode === null && this.child.signalCode === null && this.readyPromise) {
      return this.readyPromise;
    }

    const spec = this.buildSpawnSpec();
    this.lineBuf = '';
    this.discardingOversizedLine = false;
    this.stdoutDecoder = new StringDecoder('utf8');
    this.stderrDecoder = new StringDecoder('utf8');

    const child = this.spawnFn(spec.command, spec.args, {
      env: spec.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child.stdin?.on('error', () => {
      // Ignore async EPIPE on broken supervisor stdin
    });
    this.child = child;
    this.spawnCount += 1;
    registerSupervisorForExitCleanup(this.exitTarget, this);

    const readyPromise = new Promise<void>((resolve, reject) => {
      const bootTimer = setTimeout(() => {
        if (this.child === child && this.rejectReady) {
          this.teardown(`${this.name} timed out during startup`, true);
        }
      }, this.bootTimeoutMs);
      bootTimer.unref();

      this.resolveReady = () => {
        clearTimeout(bootTimer);
        resolve();
      };
      this.rejectReady = (err: Error) => {
        clearTimeout(bootTimer);
        reject(err);
      };
    });
    this.readyPromise = readyPromise;
    this.syncChildRef();

    child.stdout?.on('data', (chunk: Buffer) => {
      if (this.child !== child) return;
      const decoded = this.stdoutDecoder.write(chunk);
      if (decoded) {
        this.consumeStdoutText(decoded);
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (this.child !== child) return;
      const text = this.stderrDecoder.write(chunk);
      if (text) {
        this.onStderrText?.(text);
      }
    });

    child.on('error', (err) => {
      if (this.child !== child) return;
      this.teardown(`${this.name} error: ${err.message}`, true);
    });

    child.on('close', (code) => {
      if (this.child !== child) return;
      const rem = this.stdoutDecoder.end();
      if (rem) {
        this.consumeStdoutText(rem);
      }
      if (!this.discardingOversizedLine && this.lineBuf.trim()) {
        this.handleFramedLine(this.lineBuf.trim());
      }
      this.lineBuf = '';
      this.discardingOversizedLine = false;
      this.child = null;
      this.clearIdleTimer();
      unregisterSupervisorForExitCleanup(this.exitTarget, this);
      const rej = this.rejectReady;
      this.readyPromise = null;
      this.resolveReady = null;
      this.rejectReady = null;

      const reason = `${this.name} exited unexpectedly (code ${code ?? 'null'})`;
      if (rej) {
        rej(this.createBootError(reason));
      }
      this.onTeardown?.(reason, !this.closed);
      if (!this.closed) {
        this.onFailure?.(reason);
      }
    });

    const sent = this.writeStdin(this.createInitPayload());
    if (!sent) {
      this.teardown(`Failed to initialize ${this.name} stdin`, true);
    }

    return readyPromise;
  }

  private consumeStdoutText(text: string): void {
    let incoming = text;
    while (incoming.length > 0) {
      if (this.discardingOversizedLine) {
        const nl = incoming.indexOf('\n');
        if (nl === -1) {
          // Discard interior bytes of the oversized line in O(1) memory
          return;
        }
        this.discardingOversizedLine = false;
        incoming = incoming.slice(nl + 1);
        continue;
      }

      const nl = incoming.indexOf('\n');
      if (nl !== -1) {
        if (this.lineBuf.length + nl > MAX_LINE_BUF_CHARS) {
          if (this.onOversizedLine) {
            const headSample =
              this.lineBuf.length >= OVERSIZED_LINE_HEAD_CHARS
                ? this.lineBuf.slice(0, OVERSIZED_LINE_HEAD_CHARS)
                : (this.lineBuf + incoming.slice(0, Math.min(nl, OVERSIZED_LINE_HEAD_CHARS))).slice(
                    0,
                    OVERSIZED_LINE_HEAD_CHARS,
                  );
            this.lineBuf = '';
            this.onOversizedLine(headSample);
          } else {
            this.lineBuf = '';
          }
          incoming = incoming.slice(nl + 1);
          continue;
        }
        const line = (this.lineBuf + incoming.slice(0, nl)).replace(/\r$/, '');
        this.lineBuf = '';
        this.handleFramedLine(line);
        incoming = incoming.slice(nl + 1);
        continue;
      }

      this.lineBuf += incoming;
      incoming = '';
      if (this.lineBuf.length > MAX_LINE_BUF_CHARS) {
        const headSample = this.onOversizedLine
          ? this.lineBuf.slice(0, OVERSIZED_LINE_HEAD_CHARS)
          : '';
        this.lineBuf = '';
        this.discardingOversizedLine = true;
        if (this.onOversizedLine) {
          this.onOversizedLine(headSample);
        }
      }
    }
  }

  private handleFramedLine(line: string): void {
    if (line.startsWith(this.readyPrefix)) {
      const res = this.resolveReady;
      this.resolveReady = null;
      this.rejectReady = null;
      this.syncChildRef();
      res?.();
      return;
    }
    this.onFramedLine(line);
  }
}
