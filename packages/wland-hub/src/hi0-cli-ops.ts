import { createReadStream, lstatSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import type {
  ManagedInputMode,
  ManagedQueuedTask,
  ManagedScheduleMisfirePolicy,
  ManagedSessionDetail,
  ManagedSessionEvent,
  ManagedSessionSummary,
  ManagedTaskPriority,
  ManagedTaskSchedule,
} from '@hi0/protocol';
import { getDefaultBaseDataDir } from './platform.js';

export const HUB_SESSION_TOKEN_FILENAME = 'hub-session.token';

export interface ResolvedHubToken {
  token: string;
  source: 'flag' | 'env' | 'file';
  filePath?: string;
}

export interface OperationalCliArgs {
  command: string;
  positionals: string[];
  url?: string;
  token?: string;
  json: boolean;
  wait: boolean;
  follow: boolean;
  afterSeq?: number;
  name?: string;
  title?: string;
  provider?: string;
  model?: string;
  mode?: string;
  priority?: string;
  limit?: number;
  sessionId?: string;
  cron?: string;
  scheduledFor?: string;
  timezone?: string;
  misfirePolicy?: string;
  paused: boolean;
  maxSteps?: number;
  maxSpendUsd?: number;
  timeoutMs?: number;
}

export interface OperationalCliDeps {
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  hubUrl: string;
  baseDataDir?: string;
  fetchFn?: typeof fetch;
  stdoutWrite?: (chunk: string) => void;
  stderrWrite?: (chunk: string) => void;
  signal?: AbortSignal;
  sseIdleTimeoutMs?: number;
  sseReconnectDelayMs?: number;
}

export interface OperationalCliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface ParsedSseFrame {
  id?: string;
  event?: string;
  data: string;
}

export function resolveHubSessionTokenPath(options?: {
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  baseDataDir?: string;
}): string {
  const env = options?.env ?? process.env;
  const envDataDir = env.HI0_DATA_DIR?.trim();
  const baseDataDir =
    options?.baseDataDir ??
    (envDataDir ? resolve(envDataDir) : undefined) ??
    getDefaultBaseDataDir({
      platform: options?.platform ?? process.platform,
      homeDir: options?.homeDir ?? homedir(),
      localAppData: env.LOCALAPPDATA,
      xdgDataHome: env.XDG_DATA_HOME,
    });
  return join(resolve(baseDataDir), HUB_SESSION_TOKEN_FILENAME);
}

export function resolveHubSessionToken(options?: {
  tokenFlag?: string;
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  baseDataDir?: string;
}): ResolvedHubToken | null {
  const flagToken = options?.tokenFlag?.trim();
  if (flagToken) {
    return { token: flagToken, source: 'flag' };
  }
  const env = options?.env ?? process.env;
  const envToken = env.HI0_HUB_SESSION_TOKEN?.trim();
  if (envToken) {
    return { token: envToken, source: 'env' };
  }
  const tokenPath = resolveHubSessionTokenPath(options);
  try {
    const stat = lstatSync(tokenPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return null;
    }
    const raw = readFileSync(tokenPath, 'utf8').trim();
    if (!raw) return null;
    return { token: raw, source: 'file', filePath: tokenPath };
  } catch {
    return null;
  }
}

export function createSseFrameParser(onFrame: (frame: ParsedSseFrame) => void): {
  push: (chunk: string) => void;
  flush: () => void;
} {
  let buffer = '';
  let currentId: string | undefined;
  let currentEvent: string | undefined;
  let dataLines: string[] = [];

  const emitIfPending = () => {
    if (dataLines.length === 0 && currentId === undefined && currentEvent === undefined) {
      return;
    }
    const frame: ParsedSseFrame = {
      ...(currentId !== undefined ? { id: currentId } : {}),
      ...(currentEvent !== undefined ? { event: currentEvent } : {}),
      data: dataLines.join('\n'),
    };
    currentId = undefined;
    currentEvent = undefined;
    dataLines = [];
    if (frame.data.length > 0) {
      onFrame(frame);
    }
  };

  const processLine = (rawLine: string) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') {
      emitIfPending();
      return;
    }
    if (line.startsWith(':')) {
      return;
    }
    const colonIdx = line.indexOf(':');
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    let value = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
    if (value.startsWith(' ')) {
      value = value.slice(1);
    }
    if (field === 'id') {
      currentId = value;
    } else if (field === 'event') {
      currentEvent = value;
    } else if (field === 'data') {
      dataLines.push(value);
    }
  };

  return {
    push(chunk: string) {
      buffer += chunk;
      let nlIdx: number;
      while ((nlIdx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nlIdx);
        buffer = buffer.slice(nlIdx + 1);
        processLine(line);
      }
    },
    flush() {
      if (buffer.length > 0) {
        processLine(buffer);
        buffer = '';
      }
      emitIfPending();
    },
  };
}

function makeOutputHelpers(deps: OperationalCliDeps) {
  let stdoutBuf = '';
  let stderrBuf = '';
  const writeOut = (text: string) => {
    if (deps.stdoutWrite) {
      deps.stdoutWrite(text);
    } else {
      stdoutBuf += text;
    }
  };
  const writeErr = (text: string) => {
    if (deps.stderrWrite) {
      deps.stderrWrite(text);
    } else {
      stderrBuf += text;
    }
  };
  return {
    writeOut,
    writeErr,
    finish(exitCode: number): OperationalCliResult {
      return { exitCode, stdout: stdoutBuf, stderr: stderrBuf };
    },
  };
}

function formatErrorResponse(
  json: boolean,
  code: string,
  error: string,
  extra?: Record<string, unknown>,
): { stdout: string; stderr: string } {
  if (json) {
    return {
      stdout: `${JSON.stringify({ ok: false, code, error, ...(extra ?? {}) }, null, 2)}\n`,
      stderr: '',
    };
  }
  return {
    stdout: '',
    stderr: `Error [${code}]: ${error}\n`,
  };
}

function failResult(
  out: ReturnType<typeof makeOutputHelpers>,
  json: boolean,
  code: string,
  error: string,
  extra?: Record<string, unknown>,
): OperationalCliResult {
  const formatted = formatErrorResponse(json, code, error, extra);
  if (formatted.stdout) out.writeOut(formatted.stdout);
  if (formatted.stderr) out.writeErr(formatted.stderr);
  return out.finish(1);
}

function extractApiError(status: number, body: unknown, fallbackText: string): { code: string; error: string } {
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const obj = body as Record<string, unknown>;
    const code =
      typeof obj.code === 'string' && obj.code.trim()
        ? obj.code.trim()
        : status === 401
          ? 'AUTH_REQUIRED'
          : status === 403
            ? 'FORBIDDEN'
            : status === 404
              ? 'NOT_FOUND'
              : `HTTP_${status}`;
    const error =
      typeof obj.error === 'string' && obj.error.trim()
        ? obj.error.trim()
        : fallbackText || `Hub returned HTTP ${status}`;
    return { code, error };
  }
  if (status === 401) {
    return {
      code: 'AUTH_REQUIRED',
      error: 'Hub authentication failed (401). Check --token, HI0_HUB_SESSION_TOKEN, or restart Hi0 Hub.',
    };
  }
  if (status === 403) {
    return {
      code: 'FORBIDDEN',
      error: 'Hub rejected the request (403). Full Hub session authentication is required.',
    };
  }
  return {
    code: `HTTP_${status}`,
    error: fallbackText || `Hub returned HTTP ${status}`,
  };
}

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = (err as { name?: string }).name;
  return name === 'AbortError';
}

function describeNetworkError(hubUrl: string, err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  const cause = (err as { cause?: { code?: string; message?: string } })?.cause;
  const code = cause?.code ?? (err as { code?: string })?.code;
  if (code === 'ECONNREFUSED' || /ECONNREFUSED|fetch failed/i.test(msg)) {
    return `Cannot reach Hi0 Hub at ${hubUrl}. Make sure Hi0 Computer or \`pnpm hub:start\` is running (${code ?? msg}).`;
  }
  return `Request to Hi0 Hub at ${hubUrl} failed: ${msg}`;
}

interface HubRequestSuccess {
  ok: true;
  status: number;
  data: Record<string, unknown>;
}

interface HubRequestFailure {
  ok: false;
  status: number;
  code: string;
  error: string;
}

async function hubJsonRequest(
  deps: OperationalCliDeps,
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<HubRequestSuccess | HubRequestFailure> {
  const fetchImpl = deps.fetchFn ?? fetch;
  const url = `${deps.hubUrl}${path}`;
  const headers: Record<string, string> = {
    'X-Hi0-Session-Token': token,
    Accept: 'application/json',
  };
  let encodedBody: string | undefined;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    encodedBody = JSON.stringify(body);
  }
  try {
    const res = await fetchImpl(url, {
      method,
      headers,
      ...(encodedBody !== undefined ? { body: encodedBody } : {}),
      ...(deps.signal ? { signal: deps.signal } : {}),
    });
    const text = await res.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }
    if (!res.ok) {
      const errInfo = extractApiError(res.status, parsed, text.trim());
      return { ok: false, status: res.status, code: errInfo.code, error: errInfo.error };
    }
    const data =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : { ok: true, value: parsed };
    return { ok: true, status: res.status, data };
  } catch (err) {
    if (isAbortError(err)) {
      return { ok: false, status: 0, code: 'ABORTED', error: 'Request aborted' };
    }
    return {
      ok: false,
      status: 0,
      code: 'HUB_UNREACHABLE',
      error: describeNetworkError(deps.hubUrl, err),
    };
  }
}

function requireToken(
  args: OperationalCliArgs,
  deps: OperationalCliDeps,
  out: ReturnType<typeof makeOutputHelpers>,
): string | null {
  const resolved = resolveHubSessionToken({
    tokenFlag: args.token,
    platform: deps.platform,
    homeDir: deps.homeDir,
    env: deps.env,
    baseDataDir: deps.baseDataDir,
  });
  if (!resolved) {
    const tokenPath = resolveHubSessionTokenPath({
      platform: deps.platform,
      homeDir: deps.homeDir,
      env: deps.env,
      baseDataDir: deps.baseDataDir,
    });
    const formatted = formatErrorResponse(
      args.json,
      'AUTH_TOKEN_MISSING',
      `Hub session token not found. Start Hi0 Hub (writes ${tokenPath}), set HI0_HUB_SESSION_TOKEN, or pass --token <token>.`,
    );
    if (formatted.stdout) out.writeOut(formatted.stdout);
    if (formatted.stderr) out.writeErr(formatted.stderr);
    return null;
  }
  return resolved.token;
}

function formatEventLine(ev: ManagedSessionEvent): string {
  const prefix = `[#${ev.seq} ${ev.type}]`;
  switch (ev.type) {
    case 'text.delta':
      return ev.delta;
    case 'thought.delta':
      return '';
    case 'turn.started':
      return `${prefix} session=${ev.sessionId}${ev.model ? ` model=${ev.model}` : ''}\n`;
    case 'tool.started':
      return `${prefix} ${ev.tool.toolName}\n`;
    case 'tool.completed':
      return `${prefix} ${ev.tool.toolName} (${ev.tool.status})\n`;
    case 'turn.completed':
      return `\n${prefix} status=${ev.status ?? 'idle'}${ev.stopReason ? ` stopReason=${ev.stopReason}` : ''}\n`;
    case 'turn.failed':
      return `\n${prefix} ${ev.error}\n`;
    case 'session.updated':
      return `${prefix} status=${ev.session.status} title=${JSON.stringify(ev.session.title)}\n`;
    case 'question.asked':
      return `${prefix} requestId=${ev.question.requestId}\n`;
    case 'question.answered':
      return `${prefix} requestId=${ev.requestId} action=${ev.action}\n`;
    case 'turn.heartbeat':
      return `${prefix} phase=${ev.phase} elapsedMs=${ev.elapsedMs}\n`;
    case 'queue.updated':
      return `${prefix} ${ev.task ? `task=${ev.task.id} status=${ev.task.status}` : `deleted=${ev.deletedTaskId ?? ''}`}\n`;
    case 'schedule.updated':
      return `${prefix} ${ev.schedule ? `schedule=${ev.schedule.id} status=${ev.schedule.status}` : `deleted=${ev.deletedScheduleId ?? ''}`}\n`;
    default:
      return `${prefix} ${JSON.stringify(ev)}\n`;
  }
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolveSleep) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolveSleep();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolveSleep();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

interface StreamEventsOptions {
  sessionId?: string;
  afterSeq?: number;
  follow: boolean;
  idleTimeoutMs?: number;
  reconnectDelayMs?: number;
  maxWaitMs?: number;
  onEvent: (ev: ManagedSessionEvent) => boolean | void;
}

interface StreamEventsOutcome {
  ok: boolean;
  aborted: boolean;
  timedOut: boolean;
  lastSeq: number | null;
  code?: string;
  error?: string;
}

async function streamManagedEvents(
  deps: OperationalCliDeps,
  token: string,
  options: StreamEventsOptions,
): Promise<StreamEventsOutcome> {
  const fetchImpl = deps.fetchFn ?? fetch;
  let lastSeq: number | null =
    options.afterSeq !== undefined && Number.isFinite(options.afterSeq) && options.afterSeq >= 0
      ? Math.floor(options.afterSeq)
      : null;
  const baseReconnectDelay = Math.max(20, options.reconnectDelayMs ?? deps.sseReconnectDelayMs ?? 500);
  const idleTimeoutMs = Math.max(20, options.idleTimeoutMs ?? deps.sseIdleTimeoutMs ?? 150);

  const localController = new AbortController();
  const onParentAbort = () => localController.abort();
  if (deps.signal) {
    if (deps.signal.aborted) {
      return { ok: true, aborted: true, timedOut: false, lastSeq };
    }
    deps.signal.addEventListener('abort', onParentAbort, { once: true });
  }

  let timedOut = false;
  let maxWaitTimer: ReturnType<typeof setTimeout> | null = null;
  if (options.maxWaitMs !== undefined && options.maxWaitMs > 0) {
    maxWaitTimer = setTimeout(() => {
      timedOut = true;
      localController.abort();
    }, options.maxWaitMs);
  }

  let stoppedByCallback = false;
  let attempt = 0;

  try {
    while (!localController.signal.aborted && !stoppedByCallback) {
      const qs = new URLSearchParams();
      if (options.sessionId) qs.set('sessionId', options.sessionId);
      if (lastSeq !== null) qs.set('afterSeq', String(lastSeq));
      const query = qs.toString();
      const url = `${deps.hubUrl}/api/managed/events${query ? `?${query}` : ''}`;
      const headers: Record<string, string> = {
        'X-Hi0-Session-Token': token,
        Accept: 'text/event-stream',
      };
      if (lastSeq !== null) {
        headers['Last-Event-ID'] = String(lastSeq);
      }

      let res: Response;
      try {
        res = await fetchImpl(url, {
          method: 'GET',
          headers,
          signal: localController.signal,
        });
      } catch (err) {
        if (localController.signal.aborted) {
          break;
        }
        if (!options.follow) {
          return {
            ok: false,
            aborted: false,
            timedOut: false,
            lastSeq,
            code: 'HUB_UNREACHABLE',
            error: describeNetworkError(deps.hubUrl, err),
          };
        }
        attempt += 1;
        const delay = Math.min(5_000, baseReconnectDelay * Math.min(attempt, 8));
        await sleepWithSignal(delay, localController.signal);
        continue;
      }

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        let parsed: unknown = null;
        try {
          parsed = text ? JSON.parse(text) : null;
        } catch {
          parsed = null;
        }
        const errInfo = extractApiError(res.status, parsed, text.trim());
        return {
          ok: false,
          aborted: false,
          timedOut: false,
          lastSeq,
          code: errInfo.code,
          error: errInfo.error,
        };
      }

      attempt = 0;
      const body = res.body;
      if (!body) {
        if (!options.follow) break;
        await sleepWithSignal(baseReconnectDelay, localController.signal);
        continue;
      }

      const reader = body.getReader();
      const decoder = new TextDecoder('utf-8');
      let idleTimer: ReturnType<typeof setTimeout> | null = null;
      let stoppedByIdle = false;

      const resetIdleTimer = () => {
        if (options.follow) return;
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          stoppedByIdle = true;
          void reader.cancel().catch(() => undefined);
        }, idleTimeoutMs);
      };

      const parser = createSseFrameParser((frame) => {
        const prevLastSeq = lastSeq;
        if (frame.id !== undefined) {
          const parsedId = Number(frame.id);
          if (Number.isFinite(parsedId) && parsedId >= 0) {
            lastSeq = lastSeq === null ? Math.floor(parsedId) : Math.max(lastSeq, Math.floor(parsedId));
          }
        }
        try {
          const ev = JSON.parse(frame.data) as ManagedSessionEvent;
          if (ev && typeof ev === 'object' && typeof ev.seq === 'number') {
            if (prevLastSeq !== null && ev.seq <= prevLastSeq) {
              return;
            }
            lastSeq = lastSeq === null ? ev.seq : Math.max(lastSeq, ev.seq);
            const shouldStop = options.onEvent(ev);
            if (shouldStop === true) {
              stoppedByCallback = true;
              void reader.cancel().catch(() => undefined);
            }
          }
        } catch {
          // Ignore non-JSON frames
        }
      });

      resetIdleTimer();
      try {
        while (!localController.signal.aborted && !stoppedByCallback && !stoppedByIdle) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            resetIdleTimer();
            parser.push(decoder.decode(value, { stream: true }));
          }
        }
        const tail = decoder.decode();
        if (tail) parser.push(tail);
        parser.flush();
      } catch (err) {
        if (!localController.signal.aborted && !stoppedByCallback && !stoppedByIdle) {
          if (!options.follow) {
            return {
              ok: false,
              aborted: false,
              timedOut: false,
              lastSeq,
              code: 'SSE_ERROR',
              error: err instanceof Error ? err.message : String(err),
            };
          }
        }
      } finally {
        if (idleTimer) clearTimeout(idleTimer);
        try {
          reader.releaseLock();
        } catch {
          // Ignore lock release errors
        }
      }

      if (!options.follow || stoppedByCallback || localController.signal.aborted) {
        break;
      }

      // Stream ended while following — reconnect with Last-Event-ID / afterSeq
      attempt += 1;
      const delay = Math.min(5_000, baseReconnectDelay * Math.min(attempt, 8));
      await sleepWithSignal(delay, localController.signal);
    }

    if (timedOut) {
      return {
        ok: false,
        aborted: false,
        timedOut: true,
        lastSeq,
        code: 'TIMEOUT',
        error: `Timed out after ${options.maxWaitMs}ms waiting for session events.`,
      };
    }

    return {
      ok: true,
      aborted: Boolean(deps.signal?.aborted),
      timedOut: false,
      lastSeq,
    };
  } finally {
    if (maxWaitTimer) clearTimeout(maxWaitTimer);
    deps.signal?.removeEventListener('abort', onParentAbort);
  }
}

function formatSessionSummaryLine(s: ManagedSessionSummary): string {
  const title = s.title ? ` "${s.title}"` : '';
  const model = s.model ? ` (${s.provider}/${s.model})` : '';
  return `  ${s.id}  [${s.status}]${model}${title}`;
}

function formatQueueTaskLine(t: ManagedQueuedTask): string {
  const sched = t.scheduledFor ? ` at=${new Date(t.scheduledFor).toISOString()}` : '';
  return `  ${t.id}  [${t.status}] (${t.priority})${sched}  ${t.title || t.prompt.slice(0, 60)}`;
}

function formatScheduleLine(s: ManagedTaskSchedule): string {
  const timing =
    s.scheduleType === 'cron'
      ? `cron="${s.cronExpression ?? ''}" tz=${s.timezone}`
      : `once=${s.scheduledFor ? new Date(s.scheduledFor).toISOString() : 'unset'}`;
  return `  ${s.id}  [${s.status}] (${s.priority}) ${timing}  ${s.title || s.prompt.slice(0, 60)}`;
}

async function handleRunCommand(
  args: OperationalCliArgs,
  deps: OperationalCliDeps,
  out: ReturnType<typeof makeOutputHelpers>,
): Promise<OperationalCliResult> {
  const promptText = args.positionals.join(' ').trim();
  if (!promptText) {
    return failResult(
      out,
      args.json,
      'MISSING_PROMPT',
      'Missing prompt. Usage: hi0 run "<prompt>" [--wait] [--json]',
    );
  }
  const token = requireToken(args, deps, out);
  if (!token) return out.finish(1);

  const promptPayload: Record<string, unknown> = {
    text: promptText,
    ...(args.mode ? { mode: args.mode as ManagedInputMode } : {}),
    ...(args.priority ? { priority: args.priority.toUpperCase() as ManagedTaskPriority } : {}),
  };
  const body: Record<string, unknown> = {
    prompt: promptPayload,
    ...(args.title ? { title: args.title } : {}),
    ...(args.provider ? { provider: args.provider } : {}),
    ...(args.model ? { model: args.model } : {}),
  };
  if (args.maxSteps !== undefined || args.maxSpendUsd !== undefined) {
    body.budget = {
      ...(args.maxSteps !== undefined ? { maxSteps: args.maxSteps } : {}),
      ...(args.maxSpendUsd !== undefined ? { maxSpendUsd: args.maxSpendUsd } : {}),
    };
  }

  const created = await hubJsonRequest(deps, token, 'POST', '/api/managed/sessions', body);
  if (!created.ok) {
    return failResult(out, args.json, created.code, created.error);
  }

  const sessionObj = created.data.session as ManagedSessionSummary | undefined;
  const sessionId =
    sessionObj?.id ??
    (typeof created.data.sessionId === 'string' ? created.data.sessionId : undefined);

  if (!args.wait || !sessionId) {
    if (args.json) {
      out.writeOut(`${JSON.stringify(created.data, null, 2)}\n`);
    } else {
      out.writeOut(
        `Started session ${sessionId ?? '(unknown)'}${sessionObj?.status ? ` [${sessionObj.status}]` : ''}\n`,
      );
      if (sessionId) {
        out.writeOut(`Stream logs with: hi0 logs ${sessionId} --follow\n`);
      }
    }
    return out.finish(0);
  }

  let terminalStatus: string | null = null;
  let failedError: string | null = null;
  let finalText = '';
  let lastSession: ManagedSessionSummary | undefined = sessionObj;
  let lastMessage: unknown = undefined;
  let eventsCount = 0;
  let streamEnded = false;

  const streamRes = await streamManagedEvents(deps, token, {
    sessionId,
    afterSeq: 0,
    follow: true,
    maxWaitMs: args.timeoutMs,
    onEvent(ev) {
      eventsCount += 1;
      if (!args.json) {
        const rendered = formatEventLine(ev);
        if (rendered) out.writeOut(rendered);
      }
      if (ev.type === 'text.delta') {
        finalText += ev.delta;
      } else if (ev.type === 'session.updated') {
        lastSession = ev.session;
        if (ev.session.status === 'cancelled' || ev.session.status === 'error') {
          terminalStatus = ev.session.status;
          streamEnded = true;
          return true;
        }
      } else if (ev.type === 'turn.completed') {
        terminalStatus = ev.status ?? 'idle';
        lastMessage = ev.message;
        if (!finalText && ev.message && typeof ev.message === 'object') {
          const msg = ev.message as { text?: string; content?: string };
          if (typeof msg.text === 'string') finalText = msg.text;
          else if (typeof msg.content === 'string') finalText = msg.content;
        }
        streamEnded = true;
        return true;
      } else if (ev.type === 'turn.failed') {
        terminalStatus = ev.cancelled ? 'cancelled' : 'error';
        failedError = ev.error;
        streamEnded = true;
        return true;
      }
      return false;
    },
  });

  if (!streamRes.ok) {
    return failResult(out, args.json, streamRes.code ?? 'STREAM_ERROR', streamRes.error ?? 'Event stream failed', {
      sessionId,
    });
  }

  if (streamRes.aborted && !streamEnded) {
    if (args.json) {
      out.writeOut(
        `${JSON.stringify({ ok: false, aborted: true, sessionId, status: lastSession?.status ?? 'running', eventsCount }, null, 2)}\n`,
      );
    } else {
      out.writeErr(`\nInterrupted while waiting for session ${sessionId}.\n`);
    }
    return out.finish(130);
  }

  // Fetch final session detail for complete summary
  const detailRes = await hubJsonRequest(
    deps,
    token,
    'GET',
    `/api/managed/sessions/${encodeURIComponent(sessionId)}`,
  );
  const finalSession =
    detailRes.ok && detailRes.data.session
      ? (detailRes.data.session as ManagedSessionDetail)
      : lastSession;

  const status = terminalStatus ?? finalSession?.status ?? 'idle';
  const succeeded = failedError === null && status !== 'error' && status !== 'cancelled';

  if (args.json) {
    out.writeOut(
      `${JSON.stringify(
        {
          ok: succeeded,
          sessionId,
          status,
          text: finalText,
          eventsCount,
          ...(lastMessage !== undefined ? { message: lastMessage } : {}),
          ...(finalSession ? { session: finalSession } : {}),
          ...(failedError ? { error: failedError } : {}),
        },
        null,
        2,
      )}\n`,
    );
  } else if (!succeeded && failedError) {
    out.writeErr(`Session ${sessionId} failed: ${failedError}\n`);
  }

  return out.finish(succeeded ? 0 : 1);
}

async function handleSessionsCommand(
  args: OperationalCliArgs,
  deps: OperationalCliDeps,
  out: ReturnType<typeof makeOutputHelpers>,
): Promise<OperationalCliResult> {
  const sub = (args.positionals[0] ?? 'list').toLowerCase();
  const token = requireToken(args, deps, out);
  if (!token) return out.finish(1);

  if (sub === 'list' || sub === 'ls') {
    const query =
      args.limit !== undefined && Number.isFinite(args.limit) && args.limit > 0
        ? `?limit=${Math.floor(args.limit)}`
        : '';
    const res = await hubJsonRequest(deps, token, 'GET', `/api/managed/sessions${query}`);
    if (!res.ok) return failResult(out, args.json, res.code, res.error);
    if (args.json) {
      out.writeOut(`${JSON.stringify(res.data, null, 2)}\n`);
      return out.finish(0);
    }
    const sessions = Array.isArray(res.data.sessions)
      ? (res.data.sessions as ManagedSessionSummary[])
      : [];
    if (sessions.length === 0) {
      out.writeOut('No managed sessions found.\n');
    } else {
      out.writeOut(`Managed Sessions (${sessions.length}):\n`);
      for (const s of sessions) {
        out.writeOut(`${formatSessionSummaryLine(s)}\n`);
      }
    }
    return out.finish(0);
  }

  if (sub === 'get' || sub === 'show') {
    const sessionId = args.positionals[1]?.trim();
    if (!sessionId) {
      return failResult(
        out,
        args.json,
        'MISSING_SESSION_ID',
        'Missing session ID. Usage: hi0 sessions get <sessionId> [--json]',
      );
    }
    const res = await hubJsonRequest(
      deps,
      token,
      'GET',
      `/api/managed/sessions/${encodeURIComponent(sessionId)}`,
    );
    if (!res.ok) return failResult(out, args.json, res.code, res.error);
    if (args.json) {
      out.writeOut(`${JSON.stringify(res.data, null, 2)}\n`);
      return out.finish(0);
    }
    const session = res.data.session as ManagedSessionDetail | undefined;
    if (session) {
      out.writeOut(`Session: ${session.id}\n`);
      out.writeOut(`  Status:   ${session.status}\n`);
      out.writeOut(`  Title:    ${session.title || '(untitled)'}\n`);
      out.writeOut(`  Provider: ${session.provider} / ${session.model}\n`);
      out.writeOut(`  Messages: ${Array.isArray(session.messages) ? session.messages.length : 0}\n`);
    } else {
      out.writeOut(`${JSON.stringify(res.data, null, 2)}\n`);
    }
    return out.finish(0);
  }

  if (sub === 'cancel' || sub === 'stop') {
    const sessionId = args.positionals[1]?.trim();
    if (!sessionId) {
      return failResult(
        out,
        args.json,
        'MISSING_SESSION_ID',
        'Missing session ID. Usage: hi0 sessions cancel <sessionId> [--json]',
      );
    }
    const res = await hubJsonRequest(
      deps,
      token,
      'POST',
      `/api/managed/sessions/${encodeURIComponent(sessionId)}/cancel`,
      {},
    );
    if (!res.ok) return failResult(out, args.json, res.code, res.error);
    if (args.json) {
      out.writeOut(`${JSON.stringify(res.data, null, 2)}\n`);
    } else {
      out.writeOut(`Cancelled session ${sessionId}.\n`);
    }
    return out.finish(0);
  }

  return failResult(
    out,
    args.json,
    'UNKNOWN_SUBCOMMAND',
    `Unknown sessions subcommand: ${sub}. Use "hi0 sessions list", "hi0 sessions get <id>", or "hi0 sessions cancel <id>".`,
  );
}

async function handleLogsCommand(
  args: OperationalCliArgs,
  deps: OperationalCliDeps,
  out: ReturnType<typeof makeOutputHelpers>,
): Promise<OperationalCliResult> {
  const sessionId = args.positionals[0]?.trim() || args.sessionId?.trim();
  const token = requireToken(args, deps, out);
  if (!token) return out.finish(1);

  const afterSeq = args.afterSeq !== undefined ? args.afterSeq : 0;

  const streamRes = await streamManagedEvents(deps, token, {
    ...(sessionId ? { sessionId } : {}),
    afterSeq,
    follow: args.follow,
    maxWaitMs: args.timeoutMs,
    onEvent(ev) {
      if (args.json) {
        out.writeOut(`${JSON.stringify(ev)}\n`);
      } else {
        const line = formatEventLine(ev);
        if (line) out.writeOut(line);
      }
    },
  });

  if (!streamRes.ok) {
    return failResult(out, args.json, streamRes.code ?? 'STREAM_ERROR', streamRes.error ?? 'Failed to stream logs');
  }
  return out.finish(0);
}

async function handleQueueCommand(
  args: OperationalCliArgs,
  deps: OperationalCliDeps,
  out: ReturnType<typeof makeOutputHelpers>,
): Promise<OperationalCliResult> {
  const sub = (args.positionals[0] ?? 'list').toLowerCase();
  const token = requireToken(args, deps, out);
  if (!token) return out.finish(1);

  if (sub === 'list' || sub === 'ls') {
    const res = await hubJsonRequest(deps, token, 'GET', '/api/managed/queue');
    if (!res.ok) return failResult(out, args.json, res.code, res.error);
    if (args.json) {
      out.writeOut(`${JSON.stringify(res.data, null, 2)}\n`);
      return out.finish(0);
    }
    const tasks = Array.isArray(res.data.tasks) ? (res.data.tasks as ManagedQueuedTask[]) : [];
    if (tasks.length === 0) {
      out.writeOut('Task queue is empty.\n');
    } else {
      out.writeOut(`Queued Tasks (${tasks.length}):\n`);
      for (const t of tasks) {
        out.writeOut(`${formatQueueTaskLine(t)}\n`);
      }
    }
    return out.finish(0);
  }

  if (sub === 'add' || sub === 'enqueue') {
    const promptText = args.positionals.slice(1).join(' ').trim();
    if (!promptText) {
      return failResult(
        out,
        args.json,
        'MISSING_PROMPT',
        'Missing prompt. Usage: hi0 queue add "<prompt>" [--priority HIGH] [--at <iso>] [--json]',
      );
    }
    const body: Record<string, unknown> = {
      prompt: promptText,
      ...(args.title ? { title: args.title } : {}),
      ...(args.sessionId ? { sessionId: args.sessionId } : {}),
      ...(args.priority ? { priority: args.priority.toUpperCase() } : {}),
      ...(args.scheduledFor ? { scheduledFor: args.scheduledFor } : {}),
      ...(args.paused ? { status: 'paused' } : {}),
    };
    const res = await hubJsonRequest(deps, token, 'POST', '/api/managed/queue', body);
    if (!res.ok) return failResult(out, args.json, res.code, res.error);
    if (args.json) {
      out.writeOut(`${JSON.stringify(res.data, null, 2)}\n`);
    } else {
      const task = res.data.task as ManagedQueuedTask | undefined;
      out.writeOut(`Enqueued task ${task?.id ?? '(unknown)'} [${task?.status ?? 'queued'}]\n`);
    }
    return out.finish(0);
  }

  if (sub === 'pause' || sub === 'resume' || sub === 'cancel') {
    const taskId = args.positionals[1]?.trim();
    if (!taskId) {
      return failResult(
        out,
        args.json,
        'MISSING_TASK_ID',
        `Missing task ID. Usage: hi0 queue ${sub} <taskId> [--json]`,
      );
    }
    const res = await hubJsonRequest(
      deps,
      token,
      'POST',
      `/api/managed/queue/${encodeURIComponent(taskId)}/${sub}`,
      {},
    );
    if (!res.ok) return failResult(out, args.json, res.code, res.error);
    if (args.json) {
      out.writeOut(`${JSON.stringify(res.data, null, 2)}\n`);
    } else {
      const task = res.data.task as ManagedQueuedTask | undefined;
      out.writeOut(`Queue task ${taskId} -> ${task?.status ?? sub}\n`);
    }
    return out.finish(0);
  }

  return failResult(
    out,
    args.json,
    'UNKNOWN_SUBCOMMAND',
    `Unknown queue subcommand: ${sub}. Use "hi0 queue list|add|pause|resume|cancel".`,
  );
}

async function handleScheduleCommand(
  args: OperationalCliArgs,
  deps: OperationalCliDeps,
  out: ReturnType<typeof makeOutputHelpers>,
): Promise<OperationalCliResult> {
  const sub = (args.positionals[0] ?? 'list').toLowerCase();
  const token = requireToken(args, deps, out);
  if (!token) return out.finish(1);

  if (sub === 'list' || sub === 'ls') {
    const res = await hubJsonRequest(deps, token, 'GET', '/api/managed/schedules');
    if (!res.ok) return failResult(out, args.json, res.code, res.error);
    if (args.json) {
      out.writeOut(`${JSON.stringify(res.data, null, 2)}\n`);
      return out.finish(0);
    }
    const schedules = Array.isArray(res.data.schedules)
      ? (res.data.schedules as ManagedTaskSchedule[])
      : [];
    if (schedules.length === 0) {
      out.writeOut('No schedules configured.\n');
    } else {
      out.writeOut(`Schedules (${schedules.length}):\n`);
      for (const s of schedules) {
        out.writeOut(`${formatScheduleLine(s)}\n`);
      }
    }
    return out.finish(0);
  }

  if (sub === 'add' || sub === 'create') {
    const promptText = args.positionals.slice(1).join(' ').trim();
    if (!promptText) {
      return failResult(
        out,
        args.json,
        'MISSING_PROMPT',
        'Missing prompt. Usage: hi0 schedule add "<prompt>" --cron "0 9 * * 1-5" [--tz UTC] [--json]',
      );
    }
    if (!args.cron && !args.scheduledFor) {
      return failResult(
        out,
        args.json,
        'MISSING_SCHEDULE_TIMING',
        'Provide --cron "<expression>" or --at "<iso-or-epoch-ms>".',
      );
    }
    const body: Record<string, unknown> = {
      prompt: promptText,
      scheduleType: args.cron ? 'cron' : 'once',
      ...(args.cron ? { cronExpression: args.cron } : {}),
      ...(args.scheduledFor ? { scheduledFor: args.scheduledFor } : {}),
      ...(args.timezone ? { timezone: args.timezone } : {}),
      ...(args.title ? { title: args.title } : {}),
      ...(args.sessionId ? { sessionId: args.sessionId } : {}),
      ...(args.priority ? { priority: args.priority.toUpperCase() } : {}),
      ...(args.misfirePolicy
        ? { misfirePolicy: args.misfirePolicy.toLowerCase() as ManagedScheduleMisfirePolicy }
        : {}),
      ...(args.paused ? { status: 'paused' } : {}),
    };
    const res = await hubJsonRequest(deps, token, 'POST', '/api/managed/schedules', body);
    if (!res.ok) return failResult(out, args.json, res.code, res.error);
    if (args.json) {
      out.writeOut(`${JSON.stringify(res.data, null, 2)}\n`);
    } else {
      const schedule = res.data.schedule as ManagedTaskSchedule | undefined;
      out.writeOut(
        `Created schedule ${schedule?.id ?? '(unknown)'} [${schedule?.status ?? 'active'}]\n`,
      );
    }
    return out.finish(0);
  }

  if (sub === 'pause' || sub === 'resume' || sub === 'cancel') {
    const scheduleId = args.positionals[1]?.trim();
    if (!scheduleId) {
      return failResult(
        out,
        args.json,
        'MISSING_SCHEDULE_ID',
        `Missing schedule ID. Usage: hi0 schedule ${sub} <scheduleId> [--json]`,
      );
    }
    const res = await hubJsonRequest(
      deps,
      token,
      'POST',
      `/api/managed/schedules/${encodeURIComponent(scheduleId)}/${sub}`,
      {},
    );
    if (!res.ok) return failResult(out, args.json, res.code, res.error);
    if (args.json) {
      out.writeOut(`${JSON.stringify(res.data, null, 2)}\n`);
    } else {
      const schedule = res.data.schedule as ManagedTaskSchedule | undefined;
      out.writeOut(`Schedule ${scheduleId} -> ${schedule?.status ?? sub}\n`);
    }
    return out.finish(0);
  }

  return failResult(
    out,
    args.json,
    'UNKNOWN_SUBCOMMAND',
    `Unknown schedule subcommand: ${sub}. Use "hi0 schedule list|add|pause|resume|cancel".`,
  );
}

async function handleUploadCommand(
  args: OperationalCliArgs,
  deps: OperationalCliDeps,
  out: ReturnType<typeof makeOutputHelpers>,
): Promise<OperationalCliResult> {
  const fileArg = args.positionals[0]?.trim();
  if (!fileArg) {
    return failResult(
      out,
      args.json,
      'MISSING_FILE',
      'Missing file path. Usage: hi0 upload <path> [--name <filename>] [--json]',
    );
  }

  const resolvedPath = resolve(fileArg);
  let fileSize: number;
  try {
    const st = statSync(resolvedPath);
    if (!st.isFile()) {
      return failResult(
        out,
        args.json,
        'INVALID_FILE',
        `Upload path is not a regular file: ${resolvedPath}`,
      );
    }
    fileSize = st.size;
  } catch (err) {
    return failResult(
      out,
      args.json,
      'FILE_NOT_FOUND',
      `Cannot read file "${resolvedPath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const token = requireToken(args, deps, out);
  if (!token) return out.finish(1);

  const uploadName = (args.name ?? '').trim() || basename(resolvedPath);
  const fetchImpl = deps.fetchFn ?? fetch;
  const nodeStream = createReadStream(resolvedPath);
  const webStream = Readable.toWeb(nodeStream) as unknown as NonNullable<RequestInit['body']>;

  try {
    const res = await fetchImpl(`${deps.hubUrl}/api/space/upload`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(fileSize),
        'X-Hi0-Filename': encodeURIComponent(uploadName),
        'X-Hi0-Session-Token': token,
      },
      body: webStream,
      // Required by Node/undici when streaming a ReadableStream request body
      ...({ duplex: 'half' } as Record<string, unknown>),
      ...(deps.signal ? { signal: deps.signal } : {}),
    });

    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!res.ok) {
      const errInfo = extractApiError(res.status, parsed, text.trim());
      return failResult(out, args.json, errInfo.code, errInfo.error);
    }
    const data =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : { ok: true };
    if (args.json) {
      out.writeOut(`${JSON.stringify(data, null, 2)}\n`);
    } else {
      const relPath = typeof data.relPath === 'string' ? data.relPath : uploadName;
      const bytes = typeof data.size === 'number' ? data.size : fileSize;
      out.writeOut(`Uploaded ${relPath} (${bytes} bytes)\n`);
    }
    return out.finish(0);
  } catch (err) {
    nodeStream.destroy();
    return failResult(
      out,
      args.json,
      'HUB_UNREACHABLE',
      describeNetworkError(deps.hubUrl, err),
    );
  }
}

export async function runOperationalCliCommand(
  args: OperationalCliArgs,
  deps: OperationalCliDeps,
): Promise<OperationalCliResult | null> {
  const out = makeOutputHelpers(deps);
  if (args.command === 'run') {
    return handleRunCommand(args, deps, out);
  }
  if (args.command === 'sessions' || args.command === 'session') {
    return handleSessionsCommand(args, deps, out);
  }
  if (args.command === 'logs' || args.command === 'log') {
    return handleLogsCommand(args, deps, out);
  }
  if (args.command === 'queue') {
    return handleQueueCommand(args, deps, out);
  }
  if (args.command === 'schedule' || args.command === 'schedules') {
    return handleScheduleCommand(args, deps, out);
  }
  if (args.command === 'upload') {
    return handleUploadCommand(args, deps, out);
  }
  return null;
}
