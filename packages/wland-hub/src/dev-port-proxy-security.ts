import { timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders, IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';

export const PORTLESS_DEV_PORT_SUFFIX = '.devport.localhost';
export const HUB_SESSION_COOKIE_NAME = 'hi0_session';
export const DEV_PORT_AUTH_COOKIE_NAME = 'hi0_devport_auth';
export const DEV_PORT_OAUTH_REWRITE_HEADER = 'x-hi0-oauth-callback-rewrite';
export const VALID_DEV_PORT_ALIAS_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
export const DEV_PORT_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?\.devport\.localhost$/;

const LEGACY_PORTLESS_SUFFIX = '.hi0.localhost';
const MAX_UPGRADE_RESPONSE_HEAD_BYTES = 16_384;
const SAFE_HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const SENSITIVE_QUERY_PARAMS = ['sessionToken', 'viewerToken', 'hi0_dev_token'] as const;
const PROTECTED_COOKIE_NAMES = new Set([
  HUB_SESSION_COOKIE_NAME, `__host-${HUB_SESSION_COOKIE_NAME}`, `__secure-${HUB_SESSION_COOKIE_NAME}`,
  DEV_PORT_AUTH_COOKIE_NAME, `__host-${DEV_PORT_AUTH_COOKIE_NAME}`, `__secure-${DEV_PORT_AUTH_COOKIE_NAME}`,
]);
const PROTECTED_REQUEST_HEADERS = new Set([
  'x-hi0-session-token', 'x-hi0-viewer-token', 'x-hi0-dev-port-token',
  'x-hi0-preview-token', DEV_PORT_OAUTH_REWRITE_HEADER,
]);

export interface ParsedPortlessHost { label: string; directPort: number | null; hostPort?: number | null; }
export interface PortlessRequestAuthContext { hasExplicitAuthHeader?: boolean; isOAuthCallbackRewrite?: boolean; stripAuthorizationHeader?: boolean; }
interface PortlessSecurityValidationInput {
  method: string | undefined; hostHeader: string | undefined; originHeader: string | undefined;
  refererHeader?: string | undefined; secFetchSiteHeader: string | string[] | undefined;
  hubPort: number; parsed: ParsedPortlessHost; isUpgrade: boolean;
  hasExplicitAuthHeader?: boolean; isOAuthCallbackRewrite?: boolean;
}
interface PortlessSecurityValidationResult { ok: boolean; status: 200 | 403; code?: string; reason?: string; }

/** Trusted local Hub console hosts ONLY (`hi0.localhost` is excluded to isolate console cookies). */
export function isLocalHubHost(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '::1';
}

export function isValidDevPort(port: number, extraReservedPorts?: Iterable<number>): boolean {
  if (
    !Number.isInteger(port) || port === 48080 || port === 48081 || port === 48082 ||
    (port >= 9222 && port <= 9299) || !(port === 80 || port === 443 || (port >= 1024 && port <= 65535))
  ) return false;
  const envAudioPort = Number((process.env.HI0_AUDIO_PORT ?? '').trim());
  if (Number.isInteger(envAudioPort) && envAudioPort > 0 && port === envAudioPort) return false;
  if (extraReservedPorts) {
    for (const reserved of extraReservedPorts) if (port === reserved) return false;
  }
  return true;
}

export function formatDevPortHost(labelOrPort: string | number, hubPort?: number): string {
  const label = String(labelOrPort).trim().toLowerCase();
  return typeof hubPort === 'number' && Number.isInteger(hubPort) && hubPort > 0
    ? `${label}${PORTLESS_DEV_PORT_SUFFIX}:${hubPort}`
    : `${label}${PORTLESS_DEV_PORT_SUFFIX}`;
}

export function formatDevPortUrl(labelOrPort: string | number, hubPort?: number, suffix = ''): string {
  return `http://${formatDevPortHost(labelOrPort, hubPort)}${suffix}`;
}

function splitHostAndPort(hostHeader: string | undefined): { hostname: string; hostPort: number | null } | null {
  if (!hostHeader) return null;
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed || /[\s@/\\?#]/.test(trimmed) || trimmed.startsWith('[')) return null;
  const colon = trimmed.indexOf(':');
  if (colon !== trimmed.lastIndexOf(':')) return null;
  if (colon === -1) return { hostname: trimmed, hostPort: null };
  const hostname = trimmed.slice(0, colon);
  const portStr = trimmed.slice(colon + 1);
  if (!hostname || !/^\d{1,5}$/.test(portStr)) return null;
  const parsedPort = Number(portStr);
  return Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535
    ? { hostname, hostPort: parsedPort }
    : null;
}

/** Parse isolated `<port-or-name>.devport.localhost[:<hubPort>]` Host header (never matches `*.hi0.localhost`). */
export function parsePortlessHost(hostHeader: string | undefined): ParsedPortlessHost | null {
  const split = splitHostAndPort(hostHeader);
  if (!split || !split.hostname.endsWith(PORTLESS_DEV_PORT_SUFFIX)) return null;
  const label = split.hostname.slice(0, -PORTLESS_DEV_PORT_SUFFIX.length);
  if (!label || label.includes('.') || !VALID_DEV_PORT_ALIAS_RE.test(label)) return null;
  const directPort = /^\d+$/.test(label) ? (isValidDevPort(Number(label)) ? Number(label) : null) : null;
  return { label, directPort, hostPort: split.hostPort };
}

function isLegacyPortlessHost(hostHeader: string | undefined): boolean {
  const split = splitHostAndPort(hostHeader);
  return Boolean(split?.hostname.endsWith(LEGACY_PORTLESS_SUFFIX) && split.hostname.length > LEGACY_PORTLESS_SUFFIX.length);
}

export function isAllowedDevPortUrl(u: URL, hubPort: number): boolean {
  if (u.protocol !== 'http:' || !hubPort || Number(u.port) !== hubPort) return false;
  const lowerHost = u.hostname.toLowerCase();
  if (!lowerHost.endsWith(PORTLESS_DEV_PORT_SUFFIX)) return false;
  const label = lowerHost.slice(0, -PORTLESS_DEV_PORT_SUFFIX.length);
  if (!label || label.includes('.')) return false;
  return /^\d+$/.test(label) ? isValidDevPort(Number(label), [hubPort]) : VALID_DEV_PORT_ALIAS_RE.test(label);
}

export function timingSafeTokenMatch(expected: string, candidate: string | null | undefined): boolean {
  if (!candidate || !expected) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(candidate, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Collect ALL non-empty same-name cookie values so first-cookie poisoning cannot lock out a valid token. */
export function parseCookieValues(cookieHeader: string | string[] | undefined, name: string): string[] {
  if (!cookieHeader || !name) return [];
  const values: string[] = [];
  for (const header of Array.isArray(cookieHeader) ? cookieHeader : [cookieHeader]) {
    if (typeof header !== 'string' || !header) continue;
    for (const part of header.split(';')) {
      const eqIdx = part.indexOf('=');
      if (eqIdx > 0 && part.slice(0, eqIdx).trim() === name) {
        const val = part.slice(eqIdx + 1).trim();
        if (val) values.push(val);
      }
    }
  }
  return values;
}

export function hasMatchingCookieValue(
  cookieHeader: string | string[] | undefined,
  name: string,
  expectedToken: string,
): boolean {
  if (!expectedToken) return false;
  let matched = false;
  for (const candidate of parseCookieValues(cookieHeader, name)) {
    if (timingSafeTokenMatch(expectedToken, candidate)) matched = true;
  }
  return matched;
}

export function hasExplicitDevPortAuthHeader(headers: IncomingHttpHeaders): boolean {
  for (const name of ['x-hi0-session-token', 'x-hi0-viewer-token', 'x-hi0-dev-port-token', 'x-hi0-preview-token']) {
    const val = headers[name];
    if (typeof val === 'string' && val.trim().length > 0) return true;
  }
  return /^Bearer\s+\S+/i.test(typeof headers.authorization === 'string' ? headers.authorization.trim() : '');
}

function parseHttpOrigin(rawUrl: string): { hostname: string; port: number } | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:') return null;
    const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    const port = parsed.port ? Number(parsed.port) : 80;
    return hostname && Number.isInteger(port) && port >= 1 && port <= 65535 ? { hostname, port } : null;
  } catch {
    return null;
  }
}

function normalizeSecFetchSite(raw: string | string[] | undefined): { value: string; ambiguous: boolean } {
  if (raw === undefined) return { value: '', ambiguous: false };
  const list = (Array.isArray(raw) ? raw : [raw])
    .flatMap((item) => item.split(','))
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  return list.length === 0 ? { value: '', ambiguous: false } : { value: list[0]!, ambiguous: new Set(list).size > 1 };
}

const fail403 = (code: string, reason: string): PortlessSecurityValidationResult => ({ ok: false, status: 403, code, reason });

export function validatePortlessRequestSecurity(input: PortlessSecurityValidationInput): PortlessSecurityValidationResult {
  const method = (input.method ?? 'GET').toUpperCase();
  const expectedHostname = `${input.parsed.label}${PORTLESS_DEV_PORT_SUFFIX}`;
  const expectedPort =
    typeof input.parsed.hostPort === 'number' ? input.parsed.hostPort : input.hubPort > 0 ? input.hubPort : 80;

  if (input.hubPort > 0 && expectedPort !== input.hubPort) {
    return fail403('FORBIDDEN_HOST', 'Dev port proxy Host port does not match active Hub port');
  }
  if (input.hostHeader !== undefined) {
    const parsedHost = parsePortlessHost(input.hostHeader);
    const badPort = input.hubPort > 0 && typeof parsedHost?.hostPort === 'number' && parsedHost.hostPort !== input.hubPort;
    if (!parsedHost || parsedHost.label !== input.parsed.label || badPort) {
      return fail403('FORBIDDEN_HOST', 'Host header does not match target dev port');
    }
  }
  if (input.isOAuthCallbackRewrite === true && !input.isUpgrade && (method === 'GET' || method === 'HEAD' || method === 'POST')) {
    return { ok: true, status: 200 };
  }

  const { value: secFetchSite, ambiguous } = normalizeSecFetchSite(input.secFetchSiteHeader);
  if (ambiguous) return fail403('INVALID_SEC_FETCH_SITE', 'Ambiguous Sec-Fetch-Site header');
  if (secFetchSite === 'cross-site') return fail403('CROSS_SITE_FORBIDDEN', 'Cross-site requests to Hi0 dev port proxy are forbidden');
  if (secFetchSite === 'same-site') return fail403('CROSS_SUBDOMAIN_FORBIDDEN', 'Cross-subdomain requests to Hi0 dev port proxy are forbidden');
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    return fail403('INVALID_SEC_FETCH_SITE', 'Unsupported Sec-Fetch-Site header');
  }

  const origin = typeof input.originHeader === 'string' ? input.originHeader.trim() : '';
  if (origin) {
    if (origin.toLowerCase() === 'null') return fail403('FORBIDDEN_ORIGIN', 'Null Origin is forbidden for Hi0 dev port proxy');
    const parsedOrigin = parseHttpOrigin(origin);
    if (!parsedOrigin || parsedOrigin.hostname !== expectedHostname || parsedOrigin.port !== expectedPort) {
      return fail403('FORBIDDEN_ORIGIN', 'Origin must match target dev port host and Hub port');
    }
  } else {
    if (input.isUpgrade) return fail403('MISSING_ORIGIN', 'Origin header is required for Hi0 dev port WebSocket upgrades');
    if (!SAFE_HTTP_METHODS.has(method)) return fail403('MISSING_ORIGIN', 'Origin header is required for state-changing Hi0 dev port requests');
    if (secFetchSite !== 'same-origin' && secFetchSite !== 'none' && !input.hasExplicitAuthHeader) {
      return fail403('MISSING_ORIGIN_OR_FETCH_SITE', 'Requests without Origin require Sec-Fetch-Site same-origin/none or explicit auth');
    }
  }

  const referer = typeof input.refererHeader === 'string' ? input.refererHeader.trim() : '';
  if (referer) {
    const parsedReferer = parseHttpOrigin(referer);
    if (!parsedReferer || parsedReferer.hostname !== expectedHostname || parsedReferer.port !== expectedPort) {
      return fail403('FORBIDDEN_REFERER', 'Cross-origin Referer is forbidden for Hi0 dev port proxy');
    }
  }
  return { ok: true, status: 200 };
}

export function stripProtectedRequestCookies(cookieHeader: string | string[] | undefined): string | undefined {
  if (!cookieHeader) return undefined;
  const kept: string[] = [];
  for (const header of Array.isArray(cookieHeader) ? cookieHeader : [cookieHeader]) {
    if (typeof header !== 'string' || !header) continue;
    for (const part of header.split(';')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const eqIdx = trimmed.indexOf('=');
      const key = (eqIdx >= 0 ? trimmed.slice(0, eqIdx) : trimmed).trim().toLowerCase();
      if (key && !PROTECTED_COOKIE_NAMES.has(key)) kept.push(trimmed);
    }
  }
  return kept.length > 0 ? kept.join('; ') : undefined;
}

export function isProtectedDevPortRequestHeader(headerNameLower: string): boolean {
  return PROTECTED_REQUEST_HEADERS.has(headerNameLower);
}

export function sanitizeDevPortRequestPath(rawPath: string | undefined): string {
  const path = rawPath && rawPath.length > 0 ? rawPath : '/';
  const queryIdx = path.indexOf('?');
  if (queryIdx === -1) return path;
  const query = path.slice(queryIdx + 1);
  if (!SENSITIVE_QUERY_PARAMS.some((key) => query.includes(`${key}=`))) return path;
  try {
    const u = new URL(path, 'http://localhost');
    for (const key of SENSITIVE_QUERY_PARAMS) u.searchParams.delete(key);
    return `${u.pathname}${u.search}`;
  } catch {
    return path.slice(0, queryIdx) || '/';
  }
}

export function filterDevPortSetCookieHeader(rawSetCookie: string): string | null {
  if (typeof rawSetCookie !== 'string' || /[\r\n\0]/.test(rawSetCookie)) return null;
  const parts = rawSetCookie.split(';');
  const pair = parts[0]?.trim() ?? '';
  const eqIdx = pair.indexOf('=');
  if (eqIdx <= 0) return null;
  const cookieName = pair.slice(0, eqIdx).trim().toLowerCase();
  if (!cookieName || PROTECTED_COOKIE_NAMES.has(cookieName)) return null;
  for (let i = 1; i < parts.length; i += 1) {
    const attr = parts[i]?.trim() ?? '';
    if (!attr) continue;
    const attrEq = attr.indexOf('=');
    if ((attrEq >= 0 ? attr.slice(0, attrEq) : attr).trim().toLowerCase() === 'domain') return null;
  }
  return rawSetCookie;
}

export function buildForwardedUpgradeHeaders(
  req: IncomingMessage,
  guestPort: number,
  authCtx?: PortlessRequestAuthContext,
): string {
  const lines: string[] = [`${req.method ?? 'GET'} ${sanitizeDevPortRequestPath(req.url)} HTTP/1.1`];
  let hasHost = false;
  let hasForwardedHost = false;
  const cookies: string[] = [];
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const key = req.rawHeaders[i];
    const val = req.rawHeaders[i + 1] ?? '';
    const low = key.toLowerCase();
    if (low === 'host') {
      lines.push(`Host: localhost:${guestPort}`);
      hasHost = true;
    } else if (isProtectedDevPortRequestHeader(low) || (low === 'authorization' && authCtx?.stripAuthorizationHeader)) {
      continue;
    } else if (low === 'cookie') {
      cookies.push(val);
    } else {
      if (low === 'x-forwarded-host') hasForwardedHost = true;
      lines.push(`${key}: ${val}`);
    }
  }
  const safeCookie = stripProtectedRequestCookies(cookies);
  if (safeCookie) lines.push(`Cookie: ${safeCookie}`);
  if (!hasHost) lines.push(`Host: localhost:${guestPort}`);
  if (!hasForwardedHost && req.headers.host) lines.push(`X-Forwarded-Host: ${req.headers.host}`, 'X-Forwarded-Proto: http');
  return `${lines.join('\r\n')}\r\n\r\n`;
}

export function filterDevPortProxyResponseHeaders(rawHeaders: readonly string[]): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  const setCookies: string[] = [];
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const key = rawHeaders[i];
    const val = rawHeaders[i + 1] ?? '';
    const low = key.toLowerCase();
    if (low === 'connection' || low === 'keep-alive' || low === 'proxy-connection') continue;
    if (low === 'set-cookie') {
      const safe = filterDevPortSetCookieHeader(val);
      if (safe !== null) setCookies.push(safe);
      continue;
    }
    const existing = out[key];
    out[key] = existing === undefined ? val : Array.isArray(existing) ? [...existing, val] : [String(existing), val];
  }
  if (setCookies.length > 0) out['Set-Cookie'] = setCookies;
  return out;
}

function sanitizeUpgradeResponseHead(rawHead: Buffer): Buffer {
  const lines = rawHead.toString('latin1').split('\r\n');
  if (lines.length === 0) return rawHead;
  const out: string[] = [lines[0]!];
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    const colon = line.indexOf(':');
    if (colon > 0 && line.slice(0, colon).trim().toLowerCase() === 'set-cookie') {
      if (filterDevPortSetCookieHeader(line.slice(colon + 1).trim()) === null) continue;
    }
    out.push(line);
  }
  return Buffer.from(`${out.join('\r\n')}\r\n\r\n`, 'latin1');
}

export function pipeSanitizedUpgradeUpstream(upstream: Duplex, clientSocket: Duplex, initialData: Buffer): void {
  let headBuf: Buffer = Buffer.alloc(0);
  let headerFlushed = false;
  const onData = (chunk: Buffer) => {
    if (headerFlushed || clientSocket.destroyed) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    headBuf = headBuf.length === 0 ? buf : Buffer.concat([headBuf, buf]);
    const sepIdx = headBuf.indexOf('\r\n\r\n');
    if (sepIdx !== -1) {
      headerFlushed = true;
      upstream.removeListener('data', onData);
      if (clientSocket.destroyed) {
        upstream.destroy();
        return;
      }
      clientSocket.write(sanitizeUpgradeResponseHead(headBuf.subarray(0, sepIdx)));
      const tail = headBuf.subarray(sepIdx + 4);
      if (tail.length > 0) clientSocket.write(tail);
      upstream.pipe(clientSocket);
    } else if (headBuf.length > MAX_UPGRADE_RESPONSE_HEAD_BYTES) {
      upstream.removeListener('data', onData);
      upstream.destroy();
      clientSocket.destroy();
    }
  };
  upstream.on('data', onData);
  if (initialData.length > 0) onData(initialData);
}

interface HubDevPortGateDeps {
  sessionToken: string;
  devPortAuthToken: string;
  hasValidHubSession: (req: IncomingMessage, url?: URL) => boolean;
  validateViewerToken: (token: string) => boolean;
  isAuthorizedOAuthCallbackRewrite: (req: IncomingMessage, parsed: ParsedPortlessHost) => boolean;
  handlePortlessHttp: (req: IncomingMessage, res: ServerResponse, parsed: ParsedPortlessHost, authCtx?: PortlessRequestAuthContext) => Promise<void>;
  handlePortlessUpgrade: (req: IncomingMessage, socket: Duplex, head: Buffer, parsed: ParsedPortlessHost, authCtx?: PortlessRequestAuthContext) => Promise<void>;
  sendJson: (res: ServerResponse, status: number, payload: unknown) => void;
}

type GateDecision =
  | { kind: 'pass' }
  | { kind: 'reject'; status: 400 | 401 | 403; code: string; error: string }
  | { kind: 'allow'; parsed: ParsedPortlessHost; url: URL; ctx: PortlessRequestAuthContext; shouldSetCookie?: boolean };

/** Hub-level auth + origin + legacy-host gate executed BEFORE any dev-port proxy dispatch. */
export function createDevPortProxyGate(deps: HubDevPortGateDeps) {
  const readStr = (val: string | string[] | undefined): string => (typeof val === 'string' ? val.trim() : '');

  const authenticate = (req: IncomingMessage, url: URL, parsed: ParsedPortlessHost, isUpgrade: boolean) => {
    if (!isUpgrade && deps.isAuthorizedOAuthCallbackRewrite(req, parsed)) {
      return { ok: true as const, ctx: { isOAuthCallbackRewrite: true } };
    }
    const authHdr = readStr(req.headers.authorization);
    const bearerMatched =
      /^Bearer\s+/i.test(authHdr) && timingSafeTokenMatch(deps.sessionToken, authHdr.replace(/^Bearer\s+/i, '').trim());
    if (deps.hasValidHubSession(req, url)) {
      return { ok: true as const, ctx: { hasExplicitAuthHeader: hasExplicitDevPortAuthHeader(req.headers), stripAuthorizationHeader: bearerMatched } };
    }
    const hdrViewer = readStr(req.headers['x-hi0-viewer-token']);
    const rawViewer = hdrViewer || (url.searchParams.get('viewerToken')?.trim() ?? '');
    if (rawViewer && deps.validateViewerToken(rawViewer)) {
      return { ok: true as const, ctx: { hasExplicitAuthHeader: Boolean(hdrViewer) } };
    }
    const hdrDevTok = readStr(req.headers['x-hi0-dev-port-token']) || readStr(req.headers['x-hi0-preview-token']);
    if (timingSafeTokenMatch(deps.devPortAuthToken, hdrDevTok)) return { ok: true as const, ctx: { hasExplicitAuthHeader: true } };
    if (hasMatchingCookieValue(req.headers.cookie, DEV_PORT_AUTH_COOKIE_NAME, deps.devPortAuthToken)) {
      return { ok: true as const, ctx: { hasExplicitAuthHeader: false } };
    }
    if (timingSafeTokenMatch(deps.devPortAuthToken, url.searchParams.get('hi0_dev_token')?.trim() ?? '')) {
      return { ok: true as const, ctx: { hasExplicitAuthHeader: true }, shouldSetCookie: !isUpgrade && (req.method === 'GET' || req.method === 'HEAD') };
    }
    return { ok: false as const };
  };

  const evaluate = (req: IncomingMessage, activePort: number, isUpgrade: boolean): GateDecision => {
    if (isLegacyPortlessHost(req.headers.host)) {
      return { kind: 'reject', status: 403, code: 'LEGACY_DEV_PORT_HOST', error: 'Legacy *.hi0.localhost dev-port host is retired; use *.devport.localhost' };
    }
    const parsed = parsePortlessHost(req.headers.host);
    if (!parsed) return { kind: 'pass' };
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      return { kind: 'reject', status: 400, code: 'MALFORMED_URL', error: 'Malformed request URL' };
    }
    const auth = authenticate(req, url, parsed, isUpgrade);
    if (!auth.ok) return { kind: 'reject', status: 401, code: 'UNAUTHORIZED', error: 'Authentication required for Hi0 dev port proxy' };
    const sec = validatePortlessRequestSecurity({
      method: req.method, hostHeader: req.headers.host, originHeader: req.headers.origin,
      refererHeader: req.headers.referer, secFetchSiteHeader: req.headers['sec-fetch-site'],
      hubPort: activePort, parsed, isUpgrade,
      hasExplicitAuthHeader: auth.ctx.hasExplicitAuthHeader === true,
      isOAuthCallbackRewrite: auth.ctx.isOAuthCallbackRewrite === true,
    });
    if (!sec.ok) return { kind: 'reject', status: 403, code: sec.code ?? 'FORBIDDEN_ORIGIN', error: sec.reason ?? 'Forbidden host or origin' };
    return { kind: 'allow', parsed, url, ctx: auth.ctx, shouldSetCookie: auth.shouldSetCookie };
  };

  return {
    async tryHandleHttp(req: IncomingMessage, res: ServerResponse, activePort: number): Promise<boolean> {
      const decision = evaluate(req, activePort, false);
      if (decision.kind === 'pass') return false;
      if (decision.kind === 'reject') {
        deps.sendJson(res, decision.status, { ok: false, code: decision.code, error: decision.error });
        return true;
      }
      if (decision.shouldSetCookie) {
        const clean = new URL(decision.url.toString());
        clean.searchParams.delete('hi0_dev_token');
        res.writeHead(302, {
          Location: `${clean.pathname}${clean.search}` || '/',
          'Set-Cookie': `${DEV_PORT_AUTH_COOKIE_NAME}=${deps.devPortAuthToken}; Path=/; HttpOnly; SameSite=Strict`,
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
        });
        res.end();
        return true;
      }
      await deps.handlePortlessHttp(req, res, decision.parsed, decision.ctx);
      return true;
    },
    tryHandleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, activePort: number): boolean {
      const decision = evaluate(req, activePort, true);
      if (decision.kind === 'pass') return false;
      if (decision.kind === 'reject') {
        const phrase = decision.status === 401 ? 'Unauthorized' : decision.status === 400 ? 'Bad Request' : 'Forbidden';
        socket.write(`HTTP/1.1 ${decision.status} ${phrase}\r\nConnection: close\r\n\r\n`);
        socket.destroy();
        return true;
      }
      void deps.handlePortlessUpgrade(req, socket, head, decision.parsed, decision.ctx);
      return true;
    },
  };
}
