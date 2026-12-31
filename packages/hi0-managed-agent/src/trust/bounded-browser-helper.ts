import { randomUUID } from 'node:crypto';

export const BOUNDED_HELPER_MAX_CONCURRENCY = 4;
export const BOUNDED_HELPER_MAX_STEPS = 6;
export const BOUNDED_HELPER_TIMEOUT_MS = 45_000;

export type BoundedHelperStatus =
  | 'queued'
  | 'running'
  | 'synthesizing'
  | 'completed'
  | 'timed_out'
  | 'failed'
  | 'aborted';

export interface BoundedHelperToolDefinition {
  name: string;
  description?: string;
  readOnly?: boolean;
  sideEffect?: boolean;
}

export interface BoundedHelperToolCall {
  name: string;
  args?: Record<string, unknown>;
}

export interface BoundedHelperEvidenceEntry {
  step: number;
  toolName: string;
  args?: Record<string, unknown>;
  output?: unknown;
  blocked?: boolean;
  error?: string;
}

export interface BoundedHelperStepInput {
  helperId: string;
  label: string;
  prompt: string;
  step: number;
  maxSteps: number;
  isFinalSynthesisStep: boolean;
  tools: readonly BoundedHelperToolDefinition[];
  evidence: readonly BoundedHelperEvidenceEntry[];
  runDir: string;
  tabContextId: string;
  signal: AbortSignal;
}

export interface BoundedHelperStepOutput {
  text?: string;
  toolCalls?: readonly BoundedHelperToolCall[];
}

export interface BoundedHelperStatusSnapshot {
  helperId: string;
  label: string;
  status: BoundedHelperStatus;
  step: number;
  maxSteps: number;
  runDir: string;
  tabContextId: string;
  strippedTools: readonly string[];
  activeToolName?: string;
  startedAt?: number;
  finishedAt?: number;
  error?: string;
}

export interface BoundedHelperRunRequest {
  helperId?: string;
  label: string;
  prompt: string;
  tools: readonly BoundedHelperToolDefinition[];
  extraReadOnlyAllowlist?: readonly string[];
  maxSteps?: number;
  timeoutMs?: number;
  runModelStep: (input: BoundedHelperStepInput) => Promise<BoundedHelperStepOutput>;
  executeTool: (
    toolName: string,
    args: Record<string, unknown>,
    context: { helperId: string; runDir: string; tabContextId: string; signal: AbortSignal },
  ) => Promise<unknown>;
}

export interface BoundedHelperRunResult {
  helperId: string;
  label: string;
  status: BoundedHelperStatus;
  summary: string;
  stepsExecuted: number;
  maxSteps: number;
  finalSynthesisForcedNoTools: boolean;
  strippedTools: string[];
  blockedToolAttempts: string[];
  evidence: BoundedHelperEvidenceEntry[];
  runDir: string;
  tabContextId: string;
  durationMs: number;
  error?: string;
}

export interface BoundedBrowserHelperPoolOptions {
  maxConcurrency?: number;
  defaultMaxSteps?: number;
  defaultTimeoutMs?: number;
  now?: () => number;
}

const FORBIDDEN_HELPER_TOOL_PATTERNS: readonly RegExp[] = [
  /^(?:vault|web_?vault|pay(?:ment)?|checkout|purchase|charge)(?:[_:-]|$)/i,
  /^(?:send|smtp|email_?send|post_?message|notify)(?:[_:-]|$)/i,
  /^(?:delete|remove|drop|archive)(?:[_:-]|$)/i,
  /^(?:schedule|cron|watcher)(?:[_:-]|$)/i,
  /^(?:spawn_?helper|spawn_?subagent|invoke_?subagent|delegate|subagent)(?:[_:-]|$)/i,
  /^(?:submit|write|update|modify|book|login|sign_?in)(?:[_:-]|$)/i,
];

const DEFAULT_READONLY_ALLOWLIST_PATTERNS: readonly RegExp[] = [
  /^browser_(?:open|navigate|goto|read|snapshot|extract|get|query|scroll|screenshot|find|list|inspect)(?:[_:-]|$)/i,
  /^page_(?:read|extract|snapshot|text|query)(?:[_:-]|$)/i,
  /^dom_(?:read|query|extract|snapshot)(?:[_:-]|$)/i,
  /^web_(?:fetch|search|read)(?:[_:-]|$)/i,
  /^http_get$/i,
  /^(?:read|search|fetch|extract|compare|list|get|lookup|inspect)_[a-z0-9_]+$/i,
];

/** Defense-in-depth read-only tool gate; forbidden denylist always takes precedence. */
export function isToolAllowedForBoundedHelper(
  tool: BoundedHelperToolDefinition,
  extraReadOnlyAllowlist?: readonly string[],
): boolean {
  const name = tool.name.trim();
  if (!name || tool.readOnly === false || tool.sideEffect === true) return false;
  if (FORBIDDEN_HELPER_TOOL_PATTERNS.some((re) => re.test(name))) return false;
  if (DEFAULT_READONLY_ALLOWLIST_PATTERNS.some((re) => re.test(name))) return true;
  return Boolean(extraReadOnlyAllowlist?.includes(name));
}

/** Physically strips all forbidden / non-read-only tools before exposing them to a helper. */
export function filterBoundedHelperTools(
  tools: readonly BoundedHelperToolDefinition[],
  extraReadOnlyAllowlist?: readonly string[],
): { allowed: BoundedHelperToolDefinition[]; stripped: string[] } {
  const allowed: BoundedHelperToolDefinition[] = [];
  const stripped: string[] = [];
  for (const tool of tools) {
    if (isToolAllowedForBoundedHelper(tool, extraReadOnlyAllowlist)) {
      allowed.push({ ...tool, readOnly: true, sideEffect: false });
    } else {
      stripped.push(tool.name);
    }
  }
  return { allowed, stripped };
}

function createTimeoutError(timeoutMs: number): Error {
  const err = new Error(`Bounded helper timed out after ${timeoutMs}ms`);
  err.name = 'BoundedHelperTimeoutError';
  return err;
}

const isTimeoutError = (err: unknown): boolean =>
  err instanceof Error && err.name === 'BoundedHelperTimeoutError';

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal, timeoutMs: number): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : createTimeoutError(timeoutMs));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () =>
      reject(signal.reason instanceof Error ? signal.reason : createTimeoutError(timeoutMs));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

/**
 * Lightweight parallel read-only research & comparison helper cage:
 * max concurrency 4, max 6 steps (`tools: []` forced on final step), hard 45,000ms timeout,
 * forbidden tools stripped, live status snapshots for Native Fusion multi-task popover.
 */
export class BoundedBrowserHelperPool {
  private readonly maxConcurrency: number;
  private readonly defaultMaxSteps: number;
  private readonly defaultTimeoutMs: number;
  private readonly nowFn: () => number;

  private activeCount = 0;
  private peakConcurrency = 0;
  private readonly waitQueue: Array<() => void> = [];
  private readonly snapshots = new Map<string, BoundedHelperStatusSnapshot>();
  private readonly listeners = new Set<(snapshot: BoundedHelperStatusSnapshot) => void>();

  constructor(options: BoundedBrowserHelperPoolOptions = {}) {
    this.maxConcurrency = Math.max(1, Math.min(BOUNDED_HELPER_MAX_CONCURRENCY, Math.floor(options.maxConcurrency ?? BOUNDED_HELPER_MAX_CONCURRENCY)));
    this.defaultMaxSteps = Math.max(1, Math.min(BOUNDED_HELPER_MAX_STEPS, Math.floor(options.defaultMaxSteps ?? BOUNDED_HELPER_MAX_STEPS)));
    this.defaultTimeoutMs = Math.max(50, Math.min(BOUNDED_HELPER_TIMEOUT_MS, Math.floor(options.defaultTimeoutMs ?? BOUNDED_HELPER_TIMEOUT_MS)));
    this.nowFn = options.now ?? (() => Date.now());
  }

  getMaxConcurrency(): number {
    return this.maxConcurrency;
  }

  getActiveCount(): number {
    return this.activeCount;
  }

  getPeakConcurrency(): number {
    return this.peakConcurrency;
  }

  getSnapshots(): BoundedHelperStatusSnapshot[] {
    return [...this.snapshots.values()].map((s) => ({ ...s, strippedTools: [...s.strippedTools] }));
  }

  getSnapshot(helperId: string): BoundedHelperStatusSnapshot | null {
    const snap = this.snapshots.get(helperId);
    return snap ? { ...snap, strippedTools: [...snap.strippedTools] } : null;
  }

  onStatusChange(listener: (snapshot: BoundedHelperStatusSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async runBatch(requests: readonly BoundedHelperRunRequest[]): Promise<BoundedHelperRunResult[]> {
    return Promise.all(requests.map((req) => this.spawn(req)));
  }

  async spawn(request: BoundedHelperRunRequest): Promise<BoundedHelperRunResult> {
    const helperId = request.helperId?.trim() || `helper_${randomUUID().slice(0, 8)}`;
    const maxSteps = Math.max(1, Math.min(BOUNDED_HELPER_MAX_STEPS, Math.floor(request.maxSteps ?? this.defaultMaxSteps)));
    const timeoutMs = Math.max(50, Math.min(BOUNDED_HELPER_TIMEOUT_MS, Math.floor(request.timeoutMs ?? this.defaultTimeoutMs)));
    const runDir = `.hi0/runs/${helperId}`;
    const tabContextId = `incognito-${helperId}`;

    const { allowed: allowedTools, stripped: strippedTools } = filterBoundedHelperTools(
      request.tools,
      request.extraReadOnlyAllowlist,
    );
    const allowedByName = new Map(allowedTools.map((tool) => [tool.name, tool]));
    const baseSnap = { helperId, label: request.label, maxSteps, runDir, tabContextId, strippedTools };

    this.updateSnapshot({ ...baseSnap, status: 'queued', step: 0 });
    await this.acquireSlot();

    const startedAt = this.nowFn();
    const evidence: BoundedHelperEvidenceEntry[] = [];
    const blockedToolAttempts: string[] = [];
    let stepsExecuted = 0;
    let finalSynthesisForcedNoTools = false;
    let summary = '';

    const controller = new AbortController();
    const timeoutTimer = setTimeout(() => controller.abort(createTimeoutError(timeoutMs)), timeoutMs);

    try {
      for (let step = 1; step <= maxSteps; step += 1) {
        if (controller.signal.aborted) throw controller.signal.reason ?? createTimeoutError(timeoutMs);

        const isFinalSynthesisStep = step === maxSteps;
        const stepTools = isFinalSynthesisStep ? [] : allowedTools;
        if (isFinalSynthesisStep) finalSynthesisForcedNoTools = true;
        stepsExecuted = step;

        this.updateSnapshot({
          ...baseSnap,
          status: isFinalSynthesisStep ? 'synthesizing' : 'running',
          step,
          startedAt,
        });

        const stepOutput = await raceWithAbort(
          request.runModelStep({
            helperId,
            label: request.label,
            prompt: request.prompt,
            step,
            maxSteps,
            isFinalSynthesisStep,
            tools: stepTools,
            evidence: [...evidence],
            runDir,
            tabContextId,
            signal: controller.signal,
          }),
          controller.signal,
          timeoutMs,
        );

        const requestedCalls = stepOutput.toolCalls ?? [];
        if (isFinalSynthesisStep) {
          for (const attempted of requestedCalls) {
            blockedToolAttempts.push(`${attempted.name}@final_step`);
            evidence.push({
              step,
              toolName: attempted.name,
              blocked: true,
              error: 'Tools are disabled on the final synthesis step (tools: []).',
            });
          }
          summary = (stepOutput.text ?? '').trim();
          break;
        }
        if (requestedCalls.length === 0) {
          summary = (stepOutput.text ?? '').trim();
          break;
        }

        for (const call of requestedCalls) {
          if (controller.signal.aborted) throw controller.signal.reason ?? createTimeoutError(timeoutMs);
          if (!allowedByName.has(call.name)) {
            blockedToolAttempts.push(call.name);
            evidence.push({
              step,
              toolName: call.name,
              args: call.args,
              blocked: true,
              error: `Tool "${call.name}" is forbidden inside BoundedBrowserHelper.`,
            });
            continue;
          }

          this.updateSnapshot({ ...baseSnap, status: 'running', step, activeToolName: call.name, startedAt });
          try {
            const output = await raceWithAbort(
              request.executeTool(call.name, call.args ?? {}, {
                helperId,
                runDir,
                tabContextId,
                signal: controller.signal,
              }),
              controller.signal,
              timeoutMs,
            );
            evidence.push({ step, toolName: call.name, args: call.args, output });
          } catch (toolErr) {
            if (isTimeoutError(toolErr) || controller.signal.aborted) throw toolErr;
            evidence.push({
              step,
              toolName: call.name,
              args: call.args,
              error: toolErr instanceof Error ? toolErr.message : String(toolErr),
            });
          }
        }
      }

      const finishedAt = this.nowFn();
      this.updateSnapshot({ ...baseSnap, status: 'completed', step: stepsExecuted, startedAt, finishedAt });
      return {
        helperId,
        label: request.label,
        status: 'completed',
        summary,
        stepsExecuted,
        maxSteps,
        finalSynthesisForcedNoTools,
        strippedTools,
        blockedToolAttempts,
        evidence,
        runDir,
        tabContextId,
        durationMs: Math.max(0, finishedAt - startedAt),
      };
    } catch (err) {
      const finishedAt = this.nowFn();
      const status: BoundedHelperStatus = isTimeoutError(err) || controller.signal.aborted ? 'timed_out' : 'failed';
      const error = err instanceof Error ? err.message : String(err);
      this.updateSnapshot({ ...baseSnap, status, step: stepsExecuted, startedAt, finishedAt, error });
      return {
        helperId,
        label: request.label,
        status,
        summary,
        stepsExecuted,
        maxSteps,
        finalSynthesisForcedNoTools,
        strippedTools,
        blockedToolAttempts,
        evidence,
        runDir,
        tabContextId,
        durationMs: Math.max(0, finishedAt - startedAt),
        error,
      };
    } finally {
      clearTimeout(timeoutTimer);
      this.releaseSlot();
    }
  }

  private async acquireSlot(): Promise<void> {
    if (this.activeCount < this.maxConcurrency) {
      this.activeCount += 1;
      this.peakConcurrency = Math.max(this.peakConcurrency, this.activeCount);
      return;
    }
    await new Promise<void>((resolve) => this.waitQueue.push(resolve));
  }

  private releaseSlot(): void {
    const next = this.waitQueue.shift();
    if (next) {
      next();
      return;
    }
    this.activeCount = Math.max(0, this.activeCount - 1);
  }

  private updateSnapshot(snapshot: BoundedHelperStatusSnapshot): void {
    this.snapshots.set(snapshot.helperId, snapshot);
    const copy: BoundedHelperStatusSnapshot = { ...snapshot, strippedTools: [...snapshot.strippedTools] };
    for (const listener of this.listeners) listener(copy);
  }
}
