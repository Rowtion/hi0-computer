import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, promises as fsPromises, readFileSync, type Stats } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ControlState } from '@hi0/protocol';
import type { InputArbiter } from './arbiter.js';
import type { McpToolSchemaDescriptor } from './mcp-runtime.js';
import type { VmStatus } from './vm-driver.js';

export const MCP_APP_EXTENSION_ID = 'io.modelcontextprotocol/ui';
export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';
export const HI0_MCP_APP_RESOURCE_URI = 'ui://hi0/live-desktop.html';

export type McpAppHostProfile = 'none' | 'antigravity' | 'openai' | 'inline';

/**
 * Check whether an MCP client advertised SEP-1865 MCP Apps UI capability during `initialize`.
 */
export function clientSupportsMcpApps(params: Record<string, unknown> | undefined): boolean {
  if (!params || typeof params !== 'object') return false;
  const caps = params.capabilities as Record<string, unknown> | undefined;
  if (!caps || typeof caps !== 'object') return false;
  const extensions = caps.extensions as Record<string, unknown> | undefined;
  if (!extensions || typeof extensions !== 'object') return false;
  const uiExt = extensions[MCP_APP_EXTENSION_ID];
  if (!uiExt || typeof uiExt !== 'object') return false;
  const mimeTypes = (uiExt as { mimeTypes?: unknown }).mimeTypes;
  if (Array.isArray(mimeTypes)) {
    return mimeTypes.some((m) => typeof m === 'string' && m.toLowerCase().includes('mcp-app'));
  }
  return true;
}

/**
 * Distinguish side-pane/global entrypoint hosts (Antigravity, OpenAI ChatGPT.app / Codex) from
 * inline-only SEP-1865 hosts (e.g. Claude Desktop) so high-frequency `hi0_execute` calls drive the
 * persistent desktop viewer without spamming chat bubbles on inline-only hosts.
 */
export function detectMcpAppHostProfile(
  params: Record<string, unknown> | undefined,
): McpAppHostProfile {
  if (!clientSupportsMcpApps(params)) return 'none';
  const info = params?.clientInfo as { name?: unknown } | undefined;
  const clientName = typeof info?.name === 'string' ? info.name.trim().toLowerCase() : '';
  const caps = params?.capabilities as { extensions?: Record<string, unknown> } | undefined;
  const extKeys = caps?.extensions ? Object.keys(caps.extensions) : [];
  const hasAgyExt = extKeys.some((k) => k.toLowerCase().startsWith('com.google.antigravity/'));
  if (hasAgyExt || /\bantigravity\b|^agy(?:$|[-_\s])/i.test(clientName)) {
    return 'antigravity';
  }
  const hasOpenAiExt = extKeys.some((k) => {
    const lower = k.toLowerCase();
    return lower.startsWith('openai/') || lower.startsWith('com.openai/');
  });
  if (hasOpenAiExt || /\b(?:codex|chatgpt|openai)\b/i.test(clientName)) {
    return 'openai';
  }
  return 'inline';
}

export function supportsLiveViewerEntrypoint(profile: McpAppHostProfile): boolean {
  return profile === 'antigravity' || profile === 'openai';
}

export interface McpAppToolListItem {
  name: string;
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

const ANTIGRAVITY_AUX_PANE_TOOLS = new Set(['hi0_execute']);
const ANTIGRAVITY_GLOBAL_ENTRYPOINT_TOOLS = new Set(['hi0_execute']);
const ANTIGRAVITY_INLINE_VIEW_TOOLS = new Set(['human_takeover']);
const OPENAI_ENTRYPOINT_TOOLS = new Set(['hi0_execute']);
const OPENAI_GLOBAL_ENTRYPOINT_TOOLS = new Set(['hi0_execute']);
const OPENAI_INLINE_VIEW_TOOLS = new Set(['human_takeover']);
const INLINE_HOST_VIEW_TOOLS = new Set(['hi0_screenshot', 'human_takeover']);

export function isHi0McpAppViewToolForHost(
  name: string,
  profile: McpAppHostProfile,
): boolean {
  if (profile === 'none') return false;
  if (profile === 'antigravity') {
    return ANTIGRAVITY_AUX_PANE_TOOLS.has(name) || ANTIGRAVITY_INLINE_VIEW_TOOLS.has(name);
  }
  if (profile === 'openai') {
    return OPENAI_ENTRYPOINT_TOOLS.has(name) || OPENAI_INLINE_VIEW_TOOLS.has(name);
  }
  return INLINE_HOST_VIEW_TOOLS.has(name);
}

export function isLiveViewerEntrypointCall(
  toolName: string,
  args: Record<string, unknown>,
): boolean {
  if (toolName !== 'hi0_execute') return false;
  return args.code === undefined || (typeof args.code === 'string' && args.code.trim().length === 0);
}

export function buildToolListForClient(
  baseTools: readonly McpToolSchemaDescriptor[],
  profileOrSupported: McpAppHostProfile | boolean,
): McpAppToolListItem[] {
  const profile: McpAppHostProfile =
    typeof profileOrSupported === 'boolean'
      ? profileOrSupported
        ? 'antigravity'
        : 'none'
      : profileOrSupported;

  return baseTools.map((t) => {
    const item: McpAppToolListItem = {
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    };
    if (profile === 'none') return item;

    if (profile === 'antigravity') {
      if (ANTIGRAVITY_AUX_PANE_TOOLS.has(t.name)) {
        if (t.name === 'hi0_execute' && Array.isArray(t.inputSchema.required)) {
          const nextReq = (t.inputSchema.required as unknown[]).filter((k) => k !== 'code');
          const nextSchema: Record<string, unknown> = { ...t.inputSchema };
          if (nextReq.length > 0) {
            nextSchema.required = nextReq;
          } else {
            delete nextSchema.required;
          }
          item.inputSchema = nextSchema;
        }
        const entrypoints: Array<Record<string, unknown>> = [
          { type: 'aux_pane', title: 'Hi0 Computer', hideFloatingComposer: true },
        ];
        if (ANTIGRAVITY_GLOBAL_ENTRYPOINT_TOOLS.has(t.name)) {
          entrypoints.push({ type: 'global', title: 'Hi0 Computer' });
        }
        item.title = 'Hi0 Computer';
        item._meta = {
          ui: { resourceUri: HI0_MCP_APP_RESOURCE_URI },
          'ui/resourceUri': HI0_MCP_APP_RESOURCE_URI,
          'com.google.antigravity/ui': { entrypoints },
        };
      } else if (ANTIGRAVITY_INLINE_VIEW_TOOLS.has(t.name)) {
        item._meta = {
          ui: { resourceUri: HI0_MCP_APP_RESOURCE_URI },
          'ui/resourceUri': HI0_MCP_APP_RESOURCE_URI,
        };
      }
      return item;
    }

    if (profile === 'openai') {
      if (OPENAI_ENTRYPOINT_TOOLS.has(t.name)) {
        if (t.name === 'hi0_execute' && Array.isArray(t.inputSchema.required)) {
          const nextReq = (t.inputSchema.required as unknown[]).filter((k) => k !== 'code');
          const nextSchema: Record<string, unknown> = { ...t.inputSchema };
          if (nextReq.length > 0) {
            nextSchema.required = nextReq;
          } else {
            delete nextSchema.required;
          }
          item.inputSchema = nextSchema;
        }
        const entrypoints: Array<Record<string, unknown>> = [];
        if (OPENAI_GLOBAL_ENTRYPOINT_TOOLS.has(t.name)) {
          entrypoints.push({ type: 'global', title: 'Hi0 Computer' });
        }
        entrypoints.push({ type: 'thread', title: 'Hi0 Computer' });
        item.title = 'Hi0 Computer';
        item._meta = {
          ui: { resourceUri: HI0_MCP_APP_RESOURCE_URI },
          'ui/resourceUri': HI0_MCP_APP_RESOURCE_URI,
          'openai/ui': { entrypoints },
        };
      } else if (OPENAI_INLINE_VIEW_TOOLS.has(t.name)) {
        item._meta = {
          ui: { resourceUri: HI0_MCP_APP_RESOURCE_URI },
          'ui/resourceUri': HI0_MCP_APP_RESOURCE_URI,
        };
      }
      return item;
    }

    if (INLINE_HOST_VIEW_TOOLS.has(t.name)) {
      item._meta = {
        ui: { resourceUri: HI0_MCP_APP_RESOURCE_URI },
        'ui/resourceUri': HI0_MCP_APP_RESOURCE_URI,
      };
    }
    return item;
  });
}

export interface McpViewerGrant {
  token: string;
  sessionKey: string;
  userId: string;
  canControl: boolean;
  expiresAt: number;
}

export interface McpViewerMeta {
  httpUrl: string;
  embedUrl: string;
  token: string;
  expiresAt: number;
  canControl: boolean;
  controlState: ControlState;
  epoch: number;
}

const DEFAULT_GRANT_TTL_MS = 60 * 60 * 1000;
const GRANT_REUSE_MARGIN_MS = 10 * 60 * 1000;
const GRANT_ROTATION_GRACE_MS = 2 * 60 * 1000;
const MAX_ACTIVE_GRANTS = 128;

/**
 * Short-lived scoped viewer grant registry for embedded `space-console` (`/embed-desktop`).
 * Tokens are delivered strictly via `_meta['hi0/viewer']` (never in model-visible text).
 */
export class McpViewerGrantStore {
  private readonly grantsByToken = new Map<string, McpViewerGrant>();
  private readonly tokenBySession = new Map<string, string>();
  private readonly ttlMs: number;
  private readonly reuseMarginMs: number;
  private readonly rotationGraceMs: number;

  constructor(
    ttlMs = DEFAULT_GRANT_TTL_MS,
    reuseMarginMs = GRANT_REUSE_MARGIN_MS,
    rotationGraceMs = GRANT_ROTATION_GRACE_MS,
  ) {
    this.ttlMs = ttlMs;
    this.reuseMarginMs = reuseMarginMs;
    this.rotationGraceMs = rotationGraceMs;
  }

  private pruneExpired(now = Date.now()): void {
    for (const [token, grant] of this.grantsByToken) {
      if (grant.expiresAt <= now) {
        this.grantsByToken.delete(token);
        if (this.tokenBySession.get(grant.sessionKey) === token) {
          this.tokenBySession.delete(grant.sessionKey);
        }
      }
    }
  }

  issue(sessionKey: string, userId: string, canControl = true): McpViewerGrant {
    const now = Date.now();
    this.pruneExpired(now);

    const existingToken = this.tokenBySession.get(sessionKey);
    if (existingToken) {
      const existing = this.grantsByToken.get(existingToken);
      if (
        existing &&
        existing.userId === userId &&
        existing.canControl === canControl &&
        existing.expiresAt - now > this.reuseMarginMs
      ) {
        return existing;
      }
      if (
        existing &&
        existing.userId === userId &&
        existing.canControl === canControl &&
        existing.expiresAt > now &&
        this.rotationGraceMs > 0
      ) {
        // Keep the predecessor token valid for a bounded grace window during proactive
        // rotation so an open MCP side-pane iframe can adopt the new token without 401 drops.
        existing.expiresAt = Math.min(existing.expiresAt, now + this.rotationGraceMs);
      } else {
        this.grantsByToken.delete(existingToken);
      }
      this.tokenBySession.delete(sessionKey);
    }

    if (this.grantsByToken.size >= MAX_ACTIVE_GRANTS) {
      const oldest = this.grantsByToken.keys().next().value;
      if (oldest !== undefined) {
        const dropped = this.grantsByToken.get(oldest);
        this.grantsByToken.delete(oldest);
        if (dropped && this.tokenBySession.get(dropped.sessionKey) === oldest) {
          this.tokenBySession.delete(dropped.sessionKey);
        }
      }
    }

    const token = randomBytes(32).toString('hex');
    const grant: McpViewerGrant = {
      token,
      sessionKey,
      userId,
      canControl,
      expiresAt: now + this.ttlMs,
    };
    this.grantsByToken.set(token, grant);
    this.tokenBySession.set(sessionKey, token);
    return grant;
  }

  validate(candidate: string | null | undefined): McpViewerGrant | null {
    if (!candidate || candidate.length < 16) return null;
    const now = Date.now();
    this.pruneExpired(now);
    const direct = this.grantsByToken.get(candidate);
    if (!direct || direct.expiresAt <= now) return null;
    const a = Buffer.from(direct.token, 'utf8');
    const b = Buffer.from(candidate, 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    return direct;
  }

  revokeSession(sessionKey: string): void {
    this.tokenBySession.delete(sessionKey);
    for (const [token, grant] of this.grantsByToken) {
      if (grant.sessionKey === sessionKey) {
        this.grantsByToken.delete(token);
      }
    }
  }

  size(): number {
    this.pruneExpired();
    return this.grantsByToken.size;
  }
}

export function resolveMcpAppCspDomains(
  httpOrigin: string,
  extraFrameOrigins?: readonly string[],
): {
  httpOrigin: string;
  wsOrigin: string;
  connectDomains: string[];
  frameDomains: string[];
} {
  let cleanHttp = httpOrigin.replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(cleanHttp)) {
    cleanHttp = `http://${cleanHttp}`;
  }
  const wsOrigin = cleanHttp.replace(/^http/i, 'ws');
  const connectDomains = new Set<string>([cleanHttp, wsOrigin]);
  const frameDomains = new Set<string>([cleanHttp]);
  const addLocalAliases = (originStr: string, includeConnect: boolean): void => {
    try {
      const parsed = new URL(originStr);
      const base = `${parsed.protocol}//${parsed.host}`;
      frameDomains.add(base);
      if (includeConnect) {
        connectDomains.add(base);
        connectDomains.add(base.replace(/^http/i, 'ws'));
      }
      const portSuffix = parsed.port ? `:${parsed.port}` : '';
      const isLocalHost =
        parsed.hostname === '127.0.0.1' ||
        parsed.hostname === 'localhost' ||
        parsed.hostname === 'hi0.localhost';
      if (isLocalHost) {
        for (const host of ['127.0.0.1', 'localhost', 'hi0.localhost']) {
          const alt = `${parsed.protocol}//${host}${portSuffix}`;
          frameDomains.add(alt);
          if (includeConnect) {
            connectDomains.add(alt);
            connectDomains.add(alt.replace(/^http/i, 'ws'));
          }
        }
      }
    } catch {
      // Keep base origins
    }
  };
  addLocalAliases(cleanHttp, true);
  if (extraFrameOrigins) {
    for (const rawExtra of extraFrameOrigins) {
      const trimmed = rawExtra.trim().replace(/\/+$/, '');
      if (/^https?:\/\//i.test(trimmed)) {
        addLocalAliases(trimmed, false);
      }
    }
  }
  return {
    httpOrigin: cleanHttp,
    wsOrigin,
    connectDomains: Array.from(connectDomains),
    frameDomains: Array.from(frameDomains),
  };
}

interface CachedHtmlBundle {
  html: string;
  mtimeMs: number;
  size: number;
}

const cachedHtmlPaths = new Map<string, string>();
const cachedHtmlBundles = new Map<string, CachedHtmlBundle>();

function resolveBundledHtmlPath(filename: string, envVar: string): string | null {
  const envOverride = (process.env[envVar] ?? '').trim();
  if (envOverride && existsSync(envOverride)) {
    return envOverride;
  }
  const cached = cachedHtmlPaths.get(filename);
  if (cached && existsSync(cached)) {
    return cached;
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [join(here, filename), join(here, '..', 'dist', filename)];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      cachedHtmlPaths.set(filename, candidate);
      return candidate;
    }
  }
  return null;
}

async function resolveBundledHtmlPathAsync(
  filename: string,
  envVar: string,
): Promise<{ path: string; stat: Stats } | null> {
  const envOverride = (process.env[envVar] ?? '').trim();
  if (envOverride) {
    try {
      const st = await fsPromises.stat(envOverride);
      if (st.isFile()) {
        return { path: envOverride, stat: st };
      }
    } catch {
      // Fall through to cache eviction and null return when explicit override is missing
    }
    cachedHtmlBundles.delete(envOverride);
    return null;
  }

  const cached = cachedHtmlPaths.get(filename);
  if (cached) {
    try {
      const st = await fsPromises.stat(cached);
      if (st.isFile()) {
        return { path: cached, stat: st };
      }
    } catch {
      cachedHtmlPaths.delete(filename);
      cachedHtmlBundles.delete(cached);
    }
  }

  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [join(here, filename), join(here, '..', 'dist', filename)];
  for (const candidate of candidates) {
    try {
      const st = await fsPromises.stat(candidate);
      if (st.isFile()) {
        cachedHtmlPaths.set(filename, candidate);
        return { path: candidate, stat: st };
      }
    } catch {
      cachedHtmlBundles.delete(candidate);
    }
  }
  return null;
}

export function buildMcpAppResourceDescriptors(
  httpOrigin: string,
  extraFrameOrigins?: readonly string[],
): Array<{
  uri: string;
  name: string;
  description: string;
  mimeType: string;
  _meta: Record<string, unknown>;
}> {
  const { connectDomains, frameDomains } = resolveMcpAppCspDomains(httpOrigin, extraFrameOrigins);
  return [
    {
      uri: HI0_MCP_APP_RESOURCE_URI,
      name: 'Hi0 Computer Live Desktop',
      description:
        'Live Wayland desktop stage for Hi0 Computer embedding space-console.',
      mimeType: MCP_APP_MIME_TYPE,
      _meta: {
        ui: {
          csp: { connectDomains, frameDomains },
          prefersBorder: false,
        },
      },
    },
  ];
}

interface McpAppResourceReadResult {
  contents: Array<{
    uri: string;
    mimeType: string;
    text: string;
    _meta: Record<string, unknown>;
  }>;
}

function formatMcpAppResourceResult(
  uri: string,
  html: string,
  httpOrigin: string,
  extraFrameOrigins?: readonly string[],
): McpAppResourceReadResult {
  const { connectDomains, frameDomains } = resolveMcpAppCspDomains(httpOrigin, extraFrameOrigins);
  return {
    contents: [
      {
        uri,
        mimeType: MCP_APP_MIME_TYPE,
        text: html,
        _meta: {
          ui: {
            csp: { connectDomains, frameDomains },
            prefersBorder: false,
          },
        },
      },
    ],
  };
}

export function readHi0McpAppResourceByUri(
  uri: string,
  httpOrigin: string,
  extraFrameOrigins?: readonly string[],
): McpAppResourceReadResult | null {
  if (uri !== HI0_MCP_APP_RESOURCE_URI) {
    return null;
  }
  const htmlPath = resolveBundledHtmlPath('mcp-app-live.html', 'HI0_MCP_APP_HTML');
  if (!htmlPath) return null;
  let html: string;
  try {
    html = readFileSync(htmlPath, 'utf8');
  } catch {
    return null;
  }
  return formatMcpAppResourceResult(uri, html, httpOrigin, extraFrameOrigins);
}

export async function readHi0McpAppResourceByUriAsync(
  uri: string,
  httpOrigin: string,
  extraFrameOrigins?: readonly string[],
): Promise<McpAppResourceReadResult | null> {
  if (uri !== HI0_MCP_APP_RESOURCE_URI) {
    return null;
  }
  const resolved = await resolveBundledHtmlPathAsync('mcp-app-live.html', 'HI0_MCP_APP_HTML');
  if (!resolved) return null;

  const cached = cachedHtmlBundles.get(resolved.path);
  let html: string;
  if (cached && cached.mtimeMs === resolved.stat.mtimeMs && cached.size === resolved.stat.size) {
    html = cached.html;
  } else {
    try {
      html = await fsPromises.readFile(resolved.path, 'utf8');
    } catch {
      cachedHtmlBundles.delete(resolved.path);
      return null;
    }
    cachedHtmlBundles.set(resolved.path, {
      html,
      mtimeMs: resolved.stat.mtimeMs,
      size: resolved.stat.size,
    });
  }
  return formatMcpAppResourceResult(uri, html, httpOrigin, extraFrameOrigins);
}

export interface McpAppLiveControllerDeps {
  arbiter: Pick<InputArbiter, 'getSnapshot'>;
  vm?: {
    status: () => Promise<VmStatus>;
  };
  grantStore: McpViewerGrantStore;
  getHttpOrigin: () => string;
}

export function createMcpAppLiveController(deps: McpAppLiveControllerDeps) {
  const toViewerMeta = (grant: McpViewerGrant): McpViewerMeta => {
    const { httpOrigin } = resolveMcpAppCspDomains(deps.getHttpOrigin());
    const snap = deps.arbiter.getSnapshot();
    const embedUrl = `${httpOrigin}/embed-desktop?embed=1&mcp=1&token=${encodeURIComponent(grant.token)}`;
    return {
      httpUrl: httpOrigin,
      embedUrl,
      token: grant.token,
      expiresAt: grant.expiresAt,
      canControl: grant.canControl,
      controlState: snap.state,
      epoch: snap.epoch,
    };
  };

  const buildViewerMeta = (
    sessionKey: string,
    userId: string,
    canControl = true,
  ): McpViewerMeta => {
    const grant = deps.grantStore.issue(sessionKey, userId, canControl);
    return toViewerMeta(grant);
  };

  const handleEntrypointLaunch = async (ctx: {
    sessionKey: string;
    userId: string;
    canControl?: boolean;
  }): Promise<{
    isError: boolean;
    content: Array<Record<string, unknown>>;
    structuredContent: Record<string, unknown>;
    _meta: Record<string, unknown>;
  }> => {
    const snap = deps.arbiter.getSnapshot();
    const vmSt = deps.vm ? await deps.vm.status().catch(() => null) : null;
    const viewerMeta = buildViewerMeta(ctx.sessionKey, ctx.userId, ctx.canControl ?? true);
    const payload = {
      ok: true,
      mode: 'live_viewer',
      state: {
        controlState: snap.state,
        epoch: snap.epoch,
        locked: snap.locked,
        vmRunning: Boolean(vmSt?.vmRunning),
        waylandReady: Boolean(vmSt?.waylandReady),
      },
    };
    return {
      isError: false,
      content: [{ type: 'text', text: JSON.stringify(payload) }],
      structuredContent: payload,
      _meta: { 'hi0/viewer': viewerMeta },
    };
  };

  return {
    buildViewerMeta,
    handleEntrypointLaunch,
    revokeSession: (sessionKey: string) => deps.grantStore.revokeSession(sessionKey),
    activeGrantCount: () => deps.grantStore.size(),
  };
}
