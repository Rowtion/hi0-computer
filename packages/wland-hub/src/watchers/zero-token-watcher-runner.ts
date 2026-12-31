/**
 * Zero-Token Sandbox Script Watcher Runner for Hi0 Computer.
 *
 * Implements the $0-LLM deterministic probe pattern (Apache Maka / Hermes heartbeat2)
 * with Nod #2614 proactive budget reservation and 100% pre-dispatch cancel release:
 *  - Supports `script_watcher` (default) vs `prompt_schedule`.
 *  - Validates probe scripts (<= 80 lines, read-only static safety checks, strict JSON receipt).
 *  - Runs probes via pluggable `SandboxProbeExecutor` (isolated zero-host-reference `node:vm` default).
 *  - Persists `nextCursor`, `runCount`, `llmWakeCount`, `lastInteractionAt` atomically.
 *  - Auto-sleeps idle watchers past `sleepAfterDays` (default 14 days).
 *  - Guarantees 0 LLM calls and $0 budget spend when `changed === false`.
 */

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import vm from 'node:vm';
import {
  countWatcherScriptLines,
  DEFAULT_PROACTIVE_MONTHLY_LIMIT_USD,
  DEFAULT_WATCHER_SLEEP_AFTER_DAYS,
  getRemainingProactiveBudgetUsd,
  isWatcherIdleAsleep,
  MAX_WATCHER_SCRIPT_CHARS,
  MAX_WATCHER_SCRIPT_LINES,
  normalizeSpendBudgetStatus,
  normalizeZeroTokenScriptWatcherSpec,
  WatcherProbeReceiptDtoSchema,
  ZeroTokenScriptWatcherSpecDtoSchema,
  type SpendBudgetStatusDto,
  type WatcherKind,
  type WatcherProbeReceiptDto,
  type ZeroTokenScriptWatcherSpecDto,
} from '@hi0/protocol';

const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
const DEFAULT_WAKE_ESTIMATE_USD = 0.25;
const HIDDEN_UNICODE_RE = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]|\p{Cf}/u;

const READ_ONLY_FORBIDDEN_PATTERNS: ReadonlyArray<readonly [string, RegExp, string]> = [
  ['FORBIDDEN_CHILD_PROCESS', /\b(?:child_process|execSync|execFileSync|spawnSync|execFile|spawn|fork)\b/, 'must not spawn subprocesses'],
  ['FORBIDDEN_FS_WRITE', /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|unlinkSync|unlink|rmSync|rmdirSync|renameSync|chmodSync|createWriteStream)\b/, 'must not mutate filesystem'],
  ['FORBIDDEN_DYNAMIC_EVAL', /\b(?:eval\s*\(|new\s+Function\b|Function\s*\()/, 'must not use eval or Function'],
  ['FORBIDDEN_SANDBOX_ESCAPE', /\b(?:__proto__|constructor\s*\.\s*constructor|getPrototypeOf)\b/, 'must not probe prototype chains'],
  ['FORBIDDEN_PROCESS_ACCESS', /\bprocess\.(?:env|exit|kill|binding|dlopen|chdir)\b/, 'must not access process secrets or lifecycle'],
  ['FORBIDDEN_MODULE_IMPORT', /\b(?:require\s*\(|import\s*\()/, 'must not dynamically import host modules'],
  ['FORBIDDEN_NETWORK_MUTATION', /\bmethod\s*:\s*['"`]\s*(?:POST|PUT|PATCH|DELETE)\s*['"`]/i, 'must not issue mutating HTTP methods'],
  ['FORBIDDEN_RAW_SOCKET', /\b(?:net\.connect|tls\.connect|dgram\.createSocket|new\s+WebSocket)\b/, 'must not open raw sockets'],
];

export type WatcherRunnerErrorCode =
  | 'WATCHER_NOT_FOUND'
  | 'INVALID_WATCHER_SPEC'
  | 'PROBE_SCRIPT_REJECTED'
  | 'PROBE_EXECUTION_FAILED'
  | 'PROBE_TIMEOUT'
  | 'PROBE_INVALID_OUTPUT';

export class WatcherRunnerError extends Error {
  readonly code: WatcherRunnerErrorCode;
  readonly details?: readonly string[];

  constructor(code: WatcherRunnerErrorCode, message: string, details?: readonly string[]) {
    super(message);
    this.name = 'WatcherRunnerError';
    this.code = code;
    this.details = details;
  }
}

export interface WatcherScriptValidationResult {
  ok: boolean;
  lineCount: number;
  violations: string[];
}

export function validateWatcherProbeScript(
  script: string,
  options: { readOnly?: boolean } = {},
): WatcherScriptValidationResult {
  if (typeof script !== 'string' || script.trim().length === 0) {
    return { ok: false, lineCount: 0, violations: ['Probe script must be a non-empty string'] };
  }
  const violations: string[] = [];
  const lineCount = countWatcherScriptLines(script);
  if (script.length > MAX_WATCHER_SCRIPT_CHARS) {
    violations.push(`Script exceeds max chars (${script.length} > ${MAX_WATCHER_SCRIPT_CHARS})`);
  }
  if (lineCount > MAX_WATCHER_SCRIPT_LINES) {
    violations.push(`Script exceeds max lines (${lineCount} > ${MAX_WATCHER_SCRIPT_LINES})`);
  }
  if (HIDDEN_UNICODE_RE.test(script)) {
    violations.push('Script contains forbidden hidden/bidi Unicode characters');
  }
  if (options.readOnly !== false) {
    for (const [code, pattern, reason] of READ_ONLY_FORBIDDEN_PATTERNS) {
      if (pattern.test(script)) violations.push(`${code}: probe ${reason}`);
    }
  }
  return { ok: violations.length === 0, lineCount, violations };
}

export function parseWatcherProbeOutput(raw: unknown): WatcherProbeReceiptDto {
  let candidate: unknown = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) throw new WatcherRunnerError('PROBE_INVALID_OUTPUT', 'Probe produced empty output');
    try {
      candidate = JSON.parse(trimmed);
    } catch {
      const lastLine = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).at(-1);
      if (!lastLine) throw new WatcherRunnerError('PROBE_INVALID_OUTPUT', 'Probe output is not valid JSON');
      try {
        candidate = JSON.parse(lastLine);
      } catch (err) {
        throw new WatcherRunnerError('PROBE_INVALID_OUTPUT', `Probe output is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  const parsed = WatcherProbeReceiptDtoSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new WatcherRunnerError('PROBE_INVALID_OUTPUT', `Probe receipt violated schema: ${parsed.error.issues.map((i) => i.message).join('; ')}`);
  }
  return parsed.data;
}

export interface SandboxProbeContext {
  watcherId: string;
  script: string;
  cursor: string;
  nowMs: number;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface SandboxProbeExecutor {
  execute(ctx: SandboxProbeContext): Promise<WatcherProbeReceiptDto | string>;
}

/**
 * Default restricted `node:vm` probe executor: passes ONLY primitive values across
 * the VM membrane (zero host functions/objects to prevent prototype-chain escape),
 * disables codegen (`strings: false, wasm: false`), and enforces strict timeout.
 */
export function createDefaultSandboxProbeExecutor(): SandboxProbeExecutor {
  return {
    async execute(ctx: SandboxProbeContext): Promise<WatcherProbeReceiptDto> {
      if (ctx.signal?.aborted) {
        throw new WatcherRunnerError('PROBE_EXECUTION_FAILED', 'Probe aborted before start');
      }
      const timeoutMs = Math.max(50, Math.min(30_000, Math.trunc(ctx.timeoutMs)));
      const vmContext = vm.createContext(
        { cursor: String(ctx.cursor), nowMs: Number(ctx.nowMs), watcherId: String(ctx.watcherId) },
        { name: `hi0-watcher-probe:${ctx.watcherId}`, codeGeneration: { strings: false, wasm: false } },
      );
      const wrapped =
        '(async () => {\n' +
        '  let __emitted;\n' +
        '  let __hasEmitted = false;\n' +
        '  const emit = (v) => { __emitted = v; __hasEmitted = true; };\n' +
        '  const __ret = await (async () => {\n' +
        `${ctx.script}\n` +
        '  })();\n' +
        '  return JSON.stringify(__hasEmitted ? __emitted : __ret);\n' +
        '})()';
      const script = new vm.Script(wrapped, { filename: `watcher-probe-${ctx.watcherId}.js` });
      let timer: ReturnType<typeof setTimeout> | null = null;
      const runPromise = Promise.resolve().then(() => script.runInContext(vmContext, { timeout: timeoutMs }));
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new WatcherRunnerError('PROBE_TIMEOUT', `Probe timed out after ${timeoutMs}ms`)), timeoutMs);
      });
      try {
        const serialized = await Promise.race([runPromise, timeoutPromise]);
        if (typeof serialized !== 'string') {
          throw new WatcherRunnerError('PROBE_INVALID_OUTPUT', 'Probe did not return a JSON-serializable receipt');
        }
        return parseWatcherProbeOutput(serialized);
      } catch (err) {
        if (err instanceof WatcherRunnerError) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        if (/Script execution timed out/i.test(msg)) {
          throw new WatcherRunnerError('PROBE_TIMEOUT', `Probe timed out after ${timeoutMs}ms`);
        }
        throw new WatcherRunnerError('PROBE_EXECUTION_FAILED', `Probe failed: ${msg}`);
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    },
  };
}

export interface ProactiveBudgetReservation {
  reservationId: string;
  reservedUsd: number;
}

export interface ProactiveBudgetController {
  reserve(input: { watcherId: string; estimatedUsd: number; reason: string }): Promise<ProactiveBudgetReservation | null> | ProactiveBudgetReservation | null;
  settle(input: { reservationId: string; actualUsd: number }): Promise<void> | void;
  release(input: { reservationId: string; reason: string }): Promise<void> | void;
}

function roundUsd(amount: number): number {
  return Math.round(amount * 1_000_000) / 1_000_000;
}

/** Deterministic proactive spend pool implementing Nod #2614 reserve/settle/release. */
export class ProactiveBudgetPool implements ProactiveBudgetController {
  private status: SpendBudgetStatusDto;
  private readonly activeReservations = new Map<string, number>();

  constructor(initial?: Partial<SpendBudgetStatusDto>) {
    this.status = normalizeSpendBudgetStatus({ proactiveMonthlyLimitUsd: DEFAULT_PROACTIVE_MONTHLY_LIMIT_USD, ...initial });
  }

  getStatus(): SpendBudgetStatusDto {
    return { ...this.status };
  }

  getRemainingUsd(): number {
    return getRemainingProactiveBudgetUsd(this.status);
  }

  reserve(input: { watcherId: string; estimatedUsd: number; reason: string }): ProactiveBudgetReservation | null {
    const amount = roundUsd(Math.max(0, input.estimatedUsd));
    if (amount > this.getRemainingUsd()) return null;
    const reservationId = `res-${randomBytes(8).toString('hex')}`;
    this.activeReservations.set(reservationId, amount);
    this.status = normalizeSpendBudgetStatus({
      ...this.status,
      proactiveReservedUsd: roundUsd(this.status.proactiveReservedUsd + amount),
      updatedAt: Date.now(),
    });
    return { reservationId, reservedUsd: amount };
  }

  settle(input: { reservationId: string; actualUsd: number }): void {
    const reserved = this.activeReservations.get(input.reservationId);
    if (reserved === undefined) return;
    this.activeReservations.delete(input.reservationId);
    const actual = roundUsd(Math.max(0, input.actualUsd));
    this.status = normalizeSpendBudgetStatus({
      ...this.status,
      proactiveReservedUsd: Math.max(0, roundUsd(this.status.proactiveReservedUsd - reserved)),
      proactiveSpentUsd: roundUsd(this.status.proactiveSpentUsd + actual),
      monthlySpentUsd: roundUsd(this.status.monthlySpentUsd + actual),
      updatedAt: Date.now(),
    });
  }

  release(input: { reservationId: string; reason: string }): void {
    const reserved = this.activeReservations.get(input.reservationId);
    if (reserved === undefined) return;
    this.activeReservations.delete(input.reservationId);
    this.status = normalizeSpendBudgetStatus({
      ...this.status,
      proactiveReservedUsd: Math.max(0, roundUsd(this.status.proactiveReservedUsd - reserved)),
      updatedAt: Date.now(),
    });
  }
}

export interface RegisteredWatcherRecord extends ZeroTokenScriptWatcherSpecDto {
  kind: WatcherKind;
  prompt?: string;
  readOnlyProbe: boolean;
  estimatedWakeCostUsd: number;
  runCount: number;
  llmWakeCount: number;
  lastRunAt: number | null;
  lastChangedAt: number | null;
  lastSummary?: string;
  sleeping: boolean;
  sleptAt: number | null;
}

export interface WatcherRegistrationInput
  extends Partial<Omit<ZeroTokenScriptWatcherSpecDto, 'id' | 'name' | 'cron' | 'script'>> {
  id: string;
  name: string;
  cron: string;
  kind?: WatcherKind;
  script?: string;
  prompt?: string;
  readOnlyProbe?: boolean;
  estimatedWakeCostUsd?: number;
}

export interface WatcherWakeRequest {
  watcher: Readonly<RegisteredWatcherRecord>;
  receipt?: WatcherProbeReceiptDto;
  reservationId?: string;
  signal?: AbortSignal;
}

export interface WatcherWakeOutcome {
  dispatched: boolean;
  cancelled?: boolean;
  actualCostUsd?: number;
  summary?: string;
}

export type WatcherRunStatus = 'disabled' | 'auto_slept' | 'unchanged' | 'budget_exhausted' | 'cancelled' | 'woken';

export interface WatcherRunResult {
  watcherId: string;
  kind: WatcherKind;
  status: WatcherRunStatus;
  changed: boolean;
  cursor: string;
  summary?: string;
  llmWoken: boolean;
  budgetReservedUsd: number;
  budgetSpentUsd: number;
  budgetReleasedUsd: number;
  runCount: number;
  llmWakeCount: number;
  ranAt: number;
}

export interface WatcherStateStore {
  load(): RegisteredWatcherRecord[];
  save(records: readonly RegisteredWatcherRecord[]): void;
}

export function createAtomicJsonWatcherStore(filePath: string): WatcherStateStore {
  return {
    load(): RegisteredWatcherRecord[] {
      if (!existsSync(filePath)) return [];
      const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
      return Array.isArray(parsed) ? (parsed as RegisteredWatcherRecord[]) : [];
    },
    save(records: readonly RegisteredWatcherRecord[]): void {
      mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
      const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
      try {
        writeFileSync(tmpPath, `${JSON.stringify(records, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
        renameSync(tmpPath, filePath);
      } catch (err) {
        try { rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
        throw err;
      }
    },
  };
}

export interface ZeroTokenWatcherRunnerOptions {
  probeExecutor?: SandboxProbeExecutor;
  budgetController?: ProactiveBudgetController;
  stateStore?: WatcherStateStore;
  stateFilePath?: string;
  defaultProbeTimeoutMs?: number;
  now?: () => number;
  onBeforeDispatch?: (req: WatcherWakeRequest) => Promise<{ cancelled?: boolean } | void> | { cancelled?: boolean } | void;
  onWakeLlm?: (req: WatcherWakeRequest) => Promise<WatcherWakeOutcome> | WatcherWakeOutcome;
  onAutoSleep?: (watcher: Readonly<RegisteredWatcherRecord>, nowMs: number) => void;
}

export class ZeroTokenWatcherRunner {
  private readonly watchers = new Map<string, RegisteredWatcherRecord>();
  private readonly probeExecutor: SandboxProbeExecutor;
  private readonly budgetController?: ProactiveBudgetController;
  private readonly stateStore?: WatcherStateStore;
  private readonly defaultProbeTimeoutMs: number;
  private readonly now: () => number;
  private readonly onBeforeDispatch?: ZeroTokenWatcherRunnerOptions['onBeforeDispatch'];
  private readonly onWakeLlm?: ZeroTokenWatcherRunnerOptions['onWakeLlm'];
  private readonly onAutoSleep?: ZeroTokenWatcherRunnerOptions['onAutoSleep'];

  constructor(options: ZeroTokenWatcherRunnerOptions = {}) {
    this.probeExecutor = options.probeExecutor ?? createDefaultSandboxProbeExecutor();
    this.budgetController = options.budgetController;
    this.stateStore = options.stateStore ?? (options.stateFilePath ? createAtomicJsonWatcherStore(options.stateFilePath) : undefined);
    this.defaultProbeTimeoutMs = Math.max(50, Math.trunc(options.defaultProbeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS));
    this.now = options.now ?? (() => Date.now());
    this.onBeforeDispatch = options.onBeforeDispatch;
    this.onWakeLlm = options.onWakeLlm;
    this.onAutoSleep = options.onAutoSleep;
    for (const record of this.stateStore?.load() ?? []) {
      if (record && typeof record.id === 'string' && record.id.trim().length > 0) this.watchers.set(record.id, record);
    }
  }

  private persist(): void {
    this.stateStore?.save([...this.watchers.values()]);
  }

  register(input: WatcherRegistrationInput): RegisteredWatcherRecord {
    const kind: WatcherKind = input.kind ?? 'script_watcher';
    const readOnlyProbe = input.readOnlyProbe !== false;
    const nowMs = this.now();
    const scriptBody = kind === 'script_watcher' ? (input.script ?? '') : (input.script ?? 'return { changed: true, nextCursor: cursor };');
    if (kind === 'script_watcher') {
      const check = validateWatcherProbeScript(scriptBody, { readOnly: readOnlyProbe });
      if (!check.ok) {
        throw new WatcherRunnerError('PROBE_SCRIPT_REJECTED', `Watcher probe script rejected: ${check.violations.join('; ')}`, check.violations);
      }
    }
    const normalized = normalizeZeroTokenScriptWatcherSpec(
      { ...input, script: scriptBody, sleepAfterDays: input.sleepAfterDays ?? DEFAULT_WATCHER_SLEEP_AFTER_DAYS },
      nowMs,
    );
    const parsed = ZeroTokenScriptWatcherSpecDtoSchema.safeParse(normalized);
    if (!parsed.success) {
      throw new WatcherRunnerError('INVALID_WATCHER_SPEC', `Invalid watcher spec: ${parsed.error.issues.map((i) => i.message).join('; ')}`);
    }
    const prev = this.watchers.get(parsed.data.id);
    const record: RegisteredWatcherRecord = {
      ...parsed.data,
      kind,
      prompt: input.prompt,
      readOnlyProbe,
      estimatedWakeCostUsd: roundUsd(Math.max(0, input.estimatedWakeCostUsd ?? DEFAULT_WAKE_ESTIMATE_USD)),
      runCount: prev?.runCount ?? 0,
      llmWakeCount: prev?.llmWakeCount ?? 0,
      lastRunAt: prev?.lastRunAt ?? null,
      lastChangedAt: prev?.lastChangedAt ?? null,
      lastSummary: prev?.lastSummary,
      sleeping: false,
      sleptAt: null,
    };
    this.watchers.set(record.id, record);
    this.persist();
    return { ...record };
  }

  getWatcher(watcherId: string): RegisteredWatcherRecord | null {
    const found = this.watchers.get(watcherId);
    return found ? { ...found } : null;
  }

  listWatchers(): RegisteredWatcherRecord[] {
    return [...this.watchers.values()].map((item) => ({ ...item }));
  }

  recordUserInteraction(watcherId: string, nowMs = this.now()): RegisteredWatcherRecord {
    const record = this.watchers.get(watcherId);
    if (!record) throw new WatcherRunnerError('WATCHER_NOT_FOUND', `Unknown watcher '${watcherId}'`);
    record.lastInteractionAt = nowMs;
    if (record.sleeping) {
      record.sleeping = false;
      record.sleptAt = null;
      record.enabled = true;
    }
    this.persist();
    return { ...record };
  }

  async runWatcher(
    watcherId: string,
    options: { nowMs?: number; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<WatcherRunResult> {
    const record = this.watchers.get(watcherId);
    if (!record) throw new WatcherRunnerError('WATCHER_NOT_FOUND', `Unknown watcher '${watcherId}'`);
    const nowMs = options.nowMs ?? this.now();

    if (!record.enabled) return this.buildResult(record, record.sleeping ? 'auto_slept' : 'disabled', false, nowMs);
    if (isWatcherIdleAsleep(record, nowMs)) {
      record.sleeping = true;
      record.enabled = false;
      record.sleptAt = nowMs;
      this.persist();
      this.onAutoSleep?.({ ...record }, nowMs);
      return this.buildResult(record, 'auto_slept', false, nowMs);
    }
    if (options.signal?.aborted) return this.buildResult(record, 'cancelled', false, nowMs);

    let receipt: WatcherProbeReceiptDto | undefined;
    if (record.kind === 'script_watcher') {
      const check = validateWatcherProbeScript(record.script, { readOnly: record.readOnlyProbe });
      if (!check.ok) {
        throw new WatcherRunnerError('PROBE_SCRIPT_REJECTED', `Watcher probe script rejected: ${check.violations.join('; ')}`, check.violations);
      }
      receipt = parseWatcherProbeOutput(
        await this.probeExecutor.execute({
          watcherId: record.id,
          script: record.script,
          cursor: record.cursor,
          nowMs,
          timeoutMs: options.timeoutMs ?? this.defaultProbeTimeoutMs,
          signal: options.signal,
        }),
      );
      record.runCount += 1;
      record.lastRunAt = nowMs;
      record.cursor = receipt.nextCursor;
      if (receipt.summary !== undefined) record.lastSummary = receipt.summary;
      if (!receipt.changed) {
        this.persist();
        return this.buildResult(record, 'unchanged', false, nowMs, { summary: receipt.summary });
      }
      record.lastChangedAt = nowMs;
      this.persist();
    } else {
      record.runCount += 1;
      record.lastRunAt = nowMs;
      record.lastChangedAt = nowMs;
      this.persist();
    }

    if (options.signal?.aborted) return this.buildResult(record, 'cancelled', true, nowMs, { summary: receipt?.summary });

    let reservation: ProactiveBudgetReservation | null = null;
    if (this.budgetController) {
      reservation = await this.budgetController.reserve({
        watcherId: record.id,
        estimatedUsd: record.estimatedWakeCostUsd,
        reason: `watcher:${record.kind}:${record.id}`,
      });
      if (!reservation) return this.buildResult(record, 'budget_exhausted', true, nowMs, { summary: receipt?.summary });
    }

    const reservedUsd = reservation?.reservedUsd ?? 0;
    const releaseReservation = async (reason: string): Promise<void> => {
      if (reservation && this.budgetController) {
        const resId = reservation.reservationId;
        reservation = null;
        await this.budgetController.release({ reservationId: resId, reason });
      }
    };
    const wakeReq: WatcherWakeRequest = { watcher: { ...record }, receipt, reservationId: reservation?.reservationId, signal: options.signal };

    try {
      const gate = this.onBeforeDispatch ? await this.onBeforeDispatch(wakeReq) : undefined;
      if (gate?.cancelled || options.signal?.aborted) {
        await releaseReservation('cancelled_before_dispatch');
        return this.buildResult(record, 'cancelled', true, nowMs, { summary: receipt?.summary, budgetReservedUsd: reservedUsd, budgetReleasedUsd: reservedUsd });
      }
      const outcome: WatcherWakeOutcome = this.onWakeLlm
        ? await this.onWakeLlm(wakeReq)
        : { dispatched: true, actualCostUsd: reservedUsd, summary: receipt?.summary };
      if (outcome.cancelled || !outcome.dispatched) {
        await releaseReservation('cancelled_by_dispatcher');
        return this.buildResult(record, 'cancelled', true, nowMs, { summary: outcome.summary ?? receipt?.summary, budgetReservedUsd: reservedUsd, budgetReleasedUsd: reservedUsd });
      }
      const actualCostUsd = roundUsd(Math.max(0, outcome.actualCostUsd ?? reservedUsd));
      if (reservation && this.budgetController) {
        const resId = reservation.reservationId;
        reservation = null;
        await this.budgetController.settle({ reservationId: resId, actualUsd: actualCostUsd });
      }
      record.llmWakeCount += 1;
      if (outcome.summary !== undefined) record.lastSummary = outcome.summary;
      this.persist();
      return this.buildResult(record, 'woken', true, nowMs, {
        summary: outcome.summary ?? receipt?.summary,
        llmWoken: true,
        budgetReservedUsd: reservedUsd,
        budgetSpentUsd: actualCostUsd,
      });
    } catch (err) {
      await releaseReservation('wake_error_or_abort');
      if (options.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
        return this.buildResult(record, 'cancelled', true, nowMs, { summary: receipt?.summary, budgetReservedUsd: reservedUsd, budgetReleasedUsd: reservedUsd });
      }
      throw err;
    }
  }

  private buildResult(
    record: RegisteredWatcherRecord,
    status: WatcherRunStatus,
    changed: boolean,
    ranAt: number,
    extra: Partial<Pick<WatcherRunResult, 'summary' | 'llmWoken' | 'budgetReservedUsd' | 'budgetSpentUsd' | 'budgetReleasedUsd'>> = {},
  ): WatcherRunResult {
    return {
      watcherId: record.id,
      kind: record.kind,
      status,
      changed,
      cursor: record.cursor,
      summary: extra.summary,
      llmWoken: extra.llmWoken === true,
      budgetReservedUsd: extra.budgetReservedUsd ?? 0,
      budgetSpentUsd: extra.budgetSpentUsd ?? 0,
      budgetReleasedUsd: extra.budgetReleasedUsd ?? 0,
      runCount: record.runCount,
      llmWakeCount: record.llmWakeCount,
      ranAt,
    };
  }
}
