import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ControlState } from '@hi0/protocol';
import type { WebSocket } from 'ws';
import type { InputArbiter } from './arbiter.js';
import type { McpToolSchemaDescriptor } from './mcp-runtime.js';
import type { ShadowCompositor } from './shadow-compositor.js';
import type { VmStatus } from './vm-driver.js';

export const MCP_APP_EXTENSION_ID = 'io.modelcontextprotocol/ui';
export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';
export const HI0_MCP_APP_RESOURCE_URI = 'ui://hi0/live-desktop.html';

export const HI0_MCP_APP_HIDDEN_TOOL_NAMES = [
  'hi0_app_frame',
  'hi0_app_control',
  'hi0_app_input',
] as const;

export type Hi0McpAppHiddenToolName = (typeof HI0_MCP_APP_HIDDEN_TOOL_NAMES)[number];

const HI0_MCP_APP_HIDDEN_TOOL_SET = new Set<string>(HI0_MCP_APP_HIDDEN_TOOL_NAMES);

export function isHi0McpAppHiddenTool(name: string): name is Hi0McpAppHiddenToolName {
  return HI0_MCP_APP_HIDDEN_TOOL_SET.has(name);
}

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

const APP_ONLY_TOOL_DEFINITIONS: readonly McpAppToolListItem[] = [
  {
    name: 'hi0_app_frame',
    description: 'Internal MCP App bridge: fetch live desktop frame and control state.',
    inputSchema: {
      type: 'object',
      properties: {
        sinceSeq: { type: 'number' },
        quality: { type: 'number' },
        theme: { type: 'string', enum: ['dark', 'light'] },
        windowId: { type: 'string' },
        viewerToken: { type: 'string' },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'hi0_app_control',
    description: 'Internal MCP App bridge: trigger takeover, handback, or window focus.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['takeover', 'handback', 'focus_window', 'launch_app', 'refresh_grant'],
        },
        windowId: { type: 'string' },
        appId: { type: 'string', enum: ['chromium', 'foot'] },
        viewerToken: { type: 'string' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'hi0_app_input',
    description: 'Internal MCP App bridge: forward human pointer/keyboard input while in HUMAN_TAKEOVER.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: [
            'click',
            'double_click',
            'right_click',
            'move',
            'mouse_down',
            'mouse_up',
            'scroll',
            'type',
            'key',
          ],
        },
        x: { type: 'number' },
        y: { type: 'number' },
        deltaX: { type: 'number' },
        deltaY: { type: 'number' },
        text: { type: 'string' },
        key: { type: 'string' },
        viewerToken: { type: 'string' },
      },
      required: ['kind'],
      additionalProperties: false,
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
];

// Antigravity deduplicates aux_pane tabs per tool name, so only hi0_execute owns the
// Code Mode aux_pane + global entrypoints (avoiding duplicate "Hi0 Computer" side-pane tabs).
const ANTIGRAVITY_AUX_PANE_TOOLS = new Set(['hi0_execute', 'ui_screenshot']);
const ANTIGRAVITY_GLOBAL_ENTRYPOINT_TOOLS = new Set(['hi0_execute']);
const ANTIGRAVITY_INLINE_VIEW_TOOLS = new Set(['human_takeover']);
// OpenAI ChatGPT.app / Codex (@openai/mcp-extensions): mirror single canonical entrypoint on hi0_execute.
const OPENAI_ENTRYPOINT_TOOLS = new Set(['hi0_execute', 'ui_screenshot']);
const OPENAI_GLOBAL_ENTRYPOINT_TOOLS = new Set(['hi0_execute']);
const OPENAI_INLINE_VIEW_TOOLS = new Set(['human_takeover']);
const INLINE_HOST_VIEW_TOOLS = new Set(['hi0_screenshot', 'human_takeover', 'ui_screenshot']);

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

  const mapped: McpAppToolListItem[] = baseTools.map((t) => {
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

    // Inline-only SEP-1865 hosts (Claude Desktop, etc.):
    // Do NOT attach UI to high-frequency `hi0_execute` to prevent chat bubble spam.
    if (INLINE_HOST_VIEW_TOOLS.has(t.name)) {
      item._meta = {
        ui: { resourceUri: HI0_MCP_APP_RESOURCE_URI },
        'ui/resourceUri': HI0_MCP_APP_RESOURCE_URI,
      };
    }
    return item;
  });

  if (profile !== 'none') {
    mapped.push(...APP_ONLY_TOOL_DEFINITIONS);
  }
  return mapped;
}

export interface McpViewerGrant {
  token: string;
  sessionKey: string;
  userId: string;
  canControl: boolean;
  expiresAt: number;
}

export interface McpViewerMeta {
  wsUrl: string;
  httpUrl: string;
  token: string;
  expiresAt: number;
  canControl: boolean;
  controlState: string;
  epoch: number;
}

const DEFAULT_GRANT_TTL_MS = 60 * 60 * 1000;
const GRANT_REUSE_MARGIN_MS = 10 * 60 * 1000;
const MAX_ACTIVE_GRANTS = 128;

/**
 * Short-lived scoped viewer grant registry for `/ws/mcp-viewer`.
 * Tokens are only delivered to MCP App iframes via `_meta['hi0/viewer']` (never in model-visible text).
 */
export class McpViewerGrantStore {
  private readonly grantsByToken = new Map<string, McpViewerGrant>();
  private readonly tokenBySession = new Map<string, string>();
  private readonly ttlMs: number;

  constructor(ttlMs = DEFAULT_GRANT_TTL_MS) {
    this.ttlMs = ttlMs;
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
        existing.expiresAt - now > GRANT_REUSE_MARGIN_MS
      ) {
        return existing;
      }
      this.grantsByToken.delete(existingToken);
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
    const token = this.tokenBySession.get(sessionKey);
    if (!token) return;
    this.tokenBySession.delete(sessionKey);
    this.grantsByToken.delete(token);
  }

  size(): number {
    this.pruneExpired();
    return this.grantsByToken.size;
  }
}

export function resolveMcpAppCspDomains(httpOrigin: string): {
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
  try {
    const parsed = new URL(cleanHttp);
    const portSuffix = parsed.port ? `:${parsed.port}` : '';
    const isLocalHost =
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === 'localhost' ||
      parsed.hostname === 'hi0.localhost';
    if (isLocalHost) {
      for (const host of ['127.0.0.1', 'localhost', 'hi0.localhost']) {
        const alt = `${parsed.protocol}//${host}${portSuffix}`;
        frameDomains.add(alt);
        connectDomains.add(alt);
        connectDomains.add(alt.replace(/^http/i, 'ws'));
      }
    }
  } catch {
    // Keep base origins
  }
  return {
    httpOrigin: cleanHttp,
    wsOrigin,
    connectDomains: Array.from(connectDomains),
    frameDomains: Array.from(frameDomains),
  };
}

const cachedHtmlPaths = new Map<string, string>();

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

export function buildMcpAppResourceDescriptors(
  httpOrigin: string,
): Array<{
  uri: string;
  name: string;
  description: string;
  mimeType: string;
  _meta: Record<string, unknown>;
}> {
  const { connectDomains, frameDomains } = resolveMcpAppCspDomains(httpOrigin);
  return [
    {
      uri: HI0_MCP_APP_RESOURCE_URI,
      name: 'Hi0 Computer Live Desktop',
      description:
        'Live Wayland desktop stage for Hi0 Computer with window switching and Human Takeover.',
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

export function readHi0McpAppResourceByUri(
  uri: string,
  httpOrigin: string,
): {
  contents: Array<{
    uri: string;
    mimeType: string;
    text: string;
    _meta: Record<string, unknown>;
  }>;
} | null {
  if (uri !== HI0_MCP_APP_RESOURCE_URI) {
    return null;
  }
  const htmlPath = resolveBundledHtmlPath('mcp-app-live.html', 'HI0_MCP_APP_HTML');
  const prefersBorder = false;
  if (!htmlPath) return null;
  let html: string;
  try {
    html = readFileSync(htmlPath, 'utf8');
  } catch {
    return null;
  }
  const { connectDomains, frameDomains } = resolveMcpAppCspDomains(httpOrigin);
  const csp: Record<string, unknown> = { connectDomains, frameDomains };
  return {
    contents: [
      {
        uri,
        mimeType: MCP_APP_MIME_TYPE,
        text: html,
        _meta: {
          ui: {
            csp,
            prefersBorder,
          },
        },
      },
    ],
  };
}

export interface ViewerAgentCursor {
  seq: number;
  x: number;
  y: number;
  width: number;
  height: number;
  kind: string;
  from?: { x: number; y: number };
  to?: { x: number; y: number };
  windowKey?: string;
  agentName: string;
  agentColor?: string;
  label: string;
  at: number;
}

export interface ViewerActivitySummary {
  actionId: string;
  agentName: string;
  agentColor?: string;
  tool: string;
  status: 'running' | 'ok' | 'error' | 'blocked';
  phase?: string;
  summary: string;
  language?: string;
  codePreview?: string;
  outputTail?: string;
  elapsedMs?: number;
  startedAt: number;
  deliverables?: Array<{ path: string; title: string }>;
}

export interface McpAppLiveControllerDeps {
  arbiter: Pick<InputArbiter, 'getSnapshot' | 'attachHumanController'>;
  shadow?: ShadowCompositor | null;
  vm?: {
    status: () => Promise<VmStatus>;
    setGuestClipboard?: (text: string) => Promise<void>;
  };
  grantStore: McpViewerGrantStore;
  getHttpOrigin: () => string;
  getActivePhase: () => string | null;
  getActivitySnapshot?: () => {
    liveActivity: ViewerActivitySummary | null;
    recentActivities: ViewerActivitySummary[];
  };
  performHumanTakeover: (clientId: string, locked?: boolean) => void | Promise<void>;
  performHumanHandback: (clientId: string, clearClipboard?: boolean) => Promise<{ clipboardCleared: boolean }>;
  launchQuickApp?: (appId: 'chromium' | 'foot') => Promise<{ ok: boolean; error?: string }>;
}

interface ViewerWindowBadge {
  id: string;
  title: string;
  appId?: string;
  x: number;
  y: number;
  width: number;
  height: number;
  focused?: boolean;
  maximized?: boolean;
  order?: number;
}

export interface McpAppStateSnapshot {
  controlState: ControlState;
  epoch: number;
  locked: boolean;
  takeoverReason: string | null;
  takeoverKind: string | null;
  activePhase: string | null;
  vmRunning: boolean;
  waylandReady: boolean;
  width: number;
  height: number;
  windows: ViewerWindowBadge[];
  cursor?: ViewerAgentCursor | null;
  liveActivity?: ViewerActivitySummary | null;
  recentActivities?: ViewerActivitySummary[];
}

const CURSOR_TTL_MS = 5_500;
const ALLOWED_QUICK_LAUNCH_APPS = new Set<'chromium' | 'foot'>([
  'chromium',
  'foot',
]);

export function createMcpAppLiveController(deps: McpAppLiveControllerDeps) {
  const activeSockets = new Set<WebSocket>();
  const statePushers = new Set<() => void>();
  let statePushTimer: ReturnType<typeof setTimeout> | null = null;
  let cursorSeq = 0;
  let latestCursor: ViewerAgentCursor | null = null;

  const notifyStateChanged = (): void => {
    if (statePushers.size === 0) return;
    if (statePushTimer) return;
    statePushTimer = setTimeout(() => {
      statePushTimer = null;
      for (const push of statePushers) {
        try {
          push();
        } catch {
          // Ignore individual socket failure
        }
      }
    }, 24);
    statePushTimer.unref?.();
  };

  const getFreshCursor = (): ViewerAgentCursor | null => {
    if (!latestCursor) return null;
    if (Date.now() - latestCursor.at > CURSOR_TTL_MS) return null;
    return latestCursor;
  };

  const broadcastCursorToSockets = (cursor: ViewerAgentCursor): void => {
    const payload = JSON.stringify({ type: 'cursor', cursor });
    for (const sock of activeSockets) {
      if (sock.readyState !== sock.OPEN) continue;
      try {
        sock.send(payload);
      } catch {
        // Ignore write error on closing socket
      }
    }
  };

  const notifyAgentCursor = (input: {
    x: number;
    y: number;
    width?: number;
    height?: number;
    kind?: string;
    from?: { x: number; y: number };
    to?: { x: number; y: number };
    windowKey?: string;
    agentName?: string;
    agentColor?: string;
    label?: string;
  }): ViewerAgentCursor => {
    const w =
      typeof input.width === 'number' && Number.isFinite(input.width)
        ? Math.max(0, Math.round(input.width))
        : 0;
    const h =
      typeof input.height === 'number' && Number.isFinite(input.height)
        ? Math.max(0, Math.round(input.height))
        : 0;
    const rawX = typeof input.x === 'number' && Number.isFinite(input.x) ? input.x : 0;
    const rawY = typeof input.y === 'number' && Number.isFinite(input.y) ? input.y : 0;
    const tipX = input.to ? Math.round(input.to.x) : Math.round(rawX + (w > 4 ? w * 0.5 : 0));
    const tipY = input.to ? Math.round(input.to.y) : Math.round(rawY + (h > 4 ? h * 0.5 : 0));
    const next: ViewerAgentCursor = {
      seq: ++cursorSeq,
      x: tipX,
      y: tipY,
      width: w,
      height: h,
      kind: (input.kind || 'move').slice(0, 32),
      ...(input.from ? { from: { x: Math.round(input.from.x), y: Math.round(input.from.y) } } : {}),
      ...(input.to ? { to: { x: Math.round(input.to.x), y: Math.round(input.to.y) } } : {}),
      ...(input.windowKey ? { windowKey: input.windowKey } : {}),
      agentName: (input.agentName || 'Agent').trim().slice(0, 40) || 'Agent',
      ...(input.agentColor ? { agentColor: input.agentColor.slice(0, 24) } : {}),
      label: (input.label || deps.getActivePhase() || '').trim().slice(0, 80),
      at: Date.now(),
    };
    latestCursor = next;
    broadcastCursorToSockets(next);
    return next;
  };

  const updateAgentCursorLabel = (label: string, agentName?: string, agentColor?: string): void => {
    const fresh = getFreshCursor();
    if (!fresh) return;
    // Never overwrite a stale static pointer with unrelated code-mode phase text or extend its TTL
    if (Date.now() - fresh.at > 1_200) return;
    const next: ViewerAgentCursor = {
      ...fresh,
      seq: ++cursorSeq,
      label: label.trim().slice(0, 80),
      ...(agentName ? { agentName: agentName.trim().slice(0, 40) } : {}),
      ...(agentColor ? { agentColor: agentColor.slice(0, 24) } : {}),
    };
    latestCursor = next;
    broadcastCursorToSockets(next);
  };
  const VM_STATUS_CACHE_TTL_MS = 3_000;
  let cachedVmStatus: {
    at: number;
    status: VmStatus | null;
    state: ControlState;
    epoch: number;
    locked: boolean;
  } | null = null;
  let vmStatusInFlight: Promise<VmStatus | null> | null = null;

  const invalidateVmStatusCache = (): void => {
    cachedVmStatus = null;
  };

  const getCachedVmStatus = async (snap: {
    state: ControlState;
    epoch: number;
    locked: boolean;
  }): Promise<VmStatus | null> => {
    if (!deps.vm) return null;
    const now = Date.now();
    if (
      cachedVmStatus &&
      now - cachedVmStatus.at < VM_STATUS_CACHE_TTL_MS &&
      cachedVmStatus.state === snap.state &&
      cachedVmStatus.epoch === snap.epoch &&
      cachedVmStatus.locked === snap.locked
    ) {
      return cachedVmStatus.status;
    }
    if (vmStatusInFlight) {
      return vmStatusInFlight;
    }
    const reqSnap = { state: snap.state, epoch: snap.epoch, locked: snap.locked };
    vmStatusInFlight = deps.vm
      .status()
      .catch(() => null)
      .then((st) => {
        cachedVmStatus = {
          at: Date.now(),
          status: st,
          state: reqSnap.state,
          epoch: reqSnap.epoch,
          locked: reqSnap.locked,
        };
        return st;
      })
      .finally(() => {
        vmStatusInFlight = null;
      });
    return vmStatusInFlight;
  };

  const toViewerMeta = (grant: McpViewerGrant): McpViewerMeta => {
    const { httpOrigin, wsOrigin } = resolveMcpAppCspDomains(deps.getHttpOrigin());
    const snap = deps.arbiter.getSnapshot();
    return {
      wsUrl: `${wsOrigin}/ws/mcp-viewer`,
      httpUrl: httpOrigin,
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

  const captureShadowFrame = async (opts: {
    windowKey: string | null;
    quality: number;
    matteTheme: 'dark' | 'light';
  }) => {
    if (!deps.shadow) return null;
    const maybeAsync = (
      deps.shadow as ShadowCompositor & {
        captureActiveWindowJpegAsync?: (
          options: typeof opts,
        ) => Promise<ReturnType<ShadowCompositor['captureActiveWindowJpeg']>>;
      }
    ).captureActiveWindowJpegAsync;
    if (typeof maybeAsync === 'function') {
      return await maybeAsync.call(deps.shadow, opts);
    }
    return deps.shadow.captureActiveWindowJpeg(opts);
  };

  const buildStateSnapshot = async (): Promise<McpAppStateSnapshot> => {
    const snap = deps.arbiter.getSnapshot();
    const vmSt = await getCachedVmStatus(snap);
    const viewport = deps.shadow?.getViewport() ?? { width: 1280, height: 800 };
    const stageSnap = deps.shadow?.getStageSnapshot();
    const windows: ViewerWindowBadge[] = (stageSnap?.windows ?? [])
      .filter((w) => !w.minimized)
      .sort((a, b) => a.order - b.order)
      .map((w) => ({
        id: w.key,
        title: w.title || w.appId || w.key,
        appId: w.appId,
        x: w.x,
        y: w.y,
        width: w.width,
        height: w.height,
        focused: Boolean(w.focused),
        maximized: Boolean(w.maximized),
        order: w.order,
      }));

    const actSnap = deps.getActivitySnapshot?.();
    return {
      controlState: snap.state,
      epoch: snap.epoch,
      locked: snap.locked,
      takeoverReason: snap.takeover?.reason ?? null,
      takeoverKind: snap.takeover?.kind ?? null,
      activePhase: deps.getActivePhase(),
      vmRunning: Boolean(vmSt?.vmRunning),
      waylandReady: Boolean(vmSt?.waylandReady || deps.shadow?.isConnected()),
      width: viewport.width,
      height: viewport.height,
      windows,
      cursor: snap.state === 'AGENT_CONTROL' ? getFreshCursor() : null,
      ...(actSnap
        ? {
            liveActivity: actSnap.liveActivity,
            recentActivities: actSnap.recentActivities,
          }
        : {}),
    };
  };

  const canViewerAccessLiveStage = (clientId: string): boolean => {
    const snap = deps.arbiter.getSnapshot();
    if (snap.state === 'PAUSED') return false;
    if (snap.state === 'AGENT_CONTROL') return true;
    if (snap.state === 'HUMAN_TAKEOVER' && snap.idleYielded) return true;
    return snap.controllerClientId === null || snap.controllerClientId === clientId;
  };

  const dispatchTakeoverGatedInput = async (
    input: Record<string, unknown>,
    clientId: string,
  ): Promise<{ ok: boolean; error?: string }> => {
    const snap = deps.arbiter.getSnapshot();
    const isLockedTakeover = snap.state === 'HUMAN_TAKEOVER' && snap.locked;
    const isAwaitingHuman = snap.state === 'AWAITING_HUMAN';
    if (!isLockedTakeover && !isAwaitingHuman) {
      return { ok: false, error: 'TAKEOVER_REQUIRED: Click Take Over before sending input.' };
    }
    if (snap.controllerClientId === null) {
      try {
        deps.arbiter.attachHumanController(clientId);
      } catch {
        return { ok: false, error: 'TAKEOVER_REQUIRED: Unable to attach human controller.' };
      }
    } else if (snap.controllerClientId !== clientId) {
      return {
        ok: false,
        error: 'CONTROL_NOT_OWNED: Another human controller holds active takeover.',
      };
    }
    if (!deps.shadow) {
      return { ok: false, error: 'Display compositor is not connected.' };
    }
    const kind = typeof input.kind === 'string' ? input.kind : '';
    const x = typeof input.x === 'number' && Number.isFinite(input.x) ? Math.round(input.x) : 0;
    const y = typeof input.y === 'number' && Number.isFinite(input.y) ? Math.round(input.y) : 0;

    if (kind === 'click') {
      await deps.shadow.pointerAction({ action: 'click', x, y, button: 'left' });
    } else if (kind === 'double_click') {
      await deps.shadow.pointerAction({ action: 'dblclick', x, y, button: 'left' });
    } else if (kind === 'right_click') {
      await deps.shadow.pointerAction({ action: 'click', x, y, button: 'right' });
    } else if (kind === 'move') {
      await deps.shadow.pointerAction({ action: 'move', x, y });
    } else if (kind === 'mouse_down') {
      await deps.shadow.pointerAction({ action: 'down', x, y, button: 'left' });
    } else if (kind === 'mouse_up') {
      await deps.shadow.pointerAction({ action: 'up', x, y, button: 'left' });
    } else if (kind === 'scroll') {
      const deltaX = typeof input.deltaX === 'number' && Number.isFinite(input.deltaX) ? input.deltaX : 0;
      const deltaY = typeof input.deltaY === 'number' && Number.isFinite(input.deltaY) ? input.deltaY : 120;
      await deps.shadow.pointerAction({ action: 'wheel', x, y, deltaX, deltaY });
    } else if (kind === 'type') {
      const text = typeof input.text === 'string' ? input.text : '';
      if (text) {
        await deps.shadow.typeText(text, {
          clipboardCopy: deps.vm?.setGuestClipboard
            ? async (txt) => deps.vm!.setGuestClipboard!(txt)
            : undefined,
        });
      }
    } else if (kind === 'key') {
      const key = typeof input.key === 'string' ? input.key.trim() : '';
      if (key) {
        await deps.shadow.pointerAction({ action: 'key', key });
      }
    } else {
      return { ok: false, error: `Unsupported input kind: ${kind}` };
    }
    return { ok: true };
  };

  const applyControlAction = async (
    action: string,
    clientId: string,
    windowId?: string,
    appId?: string,
  ): Promise<{ ok: boolean; state: McpAppStateSnapshot; error?: string }> => {
    const snap = deps.arbiter.getSnapshot();
    if (action === 'takeover') {
      if (
        snap.state === 'HUMAN_TAKEOVER' &&
        snap.locked &&
        snap.controllerClientId !== null &&
        snap.controllerClientId !== clientId
      ) {
        return {
          ok: false,
          state: await buildStateSnapshot(),
          error: 'CONTROL_NOT_OWNED: Another human controller holds active takeover.',
        };
      }
      invalidateVmStatusCache();
      await deps.performHumanTakeover(clientId, true);
    } else if (action === 'handback') {
      if (snap.state !== 'HUMAN_TAKEOVER' && snap.state !== 'AWAITING_HUMAN') {
        return {
          ok: false,
          state: await buildStateSnapshot(),
          error: `INVALID_CONTROL_STATE: Cannot hand back from ${snap.state}.`,
        };
      }
      if (snap.controllerClientId !== null && snap.controllerClientId !== clientId) {
        return {
          ok: false,
          state: await buildStateSnapshot(),
          error: 'CONTROL_NOT_OWNED: Viewer does not hold active human takeover.',
        };
      }
      invalidateVmStatusCache();
      try {
        await deps.performHumanHandback(clientId, true);
      } catch (err) {
        return {
          ok: false,
          state: await buildStateSnapshot(),
          error: `CONTROL_NOT_OWNED: ${(err as Error).message}`,
        };
      }
    } else if (action === 'focus_window') {
      if (!canViewerAccessLiveStage(clientId)) {
        return {
          ok: false,
          state: await buildStateSnapshot(),
          error: 'HUMAN_IN_CONTROL: Another human controller holds active takeover.',
        };
      }
      if (deps.shadow && windowId) {
        await deps.shadow.windowAction({ windowId }, 'focus').catch(() => undefined);
      }
    } else if (action === 'launch_app') {
      if (!canViewerAccessLiveStage(clientId)) {
        return {
          ok: false,
          state: await buildStateSnapshot(),
          error: 'HUMAN_IN_CONTROL: Another human controller holds active takeover.',
        };
      }
      const cleanApp = (appId ?? '').trim() as 'chromium' | 'foot';
      if (!ALLOWED_QUICK_LAUNCH_APPS.has(cleanApp) || !deps.launchQuickApp) {
        return {
          ok: false,
          state: await buildStateSnapshot(),
          error: `Unsupported quick-launch app: ${appId ?? ''}`,
        };
      }
      invalidateVmStatusCache();
      const launched = await deps.launchQuickApp(cleanApp);
      if (!launched.ok) {
        return {
          ok: false,
          state: await buildStateSnapshot(),
          error: launched.error || `Failed to launch ${cleanApp}`,
        };
      }
    } else {
      return {
        ok: false,
        state: await buildStateSnapshot(),
        error: `Unknown control action: ${action}`,
      };
    }
    return { ok: true, state: await buildStateSnapshot() };
  };

  const handleHiddenToolCall = async (
    toolName: Hi0McpAppHiddenToolName,
    args: Record<string, unknown>,
    ctx: { sessionKey: string; userId: string; canControl?: boolean },
  ): Promise<{
    isError: boolean;
    content: Array<Record<string, unknown>>;
    structuredContent: Record<string, unknown>;
    _meta: Record<string, unknown>;
  }> => {
    // Dedicated Live Desktop viewer grant refresh works across all MCP Apps profiles (including
    // Claude Desktop `inline` and readonly users) even when the previous viewerToken expired or
    // the Hub restarted. Credentials remain strictly inside `_meta['hi0/viewer']`.
    if (toolName === 'hi0_app_control' && args.action === 'refresh_grant') {
      return await handleEntrypointLaunch(ctx);
    }

    const rawToken = typeof args.viewerToken === 'string' ? args.viewerToken.trim() : '';
    const grant = deps.grantStore.validate(rawToken);
    if (!grant || (ctx.userId && grant.userId !== ctx.userId)) {
      const errPayload = {
        ok: false,
        error: 'INVALID_VIEWER_TOKEN: Scoped MCP App viewer token required.',
      };
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify(errPayload) }],
        structuredContent: errPayload,
        _meta: {},
      };
    }

    const viewerMeta = toViewerMeta(grant);
    const clientId = `mcp-app:${grant.userId}`;

    if (toolName === 'hi0_app_frame') {
      if (!canViewerAccessLiveStage(clientId)) {
        const state = await buildStateSnapshot();
        const errPayload = {
          ok: false,
          error: 'HUMAN_IN_CONTROL: Live desktop frame capture blocked while another human controller holds takeover.',
          state,
        };
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify(errPayload) }],
          structuredContent: errPayload,
          _meta: { 'hi0/viewer': viewerMeta },
        };
      }

      const sinceSeq = typeof args.sinceSeq === 'number' && Number.isFinite(args.sinceSeq) ? args.sinceSeq : -1;
      const quality = typeof args.quality === 'number' && Number.isFinite(args.quality) ? args.quality : 90;

      if (deps.shadow && !deps.shadow.isConnected()) {
        await deps.shadow.ensureConnected(2500).catch(() => null);
      }
      const state = await buildStateSnapshot();
      const currentSeq = deps.shadow?.getCommitSeq() ?? -1;
      if (sinceSeq >= 0 && currentSeq >= 0 && currentSeq === sinceSeq) {
        const payload = {
          ok: true,
          unchanged: true,
          commitSeq: currentSeq,
          width: state.width,
          height: state.height,
          state,
        };
        return {
          isError: false,
          content: [{ type: 'text', text: JSON.stringify(payload) }],
          structuredContent: payload,
          _meta: { 'hi0/viewer': viewerMeta },
        };
      }

      const theme = args.theme === 'light' ? 'light' : 'dark';
      const requestedWindowId = typeof args.windowId === 'string' && args.windowId ? args.windowId : null;
      const frame = await captureShadowFrame({
        windowKey: requestedWindowId,
        quality,
        matteTheme: theme,
      });
      const payload = {
        ok: true,
        unchanged: false,
        hasWindow: Boolean(frame),
        commitSeq: frame?.commitSeq ?? currentSeq,
        width: frame?.width ?? 0,
        height: frame?.height ?? 0,
        offsetX: frame?.offsetX ?? 0,
        offsetY: frame?.offsetY ?? 0,
        windowId: frame?.windowId ?? null,
        ...(frame ? { dataBase64: frame.data.toString('base64'), mimeType: 'image/jpeg' } : {}),
        state,
      };
      return {
        isError: false,
        content: [{ type: 'text', text: JSON.stringify({ ok: true, commitSeq: payload.commitSeq, state }) }],
        structuredContent: payload,
        _meta: { 'hi0/viewer': viewerMeta },
      };
    }

    if (toolName === 'hi0_app_control') {
      if (!grant.canControl) {
        const errPayload = {
          ok: false,
          error: 'FORBIDDEN: Read-only viewer does not have desktop control permission.',
        };
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify(errPayload) }],
          structuredContent: errPayload,
          _meta: { 'hi0/viewer': viewerMeta },
        };
      }
      const action = typeof args.action === 'string' ? args.action : '';
      const windowId = typeof args.windowId === 'string' ? args.windowId : undefined;
      const appId = typeof args.appId === 'string' ? args.appId : undefined;
      const res = await applyControlAction(action, clientId, windowId, appId);
      const nextViewerMeta = toViewerMeta(grant);
      return {
        isError: !res.ok,
        content: [{ type: 'text', text: JSON.stringify(res) }],
        structuredContent: res,
        _meta: { 'hi0/viewer': nextViewerMeta },
      };
    }

    // hi0_app_input
    if (!grant.canControl) {
      const errPayload = {
        ok: false,
        error: 'FORBIDDEN: Read-only viewer does not have desktop control permission.',
      };
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify(errPayload) }],
        structuredContent: errPayload,
        _meta: { 'hi0/viewer': viewerMeta },
      };
    }
    const res = await dispatchTakeoverGatedInput(args, clientId);
    return {
      isError: !res.ok,
      content: [{ type: 'text', text: JSON.stringify(res) }],
      structuredContent: res,
      _meta: { 'hi0/viewer': viewerMeta },
    };
  };

  const FOCUS_DEBOUNCE_MS = 200;

  const attachWebSocket = (ws: WebSocket, grant: McpViewerGrant): void => {
    activeSockets.add(ws);
    const clientId = `mcp-app:${grant.userId}`;
    let lastFrameSig = '';
    let lastStateSig = '';
    let matteTheme: 'dark' | 'light' = 'dark';
    let pinnedWindowId: string | null = null;
    let autoTargetWindowId: string | null = null;
    let focusCandidateId: string | null = null;
    let focusCandidateSince = 0;
    let lastReconnectAttemptAt = 0;
    let lastFrameSentAt = 0;
    let commitPumpTimer: ReturnType<typeof setTimeout> | null = null;
    let pumping = false;
    let pendingCommitWhilePumping = false;
    let closed = false;
    const MIN_FRAME_INTERVAL_MS = 28;

    const sendJsonMsg = (obj: Record<string, unknown>) => {
      if (closed || ws.readyState !== ws.OPEN) return;
      try {
        ws.send(JSON.stringify(obj));
      } catch {
        // Ignore write error on closing socket
      }
    };

    const pushStateIfChanged = async (force = false): Promise<McpAppStateSnapshot | null> => {
      if (closed || ws.readyState !== ws.OPEN) return null;
      const base = await buildStateSnapshot();
      if (pinnedWindowId && !base.windows.some((w) => w.id === pinnedWindowId)) {
        pinnedWindowId = null;
      }
      const state = { ...base, pinnedWindowId };
      const sig = JSON.stringify(state);
      if (force || sig !== lastStateSig) {
        lastStateSig = sig;
        sendJsonMsg({ type: 'state', state });
      }
      return base;
    };

    const resolveTargetWindowId = (visibleWins: ViewerWindowBadge[]): string | null => {
      if (visibleWins.length === 0) {
        autoTargetWindowId = null;
        focusCandidateId = null;
        return null;
      }
      if (pinnedWindowId && visibleWins.some((w) => w.id === pinnedWindowId)) {
        focusCandidateId = null;
        return pinnedWindowId;
      }
      pinnedWindowId = null;
      const focusedId =
        visibleWins.find((w) => w.focused)?.id ?? visibleWins[visibleWins.length - 1]?.id ?? null;
      if (!autoTargetWindowId || !visibleWins.some((w) => w.id === autoTargetWindowId)) {
        autoTargetWindowId = focusedId;
        focusCandidateId = null;
        return autoTargetWindowId;
      }
      if (focusedId === autoTargetWindowId) {
        focusCandidateId = null;
        return autoTargetWindowId;
      }
      const now = Date.now();
      if (focusCandidateId !== focusedId) {
        focusCandidateId = focusedId;
        focusCandidateSince = now;
      } else if (now - focusCandidateSince >= FOCUS_DEBOUNCE_MS) {
        autoTargetWindowId = focusedId;
        focusCandidateId = null;
      }
      return autoTargetWindowId;
    };

    const pumpTick = async (forceFrame = false) => {
      if (closed || pumping || ws.readyState !== ws.OPEN) return;
      pumping = true;
      try {
        const state = await pushStateIfChanged(false);
        if (!deps.shadow) return;
        if (!deps.shadow.isConnected()) {
          const now = Date.now();
          if (state?.vmRunning && now - lastReconnectAttemptAt >= 1500) {
            lastReconnectAttemptAt = now;
            await deps.shadow.ensureConnected(2000).catch(() => null);
          }
          if (!deps.shadow.isConnected()) return;
        }
        const visibleWins = state?.windows ?? [];
        const targetWindowId = resolveTargetWindowId(visibleWins);
        const seq = deps.shadow.getCommitSeq();
        const winKey = visibleWins
          .map((w) => `${w.id}@${w.x},${w.y},${w.width}x${w.height}:${w.focused ? 1 : 0}`)
          .join('|');
        const frameSig = `${seq}:${targetWindowId ?? ''}:${winKey}:${matteTheme}`;
        if ((forceFrame || frameSig !== lastFrameSig) && ws.bufferedAmount < 512 * 1024 && canViewerAccessLiveStage(clientId)) {
          const captured = await captureShadowFrame({
            windowKey: targetWindowId,
            quality: 90,
            matteTheme,
          });
          if (!closed && ws.readyState === ws.OPEN) {
            lastFrameSig = frameSig;
            lastFrameSentAt = Date.now();
            if (captured) {
              sendJsonMsg({
                type: 'frame_meta',
                commitSeq: captured.commitSeq,
                width: captured.width,
                height: captured.height,
                offsetX: captured.offsetX,
                offsetY: captured.offsetY,
                windowId: captured.windowId,
              });
              ws.send(captured.data, { binary: true });
            } else {
              sendJsonMsg({ type: 'no_window' });
            }
          }
        }
      } finally {
        pumping = false;
        if (pendingCommitWhilePumping && !closed) {
          pendingCommitWhilePumping = false;
          scheduleCommitPump();
        }
      }
    };

    const scheduleCommitPump = () => {
      if (closed || ws.readyState !== ws.OPEN) return;
      if (pumping) {
        pendingCommitWhilePumping = true;
        return;
      }
      const elapsed = Date.now() - lastFrameSentAt;
      if (elapsed >= MIN_FRAME_INTERVAL_MS) {
        if (commitPumpTimer) {
          clearTimeout(commitPumpTimer);
          commitPumpTimer = null;
        }
        void pumpTick(false);
        return;
      }
      if (!commitPumpTimer) {
        commitPumpTimer = setTimeout(() => {
          commitPumpTimer = null;
          void pumpTick(false);
        }, MIN_FRAME_INTERVAL_MS - elapsed);
        commitPumpTimer.unref?.();
      }
    };

    const unsubscribeCommit = deps.shadow?.onCommit?.(() => {
      scheduleCommitPump();
    });
    const pushStateNow = () => {
      if (closed || ws.readyState !== ws.OPEN) return;
      void pushStateIfChanged(false);
    };
    statePushers.add(pushStateNow);

    void (async () => {
      if (deps.shadow && !deps.shadow.isConnected()) {
        lastReconnectAttemptAt = Date.now();
        await deps.shadow.ensureConnected(2500).catch(() => null);
      }
      await pushStateIfChanged(true);
      await pumpTick(true);
    })();

    // Fallback heartbeat for activity/window state sync and reconnect checks (commits push immediately!)
    const interval = setInterval(() => {
      void pumpTick(false);
    }, 180);
    interval.unref?.();

    let wsTaskChain: Promise<void> = Promise.resolve();
    const enqueueWsTask = (fn: () => Promise<void>): void => {
      wsTaskChain = wsTaskChain
        .then(async () => {
          if (!closed) await fn();
        })
        .catch(() => {
          // Keep queue alive across transient errors
        });
    };

    ws.on('message', (raw) => {
      if (closed) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(raw)) as Record<string, unknown>;
      } catch {
        return;
      }
      const type = typeof msg.type === 'string' ? msg.type : '';
      if (type === 'theme') {
        const nextTheme = msg.theme === 'light' ? 'light' : 'dark';
        if (nextTheme !== matteTheme) {
          matteTheme = nextTheme;
          void pumpTick(true);
        }
      } else if (type === 'pin_window') {
        const windowId = typeof msg.windowId === 'string' && msg.windowId ? msg.windowId : null;
        pinnedWindowId = windowId;
        focusCandidateId = null;
        enqueueWsTask(async () => {
          if (windowId) {
            autoTargetWindowId = windowId;
            if (grant.canControl) {
              await applyControlAction('focus_window', clientId, windowId);
            }
          }
          await pushStateIfChanged(true);
          await pumpTick(true);
        });
      } else if (type === 'focus_window') {
        if (!grant.canControl) {
          sendJsonMsg({
            type: 'error',
            error: 'FORBIDDEN: Read-only viewer does not have desktop control permission.',
          });
          return;
        }
        const windowId = typeof msg.windowId === 'string' && msg.windowId ? msg.windowId : undefined;
        pinnedWindowId = windowId ?? null;
        focusCandidateId = null;
        enqueueWsTask(async () => {
          await applyControlAction('focus_window', clientId, windowId);
          await pushStateIfChanged(true);
          await pumpTick(true);
        });
      } else if (type === 'takeover' || type === 'handback') {
        if (!grant.canControl) {
          sendJsonMsg({
            type: 'error',
            error: 'FORBIDDEN: Read-only viewer does not have desktop control permission.',
          });
          return;
        }
        enqueueWsTask(async () => {
          await applyControlAction(type, clientId);
          await pushStateIfChanged(true);
        });
      } else if (type === 'launch_app') {
        if (!grant.canControl) {
          sendJsonMsg({
            type: 'error',
            error: 'FORBIDDEN: Read-only viewer does not have desktop control permission.',
          });
          return;
        }
        const appId = typeof msg.appId === 'string' ? msg.appId : undefined;
        enqueueWsTask(async () => {
          const r = await applyControlAction('launch_app', clientId, undefined, appId);
          if (!r.ok && r.error) {
            sendJsonMsg({ type: 'error', error: r.error });
          }
          await pushStateIfChanged(true);
          await pumpTick(true);
        });
      } else if (type === 'input') {
        if (!grant.canControl) {
          sendJsonMsg({
            type: 'error',
            error: 'FORBIDDEN: Read-only viewer does not have desktop control permission.',
          });
          return;
        }
        enqueueWsTask(async () => {
          const r = await dispatchTakeoverGatedInput(msg, clientId);
          if (!r.ok) {
            sendJsonMsg({ type: 'error', error: r.error });
          }
        });
      }
    });

    const cleanup = () => {
      if (closed) return;
      closed = true;
      activeSockets.delete(ws);
      statePushers.delete(pushStateNow);
      clearInterval(interval);
      if (commitPumpTimer) {
        clearTimeout(commitPumpTimer);
        commitPumpTimer = null;
      }
      unsubscribeCommit?.();
    };
    ws.on('close', cleanup);
    ws.on('error', cleanup);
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
    invalidateVmStatusCache();
    const state = await buildStateSnapshot();
    const viewerMeta = buildViewerMeta(ctx.sessionKey, ctx.userId, ctx.canControl ?? true);
    const payload = { ok: true, mode: 'live_viewer', state };
    return {
      isError: false,
      content: [{ type: 'text', text: JSON.stringify(payload) }],
      structuredContent: payload,
      _meta: { 'hi0/viewer': viewerMeta },
    };
  };

  return {
    buildViewerMeta,
    buildStateSnapshot,
    invalidateVmStatusCache,
    handleEntrypointLaunch,
    handleHiddenToolCall,
    attachWebSocket,
    notifyStateChanged,
    notifyAgentCursor,
    updateAgentCursorLabel,
    activeViewerCount: () => activeSockets.size,
    closeAll: () => {
      if (statePushTimer) {
        clearTimeout(statePushTimer);
        statePushTimer = null;
      }
      statePushers.clear();
      for (const ws of [...activeSockets]) {
        try {
          ws.close();
        } catch {
          // Ignore close error
        }
      }
      activeSockets.clear();
    },
  };
}
