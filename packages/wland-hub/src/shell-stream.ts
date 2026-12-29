import { appendRing } from './platform.js';
import { redactSecretText } from './redaction.js';

export type ShellRunStatus = 'running' | 'completed' | 'failed' | 'cancelled';

export interface ShellRunRecord {
  runId: string;
  actionId: string;
  jobId?: string;
  client: string;
  userId?: string;
  userDisplayName?: string;
  userColor?: string;
  command: string;
  cwd: string;
  background: boolean;
  status: ShellRunStatus;
  startedAt: number;
  finishedAt: number | null;
  exitCode: number | null;
  output: string;
  logPath?: string | null;
}

export type ShellStreamEvent =
  | { type: 'shell.start'; run: ShellRunRecord }
  | { type: 'shell.chunk'; runId: string; stream: 'stdout' | 'stderr'; chunk: string }
  | { type: 'shell.done'; run: ShellRunRecord };

const MAX_OUTPUT_CHARS = 65_536;
const MAX_SHELL_RUNS = 40;

interface InternalRun {
  record: ShellRunRecord;
  controller: AbortController | null;
  pendingOut: string;
  pendingErr: string;
  flushTimer: ReturnType<typeof setTimeout> | null;
}

export class ShellRunRegistry {
  private readonly runs = new Map<string, InternalRun>();
  private readonly order: string[] = [];
  private readonly onEvent?: (event: ShellStreamEvent) => void;
  private readonly flushIntervalMs: number;

  constructor(options: {
    onEvent?: (event: ShellStreamEvent) => void;
    flushIntervalMs?: number;
  } = {}) {
    this.onEvent = options.onEvent;
    this.flushIntervalMs = options.flushIntervalMs ?? 80;
  }

  startRun(
    params: {
      runId: string;
      actionId: string;
      jobId?: string;
      client: string;
      userId?: string;
      userDisplayName?: string;
      userColor?: string;
      command: string;
      cwd: string;
      background: boolean;
      logPath?: string | null;
    },
    controller: AbortController | null,
  ): ShellRunRecord {
    const record: ShellRunRecord = {
      runId: params.runId,
      actionId: params.actionId,
      ...(params.jobId ? { jobId: params.jobId } : {}),
      client: params.client,
      ...(params.userId ? { userId: params.userId } : {}),
      ...(params.userDisplayName ? { userDisplayName: params.userDisplayName } : {}),
      ...(params.userColor ? { userColor: params.userColor } : {}),
      command: redactSecretText(params.command),
      cwd: params.cwd,
      background: params.background,
      status: 'running',
      startedAt: Date.now(),
      finishedAt: null,
      exitCode: null,
      output: '',
      ...(params.logPath !== undefined ? { logPath: params.logPath } : {}),
    };
    const internal: InternalRun = {
      record,
      controller,
      pendingOut: '',
      pendingErr: '',
      flushTimer: null,
    };
    this.runs.set(record.runId, internal);
    this.order.unshift(record.runId);
    this.prune();
    this.onEvent?.({ type: 'shell.start', run: { ...record } });
    return { ...record };
  }

  private flush(internal: InternalRun): void {
    if (internal.flushTimer) {
      clearTimeout(internal.flushTimer);
      internal.flushTimer = null;
    }
    if (internal.pendingOut) {
      const chunk = internal.pendingOut;
      internal.pendingOut = '';
      this.onEvent?.({
        type: 'shell.chunk',
        runId: internal.record.runId,
        stream: 'stdout',
        chunk,
      });
    }
    if (internal.pendingErr) {
      const chunk = internal.pendingErr;
      internal.pendingErr = '';
      this.onEvent?.({
        type: 'shell.chunk',
        runId: internal.record.runId,
        stream: 'stderr',
        chunk,
      });
    }
  }

  appendChunk(
    runId: string,
    stream: 'stdout' | 'stderr',
    rawChunk: string,
    options?: { preRedacted?: boolean },
  ): string {
    const internal = this.runs.get(runId);
    const safeChunk = options?.preRedacted ? rawChunk : redactSecretText(rawChunk);
    if (!internal || !safeChunk || internal.record.status !== 'running') return safeChunk;
    internal.record.output = appendRing(internal.record.output, safeChunk, MAX_OUTPUT_CHARS);
    if (stream === 'stdout') {
      internal.pendingOut += safeChunk;
    } else {
      internal.pendingErr += safeChunk;
    }
    if (!internal.flushTimer) {
      internal.flushTimer = setTimeout(() => this.flush(internal), this.flushIntervalMs);
    }
    return safeChunk;
  }

  finishRun(
    runId: string,
    patch: {
      status: Exclude<ShellRunStatus, 'running'>;
      exitCode: number | null;
      outputFallback?: string;
      preRedacted?: boolean;
    },
  ): ShellRunRecord | null {
    const internal = this.runs.get(runId);
    if (!internal) return null;
    if (internal.record.status !== 'running') {
      if (internal.flushTimer) {
        clearTimeout(internal.flushTimer);
        internal.flushTimer = null;
      }
      internal.pendingOut = '';
      internal.pendingErr = '';
      internal.controller = null;
      return { ...internal.record };
    }
    if (!internal.record.output && patch.outputFallback) {
      const safe = patch.preRedacted
        ? patch.outputFallback
        : redactSecretText(patch.outputFallback);
      internal.record.output = appendRing('', safe, MAX_OUTPUT_CHARS);
      internal.pendingOut += safe;
    }
    this.flush(internal);
    internal.controller = null;
    internal.record.status = patch.status;
    internal.record.exitCode = patch.exitCode;
    internal.record.finishedAt = Date.now();
    this.prune();
    const snap = { ...internal.record };
    this.onEvent?.({ type: 'shell.done', run: snap });
    return snap;
  }

  private findInternal(id: string): InternalRun | undefined {
    const direct = this.runs.get(id);
    if (direct) return direct;
    for (const item of this.runs.values()) {
      if (item.record.actionId === id || item.record.jobId === id) {
        return item;
      }
    }
    return undefined;
  }

  cancelRun(id: string): { found: boolean; cancelled: boolean; run?: ShellRunRecord } {
    const internal = this.findInternal(id);
    if (!internal) return { found: false, cancelled: false };
    if (internal.record.status !== 'running') {
      return { found: true, cancelled: false, run: { ...internal.record } };
    }
    internal.record.status = 'cancelled';
    internal.record.exitCode = 130;
    internal.record.finishedAt = Date.now();
    this.flush(internal);
    const ctrl = internal.controller;
    internal.controller = null;
    if (ctrl && !ctrl.signal.aborted) {
      ctrl.abort();
    }
    const snap = { ...internal.record };
    this.onEvent?.({ type: 'shell.done', run: snap });
    return { found: true, cancelled: true, run: snap };
  }

  cancelAllRunning(): number {
    let count = 0;
    for (const [id, item] of Array.from(this.runs.entries())) {
      if (item.record.status === 'running') {
        const res = this.cancelRun(id);
        if (res.cancelled) count += 1;
      }
    }
    return count;
  }

  getRun(id: string): ShellRunRecord | null {
    const internal = this.findInternal(id);
    return internal ? { ...internal.record } : null;
  }

  listRuns(limit = MAX_SHELL_RUNS): ShellRunRecord[] {
    const out: ShellRunRecord[] = [];
    for (const id of this.order) {
      const item = this.runs.get(id);
      if (!item) continue;
      out.push({ ...item.record });
      if (out.length >= limit) break;
    }
    return out;
  }

  clearFinished(): void {
    for (let i = this.order.length - 1; i >= 0; i -= 1) {
      const id = this.order[i]!;
      const item = this.runs.get(id);
      if (!item || item.record.status !== 'running') {
        if (item?.flushTimer) clearTimeout(item.flushTimer);
        this.runs.delete(id);
        this.order.splice(i, 1);
      }
    }
  }

  dispose(): void {
    for (const item of this.runs.values()) {
      if (item.flushTimer) {
        clearTimeout(item.flushTimer);
        item.flushTimer = null;
      }
      if (item.controller && !item.controller.signal.aborted) {
        item.controller.abort();
      }
    }
    this.runs.clear();
    this.order.length = 0;
  }

  private prune(): void {
    while (this.order.length > MAX_SHELL_RUNS) {
      let removed = false;
      for (let i = this.order.length - 1; i >= 0; i -= 1) {
        const id = this.order[i]!;
        const item = this.runs.get(id);
        if (!item || item.record.status !== 'running') {
          if (item?.flushTimer) clearTimeout(item.flushTimer);
          this.runs.delete(id);
          this.order.splice(i, 1);
          removed = true;
          break;
        }
      }
      if (!removed) break;
    }
  }
}
