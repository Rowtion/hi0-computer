import { spawn, type ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { trimIncompleteUtf8Lead, trimIncompleteUtf8Tail } from './platform.js';
import type { GuestExecSpec, ShellExecResult } from './vm-driver.js';

export const SHELL_READY_PREFIX = '__HI0_SH_READY__ ';
export const SHELL_STDOUT_PREFIX = '__HI0_SH_STDOUT__ ';
export const SHELL_STDERR_PREFIX = '__HI0_SH_STDERR__ ';
export const SHELL_EXIT_PREFIX = '__HI0_SH_EXIT__ ';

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
  truncationMode?: 'head' | 'head_tail';
  tailBytes?: number;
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
import signal
import subprocess
import sys
import threading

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


def _run_job(run_id, command, cwd, has_stdin, max_bytes, truncation_mode, tail_bytes, state, base_env, proxy_env_path):
    if max_bytes is None:
        head_budget = None
        tail_cap = 0
    elif truncation_mode == "head_tail":
        if tail_bytes is not None and tail_bytes >= 0:
            tail_cap = min(tail_bytes, max_bytes)
        else:
            tail_cap = max(0, max_bytes - ((max_bytes + 1) // 2))
        head_budget = max(0, max_bytes - tail_cap)
    else:
        head_budget = max_bytes
        tail_cap = 0

    out_stats = {"totalBytes": 0, "truncated": False, "tailData": b""}
    err_stats = {"totalBytes": 0, "truncated": False, "tailData": b""}

    def stream_pipe(pipe, prefix, stream_stats):
        total_bytes = 0
        emitted_bytes = 0
        truncated = False
        use_tail = truncation_mode == "head_tail" and tail_cap > 0
        tail_buf = bytearray(tail_cap) if use_tail else None
        tail_pos = 0
        tail_len = 0

        def append_tail(data):
            nonlocal tail_pos, tail_len
            n = len(data)
            if n == 0:
                return
            if n >= tail_cap:
                tail_buf[:] = data[n - tail_cap :]
                tail_pos = 0
                tail_len = tail_cap
                return
            first = min(n, tail_cap - tail_pos)
            tail_buf[tail_pos : tail_pos + first] = data[:first]
            rem = n - first
            if rem > 0:
                tail_buf[0:rem] = data[first:]
            tail_pos = (tail_pos + n) % tail_cap
            tail_len = min(tail_cap, tail_len + n)

        try:
            fd = pipe.fileno()
            while True:
                if head_budget is not None and emitted_bytes >= head_budget:
                    chunk = os.read(fd, 65536)
                    if not chunk:
                        break
                    total_bytes += len(chunk)
                    if use_tail:
                        append_tail(chunk)
                    else:
                        truncated = True
                    continue

                chunk = os.read(fd, 16384)
                if not chunk:
                    break
                chunk_len = len(chunk)
                total_bytes += chunk_len
                if head_budget is None:
                    emit(prefix, {"runId": run_id, "dataB64": base64.b64encode(chunk).decode("ascii")})
                    emitted_bytes += chunk_len
                    continue

                remaining = head_budget - emitted_bytes
                if chunk_len <= remaining:
                    emit(prefix, {"runId": run_id, "dataB64": base64.b64encode(chunk).decode("ascii")})
                    emitted_bytes += chunk_len
                else:
                    if remaining > 0:
                        head_part = chunk[:remaining]
                        emit(prefix, {"runId": run_id, "dataB64": base64.b64encode(head_part).decode("ascii")})
                        emitted_bytes += remaining
                    overflow = chunk[remaining:]
                    if use_tail:
                        append_tail(overflow)
                    else:
                        truncated = True
        except Exception:
            pass
        finally:
            tail_data = b""
            if use_tail and tail_len > 0:
                if tail_len < tail_cap:
                    tail_data = bytes(tail_buf[:tail_len])
                elif tail_pos == 0:
                    tail_data = bytes(tail_buf)
                else:
                    tail_data = bytes(tail_buf[tail_pos:]) + bytes(tail_buf[:tail_pos])
                if total_bytes > emitted_bytes + tail_len:
                    truncated = True
            elif head_budget is not None and total_bytes > head_budget:
                truncated = True
            stream_stats["totalBytes"] = total_bytes
            stream_stats["truncated"] = truncated
            stream_stats["tailData"] = tail_data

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

        t_in = None
        if has_stdin and proc.stdin is not None:
            t_in = threading.Thread(target=feed_stdin, args=(proc.stdin,), daemon=True)
            t_in.start()

        t_out = threading.Thread(target=stream_pipe, args=(proc.stdout, STDOUT_PREFIX, out_stats), daemon=True)
        t_err = threading.Thread(target=stream_pipe, args=(proc.stderr, STDERR_PREFIX, err_stats), daemon=True)
        t_out.start()
        t_err.start()

        exit_code = proc.wait()
        t_out.join(timeout=2.0)
        t_err.join(timeout=2.0)
        if t_in is not None:
            state["stdin_queue"].put(None)
            t_in.join(timeout=1.0)
        if not t_out.is_alive() and out_stats["tailData"]:
            emit(
                STDOUT_PREFIX,
                {
                    "runId": run_id,
                    "dataB64": base64.b64encode(out_stats["tailData"]).decode("ascii"),
                    "tail": True,
                    "truncated": out_stats["truncated"],
                },
            )
        if not t_err.is_alive() and err_stats["tailData"]:
            emit(
                STDERR_PREFIX,
                {
                    "runId": run_id,
                    "dataB64": base64.b64encode(err_stats["tailData"]).decode("ascii"),
                    "tail": True,
                    "truncated": err_stats["truncated"],
                },
            )
    except Exception as exc:
        err_bytes = (str(exc) + "\n").encode("utf-8", errors="replace")
        err_stats["totalBytes"] += len(err_bytes)
        emit(STDERR_PREFIX, {"runId": run_id, "dataB64": base64.b64encode(err_bytes).decode("ascii")})
        exit_code = 1
    finally:
        proc = state.get("proc")
        if proc is not None and proc.poll() is None:
            _terminate_proc_group(proc, grace_sec=0.2)
        with runs_lock:
            runs.pop(run_id, None)
        emit(
            EXIT_PREFIX,
            {
                "runId": run_id,
                "exitCode": exit_code,
                "stdoutTotalBytes": out_stats["totalBytes"],
                "stderrTotalBytes": err_stats["totalBytes"],
                "stdoutTruncated": out_stats["truncated"],
                "stderrTruncated": err_stats["truncated"],
            },
        )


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
                raw_max_bytes = msg.get("maxBytes")
                max_bytes = (
                    int(raw_max_bytes)
                    if isinstance(raw_max_bytes, (int, float)) and not isinstance(raw_max_bytes, bool) and raw_max_bytes >= 0
                    else None
                )
                truncation_mode = "head_tail" if msg.get("truncationMode") == "head_tail" else "head"
                raw_tail_bytes = msg.get("tailBytes")
                tail_bytes = (
                    int(raw_tail_bytes)
                    if isinstance(raw_tail_bytes, (int, float)) and not isinstance(raw_tail_bytes, bool) and raw_tail_bytes >= 0
                    else None
                )
                state = {
                    "proc": None,
                    "aborted": False,
                    "stdin_queue": queue.Queue(),
                }
                with runs_lock:
                    runs[run_id] = state
                threading.Thread(
                    target=_run_job,
                    args=(
                        run_id,
                        command,
                        cwd,
                        has_stdin,
                        max_bytes,
                        truncation_mode,
                        tail_bytes,
                        state,
                        base_env,
                        proxy_env_path,
                    ),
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
  headBudget: number;
  tailBytes: number;
  truncationMode: 'head' | 'head_tail';
  outChunks: Buffer[];
  errChunks: Buffer[];
  outTailBuf: Buffer | null;
  errTailBuf: Buffer | null;
  outBytes: number;
  errBytes: number;
  stdoutTotalBytes: number;
  stderrTotalBytes: number;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  outDecoder: StringDecoder | null;
  errDecoder: StringDecoder | null;
  onChunk?: (stream: 'stdout' | 'stderr', chunk: string) => void;
  timedOut: boolean;
  cancelled: boolean;
  settled: boolean;
  timer: ReturnType<typeof setTimeout>;
  abortFallbackTimer?: ReturnType<typeof setTimeout>;
  onAbort: () => void;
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

  private syncChildRef(): void {
    const child = this.child;
    if (!child) return;
    if (this.runs.size > 0 || this.resolveReady !== null) {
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

  private scheduleIdleReap(): void {
    this.clearIdleTimer();
    this.syncChildRef();
    if (this.closed || this.runs.size > 0 || !this.child || this.idleTimeoutMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      if (this.runs.size === 0) {
        this.teardownChild('Idle timeout reached', false);
      }
    }, this.idleTimeoutMs);
    this.idleTimer.unref();
  }

  private writeStdin(payload: Record<string, unknown>): boolean {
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

  private teardownChild(reason: string, isFailure: boolean): void {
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
    if (stream === 'stdout') {
      run.stdoutTotalBytes += buf.length;
      if (run.outBytes < run.headBudget) {
        const remaining = run.headBudget - run.outBytes;
        if (buf.length > remaining) {
          run.outChunks.push(buf.subarray(0, remaining));
          run.outBytes = run.headBudget;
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
      run.stderrTotalBytes += buf.length;
      if (run.errBytes < run.headBudget) {
        const remaining = run.headBudget - run.errBytes;
        if (buf.length > remaining) {
          run.errChunks.push(buf.subarray(0, remaining));
          run.errBytes = run.headBudget;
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

  private appendRunTailBytes(
    run: ShellRunState,
    stream: 'stdout' | 'stderr',
    buf: Buffer,
    truncated: boolean,
  ): void {
    if (run.settled || buf.length === 0) return;
    const bounded = run.tailBytes > 0 && buf.length > run.tailBytes
      ? buf.subarray(buf.length - run.tailBytes)
      : buf;
    if (stream === 'stdout') {
      run.outTailBuf = bounded;
      if (truncated) {
        run.stdoutTruncated = true;
        run.outDecoder = null;
      } else {
        run.stdoutTotalBytes += bounded.length;
        if (run.outDecoder) {
          const text = run.outDecoder.write(bounded);
          if (text) run.onChunk?.('stdout', text);
        }
      }
    } else {
      run.errTailBuf = bounded;
      if (truncated) {
        run.stderrTruncated = true;
        run.errDecoder = null;
      } else {
        run.stderrTotalBytes += bounded.length;
        if (run.errDecoder) {
          const text = run.errDecoder.write(bounded);
          if (text) run.onChunk?.('stderr', text);
        }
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
      res?.();
      return;
    }

    if (line.startsWith(SHELL_STDOUT_PREFIX)) {
      try {
        const obj = JSON.parse(line.slice(SHELL_STDOUT_PREFIX.length)) as {
          runId?: string;
          dataB64?: string;
          tail?: boolean;
          truncated?: boolean;
        };
        const run = obj.runId ? this.runs.get(obj.runId) : undefined;
        if (run && !run.settled && typeof obj.dataB64 === 'string' && obj.dataB64.length > 0) {
          if (obj.tail === true) {
            this.appendRunTailBytes(run, 'stdout', Buffer.from(obj.dataB64, 'base64'), obj.truncated === true);
          } else if (run.outBytes >= run.headBudget && !run.onChunk) {
            run.stdoutTruncated = true;
          } else {
            this.appendRunBytes(run, 'stdout', Buffer.from(obj.dataB64, 'base64'));
          }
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
          tail?: boolean;
          truncated?: boolean;
        };
        const run = obj.runId ? this.runs.get(obj.runId) : undefined;
        if (run && !run.settled && typeof obj.dataB64 === 'string' && obj.dataB64.length > 0) {
          if (obj.tail === true) {
            this.appendRunTailBytes(run, 'stderr', Buffer.from(obj.dataB64, 'base64'), obj.truncated === true);
          } else if (run.errBytes >= run.headBudget && !run.onChunk) {
            run.stderrTruncated = true;
          } else {
            this.appendRunBytes(run, 'stderr', Buffer.from(obj.dataB64, 'base64'));
          }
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
          stdoutTotalBytes?: number;
          stderrTotalBytes?: number;
          stdoutTruncated?: boolean;
          stderrTruncated?: boolean;
        };
        const run = obj.runId ? this.runs.get(obj.runId) : undefined;
        if (run) {
          if (typeof obj.stdoutTotalBytes === 'number' && Number.isFinite(obj.stdoutTotalBytes) && obj.stdoutTotalBytes >= 0) {
            run.stdoutTotalBytes = Math.max(run.stdoutTotalBytes, Math.floor(obj.stdoutTotalBytes));
          }
          if (typeof obj.stderrTotalBytes === 'number' && Number.isFinite(obj.stderrTotalBytes) && obj.stderrTotalBytes >= 0) {
            run.stderrTotalBytes = Math.max(run.stderrTotalBytes, Math.floor(obj.stderrTotalBytes));
          }
          if (obj.stdoutTruncated === true) {
            run.stdoutTruncated = true;
          }
          if (obj.stderrTruncated === true) {
            run.stderrTruncated = true;
          }
          run.finish(typeof obj.exitCode === 'number' ? obj.exitCode : null);
        }
      } catch {
        // Ignore malformed frame
      }
    }
  }

  private abortRun(run: ShellRunState): void {
    this.writeStdin({ type: 'abort', runId: run.runId });
    if (!run.abortFallbackTimer) {
      run.abortFallbackTimer = setTimeout(() => {
        if (!run.settled) {
          run.finish(null);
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
  async warmup(): Promise<void> {
    if (this.closed) return;
    try {
      await this.ensureReady();
      if (!this.closed && this.runs.size === 0) {
        this.scheduleIdleReap();
      }
    } catch {
      // Non-fatal: next execute() will retry ensureReady() on demand
    }
  }

  private async ensureReady(): Promise<void> {
    if (this.closed) {
      throw new ShellDispatcherBootError('Shell dispatcher is closed');
    }
    if (this.child && this.child.exitCode === null && this.child.signalCode === null && this.readyPromise) {
      return this.readyPromise;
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
    child.stdin?.on('error', () => {
      // Ignore async EPIPE on broken supervisor stdin
    });
    this.child = child;
    this.spawnCount += 1;
    registerShellDispatcherExitHook();
    activeShellDispatchers.add(this);

    const readyPromise = new Promise<void>((resolve, reject) => {
      const bootTimer = setTimeout(() => {
        if (this.rejectReady) {
          this.teardownChild('Shell dispatcher timed out during startup', true);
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

    return readyPromise;
  }

  private sendStdinPayload(runId: string, stdin: string | Buffer): void {
    const buf = Buffer.isBuffer(stdin) ? stdin : Buffer.from(String(stdin), 'utf8');
    if (buf.length === 0) {
      this.writeStdin({ type: 'stdin', runId, eof: true });
      return;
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
      if (!ok) return;
    }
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

    await this.ensureReady();

    const runId = `sh_${++this.nextRunSeq}`;
    const hasStdin = options.stdin !== undefined;
    const maxBytes = Math.max(0, Math.floor(options.maxBytes));
    const truncationMode: 'head' | 'head_tail' = options.truncationMode === 'head_tail' ? 'head_tail' : 'head';
    const tailBytes =
      truncationMode === 'head_tail'
        ? Math.min(
            maxBytes,
            Math.max(
              0,
              Math.floor(
                typeof options.tailBytes === 'number' && Number.isFinite(options.tailBytes)
                  ? options.tailBytes
                  : maxBytes - Math.ceil(maxBytes * 0.5),
              ),
            ),
          )
        : 0;
    const headBudget = truncationMode === 'head_tail' ? Math.max(0, maxBytes - tailBytes) : maxBytes;

    return await new Promise<ShellExecResult>((resolveResult) => {
      const decodeStream = (
        chunks: Buffer[],
        tailBuf: Buffer | null,
        truncated: boolean,
        totalBytes: number,
        decoder: StringDecoder | null,
        stream: 'stdout' | 'stderr',
        onChunk?: (stream: 'stdout' | 'stderr', chunk: string) => void,
      ): string => {
        if (decoder && !truncated) {
          const rem = decoder.end();
          if (rem) onChunk?.(stream, rem);
        }
        const rawHead = Buffer.concat(chunks);
        if (tailBuf && tailBuf.length > 0) {
          if (!truncated) {
            return Buffer.concat([rawHead, tailBuf]).toString('utf8');
          }
          const safeHead = trimIncompleteUtf8Tail(rawHead);
          const safeTail = trimIncompleteUtf8Lead(tailBuf);
          const omitted = Math.max(0, totalBytes - safeHead.length - safeTail.length);
          return `${safeHead.toString('utf8')}\n... [truncated ${omitted} bytes (head + tail preserved)] ...\n${safeTail.toString('utf8')}`;
        }
        const safeHead = truncated ? trimIncompleteUtf8Tail(rawHead) : rawHead;
        return safeHead.toString('utf8');
      };

      const decodeCollected = (run: ShellRunState) => {
        return {
          stdout: decodeStream(
            run.outChunks,
            run.outTailBuf,
            run.stdoutTruncated,
            run.stdoutTotalBytes,
            run.outDecoder,
            'stdout',
            run.onChunk,
          ),
          stderr: decodeStream(
            run.errChunks,
            run.errTailBuf,
            run.stderrTruncated,
            run.stderrTotalBytes,
            run.errDecoder,
            'stderr',
            run.onChunk,
          ),
        };
      };

      const run: ShellRunState = {
        runId,
        cwd: options.cwd,
        timeoutMs: options.timeoutMs,
        maxBytes,
        headBudget,
        tailBytes,
        truncationMode,
        outChunks: [],
        errChunks: [],
        outTailBuf: null,
        errTailBuf: null,
        outBytes: 0,
        errBytes: 0,
        stdoutTotalBytes: 0,
        stderrTotalBytes: 0,
        stdoutTruncated: false,
        stderrTruncated: false,
        outDecoder: options.onChunk ? new StringDecoder('utf8') : null,
        errDecoder: options.onChunk ? new StringDecoder('utf8') : null,
        onChunk: options.onChunk,
        timedOut: false,
        cancelled: false,
        settled: false,
        timer: setTimeout(() => {
          run.timedOut = true;
          this.abortRun(run);
        }, options.timeoutMs),
        onAbort: () => {
          run.cancelled = true;
          this.abortRun(run);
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
            stdoutTotalBytes: run.stdoutTotalBytes,
            stderrTotalBytes: run.stderrTotalBytes,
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

      this.runs.set(runId, run);
      this.syncChildRef();
      const dispatchPayload = {
        type: 'run',
        runId,
        command,
        cwd: options.cwd,
        hasStdin,
        maxBytes,
        truncationMode,
        ...(truncationMode === 'head_tail' ? { tailBytes } : {}),
      };
      let sent = this.writeStdin(dispatchPayload);
      if (!sent) {
        // Channel died right before dispatch: respawn once and retry sending this run.
        this.runs.delete(runId);
        this.teardownChild('Shell dispatcher stdin closed before dispatch', true);
        void this.ensureReady()
          .then(() => {
            if (run.settled) return;
            this.runs.set(runId, run);
            this.syncChildRef();
            sent = this.writeStdin(dispatchPayload);
            if (!sent) {
              run.finish(null, 'Failed to dispatch shell command after respawn');
              return;
            }
            if (hasStdin) {
              this.sendStdinPayload(runId, options.stdin!);
            }
          })
          .catch((err) => {
            run.finish(null, err instanceof Error ? err.message : String(err));
          });
        return;
      }

      if (hasStdin) {
        this.sendStdinPayload(runId, options.stdin!);
      }
    });
  }
}
