import { execFile, spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { cpus as osCpus, homedir as osHomedir, tmpdir as osTmpdir, totalmem as osTotalmem } from 'node:os';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { pipeline } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  HubClientCommandSchema,
  type ControlState,
  type HubServerEvent,
} from '@hi0/protocol';
import { WebSocket, WebSocketServer } from 'ws';
import {
  resolveWorkspaceOpenTarget,
  type ActivityEntry,
  type ActivityStreamEvent,
  type OutputOwnerInfo,
  type PendingHostFolderLinkRequest,
} from './activity.js';
import { AppIconStore, isValidAppIconId } from './app-icons.js';
import { MacAppUpdater } from './app-updater.js';
import { AppleContainerInstaller } from './apple-container-installer.js';
import { describeControlContext, InputArbiter } from './arbiter.js';
import type { GuestCapabilityState } from './capability-packs.js';
import { CodeModeDispatcher } from './code-mode-bridge.js';
import { CODE_MODE_MCP_TOOL_DEFINITIONS } from './code-mode-mcp.js';
import {
  computeExternalAgentIdleYieldMs,
  createControlCoordinator,
  type ExternalAgentIdleYieldContext,
} from './control-coordinator.js';
import { CredentialSubstitutionProxy } from './credential-proxy.js';
import { DeclaredOutputsStore } from './declared-outputs.js';
import { DemoDirector, isDemoScenarioId } from './demo-director.js';
import {
  DevPortProxyManager,
  parsePortlessHost,
  resolveDevPortsConfigPath,
} from './dev-port-proxy.js';
import { DisplayMux } from './display-mux.js';
import {
  HostDockerRelayManager,
  resolveDockerRelayConfigPath,
} from './docker-relay.js';
import { HostEgressProxy, matchesAllowedDomain, type DnsLookupFn } from './egress-proxy.js';
import {
  installHi0Skill,
  resolveBundledSkillSourceDir,
  resolveStdioScriptPath,
} from './hi0-cli.js';
import { HostBrowserManager } from './host-browser-manager.js';
import {
  createHostBrowserRouteController,
  MAX_UNATTENDED_HOST_BROWSER_RESIZE_HEIGHT,
  MIN_UNATTENDED_HOST_BROWSER_RESIZE_HEIGHT,
  MIN_UNATTENDED_HOST_BROWSER_RESIZE_WIDTH,
  type HostBrowserLike,
} from './host-browser-routes.js';
import {
  createWorkspacePreviewController,
  LEGACY_SPACE_PREVIEW_ROUTE_PREFIX,
} from './workspace-preview.js';
import { inspectHostAgentClient } from './host-agent-inspector.js';
import {
  findWinStorePackageFamilyName,
  getHostMcpOpenApps,
  getHostMcpWinExecutables,
  getHostMcpWinStorePackagePrefixes,
  HostMcpRegistry,
  isHostMcpClientId,
  type HostMcpClientId,
} from './host-mcp.js';
import { HostFsRelayManager, type HarnessRootInput } from './hostfs-relay.js';
import { shutdownJpegWorker } from './image-codec.js';
import { createMcpActionRunner } from './mcp-action-runner.js';
import {
  buildMcpAppResourceDescriptors,
  createMcpAppLiveController,
  McpViewerGrantStore,
  readHi0McpAppResourceByUri,
  type McpViewerGrant,
  type ViewerActivitySummary,
} from './mcp-app.js';
import { McpBehaviorGovernor } from './mcp-behavior.js';
import {
  buildMcpResourcesCatalog,
  getUnifiedMcpPrompt,
  isMcpAppUiResourceUri,
  listUnifiedMcpPrompts,
  readUnifiedMcpResource,
} from './mcp-protocol-core.js';
import {
  createMcpRuntime,
  type HostFolderLinkApprovalResult,
  type McpVmController,
} from './mcp-runtime.js';
import {
  NetworkEgressRefresher,
  normalizeAllowedDomains,
  normalizeNetworkEgressMode,
  type NetworkEgressApplyOptions,
  type NetworkEgressApplyStatus,
  type NetworkEgressPolicy,
} from './network-egress.js';
import {
  getDefaultBaseDataDir,
  getDefaultGuestArch,
  getHostPlatform,
  isPathEqualOrInside,
  openPathInHostFileManager,
  type GuestArch,
  type VmRuntimeKind,
} from './platform.js';
import { createCredentialProxyRouteHandler } from './routes/credential-proxy-routes.js';
import { createMcpHttpRouteHandler } from './routes/mcp-http-routes.js';
import { createSpaceRouteHandler, type PendingFolderLinkItem } from './routes/space-routes.js';
import {
  createSystemRouteHandler,
  normalizeSharedWallpaperState,
  type OnboardingSceneId,
  type SystemPreferences,
} from './routes/system-routes.js';
import {
  APPLE_CONTAINER_RELEASES_URL,
  type RuntimeBootstrapManager,
  type RuntimeBootstrapSnapshot,
} from './runtime-bootstrap.js';
import {
  ensureSubdirNoSymlink,
  writeWorkspaceSubpathNoSymlink,
} from './runtime/workspace-files-engine.js';
import { ShadowCompositor } from './shadow-compositor.js';
import { ShellRunRegistry } from './shell-stream.js';
import {
  resolveSafeSpacePath,
  SpaceConfigManager,
  validateLinkedHostFolder,
  type LinkedHostFolder,
  type SpaceState,
} from './space-config.js';
import { VisualTraceRecorder } from './trace-recorder.js';
import type { UninstallerDeps } from './uninstaller.js';
import type { checkForHi0Update } from './update-checker.js';
import {
  normalizeUserIdentity,
  OsUserManager,
  toPublicOsUser,
  type OsUser,
  type OsUserTrustLevel,
} from './users.js';
import type { GuestAppInfo } from './vm-driver.js';
import { WslRuntimeInstaller } from './wsl-runtime-installer.js';

export { computeExternalAgentIdleYieldMs, type ExternalAgentIdleYieldContext };

const execFileAsync = promisify(execFile);

function seedSpaceDirectory(spaceDir: string): void {
  const root = resolve(spaceDir);
  mkdirSync(root, { recursive: true });
  for (const seg of ['input', 'downloads', 'out', '.hi0']) {
    try {
      ensureSubdirNoSymlink(root, [seg]);
    } catch {
      // Refuse symlinked internal workspace directories
    }
  }
}

interface DesktopWindowSummary {
  key: string;
  appId: string;
  title: string;
  focused?: boolean;
  minimized?: boolean;
  maximized?: boolean;
  fullscreen?: boolean;
}

export type VmController = McpVmController & {
  setWorkspaceDir?: (dir: string) => Promise<{ changed: boolean; recreated: boolean } | void>;
  setLinkedFolders?: (
    folders: readonly LinkedHostFolder[],
  ) => Promise<{ changed: boolean; recreated: boolean } | void>;
  uninstallApp?: (
    id: string,
  ) => Promise<{ ok: boolean; uninstalled?: string; apps?: GuestAppInfo[]; error?: string }>;
  readAppIcon?: (
    appId: string,
  ) => Promise<{ data: Buffer; contentType: string; ext: string } | null>;
  getGuestClipboard?: () => Promise<string>;
  getGuestSystemStatus?: () => Promise<Record<string, unknown>>;
  setTheme?: (theme: 'light' | 'dark') => Promise<Record<string, unknown>>;
  getEnvironment?: () => Promise<Record<string, unknown>>;
  getCapabilities?: () => Promise<{
    ok: boolean;
    packs?: GuestCapabilityState[];
    enabledIds?: string[];
    error?: string;
  }>;
  installCapabilities?: (ids: string[]) => Promise<{
    ok: boolean;
    installed?: string[];
    failedId?: string;
    packs?: GuestCapabilityState[];
    enabledIds?: string[];
    error?: string;
  }>;
  uninstallCapability?: (id: string) => Promise<{
    ok: boolean;
    removed?: string;
    packs?: GuestCapabilityState[];
    enabledIds?: string[];
    error?: string;
  }>;
  setResourceQuota?: (quota: { cpus?: number; memoryGb?: number }) => void;
  setEgressPolicy?: (policy: NetworkEgressPolicy) => void;
  applyNetworkEgressPolicy?: (
    policy: NetworkEgressPolicy,
    applyOptions?: NetworkEgressApplyOptions,
  ) => Promise<NetworkEgressApplyStatus>;
  localMode?: boolean;
  cpus?: number;
  memory?: string;
  vmName?: string;
  launcherPort?: number;
  getLauncherAuthHeaders?: () => Record<string, string>;
  runtime?: VmRuntimeKind;
  guestArch?: GuestArch;
  isVmRunning?: () => Promise<boolean>;
  buildGuestPythonSpawnSpec?: (
    pythonArgs: readonly string[],
    options?: { cwd?: string; user?: 'root' | 'guiuser'; interactive?: boolean },
  ) => { command: string; args: string[]; env?: NodeJS.ProcessEnv };
  buildCodeModeSpawnSpec?: (runnerPyCode: string, cwd: string) => { command: string; args: string[]; env?: NodeJS.ProcessEnv };
  buildDockerRelaySpawnSpec?: () => { command: string; args: string[]; env?: NodeJS.ProcessEnv };
  buildHostFsRelaySpawnSpec?: () => { command: string; args: string[]; env?: NodeJS.ProcessEnv };
  installWslEngine?: (opts?: { preDownloadedMsiPath?: string }) => Promise<{ ok: boolean; needsReboot: boolean; output: string }>;
};

export interface HubServerOptions {
  port?: number;
  host?: string;
  staticDir?: string;
  baseDataDir?: string;
  devPortProxy?: DevPortProxyManager;
  dockerRelay?: HostDockerRelayManager;
  hostFsRelay?: HostFsRelayManager;
  traceRecorder?: VisualTraceRecorder;
  spaceConfig?: SpaceConfigManager;
  wallpaperDir?: string;
  agentDir?: string;
  workspaceDir?: string;
  hostHomeDir?: string;
  usersStorePath?: string;
  upstreamDisplayWsUrl?: string;
  initialControlState?: ControlState;
  initialControlLocked?: boolean;
  initialControllerClientId?: string;
  autoYieldOnAgentTask?: boolean;
  /** Idle grace period (ms) before external MCP AGENT_CONTROL auto-yields back to unlocked Idle state. */
  externalAgentIdleYieldMs?: number;
  vm?: VmController;
  bootstrap?: RuntimeBootstrapManager;
  appleContainerInstaller?: AppleContainerInstaller;
  wslRuntimeInstaller?: WslRuntimeInstaller;
  appUpdater?: MacAppUpdater;
  /** Optional update checker override for deterministic tests. */
  checkForUpdate?: typeof checkForHi0Update;
  /** Optional periodic DNS refresh interval (ms) for `allowlist` egress mode (default 60s). */
  egressRefreshIntervalMs?: number;
  /** Test-only override enabling loopback targets for credential proxy / hi0.net.fetch tests. */
  allowLoopbackCredentialProxyForTest?: boolean;
  /** Test-only DNS lookup override for credential proxy / hi0.net.fetch tests. */
  credentialProxyLookupImpl?: DnsLookupFn;
  /** Optional Host GPU Browser override (pass null to force container-wayland fallback in tests). */
  hostBrowser?: HostBrowserLike | null;
  /** Test-only override enabling loopback targets on HostEgressProxy. */
  allowLoopbackEgressForTest?: boolean;
  /** Test-only DNS lookup override on HostEgressProxy. */
  egressProxyLookupImpl?: DnsLookupFn;
  openInFinder?: (args: string[]) => Promise<void>;
  /**
   * Online private preview mode (`HI0_DEMO_MODE=1`): locks resource quotas,
   * host folder mounts, space switching, container reset, and extension pack mutations.
   */
  demoMode?: boolean;
  /** Optional epoch ms when an ephemeral cloud preview session expires. */
  demoExpiresAt?: number;
  /** Optional public MCP endpoint URL for an ephemeral cloud preview session. */
  demoMcpUrl?: string;
  /** Optional cloud preview session identifier (used to reset browser onboarding state per session). */
  demoSessionId?: string;
  /** Additional allowed HTTP Host patterns (exact host, `.suffix`, or `*`). */
  allowedHosts?: string[];
  /** Additional allowed Origin hostname patterns (exact host, `.suffix`, or `*`). */
  allowedOrigins?: string[];
  /** Optional CSP `frame-ancestors` allowlist (or via `HI0_ALLOWED_FRAME_ANCESTORS`) for trusted embedded host consoles. */
  allowedFrameAncestors?: string[];
  /**
   * Optional per-boot Hub session token (>= 32 chars). Defaults to `HI0_HUB_SESSION_TOKEN`
   * when provided by the native shell, or a freshly generated 32-byte random hex token.
   */
  sessionToken?: string;
  /** Enforce per-client Bearer token authentication on external `/mcp` and `/api/mcp/call` requests (defaults to `!demoMode`). */
  requireMcpBearerToken?: boolean;
  /** Optional override for Code Mode runner spawn spec (used in isolated tests without a guest VM). */
  codeModeSpawnSpec?: (runnerPyCode: string, cwd: string) => { command: string; args: string[]; env?: NodeJS.ProcessEnv };
  /** Optional dependency overrides for clean uninstall inspection/execution (used in isolated tests). */
  uninstallerDeps?: Partial<UninstallerDeps>;
  /** Optional per-call wait chunk in ms before folder approval returns still_waiting (default 45_000). */
  folderApprovalWaitMs?: number;
  /** Optional idle TTL in ms for an unanswered pending folder approval banner (default 900_000). */
  folderApprovalTtlMs?: number;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function parseCsvList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

function matchesHostPattern(hostname: string, extraPatterns: readonly string[]): boolean {
  const lower = hostname.toLowerCase();
  if (lower === '127.0.0.1' || lower === 'localhost' || lower === 'hi0.localhost') return true;
  for (const pat of extraPatterns) {
    if (pat === '*') return true;
    if (pat.startsWith('.')) {
      if (lower === pat.slice(1) || lower.endsWith(pat)) return true;
    } else if (lower === pat) {
      return true;
    }
  }
  return false;
}

function isAllowedOrigin(
  origin: string | undefined,
  serverPort: number,
  extraAllowedOrigins: readonly string[] = [],
): boolean {
  if (!origin) return true;
  if (origin === 'null') return false;
  try {
    const url = new URL(origin);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    const lowerHost = url.hostname.toLowerCase();
    const effectivePort = url.port
      ? Number(url.port)
      : url.protocol === 'https:'
        ? 443
        : 80;
    // Localhost origins MUST match this Hub's exact bound port (prevents cross-port CSRF/WS hijacking
    // from untrusted dev servers running on other local ports, e.g. 127.0.0.1:3000).
    if (lowerHost === '127.0.0.1' || lowerHost === 'localhost' || lowerHost === 'hi0.localhost') {
      if (serverPort > 0 && effectivePort === serverPort) return true;
      const devConsolePort = Number(process.env.HI0_CONSOLE_PORT ?? '');
      if (Number.isInteger(devConsolePort) && devConsolePort > 0 && effectivePort === devConsolePort) {
        return true;
      }
      const hostWithPort = `${lowerHost}:${effectivePort}`;
      return extraAllowedOrigins.some((pat) => pat === '*' || pat === hostWithPort);
    }
    const hostWithPort = `${lowerHost}:${effectivePort}`;
    for (const pat of extraAllowedOrigins) {
      if (pat === '*') return true;
      if (pat.includes(':')) {
        if (hostWithPort === pat) return true;
      } else if (pat.startsWith('.')) {
        if (lowerHost === pat.slice(1) || lowerHost.endsWith(pat)) return true;
      } else if (lowerHost === pat) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

function isAllowedHost(
  host: string | undefined,
  extraAllowedHosts: readonly string[] = [],
): boolean {
  if (!host) return true;
  const hostname = host.split(':')[0];
  return matchesHostPattern(hostname, extraAllowedHosts);
}

const HUB_SESSION_COOKIE_NAME = 'hi0_session';

function parseCookieValue(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    if (key === name) {
      const val = part.slice(eqIdx + 1).trim();
      if (val) return val;
    }
  }
  return null;
}

function timingSafeTokenMatch(expected: string, candidate: string | null | undefined): boolean {
  if (!candidate || !expected) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(candidate, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Validate `Origin` on `/ws/mcp-viewer` upgrades:
 * - Permits missing Origin (non-browser/Node clients), Hub origin, `null` (sandboxed MCP App
 *   iframe `srcdoc` inside Antigravity / Claude / VS Code), and desktop IDE webview schemes.
 * - Rejects arbitrary external web origins (e.g. `https://evil.example` or other local ports).
 */
function isAllowedMcpViewerOrigin(
  origin: string | undefined,
  serverPort: number,
  extraAllowedOrigins: readonly string[] = [],
): boolean {
  if (!origin || origin === 'null') return true;
  const lower = origin.trim().toLowerCase();
  if (
    lower.startsWith('vscode-webview://') ||
    lower.startsWith('antigravity://') ||
    lower.startsWith('cursor://') ||
    lower.startsWith('app://')
  ) {
    return true;
  }
  return isAllowedOrigin(origin, serverPort, extraAllowedOrigins);
}

const MAX_JSON_BODY_BYTES = 8 * 1024 * 1024;
const DISALLOWED_CSRF_CONTENT_TYPE_RE = /^(?:text\/plain|application\/x-www-form-urlencoded|multipart\/form-data)(?:\s*;|$)/i;

async function readJsonBody(
  req: IncomingMessage,
  maxBytes = MAX_JSON_BODY_BYTES,
): Promise<Record<string, unknown>> {
  const contentType = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'].trim() : '';
  if (contentType && DISALLOWED_CSRF_CONTENT_TYPE_RE.test(contentType)) {
    const err = new Error('Content-Type must be application/json') as Error & {
      statusCode?: number;
    };
    err.statusCode = 415;
    throw err;
  }
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      const err = new Error(`Request body exceeds ${maxBytes} byte limit`) as Error & {
        statusCode?: number;
      };
      err.statusCode = 413;
      throw err;
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const err = new Error('JSON body must be an object') as Error & { statusCode?: number };
    err.statusCode = 400;
    throw err;
  }
  return parsed as Record<string, unknown>;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

export async function createHubServer(options: HubServerOptions = {}) {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 17700;
  const demoMode = options.demoMode ?? process.env.HI0_DEMO_MODE === '1';
  const envSessionToken = process.env.HI0_HUB_SESSION_TOKEN?.trim() ?? '';
  const sessionToken =
    options.sessionToken?.trim() && options.sessionToken.trim().length >= 32
      ? options.sessionToken.trim()
      : envSessionToken.length >= 32
        ? envSessionToken
        : randomBytes(32).toString('hex');
  const buildSessionSetCookieHeader = (): string =>
    `${HUB_SESSION_COOKIE_NAME}=${sessionToken}; Path=/; HttpOnly; SameSite=Strict`;
  const hasValidHubSession = (req: IncomingMessage, url?: URL): boolean => {
    const cookieTok = parseCookieValue(req.headers.cookie, HUB_SESSION_COOKIE_NAME);
    if (timingSafeTokenMatch(sessionToken, cookieTok)) return true;
    const hdrTok =
      typeof req.headers['x-hi0-session-token'] === 'string'
        ? req.headers['x-hi0-session-token'].trim()
        : '';
    if (timingSafeTokenMatch(sessionToken, hdrTok)) return true;
    const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : '';
    if (/^Bearer\s+/i.test(auth)) {
      const bearer = auth.replace(/^Bearer\s+/i, '').trim();
      if (timingSafeTokenMatch(sessionToken, bearer)) return true;
    }
    if (url) {
      const qTok = url.searchParams.get('sessionToken')?.trim() ?? '';
      if (timingSafeTokenMatch(sessionToken, qTok)) return true;
    }
    return false;
  };
  let currentTheme: 'light' | 'dark' = 'dark';
  const envDemoExpires = Number(process.env.HI0_DEMO_EXPIRES_AT ?? '');
  const demoExpiresAt =
    typeof options.demoExpiresAt === 'number' && Number.isFinite(options.demoExpiresAt)
      ? options.demoExpiresAt
      : Number.isFinite(envDemoExpires) && envDemoExpires > 0
        ? envDemoExpires
        : null;
  const demoMcpUrl =
    (options.demoMcpUrl ?? process.env.HI0_DEMO_MCP_URL ?? '').trim() || null;
  const demoSessionId =
    (options.demoSessionId ?? process.env.HI0_DEMO_SESSION_ID ?? '').trim() || null;
  const extraAllowedHosts = [
    ...parseCsvList(process.env.HI0_ALLOWED_HOSTS),
    ...(options.allowedHosts ?? []).map((item) => item.trim().toLowerCase()).filter(Boolean),
  ];
  const extraAllowedOrigins = [
    ...parseCsvList(process.env.HI0_ALLOWED_ORIGINS),
    ...(options.allowedOrigins ?? []).map((item) => item.trim().toLowerCase()).filter(Boolean),
  ];
  const rawFrameAncestors = [
    ...(process.env.HI0_ALLOWED_FRAME_ANCESTORS ?? '')
      .split(/[\s,]+/)
      .map((item) => item.trim())
      .filter(Boolean),
    ...(options.allowedFrameAncestors ?? []).map((item) => item.trim()).filter(Boolean),
  ].filter(
    (token) =>
      token === "'self'" ||
      token === '*' ||
      /^https?:\/\/[a-z0-9.*-]+(?::\d{1,5})?$/i.test(token),
  );
  const frameAncestorsHeader =
    rawFrameAncestors.length > 0
      ? `frame-ancestors ${Array.from(new Set(["'self'", ...rawFrameAncestors])).join(' ')}`
      : null;
  const envExternalAgentIdleYieldMs = Number(process.env.HI0_EXTERNAL_AGENT_IDLE_YIELD_MS ?? '');
  const configuredExternalAgentIdleYieldMs =
    typeof options.externalAgentIdleYieldMs === 'number' &&
    Number.isFinite(options.externalAgentIdleYieldMs)
      ? options.externalAgentIdleYieldMs
      : Number.isFinite(envExternalAgentIdleYieldMs) && envExternalAgentIdleYieldMs > 0
        ? envExternalAgentIdleYieldMs
        : undefined;
  const sendDemoModeLocked = (res: ServerResponse) => {
    sendJson(res, 403, {
      ok: false,
      code: 'DEMO_MODE_LOCKED',
      error: 'Not supported in online demo. Download Hi0 for macOS to run locally.',
    });
  };
  // Ephemeral test servers (port: 0) must never default to the live container's 18080 display socket
  const upstreamDisplayWsUrl =
    options.upstreamDisplayWsUrl ?? (port === 0 ? 'ws://127.0.0.1:1/ws' : 'ws://127.0.0.1:18080/ws');
  const staticDir = options.staticDir ? resolve(options.staticDir) : null;
  const consoleBuildId = (() => {
    if (!staticDir) return null;
    try {
      const indexFile = join(staticDir, 'index.html');
      if (!existsSync(indexFile)) return null;
      const html = readFileSync(indexFile, 'utf8');
      const match = html.match(/\/assets\/(index-[A-Za-z0-9_-]+\.js)\b/);
      return match ? match[1]! : null;
    } catch {
      return null;
    }
  })();
  const wallpaperDir = options.wallpaperDir ? resolve(options.wallpaperDir) : null;
  const iconStore = new AppIconStore(
    options.baseDataDir
      ? join(resolve(options.baseDataDir), 'icons')
      : wallpaperDir
        ? join(resolve(wallpaperDir, '..'), 'icons')
        : null,
  );
  let cachedAppsSnapshot: { at: number; apps: GuestAppInfo[] } | null = null;
  const faviconCache = new Map<string, { body: Buffer | null; contentType: string }>();
  async function getAppsSnapshot(): Promise<GuestAppInfo[]> {
    if (!options.vm) return [];
    if (cachedAppsSnapshot && Date.now() - cachedAppsSnapshot.at < 3_000) {
      return cachedAppsSnapshot.apps;
    }
    const vmStatus = await options.vm.status();
    const apps = Array.isArray(vmStatus.apps)
      ? (vmStatus.apps as GuestAppInfo[]).filter((a) => (a as { kind?: string }).kind !== 'webapp')
      : [];
    if (vmStatus.waylandReady && apps.length > 0) {
      cachedAppsSnapshot = { at: Date.now(), apps };
    }
    return apps;
  }
  const spaceConfig =
    options.spaceConfig ??
    (options.baseDataDir ? new SpaceConfigManager(options.baseDataDir, options.workspaceDir) : null);

  let currentSpaceState: SpaceState = spaceConfig
    ? spaceConfig.getState()
    : {
        initialized: Boolean(options.workspaceDir),
        spaceDir: options.workspaceDir ? resolve(options.workspaceDir) : '',
        defaultSpaceDir: options.workspaceDir ? resolve(options.workspaceDir) : '',
        linkedFolders: [],
      };

  const openInFinder =
    options.openInFinder ??
    (async (args: string[]) => {
      if (process.platform === 'darwin') {
        await execFileAsync('open', args, { timeout: 5_000 });
        return;
      }
      const isReveal = args[0] === '-R';
      const target = isReveal ? args[1] : args[0];
      if (!target) return;
      const isFile = existsSync(target) && statSync(target).isFile();
      await openPathInHostFileManager(target, {
        mode: isReveal ? 'reveal' : 'open',
        isFile,
      });
    });

  const arbiter = new InputArbiter();
  const activeMcpToolDefinitions = CODE_MODE_MCP_TOOL_DEFINITIONS;
  const activeCodeModeAborts = new Set<AbortController>();
  const resolveCodeModeSpawnSpec = () =>
    options.codeModeSpawnSpec ??
    (options.vm?.buildCodeModeSpawnSpec
      ? (runnerPyCode: string, cwd: string) => options.vm!.buildCodeModeSpawnSpec!(runnerPyCode, cwd)
      : null);
  let codeModeDispatcher: CodeModeDispatcher | null = null;
  const getOrCreateCodeModeDispatcher = (): CodeModeDispatcher | null => {
    const buildSpec = resolveCodeModeSpawnSpec();
    if (!buildSpec) return null;
    if (!codeModeDispatcher) {
      codeModeDispatcher = new CodeModeDispatcher(buildSpec);
    }
    return codeModeDispatcher;
  };
  const abortActiveCodeModeRuns = (): void => {
    for (const ctrl of activeCodeModeAborts) {
      try {
        ctrl.abort();
      } catch {
        // Ignore
      }
    }
    activeCodeModeAborts.clear();
  };
  let mcpAppLiveRef: ReturnType<typeof createMcpAppLiveController> | null = null;
  let shadowRef: ShadowCompositor | undefined;
  const autoYieldOnAgentTask = options.autoYieldOnAgentTask ?? false;
  let seq = 0;
  const controlClients = new Set<WebSocket>();
  const activityClients = new Set<WebSocket>();
  const activityLog: ActivityEntry[] = [];

  function broadcastControlEvent(event: HubServerEvent): void {
    const payload = JSON.stringify(event);
    for (const client of controlClients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(payload);
      }
    }
  }

  function broadcastActivityEvent(event: ActivityStreamEvent): void {
    const payload = JSON.stringify(event);
    for (const client of activityClients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(payload);
      }
    }
    mcpAppLiveRef?.notifyStateChanged();
  }

  function makeStateEvent(): HubServerEvent {
    const snap = arbiter.getSnapshot();
    seq += 1;
    return {
      type: 'session.state',
      seq,
      epoch: snap.epoch,
      state: snap.state,
      controllerClientId: snap.controllerClientId,
      locked: snap.locked,
      ...(snap.takeover ? { takeover: snap.takeover } : {}),
    };
  }

  const shellRuns = new ShellRunRegistry({
    onEvent: (ev) => {
      broadcastActivityEvent(ev);
    },
  });
  const recentMcpClients = new Map<string, number>();
  const mcpSessionUserIds = new Map<string, string>();
  const activeMcpConsoleSockets = new Set<WebSocket>();
  const behaviorGovernor = new McpBehaviorGovernor();
  let traceRecorderRef: VisualTraceRecorder | null = null;

  const controlCoordinator = createControlCoordinator({
    arbiter,
    initialControllerClientId: options.initialControllerClientId,
    initialControlState: options.initialControlState,
    initialControlLocked: options.initialControlLocked,
    autoYieldOnAgentTask,
    getShadow: () => shadowRef,
    getActiveMcpAppViewerCount: () => mcpAppLiveRef?.activeViewerCount() ?? 0,
    getTraceRecorder: () => traceRecorderRef,
    setGuestClipboard: options.vm?.setGuestClipboard
      ? (text) => options.vm!.setGuestClipboard!(text)
      : undefined,
    abortActiveCodeModeRuns,
    shellRuns,
    activityLog,
    nextSeq: () => {
      seq += 1;
      return seq;
    },
    makeStateEvent,
    broadcastControlEvent,
    broadcastActivityEvent,
  });
  const {
    getLastHumanClientId,
    setLastHumanClientId,
    getActiveExternalAgentTools,
    incrementActiveExternalAgentTools,
    decrementActiveExternalAgentTools,
    clearExternalAgentIdleTimer,
    settleExternalAgentIdle,
    scheduleExternalAgentIdleYield,
    touchExternalAgentIdleTimer,
    hasWaitingExternalTakeover,
    wipeGuestClipboard,
    resolveHandbackWaiters,
    waitForExternalHandback,
    performHumanTakeover,
    performHumanHandback,
    performPause,
    performResume,
    requestHumanHandoff,
  } = controlCoordinator;

  const usersStorePath =
    options.usersStorePath ??
    (options.baseDataDir ? join(resolve(options.baseDataDir), 'users.json') : null);
  const osUsers = new OsUserManager({
    storePath: usersStorePath,
    workspaceDir: currentSpaceState.initialized
      ? currentSpaceState.spaceDir || options.workspaceDir || null
      : null,
  });
  function enforceSingleDemoAgent(keepUserId: string) {
    if (!demoMode) return;
    for (const u of osUsers.list()) {
      if (u.role === 'agent' && u.id !== keepUserId) {
        osUsers.remove(u.id);
      }
    }
  }
  const outputOwners = new Map<string, OutputOwnerInfo>();
  const declaredOutputs = new DeclaredOutputsStore({
    getSpaceDir: () => currentSpaceState.spaceDir || options.workspaceDir,
  });

  function listOutputsWithOwners(wsRoot: string | undefined) {
    const extraRoots = getEffectiveSpaceRoots();
    const resolveOwner = (uid: string) => {
      const u = osUsers.get(uid);
      return u ? { userId: u.id, displayName: u.displayName, color: u.color } : null;
    };
    return declaredOutputs.list(wsRoot, extraRoots, resolveOwner, 120);
  }

  function extractBearerToken(req: IncomingMessage, _url: URL): string | undefined {
    const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : '';
    if (/^Bearer\s+/i.test(auth)) {
      const tok = auth.replace(/^Bearer\s+/i, '').trim();
      if (tok) return tok;
    }
    const hdrTok = typeof req.headers['x-hi0-token'] === 'string' ? req.headers['x-hi0-token'].trim() : '';
    return hdrTok || undefined;
  }

  const hostCpuCores = Math.max(2, osCpus().length || 4);
  const hostMemoryGb = Math.max(4, Math.floor(osTotalmem() / (1024 ** 3)) || 16);
  const preferencesStorePath = options.baseDataDir
    ? join(resolve(options.baseDataDir), 'preferences.json')
    : null;
  const appleContainerInstaller =
    options.appleContainerInstaller ??
    new AppleContainerInstaller({
      cacheDir: options.baseDataDir
        ? join(resolve(options.baseDataDir), 'downloads')
        : join(osTmpdir(), 'hi0-downloads'),
    });
  const wslRuntimeInstaller =
    options.wslRuntimeInstaller ??
    new WslRuntimeInstaller({
      cacheDir: options.baseDataDir
        ? join(resolve(options.baseDataDir), 'downloads')
        : join(osTmpdir(), 'hi0-downloads'),
      installMsiFn: async (msiPath) => {
        if (!options.vm?.installWslEngine) {
          return {
            ok: false,
            needsReboot: false,
            output: 'WSL2 installation driver not configured',
          };
        }
        return await options.vm.installWslEngine({ preDownloadedMsiPath: msiPath });
      },
    });
  const appUpdater =
    options.appUpdater ??
    new MacAppUpdater({
      cacheDir: options.baseDataDir
        ? join(resolve(options.baseDataDir), 'downloads')
        : join(osTmpdir(), 'hi0-downloads'),
    });

  const CANONICAL_LANGUAGES = new Set(['zh-Hans', 'en'] as const);

  const VALID_SCENE_IDS = new Set(['office', 'dev', 'research', 'creative3d'] as const);

  function normalizeLanguage(value: unknown, fallback: string): string {
    if (typeof value !== 'string') return fallback;
    const trimmed = value.trim().replace(/_/g, '-');
    if (CANONICAL_LANGUAGES.has(trimmed as never)) return trimmed;
    const lower = trimmed.toLowerCase();
    if (lower.startsWith('zh')) return 'zh-Hans';
    if (lower === 'en' || lower.startsWith('en-')) return 'en';
    return fallback;
  }

  function normalizeNetworkPrefs(
    value: unknown,
    fallback: SystemPreferences['network'],
  ): SystemPreferences['network'] {
    if (!value || typeof value !== 'object') return fallback;
    const raw = value as Record<string, unknown>;
    return {
      mode: normalizeNetworkEgressMode(raw.mode, fallback.mode),
      allowedDomains:
        raw.allowedDomains !== undefined
          ? normalizeAllowedDomains(raw.allowedDomains)
          : [...fallback.allowedDomains],
      followHostProxy: typeof raw.followHostProxy === 'boolean' ? raw.followHostProxy : fallback.followHostProxy,
      cnMirror: typeof raw.cnMirror === 'boolean' ? raw.cnMirror : fallback.cnMirror,
    };
  }

  function normalizeScenes(value: unknown, fallback: OnboardingSceneId[]): OnboardingSceneId[] {
    if (!Array.isArray(value)) return fallback;
    const seen = new Set<OnboardingSceneId>();
    for (const item of value) {
      if (typeof item === 'string' && VALID_SCENE_IDS.has(item as OnboardingSceneId)) {
        seen.add(item as OnboardingSceneId);
      }
    }
    return [...seen];
  }

  function loadSystemPreferences(): SystemPreferences {
    const defaultCpu = Math.min(hostCpuCores, options.vm?.cpus ?? 4);
    const parsedMem = options.vm?.memory ? parseInt(options.vm.memory, 10) : 4;
    const defaultMem = Math.min(Math.max(4, Math.floor(hostMemoryGb * 0.75)), Number.isFinite(parsedMem) ? parsedMem : 4);
    const fallback: SystemPreferences = {
      language: 'en',
      resourceQuota: { cpuCores: defaultCpu, memoryGb: defaultMem },
      network: {
        mode: 'all',
        allowedDomains: [],
        followHostProxy: false,
        cnMirror: false,
      },
      scenes: [],
    };
    if (!preferencesStorePath || !existsSync(preferencesStorePath)) return fallback;
    try {
      const raw = JSON.parse(readFileSync(preferencesStorePath, 'utf8')) as Partial<SystemPreferences>;
      const lang = normalizeLanguage(raw.language, fallback.language);
      const cpu =
        typeof raw.resourceQuota?.cpuCores === 'number' && Number.isFinite(raw.resourceQuota.cpuCores)
          ? Math.max(1, Math.min(hostCpuCores, Math.round(raw.resourceQuota.cpuCores)))
          : fallback.resourceQuota.cpuCores;
      const mem =
        typeof raw.resourceQuota?.memoryGb === 'number' && Number.isFinite(raw.resourceQuota.memoryGb)
          ? Math.max(2, Math.min(Math.max(4, Math.floor(hostMemoryGb * 0.75)), Math.round(raw.resourceQuota.memoryGb)))
          : fallback.resourceQuota.memoryGb;
      const network = normalizeNetworkPrefs(raw.network, fallback.network);
      const scenes = normalizeScenes(raw.scenes, fallback.scenes);
      const wallpaper = normalizeSharedWallpaperState(raw.wallpaper);
      return {
        language: lang,
        resourceQuota: { cpuCores: cpu, memoryGb: mem },
        network,
        scenes,
        ...(wallpaper ? { wallpaper } : {}),
      };
    } catch {
      return fallback;
    }
  }

  let systemPreferences = loadSystemPreferences();
  let appliedQuota = { ...systemPreferences.resourceQuota };
  let lastEgressStatus: NetworkEgressApplyStatus = {
    ok: true,
    firewallActive: false,
    mode: systemPreferences.network.mode,
    allowedDomains: [...systemPreferences.network.allowedDomains],
  };
  options.vm?.setResourceQuota?.({
    cpus: systemPreferences.resourceQuota.cpuCores,
    memoryGb: systemPreferences.resourceQuota.memoryGb,
  });
  options.vm?.setEgressPolicy?.({
    mode: systemPreferences.network.mode,
    allowedDomains: systemPreferences.network.allowedDomains,
  });

  function syncWorkspaceEgressPolicyFile(policy: NetworkEgressPolicy): void {
    if (!currentSpaceState.initialized) return;
    const dir = currentSpaceState.spaceDir || options.workspaceDir || '';
    if (!dir) return;
    try {
      writeWorkspaceSubpathNoSymlink(
        dir,
        ['.hi0', 'egress-policy.json'],
        `${JSON.stringify({ mode: policy.mode, allowedDomains: policy.allowedDomains, updatedAt: new Date().toISOString() }, null, 2)}\n`,
      );
    } catch {
      // Non-fatal in read-only test workspaces or when refusing planted symlinks
    }
  }

  const egressRefresher = new NetworkEgressRefresher({
    intervalMs: options.egressRefreshIntervalMs,
    onRefresh: async (policy) => {
      if (demoMode) return;
      await applyAndRecordEgressPolicy(policy, { refreshIfChanged: true });
    },
  });

  const workspacePreview = createWorkspacePreviewController({
    demoMode,
    getWorkspaceDir: () => currentSpaceState.spaceDir || options.workspaceDir || null,
    getTheme: () => currentTheme,
    getLocale: () => (systemPreferences.language === 'zh-Hans' ? 'zh-Hans' : 'en'),
  });

  const isAllowedHostBrowserDevPortUrl = (u: URL): boolean => {
    if (demoMode || u.protocol !== 'http:') return false;
    const hubPort = actualPort ?? port;
    if (!hubPort || Number(u.port) !== hubPort) return false;
    const m = u.hostname.toLowerCase().match(/^(\d{1,5})\.hi0\.localhost$/);
    if (!m) return false;
    const guestPort = Number(m[1]);
    return (
      Number.isInteger(guestPort) &&
      guestPort >= 1 &&
      guestPort <= 65535 &&
      guestPort !== hubPort &&
      guestPort !== 48081
    );
  };

  const resolveHostBrowserDevPortUrl = (guestPort: number, suffix = '/'): string | null => {
    if (demoMode) return null;
    const hubPort = actualPort ?? port;
    if (!hubPort || !Number.isInteger(guestPort) || guestPort < 1 || guestPort > 65535) return null;
    if (guestPort === hubPort || guestPort === 48081) return null;
    const cleanSuffix = suffix.startsWith('/') ? suffix : `/${suffix}`;
    return `http://${guestPort}.hi0.localhost:${hubPort}${cleanSuffix}`;
  };

  const isAllowedHostBrowserLoopbackUrl = (u: URL): boolean =>
    workspacePreview.isAllowedPreviewUrl(u) || isAllowedHostBrowserDevPortUrl(u);

  const egressProxy = !demoMode
    ? new HostEgressProxy({
        getPolicy: () => ({
          mode: systemPreferences.network.mode,
          allowedDomains: systemPreferences.network.allowedDomains,
        }),
        allowLoopbackForTest: options.allowLoopbackEgressForTest,
        lookupImpl: options.egressProxyLookupImpl,
        browserLoopbackAllow: (req) =>
          workspacePreview.isAllowedBrowserLoopbackRequest(req) ||
          isAllowedHostBrowserDevPortUrl(req.url),
      })
    : null;

  const credentialProxy = !demoMode
    ? new CredentialSubstitutionProxy({
        allowLoopbackForTest: options.allowLoopbackCredentialProxyForTest,
        lookupImpl: options.credentialProxyLookupImpl,
        getEgressPolicy: () => ({
          mode: systemPreferences.network.mode,
          allowedDomains: systemPreferences.network.allowedDomains,
        }),
        onEgressViolation: (ev) => {
          egressProxy?.recordExternalViolation(ev);
        },
      })
    : null;

  async function applyAndRecordEgressPolicy(
    policy: NetworkEgressPolicy,
    applyOptions?: NetworkEgressApplyOptions,
  ): Promise<NetworkEgressApplyStatus> {
    options.vm?.setEgressPolicy?.(policy);
    credentialProxy?.setEgressPolicy(policy);
    if (!applyOptions?.refreshIfChanged) {
      syncWorkspaceEgressPolicyFile(policy);
    }
    if (!demoMode && options.vm?.applyNetworkEgressPolicy) {
      egressRefresher.sync(policy);
    }
    if (!options.vm?.applyNetworkEgressPolicy) {
      lastEgressStatus = {
        ok: true,
        firewallActive: false,
        mode: policy.mode,
        allowedDomains: [...policy.allowedDomains],
        appliedAt: Date.now(),
      };
      return lastEgressStatus;
    }
    const status = await options.vm.applyNetworkEgressPolicy(policy, applyOptions).catch((err) => ({
      ok: false,
      firewallActive: false,
      mode: policy.mode,
      allowedDomains: [...policy.allowedDomains],
      error: err instanceof Error ? err.message : String(err),
      appliedAt: Date.now(),
    }));
    lastEgressStatus = status;
    return status;
  }

  function isQuotaRestartRequired(): boolean {
    return (
      systemPreferences.resourceQuota.cpuCores !== appliedQuota.cpuCores ||
      systemPreferences.resourceQuota.memoryGb !== appliedQuota.memoryGb
    );
  }

  function syncWorkspaceLocaleFile(lang: string): void {
    if (!currentSpaceState.initialized) return;
    const dir = currentSpaceState.spaceDir || options.workspaceDir || '';
    if (!dir) return;
    try {
      writeWorkspaceSubpathNoSymlink(
        dir,
        ['.hi0', 'locale.json'],
        JSON.stringify({ language: lang, updatedAt: Date.now() }, null, 2),
      );
    } catch {
      // Non-fatal in ephemeral/read-only workspaces or when refusing planted symlinks
    }
  }

  function saveSystemPreferences(next: SystemPreferences): void {
    systemPreferences = next;
    options.vm?.setResourceQuota?.({
      cpus: next.resourceQuota.cpuCores,
      memoryGb: next.resourceQuota.memoryGb,
    });
    syncWorkspaceLocaleFile(next.language);
    if (!preferencesStorePath) return;
    try {
      mkdirSync(dirname(preferencesStorePath), { recursive: true });
      const tmp = `${preferencesStorePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
      writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
      renameSync(tmp, preferencesStorePath);
    } catch {
      // Ignore write failures in ephemeral test contexts
    }
  }

  syncWorkspaceLocaleFile(systemPreferences.language);
  syncWorkspaceEgressPolicyFile({
    mode: systemPreferences.network.mode,
    allowedDomains: systemPreferences.network.allowedDomains,
  });

  function getHostMcpRegistry(): HostMcpRegistry {
    const hubBase = `http://${host}:${actualPort ?? port}`;
    const stdioScript = resolveStdioScriptPath();
    return new HostMcpRegistry({
      homeDir: options.hostHomeDir,
      hubUrl: hubBase,
      stdioCommand: process.execPath,
      stdioScriptPath: stdioScript,
      getClientToken: (id) => osUsers.get(id)?.token,
    });
  }

  function syncOsUsersWithHostMcpClients(): ReturnType<HostMcpRegistry['listClients']> {
    const clients = getHostMcpRegistry().listClients();
    for (const c of clients) {
      if (c.connected) {
        if (!osUsers.get(c.userId)) {
          osUsers.resolveOrCreate(c.userId, 'mcp-host');
        }
      } else {
        const u = osUsers.get(c.userId);
        if (u && u.role === 'agent' && u.source === 'mcp-host' && !u.lastSeenAt && u.actionCount === 0) {
          osUsers.remove(u.id);
        }
      }
    }
    return clients;
  }

  function buildUninstallerDeps(): UninstallerDeps {
    const hubBase = `http://${host}:${actualPort ?? port}`;
    const stdioScript = resolveStdioScriptPath();
    const currentWorkspace = currentSpaceState.spaceDir || options.workspaceDir || null;
    return {
      homeDir: options.hostHomeDir,
      baseDataDir: options.baseDataDir,
      workspaceDir: currentWorkspace,
      vmName: options.vm?.vmName,
      hubUrl: hubBase,
      stdioCommand: process.execPath,
      stdioScriptPath: stdioScript,
      ...options.uninstallerDeps,
    };
  }

  function listRecentClients(): Array<{ name: string; lastSeenAt: number }> {
    return Array.from(recentMcpClients.entries())
      .map(([name, lastSeenAt]) => ({ name, lastSeenAt }))
      .sort((a, b) => b.lastSeenAt - a.lastSeenAt)
      .slice(0, 8);
  }

  function recordMcpClient(clientName: string | undefined): string {
    const clean = (clientName ?? '').trim().slice(0, 64) || 'external-mcp';
    if (clean !== 'hi0-builtin') {
      recentMcpClients.set(clean, Date.now());
    }
    return clean;
  }

  const SHADOW_CLIENT_ID = '__hi0_shadow__';
  const shadowAuthSecret = randomBytes(24).toString('hex');
  const isValidShadowAuthToken = (raw: string | null): boolean => {
    if (!raw) return false;
    const expected = Buffer.from(shadowAuthSecret, 'utf8');
    const provided = Buffer.from(raw, 'utf8');
    return expected.length === provided.length && timingSafeEqual(expected, provided);
  };
  const shadow = options.vm
    ? new ShadowCompositor({
        upstreamWsUrl: upstreamDisplayWsUrl,
        isBusy: () =>
          getActiveExternalAgentTools() > 0 || (mcpAppLiveRef?.activeViewerCount() ?? 0) > 0,
      })
    : undefined;
  shadowRef = shadow;

  const displayMux = new DisplayMux({
    upstreamWsUrl: upstreamDisplayWsUrl,
    canForwardInput: (clientId) => {
      if (clientId.startsWith('readonly-viewer:')) return false;
      if (clientId === SHADOW_CLIENT_ID) {
        const snap = arbiter.getSnapshot();
        if (snap.state === 'AGENT_CONTROL') return true;
        return (
          (snap.state === 'HUMAN_TAKEOVER' || snap.state === 'AWAITING_HUMAN') &&
          typeof snap.controllerClientId === 'string' &&
          snap.controllerClientId.startsWith('mcp-app:')
        );
      }
      return arbiter.canForwardClientDisplayCall(clientId);
    },
    log: (msg) => console.log(msg),
  });

  const ownedEphemeralHostBrowserProfileDir =
    options.hostBrowser === undefined && !demoMode && !options.baseDataDir
      ? join(osTmpdir(), `hi0-host-browser-${randomBytes(6).toString('hex')}`)
      : null;
  const hostBrowserProfileDir = options.baseDataDir
    ? join(resolve(options.baseDataDir), 'host-browser-profile')
    : (ownedEphemeralHostBrowserProfileDir ?? join(osTmpdir(), 'hi0-host-browser-profile'));
  const hostBrowserSpaceDir =
    currentSpaceState.spaceDir || options.workspaceDir || hostBrowserProfileDir;
  const hostBrowserDownloadsDir = join(hostBrowserSpaceDir, 'downloads');
  const hostBrowserInstance: HostBrowserLike | null =
    options.hostBrowser !== undefined
      ? options.hostBrowser
      : !demoMode && egressProxy
        ? new HostBrowserManager({
            profileDir: hostBrowserProfileDir,
            downloadsDir: hostBrowserDownloadsDir,
            spaceDir: hostBrowserSpaceDir,
            egressProxy,
            isAllowedLoopbackUrl: isAllowedHostBrowserLoopbackUrl,
            defaultNewTabUrl: () => workspacePreview.getNewTabUrl(),
            initialColorScheme: currentTheme,
          })
        : null;
  const hostBrowserRoutes = createHostBrowserRouteController({
    demoMode,
    disabled: options.hostBrowser === null,
    hostBrowser: hostBrowserInstance,
    canForwardInput: (clientId) => arbiter.canForwardClientDisplayCall(clientId),
    canForwardResize: (clientId, size) => {
      const snap = arbiter.getSnapshot();
      const isSidePaneClient = clientId === 'mcp-console' || clientId.startsWith('mcp-app:');
      const isIdleYielded =
        snap.state === 'HUMAN_TAKEOVER' && !snap.locked && Boolean(snap.idleYielded);
      if (snap.state === 'AGENT_CONTROL' || (isIdleYielded && isSidePaneClient)) {
        if (size && size.width < MIN_UNATTENDED_HOST_BROWSER_RESIZE_WIDTH) {
          return false;
        }
        return {
          allowed: true,
          minWidth: MIN_UNATTENDED_HOST_BROWSER_RESIZE_WIDTH,
          minHeight: MIN_UNATTENDED_HOST_BROWSER_RESIZE_HEIGHT,
          maxHeight: MAX_UNATTENDED_HOST_BROWSER_RESIZE_HEIGHT,
        };
      }
      if (!arbiter.canForwardClientDisplayCall(clientId)) {
        return false;
      }
      if (isSidePaneClient) {
        if (size && size.width < MIN_UNATTENDED_HOST_BROWSER_RESIZE_WIDTH) {
          return false;
        }
        return {
          allowed: true,
          minWidth: MIN_UNATTENDED_HOST_BROWSER_RESIZE_WIDTH,
          minHeight: MIN_UNATTENDED_HOST_BROWSER_RESIZE_HEIGHT,
          maxHeight: MAX_UNATTENDED_HOST_BROWSER_RESIZE_HEIGHT,
        };
      }
      return true;
    },
    resolveSpacePreviewUrl: (rawTarget) => workspacePreview.resolveWorkspaceHtmlUrl(rawTarget),
    resolveDevPortUrl: resolveHostBrowserDevPortUrl,
    getPreviewOrigin: () => workspacePreview.getOrigin(),
    getNewTabUrl: () => workspacePreview.getNewTabUrl(),
    isAllowedLoopbackUrl: isAllowedHostBrowserLoopbackUrl,
    shadowClientId: SHADOW_CLIENT_ID,
    isValidShadowAuthToken,
    readJsonBody: (req) => readJsonBody(req),
    sendJson,
    cleanupProfileDir: ownedEphemeralHostBrowserProfileDir,
  });

  const pendingFolderLinkRequests = new Map<string, PendingFolderLinkItem>();
  let folderApprovalTakeoverActive = false;

  function listPendingFolderLinkRequests(): PendingHostFolderLinkRequest[] {
    return Array.from(pendingFolderLinkRequests.values()).map((item) => item.request);
  }

  function cancelAllPendingFolderLinkRequests(errorMsg: string, broadcast = true): void {
    for (const [reqId, item] of [...pendingFolderLinkRequests.entries()]) {
      clearTimeout(item.ttlTimer);
      pendingFolderLinkRequests.delete(reqId);
      for (const waiter of [...item.waiters]) {
        item.waiters.delete(waiter);
        clearTimeout(waiter.timer);
        waiter.resolve({ status: 'denied', approved: false, error: errorMsg });
      }
      if (broadcast) {
        broadcastActivityEvent({
          type: 'space.folder_link.resolved',
          id: reqId,
          decision: 'deny',
        });
      }
    }
  }

  async function linkHostFolderAndSync(
    rawHostPath: string,
    opts?: { name?: string; readOnly?: boolean; addedBy?: string },
  ): Promise<{
    folder?: LinkedHostFolder;
    alreadyInSpace: boolean;
    alreadyLinked: boolean;
    changed: boolean;
    reloaded: boolean;
    hostPath: string;
    containerPath: string;
    spaceRelPath: string;
    linkedFolders: LinkedHostFolder[];
  }> {
    let result: {
      state: SpaceState;
      folder?: LinkedHostFolder;
      alreadyInSpace: boolean;
      alreadyLinked: boolean;
      changed: boolean;
      containerPath: string;
      spaceRelPath: string;
    };

    if (spaceConfig) {
      result = spaceConfig.addLinkedFolder(rawHostPath, opts);
      currentSpaceState = result.state;
    } else {
      const checked = validateLinkedHostFolder(rawHostPath, currentSpaceState.spaceDir);
      if (checked.alreadyInSpace) {
        const rel = checked.spaceRelPath ?? '';
        result = {
          state: currentSpaceState,
          alreadyInSpace: true,
          alreadyLinked: true,
          changed: false,
          containerPath: rel ? `/workspace/${rel}` : '/workspace',
          spaceRelPath: rel,
        };
      } else {
        const existing = currentSpaceState.linkedFolders.find(
          (f) => f.hostPath === checked.hostPath,
        );
        if (existing) {
          result = {
            state: currentSpaceState,
            folder: existing,
            alreadyInSpace: false,
            alreadyLinked: true,
            changed: false,
            containerPath: `/projects/${existing.mountName}`,
            spaceRelPath: `projects/${existing.mountName}`,
          };
        } else {
          const base = (opts?.name?.trim() || checked.name)
            .replace(/[^\p{L}\p{N}._-]+/gu, '-')
            .replace(/^-+|-+$/g, '') || 'folder';
          const used = new Set(currentSpaceState.linkedFolders.map((f) => f.mountName.toLowerCase()));
          let mountName = base;
          let idx = 2;
          while (used.has(mountName.toLowerCase())) {
            mountName = `${base}-${idx++}`;
          }
          const folder: LinkedHostFolder = {
            id: mountName,
            name: opts?.name?.trim() || checked.name,
            hostPath: checked.hostPath,
            mountName,
            ...(opts?.readOnly ? { readOnly: true } : {}),
            addedAt: new Date().toISOString(),
            ...(opts?.addedBy ? { addedBy: opts.addedBy } : {}),
          };
          currentSpaceState = {
            ...currentSpaceState,
            linkedFolders: [...currentSpaceState.linkedFolders, folder],
          };
          result = {
            state: currentSpaceState,
            folder,
            alreadyInSpace: false,
            alreadyLinked: false,
            changed: true,
            containerPath: `/projects/${folder.mountName}`,
            spaceRelPath: `projects/${folder.mountName}`,
          };
        }
      }
    }

    let reloaded = false;
    if (result.changed && options.vm?.setLinkedFolders) {
      options.bootstrap?.setVmReconfiguring?.(true);
      try {
        const vmRes = await options.vm.setLinkedFolders(currentSpaceState.linkedFolders);
        reloaded = Boolean(vmRes && vmRes.recreated);
      } finally {
        options.bootstrap?.setVmReconfiguring?.(false);
      }
    }
    if (result.changed) {
      broadcastActivityEvent({
        type: 'space.linked_folders.updated',
        linkedFolders: currentSpaceState.linkedFolders,
      });
    }
    return {
      folder: result.folder,
      alreadyInSpace: result.alreadyInSpace,
      alreadyLinked: result.alreadyLinked,
      changed: result.changed,
      reloaded,
      hostPath: result.folder?.hostPath ?? resolve(rawHostPath),
      containerPath: result.containerPath,
      spaceRelPath: result.spaceRelPath,
      linkedFolders: currentSpaceState.linkedFolders,
    };
  }

  async function unlinkHostFolderAndSync(idOrPath: string): Promise<{
    removed: LinkedHostFolder | null;
    changed: boolean;
    reloaded: boolean;
    linkedFolders: LinkedHostFolder[];
  }> {
    let removed: LinkedHostFolder | null = null;
    let changed = false;
    if (spaceConfig) {
      const res = spaceConfig.removeLinkedFolder(idOrPath);
      currentSpaceState = res.state;
      removed = res.removed;
      changed = res.changed;
    } else {
      const idx = currentSpaceState.linkedFolders.findIndex(
        (f) => f.id === idOrPath || f.mountName === idOrPath || f.hostPath === idOrPath,
      );
      if (idx >= 0) {
        removed = currentSpaceState.linkedFolders[idx];
        currentSpaceState = {
          ...currentSpaceState,
          linkedFolders: currentSpaceState.linkedFolders.filter((_, i) => i !== idx),
        };
        changed = true;
      }
    }
    let reloaded = false;
    if (changed && options.vm?.setLinkedFolders) {
      options.bootstrap?.setVmReconfiguring?.(true);
      try {
        const vmRes = await options.vm.setLinkedFolders(currentSpaceState.linkedFolders);
        reloaded = Boolean(vmRes && vmRes.recreated);
      } finally {
        options.bootstrap?.setVmReconfiguring?.(false);
      }
    }
    if (changed) {
      broadcastActivityEvent({
        type: 'space.linked_folders.updated',
        linkedFolders: currentSpaceState.linkedFolders,
      });
    }
    return {
      removed,
      changed,
      reloaded,
      linkedFolders: currentSpaceState.linkedFolders,
    };
  }

  function requestHostFolderLinkFromMcp(req: {
    hostPath: string;
    name?: string;
    reason?: string;
    client?: string;
  }): Promise<HostFolderLinkApprovalResult> {
    if (demoMode) {
      return Promise.resolve({
        status: 'denied',
        approved: false,
        error: 'Host folder linking is disabled in online preview mode.',
      });
    }
    // Validate path synchronously before prompting the user
    const checked = validateLinkedHostFolder(req.hostPath, currentSpaceState.spaceDir);
    if (checked.alreadyInSpace) {
      const rel = checked.spaceRelPath ?? '';
      return Promise.resolve({
        status: 'approved',
        approved: true,
        alreadyInSpace: true,
        alreadyLinked: true,
        reloaded: false,
        hostPath: checked.hostPath,
        containerPath: rel ? `/workspace/${rel}` : '/workspace',
        spaceRelPath: rel,
      });
    }
    const alreadyLinked = currentSpaceState.linkedFolders.find(
      (f) => f.hostPath === checked.hostPath,
    );
    if (alreadyLinked) {
      return Promise.resolve({
        status: 'approved',
        approved: true,
        alreadyInSpace: false,
        alreadyLinked: true,
        reloaded: false,
        hostPath: checked.hostPath,
        containerPath: `/projects/${alreadyLinked.mountName}`,
        spaceRelPath: '',
        folder: alreadyLinked,
      });
    }

    const ttlMs = Math.max(
      200,
      Math.round(options.folderApprovalTtlMs ?? 15 * 60_000),
    );
    const waitMs = Math.max(
      50,
      Math.min(110_000, Math.round(options.folderApprovalWaitMs ?? 45_000)),
    );

    const scheduleTtl = (id: string) => {
      const timer = setTimeout(() => {
        const curItem = pendingFolderLinkRequests.get(id);
        if (!curItem || curItem.waiters.size > 0) return;
        pendingFolderLinkRequests.delete(id);
        broadcastActivityEvent({
          type: 'space.folder_link.resolved',
          id,
          decision: 'deny',
        });
        if (pendingFolderLinkRequests.size === 0 && folderApprovalTakeoverActive) {
          folderApprovalTakeoverActive = false;
          const snap = arbiter.getSnapshot();
          if (snap.state === 'AWAITING_HUMAN') {
            arbiter.takeover(snap.controllerClientId ?? getLastHumanClientId(), { locked: false });
            broadcastControlEvent(makeStateEvent());
          }
        }
      }, ttlMs);
      timer.unref?.();
      return timer;
    };

    const existingPending = Array.from(pendingFolderLinkRequests.values()).find(
      (item) => item.request.hostPath === checked.hostPath,
    );

    let pendingItem = existingPending;
    if (!pendingItem) {
      const requestId = `flink_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      const entry: PendingHostFolderLinkRequest = {
        id: requestId,
        hostPath: checked.hostPath,
        name: req.name?.trim() || checked.name,
        client: req.client?.trim() || 'External Agent',
        ...(req.reason ? { reason: req.reason } : {}),
        requestedAt: Date.now(),
      };
      pendingItem = {
        request: entry,
        waiters: new Set(),
        ttlTimer: scheduleTtl(requestId),
      };
      pendingFolderLinkRequests.set(requestId, pendingItem);
      broadcastActivityEvent({
        type: 'space.folder_link.requested',
        request: entry,
      });
    } else {
      clearTimeout(pendingItem.ttlTimer);
      pendingItem.ttlTimer = scheduleTtl(pendingItem.request.id);
    }

    if (arbiter.getSnapshot().state === 'AGENT_CONTROL') {
      folderApprovalTakeoverActive = true;
      const takeoverReason =
        req.reason?.trim() || `Allow host folder "${pendingItem.request.name}"`;
      arbiter.requestHumanTakeover({
        windowId: 'finder',
        kind: 'review',
        reason: takeoverReason,
      });
      if ((mcpAppLiveRef?.activeViewerCount() ?? 0) === 0) {
        shadow?.disconnect();
      }
      seq += 1;
      broadcastControlEvent({
        type: 'takeover.requested',
        seq,
        epoch: arbiter.getSnapshot().epoch,
        windowId: 'finder',
        kind: 'review',
        reason: takeoverReason,
      });
      broadcastControlEvent(makeStateEvent());
    }

    const activeItem = pendingItem;
    const waitStartedAt = Date.now();
    return new Promise<HostFolderLinkApprovalResult>((resolvePromise) => {
      const waiter: {
        resolve: (res: HostFolderLinkApprovalResult) => void;
        timer: ReturnType<typeof setTimeout>;
      } = {
        resolve: resolvePromise,
        timer: setTimeout(() => {
          if (!activeItem.waiters.has(waiter)) return;
          activeItem.waiters.delete(waiter);
          clearTimeout(activeItem.ttlTimer);
          activeItem.ttlTimer = scheduleTtl(activeItem.request.id);
          resolvePromise({
            status: 'still_waiting',
            approved: false,
            requestId: activeItem.request.id,
            hostPath: activeItem.request.hostPath,
            name: activeItem.request.name,
            elapsedMs: Date.now() - waitStartedAt,
          });
        }, waitMs),
      };
      waiter.timer.unref?.();
      activeItem.waiters.add(waiter);
    });
  }

  let devPortProxyRef: DevPortProxyManager | null = null;
  let dockerRelayRef: HostDockerRelayManager | null = null;
  let hostFsRelayRef: HostFsRelayManager | null = null;
  function findApprovedHostRoot(
    rawInput: string,
  ): { approved: true; hostPath: string; readOnly: boolean; alreadyInSpace: boolean } | { approved: false; hostPath?: string; error?: string } {
    let rawPath = rawInput.trim();
    if (!rawPath) return { approved: false, error: 'Empty host path' };
    if (/^file:\/\//i.test(rawPath)) {
      try {
        rawPath = fileURLToPath(rawPath);
      } catch {
        return { approved: false, error: 'Invalid file:// URI' };
      }
    }
    try {
      const checked = validateLinkedHostFolder(rawPath, currentSpaceState.spaceDir);
      if (checked.alreadyInSpace) {
        return { approved: true, hostPath: checked.hostPath, readOnly: false, alreadyInSpace: true };
      }
      for (const lf of currentSpaceState.linkedFolders) {
        if (isPathEqualOrInside(checked.hostPath, lf.hostPath)) {
          return {
            approved: true,
            hostPath: checked.hostPath,
            readOnly: Boolean(lf.readOnly),
            alreadyInSpace: false,
          };
        }
      }
      return { approved: false, hostPath: checked.hostPath };
    } catch (err) {
      return { approved: false, error: (err as Error).message };
    }
  }

  function filterApprovedHarnessRoots(inputs: readonly HarnessRootInput[]): HarnessRootInput[] {
    const approved: HarnessRootInput[] = [];
    for (const item of inputs) {
      const raw = (typeof item.path === 'string' && item.path.trim()) || (typeof item.uri === 'string' && item.uri.trim()) || '';
      if (!raw) continue;
      const check = findApprovedHostRoot(raw);
      if (check.approved) {
        approved.push({
          ...item,
          path: check.hostPath,
          readOnly: Boolean(item.readOnly) || check.readOnly,
        });
      }
    }
    return approved;
  }

  const getEffectiveSpaceRoots = (): LinkedHostFolder[] => {
    const base = [...currentSpaceState.linkedFolders];
    const seen = new Set(base.map((f) => f.mountName.toLowerCase()));
    for (const root of hostFsRelayRef?.getActiveRoots() ?? []) {
      if (seen.has(root.mountName.toLowerCase())) continue;
      seen.add(root.mountName.toLowerCase());
      base.push({
        id: `host:${root.mountName}`,
        name: root.name,
        hostPath: root.hostPath,
        mountName: root.mountName,
        ...(root.readOnly ? { readOnly: true } : {}),
        addedAt: '',
      });
    }
    return base;
  };

  const buildMcpRuntime = (workspaceDir?: string) =>
    createMcpRuntime({
      arbiter,
      vm: options.vm,
      shadow,
      hostBrowser: hostBrowserRoutes.getRuntimeBridge(),
      workspaceDir: workspaceDir || undefined,
      getLinkedFolders: () => currentSpaceState.linkedFolders,
      getHarnessRoots: (sessionId) => {
        if (!hostFsRelayRef) return [];
        if (sessionId) {
          return hostFsRelayRef.getSessionRoots(sessionId);
        }
        return hostFsRelayRef.getActiveRoots();
      },
      requestHostFolderLink: (req) => requestHostFolderLinkFromMcp(req),
      listDevPorts: async () => {
        if (!devPortProxyRef) return [];
        const list = await devPortProxyRef.listSharedPorts();
        return list.map((p) => ({
          port: p.port,
          process: p.process,
          suggestedName: p.suggestedName,
          alias: p.alias,
          url: p.portlessUrl,
          hostForwardPort: p.hostForwardPort,
        }));
      },
      getDockerRelayStatus: () => {
        if (!dockerRelayRef) {
          return { enabled: false, active: false, guestSocketPath: '/run/hi0-docker/docker.sock' };
        }
        const st = dockerRelayRef.getStatus();
        return {
          enabled: st.enabled,
          active: st.running,
          guestSocketPath: st.guestSocketPath,
        };
      },
      onTakeoverRequested: (takeoverReq) => {
        if ((mcpAppLiveRef?.activeViewerCount() ?? 0) === 0) {
          shadow?.disconnect();
        }
        const snap = arbiter.getSnapshot();
        seq += 1;
        broadcastControlEvent({
          type: 'takeover.requested',
          seq,
          epoch: snap.epoch,
          windowId: takeoverReq.windowId,
          kind: takeoverReq.kind,
          reason: takeoverReq.reason,
        });
        broadcastControlEvent(makeStateEvent());
      },
      waitForHandback: ({ timeoutMs }) => waitForExternalHandback(timeoutMs),
    });

  let mcpRuntime = buildMcpRuntime(currentSpaceState.spaceDir);
  let demoDirectorRef: DemoDirector | null = null;

  const { runMcpTool } = createMcpActionRunner({
    demoMode,
    autoYieldOnAgentTask,
    configuredExternalAgentIdleYieldMs,
    workspaceDir: options.workspaceDir,
    arbiter,
    osUsers,
    behaviorGovernor,
    shellRuns,
    declaredOutputs,
    outputOwners,
    activityLog,
    activeCodeModeAborts,
    credentialProxy,
    egressProxy,
    getMcpRuntime: () => mcpRuntime,
    getShadow: () => shadow,
    getVmStatus: options.vm ? () => options.vm!.status() : undefined,
    getTraceRecorder: () => traceRecorderRef,
    getHostFsRelay: () => hostFsRelayRef,
    getDockerRelay: () => dockerRelayRef,
    getDemoDirector: () => demoDirectorRef,
    getCurrentSpaceState: () => currentSpaceState,
    getEffectiveSpaceRoots,
    getNetworkEgressPolicy: () => ({
      mode: systemPreferences.network.mode,
      allowedDomains: systemPreferences.network.allowedDomains,
    }),
    getOrCreateCodeModeDispatcher,
    enforceSingleDemoAgent,
    recordMcpClient,
    listOutputsWithOwners,
    findApprovedHostRoot,
    requestHostFolderLinkFromMcp,
    isFolderApprovalTakeoverActive: () => folderApprovalTakeoverActive,
    setFolderApprovalTakeoverActive: (active) => {
      folderApprovalTakeoverActive = active;
    },
    hasPendingFolderLinkRequests: () => pendingFolderLinkRequests.size > 0,
    cancelAllPendingFolderLinkRequests: (reason) => cancelAllPendingFolderLinkRequests(reason),
    getLastHumanClientId,
    setLastHumanClientId,
    clearExternalAgentIdleTimer,
    incrementActiveExternalAgentTools,
    decrementActiveExternalAgentTools,
    scheduleExternalAgentIdleYield,
    nextSeq: () => {
      seq += 1;
      return seq;
    },
    makeStateEvent,
    broadcastControlEvent,
    broadcastActivityEvent,
    onAgentCursor: (cursor) => {
      mcpAppLiveRef?.notifyAgentCursor(cursor);
      if (
        hostBrowserRoutes.isEnabled() &&
        hostBrowserRoutes.getRuntimeBridge().isRunning() &&
        (!cursor.windowKey || cursor.windowKey.startsWith('host-browser'))
      ) {
        const cx = cursor.to
          ? cursor.to.x
          : cursor.x + (typeof cursor.width === 'number' && cursor.width > 0 ? cursor.width / 2 : 0);
        const cy = cursor.to
          ? cursor.to.y
          : cursor.y +
            (typeof cursor.height === 'number' && cursor.height > 0 ? cursor.height / 2 : 0);
        hostBrowserRoutes.broadcastCursor({
          x: cx,
          y: cy,
          action: cursor.kind,
        });
      }
    },
    onAgentPhaseLabel: (label, agentName, agentColor) => {
      mcpAppLiveRef?.updateAgentCursorLabel(label, agentName, agentColor);
    },
    getLiveViewerCount: () => activeMcpConsoleSockets.size + (mcpAppLiveRef?.activeViewerCount() ?? 0),
  });

  const demoDirector = demoMode
    ? new DemoDirector({
        runTool: (tool, input, meta) => runMcpTool(tool, input, meta),
        getControlSnapshot: () => arbiter.getSnapshot(),
        handbackToAgent: () => {
          const holder = arbiter.getSnapshot().controllerClientId || getLastHumanClientId();
          void performHumanHandback(holder);
        },
        yieldToHumanIdle: () => {
          clearExternalAgentIdleTimer();
          if (arbiter.getSnapshot().state === 'AGENT_CONTROL') {
            if ((mcpAppLiveRef?.activeViewerCount() ?? 0) === 0) {
              shadow?.disconnect();
            }
            arbiter.takeover(getLastHumanClientId(), { locked: false, idleYield: true });
            broadcastControlEvent(makeStateEvent());
          }
        },
      })
    : null;
  demoDirectorRef = demoDirector;

  let liveWindows: DesktopWindowSummary[] = [];
  let actualPort: number | null = null;

  const devPortProxy =
    options.devPortProxy ??
    new DevPortProxyManager({
      getLauncherPort: () =>
        typeof options.vm?.launcherPort === 'number' && options.vm.launcherPort > 0
          ? options.vm.launcherPort
          : null,
      getLauncherAuthHeaders: () => options.vm?.getLauncherAuthHeaders?.() ?? {},
      getHubPort: () => actualPort ?? port,
      configFilePath: options.baseDataDir
        ? resolveDevPortsConfigPath(options.baseDataDir)
        : undefined,
    });
  devPortProxyRef = devPortProxy;

  const hostFsRelay =
    options.hostFsRelay ??
    new HostFsRelayManager({
      mountpoint: '/host',
      buildRelaySpawnSpec: () => options.vm?.buildHostFsRelaySpawnSpec?.() ?? null,
      log: (msg) => console.log(msg),
    });
  hostFsRelayRef = hostFsRelay;

  const dockerRelay =
    options.dockerRelay ??
    new HostDockerRelayManager({
      configFilePath: resolveDockerRelayConfigPath(
        options.baseDataDir ?? getDefaultBaseDataDir(),
      ),
      getPathMapping: () => ({
        workspaceDir: currentSpaceState.spaceDir || options.workspaceDir || '',
        linkedFolders: currentSpaceState.linkedFolders,
        harnessRoots: hostFsRelay.getActiveRoots(),
      }),
      buildRelaySpawnSpec: () => options.vm?.buildDockerRelaySpawnSpec?.() ?? null,
    });
  dockerRelayRef = dockerRelay;

  // Pure in-memory 4-tier live execution stream (zero disk trace persistence or JPEG frame capture)
  const traceRecorder =
    options.traceRecorder ??
    new VisualTraceRecorder({
      getTracesDir: () => null,
      captureFrame: () => null,
      getViewport: () => shadow?.getViewport() ?? { width: 1280, height: 800 },
      enabled: true,
    });
  traceRecorderRef = traceRecorder;

  const healGuestRelaysAfterVmRestart = () => {
    codeModeDispatcher?.reset();
    if (demoMode) return;
    if (hostFsRelay.getActiveRoots().length > 0) {
      void hostFsRelay.ensureStarted().catch(() => false);
    }
    if (dockerRelay.isEnabled()) {
      void dockerRelay.ensureStarted().catch(() => false);
    }
    if (systemPreferences.network.mode !== 'all') {
      void applyAndRecordEgressPolicy({
        mode: systemPreferences.network.mode,
        allowedDomains: systemPreferences.network.allowedDomains,
      });
    }
  };

  function extractEnvPythonPackages(
    env: Record<string, unknown> | null,
  ): Array<{ name: string; version: string }> {
    const py = env?.python as { packages?: Array<{ name?: string; version?: string }> } | undefined;
    if (!Array.isArray(py?.packages)) return [];
    return py.packages
      .filter((p) => typeof p?.name === 'string' && p.name.length > 0)
      .map((p) => ({ name: String(p.name), version: String(p.version ?? '') }));
  }

  const getMcpAppHttpOrigin = (): string => {
    if (demoMcpUrl) {
      try {
        return new URL(demoMcpUrl).origin;
      } catch {
        // Fall back to loopback origin
      }
    }
    return `http://${host}:${actualPort ?? port}`;
  };

  const mcpViewerGrants = new McpViewerGrantStore();
  const routeLocalServiceToHostBrowser = async (
    result: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    if (!result.ok || !hostBrowserRoutes.isEnabled()) return result;
    const rawPort = typeof result.port === 'number' ? result.port : null;
    if (!rawPort) return result;
    let suffix = '/';
    if (typeof result.openedUrl === 'string' && result.openedUrl.trim()) {
      try {
        const parsed = new URL(result.openedUrl);
        suffix = `${parsed.pathname || '/'}${parsed.search}${parsed.hash}`;
      } catch {
        suffix = '/';
      }
    }
    const devUrl = resolveHostBrowserDevPortUrl(rawPort, suffix);
    if (!devUrl) return result;
    const hostTab = await hostBrowserRoutes.tryLaunchApp('chromium', [devUrl]).catch(() => null);
    if (hostTab?.ok) {
      return {
        ...result,
        openedUrl: devUrl,
        backend: 'host-cdp',
        ...(hostTab.tabId ? { tabId: hostTab.tabId } : {}),
        ...(hostTab.targetId ? { targetId: hostTab.targetId } : {}),
      };
    }
    return result;
  };
  const launchGuestApp =
    options.vm?.launchApp || hostBrowserRoutes.isEnabled()
      ? async (app: string, args?: string[]) => {
          const hostLaunched = await hostBrowserRoutes.tryLaunchApp(app, args);
          if (hostLaunched) return hostLaunched;
          if (!options.vm?.launchApp) {
            return { ok: false, error: 'VM driver not configured' };
          }
          hostBrowserRoutes.getRuntimeBridge().markWaylandActive();
          const res = await options.vm.launchApp(app, args);
          return (await routeLocalServiceToHostBrowser(
            res as unknown as Record<string, unknown>,
          )) as unknown as typeof res;
        }
      : undefined;
  const sanitizeViewerText = (raw: string | undefined): string => {
    const trimmed = (raw || '').trim();
    if (!trimmed) return '';
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) return '';
    if (/^(?:ui_act|ui_observe|ui_screenshot|shell_exec|hi0_execute|hi0_search)\b/i.test(trimmed)) {
      return '';
    }
    return trimmed;
  };
  const toViewerActivitySummary = (ent: ActivityEntry): ViewerActivitySummary => {
    const rawCode = (ent.code || ent.command || ent.inputPreview || '').trim();
    const codeLines =
      rawCode && !rawCode.startsWith('{')
        ? rawCode.split('\n').slice(0, 8).join('\n').slice(0, 420)
        : undefined;
    const rawOut = (ent.outputTail || ent.resultPreview || ent.errorMessage || '').trim();
    const outLines =
      rawOut && !rawOut.startsWith('{')
        ? rawOut.split('\n').slice(-10).join('\n').slice(-640)
        : undefined;
    const delivered = ent.deliveredOutputs;
    const cleanPhase = sanitizeViewerText(ent.phaseTitle);
    const cleanSummary = sanitizeViewerText(ent.summary);
    return {
      actionId: ent.actionId,
      agentName: (ent.userDisplayName || ent.client || 'Agent').slice(0, 40),
      ...(ent.userColor ? { agentColor: ent.userColor } : {}),
      tool: ent.tool,
      status: ent.status,
      ...(cleanPhase ? { phase: cleanPhase.slice(0, 80) } : {}),
      summary: (cleanPhase || cleanSummary || '').slice(0, 120),
      ...(ent.language ? { language: ent.language } : {}),
      ...(codeLines ? { codePreview: codeLines } : {}),
      ...(outLines ? { outputTail: outLines } : {}),
      ...(typeof ent.elapsedMs === 'number' ? { elapsedMs: ent.elapsedMs } : {}),
      startedAt: ent.startedAt,
      ...(delivered && delivered.length > 0 ? { deliverables: delivered.slice(0, 4) } : {}),
    };
  };

  const mcpAppLive = createMcpAppLiveController({
    arbiter,
    shadow,
    vm: options.vm,
    grantStore: mcpViewerGrants,
    getHttpOrigin: getMcpAppHttpOrigin,
    getActivePhase: () => {
      const running = activityLog.find((ent) => ent.status === 'running');
      if (!running) return null;
      return sanitizeViewerText(running.phaseTitle) || sanitizeViewerText(running.summary) || null;
    },
    getActivitySnapshot: () => {
      const visible = activityLog.filter((ent) => ent.tier !== 'T0');
      const running = visible.find((ent) => ent.status === 'running') ?? null;
      return {
        liveActivity: running ? toViewerActivitySummary(running) : null,
        recentActivities: [],
      };
    },
    performHumanTakeover,
    performHumanHandback: (clientId, clearClipboard) =>
      performHumanHandback(clientId, clearClipboard),
    launchQuickApp: async (appId) => {
      if (appId !== 'chromium' && appId !== 'foot') {
        return { ok: false, error: `Unsupported quick-launch app: ${String(appId)}` };
      }
      if (!launchGuestApp) {
        return { ok: false, error: 'VM driver not configured' };
      }
      const res = await launchGuestApp(appId);
      return res.ok
        ? { ok: true }
        : { ok: false, error: res.error || `Failed to launch ${appId}` };
    },
  });
  mcpAppLiveRef = mcpAppLive;

  const mcpHttpRoutes = createMcpHttpRouteHandler({
    demoMode,
    requireBearerToken: options.requireMcpBearerToken,
    isTrustedHubSession: (req) => hasValidHubSession(req),
    getActivePort: () => actualPort ?? port,
    mcpApp: {
      buildViewerMeta: mcpAppLive.buildViewerMeta,
      buildResourceDescriptors: () => buildMcpAppResourceDescriptors(getMcpAppHttpOrigin()),
      readAppResource: (uri) => readHi0McpAppResourceByUri(uri, getMcpAppHttpOrigin()),
      handleEntrypointLaunch: mcpAppLive.handleEntrypointLaunch,
      handleHiddenToolCall: mcpAppLive.handleHiddenToolCall,
      revokeSession: (sid) => {
        mcpViewerGrants.revokeSession(sid);
      },
    },
    osUsers,
    hostFsRelay,
    traceRecorder,
    dockerRelay,
    arbiter,
    vm: options.vm,
    workspaceDir: options.workspaceDir,
    getCurrentSpaceState: () => currentSpaceState,
    activeMcpToolDefinitions,
    readJsonBody,
    sendJson,
    extractBearerToken,
    enforceSingleDemoAgent,
    filterApprovedHarnessRoots,
    recordMcpClient,
    touchExternalAgentIdleTimer,
    extractEnvPythonPackages,
    runMcpTool,
  });

  const credentialProxyRoutes = createCredentialProxyRouteHandler({
    demoMode,
    proxy: credentialProxy,
    readJsonBody,
    sendJson,
    sendDemoModeLocked,
  });

  const handleSpaceRoutes = createSpaceRouteHandler({
    demoMode,
    baseDataDir: options.baseDataDir,
    workspaceDir: options.workspaceDir,
    frameAncestorsHeader,
    spaceConfig,
    arbiter,
    osUsers,
    bootstrap: options.bootstrap,
    vm: options.vm,
    pendingFolderLinkRequests,
    getCurrentSpaceState: () => currentSpaceState,
    setCurrentSpaceState: (next) => {
      currentSpaceState = next;
    },
    getEffectiveSpaceRoots,
    listPendingFolderLinkRequests,
    linkHostFolderAndSync,
    unlinkHostFolderAndSync,
    isFolderApprovalTakeoverActive: () => folderApprovalTakeoverActive,
    setFolderApprovalTakeoverActive: (active) => {
      folderApprovalTakeoverActive = active;
    },
    hasWaitingExternalTakeover,
    resolveHandbackWaiters,
    performHumanHandback,
    getLastHumanClientId,
    onSpaceSelected: (spaceDir) => {
      seedSpaceDirectory(spaceDir);
      syncWorkspaceLocaleFile(systemPreferences.language);
      syncWorkspaceEgressPolicyFile({
        mode: systemPreferences.network.mode,
        allowedDomains: systemPreferences.network.allowedDomains,
      });
      mcpRuntime.close();
      mcpRuntime = buildMcpRuntime(spaceDir);
      void hostBrowserRoutes.updateDownloadsDir(join(spaceDir, 'downloads'), spaceDir);
    },
    openInFinder,
    makeStateEvent,
    broadcastControlEvent,
    broadcastActivityEvent,
    readJsonBody: (req) => readJsonBody(req),
    sendJson,
    sendDemoModeLocked,
  });

  const handleSystemRoutes = createSystemRouteHandler({
    demoMode,
    wallpaperDir,
    preferencesStorePath,
    hostCpuCores,
    hostMemoryGb,
    iconStore,
    appUpdater,
    checkForUpdate: options.checkForUpdate,
    egressProxy,
    egressRefresher,
    spaceConfig,
    bootstrap: options.bootstrap,
    shadow,
    dockerRelay,
    hostFsRelay,
    devPortProxy,
    recentMcpClients,
    vm: options.vm,
    getSystemPreferences: () => systemPreferences,
    saveSystemPreferences,
    normalizeLanguage,
    normalizeNetworkPrefs,
    normalizeScenes,
    getAppliedQuota: () => appliedQuota,
    getLastEgressStatus: () => lastEgressStatus,
    isQuotaRestartRequired,
    applyAndRecordEgressPolicy: (policy) => applyAndRecordEgressPolicy(policy),
    invalidateAppsCache: () => {
      cachedAppsSnapshot = null;
    },
    extractEnvPythonPackages,
    buildUninstallerDeps,
    abortActiveCodeModeRuns,
    setCurrentSpaceState: (next) => {
      currentSpaceState = next;
    },
    broadcastWallpaperChanged: (payload) => {
      seq += 1;
      broadcastControlEvent({
        type: 'wallpaper.changed',
        seq,
        hasCustom: payload.hasCustom,
        url: payload.url,
        updatedAt: payload.updatedAt,
        state: payload.state,
      });
    },
    onThemeChanged: async ({ theme, preference, source }) => {
      currentTheme = theme;
      await hostBrowserRoutes.setColorScheme(theme);
      seq += 1;
      broadcastControlEvent({
        type: 'theme.changed',
        seq,
        epoch: arbiter.getSnapshot().epoch,
        theme,
        preference,
        source,
      });
    },
    onLocaleChanged: ({ locale, source }) => {
      seq += 1;
      broadcastControlEvent({
        type: 'locale.changed',
        seq,
        epoch: arbiter.getSnapshot().epoch,
        locale: locale === 'zh-Hans' ? 'zh-Hans' : 'en',
        source,
      });
    },
    readJsonBody: (req) => readJsonBody(req),
    sendJson,
    sendDemoModeLocked,
  });

  type HubRequestAuth =
    | { kind: 'session'; canControl: true }
    | { kind: 'viewer'; grant: McpViewerGrant; canControl: boolean }
    | null;

  const authenticateHubRequest = (req: IncomingMessage, url: URL): HubRequestAuth => {
    if (hasValidHubSession(req, url)) {
      return { kind: 'session', canControl: true };
    }
    const headerViewerToken =
      typeof req.headers['x-hi0-viewer-token'] === 'string'
        ? req.headers['x-hi0-viewer-token'].trim()
        : '';
    const queryViewerToken = url.searchParams.get('viewerToken')?.trim() ?? '';
    const rawViewerToken = headerViewerToken || queryViewerToken;
    if (rawViewerToken) {
      const grant = mcpViewerGrants.validate(rawViewerToken);
      if (grant) {
        return { kind: 'viewer', grant, canControl: grant.canControl };
      }
    }
    return null;
  };

  const isStdioBridgeMcpRoute = (pathname: string): boolean =>
    pathname === '/api/mcp/tools' ||
    pathname === '/api/mcp/resources' ||
    pathname === '/api/mcp/resources/read' ||
    pathname === '/api/mcp/prompts' ||
    pathname === '/api/mcp/prompts/get' ||
    pathname === '/api/mcp/session/roots';

  const isHostAdminOnlyRoute = (method: string, pathname: string): boolean => {
    if (pathname === '/api/docker-relay/toggle') return true;
    if (pathname === '/api/system/uninstall' || pathname === '/api/system/uninstall-plan') return true;
    if (pathname === '/api/system/update-download' || pathname === '/api/system/update-apply') return true;
    if (
      pathname === '/api/system/bootstrap/install-wsl' ||
      pathname === '/api/system/bootstrap/install-apple-container'
    ) {
      return true;
    }
    if (pathname === '/api/space/select') return true;
    if (method !== 'GET' && method !== 'HEAD') {
      if (pathname === '/api/users' || pathname.startsWith('/api/users/')) return true;
      if (pathname.startsWith('/api/credentials/')) return true;
      if (pathname.startsWith('/api/mcp/clients/')) return true;
      if (pathname.startsWith('/api/space/linked-folders')) return true;
    }
    return false;
  };

  const isDemoBlockedHubMutation = (method: string, pathname: string): boolean => {
    if (method === 'POST' && pathname === '/api/system/bootstrap/install-wsl') return true;
    if (method === 'POST' && pathname === '/api/system/bootstrap/install-apple-container') return true;
    if (method === 'POST' && /^\/api\/mcp\/clients\/[^/]+\/(?:install|open)$/.test(pathname)) {
      return true;
    }
    if (method === 'DELETE' && /^\/api\/mcp\/clients\/[^/]+$/.test(pathname)) return true;
    if (
      (method === 'POST' && pathname === '/api/users') ||
      (method === 'POST' && /^\/api\/users\/[^/]+\/rotate-token$/.test(pathname)) ||
      ((method === 'PATCH' || method === 'DELETE') && /^\/api\/users\/[^/]+$/.test(pathname))
    ) {
      return true;
    }
    return false;
  };

  const handleHttpRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // Portless-style `<name|port>.hi0.localhost:<hubPort>` requests bypass Hub control APIs
    // and proxy directly to the matching guest dev server over the loopback CONNECT tunnel.
    if (!demoMode) {
      const portlessTarget = parsePortlessHost(req.headers.host);
      if (portlessTarget) {
        await devPortProxy.handlePortlessHttp(req, res, portlessTarget);
        return;
      }
    }

    if (!isAllowedHost(req.headers.host, extraAllowedHosts)) {
      sendJson(res, 403, { ok: false, error: 'Forbidden host or origin' });
      return;
    }

    if (!isAllowedOrigin(req.headers.origin, actualPort ?? port, extraAllowedOrigins)) {
      sendJson(res, 403, { ok: false, error: 'Forbidden host or origin' });
      return;
    }
    const secFetchSite =
      typeof req.headers['sec-fetch-site'] === 'string'
        ? req.headers['sec-fetch-site'].trim().toLowerCase()
        : '';
    if (
      secFetchSite === 'cross-site' &&
      req.method &&
      req.method !== 'GET' &&
      req.method !== 'HEAD' &&
      req.method !== 'OPTIONS' &&
      extraAllowedOrigins.length === 0
    ) {
      sendJson(res, 403, { ok: false, error: 'Cross-site state mutation forbidden' });
      return;
    }

    let url: URL;
    try {
      url = new URL(req.url ?? '/', `http://${host}:${port}`);
    } catch {
      sendJson(res, 400, { ok: false, error: 'Malformed request URL' });
      return;
    }

    // Legacy same-origin workspace previews are permanently retired in favor of the
    // dedicated loopback preview origin (`http://127.0.0.1:<previewPort>/preview/<token>/...`).
    const rawReqTarget = req.url ?? '';
    if (
      url.pathname.startsWith(LEGACY_SPACE_PREVIEW_ROUTE_PREFIX) ||
      rawReqTarget.startsWith(LEGACY_SPACE_PREVIEW_ROUTE_PREFIX)
    ) {
      sendJson(res, 410, {
        ok: false,
        code: 'MOVED_TO_DEDICATED_PREVIEW_ORIGIN',
        error: 'Workspace previews are served on the dedicated preview origin.',
      });
      return;
    }

    // Native shell / browser one-time session handoff (`GET /?sessionToken=<token>`):
    // verifies token in constant time, issues an `HttpOnly; SameSite=Strict` cookie,
    // and 302-redirects to the clean URL with `sessionToken` stripped from history/Referer.
    if (
      (req.method === 'GET' || req.method === 'HEAD') &&
      !url.pathname.startsWith('/api/') &&
      url.searchParams.has('sessionToken')
    ) {
      const provided = url.searchParams.get('sessionToken')?.trim() ?? '';
      if (!timingSafeTokenMatch(sessionToken, provided)) {
        res.writeHead(403, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
        });
        res.end(JSON.stringify({ ok: false, code: 'INVALID_SESSION_TOKEN', error: 'Invalid session token' }));
        return;
      }
      const cleanUrl = new URL(url.toString());
      cleanUrl.searchParams.delete('sessionToken');
      const redirectLocation = `${cleanUrl.pathname}${cleanUrl.search}`;
      res.writeHead(302, {
        Location: redirectLocation || '/',
        'Set-Cookie': buildSessionSetCookieHeader(),
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
      });
      res.end();
      return;
    }

    // Explicit cookie exchange endpoint for programmatic clients / consoles
    if (req.method === 'POST' && url.pathname === '/api/auth/session') {
      const body = (await readJsonBody(req).catch(() => ({}))) as Record<string, unknown>;
      const bodyToken = typeof body.token === 'string' ? body.token.trim() : '';
      const valid = hasValidHubSession(req) || timingSafeTokenMatch(sessionToken, bodyToken);
      if (!valid) {
        sendJson(res, 401, { ok: false, code: 'INVALID_SESSION_TOKEN', error: 'Invalid session token' });
        return;
      }
      const payload = JSON.stringify({ ok: true });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(payload),
        'Set-Cookie': buildSessionSetCookieHeader(),
        'Cache-Control': 'no-store',
      });
      res.end(payload);
      return;
    }

    // Public unauthenticated readiness/health probes (zero secrets)
    if (req.method === 'GET' && url.pathname === '/api/health') {
      sendJson(res, 200, {
        ok: true,
        authRequired: true,
        appVersion: process.env.HI0_APP_VERSION || '0.3.0',
      });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/status') {
      const hostPlatform = getHostPlatform();
      const defaultRuntime: VmRuntimeKind =
        hostPlatform === 'win32' ? 'wsl2' : hostPlatform === 'darwin' ? 'apple-container' : 'docker';
      const vm = options.vm
        ? await options.vm.status()
        : {
            runtime: defaultRuntime,
            vmName: 'hi0-computer',
            image: 'hi0-runtime:v1',
            guestArch: getDefaultGuestArch(),
            vmRunning: false,
            waylandReady: false,
            firewallActive: false,
            blockedCidrs: [],
            workspaceDir: '',
            apps: [],
          };
      if (options.bootstrap && options.vm) {
        options.bootstrap.reconcileVmStatus?.(vm);
      }
      const hbEnabled = hostBrowserRoutes.isEnabled();
      const hbStatus = hostBrowserInstance?.getStatus() ?? null;
      const hbUnavailableReason = hbEnabled
        ? hbStatus?.unavailableReason
        : hostBrowserRoutes.getUnavailableReason();
      sendJson(res, 200, {
        ok: true,
        authRequired: true,
        appVersion: process.env.HI0_APP_VERSION || '0.3.0',
        spaceInitialized: Boolean(currentSpaceState.initialized),
        hostPlatform,
        hostArch: process.arch,
        demoMode,
        ...(demoExpiresAt ? { demoExpiresAt } : {}),
        ...(demoMcpUrl ? { demoMcpUrl } : {}),
        ...(demoSessionId ? { demoSessionId } : {}),
        previewOrigin: workspacePreview.getOrigin(),
        browserNewTabUrl: workspacePreview.getNewTabUrl(),
        hostBrowser: {
          available: hbEnabled,
          running: hbEnabled && Boolean(hbStatus?.running),
          ...(hbUnavailableReason ? { unavailableReason: hbUnavailableReason } : {}),
        },
        control: arbiter.getSnapshot(),
        waitingExternalTakeover: hasWaitingExternalTakeover(),
        vm,
        ...(options.bootstrap ? { bootstrap: options.bootstrap.getSnapshot() } : {}),
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/demo/ping') {
      sendJson(res, 200, { ok: true, demoMode });
      return;
    }

    // Streamable HTTP `/mcp` and unified REST `/api/mcp/call` enforce per-client Bearer token
    // or trusted Hub session auth inside `mcpHttpRoutes`.
    if (await mcpHttpRoutes.handleRequest(req, res, url)) {
      return;
    }

    // Hub Session Auth gate for ALL remaining `/api/*` endpoints
    const hubAuth = authenticateHubRequest(req, url);
    if (url.pathname.startsWith('/api/')) {
      if (isStdioBridgeMcpRoute(url.pathname)) {
        const bearerToken = extractBearerToken(req, url);
        const tokenUser = bearerToken ? osUsers.resolveByToken(bearerToken) : null;
        const hasMcpBridgeAuth =
          hubAuth?.kind === 'session' || Boolean(tokenUser && tokenUser.enabled) || demoMode;
        if (!hasMcpBridgeAuth) {
          sendJson(res, 401, {
            ok: false,
            code: 'AUTH_REQUIRED',
            error: 'Valid agent Bearer token or Hub session authentication required',
          });
          return;
        }
      } else {
        if (!hubAuth) {
          sendJson(res, 401, {
            ok: false,
            code: 'AUTH_REQUIRED',
            error: 'Hub session authentication required',
          });
          return;
        }
        const methodUpper = (req.method ?? 'GET').toUpperCase();
        if (hubAuth.kind === 'viewer') {
          if (!hubAuth.canControl && methodUpper !== 'GET' && methodUpper !== 'HEAD') {
            sendJson(res, 403, {
              ok: false,
              code: 'FORBIDDEN',
              error: 'Read-only MCP viewer cannot perform mutating operations',
            });
            return;
          }
          if (isHostAdminOnlyRoute(methodUpper, url.pathname)) {
            sendJson(res, 403, {
              ok: false,
              code: 'SESSION_AUTH_REQUIRED',
              error: 'Full Hub session authentication is required for host administration',
            });
            return;
          }
        }
      }
      if (demoMode && isDemoBlockedHubMutation((req.method ?? 'GET').toUpperCase(), url.pathname)) {
        sendDemoModeLocked(res);
        return;
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/windows/state') {
      try {
        const body = await readJsonBody(req);
        const list = Array.isArray(body.windows) ? body.windows : [];
        liveWindows = list
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
          .slice(0, 64)
          .map((item) => ({
            key: String(item.key ?? ''),
            appId: String(item.appId ?? ''),
            title: String(item.title ?? ''),
            focused: Boolean(item.focused),
            minimized: Boolean(item.minimized),
            maximized: Boolean(item.maximized),
            fullscreen: Boolean(item.fullscreen),
            pinned: Boolean(item.pinned),
            x: Number(item.x ?? 0),
            y: Number(item.y ?? 0),
            width: Number(item.width ?? 0),
            height: Number(item.height ?? 0),
          }));
        sendJson(res, 200, { ok: true, count: liveWindows.length });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: (err as Error).message });
      }
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/windows/state') {
      sendJson(res, 200, { ok: true, windows: liveWindows });
      return;
    }

    if (url.pathname.startsWith('/api/demo/scenarios')) {
      if (!demoMode || !demoDirector) {
        sendJson(res, 403, { ok: false, error: 'Demo scenarios are only available in online demo mode' });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/demo/scenarios') {
        sendJson(res, 200, { ok: true, ...demoDirector.getSnapshot() });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/demo/scenarios/stop') {
        sendJson(res, 200, { ok: true, ...demoDirector.stop() });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/demo/scenarios/continue') {
        sendJson(res, 200, { ok: true, ...demoDirector.continueFromCheckpoint() });
        return;
      }
      const runMatch = url.pathname.match(/^\/api\/demo\/scenarios\/([^/]+)\/run$/);
      if (req.method === 'POST' && runMatch) {
        const scenarioId = decodeURIComponent(runMatch[1]);
        if (!isDemoScenarioId(scenarioId)) {
          sendJson(res, 400, { ok: false, error: `Unknown demo scenario: ${scenarioId}` });
          return;
        }
        const snap = await demoDirector.start(scenarioId);
        sendJson(res, 200, { ok: true, ...snap });
        return;
      }
      sendJson(res, 404, { ok: false, error: 'Not found' });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/system/bootstrap') {
      if (options.bootstrap) {
        sendJson(res, 200, { ok: true, bootstrap: options.bootstrap.getSnapshot() });
        return;
      }
      const vmStatus = options.vm ? await options.vm.status() : null;
      const hostPlatform = getHostPlatform();
      const runtimeEngine: VmRuntimeKind =
        vmStatus?.runtime ??
        options.vm?.runtime ??
        (hostPlatform === 'win32' ? 'wsl2' : hostPlatform === 'darwin' ? 'apple-container' : 'docker');
      const fallback: RuntimeBootstrapSnapshot = {
        phase: vmStatus?.waylandReady ? 'ready' : vmStatus?.vmRunning ? 'starting_vm' : 'idle',
        image: vmStatus?.image ?? 'hi0-runtime:v1',
        ready: Boolean(vmStatus?.waylandReady),
        hostPlatform,
        hostArch: process.arch,
        runtimeEngine,
        runtimeImageFormat: runtimeEngine === 'wsl2' ? 'wsl-rootfs' : 'oci',
        guestArch: vmStatus?.guestArch ?? getDefaultGuestArch(),
        needsReboot: false,
        containerCliInstalled: vmStatus ? true : null,
        imagePresent: vmStatus?.vmRunning ? true : null,
        downloadedBytes: 0,
        totalBytes: 0,
        percent: vmStatus?.waylandReady ? 100 : 0,
        speedBps: 0,
        etaSec: null,
        sourceUrl: null,
        containerDownloadUrl: APPLE_CONTAINER_RELEASES_URL,
        error: null,
        errorCode: null,
        canRetry: false,
        updatedAt: Date.now(),
      };
      sendJson(res, 200, { ok: true, bootstrap: fallback });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/system/bootstrap/wsl') {
      sendJson(res, 200, { ok: true, installer: wslRuntimeInstaller.getSnapshot() });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/system/bootstrap/install-wsl') {
      if (process.platform !== 'win32' && !options.wslRuntimeInstaller && !options.vm?.installWslEngine) {
        sendJson(res, 400, { ok: false, error: 'WSL2 installation is only supported on Windows' });
        return;
      }
      const body = (await readJsonBody(req).catch(() => ({}))) as { async?: boolean } | null;
      if (body?.async) {
        if (!options.wslRuntimeInstaller && !options.vm?.installWslEngine) {
          sendJson(res, 400, { ok: false, error: 'WSL2 installation driver not configured' });
          return;
        }
        const installer = wslRuntimeInstaller.startInstall();
        sendJson(res, 200, { ok: true, installer });
        return;
      }
      if (!options.vm?.installWslEngine) {
        sendJson(res, 400, { ok: false, error: 'WSL2 installation is only supported on Windows' });
        return;
      }
      try {
        const result = await options.vm.installWslEngine();
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, 500, { ok: false, needsReboot: false, output: (err as Error).message });
      }
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/system/bootstrap/apple-container') {
      sendJson(res, 200, { ok: true, installer: appleContainerInstaller.getSnapshot() });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/system/bootstrap/install-apple-container') {
      if (process.platform !== 'darwin' && !options.appleContainerInstaller) {
        sendJson(res, 400, {
          ok: false,
          error: 'Apple Container installation is only supported on macOS',
        });
        return;
      }
      const installer = appleContainerInstaller.startInstall();
      sendJson(res, 200, { ok: true, installer });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/system/bootstrap/start') {
      if (!options.bootstrap) {
        if (!options.vm) {
          sendJson(res, 501, { ok: false, error: 'Bootstrap manager not configured' });
          return;
        }
        void options.vm.ensureRunning().catch(() => null);
        sendJson(res, 200, { ok: true });
        return;
      }
      const body = (await readJsonBody(req)) as {
        cnMirror?: boolean;
        manifestUrl?: string;
        forceRetry?: boolean;
      };
      // Prevent supply-chain/SSRF injection: only accept official Hi0 release HTTPS manifest URLs if provided
      let safeManifestUrl: string | undefined;
      if (typeof body?.manifestUrl === 'string' && body.manifestUrl.trim()) {
        let parsedManifest: URL;
        try {
          parsedManifest = new URL(body.manifestUrl.trim());
        } catch {
          sendJson(res, 400, { ok: false, error: 'Invalid manifestUrl' });
          return;
        }
        const mHost = parsedManifest.hostname.toLowerCase();
        const isOfficialManifest =
          parsedManifest.protocol === 'https:' &&
          (mHost === 'dl.hi0.app' ||
            (mHost === 'github.com' &&
              /^\/rowtion\/hi0(?:-computer)?\/releases\//i.test(parsedManifest.pathname)));
        if (!isOfficialManifest) {
          sendJson(res, 400, { ok: false, error: 'manifestUrl must point to an official Hi0 release host' });
          return;
        }
        safeManifestUrl = parsedManifest.toString();
      }
      void options.bootstrap
        .start({
          cnMirror: Boolean(body?.cnMirror),
          manifestUrl: safeManifestUrl,
          forceRetry: body?.forceRetry !== false,
        })
        .catch(() => null);
      sendJson(res, 200, { ok: true, bootstrap: options.bootstrap.getSnapshot() });
      return;
    }

    const iconMatch =
      req.method === 'GET' ? url.pathname.match(/^\/api\/apps\/([^/]+)\/icon$/) : null;
    if (iconMatch) {
      const appId = decodeURIComponent(iconMatch[1]);
      if (!isValidAppIconId(appId)) {
        res.writeHead(400);
        res.end();
        return;
      }
      try {
        const apps = await getAppsSnapshot();
        const entry = apps.find((a) => a.id === appId);
        if (!entry) {
          res.writeHead(204, { 'Cache-Control': 'no-store' });
          res.end();
          return;
        }
        const resolved = await iconStore.resolveIcon(
          entry,
          options.vm?.readAppIcon ? (id) => options.vm!.readAppIcon!(id) : undefined,
        );
        if (!resolved) {
          res.writeHead(204, { 'Cache-Control': 'public, max-age=300' });
          res.end();
          return;
        }
        res.writeHead(200, {
          'Content-Type': resolved.contentType,
          'Content-Length': String(resolved.data.byteLength),
          'Cache-Control': 'public, max-age=86400',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; sandbox",
        });
        res.end(resolved.data);
      } catch {
        res.writeHead(204, { 'Cache-Control': 'no-store' });
        res.end();
      }
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/browser/favicon') {
      // P2 #14: Respect active network egress policy before making outbound favicon requests
      const activeEgress = systemPreferences.network;
      if (activeEgress.mode === 'none') {
        res.writeHead(204, { 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      const host = (url.searchParams.get('host') ?? '').trim().toLowerCase();
      if (
        !host ||
        host.length > 253 ||
        !/^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/.test(host) ||
        host === 'localhost'
      ) {
        res.writeHead(404);
        res.end();
        return;
      }
      if (
        activeEgress.mode === 'allowlist' &&
        !matchesAllowedDomain(host, activeEgress.allowedDomains)
      ) {
        res.writeHead(204, { 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      const cached = faviconCache.get(host);
      if (cached) {
        if (!cached.body) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, {
          'Content-Type': cached.contentType,
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; sandbox",
          'Cache-Control': 'public, max-age=86400',
        });
        res.end(cached.body);
        return;
      }
      try {
        const upstream = await fetch(`https://icons.duckduckgo.com/ip3/${encodeURIComponent(host)}.ico`, {
          signal: AbortSignal.timeout(3500),
        });
        if (!upstream.ok) {
          faviconCache.set(host, { body: null, contentType: '' });
          res.writeHead(404);
          res.end();
          return;
        }
        const buf = Buffer.from(await upstream.arrayBuffer());
        const rawCt = (upstream.headers.get('content-type') || 'image/x-icon').split(';')[0].trim().toLowerCase();
        if (!rawCt.startsWith('image/') || buf.length === 0 || buf.length > 262_144) {
          faviconCache.set(host, { body: null, contentType: '' });
          res.writeHead(404);
          res.end();
          return;
        }
        if (faviconCache.size > 200) faviconCache.clear();
        faviconCache.set(host, { body: buf, contentType: rawCt });
        res.writeHead(200, {
          'Content-Type': rawCt,
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; sandbox",
          'Cache-Control': 'public, max-age=86400',
        });
        res.end(buf);
      } catch {
        res.writeHead(404);
        res.end();
      }
      return;
    }

    if (await hostBrowserRoutes.handleHttp(req, res, url)) {
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/apps/launch') {
      try {
        const body = await readJsonBody(req);
        const app = typeof body.app === 'string' ? body.app.trim() : '';
        if (!app) {
          sendJson(res, 400, { ok: false, error: 'app is required' });
          return;
        }
        const args = Array.isArray(body.args) ? body.args.map(String) : undefined;
        const hostLaunched = await hostBrowserRoutes.tryLaunchApp(app, args);
        if (hostLaunched) {
          sendJson(res, hostLaunched.ok ? 200 : 400, { ...hostLaunched, backend: 'host-cdp' });
          return;
        }
        if (!options.vm) {
          sendJson(res, 501, { ok: false, error: 'VM driver not configured' });
          return;
        }
        hostBrowserRoutes.getRuntimeBridge().markWaylandActive();
        const rawResult = await options.vm.launchApp(app, args);
        const result = await routeLocalServiceToHostBrowser(
          rawResult as unknown as Record<string, unknown>,
        );
        sendJson(res, result.ok ? 200 : 400, result);
      } catch (err) {
        sendJson(res, 500, { ok: false, error: (err as Error).message });
      }
      return;
    }


    if (req.method === 'POST' && url.pathname === '/api/apps/install') {
      if (demoMode) {
        sendDemoModeLocked(res);
        return;
      }
      if (!options.vm) {
        sendJson(res, 501, { ok: false, error: 'VM driver not configured' });
        return;
      }
      try {
        const body = await readJsonBody(req);
        const app = typeof body.app === 'string' ? body.app.trim() : '';
        const pkg = typeof body.pkg === 'string' && body.pkg.trim() ? body.pkg.trim() : undefined;
        if (!app && !pkg) {
          sendJson(res, 400, { ok: false, error: 'app or pkg is required' });
          return;
        }
        const result = await options.vm.installApp(app || pkg!, pkg);
        if (result.ok) {
          cachedAppsSnapshot = null;
          iconStore.invalidate(app || pkg!);
        }
        sendJson(res, result.ok ? 200 : 400, result);
      } catch (err) {
        sendJson(res, 500, { ok: false, error: (err as Error).message });
      }
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/session/reset') {
      if (demoMode) {
        sendDemoModeLocked(res);
        return;
      }
      if (!options.vm) {
        sendJson(res, 501, { ok: false, error: 'VM driver not configured' });
        return;
      }
      try {
        options.bootstrap?.setVmReconfiguring?.(true);
        const vm = await options.vm.reset();
        appliedQuota = { ...systemPreferences.resourceQuota };
        healGuestRelaysAfterVmRestart();
        sendJson(res, 200, { ok: true, vm, control: arbiter.getSnapshot() });
      } catch (err) {
        sendJson(res, 500, { ok: false, error: (err as Error).message });
      } finally {
        options.bootstrap?.setVmReconfiguring?.(false);
      }
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/mcp/tools') {
      sendJson(res, 200, { ok: true, mode: 'code', tools: activeMcpToolDefinitions });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/mcp/resources') {
      const vmSt = options.vm ? await options.vm.status().catch(() => null) : null;
      const catalog = buildMcpResourcesCatalog({
        apps: vmSt?.apps ?? [],
        appResourceDescriptors: buildMcpAppResourceDescriptors(getMcpAppHttpOrigin()),
      });
      sendJson(res, 200, {
        ok: true,
        resources: catalog.resources,
        resourceTemplates: catalog.resourceTemplates,
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/mcp/resources/read') {
      const body = (await readJsonBody(req).catch(() => ({}))) as Record<string, unknown>;
      const uri = typeof body.uri === 'string' ? body.uri.trim() : '';
      if (isMcpAppUiResourceUri(uri)) {
        const appRes = readHi0McpAppResourceByUri(uri, getMcpAppHttpOrigin());
        const caller =
          typeof req.headers['x-hi0-user'] === 'string' ? req.headers['x-hi0-user'].trim() : 'stdio';
        console.log(`[hi0-mcp] resources/read uri=${uri} client=${caller || 'stdio'} ok=${Boolean(appRes)}`);
        if (!appRes) {
          sendJson(res, 404, { ok: false, error: `MCP App bundle unavailable: ${uri}` });
          return;
        }
        sendJson(res, 200, { ok: true, ...appRes });
        return;
      }
      const userId =
        typeof req.headers['x-hi0-user'] === 'string' ? req.headers['x-hi0-user'].trim() : undefined;
      const [vmSt, envInfo] = await Promise.all([
        options.vm ? options.vm.status().catch(() => null) : Promise.resolve(null),
        uri === 'hi0://store/catalog' && options.vm?.getEnvironment
          ? options.vm.getEnvironment().catch(() => null)
          : Promise.resolve(null),
      ]);
      const resolvedUser = userId ? osUsers.get(userId) : null;
      const snap = arbiter.getSnapshot();
      const result = readUnifiedMcpResource(uri, {
        controlState: snap.state,
        controlLocked: snap.locked,
        epoch: snap.epoch,
        vmRunning: Boolean(vmSt?.vmRunning),
        waylandReady: Boolean(vmSt?.waylandReady),
        resources: vmSt?.resources ?? null,
        apps: vmSt?.apps ?? [],
        installedPythonPackages: extractEnvPythonPackages(envInfo).map((p) => p.name),
        spaceDir: currentSpaceState.spaceDir || options.workspaceDir || undefined,
        linkedFolders: currentSpaceState.linkedFolders,
        userId: resolvedUser?.id ?? userId,
        userHome: resolvedUser ? osUsers.containerHomePath(resolvedUser) : undefined,
      });
      if (!result) {
        sendJson(res, 404, { ok: false, error: `Resource not found: ${uri}` });
        return;
      }
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/mcp/prompts') {
      sendJson(res, 200, { ok: true, prompts: listUnifiedMcpPrompts() });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/mcp/prompts/get') {
      const body = (await readJsonBody(req).catch(() => ({}))) as Record<string, unknown>;
      const promptName = typeof body.name === 'string' ? body.name.trim() : '';
      const promptArgs =
        body.arguments && typeof body.arguments === 'object' && !Array.isArray(body.arguments)
          ? (body.arguments as Record<string, unknown>)
          : {};
      const result = getUnifiedMcpPrompt(promptName, promptArgs);
      if (!result) {
        sendJson(res, 404, { ok: false, error: `Prompt not found: ${promptName}` });
        return;
      }
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/mcp/scorecard') {
      const requestedSession = (url.searchParams.get('session') ?? '').trim();
      if (requestedSession) {
        const card = behaviorGovernor.getScorecard(requestedSession);
        sendJson(res, card ? 200 : 404, card ? { ok: true, scorecard: card } : { ok: false, error: 'Session scorecard not found' });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        scorecards: behaviorGovernor.listScorecards(),
      });
      return;
    }

    if (req.method === 'DELETE' && url.pathname === '/api/mcp/scorecard') {
      const requestedSession = (url.searchParams.get('session') ?? '').trim();
      behaviorGovernor.resetSession(requestedSession || undefined);
      sendJson(res, 200, { ok: true });
      return;
    }

    // Second-OS Portless Dev Server Sharing APIs
    if (req.method === 'GET' && url.pathname === '/api/dev-ports') {
      if (demoMode) {
        sendDemoModeLocked(res);
        return;
      }
      const ports = await devPortProxy.listSharedPorts();
      sendJson(res, 200, {
        ok: true,
        hubPort: actualPort ?? port,
        ports,
        aliases: devPortProxy.listAliases(),
        forwards: devPortProxy.listHostForwards(),
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/dev-ports/alias') {
      if (demoMode) {
        sendDemoModeLocked(res);
        return;
      }
      const body = (await readJsonBody(req).catch(() => ({}))) as Record<string, unknown>;
      const name = typeof body.name === 'string' ? body.name : '';
      const targetPort = Number(body.port);
      const outcome = devPortProxy.setAlias(name, targetPort);
      sendJson(res, outcome.ok ? 200 : 400, {
        ...outcome,
        ...(outcome.ok && outcome.alias
          ? { portlessUrl: `http://${outcome.alias}.hi0.localhost:${actualPort ?? port}` }
          : {}),
      });
      return;
    }

    if (req.method === 'DELETE' && url.pathname === '/api/dev-ports/alias') {
      if (demoMode) {
        sendDemoModeLocked(res);
        return;
      }
      const name = (url.searchParams.get('name') ?? '').trim();
      const removed = devPortProxy.removeAlias(name);
      sendJson(res, 200, { ok: true, removed });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/dev-ports/forward') {
      if (demoMode) {
        sendDemoModeLocked(res);
        return;
      }
      const body = (await readJsonBody(req).catch(() => ({}))) as Record<string, unknown>;
      const guestPort = Number(body.guestPort ?? body.port);
      const hostPort = body.hostPort !== undefined ? Number(body.hostPort) : undefined;
      const outcome = await devPortProxy.startHostForward(guestPort, hostPort);
      sendJson(res, outcome.ok ? 200 : 400, outcome);
      return;
    }

    if (req.method === 'DELETE' && url.pathname === '/api/dev-ports/forward') {
      if (demoMode) {
        sendDemoModeLocked(res);
        return;
      }
      const hostPort = Number(url.searchParams.get('hostPort') ?? url.searchParams.get('port'));
      const stopped = Number.isInteger(hostPort) ? await devPortProxy.stopHostForward(hostPort) : false;
      sendJson(res, 200, { ok: true, stopped });
      return;
    }

    // Second-OS Host Docker Socket Relay APIs
    if (req.method === 'GET' && url.pathname === '/api/docker-relay/status') {
      if (demoMode) {
        sendDemoModeLocked(res);
        return;
      }
      sendJson(res, 200, { ok: true, ...dockerRelay.getStatus() });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/docker-relay/toggle') {
      if (demoMode) {
        sendDemoModeLocked(res);
        return;
      }
      const body = (await readJsonBody(req).catch(() => ({}))) as Record<string, unknown>;
      const enabled = Boolean(body.enabled);
      const status = await dockerRelay.setEnabled(enabled);
      sendJson(res, 200, { ok: true, ...status });
      return;
    }

    // Harness-Following Scoped HostFS Relay APIs (zero-restart, least-privilege workspace roots)
    if (req.method === 'GET' && url.pathname === '/api/hostfs/status') {
      sendJson(res, 200, { ok: true, ...hostFsRelay.getStatus(), sessions: hostFsRelay.listSessions() });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/mcp/session/roots') {
      if (demoMode) {
        sendJson(res, 200, { ok: true, roots: [], mountpoint: hostFsRelay.mountpoint });
        return;
      }
      const bearerToken = extractBearerToken(req, url);
      const tokenUser = bearerToken ? osUsers.resolveByToken(bearerToken) : null;
      if (bearerToken && !tokenUser) {
        sendJson(res, 403, { ok: false, error: 'Invalid agent token' });
        return;
      }
      const body = (await readJsonBody(req)) as Record<string, unknown>;
      const sessionId =
        (typeof body.sessionId === 'string' && body.sessionId.trim()) ||
        (typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'].trim() : '');
      if (!sessionId || sessionId.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(sessionId)) {
        sendJson(res, 400, { ok: false, error: 'Valid sessionId is required' });
        return;
      }
      const rawIdentity =
        (typeof body.userId === 'string' && body.userId.trim()) ||
        (typeof req.headers['x-hi0-user'] === 'string' ? req.headers['x-hi0-user'].trim() : '') ||
        (typeof body.client === 'string' && body.client.trim()) ||
        '';
      const callerUser =
        tokenUser ??
        (hubAuth?.kind === 'session' && rawIdentity ? osUsers.resolveExisting(rawIdentity) : null);
      if (!callerUser || !callerUser.enabled) {
        sendJson(res, 403, { ok: false, error: 'Registered enabled agent identity is required to attach session roots' });
        return;
      }
      const rawRoots = Array.isArray(body.roots) ? (body.roots as HarnessRootInput[]) : [];
      // Only permit host roots already approved in Space or persisted linkedFolders
      const approvedRoots = filterApprovedHarnessRoots(rawRoots);
      const source =
        body.source === 'mcp_roots' ||
        body.source === 'stdio_cwd' ||
        body.source === 'http_header' ||
        body.source === 'explicit'
          ? body.source
          : 'mcp_roots';
      if (mcpSessionUserIds.size >= 500 && !mcpSessionUserIds.has(sessionId)) {
        const oldest = mcpSessionUserIds.keys().next().value;
        if (oldest !== undefined) mcpSessionUserIds.delete(oldest);
      }
      mcpSessionUserIds.set(sessionId, callerUser.id);
      const active = hostFsRelay.setSessionRoots(sessionId, approvedRoots, {
        client: typeof body.client === 'string' ? body.client : callerUser.id,
        userId: callerUser.id,
        source,
      });
      traceRecorder.onWorkspaceRootChanged(sessionId, active[0]?.name);
      sendJson(res, 200, {
        ok: true,
        sessionId,
        mountpoint: hostFsRelay.mountpoint,
        roots: active,
        fuseRunning: hostFsRelay.getStatus().running,
      });
      return;
    }

    if (req.method === 'DELETE' && url.pathname === '/api/mcp/session/roots') {
      const sessionId =
        url.searchParams.get('sessionId')?.trim() ||
        (typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'].trim() : '');
      const cleared = sessionId ? hostFsRelay.clearSessionRoots(sessionId) : false;
      if (sessionId) {
        mcpSessionUserIds.delete(sessionId);
        traceRecorder.endSessionBucket(sessionId);
        mcpViewerGrants.revokeSession(sessionId);
      }
      sendJson(res, 200, { ok: true, cleared });
      return;
    }

    // Live 4-tier execution stream API (in-memory only; trace replay/export removed)
    if (req.method === 'GET' && url.pathname === '/api/traces/live') {
      sendJson(res, 200, {
        ok: true,
        enabled: traceRecorder.isEnabled(),
        hierarchies: traceRecorder.getLiveHierarchies(),
      });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/traces') {
      sendJson(res, 200, {
        ok: true,
        enabled: traceRecorder.isEnabled(),
        activeTraceId: traceRecorder.getActiveTraceId(),
        activeTraceIds: traceRecorder.getActiveTraceIds(),
        traces: traceRecorder.listTraces(),
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/traces/new') {
      const body = (await readJsonBody(req).catch(() => ({}))) as Record<string, unknown>;
      const title = typeof body.title === 'string' ? body.title : undefined;
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId : undefined;
      const out = traceRecorder.startNewRun(title, sessionId);
      sendJson(res, 200, {
        ok: true,
        previousTraceId: out.previousTraceId,
        activeTraceId: traceRecorder.getActiveTraceId(sessionId),
        activeTraceIds: traceRecorder.getActiveTraceIds(),
      });
      return;
    }

    const traceItemMatch = url.pathname.match(/^\/api\/traces\/([^/]+)$/);
    if (traceItemMatch && (req.method === 'GET' || req.method === 'DELETE' || req.method === 'PATCH')) {
      const traceId = decodeURIComponent(traceItemMatch[1]);
      if (req.method === 'DELETE') {
        const deleted = traceRecorder.deleteTrace(traceId);
        sendJson(res, deleted ? 200 : 404, { ok: deleted });
        return;
      }
      if (req.method === 'PATCH') {
        const body = (await readJsonBody(req).catch(() => ({}))) as Record<string, unknown>;
        const updated = traceRecorder.renameTrace(traceId, {
          title: typeof body.title === 'string' ? body.title : undefined,
          turnId: typeof body.turnId === 'string' ? body.turnId : undefined,
          turnTitle: typeof body.turnTitle === 'string' ? body.turnTitle : undefined,
        });
        if (!updated) {
          sendJson(res, 404, { ok: false, error: 'Session not found' });
          return;
        }
        sendJson(res, 200, { ok: true, trace: updated });
        return;
      }
      const trace = traceRecorder.getTrace(traceId);
      if (!trace) {
        sendJson(res, 404, { ok: false, error: 'Session not found' });
        return;
      }
      sendJson(res, 200, { ok: true, trace });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/mcp/connect-info') {
      const hubBase = `http://${host}:${actualPort ?? port}`;
      const stdioScript = resolveStdioScriptPath();
      const vmSt = options.vm ? await options.vm.status().catch(() => null) : null;
      const resourceCatalog = buildMcpResourcesCatalog({ apps: vmSt?.apps ?? [] });
      sendJson(res, 200, {
        ok: true,
        hubUrl: hubBase,
        httpUrl: `${hubBase}/mcp`,
        stdioCommand: process.execPath,
        stdioArgs: [stdioScript],
        toolCount: activeMcpToolDefinitions.length,
        mcpToolMode: 'code',
        resourceCount: resourceCatalog.resources.length,
        promptCount: listUnifiedMcpPrompts().length,
        controlState: arbiter.getSnapshot().state,
        recentClients: listRecentClients(),
      });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/mcp/clients') {
      const clients = syncOsUsersWithHostMcpClients();
      sendJson(res, 200, {
        ok: true,
        clients,
        users: osUsers.list(),
      });
      return;
    }

    const mcpClientInspectMatch = url.pathname.match(/^\/api\/mcp\/clients\/([^/]+)\/inspect$/);
    if (req.method === 'GET' && mcpClientInspectMatch) {
      const clientId = decodeURIComponent(mcpClientInspectMatch[1]);
      if (!isHostMcpClientId(clientId)) {
        sendJson(res, 400, { ok: false, error: `Unsupported host MCP client: ${clientId}` });
        return;
      }
      const report = inspectHostAgentClient(clientId, { homeDir: options.hostHomeDir });
      sendJson(res, 200, { ok: true, report });
      return;
    }

    const mcpClientInstallMatch = url.pathname.match(/^\/api\/mcp\/clients\/([^/]+)\/install$/);
    if (req.method === 'POST' && mcpClientInstallMatch) {
      const clientId = decodeURIComponent(mcpClientInstallMatch[1]);
      if (!isHostMcpClientId(clientId)) {
        sendJson(res, 400, { ok: false, error: `Unsupported host MCP client: ${clientId}` });
        return;
      }
      try {
        const user = osUsers.resolveOrCreate(clientId, 'mcp-host');
        const registry = getHostMcpRegistry();
        const installed = registry.install(clientId as HostMcpClientId, { token: user.token });
        let skillsInstalled: string[] = [];
        try {
          const skillRes = installHi0Skill({
            sourceDir: resolveBundledSkillSourceDir(),
            homeDir: options.hostHomeDir ?? osHomedir(),
            includeClaude: clientId === 'claude-code',
            includeCodex: clientId === 'codex',
          });
          skillsInstalled = skillRes
            .filter((s) => s.status === 'installed')
            .map((s) => s.targetDir);
        } catch {
          // Non-fatal if skill target cannot be written
        }
        sendJson(res, 200, {
          ok: true,
          client: installed.client,
          user,
          skillsInstalled,
          clients: registry.listClients(),
          users: osUsers.list(),
        });
      } catch (err) {
        sendJson(res, 500, { ok: false, error: (err as Error).message });
      }
      return;
    }

    const mcpClientOpenMatch = url.pathname.match(/^\/api\/mcp\/clients\/([^/]+)\/open$/);
    if (req.method === 'POST' && mcpClientOpenMatch) {
      const clientId = decodeURIComponent(mcpClientOpenMatch[1]);
      if (!isHostMcpClientId(clientId)) {
        sendJson(res, 400, { ok: false, error: `Unsupported host MCP client: ${clientId}` });
        return;
      }
      const candidates = getHostMcpOpenApps(clientId);
      if (process.platform === 'win32') {
        const winExes = getHostMcpWinExecutables(clientId, options.hostHomeDir);
        let openedApp: string | null = null;
        for (const exePath of winExes) {
          if (!existsSync(exePath)) continue;
          try {
            const child = spawn(exePath, [], {
              detached: true,
              stdio: 'ignore',
              windowsHide: false,
            });
            child.unref();
            openedApp = exePath;
            break;
          } catch {
            // Try next candidate
          }
        }
        if (!openedApp) {
          const pfn = findWinStorePackageFamilyName(
            options.hostHomeDir ?? osHomedir(),
            getHostMcpWinStorePackagePrefixes(clientId),
          );
          if (pfn) {
            try {
              const child = spawn('explorer.exe', [`shell:AppsFolder\\${pfn}!App`], {
                detached: true,
                stdio: 'ignore',
                windowsHide: true,
              });
              child.unref();
              openedApp = pfn;
            } catch {
              // Fall through to manual guidance
            }
          }
        }
        sendJson(res, 200, {
          ok: true,
          opened: openedApp,
          ...(openedApp ? {} : { message: 'Please open the client application manually to reload MCP configuration' }),
        });
        return;
      }
      if (process.platform !== 'darwin') {
        sendJson(res, 200, {
          ok: true,
          opened: null,
          message: 'Please open the client application manually to reload MCP configuration',
        });
        return;
      }
      let openedApp: string | null = null;
      for (const appName of candidates) {
        const sysBundle = `/Applications/${appName}.app`;
        const userBundle = `${options.hostHomeDir ?? process.env.HOME ?? ''}/Applications/${appName}.app`;
        const bundlePath = existsSync(sysBundle)
          ? sysBundle
          : existsSync(userBundle)
            ? userBundle
            : null;
        if (!bundlePath && appName !== 'Terminal') {
          continue;
        }
        try {
          await execFileAsync('open', bundlePath ? [bundlePath] : ['-a', appName], { timeout: 4000 });
          openedApp = appName;
          break;
        } catch {
          // Try next candidate
        }
      }
      sendJson(res, 200, {
        ok: true,
        opened: openedApp,
      });
      return;
    }

    const mcpClientTestMatch = url.pathname.match(/^\/api\/mcp\/clients\/([^/]+)\/test$/);
    if (req.method === 'POST' && mcpClientTestMatch) {
      const rawId = decodeURIComponent(mcpClientTestMatch[1]).trim();
      const startedAt = Date.now();
      const registry = getHostMcpRegistry();
      const builtinClient = isHostMcpClientId(rawId) ? registry.getClient(rawId) : null;
      const user = osUsers.get(rawId);
      const userReady = Boolean(user && user.enabled);
      const configWritten = builtinClient ? builtinClient.connected : true;

      // Measure real local /mcp JSON-RPC ping against this hub
      let mcpReachable = true;
      let latencyMs = Math.max(1, Date.now() - startedAt);
      const hubBase = `http://${host}:${actualPort ?? port}`;
      try {
        const pingStart = Date.now();
        const pingHeaders: Record<string, string> = { 'Content-Type': 'application/json' };
        if (user?.token) {
          pingHeaders.Authorization = `Bearer ${user.token}`;
        } else {
          pingHeaders['X-Hi0-Session-Token'] = sessionToken;
        }
        const pingRes = await fetch(`${hubBase}/mcp?user=${encodeURIComponent(rawId)}`, {
          method: 'POST',
          headers: pingHeaders,
          body: JSON.stringify({ jsonrpc: '2.0', id: 'hi0-test', method: 'ping', params: {} }),
          signal: AbortSignal.timeout(3000),
        });
        mcpReachable = pingRes.ok;
        latencyMs = Math.max(1, Date.now() - pingStart);
      } catch {
        mcpReachable = false;
      }

      const ok = userReady && configWritten && mcpReachable;
      const liveHandshake = Boolean(user?.lastSeenAt);
      sendJson(res, 200, {
        ok,
        userReady,
        configWritten,
        mcpReachable,
        liveHandshake,
        lastSeenAt: user?.lastSeenAt ?? null,
        latencyMs,
        toolCount: activeMcpToolDefinitions.length,
        homeDir: user ? osUsers.containerHomePath(user) : `/workspace/users/${rawId}`,
        configPath: builtinClient?.configPath ?? null,
        endpoint: builtinClient?.endpoint ?? `${hubBase}/mcp?user=${encodeURIComponent(rawId)}`,
        ...(ok
          ? {}
          : {
              error: !userReady
                ? 'Agent user is not created or has been disabled'
                : !configWritten
                  ? 'Client MCP configuration has not been written yet'
                  : 'Local MCP server is unreachable',
            }),
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/control/handback') {
      const snap = arbiter.getSnapshot();
      const { clipboardCleared } = await performHumanHandback(
        snap.controllerClientId ?? getLastHumanClientId(),
        true,
      );
      sendJson(res, 200, { ok: true, clipboardCleared, control: arbiter.getSnapshot() });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/control/takeover') {
      const body = (await readJsonBody(req).catch(() => ({}))) as Record<string, unknown>;
      const locked = typeof body.locked === 'boolean' ? body.locked : true;
      const clientId =
        typeof body.clientId === 'string' && body.clientId.trim()
          ? body.clientId.trim()
          : getLastHumanClientId();
      await performHumanTakeover(clientId, locked);
      sendJson(res, 200, { ok: true, control: arbiter.getSnapshot() });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/control/idle') {
      const settled = settleExternalAgentIdle();
      sendJson(res, 200, { ok: true, settled, control: arbiter.getSnapshot() });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/control/pause') {
      performPause();
      sendJson(res, 200, { ok: true, control: arbiter.getSnapshot() });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/control/resume') {
      const snap = arbiter.getSnapshot();
      if (snap.state === 'PAUSED') {
        performResume();
        sendJson(res, 200, { ok: true, control: arbiter.getSnapshot() });
      } else if (snap.state === 'AWAITING_HUMAN' || snap.state === 'HUMAN_TAKEOVER') {
        const { clipboardCleared } = await performHumanHandback(
          snap.controllerClientId ?? getLastHumanClientId(),
          true,
        );
        sendJson(res, 200, { ok: true, clipboardCleared, control: arbiter.getSnapshot() });
      } else {
        sendJson(res, 200, { ok: true, control: snap });
      }
      return;
    }

    const mcpClientDeleteMatch = url.pathname.match(/^\/api\/mcp\/clients\/([^/]+)$/);
    if (req.method === 'DELETE' && mcpClientDeleteMatch) {
      const clientId = decodeURIComponent(mcpClientDeleteMatch[1]);
      if (!isHostMcpClientId(clientId)) {
        sendJson(res, 400, { ok: false, error: `Unsupported host MCP client: ${clientId}` });
        return;
      }
      try {
        const registry = getHostMcpRegistry();
        const removed = registry.uninstall(clientId as HostMcpClientId);
        const existingUser = osUsers.get(clientId);
        if (existingUser && existingUser.role === 'agent') {
          osUsers.remove(clientId);
        }
        sendJson(res, 200, {
          ok: true,
          client: removed.client,
          clients: registry.listClients(),
          users: osUsers.list(),
        });
      } catch (err) {
        sendJson(res, 500, { ok: false, error: (err as Error).message });
      }
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/users') {
      sendJson(res, 200, {
        ok: true,
        users: osUsers.list(),
        globalDir: '/workspace/global',
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/users') {
      try {
        const body = await readJsonBody(req);
        const displayName = typeof body.displayName === 'string' ? body.displayName.trim() : '';
        const id = typeof body.id === 'string' ? body.id.trim() : undefined;
        if (!displayName && !id) {
          sendJson(res, 400, { ok: false, error: 'Missing displayName or id' });
          return;
        }
        const normalizedTarget = normalizeUserIdentity(id || displayName);
        if (normalizedTarget.id === 'admin') {
          sendJson(res, 403, { ok: false, error: 'Cannot create or overwrite built-in admin user' });
          return;
        }
        const alreadyExisted = Boolean(osUsers.get(normalizedTarget.id));
        const perms =
          body.permissions && typeof body.permissions === 'object' && !Array.isArray(body.permissions)
            ? (body.permissions as Record<string, unknown>)
            : undefined;
        const trustLevel: OsUserTrustLevel | undefined =
          body.trustLevel === 'collaborator' ||
          body.trustLevel === 'sandbox' ||
          body.trustLevel === 'readonly'
            ? body.trustLevel
            : undefined;
        const credentialScopes = Array.isArray(body.credentialScopes)
          ? body.credentialScopes.map(String)
          : undefined;
        let user: OsUser;
        if (demoMode && id && osUsers.get(id)) {
          const existing = osUsers.get(id)!;
          user =
            osUsers.update(existing.id, {
              ...(displayName ? { displayName } : {}),
              enabled: true,
            }) ?? existing;
        } else {
          user = osUsers.create({
            id,
            displayName: displayName || id || 'Agent',
            source: 'manual',
            ...(typeof body.color === 'string' ? { color: body.color } : {}),
            ...(trustLevel ? { trustLevel } : {}),
            ...(credentialScopes ? { credentialScopes } : {}),
            ...(perms
              ? {
                  permissions: {
                    ...(typeof perms.desktopControl === 'boolean'
                      ? { desktopControl: perms.desktopControl }
                      : {}),
                    ...(typeof perms.shellExec === 'boolean' ? { shellExec: perms.shellExec } : {}),
                    ...(typeof perms.globalReadWrite === 'boolean'
                      ? { globalReadWrite: perms.globalReadWrite }
                      : {}),
                    ...(typeof perms.installApps === 'boolean'
                      ? { installApps: perms.installApps }
                      : {}),
                  },
                }
              : {}),
          });
        }
        if (demoMode && user.role === 'agent') {
          enforceSingleDemoAgent(user.id);
        }
        sendJson(res, 200, {
          ok: true,
          user: toPublicOsUser(osUsers.get(user.id) ?? user),
          // Only disclose secret token once on initial non-admin creation; never leak existing tokens on re-POST
          ...(!alreadyExisted && user.role !== 'admin' ? { token: user.token } : {}),
          users: osUsers.list(),
        });
      } catch (err) {
        const e = err as Error & { statusCode?: number };
        const status =
          typeof e?.statusCode === 'number' && e.statusCode >= 400 && e.statusCode < 600
            ? e.statusCode
            : 400;
        sendJson(res, status, { ok: false, error: e.message });
      }
      return;
    }

    const userRotateMatch = url.pathname.match(/^\/api\/users\/([^/]+)\/rotate-token$/);
    if (userRotateMatch && req.method === 'POST') {
      const targetId = decodeURIComponent(userRotateMatch[1]);
      if (targetId.trim().toLowerCase() === 'admin') {
        sendJson(res, 403, { ok: false, error: 'Cannot rotate built-in admin token via HTTP API' });
        return;
      }
      const rotated = osUsers.rotateToken(targetId);
      if (!rotated) {
        sendJson(res, 404, { ok: false, error: `User not found: ${targetId}` });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        user: rotated.user,
        token: rotated.token,
        users: osUsers.list(),
      });
      return;
    }

    const userItemMatch = url.pathname.match(/^\/api\/users\/([^/]+)$/);
    if (userItemMatch && req.method === 'PATCH') {
      const targetId = decodeURIComponent(userItemMatch[1]);
      try {
        const body = await readJsonBody(req);
        const perms =
          body.permissions && typeof body.permissions === 'object' && !Array.isArray(body.permissions)
            ? (body.permissions as Record<string, unknown>)
            : undefined;
        const trustLevel: OsUserTrustLevel | undefined =
          body.trustLevel === 'collaborator' ||
          body.trustLevel === 'sandbox' ||
          body.trustLevel === 'readonly'
            ? body.trustLevel
            : undefined;
        const credentialScopes = Array.isArray(body.credentialScopes)
          ? body.credentialScopes.map(String)
          : undefined;
        const updated = osUsers.update(targetId, {
          ...(typeof body.displayName === 'string' ? { displayName: body.displayName } : {}),
          ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
          ...(typeof body.color === 'string' ? { color: body.color } : {}),
          ...(trustLevel ? { trustLevel } : {}),
          ...(credentialScopes !== undefined ? { credentialScopes } : {}),
          ...(perms
            ? {
                permissions: {
                  ...(typeof perms.desktopControl === 'boolean'
                    ? { desktopControl: perms.desktopControl }
                    : {}),
                  ...(typeof perms.shellExec === 'boolean' ? { shellExec: perms.shellExec } : {}),
                  ...(typeof perms.globalReadWrite === 'boolean'
                    ? { globalReadWrite: perms.globalReadWrite }
                    : {}),
                  ...(typeof perms.installApps === 'boolean'
                    ? { installApps: perms.installApps }
                    : {}),
                },
              }
            : {}),
        });
        if (!updated) {
          sendJson(res, 404, { ok: false, error: `User not found: ${targetId}` });
          return;
        }
        sendJson(res, 200, { ok: true, user: toPublicOsUser(updated), users: osUsers.list() });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: (err as Error).message });
      }
      return;
    }

    if (userItemMatch && req.method === 'DELETE') {
      const targetId = decodeURIComponent(userItemMatch[1]);
      const removed = osUsers.remove(targetId);
      sendJson(res, removed.ok ? 200 : 400, { ...removed, users: osUsers.list() });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/activity') {
      const wsRoot = currentSpaceState.spaceDir || options.workspaceDir;
      const snap = arbiter.getSnapshot();
      const rawLimit = Number(url.searchParams.get('limit'));
      const entries =
        Number.isFinite(rawLimit) && rawLimit > 0
          ? activityLog.slice(0, Math.min(Math.floor(rawLimit), 500))
          : activityLog;
      sendJson(res, 200, {
        ok: true,
        controlState: snap.state,
        locked: snap.locked,
        idle: snap.state === 'HUMAN_TAKEOVER' && !snap.locked,
        control: describeControlContext(snap),
        entries,
        recentOutputs: listOutputsWithOwners(wsRoot),
        recentClients: listRecentClients(),
      });
      return;
    }

    if (req.method === 'DELETE' && url.pathname === '/api/activity') {
      activityLog.length = 0;
      recentMcpClients.clear();
      outputOwners.clear();
      shellRuns.clearFinished();
      const wsRoot = currentSpaceState.spaceDir || options.workspaceDir;
      broadcastActivityEvent({
        type: 'activity.snapshot',
        entries: [],
        recentOutputs: listOutputsWithOwners(wsRoot),
        recentClients: listRecentClients(),
        liveHierarchies: traceRecorderRef?.getLiveHierarchies() ?? [],
        shellRuns: shellRuns.listRuns(),
      });
      sendJson(res, 200, { ok: true });
      return;
    }

    // Remove a single declared deliverable from Hi0 Outputs Library (never deletes the disk file)
    if (req.method === 'DELETE' && url.pathname === '/api/outputs') {
      const targetPath = (url.searchParams.get('path') ?? '').trim();
      if (!targetPath) {
        sendJson(res, 400, { ok: false, error: 'Missing path parameter' });
        return;
      }
      const removed = declaredOutputs.remove(targetPath);
      const wsRoot = currentSpaceState.spaceDir || options.workspaceDir;
      const updatedOutputs = listOutputsWithOwners(wsRoot);
      if (removed) {
        broadcastActivityEvent({
          type: 'activity.snapshot',
          entries: activityLog,
          recentOutputs: updatedOutputs,
          recentClients: listRecentClients(),
          liveHierarchies: traceRecorderRef?.getLiveHierarchies() ?? [],
          shellRuns: shellRuns.listRuns(),
        });
      }
      sendJson(res, 200, { ok: true, removed, recentOutputs: updatedOutputs });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/shell/runs') {
      sendJson(res, 200, {
        ok: true,
        runs: shellRuns.listRuns(),
      });
      return;
    }

    if (req.method === 'POST' && /^\/api\/shell\/runs\/[^/]+\/cancel$/.test(url.pathname)) {
      const encodedId = url.pathname.slice('/api/shell/runs/'.length, -'/cancel'.length);
      const targetId = decodeURIComponent(encodedId);
      const outcome = shellRuns.cancelRun(targetId);
      if (!outcome.found) {
        sendJson(res, 404, { ok: false, error: `Shell run not found: ${targetId}` });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        cancelled: outcome.cancelled,
        run: outcome.run,
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/workspace/open') {
      if (!options.vm) {
        sendJson(res, 501, { ok: false, error: 'VM driver not configured' });
        return;
      }
      try {
        const body = await readJsonBody(req);
        const targetPath = typeof body.path === 'string' ? body.path.trim() : '';
        if (!targetPath) {
          sendJson(res, 400, { ok: false, error: 'path is required' });
          return;
        }
        const wsRoot = currentSpaceState.spaceDir || options.workspaceDir;
        let isDir = false;
        if (wsRoot) {
          try {
            const rel = targetPath.replace(/^\/workspace\/?/, '').replace(/^\/+/, '');
            const abs = resolveSafeSpacePath(wsRoot, rel);
            isDir = existsSync(abs) && statSync(abs).isDirectory();
          } catch {
            // Fall through to path validator
          }
        }
        const target = resolveWorkspaceOpenTarget(targetPath, isDir);
        const launched = await options.vm.launchApp(target.app, target.args);
        sendJson(res, launched.ok ? 200 : 400, { ...launched, openedWith: target });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: (err as Error).message });
      }
      return;
    }

    if (await credentialProxyRoutes.handleRequest(req, res, url)) {
      return;
    }

    if (await handleSystemRoutes(req, res, url)) {
      return;
    }

    if (await handleSpaceRoutes(req, res, url)) {
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/agent/handoff/resume') {
      try {
        const body = await readJsonBody(req);
        const note = typeof body.note === 'string' ? body.note : undefined;
        const snap = arbiter.getSnapshot();
        const clientId = snap.controllerClientId ?? getLastHumanClientId();
        if (hasWaitingExternalTakeover()) {
          const { clipboardCleared } = await performHumanHandback(clientId, true, note);
          sendJson(res, 200, {
            ok: true,
            mode: 'external_resumed',
            clipboardCleared,
            control: arbiter.getSnapshot(),
          });
        } else {
          const clipboardCleared = await wipeGuestClipboard();
          if (snap.state === 'AWAITING_HUMAN' || (snap.state === 'HUMAN_TAKEOVER' && snap.locked)) {
            arbiter.takeover(clientId, { locked: false });
            broadcastControlEvent(makeStateEvent());
          }
          sendJson(res, 200, {
            ok: true,
            mode: 'external_ready',
            clipboardCleared,
            control: arbiter.getSnapshot(),
          });
        }
      } catch (err) {
        sendJson(res, 400, { ok: false, error: (err as Error).message });
      }
      return;
    }


    if (req.method === 'POST' && url.pathname === '/api/stage/viewport') {
      try {
        const body = await readJsonBody(req);
        const width = typeof body.width === 'number' ? body.width : Number(body.width);
        const height = typeof body.height === 'number' ? body.height : Number(body.height);
        if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
          sendJson(res, 400, { ok: false, error: 'width and height must be positive numbers' });
          return;
        }
        // Prevent narrow side-pane preview tabs (<1024px wide) from crushing the Agent desktop viewport
        const safeW = Math.max(1024, width);
        const safeH = Math.max(640, height);
        shadow?.setViewport(safeW, safeH);
        sendJson(res, 200, {
          ok: true,
          viewport: shadow?.getViewport() ?? { width: Math.round(safeW), height: Math.round(safeH) },
        });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: (err as Error).message });
      }
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/agent/stage') {
      const fallbackViewport = shadow?.getViewport() ?? { width: 1280, height: 800 };
      if (!shadow || arbiter.getSnapshot().state !== 'AGENT_CONTROL') {
        sendJson(res, 200, {
          ok: true,
          active: false,
          viewport: fallbackViewport,
          focusedKey: null,
          commitSeq: 0,
          windows: [],
        });
        return;
      }
      try {
        await shadow.ensureConnected();
        const snap = shadow.getStageSnapshot();
        sendJson(res, 200, {
          ok: true,
          active: true,
          viewport: snap?.viewport ?? fallbackViewport,
          focusedKey: snap?.focusedKey ?? null,
          commitSeq: snap?.commitSeq ?? 0,
          windows: snap?.windows ?? [],
        });
      } catch {
        sendJson(res, 200, {
          ok: true,
          active: false,
          viewport: fallbackViewport,
          focusedKey: null,
          commitSeq: 0,
          windows: [],
        });
      }
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/windows/layout') {
      const data = shadow?.getManualWindowLayouts() ?? {
        viewport: { width: 1280, height: 800 },
        windows: [],
      };
      sendJson(res, 200, { ok: true, ...data });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/agent/stage/focus') {
      if (!shadow || arbiter.getSnapshot().state !== 'AGENT_CONTROL') {
        sendJson(res, 409, { ok: false, error: 'Agent control is not active' });
        return;
      }
      try {
        const body = await readJsonBody(req);
        const key = typeof body.key === 'string' ? body.key.trim() : '';
        if (!key) {
          sendJson(res, 400, { ok: false, error: 'key is required' });
          return;
        }
        await shadow.ensureConnected();
        shadow.arrangeStrip(key);
        const snap = shadow.getStageSnapshot();
        sendJson(res, 200, { ok: true, ...(snap ?? {}) });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: (err as Error).message });
      }
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/agent/window-preview.png') {
      if (!shadow || arbiter.getSnapshot().state !== 'AGENT_CONTROL') {
        res.writeHead(204);
        res.end();
        return;
      }
      const key = url.searchParams.get('key')?.trim() ?? '';
      if (!key) {
        res.writeHead(400);
        res.end();
        return;
      }
      try {
        await shadow.ensureConnected();
        const png = await shadow.getWindowPreviewPng(key);
        if (!png) {
          res.writeHead(204);
          res.end();
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Content-Length': png.length,
          'Cache-Control': 'no-store',
        });
        res.end(png);
      } catch {
        res.writeHead(204);
        res.end();
      }
      return;
    }

    if (staticDir && req.method === 'GET' && url.pathname === '/embed-desktop') {
      const grant = mcpViewerGrants.validate(url.searchParams.get('token'));
      if (!grant) {
        res.writeHead(403, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'Content-Security-Policy': "frame-ancestors 'none'",
        });
        res.end(JSON.stringify({ ok: false, error: 'INVALID_VIEWER_TOKEN' }));
        return;
      }
      const indexFile = join(staticDir, 'index.html');
      if (existsSync(indexFile)) {
        // Capability-gated embed entry for the Hi0 Computer MCP App side pane:
        // serves the exact Space Console UI without X-Frame-Options: DENY while plain `/`
        // remains locked down with frame-ancestors 'none'.
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
          'X-Content-Type-Options': 'nosniff',
        });
        pipeline(createReadStream(indexFile), res, () => {});
        return;
      }
    }

    if (staticDir && req.method === 'GET') {
      const reqPath = url.pathname === '/' ? '/index.html' : url.pathname;
      const safeRel = normalize(reqPath).replace(/^(\.\.(\/|\\|$))+/, '');
      let filePath = join(staticDir, safeRel);
      if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
        filePath = join(staticDir, 'index.html');
      }
      if (existsSync(filePath)) {
        const ext = extname(filePath);
        const cacheControl =
          ext === '.html'
            ? 'no-store'
            : safeRel.startsWith('assets/')
              ? 'public, max-age=31536000, immutable'
              : 'no-cache';
        res.writeHead(200, {
          'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
          'Cache-Control': cacheControl,
          'X-Content-Type-Options': 'nosniff',
          ...(ext === '.html'
            ? frameAncestorsHeader
              ? {
                  'Content-Security-Policy': frameAncestorsHeader,
                }
              : {
                  'X-Frame-Options': 'DENY',
                  'Content-Security-Policy': "frame-ancestors 'none'",
                }
            : {}),
        });
        pipeline(createReadStream(filePath), res, () => {});
        return;
      }
    }

    sendJson(res, 404, { ok: false, error: 'Not found' });
  };

  const httpServer = createServer((req, res) => {
    void handleHttpRequest(req, res).catch((err) => {
      const e = err as Error & { statusCode?: number };
      const status =
        typeof e?.statusCode === 'number' && e.statusCode >= 400 && e.statusCode < 600
          ? e.statusCode
          : err instanceof SyntaxError
            ? 400
            : 500;
      if (!res.headersSent) {
        sendJson(res, status, { ok: false, error: e?.message || 'Internal server error' });
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });

  const controlWss = new WebSocketServer({ noServer: true });
  const displayWss = new WebSocketServer({ noServer: true });
  const activityWss = new WebSocketServer({ noServer: true });
  const mcpViewerWss = new WebSocketServer({ noServer: true });
  const hostBrowserWss = new WebSocketServer({ noServer: true });

  activityWss.on('connection', (ws) => {
    ws.on('error', () => {
      activityClients.delete(ws);
    });
    activityClients.add(ws);
    const wsRoot = currentSpaceState.spaceDir || options.workspaceDir;
    ws.send(
      JSON.stringify({
        type: 'activity.snapshot',
        entries: activityLog,
        recentOutputs: listOutputsWithOwners(wsRoot),
        recentClients: listRecentClients(),
        pendingFolderLinkRequests: listPendingFolderLinkRequests(),
        liveHierarchies: traceRecorderRef?.getLiveHierarchies() ?? [],
        shellRuns: shellRuns.listRuns(),
      } satisfies ActivityStreamEvent),
    );
    ws.on('close', () => {
      activityClients.delete(ws);
    });
  });

  const controlSocketReadOnly = new WeakMap<WebSocket, boolean>();
  const displaySocketReadOnly = new WeakMap<WebSocket, boolean>();

  controlWss.on('connection', (ws) => {
    ws.on('error', () => {
      controlClients.delete(ws);
    });
    controlClients.add(ws);
    const initialControlState = consoleBuildId
      ? { ...makeStateEvent(), consoleBuildId }
      : makeStateEvent();
    ws.send(JSON.stringify(initialControlState));

    ws.on('message', async (raw) => {
      if (controlSocketReadOnly.get(ws)) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              type: 'error',
              message: 'Read-only viewer cannot send desktop control commands.',
            }),
          );
        }
        return;
      }
      try {
        const parsed = HubClientCommandSchema.parse(JSON.parse(raw.toString('utf8')));
        if (parsed.type === 'control.takeover') {
          await performHumanTakeover(parsed.clientId, parsed.locked);
        } else if (parsed.type === 'control.handback') {
          await performHumanHandback(parsed.clientId, parsed.clearClipboard);
        } else if (parsed.type === 'control.pause') {
          performPause();
        } else if (parsed.type === 'control.resume') {
          performResume();
        } else if (parsed.type === 'session.reset' && options.vm) {
          if (demoMode) {
            ws.send(
              JSON.stringify({
                type: 'error',
                message: 'Session reset is disabled in online demo mode.',
              }),
            );
            return;
          }
          options.bootstrap?.setVmReconfiguring?.(true);
          try {
            await options.vm.reset();
          } finally {
            options.bootstrap?.setVmReconfiguring?.(false);
          }
          broadcastControlEvent(makeStateEvent());
        }
      } catch (err) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              type: 'error',
              message: (err as Error).message,
            }),
          );
        }
      }
    });

    ws.on('close', () => {
      controlClients.delete(ws);
    });
  });

  displayWss.on('connection', (clientWs, req) => {
    clientWs.on('error', () => {
      // Handled gracefully by DisplayMux close lifecycle
    });
    let reqUrl: URL;
    try {
      reqUrl = new URL(req.url ?? '/ws/display', `http://${host}:${actualPort ?? port}`);
    } catch {
      clientWs.close(1008, 'Malformed display WebSocket URL');
      return;
    }
    const rawClientId = reqUrl.searchParams.get('clientId') ?? 'local-console';
    if (rawClientId === SHADOW_CLIENT_ID) {
      const providedShadowToken = reqUrl.searchParams.get('shadowToken');
      if (!isValidShadowAuthToken(providedShadowToken)) {
        clientWs.close(1008, 'Unauthorized shadow viewer clientId');
        return;
      }
    }
    const effectiveClientId = displaySocketReadOnly.get(clientWs)
      ? `readonly-viewer:${rawClientId}`
      : rawClientId;
    displayMux.attachViewer(clientWs, effectiveClientId);
  });

  httpServer.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {
      // Prevent unhandled socket errors from crashing Hub
    });
    // Route WebSocket upgrades (e.g. Vite / Next.js HMR) for `<name|port>.hi0.localhost` directly to guest dev server
    if (!demoMode) {
      const portlessTarget = parsePortlessHost(req.headers.host);
      if (portlessTarget) {
        void devPortProxy.handlePortlessUpgrade(req, socket, head, portlessTarget);
        return;
      }
    }

    if (!isAllowedHost(req.headers.host, extraAllowedHosts)) {
      console.error(
        `[hi0-hub] WS upgrade rejected 403 host=${String(req.headers.host)} origin=${String(req.headers.origin)}`,
      );
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    let url: URL;
    try {
      url = new URL(req.url ?? '/', `http://${host}:${actualPort ?? port}`);
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }

    if (url.pathname === '/ws/mcp-viewer') {
      if (!isAllowedMcpViewerOrigin(req.headers.origin, actualPort ?? port, extraAllowedOrigins)) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }
      const grant = mcpViewerGrants.validate(url.searchParams.get('token'));
      if (!grant) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }
      mcpViewerWss.handleUpgrade(req, socket, head, (ws) => {
        mcpAppLive.attachWebSocket(ws, grant);
      });
      return;
    }

    if (!isAllowedOrigin(req.headers.origin, actualPort ?? port, extraAllowedOrigins)) {
      console.error(
        `[hi0-hub] WS upgrade rejected 403 host=${String(req.headers.host)} origin=${String(req.headers.origin)}`,
      );
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    const isAuthorizedShadowDisplay =
      url.pathname === '/ws/display' &&
      url.searchParams.get('clientId') === SHADOW_CLIENT_ID &&
      isValidShadowAuthToken(url.searchParams.get('shadowToken'));
    const wsAuth = isAuthorizedShadowDisplay
      ? ({ kind: 'session', canControl: true } as const)
      : authenticateHubRequest(req, url);
    if (!wsAuth) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    const isReadOnlyViewer = wsAuth.kind === 'viewer' && !wsAuth.canControl;

    if (url.pathname === '/ws/control') {
      console.log(`[hi0-hub] WS upgrade /ws/control origin=${String(req.headers.origin)}`);
      const isMcpConsole = url.searchParams.get('clientId') === 'mcp-console';
      controlWss.handleUpgrade(req, socket, head, (ws) => {
        if (isReadOnlyViewer) {
          controlSocketReadOnly.set(ws, true);
        }
        if (isMcpConsole) {
          activeMcpConsoleSockets.add(ws);
          const detachMcpConsole = () => {
            activeMcpConsoleSockets.delete(ws);
          };
          ws.on('close', detachMcpConsole);
          ws.on('error', detachMcpConsole);
        }
        controlWss.emit('connection', ws, req);
      });
      return;
    }
    if (url.pathname === '/ws/display') {
      console.log(`[hi0-hub] WS upgrade /ws/display origin=${String(req.headers.origin)}`);
      displayWss.handleUpgrade(req, socket, head, (ws) => {
        if (isReadOnlyViewer) {
          displaySocketReadOnly.set(ws, true);
        }
        displayWss.emit('connection', ws, req);
      });
      return;
    }
    if (url.pathname === '/ws/activity') {
      console.log(`[hi0-hub] WS upgrade /ws/activity origin=${String(req.headers.origin)}`);
      activityWss.handleUpgrade(req, socket, head, (ws) => {
        activityWss.emit('connection', ws, req);
      });
      return;
    }
    if (url.pathname === '/ws/host-browser') {
      console.log(`[hi0-hub] WS upgrade /ws/host-browser origin=${String(req.headers.origin)}`);
      hostBrowserWss.handleUpgrade(req, socket, head, (ws) => {
        hostBrowserRoutes.attachWebSocket(ws, url, { readOnly: isReadOnlyViewer });
      });
      return;
    }

    socket.destroy();
  });

  await new Promise<void>((resolveListen) => {
    httpServer.listen(port, host, resolveListen);
  });

  const addr = httpServer.address();
  actualPort = typeof addr === 'object' && addr ? addr.port : port;

  const previewInfo = await workspacePreview.start();

  if (shadow) {
    // Route ShadowCompositor through DisplayMux with per-process secret token so external clients cannot spoof __hi0_shadow__.
    shadow.setUpstreamWsUrl(
      `ws://${host}:${actualPort}/ws/display?clientId=${SHADOW_CLIENT_ID}&shadowToken=${shadowAuthSecret}`,
    );
  }

  if (!demoMode && (options.hostHomeDir || (port !== 0 && options.vm))) {
    try {
      syncOsUsersWithHostMcpClients();
    } catch {
      // Non-fatal if host home config cannot be inspected during startup
    }
  }
  if (!demoMode && dockerRelay.isEnabled()) {
    void dockerRelay.ensureStarted().catch(() => false);
  }
  if (egressProxy) {
    await egressProxy.start().catch(() => null);
    await egressProxy.startBrowserListener().catch(() => null);
  }
  if (credentialProxy) {
    await credentialProxy.start().catch(() => null);
  }
  if (!demoMode && options.vm?.applyNetworkEgressPolicy) {
    egressRefresher.sync({
      mode: systemPreferences.network.mode,
      allowedDomains: systemPreferences.network.allowedDomains,
    });
  }

  return {
    host,
    port: actualPort,
    url: `http://${host}:${actualPort}`,
    sessionToken,
    previewPort: previewInfo.port,
    previewOrigin: previewInfo.origin,
    arbiter,
    requestHumanHandoff,
    async close() {
      egressRefresher.stop();
      await hostBrowserRoutes.close();
      await workspacePreview.close();
      await credentialProxy?.stop();
      await egressProxy?.stop();
      demoDirector?.stop();
      abortActiveCodeModeRuns();
      codeModeDispatcher?.close();
      controlCoordinator.dispose();
      cancelAllPendingFolderLinkRequests('Hub server closing', false);
      shellRuns.dispose();
      mcpRuntime.close();
      await devPortProxy.close();
      await dockerRelay.stop();
      await hostFsRelay.stop();
      await traceRecorder.flush();
      shadow?.disconnect();
      shutdownJpegWorker();
      displayMux.close();
      mcpAppLive.closeAll();
      for (const client of controlClients) client.close();
      for (const client of activityClients) client.close();
      controlWss.close();
      displayWss.close();
      activityWss.close();
      mcpViewerWss.close();
      hostBrowserWss.close();
      httpServer.closeIdleConnections?.();
      httpServer.closeAllConnections?.();
      await new Promise<void>((resolveClose, rejectClose) => {
        httpServer.close((err) => (err ? rejectClose(err) : resolveClose()));
      });
    },
  };
}
