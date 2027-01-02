import { execFile } from 'node:child_process';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  createReadStream,
  existsSync,
  mkdirSync,
  promises as fsPromises,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { cpus as osCpus, homedir as osHomedir, tmpdir as osTmpdir, totalmem as osTotalmem } from 'node:os';
import { dirname, extname, join, normalize, relative, resolve } from 'node:path';
import { pipeline } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  DEFAULT_HI0_HUB_PORT,
  HubClientCommandSchema,
  parseStrictControlJson,
  type ControlState,
  type HubClientCommand,
  type HubServerEvent,
  type RuntimeBootstrapReadiness,
  type RuntimeVmReadiness,
} from '@hi0/protocol';
import { WebSocket, WebSocketServer } from 'ws';
import {
  ActivitySessionTracker,
  resolveWorkspaceOpenTarget,
  type ActivityEntry,
  type ActivityStreamEvent,
  type OutputOwnerInfo,
  type PendingHostFolderLinkRequest,
} from './activity.js';
import { AppIconStore, isValidAppIconId } from './app-icons.js';
import { MacAppUpdater } from './app-updater.js';
import { AppleContainerInstaller } from './apple-container-installer.js';
import {
  describeControlContext,
  InputArbiter,
  isExplicitPrivacyTakeoverActive,
} from './arbiter.js';
import { AudioMux } from './audio-mux.js';
import { CodeModeDispatcher } from './code-mode-bridge.js';
import {
  ALL_EXTERNAL_MCP_TOOL_DEFINITIONS,
} from './code-mode-mcp.js';
import {
  ArtifactService,
  createArtifactAgentTools,
  createArtifactHubRouteHandler,
  shutdownArtifactJsxWorker,
} from './artifacts/index.js';
import { computeHostArtifactStateDir } from './artifacts/artifact-store.js';
import type { CftInstallerLike } from './cft-installer.js';
import {
  computeExternalAgentIdleYieldMs,
  createControlCoordinator,
  type ExternalAgentIdleYieldContext,
} from './control-coordinator.js';
import { DeclaredOutputsStore } from './declared-outputs.js';
import {
  DevPortProxyManager,
  resolveDevPortsConfigPath,
} from './dev-port-proxy.js';
import {
  createDevPortProxyGate,
  formatDevPortHost,
  formatDevPortUrl,
  hasMatchingCookieValue,
  HUB_SESSION_COOKIE_NAME,
  isAllowedDevPortUrl,
  isLocalHubHost,
  timingSafeTokenMatch,
} from './dev-port-proxy-security.js';

export { isAllowedDevPortUrl };
import { DisplayMux } from './display-mux.js';
import { createDesktopSubsystem } from './routes/desktop-routes.js';
import { parseDisplayViewerQueryOptions } from './display/display-surface-filter.js';
import {
  detectContainerHostGatewayIp,
  HostEgressProxy,
  type ContainerEgressProxyEndpoint,
  type DnsLookupFn,
} from './egress-proxy.js';
import {
  attachServerErrorGuard,
  broadcastWebSocketSafely,
  guardProxySocket,
  listenServerSafely,
  sendWebSocketSafely,
  spawnDetachedSafely,
} from './emitter-lifecycle.js';
import {
  installHi0Skill,
  removeHi0Skills,
  resolveBundledSkillSourceDir,
  resolveSkillInstallTargets,
  resolveStdioScriptPath,
} from './hi0-cli.js';
import { reapOrphanedHostBrowser } from './host-browser-launcher.js';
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
import {
  findWinStorePackageFamilyName,
  getHostMcpOpenApps,
  getHostMcpWinExecutables,
  getHostMcpWinStorePackagePrefixes,
  HostMcpRegistry,
  HostMcpWriteConfirmationError,
  isHostMcpClientId,
  type HostMcpClientId,
} from './host-mcp.js';
import { shutdownJpegWorker } from './image-codec.js';
import {
  DEFAULT_INGRESS_TEARDOWN_WAVE_TIMEOUT_MS,
  DEFAULT_PERSISTENCE_TEARDOWN_WAVE_TIMEOUT_MS,
  DEFAULT_SUBSYSTEM_TEARDOWN_WAVE_TIMEOUT_MS,
  runPhasedTeardown,
  sanitizeDegradedMessage,
  type DegradedSubsystemEntry,
  type TeardownWave,
} from './lifecycle.js';
import { redactSecretText, shutdownPngWorker } from './redaction.js';
import { createMcpActionRunner } from './mcp-action-runner.js';
import {
  buildMcpAppResourceDescriptors,
  createMcpAppLiveController,
  McpViewerGrantStore,
  readHi0McpAppResourceByUriAsync,
  type McpAppHostProfile,
  type McpViewerGrant,
} from './mcp-app.js';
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
import type {
  NetworkEgressApplyOptions,
  NetworkEgressApplyStatus,
  NetworkEgressPolicy,
} from './network-egress.js';
import {
  getDefaultGuestArch,
  getHostPlatform,
  isPathEqualOrInside,
  normalizeComparablePath,
  openPathInHostFileManager,
  resolvePlatformLogsDir,
  type GuestArch,
  type VmRuntimeKind,
} from './platform.js';
import {
  convertMcpToolResponseToFxResult,
  createManagedAgentHost,
  type DefaultManagedBackendHooks,
  type ManagedAgentBackend,
  type ManagedAgentBackendFactoryContext,
} from './managed-agent-host.js';
import { createConnectorSubsystem, type CreateConnectorSubsystemOptions } from './connectors/index.js';
import { createConnectorRouteController } from './routes/connector-routes.js';
import { createManagedAgentRouteController } from './routes/managed-agent-routes.js';
import { createPersonalAgentRouteController } from './routes/personal-agent-routes.js';
import { PersonalAgentService, type PersonalAgentServiceOptions } from './personal-agent-service.js';
import { GeminiKeyVault, type GeminiKeyVaultOptions } from './gemini-key-vault.js';
import { ProviderSecretVault } from './provider-secret-vault.js';
import { seedProviderVaultFromLegacyAgentConfig } from './legacy-agent-config-vault-seed.js';
import { DEFAULT_PROXY_BYPASS, proxyFetch, setRuntimeProxyConfig } from './proxy-fetch.js';
import { createGeminiKeyRouteController } from './routes/gemini-key-routes.js';
import { createManagedLiveWebSocketController, type ManagedLiveWebSocketController } from './managed-live-ws.js';
import { createLiveReflexActuators, type ReflexPointerActionEvent } from './managed-live-reflex.js';
import { createHi0SystemSettingsTool, executeHi0SystemControl, normalizePersistedLiveVoicePreferences, type Hi0SystemControlDeps } from './system-agent-control.js';
import { createHubSharedCapabilities } from './shared-runtime-capabilities.js';
import { MAX_WORKSPACE_INPUT_UPLOAD_BYTES, saveLiveAudioClipToWorkspaceInput, saveTextDeliverableToOutputs, saveUploadedFileToWorkspaceInput } from './workspace-output-writer.js';
import { createMcpHttpRouteHandler } from './routes/mcp-http-routes.js';
import { createSpaceRouteHandler, type PendingFolderLinkItem } from './routes/space-routes.js';
import {
  createSystemRouteHandler,
  normalizeSharedWallpaperState,
  normalizeNetworkPrefs,
  saveCustomWallpaperFromBuffer,
  type ExternalAgentAccessStatus,
  type OnboardingSceneId,
  type SystemPreferences,
} from './routes/system-routes.js';
import {
  APPLE_CONTAINER_RELEASES_URL,
  type RuntimeBootstrapManager,
  type RuntimeBootstrapSnapshot,
} from './runtime-bootstrap.js';
import { ShadowCompositor } from './shadow-compositor.js';
import { ShellRunRegistry } from './shell-stream.js';
import {
  decideShellWindowWake,
  emitShellWindowWake,
  type ShellWakeTrigger,
} from './shell-wake.js';
import {
  ensureSubdirNoSymlink,
  resolveSafeSpacePath,
  SpaceConfigManager,
  validateLinkedHostFolder,
  writeWorkspaceSubpathNoSymlink,
  type LinkedHostFolder,
  type SpaceState,
} from './space-config.js';
import type { UninstallerDeps } from './uninstaller.js';
import type { checkForHi0Update } from './update-checker.js';
import {
  isReservedSystemUserId,
  normalizeUserIdentity,
  OsUserManager,
  toPublicOsUser,
  type OsUserTrustLevel,
} from './users.js';
import {
  computeDynamicResourceQuota,
  GuestClipboardPayloadTooLargeError,
  isValidPngBuffer,
  MAX_GUEST_CLIPBOARD_IMAGE_BYTES,
  MAX_GUEST_CLIPBOARD_TEXT_BYTES,
  VmLifecycleError,
  type CreateVmSnapshotOptions,
  type GuestAppInfo,
  type GuestClipboardPayload,
  type GuestClipboardReadResult,
  type GuestPythonSpawnOptions,
  type VmSnapshotInfo,
  type VmSnapshotLimits,
  type VmStatus,
} from './vm-driver.js';
import { WslRuntimeInstaller } from './wsl-runtime-installer.js';

export { computeExternalAgentIdleYieldMs, type ExternalAgentIdleYieldContext };

/**
 * Compute the isolated per-Space Host Browser user-data profile directory:
 * `<baseDataDir>/host-browser-profiles/<sha256(normalizedSpaceDir).slice(0,16)>`.
 */
export function computeSpaceBrowserProfileDir(baseDataDir: string, spaceDir: string): string {
  const norm = normalizeComparablePath(resolve(spaceDir));
  const hash = createHash('sha256').update(norm).digest('hex').slice(0, 16);
  return join(resolve(baseDataDir), 'host-browser-profiles', hash);
}

/**
 * Strict allowlist for scoped `viewerToken` authentication on `/api/*` endpoints.
 * Everything not explicitly permitted here is DENIED with 403 (`SESSION_AUTH_REQUIRED`).
 */
export function isAllowedViewerApiRoute(
  method: string,
  pathname: string,
  canControl: boolean,
): boolean {
  const m = method.toUpperCase();
  const isRead = m === 'GET' || m === 'HEAD';

  if (isRead && (pathname === '/api/health' || pathname === '/api/status')) {
    return true;
  }
  if (
    isRead &&
    (pathname === '/api/space' ||
      pathname === '/api/space/files' ||
      pathname === '/api/space/file' ||
      pathname === '/api/space/text' ||
      pathname === '/api/space/thumb')
  ) {
    return true;
  }
  if (m === 'POST' && pathname === '/api/space/preview-url') {
    return true;
  }
  if (m === 'POST' && pathname === '/api/space/upload') {
    return canControl;
  }
  if (isRead && (/^\/api\/apps\/[^/]+\/icon$/.test(pathname) || pathname.startsWith('/api/desktop/'))) {
    return true;
  }
  if (m === 'POST' && pathname === '/api/desktop/reload') return canControl;
  if (pathname === '/api/browser/clear-data') {
    return false;
  }
  if (pathname === '/api/browser' || pathname.startsWith('/api/browser/')) {
    return isRead || canControl;
  }
  if (pathname === '/api/windows' || pathname.startsWith('/api/windows/')) {
    return isRead || canControl;
  }
  if (pathname.startsWith('/api/control/')) {
    return canControl;
  }
  if (
    m === 'POST' &&
    (pathname === '/api/stage/viewport' ||
      pathname === '/api/agent/handoff/resume' ||
      pathname === '/api/agent/handoff/cancel')
  ) {
    return canControl;
  }
  if (isRead && pathname === '/api/agent/stage') {
    return true;
  }
  if (
    isRead &&
    /^\/api\/managed\/(?:status|providers|events|queue|schedules|sessions(?:\/[^/]+(?:\/screenshots\/[^/]+)?)?)$/.test(
      pathname,
    )
  ) {
    return true;
  }
  if (pathname === '/api/outputs' || pathname.startsWith('/api/outputs/')) {
    return isRead || (m === 'POST' && pathname === '/api/outputs' && canControl);
  }
  if (pathname === '/api/artifacts' || pathname.startsWith('/api/artifacts/')) {
    return isRead || canControl;
  }
  if (m === 'POST' && pathname === '/api/workspace/input') {
    return canControl;
  }
  if ((m === 'GET' || m === 'HEAD' || m === 'POST') && pathname === '/api/clipboard') {
    return canControl;
  }
  if (isRead && (pathname === '/api/wallpaper' || pathname.startsWith('/api/wallpaper/'))) {
    return true;
  }
  return false;
}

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
  getGuestClipboardPayload?: (options?: {
    acceptImage?: boolean;
    ifNoneMatch?: string;
    method?: 'GET' | 'HEAD';
  }) => Promise<GuestClipboardReadResult>;
  setGuestClipboardPayload?: (payload: GuestClipboardPayload) => Promise<void>;
  getGuestSystemStatus?: () => Promise<Record<string, unknown>>;
  setTheme?: (
    theme: 'light' | 'dark',
    sync?: { gtkTheme?: string; iconTheme?: string; footPalette?: Record<string, string> },
  ) => Promise<Record<string, unknown>>;
  getEnvironment?: () => Promise<Record<string, unknown>>;
  setResourceQuota?: (quota: { cpus?: number; memoryGb?: number }) => void;
  setEgressPolicy?: (policy: NetworkEgressPolicy) => void;
  setEgressProxyEndpoint?: (endpoint: ContainerEgressProxyEndpoint | null) => void;
  setEgressProxyEndpointResolver?: (
    resolver: () => Promise<ContainerEgressProxyEndpoint | null>,
  ) => void;
  applyNetworkEgressPolicy?: (
    policy: NetworkEgressPolicy,
    applyOptions?: NetworkEgressApplyOptions,
  ) => Promise<NetworkEgressApplyStatus>;
  localMode?: boolean;
  cpus?: number;
  memory?: string;
  vmName?: string;
  launcherPort?: number;
  audioPort?: number;
  getLauncherAuthHeaders?: () => Record<string, string>;
  runtime?: VmRuntimeKind;
  guestArch?: GuestArch;
  isVmRunning?: () => Promise<boolean>;
  getCachedVmRunning?: () => boolean | undefined;
  getCachedStatus?: (maxAgeMs?: number) => VmStatus | null;
  buildGuestPythonSpawnSpec?: (
    pythonArgs: readonly string[],
    options?: GuestPythonSpawnOptions,
  ) => { command: string; args: string[]; env?: NodeJS.ProcessEnv };
  buildCodeModeSpawnSpec?: (runnerPyCode: string, cwd: string) => { command: string; args: string[]; env?: NodeJS.ProcessEnv };
  invalidateStatusCache?: () => void;
  onStatusChange?: (listener: (status: VmStatus) => void) => () => void;
  peekCachedStatus?: () => VmStatus | null;
  resetShellDispatcher?: () => void;
  warmupShellDispatcher?: () => Promise<void>;
  closeShellDispatcher?: () => void;
  isPaused?: () => boolean;
  pause?: () => Promise<VmStatus>;
  resume?: () => Promise<VmStatus>;
  createSnapshot?: (options: CreateVmSnapshotOptions) => Promise<VmSnapshotInfo>;
  listSnapshots?: () => Promise<VmSnapshotInfo[]>;
  getSnapshotLimits?: () => Promise<VmSnapshotLimits>;
  restoreSnapshot?: (snapshotId: string) => Promise<VmStatus>;
  deleteSnapshot?: (snapshotId: string) => Promise<{ deleted: boolean; id: string }>;
  installWslEngine?: (opts?: { preDownloadedMsiPath?: string }) => Promise<{ ok: boolean; needsReboot: boolean; output: string }>;
};

export interface HubServerOptions {
  port?: number;
  host?: string;
  staticDir?: string;
  baseDataDir?: string;
  devPortProxy?: DevPortProxyManager;
  spaceConfig?: SpaceConfigManager;
  wallpaperDir?: string;
  agentDir?: string;
  workspaceDir?: string;
  hostHomeDir?: string;
  logsDir?: string;
  usersStorePath?: string;
  upstreamDisplayWsUrl?: string;
  upstreamAudioWsUrl?: string;
  initialControlState?: ControlState;
  initialControlLocked?: boolean;
  initialControllerClientId?: string;
  autoYieldOnAgentTask?: boolean;
  /** Idle grace period (ms) before external MCP AGENT_CONTROL auto-yields back to unlocked Idle state. */
  externalAgentIdleYieldMs?: number;
  /** Idle timeout (ms) before ShadowCompositor auto-disconnects when no tools or MCP viewers are active (default 45_000). */
  shadowIdleDisconnectMs?: number;
  vm?: VmController;
  /** Optional initial VM running-state snapshot from startup probing (avoids redundant vm.status() CLI probe when known). */
  initialVmRunning?: boolean;
  bootstrap?: RuntimeBootstrapManager;
  appleContainerInstaller?: AppleContainerInstaller;
  /** Optional pinned Chrome for Testing installer (enabled in production CLI; omitted in hermetic tests). */
  cftInstaller?: CftInstallerLike | null;
  wslRuntimeInstaller?: WslRuntimeInstaller;
  appUpdater?: MacAppUpdater;
  /** Optional update checker override for deterministic tests. */
  checkForUpdate?: typeof checkForHi0Update;
  /** Optional Host GPU Browser override (pass null to force container-wayland fallback in tests). */
  hostBrowser?: HostBrowserLike | null;
  /** Optional HostEgressProxy override (used in isolated tests). */
  egressProxy?: HostEgressProxy;
  /** Optional orphaned host browser reaper override (used in isolated tests). */
  reapOrphanedHostBrowserImpl?: typeof reapOrphanedHostBrowser;
  /** Optional per-step timeout (ms) for awaited teardown steps in `close()` (defaults to 500ms). */
  closeStepTimeoutMs?: number;
  /** Test-only override enabling loopback targets on HostEgressProxy. */
  allowLoopbackEgressForTest?: boolean;
  /** Test-only DNS lookup override on HostEgressProxy. */
  egressProxyLookupImpl?: DnsLookupFn;
  /** Test-only hook exposing Hub control/activity WebSocket servers and client sets for fault injection. */
  onHubWebSocketsForTest?: (ws: {
    controlWss: WebSocketServer;
    activityWss: WebSocketServer;
    controlClients: Set<WebSocket>;
    activityClients: Set<WebSocket>;
  }) => void;
  /** Optional sink for native desktop shell control commands (`__HI0_SHELL_CMD__ ...`). */
  onShellCommand?: (line: string) => void;
  openInFinder?: (args: string[]) => Promise<void>;
  /** Optional override for macOS `sips` thumbnail generation (used in isolated tests). */
  runSips?: (args: string[], options: { timeout: number }) => Promise<void>;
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
  /** Enforce per-client Bearer token authentication on external `/mcp` and `/api/mcp/call` requests (defaults to `true`). */
  requireMcpBearerToken?: boolean;
  /** Optional override for Code Mode runner spawn spec (used in isolated tests without a guest VM). */
  codeModeSpawnSpec?: (runnerPyCode: string, cwd: string) => { command: string; args: string[]; env?: NodeJS.ProcessEnv };
  /** Optional pacing interval (ms) for progressive multi-chunk `renderLiveOutput` streaming (defaults to `0` for instant delivery). */
  outputStreamIntervalMs?: number;
  /** Optional dependency overrides for clean uninstall inspection/execution (used in isolated tests). */
  uninstallerDeps?: Partial<UninstallerDeps>;
  /** Optional per-call wait chunk in ms before folder approval returns still_waiting (default 45_000). */
  folderApprovalWaitMs?: number;
  /** Optional idle TTL in ms for an unanswered pending folder approval banner (default 900_000). */
  folderApprovalTtlMs?: number;
  managedAgentBackend?: ManagedAgentBackend | ((ctx: ManagedAgentBackendFactoryContext) => ManagedAgentBackend);
  managedAgentHooks?: DefaultManagedBackendHooks;
  managedSseHeartbeatMs?: number;
  /** Maximum per-file upload size in bytes for `POST /api/space/upload` (defaults to 50 MiB). */
  maxUploadBytes?: number;
  connectorOptions?: Omit<CreateConnectorSubsystemOptions, 'dataDir' | 'getWorkspaceDir'>;
  geminiKeyVaultOptions?: Omit<GeminiKeyVaultOptions, 'baseDataDir'>;
  geminiFetchImpl?: typeof fetch;
  personalAgentOptions?: Omit<PersonalAgentServiceOptions, 'baseDataDir' | 'workspaceDir' | 'broadcastControlEvent'>;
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
  if (isLocalHubHost(lower)) return true;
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

function parseStrictHostHeader(
  rawHost: string | undefined,
): { hostname: string; port: number | null; isLoopback: boolean } | null {
  if (typeof rawHost !== 'string') return null;
  const trimmed = rawHost.trim().toLowerCase();
  if (!trimmed || /[\s@/\\?#]/.test(trimmed)) return null;

  let hostname: string;
  let portStr: string | null = null;
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx <= 1) return null;
    hostname = trimmed.slice(1, closeIdx);
    const rest = trimmed.slice(closeIdx + 1);
    if (rest.length > 0) {
      if (!rest.startsWith(':')) return null;
      portStr = rest.slice(1);
    }
  } else {
    const firstColon = trimmed.indexOf(':');
    const lastColon = trimmed.lastIndexOf(':');
    if (firstColon !== lastColon) return null;
    if (firstColon >= 0) {
      hostname = trimmed.slice(0, firstColon);
      portStr = trimmed.slice(firstColon + 1);
    } else {
      hostname = trimmed;
    }
  }

  if (!hostname) return null;
  let port: number | null = null;
  if (portStr !== null) {
    if (!/^\d{1,5}$/.test(portStr)) return null;
    const parsedPort = Number(portStr);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) return null;
    port = parsedPort;
  }
  const isLoopback = isLocalHubHost(hostname);
  return { hostname, port, isLoopback };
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
    const lowerHost = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    const effectivePort = url.port
      ? Number(url.port)
      : url.protocol === 'https:'
        ? 443
        : 80;
    // Localhost origins MUST match this Hub's exact bound port (prevents cross-port CSRF/WS hijacking
    // from untrusted dev servers running on other local ports, e.g. 127.0.0.1:3000).
    if (isLocalHubHost(lowerHost)) {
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

/**
 * Strict DNS-rebinding & host-header-smuggling guard (explicit Host allowlist + exact port check):
 * - Rejects missing/empty/malformed Host headers (fail-closed, never relies on `Origin == Host`).
 * - Built-in loopback hosts (`127.0.0.1`, `localhost`, `[::1]`) must match
 *   this Hub's exact bound port (or `HI0_CONSOLE_PORT` / explicit `extraAllowedHosts`).
 */
function isAllowedHost(
  host: string | undefined,
  serverPort: number,
  extraAllowedHosts: readonly string[] = [],
): boolean {
  const parsed = parseStrictHostHeader(host);
  if (!parsed) return false;
  if (parsed.isLoopback) {
    if (serverPort <= 0) return true;
    const effectivePort = parsed.port ?? 80;
    if (effectivePort === serverPort) return true;
    const devConsolePort = Number(process.env.HI0_CONSOLE_PORT ?? '');
    if (Number.isInteger(devConsolePort) && devConsolePort > 0 && effectivePort === devConsolePort) {
      return true;
    }
    const hostWithPort = `${parsed.hostname}:${effectivePort}`;
    return extraAllowedHosts.some(
      (pat) => pat === '*' || pat === hostWithPort || pat === parsed.hostname,
    );
  }
  const hostWithPort = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
  for (const pat of extraAllowedHosts) {
    if (pat === '*') return true;
    if (pat.includes(':')) {
      if (hostWithPort === pat) return true;
    } else if (matchesHostPattern(parsed.hostname, [pat])) {
      return true;
    }
  }
  return false;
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
  return parseStrictControlJson<Record<string, unknown>>(text, {
    maxBytes,
    requireObject: true,
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

export function extractBootstrapReadiness(
  snap: RuntimeBootstrapSnapshot,
): RuntimeBootstrapReadiness {
  return {
    phase: snap.phase,
    ready: Boolean(snap.ready),
    percent: typeof snap.percent === 'number' && Number.isFinite(snap.percent) ? snap.percent : 0,
    needsReboot: Boolean(snap.needsReboot),
    error: snap.error ?? null,
    errorCode: snap.errorCode ?? null,
    runtimeEngine: snap.runtimeEngine,
    containerDownloadUrl: snap.containerDownloadUrl,
  };
}

export function sameBootstrapReadiness(
  a: RuntimeBootstrapReadiness | null,
  b: RuntimeBootstrapReadiness | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.phase === b.phase &&
    a.ready === b.ready &&
    a.percent === b.percent &&
    a.needsReboot === b.needsReboot &&
    a.error === b.error &&
    a.errorCode === b.errorCode &&
    a.runtimeEngine === b.runtimeEngine &&
    a.containerDownloadUrl === b.containerDownloadUrl
  );
}

export async function createHubServer(options: HubServerOptions = {}) {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? DEFAULT_HI0_HUB_PORT;
  const envSessionToken = process.env.HI0_HUB_SESSION_TOKEN?.trim() ?? '';
  const sessionToken =
    options.sessionToken?.trim() && options.sessionToken.trim().length >= 32
      ? options.sessionToken.trim()
      : envSessionToken.length >= 32
        ? envSessionToken
        : randomBytes(32).toString('hex');
  const devPortAuthToken = randomBytes(32).toString('hex');
  const buildSessionSetCookieHeader = (): string =>
    `${HUB_SESSION_COOKIE_NAME}=${sessionToken}; Path=/; HttpOnly; SameSite=Strict`;
  const isQuerySessionTokenAllowed = (req: IncomingMessage, url: URL): boolean =>
    (typeof req.headers.upgrade === 'string' && req.headers.upgrade.trim().toLowerCase() === 'websocket' && url.pathname.startsWith('/ws/')) ||
    ((req.method ?? 'GET').toUpperCase() === 'GET' && (url.pathname === '/api/managed/events' || url.pathname === '/api/managed/desktop/events'));
  const hasValidHubSession = (req: IncomingMessage, url?: URL): boolean => {
    if (hasMatchingCookieValue(req.headers.cookie, HUB_SESSION_COOKIE_NAME, sessionToken)) return true;
    const hdrTok = typeof req.headers['x-hi0-session-token'] === 'string' ? req.headers['x-hi0-session-token'].trim() : '';
    if (timingSafeTokenMatch(sessionToken, hdrTok)) return true;
    const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : '';
    if (/^Bearer\s+/i.test(auth) && timingSafeTokenMatch(sessionToken, auth.replace(/^Bearer\s+/i, '').trim())) return true;
    return Boolean(url && isQuerySessionTokenAllowed(req, url) && timingSafeTokenMatch(sessionToken, url.searchParams.get('sessionToken')?.trim() ?? ''));
  };
  let currentTheme: 'light' | 'dark' | null = null;
  let currentThemePreference: 'light' | 'dark' | 'system' | null = null;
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
  // Ephemeral test servers (port: 0) must never default to the live container's 18080/18082 sockets
  const upstreamDisplayWsUrl =
    options.upstreamDisplayWsUrl ?? (port === 0 ? 'ws://127.0.0.1:1/ws' : 'ws://127.0.0.1:18080/ws');
  const upstreamAudioWsUrl =
    options.upstreamAudioWsUrl ??
    (port === 0 ? 'ws://127.0.0.1:1/ws' : 'ws://127.0.0.1:18082/ws');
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
        voiceBootstrapCompletedAt: null,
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

  const initLocked = options.initialControlLocked ?? true;
  const arbiter = new InputArbiter({
    initialState: options.initialControlState,
    ...(options.initialControlState === 'HUMAN_TAKEOVER'
      ? { initialLocked: initLocked, initialControllerClientId: options.initialControllerClientId ?? 'local-console', initialIdleYielded: Boolean((options.autoYieldOnAgentTask ?? false) && !initLocked) }
      : {}),
  });
  const activeMcpToolDefinitions = ALL_EXTERNAL_MCP_TOOL_DEFINITIONS;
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
  let shadowRef: ShadowCompositor | undefined;
  const autoYieldOnAgentTask = options.autoYieldOnAgentTask ?? false;
  let seq = 0;
  const controlClients = new Set<WebSocket>();
  const activityClients = new Set<WebSocket>();
  const activityLog: ActivityEntry[] = [];

  function broadcastControlEvent(event: HubServerEvent): void {
    const payload = JSON.stringify(event);
    broadcastWebSocketSafely(controlClients, payload, {
      subsystem: 'hub-server',
      operation: 'ws.control.broadcast',
      detail: `event=${event.type}`,
    });
    if (event.type === 'session.state' && !isExplicitPrivacyTakeoverActive(arbiter)) {
      managedAgentHostRef?.nudgeScheduler();
    }
  }

  function broadcastActivityEvent(event: ActivityStreamEvent): void {
    const payload = JSON.stringify(event);
    broadcastWebSocketSafely(activityClients, payload, {
      subsystem: 'hub-server',
      operation: 'ws.activity.broadcast',
      detail: `event=${event.type}`,
    });
  }

  let getExternalTakeoverDeadlineAtRef: (() => number | null) | null = null;

  function makeStateEvent(): HubServerEvent {
    const snap = arbiter.getSnapshot();
    const deadlineAt = getExternalTakeoverDeadlineAtRef?.() ?? null;
    seq += 1;
    return {
      type: 'session.state',
      seq,
      epoch: snap.epoch,
      state: snap.state,
      controllerClientId: snap.controllerClientId,
      locked: snap.locked,
      ...(snap.takeover
        ? {
            takeover: {
              ...snap.takeover,
              deadlineAt,
            },
          }
        : {}),
    };
  }

  function extractVmReadiness(status: VmStatus): RuntimeVmReadiness {
    const vmRunning = Boolean(status.vmRunning);
    const waylandReady = Boolean(status.waylandReady);
    const lifecycleState: RuntimeVmReadiness['lifecycleState'] =
      status.lifecycleState === 'running' ||
      status.lifecycleState === 'paused' ||
      status.lifecycleState === 'stopped'
        ? status.lifecycleState
        : vmRunning
          ? 'running'
          : 'stopped';
    return { vmRunning, waylandReady, lifecycleState };
  }

  function sameVmReadiness(a: RuntimeVmReadiness | null, b: RuntimeVmReadiness | null): boolean {
    if (a === b) return true;
    if (!a || !b) return false;
    return (
      a.vmRunning === b.vmRunning &&
      a.waylandReady === b.waylandReady &&
      a.lifecycleState === b.lifecycleState
    );
  }

  const initialCachedVmStatus = options.vm?.peekCachedStatus?.() ?? null;
  let lastVmReadiness: RuntimeVmReadiness | null = initialCachedVmStatus
    ? extractVmReadiness(initialCachedVmStatus)
    : null;
  let lastBootstrapReadiness: RuntimeBootstrapReadiness | null = options.bootstrap
    ? extractBootstrapReadiness(options.bootstrap.getSnapshot())
    : null;

  function makeReadinessEvent(): Extract<HubServerEvent, { type: 'runtime.readiness' }> | null {
    if (!lastVmReadiness) {
      const cached = options.vm?.peekCachedStatus?.() ?? null;
      if (cached) {
        lastVmReadiness = extractVmReadiness(cached);
      }
    }
    if (!lastBootstrapReadiness && options.bootstrap) {
      lastBootstrapReadiness = extractBootstrapReadiness(options.bootstrap.getSnapshot());
    }
    if (!lastVmReadiness && !lastBootstrapReadiness) return null;
    seq += 1;
    return {
      type: 'runtime.readiness',
      seq,
      ...(lastVmReadiness ? { vm: { ...lastVmReadiness } } : {}),
      ...(lastBootstrapReadiness ? { bootstrap: { ...lastBootstrapReadiness } } : {}),
    };
  }

  function pushVmReadiness(status: VmStatus): void {
    const next = extractVmReadiness(status);
    if (sameVmReadiness(lastVmReadiness, next)) return;
    lastVmReadiness = next;
    const event = makeReadinessEvent();
    if (event) {
      broadcastControlEvent(event);
    }
  }

  function pushBootstrapReadiness(snap: RuntimeBootstrapSnapshot): void {
    const next = extractBootstrapReadiness(snap);
    if (sameBootstrapReadiness(lastBootstrapReadiness, next)) return;
    lastBootstrapReadiness = next;
    const event = makeReadinessEvent();
    if (event) {
      broadcastControlEvent(event);
    }
  }

  const unsubVmStatus = options.vm?.onStatusChange?.((status) => {
    pushVmReadiness(status);
  });
  const unsubBootstrap = options.bootstrap?.subscribe?.((snap) => {
    pushBootstrapReadiness(snap);
  });

  const shellRuns = new ShellRunRegistry({
    onEvent: (ev) => {
      broadcastActivityEvent(ev);
    },
  });
  const recentMcpClients = new Map<string, number>();
  const activeMcpConsoleSockets = new Set<WebSocket>();
  const activeMcpViewerDisplaySockets = new Set<WebSocket>();
  const countOpenSockets = (sockets: Set<WebSocket>): number => {
    let count = 0;
    for (const ws of sockets) {
      if (ws.readyState === WebSocket.OPEN) {
        count += 1;
      } else if (ws.readyState === WebSocket.CLOSING || ws.readyState === WebSocket.CLOSED) {
        sockets.delete(ws);
      }
    }
    return count;
  };
  const getActiveMcpViewerCount = (): number =>
    countOpenSockets(activeMcpConsoleSockets) + countOpenSockets(activeMcpViewerDisplaySockets);
  const sessionTracker = new ActivitySessionTracker();

  const controlCoordinator = createControlCoordinator({
    arbiter,
    initialControllerClientId: options.initialControllerClientId,
    initialControlState: options.initialControlState,
    initialControlLocked: options.initialControlLocked,
    autoYieldOnAgentTask,
    getShadow: () => shadowRef,
    getActiveMcpAppViewerCount: () => getActiveMcpViewerCount(),
    getSessionTracker: () => sessionTracker,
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
    getExternalTakeoverDeadlineAt,
    wipeGuestClipboard,
    resolveHandbackWaiters,
    waitForExternalHandback,
    performHumanTakeover,
    performHumanHandback,
    performPause,
    performResume,
    requestHumanHandoff,
  } = controlCoordinator;
  getExternalTakeoverDeadlineAtRef = getExternalTakeoverDeadlineAt;

  const usersStorePath =
    options.usersStorePath ??
    (options.baseDataDir ? join(resolve(options.baseDataDir), 'users.json') : null);
  const osUsers = new OsUserManager({
    storePath: usersStorePath,
  });
  const outputOwners = new Map<string, OutputOwnerInfo>();
  const declaredOutputs = new DeclaredOutputsStore({
    getSpaceDir: () => currentSpaceState.spaceDir || options.workspaceDir,
  });

  function listOutputsWithOwners(wsRoot: string | undefined, limit = 120) {
    const extraRoots = getEffectiveSpaceRoots();
    const resolveOwner = (uid: string) => {
      const u = osUsers.get(uid);
      return u ? { userId: u.id, displayName: u.displayName, color: u.color } : null;
    };
    return declaredOutputs.listAsync(wsRoot, extraRoots, resolveOwner, limit);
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
    const dynamicQuota = computeDynamicResourceQuota(hostCpuCores, hostMemoryGb);
    const fallback: SystemPreferences = {
      language: 'en',
      externalAgentAccess: true,
      resourceQuotaMode: 'auto',
      resourceQuota: {
        cpuCores: dynamicQuota.cpuCores,
        memoryGb: dynamicQuota.memoryGb,
      },
      network: {
        mode: 'all',
        allowedDomains: [],
        followHostProxy: false,
        cnMirror: false,
        proxyMode: 'system',
        proxyUrl: '',
        proxyBypass: DEFAULT_PROXY_BYPASS,
      },
      scenes: [],
    };
    if (!preferencesStorePath || !existsSync(preferencesStorePath)) return fallback;
    try {
      const raw = JSON.parse(readFileSync(preferencesStorePath, 'utf8')) as Partial<SystemPreferences>;
      const lang = normalizeLanguage(raw.language, fallback.language);
      const isManualQuota = raw.resourceQuotaMode === 'manual';
      const cpu =
        isManualQuota &&
        typeof raw.resourceQuota?.cpuCores === 'number' &&
        Number.isFinite(raw.resourceQuota.cpuCores)
          ? Math.max(1, Math.min(hostCpuCores, Math.round(raw.resourceQuota.cpuCores)))
          : fallback.resourceQuota.cpuCores;
      const mem =
        isManualQuota &&
        typeof raw.resourceQuota?.memoryGb === 'number' &&
        Number.isFinite(raw.resourceQuota.memoryGb)
          ? Math.max(
              2,
              Math.min(
                Math.max(4, Math.floor(hostMemoryGb * 0.75)),
                Math.round(raw.resourceQuota.memoryGb),
              ),
            )
          : fallback.resourceQuota.memoryGb;
      const network = normalizeNetworkPrefs(raw.network, fallback.network);
      const scenes = normalizeScenes(raw.scenes, fallback.scenes);
      const wallpaper = normalizeSharedWallpaperState(raw.wallpaper);
      const savedTheme: 'light' | 'dark' | undefined =
        raw.theme === 'light' || raw.theme === 'dark' ? raw.theme : undefined;
      const savedThemePref: 'light' | 'dark' | 'system' | undefined =
        raw.themePreference === 'light' ||
        raw.themePreference === 'dark' ||
        raw.themePreference === 'system'
          ? raw.themePreference
          : undefined;
      const savedLiveVoice = raw.liveVoice
        ? normalizePersistedLiveVoicePreferences(raw.liveVoice)
        : undefined;
      const externalAgentAccess =
        typeof raw.externalAgentAccess === 'boolean' ? raw.externalAgentAccess : true;
      return {
        language: lang,
        externalAgentAccess,
        resourceQuotaMode: isManualQuota ? 'manual' : 'auto',
        resourceQuota: { cpuCores: cpu, memoryGb: mem },
        network,
        scenes,
        ...(wallpaper ? { wallpaper } : {}),
        ...(savedTheme ? { theme: savedTheme } : {}),
        ...(savedThemePref ? { themePreference: savedThemePref } : {}),
        ...(savedLiveVoice ? { liveVoice: savedLiveVoice } : {}),
      };
    } catch {
      return fallback;
    }
  }

  let systemPreferences = loadSystemPreferences();
  setRuntimeProxyConfig({
    mode: systemPreferences.network.proxyMode ?? 'system',
    proxyUrl: systemPreferences.network.proxyUrl ?? '',
    bypass: systemPreferences.network.proxyBypass ?? DEFAULT_PROXY_BYPASS,
  });
  currentTheme = systemPreferences.theme ?? null;
  currentThemePreference = systemPreferences.themePreference ?? null;
  let appliedQuota = { ...systemPreferences.resourceQuota };
  const degradedSubsystemsMap = new Map<string, DegradedSubsystemEntry>();
  const getDegradedSubsystems = (): DegradedSubsystemEntry[] =>
    Array.from(degradedSubsystemsMap.values());
  const recordDegradedStartup = (subsystem: string, err: unknown): string => {
    const message = sanitizeDegradedMessage(err);
    degradedSubsystemsMap.set(subsystem, { subsystem, message });
    console.warn(
      `[hi0-hub] startup subsystem degraded ${JSON.stringify({
        event: 'startup_subsystem_degraded',
        subsystem,
        error: message,
      })}`,
    );
    return message;
  };

  let lastEgressStatus: NetworkEgressApplyStatus = {
    ok: false,
    firewallActive: false,
    mode: systemPreferences.network.mode,
    allowedDomains: [...systemPreferences.network.allowedDomains],
    error: 'Egress proxy initializing',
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

  let artifactServiceRef: ArtifactService | null = null;
  const workspacePreview = createWorkspacePreviewController({
    getWorkspaceDir: () => currentSpaceState.spaceDir || options.workspaceDir || null,
    getTheme: () => currentTheme ?? 'dark',
    getLocale: () => (systemPreferences.language === 'zh-Hans' ? 'zh-Hans' : 'en'),
    handleArtifactHttp: (req, res, url) =>
      artifactServiceRef ? artifactServiceRef.handlePreviewHttp(req, res, url) : false,
    isAllowedArtifactPathname: (rawPathname) =>
      artifactServiceRef ? artifactServiceRef.isAllowedPreviewPathname(rawPathname) : false,
  });

  let devPortProxyRef: DevPortProxyManager | null = null;

  const isAllowedHostBrowserDevPortUrl = (u: URL): boolean =>
    isAllowedDevPortUrl(u, actualPort ?? port);

  const isAllowedHostBrowserOAuthCallbackUrl = (u: URL): boolean => {
    if (u.protocol !== 'http:') return false;
    const h = u.hostname.toLowerCase();
    if (h !== 'localhost' && h !== '127.0.0.1') return false;
    const targetPort = u.port ? Number.parseInt(u.port, 10) : 80;
    const hubPort = actualPort ?? port;
    if (!Number.isInteger(targetPort) || targetPort < 1024 || targetPort > 65535) return false;
    if (hubPort > 0 && targetPort === hubPort) return false;
    return Boolean(devPortProxyRef?.hasActiveOAuthCallback(targetPort));
  };

  const resolveHostBrowserDevPortUrl = (guestPort: number, suffix = '/'): string | null => {
    const hubPort = actualPort ?? port;
    if (!hubPort || !Number.isInteger(guestPort) || guestPort < 1 || guestPort > 65535) return null;
    if (guestPort === hubPort || guestPort === 48081) return null;
    const cleanSuffix = suffix.startsWith('/') ? suffix : `/${suffix}`;
    return formatDevPortUrl(guestPort, hubPort, cleanSuffix);
  };

  const isAllowedHostBrowserLoopbackUrl = (u: URL): boolean =>
    workspacePreview.isAllowedPreviewUrl(u) ||
    isAllowedHostBrowserDevPortUrl(u) ||
    isAllowedHostBrowserOAuthCallbackUrl(u);

  const preferredEgressProxyPort = port > 0 && port + 8 <= 65535 ? port + 8 : undefined;

  const egressProxy =
    options.egressProxy ??
    new HostEgressProxy({
      getPolicy: () => ({
        mode: systemPreferences.network.mode,
        allowedDomains: systemPreferences.network.allowedDomains,
      }),
      preferredPort: preferredEgressProxyPort,
      allowLoopbackForTest: options.allowLoopbackEgressForTest,
      lookupImpl: options.egressProxyLookupImpl,
      browserLoopbackAllow: (req) =>
        workspacePreview.isAllowedBrowserLoopbackRequest(req) ||
        isAllowedHostBrowserDevPortUrl(req.url),
      browserLoopbackRewrite: (req) => {
        const hubPort = actualPort ?? port;
        if (!hubPort || hubPort <= 0) return null;
        if (!isAllowedHostBrowserOAuthCallbackUrl(req.url)) return null;
        return {
          dialHost: '127.0.0.1',
          dialPort: hubPort,
          forwardHostHeader: formatDevPortHost(req.port, hubPort),
          stripOrigin: true,
          extraHeaders: devPortProxyRef?.buildOAuthCallbackRewriteHeaders(),
        };
      },
    });

  const vmRuntimeForGateway: VmRuntimeKind =
    options.vm?.runtime ??
    (getHostPlatform() === 'win32'
      ? 'wsl2'
      : getHostPlatform() === 'darwin'
        ? 'apple-container'
        : 'docker');
  const resolveContainerEgressEndpoint = async (): Promise<ContainerEgressProxyEndpoint | null> => {
    const gatewayIp = detectContainerHostGatewayIp(vmRuntimeForGateway);
    if (!gatewayIp) {
      return egressProxy.getContainerGatewayEndpoint();
    }
    return await egressProxy
      .ensureContainerGatewayListener(gatewayIp, { preferredPort: preferredEgressProxyPort })
      .catch(() => egressProxy.getContainerGatewayEndpoint());
  };
  options.vm?.setEgressProxyEndpointResolver?.(resolveContainerEgressEndpoint);

  async function applyAndRecordEgressPolicy(
    policy: NetworkEgressPolicy,
    applyOptions?: NetworkEgressApplyOptions,
  ): Promise<NetworkEgressApplyStatus> {
    options.vm?.setEgressPolicy?.(policy);
    if (!applyOptions?.refreshIfChanged) {
      syncWorkspaceEgressPolicyFile(policy);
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
    setRuntimeProxyConfig({
      mode: next.network.proxyMode ?? 'system',
      proxyUrl: next.network.proxyUrl ?? '',
      bypass: next.network.proxyBypass ?? DEFAULT_PROXY_BYPASS,
    });
    options.vm?.setResourceQuota?.({
      cpus: next.resourceQuota.cpuCores,
      memoryGb: next.resourceQuota.memoryGb,
    });
    syncWorkspaceLocaleFile(next.language);
    if (!preferencesStorePath) return;
    try {
      mkdirSync(dirname(preferencesStorePath), { recursive: true });
      const tmp = `${preferencesStorePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
      writeFileSync(tmp, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600 });
      if (process.platform !== 'win32') {
        try {
          chmodSync(tmp, 0o600);
        } catch {
          // Best-effort permission tightening
        }
      }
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

  let hostMcpRegistry: HostMcpRegistry | null = null;
  let hostMcpRegistryHubUrl: string | null = null;

  function getHostMcpRegistry(): HostMcpRegistry {
    const hubBase = `http://${host}:${actualPort ?? port}`;
    if (hostMcpRegistry && hostMcpRegistryHubUrl === hubBase) {
      return hostMcpRegistry;
    }
    const stdioScript = resolveStdioScriptPath();
    hostMcpRegistry = new HostMcpRegistry({
      homeDir: options.hostHomeDir,
      hubUrl: hubBase,
      stdioCommand: process.execPath,
      stdioScriptPath: stdioScript,
      getClientToken: (id) => osUsers.get(id)?.token,
      getClientLastSeenAt: (id) => osUsers.get(id)?.lastSeenAt ?? null,
    });
    hostMcpRegistryHubUrl = hubBase;
    return hostMcpRegistry;
  }

  async function syncOsUsersWithHostMcpClients(): Promise<ReturnType<HostMcpRegistry['listClients']>> {
    const clients = await getHostMcpRegistry().listClientsAsync();
    for (const c of clients) {
      if (c.configured || c.needsUpgrade) {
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

  function getHostExternalSyncSkipReason(): string | null {
    // Explicit hostHomeDir (e.g. isolated unit tests) always syncs into that directory.
    if (options.hostHomeDir) return null;
    if (process.env.HI0_DISABLE_MCP_AUTOSYNC === '1') return 'disabled_by_env';
    const effectivePort = actualPort ?? port;
    if (
      effectivePort !== DEFAULT_HI0_HUB_PORT &&
      process.env.HI0_ALLOW_NONDEFAULT_PORT_MCP_SYNC !== '1'
    ) {
      return 'non_default_port';
    }
    return null;
  }

  async function collectExternalAgentAccessSnapshot(extra?: {
    removedClients?: string[];
    removedSkills?: string[];
  }): Promise<ExternalAgentAccessStatus> {
    const enabled = systemPreferences.externalAgentAccess !== false;
    const hubBase = `http://${host}:${actualPort ?? port}`;
    const homeDir = options.hostHomeDir ?? osHomedir();
    const skillTargets = resolveSkillInstallTargets(homeDir);
    const [clients, skillChecks] = await Promise.all([
      getHostMcpRegistry().listClientsAsync(),
      Promise.all(
        skillTargets.map(async (dir) => {
          try {
            await fsPromises.access(join(dir, 'SKILL.md'));
            return dir;
          } catch {
            return null;
          }
        }),
      ),
    ]);
    const detectedClients = clients.filter((c) => c.detected).map((c) => c.id);
    const provisionedClients = clients.filter((c) => c.configured).map((c) => c.id);
    const installedSkills = skillChecks.filter((dir): dir is string => dir !== null);
    return {
      enabled,
      endpoint: `${hubBase}/mcp`,
      cliAvailable: true,
      provisionedClients,
      detectedClients,
      installedSkills,
      ...(extra?.removedClients ? { removedClients: extra.removedClients } : {}),
      ...(extra?.removedSkills ? { removedSkills: extra.removedSkills } : {}),
      hostSyncSkippedReason: getHostExternalSyncSkipReason(),
    };
  }

  async function syncExternalAgentAccess(
    enabledOverride?: boolean,
    syncOptions?: { confirmWrite?: boolean },
  ): Promise<ExternalAgentAccessStatus> {
    const nextEnabled =
      typeof enabledOverride === 'boolean'
        ? enabledOverride
        : systemPreferences.externalAgentAccess !== false;
    if (
      typeof enabledOverride === 'boolean' &&
      (systemPreferences.externalAgentAccess !== false) !== nextEnabled
    ) {
      saveSystemPreferences({
        ...systemPreferences,
        externalAgentAccess: nextEnabled,
      });
    }
    const skipReason = getHostExternalSyncSkipReason();
    if (skipReason || syncOptions?.confirmWrite !== true) {
      if (!nextEnabled) {
        recentMcpClients.clear();
      }
      return collectExternalAgentAccessSnapshot();
    }

    const registry = getHostMcpRegistry();
    const homeDir = options.hostHomeDir ?? osHomedir();
    if (nextEnabled) {
      registry.provisionDetectedClients({
        getOrCreateToken: (id) => osUsers.resolveOrCreate(id, 'mcp-host').token,
        confirmWrite: true,
      });
      try {
        installHi0Skill({
          sourceDir: resolveBundledSkillSourceDir(),
          homeDir,
        });
      } catch {
        // Non-fatal if skill directory is temporarily unwritable
      }
      return collectExternalAgentAccessSnapshot();
    }

    const revoked = registry.revokeAllLocalClients({ confirmWrite: true });
    const skillRemoval = removeHi0Skills(homeDir);
    recentMcpClients.clear();
    return collectExternalAgentAccessSnapshot({
      removedClients: revoked.removed,
      removedSkills: skillRemoval.removed,
    });
  }

  function syncStaleMcpClients(syncOptions?: { confirmWrite?: boolean }): {
    migrated: HostMcpClientId[];
    failed: Array<{ id: HostMcpClientId; error: string }>;
  } {
    if (syncOptions?.confirmWrite !== true) return { migrated: [], failed: [] };
    const registry = getHostMcpRegistry();
    const res = registry.syncStaleClientConfigs({
      getOrCreateToken: (id) => osUsers.resolveOrCreate(id, 'mcp-host').token,
      confirmWrite: true,
    });
    for (const clientId of res.migrated) {
      try {
        installHi0Skill({
          sourceDir: resolveBundledSkillSourceDir(),
          homeDir: options.hostHomeDir ?? osHomedir(),
          includeClaude: clientId === 'claude-code',
          includeCodex: clientId === 'codex',
        });
      } catch {
        // Non-fatal if skill directory is temporarily unwritable
      }
    }
    return res;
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

  function isInternalMcpClientName(name: string): boolean {
    const low = name.trim().toLowerCase();
    return low === 'hi0-builtin' || low === 'admin' || low === 'hi0-admin' || low === 'hi0 admin';
  }

  function recordMcpClient(clientName: string | undefined): string {
    const clean = (clientName ?? '').trim().slice(0, 64) || 'external-mcp';
    if (!isInternalMcpClientName(clean)) {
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
    ? new ShadowCompositor({ upstreamWsUrl: upstreamDisplayWsUrl, idleDisconnectMs: options.shadowIdleDisconnectMs, epochFence: arbiter, isBusy: () => getActiveExternalAgentTools() > 0 || getActiveMcpViewerCount() > 0 })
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

  const ownedEphemeralHostBrowserBaseDir =
    options.hostBrowser === undefined && !options.baseDataDir
      ? join(osTmpdir(), `hi0-host-browser-${randomBytes(6).toString('hex')}`)
      : null;
  const resolveSpaceBrowserProfileDir = (spaceDir: string): string => {
    const base = options.baseDataDir
      ? resolve(options.baseDataDir)
      : (ownedEphemeralHostBrowserBaseDir ?? join(osTmpdir(), 'hi0-host-browser-data'));
    const effectiveSpace = spaceDir.trim() || base;
    return computeSpaceBrowserProfileDir(base, effectiveSpace);
  };
  const hostBrowserSpaceDir =
    currentSpaceState.spaceDir || options.workspaceDir || ownedEphemeralHostBrowserBaseDir || osTmpdir();
  const hostBrowserProfileDir = resolveSpaceBrowserProfileDir(hostBrowserSpaceDir);
  const hostBrowserDownloadsDir = join(hostBrowserSpaceDir, 'downloads');
  const hostBrowserInstance: HostBrowserLike | null =
    options.hostBrowser !== undefined
      ? options.hostBrowser
      : new HostBrowserManager({
          profileDir: hostBrowserProfileDir, downloadsDir: hostBrowserDownloadsDir, spaceDir: hostBrowserSpaceDir,
          egressProxy, isAllowedLoopbackUrl: isAllowedHostBrowserLoopbackUrl, defaultNewTabUrl: () => workspacePreview.getNewTabUrl(),
          initialColorScheme: currentTheme ?? 'dark', cftInstaller: options.cftInstaller ?? null, epochFence: arbiter,
        });
  const hostBrowserRoutes = createHostBrowserRouteController({
    disabled: options.hostBrowser === null, hostBrowser: hostBrowserInstance, arbiter,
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
    cleanupProfileDir: ownedEphemeralHostBrowserBaseDir,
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

    const prevState: SpaceState = {
      ...currentSpaceState,
      linkedFolders: currentSpaceState.linkedFolders.map((f) => ({ ...f })),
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
      } catch (err) {
        if (spaceConfig) {
          currentSpaceState = spaceConfig.restoreLinkedFolders(prevState.linkedFolders);
        } else {
          currentSpaceState = prevState;
        }
        throw err;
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
    const prevState: SpaceState = {
      ...currentSpaceState,
      linkedFolders: currentSpaceState.linkedFolders.map((f) => ({ ...f })),
    };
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
      } catch (err) {
        if (spaceConfig) {
          currentSpaceState = spaceConfig.restoreLinkedFolders(prevState.linkedFolders);
        } else {
          currentSpaceState = prevState;
        }
        throw err;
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

  function notifyShellWindowWake(req: {
    hostProfile?: McpAppHostProfile;
    trigger: ShellWakeTrigger;
    sessionKey?: string;
  }): void {
    const cmd = decideShellWindowWake({
      hostProfile: req.hostProfile,
      trigger: req.trigger,
      hasEmbeddedViewer: activeMcpConsoleSockets.size > 0,
      sessionKey: req.sessionKey,
    });
    if (!cmd) return;
    emitShellWindowWake(cmd, { write: options.onShellCommand });
  }

  function requestHostFolderLinkFromMcp(req: {
    hostPath: string;
    name?: string;
    reason?: string;
    client?: string;
    hostProfile?: McpAppHostProfile;
    sessionKey?: string;
  }): Promise<HostFolderLinkApprovalResult> {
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
      notifyShellWindowWake({
        hostProfile: req.hostProfile,
        trigger: 'folder_approval',
        sessionKey: req.sessionKey,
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
      if (getActiveMcpViewerCount() === 0) {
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

  function findLinkedFolderForHostPath(
    rawInput: string,
  ):
    | {
        approved: true;
        hostPath: string;
        containerPath: string;
        name: string;
        readOnly: boolean;
        alreadyInSpace: boolean;
      }
    | { approved: false; hostPath?: string; error?: string } {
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
        const rel = checked.spaceRelPath ?? '';
        return {
          approved: true,
          hostPath: checked.hostPath,
          containerPath: rel ? `/workspace/${rel}` : '/workspace',
          name: checked.name,
          readOnly: false,
          alreadyInSpace: true,
        };
      }
      for (const lf of currentSpaceState.linkedFolders) {
        if (isPathEqualOrInside(checked.hostPath, lf.hostPath)) {
          const relSub = relative(lf.hostPath, checked.hostPath).split(/\\+/).join('/');
          return {
            approved: true,
            hostPath: checked.hostPath,
            containerPath: relSub
              ? `/projects/${lf.mountName}/${relSub}`
              : `/projects/${lf.mountName}`,
            name: lf.name,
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

  const getEffectiveSpaceRoots = (): LinkedHostFolder[] => [...currentSpaceState.linkedFolders];

  const buildMcpRuntime = (workspaceDir?: string) =>
    createMcpRuntime({
      arbiter,
      vm: options.vm,
      shadow,
      hostBrowser: hostBrowserRoutes.getRuntimeBridge(),
      workspaceDir: workspaceDir || undefined,
      getLinkedFolders: () => currentSpaceState.linkedFolders,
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
      onTakeoverRequested: (takeoverReq) => {
        if (getActiveMcpViewerCount() === 0) {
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
      waitForHandback: ({ timeoutMs, signal }) => waitForExternalHandback(timeoutMs, signal),
    });

  let mcpRuntime = buildMcpRuntime(currentSpaceState.spaceDir);
  let desktopBridgeRef: Pick<
    ReturnType<typeof createManagedAgentHost>,
    'getDesktopCustomization' | 'updateDesktopCustomization'
  > | null = null;

  const { runMcpTool } = createMcpActionRunner({
    autoYieldOnAgentTask,
    configuredExternalAgentIdleYieldMs,
    workspaceDir: options.workspaceDir,
    arbiter,
    osUsers,
    shellRuns,
    declaredOutputs,
    outputOwners,
    activityLog,
    activeCodeModeAborts,
    getMcpRuntime: () => mcpRuntime,
    getArtifactService: () => artifactServiceRef,
    getHostBrowser: () => hostBrowserInstance,
    getHostBrowserBridge: () => hostBrowserRoutes.getRuntimeBridge(),
    getDevPortProxy: () => devPortProxyRef,
    getHubPort: () => actualPort ?? port,
    getDesktopCustomization: () => desktopBridgeRef,
    getShadow: () => shadow,
    getSessionTracker: () => sessionTracker,
    getCurrentSpaceState: () => currentSpaceState,
    getEffectiveSpaceRoots,
    getNetworkEgressPolicy: () => ({
      mode: systemPreferences.network.mode,
      allowedDomains: systemPreferences.network.allowedDomains,
    }),
    getOrCreateCodeModeDispatcher,
    recordMcpClient,
    listOutputsWithOwners,
    findLinkedFolderForHostPath,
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
    settleExternalAgentIdle,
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
    hasActivitySubscribers: () => activityClients.size > 0,
    onAgentCursor: (cursor) => {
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
          ...(cursor.sessionId ? { sessionId: cursor.sessionId } : {}),
          ...(cursor.client ? { client: cursor.client } : {}),
          ...(cursor.targetId ? { targetId: cursor.targetId } : {}),
        });
      }
    },
    getLiveViewerCount: () => getActiveMcpViewerCount(),
    onRequestShellWindowWake: notifyShellWindowWake,
  });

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
      getReservedPorts: () =>
        typeof options.vm?.audioPort === 'number' && options.vm.audioPort > 0
          ? [options.vm.audioPort]
          : [],
      getHubPort: () => actualPort ?? port,
      configFilePath: options.baseDataDir
        ? resolveDevPortsConfigPath(options.baseDataDir)
        : undefined,
    });
  devPortProxyRef = devPortProxy;
  let audioMuxRef: AudioMux | null = null;

  const healGuestRelaysAfterVmRestart = () => {
    shellRuns.cancelAllRunning();
    mcpRuntime.close();
    mcpRuntime = buildMcpRuntime(currentSpaceState.spaceDir);
    codeModeDispatcher?.reset();
    void getOrCreateCodeModeDispatcher()?.warmup();
    options.vm?.invalidateStatusCache?.();
    void options.vm?.warmupShellDispatcher?.();
    audioMuxRef?.refreshUpstream();
    void applyAndRecordEgressPolicy({
      mode: systemPreferences.network.mode,
      allowedDomains: systemPreferences.network.allowedDomains,
    });
  };

  const getMcpAppHttpOrigin = (): string => `http://${host}:${actualPort ?? port}`;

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

  const mcpAppLive = createMcpAppLiveController({
    arbiter,
    vm: options.vm,
    grantStore: mcpViewerGrants,
    getHttpOrigin: getMcpAppHttpOrigin,
  });

  const getMcpAppExtraFrameOrigins = (): string[] => {
    const previewOrigin = workspacePreview.getOrigin();
    return previewOrigin ? [previewOrigin] : [];
  };

  const mcpHttpRoutes = createMcpHttpRouteHandler({
    requireBearerToken: options.requireMcpBearerToken,
    isExternalAgentAccessEnabled: () => systemPreferences.externalAgentAccess !== false,
    isTrustedHubSession: (req) => hasValidHubSession(req),
    getActivePort: () => actualPort ?? port,
    mcpApp: {
      buildViewerMeta: mcpAppLive.buildViewerMeta,
      buildResourceDescriptors: () =>
        buildMcpAppResourceDescriptors(getMcpAppHttpOrigin(), getMcpAppExtraFrameOrigins()),
      readAppResource: (uri) =>
        readHi0McpAppResourceByUriAsync(uri, getMcpAppHttpOrigin(), getMcpAppExtraFrameOrigins()),
      handleEntrypointLaunch: mcpAppLive.handleEntrypointLaunch,
      revokeSession: (sid) => {
        mcpViewerGrants.revokeSession(sid);
      },
    },
    osUsers, sessionTracker, arbiter, vm: options.vm, workspaceDir: options.workspaceDir,
    getCurrentSpaceState: () => currentSpaceState, activeMcpToolDefinitions, readJsonBody, sendJson,
    extractBearerToken, recordMcpClient, touchExternalAgentIdleTimer, runMcpTool,
  });

  const desktopSubsystem = createDesktopSubsystem({
    getSpaceDir: () => (currentSpaceState?.initialized ? currentSpaceState.spaceDir : null),
    broadcastControlEvent, nextSeq: () => { seq += 1; return seq; }, iconStore, sendJson,
    readContainerIcon: options.vm?.readAppIcon ? (id) => options.vm!.readAppIcon!(id) : undefined,
    syncContainerTheme: options.vm?.setTheme ? async (m, s) => Boolean((await options.vm!.setTheme!(m, s)).ok) : undefined,
  });

  const handleSpaceRoutes = createSpaceRouteHandler({
    baseDataDir: options.baseDataDir,
    workspaceDir: options.workspaceDir,
    frameAncestorsHeader,
    spaceConfig,
    arbiter,
    bootstrap: options.bootstrap,
    vm: options.vm,
    issueFilePreviewUrl: (spaceDir, relPath) => workspacePreview.issueFilePreviewUrl(spaceDir, relPath),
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
    onSpaceSelected: async (spaceDir) => {
      seedSpaceDirectory(spaceDir);
      syncWorkspaceLocaleFile(systemPreferences.language);
      syncWorkspaceEgressPolicyFile({
        mode: systemPreferences.network.mode,
        allowedDomains: systemPreferences.network.allowedDomains,
      });
      mcpRuntime.close();
      mcpRuntime = buildMcpRuntime(spaceDir);
      const nextProfileDir = resolveSpaceBrowserProfileDir(spaceDir);
      if (options.hostBrowser === undefined) {
        await reapOrphanedHostBrowser(nextProfileDir).catch(() => null);
      }
      await hostBrowserRoutes.switchProfileDir(
        nextProfileDir,
        join(spaceDir, 'downloads'),
        spaceDir,
      );
    },
    openInFinder,
    runSips: options.runSips,
    makeStateEvent,
    broadcastControlEvent,
    broadcastActivityEvent,
    declaredOutputs,
    broadcastOutputsSnapshot: async () => {
      const wsRoot = currentSpaceState.spaceDir || options.workspaceDir;
      const updatedOutputs = await listOutputsWithOwners(wsRoot);
      broadcastActivityEvent({
        type: 'activity.snapshot',
        entries: activityLog,
        recentOutputs: updatedOutputs,
        recentClients: listRecentClients(),
        liveHierarchies: sessionTracker.getLiveHierarchies(),
        shellRuns: shellRuns.listRuns(),
      });
      return updatedOutputs;
    },
    readJsonBody: (req) => readJsonBody(req),
    sendJson,
    maxUploadBytes: options.maxUploadBytes,
  });

  let managedLiveWsRef: ManagedLiveWebSocketController | null = null;
  let connectorSubsystemRef: ReturnType<typeof createConnectorSubsystem> | null = null;

  const handleSystemRoutes = createSystemRouteHandler({
    baseDataDir: options.baseDataDir ?? null,
    wallpaperDir,
    preferencesStorePath,
    getConnectorVault: () => connectorSubsystemRef?.vault ?? null,
    getArtifactService: () => artifactServiceRef,
    getManagedAgentHost: () => managedAgentHostRef,
    hostCpuCores,
    hostMemoryGb,
    appUpdater,
    checkForUpdate: options.checkForUpdate,
    getDoctorDeps: () => ({
      hubUrl: `http://${host}:${actualPort ?? port}`,
      homeDir: options.hostHomeDir,
    }),
    logsDir: options.logsDir ?? resolvePlatformLogsDir({ homeDir: options.hostHomeDir }),
    egressProxy,
    spaceConfig,
    bootstrap: options.bootstrap,
    shadow,
    devPortProxy,
    recentMcpClients,
    vm: options.vm,
    getSystemPreferences: () => systemPreferences,
    saveSystemPreferences,
    getExternalAgentAccessStatus: () => collectExternalAgentAccessSnapshot(),
    setExternalAgentAccess: (enabled, syncOptions) => syncExternalAgentAccess(enabled, { confirmWrite: syncOptions?.confirmWrite === true }),
    getThemeState: () => ({
      theme: currentTheme,
      preference: currentThemePreference,
    }),
    normalizeLanguage,
    normalizeNetworkPrefs,
    normalizeScenes,
    getAppliedQuota: () => appliedQuota,
    getLastEgressStatus: () => lastEgressStatus,
    isQuotaRestartRequired,
    applyAndRecordEgressPolicy: (policy) => applyAndRecordEgressPolicy(policy),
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
      currentThemePreference = preference;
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
    normalizeLiveVoicePrefs: (raw, fallback) =>
      normalizePersistedLiveVoicePreferences(raw, fallback ?? undefined),
    onLiveVoiceChanged: ({ voice, model, orbDefaultInteraction, subtitles, source }) => {
      seq += 1;
      broadcastControlEvent({
        type: 'live_voice.changed',
        seq,
        ...(voice ? { voice } : {}),
        ...(model ? { model } : {}),
        ...(orbDefaultInteraction ? { orbDefaultInteraction } : {}),
        ...(subtitles ? { subtitles } : {}),
        source,
      });
      if (voice && source !== 'live-voice') {
        void managedLiveWsRef?.switchActiveVoice(voice, { announce: true });
      }
    },
    readJsonBody: (req) => readJsonBody(req),
    sendJson,
  });

  let connectorSubsystem: ReturnType<typeof createConnectorSubsystem>;
  let connectorStartupDegraded = false;
  try {
    connectorSubsystem = createConnectorSubsystem({
      dataDir: options.baseDataDir,
      deferLoad: true,
      getWorkspaceDir: () => currentSpaceState.spaceDir || options.workspaceDir,
      captureStagePhoto: async () => {
        if (arbiter.guardMcpTool('ui_screenshot')) {
          return null;
        }
        return (await shadow?.screenshotPng(undefined, { scale: 1 }).catch(() => null))?.png ?? null;
      },
      autoConnectSlackOnBoot: Boolean(options.baseDataDir),
      autoConnectTelegramOnBoot: Boolean(options.baseDataDir),
      ...options.connectorOptions,
    });
  } catch (err) {
    connectorStartupDegraded = true;
    recordDegradedStartup('connectors', err);
    connectorSubsystem = createConnectorSubsystem({
      getWorkspaceDir: () => currentSpaceState.spaceDir || options.workspaceDir,
      autoConnectSlackOnBoot: false,
      autoConnectTelegramOnBoot: false,
    });
    connectorSubsystem.vault.recordInitError(err, { fatal: true });
  }
  connectorSubsystemRef = connectorSubsystem;

  const systemControlDeps: Hi0SystemControlDeps = {
    getSystemPreferences: () => systemPreferences,
    saveSystemPreferences: (next) => saveSystemPreferences(next),
    getCurrentTheme: () => currentTheme ?? 'dark',
    applyTheme: async ({ theme, preference, source }) => {
      currentTheme = theme;
      currentThemePreference = preference;
      await hostBrowserRoutes.setColorScheme(theme).catch(() => undefined);
      if (options.vm?.setTheme) {
        await options.vm.setTheme(theme).catch(() => undefined);
      }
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
    applyWallpaperState: (wpState) => {
      seq += 1;
      broadcastControlEvent({
        type: 'wallpaper.changed',
        seq,
        hasCustom: false,
        url: null,
        updatedAt: wpState.updatedAt,
        state: wpState,
      });
    },
    applyLocale: (locale, source) => {
      seq += 1;
      broadcastControlEvent({
        type: 'locale.changed',
        seq,
        epoch: arbiter.getSnapshot().epoch,
        locale,
        source,
      });
    },
    applyLiveVoiceBroadcast: ({ voice, model, orbDefaultInteraction, subtitles, source }) => {
      seq += 1;
      broadcastControlEvent({
        type: 'live_voice.changed',
        seq,
        voice,
        model,
        orbDefaultInteraction,
        subtitles,
        source,
      });
      if (voice && source !== 'live-voice') {
        void managedLiveWsRef?.switchActiveVoice(voice, { announce: true });
      }
    },
    getOrbStyle: () => desktopBridgeRef?.getDesktopCustomization().orbStyle ?? null,
    updateOrbStyle: (patch) =>
      desktopBridgeRef?.updateDesktopCustomization({ orbStyle: patch }).orbStyle ?? null,
    getShellStyle: () => desktopBridgeRef?.getDesktopCustomization().shellStyle ?? null,
    updateShellStyle: ({ reset, ...shellPatch }) =>
      desktopBridgeRef?.updateDesktopCustomization({
        ...(reset ? { resetShellStyle: true } : {}),
        ...(Object.keys(shellPatch).length > 0 ? { shellStyle: shellPatch } : {}),
      }).shellStyle ?? null,
    openSettingsRoute: (route, source) => {
      seq += 1;
      broadcastControlEvent({
        type: 'ui.open_settings',
        seq,
        route,
        source,
      });
    },
    applyWallpaperFromWorkspacePath: async (rawPath: string) => {
      const wpDir = options.wallpaperDir;
      if (!wpDir) {
        throw new Error('Wallpaper storage directory is not configured');
      }
      const wsRoot = currentSpaceState.spaceDir || options.workspaceDir;
      if (!wsRoot) {
        throw new Error('Workspace directory is not configured');
      }
      const relClean = rawPath
        .trim()
        .replace(/^\/workspace\/?/, '')
        .replace(/^\/+/, '');
      const resolvedFile = resolveSafeSpacePath(wsRoot, relClean, getEffectiveSpaceRoots());
      if (!resolvedFile || !existsSync(resolvedFile) || !statSync(resolvedFile).isFile()) {
        throw new Error(`Wallpaper image not found in workspace: ${rawPath}`);
      }
      const imgBuf = readFileSync(resolvedFile);
      const saved = await saveCustomWallpaperFromBuffer(wpDir, imgBuf);
      seq += 1;
      broadcastControlEvent({
        type: 'wallpaper.changed',
        seq,
        hasCustom: true,
        url: saved.urlPath,
        updatedAt: saved.updatedAt,
        state: saved.state,
      });
      return {
        url: saved.urlPath,
        updatedAt: saved.updatedAt,
        state: saved.state,
      };
    },
    applyNetworkPolicy: async ({ mode, allowedDomains }) => {
      const status = await applyAndRecordEgressPolicy({
        mode,
        allowedDomains: allowedDomains ?? systemPreferences.network.allowedDomains,
      });
      return status as unknown as Record<string, unknown>;
    },
    getSystemTelemetry: async () => {
      const vmSnap = options.vm ? await options.vm.status().catch(() => null) : null;
      const agentSnap = managedAgentHostRef?.getStatus() ?? null;
      const desktopSnap = desktopBridgeRef?.getDesktopCustomization() ?? null;
      const wsRoot = currentSpaceState.spaceDir || options.workspaceDir || null;
      return {
        system: {
          version: '0.4.0',
          platform: process.platform,
          hostCpuCores,
          hostMemoryGb,
          workspaceDir: wsRoot,
          linkedFolders: currentSpaceState.linkedFolders.map((f) => ({
            hostPath: f.hostPath,
            containerPath: `/projects/${f.mountName}`,
          })),
        },
        runtime: {
          vmRunning: vmSnap?.vmRunning ?? false,
          waylandReady: vmSnap?.waylandReady ?? false,
          dynamicQuota: appliedQuota,
          resources: vmSnap?.resources ?? null,
        },
        network: {
          mode: systemPreferences.network.mode,
          allowedDomains: systemPreferences.network.allowedDomains,
          firewallActive: lastEgressStatus.firewallActive,
        },
        agent: {
          configured: agentSnap?.configured ?? false,
          activeProvider: agentSnap?.config.activeProvider ?? null,
          activeModel: agentSnap?.config.model ?? null,
          externalMcpClients: listRecentClients().map((c) => ({
            name: c.name,
            lastSeenAt: c.lastSeenAt,
          })),
        },
        desktop: {
          widgetsCount: desktopSnap?.widgets.length ?? 0,
        },
      };
    },
  };
  const hi0SystemSettingsTool = createHi0SystemSettingsTool(systemControlDeps);

  let livePlaybackVolume = 1.0;
  let managedAgentHostRef: ReturnType<typeof createManagedAgentHost> | null = null;
  const saveCanvasOutput = async ({
    title,
    content,
    filename,
    sessionId,
  }: {
    title?: string;
    content: string;
    filename?: string;
    sessionId?: string;
  }) => {
    const wsRoot = currentSpaceState.spaceDir || options.workspaceDir;
    const saved = await saveTextDeliverableToOutputs({
      wsRoot,
      extraRoots: getEffectiveSpaceRoots(),
      declaredOutputs,
      title,
      content,
      filename,
      sessionId,
    });
    if (!saved.ok) return null;
    const updatedOutputs = await listOutputsWithOwners(wsRoot);
    broadcastActivityEvent({
      type: 'activity.snapshot',
      entries: activityLog,
      recentOutputs: updatedOutputs,
      recentClients: listRecentClients(),
      liveHierarchies: sessionTracker.getLiveHierarchies(),
      shellRuns: shellRuns.listRuns(),
    });
    const previewUrl =
      wsRoot && saved.relPath.toLowerCase().endsWith('.html')
        ? (workspacePreview.issueFilePreviewUrl(wsRoot, saved.relPath) ?? undefined)
        : undefined;
    return {
      path: saved.path,
      relPath: saved.relPath,
      title: saved.title,
      ...(previewUrl ? { previewUrl } : {}),
    };
  };
  const emitBuiltinAgentCursor = (ev: ReflexPointerActionEvent): void => {
    const cleanSummary = redactSecretText(ev.summary).replace(/\s+/g, ' ').trim().slice(0, 56);
    if (!cleanSummary) return;
    broadcastActivityEvent({
      type: 'activity.highlight',
      actionId: `builtin_cursor_${Date.now()}_${randomUUID().slice(0, 6)}`,
      userId: 'hi0-builtin',
      userDisplayName: 'Hi0',
      userColor: '#3888f0',
      tier: 'T1',
      tool: ev.tool ?? 'ui_pointer',
      summary: cleanSummary,
      highlight: {
        x: ev.x,
        y: ev.y,
        width: ev.width ?? 0,
        height: ev.height ?? 0,
        ...(ev.from ? { from: ev.from } : {}),
        ...(ev.to ? { to: ev.to } : {}),
        space: 'viewport_logical',
        kind: ev.kind,
        windowKey: ev.windowKey,
        durationMs: ev.durationMs ?? 2400,
        ...(ev.sessionId ? { sessionId: ev.sessionId } : {}),
        ...(ev.client ? { client: ev.client } : {}),
        ...(ev.targetId ? { targetId: ev.targetId } : {}),
        ...(ev.refLabel ? { refLabel: ev.refLabel } : {}),
        ...(ev.deltaY !== undefined ? { deltaY: ev.deltaY } : {}),
        ...(ev.keyLabel ? { keyLabel: ev.keyLabel } : {}),
      },
    });
  };
  const hubReflexActuators = createLiveReflexActuators({
    arbiter,
    vm: options.vm,
    hostBrowser: hostBrowserRoutes.getRuntimeBridge(),
    getShadow: () => shadow,
    getUiLanguage: () => systemPreferences.language,
    onPointerAction: emitBuiltinAgentCursor,
  });
  const hubSharedCapabilities = createHubSharedCapabilities({
    dataDir: options.baseDataDir,
    getWorkspaceDir: () => currentSpaceState.spaceDir || options.workspaceDir,
    resolveGeminiCredentials: (sid) =>
      managedAgentHostRef?.resolveLiveVoiceCredentials(sid) ?? null,
    getHostBrowser: () => hostBrowserRoutes.getRuntimeBridge(),
    getShadow: () => shadow,
    reflexActuators: hubReflexActuators,
    publishLiveHtmlArtifact: async ({ artifactId, baseVersion, title, html, sessionId }) => {
      if (!artifactServiceRef) return null;
      const pub = await artifactServiceRef.publish({
        ...(artifactId ? { id: artifactId } : {}),
        ...(typeof baseVersion === 'number' ? { baseVersion } : {}),
        title: title || 'Interactive App',
        html,
        agent: 'hi0-builtin',
        openOnStage: true,
        sessionId,
      });
      return {
        artifactId: pub.artifact.id,
        version: pub.version.n,
        ...(pub.previewUrl ? { previewUrl: pub.previewUrl } : {}),
        title: pub.artifact.title,
      };
    },
    getPlaybackVolume: () => livePlaybackVolume,
    setPlaybackVolume: (volume) => {
      livePlaybackVolume = volume;
    },
    getCurrentTheme: () => currentTheme ?? 'dark',
    synthesizeIntelligentUi: (sid, synthOpts) => {
      if (!managedAgentHostRef) {
        return Promise.reject(new Error('managed_agent_host_unavailable'));
      }
      return managedAgentHostRef.synthesizeIntelligentUi(sid, synthOpts);
    },
    saveCanvasOutput,
    broadcastSpatialDeliverable: (payload) => {
      seq += 1;
      broadcastControlEvent({
        type: 'ui.spatial_deliverable',
        seq,
        ...payload,
      });
    },
    broadcastStageControl: (payload) => {
      if (payload.action === 'clear_deliverables') {
        managedLiveWsRef?.abortSyntheses();
      } else if (payload.action === 'dismiss_deliverable') {
        managedLiveWsRef?.abortSyntheses({
          ...(payload.outputId ? { outputId: payload.outputId } : {}),
          ...(payload.title ? { title: payload.title } : {}),
        });
      }
      seq += 1;
      broadcastControlEvent({
        type: 'ui.stage_control',
        seq,
        action: payload.action,
        ...(payload.outputId ? { outputId: payload.outputId } : {}),
        ...(payload.title ? { title: payload.title } : {}),
        ...(payload.volume !== undefined ? { volume: payload.volume } : {}),
        ...(payload.muted !== undefined ? { muted: payload.muted } : {}),
        ...(payload.source ? { source: payload.source } : {}),
      });
    },
    sendLiveStageControl: (payload, sessionId) =>
      managedLiveWsRef?.sendStageControl(payload, sessionId) ?? 0,
    onTimerFired: (timer) => {
      seq += 1;
      broadcastControlEvent({
        type: 'ui.timer_fired',
        seq,
        timerId: timer.id,
        label: timer.label,
        firedAt: timer.firedAtMs,
        durationSeconds: timer.durationSeconds,
      });
      managedLiveWsRef?.notifyActiveSessions(
        `[Timer Fired] The timer/reminder "${timer.label}" just went off! Briefly announce it to the user right now.`,
      );
    },
    scheduledTasks: (input) =>
      managedAgentHostRef?.executeScheduledTasksTool(input) ?? {
        ok: false,
        error: 'managed_agent_host_unavailable',
      },
    recallHistory: (input) => managedAgentHostRef?.searchHistory?.(input) ?? [],
    rememberPreference: (input) =>
      managedAgentHostRef?.updateUserProfile?.(input) ?? {
        ok: false,
        error: 'user_memory_unavailable',
      },
  });

  const geminiKeyVault = new GeminiKeyVault({
    baseDataDir: options.baseDataDir,
    ...options.geminiKeyVaultOptions,
  });
  const providerSecretVault = new ProviderSecretVault({
    baseDataDir: options.baseDataDir,
    geminiKeyVault,
    ...options.geminiKeyVaultOptions,
  });
  const geminiWarmupPromise = geminiKeyVault.warmupAsync();
  const providerWarmupPromise = providerSecretVault.warmupAsync();

  const ownedEphemeralArtifactStateBaseDir = !options.baseDataDir
    ? join(osTmpdir(), `hi0-artifact-state-${randomBytes(6).toString('hex')}`)
    : null;
  const getHostArtifactStateDir = (): string | undefined => {
    const spaceDir = currentSpaceState.spaceDir || options.workspaceDir;
    if (!spaceDir?.trim()) return undefined;
    const base = options.baseDataDir
      ? resolve(options.baseDataDir)
      : (ownedEphemeralArtifactStateBaseDir ?? join(osTmpdir(), 'hi0-artifact-state-data'));
    return computeHostArtifactStateDir(base, spaceDir);
  };

  const artifactService = new ArtifactService({
    getSpaceDir: () => currentSpaceState.spaceDir || options.workspaceDir,
    getHostArtifactStateDir,
    resolveAllowedSourceFile: (rawPath) => {
      const wsRoot = currentSpaceState.spaceDir || options.workspaceDir;
      if (!wsRoot) return null;
      const normalized = rawPath.replace(/^\/workspace\/?/, '').trim();
      if (!normalized) return null;
      return resolveSafeSpacePath(wsRoot, normalized, getEffectiveSpaceRoots());
    },
    getPreviewOrigin: () => workspacePreview.getOrigin(),
    getTheme: () => currentTheme ?? 'dark',
    inspectOffscreenPageUrl: async (url, inspectOpts) => {
      if (
        !hostBrowserRoutes.isEnabled() ||
        !hostBrowserInstance ||
        typeof hostBrowserInstance.inspectOffscreenPageUrl !== 'function' ||
        !hostBrowserInstance.isAvailable()
      ) {
        return null;
      }
      return hostBrowserInstance.inspectOffscreenPageUrl(url, inspectOpts);
    },
    runSample: async (sampleReq) => {
      if (!managedAgentHostRef) {
        throw new Error('Managed Agent host is unavailable for Artifact AI sampling.');
      }
      return managedAgentHostRef.sampleArtifactText({
        input: sampleReq.input,
        system: sampleReq.system,
        modelTier: sampleReq.modelTier,
        json: sampleReq.json,
        onDelta: (delta) => sampleReq.onDelta(delta),
        signal: sampleReq.signal,
      });
    },
    execInContainer: options.vm?.execShell
      ? async (command, execOpts) => {
          const r = await options.vm!.execShell!(command, {
            cwd: '/workspace',
            timeoutMs: execOpts?.timeoutMs ?? 15_000,
          });
          return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr };
        }
      : undefined,
    openGuestTunnel: (guestPort, timeoutMs) => devPortProxy.openTunnel(guestPort, timeoutMs),
    isContainerOnline: () => Boolean(options.vm && options.vm.getCachedVmRunning?.() !== false),
    epochFence: arbiter,
    onBroadcastSpatialArtifact: (payload) => {
      const isZhUi = systemPreferences.language !== 'en';
      emitBuiltinAgentCursor({
        summary: isZhUi
          ? `生成「${payload.title.slice(0, 22)}」`
          : `Opening "${payload.title.slice(0, 22)}"`,
        tool: 'ui_pointer',
        windowKey: 'stage',
        kind: 'move',
        x: 680,
        y: 220,
        durationMs: 2200,
        ...(payload.sessionId ? { sessionId: payload.sessionId } : {}),
      });
      seq += 1;
      broadcastControlEvent({
        type: 'ui.spatial_deliverable',
        seq,
        ...(payload.sessionId ? { sessionId: payload.sessionId } : {}),
        outputId: `art_${payload.artifactId}`,
        kind: 'html',
        title: payload.title,
        status: 'completed',
        previewUrl: payload.previewUrl,
        artifactId: payload.artifactId,
        artifactVersion: payload.version,
        final: true,
        timestamp: Date.now(),
        source: 'artifact',
      });
    },
  });
  artifactServiceRef = artifactService;

  const artifactAgentTools = createArtifactAgentTools({
    runMcpTool,
    convertResult: convertMcpToolResponseToFxResult,
    getWorkspaceDir: () => currentSpaceState.spaceDir || options.workspaceDir,
  });

  const handleArtifactRoutes = createArtifactHubRouteHandler({
    service: artifactService,
    readJsonBody: (req) => readJsonBody(req),
    sendJson,
    dispatchRefinementToManagedAgent: async ({ artifactId, version, instruction, anchor }) => {
      if (!managedAgentHostRef) {
        return { ok: false, error: 'Managed Agent host is not available.' };
      }
      if (!managedAgentHostRef.getStatus().configured) {
        return { ok: false, error: 'Please configure an AI model provider in Hi0 Settings first.' };
      }
      const artifactMeta = artifactService.store.get(artifactId);
      const linkedSession = artifactMeta?.sessionId
        ? managedAgentHostRef.getSession(artifactMeta.sessionId)
        : null;
      if (linkedSession && linkedSession.desktopClosedAt) {
        managedAgentHostRef.reopenDesktopSession(linkedSession.id);
      }
      const mainSession = managedAgentHostRef.getOrCreateMainSession();
      const session =
        linkedSession ??
        managedAgentHostRef.createSession({
          title: artifactMeta?.title || `Refine Artifact ${artifactId}`,
          sessionKind: 'task',
          parentSessionId: mainSession.id,
        });
      const anchorLines = anchor
        ? [
            anchor.selector ? `- CSS selector: \`${anchor.selector}\`` : '',
            anchor.label ? `- Element label: \`${anchor.label}\`` : '',
            anchor.quote ? `- Selected text: "${anchor.quote}"` : '',
            anchor.x !== undefined && anchor.y !== undefined
              ? `- Region: x=${anchor.x}, y=${anchor.y}, w=${anchor.w ?? 0}, h=${anchor.h ?? 0}`
              : '',
          ]
            .filter(Boolean)
            .join('\n')
        : '';
      const prompt = [
        `The user requested a targeted refinement to Hi0 Artifact \`${artifactId}\` (currently v${version}).`,
        anchorLines ? `Pinned UI target:\n${anchorLines}` : '',
        `User request: ${instruction}`,
        `Steps: 1) Call \`hi0_artifact_read({ id: "${artifactId}", includeSource: true, includeComments: true })\`. 2) Apply focused changes via \`hi0_artifact_publish({ id: "${artifactId}", baseVersion: ${version}, edits: [...] })\` (or full updated HTML/TSX if structural). 3) Verify visually with \`hi0_artifact_check({ id: "${artifactId}", captureScreenshot: true })\`.`,
      ]
        .filter(Boolean)
        .join('\n\n');
      await managedAgentHostRef.submitInput(session.id, prompt);
      return { ok: true, sessionId: session.id, message: 'Refinement dispatched to Hi0 Agent.' };
    },
  });

  const personalAgentService = new PersonalAgentService({
    ...options.personalAgentOptions,
    baseDataDir: options.baseDataDir,
    workspaceDir: options.workspaceDir,
    getHostBrowser: () => hostBrowserInstance,
    resolveActiveSessionId: () => {
      const sessions = managedAgentHostRef?.listSessions(10).sessions ?? [];
      return sessions.find((s) => s.status === 'running')?.id ?? sessions[0]?.id ?? null;
    },
    broadcastControlEvent: (ev) => {
      seq += 1;
      broadcastWebSocketSafely(controlClients, JSON.stringify({ ...ev, seq }), { subsystem: 'hub-server', operation: 'ws.control.broadcast', detail: `event=${ev.type}` });
    },
  });

  const managedAgentHost = createManagedAgentHost({
    baseDataDir: options.baseDataDir, workspaceDir: options.workspaceDir, autoYieldOnAgentTask,
    personalAgentKernel: personalAgentService.kernel,
    arbiter, osUsers, shellRuns, declaredOutputs, activityLog, vm: options.vm,
    getShadow: () => shadow,
    hasLiveHostBrowserTab: () => {
      if (!hostBrowserInstance?.isRunning()) return false;
      const status = hostBrowserInstance.getStatus();
      if (status.tabCount <= 0) return false;
      if (typeof hostBrowserInstance.getActiveTabUrl === 'function') {
        const activeUrl = hostBrowserInstance.getActiveTabUrl();
        if (typeof activeUrl !== 'string') return false;
        const trimmed = activeUrl.trim();
        if (!trimmed) return false;
        try {
          const parsed = new URL(trimmed);
          if (
            (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
            parsed.hostname.length === 0
          ) {
            return false;
          }
          const newTabUrl = workspacePreview.getNewTabUrl();
          if (newTabUrl) {
            const parsedNewTab = new URL(newTabUrl);
            if (parsed.origin === parsedNewTab.origin && parsed.pathname === parsedNewTab.pathname) {
              return false;
            }
          }
          return true;
        } catch {
          return false;
        }
      }
      return true;
    },
    getUiLanguage: () => systemPreferences.language,
    tryLaunchHostBrowser: (app, args) =>
      hostBrowserRoutes.isEnabled()
        ? hostBrowserRoutes.tryLaunchApp(app, args)
        : Promise.resolve(null),
    verifyHtmlDeliverableOffscreen: async (wsRoot, relPath) => {
      if (
        !hostBrowserRoutes.isEnabled() ||
        !hostBrowserInstance ||
        typeof hostBrowserInstance.verifyOffscreenPageUrl !== 'function' ||
        !hostBrowserInstance.isAvailable()
      ) {
        return null;
      }
      const previewUrl = workspacePreview.issueFilePreviewUrl(wsRoot, relPath);
      if (!previewUrl) return null;
      return hostBrowserInstance.verifyOffscreenPageUrl(previewUrl, { timeoutMs: 950 });
    },
    getSessionTracker: () => sessionTracker,
    getCurrentSpaceState: () => currentSpaceState, getEffectiveSpaceRoots, listOutputsWithOwners,
    outputOwners,
    recordMcpClient, getLastHumanClientId, setLastHumanClientId, settleExternalAgentIdle, runMcpTool,
    nextSeq: () => { seq += 1; return seq; }, makeStateEvent, broadcastControlEvent, broadcastActivityEvent,
    hasActivitySubscribers: () => activityClients.size > 0,
    issueFilePreviewUrl: (spaceDir, relPath) => workspacePreview.issueFilePreviewUrl(spaceDir, relPath),
    broadcastSpatialDeliverable: (payload) => {
      seq += 1;
      broadcastControlEvent({
        type: 'ui.spatial_deliverable',
        seq,
        ...payload,
      });
    },
    listArtifacts: () =>
      artifactService.list().map((a) => ({
        id: a.id,
        title: a.title,
        sessionId: a.sessionId,
        latestVersion: artifactService.store.getLatestVersion(a)?.n ?? 1,
        publicUrl: artifactService.publicShare.getState(a.id)?.url ?? null,
        updatedAt: a.updatedAt,
      })),
    listRecentMcpClients: () => {
      const usersById = new Map(osUsers.list().map((u) => [u.id, u]));
      return listRecentClients().map((c) => {
        const u = usersById.get(c.name);
        return {
          client: c.name,
          userId: u?.id,
          displayName: u?.displayName ?? c.name,
          color: u?.color,
          lastSeenAt: c.lastSeenAt,
        };
      });
    },
    onTaskDesktopCompleted: (info) => {
      const slotLabel = info.desktopSlot ? `桌面 ${info.desktopSlot}` : '后台桌面';
      const artifactNote = info.artifactTitle
        ? `，已交付作品「${info.artifactTitle}」`
        : '';
      managedLiveWsRef?.notifyActiveSessions(
        `[Task Desktop Completed] ${slotLabel}「${info.title}」已完成${artifactNote}。请用极简的一句话主动向用户汇报完成情况，不要长篇大论，不要切换用户当前正在看的桌面。`,
      );
    },
    backend: options.managedAgentBackend, defaultBackendHooks: options.managedAgentHooks,
    fetchImpl: proxyFetch,
    secretStore: providerSecretVault.toProviderSecretStore(),
    ensureVaultReady: () => providerSecretVault.ensureLoadedAsync(),
    sharedCapabilities: hubSharedCapabilities.registry,
    extraTools: [...connectorSubsystem.agentTools, hi0SystemSettingsTool, ...artifactAgentTools],
  });
  let closePromise: Promise<void> | null = null;
  managedAgentHostRef = managedAgentHost;
  desktopBridgeRef = managedAgentHost;
  connectorSubsystem.bindManagedAgentHost(managedAgentHost);
  void Promise.all([geminiWarmupPromise, providerWarmupPromise])
    .then(() => {
      if (closePromise) return;
      if (!providerSecretVault.isLoaded()) return;
      seedProviderVaultFromLegacyAgentConfig(options.baseDataDir, providerSecretVault, managedAgentHost);
      managedAgentHost.migrateLegacyPlaintextSecrets();
    })
    .catch((err) => {
      console.warn(
        '[wland-hub] Post-warmup legacy secret migration failed:',
        err instanceof Error ? err.message : String(err),
      );
    });
  const managedAgentRoutes = createManagedAgentRouteController({
    host: managedAgentHost,
    readJsonBody: (req) => readJsonBody(req),
    sendJson,
    sseHeartbeatMs: options.managedSseHeartbeatMs,
    ensureVaultReady: () => providerSecretVault.ensureLoadedAsync(),
    prewarmLiveSession: async (prewarmOpts) =>
      managedLiveWsRef
        ? managedLiveWsRef.prewarmLiveSession(prewarmOpts)
        : { ok: true, warmed: false, interactionPrecreated: false },
  });
  const geminiKeyRoutes = createGeminiKeyRouteController({
    vault: geminiKeyVault,
    host: managedAgentHost,
    readJsonBody: (req) => readJsonBody(req),
    sendJson,
    fetchImpl: options.geminiFetchImpl ?? proxyFetch,
  });
  const connectorRoutes = createConnectorRouteController({
    connectors: connectorSubsystem, getHubHttpOrigin: () => `http://${host}:${actualPort ?? port}`,
    isTrustedHubSession: (req, url) => hasValidHubSession(req, url), readJsonBody: (req) => readJsonBody(req), sendJson,
  });
  const personalAgentRoutes = createPersonalAgentRouteController({
    service: personalAgentService, isTrustedHubSession: (req, url) => hasValidHubSession(req, url),
    readJsonBody: (req) => readJsonBody(req), sendJson,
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
    pathname === '/api/mcp/prompts/get';

  const devPortGate = createDevPortProxyGate({
    sessionToken,
    devPortAuthToken,
    hasValidHubSession,
    validateViewerToken: (tok) => Boolean(mcpViewerGrants.validate(tok)),
    isAuthorizedOAuthCallbackRewrite: (req, parsed) =>
      devPortProxy.isAuthorizedOAuthCallbackRewrite(req, parsed),
    handlePortlessHttp: (req, res, parsed, authCtx) =>
      devPortProxy.handlePortlessHttp(req, res, parsed, authCtx),
    handlePortlessUpgrade: (req, socket, head, parsed, authCtx) =>
      devPortProxy.handlePortlessUpgrade(req, socket, head, parsed, authCtx),
    sendJson,
  });

  const handleHttpRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const activePort = actualPort ?? port;
    if (await devPortGate.tryHandleHttp(req, res, activePort)) {
      return;
    }

    if (!isAllowedHost(req.headers.host, activePort, extraAllowedHosts)) {
      sendJson(res, 403, { ok: false, error: 'Forbidden host or origin' });
      return;
    }

    if (!isAllowedOrigin(req.headers.origin, activePort, extraAllowedOrigins)) {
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

    // Public unauthenticated readiness/health probes (zero secrets, zero subprocess/network I/O)
    if (req.method === 'GET' && url.pathname === '/api/health') {
      const degradedSubsystems = getDegradedSubsystems();
      sendJson(res, 200, {
        ok: true,
        degraded: degradedSubsystems.length > 0,
        degradedSubsystems,
        authRequired: true,
        appVersion: process.env.HI0_APP_VERSION || '0.4.0',
        spaceInitialized: Boolean(currentSpaceState.initialized),
        control: arbiter.getSnapshot(),
        vmWaylandReady:
          (options.vm?.peekCachedStatus
            ? options.vm.peekCachedStatus()
            : options.vm?.getCachedStatus?.())?.waylandReady ?? false,
        ...(options.bootstrap ? { bootstrap: options.bootstrap.getSnapshot() } : {}),
      });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/status') {
      const hostPlatform = getHostPlatform();
      const defaultRuntime: VmRuntimeKind =
        hostPlatform === 'win32' ? 'wsl2' : hostPlatform === 'darwin' ? 'apple-container' : 'docker';
      const [vm] = await Promise.all([
        options.vm
          ? options.vm.status()
          : Promise.resolve({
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
            }),
        providerSecretVault.ensureLoadedAsync(),
      ]);
      if (options.bootstrap && options.vm) {
        options.bootstrap.reconcileVmStatus?.(vm);
      }
      if (options.vm) {
        pushVmReadiness(vm);
      }
      const hbEnabled = hostBrowserRoutes.isEnabled();
      const hbStatus = hostBrowserInstance?.getStatus() ?? null;
      const hbRunning = hbEnabled && Boolean(hbStatus?.running);
      const hbUnavailableReason = hbEnabled
        ? hbStatus?.unavailableReason
        : hostBrowserRoutes.getUnavailableReason();
      const hbTabActive = hbRunning && (hbStatus?.tabCount ?? 0) > 0;
      const syncedVm = (() => {
        if (!Array.isArray(vm.apps)) return vm;
        const hasChromiumEntry = vm.apps.some((app) => app.id === 'chromium');
        if (hasChromiumEntry) {
          return hbTabActive
            ? {
                ...vm,
                apps: vm.apps.map((app) =>
                  app.id === 'chromium' ? { ...app, running: true } : app,
                ),
              }
            : vm;
        }
        if (hbEnabled && vm.apps.length > 0) {
          return {
            ...vm,
            apps: [
              {
                id: 'chromium',
                title: 'Chromium',
                kind: 'builtin' as const,
                category: 'utility',
                installed: true,
                preinstalled: true,
                running: hbTabActive,
                pid: null,
                pinnedInDock: true,
                wmAppIds: ['chromium'],
              },
              ...vm.apps,
            ],
          };
        }
        return vm;
      })();
      const degradedSubsystems = getDegradedSubsystems();
      const agentConfigured = Boolean(
        managedAgentHostRef?.isConfigured() ||
          osUsers.list().some((u) => u.role === 'agent' && u.enabled) ||
          recentMcpClients.size > 0,
      );
      sendJson(res, 200, {
        ok: true,
        degraded: degradedSubsystems.length > 0,
        degradedSubsystems,
        authRequired: true,
        appVersion: process.env.HI0_APP_VERSION || '0.4.0',
        spaceInitialized: Boolean(currentSpaceState.initialized),
        onboardingCompleted: Boolean(currentSpaceState.voiceBootstrapCompletedAt),
        agentConfigured,
        hostPlatform,
        hostArch: process.arch,
        previewOrigin: workspacePreview.getOrigin(),
        browserNewTabUrl: workspacePreview.getNewTabUrl(),
        hostBrowser: {
          available: hbEnabled,
          running: hbRunning,
          ...(hbUnavailableReason ? { unavailableReason: hbUnavailableReason } : {}),
        },
        control: arbiter.getSnapshot(),
        waitingExternalTakeover: hasWaitingExternalTakeover(),
        externalTakeoverDeadlineAt: getExternalTakeoverDeadlineAt(),
        vm: syncedVm,
        ...(options.bootstrap ? { bootstrap: options.bootstrap.getSnapshot() } : {}),
      });
      return;
    }

    // Streamable HTTP `/mcp` and unified REST `/api/mcp/call` enforce per-client Bearer token
    // or trusted Hub session auth inside `mcpHttpRoutes`.
    if (await mcpHttpRoutes.handleRequest(req, res, url)) {
      return;
    }

    // GitHub App Manifest browser GET callback validates single-use cryptographic `state`
    // (cross-site top-level 302 redirects from github.com omit `SameSite=Strict` cookies).
    if (await connectorRoutes.handleBrowserRedirectFlow(req, res, url)) {
      return;
    }

    // Hub Session Auth gate for ALL remaining `/api/*` endpoints
    const hubAuth = authenticateHubRequest(req, url);
    if (url.pathname.startsWith('/api/')) {
      if (isStdioBridgeMcpRoute(url.pathname)) {
        const bearerToken = extractBearerToken(req, url);
        const tokenUser = bearerToken ? osUsers.resolveByToken(bearerToken) : null;
        const hasMcpBridgeAuth =
          hubAuth?.kind === 'session' || Boolean(tokenUser && tokenUser.enabled);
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
          if (!isAllowedViewerApiRoute(methodUpper, url.pathname, hubAuth.canControl)) {
            const allowedWithControl = isAllowedViewerApiRoute(methodUpper, url.pathname, true);
            sendJson(res, 403, {
              ok: false,
              code: allowedWithControl ? 'FORBIDDEN' : 'SESSION_AUTH_REQUIRED',
              error: allowedWithControl
                ? 'Read-only MCP viewer cannot perform mutating operations'
                : 'Full Hub session authentication is required for this endpoint',
            });
            return;
          }
        }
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
        runtimeImageFormat: runtimeEngine === 'wsl2' ? 'wsl-vhdx' : 'oci',
        guestArch: vmStatus?.guestArch ?? getDefaultGuestArch(),
        needsReboot: false,
        containerCliInstalled: vmStatus ? true : null,
        imagePresent: vmStatus?.vmRunning ? true : null,
        bundledImageAvailable: false,
        sourceKind: vmStatus?.vmRunning ? 'local' : null,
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
          (mHost === 'dl.hi0.dev' ||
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
        .catch((err) => {
          console.error('[hi0-hub] Unexpected runtime bootstrap rejection:', err);
        });
      // Warm up pinned Chrome for Testing in parallel with container image bootstrap
      void options.cftInstaller?.ensureInstalled().catch(() => null);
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
        const customIcon = desktopSubsystem.desktopTheme.resolveCustomIcon(appId);
        const resolved =
          customIcon ??
          (await iconStore.resolveIcon(entry, options.vm?.readAppIcon ? (id) => options.vm!.readAppIcon!(id) : undefined));
        if (!resolved) {
          res.writeHead(204, { 'Cache-Control': 'public, max-age=300' });
          res.end();
          return;
        }
        res.writeHead(200, {
          'Content-Type': resolved.contentType,
          'Content-Length': String(resolved.data.byteLength),
          'Cache-Control': customIcon ? 'no-cache' : 'public, max-age=86400',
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
      // Zero external hostname leak: never contact icons.duckduckgo.com or any third-party favicon proxy.
      res.writeHead(204, { 'Cache-Control': 'no-store' });
      res.end();
      return;
    }

    if (await hostBrowserRoutes.handleHttp(req, res, url)) {
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/apps/launch') {
      try {
        const body = await readJsonBody(req);
        const app = typeof body.app === 'string' ? body.app.trim() : typeof body.appId === 'string' ? body.appId.trim() : '';
        if (!app) {
          sendJson(res, 400, { ok: false, error: 'app is required' });
          return;
        }
        const rawArgs = Array.isArray(body.args) ? body.args.map(String) : undefined;
        const args = app.toLowerCase() === 'thunar' && (!rawArgs || rawArgs.length === 0) ? ['/workspace'] : rawArgs;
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


    if (req.method === 'POST' && url.pathname === '/api/apps/uninstall') {
      if (!options.vm) {
        sendJson(res, 501, { ok: false, error: 'VM driver not configured' });
        return;
      }
      try {
        const body = (await readJsonBody(req).catch(() => ({}))) as Record<string, unknown>;
        const appId =
          typeof body.app === 'string' && body.app.trim()
            ? body.app.trim()
            : typeof body.appId === 'string' && body.appId.trim()
              ? body.appId.trim()
              : typeof body.id === 'string' && body.id.trim()
                ? body.id.trim()
                : (url.searchParams.get('id')?.trim() ?? '');
        if (!appId) {
          sendJson(res, 400, { ok: false, error: 'app is required' });
          return;
        }
        const resUninstall = options.vm.uninstallApp
          ? await options.vm.uninstallApp(appId)
          : { ok: false, error: 'App uninstall unavailable' };
        if (!resUninstall.ok) {
          sendJson(res, 400, { ok: false, error: resUninstall.error ?? 'Failed to uninstall app' });
          return;
        }
        cachedAppsSnapshot = null;
        iconStore.invalidate(appId);
        const vmStatus = await options.vm.status().catch(() => null);
        const apps = vmStatus?.apps ?? resUninstall.apps ?? [];
        sendJson(res, 200, { ok: true, appId, apps });
      } catch (err) {
        sendJson(res, 500, { ok: false, error: (err as Error).message });
      }
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/session/restart') {
      if (!options.vm) {
        sendJson(res, 501, { ok: false, error: 'VM driver not configured' });
        return;
      }
      try {
        options.bootstrap?.setVmReconfiguring?.(true);
        const vm = options.vm.restart
          ? await options.vm.restart()
          : await options.vm.reset();
        cachedAppsSnapshot = null;
        iconStore.clear();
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

    if (req.method === 'POST' && url.pathname === '/api/session/reset') {
      if (!options.vm) {
        sendJson(res, 501, { ok: false, error: 'VM driver not configured' });
        return;
      }
      try {
        options.bootstrap?.setVmReconfiguring?.(true);
        const vm = await options.vm.reset();
        cachedAppsSnapshot = null;
        iconStore.clear();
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

    if (req.method === 'POST' && url.pathname === '/api/session/pause') {
      if (!options.vm?.pause) {
        sendJson(res, 501, { ok: false, error: 'VM pause is not supported by this runtime' });
        return;
      }
      try {
        options.bootstrap?.setVmReconfiguring?.(true);
        shellRuns.cancelAllRunning();
        codeModeDispatcher?.reset();
        const vm = await options.vm.pause();
        cachedAppsSnapshot = null;
        sendJson(res, 200, { ok: true, vm, control: arbiter.getSnapshot() });
      } catch (err) {
        const status = err instanceof VmLifecycleError ? err.statusCode : 500;
        const code = err instanceof VmLifecycleError ? err.code : undefined;
        sendJson(res, status, {
          ok: false,
          ...(code ? { code } : {}),
          error: (err as Error).message,
        });
      } finally {
        options.bootstrap?.setVmReconfiguring?.(false);
      }
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/session/resume') {
      if (!options.vm?.resume) {
        sendJson(res, 501, { ok: false, error: 'VM resume is not supported by this runtime' });
        return;
      }
      try {
        options.bootstrap?.setVmReconfiguring?.(true);
        const vm = await options.vm.resume();
        cachedAppsSnapshot = null;
        iconStore.clear();
        appliedQuota = { ...systemPreferences.resourceQuota };
        healGuestRelaysAfterVmRestart();
        sendJson(res, 200, { ok: true, vm, control: arbiter.getSnapshot() });
      } catch (err) {
        const status = err instanceof VmLifecycleError ? err.statusCode : 500;
        const code = err instanceof VmLifecycleError ? err.code : undefined;
        sendJson(res, status, {
          ok: false,
          ...(code ? { code } : {}),
          error: (err as Error).message,
        });
      } finally {
        options.bootstrap?.setVmReconfiguring?.(false);
      }
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/session/snapshots') {
      if (!options.vm?.listSnapshots) {
        sendJson(res, 501, { ok: false, error: 'VM snapshots are not supported by this runtime' });
        return;
      }
      try {
        const snapshots = await options.vm.listSnapshots();
        const limits = options.vm.getSnapshotLimits
          ? await options.vm.getSnapshotLimits()
          : {
              count: snapshots.length,
              maxCount: 10,
              totalBytes: snapshots.reduce((sum, s) => sum + s.sizeBytes, 0),
              maxTotalBytes: 10 * 1024 * 1024 * 1024,
              localMode: Boolean(options.vm.localMode),
            };
        sendJson(res, 200, { ok: true, snapshots, limits });
      } catch (err) {
        const status = err instanceof VmLifecycleError ? err.statusCode : 500;
        const code = err instanceof VmLifecycleError ? err.code : undefined;
        sendJson(res, status, {
          ok: false,
          ...(code ? { code } : {}),
          error: (err as Error).message,
        });
      }
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/session/snapshots') {
      if (!options.vm?.createSnapshot) {
        sendJson(res, 501, { ok: false, error: 'VM snapshots are not supported by this runtime' });
        return;
      }
      try {
        const body = await readJsonBody(req);
        const name = typeof body.name === 'string' ? body.name : '';
        const includeWorkspace = Boolean(body.includeWorkspace);
        options.bootstrap?.setVmReconfiguring?.(true);
        const snapshot = await options.vm.createSnapshot({ name, includeWorkspace });
        const snapshots = options.vm.listSnapshots ? await options.vm.listSnapshots() : [snapshot];
        const limits = options.vm.getSnapshotLimits ? await options.vm.getSnapshotLimits() : undefined;
        sendJson(res, 201, {
          ok: true,
          snapshot,
          snapshots,
          ...(limits ? { limits } : {}),
        });
      } catch (err) {
        const status =
          err instanceof VmLifecycleError
            ? err.statusCode
            : typeof (err as { statusCode?: unknown })?.statusCode === 'number'
              ? (err as { statusCode: number }).statusCode
              : 500;
        const code = err instanceof VmLifecycleError ? err.code : undefined;
        sendJson(res, status, {
          ok: false,
          ...(code ? { code } : {}),
          error: (err as Error).message,
        });
      } finally {
        options.bootstrap?.setVmReconfiguring?.(false);
      }
      return;
    }

    const snapshotRestoreMatch =
      req.method === 'POST' ? /^\/api\/session\/snapshots\/([^/]+)\/restore$/.exec(url.pathname) : null;
    if (snapshotRestoreMatch) {
      if (!options.vm?.restoreSnapshot) {
        sendJson(res, 501, { ok: false, error: 'VM snapshots are not supported by this runtime' });
        return;
      }
      let snapshotId = '';
      try {
        snapshotId = decodeURIComponent(snapshotRestoreMatch[1]!);
      } catch {
        sendJson(res, 400, { ok: false, code: 'INVALID_SNAPSHOT_ID', error: 'Invalid snapshot identifier' });
        return;
      }
      try {
        options.bootstrap?.setVmReconfiguring?.(true);
        const vm = await options.vm.restoreSnapshot(snapshotId);
        cachedAppsSnapshot = null;
        iconStore.clear();
        appliedQuota = { ...systemPreferences.resourceQuota };
        healGuestRelaysAfterVmRestart();
        sendJson(res, 200, {
          ok: true,
          restoredSnapshotId: snapshotId,
          vm,
          control: arbiter.getSnapshot(),
        });
      } catch (err) {
        const status = err instanceof VmLifecycleError ? err.statusCode : 500;
        const code = err instanceof VmLifecycleError ? err.code : undefined;
        sendJson(res, status, {
          ok: false,
          ...(code ? { code } : {}),
          error: (err as Error).message,
        });
      } finally {
        options.bootstrap?.setVmReconfiguring?.(false);
      }
      return;
    }

    const snapshotDeleteMatch =
      req.method === 'DELETE' ? /^\/api\/session\/snapshots\/([^/]+)$/.exec(url.pathname) : null;
    if (snapshotDeleteMatch) {
      if (!options.vm?.deleteSnapshot) {
        sendJson(res, 501, { ok: false, error: 'VM snapshots are not supported by this runtime' });
        return;
      }
      let snapshotId = '';
      try {
        snapshotId = decodeURIComponent(snapshotDeleteMatch[1]!);
      } catch {
        sendJson(res, 400, { ok: false, code: 'INVALID_SNAPSHOT_ID', error: 'Invalid snapshot identifier' });
        return;
      }
      try {
        const result = await options.vm.deleteSnapshot(snapshotId);
        const snapshots = options.vm.listSnapshots ? await options.vm.listSnapshots() : [];
        const limits = options.vm.getSnapshotLimits ? await options.vm.getSnapshotLimits() : undefined;
        sendJson(res, 200, {
          ok: true,
          ...result,
          snapshots,
          ...(limits ? { limits } : {}),
        });
      } catch (err) {
        const status = err instanceof VmLifecycleError ? err.statusCode : 500;
        const code = err instanceof VmLifecycleError ? err.code : undefined;
        sendJson(res, status, {
          ok: false,
          ...(code ? { code } : {}),
          error: (err as Error).message,
        });
      }
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/mcp/tools') {
      sendJson(res, 200, { ok: true, mode: 'code', tools: activeMcpToolDefinitions });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/mcp/resources') {
      const catalog = buildMcpResourcesCatalog({
        appResourceDescriptors: buildMcpAppResourceDescriptors(
          getMcpAppHttpOrigin(),
          getMcpAppExtraFrameOrigins(),
        ),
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
        const appRes = await readHi0McpAppResourceByUriAsync(
          uri,
          getMcpAppHttpOrigin(),
          getMcpAppExtraFrameOrigins(),
        );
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
      const vmSt = options.vm
        ? (options.vm.getCachedStatus?.() ??
            options.vm.peekCachedStatus?.() ??
            (await options.vm.status().catch(() => null)))
        : null;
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
        spaceDir: currentSpaceState.spaceDir || options.workspaceDir || undefined,
        linkedFolders: currentSpaceState.linkedFolders,
        userId: resolvedUser?.id ?? userId,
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

    // Second-OS Portless Dev Server Sharing APIs
    if (req.method === 'GET' && url.pathname === '/api/dev-ports') {
      const ports = await devPortProxy.listSharedPorts();
      sendJson(res, 200, {
        ok: true,
        hubPort: actualPort ?? port,
        ports,
        aliases: devPortProxy.listAliases(),
        oauthCallbacks: devPortProxy.listOAuthCallbacks(),
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/dev-ports/oauth-callback') {
      const body = (await readJsonBody(req).catch(() => ({}))) as Record<string, unknown>;
      const targetPort = Number(body.port);
      const ttlSeconds = typeof body.ttlSeconds === 'number' ? body.ttlSeconds : 300;
      const outcome = devPortProxy.allowOAuthCallback(targetPort, ttlSeconds * 1000);
      sendJson(res, outcome.ok ? 200 : 400, outcome);
      return;
    }

    if (req.method === 'DELETE' && url.pathname === '/api/dev-ports/oauth-callback') {
      const targetPort = Number(url.searchParams.get('port'));
      const revoked = Number.isInteger(targetPort)
        ? devPortProxy.revokeOAuthCallback(targetPort)
        : false;
      sendJson(res, 200, { ok: true, port: targetPort, revoked });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/dev-ports/alias') {
      const body = (await readJsonBody(req).catch(() => ({}))) as Record<string, unknown>;
      const name = typeof body.name === 'string' ? body.name : '';
      const targetPort = Number(body.port);
      const outcome = devPortProxy.setAlias(name, targetPort);
      sendJson(res, outcome.ok ? 200 : 400, {
        ...outcome,
        ...(outcome.ok && outcome.alias
          ? { portlessUrl: formatDevPortUrl(outcome.alias, actualPort ?? port) }
          : {}),
      });
      return;
    }

    if (req.method === 'DELETE' && url.pathname === '/api/dev-ports/alias') {
      const name = (url.searchParams.get('name') ?? '').trim();
      const removed = devPortProxy.removeAlias(name);
      sendJson(res, 200, { ok: true, removed });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/mcp/connect-info') {
      const hubBase = `http://${host}:${actualPort ?? port}`;
      const stdioScript = resolveStdioScriptPath();
      const resourceCatalog = buildMcpResourcesCatalog();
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
      const clients = await syncOsUsersWithHostMcpClients();
      sendJson(res, 200, {
        ok: true,
        clients,
        users: osUsers.list(),
      });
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
        const body = await readJsonBody(req);
        const user = osUsers.resolveOrCreate(clientId, 'mcp-host');
        const registry = getHostMcpRegistry();
        if (body.previewOnly === true) {
          sendJson(res, 200, { ok: true, preview: registry.previewDiff(clientId as HostMcpClientId, { operation: 'install', token: user.token }) });
          return;
        }
        const installed = registry.install(clientId as HostMcpClientId, {
          token: user.token,
          confirmWrite: body.confirmWrite === true,
          ...(typeof body.approvedDiffHash === 'string' ? { approvedDiffHash: body.approvedDiffHash } : {}),
        });
        if (systemPreferences.externalAgentAccess === false) {
          saveSystemPreferences({ ...systemPreferences, externalAgentAccess: true });
        }
        registry.invalidateCache(clientId as HostMcpClientId);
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
          user: toPublicOsUser(user),
          skillsInstalled,
          clients: await registry.listClientsAsync(),
          users: osUsers.list(),
        });
      } catch (err) {
        if (err instanceof HostMcpWriteConfirmationError) {
          sendJson(res, err.statusCode, { ok: false, code: err.code, error: err.message, diffPreview: err.diffPreview });
          return;
        }
        sendJson(res, 500, { ok: false, error: (err as Error).message });
      }
      return;
    }

    const mcpClientManualConfigMatch = url.pathname.match(/^\/api\/mcp\/clients\/([^/]+)\/manual-config$/);
    if (req.method === 'POST' && mcpClientManualConfigMatch) {
      const clientId = decodeURIComponent(mcpClientManualConfigMatch[1]);
      if (!isHostMcpClientId(clientId)) {
        sendJson(res, 400, { ok: false, error: `Unsupported host MCP client: ${clientId}` });
        return;
      }
      try {
        const user = osUsers.resolveOrCreate(clientId, 'mcp-host');
        const registry = getHostMcpRegistry();
        const client = registry.getClient(clientId as HostMcpClientId);
        sendJson(res, 200, {
          ok: true,
          client,
          user: toPublicOsUser(user),
          manualCommand: client?.manualCommand ?? '',
          endpoint: client?.endpoint ?? '',
          configPath: client?.configPath ?? '',
          clients: await registry.listClientsAsync(),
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
            spawnDetachedSafely(
              exePath,
              [],
              {
                detached: true,
                stdio: 'ignore',
                windowsHide: false,
              },
              {
                subsystem: 'hub-server',
                operation: 'mcp-client-open.exe',
                detail: `clientId=${clientId}`,
              },
            );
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
              spawnDetachedSafely(
                'explorer.exe',
                [`shell:AppsFolder\\${pfn}!App`],
                {
                  detached: true,
                  stdio: 'ignore',
                  windowsHide: true,
                },
                {
                  subsystem: 'hub-server',
                  operation: 'mcp-client-open.store-app',
                  detail: `clientId=${clientId}`,
                },
              );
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
      const configWritten = builtinClient ? Boolean(builtinClient.configured ?? builtinClient.connected) : true;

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

      const externalAccessEnabled = systemPreferences.externalAgentAccess !== false;
      const ok = externalAccessEnabled && userReady && configWritten && mcpReachable;
      const liveHandshake = Boolean(user?.lastSeenAt);
      sendJson(res, 200, {
        ok,
        externalAccessEnabled,
        userReady,
        configWritten,
        mcpReachable,
        liveHandshake,
        lastSeenAt: user?.lastSeenAt ?? null,
        latencyMs,
        toolCount: activeMcpToolDefinitions.length,
        homeDir: '/workspace',
        configPath: builtinClient?.configPath ?? null,
        endpoint: builtinClient?.endpoint ?? `${hubBase}/mcp?user=${encodeURIComponent(rawId)}`,
        ...(ok
          ? {}
          : {
              error: !externalAccessEnabled
                ? 'External Agent Access is disabled in Hi0 Computer Settings'
                : !userReady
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
        const removed = registry.uninstall(clientId as HostMcpClientId, { confirmWrite: true });
        registry.invalidateCache(clientId as HostMcpClientId);
        const existingUser = osUsers.get(clientId);
        if (existingUser && existingUser.role === 'agent') {
          osUsers.remove(clientId);
        }
        sendJson(res, 200, {
          ok: true,
          client: removed.client,
          clients: await registry.listClientsAsync(),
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
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/users') {
      try {
        const body = await readJsonBody(req);
        const autoName = body.autoName === true;
        const displayName =
          typeof body.displayName === 'string' && body.displayName.trim()
            ? body.displayName.trim()
            : typeof body.name === 'string'
              ? body.name.trim()
              : '';
        let id = typeof body.id === 'string' ? body.id.trim() : undefined;
        let autoNamePending = false;
        if (!displayName && !id) {
          if (!autoName) {
            sendJson(res, 400, { ok: false, error: 'Missing displayName or id' });
            return;
          }
          do {
            id = `agent_${randomBytes(4).toString('hex')}`;
          } while (osUsers.get(id));
          autoNamePending = true;
        }
        const normalizedTarget = normalizeUserIdentity(id || displayName);
        if (isReservedSystemUserId(normalizedTarget.id) || isReservedSystemUserId(id || displayName)) {
          sendJson(res, 403, { ok: false, error: 'Cannot create or overwrite reserved system user' });
          return;
        }
        const alreadyExisted = Boolean(osUsers.get(normalizedTarget.id));
        const perms =
          body.permissions && typeof body.permissions === 'object' && !Array.isArray(body.permissions)
            ? (body.permissions as Record<string, unknown>)
            : undefined;
        const trustLevel: OsUserTrustLevel | undefined =
          body.trustLevel === 'collaborator' || body.trustLevel === 'readonly'
            ? body.trustLevel
            : undefined;
        const readonly = typeof body.readonly === 'boolean' ? body.readonly : undefined;
        const user = osUsers.create({
          id,
          displayName: displayName || (autoNamePending ? 'New Agent' : id || 'Agent'),
          source: 'manual',
          ...(autoNamePending ? { autoNamePending: true } : {}),
          ...(typeof body.color === 'string' ? { color: body.color } : {}),
          ...(readonly !== undefined ? { readonly } : {}),
          ...(trustLevel ? { trustLevel } : {}),
          ...(perms
            ? {
                permissions: {
                  ...(typeof perms.desktopControl === 'boolean'
                    ? { desktopControl: perms.desktopControl }
                    : {}),
                  ...(typeof perms.shellExec === 'boolean' ? { shellExec: perms.shellExec } : {}),
                },
              }
            : {}),
        });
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
      let syncedClientConfig = false;
      const registry = getHostMcpRegistry();
      if (isHostMcpClientId(targetId)) {
        try {
          syncedClientConfig = registry.syncClientTokenIfLocal(targetId, rotated.token, { confirmWrite: true });
        } catch {
          // Non-fatal if client config file is read-only; listClientsAsync() will flag needsUpgrade
        }
        registry.invalidateCache(targetId);
      }
      sendJson(res, 200, {
        ok: true,
        user: rotated.user,
        token: rotated.token,
        syncedClientConfig,
        clients: await registry.listClientsAsync(),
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
          body.trustLevel === 'collaborator' || body.trustLevel === 'readonly'
            ? body.trustLevel
            : undefined;
        const updated = osUsers.update(targetId, {
          ...(typeof body.displayName === 'string'
            ? { displayName: body.displayName }
            : typeof body.name === 'string'
              ? { displayName: body.name }
              : {}),
          ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
          ...(typeof body.readonly === 'boolean' ? { readonly: body.readonly } : {}),
          ...(typeof body.color === 'string' ? { color: body.color } : {}),
          ...(trustLevel ? { trustLevel } : {}),
          ...(perms
            ? {
                permissions: {
                  ...(typeof perms.desktopControl === 'boolean'
                    ? { desktopControl: perms.desktopControl }
                    : {}),
                  ...(typeof perms.shellExec === 'boolean' ? { shellExec: perms.shellExec } : {}),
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
        recentOutputs: await listOutputsWithOwners(wsRoot),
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
        recentOutputs: await listOutputsWithOwners(wsRoot),
        recentClients: listRecentClients(),
        liveHierarchies: sessionTracker.getLiveHierarchies(),
        shellRuns: shellRuns.listRuns(),
      });
      sendJson(res, 200, { ok: true });
      return;
    }

    if (
      (req.method === 'GET' || req.method === 'HEAD' || req.method === 'POST') &&
      url.pathname === '/api/clipboard'
    ) {
      const isHead = req.method === 'HEAD';
      const sendClipboardJson = (
        status: number,
        payload: unknown,
        extraHeaders?: Record<string, string>,
      ): void => {
        const body = JSON.stringify(payload);
        res.writeHead(status, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(body),
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          ...extraHeaders,
        });
        res.end(isHead ? undefined : body);
      };
      const sendClipboardNotModified = (etag?: string, sha256?: string): void => {
        const headers: Record<string, string> = {
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        };
        if (etag) headers.ETag = etag;
        if (sha256) headers['X-Hi0-Clipboard-Sha256'] = sha256;
        res.writeHead(304, headers);
        res.end();
      };
      const formatClipboardEtag = (
        mimeType: 'image/png' | 'text/plain',
        sha256: string,
      ): string => `"${mimeType}:${sha256}"`;
      const ifNoneMatchMatches = (
        headerValue: string | undefined,
        etag: string | undefined,
      ): boolean => {
        if (!headerValue || !etag) return false;
        for (const rawTag of headerValue.split(',')) {
          let tag = rawTag.trim();
          if (!tag) continue;
          if (tag === '*') return true;
          if (tag.startsWith('W/')) {
            tag = tag.slice(2).trim();
          }
          if (tag === etag) return true;
        }
        return false;
      };
      const acceptsImagePng = (acceptHeader: string | string[] | undefined): boolean => {
        const raw = Array.isArray(acceptHeader) ? acceptHeader.join(',') : acceptHeader || '';
        for (const rawPart of raw.split(',')) {
          const part = rawPart.trim();
          if (!part) continue;
          const segments = part.split(';').map((s) => s.trim());
          if (segments[0]?.toLowerCase() !== 'image/png') continue;
          let q = 1;
          for (const param of segments.slice(1)) {
            if (param.toLowerCase().startsWith('q=')) {
              const parsed = Number(param.slice(2).trim());
              q = Number.isFinite(parsed) ? parsed : 0;
            }
          }
          if (q > 0) return true;
        }
        return false;
      };
      const isClipboardTooLargeErr = (err: unknown): boolean =>
        err instanceof GuestClipboardPayloadTooLargeError ||
        (typeof err === 'object' &&
          err !== null &&
          (err as { statusCode?: unknown }).statusCode === 413);

      if (hubAuth?.kind === 'viewer') {
        const snap = arbiter.getSnapshot();
        const isLocalPrivacyTakeover =
          (snap.state === 'AWAITING_HUMAN' || snap.state === 'HUMAN_TAKEOVER') &&
          !(typeof snap.controllerClientId === 'string' && snap.controllerClientId.startsWith('mcp-app:'));
        if (isLocalPrivacyTakeover) {
          sendClipboardJson(403, {
            ok: false,
            error: 'Guest clipboard is locked during owner privacy takeover',
          });
          return;
        }
      }

      if (req.method === 'GET' || isHead) {
        const wantsImage = acceptsImagePng(req.headers.accept);
        const rawIfNoneMatch = Array.isArray(req.headers['if-none-match'])
          ? req.headers['if-none-match'].join(', ')
          : req.headers['if-none-match'];
        const ifNoneMatch =
          typeof rawIfNoneMatch === 'string' && rawIfNoneMatch.trim()
            ? rawIfNoneMatch.trim()
            : undefined;
        if (
          typeof options.vm?.getGuestClipboardPayload !== 'function' &&
          typeof options.vm?.getGuestClipboard !== 'function'
        ) {
          sendClipboardJson(503, { ok: false, error: 'Guest clipboard is unavailable' });
          return;
        }
        try {
          if (typeof options.vm?.getGuestClipboardPayload === 'function') {
            const payload = await options.vm.getGuestClipboardPayload({
              acceptImage: wantsImage,
              ...(ifNoneMatch ? { ifNoneMatch } : {}),
              method: isHead ? 'HEAD' : 'GET',
            });
            if (payload.kind === 'not-modified') {
              sendClipboardNotModified(payload.etag, payload.sha256);
              return;
            }
            if (payload.kind === 'head') {
              const isPngHead = payload.mimeType === 'image/png' && wantsImage;
              const etag =
                payload.etag ||
                (payload.sha256
                  ? formatClipboardEtag(isPngHead ? 'image/png' : 'text/plain', payload.sha256)
                  : '');
              if (ifNoneMatchMatches(ifNoneMatch, etag)) {
                sendClipboardNotModified(etag, payload.sha256);
                return;
              }
              const headers: Record<string, string | number> = {
                'Content-Type': isPngHead ? 'image/png' : 'application/json; charset=utf-8',
                'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff',
              };
              if (payload.contentLength !== undefined) {
                headers['Content-Length'] = payload.contentLength;
              }
              if (etag) headers.ETag = etag;
              if (payload.sha256) headers['X-Hi0-Clipboard-Sha256'] = payload.sha256;
              res.writeHead(200, headers);
              res.end();
              return;
            }
            if (payload.kind === 'image' && wantsImage) {
              if (payload.data.byteLength > MAX_GUEST_CLIPBOARD_IMAGE_BYTES) {
                sendClipboardJson(413, {
                  ok: false,
                  error: 'Guest clipboard image exceeds 16 MiB limit',
                });
                return;
              }
              if (!isValidPngBuffer(payload.data)) {
                sendClipboardJson(502, {
                  ok: false,
                  error: 'Guest clipboard returned invalid PNG data',
                });
                return;
              }
              const sha256 =
                payload.sha256 || createHash('sha256').update(payload.data).digest('hex');
              const etag = payload.etag || formatClipboardEtag('image/png', sha256);
              if (ifNoneMatchMatches(ifNoneMatch, etag)) {
                sendClipboardNotModified(etag, sha256);
                return;
              }
              res.writeHead(200, {
                'Content-Type': 'image/png',
                'Content-Length': payload.data.byteLength,
                'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff',
                ETag: etag,
                'X-Hi0-Clipboard-Sha256': sha256,
              });
              res.end(isHead ? undefined : payload.data);
              return;
            }
            const text = payload.kind === 'text' ? payload.text : '';
            if (Buffer.byteLength(text, 'utf8') > MAX_GUEST_CLIPBOARD_TEXT_BYTES) {
              sendClipboardJson(413, {
                ok: false,
                error: 'Guest clipboard payload exceeds 1 MiB limit',
              });
              return;
            }
            const sha256 =
              (payload.kind === 'text' ? payload.sha256 : undefined) ||
              (text ? createHash('sha256').update(text, 'utf8').digest('hex') : '');
            const etag =
              (payload.kind === 'text' ? payload.etag : undefined) ||
              (sha256 ? formatClipboardEtag('text/plain', sha256) : '');
            if (ifNoneMatchMatches(ifNoneMatch, etag)) {
              sendClipboardNotModified(etag, sha256);
              return;
            }
            const extraHeaders: Record<string, string> = {};
            if (etag) extraHeaders.ETag = etag;
            if (sha256) extraHeaders['X-Hi0-Clipboard-Sha256'] = sha256;
            sendClipboardJson(
              200,
              { ok: true, text },
              Object.keys(extraHeaders).length > 0 ? extraHeaders : undefined,
            );
            return;
          }
          const rawText = await options.vm!.getGuestClipboard!();
          const text = typeof rawText === 'string' ? rawText : '';
          if (Buffer.byteLength(text, 'utf8') > MAX_GUEST_CLIPBOARD_TEXT_BYTES) {
            sendClipboardJson(413, {
              ok: false,
              error: 'Guest clipboard payload exceeds 1 MiB limit',
            });
            return;
          }
          const sha256 = text ? createHash('sha256').update(text, 'utf8').digest('hex') : '';
          const etag = sha256 ? formatClipboardEtag('text/plain', sha256) : '';
          if (ifNoneMatchMatches(ifNoneMatch, etag)) {
            sendClipboardNotModified(etag, sha256);
            return;
          }
          const extraHeaders: Record<string, string> = {};
          if (etag) extraHeaders.ETag = etag;
          if (sha256) extraHeaders['X-Hi0-Clipboard-Sha256'] = sha256;
          sendClipboardJson(
            200,
            { ok: true, text },
            Object.keys(extraHeaders).length > 0 ? extraHeaders : undefined,
          );
        } catch (err) {
          if (isClipboardTooLargeErr(err)) {
            sendClipboardJson(413, {
              ok: false,
              error: err instanceof Error ? err.message : 'Guest clipboard payload too large',
            });
            return;
          }
          sendClipboardJson(503, {
            ok: false,
            error: err instanceof Error ? err.message : 'Failed to read guest clipboard',
          });
        }
        return;
      }

      // POST /api/clipboard
      const rawContentType =
        typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : '';
      const contentType = rawContentType.split(';', 1)[0].trim().toLowerCase();
      const readRawRequestBody = async (maxBytes: number): Promise<Buffer> => {
        const declaredLen = Number(req.headers['content-length'] || '');
        if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
          req.resume();
          throw new GuestClipboardPayloadTooLargeError(
            `Clipboard payload exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit`,
          );
        }
        const chunks: Buffer[] = [];
        let total = 0;
        await new Promise<void>((resolveBody, rejectBody) => {
          let settled = false;
          const finish = (err?: Error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeoutHandle);
            if (err) rejectBody(err);
            else resolveBody();
          };
          const timeoutHandle = setTimeout(() => {
            finish(new Error('Clipboard upload timed out'));
            req.destroy();
          }, 10_000);
          req.on('data', (chunk: Buffer) => {
            if (settled) return;
            total += chunk.byteLength;
            if (total > maxBytes) {
              finish(
                new GuestClipboardPayloadTooLargeError(
                  `Clipboard payload exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit`,
                ),
              );
              req.destroy();
              return;
            }
            chunks.push(chunk);
          });
          req.on('end', () => finish());
          req.on('aborted', () => finish(new Error('Clipboard upload aborted')));
          req.on('close', () => {
            if (!req.complete) {
              finish(new Error('Clipboard upload connection closed prematurely'));
            }
          });
          req.on('error', (err) => finish(err instanceof Error ? err : new Error(String(err))));
        });
        return Buffer.concat(chunks, total);
      };

      if (contentType === 'image/png') {
        if (typeof options.vm?.setGuestClipboardPayload !== 'function') {
          sendClipboardJson(503, {
            ok: false,
            error: 'Guest clipboard image write is unavailable',
          });
          return;
        }
        try {
          const bytes = await readRawRequestBody(MAX_GUEST_CLIPBOARD_IMAGE_BYTES);
          if (bytes.byteLength === 0) {
            sendClipboardJson(400, { ok: false, error: 'Clipboard image payload is empty' });
            return;
          }
          if (!isValidPngBuffer(bytes)) {
            sendClipboardJson(400, { ok: false, error: 'Invalid image/png signature' });
            return;
          }
          await options.vm.setGuestClipboardPayload({
            kind: 'image',
            mimeType: 'image/png',
            data: bytes,
          });
          const sha256 = createHash('sha256').update(bytes).digest('hex');
          sendClipboardJson(200, {
            ok: true,
            mimeType: 'image/png',
            bytes: bytes.byteLength,
            sha256,
          });
        } catch (err) {
          if (isClipboardTooLargeErr(err)) {
            sendClipboardJson(413, {
              ok: false,
              error: 'Clipboard image payload exceeds 16 MiB limit',
            });
            return;
          }
          sendClipboardJson(503, {
            ok: false,
            error: err instanceof Error ? err.message : 'Failed to write guest clipboard image',
          });
        }
        return;
      }

      if (!contentType || contentType === 'application/json') {
        if (
          typeof options.vm?.setGuestClipboardPayload !== 'function' &&
          typeof options.vm?.setGuestClipboard !== 'function'
        ) {
          sendClipboardJson(503, { ok: false, error: 'Guest clipboard is unavailable' });
          return;
        }
        try {
          const rawBytes = await readRawRequestBody(2 * 1024 * 1024);
          let parsed: unknown;
          try {
            parsed = JSON.parse(rawBytes.toString('utf8'));
          } catch {
            sendClipboardJson(400, { ok: false, error: 'Invalid JSON body' });
            return;
          }
          const text =
            typeof parsed === 'object' && parsed !== null
              ? (parsed as { text?: unknown }).text
              : undefined;
          if (typeof text !== 'string') {
            sendClipboardJson(400, { ok: false, error: 'Missing text string' });
            return;
          }
          const textBytes = Buffer.byteLength(text, 'utf8');
          if (textBytes > MAX_GUEST_CLIPBOARD_TEXT_BYTES) {
            sendClipboardJson(413, {
              ok: false,
              error: 'Guest clipboard payload exceeds 1 MiB limit',
            });
            return;
          }
          if (typeof options.vm?.setGuestClipboardPayload === 'function') {
            await options.vm.setGuestClipboardPayload({ kind: 'text', text });
          } else {
            await options.vm!.setGuestClipboard!(text);
          }
          sendClipboardJson(200, { ok: true, mimeType: 'text/plain', bytes: textBytes });
        } catch (err) {
          if (isClipboardTooLargeErr(err)) {
            sendClipboardJson(413, {
              ok: false,
              error: 'Guest clipboard payload exceeds 1 MiB limit',
            });
            return;
          }
          sendClipboardJson(503, {
            ok: false,
            error: err instanceof Error ? err.message : 'Failed to write guest clipboard',
          });
        }
        return;
      }

      sendClipboardJson(415, {
        ok: false,
        error: 'Unsupported Content-Type; expected image/png or application/json',
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/workspace/input') {
      const wsRoot = currentSpaceState.spaceDir || options.workspaceDir;
      const rawName =
        url.searchParams.get('name') ||
        (typeof req.headers['x-hi0-filename'] === 'string' ? req.headers['x-hi0-filename'] : '') ||
        'file';
      try {
        const chunks: Buffer[] = [];
        let total = 0;
        await new Promise<void>((resolveBody, rejectBody) => {
          req.on('data', (chunk: Buffer) => {
            total += chunk.byteLength;
            if (total > MAX_WORKSPACE_INPUT_UPLOAD_BYTES) {
              rejectBody(new Error('PAYLOAD_TOO_LARGE'));
              req.destroy();
              return;
            }
            chunks.push(chunk);
          });
          req.on('end', () => resolveBody());
          req.on('error', rejectBody);
        });
        const saved = saveUploadedFileToWorkspaceInput({
          wsRoot,
          extraRoots: getEffectiveSpaceRoots(),
          filename: rawName,
          bytes: Buffer.concat(chunks, total),
        });
        if (!saved.ok) {
          sendJson(res, 400, { ok: false, error: saved.error });
          return;
        }
        sendJson(res, 200, { ok: true, file: saved });
      } catch (err) {
        const isTooLarge = err instanceof Error && err.message === 'PAYLOAD_TOO_LARGE';
        sendJson(res, isTooLarge ? 413 : 400, {
          ok: false,
          error: isTooLarge
            ? 'Uploaded file exceeds 24 MiB limit.'
            : err instanceof Error
              ? err.message
              : 'Upload failed',
        });
      }
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/outputs') {
      const wsRoot = currentSpaceState.spaceDir || options.workspaceDir;
      sendJson(res, 200, {
        ok: true,
        outputs: await listOutputsWithOwners(wsRoot),
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/outputs') {
      try {
        const body = await readJsonBody(req);
        const wsRoot = currentSpaceState.spaceDir || options.workspaceDir;
        const content =
          typeof body.content === 'string'
            ? body.content
            : typeof body.markdown === 'string'
              ? body.markdown
              : '';
        const saved = await saveTextDeliverableToOutputs({
          wsRoot,
          extraRoots: getEffectiveSpaceRoots(),
          declaredOutputs,
          title: typeof body.title === 'string' ? body.title : undefined,
          content,
          filename: typeof body.filename === 'string' ? body.filename : undefined,
          sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
        });
        if (!saved.ok) {
          sendJson(res, 400, { ok: false, error: saved.error });
          return;
        }
        const updatedOutputs = await listOutputsWithOwners(wsRoot);
        broadcastActivityEvent({
          type: 'activity.snapshot',
          entries: activityLog,
          recentOutputs: updatedOutputs,
          recentClients: listRecentClients(),
          liveHierarchies: sessionTracker.getLiveHierarchies(),
          shellRuns: shellRuns.listRuns(),
        });
        sendJson(res, 200, {
          ok: true,
          output: saved,
          recentOutputs: updatedOutputs,
        });
      } catch (err) {
        sendJson(res, 400, {
          ok: false,
          error: err instanceof Error ? err.message : 'Invalid JSON body',
        });
      }
      return;
    }

    // Remove a single declared deliverable from Hi0 Outputs Library (never deletes the disk file)
    if (req.method === 'DELETE' && url.pathname === '/api/outputs') {
      const targetPath = (url.searchParams.get('path') ?? '').trim();
      if (!targetPath) {
        sendJson(res, 400, { ok: false, error: 'Missing path parameter' });
        return;
      }
      const removed = await declaredOutputs.removeAsync(targetPath);
      const wsRoot = currentSpaceState.spaceDir || options.workspaceDir;
      const updatedOutputs = await listOutputsWithOwners(wsRoot);
      if (removed) {
        broadcastActivityEvent({
          type: 'activity.snapshot',
          entries: activityLog,
          recentOutputs: updatedOutputs,
          recentClients: listRecentClients(),
          liveHierarchies: sessionTracker.getLiveHierarchies(),
          shellRuns: shellRuns.listRuns(),
        });
      }
      sendJson(res, 200, { ok: true, removed, recentOutputs: updatedOutputs });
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

    if (await handleSystemRoutes(req, res, url)) return;
    if (await desktopSubsystem.handleRequest(req, res, url)) return;
    if (await handleSpaceRoutes(req, res, url)) return;
    if (await handleArtifactRoutes(req, res, url, hubAuth?.canControl ?? false)) return;
    if (await geminiKeyRoutes.handleRequest(req, res, url)) return;
    if (await managedAgentRoutes.handleRequest(req, res, url)) return;
    if (await connectorRoutes.handleRequest(req, res, url)) return;
    if (await personalAgentRoutes.handleRequest(req, res, url)) return;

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
            arbiter.takeover(clientId, { locked: false, idleYield: true, bumpEpoch: true });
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

    if (req.method === 'POST' && url.pathname === '/api/agent/handoff/cancel') {
      try {
        const snap = arbiter.getSnapshot();
        const clientId = snap.controllerClientId ?? getLastHumanClientId();
        await performHumanTakeover(clientId, true);
        sendJson(res, 200, {
          ok: true,
          cancelled: true,
          control: arbiter.getSnapshot(),
        });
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

  const controlWss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  const displayWss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
  const audioWss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  const activityWss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  const hostBrowserWss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });

  const audioMux = new AudioMux({
    upstreamWsUrl: upstreamAudioWsUrl,
    getAuthHeaders: () => {
      const headers = options.vm?.getLauncherAuthHeaders?.() ?? {};
      const token = (headers['X-Hi0-Launcher-Token'] ?? '').trim();
      return token && !headers.Authorization
        ? { ...headers, Authorization: `Bearer ${token}` }
        : headers;
    },
  });
  audioMuxRef = audioMux;

  attachServerErrorGuard(controlWss, { subsystem: 'hub-server', operation: 'wss.control' });
  attachServerErrorGuard(displayWss, { subsystem: 'hub-server', operation: 'wss.display' });
  attachServerErrorGuard(audioWss, { subsystem: 'hub-server', operation: 'wss.audio' });
  attachServerErrorGuard(activityWss, { subsystem: 'hub-server', operation: 'wss.activity' });
  attachServerErrorGuard(hostBrowserWss, { subsystem: 'hub-server', operation: 'wss.host-browser' });

  activityWss.on('connection', (ws) => {
    ws.on('error', () => {
      activityClients.delete(ws);
    });
    ws.on('close', () => {
      activityClients.delete(ws);
    });
    ws.on('message', (raw) => {
      try {
        const parsed = parseStrictControlJson<{ type?: unknown; ts?: unknown }>(
          raw.toString('utf8'),
          { maxBytes: 16 * 1024, maxDepth: 8, requireObject: true },
        );
        if (parsed && typeof parsed === 'object' && parsed.type === 'ping') {
          sendWebSocketSafely(
            ws,
            JSON.stringify({
              type: 'pong',
              ...(typeof parsed.ts === 'number' && Number.isFinite(parsed.ts)
                ? { ts: parsed.ts }
                : {}),
            }),
            { subsystem: 'hub-server', operation: 'ws.activity.reply.pong' },
            { clients: activityClients },
          );
        }
      } catch {
        // Ignore malformed frames on activity stream
      }
    });
    activityClients.add(ws);
    const wsRoot = currentSpaceState.spaceDir || options.workspaceDir;
    void listOutputsWithOwners(wsRoot)
      .then((recentOutputs) => {
        sendWebSocketSafely(
          ws,
          JSON.stringify({
            type: 'activity.snapshot',
            entries: activityLog,
            recentOutputs,
            recentClients: listRecentClients(),
            pendingFolderLinkRequests: listPendingFolderLinkRequests(),
            liveHierarchies: sessionTracker.getLiveHierarchies(),
            shellRuns: shellRuns.listRuns(),
          } satisfies ActivityStreamEvent),
          { subsystem: 'hub-server', operation: 'ws.activity.handshake.snapshot' },
          { clients: activityClients },
        );
      })
      .catch(() => {
        // Ignore snapshot errors if the client disconnected or listing failed
      });
  });

  const VIEWER_ALLOWED_CONTROL_COMMANDS: ReadonlySet<HubClientCommand['type']> = new Set([
    'control.takeover',
    'control.handback',
    'control.pause',
    'control.resume',
    'window.geometry_update',
  ]);

  const controlSocketAuth = new WeakMap<
    WebSocket,
    { kind: 'session' | 'viewer'; canControl: boolean }
  >();
  const displaySocketReadOnly = new WeakMap<WebSocket, boolean>();

  controlWss.on('connection', (ws) => {
    ws.on('error', () => {
      controlClients.delete(ws);
    });
    ws.on('close', () => {
      controlClients.delete(ws);
    });
    controlClients.add(ws);
    if (ws.readyState !== WebSocket.OPEN) {
      sendWebSocketSafely(
        ws,
        '',
        { subsystem: 'hub-server', operation: 'ws.control.handshake.state' },
        { clients: controlClients, logWhenNotOpen: true },
      );
      return;
    }
    const initialControlState = consoleBuildId
      ? { ...makeStateEvent(), consoleBuildId }
      : makeStateEvent();
    const sentInitialState = sendWebSocketSafely(
      ws,
      JSON.stringify(initialControlState),
      { subsystem: 'hub-server', operation: 'ws.control.handshake.state' },
      { clients: controlClients, logWhenNotOpen: true },
    );
    if (sentInitialState) {
      const initialReadiness = makeReadinessEvent();
      if (initialReadiness) {
        sendWebSocketSafely(
          ws,
          JSON.stringify(initialReadiness),
          { subsystem: 'hub-server', operation: 'ws.control.handshake.readiness' },
          { clients: controlClients, logWhenNotOpen: true },
        );
      }
    }

    ws.on('message', async (raw) => {
      let rawObj: unknown;
      try {
        rawObj = parseStrictControlJson<Record<string, unknown>>(raw.toString('utf8'), {
          maxBytes: 256 * 1024,
          requireObject: true,
        });
      } catch (err) {
        sendWebSocketSafely(
          ws,
          JSON.stringify({
            type: 'error',
            message: (err as Error).message,
          }),
          { subsystem: 'hub-server', operation: 'ws.control.reply.parse-error' },
          { clients: controlClients },
        );
        return;
      }
      if (rawObj && typeof rawObj === 'object' && (rawObj as { type?: unknown }).type === 'ping') {
        const ts = (rawObj as { ts?: unknown }).ts;
        sendWebSocketSafely(
          ws,
          JSON.stringify({
            type: 'pong',
            ...(typeof ts === 'number' && Number.isFinite(ts) ? { ts } : {}),
          }),
          { subsystem: 'hub-server', operation: 'ws.control.reply.pong' },
          { clients: controlClients },
        );
        return;
      }
      const socketAuth = controlSocketAuth.get(ws);
      if (socketAuth?.kind === 'viewer' && !socketAuth.canControl) {
        sendWebSocketSafely(
          ws,
          JSON.stringify({
            type: 'error',
            message: 'Read-only viewer cannot send desktop control commands.',
          }),
          { subsystem: 'hub-server', operation: 'ws.control.reply.readonly-error' },
          { clients: controlClients },
        );
        return;
      }
      try {
        const parsed = HubClientCommandSchema.parse(rawObj);
        if (socketAuth?.kind !== 'session' && !VIEWER_ALLOWED_CONTROL_COMMANDS.has(parsed.type)) {
          sendWebSocketSafely(
            ws,
            JSON.stringify({
              type: 'error',
              code: 'SESSION_AUTH_REQUIRED',
              message:
                parsed.type === 'session.reset'
                  ? 'Full Hub session authentication is required to reset the session.'
                  : 'Full Hub session authentication is required for this control command.',
            }),
            { subsystem: 'hub-server', operation: 'ws.control.reply.auth-error' },
            { clients: controlClients },
          );
          return;
        }
        if (parsed.type === 'control.takeover') {
          await performHumanTakeover(parsed.clientId, parsed.locked);
        } else if (parsed.type === 'control.handback') {
          await performHumanHandback(parsed.clientId, parsed.clearClipboard);
        } else if (parsed.type === 'control.pause') {
          performPause();
        } else if (parsed.type === 'control.resume') {
          performResume();
        } else if (parsed.type === 'ui.cancel_deliverable') {
          hubSharedCapabilities.cancelCanvasSynthesis(parsed.outputId);
        } else if (parsed.type === 'session.reset' && options.vm) {
          options.bootstrap?.setVmReconfiguring?.(true);
          try {
            await options.vm.reset();
            cachedAppsSnapshot = null;
            iconStore.clear();
            appliedQuota = { ...systemPreferences.resourceQuota };
            healGuestRelaysAfterVmRestart();
          } finally {
            options.bootstrap?.setVmReconfiguring?.(false);
          }
          broadcastControlEvent(makeStateEvent());
        }
      } catch (err) {
        sendWebSocketSafely(
          ws,
          JSON.stringify({
            type: 'error',
            message: (err as Error).message,
          }),
          { subsystem: 'hub-server', operation: 'ws.control.reply.command-error' },
          { clients: controlClients },
        );
      }
    });
  });

  options.onHubWebSocketsForTest?.({
    controlWss,
    activityWss,
    controlClients,
    activityClients,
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
    const viewerOpts = parseDisplayViewerQueryOptions(reqUrl.searchParams);
    displayMux.attachViewer(clientWs, effectiveClientId, viewerOpts);
  });

  const managedLiveWs = createManagedLiveWebSocketController({
    host: managedAgentHost,
    getServerPort: () => actualPort ?? port,
    extraAllowedOrigins,
    authenticateRequest: (req, url) => authenticateHubRequest(req, url),
    ensureVaultReady: () => providerSecretVault.ensureLoadedAsync(),
    fetchImpl: proxyFetch,
    arbiter,
    acquireAgentControlIfUnlocked: () => {
      const snap = arbiter.getSnapshot();
      if (snap.state === 'HUMAN_TAKEOVER' && !snap.locked) {
        if (snap.controllerClientId) {
          setLastHumanClientId(snap.controllerClientId);
        }
        arbiter.handback(snap.controllerClientId ?? getLastHumanClientId(), {
          clearClipboard: false,
          preserveEpochIfIdle: true,
        });
        broadcastControlEvent(makeStateEvent());
        if (shadow) {
          void shadow.ensureConnected().catch(() => null);
        }
        return true;
      }
      return false;
    },
    releaseTransientAgentControl: () => {
      if (autoYieldOnAgentTask) {
        settleExternalAgentIdle();
      }
    },
    broadcastActivityEvent,
    getMcpRuntime: () => mcpRuntime,
    getShadow: () => shadow,
    vm: options.vm,
    hostBrowser: hostBrowserRoutes.getRuntimeBridge(),
    getVmStatus: options.vm ? () => options.vm!.status() : undefined,
    getDefaultVoice: () =>
      normalizePersistedLiveVoicePreferences(systemPreferences.liveVoice).voice,
    getDefaultVoiceModel: () =>
      normalizePersistedLiveVoicePreferences(systemPreferences.liveVoice).model,
    getCurrentTheme: () => currentTheme ?? 'dark',
    getUiLanguage: () => systemPreferences.language,
    executeSystemControl: (patch, currentVoice) =>
      executeHi0SystemControl(patch, systemControlDeps, {
        currentVoice,
        source: 'live-voice',
      }),
    sharedCapabilities: hubSharedCapabilities.registry,
    sharedCanvasArtifacts: hubSharedCapabilities.canvasArtifacts,
    getApproximateLocation: () => hubSharedCapabilities.getVerifiedLocation(),
    getRecentWebSearches: (sid, maxAgeMs) =>
      hubSharedCapabilities.getRecentWebSearches(sid, maxAgeMs),
    runWebSearch: (query, sid, maxResults) =>
      hubSharedCapabilities.runWebSearch(query, sid, maxResults),
    listRecentOutputs: () =>
      listOutputsWithOwners(currentSpaceState.spaceDir || options.workspaceDir, 8),
    ...(options.outputStreamIntervalMs !== undefined
      ? { outputStreamIntervalMs: options.outputStreamIntervalMs }
      : {}),
    saveLiveOutput: saveCanvasOutput,
    publishLiveHtmlArtifact: async (input) => {
      const { artifactId, title, html, sessionId } = input;
      const baseVersion = (input as { baseVersion?: number }).baseVersion;
      const pub = await artifactService.publish({
        ...(artifactId ? { id: artifactId } : {}),
        ...(typeof baseVersion === 'number' ? { baseVersion } : {}),
        title: title || 'Interactive App',
        html,
        agent: 'hi0-voice',
        openOnStage: true,
        sessionId,
      });
      return {
        artifactId: pub.artifact.id,
        version: pub.version.n,
        ...(pub.previewUrl ? { previewUrl: pub.previewUrl } : {}),
        title: pub.artifact.title,
      };
    },
    saveLiveAudioClip: async ({ pcmBytes, sampleRateHz, label }) => {
      const wsRoot = currentSpaceState.spaceDir || options.workspaceDir;
      return saveLiveAudioClipToWorkspaceInput({
        wsRoot,
        extraRoots: getEffectiveSpaceRoots(),
        pcmBytes,
        sampleRateHz,
        label,
      });
    },
  });
  managedLiveWsRef = managedLiveWs;

  httpServer.on('upgrade', (req, socket, head) => {
    guardProxySocket(socket, {
      subsystem: 'hub-server',
      operation: 'http-upgrade',
    });
    // Route WebSocket upgrades (e.g. Vite / Next.js HMR) for `<name|port>.devport.localhost` via security gate
    const activePort = actualPort ?? port;
    if (devPortGate.tryHandleUpgrade(req, socket, head, activePort)) {
      return;
    }

    if (!isAllowedHost(req.headers.host, activePort, extraAllowedHosts)) {
      console.error(
        `[hi0-hub] WS upgrade rejected 403 host=${String(req.headers.host)} origin=${String(req.headers.origin)}`,
      );
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    const wsSecFetchSite =
      typeof req.headers['sec-fetch-site'] === 'string'
        ? req.headers['sec-fetch-site'].trim().toLowerCase()
        : '';
    if (wsSecFetchSite === 'cross-site' && extraAllowedOrigins.length === 0) {
      console.error(
        `[hi0-hub] WS upgrade rejected 403 sec-fetch-site=cross-site host=${String(req.headers.host)}`,
      );
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    let url: URL;
    try {
      url = new URL(req.url ?? '/', `http://${host}:${activePort}`);
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }

    if (managedLiveWs.handleUpgrade(req, socket, head, url)) {
      return;
    }

    if (!isAllowedOrigin(req.headers.origin, activePort, extraAllowedOrigins)) {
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
      const isMcpConsole =
        url.searchParams.get('clientId') === 'mcp-console' || wsAuth.kind === 'viewer';
      controlWss.handleUpgrade(req, socket, head, (ws) => {
        controlSocketAuth.set(ws, { kind: wsAuth.kind, canControl: wsAuth.canControl });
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
        if (wsAuth.kind === 'viewer') {
          activeMcpViewerDisplaySockets.add(ws);
          const detachViewerDisplay = () => {
            activeMcpViewerDisplaySockets.delete(ws);
          };
          ws.on('close', detachViewerDisplay);
          ws.on('error', detachViewerDisplay);
        }
        displayWss.emit('connection', ws, req);
      });
      return;
    }
    if (url.pathname === '/ws/audio') {
      console.log(`[hi0-hub] WS upgrade /ws/audio origin=${String(req.headers.origin)}`);
      audioWss.handleUpgrade(req, socket, head, (ws) => {
        audioMux.attachViewer(ws);
      });
      return;
    }
    if (url.pathname === '/ws/activity') {
      if (wsAuth.kind !== 'session') {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }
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

  try {
    await listenServerSafely(httpServer, port, host, {
      subsystem: 'hub-server',
      operation: 'http-server',
    });
  } catch (err) {
    hubSharedCapabilities.timerManager.dispose();
    await managedLiveWs.close().catch(() => undefined);
    await connectorSubsystem.close().catch(() => undefined);
    managedAgentRoutes.close();
    personalAgentService.close();
    await managedAgentHost.close().catch(() => undefined);
    osUsers.close();
    await hostBrowserRoutes.close().catch(() => undefined);
    try {
      options.vm?.closeShellDispatcher?.();
    } catch {
      // Best-effort cleanup on bind failure
    }
    controlCoordinator.dispose();
    shellRuns.dispose();
    mcpRuntime.close();
    await devPortProxy.close().catch(() => undefined);
    displayMux.close();
    audioMux.close();
    controlWss.close();
    displayWss.close();
    audioWss.close();
    activityWss.close();
    hostBrowserWss.close();
    throw err;
  }

  const addr = httpServer.address();
  actualPort = typeof addr === 'object' && addr ? addr.port : port;

  if (!connectorStartupDegraded) {
    void connectorSubsystem.warmupAsync().catch((err) => {
      recordDegradedStartup('connectors', err);
    });
  }

  if (shadow) {
    // Route ShadowCompositor through DisplayMux with per-process secret token so external clients cannot spoof __hi0_shadow__.
    shadow.setUpstreamWsUrl(
      `ws://${host}:${actualPort}/ws/display?clientId=${SHADOW_CLIENT_ID}&shadowToken=${shadowAuthSecret}`,
    );
  }

  // Run independent startup socket binds + host MCP sync + orphan browser reap concurrently
  // instead of serially awaiting 5 separate startup steps.
  const egressProxyStartupErrors: string[] = [];
  const [previewInfo] = await Promise.all([
    workspacePreview.start(),
    (async () => {
      if (options.hostHomeDir || (port !== 0 && options.vm)) {
        try {
          await syncOsUsersWithHostMcpClients();
        } catch {
          // Non-fatal if host home config cannot be inspected during startup
        }
      }
    })(),
    (async () => {
      if (options.hostBrowser === undefined) {
        const reapFn = options.reapOrphanedHostBrowserImpl ?? reapOrphanedHostBrowser;
        try {
          await reapFn(hostBrowserProfileDir);
        } catch (err) {
          recordDegradedStartup('reapOrphanedHostBrowser', err);
        }
      }
    })(),
    (async () => {
      try {
        await egressProxy.start();
      } catch (err) {
        egressProxyStartupErrors.push(recordDegradedStartup('egressProxy.start', err));
      }
    })(),
    (async () => {
      try {
        await egressProxy.startBrowserListener();
      } catch (err) {
        egressProxyStartupErrors.push(recordDegradedStartup('egressProxy.startBrowserListener', err));
      }
    })(),
  ]);

  if (egressProxyStartupErrors.length > 0) {
    lastEgressStatus = {
      ok: false,
      firewallActive: false,
      mode: systemPreferences.network.mode,
      allowedDomains: [...systemPreferences.network.allowedDomains],
      error: egressProxyStartupErrors.join('; '),
    };
  } else {
    lastEgressStatus = {
      ok: true,
      firewallActive: false,
      mode: systemPreferences.network.mode,
      allowedDomains: [...systemPreferences.network.allowedDomains],
    };
  }

  let startupVmKnownRunning = false;
  if (options.vm) {
    let gwEndpoint: ContainerEgressProxyEndpoint | null = null;
    try {
      gwEndpoint = await resolveContainerEgressEndpoint();
    } catch (err) {
      const msg = recordDegradedStartup('resolveContainerEgressEndpoint', err);
      lastEgressStatus = {
        ...lastEgressStatus,
        ok: false,
        error: lastEgressStatus.ok ? msg : `${lastEgressStatus.error}; ${msg}`,
      };
    }
    if (gwEndpoint) {
      options.vm.setEgressProxyEndpoint?.(gwEndpoint);
    }
    const knownRunning =
      options.initialVmRunning !== undefined
        ? options.initialVmRunning
        : options.vm.getCachedVmRunning?.();
    let st: Awaited<ReturnType<VmController['status']>> | null = null;
    if (options.vm.applyNetworkEgressPolicy && knownRunning === undefined) {
      try {
        st = await options.vm.status();
      } catch (err) {
        recordDegradedStartup('options.vm.status', err);
      }
    }
    startupVmKnownRunning =
      options.vm.localMode === true ||
      (!options.vm.isPaused?.() && (knownRunning === true || st?.vmRunning === true));
    if (options.vm.applyNetworkEgressPolicy && (knownRunning === true || st?.vmRunning === true)) {
      try {
        const applyStatus = await applyAndRecordEgressPolicy(
          {
            mode: systemPreferences.network.mode,
            allowedDomains: systemPreferences.network.allowedDomains,
          },
          { refreshIfChanged: true, skipRunningCheck: true },
        );
        if (!applyStatus.ok) {
          const msg = recordDegradedStartup(
            'applyAndRecordEgressPolicy',
            applyStatus.error ?? 'Failed to apply network egress policy',
          );
          lastEgressStatus = {
            ...applyStatus,
            ok: false,
            error: msg,
          };
        } else if (egressProxyStartupErrors.length > 0) {
          lastEgressStatus = {
            ...applyStatus,
            ok: false,
            error: egressProxyStartupErrors.join('; '),
          };
        }
      } catch (err) {
        const msg = recordDegradedStartup('applyAndRecordEgressPolicy', err);
        lastEgressStatus = {
          ok: false,
          firewallActive: false,
          mode: systemPreferences.network.mode,
          allowedDomains: [...systemPreferences.network.allowedDomains],
          error: msg,
          appliedAt: Date.now(),
        };
      }
    }
  }

  const initialBootstrapSnapshot = options.bootstrap?.getSnapshot?.() ?? null;
  const isVmPausedForWarmup = (snapshot?: RuntimeBootstrapSnapshot | null): boolean =>
    Boolean(snapshot?.vmPaused) || Boolean(options.vm?.isPaused?.());

  const shouldWarmupCodeModeImmediately =
    !options.vm ||
    options.vm.localMode === true ||
    (!isVmPausedForWarmup(initialBootstrapSnapshot) &&
      (startupVmKnownRunning ||
        (initialBootstrapSnapshot?.phase === 'ready' && initialBootstrapSnapshot.ready === true)));

  if (shouldWarmupCodeModeImmediately) {
    void getOrCreateCodeModeDispatcher()?.warmup();
  }

  let unsubscribeBootstrapWarmup: (() => void) | null = null;
  if (options.bootstrap && typeof options.bootstrap.subscribe === 'function') {
    let lastReadyAndUnpaused = Boolean(
      initialBootstrapSnapshot?.phase === 'ready' &&
        initialBootstrapSnapshot.ready === true &&
        !isVmPausedForWarmup(initialBootstrapSnapshot),
    );
    unsubscribeBootstrapWarmup = options.bootstrap.subscribe((snapshot) => {
      const wasReadyAndUnpaused = lastReadyAndUnpaused;
      const nowReadyAndUnpaused =
        snapshot.phase === 'ready' &&
        snapshot.ready === true &&
        !isVmPausedForWarmup(snapshot);
      lastReadyAndUnpaused = nowReadyAndUnpaused;
      if (!wasReadyAndUnpaused && nowReadyAndUnpaused) {
        void getOrCreateCodeModeDispatcher()?.warmup();
        void options.vm?.warmupShellDispatcher?.();
      }
    });
  }

  if (startupVmKnownRunning) {
    void options.vm?.warmupShellDispatcher?.();
  }

  return {
    host,
    port: actualPort,
    url: `http://${host}:${actualPort}`,
    sessionToken,
    devPortAuthToken,
    previewPort: previewInfo.port,
    previewOrigin: previewInfo.origin,
    arbiter,
    requestHumanHandoff,
    runMcpTool,
    managedAgentHost,
    personalAgentService,
    connectors: connectorSubsystem,
    syncStaleMcpClients,
    syncExternalAgentAccess,
    close() {
      if (!closePromise) {
        const overrideTimeoutMs =
          typeof options.closeStepTimeoutMs === 'number' &&
          Number.isFinite(options.closeStepTimeoutMs) &&
          options.closeStepTimeoutMs > 0
            ? options.closeStepTimeoutMs
            : null;
        const wave1TimeoutMs = overrideTimeoutMs ?? DEFAULT_INGRESS_TEARDOWN_WAVE_TIMEOUT_MS;
        const wave2TimeoutMs = overrideTimeoutMs ?? DEFAULT_SUBSYSTEM_TEARDOWN_WAVE_TIMEOUT_MS;
        const wave3TimeoutMs = overrideTimeoutMs ?? DEFAULT_PERSISTENCE_TEARDOWN_WAVE_TIMEOUT_MS;
        const innerSubsystemTimeoutMs = wave2TimeoutMs > 100 ? wave2TimeoutMs - 50 : wave2TimeoutMs;

        const teardownWaves: TeardownWave[] = [
          {
            name: 'ingress-and-listeners',
            timeoutMs: wave1TimeoutMs,
            steps: [
              { name: 'readinessSubscriptions.dispose', run: () => { unsubVmStatus?.(); unsubBootstrap?.(); } },
              {
                name: 'bootstrapWarmup.unsubscribe',
                run: () => {
                  unsubscribeBootstrapWarmup?.();
                  unsubscribeBootstrapWarmup = null;
                },
              },
              { name: 'timerManager.dispose', run: () => hubSharedCapabilities.timerManager.dispose() },
              { name: 'controlCoordinator.dispose', run: () => controlCoordinator.dispose() },
              {
                name: 'cancelAllPendingFolderLinkRequests',
                run: () => cancelAllPendingFolderLinkRequests('Hub server closing', false),
              },
              { name: 'abortActiveCodeModeRuns', run: () => abortActiveCodeModeRuns() },
              { name: 'managedAgentRoutes.close', run: () => managedAgentRoutes.close() },
              { name: 'managedLiveWs.close', run: () => managedLiveWs.close() },
              {
                name: 'controlClients.close',
                run: () => {
                  let firstErr: unknown = null;
                  for (const client of controlClients) {
                    try {
                      client.close();
                    } catch (err) {
                      if (!firstErr) firstErr = err;
                    }
                  }
                  if (firstErr) throw firstErr;
                },
              },
              {
                name: 'activityClients.close',
                run: () => {
                  let firstErr: unknown = null;
                  for (const client of activityClients) {
                    try {
                      client.close();
                    } catch (err) {
                      if (!firstErr) firstErr = err;
                    }
                  }
                  if (firstErr) throw firstErr;
                },
              },
              { name: 'controlWss.close', run: () => { controlWss.close(); } },
              { name: 'displayWss.close', run: () => { displayWss.close(); } },
              { name: 'audioWss.close', run: () => { audioWss.close(); } },
              { name: 'activityWss.close', run: () => { activityWss.close(); } },
              { name: 'hostBrowserWss.close', run: () => { hostBrowserWss.close(); } },
              {
                name: 'httpServer.closeIdleConnections',
                run: () => { httpServer.closeIdleConnections?.(); },
              },
              {
                name: 'httpServer.closeAllConnections',
                run: () => { httpServer.closeAllConnections?.(); },
              },
              {
                name: 'httpServer.close',
                run: () =>
                  new Promise<void>((resolveClose, rejectClose) => {
                    httpServer.close((err) => (err ? rejectClose(err) : resolveClose()));
                  }),
              },
            ],
          },
          {
            name: 'async-subsystems',
            timeoutMs: wave2TimeoutMs,
            steps: [
              {
                name: 'connectorSubsystem.close',
                run: () => connectorSubsystem.close({ timeoutMs: innerSubsystemTimeoutMs }),
              },
              {
                name: 'managedAgentHost.close',
                run: () =>
                  managedAgentHost.closeRuntime
                    ? managedAgentHost.closeRuntime({ timeoutMs: innerSubsystemTimeoutMs })
                    : managedAgentHost.close(),
              },
              { name: 'osUsers.close', run: () => osUsers.close() },
              { name: 'hostBrowserRoutes.close', run: () => hostBrowserRoutes.close() },
              { name: 'workspacePreview.close', run: () => workspacePreview.close() },
              {
                name: 'artifactService.close',
                run: () => artifactService.closeRuntime({ timeoutMs: innerSubsystemTimeoutMs }),
              },
              { name: 'desktopSubsystem.stop', run: () => desktopSubsystem.stop() },
              { name: 'egressProxy.stop', run: () => egressProxy.stop() },
              { name: 'codeModeDispatcher.close', run: () => codeModeDispatcher?.close() },
              { name: 'vm.closeShellDispatcher', run: () => options.vm?.closeShellDispatcher?.() },
              { name: 'shellRuns.dispose', run: () => shellRuns.dispose() },
              { name: 'mcpRuntime.close', run: () => mcpRuntime.close() },
              { name: 'devPortProxy.close', run: () => devPortProxy.close() },
              { name: 'shadow.disconnect', run: () => shadow?.disconnect() },
              { name: 'shutdownJpegWorker', run: () => shutdownJpegWorker() },
              { name: 'shutdownPngWorker', run: () => shutdownPngWorker() },
              { name: 'shutdownArtifactJsxWorker', run: () => shutdownArtifactJsxWorker() },
              { name: 'displayMux.close', run: () => displayMux.close() },
              { name: 'audioMux.close', run: () => { audioMux.close(); } },
            ],
          },
          {
            name: 'persistence-flush',
            timeoutMs: wave3TimeoutMs,
            steps: [
              {
                name: 'managedAgentHost.closePersistence',
                run: () => managedAgentHost.closePersistence?.(),
              },
              {
                name: 'artifactDb.closeAll',
                run: async () => {
                  await artifactService.closePersistence();
                  if (ownedEphemeralArtifactStateBaseDir) {
                    try {
                      rmSync(ownedEphemeralArtifactStateBaseDir, { recursive: true, force: true });
                    } catch {
                      // Best-effort cleanup
                    }
                  }
                },
              },
              { name: 'connectorBroker.close', run: () => connectorSubsystem.broker.close() },
              { name: 'personalAgentService.close', run: () => personalAgentService.close() },
            ],
          },
        ];

        closePromise = runPhasedTeardown(teardownWaves);
      }
      return closePromise;
    },
  };
}
