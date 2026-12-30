import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { parseStrictControlJson, type McpToolName } from '@hi0/protocol';
import type { GuestExecSpec } from './vm-driver.js';
import {
  CODE_MODE_DEFAULT_TIMEOUT_MS,
  CODE_MODE_MAX_TIMEOUT_MS,
} from './code-mode-mcp.js';
import { spawnDetachedSafely } from './emitter-lifecycle.js';
import {
  CODE_MODE_BOOTSTRAP_PY,
  CODE_MODE_DISPATCHER_PY,
  CODE_MODE_EXIT_PREFIX,
  CODE_MODE_READY_PREFIX,
  CODE_MODE_RESULT_PREFIX,
  CODE_MODE_RPC_PREFIX,
  CODE_MODE_STDERR_PREFIX,
  CODE_MODE_STDOUT_PREFIX,
  HI0_JS_SDK_SOURCE,
  HI0_PYTHON_SDK_SOURCE,
} from './code-mode-sdk.js';
import {
  isToolResultSpillDescriptor,
  scheduleToolResultSpillPrune,
  spillJsonPayloadToWorkspace,
  TOOL_RESULT_INLINE_MAX_BYTES,
  TOOL_RESULTS_REL_DIR,
} from './tool-result-spill.js';

export interface CodeModeRpcRequest {
  id: string;
  method: string;
  params: Record<string, unknown>;
}

export interface CodeModeRpcResponse {
  id: string;
  ok: boolean;
  data?: unknown;
  error?: { code?: string; message: string };
}

export interface CodeModeExecutionOptions {
  language: 'python' | 'javascript';
  code: string;
  cwd: string;
  timeoutMs: number;
  maxRpcCalls?: number;
  /** Dispatches a single `hi0.*` RPC call back into Hub (Arbiter + 12 primitives + phase + deliver). */
  onRpcCall: (req: CodeModeRpcRequest) => Promise<CodeModeRpcResponse>;
  /** Optional live stream listener for stdout/stderr chunks */
  onOutputChunk?: (stream: 'stdout' | 'stderr', chunk: string) => void;
  /** Optional abort signal (e.g. human pressed Lock / Takeover while script is running!) */
  signal?: AbortSignal;
  /** Optional extra environment variables injected into the guest child process (e.g. opaque credential sentinels). */
  extraEnv?: Record<string, string>;
  /** Optional host workspace directory backing `/workspace` (used for spilling oversized `hi0.result()` payloads). */
  workspaceDir?: string;
}

export interface CodeModeExecutionResult {
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  abortedReason?: string;
  result?: unknown;
  stdoutTail: string;
  stderrTail: string;
  elapsedMs: number;
  rpcCount: number;
  deliveredOutputs: Array<{ path: string; title: string }>;
  error?: { code: string; message: string };
}

const MAX_TAIL_CHARS = 6_000;
const DEFAULT_MAX_RPC_CALLS = 2500;
const MAX_LINE_BUF_CHARS = 4 * 1024 * 1024;

function appendTail(current: string, chunk: string): string {
  const combined = current + chunk;
  if (combined.length <= MAX_TAIL_CHARS) return combined;
  return `...[truncated]...\n${combined.slice(combined.length - MAX_TAIL_CHARS)}`;
}

function killChildHard(child: ChildProcess, sendAbort = true): void {
  if (sendAbort && child.stdin && !child.stdin.destroyed && child.stdin.writable && !child.stdin.writableEnded) {
    try {
      child.stdin.write(`${JSON.stringify({ type: 'abort' })}\n`, () => {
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
              subsystem: 'code-mode-bridge',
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
 * Allowed internal tool names callable via `hi0.*` RPC from inside a Code Mode script.
 */
export const CODE_MODE_ALLOWED_RPC_TOOLS = new Set<string>([
  'app_list',
  'app_launch',
  'app_window',
  'ui_observe',
  'ui_act',
  'ui_pointer',
  'ui_type',
  'ui_screenshot',
  'ui_wait',
  'shell_exec',
  'workspace_files',
  '__hi0_phase__',
  '__hi0_deliver__',
  '__hi0_result__',
  '__hi0_browser_console__',
  '__hi0_browser_network__',
  '__hi0_browser_dialogs__',
  '__hi0_browser_eval__',
  '__hi0_browser_open_sources__',
  '__hi0_dev_port_expose__',
  '__hi0_dev_port_unexpose__',
  '__hi0_oauth_callback__',
  '__hi0_desktop_customize__',
  '__hi0_ui_batch__',
]);

export function isAllowedCodeModeRpcMethod(
  method: string,
): method is
  | McpToolName
  | '__hi0_phase__'
  | '__hi0_deliver__'
  | '__hi0_result__'
  | '__hi0_browser_console__'
  | '__hi0_browser_network__'
  | '__hi0_browser_dialogs__'
  | '__hi0_browser_eval__'
  | '__hi0_browser_open_sources__'
  | '__hi0_dev_port_expose__'
  | '__hi0_dev_port_unexpose__'
  | '__hi0_oauth_callback__'
  | '__hi0_desktop_customize__'
  | '__hi0_ui_batch__' {
  return CODE_MODE_ALLOWED_RPC_TOOLS.has(method);
}

interface DispatcherRunState {
  runId: string;
  options: CodeModeExecutionOptions;
  startedAt: number;
  timeoutMs: number;
  maxRpcCalls: number;
  settled: boolean;
  hasOutput: boolean;
  retried: boolean;
  child: ChildProcess | null;
  stdoutTail: string;
  stderrTail: string;
  rpcCount: number;
  inFlightRpcs: number;
  scriptResult: unknown;
  hasResult: boolean;
  pendingResultSpill?: Promise<void> | null;
  timedOut: boolean;
  aborted: boolean;
  abortedReason?: string;
  deliveredOutputs: Array<{ path: string; title: string }>;
  timer: ReturnType<typeof setTimeout>;
  abortFallbackTimer?: ReturnType<typeof setTimeout>;
  onAbort: () => void;
  retryAfterStdinError: () => void;
  finish: (exitCode: number | null, errObj?: { code: string; message: string }) => void;
}

/**
 * Stateless persistent guest Code Mode dispatcher.
 * Reuses a single lightweight `guiuser` stdio channel across `hi0_execute` calls to eliminate
 * 200-600ms `container exec` / `wsl.exe` + Python supervisor cold start on every invocation,
 * while ALWAYS spawning a fresh isolated OS child process per run (zero state pollution).
 */
export class CodeModeDispatcher {
  private readonly buildSpawnSpec: (runnerPyCode: string, cwd: string) => GuestExecSpec;
  private readonly idleTimeoutMs: number;
  private readonly bootTimeoutMs: number;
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
  private runs = new Map<string, DispatcherRunState>();
  private nextRunSeq = 0;
  private spawnCount = 0;
  private execCount = 0;
  private closed = false;

  constructor(
    buildSpawnSpec: (runnerPyCode: string, cwd: string) => GuestExecSpec,
    opts?: { idleTimeoutMs?: number; bootTimeoutMs?: number },
  ) {
    this.buildSpawnSpec = buildSpawnSpec;
    this.idleTimeoutMs = opts?.idleTimeoutMs ?? 30 * 60_000;
    this.bootTimeoutMs = opts?.bootTimeoutMs ?? 12_000;
  }

  stats(): { spawns: number; executions: number; alive: boolean } {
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

  private scheduleIdleReap(): void {
    this.clearIdleTimer();
    if (this.closed || this.runs.size > 0 || !this.child || this.idleTimeoutMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      if (this.runs.size === 0) {
        this.teardownChild('Idle timeout reached');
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
    const retryableRuns: DispatcherRunState[] = [];
    for (const run of Array.from(this.runs.values())) {
      if (run.settled || run.child !== child) continue;
      if (run.timedOut || run.aborted) {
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
    this.teardownChild(`Code Mode dispatcher stdin error: ${err.message}`);
    for (const run of retryableRuns) {
      run.retryAfterStdinError();
    }
  }

  private teardownChild(reason: string): void {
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
      rej(new Error(reason));
    }
    for (const run of Array.from(this.runs.values())) {
      run.finish(null, { code: 'EXEC_FAILED', message: reason });
    }
    this.runs.clear();
    if (child) {
      if (child.stdin && !child.stdin.destroyed && child.stdin.writable && !child.stdin.writableEnded) {
        try {
          child.stdin.write(`${JSON.stringify({ type: 'shutdown' })}\n`, () => {
            // Ignore async broken pipe during teardown
          });
        } catch {
          // Ignore
        }
      }
      killChildHard(child, false);
    }
  }

  reset(): void {
    this.teardownChild('Code Mode dispatcher reset');
  }

  close(): void {
    this.closed = true;
    this.teardownChild('Code Mode dispatcher closed');
  }

  /**
   * When a single NDJSON line exceeds `MAX_LINE_BUF_CHARS` (4 MiB), extract `(id, runId)`
   * from the preserved prefix and immediately send a `PAYLOAD_TOO_LARGE` `rpc_reply`
   * before discarding the remainder of the line up to `\n`, preventing guest RPC deadlocks.
   */
  private handleOversizedLinePrefix(headSample: string): void {
    const isRpcFrame = headSample.startsWith(CODE_MODE_RPC_PREFIX);
    if (isRpcFrame) {
      const idMatch = headSample.match(/"id"\s*:\s*"([^"\\]+)"/);
      const runIdMatch = headSample.match(/"runId"\s*:\s*"([^"\\]+)"/);
      const reqId = idMatch?.[1];
      const runId =
        runIdMatch?.[1] ??
        (this.runs.size === 1 ? this.runs.keys().next().value : undefined);
      if (reqId && runId) {
        const run = this.runs.get(runId);
        if (run && !run.settled) {
          run.hasOutput = true;
          this.writeStdin({
            type: 'rpc_reply',
            runId,
            id: reqId,
            ok: false,
            error: {
              code: 'PAYLOAD_TOO_LARGE',
              message:
                'RPC frame exceeded 4 MiB NDJSON transport limit; write large payloads directly to /workspace or /projects.',
            },
          });
        }
      }
      return;
    }

    if (headSample.startsWith(CODE_MODE_RESULT_PREFIX)) {
      const runIdMatch = headSample.match(/"runId"\s*:\s*"([^"\\]+)"/);
      const runId =
        runIdMatch?.[1] ??
        (this.runs.size === 1 ? this.runs.keys().next().value : undefined);
      const run = runId ? this.runs.get(runId) : undefined;
      if (run && !run.settled) {
        run.hasOutput = true;
        const note = '\n[hi0.result payload exceeded 4 MiB transport frame cap and was dropped]\n';
        run.stderrTail = appendTail(run.stderrTail, note);
        run.scriptResult = {
          error: 'PAYLOAD_TOO_LARGE',
          message:
            'hi0.result payload exceeded 4 MiB transport limit; write large payloads directly to /workspace or /projects.',
        };
        run.hasResult = true;
      }
      return;
    }

    if (
      headSample.startsWith(CODE_MODE_STDOUT_PREFIX) ||
      headSample.startsWith(CODE_MODE_STDERR_PREFIX)
    ) {
      const runIdMatch = headSample.match(/"runId"\s*:\s*"([^"\\]+)"/);
      const runId =
        runIdMatch?.[1] ??
        (this.runs.size === 1 ? this.runs.keys().next().value : undefined);
      const run = runId ? this.runs.get(runId) : undefined;
      if (run && !run.settled) {
        run.hasOutput = true;
        const note = '\n[output line exceeded 4 MiB frame cap and was truncated]\n';
        if (headSample.startsWith(CODE_MODE_STDERR_PREFIX)) {
          run.stderrTail = appendTail(run.stderrTail, note);
        } else {
          run.stdoutTail = appendTail(run.stdoutTail, note);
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
            this.lineBuf.length >= 2048
              ? this.lineBuf.slice(0, 2048)
              : (this.lineBuf + incoming.slice(0, Math.min(nl, 2048))).slice(0, 2048);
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
        const headSample = this.lineBuf.slice(0, 2048);
        this.lineBuf = '';
        this.discardingOversizedLine = true;
        this.handleOversizedLinePrefix(headSample);
      }
    }
  }

  private recordScriptResult(
    run: DispatcherRunState,
    val: unknown,
    sendReply?: (resp: CodeModeRpcResponse) => void,
    reqId?: string,
  ): void {
    const serialized = JSON.stringify(val ?? null) ?? 'null';
    const byteLen = Buffer.byteLength(serialized, 'utf8');
    const spillWorkspaceDir = run.options.workspaceDir || run.options.cwd;

    if (isToolResultSpillDescriptor(val) && byteLen <= TOOL_RESULT_INLINE_MAX_BYTES) {
      run.scriptResult = val;
      run.hasResult = true;
      if (spillWorkspaceDir) {
        scheduleToolResultSpillPrune(join(spillWorkspaceDir, TOOL_RESULTS_REL_DIR));
      }
      if (sendReply && reqId) {
        sendReply({ id: reqId, ok: true, data: { recorded: true } });
      }
      return;
    }
    if (byteLen > TOOL_RESULT_INLINE_MAX_BYTES) {
      const spillPromise = spillJsonPayloadToWorkspace(serialized, {
        workspaceDir: spillWorkspaceDir,
        runId: run.runId,
        totalBytes: byteLen,
      })
        .then((descriptor) => {
          if (!run.settled) {
            run.scriptResult = descriptor;
            run.hasResult = true;
            if (sendReply && reqId) {
              sendReply({ id: reqId, ok: true, data: { recorded: true } });
            }
          }
        })
        .catch((err) => {
          if (!run.settled) {
            const msg = err instanceof Error ? err.message : String(err);
            if (sendReply && reqId) {
              sendReply({
                id: reqId,
                ok: false,
                error: {
                  code: 'EXEC_FAILED',
                  message: msg,
                },
              });
            } else {
              run.stderrTail = appendTail(
                run.stderrTail,
                `\n[hi0.result spill failed: ${msg}]\n`,
              );
              run.scriptResult = { error: 'RESULT_SPILL_FAILED', message: msg };
              run.hasResult = true;
            }
          }
        })
        .finally(() => {
          if (run.pendingResultSpill === spillPromise) {
            run.pendingResultSpill = null;
          }
        });
      run.pendingResultSpill = spillPromise;
      return;
    }
    run.scriptResult = val;
    run.hasResult = true;
    if (sendReply && reqId) {
      sendReply({ id: reqId, ok: true, data: { recorded: true } });
    }
  }

  private handleFramedLine(line: string): void {
    if (line.startsWith(CODE_MODE_READY_PREFIX)) {
      const res = this.resolveReady;
      this.resolveReady = null;
      this.rejectReady = null;
      res?.();
      return;
    }

    if (line.startsWith(CODE_MODE_STDOUT_PREFIX)) {
      try {
        const obj = JSON.parse(line.slice(CODE_MODE_STDOUT_PREFIX.length)) as {
          runId?: string;
          chunk?: string;
        };
        const run = obj.runId ? this.runs.get(obj.runId) : undefined;
        if (run && obj.chunk) {
          run.hasOutput = true;
          run.stdoutTail = appendTail(run.stdoutTail, obj.chunk);
          run.options.onOutputChunk?.('stdout', obj.chunk);
        }
      } catch {
        // Ignore malformed frame
      }
      return;
    }

    if (line.startsWith(CODE_MODE_STDERR_PREFIX)) {
      try {
        const obj = JSON.parse(line.slice(CODE_MODE_STDERR_PREFIX.length)) as {
          runId?: string;
          chunk?: string;
        };
        const run = obj.runId ? this.runs.get(obj.runId) : undefined;
        if (run && obj.chunk) {
          run.hasOutput = true;
          run.stderrTail = appendTail(run.stderrTail, obj.chunk);
          run.options.onOutputChunk?.('stderr', obj.chunk);
        }
      } catch {
        // Ignore malformed frame
      }
      return;
    }

    if (line.startsWith(CODE_MODE_RESULT_PREFIX)) {
      let obj: { runId?: string; value?: unknown };
      try {
        obj = parseStrictControlJson<{ runId?: string; value?: unknown }>(
          line.slice(CODE_MODE_RESULT_PREFIX.length),
          { requireObject: true },
        );
      } catch {
        return;
      }
      const run = obj.runId ? this.runs.get(obj.runId) : undefined;
      if (!run || run.settled || run.aborted || run.timedOut) return;
      run.hasOutput = true;
      this.recordScriptResult(run, obj.value);
      return;
    }

    if (line.startsWith(CODE_MODE_EXIT_PREFIX)) {
      try {
        const obj = JSON.parse(line.slice(CODE_MODE_EXIT_PREFIX.length)) as {
          runId?: string;
          exitCode?: number;
        };
        const run = obj.runId ? this.runs.get(obj.runId) : undefined;
        if (run) {
          const exitCode = typeof obj.exitCode === 'number' ? obj.exitCode : null;
          if (run.pendingResultSpill && !run.aborted && !run.timedOut) {
            void run.pendingResultSpill.finally(() => {
              run.finish(exitCode);
            });
          } else {
            run.finish(exitCode);
          }
        }
      } catch {
        // Ignore
      }
      return;
    }

    if (line.startsWith(CODE_MODE_RPC_PREFIX)) {
      let req: CodeModeRpcRequest & { runId?: string };
      try {
        req = parseStrictControlJson<CodeModeRpcRequest & { runId?: string }>(
          line.slice(CODE_MODE_RPC_PREFIX.length),
          { requireObject: true },
        );
      } catch {
        return;
      }
      if (!req || typeof req.id !== 'string' || typeof req.method !== 'string' || !req.runId) {
        return;
      }
      const run = this.runs.get(req.runId);
      if (!run || run.settled) return;
      run.hasOutput = true;

      const sendReply = (resp: CodeModeRpcResponse) => {
        if (run.settled) return;
        this.writeStdin({ type: 'rpc_reply', runId: run.runId, ...resp });
      };

      if (req.method === '__hi0_result__') {
        this.recordScriptResult(run, req.params?.value, sendReply, req.id);
        return;
      }

      if (!isAllowedCodeModeRpcMethod(req.method)) {
        sendReply({
          id: req.id,
          ok: false,
          error: { code: 'ACTION_BLOCKED', message: `RPC method not permitted: ${req.method}` },
        });
        return;
      }

      run.rpcCount += 1;
      if (run.rpcCount > run.maxRpcCalls) {
        sendReply({
          id: req.id,
          ok: false,
          error: {
            code: 'RATE_LIMITED',
            message: `Exceeded maximum ${run.maxRpcCalls} hi0.* RPC calls in a single hi0_execute run`,
          },
        });
        return;
      }

      const MAX_CONCURRENT_RPCS = 8;
      if (run.inFlightRpcs >= MAX_CONCURRENT_RPCS) {
        sendReply({
          id: req.id,
          ok: false,
          error: {
            code: 'RATE_LIMITED',
            message: `Exceeded maximum ${MAX_CONCURRENT_RPCS} concurrent hi0.* RPC calls`,
          },
        });
        return;
      }
      run.inFlightRpcs += 1;

      void run.options
        .onRpcCall({ id: req.id, method: req.method, params: req.params })
        .then((resp) => {
          if (req.method === '__hi0_deliver__' && resp.ok && resp.data && typeof resp.data === 'object') {
            const d = resp.data as { path?: string; title?: string };
            if (d.path && d.title) {
              run.deliveredOutputs.push({ path: d.path, title: d.title });
            }
          }
          if (!resp.ok && resp.error?.code === 'HUMAN_IN_CONTROL') {
            run.aborted = true;
            run.abortedReason = resp.error.message || 'Human is in control';
            sendReply(resp);
            this.abortRun(run);
            return;
          }
          sendReply(resp);
        })
        .catch((err) => {
          sendReply({
            id: req.id,
            ok: false,
            error: {
              code: 'EXEC_FAILED',
              message: err instanceof Error ? err.message : String(err),
            },
          });
        })
        .finally(() => {
          run.inFlightRpcs = Math.max(0, run.inFlightRpcs - 1);
        });
    }
  }

  private abortRun(run: DispatcherRunState): void {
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
        this.teardownChild('Failed to write abort frame to Code Mode dispatcher stdin');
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
            this.teardownChild('Code Mode dispatcher did not respond to abort');
          }
        }
      }, 900);
      run.abortFallbackTimer.unref();
    }
  }

  /**
   * Eagerly boots the persistent Code Mode dispatcher in the background so the first
   * `hi0_execute` call avoids cold-start latency. Swallows startup errors so background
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
      throw new Error('Code Mode dispatcher is closed');
    }
    if (this.child && this.child.exitCode === null && this.child.signalCode === null && this.readyPromise) {
      return this.readyPromise;
    }

    const spec = this.buildSpawnSpec(CODE_MODE_BOOTSTRAP_PY, '/workspace');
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

    const readyPromise = new Promise<void>((resolve, reject) => {
      this.clearBootTimer();
      const bootTimer = setTimeout(() => {
        if (this.child === child && this.bootTimer === bootTimer && Boolean(this.rejectReady)) {
          this.teardownChild('Code Mode dispatcher timed out during startup');
        }
      }, this.bootTimeoutMs);
      this.bootTimer = bootTimer;
      bootTimer.unref();
      const origResolve = resolve;
      this.resolveReady = () => {
        clearTimeout(bootTimer);
        if (this.bootTimer === bootTimer) {
          this.bootTimer = null;
        }
        origResolve();
      };
      const origReject = reject;
      this.rejectReady = (err: Error) => {
        clearTimeout(bootTimer);
        if (this.bootTimer === bootTimer) {
          this.bootTimer = null;
        }
        origReject(err);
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
      if (this.runs.size >= 1) {
        for (const activeRun of this.runs.values()) {
          if (!activeRun.settled) {
            activeRun.hasOutput = true;
            activeRun.stderrTail = appendTail(activeRun.stderrTail, text);
            activeRun.options.onOutputChunk?.('stderr', text);
          }
        }
      }
    });

    child.on('error', (err) => {
      if (this.child !== child) return;
      this.teardownChild(`Code Mode dispatcher error: ${err.message}`);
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
      this.clearBootTimer();
      const rej = this.rejectReady;
      this.readyPromise = null;
      this.resolveReady = null;
      this.rejectReady = null;
      if (rej) {
        rej(new Error(`Code Mode dispatcher exited during startup (code ${code})`));
      }
      for (const run of Array.from(this.runs.values())) {
        run.finish(null, {
          code: 'EXEC_FAILED',
          message: `Code Mode dispatcher exited unexpectedly (code ${code})`,
        });
      }
      this.runs.clear();
    });

    const sent = this.writeStdin({
      type: 'init',
      dispatcherPy: CODE_MODE_DISPATCHER_PY,
      pySdk: HI0_PYTHON_SDK_SOURCE,
      jsSdk: HI0_JS_SDK_SOURCE,
    });
    if (!sent) {
      this.teardownChild('Failed to initialize Code Mode dispatcher stdin');
    }

    return readyPromise;
  }

  async execute(options: CodeModeExecutionOptions): Promise<CodeModeExecutionResult> {
    const startedAt = Date.now();
    this.execCount += 1;
    this.clearIdleTimer();

    try {
      await this.ensureReady();
    } catch (err) {
      return {
        ok: false,
        exitCode: null,
        timedOut: false,
        aborted: false,
        stdoutTail: '',
        stderrTail: '',
        elapsedMs: Date.now() - startedAt,
        rpcCount: 0,
        deliveredOutputs: [],
        error: {
          code: 'EXEC_FAILED',
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }

    const timeoutMs = Math.max(
      1_000,
      Math.min(CODE_MODE_MAX_TIMEOUT_MS, Math.round(options.timeoutMs || CODE_MODE_DEFAULT_TIMEOUT_MS)),
    );
    const maxRpcCalls = Math.max(1, Math.min(5000, options.maxRpcCalls ?? DEFAULT_MAX_RPC_CALLS));
    const runId = `cm_${++this.nextRunSeq}_${randomBytes(3).toString('hex')}`;

    return await new Promise<CodeModeExecutionResult>((resolvePromise) => {
      const run: DispatcherRunState = {
        runId,
        options,
        startedAt,
        timeoutMs,
        maxRpcCalls,
        settled: false,
        hasOutput: false,
        retried: false,
        child: null,
        stdoutTail: '',
        stderrTail: '',
        rpcCount: 0,
        inFlightRpcs: 0,
        scriptResult: undefined,
        hasResult: false,
        timedOut: false,
        aborted: false,
        deliveredOutputs: [],
        timer: setTimeout(() => {
          run.timedOut = true;
          this.abortRun(run);
        }, timeoutMs),
        onAbort: () => {
          run.aborted = true;
          run.abortedReason = 'Human takeover / lock interrupted running Code Mode script';
          this.abortRun(run);
        },
        retryAfterStdinError: () => {
          void this.ensureReady()
            .then(() => {
              dispatchToCurrentChild();
            })
            .catch((err) => {
              run.finish(null, {
                code: 'EXEC_FAILED',
                message: err instanceof Error ? err.message : String(err),
              });
            });
        },
        finish: (exitCode, errObj) => {
          if (run.settled) return;
          run.settled = true;
          clearTimeout(run.timer);
          if (run.abortFallbackTimer) clearTimeout(run.abortFallbackTimer);
          if (options.signal) {
            options.signal.removeEventListener('abort', run.onAbort);
          }
          this.runs.delete(runId);
          this.scheduleIdleReap();

          const ok = !run.timedOut && !run.aborted && !errObj && exitCode === 0;
          resolvePromise({
            ok,
            exitCode,
            timedOut: run.timedOut,
            aborted: run.aborted,
            ...(run.abortedReason ? { abortedReason: run.abortedReason } : {}),
            ...(run.hasResult ? { result: run.scriptResult } : {}),
            stdoutTail: run.stdoutTail.trimEnd(),
            stderrTail: run.stderrTail.trimEnd(),
            elapsedMs: Date.now() - startedAt,
            rpcCount: run.rpcCount,
            deliveredOutputs: run.deliveredOutputs,
            ...(errObj
              ? { error: errObj }
              : !ok
                ? {
                    error: {
                      code: run.timedOut
                        ? 'TIMEOUT'
                        : run.aborted
                          ? 'HUMAN_IN_CONTROL'
                          : 'SCRIPT_ERROR',
                      message: run.timedOut
                        ? `hi0_execute timed out after ${Math.round(timeoutMs / 1000)}s`
                        : run.aborted
                          ? run.abortedReason || 'Execution aborted because human took control'
                          : run.stderrTail.trim().slice(-400) || `Script exited with code ${exitCode}`,
                    },
                  }
                : {}),
          });
        },
      };
      run.timer.unref();

      if (options.signal) {
        if (options.signal.aborted) {
          run.aborted = true;
          run.abortedReason = 'Human takeover / lock interrupted running Code Mode script';
          run.finish(null);
          return;
        }
        options.signal.addEventListener('abort', run.onAbort, { once: true });
      }

      const dispatchPayload = {
        type: 'run',
        runId,
        language: options.language,
        code: options.code,
        cwd: options.cwd,
        ...(options.extraEnv && Object.keys(options.extraEnv).length > 0 ? { extraEnv: options.extraEnv } : {}),
      };
      const dispatchToCurrentChild = () => {
        if (run.settled) return;
        const child = this.child;
        this.runs.set(runId, run);
        run.child = child;
        const sent = this.writeStdin(dispatchPayload);
        if (!sent) {
          if (!run.retried && !run.hasOutput && !run.settled) {
            // Channel died right before dispatch: respawn once and retry sending this run.
            run.retried = true;
            run.child = null;
            this.runs.delete(runId);
            if (this.child === child) {
              this.teardownChild('Code Mode dispatcher stdin closed before dispatch');
            }
            run.retryAfterStdinError();
            return;
          }
          const failMsg = 'Failed to dispatch Code Mode run after respawn';
          if (this.child === child) {
            this.teardownChild(failMsg);
          }
          run.finish(null, { code: 'EXEC_FAILED', message: failMsg });
        }
      };

      dispatchToCurrentChild();
    });
  }
}
