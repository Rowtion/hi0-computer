import { close as closeFd, write as writeFd } from 'node:fs';
import type { ErrorCode, ToolResponse } from '@hi0/protocol';
import { appendRing, trimIncompleteUtf8Tail } from '../platform.js';
import type { ShellExecResult } from '../vm-driver.js';
import {
  openWorkspaceSubpathForWriteNoSymlink,
  writeWorkspaceSubpathNoSymlink,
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
const MAX_JOB_RING_BYTES = 262_144;
const MAX_BG_LOG_FILE_BYTES = 8 * 1024 * 1024;
const SPILL_THRESHOLD = 65_536;

export class BoundedAsyncLogWriter {
  private fd: number | null;
  private readonly maxBytes: number;
  private bytesWritten = 0;
  private capped = false;
  private closed = false;
  private queue: Promise<void> = Promise.resolve();

  constructor(fd: number, maxBytes = MAX_BG_LOG_FILE_BYTES) {
    this.fd = fd;
    this.maxBytes = maxBytes;
  }

  append(text: string): void {
    if (this.closed || this.capped || this.fd === null || !text) return;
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
      .then(
        () =>
          new Promise<void>((resolve) => {
            if (this.fd === null) {
              resolve();
              return;
            }
            writeFd(this.fd, slice, 0, slice.length, null, () => resolve());
          }),
      )
      .catch(() => undefined);
  }

  close(): Promise<void> {
    if (this.closed) return this.queue;
    this.closed = true;
    const fdToClose = this.fd;
    if (fdToClose === null) return this.queue;
    this.queue = this.queue
      .then(
        () =>
          new Promise<void>((resolve) => {
            this.fd = null;
            closeFd(fdToClose, () => resolve());
          }),
      )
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
}) {
  const backgroundJobs = new Map<string, BackgroundShellJob>();
  const activeLogWriters = new Map<string, BoundedAsyncLogWriter>();
  let jobSeq = 0;

  function pruneFinishedJobs(): void {
    const finished = [...backgroundJobs.entries()]
      .filter(([, j]) => j.status !== 'running')
      .sort(([, a], [, b]) => (a.finishedAt ?? a.startedAt) - (b.finishedAt ?? b.startedAt));
    while (finished.length > MAX_FINISHED_JOBS) {
      const oldest = finished.shift();
      if (oldest) backgroundJobs.delete(oldest[0]);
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
      const controller = new AbortController();
      let logPath: string | null = null;
      let logWriter: BoundedAsyncLogWriter | null = null;
      try {
        const wsRoot = await deps.resolveWorkspaceRoot();
        const opened = openWorkspaceSubpathForWriteNoSymlink(wsRoot, ['out', 'logs', `${jobId}.log`]);
        logWriter = new BoundedAsyncLogWriter(opened.fd);
        activeLogWriters.set(jobId, logWriter);
        logWriter.append(`$ ${command}\n`);
        logPath = `/workspace/out/logs/${jobId}.log`;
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

      const closeJobLogWriter = () => {
        const writer = activeLogWriters.get(jobId);
        if (writer) {
          activeLogWriters.delete(jobId);
          void writer.close();
        }
      };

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
          closeJobLogWriter();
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
            closeJobLogWriter();
            return;
          }
          const msg = `${(err as Error).message}\n`;
          job.stderr = appendRing(job.stderr, msg, MAX_JOB_RING_BYTES);
          logWriter?.append(msg);
          closeJobLogWriter();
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
        const fname = `shell-${Date.now()}.log`;
        writeWorkspaceSubpathNoSymlink(wsRoot, ['out', 'logs', fname], out.stdout);
        logPath = `/workspace/out/logs/${fname}`;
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
    for (const [jobId, writer] of activeLogWriters.entries()) {
      activeLogWriters.delete(jobId);
      writer.close();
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
    close,
  };
}
