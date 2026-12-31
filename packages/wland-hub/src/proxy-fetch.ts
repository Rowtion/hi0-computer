import { execFile } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { win32 } from 'node:path';
import { Readable, type Duplex } from 'node:stream';
import tls from 'node:tls';
import { createAbortError } from '@hi0/managed-agent';
import WebSocket, { type ClientOptions } from 'ws';

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_FOLLOW_REDIRECTS = 20;

export type RuntimeProxyMode = 'system' | 'custom' | 'off';

export interface RuntimeProxyConfig {
  mode: RuntimeProxyMode;
  proxyUrl?: string;
  bypass?: string;
}

export const DEFAULT_PROXY_BYPASS = 'localhost, 127.0.0.1, ::1';
const PROXY_TEST_TIMEOUT_MS = 8_000;
const DEFAULT_PROXY_CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_PROXY_HEADERS_TIMEOUT_MS = 30_000;
const DEFAULT_PROXY_TEST_TARGET_URL = 'https://www.gstatic.com/generate_204';
const PROXY_REQUEST_SIGNAL = Symbol('proxyRequestSignal');

function resolveTimeoutMs(value: number | undefined, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.max(1, Math.round(value));
  }
  return fallback;
}

const WININET_INTERNET_SETTINGS_KEY =
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
const WININET_PROXY_CACHE_TTL_MS = 5_000;
const WININET_REG_QUERY_TIMEOUT_MS = 1_500;

export interface WindowsWinInetProxySettings {
  proxyEnable: boolean;
  proxyServer: string;
  proxyOverride: string;
}

export interface WindowsWinInetReaderOverrides {
  platform?: NodeJS.Platform;
  readSettings?: (
    env: NodeJS.ProcessEnv,
  ) => WindowsWinInetProxySettings | null | Promise<WindowsWinInetProxySettings | null>;
  execFile?: (
    file: string,
    args: readonly string[],
    options: { encoding: 'utf8'; timeout: number; windowsHide: boolean },
    callback: (err: Error | null, stdout: string) => void,
  ) => unknown;
  now?: () => number;
  ttlMs?: number;
}

interface WinInetProxyCacheEntry {
  settings: WindowsWinInetProxySettings | null;
  expiresAt: number;
}

let winInetProxyCache: WinInetProxyCacheEntry | null = null;
let winInetProxyInFlight: Promise<WindowsWinInetProxySettings | null> | null = null;
let winInetCacheGeneration = 0;
let winInetReaderOverrides: WindowsWinInetReaderOverrides | null = null;

function resetWinInetProxyCache(): void {
  winInetCacheGeneration += 1;
  winInetProxyCache = null;
  winInetProxyInFlight = null;
}

/**
 * Overrides the Windows WinINET registry reader, platform check, clock, or cache TTL for unit tests.
 * Pass `null` to restore production defaults. Always clears the cached WinINET entry.
 */
export function setWindowsWinInetProxyReaderForTests(
  overrides: WindowsWinInetReaderOverrides | null,
): void {
  winInetReaderOverrides = overrides;
  resetWinInetProxyCache();
}

/**
 * Parses `reg.exe query "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"`
 * output into structured WinINET proxy settings.
 */
export function parseWindowsRegQueryOutput(stdout: string): WindowsWinInetProxySettings {
  let proxyEnable = false;
  let proxyServer = '';
  let proxyOverride = '';

  for (const rawLine of stdout.split(/\r?\n/)) {
    const match = /^\s+(ProxyEnable|ProxyServer|ProxyOverride)\s+REG_(?:DWORD|SZ|EXPAND_SZ)\s*(.*)$/i.exec(
      rawLine,
    );
    if (!match) continue;
    const key = match[1]!.toLowerCase();
    const value = (match[2] ?? '').trim();
    if (key === 'proxyenable') {
      const parsed = Number.parseInt(value, 0);
      proxyEnable = Number.isFinite(parsed) && parsed !== 0;
    } else if (key === 'proxyserver') {
      proxyServer = value;
    } else if (key === 'proxyoverride') {
      proxyOverride = value;
    }
  }

  return { proxyEnable, proxyServer, proxyOverride };
}

function readWindowsWinInetProxyFromRegistry(
  env: NodeJS.ProcessEnv = process.env,
): Promise<WindowsWinInetProxySettings | null> {
  const sysRoot = env.SystemRoot?.trim() || env.WINDIR?.trim() || 'C:\\Windows';
  const regExe = win32.join(sysRoot, 'System32', 'reg.exe');
  const runExecFile = winInetReaderOverrides?.execFile ?? execFile;
  return new Promise((resolve) => {
    try {
      runExecFile(
        regExe,
        ['query', WININET_INTERNET_SETTINGS_KEY],
        { encoding: 'utf8', timeout: WININET_REG_QUERY_TIMEOUT_MS, windowsHide: true },
        (err, stdout) => {
          resolve(!err && typeof stdout === 'string' ? parseWindowsRegQueryOutput(stdout) : null);
        },
      );
    } catch {
      resolve(null);
    }
  });
}

function startWindowsWinInetProxyRefresh(
  env: NodeJS.ProcessEnv = process.env,
): Promise<WindowsWinInetProxySettings | null> | null {
  if (winInetProxyInFlight) return winInetProxyInFlight;
  const now = winInetReaderOverrides?.now ?? Date.now;
  const ttlMs = winInetReaderOverrides?.ttlMs ?? WININET_PROXY_CACHE_TTL_MS;
  const gen = winInetCacheGeneration;
  const reader = winInetReaderOverrides?.readSettings ?? readWindowsWinInetProxyFromRegistry;
  let result: WindowsWinInetProxySettings | null | Promise<WindowsWinInetProxySettings | null>;
  try {
    result = reader(env);
  } catch {
    result = null;
  }
  if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
    const inFlight = Promise.resolve(result)
      .catch(() => null)
      .then((settings) => {
        if (gen === winInetCacheGeneration) {
          winInetProxyCache = { settings, expiresAt: now() + Math.max(0, ttlMs) };
        }
        return settings;
      })
      .finally(() => {
        if (winInetProxyInFlight === inFlight) winInetProxyInFlight = null;
      });
    winInetProxyInFlight = inFlight;
    return inFlight;
  }
  winInetProxyCache = {
    settings: result as WindowsWinInetProxySettings | null,
    expiresAt: now() + Math.max(0, ttlMs),
  };
  return null;
}

function getCachedWindowsWinInetProxySettings(
  env: NodeJS.ProcessEnv = process.env,
): WindowsWinInetProxySettings | null {
  if ((winInetReaderOverrides?.platform ?? process.platform) !== 'win32') return null;
  const now = winInetReaderOverrides?.now ?? Date.now;
  if (winInetProxyCache && now() < winInetProxyCache.expiresAt) {
    return winInetProxyCache.settings;
  }
  const staleSettings = winInetProxyCache?.settings ?? null;
  const pending = startWindowsWinInetProxyRefresh(env);
  return pending ? staleSettings : (winInetProxyCache?.settings ?? null);
}

async function ensureWindowsWinInetProxySettings(
  env: NodeJS.ProcessEnv = process.env,
): Promise<WindowsWinInetProxySettings | null> {
  if ((winInetReaderOverrides?.platform ?? process.platform) !== 'win32') return null;
  const now = winInetReaderOverrides?.now ?? Date.now;
  if (winInetProxyCache && now() < winInetProxyCache.expiresAt) {
    return winInetProxyCache.settings;
  }
  const hadCache = winInetProxyCache !== null;
  const staleSettings = winInetProxyCache?.settings ?? null;
  const pending = startWindowsWinInetProxyRefresh(env);
  if (!pending) return winInetProxyCache?.settings ?? null;
  return hadCache ? staleSettings : await pending;
}

async function hasActiveWindowsWinInetProxy(
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  const settings = await ensureWindowsWinInetProxySettings(env);
  return Boolean(settings && settings.proxyEnable && settings.proxyServer.trim());
}

/**
 * Translates Windows WinINET `ProxyOverride` rules (semicolon-separated, with optional scheme
 * prefixes and `<local>`) into a comma-separated bypass list compatible with `isNoProxyMatch`.
 */
export function translateWindowsProxyOverride(proxyOverrideRaw?: string | null): string {
  if (!proxyOverrideRaw || !proxyOverrideRaw.trim()) return '';
  const entries: string[] = [];
  for (const rawPart of proxyOverrideRaw.split(/[;,]/)) {
    let part = rawPart.trim();
    if (!part) continue;
    if (part.toLowerCase() === '<local>') {
      entries.push('<local>');
      continue;
    }
    part = part.replace(/^(?:https?|wss?|ftp):\/\//i, '');
    part = part.replace(/\/\*?$/, '').trim();
    if (part) {
      entries.push(part);
    }
  }
  return entries.join(',');
}

function parseHttpOrHttpsProxyUrl(rawProxy: string): string | null {
  const trimmed = rawProxy.trim();
  if (!trimmed) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  let proxyParsed: URL;
  try {
    proxyParsed = new URL(withScheme);
  } catch {
    return null;
  }
  if (
    (proxyParsed.protocol !== 'http:' && proxyParsed.protocol !== 'https:') ||
    !proxyParsed.hostname
  ) {
    return null;
  }
  return proxyParsed.toString();
}

function parseWindowsProxyServerForScheme(
  proxyServerRaw: string,
  isSecure: boolean,
): string | null {
  const trimmed = proxyServerRaw.trim();
  if (!trimmed) return null;

  const parts = trimmed
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length === 0) return null;

  const isPerScheme = parts.some((part) => /^[a-z][a-z0-9+.-]*=/i.test(part));
  if (isPerScheme) {
    const targetScheme = isSecure ? 'https' : 'http';
    for (const part of parts) {
      const eqIdx = part.indexOf('=');
      if (eqIdx <= 0) continue;
      const scheme = part.slice(0, eqIdx).trim().toLowerCase();
      const endpoint = part.slice(eqIdx + 1).trim();
      if (scheme === targetScheme && endpoint) {
        return parseHttpOrHttpsProxyUrl(endpoint);
      }
    }
    return null;
  }

  return parseHttpOrHttpsProxyUrl(parts[0]!);
}

type ProxyTestErrorCategory =
  | 'invalid_url'
  | 'unsupported_scheme'
  | 'auth_failed'
  | 'timeout'
  | 'unreachable'
  | 'proxy_error';

export interface ProxyConnectionTestResult {
  ok: boolean;
  mode: RuntimeProxyMode;
  usedProxy: boolean;
  latencyMs: number;
  proxyHost?: string | null;
  statusCode?: number;
  category?: ProxyTestErrorCategory;
  message?: string;
  detail?: string;
}

export type ProxyUrlValidationResult =
  | {
      ok: true;
      normalizedUrl: string;
      proxyHost: string;
      parsed: URL;
    }
  | {
      ok: false;
      category: 'invalid_url' | 'unsupported_scheme';
      message: string;
    };

let activeRuntimeProxyConfig: RuntimeProxyConfig = {
  mode: 'system',
  proxyUrl: '',
  bypass: DEFAULT_PROXY_BYPASS,
};

interface PooledProxyAgent extends http.Agent {
  isIdleForEviction: () => boolean;
  retire: () => void;
}

interface ProxyAgentPool {
  active: Map<string, PooledProxyAgent>;
  retiring: Set<PooledProxyAgent>;
}

const registeredProxyAgentPools = new Set<WeakRef<ProxyAgentPool>>();

function registerProxyAgentPool(pool: ProxyAgentPool): void {
  registeredProxyAgentPools.add(new WeakRef(pool));
}

/**
 * Destroys and clears all pooled keep-alive proxy agents across active proxy-aware fetch instances.
 */
export function clearPooledProxyAgents(): void {
  for (const ref of registeredProxyAgentPools) {
    const pool = ref.deref();
    if (!pool) {
      registeredProxyAgentPools.delete(ref);
      continue;
    }
    for (const agent of [...pool.active.values(), ...pool.retiring]) {
      try {
        agent.destroy();
      } catch {
        // Ignore cleanup errors
      }
    }
    pool.active.clear();
    pool.retiring.clear();
  }
}

/**
 * Updates the live runtime proxy configuration used by `proxyFetch` and `createProxyAwareWebSocket`.
 * Destroys and clears pooled keep-alive proxy agents whenever the effective proxy configuration changes.
 */
export function setRuntimeProxyConfig(config: RuntimeProxyConfig): void {
  const next: RuntimeProxyConfig = {
    mode:
      config.mode === 'custom' || config.mode === 'off' || config.mode === 'system'
        ? config.mode
        : 'system',
    proxyUrl: typeof config.proxyUrl === 'string' ? config.proxyUrl.trim() : '',
    bypass:
      typeof config.bypass === 'string' ? config.bypass.trim() : DEFAULT_PROXY_BYPASS,
  };
  const changed =
    next.mode !== activeRuntimeProxyConfig.mode ||
    next.proxyUrl !== activeRuntimeProxyConfig.proxyUrl ||
    next.bypass !== activeRuntimeProxyConfig.bypass;
  activeRuntimeProxyConfig = next;
  if (changed) {
    resetWinInetProxyCache();
    clearPooledProxyAgents();
  }
}

/**
 * Returns the active live runtime proxy configuration.
 */
export function getRuntimeProxyConfig(): RuntimeProxyConfig {
  return { ...activeRuntimeProxyConfig };
}

/**
 * Strips embedded credentials (`user:pass@`) from URLs in error messages and logs so raw proxy
 * passwords are never logged or returned to clients.
 */
export function redactProxyCredentials(text: string): string {
  if (!text) return text;
  return text.replace(
    /([a-z][a-z0-9+.-]*:\/\/)([^\s/@?#]+)@/gi,
    '$1***@',
  );
}

/**
 * Validates a user-supplied custom proxy URL. Only `http://` and `https://` schemes are accepted.
 */
export function validateProxyUrl(raw: string): ProxyUrlValidationResult {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) {
    return { ok: false, category: 'invalid_url', message: 'Enter a proxy URL starting with http:// or https://.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, category: 'invalid_url', message: 'Proxy URL is not valid. Use http://host:port or https://host:port.' };
  }
  const proto = parsed.protocol.toLowerCase();
  if (proto !== 'http:' && proto !== 'https:') {
    return {
      ok: false,
      category: 'unsupported_scheme',
      message: `Unsupported proxy scheme "${proto.replace(/:$/, '')}". Only http:// and https:// proxies are supported.`,
    };
  }
  if (!parsed.hostname) {
    return { ok: false, category: 'invalid_url', message: 'Proxy URL must include a hostname.' };
  }
  const effectivePort = parsed.port || (proto === 'https:' ? '443' : '80');
  return { ok: true, normalizedUrl: parsed.toString(), proxyHost: `${parsed.hostname}:${effectivePort}`, parsed };
}

class ProxyConnectError extends Error {
  statusCode?: number;
  errorCode?: string;

  constructor(message: string, opts?: { statusCode?: number; errorCode?: string }) {
    super(message);
    this.name = 'ProxyConnectError';
    this.statusCode = opts?.statusCode;
    this.errorCode = opts?.errorCode;
  }
}

function normalizeHostname(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function matchWildcardHost(targetHost: string, pattern: string): boolean {
  const collapsed = pattern.replace(/\*+/g, '*');
  const escaped = collapsed.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`, 'i').test(targetHost);
}

/**
 * Returns true if `hostname` (and optional `port`) matches a `NO_PROXY` / `no_proxy` rule list.
 * Supports `*`, `<local>`, exact hostnames, leading-dot suffixes (`.example.com`), domain suffixes
 * (`example.com` matching `sub.example.com`), wildcard patterns (`127.*`, `*.corp.local`),
 * and optional `:port` qualifiers.
 */
export function isNoProxyMatch(
  hostname: string,
  port: string,
  noProxyRaw?: string | null,
): boolean {
  if (!noProxyRaw || !noProxyRaw.trim()) return false;
  const targetHost = normalizeHostname(hostname);
  if (!targetHost) return false;

  for (const rawEntry of noProxyRaw.split(',')) {
    const entry = rawEntry.trim();
    if (!entry) continue;
    if (entry === '*') return true;
    if (entry.toLowerCase() === '<local>') {
      if (
        targetHost === 'localhost' ||
        targetHost === '127.0.0.1' ||
        targetHost === '::1' ||
        (!targetHost.includes('.') && !targetHost.includes(':'))
      ) {
        return true;
      }
      continue;
    }

    let ruleHost = entry;
    let rulePort: string | null = null;

    if (entry.startsWith('[')) {
      const closeIdx = entry.indexOf(']');
      if (closeIdx > 0) {
        ruleHost = entry.slice(1, closeIdx);
        const rest = entry.slice(closeIdx + 1);
        if (rest.startsWith(':') && rest.length > 1) {
          rulePort = rest.slice(1);
        }
      }
    } else {
      const colonIdx = entry.lastIndexOf(':');
      if (colonIdx > 0 && entry.indexOf(':') === colonIdx) {
        const candidatePort = entry.slice(colonIdx + 1);
        if (/^\d+$/.test(candidatePort)) {
          ruleHost = entry.slice(0, colonIdx);
          rulePort = candidatePort;
        }
      }
    }

    if (rulePort && port && rulePort !== port) {
      continue;
    }

    const rawNormalizedRule = normalizeHostname(ruleHost);
    if (!rawNormalizedRule) continue;
    const normalizedRule =
      rawNormalizedRule.startsWith('*.') && !rawNormalizedRule.slice(2).includes('*')
        ? rawNormalizedRule.slice(1)
        : rawNormalizedRule;

    if (normalizedRule.includes('*')) {
      if (matchWildcardHost(targetHost, normalizedRule)) {
        return true;
      }
    } else if (normalizedRule.startsWith('.')) {
      const suffix = normalizedRule.slice(1);
      if (targetHost === suffix || targetHost.endsWith(normalizedRule)) {
        return true;
      }
    } else if (targetHost === normalizedRule || targetHost.endsWith(`.${normalizedRule}`)) {
      return true;
    }
  }
  return false;
}

function firstNonEmptyEnv(...values: Array<string | undefined>): string {
  for (const value of values) {
    if (value && value.trim()) return value.trim();
  }
  return '';
}

function hasAnyEnvProxy(env: NodeJS.ProcessEnv): boolean {
  return Boolean(
    firstNonEmptyEnv(
      env.HTTPS_PROXY,
      env.https_proxy,
      env.HTTP_PROXY,
      env.http_proxy,
      env.ALL_PROXY,
      env.all_proxy,
    ),
  );
}

function linkAbortController(
  reqSignal: AbortSignal | null | undefined,
  activeAbortControllers: Set<AbortController>,
): { connectAbort: AbortController; detachReqSignal: () => void } {
  const connectAbort = new AbortController();
  activeAbortControllers.add(connectAbort);
  const onReqAbort = () => connectAbort.abort(reqSignal?.reason);
  if (reqSignal) {
    if (reqSignal.aborted) onReqAbort();
    else reqSignal.addEventListener('abort', onReqAbort, { once: true });
  }
  return {
    connectAbort,
    detachReqSignal: () => reqSignal?.removeEventListener('abort', onReqAbort),
  };
}

function createTlsOverTunnel(
  tunneledSocket: net.Socket,
  cleanTargetHost: string,
  tlsOptions?: tls.ConnectionOptions,
): tls.TLSSocket {
  return tls.connect({
    socket: tunneledSocket,
    host: cleanTargetHost,
    ...(net.isIP(cleanTargetHost) === 0 ? { servername: cleanTargetHost } : undefined),
    ...tlsOptions,
  });
}

/**
 * Resolves the effective proxy URL for `targetUrl` using the live runtime proxy configuration
 * (`system`, `custom`, or `off`) and `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, and `NO_PROXY`
 * environment variables.
 * Supports `http:`, `https:`, `ws:`, and `wss:` target URLs.
 * Returns `null` when proxy mode is `off`, no proxy is configured, or the target host is excluded by bypass rules.
 */
export function resolveProxyUrlForTarget(
  targetUrl: string | URL,
  env: NodeJS.ProcessEnv = process.env,
  runtimeConfig?: RuntimeProxyConfig,
): string | null {
  let parsed: URL;
  try {
    parsed = targetUrl instanceof URL ? targetUrl : new URL(targetUrl);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== 'http:' &&
    parsed.protocol !== 'https:' &&
    parsed.protocol !== 'ws:' &&
    parsed.protocol !== 'wss:'
  ) {
    return null;
  }

  const effectiveConfig: RuntimeProxyConfig =
    runtimeConfig ?? (env === process.env ? activeRuntimeProxyConfig : { mode: 'system' });

  if (effectiveConfig.mode === 'off') {
    return null;
  }

  const isSecure = parsed.protocol === 'https:' || parsed.protocol === 'wss:';
  const effectivePort = parsed.port || (isSecure ? '443' : '80');

  if (effectiveConfig.mode === 'custom') {
    if (isNoProxyMatch(parsed.hostname, effectivePort, effectiveConfig.bypass ?? '')) {
      return null;
    }
    const validated = validateProxyUrl(effectiveConfig.proxyUrl ?? '');
    return validated.ok ? validated.normalizedUrl : null;
  }

  const noProxyRaw = env.NO_PROXY ?? env.no_proxy ?? '';
  if (isNoProxyMatch(parsed.hostname, effectivePort, noProxyRaw)) {
    return null;
  }

  const trimmedProxy = isSecure
    ? firstNonEmptyEnv(env.HTTPS_PROXY, env.https_proxy, env.ALL_PROXY, env.all_proxy)
    : firstNonEmptyEnv(env.HTTP_PROXY, env.http_proxy, env.ALL_PROXY, env.all_proxy);
  if (trimmedProxy) {
    let proxyParsed: URL;
    try {
      proxyParsed = new URL(trimmedProxy);
    } catch {
      return null;
    }
    if (proxyParsed.protocol !== 'http:' && proxyParsed.protocol !== 'https:') {
      return null;
    }
    return proxyParsed.toString();
  }

  if (hasAnyEnvProxy(env)) {
    return null;
  }

  const winInet = getCachedWindowsWinInetProxySettings(env);
  if (!winInet || !winInet.proxyEnable || !winInet.proxyServer) {
    return null;
  }
  const translatedOverride = translateWindowsProxyOverride(winInet.proxyOverride);
  if (translatedOverride && isNoProxyMatch(parsed.hostname, effectivePort, translatedOverride)) {
    return null;
  }
  return parseWindowsProxyServerForScheme(winInet.proxyServer, isSecure);
}

function buildProxyAuthHeader(proxyUrl: URL): string | null {
  if (!proxyUrl.username && !proxyUrl.password) return null;
  const user = decodeURIComponent(proxyUrl.username);
  const pass = decodeURIComponent(proxyUrl.password);
  return `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`;
}

function collectRequestHeaders(
  input: string | URL | Request,
  init?: RequestInit,
): Record<string, string> {
  const merged = new Headers();
  if (typeof Request !== 'undefined' && input instanceof Request) {
    input.headers.forEach((value, key) => {
      merged.set(key, value);
    });
  }
  if (init?.headers) {
    const initHeaders = new Headers(init.headers);
    initHeaders.forEach((value, key) => {
      merged.set(key, value);
    });
  }
  const out: Record<string, string> = {};
  merged.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

function incomingHeadersToWebHeaders(rawHeaders: http.IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        headers.append(key, item);
      }
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}

function incomingMessageToResponse(
  res: http.IncomingMessage,
  method: string,
  responseUrl: string,
  signal?: AbortSignal | null,
  onAbortCleanup?: (err: Error) => void,
): Response {
  const status = res.statusCode ?? 200;
  const headers = incomingHeadersToWebHeaders(res.headers);
  const hasNoBody =
    method.toUpperCase() === 'HEAD' || status === 204 || status === 205 || status === 304;
  let webRes: Response;
  if (hasNoBody) {
    res.resume();
    webRes = new Response(null, {
      status,
      statusText: res.statusMessage ?? '',
      headers,
    });
  } else {
    const body = Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>;
    if (signal) {
      const detachAbort = () => {
        signal.removeEventListener('abort', onStreamAbort);
        res.off('end', detachAbort);
        res.off('close', detachAbort);
        res.off('error', detachAbort);
      };
      const onStreamAbort = () => {
        detachAbort();
        const err = createAbortError(signal?.reason);
        res.destroy(err);
        onAbortCleanup?.(err);
      };
      if (signal.aborted) {
        onStreamAbort();
      } else if (!res.destroyed && !res.readableEnded) {
        signal.addEventListener('abort', onStreamAbort, { once: true });
        res.once('end', detachAbort);
        res.once('close', detachAbort);
        res.once('error', detachAbort);
      }
    }
    webRes = new Response(body, {
      status,
      statusText: res.statusMessage ?? '',
      headers,
    });
  }
  try {
    Object.defineProperty(webRes, 'url', { value: responseUrl, configurable: true });
  } catch {
    // Ignore if Response.url is non-configurable
  }
  return webRes;
}

class NonReplayableRedirectBodyError extends TypeError {
  readonly code = 'ERR_NON_REPLAYABLE_REDIRECT_BODY';
  readonly statusCode: number;

  constructor(statusCode: number) {
    super(
      `Cannot follow HTTP ${statusCode} redirect because the request body stream has already been consumed or locked.`,
    );
    this.name = 'NonReplayableRedirectBodyError';
    this.statusCode = statusCode;
  }
}

async function readReadableStreamToBuffer(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal | null,
): Promise<Buffer> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let abortReject: ((err: Error) => void) | null = null;
  const onAbort = () => {
    const err = createAbortError(signal?.reason);
    void reader.cancel(err).catch(() => undefined);
    abortReject?.(err);
  };
  const abortPromise = signal
    ? new Promise<never>((_resolve, reject) => {
        abortReject = reject;
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener('abort', onAbort, { once: true });
        }
      })
    : null;
  abortPromise?.catch(() => undefined);

  try {
    while (true) {
      if (signal?.aborted) {
        const err = createAbortError(signal.reason);
        void reader.cancel(err).catch(() => undefined);
        throw err;
      }
      const readPromise = reader.read();
      readPromise.catch(() => undefined);
      const result = abortPromise
        ? await Promise.race([readPromise, abortPromise])
        : await readPromise;
      if (result.done) break;
      if (result.value) {
        chunks.push(
          result.value instanceof Uint8Array
            ? result.value
            : new Uint8Array(result.value as ArrayBufferLike),
        );
      }
    }
    return Buffer.concat(chunks);
  } finally {
    signal?.removeEventListener('abort', onAbort);
    try {
      reader.releaseLock();
    } catch {
      // Ignore if stream is already errored/cancelled
    }
  }
}

async function resolveBodyBuffer(
  input: string | URL | Request,
  init?: RequestInit,
  signal?: AbortSignal | null,
): Promise<Buffer | null> {
  if (signal?.aborted) {
    throw createAbortError(signal.reason);
  }
  const body = init?.body ?? (typeof Request !== 'undefined' && input instanceof Request ? input.body : null);
  if (body == null) return null;
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  }

  if (typeof ReadableStream !== 'undefined' && body instanceof ReadableStream) {
    return readReadableStreamToBuffer(body, signal);
  }

  const res = new Response(body as ConstructorParameters<typeof Response>[0]);
  if (res.body) {
    return readReadableStreamToBuffer(res.body, signal);
  }
  if (!signal) {
    return Buffer.from(await res.arrayBuffer());
  }

  let onAbort: (() => void) | null = null;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(createAbortError(signal.reason));
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
  abortPromise.catch(() => undefined);
  const abPromise = res.arrayBuffer();
  abPromise.catch(() => undefined);
  try {
    return Buffer.from(await Promise.race([abPromise, abortPromise]));
  } finally {
    if (onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

function stripHostBrackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

async function openProxyConnectTunnel(params: {
  targetUrl: URL;
  proxyUrl: URL;
  signal?: AbortSignal | null;
  tlsOptions?: tls.ConnectionOptions;
  connectTimeoutMs?: number;
}): Promise<net.Socket> {
  const { targetUrl, proxyUrl, signal, tlsOptions } = params;
  const connectTimeoutMs = resolveTimeoutMs(
    params.connectTimeoutMs,
    DEFAULT_PROXY_CONNECT_TIMEOUT_MS,
  );
  if (signal?.aborted) {
    throw createAbortError(signal.reason);
  }

  const cleanProxyHost = stripHostBrackets(proxyUrl.hostname);
  const proxyAuth = buildProxyAuthHeader(proxyUrl);
  const proxyPort = proxyUrl.port
    ? Number(proxyUrl.port)
    : proxyUrl.protocol === 'https:'
      ? 443
      : 80;
  const isSecureTarget = targetUrl.protocol === 'https:' || targetUrl.protocol === 'wss:';
  const targetPort = targetUrl.port ? Number(targetUrl.port) : isSecureTarget ? 443 : 80;
  const connectAuthority = `${targetUrl.hostname}:${targetPort}`;
  const proxyEnvLabel = isSecureTarget ? 'HTTPS_PROXY' : 'HTTP_PROXY';
  const tunnelState: { error: Error | null } = { error: null };
  const onTunnelSocketError = (err: Error) => {
    if (!tunnelState.error) {
      tunnelState.error = err;
    }
  };

  const tunneledSocket = await new Promise<net.Socket>((resolveSocket, rejectSocket) => {
    const connectHeaders: Record<string, string> = {
      Host: connectAuthority,
    };
    if (proxyAuth) {
      connectHeaders['Proxy-Authorization'] = proxyAuth;
    }

    const transport = proxyUrl.protocol === 'https:' ? https : http;
    let connectSettled = false;
    const connectReq = transport.request({
      agent: false,
      host: cleanProxyHost,
      port: proxyPort,
      method: 'CONNECT',
      path: connectAuthority,
      headers: connectHeaders,
      ...(proxyUrl.protocol === 'https:' ? tlsOptions : undefined),
    });

    const connectTimer = setTimeout(() => {
      if (connectSettled) return;
      connectSettled = true;
      const err = new ProxyConnectError(
        redactProxyCredentials(
          `Proxy CONNECT to ${connectAuthority} via ${proxyUrl.hostname}:${proxyPort} timed out after ${connectTimeoutMs} ms. Check ${proxyEnvLabel} / NO_PROXY settings.`,
        ),
        { errorCode: 'ETIMEDOUT' },
      );
      connectReq.socket?.destroy(err);
      connectReq.destroy(err);
      cleanup();
      rejectSocket(err);
    }, connectTimeoutMs);
    connectTimer.unref?.();

    const onAbort = () => {
      if (connectSettled) return;
      connectSettled = true;
      const err = createAbortError(signal?.reason);
      connectReq.socket?.destroy(err);
      connectReq.destroy(err);
      cleanup();
      rejectSocket(err);
    };
    const cleanup = () => {
      clearTimeout(connectTimer);
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    connectReq.on('connect', (connectRes, socket, head) => {
      if (connectSettled) {
        socket.on('error', () => {});
        socket.destroy();
        return;
      }
      connectSettled = true;
      cleanup();
      if (connectRes.statusCode !== 200) {
        socket.on('error', () => {});
        socket.destroy();
        const hint =
          connectRes.statusCode === 407
            ? `Proxy authentication required — check ${proxyEnvLabel} credentials.`
            : `Check ${proxyEnvLabel} and NO_PROXY settings.`;
        rejectSocket(
          new ProxyConnectError(
            redactProxyCredentials(
              `Proxy CONNECT to ${connectAuthority} via ${proxyUrl.hostname}:${proxyPort} failed (HTTP ${connectRes.statusCode ?? 0}). ${hint}`,
            ),
            { statusCode: connectRes.statusCode ?? 0 },
          ),
        );
        return;
      }
      socket.on('error', onTunnelSocketError);
      if (head && head.length > 0) {
        socket.unshift(head);
      }
      resolveSocket(socket);
    });

    connectReq.on('error', (err) => {
      if (connectSettled) return;
      connectSettled = true;
      cleanup();
      const errCode = (err as NodeJS.ErrnoException).code;
      rejectSocket(
        new ProxyConnectError(
          redactProxyCredentials(
            `Proxy CONNECT via ${proxyUrl.hostname}:${proxyPort} failed: ${err.message}. Check ${proxyEnvLabel} / NO_PROXY settings.`,
          ),
          { errorCode: errCode },
        ),
      );
    });

    connectReq.end();
  });

  if (signal?.aborted) {
    tunneledSocket.destroy();
    throw createAbortError(signal?.reason);
  }
  if (tunnelState.error) {
    tunneledSocket.destroy();
    throw new Error(
      redactProxyCredentials(
        `Proxy CONNECT tunnel to ${connectAuthority} via ${proxyUrl.hostname}:${proxyPort} failed: ${tunnelState.error.message}. Check ${proxyEnvLabel} / NO_PROXY settings.`,
      ),
    );
  }
  if (tunneledSocket.destroyed) {
    throw new Error(
      redactProxyCredentials(
        `Proxy CONNECT tunnel to ${connectAuthority} via ${proxyUrl.hostname}:${proxyPort} closed before handshake. Check ${proxyEnvLabel} / NO_PROXY settings.`,
      ),
    );
  }

  return tunneledSocket;
}

const MAX_POOLED_PROXY_AGENTS = 32;
const PROXY_KEEP_ALIVE_MS = 15_000;
const PROXY_MAX_SOCKETS_PER_ORIGIN = 16;
const PROXY_MAX_FREE_SOCKETS_PER_ORIGIN = 6;
const PROXY_IDLE_SOCKET_TIMEOUT_MS = 45_000;

type ProxyClientRequestArgs = http.ClientRequestArgs & {
  [PROXY_REQUEST_SIGNAL]?: AbortSignal | null;
};

function getAgentBusySocketCount(agent: http.Agent): number {
  let count = 0;
  for (const list of Object.values(agent.sockets)) {
    if (Array.isArray(list)) {
      count += list.length;
    }
  }
  return count;
}

function getOrCreatePooledProxyAgent(
  pool: ProxyAgentPool,
  params: {
    proxyUrl: URL;
    targetUrl: URL;
    cleanTargetHost: string;
    tlsOptions?: tls.ConnectionOptions;
    connectTimeoutMs?: number;
  },
): PooledProxyAgent {
  const authKey =
    params.proxyUrl.username || params.proxyUrl.password
      ? `${params.proxyUrl.username}:${params.proxyUrl.password}`
      : '';
  const key = `${params.proxyUrl.origin}\0${authKey}\0${params.targetUrl.origin}`;
  const existing = pool.active.get(key);
  if (existing) {
    // Refresh LRU order
    pool.active.delete(key);
    pool.active.set(key, existing);
    return existing;
  }

  if (pool.active.size >= MAX_POOLED_PROXY_AGENTS) {
    let evictKey: string | undefined;
    for (const [candidateKey, candidateAgent] of pool.active) {
      if (candidateAgent.isIdleForEviction()) {
        evictKey = candidateKey;
        break;
      }
    }
    evictKey ??= pool.active.keys().next().value;
    if (evictKey !== undefined) {
      const victim = pool.active.get(evictKey);
      pool.active.delete(evictKey);
      if (victim) {
        if (victim.isIdleForEviction()) {
          try {
            victim.destroy();
          } catch {
            // Ignore cleanup errors
          }
        } else {
          victim.retire();
        }
      }
    }
  }

  const agent = new http.Agent({
    keepAlive: true,
    keepAliveMsecs: PROXY_KEEP_ALIVE_MS,
    maxSockets: PROXY_MAX_SOCKETS_PER_ORIGIN,
    maxFreeSockets: PROXY_MAX_FREE_SOCKETS_PER_ORIGIN,
    timeout: PROXY_IDLE_SOCKET_TIMEOUT_MS,
    scheduling: 'lifo',
  }) as PooledProxyAgent;

  const activeAbortControllers = new Set<AbortController>();
  const activeSockets = new Set<Duplex>();
  let pendingConnects = 0;
  let retiring = false;
  let destroyed = false;

  interface WaitingRequestEntry {
    req: http.ClientRequest;
    options: ProxyClientRequestArgs;
    reqSignal?: AbortSignal | null;
    detach: () => void;
  }
  const waitingRequests: WaitingRequestEntry[] = [];

  const customAgent = agent as unknown as {
    addRequest: (req: http.ClientRequest, options: ProxyClientRequestArgs) => void;
    createConnection: (
      options: ProxyClientRequestArgs,
      callback?: (err: Error | null, socket?: net.Socket) => void,
    ) => net.Socket | undefined;
  };
  const baseAddRequest = customAgent.addRequest.bind(agent);
  const baseDestroy = agent.destroy.bind(agent);

  const isIdle = () =>
    pendingConnects === 0 && getAgentBusySocketCount(agent) === 0 && waitingRequests.length === 0;
  const maybeDestroyRetiring = () => {
    if (retiring && !destroyed && isIdle()) {
      agent.destroy();
    }
  };
  const scheduleRetireCheck = () => {
    if (retiring && !destroyed) queueMicrotask(maybeDestroyRetiring);
  };

  agent.isIdleForEviction = isIdle;
  agent.retire = () => {
    if (destroyed || retiring) return;
    retiring = true;
    pool.retiring.add(agent);
    scheduleRetireCheck();
  };

  const drainWaitingRequests = () => {
    if (destroyed) return;
    while (
      waitingRequests.length > 0 &&
      pendingConnects + getAgentBusySocketCount(agent) < PROXY_MAX_SOCKETS_PER_ORIGIN
    ) {
      const next = waitingRequests.shift();
      if (!next) break;
      next.detach();
      if (next.req.destroyed || next.reqSignal?.aborted) {
        continue;
      }
      baseAddRequest(next.req, next.options);
    }
    scheduleRetireCheck();
  };

  agent.on('free', () => {
    drainWaitingRequests();
  });

  agent.destroy = () => {
    destroyed = true;
    pool.retiring.delete(agent);
    for (const ctrl of activeAbortControllers) {
      ctrl.abort();
    }
    activeAbortControllers.clear();
    for (const sock of activeSockets) {
      sock.destroy();
    }
    activeSockets.clear();
    const queued = waitingRequests.splice(0, waitingRequests.length);
    for (const entry of queued) {
      entry.detach();
      if (!entry.req.destroyed) {
        entry.req.destroy(createAbortError(entry.reqSignal?.reason));
      }
    }
    baseDestroy();
  };

  customAgent.addRequest = (req, options) => {
    const reqSignal = options?.[PROXY_REQUEST_SIGNAL];
    if (destroyed || retiring || reqSignal?.aborted) {
      req.destroy(createAbortError(reqSignal?.reason));
      return;
    }

    if (pendingConnects + getAgentBusySocketCount(agent) >= PROXY_MAX_SOCKETS_PER_ORIGIN) {
      const entry: WaitingRequestEntry = {
        req,
        options,
        reqSignal,
        detach: () => {},
      };
      const removeEntry = () => {
        const idx = waitingRequests.indexOf(entry);
        if (idx !== -1) {
          waitingRequests.splice(idx, 1);
        }
        entry.detach();
        scheduleRetireCheck();
      };
      const onReqAbort = () => {
        removeEntry();
        if (!req.destroyed) {
          req.destroy(createAbortError(reqSignal?.reason));
        }
      };
      entry.detach = () => {
        reqSignal?.removeEventListener('abort', onReqAbort);
        req.off('close', removeEntry);
        req.off('error', removeEntry);
      };
      reqSignal?.addEventListener('abort', onReqAbort, { once: true });
      req.once('close', removeEntry);
      req.once('error', removeEntry);
      waitingRequests.push(entry);
      return;
    }

    baseAddRequest(req, options);
  };

  // Override `createConnection` to establish a TLS-over-HTTP-CONNECT tunnel on demand.
  // Idle sockets are reused across subsequent requests to the same (proxy, target) origin.
  customAgent.createConnection = (reqOpts, callback) => {
    const reqSignal = reqOpts?.[PROXY_REQUEST_SIGNAL];
    if (destroyed || reqSignal?.aborted) {
      callback?.(createAbortError(reqSignal?.reason), undefined);
      return undefined;
    }

    const { connectAbort, detachReqSignal } = linkAbortController(reqSignal, activeAbortControllers);

    pendingConnects += 1;
    void openProxyConnectTunnel({
      targetUrl: params.targetUrl,
      proxyUrl: params.proxyUrl,
      signal: connectAbort.signal,
      tlsOptions: params.tlsOptions,
      connectTimeoutMs: params.connectTimeoutMs,
    }).then(
      (tunneledSocket) => {
        pendingConnects = Math.max(0, pendingConnects - 1);
        activeAbortControllers.delete(connectAbort);
        detachReqSignal();

        if (destroyed || connectAbort.signal.aborted || reqSignal?.aborted) {
          tunneledSocket.on('error', () => {});
          tunneledSocket.destroy();
          callback?.(createAbortError((reqSignal ?? connectAbort.signal)?.reason), undefined);
          drainWaitingRequests();
          return;
        }

        activeSockets.add(tunneledSocket);
        tunneledSocket.once('close', () => {
          activeSockets.delete(tunneledSocket);
        });

        const tlsSocket = createTlsOverTunnel(
          tunneledSocket,
          params.cleanTargetHost,
          params.tlsOptions,
        );
        activeSockets.add(tlsSocket);
        tlsSocket.on('error', () => {});
        tlsSocket.once('close', () => {
          activeSockets.delete(tlsSocket);
          if (!tunneledSocket.destroyed) {
            tunneledSocket.destroy();
          }
          drainWaitingRequests();
        });
        tlsSocket.on('free', () => {
          tlsSocket.unref?.();
        });
        tlsSocket.on('timeout', () => {
          tlsSocket.destroy();
        });
        callback?.(null, tlsSocket);
      },
      (err) => {
        pendingConnects = Math.max(0, pendingConnects - 1);
        activeAbortControllers.delete(connectAbort);
        detachReqSignal();
        callback?.(err instanceof Error ? err : new Error(String(err)), undefined);
        drainWaitingRequests();
      },
    );
    return undefined;
  };

  pool.active.set(key, agent);
  return agent;
}

function startTimeoutTimer(ms: number, onTimeout: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    timer = null;
    onTimeout();
  }, ms);
  timer.unref?.();
  return () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
}

async function sendSingleProxiedRequest(params: {
  targetUrl: URL;
  proxyUrl: URL;
  method: string;
  headers: Record<string, string>;
  body: Buffer | null;
  signal?: AbortSignal | null;
  tlsOptions?: tls.ConnectionOptions;
  agentPool?: ProxyAgentPool;
  connectTimeoutMs?: number;
  headersTimeoutMs?: number;
}): Promise<Response> {
  const { targetUrl, proxyUrl, method, headers, body, signal, tlsOptions, agentPool } = params;
  const connectTimeoutMs = resolveTimeoutMs(
    params.connectTimeoutMs,
    DEFAULT_PROXY_CONNECT_TIMEOUT_MS,
  );
  const headersTimeoutMs = resolveTimeoutMs(
    params.headersTimeoutMs,
    DEFAULT_PROXY_HEADERS_TIMEOUT_MS,
  );
  if (signal?.aborted) {
    throw createAbortError(signal.reason);
  }

  const cleanProxyHost = stripHostBrackets(proxyUrl.hostname);
  const cleanTargetHost = stripHostBrackets(targetUrl.hostname);
  const proxyAuth = buildProxyAuthHeader(proxyUrl);
  const proxyPort = proxyUrl.port
    ? Number(proxyUrl.port)
    : proxyUrl.protocol === 'https:'
      ? 443
      : 80;

  // Direct HTTP proxy forwarding (RFC 7230 §5.3.2) for http:// targets
  if (targetUrl.protocol === 'http:') {
    return await new Promise<Response>((resolvePromise, rejectPromise) => {
      const reqHeaders: Record<string, string> = {
        ...headers,
        host: targetUrl.host,
      };
      if (proxyAuth) {
        reqHeaders['proxy-authorization'] = proxyAuth;
      }
      if (body && !('content-length' in reqHeaders)) {
        reqHeaders['content-length'] = String(body.byteLength);
      }

      const transport = proxyUrl.protocol === 'https:' ? https : http;
      let settled = false;
      const req = transport.request(
        {
          agent: false,
          host: cleanProxyHost,
          port: proxyPort,
          method,
          path: targetUrl.toString(),
          headers: reqHeaders,
          ...(proxyUrl.protocol === 'https:' ? tlsOptions : undefined),
        },
        (res) => {
          if (settled) {
            res.destroy();
            return;
          }
          settled = true;
          cleanup();
          resolvePromise(
            incomingMessageToResponse(res, method, targetUrl.toString(), signal, (err) => {
              req.destroy(err);
            }),
          );
        },
      );

      const failTimeout = (msg: string) => {
        if (settled) return;
        settled = true;
        const err = new ProxyConnectError(redactProxyCredentials(msg), { errorCode: 'ETIMEDOUT' });
        req.socket?.destroy(err);
        req.destroy(err);
        cleanup();
        rejectPromise(err);
      };
      const clearConnectTimer = startTimeoutTimer(connectTimeoutMs, () =>
        failTimeout(
          `Proxy connection to ${proxyUrl.hostname}:${proxyPort} timed out after ${connectTimeoutMs} ms. Check HTTP_PROXY / NO_PROXY settings.`,
        ),
      );
      const clearHeadersTimer = startTimeoutTimer(headersTimeoutMs, () =>
        failTimeout(
          `Proxy response headers via ${proxyUrl.hostname}:${proxyPort} timed out after ${headersTimeoutMs} ms. Check HTTP_PROXY / NO_PROXY settings.`,
        ),
      );

      req.on('socket', (sock) => {
        if (proxyUrl.protocol === 'https:') {
          if ((sock as tls.TLSSocket).authorized || !sock.connecting) {
            clearConnectTimer();
          } else {
            sock.once('secureConnect', clearConnectTimer);
          }
        } else if (!sock.connecting) {
          clearConnectTimer();
        } else {
          sock.once('connect', clearConnectTimer);
        }
      });

      const onAbort = () => {
        if (settled) return;
        settled = true;
        const err = createAbortError(signal?.reason);
        req.socket?.destroy(err);
        req.destroy(err);
        cleanup();
        rejectPromise(err);
      };
      const cleanup = () => {
        clearConnectTimer();
        clearHeadersTimer();
        signal?.removeEventListener('abort', onAbort);
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      req.on('error', (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        const errCode = (err as NodeJS.ErrnoException).code;
        rejectPromise(
          new ProxyConnectError(
            redactProxyCredentials(
              `Proxy request via ${proxyUrl.hostname}:${proxyPort} failed: ${err.message}. Check HTTP_PROXY / NO_PROXY settings.`,
            ),
            { errorCode: errCode },
          ),
        );
      });

      if (body) {
        req.write(body);
      }
      req.end();
    });
  }

  // HTTPS target: reuse pooled keep-alive TLS-over-CONNECT tunnel when available,
  // eliminating per-request +150-400ms proxy CONNECT + TLS handshake overhead.
  const targetPort = targetUrl.port ? Number(targetUrl.port) : 443;
  const pooledAgent = agentPool
    ? getOrCreatePooledProxyAgent(agentPool, {
        proxyUrl,
        targetUrl,
        cleanTargetHost,
        tlsOptions,
        connectTimeoutMs,
      })
    : null;

  if (pooledAgent) {
    return await new Promise<Response>((resolvePromise, rejectPromise) => {
      const reqHeaders: Record<string, string> = {
        ...headers,
        host: targetUrl.host,
      };
      if (body && !('content-length' in reqHeaders)) {
        reqHeaders['content-length'] = String(body.byteLength);
      }

      const requestAbort = new AbortController();
      let settled = false;
      const reqOptions: ProxyClientRequestArgs = {
        agent: pooledAgent,
        host: cleanTargetHost,
        port: targetPort,
        method,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        headers: reqHeaders,
        [PROXY_REQUEST_SIGNAL]: requestAbort.signal,
      };

      const req = http.request(reqOptions, (res) => {
        if (settled) {
          res.destroy();
          return;
        }
        settled = true;
        cleanup();
        resolvePromise(
          incomingMessageToResponse(res, method, targetUrl.toString(), signal, (err) => {
            requestAbort.abort(err);
            req.destroy(err);
          }),
        );
      });

      const clearHeadersTimer = startTimeoutTimer(headersTimeoutMs, () => {
        if (settled) return;
        settled = true;
        const err = new ProxyConnectError(
          redactProxyCredentials(
            `Proxy response headers via ${proxyUrl.hostname}:${proxyPort} timed out after ${headersTimeoutMs} ms. Check HTTPS_PROXY / NO_PROXY settings.`,
          ),
          { errorCode: 'ETIMEDOUT' },
        );
        requestAbort.abort(err);
        req.socket?.destroy(err);
        req.destroy(err);
        cleanup();
        rejectPromise(err);
      });

      req.on('socket', (sock) => {
        sock.ref?.();
      });

      const onAbort = () => {
        if (settled) return;
        settled = true;
        const err = createAbortError(signal?.reason);
        requestAbort.abort(err);
        req.socket?.destroy(err);
        req.destroy(err);
        cleanup();
        rejectPromise(err);
      };
      const cleanup = () => {
        clearHeadersTimer();
        signal?.removeEventListener('abort', onAbort);
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      req.on('error', (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (err instanceof ProxyConnectError) {
          rejectPromise(err);
          return;
        }
        const safeErr =
          err instanceof Error && err.name === 'AbortError'
            ? err
            : new ProxyConnectError(
                redactProxyCredentials(err instanceof Error ? err.message : String(err)),
                { errorCode: (err as NodeJS.ErrnoException)?.code },
              );
        rejectPromise(safeErr);
      });

      if (body) {
        req.write(body);
      }
      req.end();
    });
  }

  const tunneledSocket = await openProxyConnectTunnel({
    targetUrl,
    proxyUrl,
    signal,
    tlsOptions,
    connectTimeoutMs,
  });

  return await new Promise<Response>((resolvePromise, rejectPromise) => {
    const reqHeaders: Record<string, string> = {
      ...headers,
      host: targetUrl.host,
      connection: 'close',
    };
    if (body && !('content-length' in reqHeaders)) {
      reqHeaders['content-length'] = String(body.byteLength);
    }

    let createdTlsSocket: tls.TLSSocket | null = null;
    const tunnelAgent = new http.Agent({ keepAlive: false });
    tunnelAgent.createConnection = () => {
      createdTlsSocket = createTlsOverTunnel(tunneledSocket, cleanTargetHost, tlsOptions);
      createdTlsSocket.on('error', () => {});
      return createdTlsSocket;
    };

    let settled = false;
    const req = http.request(
      {
        agent: tunnelAgent,
        host: cleanTargetHost,
        port: targetPort,
        method,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        headers: reqHeaders,
      },
      (res) => {
        if (settled) {
          res.destroy();
          return;
        }
        settled = true;
        cleanup();
        resolvePromise(
          incomingMessageToResponse(res, method, targetUrl.toString(), signal, (err) => {
            req.destroy(err);
            createdTlsSocket?.destroy(err);
            tunneledSocket.destroy(err);
          }),
        );
      },
    );

    const clearHeadersTimer = startTimeoutTimer(headersTimeoutMs, () => {
      if (settled) return;
      settled = true;
      const err = new ProxyConnectError(
        redactProxyCredentials(
          `Proxy response headers via ${proxyUrl.hostname}:${proxyPort} timed out after ${headersTimeoutMs} ms. Check HTTPS_PROXY / NO_PROXY settings.`,
        ),
        { errorCode: 'ETIMEDOUT' },
      );
      req.destroy(err);
      createdTlsSocket?.destroy(err);
      tunneledSocket.destroy(err);
      cleanup();
      rejectPromise(err);
    });

    const onAbort = () => {
      if (settled) return;
      settled = true;
      const err = createAbortError(signal?.reason);
      req.destroy(err);
      createdTlsSocket?.destroy(err);
      tunneledSocket.destroy(err);
      cleanup();
      rejectPromise(err);
    };
    const cleanup = () => {
      clearHeadersTimer();
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      createdTlsSocket?.destroy();
      tunneledSocket.destroy();
      rejectPromise(err);
    });

    if (body) {
      req.write(body);
    }
    req.end();
  });
}

interface CreateProxyAwareFetchOptions {
  env?: NodeJS.ProcessEnv;
  baseFetch?: typeof fetch;
  /** Optional TLS options (e.g. custom CA) used when tunneling HTTPS requests through a proxy. */
  tlsOptions?: tls.ConnectionOptions;
  /** Optional runtime proxy config override (defaults to live runtime proxy config when `env` is omitted). */
  runtimeConfig?: RuntimeProxyConfig | (() => RuntimeProxyConfig);
  /** Optional timeout (ms) for establishing proxy connections and CONNECT tunnels. */
  connectTimeoutMs?: number;
  /** Optional timeout (ms) for receiving initial HTTP response headers via proxy. */
  headersTimeoutMs?: number;
}

/**
 * Creates a `fetch`-compatible function that honors the live runtime proxy configuration
 * (`system`, `custom`, or `off`) and `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, and `NO_PROXY`
 * environment variables, falling back to `baseFetch` (default `globalThis.fetch`) for direct requests.
 */
export function createProxyAwareFetch(
  options: CreateProxyAwareFetchOptions = {},
): typeof fetch {
  const baseFetch = options.baseFetch ?? fetch;
  const proxyAgentPool: ProxyAgentPool = { active: new Map(), retiring: new Set() };
  registerProxyAgentPool(proxyAgentPool);

  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const env = options.env ?? process.env;
    const effectiveConfig: RuntimeProxyConfig =
      typeof options.runtimeConfig === 'function'
        ? options.runtimeConfig()
        : options.runtimeConfig ??
          (options.env ? { mode: 'system' } : activeRuntimeProxyConfig);

    if (effectiveConfig.mode === 'off') {
      return baseFetch(input, init);
    }

    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const redirectMode = init?.redirect ?? (typeof Request !== 'undefined' && input instanceof Request ? input.redirect : 'follow');
    const signal = init?.signal ?? (typeof Request !== 'undefined' && input instanceof Request ? input.signal : undefined);

    const hasPotentialProxy =
      effectiveConfig.mode === 'custom'
        ? Boolean(effectiveConfig.proxyUrl && effectiveConfig.proxyUrl.trim())
        : hasAnyEnvProxy(env) || (await hasActiveWindowsWinInetProxy(env));
    if (!hasPotentialProxy) {
      return baseFetch(input, init);
    }
    const initialProxy = resolveProxyUrlForTarget(rawUrl, env, effectiveConfig);
    if (!initialProxy && redirectMode !== 'follow') {
      return baseFetch(input, init);
    }

    let currentUrl = new URL(rawUrl);
    let currentMethod = (
      init?.method ??
      (typeof Request !== 'undefined' && input instanceof Request ? input.method : 'GET')
    ).toUpperCase();
    const currentHeaders = collectRequestHeaders(input, init);
    let currentBody: Buffer | null = null;
    let bodyResolved = false;
    let startHop = 0;

    const applyRedirect = (status: number, location: string): void => {
      const nextUrl = new URL(location, currentUrl);
      if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
        throw new Error(`Disallowed redirect scheme: ${nextUrl.protocol}`);
      }
      if (currentUrl.protocol === 'https:' && nextUrl.protocol !== 'https:') {
        throw new Error('Disallowed HTTPS to HTTP redirect downgrade');
      }
      if (nextUrl.origin !== currentUrl.origin) {
        delete currentHeaders.authorization;
        delete currentHeaders.cookie;
      }
      if (status === 303 || ((status === 301 || status === 302) && currentMethod === 'POST')) {
        currentMethod = 'GET';
        currentBody = null;
        bodyResolved = true;
        delete currentHeaders['content-length'];
        delete currentHeaders['content-type'];
      }
      currentUrl = nextUrl;
    };

    if (!initialProxy) {
      // Fast-path bypassed NO_PROXY requests directly through baseFetch with redirect: 'manual'
      // so streaming bodies are not buffered in memory unless a body-preserving redirect occurs.
      const firstHopInit: RequestInit = init
        ? { ...init, redirect: 'manual' }
        : { redirect: 'manual' };
      const firstResponse = await baseFetch(input, firstHopInit);
      if (!REDIRECT_STATUSES.has(firstResponse.status)) {
        return firstResponse;
      }
      const location = firstResponse.headers.get('location');
      if (!location) {
        return firstResponse;
      }
      await firstResponse.body?.cancel().catch(() => undefined);
      applyRedirect(firstResponse.status, location);
      if (!bodyResolved) {
        const replayBody =
          init?.body !== undefined
            ? init.body
            : typeof Request !== 'undefined' && input instanceof Request
              ? input.body
              : null;
        const requestBodyUsed =
          init?.body === undefined &&
          typeof Request !== 'undefined' &&
          input instanceof Request &&
          input.body !== null &&
          input.bodyUsed;
        if (
          requestBodyUsed ||
          (typeof ReadableStream !== 'undefined' &&
            replayBody instanceof ReadableStream &&
            (replayBody.locked || Readable.isDisturbed(replayBody as unknown as NodeJS.ReadableStream)))
        ) {
          throw new NonReplayableRedirectBodyError(firstResponse.status);
        }
      }
      startHop = 1;
    }

    if (!bodyResolved) {
      currentBody = await resolveBodyBuffer(input, init, signal);
      bodyResolved = true;
    }

    for (let hop = startHop; hop <= MAX_FOLLOW_REDIRECTS; hop += 1) {
      const proxyStr = resolveProxyUrlForTarget(currentUrl, env, effectiveConfig);
      const response = proxyStr
        ? await sendSingleProxiedRequest({
            targetUrl: currentUrl,
            proxyUrl: new URL(proxyStr),
            method: currentMethod,
            headers: currentHeaders,
            body: currentBody,
            signal,
            tlsOptions: options.tlsOptions,
            agentPool: proxyAgentPool,
            connectTimeoutMs: options.connectTimeoutMs,
            headersTimeoutMs: options.headersTimeoutMs,
          })
        : await baseFetch(currentUrl.toString(), {
            method: currentMethod,
            headers: currentHeaders,
            body: currentBody ? new Uint8Array(currentBody) : undefined,
            redirect: 'manual',
            signal,
          });

      if (redirectMode !== 'follow' || !REDIRECT_STATUSES.has(response.status)) {
        return response;
      }

      const location = response.headers.get('location');
      if (!location) {
        return response;
      }
      await response.body?.cancel().catch(() => undefined);
      applyRedirect(response.status, location);
    }

    throw new Error('Too many redirects while fetching through proxy');
  }) as typeof fetch;
}

/** Default proxy-aware fetch reading `process.env` dynamically on each request. */
export const proxyFetch: typeof fetch = createProxyAwareFetch();

interface CreateProxyWebSocketOptions {
  env?: NodeJS.ProcessEnv;
  /** Optional TLS options (e.g. custom CA) used when tunneling `wss:` connections through a proxy. */
  tlsOptions?: tls.ConnectionOptions;
  /** Optional `ws` client options forwarded to `new WebSocket(url, options)`. */
  wsOptions?: ClientOptions;
  /** Optional runtime proxy config override. */
  runtimeConfig?: RuntimeProxyConfig;
  /** Optional timeout (ms) for establishing proxy CONNECT tunnels. */
  connectTimeoutMs?: number;
  /** Optional timeout (ms) for receiving initial WebSocket upgrade headers via proxy. */
  headersTimeoutMs?: number;
}

/**
 * Constructs an `http.Agent` that establishes an HTTP `CONNECT` tunnel (with `Proxy-Authorization`
 * when configured) for `ws:` and `wss:` WebSocket connections.
 * Returns `undefined` when no proxy is configured, proxy mode is `off`, or `NO_PROXY` matches the target host,
 * allowing `ws` to dial directly.
 */
export function createProxyWebSocketAgent(
  targetUrl: string | URL,
  options: Omit<CreateProxyWebSocketOptions, 'wsOptions'> = {},
): http.Agent | undefined {
  const env = options.env ?? process.env;
  const effectiveConfig =
    options.runtimeConfig ?? (options.env ? { mode: 'system' as const } : activeRuntimeProxyConfig);
  const proxyStr = resolveProxyUrlForTarget(targetUrl, env, effectiveConfig);
  if (!proxyStr) {
    return undefined;
  }

  let parsedTarget: URL;
  let parsedProxy: URL;
  try {
    parsedTarget = targetUrl instanceof URL ? targetUrl : new URL(targetUrl);
    parsedProxy = new URL(proxyStr);
  } catch {
    return undefined;
  }

  const cleanTargetHost = stripHostBrackets(parsedTarget.hostname);
  const isSecureTarget = parsedTarget.protocol === 'wss:' || parsedTarget.protocol === 'https:';
  const connectTimeoutMs = resolveTimeoutMs(
    options.connectTimeoutMs,
    DEFAULT_PROXY_CONNECT_TIMEOUT_MS,
  );
  const headersTimeoutMs = resolveTimeoutMs(
    options.headersTimeoutMs,
    DEFAULT_PROXY_HEADERS_TIMEOUT_MS,
  );
  const proxyPort = parsedProxy.port
    ? Number(parsedProxy.port)
    : parsedProxy.protocol === 'https:'
      ? 443
      : 80;
  const activeAbortControllers = new Set<AbortController>();
  const activeSockets = new Set<Duplex>();
  const activeHeadersTimers = new Set<ReturnType<typeof setTimeout>>();
  let destroyed = false;

  const agent: http.Agent = isSecureTarget
    ? new https.Agent({ keepAlive: false })
    : new http.Agent({ keepAlive: false });
  const baseDestroy = agent.destroy.bind(agent);

  agent.destroy = () => {
    destroyed = true;
    for (const timer of activeHeadersTimers) {
      clearTimeout(timer);
    }
    activeHeadersTimers.clear();
    for (const ctrl of activeAbortControllers) {
      ctrl.abort();
    }
    activeAbortControllers.clear();
    for (const sock of activeSockets) {
      sock.destroy();
    }
    activeSockets.clear();
    baseDestroy();
  };

  type AgentCreateConnectionCallback = (err: Error | null, socket?: Duplex) => void;
  const wsCustomAgent = agent as unknown as {
    addRequest: (req: http.ClientRequest, opts: ProxyClientRequestArgs) => void;
    createConnection: (
      _opts: ProxyClientRequestArgs,
      callback: AgentCreateConnectionCallback,
    ) => void;
  };
  const baseAddRequest = wsCustomAgent.addRequest.bind(agent);

  wsCustomAgent.addRequest = (req, opts) => {
    if (destroyed) {
      req.destroy(createAbortError());
      return;
    }

    const reqAbort = new AbortController();
    let headersTimer: ReturnType<typeof setTimeout> | null = null;
    const clearHeadersTimer = () => {
      if (headersTimer) {
        clearTimeout(headersTimer);
        activeHeadersTimers.delete(headersTimer);
        headersTimer = null;
      }
      req.off('upgrade', clearHeadersTimer);
      req.off('response', clearHeadersTimer);
      req.off('close', clearHeadersTimer);
      req.off('error', clearHeadersTimer);
    };

    headersTimer = setTimeout(() => {
      clearHeadersTimer();
      const err = new ProxyConnectError(
        redactProxyCredentials(
          `Proxy WebSocket upgrade via ${parsedProxy.hostname}:${proxyPort} timed out after ${headersTimeoutMs} ms. Check ${isSecureTarget ? 'HTTPS_PROXY' : 'HTTP_PROXY'} / NO_PROXY settings.`,
        ),
        { errorCode: 'ETIMEDOUT' },
      );
      reqAbort.abort(err);
      req.socket?.destroy(err);
      req.destroy(err);
    }, headersTimeoutMs);
    headersTimer.unref?.();
    activeHeadersTimers.add(headersTimer);

    req.once('upgrade', clearHeadersTimer);
    req.once('response', clearHeadersTimer);
    req.once('close', clearHeadersTimer);
    req.once('error', clearHeadersTimer);

    baseAddRequest(req, {
      ...opts,
      [PROXY_REQUEST_SIGNAL]: reqAbort.signal,
    });
  };

  wsCustomAgent.createConnection = (reqOpts, callback) => {
    const reqSignal = reqOpts?.[PROXY_REQUEST_SIGNAL];
    if (destroyed || reqSignal?.aborted) {
      callback(createAbortError(reqSignal?.reason));
      return;
    }

    const { connectAbort, detachReqSignal } = linkAbortController(reqSignal, activeAbortControllers);

    void openProxyConnectTunnel({
      targetUrl: parsedTarget,
      proxyUrl: parsedProxy,
      signal: connectAbort.signal,
      tlsOptions: options.tlsOptions,
      connectTimeoutMs,
    }).then(
      (tunneledSocket) => {
        activeAbortControllers.delete(connectAbort);
        detachReqSignal();
        if (destroyed || connectAbort.signal.aborted || reqSignal?.aborted) {
          tunneledSocket.destroy();
          callback(createAbortError((reqSignal ?? connectAbort.signal)?.reason));
          return;
        }

        activeSockets.add(tunneledSocket);
        tunneledSocket.once('close', () => {
          activeSockets.delete(tunneledSocket);
        });

        if (isSecureTarget) {
          const tlsSocket = createTlsOverTunnel(
            tunneledSocket,
            cleanTargetHost,
            options.tlsOptions,
          );
          activeSockets.add(tlsSocket);
          const destroyTunnel = () => {
            if (!tunneledSocket.destroyed) tunneledSocket.destroy();
          };
          const destroyTls = () => {
            if (!tlsSocket.destroyed) tlsSocket.destroy();
          };
          tlsSocket.on('error', destroyTunnel);
          tlsSocket.once('close', () => {
            activeSockets.delete(tlsSocket);
            destroyTunnel();
          });
          tunneledSocket.once('error', destroyTls);
          tunneledSocket.once('close', destroyTls);
          callback(null, tlsSocket);
          return;
        }

        callback(null, tunneledSocket);
      },
      (err) => {
        activeAbortControllers.delete(connectAbort);
        detachReqSignal();
        callback(err instanceof Error ? err : new Error(String(err)));
      },
    );
  };

  return agent;
}

/**
 * Creates a `ws` `WebSocket` that automatically tunnels through `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY`
 * via HTTP `CONNECT` when configured and not excluded by `NO_PROXY`, dialing directly otherwise.
 */
export function createProxyAwareWebSocket(
  targetUrl: string | URL,
  options: CreateProxyWebSocketOptions = {},
): WebSocket {
  const agent = createProxyWebSocketAgent(targetUrl, {
    env: options.env,
    tlsOptions: options.tlsOptions,
    runtimeConfig: options.runtimeConfig,
    connectTimeoutMs: options.connectTimeoutMs,
    headersTimeoutMs: options.headersTimeoutMs,
  });
  if (!agent) {
    return options.wsOptions ? new WebSocket(targetUrl, options.wsOptions) : new WebSocket(targetUrl);
  }
  const ws = new WebSocket(targetUrl, {
    ...options.wsOptions,
    agent,
  });
  ws.once('close', () => {
    agent.destroy();
  });
  return ws;
}

const UNREACHABLE_ERROR_CODES = new Set([
  'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNRESET', 'EPIPE',
]);

function extractErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') return undefined;
  if (err instanceof ProxyConnectError && err.errorCode) return err.errorCode;
  const direct = (err as NodeJS.ErrnoException).code;
  if (typeof direct === 'string' && direct) return direct;
  const cause = (err as { cause?: unknown }).cause;
  if (cause && typeof cause === 'object') {
    const causeCode = (cause as NodeJS.ErrnoException).code;
    if (typeof causeCode === 'string' && causeCode) return causeCode;
  }
  return undefined;
}

function classifyProxyTestError(
  err: unknown,
  timedOut: boolean,
): { category: ProxyTestErrorCategory; statusCode?: number; message: string; detail: string } {
  const safeDetail = redactProxyCredentials(err instanceof Error ? err.message : String(err));
  const statusCode = err instanceof ProxyConnectError ? err.statusCode : undefined;
  const errCode = extractErrorCode(err);

  if (statusCode === 407 || /\bHTTP 407\b/i.test(safeDetail)) {
    return {
      category: 'auth_failed',
      statusCode: 407,
      message: 'Proxy requires authentication (HTTP 407). Check the username and password.',
      detail: safeDetail,
    };
  }
  if (
    timedOut ||
    (err instanceof Error && err.name === 'AbortError') ||
    errCode === 'ETIMEDOUT' ||
    errCode === 'UND_ERR_CONNECT_TIMEOUT' ||
    /\btimed?\s*out\b/i.test(safeDetail)
  ) {
    return {
      category: 'timeout',
      message: 'Proxy connection timed out. Verify the proxy host, port, and network reachability.',
      detail: safeDetail,
    };
  }
  if (
    (errCode && UNREACHABLE_ERROR_CODES.has(errCode)) ||
    /\b(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ECONNRESET)\b/i.test(safeDetail)
  ) {
    return {
      category: 'unreachable',
      message: 'Could not reach the proxy server. Check the hostname, port, and firewall rules.',
      detail: safeDetail,
    };
  }
  if (typeof statusCode === 'number' && statusCode > 0) {
    return { category: 'proxy_error', statusCode, message: `Proxy rejected the connection (HTTP ${statusCode}).`, detail: safeDetail };
  }
  return { category: 'proxy_error', message: 'Proxy connection test failed.', detail: safeDetail };
}

export interface TestProxyConnectionOptions {
  mode: RuntimeProxyMode;
  proxyUrl?: string;
  bypass?: string;
  targetUrl?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  tlsOptions?: tls.ConnectionOptions;
  baseFetch?: typeof fetch;
}

/**
 * Tests a draft or active proxy configuration with a bounded timeout (default 8s)
 * without mutating runtime proxy settings or polluting keep-alive agent pools.
 */
export async function testProxyConnection(
  options: TestProxyConnectionOptions,
): Promise<ProxyConnectionTestResult> {
  const startedAt = Date.now();
  const mode: RuntimeProxyMode =
    options.mode === 'custom' || options.mode === 'off' || options.mode === 'system'
      ? options.mode
      : 'system';
  const timeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.min(PROXY_TEST_TIMEOUT_MS, Math.round(options.timeoutMs))
      : PROXY_TEST_TIMEOUT_MS;
  const targetUrlStr = options.targetUrl?.trim() || DEFAULT_PROXY_TEST_TARGET_URL;

  const latency = () => Math.max(1, Date.now() - startedAt);
  const makeResult = (
    ok: boolean,
    usedProxy: boolean,
    extra: Partial<ProxyConnectionTestResult> = {},
  ): ProxyConnectionTestResult => ({ ok, mode, usedProxy, latencyMs: latency(), ...extra });

  let parsedTarget: URL;
  try {
    parsedTarget = new URL(targetUrlStr);
    if (parsedTarget.protocol !== 'http:' && parsedTarget.protocol !== 'https:') {
      throw new Error('Target URL must use http:// or https://');
    }
  } catch {
    return makeResult(false, false, {
      latencyMs: Date.now() - startedAt,
      category: 'invalid_url',
      message: 'Invalid test target URL.',
    });
  }

  let effectiveProxyUrl: URL | null = null;
  let proxyHost: string | null = null;

  if (mode === 'custom') {
    const validated = validateProxyUrl(options.proxyUrl ?? '');
    if (!validated.ok) {
      return makeResult(false, false, {
        latencyMs: Date.now() - startedAt,
        category: validated.category,
        message: validated.message,
      });
    }
    effectiveProxyUrl = validated.parsed;
    proxyHost = validated.proxyHost;
  } else if (mode === 'system') {
    const env = options.env ?? process.env;
    if (!hasAnyEnvProxy(env)) await ensureWindowsWinInetProxySettings(env);
    const resolved = resolveProxyUrlForTarget(parsedTarget, env, { mode: 'system' });
    if (resolved) {
      const validated = validateProxyUrl(resolved);
      if (validated.ok) {
        effectiveProxyUrl = validated.parsed;
        proxyHost = validated.proxyHost;
      }
    }
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`Proxy connection test timed out after ${timeoutMs} ms`));
  }, timeoutMs);
  timer.unref?.();

  try {
    if (effectiveProxyUrl) {
      if (parsedTarget.protocol === 'https:') {
        const socket = await openProxyConnectTunnel({
          targetUrl: parsedTarget,
          proxyUrl: effectiveProxyUrl,
          signal: controller.signal,
          tlsOptions: options.tlsOptions,
          connectTimeoutMs: timeoutMs,
        });
        socket.destroy();
        return makeResult(true, true, { proxyHost });
      }

      const response = await sendSingleProxiedRequest({
        targetUrl: parsedTarget,
        proxyUrl: effectiveProxyUrl,
        method: 'HEAD',
        headers: {},
        body: null,
        signal: controller.signal,
        tlsOptions: options.tlsOptions,
        connectTimeoutMs: timeoutMs,
        headersTimeoutMs: timeoutMs,
      });
      await response.body?.cancel().catch(() => undefined);

      if (response.status === 407) {
        return makeResult(false, true, {
          proxyHost,
          statusCode: 407,
          category: 'auth_failed',
          message: 'Proxy requires authentication (HTTP 407). Check the username and password.',
        });
      }
      if (response.status >= 500) {
        return makeResult(false, true, {
          proxyHost,
          statusCode: response.status,
          category: 'proxy_error',
          message: `Proxy returned HTTP ${response.status}.`,
        });
      }
      return makeResult(true, true, { proxyHost, statusCode: response.status });
    }

    const directFetch = options.baseFetch ?? fetch;
    const response = await directFetch(parsedTarget.toString(), {
      method: 'HEAD',
      redirect: 'manual',
      signal: controller.signal,
    });
    await response.body?.cancel().catch(() => undefined);
    return makeResult(true, false, { proxyHost: null, statusCode: response.status });
  } catch (err) {
    const classified = classifyProxyTestError(err, timedOut);
    return makeResult(false, Boolean(effectiveProxyUrl), {
      proxyHost,
      ...(classified.statusCode !== undefined ? { statusCode: classified.statusCode } : {}),
      category: classified.category,
      message: classified.message,
      detail: classified.detail,
    });
  } finally {
    clearTimeout(timer);
  }
}
