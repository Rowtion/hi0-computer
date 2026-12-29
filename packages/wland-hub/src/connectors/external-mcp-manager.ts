import { spawn, type ChildProcess } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { basename, isAbsolute, relative, resolve } from 'node:path';
import { REDACTED_VALUE, redactSecretText, redactStructuredValue } from '../redaction.js';
import type {
  ConnectorBroker,
  ConnectorToolDefinition,
  ConnectorToolSchema,
} from './connector-broker.js';
import type {
  ExternalMcpConnectorId,
  ExternalMcpServerPublicStatus,
  ExternalMcpServerSecrets,
  ExternalMcpTransport,
  HostConnectorVault,
  UpsertExternalMcpServerInput,
} from './connector-vault.js';

export interface ExternalMcpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface DiscoveredExternalMcpTool {
  name: string;
  brokerToolName: string;
  title: string;
  description: string;
  writes: boolean;
  idempotent: boolean;
  inputSchema: ConnectorToolSchema;
  annotations?: ExternalMcpToolAnnotations;
}

export interface ExternalMcpTestResult {
  ok: boolean;
  latencyMs: number;
  toolCount: number;
  tools: DiscoveredExternalMcpTool[];
  warnings: string[];
  error?: string;
  server?: ExternalMcpServerPublicStatus;
}

export interface ExternalMcpDraftConfig {
  id?: string;
  name?: string;
  slug?: string;
  transport: ExternalMcpTransport;
  command?: string;
  args?: readonly string[];
  cwd?: string;
  url?: string;
  secrets?: ExternalMcpServerSecrets;
  requireApprovalForWrites?: boolean;
}

export interface ExternalMcpManagerOptions {
  vault: HostConnectorVault;
  broker: ConnectorBroker;
  fetchImpl?: typeof fetch;
  getWorkspaceDir?: () => string | undefined;
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
  maxResponseBytes?: number;
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

interface McpClientTransport {
  connect(signal?: AbortSignal): Promise<void>;
  request(method: string, params?: Record<string, unknown>, timeoutMs?: number, signal?: AbortSignal): Promise<unknown>;
  notify(method: string, params?: Record<string, unknown>): Promise<void>;
  close(): Promise<void>;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_STDERR_BYTES = 4096;
const MAX_TOOLS_PAGES = 10;
const MAX_TOOLS_PER_SERVER = 200;

const ALLOWED_STDIO_COMMANDS = new Set([
  'npx',
  'npx.cmd',
  'uvx',
  'uvx.exe',
  'uv',
  'uv.exe',
  'node',
  'node.exe',
  'python',
  'python.exe',
  'python3',
  'python3.exe',
  'deno',
  'deno.exe',
  'bun',
  'bun.exe',
  'bunx',
  'docker',
  'podman',
]);

const SAFE_BASE_ENV_KEYS = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'TERM',
  'TMPDIR',
  'TEMP',
  'TMP',
  'NODE_ENV',
  'SYSTEMROOT',
  'COMSPEC',
  'PATHEXT',
  'APPDATA',
  'LOCALAPPDATA',
  'USERPROFILE',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
];

const READ_ONLY_TOOL_NAME_RE =
  /^(get|list|read|search|query|find|fetch|describe|inspect|show|view|count|check|ping|health|status|explain|schema|tables|columns|lookup|resolve|browse|select)[_\-.]/i;

const READ_ONLY_EXACT_NAME_RE =
  /^(get|list|read|search|query|find|fetch|describe|inspect|show|view|count|check|ping|health|status|explain|schema|tables|columns|echo|whoami)$/i;

function normalizeToolSegment(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || 'tool';
}

function collectSecretValues(secrets: ExternalMcpServerSecrets | null | undefined): string[] {
  if (!secrets) return [];
  const values: string[] = [];
  if (secrets.bearerToken && secrets.bearerToken.length >= 4) {
    values.push(secrets.bearerToken);
  }
  if (secrets.env) {
    for (const v of Object.values(secrets.env)) {
      if (typeof v === 'string' && v.length >= 4) {
        values.push(v);
      }
    }
  }
  if (secrets.headers) {
    for (const v of Object.values(secrets.headers)) {
      if (typeof v === 'string' && v.length >= 4) {
        values.push(v);
      }
    }
  }
  return values.sort((a, b) => b.length - a.length);
}

function scrubTextWithSecrets(text: string, secretValues: readonly string[]): string {
  let out = text;
  for (const secret of secretValues) {
    if (secret && out.includes(secret)) {
      out = out.split(secret).join(REDACTED_VALUE);
    }
  }
  return redactSecretText(out);
}

function scrubValueWithSecrets(value: unknown, secretValues: readonly string[]): unknown {
  const structured = redactStructuredValue(value);
  if (secretValues.length === 0) return structured;
  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') {
      return scrubTextWithSecrets(node, secretValues);
    }
    if (Array.isArray(node)) {
      return node.map(walk);
    }
    if (node && typeof node === 'object') {
      const rec = node as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rec)) {
        out[k] = walk(v);
      }
      return out;
    }
    return node;
  };
  return walk(structured);
}

function isPathWithinRoot(targetPath: string, rootPath: string): boolean {
  const rel = relative(resolve(rootPath), resolve(targetPath));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export function validateStdioCommandAndWarnings(command: string): string[] {
  const trimmed = command.trim();
  if (!trimmed) {
    throw new Error('Stdio command cannot be empty.');
  }
  if (/[\0\r\n]/.test(trimmed)) {
    throw new Error('Stdio command contains invalid control characters.');
  }
  const base = basename(trimmed).toLowerCase();
  const warnings: string[] = [];
  if (!ALLOWED_STDIO_COMMANDS.has(base) && !base.startsWith('mcp-') && !base.startsWith('mcp_')) {
    warnings.push(
      `Command "${base}" is outside the standard MCP runner allowlist (npx, uvx, node, python3, docker). Verify this executable is trusted.`,
    );
  }
  return warnings;
}

function resolveBoundedStdioCwd(rawCwd: string | undefined, workspaceDir: string | undefined): string {
  const home = resolve(homedir());
  const tmp = resolve(tmpdir());
  const workspace = workspaceDir ? resolve(workspaceDir) : undefined;
  const defaultCwd = workspace ?? home;
  if (!rawCwd || !rawCwd.trim()) {
    return defaultCwd;
  }
  const candidate = isAbsolute(rawCwd.trim())
    ? resolve(rawCwd.trim())
    : resolve(defaultCwd, rawCwd.trim());
  const allowedRoots = [home, tmp, ...(workspace ? [workspace] : [])];
  const allowed = allowedRoots.some((root) => isPathWithinRoot(candidate, root));
  if (!allowed) {
    throw new Error(
      `Working directory "${rawCwd}" is outside the permitted workspace/home boundary.`,
    );
  }
  return candidate;
}

function buildSanitizedStdioEnv(serverEnv?: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of SAFE_BASE_ENV_KEYS) {
    const val = process.env[key];
    if (typeof val === 'string') {
      env[key] = val;
    }
  }
  if (serverEnv) {
    for (const [key, val] of Object.entries(serverEnv)) {
      if (key.trim()) {
        env[key.trim()] = val;
      }
    }
  }
  return env;
}

function normalizeInputSchema(raw: unknown): ConnectorToolSchema {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { type: 'object', properties: {} };
  }
  const obj = raw as Record<string, unknown>;
  const rawProps =
    obj.properties && typeof obj.properties === 'object' && !Array.isArray(obj.properties)
      ? (obj.properties as Record<string, Record<string, unknown>>)
      : {};
  const required = Array.isArray(obj.required)
    ? obj.required.filter((item): item is string => typeof item === 'string')
    : undefined;
  return {
    type: 'object',
    properties: rawProps,
    ...(required && required.length > 0 ? { required } : {}),
    ...(typeof obj.additionalProperties === 'boolean'
      ? { additionalProperties: obj.additionalProperties }
      : {}),
  };
}

function inferToolWrites(name: string, annotations?: ExternalMcpToolAnnotations): boolean {
  if (annotations?.readOnlyHint === true) return false;
  if (annotations?.destructiveHint === true) return true;
  const trimmed = name.trim();
  if (READ_ONLY_TOOL_NAME_RE.test(trimmed) || READ_ONLY_EXACT_NAME_RE.test(trimmed)) {
    return false;
  }
  return true;
}

function buildHttpHeaders(
  secrets: ExternalMcpServerSecrets | null | undefined,
  extra?: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = { ...(extra ?? {}) };
  if (secrets?.headers) {
    for (const [k, v] of Object.entries(secrets.headers)) {
      if (k.trim()) {
        headers[k.trim()] = v;
      }
    }
  }
  if (secrets?.bearerToken && !Object.keys(headers).some((k) => k.toLowerCase() === 'authorization')) {
    headers.Authorization = `Bearer ${secrets.bearerToken}`;
  }
  return headers;
}

async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) {
    return await res.text();
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new Error(`MCP HTTP response exceeded ${maxBytes} byte limit.`);
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
}

function parseSseFrames(raw: string): Array<{ event: string; data: string }> {
  const frames: Array<{ event: string; data: string }> = [];
  const normalized = raw.replace(/\r\n/g, '\n');
  const blocks = normalized.split('\n\n');
  for (const block of blocks) {
    if (!block.trim()) continue;
    let event = 'message';
    const dataLines: string[] = [];
    for (const line of block.split('\n')) {
      if (line.startsWith(':')) continue;
      if (line.startsWith('event:')) {
        event = line.slice(6).trim() || 'message';
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length > 0) {
      frames.push({ event, data: dataLines.join('\n') });
    }
  }
  return frames;
}

class StdioMcpTransport implements McpClientTransport {
  private child: ChildProcess | null = null;
  private nextId = 1;
  private stdoutBuffer = '';
  private stderrTail = '';
  private closed = false;
  private readonly pending = new Map<
    number,
    {
      resolve: (val: unknown) => void;
      reject: (err: Error) => void;
      timer: NodeJS.Timeout;
      cleanupAbort?: () => void;
    }
  >();

  constructor(
    private readonly config: {
      command: string;
      args: string[];
      cwd: string;
      env: Record<string, string>;
      maxBufferBytes: number;
      defaultTimeoutMs: number;
      secretValues: string[];
      onUnexpectedExit?: (reason: string) => void;
    },
  ) {}

  async connect(): Promise<void> {
    if (this.child) return;
    this.closed = false;
    await new Promise<void>((resolveConnect, rejectConnect) => {
      let settled = false;
      const child = spawn(this.config.command, this.config.args, {
        cwd: this.config.cwd,
        env: this.config.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
      });
      this.child = child;

      child.once('error', (err) => {
        const safeErr = new Error(
          scrubTextWithSecrets(`Failed to spawn MCP server: ${err.message}`, this.config.secretValues),
        );
        if (!settled) {
          settled = true;
          rejectConnect(safeErr);
        }
        this.failAllPending(safeErr);
      });

      child.once('spawn', () => {
        if (!settled) {
          settled = true;
          resolveConnect();
        }
      });

      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        this.handleStdoutChunk(chunk);
      });

      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        this.stderrTail = `${this.stderrTail}${chunk}`.slice(-MAX_STDERR_BYTES);
      });

      child.once('exit', (code, signal) => {
        const detail = this.stderrTail.trim()
          ? ` (${scrubTextWithSecrets(this.stderrTail.trim().slice(-300), this.config.secretValues)})`
          : '';
        const reason = `MCP stdio process exited (code=${String(code)}, signal=${String(signal)})${detail}`;
        this.child = null;
        this.failAllPending(new Error(reason));
        if (!this.closed) {
          this.config.onUnexpectedExit?.(reason);
        }
      });
    });
  }

  private handleStdoutChunk(chunk: string): void {
    this.stdoutBuffer += chunk;
    if (Buffer.byteLength(this.stdoutBuffer, 'utf8') > this.config.maxBufferBytes) {
      const err = new Error('MCP stdio server exceeded maximum message buffer size.');
      this.failAllPending(err);
      void this.close();
      return;
    }
    let newlineIdx = this.stdoutBuffer.indexOf('\n');
    while (newlineIdx !== -1) {
      const line = this.stdoutBuffer.slice(0, newlineIdx).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIdx + 1);
      if (line) {
        try {
          const msg = JSON.parse(line) as JsonRpcResponse;
          if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
            const entry = this.pending.get(msg.id)!;
            this.pending.delete(msg.id);
            clearTimeout(entry.timer);
            entry.cleanupAbort?.();
            if (msg.error) {
              entry.reject(
                new Error(
                  scrubTextWithSecrets(
                    msg.error.message || `MCP JSON-RPC error (${String(msg.error.code ?? 'unknown')})`,
                    this.config.secretValues,
                  ),
                ),
              );
            } else {
              entry.resolve(msg.result);
            }
          }
        } catch {
          // Ignore non-JSON stdout noise emitted by third-party servers
        }
      }
      newlineIdx = this.stdoutBuffer.indexOf('\n');
    }
  }

  private failAllPending(err: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.cleanupAbort?.();
      entry.reject(err);
    }
  }

  request(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = this.config.defaultTimeoutMs,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) {
      return Promise.reject(new Error('MCP stdio process is not running.'));
    }
    if (signal?.aborted) {
      return Promise.reject(new Error('MCP request aborted.'));
    }
    const id = this.nextId++;
    const payload = JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    });

    return new Promise<unknown>((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        const entry = this.pending.get(id);
        if (entry) {
          this.pending.delete(id);
          entry.cleanupAbort?.();
          rejectReq(new Error(`MCP stdio request "${method}" timed out after ${timeoutMs}ms.`));
        }
      }, timeoutMs);
      timer.unref?.();

      let cleanupAbort: (() => void) | undefined;
      if (signal) {
        const onAbort = () => {
          const entry = this.pending.get(id);
          if (entry) {
            this.pending.delete(id);
            clearTimeout(entry.timer);
            rejectReq(new Error(`MCP stdio request "${method}" aborted.`));
          }
        };
        signal.addEventListener('abort', onAbort, { once: true });
        cleanupAbort = () => signal.removeEventListener('abort', onAbort);
      }

      this.pending.set(id, {
        resolve: resolveReq,
        reject: rejectReq,
        timer,
        cleanupAbort,
      });

      this.child!.stdin!.write(`${payload}\n`, 'utf8', (err) => {
        if (err) {
          const entry = this.pending.get(id);
          if (entry) {
            this.pending.delete(id);
            clearTimeout(entry.timer);
            entry.cleanupAbort?.();
            rejectReq(
              new Error(
                scrubTextWithSecrets(`Failed writing to MCP stdio stdin: ${err.message}`, this.config.secretValues),
              ),
            );
          }
        }
      });
    });
  }

  async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) return;
    const payload = JSON.stringify({
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
    });
    await new Promise<void>((resolveWrite) => {
      this.child?.stdin?.write(`${payload}\n`, 'utf8', () => resolveWrite());
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.failAllPending(new Error('MCP stdio transport closed.'));
    const child = this.child;
    this.child = null;
    if (!child) return;

    try {
      child.stdin?.end();
    } catch {
      // Ignore
    }

    if (child.exitCode !== null || child.signalCode !== null) {
      return;
    }

    await new Promise<void>((resolveExit) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(killTimer);
        resolveExit();
      };
      child.once('exit', finish);
      try {
        child.kill('SIGTERM');
      } catch {
        finish();
        return;
      }
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore
        }
        finish();
      }, 1500);
      killTimer.unref?.();
    });
  }
}

class StreamableHttpMcpTransport implements McpClientTransport {
  private nextId = 1;
  private sessionId: string | null = null;
  private readonly activeControllers = new Set<AbortController>();

  constructor(
    private readonly config: {
      url: string;
      headers: Record<string, string>;
      fetchImpl: typeof fetch;
      defaultTimeoutMs: number;
      maxResponseBytes: number;
      secretValues: string[];
    },
  ) {}

  async connect(): Promise<void> {
    // Streamable HTTP establishes its session during `initialize` POST.
  }

  async request(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = this.config.defaultTimeoutMs,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const id = this.nextId++;
    const controller = new AbortController();
    this.activeControllers.add(controller);
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    const onExternalAbort = () => controller.abort();
    signal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      const headers: Record<string, string> = {
        ...this.config.headers,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...(this.sessionId ? { 'Mcp-Session-Id': this.sessionId } : {}),
      };
      const res = await this.config.fetchImpl(this.config.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method,
          ...(params !== undefined ? { params } : {}),
        }),
        signal: controller.signal,
      });

      const returnedSessionId = res.headers.get('mcp-session-id');
      if (returnedSessionId && returnedSessionId.trim()) {
        this.sessionId = returnedSessionId.trim();
      }

      const bodyText = await readBoundedText(res, this.config.maxResponseBytes);
      if (!res.ok) {
        throw new Error(
          scrubTextWithSecrets(
            `MCP HTTP ${res.status}: ${bodyText.slice(0, 300) || res.statusText}`,
            this.config.secretValues,
          ),
        );
      }

      const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
      let rpcMsg: JsonRpcResponse | null = null;
      if (contentType.includes('text/event-stream')) {
        const frames = parseSseFrames(bodyText);
        for (const frame of frames) {
          try {
            const parsed = JSON.parse(frame.data) as JsonRpcResponse;
            if (parsed.id === id || parsed.result !== undefined || parsed.error !== undefined) {
              rpcMsg = parsed;
              if (parsed.id === id) break;
            }
          } catch {
            // Skip non-JSON SSE frames
          }
        }
      } else if (bodyText.trim()) {
        rpcMsg = JSON.parse(bodyText) as JsonRpcResponse;
      }

      if (!rpcMsg) {
        throw new Error(`MCP HTTP server returned an empty response for "${method}".`);
      }
      if (rpcMsg.error) {
        throw new Error(
          scrubTextWithSecrets(
            rpcMsg.error.message || `MCP JSON-RPC error (${String(rpcMsg.error.code ?? 'unknown')})`,
            this.config.secretValues,
          ),
        );
      }
      return rpcMsg.result;
    } catch (err) {
      if (controller.signal.aborted && !signal?.aborted) {
        throw new Error(`MCP HTTP request "${method}" timed out after ${timeoutMs}ms.`);
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(scrubTextWithSecrets(msg, this.config.secretValues));
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onExternalAbort);
      this.activeControllers.delete(controller);
    }
  }

  async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(5000, this.config.defaultTimeoutMs));
    timer.unref?.();
    try {
      await this.config.fetchImpl(this.config.url, {
        method: 'POST',
        headers: {
          ...this.config.headers,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          ...(this.sessionId ? { 'Mcp-Session-Id': this.sessionId } : {}),
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          method,
          ...(params !== undefined ? { params } : {}),
        }),
        signal: controller.signal,
      }).catch(() => undefined);
    } finally {
      clearTimeout(timer);
    }
  }

  async close(): Promise<void> {
    for (const c of this.activeControllers) {
      c.abort();
    }
    this.activeControllers.clear();
    if (this.sessionId) {
      const sid = this.sessionId;
      this.sessionId = null;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3000);
      timer.unref?.();
      try {
        await this.config.fetchImpl(this.config.url, {
          method: 'DELETE',
          headers: {
            ...this.config.headers,
            'Mcp-Session-Id': sid,
          },
          signal: controller.signal,
        }).catch(() => undefined);
      } finally {
        clearTimeout(timer);
      }
    }
  }
}

class SseMcpTransport implements McpClientTransport {
  private nextId = 1;
  private postEndpointUrl: string | null = null;
  private streamController: AbortController | null = null;
  private closed = false;
  private readonly pending = new Map<
    number,
    {
      resolve: (val: unknown) => void;
      reject: (err: Error) => void;
      timer: NodeJS.Timeout;
      cleanupAbort?: () => void;
    }
  >();

  constructor(
    private readonly config: {
      url: string;
      headers: Record<string, string>;
      fetchImpl: typeof fetch;
      connectTimeoutMs: number;
      defaultTimeoutMs: number;
      maxResponseBytes: number;
      secretValues: string[];
      onUnexpectedClose?: (reason: string) => void;
    },
  ) {}

  async connect(signal?: AbortSignal): Promise<void> {
    this.closed = false;
    const controller = new AbortController();
    this.streamController = controller;
    const onExternalAbort = () => controller.abort();
    signal?.addEventListener('abort', onExternalAbort, { once: true });

    let connectTimer: NodeJS.Timeout | null = null;
    try {
      const res = await new Promise<Response>((resolveFetch, rejectFetch) => {
        connectTimer = setTimeout(() => {
          controller.abort();
          rejectFetch(
            new Error(`MCP SSE connection timed out after ${this.config.connectTimeoutMs}ms.`),
          );
        }, this.config.connectTimeoutMs);
        connectTimer.unref?.();

        this.config
          .fetchImpl(this.config.url, {
            method: 'GET',
            headers: {
              ...this.config.headers,
              Accept: 'text/event-stream',
            },
            signal: controller.signal,
          })
          .then(resolveFetch, rejectFetch);
      });

      if (!res.ok) {
        const errBody = await readBoundedText(res, 8192).catch(() => '');
        throw new Error(
          scrubTextWithSecrets(
            `MCP SSE HTTP ${res.status}: ${errBody.slice(0, 300) || res.statusText}`,
            this.config.secretValues,
          ),
        );
      }
      if (!res.body) {
        throw new Error('MCP SSE response did not provide a readable stream.');
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      await new Promise<void>((resolveEndpoint, rejectEndpoint) => {
        let resolved = false;
        const finishError = (err: Error) => {
          if (!resolved) {
            resolved = true;
            rejectEndpoint(err);
          }
          this.failAllPending(err);
        };

        const pump = async () => {
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) {
                if (!this.closed) {
                  const reason = 'MCP SSE stream closed by server.';
                  finishError(new Error(reason));
                  this.config.onUnexpectedClose?.(reason);
                }
                break;
              }
              buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
              if (buffer.length > this.config.maxResponseBytes) {
                const err = new Error('MCP SSE stream exceeded buffer limit.');
                finishError(err);
                await reader.cancel().catch(() => undefined);
                break;
              }
              let sepIdx = buffer.indexOf('\n\n');
              while (sepIdx !== -1) {
                const block = buffer.slice(0, sepIdx);
                buffer = buffer.slice(sepIdx + 2);
                const frames = parseSseFrames(`${block}\n\n`);
                for (const frame of frames) {
                  if (frame.event === 'endpoint' && frame.data.trim()) {
                    this.postEndpointUrl = new URL(frame.data.trim(), this.config.url).toString();
                    if (!resolved) {
                      resolved = true;
                      resolveEndpoint();
                    }
                  } else if (frame.data.trim()) {
                    this.handleMessageData(frame.data.trim());
                  }
                }
                sepIdx = buffer.indexOf('\n\n');
              }
            }
          } catch (err) {
            if (!this.closed) {
              const msg = err instanceof Error ? err.message : String(err);
              const safeErr = new Error(scrubTextWithSecrets(msg, this.config.secretValues));
              finishError(safeErr);
              this.config.onUnexpectedClose?.(safeErr.message);
            }
          } finally {
            reader.releaseLock();
          }
        };

        void pump();
      });
    } finally {
      if (connectTimer) clearTimeout(connectTimer);
      signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  private handleMessageData(data: string): void {
    try {
      const msg = JSON.parse(data) as JsonRpcResponse;
      if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        entry.cleanupAbort?.();
        if (msg.error) {
          entry.reject(
            new Error(
              scrubTextWithSecrets(
                msg.error.message || `MCP JSON-RPC error (${String(msg.error.code ?? 'unknown')})`,
                this.config.secretValues,
              ),
            ),
          );
        } else {
          entry.resolve(msg.result);
        }
      }
    } catch {
      // Ignore non-JSON SSE events
    }
  }

  private failAllPending(err: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.cleanupAbort?.();
      entry.reject(err);
    }
  }

  async request(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = this.config.defaultTimeoutMs,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (!this.postEndpointUrl) {
      throw new Error('MCP SSE endpoint is not connected.');
    }
    const id = this.nextId++;
    const postController = new AbortController();
    const onExternalAbort = () => postController.abort();
    signal?.addEventListener('abort', onExternalAbort, { once: true });

    const responsePromise = new Promise<unknown>((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        const entry = this.pending.get(id);
        if (entry) {
          this.pending.delete(id);
          entry.cleanupAbort?.();
          postController.abort();
          rejectReq(new Error(`MCP SSE request "${method}" timed out after ${timeoutMs}ms.`));
        }
      }, timeoutMs);
      timer.unref?.();

      let cleanupAbort: (() => void) | undefined;
      if (signal) {
        const onAbort = () => {
          const entry = this.pending.get(id);
          if (entry) {
            this.pending.delete(id);
            clearTimeout(entry.timer);
            rejectReq(new Error(`MCP SSE request "${method}" aborted.`));
          }
        };
        signal.addEventListener('abort', onAbort, { once: true });
        cleanupAbort = () => signal.removeEventListener('abort', onAbort);
      }

      this.pending.set(id, {
        resolve: resolveReq,
        reject: rejectReq,
        timer,
        cleanupAbort,
      });
    });

    try {
      const res = await this.config.fetchImpl(this.postEndpointUrl, {
        method: 'POST',
        headers: {
          ...this.config.headers,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method,
          ...(params !== undefined ? { params } : {}),
        }),
        signal: postController.signal,
      });

      const bodyText = await readBoundedText(res, this.config.maxResponseBytes);
      if (!res.ok) {
        throw new Error(
          scrubTextWithSecrets(
            `MCP SSE POST HTTP ${res.status}: ${bodyText.slice(0, 300) || res.statusText}`,
            this.config.secretValues,
          ),
        );
      }
      // If server answered synchronously with a JSON-RPC body, resolve immediately
      if (bodyText.trim().startsWith('{')) {
        this.handleMessageData(bodyText.trim());
      }
      return await responsePromise;
    } catch (err) {
      const entry = this.pending.get(id);
      if (entry) {
        this.pending.delete(id);
        clearTimeout(entry.timer);
        entry.cleanupAbort?.();
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(scrubTextWithSecrets(msg, this.config.secretValues));
    } finally {
      signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    if (!this.postEndpointUrl) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(5000, this.config.defaultTimeoutMs));
    timer.unref?.();
    try {
      await this.config.fetchImpl(this.postEndpointUrl, {
        method: 'POST',
        headers: {
          ...this.config.headers,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          method,
          ...(params !== undefined ? { params } : {}),
        }),
        signal: controller.signal,
      }).catch(() => undefined);
    } finally {
      clearTimeout(timer);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.postEndpointUrl = null;
    this.failAllPending(new Error('MCP SSE transport closed.'));
    this.streamController?.abort();
    this.streamController = null;
  }
}

interface ActiveMcpConnection {
  serverId: string;
  connectorId: ExternalMcpConnectorId;
  transport: McpClientTransport;
  tools: DiscoveredExternalMcpTool[];
  secretValues: string[];
}

export class ExternalMcpManager {
  private readonly vault: HostConnectorVault;
  private readonly broker: ConnectorBroker;
  private readonly fetchImpl: typeof fetch;
  private readonly getWorkspaceDir?: () => string | undefined;
  private readonly connectTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly connections = new Map<string, ActiveMcpConnection>();
  private readonly discoveredToolsByServer = new Map<string, DiscoveredExternalMcpTool[]>();

  constructor(options: ExternalMcpManagerOptions) {
    this.vault = options.vault;
    this.broker = options.broker;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.getWorkspaceDir = options.getWorkspaceDir;
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  }

  listServers(): ExternalMcpServerPublicStatus[] {
    return this.vault.listExternalMcpServers();
  }

  getServer(id: string): ExternalMcpServerPublicStatus | null {
    return this.vault.getExternalMcpServer(id);
  }

  listServerTools(id: string): DiscoveredExternalMcpTool[] {
    return [...(this.discoveredToolsByServer.get(id.trim()) ?? [])];
  }

  private createTransport(
    config: {
      transport: ExternalMcpTransport;
      command?: string;
      args?: readonly string[];
      cwd?: string;
      url?: string;
    },
    secrets: ExternalMcpServerSecrets | null,
    onUnexpectedFailure?: (reason: string) => void,
  ): { transport: McpClientTransport; warnings: string[]; secretValues: string[] } {
    const secretValues = collectSecretValues(secrets);
    if (config.transport === 'stdio') {
      const command = config.command?.trim() ?? '';
      const warnings = validateStdioCommandAndWarnings(command);
      const cwd = resolveBoundedStdioCwd(config.cwd, this.getWorkspaceDir?.());
      const env = buildSanitizedStdioEnv(secrets?.env);
      const transport = new StdioMcpTransport({
        command,
        args: [...(config.args ?? [])],
        cwd,
        env,
        maxBufferBytes: this.maxResponseBytes,
        defaultTimeoutMs: this.requestTimeoutMs,
        secretValues,
        onUnexpectedExit: onUnexpectedFailure,
      });
      return { transport, warnings, secretValues };
    }

    const url = config.url?.trim() ?? '';
    if (!url) {
      throw new Error('Server URL is required for remote HTTP/SSE MCP servers.');
    }
    const headers = buildHttpHeaders(secrets);
    if (config.transport === 'streamable-http') {
      const transport = new StreamableHttpMcpTransport({
        url,
        headers,
        fetchImpl: this.fetchImpl,
        defaultTimeoutMs: this.requestTimeoutMs,
        maxResponseBytes: this.maxResponseBytes,
        secretValues,
      });
      return { transport, warnings: [], secretValues };
    }

    const transport = new SseMcpTransport({
      url,
      headers,
      fetchImpl: this.fetchImpl,
      connectTimeoutMs: this.connectTimeoutMs,
      defaultTimeoutMs: this.requestTimeoutMs,
      maxResponseBytes: this.maxResponseBytes,
      secretValues,
      onUnexpectedClose: onUnexpectedFailure,
    });
    return { transport, warnings: [], secretValues };
  }

  private async handshakeAndDiscoverTools(
    transport: McpClientTransport,
    serverSlug: string,
    signal?: AbortSignal,
  ): Promise<DiscoveredExternalMcpTool[]> {
    await transport.connect(signal);
    await transport.request(
      'initialize',
      {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'hi0-hub', version: '0.4.0' },
      },
      this.connectTimeoutMs,
      signal,
    );
    await transport.notify('notifications/initialized');

    const discovered: DiscoveredExternalMcpTool[] = [];
    const seenNames = new Set<string>();
    let cursor: string | undefined;

    for (let page = 0; page < MAX_TOOLS_PAGES; page += 1) {
      const result = (await transport.request(
        'tools/list',
        cursor ? { cursor } : {},
        this.connectTimeoutMs,
        signal,
      )) as {
        tools?: Array<{
          name?: unknown;
          title?: unknown;
          description?: unknown;
          inputSchema?: unknown;
          annotations?: ExternalMcpToolAnnotations;
        }>;
        nextCursor?: unknown;
      };

      const rawTools = Array.isArray(result?.tools) ? result.tools : [];
      for (const raw of rawTools) {
        if (discovered.length >= MAX_TOOLS_PER_SERVER) break;
        const name = typeof raw?.name === 'string' ? raw.name.trim() : '';
        if (!name || seenNames.has(name)) continue;
        seenNames.add(name);

        const annotations =
          raw.annotations && typeof raw.annotations === 'object' ? raw.annotations : undefined;
        const writes = inferToolWrites(name, annotations);
        const idempotent =
          typeof annotations?.idempotentHint === 'boolean' ? annotations.idempotentHint : !writes;
        const title =
          (typeof raw.title === 'string' && raw.title.trim()) ||
          (typeof annotations?.title === 'string' && annotations.title.trim()) ||
          name;
        const description =
          typeof raw.description === 'string' && raw.description.trim()
            ? raw.description.trim()
            : `External MCP tool "${name}"`;
        const brokerToolName = `mcp.${serverSlug}.${normalizeToolSegment(name)}`;

        discovered.push({
          name,
          brokerToolName,
          title,
          description,
          writes,
          idempotent,
          inputSchema: normalizeInputSchema(raw.inputSchema),
          ...(annotations ? { annotations } : {}),
        });
      }

      if (
        typeof result?.nextCursor === 'string' &&
        result.nextCursor.trim() &&
        discovered.length < MAX_TOOLS_PER_SERVER
      ) {
        cursor = result.nextCursor.trim();
      } else {
        break;
      }
    }

    return discovered;
  }

  private syncBrokerToolsForServer(
    server: ExternalMcpServerPublicStatus,
    tools: DiscoveredExternalMcpTool[],
  ): void {
    const connectorId: ExternalMcpConnectorId = `mcp:${server.id}`;
    this.broker.unregisterToolsForConnector(connectorId);
    if (!server.enabled || !this.connections.has(server.id)) {
      return;
    }

    const definitions: ConnectorToolDefinition[] = tools.map((tool) => ({
      name: tool.brokerToolName,
      connector: connectorId,
      title: `${server.name}: ${tool.title}`,
      description: tool.description,
      keywords: [
        'mcp',
        server.name,
        server.slug,
        tool.name,
        tool.title,
        server.transport,
      ],
      writes: tool.writes,
      idempotent: tool.idempotent,
      shouldRequireApproval: (_args, policy) => {
        const latest = this.vault.getExternalMcpServer(server.id);
        if (!tool.writes) return false;
        return Boolean(latest?.requireApprovalForWrites || policy.requireApprovalForAllWrites);
      },
      summarizeCall: (args) => {
        const keys = Object.keys(args);
        const suffix = keys.length > 0 ? `(${keys.slice(0, 4).join(', ')})` : '()';
        return `${server.name} · ${tool.name}${suffix}`;
      },
      inputSchema: tool.inputSchema,
      execute: async (args, ctx) => {
        const active = this.connections.get(server.id);
        if (!active) {
          throw new Error(`External MCP server "${server.name}" is not connected.`);
        }
        try {
          const rawResult = await active.transport.request(
            'tools/call',
            {
              name: tool.name,
              arguments: args,
            },
            this.requestTimeoutMs,
            ctx.signal,
          );
          return scrubValueWithSecrets(rawResult, active.secretValues);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new Error(scrubTextWithSecrets(msg, active.secretValues));
        }
      },
    }));

    this.broker.registerTools(definitions);
  }

  async connectServer(id: string): Promise<ExternalMcpServerPublicStatus> {
    const cleanId = id.trim();
    const server = this.vault.getExternalMcpServer(cleanId);
    if (!server) {
      throw new Error(`External MCP server "${cleanId}" not found.`);
    }

    await this.disconnectServer(cleanId, { keepDisabledState: true });

    const secrets = this.vault.getExternalMcpServerSecrets(cleanId);
    const connectorId: ExternalMcpConnectorId = `mcp:${cleanId}`;
    this.vault.setExternalMcpServerRuntimeState(cleanId, {
      state: 'connecting',
      connected: false,
      lastError: null,
    });

    const startedAt = Date.now();
    let transport: McpClientTransport | null = null;
    let secretValues: string[] = [];
    let warnings: string[] = [];
    try {
      const created = this.createTransport(server, secrets, (reason) => {
        const active = this.connections.get(cleanId);
        if (!active || active.transport !== transport) return;
        this.connections.delete(cleanId);
        this.broker.unregisterToolsForConnector(connectorId);
        this.vault.setExternalMcpServerRuntimeState(cleanId, {
          state: 'error',
          connected: false,
          toolCount: 0,
          lastError: scrubTextWithSecrets(reason, secretValues),
        });
      });
      transport = created.transport;
      warnings = created.warnings;
      secretValues = created.secretValues;

      const tools = await this.handshakeAndDiscoverTools(transport, server.slug);
      const latencyMs = Math.max(1, Date.now() - startedAt);

      this.connections.set(cleanId, {
        serverId: cleanId,
        connectorId,
        transport,
        tools,
        secretValues,
      });
      this.discoveredToolsByServer.set(cleanId, tools);

      const updated = this.vault.setExternalMcpServerRuntimeState(cleanId, {
        state: 'connected',
        connected: true,
        toolCount: tools.length,
        lastError: null,
        lastConnectedAt: Date.now(),
        latencyMs,
        warnings,
      })!;

      this.syncBrokerToolsForServer(updated, tools);
      return updated;
    } catch (err) {
      if (transport) {
        await transport.close().catch(() => undefined);
      }
      this.connections.delete(cleanId);
      this.broker.unregisterToolsForConnector(connectorId);
      const rawMsg = err instanceof Error ? err.message : String(err);
      const safeError = scrubTextWithSecrets(rawMsg, secretValues);
      const updated = this.vault.setExternalMcpServerRuntimeState(cleanId, {
        state: 'error',
        connected: false,
        toolCount: 0,
        lastError: safeError,
        warnings,
      });
      return updated ?? server;
    }
  }

  async disconnectServer(
    id: string,
    opts?: { keepDisabledState?: boolean },
  ): Promise<ExternalMcpServerPublicStatus | null> {
    const cleanId = id.trim();
    const connectorId: ExternalMcpConnectorId = `mcp:${cleanId}`;
    const active = this.connections.get(cleanId);
    this.connections.delete(cleanId);
    this.broker.unregisterToolsForConnector(connectorId);

    if (active) {
      await active.transport.close().catch(() => undefined);
    }

    if (opts?.keepDisabledState) {
      return this.vault.getExternalMcpServer(cleanId);
    }

    return this.vault.setExternalMcpServerRuntimeState(cleanId, {
      state: 'disconnected',
      connected: false,
      toolCount: 0,
      lastError: null,
    });
  }

  async refreshServerTools(id: string): Promise<{
    server: ExternalMcpServerPublicStatus;
    tools: DiscoveredExternalMcpTool[];
  }> {
    const cleanId = id.trim();
    const server = this.vault.getExternalMcpServer(cleanId);
    if (!server) {
      throw new Error(`External MCP server "${cleanId}" not found.`);
    }
    if (!server.enabled) {
      return { server, tools: [] };
    }
    const updated = await this.connectServer(cleanId);
    return {
      server: updated,
      tools: this.listServerTools(cleanId),
    };
  }

  async createServer(input: UpsertExternalMcpServerInput): Promise<ExternalMcpServerPublicStatus> {
    const saved = this.vault.upsertExternalMcpServer(input);
    if (saved.enabled) {
      return await this.connectServer(saved.id);
    }
    return saved;
  }

  async updateServer(
    id: string,
    input: Partial<UpsertExternalMcpServerInput>,
  ): Promise<ExternalMcpServerPublicStatus> {
    const cleanId = id.trim();
    const existing = this.vault.getExternalMcpServer(cleanId);
    if (!existing) {
      throw new Error(`External MCP server "${cleanId}" not found.`);
    }

    const updated = this.vault.upsertExternalMcpServer({
      id: cleanId,
      name: input.name ?? existing.name,
      slug: input.slug ?? existing.slug,
      transport: input.transport ?? existing.transport,
      enabled: input.enabled ?? existing.enabled,
      requireApprovalForWrites:
        input.requireApprovalForWrites ?? existing.requireApprovalForWrites,
      command: input.command !== undefined ? input.command : existing.command,
      args: input.args !== undefined ? input.args : existing.args,
      cwd: input.cwd !== undefined ? input.cwd : existing.cwd,
      url: input.url !== undefined ? input.url : existing.url,
      ...(input.secrets !== undefined ? { secrets: input.secrets } : {}),
      ...(input.replaceSecrets !== undefined ? { replaceSecrets: input.replaceSecrets } : {}),
    });

    if (updated.enabled) {
      return await this.connectServer(updated.id);
    }
    return (await this.disconnectServer(updated.id)) ?? updated;
  }

  async toggleServer(id: string, enabled: boolean): Promise<ExternalMcpServerPublicStatus> {
    return await this.updateServer(id, { enabled });
  }

  async deleteServer(id: string): Promise<boolean> {
    const cleanId = id.trim();
    await this.disconnectServer(cleanId, { keepDisabledState: true });
    this.discoveredToolsByServer.delete(cleanId);
    return this.vault.removeExternalMcpServer(cleanId);
  }

  async testServer(idOrDraft: string | ExternalMcpDraftConfig): Promise<ExternalMcpTestResult> {
    let config: {
      slug: string;
      transport: ExternalMcpTransport;
      command?: string;
      args?: readonly string[];
      cwd?: string;
      url?: string;
    };
    let secrets: ExternalMcpServerSecrets | null = null;
    let existingId: string | null = null;

    if (typeof idOrDraft === 'string') {
      const existing = this.vault.getExternalMcpServer(idOrDraft);
      if (!existing) {
        return {
          ok: false,
          latencyMs: 0,
          toolCount: 0,
          tools: [],
          warnings: [],
          error: `External MCP server "${idOrDraft}" not found.`,
        };
      }
      existingId = existing.id;
      config = existing;
      secrets = this.vault.getExternalMcpServerSecrets(existing.id);
    } else {
      const stored = idOrDraft.id ? this.vault.getExternalMcpServer(idOrDraft.id) : null;
      const storedSecrets = idOrDraft.id
        ? this.vault.getExternalMcpServerSecrets(idOrDraft.id)
        : null;
      config = {
        slug:
          idOrDraft.slug?.trim() ||
          stored?.slug ||
          (idOrDraft.name?.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_') || 'preview'),
        transport: idOrDraft.transport,
        command: idOrDraft.command ?? stored?.command,
        args: idOrDraft.args ?? stored?.args,
        cwd: idOrDraft.cwd ?? stored?.cwd,
        url: idOrDraft.url ?? stored?.url,
      };
      secrets = idOrDraft.secrets
        ? {
            env: { ...(storedSecrets?.env ?? {}), ...(idOrDraft.secrets.env ?? {}) },
            headers: { ...(storedSecrets?.headers ?? {}), ...(idOrDraft.secrets.headers ?? {}) },
            bearerToken: idOrDraft.secrets.bearerToken ?? storedSecrets?.bearerToken,
          }
        : storedSecrets;
    }

    const startedAt = Date.now();
    let transport: McpClientTransport | null = null;
    let warnings: string[] = [];
    let secretValues: string[] = [];
    try {
      const created = this.createTransport(config, secrets);
      transport = created.transport;
      warnings = created.warnings;
      secretValues = created.secretValues;
      const tools = await this.handshakeAndDiscoverTools(transport, config.slug);
      const latencyMs = Math.max(1, Date.now() - startedAt);
      if (existingId) {
        this.discoveredToolsByServer.set(existingId, tools);
        const cur = this.vault.getExternalMcpServer(existingId);
        this.vault.setExternalMcpServerRuntimeState(existingId, {
          latencyMs,
          warnings,
          ...(cur?.connected ? { toolCount: tools.length, lastError: null } : {}),
        });
      }
      return {
        ok: true,
        latencyMs,
        toolCount: tools.length,
        tools,
        warnings,
        ...(existingId ? { server: this.vault.getExternalMcpServer(existingId) ?? undefined } : {}),
      };
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const safeError = scrubTextWithSecrets(rawMsg, secretValues);
      if (existingId) {
        this.vault.setExternalMcpServerRuntimeState(existingId, {
          lastError: safeError,
          warnings,
        });
      }
      return {
        ok: false,
        latencyMs: Math.max(1, Date.now() - startedAt),
        toolCount: 0,
        tools: [],
        warnings,
        error: safeError,
        ...(existingId ? { server: this.vault.getExternalMcpServer(existingId) ?? undefined } : {}),
      };
    } finally {
      if (transport) {
        await transport.close().catch(() => undefined);
      }
    }
  }

  async connectEnabledServersOnBoot(): Promise<void> {
    const servers = this.vault.listExternalMcpServers().filter((s) => s.enabled);
    await Promise.allSettled(servers.map((s) => this.connectServer(s.id)));
  }

  async close(): Promise<void> {
    const ids = Array.from(this.connections.keys());
    await Promise.allSettled(ids.map((id) => this.disconnectServer(id, { keepDisabledState: true })));
    this.connections.clear();
  }
}
