import { spawn, type ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { trimIncompleteUtf8Tail } from './platform.js';
import type { GuestExecSpec, ShellExecResult } from './vm-driver.js';

const SHELL_READY_PREFIX = '__HI0_SH_READY__ ';
const SHELL_STDOUT_PREFIX = '__HI0_SH_STDOUT__ ';
const SHELL_STDERR_PREFIX = '__HI0_SH_STDERR__ ';
const SHELL_EXIT_PREFIX = '__HI0_SH_EXIT__ ';

const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_BOOT_TIMEOUT_MS = 12_000;
const DEFAULT_PROXY_ENV_PATH = '/run/hi0-proxy.env';
const MAX_LINE_BUF_CHARS = 4 * 1024 * 1024;
const STDIN_CHUNK_BYTES = 64 * 1024;

interface RefableHandle {
  ref?: () => void;
  unref?: () => void;
}

const activeShellDispatchers = new Set<ShellDispatcher>();
let shellExitHookRegistered = false;

function registerShellDispatcherExitHook(): void {
  if (shellExitHookRegistered) return;
  shellExitHookRegistered = true;
  process.once('exit', () => {
    for (const disp of Array.from(activeShellDispatchers)) {
      disp.close();
    }
  });
}

export interface ShellDispatcherOptions {
  /** Idle inactivity timeout before reaping the persistent supervisor (default: 30 minutes). */
  idleTimeoutMs?: number;
  /** Startup timeout waiting for supervisor ready frame (default: 12 seconds). */
  bootTimeoutMs?: number;
  /** Path to dynamic proxy env file refreshed before each run (default: /run/hi0-proxy.env). */
  proxyEnvPath?: string;
  /** Optional callback invoked when the persistent supervisor fails or exits unexpectedly. */
  onFailure?: (reason: string) => void;
}

export interface ShellDispatcherExecOptions {
  cwd: string;
  timeoutMs: number;
  maxBytes: number;
  stdin?: string | Buffer;
  signal?: AbortSignal;
  onChunk?: (stream: 'stdout' | 'stderr', chunk: string) => void;
}

export interface ShellDispatcherStats {
  spawns: number;
  executions: number;
  alive: boolean;
}

/**
 * Typed error raised when the persistent shell supervisor fails to boot before a command
 * is dispatched, allowing callers to invalidate readiness and fall back cleanly.
 */
export class ShellDispatcherBootError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ShellDispatcherBootError';
  }
}

/**
 * Stateless persistent guest shell supervisor (`guiuser` bare stdlib Python).
 *
 * Keeps a single capability-locked stdio channel open across `execShell` calls to eliminate
 * 200-600ms container CLI / `wsl.exe` + `/bin/bash -lc` login-shell startup latency on every
 * command, while ALWAYS spawning a brand-new `/bin/bash -c` child in its own POSIX session
 * (`start_new_session=True`) per command for zero state leakage.
 */
export const SHELL_DISPATCHER_PY = String.raw`
import base64
import json
import os
import queue
import selectors
import signal
import subprocess
import sys
import threading
import time

READY_PREFIX = "${SHELL_READY_PREFIX}"
STDOUT_PREFIX = "${SHELL_STDOUT_PREFIX}"
STDERR_PREFIX = "${SHELL_STDERR_PREFIX}"
EXIT_PREFIX = "${SHELL_EXIT_PREFIX}"

ALLOWED_PROXY_KEYS = {
    "HI0_EGRESS_PROXY_URL",
    "HI0_EGRESS_PROXY_PORT",
    "HI0_HOST_GATEWAY_IP",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
}
CLEARABLE_PROXY_KEYS = ALLOWED_PROXY_KEYS - {"HI0_HOST_GATEWAY_IP"}

out_lock = threading.Lock()
runs_lock = threading.Lock()
runs = {}
global_shutdown = threading.Event()


def emit(prefix, obj):
    data = (prefix + json.dumps(obj, ensure_ascii=False) + "\n").encode("utf-8", errors="replace")
    with out_lock:
        sys.stdout.buffer.write(data)
        sys.stdout.buffer.flush()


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


def _capture_login_env():
    env = os.environ.copy()
    try:
        res = subprocess.run(
            ["/bin/bash", "-lc", "env -0"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=5.0,
        )
        if res.returncode == 0 and res.stdout:
            parsed = {}
            for entry in res.stdout.split(b"\x00"):
                if not entry or b"=" not in entry:
                    continue
                k_b, v_b = entry.split(b"=", 1)
                k = k_b.decode("utf-8", errors="surrogateescape")
                v = v_b.decode("utf-8", errors="surrogateescape")
                if k:
                    parsed[k] = v
            if parsed:
                env = parsed
    except Exception:
        pass
    for volatile_key in ("PWD", "OLDPWD", "SHLVL", "_", "HI0_LAUNCHER_TOKEN"):
        env.pop(volatile_key, None)
    return env


def _load_proxy_env(env, proxy_env_path):
    if not proxy_env_path:
        return
    for pk in CLEARABLE_PROXY_KEYS:
        env.pop(pk, None)
    try:
        if os.path.isfile(proxy_env_path) and not os.path.islink(proxy_env_path):
            with open(proxy_env_path, "r", encoding="utf-8", errors="ignore") as pf:
                for raw_line in pf:
                    line = raw_line.strip()
                    if not line or line.startswith("#"):
                        continue
                    if line.startswith("export "):
                        line = line[len("export "):].strip()
                    if "=" not in line:
                        continue
                    pk, pv = line.split("=", 1)
                    pk = pk.strip()
                    if pk not in ALLOWED_PROXY_KEYS:
                        continue
                    pv = pv.strip()
                    if len(pv) >= 2 and pv[0] == pv[-1] and pv[0] in ("'", '"'):
                        pv = pv[1:-1]
                    if pv:
                        env[pk] = pv
    except OSError:
        pass


def _terminate_proc_group(proc, grace_sec=0.4):
    if proc is None:
        return
    try:
        if proc.poll() is not None:
            return
    except Exception:
        return

    pgid = None
    if os.name != "nt":
        try:
            pgid = os.getpgid(proc.pid)
        except Exception:
            pgid = None

    try:
        if pgid is not None:
            os.killpg(pgid, signal.SIGTERM)
        else:
            proc.terminate()
    except Exception:
        try:
            proc.terminate()
        except Exception:
            pass

    if grace_sec > 0:
        try:
            proc.wait(timeout=grace_sec)
        except Exception:
            pass

    try:
        if pgid is not None:
            os.killpg(pgid, signal.SIGKILL)
        elif proc.poll() is None:
            proc.kill()
    except Exception:
        try:
            if proc.poll() is None:
                proc.kill()
        except Exception:
            pass


def _abort_run_async(state):
    proc = state.get("proc")
    if proc is not None:
        _terminate_proc_group(proc, grace_sec=0.4)


def _run_job(run_id, command, cwd, has_stdin, state, base_env, proxy_env_path):
    def feed_stdin(pipe):
        q = state["stdin_queue"]
        try:
            while not state["aborted"] and not global_shutdown.is_set():
                try:
                    item = q.get(timeout=0.1)
                except queue.Empty:
                    if state["proc"] is not None and state["proc"].poll() is not None:
                        break
                    continue
                if item is None:
                    break
                try:
                    pipe.write(item)
                    pipe.flush()
                except Exception:
                    break
        finally:
            try:
                pipe.close()
            except Exception:
                pass

    exit_code = 1
    t_in = None
    selector = None
    try:
        if state["aborted"] or global_shutdown.is_set():
            return

        env = base_env.copy()
        _load_proxy_env(env, proxy_env_path)
        env.pop("HI0_LAUNCHER_TOKEN", None)

        work_cwd = (
            cwd
            if (cwd and os.path.isdir(cwd))
            else ("/workspace" if os.path.isdir("/workspace") else os.getcwd())
        )
        env["PWD"] = work_cwd

        proc = subprocess.Popen(
            ["/bin/bash", "-c", command],
            cwd=work_cwd,
            env=env,
            stdin=subprocess.PIPE if has_stdin else subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            start_new_session=(os.name != "nt"),
        )
        state["proc"] = proc

        if state["aborted"] or global_shutdown.is_set():
            _terminate_proc_group(proc, grace_sec=0.2)

        if has_stdin and proc.stdin is not None:
            t_in = threading.Thread(target=feed_stdin, args=(proc.stdin,), daemon=True)
            t_in.start()

        selector = selectors.DefaultSelector()
        for pipe, prefix in ((proc.stdout, STDOUT_PREFIX), (proc.stderr, STDERR_PREFIX)):
            if pipe is not None:
                try:
                    os.set_blocking(pipe.fileno(), False)
                except Exception:
                    pass
                selector.register(pipe, selectors.EVENT_READ, prefix)

        polled_exit = None
        drain_deadline = None
        while selector.get_map():
            if polled_exit is None:
                polled = proc.poll()
                if polled is not None:
                    polled_exit = polled
                    drain_deadline = time.monotonic() + 0.2
            if drain_deadline is not None and time.monotonic() >= drain_deadline:
                break
            timeout = 0.0 if drain_deadline is not None else 0.05
            events = selector.select(timeout=timeout)
            if not events:
                if drain_deadline is not None:
                    break
                continue
            for key, _ in events:
                pipe_obj = key.fileobj
                prefix = key.data
                try:
                    chunk = os.read(key.fd, 16384)
                except BlockingIOError:
                    continue
                except OSError:
                    chunk = b""
                if not chunk:
                    try:
                        selector.unregister(pipe_obj)
                    except Exception:
                        pass
                    continue
                emit(prefix, {"runId": run_id, "dataB64": base64.b64encode(chunk).decode("ascii")})

        exit_code = polled_exit if polled_exit is not None else proc.wait()
    except Exception as exc:
        err_bytes = (str(exc) + "\n").encode("utf-8", errors="replace")
        emit(STDERR_PREFIX, {"runId": run_id, "dataB64": base64.b64encode(err_bytes).decode("ascii")})
        exit_code = 1
    finally:
        proc = state.get("proc")
        if proc is not None and proc.poll() is None:
            _terminate_proc_group(proc, grace_sec=0.2)
        if selector is not None:
            for key in list(selector.get_map().values()):
                try:
                    selector.unregister(key.fileobj)
                except Exception:
                    pass
            try:
                selector.close()
            except Exception:
                pass
        if proc is not None:
            for pipe in (proc.stdout, proc.stderr):
                if pipe is not None:
                    try:
                        pipe.close()
                    except Exception:
                        pass
            if t_in is None and proc.stdin is not None:
                try:
                    proc.stdin.close()
                except Exception:
                    pass
        if t_in is not None:
            state["stdin_queue"].put(None)
            t_in.join(timeout=1.0)
        with runs_lock:
            runs.pop(run_id, None)
        emit(EXIT_PREFIX, {"runId": run_id, "exitCode": exit_code})


def main():
    raw_init = _read_stdin_line()
    if not raw_init:
        return
    try:
        init = json.loads(raw_init.decode("utf-8", errors="replace"))
    except Exception:
        return
    if init.get("type") == "shutdown":
        return

    proxy_env_path = str(init.get("proxyEnvPath") or "/run/hi0-proxy.env")
    base_env = _capture_login_env()
    emit(READY_PREFIX, {"ok": True})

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
                has_stdin = bool(msg.get("hasStdin"))
                state = {
                    "proc": None,
                    "aborted": False,
                    "stdin_queue": queue.Queue(),
                }
                with runs_lock:
                    runs[run_id] = state
                threading.Thread(
                    target=_run_job,
                    args=(run_id, command, cwd, has_stdin, state, base_env, proxy_env_path),
                    daemon=True,
                ).start()
            elif mtype == "stdin":
                run_id = str(msg.get("runId") or "")
                if not run_id:
                    continue
                with runs_lock:
                    st = runs.get(run_id)
                if st is None:
                    continue
                data_b64 = msg.get("dataB64")
                if isinstance(data_b64, str) and data_b64:
                    try:
                        st["stdin_queue"].put(base64.b64decode(data_b64))
                    except Exception:
                        pass
                if msg.get("eof"):
                    st["stdin_queue"].put(None)
            elif mtype == "abort":
                run_id = str(msg.get("runId") or "")
                with runs_lock:
                    st = runs.get(run_id)
                if st is not None:
                    st["aborted"] = True
                    st["stdin_queue"].put(None)
                    threading.Thread(target=_abort_run_async, args=(st,), daemon=True).start()
    finally:
        global_shutdown.set()
        with runs_lock:
            active = list(runs.values())
        for st in active:
            st["aborted"] = True
            st["stdin_queue"].put(None)
            _terminate_proc_group(st.get("proc"), grace_sec=0.2)


if __name__ == "__main__":
    main()
`;

function killSupervisorHard(child: ChildProcess): void {
  if (child.stdin && !child.stdin.destroyed && child.stdin.writable && !child.stdin.writableEnded) {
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

interface ShellRunState {
  runId: string;
  cwd: string;
  timeoutMs: number;
  maxBytes: number;
  outChunks: Buffer[];
  errChunks: Buffer[];
  outBytes: number;
  errBytes: number;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  outDecoder: StringDecoder | null;
  errDecoder: StringDecoder | null;
  onChunk?: (stream: 'stdout' | 'stderr', chunk: string) => void;
  timedOut: boolean;
  cancelled: boolean;
  settled: boolean;
  hasOutput: boolean;
  retried: boolean;
  child: ChildProcess | null;
  timer: ReturnType<typeof setTimeout>;
  abortFallbackTimer?: ReturnType<typeof setTimeout>;
  onAbort: () => void;
  retryAfterStdinError: () => void;
  finish: (exitCode: number | null, failureMessage?: string) => void;
}

/**
 * Persistent capability-locked guest shell dispatcher.
 * Mirrors `CodeModeDispatcher` in `code-mode-bridge.ts`: reuses one `guiuser` Python
 * supervisor over stdio per idle window while spawning a fresh `/bin/bash -c` process
 * group for every shell command.
 */
export class ShellDispatcher {
  private readonly buildSpawnSpec: (runnerPyCode: string) => GuestExecSpec;
  private readonly idleTimeoutMs: number;
  private readonly bootTimeoutMs: number;
  private readonly proxyEnvPath: string;
  private readonly onFailure?: (reason: string) => void;

  private child: ChildProcess | null = null;
  private readyPromise: Promise<void> | null = null;
  private resolveReady: (() => void) | null = null;
  private rejectReady: ((err: Error) => void) | null = null;
  private lineBuf = '';
  private discardingOversizedLine = false;
  private stdoutDecoder = new StringDecoder('utf8');
  private stderrDecoder = new StringDecoder('utf8');
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private bootTimer: ReturnType<typeof setTimeout> | null = null;
  private bootWaiters = 0;
  private runs = new Map<string, ShellRunState>();
  private nextRunSeq = 0;
  private spawnCount = 0;
  private execCount = 0;
  private closed = false;

  constructor(
    buildSpawnSpec: (runnerPyCode: string) => GuestExecSpec,
    opts?: ShellDispatcherOptions,
  ) {
    this.buildSpawnSpec = buildSpawnSpec;
    this.idleTimeoutMs = opts?.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.bootTimeoutMs = opts?.bootTimeoutMs ?? DEFAULT_BOOT_TIMEOUT_MS;
    this.proxyEnvPath = opts?.proxyEnvPath ?? DEFAULT_PROXY_ENV_PATH;
    this.onFailure = opts?.onFailure;
  }

  stats(): ShellDispatcherStats {
    return {
      spawns: this.spawnCount,
      executions: this.execCount,
      alive: this.child !== null && this.child.exitCode === null && this.child.signalCode === null,
    };
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private clearBootTimer(): void {
    if (this.bootTimer) {
      clearTimeout(this.bootTimer);
      this.bootTimer = null;
    }
  }

  private syncChildRef(): void {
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

  private scheduleIdleReap(): void {
    this.clearIdleTimer();
    this.syncChildRef();
    if (this.closed || this.runs.size > 0 || this.bootWaiters > 0 || !this.child || this.idleTimeoutMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      if (this.runs.size === 0 && this.bootWaiters === 0) {
        this.teardownChild('Idle timeout reached', false);
      }
    }, this.idleTimeoutMs);
    this.idleTimer.unref();
  }

  private writeStdin(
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

  private handleStdinError(child: ChildProcess, err: Error): void {
    if (this.child !== child) return;
    const retryableRuns: ShellRunState[] = [];
    for (const run of Array.from(this.runs.values())) {
      if (run.settled || run.child !== child) continue;
      if (run.timedOut || run.cancelled) {
        run.finish(null);
        continue;
      }
      if (!run.hasOutput && !run.retried) {
        run.retried = true;
        run.child = null;
        this.runs.delete(run.runId);
        retryableRuns.push(run);
      }
    }
    this.teardownChild(`Shell dispatcher stdin error: ${err.message}`, true);
    for (const run of retryableRuns) {
      run.retryAfterStdinError();
    }
  }

  private teardownChild(reason: string, isFailure: boolean): void {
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
      rej(new ShellDispatcherBootError(reason));
    }
    for (const run of Array.from(this.runs.values())) {
      run.finish(null, reason);
    }
    this.runs.clear();
    if (isFailure) {
      this.onFailure?.(reason);
    }
    if (child) {
      killSupervisorHard(child);
    }
    if (!this.child) {
      activeShellDispatchers.delete(this);
    }
  }

  reset(): void {
    this.teardownChild('Shell dispatcher reset', false);
  }

  close(): void {
    this.closed = true;
    this.teardownChild('Shell dispatcher closed', false);
  }

  private appendRunBytes(run: ShellRunState, stream: 'stdout' | 'stderr', buf: Buffer): void {
    if (run.settled || buf.length === 0) return;
    run.hasOutput = true;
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
        if (nl === -1) {
          return;
        }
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
        this.handleFramedLine(line);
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
    if (line.startsWith(SHELL_READY_PREFIX)) {
      const res = this.resolveReady;
      this.resolveReady = null;
      this.rejectReady = null;
      this.syncChildRef();
      res?.();
      return;
    }

    if (line.startsWith(SHELL_STDOUT_PREFIX)) {
      try {
        const obj = JSON.parse(line.slice(SHELL_STDOUT_PREFIX.length)) as {
          runId?: string;
          dataB64?: string;
        };
        const run = obj.runId ? this.runs.get(obj.runId) : undefined;
        if (run && typeof obj.dataB64 === 'string' && obj.dataB64.length > 0) {
          this.appendRunBytes(run, 'stdout', Buffer.from(obj.dataB64, 'base64'));
        }
      } catch {
        // Ignore malformed frame
      }
      return;
    }

    if (line.startsWith(SHELL_STDERR_PREFIX)) {
      try {
        const obj = JSON.parse(line.slice(SHELL_STDERR_PREFIX.length)) as {
          runId?: string;
          dataB64?: string;
        };
        const run = obj.runId ? this.runs.get(obj.runId) : undefined;
        if (run && typeof obj.dataB64 === 'string' && obj.dataB64.length > 0) {
          this.appendRunBytes(run, 'stderr', Buffer.from(obj.dataB64, 'base64'));
        }
      } catch {
        // Ignore malformed frame
      }
      return;
    }

    if (line.startsWith(SHELL_EXIT_PREFIX)) {
      try {
        const obj = JSON.parse(line.slice(SHELL_EXIT_PREFIX.length)) as {
          runId?: string;
          exitCode?: number;
        };
        const run = obj.runId ? this.runs.get(obj.runId) : undefined;
        if (run) {
          run.finish(typeof obj.exitCode === 'number' ? obj.exitCode : null);
        }
      } catch {
        // Ignore malformed frame
      }
    }
  }

  private abortRun(run: ShellRunState): void {
    if (run.settled) return;
    const child = run.child;
    if (!child) {
      run.finish(null);
      return;
    }
    const handleAbortWriteFailure = () => {
      if (!run.settled) {
        run.finish(null);
      }
      if (this.child === child) {
        this.teardownChild('Failed to write abort frame to shell dispatcher stdin', true);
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
          run.finish(null);
          if (this.child === child) {
            this.teardownChild('Shell dispatcher did not respond to abort', true);
          }
        }
      }, 1_200);
      run.abortFallbackTimer.unref();
    }
  }

  /**
   * Eagerly boots the persistent shell supervisor in the background so the first
   * `execShell` call avoids cold-start latency. Swallows startup errors so background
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

  private async ensureReady(keepAlive = false): Promise<void> {
    if (this.closed) {
      throw new ShellDispatcherBootError('Shell dispatcher is closed');
    }
    if (keepAlive) {
      this.bootWaiters += 1;
      this.clearIdleTimer();
      this.syncChildRef();
    }

    try {
      if (this.child && this.child.exitCode === null && this.child.signalCode === null && this.readyPromise) {
        await this.readyPromise;
        return;
      }

      const spec = this.buildSpawnSpec(SHELL_DISPATCHER_PY);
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
      this.child = child;
      this.spawnCount += 1;
      registerShellDispatcherExitHook();
      activeShellDispatchers.add(this);
      this.syncChildRef();

      const readyPromise = new Promise<void>((resolve, reject) => {
        const bootTimer = setTimeout(() => {
          if (this.rejectReady) {
            this.teardownChild('Shell dispatcher timed out during startup', true);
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
        if (this.runs.size === 1) {
          const onlyRun = this.runs.values().next().value;
          if (onlyRun && !onlyRun.settled) {
            this.appendRunBytes(onlyRun, 'stderr', Buffer.from(text, 'utf8'));
          }
        }
      });

      child.on('error', (err) => {
        if (this.child !== child) return;
        this.teardownChild(`Shell dispatcher error: ${err.message}`, true);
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

        const reason = `Shell dispatcher exited unexpectedly (code ${code ?? 'null'})`;
        if (rej) {
          rej(new ShellDispatcherBootError(reason));
        }
        for (const run of Array.from(this.runs.values())) {
          run.finish(null, reason);
        }
        this.runs.clear();
        if (!this.closed) {
          this.onFailure?.(reason);
        }
      });

      const sent = this.writeStdin({
        type: 'init',
        proxyEnvPath: this.proxyEnvPath,
      });
      if (!sent) {
        this.teardownChild('Failed to initialize shell dispatcher stdin', true);
      }

      await readyPromise;
    } finally {
      if (keepAlive) {
        this.bootWaiters = Math.max(0, this.bootWaiters - 1);
        this.syncChildRef();
      }
    }
  }

  private sendStdinPayload(runId: string, stdin: string | Buffer): boolean {
    const buf = Buffer.isBuffer(stdin) ? stdin : Buffer.from(String(stdin), 'utf8');
    if (buf.length === 0) {
      return this.writeStdin({ type: 'stdin', runId, eof: true });
    }
    for (let offset = 0; offset < buf.length; offset += STDIN_CHUNK_BYTES) {
      const slice = buf.subarray(offset, Math.min(buf.length, offset + STDIN_CHUNK_BYTES));
      const isLast = offset + STDIN_CHUNK_BYTES >= buf.length;
      const ok = this.writeStdin({
        type: 'stdin',
        runId,
        dataB64: slice.toString('base64'),
        ...(isLast ? { eof: true } : {}),
      });
      if (!ok) return false;
    }
    return true;
  }

  async execute(command: string, options: ShellDispatcherExecOptions): Promise<ShellExecResult> {
    if (options.signal?.aborted) {
      return {
        exitCode: 130,
        stdout: '',
        stderr: 'Job cancelled',
        cwd: options.cwd,
        user: 'guiuser',
      };
    }

    this.execCount += 1;
    this.clearIdleTimer();

    await this.ensureReady(true);

    const runId = `sh_${++this.nextRunSeq}`;
    const hasStdin = options.stdin !== undefined;

    return await new Promise<ShellExecResult>((resolveResult) => {
      const decodeCollected = (run: ShellRunState) => {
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

      const run: ShellRunState = {
        runId,
        cwd: options.cwd,
        timeoutMs: options.timeoutMs,
        maxBytes: options.maxBytes,
        outChunks: [],
        errChunks: [],
        outBytes: 0,
        errBytes: 0,
        stdoutTruncated: false,
        stderrTruncated: false,
        outDecoder: options.onChunk ? new StringDecoder('utf8') : null,
        errDecoder: options.onChunk ? new StringDecoder('utf8') : null,
        onChunk: options.onChunk,
        timedOut: false,
        cancelled: false,
        settled: false,
        hasOutput: false,
        retried: false,
        child: null,
        timer: setTimeout(() => {
          run.timedOut = true;
          this.abortRun(run);
        }, options.timeoutMs),
        onAbort: () => {
          run.cancelled = true;
          this.abortRun(run);
        },
        retryAfterStdinError: () => {
          void this.ensureReady(true)
            .then(() => {
              dispatchToCurrentChild();
            })
            .catch((err) => {
              run.finish(null, err instanceof Error ? err.message : String(err));
            });
        },
        finish: (exitCode, failureMessage) => {
          if (run.settled) return;
          run.settled = true;
          clearTimeout(run.timer);
          if (run.abortFallbackTimer) clearTimeout(run.abortFallbackTimer);
          if (options.signal) {
            options.signal.removeEventListener('abort', run.onAbort);
          }
          this.runs.delete(runId);
          this.scheduleIdleReap();

          const { stdout, stderr } = decodeCollected(run);
          const resolvedExitCode = run.cancelled
            ? 130
            : run.timedOut
              ? 124
              : typeof exitCode === 'number' && exitCode >= 0
                ? exitCode
                : 1;
          const resolvedStderr = run.cancelled
            ? `${stderr}${stderr ? '\n' : ''}Job cancelled`
            : run.timedOut
              ? `${stderr}${stderr ? '\n' : ''}Command timed out after ${options.timeoutMs}ms`
              : failureMessage && !stderr
                ? failureMessage
                : stderr;

          resolveResult({
            exitCode: resolvedExitCode,
            stdout,
            stderr: resolvedStderr,
            ...(run.stdoutTruncated ? { stdoutTruncated: true } : {}),
            ...(run.stderrTruncated ? { stderrTruncated: true } : {}),
            cwd: options.cwd,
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

      const dispatchPayload = {
        type: 'run',
        runId,
        command,
        cwd: options.cwd,
        hasStdin,
      };
      const dispatchToCurrentChild = () => {
        if (run.settled) return;
        const child = this.child;
        this.runs.set(runId, run);
        run.child = child;
        this.syncChildRef();
        const dispatchSent = this.writeStdin(dispatchPayload);
        const stdinSent = dispatchSent && (!hasStdin || this.sendStdinPayload(runId, options.stdin!));
        if (!stdinSent) {
          if (!run.retried && !run.hasOutput && !run.settled) {
            // Channel died right before dispatch: respawn once and retry sending this run.
            run.retried = true;
            run.child = null;
            this.runs.delete(runId);
            if (this.child === child) {
              this.teardownChild('Shell dispatcher stdin closed before dispatch', true);
            }
            run.retryAfterStdinError();
            return;
          }
          const failMsg = 'Failed to dispatch shell command after respawn';
          if (this.child === child) {
            this.teardownChild(failMsg, true);
          }
          run.finish(null, failMsg);
        }
      };

      dispatchToCurrentChild();
    });
  }
}
