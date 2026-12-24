import { spawn, type ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { trimIncompleteUtf8Tail } from './platform.js';

export interface ShellExecSpawnSpec {
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
}

export interface ShellExecDispatchOptions {
  cwd: string;
  timeoutMs: number;
  maxBytes: number;
  stdin?: string | Buffer;
  signal?: AbortSignal;
  onChunk?: (stream: 'stdout' | 'stderr', chunk: string) => void;
}

export interface ShellExecDispatchResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  stdoutTruncated?: boolean;
  stderrTruncated?: boolean;
  cwd: string;
  user: 'guiuser';
}

export interface ShellExecDispatcherOptions {
  idleTimeoutMs?: number;
  bootTimeoutMs?: number;
  onWorkerExit?: (reason: string) => void;
}

export interface ShellExecDispatcherStats {
  spawns: number;
  executions: number;
  alive: boolean;
  activeRuns: number;
}

/**
 * Thrown when the persistent guest shell worker cannot be started (e.g. missing container CLI
 * or immediate startup failure), allowing callers to fall back to cold per-call execution.
 */
export class ShellWorkerStartupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ShellWorkerStartupError';
  }
}

const MAX_LINE_BUF_CHARS = 4 * 1024 * 1024;
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_BOOT_TIMEOUT_MS = 12_000;
const ABORT_FALLBACK_TIMEOUT_MS = 1_500;

/**
 * Persistent stateless `guiuser` shell worker (bare-stdlib Python 3).
 *
 * Keeps a single `container exec` / `docker exec` / `wsl.exe` stdio channel open across
 * `execShell` calls while ALWAYS spawning an isolated `/bin/bash -lc` child process in its own
 * POSIX session/process group per invocation so `cd`, `export`, and background subprocesses never
 * leak across calls.
 */
export const SHELL_EXEC_WORKER_PY = String.raw`
import base64
import json
import os
import signal
import subprocess
import sys
import threading
import time

out_lock = threading.Lock()
runs_lock = threading.Lock()
runs = {}
global_shutdown = threading.Event()

BASE_ENV = os.environ.copy()
BASE_ENV.pop("HI0_LAUNCHER_TOKEN", None)


def emit(obj):
    data = (json.dumps(obj, ensure_ascii=False, separators=(",", ":")) + "\n").encode(
        "utf-8", errors="replace"
    )
    with out_lock:
        try:
            sys.stdout.buffer.write(data)
            sys.stdout.buffer.flush()
        except OSError:
            pass


_stdin_buf = bytearray()


def _read_stdin_line():
    while True:
        nl = _stdin_buf.find(b"\n")
        if nl != -1:
            raw = bytes(_stdin_buf[: nl + 1])
            del _stdin_buf[: nl + 1]
            return raw
        try:
            chunk = os.read(0, 65536)
        except OSError:
            chunk = b""
        if not chunk:
            if _stdin_buf:
                raw = bytes(_stdin_buf)
                _stdin_buf.clear()
                return raw
            return b""
        _stdin_buf.extend(chunk)


def _kill_proc_group(proc, grace_sec=0.4):
    if proc is None:
        return
    pid = proc.pid
    if os.name == "nt":
        try:
            proc.terminate()
        except Exception:
            pass
        try:
            proc.wait(timeout=grace_sec)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
        return
    try:
        os.killpg(pid, signal.SIGTERM)
    except ProcessLookupError:
        return
    except Exception:
        try:
            proc.terminate()
        except Exception:
            pass
    deadline = time.monotonic() + grace_sec
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            try:
                os.killpg(pid, 0)
            except ProcessLookupError:
                return
            except Exception:
                break
        time.sleep(0.02)
    try:
        os.killpg(pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass


def _run_job(run_id, command, cwd, stdin_bytes):
    state = {"proc": None, "aborted": False}
    with runs_lock:
        runs[run_id] = state

    def stream_pipe(pipe, stream_name):
        try:
            fd = pipe.fileno()
            while True:
                chunk = os.read(fd, 16384)
                if not chunk:
                    break
                emit(
                    {
                        "type": "chunk",
                        "runId": run_id,
                        "stream": stream_name,
                        "b64": base64.b64encode(chunk).decode("ascii"),
                    }
                )
        except Exception:
            pass
        finally:
            try:
                pipe.close()
            except Exception:
                pass

    def feed_stdin(pipe, payload):
        try:
            if payload:
                pipe.write(payload)
                pipe.flush()
        except Exception:
            pass
        finally:
            try:
                pipe.close()
            except Exception:
                pass

    exit_code = 1
    try:
        if state["aborted"] or global_shutdown.is_set():
            return

        work_cwd = cwd
        if not os.path.isdir(work_cwd) and work_cwd == "/workspace":
            work_cwd = None

        env = BASE_ENV.copy()
        proc = subprocess.Popen(
            ["/bin/bash", "-lc", command],
            cwd=work_cwd,
            env=env,
            stdin=subprocess.PIPE if stdin_bytes is not None else subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            start_new_session=(os.name != "nt"),
        )
        state["proc"] = proc
        if state["aborted"] or global_shutdown.is_set():
            threading.Thread(target=_kill_proc_group, args=(proc,), daemon=True).start()

        t_out = threading.Thread(target=stream_pipe, args=(proc.stdout, "stdout"), daemon=True)
        t_err = threading.Thread(target=stream_pipe, args=(proc.stderr, "stderr"), daemon=True)
        t_out.start()
        t_err.start()

        t_in = None
        if stdin_bytes is not None and proc.stdin is not None:
            t_in = threading.Thread(target=feed_stdin, args=(proc.stdin, stdin_bytes), daemon=True)
            t_in.start()

        exit_code = proc.wait()
        t_out.join(timeout=2.0)
        t_err.join(timeout=2.0)
        if t_in is not None:
            t_in.join(timeout=1.0)
    except Exception as exc:
        err_bytes = f"{exc}\n".encode("utf-8", errors="replace")
        emit(
            {
                "type": "chunk",
                "runId": run_id,
                "stream": "stderr",
                "b64": base64.b64encode(err_bytes).decode("ascii"),
            }
        )
        exit_code = 1
    finally:
        proc = state.get("proc")
        if proc is not None and proc.poll() is None:
            _kill_proc_group(proc, grace_sec=0.2)
        with runs_lock:
            runs.pop(run_id, None)
        emit({"type": "exit", "runId": run_id, "exitCode": exit_code})


def main():
    emit({"type": "ready", "ok": True})
    try:
        while True:
            raw = _read_stdin_line()
            if not raw:
                break
            line = raw.decode("utf-8", errors="replace").strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except Exception:
                continue
            mtype = msg.get("type")
            if mtype == "shutdown":
                break
            if mtype == "run":
                run_id = str(msg.get("runId") or "")
                if not run_id:
                    continue
                command = str(msg.get("command") or "")
                cwd = str(msg.get("cwd") or "/workspace")
                stdin_b64 = msg.get("stdinB64")
                stdin_bytes = None
                if isinstance(stdin_b64, str):
                    try:
                        stdin_bytes = base64.b64decode(stdin_b64.encode("ascii"))
                    except Exception:
                        stdin_bytes = b""
                threading.Thread(
                    target=_run_job,
                    args=(run_id, command, cwd, stdin_bytes),
                    daemon=True,
                ).start()
            elif mtype == "abort":
                run_id = str(msg.get("runId") or "")
                with runs_lock:
                    st = runs.get(run_id)
                if st is not None:
                    st["aborted"] = True
                    proc = st.get("proc")
                    if proc is not None:
                        threading.Thread(
                            target=_kill_proc_group,
                            args=(proc,),
                            daemon=True,
                        ).start()
    finally:
        global_shutdown.set()
        with runs_lock:
            active = list(runs.values())
        for st in active:
            st["aborted"] = True
            proc = st.get("proc")
            if proc is not None:
                _kill_proc_group(proc, grace_sec=0.2)


if __name__ == "__main__":
    main()
`;

interface ActiveShellRun {
  runId: string;
  cwd: string;
  timeoutMs: number;
  maxBytes: number;
  onChunk?: (stream: 'stdout' | 'stderr', chunk: string) => void;
  outChunks: Buffer[];
  errChunks: Buffer[];
  outBytes: number;
  errBytes: number;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  outDecoder: StringDecoder | null;
  errDecoder: StringDecoder | null;
  timedOut: boolean;
  cancelled: boolean;
  settled: boolean;
  timer: ReturnType<typeof setTimeout>;
  abortFallbackTimer?: ReturnType<typeof setTimeout>;
  onAbort: () => void;
  finish: (exitCode: number | null, overrideError?: string) => void;
}

function killWorkerHard(child: ChildProcess): void {
  try {
    child.stdin?.end();
  } catch {
    // Ignore broken pipe
  }
  setTimeout(() => {
    try {
      if (child.exitCode === null && child.signalCode === null) {
        if (process.platform === 'win32' && child.pid) {
          spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true,
          }).unref();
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
 * Stateless persistent guest shell dispatcher.
 * Reuses a single `guiuser` stdio worker across `execShell` calls to eliminate 200-600 ms
 * `container exec` / `docker exec` / `wsl.exe` cold starts while spawning a fresh isolated
 * `/bin/bash -lc` child process in its own process group per invocation.
 */
export class ShellExecDispatcher {
  private readonly buildSpawnSpec: (workerPyCode: string, cwd: string) => ShellExecSpawnSpec;
  private readonly idleTimeoutMs: number;
  private readonly bootTimeoutMs: number;
  private readonly onWorkerExit?: (reason: string) => void;

  private child: ChildProcess | null = null;
  private readyPromise: Promise<void> | null = null;
  private resolveReady: (() => void) | null = null;
  private rejectReady: ((err: Error) => void) | null = null;
  private lineBuf = '';
  private discardingOversizedLine = false;
  private stdoutDecoder = new StringDecoder('utf8');
  private stderrDecoder = new StringDecoder('utf8');
  private workerStderrTail = '';
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private runs = new Map<string, ActiveShellRun>();
  private nextRunSeq = 0;
  private spawnCount = 0;
  private execCount = 0;
  private closed = false;

  constructor(
    buildSpawnSpec: (workerPyCode: string, cwd: string) => ShellExecSpawnSpec,
    opts?: ShellExecDispatcherOptions,
  ) {
    this.buildSpawnSpec = buildSpawnSpec;
    this.idleTimeoutMs = opts?.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.bootTimeoutMs = opts?.bootTimeoutMs ?? DEFAULT_BOOT_TIMEOUT_MS;
    this.onWorkerExit = opts?.onWorkerExit;
  }

  stats(): ShellExecDispatcherStats {
    return {
      spawns: this.spawnCount,
      executions: this.execCount,
      alive: this.child !== null && this.child.exitCode === null && this.child.signalCode === null,
      activeRuns: this.runs.size,
    };
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleReap(): void {
    this.clearIdleTimer();
    if (this.closed || this.runs.size > 0 || !this.child || this.idleTimeoutMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      if (this.runs.size === 0) {
        this.teardownChild('Shell worker idle timeout reached', false);
      }
    }, this.idleTimeoutMs);
    this.idleTimer.unref();
  }

  private writeStdin(payload: Record<string, unknown>): boolean {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) return false;
    try {
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  private teardownChild(reason: string, notifyExit: boolean): void {
    this.clearIdleTimer();
    const child = this.child;
    this.child = null;
    this.lineBuf = '';
    this.discardingOversizedLine = false;
    const rej = this.rejectReady;
    this.readyPromise = null;
    this.resolveReady = null;
    this.rejectReady = null;
    if (rej) {
      rej(new ShellWorkerStartupError(reason));
    }
    for (const run of Array.from(this.runs.values())) {
      run.finish(null, reason);
    }
    this.runs.clear();
    if (child) {
      if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
        try {
          child.stdin.write(`${JSON.stringify({ type: 'shutdown' })}\n`);
        } catch {
          // Ignore
        }
      }
      killWorkerHard(child);
    }
    if (notifyExit) {
      this.onWorkerExit?.(reason);
    }
  }

  reset(): void {
    this.teardownChild('Shell worker reset', false);
  }

  close(): void {
    this.closed = true;
    this.teardownChild('Shell worker closed', false);
  }

  private appendRunBytes(run: ActiveShellRun, stream: 'stdout' | 'stderr', buf: Buffer): void {
    if (run.settled || buf.length === 0) return;
    if (stream === 'stdout') {
      if (run.outBytes < run.maxBytes) {
        const remaining = run.maxBytes - run.outBytes;
        if (buf.length > remaining) {
          run.outChunks.push(buf.subarray(0, remaining));
          run.outBytes = run.maxBytes;
          run.stdoutTruncated = true;
        } else {
          run.outChunks.push(buf);
          run.outBytes += buf.length;
        }
      } else {
        run.stdoutTruncated = true;
      }
      if (run.outDecoder) {
        const text = run.outDecoder.write(buf);
        if (text) run.onChunk?.('stdout', text);
      }
    } else {
      if (run.errBytes < run.maxBytes) {
        const remaining = run.maxBytes - run.errBytes;
        if (buf.length > remaining) {
          run.errChunks.push(buf.subarray(0, remaining));
          run.errBytes = run.maxBytes;
          run.stderrTruncated = true;
        } else {
          run.errChunks.push(buf);
          run.errBytes += buf.length;
        }
      } else {
        run.stderrTruncated = true;
      }
      if (run.errDecoder) {
        const text = run.errDecoder.write(buf);
        if (text) run.onChunk?.('stderr', text);
      }
    }
  }

  private consumeStdoutText(text: string): void {
    let incoming = text;
    while (incoming.length > 0) {
      if (this.discardingOversizedLine) {
        const nl = incoming.indexOf('\n');
        if (nl === -1) return;
        this.discardingOversizedLine = false;
        incoming = incoming.slice(nl + 1);
        continue;
      }

      const nl = incoming.indexOf('\n');
      if (nl !== -1) {
        if (this.lineBuf.length + nl > MAX_LINE_BUF_CHARS) {
          this.lineBuf = '';
          incoming = incoming.slice(nl + 1);
          continue;
        }
        const line = (this.lineBuf + incoming.slice(0, nl)).replace(/\r$/, '');
        this.lineBuf = '';
        if (line) {
          this.handleFramedLine(line);
        }
        incoming = incoming.slice(nl + 1);
        continue;
      }

      this.lineBuf += incoming;
      incoming = '';
      if (this.lineBuf.length > MAX_LINE_BUF_CHARS) {
        this.lineBuf = '';
        this.discardingOversizedLine = true;
      }
    }
  }

  private handleFramedLine(line: string): void {
    let frame: {
      type?: string;
      runId?: string;
      stream?: string;
      b64?: string;
      chunk?: string;
      exitCode?: number;
    };
    try {
      frame = JSON.parse(line) as typeof frame;
    } catch {
      return;
    }
    if (!frame || typeof frame !== 'object') return;

    if (frame.type === 'ready') {
      const res = this.resolveReady;
      this.resolveReady = null;
      this.rejectReady = null;
      res?.();
      return;
    }

    if (frame.type === 'chunk') {
      const run = frame.runId ? this.runs.get(frame.runId) : undefined;
      if (!run || run.settled) return;
      const stream = frame.stream === 'stderr' ? 'stderr' : 'stdout';
      if (typeof frame.b64 === 'string' && frame.b64.length > 0) {
        this.appendRunBytes(run, stream, Buffer.from(frame.b64, 'base64'));
      } else if (typeof frame.chunk === 'string' && frame.chunk.length > 0) {
        this.appendRunBytes(run, stream, Buffer.from(frame.chunk, 'utf8'));
      }
      return;
    }

    if (frame.type === 'exit') {
      const run = frame.runId ? this.runs.get(frame.runId) : undefined;
      if (run) {
        run.finish(typeof frame.exitCode === 'number' ? frame.exitCode : null);
      }
    }
  }

  private abortRun(run: ActiveShellRun): void {
    this.writeStdin({ type: 'abort', runId: run.runId });
    if (!run.abortFallbackTimer) {
      run.abortFallbackTimer = setTimeout(() => {
        if (!run.settled) {
          run.finish(null);
        }
      }, ABORT_FALLBACK_TIMEOUT_MS);
      run.abortFallbackTimer.unref();
    }
  }

  private async ensureReady(): Promise<void> {
    if (this.closed) {
      throw new ShellWorkerStartupError('Shell worker is closed');
    }
    if (this.child && this.child.exitCode === null && this.child.signalCode === null && this.readyPromise) {
      return this.readyPromise;
    }

    let spec: ShellExecSpawnSpec;
    try {
      spec = this.buildSpawnSpec(SHELL_EXEC_WORKER_PY, '/workspace');
    } catch (err) {
      throw new ShellWorkerStartupError(
        `Failed to build shell worker spawn spec: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    this.lineBuf = '';
    this.discardingOversizedLine = false;
    this.stdoutDecoder = new StringDecoder('utf8');
    this.stderrDecoder = new StringDecoder('utf8');
    this.workerStderrTail = '';

    let child: ChildProcess;
    try {
      child = spawn(spec.command, spec.args, {
        env: spec.env ?? process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      throw new ShellWorkerStartupError(
        `Failed to spawn shell worker: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    child.stdin?.on('error', () => {
      // Ignore async EPIPE when worker exits
    });
    this.child = child;
    this.spawnCount += 1;

    const readyPromise = new Promise<void>((resolve, reject) => {
      const bootTimer = setTimeout(() => {
        if (this.rejectReady === wrappedReject) {
          this.teardownChild('Shell worker timed out during startup', true);
        }
      }, this.bootTimeoutMs);
      bootTimer.unref();

      const wrappedResolve = () => {
        clearTimeout(bootTimer);
        resolve();
      };
      const wrappedReject = (err: Error) => {
        clearTimeout(bootTimer);
        reject(err);
      };

      this.resolveReady = wrappedResolve;
      this.rejectReady = wrappedReject;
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
      this.workerStderrTail = (this.workerStderrTail + text).slice(-2048);
    });

    child.on('error', (err) => {
      if (this.child !== child) return;
      this.teardownChild(`Shell worker spawn error: ${err.message}`, true);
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
      this.clearIdleTimer();
      this.child = null;
      const rej = this.rejectReady;
      this.readyPromise = null;
      this.resolveReady = null;
      this.rejectReady = null;
      const detail = this.workerStderrTail.trim();
      const startupReason = `Shell worker exited during startup (code ${code})${detail ? `: ${detail}` : ''}`;
      const runtimeReason = `Shell worker exited unexpectedly (code ${code})${detail ? `: ${detail}` : ''}`;
      if (rej) {
        rej(new ShellWorkerStartupError(startupReason));
      }
      for (const run of Array.from(this.runs.values())) {
        run.finish(null, runtimeReason);
      }
      this.runs.clear();
      this.onWorkerExit?.(rej ? startupReason : runtimeReason);
    });

    return readyPromise;
  }

  async execute(
    command: string,
    options: ShellExecDispatchOptions,
  ): Promise<ShellExecDispatchResult> {
    if (options.signal?.aborted) {
      return {
        exitCode: 130,
        stdout: '',
        stderr: 'Job cancelled',
        cwd: options.cwd,
        user: 'guiuser',
      };
    }

    this.clearIdleTimer();
    await this.ensureReady();

    if (options.signal?.aborted) {
      this.scheduleIdleReap();
      return {
        exitCode: 130,
        stdout: '',
        stderr: 'Job cancelled',
        cwd: options.cwd,
        user: 'guiuser',
      };
    }

    this.execCount += 1;
    const runId = `sh_${++this.nextRunSeq}`;
    const timeoutMs = options.timeoutMs;
    const maxBytes = options.maxBytes;

    return await new Promise<ShellExecDispatchResult>((resolveResult) => {
      const decodeCollected = (run: ActiveShellRun) => {
        if (run.outDecoder) {
          const rem = run.outDecoder.end();
          if (rem) run.onChunk?.('stdout', rem);
        }
        if (run.errDecoder) {
          const rem = run.errDecoder.end();
          if (rem) run.onChunk?.('stderr', rem);
        }
        const rawOut = Buffer.concat(run.outChunks);
        const rawErr = Buffer.concat(run.errChunks);
        const safeOut = run.stdoutTruncated ? trimIncompleteUtf8Tail(rawOut) : rawOut;
        const safeErr = run.stderrTruncated ? trimIncompleteUtf8Tail(rawErr) : rawErr;
        return {
          stdout: safeOut.toString('utf8'),
          stderr: safeErr.toString('utf8'),
        };
      };

      const run: ActiveShellRun = {
        runId,
        cwd: options.cwd,
        timeoutMs,
        maxBytes,
        onChunk: options.onChunk,
        outChunks: [],
        errChunks: [],
        outBytes: 0,
        errBytes: 0,
        stdoutTruncated: false,
        stderrTruncated: false,
        outDecoder: options.onChunk ? new StringDecoder('utf8') : null,
        errDecoder: options.onChunk ? new StringDecoder('utf8') : null,
        timedOut: false,
        cancelled: false,
        settled: false,
        timer: setTimeout(() => {
          run.timedOut = true;
          this.abortRun(run);
        }, timeoutMs),
        onAbort: () => {
          run.cancelled = true;
          this.abortRun(run);
        },
        finish: (code, overrideError) => {
          if (run.settled) return;
          run.settled = true;
          clearTimeout(run.timer);
          if (run.abortFallbackTimer) {
            clearTimeout(run.abortFallbackTimer);
          }
          if (options.signal) {
            options.signal.removeEventListener('abort', run.onAbort);
          }
          this.runs.delete(runId);
          this.scheduleIdleReap();

          const { stdout, stderr } = decodeCollected(run);
          resolveResult({
            exitCode: run.cancelled
              ? 130
              : run.timedOut
                ? 124
                : typeof code === 'number'
                  ? code
                  : 1,
            stdout,
            stderr: run.cancelled
              ? `${stderr}${stderr ? '\n' : ''}Job cancelled`
              : run.timedOut
                ? `${stderr}${stderr ? '\n' : ''}Command timed out after ${timeoutMs}ms`
                : overrideError
                  ? stderr || overrideError
                  : stderr,
            ...(run.stdoutTruncated ? { stdoutTruncated: true } : {}),
            ...(run.stderrTruncated ? { stderrTruncated: true } : {}),
            cwd: run.cwd,
            user: 'guiuser',
          });
        },
      };
      run.timer.unref();

      if (options.signal) {
        if (options.signal.aborted) {
          run.cancelled = true;
          run.finish(null);
          return;
        }
        options.signal.addEventListener('abort', run.onAbort, { once: true });
      }

      this.runs.set(runId, run);
      const stdinB64 =
        options.stdin === undefined
          ? null
          : Buffer.isBuffer(options.stdin)
            ? options.stdin.toString('base64')
            : Buffer.from(String(options.stdin), 'utf8').toString('base64');

      const sent = this.writeStdin({
        type: 'run',
        runId,
        command,
        cwd: options.cwd,
        stdinB64,
      });
      if (!sent) {
        run.finish(null, 'Failed to write command to persistent shell worker');
      }
    });
  }
}
