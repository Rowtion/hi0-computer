import { spawn, type ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { spawnDetachedSafely } from './emitter-lifecycle.js';
import type { GuestExecSpec } from './vm-driver.js';

const MAX_LINE_BUF_CHARS = 4 * 1024 * 1024;
const OVERSIZED_PREFIX_SAMPLE_CHARS = 2048;

interface RefableHandle {
  ref?: () => void;
  unref?: () => void;
}

export interface PersistentSupervisorRun {
  runId: string;
  settled: boolean;
  hasOutput: boolean;
  retried: boolean;
  child: ChildProcess | null;
  timedOut: boolean;
  abortFallbackTimer?: ReturnType<typeof setTimeout>;
  retryAfterStdinError: () => void;
}

interface KillSupervisorChildHardOptions {
  subsystem?: string;
  sendShutdown?: boolean;
}

/**
 * Hard-teardown helper for persistent guest supervisor children.
 * Sends an optional graceful shutdown frame, closes stdin, destroys stdout/stderr pipes,
 * unrefs the child handle, and escalates via `spawnDetachedSafely('taskkill', ...)` on
 * Windows or SIGTERM -> SIGKILL on POSIX.
 */
export function killSupervisorChildHard(
  child: ChildProcess,
  options?: KillSupervisorChildHardOptions,
): void {
  const subsystem = options?.subsystem ?? 'persistent-guest-supervisor';
  const sendShutdown = options?.sendShutdown ?? true;

  if (
    sendShutdown &&
    child.stdin &&
    !child.stdin.destroyed &&
    child.stdin.writable &&
    !child.stdin.writableEnded
  ) {
    try {
      child.stdin.write(`${JSON.stringify({ type: 'shutdown' })}\n`, () => {
        // Ignore async broken pipe during teardown
      });
    } catch {
      // Ignore broken pipe
    }
  }
  try {
    child.stdin?.end();
  } catch {
    // Ignore
  }
  try {
    child.stdout?.destroy();
  } catch {
    // Ignore
  }
  try {
    child.stderr?.destroy();
  } catch {
    // Ignore
  }
  try {
    child.unref();
  } catch {
    // Ignore
  }
  setTimeout(() => {
    try {
      if (child.exitCode === null && child.signalCode === null) {
        if (process.platform === 'win32' && child.pid) {
          spawnDetachedSafely(
            'taskkill',
            ['/PID', String(child.pid), '/T', '/F'],
            {
              stdio: 'ignore',
              windowsHide: true,
            },
            {
              subsystem,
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
 * Shared abstract base class for persistent stdio Python guest supervisors
 * (`CodeModeDispatcher` and `ShellDispatcher`).
 *
 * Centralizes child spawning, Windows pipe error guards, NDJSON line framing,
 * idle/boot timers, handle ref-counting (`bootWaiters` / `syncChildRef`),
 * stdin error retries, abort fallback timeouts, and hardened child teardown.
 */
export abstract class PersistentGuestSupervisor<TRun extends PersistentSupervisorRun> {
  protected readonly idleTimeoutMs: number;
  protected readonly bootTimeoutMs: number;
  protected readonly displayName: string;
  protected readonly subsystem: string;
  protected readonly abortFallbackMs: number;

  protected child: ChildProcess | null = null;
  protected readyPromise: Promise<void> | null = null;
  protected resolveReady: (() => void) | null = null;
  protected rejectReady: ((err: Error) => void) | null = null;
  protected lineBuf = '';
  protected discardingOversizedLine = false;
  protected stdoutDecoder = new StringDecoder('utf8');
  protected stderrDecoder = new StringDecoder('utf8');
  protected idleTimer: ReturnType<typeof setTimeout> | null = null;
  protected bootTimer: ReturnType<typeof setTimeout> | null = null;
  protected bootWaiters = 0;
  protected runs = new Map<string, TRun>();
  protected nextRunSeq = 0;
  protected spawnCount = 0;
  protected execCount = 0;
  protected closed = false;

  protected constructor(config: {
    displayName: string;
    subsystem: string;
    idleTimeoutMs: number;
    bootTimeoutMs: number;
    abortFallbackMs: number;
  }) {
    this.displayName = config.displayName;
    this.subsystem = config.subsystem;
    this.idleTimeoutMs = config.idleTimeoutMs;
    this.bootTimeoutMs = config.bootTimeoutMs;
    this.abortFallbackMs = config.abortFallbackMs;
  }

  protected abstract buildSupervisorSpawnSpec(): GuestExecSpec;
  protected abstract buildInitPayload(): Record<string, unknown>;
  protected abstract handleFramedLine(line: string): void;
  protected abstract handleStderrText(text: string): void;
  protected abstract isRunAborted(run: TRun): boolean;
  protected abstract finishRunOnAbort(run: TRun): void;
  protected abstract finishRunOnFailure(run: TRun, reason: string): void;

  protected handleOversizedLinePrefix(_headSample: string): void {
    // Optional subclass hook (e.g. CodeModeDispatcher PAYLOAD_TOO_LARGE replies)
  }

  protected createBootError(reason: string): Error {
    return new Error(reason);
  }

  protected formatStartupExitReason(code: number | null): string {
    return `${this.displayName} exited unexpectedly (code ${code ?? 'null'})`;
  }

  protected onSupervisorFailure(_reason: string): void {
    // Optional subclass hook (e.g. ShellDispatcher onFailure callback)
  }

  protected onChildSpawned(_child: ChildProcess): void {
    // Optional subclass hook (e.g. process exit registry)
  }

  protected onChildCleared(): void {
    // Optional subclass hook (e.g. process exit registry cleanup)
  }

  stats(): { spawns: number; executions: number; alive: boolean } {
    return {
      spawns: this.spawnCount,
      executions: this.execCount,
      alive: this.child !== null && this.child.exitCode === null && this.child.signalCode === null,
    };
  }

  protected clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  protected clearBootTimer(): void {
    if (this.bootTimer) {
      clearTimeout(this.bootTimer);
      this.bootTimer = null;
    }
  }

  protected syncChildRef(): void {
    const keepAlive = this.runs.size > 0 || this.bootWaiters > 0;
    const child = this.child;
    if (child) {
      if (keepAlive) {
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
    if (this.bootTimer) {
      if (keepAlive) {
        this.bootTimer.ref();
      } else {
        this.bootTimer.unref();
      }
    }
  }

  protected markReady(): void {
    const res = this.resolveReady;
    this.resolveReady = null;
    this.rejectReady = null;
    this.syncChildRef();
    res?.();
  }

  protected scheduleIdleReap(): void {
    this.clearIdleTimer();
    this.syncChildRef();
    if (
      this.closed ||
      this.runs.size > 0 ||
      this.bootWaiters > 0 ||
      !this.child ||
      this.idleTimeoutMs <= 0
    ) {
      return;
    }
    this.idleTimer = setTimeout(() => {
      if (this.runs.size === 0 && this.bootWaiters === 0) {
        this.teardownChild('Idle timeout reached', false);
      }
    }, this.idleTimeoutMs);
    this.idleTimer.unref();
  }

  protected writeStdin(
    payload: Record<string, unknown>,
    onAsyncError?: (err: Error) => void,
  ): boolean {
    const child = this.child;
    const stdin = child?.stdin;
    if (
      !child ||
      child.exitCode !== null ||
      child.signalCode !== null ||
      !stdin ||
      stdin.destroyed ||
      !stdin.writable ||
      stdin.writableEnded
    ) {
      return false;
    }
    try {
      stdin.write(`${JSON.stringify(payload)}\n`, (err) => {
        if (!err) return;
        if (onAsyncError) {
          onAsyncError(err);
        } else if (this.child === child) {
          this.handleStdinError(child, err);
        }
      });
      return true;
    } catch {
      return false;
    }
  }

  protected handleStdinError(child: ChildProcess, err: Error): void {
    if (this.child !== child) return;
    const retryableRuns: TRun[] = [];
    for (const run of Array.from(this.runs.values())) {
      if (run.settled || run.child !== child) continue;
      if (run.timedOut || this.isRunAborted(run)) {
        this.finishRunOnAbort(run);
        continue;
      }
      if (!run.hasOutput && !run.retried) {
        run.retried = true;
        run.child = null;
        this.runs.delete(run.runId);
        retryableRuns.push(run);
      }
    }
    this.teardownChild(`${this.displayName} stdin error: ${err.message}`, true);
    for (const run of retryableRuns) {
      run.retryAfterStdinError();
    }
  }

  protected teardownChild(reason: string, isFailure = false): void {
    this.clearIdleTimer();
    this.clearBootTimer();
    const child = this.child;
    this.child = null;
    this.lineBuf = '';
    this.discardingOversizedLine = false;
    const rej = this.rejectReady;
    this.readyPromise = null;
    this.resolveReady = null;
    this.rejectReady = null;
    if (rej) {
      rej(this.createBootError(reason));
    }
    for (const run of Array.from(this.runs.values())) {
      this.finishRunOnFailure(run, reason);
    }
    this.runs.clear();
    if (isFailure) {
      this.onSupervisorFailure(reason);
    }
    if (child) {
      killSupervisorChildHard(child, { subsystem: this.subsystem });
    }
    this.onChildCleared();
  }

  reset(): void {
    this.teardownChild(`${this.displayName} reset`, false);
  }

  close(): void {
    this.closed = true;
    this.teardownChild(`${this.displayName} closed`, false);
  }

  protected consumeStdoutText(text: string): void {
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
          const headSample =
            this.lineBuf.length >= OVERSIZED_PREFIX_SAMPLE_CHARS
              ? this.lineBuf.slice(0, OVERSIZED_PREFIX_SAMPLE_CHARS)
              : (this.lineBuf + incoming.slice(0, Math.min(nl, OVERSIZED_PREFIX_SAMPLE_CHARS))).slice(
                  0,
                  OVERSIZED_PREFIX_SAMPLE_CHARS,
                );
          this.lineBuf = '';
          this.handleOversizedLinePrefix(headSample);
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
        const headSample = this.lineBuf.slice(0, OVERSIZED_PREFIX_SAMPLE_CHARS);
        this.lineBuf = '';
        this.discardingOversizedLine = true;
        this.handleOversizedLinePrefix(headSample);
      }
    }
  }

  protected abortRun(run: TRun): void {
    if (run.settled) return;
    const child = run.child;
    if (!child) {
      this.finishRunOnAbort(run);
      return;
    }
    const handleAbortWriteFailure = () => {
      if (!run.settled) {
        this.finishRunOnAbort(run);
      }
      if (this.child === child) {
        this.teardownChild(`Failed to write abort frame to ${this.displayName} stdin`, true);
      }
    };
    const sent = this.writeStdin({ type: 'abort', runId: run.runId }, () => {
      handleAbortWriteFailure();
    });
    if (!sent) {
      handleAbortWriteFailure();
      return;
    }
    if (!run.abortFallbackTimer) {
      run.abortFallbackTimer = setTimeout(() => {
        if (!run.settled) {
          this.finishRunOnAbort(run);
          if (this.child === child) {
            this.teardownChild(`${this.displayName} did not respond to abort`, true);
          }
        }
      }, this.abortFallbackMs);
      run.abortFallbackTimer.unref();
    }
  }

  /**
   * Eagerly boots the persistent guest supervisor in the background so the first
   * execution avoids cold-start latency. Swallows startup errors so background
   * warmup never crashes the hub.
   */
  async warmup(options?: { keepAlive?: boolean }): Promise<void> {
    if (this.closed) return;
    try {
      await this.ensureReady(options?.keepAlive ?? true);
      if (!this.closed && this.runs.size === 0) {
        this.scheduleIdleReap();
      }
    } catch {
      // Non-fatal: next execute() will retry ensureReady() on demand
    }
  }

  protected async ensureReady(keepAlive = false): Promise<void> {
    if (this.closed) {
      throw this.createBootError(`${this.displayName} is closed`);
    }
    if (keepAlive) {
      this.bootWaiters += 1;
      this.clearIdleTimer();
      this.syncChildRef();
    }

    try {
      if (
        this.child &&
        this.child.exitCode === null &&
        this.child.signalCode === null &&
        this.readyPromise
      ) {
        await this.readyPromise;
        return;
      }

      const spec = this.buildSupervisorSpawnSpec();
      this.lineBuf = '';
      this.discardingOversizedLine = false;
      this.stdoutDecoder = new StringDecoder('utf8');
      this.stderrDecoder = new StringDecoder('utf8');

      const child = spawn(spec.command, spec.args, {
        env: spec.env ?? process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      child.stdin?.on('error', (err) => {
        if (this.child !== child) return;
        this.handleStdinError(child, err);
      });
      child.stdout?.on('error', () => {
        // Ignore Windows pipe ECONNRESET during teardown/taskkill
      });
      child.stderr?.on('error', () => {
        // Ignore Windows pipe ECONNRESET during teardown/taskkill
      });
      this.child = child;
      this.spawnCount += 1;
      this.onChildSpawned(child);
      this.syncChildRef();

      const readyPromise = new Promise<void>((resolve, reject) => {
        this.clearBootTimer();
        const bootTimer = setTimeout(() => {
          if (this.child === child && this.bootTimer === bootTimer && Boolean(this.rejectReady)) {
            this.teardownChild(`${this.displayName} timed out during startup`, true);
          }
        }, this.bootTimeoutMs);
        this.bootTimer = bootTimer;
        this.syncChildRef();

        this.resolveReady = () => {
          clearTimeout(bootTimer);
          if (this.bootTimer === bootTimer) {
            this.bootTimer = null;
          }
          resolve();
        };
        this.rejectReady = (err: Error) => {
          clearTimeout(bootTimer);
          if (this.bootTimer === bootTimer) {
            this.bootTimer = null;
          }
          reject(err);
        };
      });
      this.readyPromise = readyPromise;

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
        if (!text) return;
        this.handleStderrText(text);
      });

      child.on('error', (err) => {
        if (this.child !== child) return;
        this.teardownChild(`${this.displayName} error: ${err.message}`, true);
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
        this.clearBootTimer();
        const rej = this.rejectReady;
        this.readyPromise = null;
        this.resolveReady = null;
        this.rejectReady = null;

        const unexpectedReason = `${this.displayName} exited unexpectedly (code ${code ?? 'null'})`;
        if (rej) {
          rej(this.createBootError(this.formatStartupExitReason(code)));
        }
        for (const run of Array.from(this.runs.values())) {
          this.finishRunOnFailure(run, unexpectedReason);
        }
        this.runs.clear();
        if (!this.closed) {
          this.onSupervisorFailure(unexpectedReason);
        }
        this.onChildCleared();
      });

      const sent = this.writeStdin(this.buildInitPayload());
      if (!sent) {
        this.teardownChild(`Failed to initialize ${this.displayName} stdin`, true);
      }

      await readyPromise;
    } finally {
      if (keepAlive) {
        this.bootWaiters = Math.max(0, this.bootWaiters - 1);
        this.syncChildRef();
      }
    }
  }
}
