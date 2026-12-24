import { redactSecretText } from './redaction.js';

export type HostBrowserConsoleLevel = 'log' | 'info' | 'warning' | 'error' | 'debug' | 'exception';

export interface HostBrowserConsoleEntry {
  seq: number;
  ts: number;
  targetId: string;
  level: HostBrowserConsoleLevel;
  text: string;
  url?: string;
  line?: number;
  column?: number;
  stack?: string;
}

export interface HostBrowserNetworkEntry {
  seq: number;
  ts: number;
  targetId: string;
  requestId: string;
  method: string;
  url: string;
  resourceType?: string;
  status?: number;
  statusText?: string;
  ok: boolean;
  failed: boolean;
  canceled?: boolean;
  errorText?: string;
  durationMs?: number;
}

export type HostBrowserDialogType = 'alert' | 'confirm' | 'prompt' | 'beforeunload';
export type HostBrowserDialogAction = 'dismiss' | 'accept';

export interface HostBrowserDialogPolicy {
  action: HostBrowserDialogAction;
  promptText?: string;
}

export interface HostBrowserDialogEntry {
  seq: number;
  ts: number;
  targetId: string;
  type: HostBrowserDialogType;
  message: string;
  url?: string;
  defaultPrompt?: string;
  handled: boolean;
  action: HostBrowserDialogAction;
  promptText?: string;
}

export interface HostBrowserConsoleQuery {
  targetId?: string;
  sinceSeq?: number;
  level?: string;
  limit?: number;
  clear?: boolean;
}

export interface HostBrowserConsoleResult {
  ok: true;
  targetId: string | null;
  entries: HostBrowserConsoleEntry[];
  lastSeq: number;
  errorCount: number;
}

export interface HostBrowserNetworkQuery {
  targetId?: string;
  sinceSeq?: number;
  failedOnly?: boolean;
  statusMin?: number;
  limit?: number;
  clear?: boolean;
}

export interface HostBrowserNetworkResult {
  ok: true;
  targetId: string | null;
  entries: HostBrowserNetworkEntry[];
  lastSeq: number;
  failedCount: number;
}

export interface HostBrowserDialogQuery {
  targetId?: string;
  limit?: number;
  clear?: boolean;
}

export interface HostBrowserDialogResult {
  ok: true;
  targetId: string | null;
  entries: HostBrowserDialogEntry[];
  lastSeq: number;
  policy: HostBrowserDialogPolicy;
}

interface PendingNetworkRequest {
  ts: number;
  method: string;
  url: string;
  resourceType?: string;
}

interface TabDiagnosticsBucket {
  consoleLogs: HostBrowserConsoleEntry[];
  networkLogs: HostBrowserNetworkEntry[];
  dialogLogs: HostBrowserDialogEntry[];
  inFlightRequests: Map<string, PendingNetworkRequest>;
}

const MAX_CONSOLE_ENTRIES_PER_TAB = 200;
const MAX_NETWORK_ENTRIES_PER_TAB = 200;
const MAX_DIALOG_ENTRIES_PER_TAB = 50;
const MAX_INFLIGHT_REQUESTS_PER_TAB = 400;
const MAX_TEXT_CHARS = 1_500;
const MAX_STACK_CHARS = 1_200;
const MAX_URL_CHARS = 512;

const SENSITIVE_QUERY_PARAM_RE =
  /(^|[_\-.])(pass(word|wd)?|secret|token|api[_-]?key|access[_-]?key|auth|signature|sig|key|code|session|cookie|jwt|credential)($|[_\-.])/i;

function truncate(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, Math.max(0, maxLen - 3))}...`;
}

function sanitizeText(raw: string, maxLen = MAX_TEXT_CHARS): string {
  const cleaned = redactSecretText(raw).replace(/\r\n/g, '\n').trim();
  return truncate(cleaned, maxLen);
}

/**
 * Strip embedded userinfo and redact sensitive query parameter values before storing
 * network/console URLs in memory or returning them to agents.
 */
export function sanitizeDiagnosticUrl(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) {
      parsed.username = '';
      parsed.password = '';
    }
    for (const [k] of Array.from(parsed.searchParams.entries())) {
      if (SENSITIVE_QUERY_PARAM_RE.test(k)) {
        parsed.searchParams.set(k, '[redacted]');
      }
    }
    return truncate(redactSecretText(parsed.toString()), MAX_URL_CHARS);
  } catch {
    return truncate(redactSecretText(trimmed), MAX_URL_CHARS);
  }
}

function normalizeConsoleLevel(raw: unknown): HostBrowserConsoleLevel {
  const s = typeof raw === 'string' ? raw.toLowerCase() : '';
  switch (s) {
    case 'warning':
    case 'warn':
      return 'warning';
    case 'error':
    case 'assert':
      return 'error';
    case 'info':
      return 'info';
    case 'debug':
    case 'trace':
    case 'verbose':
      return 'debug';
    case 'exception':
      return 'exception';
    default:
      return 'log';
  }
}

function formatCdpRemoteObject(arg: unknown): string {
  if (!arg || typeof arg !== 'object') return String(arg ?? '');
  const obj = arg as Record<string, unknown>;
  if (typeof obj.unserializableValue === 'string') return obj.unserializableValue;
  if ('value' in obj && obj.value !== undefined) {
    if (typeof obj.value === 'string') return obj.value;
    try {
      return JSON.stringify(obj.value);
    } catch {
      return String(obj.value);
    }
  }
  if (typeof obj.description === 'string' && obj.description.trim()) {
    return obj.description;
  }
  if (typeof obj.className === 'string' && obj.className.trim()) {
    return `[${obj.className}]`;
  }
  if (typeof obj.type === 'string') {
    return `[${obj.type}]`;
  }
  return '';
}

function formatStackTrace(stackTrace: unknown): {
  url?: string;
  line?: number;
  column?: number;
  stack?: string;
} {
  if (!stackTrace || typeof stackTrace !== 'object') return {};
  const frames = (stackTrace as { callFrames?: unknown }).callFrames;
  if (!Array.isArray(frames) || frames.length === 0) return {};
  const lines: string[] = [];
  let topUrl: string | undefined;
  let topLine: number | undefined;
  let topCol: number | undefined;
  for (let i = 0; i < Math.min(frames.length, 6); i++) {
    const f = frames[i] as Record<string, unknown> | undefined;
    if (!f || typeof f !== 'object') continue;
    const fn =
      typeof f.functionName === 'string' && f.functionName ? f.functionName : '<anonymous>';
    const url = typeof f.url === 'string' && f.url ? sanitizeDiagnosticUrl(f.url) : '';
    const line =
      typeof f.lineNumber === 'number' && Number.isFinite(f.lineNumber)
        ? f.lineNumber + 1
        : undefined;
    const col =
      typeof f.columnNumber === 'number' && Number.isFinite(f.columnNumber)
        ? f.columnNumber + 1
        : undefined;
    if (i === 0) {
      if (url) topUrl = url;
      if (line !== undefined) topLine = line;
      if (col !== undefined) topCol = col;
    }
    const loc = url
      ? `${url}${line !== undefined ? `:${line}${col !== undefined ? `:${col}` : ''}` : ''}`
      : '<inline>';
    lines.push(`at ${fn} (${loc})`);
  }
  return {
    ...(topUrl ? { url: topUrl } : {}),
    ...(topLine !== undefined ? { line: topLine } : {}),
    ...(topCol !== undefined ? { column: topCol } : {}),
    ...(lines.length > 0 ? { stack: sanitizeText(lines.join('\n'), MAX_STACK_CHARS) } : {}),
  };
}

function pushBounded<T>(list: T[], item: T, maxLen: number): void {
  list.push(item);
  if (list.length > maxLen) {
    list.splice(0, list.length - maxLen);
  }
}

function normalizeDialogType(raw: unknown): HostBrowserDialogType {
  const s = typeof raw === 'string' ? raw.toLowerCase() : '';
  if (s === 'confirm' || s === 'prompt' || s === 'beforeunload') return s;
  return 'alert';
}

/**
 * Bounded per-tab ring buffers for CDP Console, Network, and JavaScript Dialog
 * observability & deadlock prevention inside HostBrowserManager.
 */
export class HostBrowserDiagnosticsStore {
  private readonly buckets = new Map<string, TabDiagnosticsBucket>();
  private nextConsoleSeq = 1;
  private nextNetworkSeq = 1;
  private nextDialogSeq = 1;
  private dialogPolicy: HostBrowserDialogPolicy = { action: 'dismiss' };

  private getOrCreate(targetId: string): TabDiagnosticsBucket {
    let bucket = this.buckets.get(targetId);
    if (!bucket) {
      bucket = {
        consoleLogs: [],
        networkLogs: [],
        dialogLogs: [],
        inFlightRequests: new Map(),
      };
      this.buckets.set(targetId, bucket);
    }
    return bucket;
  }

  getDialogPolicy(): HostBrowserDialogPolicy {
    return { ...this.dialogPolicy };
  }

  setDialogPolicy(policy: HostBrowserDialogPolicy): HostBrowserDialogPolicy {
    const action: HostBrowserDialogAction = policy.action === 'accept' ? 'accept' : 'dismiss';
    const promptText =
      typeof policy.promptText === 'string' ? policy.promptText.slice(0, 512) : undefined;
    this.dialogPolicy = promptText !== undefined ? { action, promptText } : { action };
    return this.getDialogPolicy();
  }

  recordConsoleApiCalled(
    targetId: string,
    params: Record<string, unknown>,
  ): HostBrowserConsoleEntry | null {
    const level = normalizeConsoleLevel(params.type);
    const args = Array.isArray(params.args) ? params.args : [];
    const rawText = args.map(formatCdpRemoteObject).filter(Boolean).join(' ');
    const text = sanitizeText(rawText || `[console.${level}]`);
    const frameInfo = formatStackTrace(params.stackTrace);
    const entry: HostBrowserConsoleEntry = {
      seq: this.nextConsoleSeq++,
      ts: Date.now(),
      targetId,
      level,
      text,
      ...(frameInfo.url ? { url: frameInfo.url } : {}),
      ...(frameInfo.line !== undefined ? { line: frameInfo.line } : {}),
      ...(frameInfo.column !== undefined ? { column: frameInfo.column } : {}),
      ...(level === 'error' && frameInfo.stack ? { stack: frameInfo.stack } : {}),
    };
    pushBounded(this.getOrCreate(targetId).consoleLogs, entry, MAX_CONSOLE_ENTRIES_PER_TAB);
    return entry;
  }

  recordExceptionThrown(
    targetId: string,
    params: Record<string, unknown>,
  ): HostBrowserConsoleEntry | null {
    const details = (params.exceptionDetails ?? {}) as Record<string, unknown>;
    const exceptionObj = (details.exception ?? {}) as Record<string, unknown>;
    const summary = typeof details.text === 'string' ? details.text.trim() : '';
    const desc =
      typeof exceptionObj.description === 'string'
        ? exceptionObj.description.trim()
        : formatCdpRemoteObject(exceptionObj);
    const combined =
      desc && summary && !desc.includes(summary)
        ? `${summary}: ${desc}`
        : desc || summary || 'Uncaught exception';
    const frameInfo = formatStackTrace(details.stackTrace);
    const url =
      typeof details.url === 'string' && details.url.trim()
        ? sanitizeDiagnosticUrl(details.url)
        : frameInfo.url;
    const line =
      typeof details.lineNumber === 'number' && Number.isFinite(details.lineNumber)
        ? details.lineNumber + 1
        : frameInfo.line;
    const column =
      typeof details.columnNumber === 'number' && Number.isFinite(details.columnNumber)
        ? details.columnNumber + 1
        : frameInfo.column;

    const entry: HostBrowserConsoleEntry = {
      seq: this.nextConsoleSeq++,
      ts: Date.now(),
      targetId,
      level: 'exception',
      text: sanitizeText(combined),
      ...(url ? { url } : {}),
      ...(line !== undefined ? { line } : {}),
      ...(column !== undefined ? { column } : {}),
      ...(frameInfo.stack ? { stack: frameInfo.stack } : {}),
    };
    pushBounded(this.getOrCreate(targetId).consoleLogs, entry, MAX_CONSOLE_ENTRIES_PER_TAB);
    return entry;
  }

  recordRequestWillBeSent(targetId: string, params: Record<string, unknown>): void {
    const requestId = typeof params.requestId === 'string' ? params.requestId : '';
    if (!requestId) return;
    const req = (params.request ?? {}) as Record<string, unknown>;
    const rawUrl = typeof req.url === 'string' ? req.url : '';
    if (!rawUrl || rawUrl.startsWith('data:') || rawUrl.startsWith('blob:')) return;
    const method = typeof req.method === 'string' && req.method ? req.method.toUpperCase() : 'GET';
    const resourceType = typeof params.type === 'string' && params.type ? params.type : undefined;
    const bucket = this.getOrCreate(targetId);
    if (bucket.inFlightRequests.size >= MAX_INFLIGHT_REQUESTS_PER_TAB) {
      const oldestKey = bucket.inFlightRequests.keys().next().value;
      if (oldestKey !== undefined) {
        bucket.inFlightRequests.delete(oldestKey);
      }
    }
    bucket.inFlightRequests.set(requestId, {
      ts: Date.now(),
      method,
      url: sanitizeDiagnosticUrl(rawUrl),
      resourceType,
    });
  }

  recordResponseReceived(
    targetId: string,
    params: Record<string, unknown>,
  ): HostBrowserNetworkEntry | null {
    const requestId = typeof params.requestId === 'string' ? params.requestId : '';
    const response = (params.response ?? {}) as Record<string, unknown>;
    const rawUrl = typeof response.url === 'string' ? response.url : '';
    const bucket = this.getOrCreate(targetId);
    const pending = requestId ? bucket.inFlightRequests.get(requestId) : undefined;
    if (requestId) bucket.inFlightRequests.delete(requestId);

    const url = pending?.url || sanitizeDiagnosticUrl(rawUrl);
    if (!url || url.startsWith('data:') || url.startsWith('blob:')) return null;

    const status =
      typeof response.status === 'number' && Number.isFinite(response.status)
        ? Math.round(response.status)
        : undefined;
    const statusText =
      typeof response.statusText === 'string' && response.statusText.trim()
        ? truncate(response.statusText.trim(), 80)
        : undefined;
    const failed = status !== undefined ? status >= 400 : false;
    const now = Date.now();
    const entry: HostBrowserNetworkEntry = {
      seq: this.nextNetworkSeq++,
      ts: now,
      targetId,
      requestId: requestId || `resp_${this.nextNetworkSeq}`,
      method: pending?.method ?? 'GET',
      url,
      ...(pending?.resourceType || (typeof params.type === 'string' && params.type)
        ? { resourceType: pending?.resourceType ?? String(params.type) }
        : {}),
      ...(status !== undefined ? { status } : {}),
      ...(statusText ? { statusText } : {}),
      ok: !failed,
      failed,
      ...(pending ? { durationMs: Math.max(0, now - pending.ts) } : {}),
    };
    pushBounded(bucket.networkLogs, entry, MAX_NETWORK_ENTRIES_PER_TAB);
    return entry;
  }

  recordLoadingFailed(
    targetId: string,
    params: Record<string, unknown>,
  ): HostBrowserNetworkEntry | null {
    const requestId = typeof params.requestId === 'string' ? params.requestId : '';
    const bucket = this.getOrCreate(targetId);
    const pending = requestId ? bucket.inFlightRequests.get(requestId) : undefined;
    if (requestId) bucket.inFlightRequests.delete(requestId);
    if (!pending) return null;

    const now = Date.now();
    const canceled = params.canceled === true;
    const errorText =
      typeof params.errorText === 'string' && params.errorText.trim()
        ? sanitizeText(params.errorText, 200)
        : canceled
          ? 'net::ERR_ABORTED'
          : 'Network request failed';
    const entry: HostBrowserNetworkEntry = {
      seq: this.nextNetworkSeq++,
      ts: now,
      targetId,
      requestId: requestId || `fail_${this.nextNetworkSeq}`,
      method: pending.method,
      url: pending.url,
      ...(pending.resourceType || (typeof params.type === 'string' && params.type)
        ? { resourceType: pending.resourceType ?? String(params.type) }
        : {}),
      ok: false,
      failed: true,
      ...(canceled ? { canceled: true } : {}),
      errorText,
      durationMs: Math.max(0, now - pending.ts),
    };
    pushBounded(bucket.networkLogs, entry, MAX_NETWORK_ENTRIES_PER_TAB);
    return entry;
  }

  recordDialogOpening(
    targetId: string,
    params: Record<string, unknown>,
  ): { entry: HostBrowserDialogEntry; policy: HostBrowserDialogPolicy } {
    const policy = this.getDialogPolicy();
    const type = normalizeDialogType(params.type);
    const message = sanitizeText(typeof params.message === 'string' ? params.message : '', 600);
    const url =
      typeof params.url === 'string' && params.url.trim()
        ? sanitizeDiagnosticUrl(params.url)
        : undefined;
    const defaultPrompt =
      typeof params.defaultPrompt === 'string' && params.defaultPrompt
        ? sanitizeText(params.defaultPrompt, 200)
        : undefined;
    const entry: HostBrowserDialogEntry = {
      seq: this.nextDialogSeq++,
      ts: Date.now(),
      targetId,
      type,
      message,
      ...(url ? { url } : {}),
      ...(defaultPrompt !== undefined ? { defaultPrompt } : {}),
      handled: true,
      action: policy.action,
      ...(policy.action === 'accept' && policy.promptText !== undefined
        ? { promptText: policy.promptText }
        : {}),
    };
    pushBounded(this.getOrCreate(targetId).dialogLogs, entry, MAX_DIALOG_ENTRIES_PER_TAB);
    return { entry, policy };
  }

  onTopFrameNavigated(targetId: string): void {
    const bucket = this.buckets.get(targetId);
    if (bucket) {
      bucket.inFlightRequests.clear();
    }
  }

  deleteTarget(targetId: string): void {
    this.buckets.delete(targetId);
  }

  clearAll(): void {
    this.buckets.clear();
  }

  getConsoleLogs(
    resolvedTargetId: string | null,
    options?: Omit<HostBrowserConsoleQuery, 'targetId'>,
  ): HostBrowserConsoleResult {
    const bucket = resolvedTargetId ? this.buckets.get(resolvedTargetId) : undefined;
    const all = bucket ? bucket.consoleLogs : [];
    const sinceSeq =
      typeof options?.sinceSeq === 'number' && Number.isFinite(options.sinceSeq)
        ? Math.max(0, Math.floor(options.sinceSeq))
        : 0;
    const levelFilter =
      typeof options?.level === 'string' ? options.level.trim().toLowerCase() : '';
    const limit =
      typeof options?.limit === 'number' && Number.isFinite(options.limit)
        ? Math.max(1, Math.min(200, Math.floor(options.limit)))
        : 50;

    let filtered = all.filter((e) => e.seq > sinceSeq);
    if (levelFilter && levelFilter !== 'all') {
      if (levelFilter === 'errors' || levelFilter === 'error') {
        filtered = filtered.filter((e) => e.level === 'error' || e.level === 'exception');
      } else if (levelFilter === 'warn' || levelFilter === 'warning') {
        filtered = filtered.filter((e) => e.level === 'warning');
      } else {
        filtered = filtered.filter((e) => e.level === levelFilter);
      }
    }
    const entries = filtered.slice(-limit);
    const lastSeq = all.length > 0 ? all[all.length - 1]!.seq : 0;
    const errorCount = all.filter((e) => e.level === 'error' || e.level === 'exception').length;
    if (options?.clear && bucket) {
      bucket.consoleLogs = [];
    }
    return {
      ok: true,
      targetId: resolvedTargetId,
      entries,
      lastSeq,
      errorCount,
    };
  }

  getNetworkLogs(
    resolvedTargetId: string | null,
    options?: Omit<HostBrowserNetworkQuery, 'targetId'>,
  ): HostBrowserNetworkResult {
    const bucket = resolvedTargetId ? this.buckets.get(resolvedTargetId) : undefined;
    const all = bucket ? bucket.networkLogs : [];
    const sinceSeq =
      typeof options?.sinceSeq === 'number' && Number.isFinite(options.sinceSeq)
        ? Math.max(0, Math.floor(options.sinceSeq))
        : 0;
    const statusMin =
      typeof options?.statusMin === 'number' && Number.isFinite(options.statusMin)
        ? Math.floor(options.statusMin)
        : undefined;
    const limit =
      typeof options?.limit === 'number' && Number.isFinite(options.limit)
        ? Math.max(1, Math.min(200, Math.floor(options.limit)))
        : 50;

    let filtered = all.filter((e) => e.seq > sinceSeq);
    if (options?.failedOnly) {
      filtered = filtered.filter((e) => e.failed);
    }
    if (statusMin !== undefined) {
      filtered = filtered.filter((e) =>
        e.status !== undefined ? e.status >= statusMin : e.failed,
      );
    }
    const entries = filtered.slice(-limit);
    const lastSeq = all.length > 0 ? all[all.length - 1]!.seq : 0;
    const failedCount = all.filter((e) => e.failed).length;
    if (options?.clear && bucket) {
      bucket.networkLogs = [];
    }
    return {
      ok: true,
      targetId: resolvedTargetId,
      entries,
      lastSeq,
      failedCount,
    };
  }

  getDialogLogs(
    resolvedTargetId: string | null,
    options?: Omit<HostBrowserDialogQuery, 'targetId'>,
  ): HostBrowserDialogResult {
    const bucket = resolvedTargetId ? this.buckets.get(resolvedTargetId) : undefined;
    const all = bucket ? bucket.dialogLogs : [];
    const limit =
      typeof options?.limit === 'number' && Number.isFinite(options.limit)
        ? Math.max(1, Math.min(50, Math.floor(options.limit)))
        : 20;
    const entries = all.slice(-limit);
    const lastSeq = all.length > 0 ? all[all.length - 1]!.seq : 0;
    if (options?.clear && bucket) {
      bucket.dialogLogs = [];
    }
    return {
      ok: true,
      targetId: resolvedTargetId,
      entries,
      lastSeq,
      policy: this.getDialogPolicy(),
    };
  }
}
