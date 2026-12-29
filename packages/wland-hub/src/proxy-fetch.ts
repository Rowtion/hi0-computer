import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { Readable, type Duplex } from 'node:stream';
import tls from 'node:tls';
import WebSocket, { type ClientOptions } from 'ws';

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_FOLLOW_REDIRECTS = 20;

function normalizeHostname(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Returns true if `hostname` (and optional `port`) matches a `NO_PROXY` / `no_proxy` rule list.
 * Supports `*`, exact hostnames, leading-dot suffixes (`.example.com`), domain suffixes
 * (`example.com` matching `sub.example.com`), and optional `:port` qualifiers.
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

    const normalizedRule = normalizeHostname(ruleHost);
    if (!normalizedRule) continue;

    if (normalizedRule.startsWith('.')) {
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
    if (value && value.trim()) {
      return value.trim();
    }
  }
  return '';
}

/**
 * Resolves the effective proxy URL for `targetUrl` from `HTTP_PROXY`, `HTTPS_PROXY`,
 * `ALL_PROXY`, and `NO_PROXY` (supporting both uppercase and lowercase variants).
 * Supports `http:`, `https:`, `ws:`, and `wss:` target URLs.
 * Returns `null` when no proxy is configured or when the target host is excluded by `NO_PROXY`.
 */
export function resolveProxyUrlForTarget(
  targetUrl: string | URL,
  env: NodeJS.ProcessEnv = process.env,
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

  const isSecure = parsed.protocol === 'https:' || parsed.protocol === 'wss:';
  const effectivePort = parsed.port || (isSecure ? '443' : '80');
  const noProxyRaw = env.NO_PROXY ?? env.no_proxy ?? '';
  if (isNoProxyMatch(parsed.hostname, effectivePort, noProxyRaw)) {
    return null;
  }

  const trimmedProxy = isSecure
    ? firstNonEmptyEnv(env.HTTPS_PROXY, env.https_proxy, env.ALL_PROXY, env.all_proxy)
    : firstNonEmptyEnv(env.HTTP_PROXY, env.http_proxy, env.ALL_PROXY, env.all_proxy);
  if (!trimmedProxy) return null;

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
        const err = createAbortError(signal);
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

async function resolveBodyBuffer(
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Buffer | null> {
  const body = init?.body ?? (typeof Request !== 'undefined' && input instanceof Request ? input.body : null);
  if (body == null) return null;
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  }
  const res = new Response(body as ConstructorParameters<typeof Response>[0]);
  const ab = await res.arrayBuffer();
  return Buffer.from(ab);
}

function createAbortError(signal?: AbortSignal | null): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  const err = new Error(
    typeof signal?.reason === 'string' && signal.reason ? signal.reason : 'The operation was aborted',
  );
  err.name = 'AbortError';
  return err;
}

function stripHostBrackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

async function openProxyConnectTunnel(params: {
  targetUrl: URL;
  proxyUrl: URL;
  signal?: AbortSignal | null;
  tlsOptions?: tls.ConnectionOptions;
}): Promise<net.Socket> {
  const { targetUrl, proxyUrl, signal, tlsOptions } = params;
  if (signal?.aborted) {
    throw createAbortError(signal);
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

    const onAbort = () => {
      if (connectSettled) return;
      connectSettled = true;
      const err = createAbortError(signal);
      connectReq.destroy(err);
      cleanup();
      rejectSocket(err);
    };
    const cleanup = () => {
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
          new Error(
            `Proxy CONNECT to ${connectAuthority} via ${proxyUrl.hostname}:${proxyPort} failed (HTTP ${connectRes.statusCode ?? 0}). ${hint}`,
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
      rejectSocket(
        new Error(
          `Proxy CONNECT via ${proxyUrl.hostname}:${proxyPort} failed: ${err.message}. Check ${proxyEnvLabel} / NO_PROXY settings.`,
        ),
      );
    });

    connectReq.end();
  });

  if (signal?.aborted) {
    tunneledSocket.destroy();
    throw createAbortError(signal);
  }
  if (tunnelState.error) {
    tunneledSocket.destroy();
    throw new Error(
      `Proxy CONNECT tunnel to ${connectAuthority} via ${proxyUrl.hostname}:${proxyPort} failed: ${tunnelState.error.message}. Check ${proxyEnvLabel} / NO_PROXY settings.`,
    );
  }
  if (tunneledSocket.destroyed) {
    throw new Error(
      `Proxy CONNECT tunnel to ${connectAuthority} via ${proxyUrl.hostname}:${proxyPort} closed before handshake. Check ${proxyEnvLabel} / NO_PROXY settings.`,
    );
  }

  return tunneledSocket;
}

const MAX_POOLED_PROXY_AGENTS = 32;
const PROXY_KEEP_ALIVE_MS = 15_000;
const PROXY_MAX_SOCKETS_PER_ORIGIN = 16;
const PROXY_MAX_FREE_SOCKETS_PER_ORIGIN = 6;
const PROXY_IDLE_SOCKET_TIMEOUT_MS = 45_000;

function getOrCreatePooledProxyAgent(
  pool: Map<string, http.Agent>,
  params: {
    proxyUrl: URL;
    targetUrl: URL;
    cleanTargetHost: string;
    tlsOptions?: tls.ConnectionOptions;
  },
): http.Agent {
  const key = `${params.proxyUrl.origin}\0${params.targetUrl.origin}`;
  const existing = pool.get(key);
  if (existing) {
    // Refresh LRU order
    pool.delete(key);
    pool.set(key, existing);
    return existing;
  }

  if (pool.size >= MAX_POOLED_PROXY_AGENTS) {
    const oldestKey = pool.keys().next().value;
    if (oldestKey !== undefined) {
      const oldest = pool.get(oldestKey);
      pool.delete(oldestKey);
      try {
        oldest?.destroy();
      } catch {
        // Ignore cleanup errors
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
  });

  // Override `createConnection` to establish a TLS-over-HTTP-CONNECT tunnel on demand.
  // Idle sockets are reused across subsequent requests to the same (proxy, target) origin.
  const customAgent = agent as unknown as {
    createConnection: (
      options: http.ClientRequestArgs,
      callback?: (err: Error | null, socket?: net.Socket) => void,
    ) => net.Socket | undefined;
  };
  customAgent.createConnection = (_reqOpts, callback) => {
    void openProxyConnectTunnel({
      targetUrl: params.targetUrl,
      proxyUrl: params.proxyUrl,
      tlsOptions: params.tlsOptions,
    }).then(
      (tunneledSocket) => {
        const tlsSocket = tls.connect({
          socket: tunneledSocket,
          host: params.cleanTargetHost,
          ...(net.isIP(params.cleanTargetHost) === 0
            ? { servername: params.cleanTargetHost }
            : undefined),
          ...params.tlsOptions,
        });
        tlsSocket.on('error', () => {});
        tlsSocket.once('close', () => {
          if (!tunneledSocket.destroyed) {
            tunneledSocket.destroy();
          }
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
        callback?.(err instanceof Error ? err : new Error(String(err)), undefined);
      },
    );
    return undefined;
  };

  pool.set(key, agent);
  return agent;
}

async function sendSingleProxiedRequest(params: {
  targetUrl: URL;
  proxyUrl: URL;
  method: string;
  headers: Record<string, string>;
  body: Buffer | null;
  signal?: AbortSignal | null;
  tlsOptions?: tls.ConnectionOptions;
  agentPool?: Map<string, http.Agent>;
}): Promise<Response> {
  const { targetUrl, proxyUrl, method, headers, body, signal, tlsOptions, agentPool } = params;
  if (signal?.aborted) {
    throw createAbortError(signal);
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

      const onAbort = () => {
        if (settled) return;
        settled = true;
        const err = createAbortError(signal);
        req.destroy(err);
        cleanup();
        rejectPromise(err);
      };
      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort);
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      req.on('error', (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectPromise(
          new Error(
            `Proxy request via ${proxyUrl.hostname}:${proxyPort} failed: ${err.message}. Check HTTP_PROXY / NO_PROXY settings.`,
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

      let settled = false;
      const req = http.request(
        {
          agent: pooledAgent,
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
            }),
          );
        },
      );

      req.on('socket', (sock) => {
        sock.ref?.();
      });

      const onAbort = () => {
        if (settled) return;
        settled = true;
        const err = createAbortError(signal);
        req.destroy(err);
        cleanup();
        rejectPromise(err);
      };
      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort);
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      req.on('error', (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectPromise(err);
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
      createdTlsSocket = tls.connect({
        socket: tunneledSocket,
        host: cleanTargetHost,
        ...(net.isIP(cleanTargetHost) === 0 ? { servername: cleanTargetHost } : undefined),
        ...tlsOptions,
      });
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

    const onAbort = () => {
      if (settled) return;
      settled = true;
      const err = createAbortError(signal);
      req.destroy(err);
      createdTlsSocket?.destroy(err);
      tunneledSocket.destroy(err);
      cleanup();
      rejectPromise(err);
    };
    const cleanup = () => {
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
}

/**
 * Creates a `fetch`-compatible function that honors `HTTP_PROXY`, `HTTPS_PROXY`,
 * `ALL_PROXY`, and `NO_PROXY` environment variables, falling back to `baseFetch` (default `globalThis.fetch`)
 * for direct requests.
 */
export function createProxyAwareFetch(
  options: CreateProxyAwareFetchOptions = {},
): typeof fetch {
  const baseFetch = options.baseFetch ?? fetch;
  const proxyAgentPool = new Map<string, http.Agent>();

  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const env = options.env ?? process.env;
    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const redirectMode = init?.redirect ?? (typeof Request !== 'undefined' && input instanceof Request ? input.redirect : 'follow');
    const signal = init?.signal ?? (typeof Request !== 'undefined' && input instanceof Request ? input.signal : undefined);

    const hasAnyProxyEnv = Boolean(
      firstNonEmptyEnv(
        env.HTTPS_PROXY,
        env.https_proxy,
        env.HTTP_PROXY,
        env.http_proxy,
        env.ALL_PROXY,
        env.all_proxy,
      ),
    );
    if (!hasAnyProxyEnv) {
      return baseFetch(input, init);
    }
    const initialProxy = resolveProxyUrlForTarget(rawUrl, env);
    if (!initialProxy && redirectMode !== 'follow') {
      return baseFetch(input, init);
    }

    let currentUrl = new URL(rawUrl);
    let currentMethod = (
      init?.method ??
      (typeof Request !== 'undefined' && input instanceof Request ? input.method : 'GET')
    ).toUpperCase();
    let currentHeaders = collectRequestHeaders(input, init);
    let currentBody = await resolveBodyBuffer(input, init);

    for (let hop = 0; hop <= MAX_FOLLOW_REDIRECTS; hop += 1) {
      const proxyStr = resolveProxyUrlForTarget(currentUrl, env);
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
      if (
        response.status === 303 ||
        ((response.status === 301 || response.status === 302) && currentMethod === 'POST')
      ) {
        currentMethod = 'GET';
        currentBody = null;
        delete currentHeaders['content-length'];
        delete currentHeaders['content-type'];
      }
      currentUrl = nextUrl;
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
}

/**
 * Constructs an `http.Agent` that establishes an HTTP `CONNECT` tunnel (with `Proxy-Authorization`
 * when configured) for `ws:` and `wss:` WebSocket connections.
 * Returns `undefined` when no proxy is configured or when `NO_PROXY` matches the target host,
 * allowing `ws` to dial directly.
 */
export function createProxyWebSocketAgent(
  targetUrl: string | URL,
  options: Omit<CreateProxyWebSocketOptions, 'wsOptions'> = {},
): http.Agent | undefined {
  const env = options.env ?? process.env;
  const proxyStr = resolveProxyUrlForTarget(targetUrl, env);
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
  const activeAbortControllers = new Set<AbortController>();
  const activeSockets = new Set<Duplex>();
  let destroyed = false;

  const agent: http.Agent = isSecureTarget
    ? new https.Agent({ keepAlive: false })
    : new http.Agent({ keepAlive: false });
  const baseDestroy = agent.destroy.bind(agent);

  agent.destroy = () => {
    destroyed = true;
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
  (
    agent as unknown as {
      createConnection: (
        _opts: http.ClientRequestArgs,
        callback: AgentCreateConnectionCallback,
      ) => void;
    }
  ).createConnection = (_opts, callback) => {
    if (destroyed) {
      callback(createAbortError(null));
      return;
    }

    const connectAbort = new AbortController();
    activeAbortControllers.add(connectAbort);

    void openProxyConnectTunnel({
      targetUrl: parsedTarget,
      proxyUrl: parsedProxy,
      signal: connectAbort.signal,
      tlsOptions: options.tlsOptions,
    }).then(
      (tunneledSocket) => {
        activeAbortControllers.delete(connectAbort);
        if (destroyed || connectAbort.signal.aborted) {
          tunneledSocket.destroy();
          callback(createAbortError(connectAbort.signal));
          return;
        }

        activeSockets.add(tunneledSocket);
        tunneledSocket.once('close', () => {
          activeSockets.delete(tunneledSocket);
        });

        if (isSecureTarget) {
          const tlsSocket = tls.connect({
            socket: tunneledSocket,
            host: cleanTargetHost,
            ...(net.isIP(cleanTargetHost) === 0 ? { servername: cleanTargetHost } : undefined),
            ...options.tlsOptions,
          });
          activeSockets.add(tlsSocket);
          tlsSocket.once('close', () => {
            activeSockets.delete(tlsSocket);
            if (!tunneledSocket.destroyed) {
              tunneledSocket.destroy();
            }
          });
          callback(null, tlsSocket);
          return;
        }

        callback(null, tunneledSocket);
      },
      (err) => {
        activeAbortControllers.delete(connectAbort);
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
