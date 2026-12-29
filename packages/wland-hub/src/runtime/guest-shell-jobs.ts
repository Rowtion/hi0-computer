import { randomBytes } from 'node:crypto';
import { close as closeFd, write as writeFd } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { ErrorCode, ToolResponse } from '@hi0/protocol';
import { appendRing, trimIncompleteUtf8Tail } from '../platform.js';
import type { ShellExecResult } from '../vm-driver.js';
import {
  openWorkspaceSubpathForWriteNoSymlinkAsync,
  unlinkWorkspaceSubpathNoSymlinkAsync,
  writeWorkspaceSubpathNoSymlinkAsync,
} from '../space-config.js';

export interface BackgroundShellJob {
  jobId: string;
  command: string;
  cwd: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  startedAt: number;
  finishedAt: number | null;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  logPath: string | null;
  controller: AbortController;
}

const MAX_FINISHED_JOBS = 50;
const MAX_SPILL_LOG_FILES = 50;
const MAX_JOB_RING_BYTES = 262_144;
export const MAX_BG_LOG_FILE_BYTES = 8 * 1024 * 1024;
const SPILL_THRESHOLD = 65_536;
const PRUNE_FS_CONCURRENCY = 16;
const SPILL_PRUNE_THROTTLE_MS = 1_000;
const SPILL_PRUNE_BURST_THRESHOLD = 16;

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  let nextIndex = 0;
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const idx = nextIndex;
        nextIndex += 1;
        await worker(items[idx]!);
      }
    }),
  );
}

interface ShellSpillPruneCoordinator {
  inFlight: Promise<void> | null;
  timer: ReturnType<typeof setTimeout> | null;
  dirty: boolean;
  pendingSpills: number;
  lastPruneAtMs: number;
}

export class BoundedAsyncLogWriter {
  private fd: number | null;
  private handle: FileHandle | null;
  private readonly maxBytes: number;
  private bytesWritten = 0;
  private capped = false;
  private closed = false;
  private queue: Promise<void> = Promise.resolve();

  constructor(target: number | FileHandle, maxBytes = MAX_BG_LOG_FILE_BYTES) {
    if (typeof target === 'number') {
      this.fd = target;
      this.handle = null;
    } else {
      this.fd = null;
      this.handle = target;
    }
    this.maxBytes = maxBytes;
  }

  flush(): Promise<void> {
    return this.queue;
  }

  append(text: string): void {
    if (this.closed || this.capped || (this.fd === null && this.handle === null) || !text) return;
    const buf = Buffer.from(text, 'utf8');
    const remaining = this.maxBytes - this.bytesWritten;
    if (remaining <= 0) {
      this.capped = true;
      return;
    }
    const willCap = buf.length > remaining;
    const slice = willCap
      ? Buffer.concat([
          trimIncompleteUtf8Tail(buf.subarray(0, remaining)),
          Buffer.from('\n... [log file capped at 8 MiB]\n', 'utf8'),
        ])
      : buf;
    this.bytesWritten += slice.length;
    if (willCap || this.bytesWritten >= this.maxBytes) {
      this.capped = true;
    }
    this.queue = this.queue
      .then(async () => {
        if (this.handle !== null) {
          let offset = 0;
          while (offset < slice.length) {
            const { bytesWritten } = await this.handle.write(slice, offset, slice.length - offset);
            if (bytesWritten <= 0) break;
            offset += bytesWritten;
          }
          return;
        }
        if (this.fd === null) return;
        const fd = this.fd;
        await new Promise<void>((resolveWrite) => {
          writeFd(fd, slice, 0, slice.length, null, () => resolveWrite());
        });
      })
      .catch(() => undefined);
  }

  close(): Promise<void> {
    if (this.closed) return this.queue;
    this.closed = true;
    const handleToClose = this.handle;
    const fdToClose = this.fd;
    if (handleToClose === null && fdToClose === null) return this.queue;
    this.queue = this.queue
      .then(async () => {
        if (handleToClose !== null) {
          this.handle = null;
          await handleToClose.close();
          return;
        }
        if (fdToClose !== null) {
          await new Promise<void>((resolveClose) => {
            this.fd = null;
            closeFd(fdToClose, () => resolveClose());
          });
        }
      })
      .catch(() => undefined);
    return this.queue;
  }
}

export interface ShellExecutionHooks {
  shellSignal?: AbortSignal;
  onShellChunk?: (stream: 'stdout' | 'stderr', chunk: string) => void;
  onShellBackgroundStart?: (job: {
    jobId: string;
    command: string;
    cwd: string;
    logPath: string | null;
    controller: AbortController;
  }) => void;
  onShellBackgroundChunk?: (jobId: string, stream: 'stdout' | 'stderr', chunk: string) => void;
  onShellBackgroundDone?: (
    jobId: string,
    result: {
      status: 'completed' | 'failed' | 'cancelled';
      exitCode: number | null;
      outputFallback?: string;
    },
  ) => void;
}

export function createGuestShellJobManager(deps: {
  resolveWorkspaceRoot: () => Promise<string>;
  listDevPorts?: () => Promise<
    Array<{ port: number; alias?: string | null; suggestedName: string; url: string }>
  >;
  maxFinishedJobs?: number;
  maxSpillLogFiles?: number;
}) {
  const maxFinishedJobs = Math.max(1, deps.maxFinishedJobs ?? MAX_FINISHED_JOBS);
  const maxSpillLogFiles = Math.max(1, deps.maxSpillLogFiles ?? MAX_SPILL_LOG_FILES);
  const runtimeToken = randomBytes(4).toString('hex');
  const backgroundJobs = new Map<string, BackgroundShellJob>();
  const activeLogWriters = new Map<string, BoundedAsyncLogWriter>();
  const closingLogWriters = new Map<string, Promise<void>>();
  const jobLogFiles = new Map<string, string>();
  const spillPruneCoordinators = new Map<string, ShellSpillPruneCoordinator>();
  let jobSeq = 0;
  let spillSeq = 0;

  function closeJobLogWriter(jobId: string): Promise<void> | undefined {
    const writer = activeLogWriters.get(jobId);
    if (writer) {
      activeLogWriters.delete(jobId);
      const closePromise = writer.close();
      closingLogWriters.set(jobId, closePromise);
      return closePromise;
    }
    return closingLogWriters.get(jobId);
  }

  async function pruneSpillLogsAsync(wsRoot: string): Promise<void> {
    try {
      const root = resolve(wsRoot);
      const outDir = join(root, 'out');
      const logsDir = join(outDir, 'logs');
      for (const dir of [root, outDir, logsDir]) {
        const st = await fsPromises.lstat(dir);
        if (st.isSymbolicLink() || !st.isDirectory()) return;
      }
      const names = (await fsPromises.readdir(logsDir)).filter(
        (name) => name.startsWith('shell-') && name.endsWith('.log'),
      );
      if (names.length <= maxSpillLogFiles) return;
      const spillEntries: Array<{ name: string; mtimeMs: number }> = [];
      await runWithConcurrency(names, PRUNE_FS_CONCURRENCY, async (name) => {
        try {
          const st = await fsPromises.lstat(join(logsDir, name));
          if (st.isSymbolicLink() || !st.isFile()) return;
          spillEntries.push({ name, mtimeMs: st.mtimeMs });
        } catch {
          // Ignore disappeared or unreadable entries
        }
      });
      if (spillEntries.length <= maxSpillLogFiles) return;
      spillEntries.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));
      const toDelete = spillEntries.slice(0, spillEntries.length - maxSpillLogFiles);
      await runWithConcurrency(toDelete, PRUNE_FS_CONCURRENCY, async (oldest) => {
        try {
          await unlinkWorkspaceSubpathNoSymlinkAsync(wsRoot, ['out', 'logs', oldest.name]);
        } catch {
          // Best-effort symlink-safe deletion
        }
      });
    } catch {
      // Best-effort spill log pruning
    }
  }

  function scheduleSpillCoordinatorTimer(
    key: string,
    state: ShellSpillPruneCoordinator,
    delayMs: number,
  ): void {
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    const timer = setTimeout(() => {
      if (spillPruneCoordinators.get(key) !== state) return;
      state.timer = null;
      if (state.inFlight) return;
      if (state.dirty) {
        startSpillCoordinatorPrune(key, state);
      } else {
        spillPruneCoordinators.delete(key);
      }
    }, Math.max(0, delayMs));
    timer.unref?.();
    state.timer = timer;
  }

  function startSpillCoordinatorPrune(key: string, state: ShellSpillPruneCoordinator): void {
    if (state.inFlight) return;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    state.dirty = false;
    state.pendingSpills = 0;

    const run = pruneSpillLogsAsync(key)
      .catch(() => {
        // Non-fatal background prune error
      })
      .finally(() => {
        if (spillPruneCoordinators.get(key) !== state) return;
        state.inFlight = null;
        state.lastPruneAtMs = Date.now();

        if (state.dirty) {
          if (state.pendingSpills >= SPILL_PRUNE_BURST_THRESHOLD) {
            startSpillCoordinatorPrune(key, state);
          } else {
            scheduleSpillCoordinatorTimer(key, state, SPILL_PRUNE_THROTTLE_MS);
          }
        } else {
          scheduleSpillCoordinatorTimer(key, state, SPILL_PRUNE_THROTTLE_MS);
        }
      });

    state.inFlight = run;
  }

  function scheduleSpillPrune(wsRoot: string): void {
    const key = resolve(wsRoot);
    let state = spillPruneCoordinators.get(key);
    if (!state) {
      state = {
        inFlight: null,
        timer: null,
        dirty: false,
        pendingSpills: 0,
        lastPruneAtMs: 0,
      };
      spillPruneCoordinators.set(key, state);
    }

    state.dirty = true;
    state.pendingSpills += 1;

    if (state.inFlight) {
      return;
    }

    const now = Date.now();
    const elapsed =
      state.lastPruneAtMs > 0 ? now - state.lastPruneAtMs : Number.POSITIVE_INFINITY;
    const hitBurst = state.pendingSpills >= SPILL_PRUNE_BURST_THRESHOLD;

    if (hitBurst || elapsed >= SPILL_PRUNE_THROTTLE_MS) {
      startSpillCoordinatorPrune(key, state);
    } else if (!state.timer) {
      scheduleSpillCoordinatorTimer(key, state, SPILL_PRUNE_THROTTLE_MS - elapsed);
    }
  }

  async function flushSpillCoordinator(key: string): Promise<void> {
    while (true) {
      const state = spillPruneCoordinators.get(key);
      if (!state) return;

      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = null;
      }

      if (state.inFlight) {
        await state.inFlight;
        continue;
      }

      if (state.dirty) {
        startSpillCoordinatorPrune(key, state);
        if (state.inFlight) {
          await state.inFlight;
        }
        continue;
      }

      spillPruneCoordinators.delete(key);
      return;
    }
  }

  async function flushSpillPrune(wsRoot?: string): Promise<void> {
    if (wsRoot !== undefined) {
      await flushSpillCoordinator(resolve(wsRoot));
      return;
    }
    while (spillPruneCoordinators.size > 0) {
      const keys = Array.from(spillPruneCoordinators.keys());
      await Promise.all(keys.map((key) => flushSpillCoordinator(key)));
    }
  }

  function pruneFinishedJobs(): void {
    const finished = [...backgroundJobs.entries()]
      .filter(([, j]) => j.status !== 'running')
      .sort(([, a], [, b]) => (a.finishedAt ?? a.startedAt) - (b.finishedAt ?? b.startedAt));
    while (finished.length > maxFinishedJobs) {
      const oldest = finished.shift();
      if (!oldest) continue;
      const [evictedJobId] = oldest;
      backgroundJobs.delete(evictedJobId);
      const logFileName = jobLogFiles.get(evictedJobId);
      jobLogFiles.delete(evictedJobId);
      const closePromise = closeJobLogWriter(evictedJobId);
      closingLogWriters.delete(evictedJobId);
      if (logFileName) {
        void Promise.resolve(closePromise)
          .catch(() => undefined)
          .then(async () => {
            const wsRoot = await deps.resolveWorkspaceRoot();
            await unlinkWorkspaceSubpathNoSymlinkAsync(wsRoot, ['out', 'logs', logFileName]);
          })
          .catch(() => undefined);
      }
    }
  }

  async function executeShellTool(params: {
    execShell: (
      command: string,
      options?: {
        cwd?: string;
        timeoutMs?: number;
        signal?: AbortSignal;
        onChunk?: (stream: 'stdout' | 'stderr', chunk: string) => void;
      },
    ) => Promise<ShellExecResult>;
    input: Record<string, unknown>;
    hooks?: ShellExecutionHooks;
    makeOk: <T>(data: T) => ToolResponse<T>;
    makeFail: (code: ErrorCode, message: string) => ToolResponse<never>;
  }): Promise<ToolResponse<unknown>> {
    const { execShell, input, hooks, makeOk, makeFail } = params;
    const jobAction = typeof input.jobAction === 'string' ? input.jobAction : undefined;
    if (jobAction) {
      if (jobAction === 'list') {
        const jobs = Array.from(backgroundJobs.values()).map((j) => ({
          jobId: j.jobId,
          status: j.status,
          command: j.command,
          cwd: j.cwd,
          startedAt: j.startedAt,
          finishedAt: j.finishedAt,
          exitCode: j.exitCode,
          logPath: j.logPath,
        }));
        return makeOk({ jobs });
      }
      const jobId = typeof input.jobId === 'string' ? input.jobId.trim() : '';
      const job = jobId ? backgroundJobs.get(jobId) : undefined;
      if (!job) {
        return makeFail('ACTION_BLOCKED', `Background job not found: ${jobId || '(missing jobId)'}`);
      }
      if (jobAction === 'cancel') {
        if (job.status === 'running') {
          job.status = 'cancelled';
          job.exitCode = 130;
          job.finishedAt = Date.now();
          job.controller.abort();
        }
        return makeOk({
          jobId: job.jobId,
          status: job.status,
          exitCode: job.exitCode,
          logPath: job.logPath,
        });
      }
      if (jobAction === 'log') {
        const rawTailBytes = Number(input.tailBytes ?? 16_384);
        const tailBytes = Math.max(
          256,
          Math.min(Number.isFinite(rawTailBytes) ? rawTailBytes : 16_384, 262_144),
        );
        return makeOk({
          jobId: job.jobId,
          status: job.status,
          exitCode: job.exitCode,
          stdout: job.stdout.slice(-tailBytes),
          stderr: job.stderr.slice(-tailBytes),
          logPath: job.logPath,
        });
      }
      const activeDevPorts = deps.listDevPorts ? await deps.listDevPorts().catch(() => []) : [];
      return makeOk({
        jobId: job.jobId,
        status: job.status,
        command: job.command,
        cwd: job.cwd,
        startedAt: job.startedAt,
        finishedAt: job.finishedAt,
        exitCode: job.exitCode,
        stdoutTail: job.stdout.slice(-2048),
        stderrTail: job.stderr.slice(-2048),
        logPath: job.logPath,
        ...(activeDevPorts.length > 0
          ? {
              devPorts: activeDevPorts.map((p) => ({
                port: p.port,
                name: p.alias || p.suggestedName,
                url: p.url,
              })),
            }
          : {}),
      });
    }

    const command = typeof input.command === 'string' ? input.command : '';
    if (!command.trim()) {
      return makeFail('ACTION_BLOCKED', 'command is required');
    }
    const cwd = typeof input.cwd === 'string' ? input.cwd : undefined;
    const timeoutMs = typeof input.timeoutMs === 'number' ? input.timeoutMs : undefined;

    if (input.background === true) {
      jobSeq += 1;
      const jobId = `job-${jobSeq}`;
      const logFileName = `job-${runtimeToken}-${jobSeq}.log`;
      const controller = new AbortController();
      let logPath: string | null = null;
      let logWriter: BoundedAsyncLogWriter | null = null;
      try {
        const wsRoot = await deps.resolveWorkspaceRoot();
        const opened = await openWorkspaceSubpathForWriteNoSymlinkAsync(wsRoot, [
          'out',
          'logs',
          logFileName,
        ]);
        if (opened.handle) {
          logWriter = new BoundedAsyncLogWriter(opened.handle);
          activeLogWriters.set(jobId, logWriter);
          jobLogFiles.set(jobId, logFileName);
          logWriter.append(`$ ${command}\n`);
          logPath = `/workspace/out/logs/${logFileName}`;
        }
      } catch {
        // Optional log file (also safely refuses planted symlinks at out/ or out/logs/)
        logWriter = null;
        logPath = null;
      }

      const job: BackgroundShellJob = {
        jobId,
        command,
        cwd: cwd ?? '/workspace',
        status: 'running',
        startedAt: Date.now(),
        finishedAt: null,
        exitCode: null,
        stdout: '',
        stderr: '',
        logPath,
        controller,
      };
      backgroundJobs.set(jobId, job);
      hooks?.onShellBackgroundStart?.({
        jobId,
        command,
        cwd: job.cwd,
        logPath,
        controller,
      });

      let streamedStderrLen = 0;
      let completed = false;

      const emitDoneOnce = (result: {
        status: 'completed' | 'failed' | 'cancelled';
        exitCode: number | null;
        outputFallback?: string;
      }) => {
        if (completed) return;
        completed = true;
        hooks?.onShellBackgroundDone?.(jobId, result);
      };

      void execShell(command, {
        cwd,
        timeoutMs: timeoutMs ?? 1_800_000,
        signal: controller.signal,
        onChunk: (stream, chunk) => {
          if (stream === 'stdout') {
            job.stdout = appendRing(job.stdout, chunk, MAX_JOB_RING_BYTES);
          } else {
            streamedStderrLen += chunk.length;
            job.stderr = appendRing(job.stderr, chunk, MAX_JOB_RING_BYTES);
          }
          logWriter?.append(chunk);
          hooks?.onShellBackgroundChunk?.(jobId, stream, chunk);
        },
      })
        .then((res) => {
          if (!job.stdout && res.stdout) {
            job.stdout = appendRing(job.stdout, res.stdout, MAX_JOB_RING_BYTES);
            logWriter?.append(res.stdout);
          }
          if (res.stderr && res.stderr.length > streamedStderrLen) {
            const unseenStderr = res.stderr.slice(streamedStderrLen);
            job.stderr = appendRing(job.stderr, unseenStderr, MAX_JOB_RING_BYTES);
            logWriter?.append(unseenStderr);
          }
          void closeJobLogWriter(jobId);
          job.exitCode = res.exitCode;
          job.finishedAt = Date.now();
          const wasCancelled = job.status === 'cancelled' || controller.signal.aborted;
          const finalStatus: 'completed' | 'failed' | 'cancelled' = !wasCancelled
            ? res.exitCode === 0
              ? 'completed'
              : 'failed'
            : 'cancelled';
          job.status = finalStatus;
          const combinedFallback = [res.stdout, res.stderr].filter(Boolean).join('\n');
          emitDoneOnce({
            status: finalStatus,
            exitCode: job.exitCode,
            ...(combinedFallback ? { outputFallback: combinedFallback } : {}),
          });
          pruneFinishedJobs();
        })
        .catch((err) => {
          if (completed) {
            void closeJobLogWriter(jobId);
            return;
          }
          const msg = `${(err as Error).message}\n`;
          job.stderr = appendRing(job.stderr, msg, MAX_JOB_RING_BYTES);
          logWriter?.append(msg);
          void closeJobLogWriter(jobId);
          job.exitCode = controller.signal.aborted ? 130 : 1;
          job.finishedAt = Date.now();
          const finalStatus: 'failed' | 'cancelled' =
            job.status === 'cancelled' || controller.signal.aborted ? 'cancelled' : 'failed';
          job.status = finalStatus;
          emitDoneOnce({
            status: finalStatus,
            exitCode: job.exitCode,
            outputFallback: msg,
          });
          pruneFinishedJobs();
        });

      return makeOk({
        jobId,
        status: 'running',
        command,
        cwd: job.cwd,
        startedAt: job.startedAt,
        logPath,
      });
    }

    const out = await execShell(command, {
      cwd,
      timeoutMs,
      signal: hooks?.shellSignal,
      onChunk: hooks?.onShellChunk,
    });
    if (out.stdout.length > SPILL_THRESHOLD) {
      let logPath: string | undefined;
      try {
        const wsRoot = await deps.resolveWorkspaceRoot();
        spillSeq += 1;
        const fname = `shell-${Date.now()}-${runtimeToken}-${String(spillSeq).padStart(6, '0')}.log`;
        await writeWorkspaceSubpathNoSymlinkAsync(wsRoot, ['out', 'logs', fname], out.stdout);
        logPath = `/workspace/out/logs/${fname}`;
        scheduleSpillPrune(wsRoot);
      } catch {
        // Best effort (also safely refuses planted symlinks)
      }
      return makeOk({
        ...out,
        stdout:
          out.stdout.slice(0, 16_384) +
          `\n... [truncated ${out.stdout.length - 32_768} chars${logPath ? `, full log at ${logPath}` : ''}] ...\n` +
          out.stdout.slice(-16_384),
        stdoutTruncated: true,
        totalStdoutBytes: out.stdout.length,
        ...(logPath ? { logPath } : {}),
      });
    }
    return makeOk(out);
  }

  function close(): void {
    for (const state of spillPruneCoordinators.values()) {
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = null;
      }
    }
    spillPruneCoordinators.clear();
    for (const jobId of Array.from(activeLogWriters.keys())) {
      void closeJobLogWriter(jobId);
    }
    for (const job of backgroundJobs.values()) {
      if (job.status === 'running') {
        job.status = 'cancelled';
        job.finishedAt = Date.now();
        try {
          job.controller.abort();
        } catch {
          // Ignore abort errors on shutdown
        }
      }
    }
  }

  return {
    executeShellTool,
    flushSpillPrune,
    close,
  };
}
