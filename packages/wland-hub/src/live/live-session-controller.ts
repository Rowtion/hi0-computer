import { createHash, randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { performance } from 'node:perf_hooks';
import {
  classifyNonRetryableLiveError,
  DEFAULT_HI0_LIVE_VOICE,
  GEMINI_LIVE_DEFAULT_MODEL,
  GEMINI_LIVE_INPUT_SAMPLE_RATE_HZ,
  GEMINI_LIVE_OUTPUT_SAMPLE_RATE_HZ,
  GeminiLiveTransport,
  isNativeGoogleGeminiUrl,
  matchInstantLiveSystemReflex,
  normalizeExactHi0VoiceId,
  normalizeLiveVoiceModel,
  resolveHi0VoiceSelection,
  sanitizeLiveTranscriptText,
  StreamingLiveTranscriptSanitizer,
  type GeminiLiveStageExtras,
  type Hi0SystemControlPatch,
  type LivePreconnectPool,
  type LiveVoiceEngineMode,
  type LiveWebSocketLike,
  type SharedCapabilityRegistry,
} from '@hi0/managed-agent';
import type {
  ActivityHighlightKind,
  LiveVoiceModel,
  ManagedSessionStatus,
  McpToolName,
} from '@hi0/protocol';
import WebSocket from 'ws';
import type { ActivityStreamEvent, WorkspaceOutputItem } from '../activity.js';
import { isExplicitPrivacyTakeoverActive, type ArbiterSnapshot } from '../arbiter.js';
import type { ManagedAgentHost } from '../managed-agent-host.js';
import {
  createLiveReflexActuators,
  type LiveReflexHostBrowserLike,
  type LiveReflexVmLike,
} from '../managed-live-reflex.js';
import { createProxyAwareWebSocket, proxyFetch } from '../proxy-fetch.js';
import { redactSecretText, StreamingSecretRedactor } from '../redaction.js';
import type { ShadowCompositor } from '../shadow-compositor.js';
import type {
  CachedWebSearchRecord,
  SharedCanvasArtifactStore,
} from '../shared-runtime-capabilities.js';
import type { CdpTarget, VmStatus } from '../vm-driver.js';
import {
  canonicalizeReflexKey,
  classifyInstantCasualPlayReflex,
  isExplicitWindowCloseIntent,
  isExplicitWorkerStopIntent,
  LiveActionArbiter,
  matchInstantInteractiveControlReflex,
  parseInstantDirectionalKeys,
} from './live-action-arbiter.js';
import { LiveBootstrapOrchestrator } from './live-bootstrap-orchestrator.js';
import {
  matchesContradictoryActionRefusal,
  queryHeliumToolSidecar,
} from './live-helium-sidecar.js';
import { LiveImBridge } from './live-im-bridge.js';
import { classifyIrreversibleControlCommitment } from '../ui-commitment-guard.js';
import {
  buildLiveStageExtras,
  buildLiveStageOpenWindows,
  formatLiveToolCallDetail,
  LiveTranscriptDeduper,
  RollingMicAudioBuffer,
} from './live-session-helpers.js';
import {
  LiveUiSynthesisBridge,
  type ActiveCanvasAppState,
  type CanvasCardRef,
} from './live-ui-synthesis-bridge.js';
import {
  DEFAULT_LIVE_VISION_IDLE_STANDBY_MS,
  DEFAULT_LIVE_VISION_INTERVAL_MS,
  LiveVisionStreamer,
} from './live-vision-streamer.js';
import {
  classifyOutboundJsonPriority,
  decodeLiveClientControlJson,
  sendGuardedWsPayload,
  truncateWsCloseReason,
  type LiveClientBridge,
  type ManagedLiveRequestAuth,
  type OutboundFramePriority,
} from './live-ws-gateway.js';

const STAGE_VISION_CDP_TIMEOUT_MS = 1_500;
const STAGE_VISION_SHADOW_TIMEOUT_MS = 1_500;
const STAGE_VISION_SNAPSHOT_TIMEOUT_MS = 1_500;
const STAGE_EXTRAS_CDP_TIMEOUT_MS = 600;
const STAGE_PRUNE_TARGETS_TIMEOUT_MS = 800;
const STAGE_HYDRATION_TARGETS_TIMEOUT_MS = 1_000;
const STAGE_HYDRATION_EVAL_TIMEOUT_MS = 1_500;
const EXPLICIT_WORKER_STOP_WINDOW_MS = 15_000;
const LOCAL_KEY_REFLEX_DEDUPE_WINDOW_MS = 12_000;
const PENDING_INTERIM_DIRECTION_TTL_MS = 6_000;
const AUTONOMOUS_PLAY_KEYS: readonly string[] = [
  'ArrowDown',
  'ArrowLeft',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'ArrowDown',
  'ArrowLeft',
  'ArrowUp',
];

function isSessionBusyStatus(status: ManagedSessionStatus | string | undefined): boolean {
  return status === 'running' || status === 'waiting_question' || status === 'waiting_human';
}

interface LiveMcpRuntimeLike {
  executeTool: (
    tool: McpToolName,
    input?: Record<string, unknown>,
    hooks?: {
      onHighlight?: (highlight: {
        x: number;
        y: number;
        width: number;
        height: number;
        windowKey?: string;
        kind?: ActivityHighlightKind;
        from?: { x: number; y: number };
        to?: { x: number; y: number };
        label?: string;
        refLabel?: string;
        deltaY?: number;
        keyLabel?: string;
      }) => void;
      sessionId?: string;
    },
  ) => Promise<{
    ok: boolean;
    data?: unknown;
    error?: { code?: string; message?: string };
  }>;
}

export interface ManagedLiveWebSocketDeps {
  host: ManagedAgentHost;
  getServerPort: () => number;
  extraAllowedOrigins?: readonly string[];
  authenticateRequest: (req: IncomingMessage, url: URL) => ManagedLiveRequestAuth;
  ensureVaultReady?: () => Promise<boolean>;
  getMcpRuntime?: () => LiveMcpRuntimeLike | null | undefined;
  getShadow?: () => ShadowCompositor | undefined;
  vm?: LiveReflexVmLike;
  hostBrowser?: LiveReflexHostBrowserLike | null;
  arbiter?: {
    getSnapshot?: () => Pick<ArbiterSnapshot, 'state' | 'locked'> & {
      controllerClientId?: string | null;
      idleYielded?: boolean;
    };
    guardMcpTool?: (tool: McpToolName) => unknown;
    handback?: (
      clientId: string,
      options?: { clearClipboard?: boolean; preserveEpochIfIdle?: boolean },
    ) => unknown;
  };
  acquireAgentControlIfUnlocked?: () => boolean;
  releaseTransientAgentControl?: () => void;
  broadcastActivityEvent?: (event: ActivityStreamEvent) => void;
  getVmStatus?: () => Promise<VmStatus | null>;
  listRecentOutputs?: () =>
    | Promise<readonly WorkspaceOutputItem[]>
    | readonly WorkspaceOutputItem[];
  saveLiveOutput?: (input: {
    title?: string;
    content: string;
    filename?: string;
    sessionId: string;
  }) => Promise<{ path: string; relPath: string; title: string; previewUrl?: string } | null>;
  publishLiveHtmlArtifact?: (input: {
    artifactId?: string;
    title?: string;
    html: string;
    sessionId: string;
  }) => Promise<{ artifactId: string; version: number; previewUrl?: string; title: string } | null>;
  saveLiveAudioClip?: (input: {
    pcmBytes: Buffer;
    sampleRateHz: number;
    label?: string;
  }) => Promise<
    | {
        ok: true;
        path: string;
        relPath: string;
        durationSec: number;
        sampleRateHz: number;
        byteLength: number;
      }
    | { ok: false; error: string }
  >;
  outputStreamIntervalMs?: number;
  stageVisionIntervalMs?: number;
  stageVisionIdleStandbyMs?: number;
  stageVisionCdpTimeoutMs?: number;
  stageVisionShadowTimeoutMs?: number;
  stageVisionSnapshotTimeoutMs?: number;
  stageVisionLeaseTimeoutMs?: number;
  stageExtrasCdpTimeoutMs?: number;
  stageHydrationTargetsTimeoutMs?: number;
  stageHydrationEvalTimeoutMs?: number;
  idleMonologueSilenceMs?: number;
  heliumSidecarEnabled?: boolean;
  heliumSidecarGraceMs?: number;
  heliumSidecarTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  heartbeatMaxMissedPongs?: number;
  wsBackpressureSoftBytes?: number;
  wsBackpressureHardBytes?: number;
  preconnectPool?: LivePreconnectPool;
  preconnectMaxAgeMs?: number;
  preconnectTicketTtlMs?: number;
  createUpstreamWebSocket?: (url: string) => LiveWebSocketLike;
  fetchImpl?: typeof fetch;
  getDefaultVoice?: () => string | undefined;
  getDefaultVoiceModel?: () => LiveVoiceModel | undefined;
  getCurrentTheme?: () => 'light' | 'dark' | undefined;
  getUiLanguage?: () => string | null | undefined;
  executeSystemControl?: (
    patch: Hi0SystemControlPatch,
    currentVoice?: string | null,
  ) => Promise<Record<string, unknown>>;
  sharedCapabilities?: SharedCapabilityRegistry;
  sharedCanvasArtifacts?: SharedCanvasArtifactStore;
  getApproximateLocation?: () => string | null | undefined;
  getRecentWebSearches?: (
    sessionId: string,
    maxAgeMs?: number,
  ) => readonly CachedWebSearchRecord[];
  runWebSearch?: (
    query: string,
    sessionId: string,
    maxResults?: number,
  ) => Promise<CachedWebSearchRecord | null>;
}

export interface LiveSessionRegistryHooks {
  readonly backpressureSoftBytes: number;
  readonly backpressureHardBytes: number;
  readonly preconnectPool?: LivePreconnectPool;
  readonly notifyPreconnectActive?: () => void;
  readonly bindBridgeToSession: (bridge: LiveClientBridge, nextSessionId: string) => Promise<void>;
  readonly registerBridge: (bridge: LiveClientBridge) => void;
  readonly unregisterBridge: (bridge: LiveClientBridge) => void;
  readonly registerCleanup: (fn: () => Promise<void>) => void;
  readonly unregisterCleanup: (fn: () => Promise<void>) => void;
  readonly registerVoiceSwitcher: (
    fn: (nextVoice: string, options?: { announce?: boolean }) => Promise<boolean>,
  ) => void;
  readonly unregisterVoiceSwitcher: (
    fn: (nextVoice: string, options?: { announce?: boolean }) => Promise<boolean>,
  ) => void;
  readonly registerSessionNotifier: (fn: (text: string) => boolean) => void;
  readonly unregisterSessionNotifier: (fn: (text: string) => boolean) => void;
  readonly registerSynthesisAborter: (
    fn: (filter?: { outputId?: string; title?: string }) => number,
  ) => void;
  readonly unregisterSynthesisAborter: (
    fn: (filter?: { outputId?: string; title?: string }) => number,
  ) => void;
  readonly registerStageController: (
    fn: (
      payload: { action: 'set_volume' | 'end_voice'; volume?: number; muted?: boolean },
      targetSessionId?: string,
    ) => boolean,
  ) => void;
  readonly unregisterStageController: (
    fn: (
      payload: { action: 'set_volume' | 'end_voice'; volume?: number; muted?: boolean },
      targetSessionId?: string,
    ) => boolean,
  ) => void;
}

export async function runLiveClientSession(
  clientWs: WebSocket,
  url: URL,
  deps: ManagedLiveWebSocketDeps,
  registry: LiveSessionRegistryHooks,
): Promise<void> {
  const binaryAudioOut = url.searchParams.get('binary') === '1';
  const bootstrapParam = url.searchParams.get('bootstrap') === '1';
  const bootstrapLocale: 'zh-Hans' | 'en' =
    url.searchParams.get('locale')?.trim().toLowerCase().startsWith('zh') ? 'zh-Hans' : 'en';
  let clientSupportsDeltaTranscript = url.searchParams.get('transcriptDelta') === '1';
  const requestedTransport: 'webrtc' | 'websocket' =
    url.searchParams.get('transport')?.trim().toLowerCase() === 'webrtc' ? 'webrtc' : 'websocket';
  const voiceName =
    url.searchParams.get('voice')?.trim() ||
    deps.getDefaultVoice?.()?.trim() ||
    DEFAULT_HI0_LIVE_VOICE;

  const rawRequestedModel = url.searchParams.get('model')?.trim();
  const resolvedLiveModel: LiveVoiceEngineMode = normalizeLiveVoiceModel(
    rawRequestedModel || deps.getDefaultVoiceModel?.() || GEMINI_LIVE_DEFAULT_MODEL,
  );

  const stageVisionCdpTimeoutMs = Math.max(
    10,
    Math.floor(deps.stageVisionCdpTimeoutMs ?? STAGE_VISION_CDP_TIMEOUT_MS),
  );
  const stageVisionShadowTimeoutMs = Math.max(
    10,
    Math.floor(deps.stageVisionShadowTimeoutMs ?? STAGE_VISION_SHADOW_TIMEOUT_MS),
  );
  const stageVisionSnapshotTimeoutMs = Math.max(
    10,
    Math.floor(deps.stageVisionSnapshotTimeoutMs ?? STAGE_VISION_SNAPSHOT_TIMEOUT_MS),
  );
  const stageExtrasCdpTimeoutMs = Math.max(
    10,
    Math.floor(deps.stageExtrasCdpTimeoutMs ?? STAGE_EXTRAS_CDP_TIMEOUT_MS),
  );
  const stagePruneTargetsTimeoutMs = Math.max(
    10,
    Math.floor(deps.stageHydrationTargetsTimeoutMs ?? STAGE_PRUNE_TARGETS_TIMEOUT_MS),
  );
  const stageHydrationTargetsTimeoutMs = Math.max(
    10,
    Math.floor(deps.stageHydrationTargetsTimeoutMs ?? STAGE_HYDRATION_TARGETS_TIMEOUT_MS),
  );
  const stageHydrationEvalTimeoutMs = Math.max(
    10,
    Math.floor(deps.stageHydrationEvalTimeoutMs ?? STAGE_HYDRATION_EVAL_TIMEOUT_MS),
  );
  const visionIntervalMs = Math.max(
    250,
    deps.stageVisionIntervalMs ?? DEFAULT_LIVE_VISION_INTERVAL_MS,
  );
  const outputIntervalMs = Math.max(0, deps.outputStreamIntervalMs ?? 0);

  let ephemeralLiveSessionId: string | null = null;
  let cachedMainVoiceSessionId: string | null = null;
  const getSessionMeta = (id: string) =>
    deps.host.getSessionSummary ? deps.host.getSessionSummary(id) : deps.host.getSession(id);
  const resolveMainVoiceSessionId = (): string => {
    if (cachedMainVoiceSessionId && getSessionMeta(cachedMainVoiceSessionId)) {
      return cachedMainVoiceSessionId;
    }
    const existingMain = deps.host
      .listSessions?.(50)
      .sessions.find((s) => s.sessionKind === 'main');
    if (existingMain) {
      cachedMainVoiceSessionId = existingMain.id;
      return existingMain.id;
    }
    if (typeof deps.host.getOrCreateMainSession === 'function') {
      const id = deps.host.getOrCreateMainSession().id;
      cachedMainVoiceSessionId = id;
      return id;
    }
    if (!ephemeralLiveSessionId) {
      const created = deps.host.createSession({ title: 'Hi0', sessionKind: 'main' });
      ephemeralLiveSessionId = created.id;
    }
    cachedMainVoiceSessionId = ephemeralLiveSessionId;
    return ephemeralLiveSessionId;
  };

  const requestedSessionId = url.searchParams.get('sessionId')?.trim() ?? '';
  let initialDelegatedTaskSessionId: string | null = null;
  let activeSessionId = '';
  if (bootstrapParam) {
    activeSessionId = `bootstrap_${randomUUID().slice(0, 8)}`;
  } else if (requestedSessionId) {
    const requestedSession = getSessionMeta(requestedSessionId);
    const requestedSessionHasNoMessages = () => {
      if (!requestedSession) return false;
      if (deps.host.listRecentMessages) {
        return deps.host.listRecentMessages(requestedSession.id, 1).length === 0;
      }
      const detail = deps.host.getSession(requestedSession.id);
      return (detail?.messages?.length ?? 0) === 0;
    };
    if (requestedSession?.sessionKind === 'task' && requestedSession.parentSessionId) {
      // Never allow a delegated Task Desktop URL parameter to hijack Live Voice off the unified `main` timeline
      activeSessionId = resolveMainVoiceSessionId();
      initialDelegatedTaskSessionId = requestedSession.id;
    } else if (
      requestedSession &&
      (requestedSession.sessionKind === 'main' ||
        isSessionBusyStatus(requestedSession.status) ||
        (requestedSession.status === 'idle' && requestedSessionHasNoMessages()))
    ) {
      activeSessionId = requestedSession.id;
    } else {
      activeSessionId = resolveMainVoiceSessionId();
    }
  } else {
    activeSessionId = resolveMainVoiceSessionId();
  }

  const resolveVoiceTranscriptSessionId = (): string => resolveMainVoiceSessionId();

  const creds = deps.host.resolveLiveVoiceCredentials(activeSessionId);
  if (!creds?.apiKey) {
    sendGuardedWsPayload(
      clientWs,
      JSON.stringify({
        type: 'live.error',
        code: 'gemini_api_key_required',
        error: 'Configure your Google Gemini API key in Settings before starting Live Voice.',
      }),
      {
        priority: 'critical',
        softLimitBytes: registry.backpressureSoftBytes,
        hardLimitBytes: registry.backpressureHardBytes,
        sessionId: activeSessionId,
        isCleanedUp: () => false,
        onTeardown: () => undefined,
      },
    );
    clientWs.close(4400, 'Google Gemini API key not configured');
    return;
  }

  let cleanedUp = false;
  let bootstrapCompleted = !bootstrapParam;
  let muteAudioOutput = false;
  let muteNextReplyAudio = false;
  let upstreamReadyLogged = false;
  let firstAudioOutLogged = false;
  let latestUserSpeechTranscript = '';
  let activeBackgroundWorkerSessionId: string | null = initialDelegatedTaskSessionId;
  let lastWorkerDispatchedAt = 0;
  let lastExplicitUserStopIntentAt = 0;
  let lastAllowedModelReplyTriggerAt = Date.now();
  let modelRepliedSinceLastTrigger = false;
  let currentUserTurnSeq = 0;
  let sessionEpoch = 0;
  let lastDirectionalTurnSeq = 0;
  let lastDirectionalReflexAt = 0;
  let lastInstantCloseReflexAt = 0;
  let lastInstantStopReflexAt = 0;
  let lastInstantSpeedReflexAt = 0;
  let lastInstantSpeedMode: 'faster' | 'max' | 'slower' | null = null;
  let lastCasualPlayCommandAt = 0;
  let lastLocalOrSidecarActionAt = 0;
  let lastSidecarUiActTurnSeq = 0;
  let lastSidecarUiActAt = 0;
  let sidecarUiActStep2InFlight = false;
  let lastVoiceToolCallAt = 0;
  const inFlightVoiceToolCalls = new Set<string>();
  const suppressedRefusalQueryIds = new Set<string>();
  const recentVoiceTurnsForSidecar: Array<{ role: 'user' | 'assistant'; text: string }> = [];
  let activeSidecarAbort: AbortController | null = null;
  let suppressDirectionalAckUntil = 0;
  let utteranceDispatchedDirections: string[] = [];
  const pendingInterimDirectionDispatches: Array<{ keys: string[]; at: number }> = [];
  const recentLocalKeyReflexes: Array<{ key: string; at: number }> = [];
  const recentInstantSystemReflexes = new Map<
    'subtitles' | 'theme' | 'wallpaper' | 'voice' | 'settings',
    { signature: string; at: number }
  >();
  const INSTANT_SYSTEM_REFLEX_DEDUPE_MS = 8_000;
  let partialDirectionTimer: ReturnType<typeof setTimeout> | null = null;
  let casualPlayFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  let silentContextRefreshTimer: ReturnType<typeof setTimeout> | null = null;

  const rollingMicAudio = new RollingMicAudioBuffer();
  const rollingOutputByQuery = new Map<
    string,
    {
      redactor: StreamingSecretRedactor;
      sanitizer: StreamingLiveTranscriptSanitizer;
      emittedChunks: string[];
      accumulatedText: string;
    }
  >();

  const IDLE_MONOLOGUE_SILENCE_MS = Math.max(
    20,
    Math.floor(deps.idleMonologueSilenceMs ?? 6_000),
  );
  const IDLE_NO_SPEECH_MONOLOGUE_MS = Math.max(
    IDLE_MONOLOGUE_SILENCE_MS,
    Math.floor(
      deps.idleMonologueSilenceMs !== undefined ? deps.idleMonologueSilenceMs + 20 : 8_000,
    ),
  );
  const TRANSCRIPT_REPEAT_DEDUPE_WINDOW_MS = 1_500;
  const transcriptDeduper = new LiveTranscriptDeduper(TRANSCRIPT_REPEAT_DEDUPE_WINDOW_MS);

  let teardownClientRef:
    | ((closeOptions?: { code?: number; reason?: string; terminate?: boolean }) => Promise<void>)
    | null = null;

  const sendClientJson = (
    payload: Record<string, unknown>,
    priority: OutboundFramePriority = classifyOutboundJsonPriority(payload),
  ): boolean =>
    sendGuardedWsPayload(clientWs, JSON.stringify(payload), {
      priority,
      softLimitBytes: registry.backpressureSoftBytes,
      hardLimitBytes: registry.backpressureHardBytes,
      sessionId: activeSessionId,
      isCleanedUp: () => cleanedUp,
      onTeardown: () => {
        void teardownClientRef?.({ terminate: true });
      },
    });

  let lastRealCursorPoint: { x: number; y: number } | null = null;

  const isHostBrowserForegroundSurface = (): boolean => {
    if (!deps.hostBrowser?.isRunning()) return false;
    const shadow = deps.getShadow?.();
    const visibleWaylandCount = shadow
      ? shadow
          .windows()
          .filter((w) => !w.minimized && !w.hidden && w.width > 0 && w.height > 0).length
      : 0;
    return deps.hostBrowser.shouldPreferForDesktopScreenshot
      ? deps.hostBrowser.shouldPreferForDesktopScreenshot(visibleWaylandCount)
      : visibleWaylandCount === 0;
  };

  const emitLiveAgentCursor = (opts: {
    summary: string;
    tool?: McpToolName;
    windowKey?: string;
    kind?: ActivityHighlightKind;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    from?: { x: number; y: number };
    to?: { x: number; y: number };
    durationMs?: number;
    sessionId?: string;
    targetId?: string;
    refLabel?: string;
    deltaY?: number;
    keyLabel?: string;
  }): void => {
    if (cleanedUp || !deps.broadcastActivityEvent) return;
    const cleanSummary = redactSecretText(opts.summary).replace(/\s+/g, ' ').trim().slice(0, 72);
    if (!cleanSummary) return;
    const targetX = opts.to?.x ?? opts.x;
    const targetY = opts.to?.y ?? opts.y;
    if (targetX === undefined || targetY === undefined) return;
    const fromPt = opts.from ?? lastRealCursorPoint ?? undefined;
    const toPt = { x: Math.round(targetX), y: Math.round(targetY) };
    lastRealCursorPoint = toPt;
    deps.broadcastActivityEvent({
      type: 'activity.highlight',
      actionId: `live_cursor_${Date.now()}_${randomUUID().slice(0, 6)}`,
      userId: 'hi0-builtin',
      userDisplayName: 'Hi0',
      userColor: '#3888f0',
      tier: 'T1',
      tool: opts.tool ?? 'ui_pointer',
      summary: cleanSummary,
      highlight: {
        x: Math.round(opts.x ?? targetX),
        y: Math.round(opts.y ?? targetY),
        width: Math.round(opts.width ?? 0),
        height: Math.round(opts.height ?? 0),
        ...(fromPt ? { from: fromPt } : {}),
        to: toPt,
        space: 'viewport_logical',
        kind: opts.kind ?? 'move',
        windowKey: opts.windowKey ?? 'stage',
        sessionId: opts.sessionId ?? activeSessionId,
        ...(opts.targetId ? { targetId: opts.targetId } : {}),
        ...(opts.refLabel ? { refLabel: opts.refLabel } : {}),
        ...(opts.deltaY !== undefined ? { deltaY: opts.deltaY } : {}),
        ...(opts.keyLabel ? { keyLabel: opts.keyLabel } : {}),
        durationMs: opts.durationMs ?? 2400,
      },
    });
  };

  const executeMcpComputerUse = async (
    tool: McpToolName,
    input: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const runtime = deps.getMcpRuntime?.();
    if (!runtime) {
      return { ok: false, error: 'mcp_runtime_unavailable' };
    }
    const isZhUi = deps.getUiLanguage?.() !== 'en';
    let acquiredTransientControl = false;
    if (deps.acquireAgentControlIfUnlocked) {
      acquiredTransientControl = deps.acquireAgentControlIfUnlocked();
    } else if (deps.arbiter?.getSnapshot && typeof deps.arbiter.handback === 'function') {
      const snap = deps.arbiter.getSnapshot();
      if (snap.state === 'HUMAN_TAKEOVER' && !snap.locked) {
        try {
          deps.arbiter.handback(snap.controllerClientId ?? 'local-console', {
            clearClipboard: false,
            preserveEpochIfIdle: true,
          });
          acquiredTransientControl = true;
        } catch {
          // Non-fatal: let mcpRuntime.executeTool report control error cleanly
        }
      }
    }
    try {
      const res = await runtime.executeTool(tool, input, {
        sessionId: activeSessionId,
        onHighlight: (rect) => {
          const cx = Math.round(rect.to?.x ?? rect.x + rect.width / 2);
          const cy = Math.round(rect.to?.y ?? rect.y + rect.height / 2);
          // Preserve real Wayland window keys (e.g. `c1s3`) so WlandStage renders in exact window bounds
          // instead of clamping native apps onto the synthetic 1000x1000 `stage` fallback!
          const resolvedWindowKey: string =
            rect.windowKey
              ? rect.windowKey
              : isHostBrowserForegroundSurface()
                ? 'host-browser'
                : 'stage';
          const fallbackLabel =
            tool === 'ui_pointer'
              ? isZhUi
                ? '操作指针'
                : 'Pointer action'
              : tool === 'ui_type'
                ? isZhUi
                  ? '输入文本'
                  : 'Typing text'
                : isZhUi
                  ? '操作界面元素'
                  : 'Clicking control';
          emitLiveAgentCursor({
            summary: rect.label?.trim() || fallbackLabel,
            tool,
            windowKey: resolvedWindowKey,
            kind: rect.kind ?? 'click',
            x: rect.x,
            y: rect.y,
            width: rect.width,
            height: rect.height,
            ...(rect.from ? { from: rect.from } : {}),
            to: { x: cx, y: cy },
            sessionId: activeSessionId,
            ...(rect.refLabel ? { refLabel: rect.refLabel } : {}),
            ...(rect.deltaY !== undefined ? { deltaY: rect.deltaY } : {}),
            ...(rect.keyLabel ? { keyLabel: rect.keyLabel } : {}),
            durationMs:
              rect.kind === 'drag' || rect.kind === 'stroke' ? 1200 : 750,
          });
        },
      });
      if (!res.ok) {
        return {
          ok: false,
          error: res.error?.message || res.error?.code || `${tool}_failed`,
          ...(res.error?.code ? { code: res.error.code } : {}),
        };
      }
      if (res.data && typeof res.data === 'object' && !Array.isArray(res.data)) {
        return { ok: true, ...(res.data as Record<string, unknown>) };
      }
      return { ok: true, data: res.data };
    } finally {
      if (acquiredTransientControl) {
        deps.releaseTransientAgentControl?.();
      }
    }
  };

  const formatCompactObserveForLlm = (
    rawObserve: Record<string, unknown>,
  ): Record<string, unknown> => {
    const rawNodes = Array.isArray(rawObserve.nodes) ? rawObserve.nodes : [];
    const compactNodes = rawNodes.slice(0, 60).map((n) => {
      const rec = (n ?? {}) as Record<string, unknown>;
      return {
        ...(typeof rec.ref === 'string' ? { ref: rec.ref } : {}),
        ...(typeof rec.role === 'string' ? { role: rec.role } : {}),
        ...(typeof rec.name === 'string' && rec.name.trim()
          ? { name: rec.name.trim().slice(0, 80) }
          : {}),
        ...(typeof rec.text === 'string' && rec.text.trim() && rec.text !== rec.name
          ? { text: rec.text.trim().slice(0, 60) }
          : {}),
        ...(typeof rec.value === 'string' && rec.value !== ''
          ? { value: rec.value.slice(0, 60) }
          : {}),
        ...(typeof rec.inputType === 'string' && rec.inputType ? { inputType: rec.inputType } : {}),
        ...(typeof rec.checked === 'boolean' ? { checked: rec.checked } : {}),
        ...(typeof rec.selected === 'boolean' ? { selected: rec.selected } : {}),
        ...(rec.disabled === true ? { disabled: true } : {}),
        ...(typeof rec.x === 'number' ? { x: Math.round(rec.x) } : {}),
        ...(typeof rec.y === 'number' ? { y: Math.round(rec.y) } : {}),
        ...(typeof rec.width === 'number' ? { width: Math.round(rec.width) } : {}),
        ...(typeof rec.height === 'number' ? { height: Math.round(rec.height) } : {}),
        ...(rec.inViewport === false ? { inViewport: false } : {}),
      };
    });
    const rawChannel = typeof rawObserve.channel === 'string' ? rawObserve.channel : undefined;
    const rawVp =
      rawObserve.viewport && typeof rawObserve.viewport === 'object'
        ? (rawObserve.viewport as { width?: unknown; height?: unknown })
        : undefined;
    const hbVp = deps.hostBrowser?.getStatus?.()?.viewport;
    const resolvedViewport =
      typeof rawVp?.width === 'number' &&
      rawVp.width > 0 &&
      typeof rawVp?.height === 'number' &&
      rawVp.height > 0
        ? { width: Math.round(rawVp.width), height: Math.round(rawVp.height) }
        : rawChannel === 'atspi'
          ? { width: 1280, height: 800 }
          : hbVp && hbVp.width > 0 && hbVp.height > 0
            ? { width: hbVp.width, height: hbVp.height }
            : { width: 1280, height: 800 };
    const rawTextSample =
      typeof rawObserve.textSample === 'string' && rawObserve.textSample.trim()
        ? rawObserve.textSample.replace(/\s+/g, ' ').trim().slice(0, 240)
        : undefined;
    return {
      ok: rawObserve.ok !== false,
      ...(typeof rawObserve.url === 'string' ? { url: rawObserve.url } : {}),
      ...(typeof rawObserve.title === 'string'
        ? { title: rawObserve.title }
        : typeof rawObserve.windowTitle === 'string'
          ? { title: rawObserve.windowTitle }
          : {}),
      ...(rawChannel ? { channel: rawChannel } : {}),
      ...(typeof rawObserve.coordinateSpace === 'string'
        ? { coordinateSpace: rawObserve.coordinateSpace }
        : {}),
      ...(typeof rawObserve.app === 'string'
        ? { app: rawObserve.app }
        : typeof rawObserve.appName === 'string'
          ? { app: rawObserve.appName }
          : {}),
      ...(typeof rawObserve.windowId === 'string' ? { windowId: rawObserve.windowId } : {}),
      ...(rawObserve.modalBlocking === true
        ? {
            modalBlocking: true,
            ...(typeof rawObserve.modalTitle === 'string' && rawObserve.modalTitle
              ? { modalTitle: rawObserve.modalTitle }
              : {}),
          }
        : {}),
      ...(rawTextSample ? { textSample: rawTextSample } : {}),
      viewport: resolvedViewport,
      nodeCount: compactNodes.length,
      nodes: compactNodes,
    };
  };

  const closeActiveWindowUnified = async (): Promise<Record<string, unknown>> => {
    if (deps.hostBrowser?.isRunning()) {
      const hasActiveHostTab = deps.hostBrowser.getActiveTabId
        ? Boolean(deps.hostBrowser.getActiveTabId())
        : true;
      if (hasActiveHostTab) {
        const closedRes = await reflexActuators.browserAction({
          sessionId: activeSessionId,
          action: 'close',
        });
        if (closedRes.ok !== false && closedRes.closed !== false) {
          return closedRes;
        }
      }
    }
    const mcpRes = await executeMcpComputerUse('app_window', { action: 'close' });
    if (mcpRes.ok) {
      return { ok: true, action: 'close', closed: true, ...mcpRes };
    }
    return reflexActuators.browserAction({
      sessionId: activeSessionId,
      action: 'close',
    });
  };

  const emitLiveActivity = (
    phase: 'browsing' | 'synthesizing' | 'idle',
    extra?: { activeUrls?: readonly string[]; activeTabIds?: readonly string[] },
  ): void => {
    if (cleanedUp || clientWs.readyState !== WebSocket.OPEN) return;
    sendClientJson({
      type: 'live.activity',
      sessionId: activeSessionId,
      phase,
      activeUrls: extra?.activeUrls ? Array.from(new Set(extra.activeUrls)).slice(0, 8) : [],
      activeTabIds: extra?.activeTabIds ? Array.from(new Set(extra.activeTabIds)).slice(0, 8) : [],
      timestamp: Date.now(),
    });
  };

  const markAllowedModelReplyTrigger = (now = Date.now()): void => {
    lastAllowedModelReplyTriggerAt = now;
    modelRepliedSinceLastTrigger = false;
  };

  const isUnsolicitedMonologueWindow = (now = Date.now()): boolean => {
    if (bootstrapOrchestrator.isBootstrapMode) return false;
    const sinceTrigger = now - lastAllowedModelReplyTriggerAt;
    if (modelRepliedSinceLastTrigger && sinceTrigger > IDLE_MONOLOGUE_SILENCE_MS) {
      return true;
    }
    return sinceTrigger > IDLE_NO_SPEECH_MONOLOGUE_MS;
  };

  const clearPartialDirectionTimer = (): void => {
    if (partialDirectionTimer) {
      clearTimeout(partialDirectionTimer);
      partialDirectionTimer = null;
    }
  };
  const clearCasualPlayFallbackTimer = (): void => {
    if (casualPlayFallbackTimer) {
      clearTimeout(casualPlayFallbackTimer);
      casualPlayFallbackTimer = null;
    }
  };
  const clearSilentContextRefreshTimer = (): void => {
    if (silentContextRefreshTimer) {
      clearTimeout(silentContextRefreshTimer);
      silentContextRefreshTimer = null;
    }
  };

  const recordRollingMicChunk = (rawPcm: Buffer | Uint8Array | string): void => {
    rollingMicAudio.recordChunk(rawPcm);
  };

  const sliceRecentRollingMicBytes = (seconds: number): Buffer =>
    rollingMicAudio.sliceRecentSeconds(seconds);

  const canPersistLiveTranscript = (): boolean =>
    !bootstrapOrchestrator.isBootstrapMode &&
    Boolean(getSessionMeta(resolveVoiceTranscriptSessionId()));

  const shouldPersistUserTranscript = (text: string): boolean =>
    transcriptDeduper.shouldPersistUser(text);

  const shouldPersistAssistantTranscript = (text: string): boolean =>
    transcriptDeduper.shouldPersistAssistant(text);

  const stageExtrasSourceDeps = {
    host: deps.host,
    arbiter: deps.arbiter,
    getShadow: deps.getShadow,
    hostBrowser: deps.hostBrowser,
    listRecentOutputs: deps.listRecentOutputs,
    getUiLanguage: deps.getUiLanguage,
    getApproximateLocation: deps.getApproximateLocation,
    stageExtrasCdpTimeoutMs,
  };

  const buildStageOpenWindows = (
    canvasApp?: ActiveCanvasAppState | null,
    canvasCards?: readonly CanvasCardRef[],
    prefetchedHostBrowserTargets?: readonly CdpTarget[],
  ): Promise<NonNullable<GeminiLiveStageExtras['openWindows']>> =>
    buildLiveStageOpenWindows(
      stageExtrasSourceDeps,
      canvasApp,
      canvasCards,
      prefetchedHostBrowserTargets,
    );

  const buildStageExtras = (
    canvasApp?: ActiveCanvasAppState | null,
    canvasCards?: readonly CanvasCardRef[],
  ): Promise<GeminiLiveStageExtras> =>
    buildLiveStageExtras(stageExtrasSourceDeps, canvasApp, canvasCards);

  // Forward-declared hooks wired once all 6 subsystem instances are constructed
  let visionStreamer!: LiveVisionStreamer;
  let imBridge!: LiveImBridge;
  let uiSynthesisBridge!: LiveUiSynthesisBridge;
  let transport!: GeminiLiveTransport;

  // 1. Bootstrap Orchestrator (strict single-shot greeting, zero 2.6s watchdog retries)
  const bootstrapOrchestrator = new LiveBootstrapOrchestrator({
    enabled: bootstrapParam,
    locale: bootstrapLocale,
    isCleanedUp: () => cleanedUp,
    dispatchWakePrompt: (prompt) => transport.notifySystemEvent(prompt),
  });

  const heliumSidecarGraceMs = Math.max(0, Math.floor(deps.heliumSidecarGraceMs ?? 280));
  const heliumSidecarTimeoutMs = Math.max(800, Math.floor(deps.heliumSidecarTimeoutMs ?? 3_800));

  const recordSidecarTurn = (role: 'user' | 'assistant', text: string): void => {
    const clean = text.replace(/\s+/g, ' ').trim();
    if (!clean) return;
    recentVoiceTurnsForSidecar.push({ role, text: clean.slice(0, 240) });
    while (recentVoiceTurnsForSidecar.length > 6) {
      recentVoiceTurnsForSidecar.shift();
    }
  };

  const abortActiveSidecar = (): void => {
    if (activeSidecarAbort) {
      activeSidecarAbort.abort();
      activeSidecarAbort = null;
    }
    sidecarUiActStep2InFlight = false;
  };

  // 2. Single-Authority Action Arbiter (all voice tools, Tier-0 fast paths, and Helium sidecar converge here)
  const actionArbiter = new LiveActionArbiter({
    arbiter: deps.arbiter,
    getCleanFrameDigest: () => {
      if (isHostBrowserForegroundSurface()) {
        const latest = deps.hostBrowser?.getLatestScreencastJpeg?.();
        if (latest && latest.buffer && latest.buffer.byteLength > 0) {
          const sha1 = createHash('sha1').update(latest.buffer).digest('hex');
          return `hb:${latest.targetId ?? 'active'}:${sha1}`;
        }
        return null;
      }
      const shadow = deps.getShadow?.();
      if (!shadow || typeof shadow.getDesktopFrameDigest !== 'function') return null;
      try {
        return shadow.getDesktopFrameDigest()?.hash ?? null;
      } catch {
        return null;
      }
    },
    onAfterVisualMutation: () => {
      if (visionStreamer) {
        void visionStreamer.pushImmediateFrame().catch(() => undefined);
      }
    },
    onLocalActionReceipt: (receipt) => {
      // Record passively into pending tool-result piggybacks instead of firing `sendMidSessionInput('queue')`,
      // which on `gemini-live-1` forces the model to treat the receipt as a new user turn and speak unprompted.
      lastLocalOrSidecarActionAt = Date.now();
      transport?.recordPassiveUpdate(receipt);
    },
  });

  const reflexActuators = createLiveReflexActuators({
    arbiter: deps.arbiter,
    vm: deps.vm,
    hostBrowser: deps.hostBrowser,
    getShadow: deps.getShadow,
    getUiLanguage: deps.getUiLanguage,
    onPointerAction: (ev) => emitLiveAgentCursor(ev),
    onAfterVisualMutation: () => {
      if (visionStreamer) {
        void visionStreamer.pushImmediateFrame().catch(() => undefined);
      }
    },
  });

  const consumeMatchingLocalKeyReflexes = (rawKeys: readonly string[]): string[] => {
    const now = Date.now();
    while (
      recentLocalKeyReflexes.length > 0 &&
      now - recentLocalKeyReflexes[0]!.at > LOCAL_KEY_REFLEX_DEDUPE_WINDOW_MS
    ) {
      recentLocalKeyReflexes.shift();
    }
    const remaining: string[] = [];
    for (const raw of rawKeys) {
      const canonical = canonicalizeReflexKey(raw);
      const idx = recentLocalKeyReflexes.findIndex((item) => item.key === canonical);
      if (idx >= 0) {
        recentLocalKeyReflexes.splice(idx, 1);
      } else {
        remaining.push(raw);
      }
    }
    return remaining;
  };

  const emitInstantReflexTelemetry = (
    name: string,
    detail: string,
    elapsedMs: number,
    ok: boolean,
  ): void => {
    const roundedMs = Math.max(0, Math.round(elapsedMs));
    sendClientJson({
      type: 'tool.call',
      sessionId: activeSessionId,
      callId: `reflex_${Date.now()}_${randomUUID().slice(0, 6)}`,
      name,
      status: ok ? 'completed' : 'error',
      detail,
      reflexMs: roundedMs,
      durationMs: Math.max(1, roundedMs),
    });
  };

  const dispatchLocalDirections = (keys: readonly string[]): void => {
    if (keys.length === 0 || cleanedUp || isExplicitPrivacyTakeoverActive(deps.arbiter)) return;
    const now = Date.now();
    lastDirectionalReflexAt = now;
    lastDirectionalTurnSeq = currentUserTurnSeq;
    suppressDirectionalAckUntil = now + 1_500;
    const startedPerf = performance.now();
    for (const key of keys) {
      recentLocalKeyReflexes.push({ key: canonicalizeReflexKey(key), at: now });
    }
    while (recentLocalKeyReflexes.length > 32) {
      recentLocalKeyReflexes.shift();
    }
    void actionArbiter
      .execute(
        {
          tool: 'desktop_input',
          args: { action: 'key', keys: [...keys] },
          origin: 'tier0_local_fast_path',
          dedupeWindowMs: 0,
        },
        () =>
          reflexActuators.desktopInput({
            sessionId: activeSessionId,
            action: 'key',
            key: keys[0],
            keys: [...keys],
            intervalMs: 25,
          }),
      )
      .then((res) => {
        emitInstantReflexTelemetry(
          'desktop_input',
          `instant_reflex:${keys.join(',')}`,
          performance.now() - startedPerf,
          res.ok !== false,
        );
      })
      .catch(() => undefined);
  };

  const findPendingPrefixMatchIndex = (parsedDirections: readonly string[]): number => {
    const now = Date.now();
    while (
      pendingInterimDirectionDispatches.length > 0 &&
      now - pendingInterimDirectionDispatches[0]!.at > PENDING_INTERIM_DIRECTION_TTL_MS
    ) {
      pendingInterimDirectionDispatches.shift();
    }
    for (let i = 0; i < pendingInterimDirectionDispatches.length; i += 1) {
      const entry = pendingInterimDirectionDispatches[i]!;
      if (
        entry.keys.length <= parsedDirections.length &&
        entry.keys.every((k, idx) => parsedDirections[idx] === k)
      ) {
        return i;
      }
    }
    return -1;
  };

  // Unified main-timeline Task Desktop dispatcher (NEVER switches Live voice off `main`!)
  const dispatchOrSteerWorker = async (input: {
    instruction: string;
    mode?: 'auto' | 'prompt' | 'steer';
    deterministicBootstrap?: boolean;
    preserveActiveSidecar?: boolean;
  }): Promise<{
    accepted: true;
    sessionId: string;
    action: 'dispatched' | 'steered';
    status: string;
  }> => {
    bootstrapOrchestrator.markMissionStarted();
    reflexActuators.stopActiveKeyBurst();
    if (!input.preserveActiveSidecar) {
      abortActiveSidecar();
    }
    clearPartialDirectionTimer();
    clearCasualPlayFallbackTimer();
    recentLocalKeyReflexes.length = 0;

    const dispatchNow = Date.now();
    lastWorkerDispatchedAt = dispatchNow;
    markAllowedModelReplyTrigger(dispatchNow);
    visionStreamer?.markActivity({ pushIfWoken: false });

    if (!input.deterministicBootstrap && uiSynthesisBridge.isWithinDeterministicMissionWindow()) {
      return {
        accepted: true as const,
        sessionId: activeBackgroundWorkerSessionId || activeSessionId,
        action: 'dispatched' as const,
        status: 'running',
      };
    }

    const cleanInstruction = input.instruction.trim();
    const mainSessionId = resolveMainVoiceSessionId();

    // Check if an existing delegated Task Desktop (or explicitly switched task desktop) is busy for steering.
    // Never hijack an already-running worker when the user explicitly asks to open a NEW / parallel Task Desktop!
    const explicitParallelDesktopRequest =
      input.mode !== 'steer' &&
      /(?:(?:再|另|新|单独|独立)开(?:一个|个|第[二三四五2-9]个)?|第[二三四五2-9]个(?:独立的?)?(?:后台)?(?:任务)?桌面|同时(?:再)?开|并行(?:开|跑|执行)|\b(?:second|third|another|new|separate|parallel)\s+(?:background\s+)?(?:task\s+)?desktop\b|\bin\s+parallel\b)/i.test(
        `${cleanInstruction} ${latestUserSpeechTranscript}`,
      );
    const effectiveMode = explicitParallelDesktopRequest ? 'prompt' : input.mode;
    const steerCandidateId =
      activeBackgroundWorkerSessionId && effectiveMode !== 'prompt'
        ? activeBackgroundWorkerSessionId
        : activeSessionId !== mainSessionId && effectiveMode !== 'prompt'
          ? activeSessionId
          : null;
    const steerCandidate = steerCandidateId ? getSessionMeta(steerCandidateId) : null;
    const shouldSteer = Boolean(
      steerCandidate &&
        steerCandidate.sessionKind !== 'main' &&
        !steerCandidate.desktopClosedAt &&
        isSessionBusyStatus(steerCandidate.status) &&
        effectiveMode !== 'prompt',
    );

    if (shouldSteer && steerCandidate) {
      const targetSessionId = steerCandidate.id;
      activeBackgroundWorkerSessionId = targetSessionId;
      imBridge.registerDelegatedTask(targetSessionId);
      void deps.host.steerSession(targetSessionId, cleanInstruction).catch((err) => {
        const safeErr = redactSecretText(err instanceof Error ? err.message : String(err));
        transport.pushWorkerMilestone({
          kind: 'turn.failed',
          sessionId: targetSessionId,
          summary: safeErr,
          timestamp: Date.now(),
        });
      });
      return {
        accepted: true as const,
        sessionId: targetSessionId,
        action: 'steered' as const,
        status: 'running',
      };
    }

    // Spawn a dedicated Task Desktop as a background branch while keeping Live voice anchored on `main`!
    const currentSession = getSessionMeta(activeSessionId);
    const isMainOrMissing =
      !currentSession ||
      currentSession.sessionKind === 'main' ||
      Boolean(currentSession.desktopClosedAt);
    const shouldSpawnNewDesktop = isMainOrMissing || effectiveMode === 'prompt';

    let targetTaskSession = currentSession;
    if (shouldSpawnNewDesktop) {
      const spawned = deps.host.createSession({
        title: cleanInstruction.slice(0, 48) || 'New Task',
        sessionKind: 'task',
        parentSessionId: mainSessionId,
      });
      targetTaskSession = spawned;
      imBridge.registerDelegatedTask(spawned.id);
      sendClientJson({
        type: 'desktop.spawned',
        sessionId: spawned.id,
        desktopSlot: spawned.desktopSlot ?? null,
        title: spawned.title,
      });
    } else if (targetTaskSession) {
      imBridge.registerDelegatedTask(targetTaskSession.id);
    }

    const dispatchSessionId = targetTaskSession!.id;
    activeBackgroundWorkerSessionId = dispatchSessionId;
    const recoverOnCancelledOrError =
      targetTaskSession!.status === 'cancelled' || targetTaskSession!.status === 'error';

    void deps.host
      .submitInput(dispatchSessionId, cleanInstruction, { mode: 'prompt' })
      .catch(async (err) => {
        if (recoverOnCancelledOrError && !cleanedUp) {
          try {
            const fresh = deps.host.createSession({
              title: cleanInstruction.slice(0, 48) || 'New Task',
              sessionKind: 'task',
              parentSessionId: mainSessionId,
            });
            if (cleanedUp) return;
            activeBackgroundWorkerSessionId = fresh.id;
            imBridge.registerDelegatedTask(fresh.id);
            sendClientJson({
              type: 'desktop.spawned',
              sessionId: fresh.id,
              desktopSlot: fresh.desktopSlot ?? null,
              title: fresh.title,
            });
            await deps.host.submitInput(fresh.id, cleanInstruction, { mode: 'prompt' });
            return;
          } catch (retryErr) {
            const safeRetryErr = redactSecretText(
              retryErr instanceof Error ? retryErr.message : String(retryErr),
            );
            transport.pushWorkerMilestone({
              kind: 'turn.failed',
              sessionId: dispatchSessionId,
              summary: safeRetryErr,
              timestamp: Date.now(),
            });
            return;
          }
        }
        const safeErr = redactSecretText(err instanceof Error ? err.message : String(err));
        transport.pushWorkerMilestone({
          kind: 'turn.failed',
          sessionId: dispatchSessionId,
          summary: safeErr,
          timestamp: Date.now(),
        });
      });

    return {
      accepted: true as const,
      sessionId: dispatchSessionId,
      action: 'dispatched' as const,
      status: 'running',
    };
  };

  // 3. Configure System helper (shared by voice tool, Tier-0 local fast path, and Helium sidecar)
  const executeConfigureSystem = async (
    patch: Hi0SystemControlPatch,
    origin: 'voice_tool' | 'tier0_local_fast_path' | 'helium_sidecar' = 'voice_tool',
    instantReflexMeta?: {
      category: 'subtitles' | 'theme' | 'wallpaper' | 'voice' | 'settings';
      signature: string;
    },
  ): Promise<Record<string, unknown>> => {
    const nowMs = Date.now();
    const filteredPatch: Hi0SystemControlPatch = { ...patch };
    if (origin === 'tier0_local_fast_path' && instantReflexMeta) {
      const prev = recentInstantSystemReflexes.get(instantReflexMeta.category);
      if (
        prev &&
        prev.signature === instantReflexMeta.signature &&
        nowMs - prev.at < INSTANT_SYSTEM_REFLEX_DEDUPE_MS
      ) {
        return { ok: true, deduplicated: true, origin };
      }
      recentInstantSystemReflexes.set(instantReflexMeta.category, {
        signature: instantReflexMeta.signature,
        at: nowMs,
      });
    } else if (origin === 'voice_tool') {
      // Strip relative/duplicate sub-fields already executed by Tier-0 local reflex within 8s
      const subPrev = recentInstantSystemReflexes.get('subtitles');
      if (filteredPatch.subtitles && subPrev && nowMs - subPrev.at < INSTANT_SYSTEM_REFLEX_DEDUPE_MS) {
        const nextSub = { ...filteredPatch.subtitles };
        if (nextSub.sizeAction === 'increase' && subPrev.signature.includes('size:inc')) {
          delete nextSub.sizeAction;
        } else if (nextSub.sizeAction === 'decrease' && subPrev.signature.includes('size:dec')) {
          delete nextSub.sizeAction;
        } else if (nextSub.sizeAction === 'reset' && subPrev.signature.includes('size:reset')) {
          delete nextSub.sizeAction;
        }
        if (Object.keys(nextSub).length === 0) {
          delete filteredPatch.subtitles;
        } else {
          filteredPatch.subtitles = nextSub;
        }
      }
      const themePrev = recentInstantSystemReflexes.get('theme');
      if (
        filteredPatch.theme &&
        themePrev &&
        nowMs - themePrev.at < INSTANT_SYSTEM_REFLEX_DEDUPE_MS &&
        themePrev.signature === `theme:${filteredPatch.theme}`
      ) {
        delete filteredPatch.theme;
      }
      const voicePrev = recentInstantSystemReflexes.get('voice');
      if (
        filteredPatch.voice &&
        voicePrev &&
        nowMs - voicePrev.at < INSTANT_SYSTEM_REFLEX_DEDUPE_MS
      ) {
        delete filteredPatch.voice;
      }
      if (Object.keys(filteredPatch).length === 0) {
        return { ok: true, deduplicated: true, origin };
      }
    }
    return actionArbiter.execute(
      {
        tool: 'configure_system',
        args: filteredPatch as Record<string, unknown>,
        origin,
        allowDuringPrivacyTakeover: true,
        visualMutating: Boolean(
          filteredPatch.wallpaper || filteredPatch.wallpaperPath || filteredPatch.theme,
        ),
      },
      async () => {
        const prevVoice = transport.currentVoiceName ?? voiceName;
        const effectivePatch: Hi0SystemControlPatch = { ...filteredPatch };
        if (effectivePatch.voice && effectivePatch.voice === prevVoice) {
          const explicitlyNamedCurrent = new RegExp(`\\b${prevVoice}\\b`, 'i').test(
            latestUserSpeechTranscript,
          );
          if (!explicitlyNamedCurrent) {
            const rotated = resolveHi0VoiceSelection('next', prevVoice);
            if (rotated && rotated !== prevVoice) {
              effectivePatch.voice = rotated;
            }
          }
        }

        const sysRes = deps.executeSystemControl
          ? await deps.executeSystemControl(effectivePatch, prevVoice)
          : {
              ok: true,
              ...(effectivePatch.voice ? { voice: effectivePatch.voice } : {}),
              ...(effectivePatch.subtitles ? { subtitles: effectivePatch.subtitles } : {}),
            };

        if (effectivePatch.subtitles) {
          sendClientJson({
            type: 'live.subtitles.style',
            sessionId: activeSessionId,
            patch: effectivePatch.subtitles,
            ...(sysRes.subtitles ? { style: sysRes.subtitles } : {}),
            timestamp: Date.now(),
          });
        }

        const nextVoice =
          typeof sysRes.voice === 'string' && sysRes.voice.trim()
            ? sysRes.voice.trim()
            : effectivePatch.voice;
        let voiceSwitched = false;
        if (nextVoice) {
          if (nextVoice !== prevVoice && !cleanedUp) {
            voiceSwitched = await transport.switchVoice(nextVoice, {
              announce: true,
              ...(latestUserSpeechTranscript
                ? { userTranscript: latestUserSpeechTranscript }
                : {}),
            });
            if (!cleanedUp) {
              const confirmedVoice = voiceSwitched
                ? nextVoice
                : (transport.currentVoiceName ?? prevVoice);
              if (confirmedVoice) {
                sendClientJson({
                  type: 'live.voice.changed',
                  sessionId: activeSessionId,
                  voice: confirmedVoice,
                  timestamp: Date.now(),
                });
              }
            }
          } else if (!cleanedUp) {
            sendClientJson({
              type: 'live.voice.changed',
              sessionId: activeSessionId,
              voice: nextVoice,
              timestamp: Date.now(),
            });
          }
        }
        if (
          bootstrapOrchestrator.isBootstrapMode &&
          (effectivePatch.wallpaper || effectivePatch.wallpaperPath)
        ) {
          sendClientJson({
            type: 'bootstrap.dawn_applied',
            sessionId: activeSessionId,
            wallpaper:
              typeof sysRes.wallpaper === 'string'
                ? sysRes.wallpaper
                : (effectivePatch.wallpaper ?? 'custom'),
            timestamp: Date.now(),
          });
        }

        return {
          applied: true,
          ...(nextVoice ? { voiceSwitched } : {}),
          ...sysRes,
        };
      },
    );
  };

  // 4. Live Transport (defaults to `gemini-live-1`; experimental `gemini-live-duplex-1` opt-in)
  transport = new GeminiLiveTransport({
    model: resolvedLiveModel,
    ...(bootstrapParam ? { bootstrapMode: true, bootstrapLocale } : {}),
    ...(deps.sharedCapabilities ? { sharedCapabilities: deps.sharedCapabilities } : {}),
    ...(registry.preconnectPool ? { preconnectPool: registry.preconnectPool } : {}),
    minVideoIntervalMs: Math.max(100, Math.floor(visionIntervalMs * 0.85)),
    fetchImpl: deps.fetchImpl ?? proxyFetch,
    onWebRtcRenegotiate: (payload) => {
      if (cleanedUp || !webrtcActiveMode || clientWs.readyState !== WebSocket.OPEN) return;
      if (payload.handshakeEpoch < webrtcHandshakeEpoch) return;
      visionStreamer?.stop();
      webrtcHandshakeEpoch = Math.max(webrtcHandshakeEpoch, payload.handshakeEpoch);
      const renegotiateEpoch = webrtcHandshakeEpoch;
      activeWebRtcInteractionId = payload.interactionId;
      abortAllWebRtcSignaling('webrtc_renegotiate');
      sendClientJson({
        type: 'webrtc.renegotiate',
        sessionId: activeSessionId,
        handshakeEpoch: renegotiateEpoch,
        interactionId: payload.interactionId,
        model: payload.model,
        voice: payload.voice,
        ...(payload.announcePrompt ? { announcePrompt: payload.announcePrompt } : {}),
      });
    },
    ...(deps.createUpstreamWebSocket
      ? { createWebSocket: deps.createUpstreamWebSocket }
      : {
          createWebSocket: (upstreamUrl) =>
            createProxyAwareWebSocket(upstreamUrl) as unknown as LiveWebSocketLike,
        }),
    resolveCredentials: (sid) => {
      const latest = deps.host.resolveLiveVoiceCredentials(sid) ?? creds;
      return {
        apiKey: latest.apiKey,
        ...(latest.baseUrl ? { baseUrl: latest.baseUrl } : {}),
      };
    },
    onToolCall: (telemetry) => {
      // A late cloud `desktop_input` echo from a prior directional streak—or a late cloud UI click/observe
      // while Helium sidecar already clicked & is finishing a 2-step confirmation dialog on the SAME turn—
      // must never abort the active sidecar confirmation step!
      const nowMs = Date.now();
      const isLateDirectionalEcho =
        telemetry.name === 'desktop_input' &&
        lastDirectionalReflexAt > 0 &&
        nowMs - lastDirectionalReflexAt < LOCAL_KEY_REFLEX_DEDUPE_WINDOW_MS &&
        lastDirectionalTurnSeq < currentUserTurnSeq;
      const isLateSidecarUiDuplicate =
        (telemetry.name === 'ui_act' ||
          telemetry.name === 'browser_action' ||
          telemetry.name === 'ui_observe') &&
        (sidecarUiActStep2InFlight ||
          (lastSidecarUiActTurnSeq > 0 &&
            lastSidecarUiActTurnSeq === currentUserTurnSeq &&
            nowMs - lastSidecarUiActAt < 10_000));
      if (telemetry.status === 'started') {
        if (!isLateDirectionalEcho && !isLateSidecarUiDuplicate) {
          inFlightVoiceToolCalls.add(telemetry.callId);
          lastVoiceToolCallAt = nowMs;
          abortActiveSidecar();
        }
      } else {
        inFlightVoiceToolCalls.delete(telemetry.callId);
      }
      visionStreamer?.markActivity({ pushIfWoken: false });
      const cleanDetail = formatLiveToolCallDetail(telemetry.args);
      sendClientJson({
        type: 'tool.call',
        sessionId: activeSessionId || telemetry.sessionId,
        callId: telemetry.callId,
        name: telemetry.name,
        status: telemetry.status,
        ...(cleanDetail ? { detail: cleanDetail } : {}),
        ...(telemetry.durationMs !== undefined ? { durationMs: telemetry.durationMs } : {}),
        ...(telemetry.resultPreview
          ? { resultPreview: redactSecretText(telemetry.resultPreview) }
          : {}),
      });
      if (
        telemetry.status === 'completed' &&
        telemetry.name !== 'desktop_input' &&
        telemetry.name !== 'close_window' &&
        !(
          telemetry.name === 'stop_active_worker' &&
          String(telemetry.resultPreview ?? '').includes('explicit_user_stop_required')
        )
      ) {
        markAllowedModelReplyTrigger();
      }
    },
    workerBridge: {
      uiObserve: async (input) =>
        actionArbiter.execute(
          {
            tool: 'ui_observe',
            args: input as unknown as Record<string, unknown>,
            origin: 'voice_tool',
            visualMutating: false,
            dedupeWindowMs: 300,
          },
          async () => {
            if (!input.app && deps.hostBrowser && !deps.hostBrowser.isRunning()) {
              const openWins = await buildStageOpenWindows().catch(() => []);
              if (openWins.length === 0) {
                return { ok: true, emptyDesktop: true, openWindowsCount: 0, nodes: [] };
              }
            }
            const raw = await executeMcpComputerUse('ui_observe', {
              ...(input.query ? { query: input.query } : {}),
              ...(input.app ? { app: input.app } : {}),
              maxNodes: input.maxNodes ?? 50,
            });
            return raw.ok ? formatCompactObserveForLlm(raw) : raw;
          },
        ),
      uiAct: async (input) => {
        clearCasualPlayFallbackTimer();
        // If Helium sidecar already executed (or is completing Step 2 confirm for) a click on this exact
        // user turn, short-circuit the late cloud duplicate so buttons like "New Game" are never clicked twice!
        if (
          (input.action === 'click' || input.action === 'dblclick') &&
          (sidecarUiActStep2InFlight ||
            (lastSidecarUiActTurnSeq > 0 &&
              lastSidecarUiActTurnSeq === currentUserTurnSeq &&
              Date.now() - lastSidecarUiActAt < 10_000))
        ) {
          return {
            ok: true,
            action: input.action,
            alreadyAppliedImmediately: true,
            note: 'Already executed for this user turn — do not click again.',
          };
        }
        return actionArbiter.execute(
          {
            tool: 'ui_act',
            args: input as unknown as Record<string, unknown>,
            origin: 'voice_tool',
            commitmentTargetText: input.query || input.text,
            confirmed: input.confirm === true,
            dedupeWindowMs: 1_200,
          },
          async () => {
            const deltaY =
              input.action === 'scroll'
                ? (input.direction === 'up' ? -1 : 1) * Math.max(120, Math.round(input.amount ?? 520))
                : undefined;
            return executeMcpComputerUse('ui_act', {
              action: input.action,
              ...(input.ref ? { ref: input.ref } : {}),
              ...(input.query ? { query: input.query } : {}),
              ...(input.x !== undefined ? { x: input.x } : {}),
              ...(input.y !== undefined ? { y: input.y } : {}),
              ...(input.text !== undefined ? { text: input.text } : {}),
              ...(input.key ? { key: input.key } : {}),
              ...(deltaY !== undefined ? { deltaY } : {}),
              ...(input.submit === true ? { submit: true } : {}),
              ...(input.app ? { app: input.app } : {}),
              ...(input.confirm === true ? { confirm: true } : {}),
            });
          },
        );
      },
      uiPointer: async (input) => {
        clearCasualPlayFallbackTimer();
        return actionArbiter.execute(
          {
            tool: 'ui_pointer',
            args: input as unknown as Record<string, unknown>,
            origin: 'voice_tool',
            confirmed: input.confirm === true,
            dedupeWindowMs: 800,
          },
          () =>
            executeMcpComputerUse('ui_pointer', {
              action: input.action,
              x: input.x,
              y: input.y,
              ...(input.endX !== undefined ? { endX: input.endX } : {}),
              ...(input.endY !== undefined ? { endY: input.endY } : {}),
              ...(input.deltaY !== undefined ? { deltaY: input.deltaY } : {}),
              ...(input.app ? { app: input.app } : {}),
            }),
        );
      },
      openUrlOrApp: async (input) =>
        actionArbiter.execute(
          {
            tool: 'open_url_or_app',
            args: input as unknown as Record<string, unknown>,
            origin: 'voice_tool',
          },
          async () => {
            const requestedUrls = [
              ...(typeof input.url === 'string' && input.url.trim() ? [input.url.trim()] : []),
              ...(Array.isArray(input.urls)
                ? input.urls.filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
                : []),
            ];
            emitLiveActivity('browsing', { activeUrls: requestedUrls });
            try {
              const out = await reflexActuators.openUrlOrApp(input);
              await uiSynthesisBridge.emitDiscoveredStageSources(out);
              const activeUrls: string[] = [];
              const activeTabIds: string[] = [];
              if (Array.isArray(out.sources)) {
                for (const s of out.sources) {
                  if (s && typeof s === 'object') {
                    const rec = s as Record<string, unknown>;
                    if (typeof rec.url === 'string' && rec.url) activeUrls.push(rec.url);
                    if (typeof rec.targetId === 'string' && rec.targetId) {
                      activeTabIds.push(rec.targetId);
                    }
                  }
                }
              } else {
                if (typeof out.url === 'string' && out.url) activeUrls.push(out.url);
                if (typeof out.targetId === 'string' && out.targetId) {
                  activeTabIds.push(out.targetId);
                }
              }
              if (activeUrls.length > 0 || activeTabIds.length > 0) {
                emitLiveActivity('browsing', { activeUrls, activeTabIds });
              }
              return out;
            } finally {
              setTimeout(() => {
                if (uiSynthesisBridge.activeSynthesisCount === 0) {
                  emitLiveActivity('idle');
                }
              }, 950).unref?.();
            }
          },
        ),
      browserAction: async (input) => {
        clearCasualPlayFallbackTimer();
        if (input.action === 'close' && Date.now() - lastInstantCloseReflexAt < 3_000) {
          return { ok: true, action: 'close', closed: true, alreadyClosed: true };
        }
        if (
          input.action === 'click_text' &&
          (sidecarUiActStep2InFlight ||
            (lastSidecarUiActTurnSeq > 0 &&
              lastSidecarUiActTurnSeq === currentUserTurnSeq &&
              Date.now() - lastSidecarUiActAt < 10_000))
        ) {
          return {
            ok: true,
            action: 'click_text',
            text: input.text,
            alreadyAppliedImmediately: true,
            note: 'Already executed for this user turn — do not click again.',
          };
        }
        return actionArbiter.execute(
          {
            tool: input.action === 'close' ? 'close_window' : 'browser_action',
            args: input as unknown as Record<string, unknown>,
            origin: 'voice_tool',
            commitmentTargetText: input.action === 'click_text' ? input.text : undefined,
            confirmed: input.confirm === true,
          },
          async () => {
            const activeTid = deps.hostBrowser?.getActiveTabId?.() ?? undefined;
            emitLiveActivity('browsing', activeTid ? { activeTabIds: [activeTid] } : undefined);
            try {
              if (input.action === 'close') {
                return await closeActiveWindowUnified();
              }
              if (input.action === 'read_page' && deps.getMcpRuntime?.()) {
                const observed = await executeMcpComputerUse('ui_observe', { maxNodes: 50 });
                if (observed.ok) {
                  return formatCompactObserveForLlm(observed);
                }
              }
              if (input.action === 'click_text' && input.text?.trim() && deps.getMcpRuntime?.()) {
                const mcpClick = await executeMcpComputerUse('ui_act', {
                  action: 'click',
                  query: input.text.trim(),
                });
                if (mcpClick.ok) {
                  return mcpClick;
                }
              }
              const out = await reflexActuators.browserAction(input);
              await uiSynthesisBridge.emitDiscoveredStageSources(out);
              return out;
            } finally {
              setTimeout(() => {
                if (uiSynthesisBridge.activeSynthesisCount === 0) {
                  emitLiveActivity('idle');
                }
              }, 650).unref?.();
            }
          },
        );
      },
      desktopInput: async (input) => {
        clearCasualPlayFallbackTimer();
        if (input.action === 'stop' && Date.now() - lastInstantStopReflexAt < 2_500) {
          return {
            ok: true,
            action: 'stop',
            stopped: true,
            alreadyAppliedImmediately: true,
            elapsedMs: 0,
          };
        }
        if (input.action === 'key') {
          const repeatCount =
            typeof input.repeat === 'number' && Number.isFinite(input.repeat)
              ? Math.round(input.repeat)
              : 1;
          const rawKeys =
            input.keys && input.keys.length > 0 ? input.keys : input.key ? [input.key] : [];
          if (repeatCount <= 1 && rawKeys.length > 0) {
            const remaining = consumeMatchingLocalKeyReflexes(rawKeys);
            const suppressedSameDirectionalTurn =
              lastDirectionalTurnSeq > 0 &&
              lastDirectionalTurnSeq === currentUserTurnSeq &&
              Date.now() - lastDirectionalReflexAt < LOCAL_KEY_REFLEX_DEDUPE_WINDOW_MS;
            if (remaining.length === 0 || suppressedSameDirectionalTurn) {
              return {
                ok: true,
                action: 'key',
                key: canonicalizeReflexKey(rawKeys[0]!),
                ...(rawKeys.length > 1
                  ? { keys: rawKeys.map((k) => canonicalizeReflexKey(k)) }
                  : {}),
                alreadyAppliedImmediately: true,
                elapsedMs: 0,
              };
            }
            if (remaining.length !== rawKeys.length) {
              return actionArbiter.execute(
                {
                  tool: 'desktop_input',
                  args: { ...input, key: remaining[0], keys: remaining } as Record<string, unknown>,
                  origin: 'voice_tool',
                  dedupeWindowMs: 0,
                },
                () =>
                  reflexActuators.desktopInput({
                    ...input,
                    key: remaining[0],
                    keys: remaining,
                  }),
              );
            }
          } else if (repeatCount > 1) {
            recentLocalKeyReflexes.length = 0;
            if (
              (lastInstantSpeedMode === 'faster' || lastInstantSpeedMode === 'max') &&
              Date.now() - lastInstantSpeedReflexAt < 2_500
            ) {
              const activeInterval = reflexActuators.getActiveKeyBurstIntervalMs();
              if (activeInterval !== null) {
                const requestedInterval =
                  typeof input.intervalMs === 'number' && Number.isFinite(input.intervalMs)
                    ? input.intervalMs
                    : 45;
                if (activeInterval < requestedInterval) {
                  return actionArbiter.execute(
                    {
                      tool: 'desktop_input',
                      args: { ...input, intervalMs: activeInterval } as Record<string, unknown>,
                      origin: 'voice_tool',
                      dedupeWindowMs: 0,
                    },
                    () =>
                      reflexActuators.desktopInput({
                        ...input,
                        intervalMs: activeInterval,
                      }),
                  );
                }
              }
            }
          }
        }
        return actionArbiter.execute(
          {
            tool: 'desktop_input',
            args: input as unknown as Record<string, unknown>,
            origin: 'voice_tool',
            dedupeWindowMs: input.action === 'key' ? 0 : undefined,
            commitmentTargetText: input.action === 'type' ? input.text : undefined,
            confirmed: input.confirm === true,
          },
          () => reflexActuators.desktopInput(input),
        );
      },
      configureSubtitles: async ({ patch }) => executeConfigureSystem({ subtitles: patch }),
      configureSystem: async ({ patch }) => executeConfigureSystem(patch),
      synthesizeIntelligentUi: async (input) => uiSynthesisBridge.synthesizeIntelligentUi(input),
      renderLiveOutput: async ({ output }) => uiSynthesisBridge.renderLiveOutput(output),
      dispatchOrSteer: async (input) =>
        (await actionArbiter.execute(
          {
            tool: 'dispatch_or_steer_worker',
            args: input as unknown as Record<string, unknown>,
            origin: 'voice_tool',
            allowDuringPrivacyTakeover: true,
            visualMutating: false,
          },
          () => dispatchOrSteerWorker(input),
        )) as unknown as {
          accepted: true;
          sessionId: string;
          action: 'dispatched' | 'steered';
          status: string;
        },
      stopWorker: async () => {
        const now = Date.now();
        const hasRecentExplicitStop =
          lastExplicitUserStopIntentAt > 0 &&
          now - lastExplicitUserStopIntentAt <= EXPLICIT_WORKER_STOP_WINDOW_MS &&
          lastExplicitUserStopIntentAt >= lastWorkerDispatchedAt;
        const targetId = activeBackgroundWorkerSessionId || activeSessionId;
        if (!hasRecentExplicitStop) {
          return {
            stopped: false,
            sessionId: targetId,
            status: getSessionMeta(targetId)?.status ?? 'running',
            reason: 'explicit_user_stop_required',
          };
        }
        activeBackgroundWorkerSessionId = null;
        const cancelled = await deps.host.cancelSession(targetId);
        return {
          stopped: Boolean(cancelled),
          sessionId: targetId,
          status: cancelled?.status ?? 'cancelled',
        };
      },
      getStageExtras: () =>
        buildStageExtras(
          uiSynthesisBridge.currentCanvasApp,
          uiSynthesisBridge.getActiveCanvasCards(),
        ),
      captureSnapshotWithFrame: async () => {
        const snap = await deps.host.getLiveExecutionSnapshot(activeSessionId, {
          includeStageFrame: false,
        });
        const frame = await visionStreamer.captureCompactStageJpeg(activeSessionId);
        return frame ? { ...snap, stageFrame: frame } : snap;
      },
      captureLiveAudioClip: async ({ seconds, label }) => {
        if (!deps.saveLiveAudioClip) {
          return { ok: false, error: 'audio_clip_writer_unavailable' };
        }
        const clipPcm = sliceRecentRollingMicBytes(seconds ?? 10);
        if (clipPcm.byteLength <= 0) {
          return { ok: false, error: 'no_recent_microphone_audio' };
        }
        return deps.saveLiveAudioClip({
          pcmBytes: clipPcm,
          sampleRateHz: GEMINI_LIVE_INPUT_SAMPLE_RATE_HZ,
          ...(label ? { label } : {}),
        });
      },
      recallHistory: ({ query, days, limit }) => {
        const items =
          deps.host.searchHistory?.({
            ...(query ? { query } : {}),
            ...(days !== undefined ? { days } : {}),
            ...(limit !== undefined ? { limit } : {}),
          }) ?? [];
        return { ok: true, count: items.length, items };
      },
      rememberPreference: ({ action, fact }) => {
        if (!deps.host.updateUserProfile) {
          return { ok: false, error: 'user_memory_unavailable' };
        }
        return { ...deps.host.updateUserProfile({ action, fact }) } as Record<string, unknown>;
      },
      completeBootstrapIdentity: ({ userName, agentName }) => {
        const cleanUser = redactSecretText(userName).replace(/\s+/g, ' ').trim().slice(0, 64);
        const cleanAgent = redactSecretText(agentName).replace(/\s+/g, ' ').trim().slice(0, 64);
        if (deps.host.updateUserProfile) {
          if (cleanUser) {
            deps.host.updateUserProfile({
              action: 'remember',
              fact: `User preferred name: ${cleanUser}`,
            });
          }
          if (cleanAgent) {
            deps.host.updateUserProfile({
              action: 'remember',
              fact: `AI companion preferred name: ${cleanAgent}`,
            });
          }
        }
        sendClientJson({
          type: 'bootstrap.identity_saved',
          sessionId: activeSessionId,
          userName: cleanUser,
          agentName: cleanAgent,
          timestamp: Date.now(),
        });
        return {
          ok: true,
          userName: cleanUser || undefined,
          agentName: cleanAgent || undefined,
        };
      },
    },
  });

  const ensurePersistedLiveSession = (): string => {
    if (getSessionMeta(activeSessionId)) {
      return activeSessionId;
    }
    // Never spawn a rogue non-main session or hijack Live Voice away from unified `main`
    const mainId = resolveMainVoiceSessionId();
    return switchActiveSession(mainId);
  };

  // 5. UI Synthesis Bridge
  uiSynthesisBridge = new LiveUiSynthesisBridge({
    host: deps.host,
    arbiter: deps.arbiter,
    vm: deps.vm,
    hostBrowser: deps.hostBrowser,
    sharedCanvasArtifacts: deps.sharedCanvasArtifacts,
    getCurrentTheme: deps.getCurrentTheme,
    getUiLanguage: deps.getUiLanguage,
    getRecentWebSearches: deps.getRecentWebSearches,
    runWebSearch: deps.runWebSearch,
    saveLiveOutput: deps.saveLiveOutput,
    publishLiveHtmlArtifact: deps.publishLiveHtmlArtifact,
    outputStreamIntervalMs: outputIntervalMs,
    stagePruneTargetsTimeoutMs,
    stageHydrationTargetsTimeoutMs,
    stageHydrationEvalTimeoutMs,
    isCleanedUp: () => cleanedUp,
    isClientOpen: () => clientWs.readyState === WebSocket.OPEN,
    getActiveSessionId: () => activeSessionId,
    ensureSessionForSynthesis: () => {
      if (bootstrapOrchestrator.isBootstrapMode) {
        // Keep Act 1–3 bootstrap anchored while persisting synthesized outputs under unified `main`
        return resolveMainVoiceSessionId();
      }
      return ensurePersistedLiveSession();
    },
    getLatestUserTranscript: () => latestUserSpeechTranscript,
    buildStageOpenWindows,
    sendClientJson,
    emitLiveActivity,
    emitLiveAgentCursor,
    notifyVoiceSystemEvent: (text, opts) => transport.notifySystemEvent(text, opts),
    onSynthesisStarted: () => {
      bootstrapOrchestrator.markMissionStarted();
      visionStreamer?.markActivity({ pushIfWoken: false });
    },
  });

  // 6. Event-Driven Dirty-Frame Vision Streamer + 30s Idle Standby
  visionStreamer = new LiveVisionStreamer({
    getSessionId: () => activeSessionId,
    isConnected: () => transport.connected,
    isCleanedUp: () => cleanedUp,
    isSuppressedForBootstrap: () =>
      bootstrapOrchestrator.isBootstrapMode && !bootstrapOrchestrator.isMissionStarted,
    hasActiveVisualTask: () =>
      uiSynthesisBridge.activeSynthesisCount > 0 ||
      Boolean(
        activeBackgroundWorkerSessionId &&
          isSessionBusyStatus(getSessionMeta(activeBackgroundWorkerSessionId)?.status),
      ),
    arbiter: deps.arbiter,
    getShadow: deps.getShadow,
    hostBrowser: deps.hostBrowser,
    getVmStatus: deps.getVmStatus,
    getFallbackSnapshotFrame: async (sid) => {
      const snap = await deps.host.getLiveExecutionSnapshot(sid, {
        includeStageFrame: true,
        includeRecentMessages: false,
      });
      return snap?.stageFrame ?? null;
    },
    sendVideoFrame: (frame, opts) => transport.sendVideoFrame(frame, opts),
    onStateChange: (state) => {
      sendClientJson({
        type: 'live.vision.state',
        sessionId: activeSessionId,
        state,
        timestamp: Date.now(),
      });
    },
    minIntervalMs: visionIntervalMs,
    idleStandbyMs: deps.stageVisionIdleStandbyMs ?? DEFAULT_LIVE_VISION_IDLE_STANDBY_MS,
    cdpTimeoutMs: stageVisionCdpTimeoutMs,
    shadowTimeoutMs: stageVisionShadowTimeoutMs,
    snapshotTimeoutMs: stageVisionSnapshotTimeoutMs,
    leaseTimeoutMs: deps.stageVisionLeaseTimeoutMs,
  });

  const flushPendingAssistantTranscripts = (): void => {
    if (rollingOutputByQuery.size === 0) return;
    for (const [, state] of Array.from(rollingOutputByQuery.entries())) {
      const flushedRedacted = state.redactor.flush();
      const tailFromRedactor = flushedRedacted ? state.sanitizer.push(flushedRedacted) : '';
      const flushedSanitized = state.sanitizer.flush();
      if (tailFromRedactor) state.emittedChunks.push(tailFromRedactor);
      if (flushedSanitized) state.emittedChunks.push(flushedSanitized);
      const finalSpoken = state.emittedChunks.join('').trim();
      if (
        finalSpoken &&
        canPersistLiveTranscript() &&
        shouldPersistAssistantTranscript(finalSpoken)
      ) {
        try {
          ensurePersistedLiveSession();
          deps.host.appendLiveMessage?.(resolveVoiceTranscriptSessionId(), {
            role: 'assistant',
            text: finalSpoken,
            channel: 'voice',
          });
        } catch {
          // Non-fatal
        }
      }
    }
    rollingOutputByQuery.clear();
  };

  const scheduleLegacySilentContextRefresh = (delayMs: number): void => {
    if (
      cleanedUp ||
      bootstrapOrchestrator.isBootstrapMode ||
      !transport.connected ||
      transport.capabilities.supportsMidSessionInput
    ) {
      return;
    }
    clearSilentContextRefreshTimer();
    silentContextRefreshTimer = setTimeout(() => {
      silentContextRefreshTimer = null;
      if (
        cleanedUp ||
        bootstrapOrchestrator.isBootstrapMode ||
        !transport.connected ||
        transport.capabilities.supportsMidSessionInput
      ) {
        return;
      }
      flushPendingAssistantTranscripts();
      void transport
        .refreshSilentContext()
        .then((swapped) => {
          if (swapped && !cleanedUp) {
            flushPendingAssistantTranscripts();
            rollingOutputByQuery.clear();
            visionStreamer.reset();
            void visionStreamer.pushImmediateFrame();
          }
        })
        .catch(() => undefined);
    }, delayMs);
    silentContextRefreshTimer.unref?.();
  };

  // 7. Unified `main` Timeline IM Bridge
  imBridge = new LiveImBridge({
    host: deps.host,
    transport,
    getActiveSessionId: () => activeSessionId,
    isBootstrapMode: () => bootstrapOrchestrator.isBootstrapMode,
    isCleanedUp: () => cleanedUp,
    onAllowedModelReplyTrigger: () => {
      markAllowedModelReplyTrigger();
      visionStreamer.markActivity({ pushIfWoken: false });
    },
    onMilestoneClientEvent: (payload) => {
      sendClientJson({
        type: 'live.milestone',
        ...payload,
      });
    },
    scheduleLegacySilentContextRefresh,
    onDelegatedTaskTerminal: (taskSessionId) => {
      if (activeBackgroundWorkerSessionId === taskSessionId) {
        activeBackgroundWorkerSessionId = null;
      }
    },
  });
  imBridge.start();
  if (initialDelegatedTaskSessionId) {
    imBridge.registerDelegatedTask(initialDelegatedTaskSessionId);
  }

  let webrtcActiveMode = requestedTransport === 'webrtc';
  let webrtcFallbackTriggered = false;
  let webrtcHandshakeEpoch = 0;
  let activeWebRtcInteractionId: string | null = null;
  let pendingWebRtcPrepEpoch = 0;
  let pendingWebRtcPrepController: AbortController | null = null;
  const activeWebRtcOfferControllers = new Set<AbortController>();
  let pendingWebRtcPrep: Promise<{
    interactionId: string;
    model: string;
    voice: string;
  }> | null = null;

  const parseHandshakeEpoch = (raw: unknown): number | null =>
    typeof raw === 'number' && Number.isInteger(raw) && raw > 0 ? raw : null;

  const abortPendingWebRtcPrep = (reason = 'webrtc_prep_aborted'): void => {
    const controller = pendingWebRtcPrepController;
    pendingWebRtcPrepController = null;
    pendingWebRtcPrep = null;
    pendingWebRtcPrepEpoch = 0;
    if (controller && !controller.signal.aborted) {
      controller.abort(new Error(reason));
    }
  };

  const abortAllWebRtcSignaling = (
    reason = 'webrtc_signaling_aborted',
    options?: { abortTransport?: boolean },
  ): void => {
    abortPendingWebRtcPrep(reason);
    for (const ctrl of Array.from(activeWebRtcOfferControllers)) {
      if (!ctrl.signal.aborted) {
        ctrl.abort(new Error(reason));
      }
    }
    activeWebRtcOfferControllers.clear();
    if (options?.abortTransport) {
      transport.abortWebRtcSignaling(reason);
    }
  };

  const startPendingWebRtcPrep = (
    epoch: number,
  ): Promise<{ interactionId: string; model: string; voice: string }> => {
    abortPendingWebRtcPrep('superseded_by_new_prep');
    transport.syncWebRtcHandshakeEpoch(epoch);
    const controller = new AbortController();
    pendingWebRtcPrepController = controller;
    pendingWebRtcPrepEpoch = epoch;
    const prepPromise = transport.prepareWebRtcInteraction(
      {
        sessionId: activeSessionId,
        inputSampleRateHz: GEMINI_LIVE_INPUT_SAMPLE_RATE_HZ,
        outputSampleRateHz: GEMINI_LIVE_OUTPUT_SAMPLE_RATE_HZ,
        ...(voiceName ? { voiceName } : {}),
        signal: controller.signal,
        handshakeEpoch: epoch,
        isEpochCurrent: () => !cleanedUp && webrtcActiveMode && webrtcHandshakeEpoch === epoch,
      },
      () => deps.host.getLiveExecutionSnapshot(activeSessionId, { includeStageFrame: false }),
    );
    pendingWebRtcPrep = prepPromise;
    void prepPromise.catch(() => {
      if (pendingWebRtcPrep === prepPromise) {
        pendingWebRtcPrep = null;
      }
      if (pendingWebRtcPrepController === controller) {
        pendingWebRtcPrepController = null;
        pendingWebRtcPrepEpoch = 0;
      }
    });
    return prepPromise;
  };

  const applyExternalVoiceSwitch = async (
    requestedVoice: string,
    options?: { announce?: boolean },
  ): Promise<boolean> => {
    if (cleanedUp) return false;
    const prev = transport.currentVoiceName ?? voiceName;
    const resolved =
      normalizeExactHi0VoiceId(requestedVoice) ?? resolveHi0VoiceSelection(requestedVoice, prev);
    if (!resolved) return false;
    if (resolved === prev && transport.connected) {
      sendClientJson({
        type: 'live.voice.changed',
        sessionId: activeSessionId,
        voice: resolved,
        timestamp: Date.now(),
      });
      return true;
    }
    const switched = await transport.switchVoice(resolved, {
      announce: options?.announce !== false,
    });
    if (!cleanedUp) {
      const confirmedVoice = switched ? resolved : (transport.currentVoiceName ?? prev);
      if (confirmedVoice) {
        sendClientJson({
          type: 'live.voice.changed',
          sessionId: activeSessionId,
          voice: confirmedVoice,
          timestamp: Date.now(),
        });
      }
    }
    return switched;
  };

  const notifySessionSystemText = (text: string): boolean => {
    if (cleanedUp || !transport.canAcceptSystemEvents()) return false;
    return transport.notifySystemEvent(text);
  };

  const handleStageControlPush = (
    payload: { action: 'set_volume' | 'end_voice'; volume?: number; muted?: boolean },
    targetSessionId?: string,
  ): boolean => {
    if (cleanedUp) return false;
    if (targetSessionId && targetSessionId !== activeSessionId) return false;
    sendClientJson({
      type: 'stage.control',
      sessionId: activeSessionId,
      action: payload.action,
      ...(typeof payload.volume === 'number' ? { volume: payload.volume } : {}),
      ...(typeof payload.muted === 'boolean' ? { muted: payload.muted } : {}),
      timestamp: Date.now(),
    });
    return true;
  };

  const abortMatchingSyntheses = (filter?: { outputId?: string; title?: string }): number =>
    uiSynthesisBridge.abortSynthesesMatching(filter);

  const resetSessionState = (preserveSynthesisSessionId?: string): void => {
    abortActiveSidecar();
    currentUserTurnSeq += 1;
    lastSidecarUiActTurnSeq = 0;
    lastSidecarUiActAt = 0;
    sidecarUiActStep2InFlight = false;
    recentVoiceTurnsForSidecar.length = 0;
    suppressedRefusalQueryIds.clear();
    rollingOutputByQuery.clear();
    suppressedRefusalQueryIds.clear();
    muteNextReplyAudio = false;
    latestUserSpeechTranscript = '';
    transcriptDeduper.reset();
    clearPartialDirectionTimer();
    clearCasualPlayFallbackTimer();
    clearSilentContextRefreshTimer();
    utteranceDispatchedDirections = [];
    pendingInterimDirectionDispatches.length = 0;
    recentLocalKeyReflexes.length = 0;
    suppressDirectionalAckUntil = 0;
    actionArbiter.reset();
    visionStreamer.reset();
    uiSynthesisBridge.reset(preserveSynthesisSessionId);
  };

  const switchActiveSession = (targetSessionId: string): string => {
    if (targetSessionId !== activeSessionId) {
      const preserveSynthesisSessionId = activeSessionId.startsWith('bootstrap_')
        ? targetSessionId
        : undefined;
      resetSessionState(preserveSynthesisSessionId);
      sessionEpoch += 1;
      activeSessionId = targetSessionId;
    }
    transport.setSessionId(activeSessionId);
    void registry.bindBridgeToSession(clientBridge, activeSessionId);
    sendClientJson({
      type: 'session.switched',
      sessionId: activeSessionId,
    });
    return activeSessionId;
  };

  const runArbiterGatedHeliumSidecar = async (
    utterance: string,
    turnStartedAt: number,
    turnSeq: number,
  ): Promise<void> => {
    if (deps.heliumSidecarEnabled === false || cleanedUp || bootstrapOrchestrator.isBootstrapMode) {
      return;
    }
    const originSessionId = activeSessionId;
    const originSessionEpoch = sessionEpoch;
    const latestCreds = deps.host.resolveLiveVoiceCredentials(originSessionId) ?? creds;
    const apiKey = latestCreds?.apiKey?.trim() ?? '';
    if (!apiKey) return;
    const effectiveBaseUrl =
      latestCreds.baseUrl?.trim() || 'https://generativelanguage.googleapis.com/v1beta';
    if (!deps.fetchImpl && !isNativeGoogleGeminiUrl(effectiveBaseUrl)) {
      return;
    }

    abortActiveSidecar();
    const turnAbort = new AbortController();
    activeSidecarAbort = turnAbort;

    const isSuperseded = (): boolean =>
      cleanedUp ||
      turnAbort.signal.aborted ||
      turnSeq !== currentUserTurnSeq ||
      activeSessionId !== originSessionId ||
      sessionEpoch !== originSessionEpoch ||
      isExplicitPrivacyTakeoverActive(deps.arbiter) ||
      inFlightVoiceToolCalls.size > 0 ||
      lastVoiceToolCallAt >= turnStartedAt;

    try {
      if (heliumSidecarGraceMs > 0) {
        await new Promise<void>((resolveWait) => {
          const onAbort = () => {
            clearTimeout(t);
            resolveWait();
          };
          const t = setTimeout(() => {
            turnAbort.signal.removeEventListener('abort', onAbort);
            resolveWait();
          }, heliumSidecarGraceMs);
          t.unref?.();
          turnAbort.signal.addEventListener('abort', onAbort, { once: true });
        });
      }
      if (isSuperseded()) return;

      const browserRunning = Boolean(deps.hostBrowser?.isRunning());
      const liveOpenWindows = await buildStageOpenWindows().catch(() => []);
      if (isSuperseded()) return;

      // Never invoke `ui_observe` or capture stage screenshots on a clean empty desktop:
      // calling default-CDP `ui_observe` when no browser/window is open would cold-launch
      // Host Chrome (and attach the Wayland shadow viewer) on any casual greeting!
      const captureActiveSidecarFrameBase64 = async (): Promise<string | null> => {
        if (isHostBrowserForegroundSurface()) {
          const cached = deps.hostBrowser?.getLatestScreencastJpeg?.();
          if (
            cached?.buffer &&
            cached.buffer.byteLength > 0 &&
            cached.buffer.byteLength <= 180 * 1024
          ) {
            return cached.buffer.toString('base64');
          }
        }
        const compact = await visionStreamer.captureCompactStageJpeg(originSessionId).catch(() => null);
        return compact?.data || null;
      };

      const hasAnyOpenWindow = browserRunning || liveOpenWindows.length > 0;
      const hasMcpRuntime = Boolean(deps.getMcpRuntime?.());
      const [observedRaw, liveFrame] = hasAnyOpenWindow
        ? await Promise.all([
            hasMcpRuntime
              ? executeMcpComputerUse('ui_observe', { maxNodes: 60 }).catch(() => null)
              : browserRunning
                ? reflexActuators.probeActivePageState().catch(() => null)
                : Promise.resolve(null),
            captureActiveSidecarFrameBase64(),
          ])
        : [null, null];
      if (isSuperseded()) return;

      const observedUi =
        observedRaw && observedRaw.ok !== false && Array.isArray(observedRaw.nodes)
          ? formatCompactObserveForLlm(observedRaw)
          : observedRaw;
      const hasInteractiveSurface = Boolean(
        browserRunning || liveOpenWindows.length > 0 || (observedUi && observedUi.ok !== false),
      );

      const priorTurns = recentVoiceTurnsForSidecar
        .slice(0, -1)
        .slice(-4)
        .map((t) => `${t.role}: ${t.text}`)
        .join('\n');

      const promptPayload = JSON.stringify({
        ...(priorTurns ? { recentContext: priorTurns } : {}),
        currentSystem: {
          voice: transport.currentVoiceName ?? voiceName,
          theme: deps.getCurrentTheme?.() ?? 'dark',
          language: deps.getUiLanguage?.() ?? 'zh-Hans',
        },
        openWindowsCount: liveOpenWindows.length,
        openWindows:
          liveOpenWindows.length === 0
            ? '0 open windows (empty desktop)'
            : liveOpenWindows.slice(0, 6).map((w) => ({
                ...(w.appId ? { appId: w.appId } : {}),
                ...(w.title ? { title: w.title } : {}),
              })),
        observedUi,
        userUtterance: utterance,
      });

      const fetchFn = deps.fetchImpl ?? proxyFetch;
      const step1 = await queryHeliumToolSidecar({
        apiKey,
        baseUrl: effectiveBaseUrl,
        discoveredModels: latestCreds.discoveredModels,
        fetchFn,
        signal: turnAbort.signal,
        timeoutMs: heliumSidecarTimeoutMs,
        promptText: promptPayload,
        includeBrowserTools: hasInteractiveSurface,
        screenshotJpegBase64: liveFrame,
      });
      if (isSuperseded() || step1.error || !step1.functionCall) return;

      const emitSidecarTelemetry = (
        callId: string,
        name: string,
        status: 'started' | 'completed' | 'error',
        opts?: { detail?: string; durationMs?: number },
      ): void => {
        if (isSuperseded()) return;
        lastLocalOrSidecarActionAt = Date.now();
        sendClientJson({
          type: 'tool.call',
          sessionId: originSessionId,
          callId,
          name,
          status,
          ...(opts?.detail ? { detail: opts.detail } : {}),
          ...(opts?.durationMs !== undefined ? { durationMs: opts.durationMs } : {}),
        });
      };

      const fc = step1.functionCall;
      const callId = `helium_${Date.now()}_${randomUUID().slice(0, 6)}`;
      const execStarted = Date.now();

      if (fc.name === 'open_url_or_app') {
        const urlArg = typeof fc.args.url === 'string' ? fc.args.url.trim() : undefined;
        const queryArg = typeof fc.args.query === 'string' ? fc.args.query.trim() : undefined;
        const appArg = typeof fc.args.app === 'string' ? fc.args.app.trim() : undefined;
        if (!urlArg && !queryArg && !appArg) return;
        if (isSuperseded()) return;
        const input = {
          sessionId: originSessionId,
          ...(urlArg ? { url: urlArg } : {}),
          ...(queryArg ? { query: queryArg } : {}),
          ...(appArg ? { app: appArg } : {}),
          ...(fc.args.replaceActive === true ? { replaceActive: true } : {}),
        };
        const detail = urlArg || appArg || queryArg || 'open';
        emitSidecarTelemetry(callId, 'open_url_or_app', 'started', { detail });
        const res = await actionArbiter.execute(
          {
            tool: 'open_url_or_app',
            args: input,
            origin: 'helium_sidecar',
            dedupeWindowMs: 4_000,
          },
          async () => {
            const out = await reflexActuators.openUrlOrApp(input);
            if (!isSuperseded()) {
              await uiSynthesisBridge.emitDiscoveredStageSources(out);
            }
            return out;
          },
        );
        emitSidecarTelemetry(callId, 'open_url_or_app', res.ok ? 'completed' : 'error', {
          detail,
          durationMs: Date.now() - execStarted,
        });
        return;
      }

      if (fc.name === 'close_window') {
        if (isSuperseded()) return;
        const detail = 'close';
        emitSidecarTelemetry(callId, 'close_window', 'started', { detail });
        lastInstantCloseReflexAt = Date.now();
        const res = await actionArbiter.execute(
          {
            tool: 'close_window',
            args: { action: 'close' },
            origin: 'helium_sidecar',
            dedupeWindowMs: 2_000,
          },
          () => closeActiveWindowUnified(),
        );
        emitSidecarTelemetry(callId, 'close_window', res.ok ? 'completed' : 'error', {
          detail,
          durationMs: Date.now() - execStarted,
        });
        return;
      }

      if (fc.name === 'ui_act') {
        const runSidecarUiAct = async (
          stepFc: { name: string; args: Record<string, unknown> },
          stepCallId: string,
        ): Promise<Record<string, unknown> | null> => {
          const rawAction = typeof stepFc.args.action === 'string' ? stepFc.args.action.trim().toLowerCase() : '';
          const validActs = new Set(['click', 'dblclick', 'fill', 'type', 'press', 'hover', 'scroll']);
          if (!validActs.has(rawAction)) return null;
          const refArg = typeof stepFc.args.ref === 'string' && stepFc.args.ref.trim() ? stepFc.args.ref.trim() : undefined;
          const queryArg = typeof stepFc.args.query === 'string' && stepFc.args.query.trim() ? stepFc.args.query.trim() : undefined;
          const xArg = typeof stepFc.args.x === 'number' && Number.isFinite(stepFc.args.x) ? stepFc.args.x : undefined;
          const yArg = typeof stepFc.args.y === 'number' && Number.isFinite(stepFc.args.y) ? stepFc.args.y : undefined;
          const textArg = typeof stepFc.args.text === 'string' ? stepFc.args.text : undefined;
          const keyArg = typeof stepFc.args.key === 'string' && stepFc.args.key.trim() ? stepFc.args.key.trim() : undefined;
          const directionArg = stepFc.args.direction === 'up' ? 'up' : stepFc.args.direction === 'down' ? 'down' : undefined;
          const amountArg = typeof stepFc.args.amount === 'number' && Number.isFinite(stepFc.args.amount) ? stepFc.args.amount : undefined;

          // Safety check on irreversible targets
          const labelToCheck = queryArg || textArg;
          if (labelToCheck && classifyIrreversibleControlCommitment(labelToCheck)) {
            return null;
          }
          if (isSuperseded()) return null;

          const detail = queryArg || refArg || (xArg !== undefined && yArg !== undefined ? `${rawAction}(${Math.round(xArg)},${Math.round(yArg)})` : rawAction);
          const stepStart = Date.now();
          emitSidecarTelemetry(stepCallId, 'ui_act', 'started', { detail });
          const deltaY =
            rawAction === 'scroll'
              ? (directionArg === 'up' ? -1 : 1) * Math.max(120, Math.round(amountArg ?? 520))
              : undefined;
          const res = await actionArbiter.execute(
            {
              tool: 'ui_act',
              args: {
                action: rawAction,
                ...(refArg ? { ref: refArg } : {}),
                ...(queryArg ? { query: queryArg } : {}),
                ...(xArg !== undefined ? { x: xArg } : {}),
                ...(yArg !== undefined ? { y: yArg } : {}),
                ...(textArg !== undefined ? { text: textArg } : {}),
                ...(keyArg ? { key: keyArg } : {}),
                ...(deltaY !== undefined ? { deltaY } : {}),
                ...(stepFc.args.submit === true ? { submit: true } : {}),
              },
              origin: 'helium_sidecar',
              commitmentTargetText: labelToCheck,
              dedupeWindowMs: 2_500,
            },
            async () => {
              if (deps.getMcpRuntime?.()) {
                return executeMcpComputerUse('ui_act', {
                  action: rawAction,
                  ...(refArg ? { ref: refArg } : {}),
                  ...(queryArg ? { query: queryArg } : {}),
                  ...(xArg !== undefined ? { x: xArg } : {}),
                  ...(yArg !== undefined ? { y: yArg } : {}),
                  ...(textArg !== undefined ? { text: textArg } : {}),
                  ...(keyArg ? { key: keyArg } : {}),
                  ...(deltaY !== undefined ? { deltaY } : {}),
                  ...(stepFc.args.submit === true ? { submit: true } : {}),
                });
              }
              // Fallback only in isolated unit tests without mcpRuntime
              if (rawAction === 'click' && queryArg) {
                return reflexActuators.browserAction({
                  sessionId: originSessionId,
                  action: 'click_text',
                  text: queryArg,
                });
              }
              if (rawAction === 'click' && xArg !== undefined && yArg !== undefined) {
                return reflexActuators.desktopInput({
                  sessionId: originSessionId,
                  action: 'click',
                  x: xArg,
                  y: yArg,
                });
              }
              if (rawAction === 'press' && keyArg) {
                return reflexActuators.desktopInput({
                  sessionId: originSessionId,
                  action: 'key',
                  key: keyArg,
                });
              }
              return { ok: false, error: 'mcp_runtime_unavailable' };
            },
          );
          emitSidecarTelemetry(stepCallId, 'ui_act', res.ok ? 'completed' : 'error', {
            detail,
            durationMs: Date.now() - stepStart,
          });
          return res;
        };

        const step1Res = await runSidecarUiAct(fc, callId);
        if (step1Res?.ok && !isSuperseded()) {
          lastSidecarUiActTurnSeq = turnSeq;
          lastSidecarUiActAt = Date.now();
        }
        // Optional 2nd step: re-observe after click so newly opened confirmation modals (e.g. New Game -> Start New Game) complete in one utterance!
        if (step1Res?.ok && deps.getMcpRuntime?.() && !isSuperseded() && fc.args.action === 'click') {
          sidecarUiActStep2InFlight = true;
          try {
            await new Promise<void>((resolveWait) => {
              const onAbort = () => {
                clearTimeout(t);
                resolveWait();
              };
              const t = setTimeout(() => {
                turnAbort.signal.removeEventListener('abort', onAbort);
                resolveWait();
              }, 120);
              t.unref?.();
              turnAbort.signal.addEventListener('abort', onAbort, { once: true });
            });
            if (!isSuperseded()) {
              const preNames = new Set(
                (observedRaw && Array.isArray(observedRaw.nodes) ? observedRaw.nodes : [])
                  .map((n) => String(((n ?? {}) as Record<string, unknown>).name ?? '').trim().toLowerCase())
                  .filter(Boolean),
              );
              const postObsRaw = await executeMcpComputerUse('ui_observe', { maxNodes: 50 }).catch(() => null);
              if (isSuperseded()) return;
              const postNodes = postObsRaw && Array.isArray(postObsRaw.nodes) ? postObsRaw.nodes : [];
              const hasConfirmCue = postNodes.some((n) => {
                const rec = (n ?? {}) as Record<string, unknown>;
                const roleStr = String(rec.role ?? '');
                const nameStr = String(rec.name ?? '').trim();
                const nm = `${roleStr} ${nameStr} ${String(rec.text ?? '')}`;
                const isDialogOrNewConfirm =
                  /dialog|alertdialog/i.test(roleStr) ||
                  (!preNames.has(nameStr.toLowerCase()) &&
                    /confirm|start new|restart|reset|yes,?\s*(?:start|restart|reset)|continue|proceed|确定|确认|开始新|重新开始/i.test(
                      nm,
                    ));
                return isDialogOrNewConfirm;
              });
              if (hasConfirmCue && postObsRaw && !isSuperseded()) {
                const afterFrame = await captureActiveSidecarFrameBase64();
                const step2 = await queryHeliumToolSidecar({
                  apiKey,
                  baseUrl: effectiveBaseUrl,
                  discoveredModels: latestCreds.discoveredModels,
                  fetchFn,
                  signal: turnAbort.signal,
                  timeoutMs: heliumSidecarTimeoutMs,
                  promptText: JSON.stringify({
                    userUtterance: utterance,
                    observedUi: formatCompactObserveForLlm(postObsRaw),
                    instruction:
                      'A confirmation dialog appeared right after your first click. If clicking a safe non-destructive button completes the user request, call ui_act with its exact ref; otherwise NOOP.',
                  }),
                  includeBrowserTools: true,
                  screenshotJpegBase64: afterFrame,
                });
                if (!isSuperseded() && !step2.error && step2.functionCall?.name === 'ui_act') {
                  const step2Res = await runSidecarUiAct(
                    step2.functionCall,
                    `helium2_${Date.now()}_${randomUUID().slice(0, 6)}`,
                  );
                  if (step2Res?.ok && !isSuperseded()) {
                    lastSidecarUiActTurnSeq = turnSeq;
                    lastSidecarUiActAt = Date.now();
                  }
                }
              }
            }
          } finally {
            if (activeSidecarAbort === turnAbort) {
              sidecarUiActStep2InFlight = false;
            }
          }
        }
        return;
      }

      if (fc.name === 'ui_pointer') {
        const rawAct = typeof fc.args.action === 'string' ? fc.args.action.trim().toLowerCase() : '';
        const validPtr = new Set(['click', 'dblclick', 'right_click', 'move', 'drag', 'wheel']);
        const xArg = typeof fc.args.x === 'number' && Number.isFinite(fc.args.x) ? fc.args.x : undefined;
        const yArg = typeof fc.args.y === 'number' && Number.isFinite(fc.args.y) ? fc.args.y : undefined;
        if (!validPtr.has(rawAct) || xArg === undefined || yArg === undefined) return;
        if (isSuperseded()) return;
        const endX = typeof fc.args.endX === 'number' && Number.isFinite(fc.args.endX) ? fc.args.endX : undefined;
        const endY = typeof fc.args.endY === 'number' && Number.isFinite(fc.args.endY) ? fc.args.endY : undefined;
        const deltaY = typeof fc.args.deltaY === 'number' && Number.isFinite(fc.args.deltaY) ? fc.args.deltaY : undefined;
        const detail = `${rawAct}(${Math.round(xArg)},${Math.round(yArg)})`;
        emitSidecarTelemetry(callId, 'ui_pointer', 'started', { detail });
        const res = await actionArbiter.execute(
          {
            tool: 'ui_pointer',
            args: {
              action: rawAct,
              x: xArg,
              y: yArg,
              ...(endX !== undefined ? { endX } : {}),
              ...(endY !== undefined ? { endY } : {}),
              ...(deltaY !== undefined ? { deltaY } : {}),
            },
            origin: 'helium_sidecar',
            dedupeWindowMs: 1_500,
          },
          () =>
            executeMcpComputerUse('ui_pointer', {
              action: rawAct,
              x: xArg,
              y: yArg,
              ...(endX !== undefined ? { endX } : {}),
              ...(endY !== undefined ? { endY } : {}),
              ...(deltaY !== undefined ? { deltaY } : {}),
            }),
        );
        emitSidecarTelemetry(callId, 'ui_pointer', res.ok ? 'completed' : 'error', {
          detail,
          durationMs: Date.now() - execStarted,
        });
        return;
      }

      if (fc.name === 'desktop_input' && hasInteractiveSurface) {
        clearCasualPlayFallbackTimer();
        const rawAct = typeof fc.args.action === 'string' ? fc.args.action.trim() : '';
        if (rawAct !== 'key' && rawAct !== 'type' && rawAct !== 'stop') return;
        const keys = Array.isArray(fc.args.keys)
          ? fc.args.keys.filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
          : undefined;
        const key = typeof fc.args.key === 'string' ? fc.args.key.trim() : undefined;
        const text = typeof fc.args.text === 'string' ? fc.args.text : undefined;
        if (rawAct === 'key' && !key && (!keys || keys.length === 0)) return;
        if (rawAct === 'type' && !text) return;
        if (isSuperseded()) return;
        const intervalMs =
          typeof fc.args.intervalMs === 'number' && Number.isFinite(fc.args.intervalMs)
            ? fc.args.intervalMs
            : undefined;
        const repeat =
          typeof fc.args.repeat === 'number' && Number.isFinite(fc.args.repeat)
            ? fc.args.repeat
            : undefined;
        emitSidecarTelemetry(callId, 'desktop_input', 'started', { detail: rawAct });
        const res = await actionArbiter.execute(
          {
            tool: 'desktop_input',
            args: {
              action: rawAct,
              ...(key ? { key } : {}),
              ...(keys ? { keys } : {}),
              ...(text ? { text } : {}),
              ...(intervalMs !== undefined ? { intervalMs } : {}),
              ...(repeat !== undefined ? { repeat } : {}),
            },
            origin: 'helium_sidecar',
            commitmentTargetText: rawAct === 'type' ? text : undefined,
            dedupeWindowMs: rawAct === 'key' ? 600 : 1_500,
          },
          () =>
            reflexActuators.desktopInput({
              sessionId: originSessionId,
              action: rawAct,
              ...(key ? { key } : {}),
              ...(keys ? { keys } : {}),
              ...(text ? { text } : {}),
              ...(intervalMs !== undefined ? { intervalMs } : {}),
              ...(repeat !== undefined ? { repeat } : {}),
            }),
        );
        emitSidecarTelemetry(callId, 'desktop_input', res.ok ? 'completed' : 'error', {
          detail: rawAct,
          durationMs: Date.now() - execStarted,
        });
        return;
      }

      if (fc.name === 'configure_system') {
        const patch: Hi0SystemControlPatch = {};
        if (fc.args.theme === 'light' || fc.args.theme === 'dark' || fc.args.theme === 'system') {
          patch.theme = fc.args.theme;
        }
        if (typeof fc.args.voice === 'string' && fc.args.voice.trim()) {
          const normalizedVoice = normalizeExactHi0VoiceId(fc.args.voice.trim());
          if (normalizedVoice) {
            patch.voice = normalizedVoice;
          }
        }
        if (fc.args.language === 'zh-Hans' || fc.args.language === 'en') {
          patch.language = fc.args.language;
        }
        if (typeof fc.args.wallpaper === 'string' && fc.args.wallpaper.trim()) {
          patch.wallpaper = fc.args.wallpaper.trim();
        }
        if (fc.args.openSettings === 'open') {
          patch.openSettings = 'general';
        } else if (fc.args.openSettings === 'about') {
          patch.openSettings = 'general/about';
        } else if (
          fc.args.openSettings === 'close' ||
          fc.args.openSettings === 'general' ||
          fc.args.openSettings === 'appearance' ||
          fc.args.openSettings === 'voice' ||
          fc.args.openSettings === 'network'
        ) {
          patch.openSettings = fc.args.openSettings;
        }
        if (Object.keys(patch).length === 0) return;
        if (isSuperseded()) return;
        emitSidecarTelemetry(callId, 'configure_system', 'started', {
          detail: Object.keys(patch).join(','),
        });
        const res = await executeConfigureSystem(patch, 'helium_sidecar');
        emitSidecarTelemetry(callId, 'configure_system', res.ok !== false ? 'completed' : 'error', {
          detail: Object.keys(patch).join(','),
          durationMs: Date.now() - execStarted,
        });
        return;
      }

      if (fc.name === 'dispatch_or_steer_worker') {
        const instruction =
          typeof fc.args.instruction === 'string' ? fc.args.instruction.trim() : '';
        if (!instruction) return;
        if (isSuperseded()) return;
        const mode =
          fc.args.mode === 'prompt' || fc.args.mode === 'steer' ? fc.args.mode : 'auto';
        emitSidecarTelemetry(callId, 'dispatch_or_steer_worker', 'started', {
          detail: instruction.slice(0, 60),
        });
        const res = await actionArbiter.execute(
          {
            tool: 'dispatch_or_steer_worker',
            args: { instruction, mode },
            origin: 'helium_sidecar',
            allowDuringPrivacyTakeover: true,
            visualMutating: false,
            dedupeWindowMs: 4_000,
          },
          () => dispatchOrSteerWorker({ instruction, mode, preserveActiveSidecar: true }),
        );
        emitSidecarTelemetry(
          callId,
          'dispatch_or_steer_worker',
          res.ok !== false ? 'completed' : 'error',
          {
            detail: instruction.slice(0, 60),
            durationMs: Date.now() - execStarted,
          },
        );
      }
    } catch {
      // Non-fatal: sidecar failures never disrupt live voice streaming
    } finally {
      if (activeSidecarAbort === turnAbort) {
        activeSidecarAbort = null;
      }
    }
  };

  const unsubscribeTransport = transport.subscribe((ev) => {
    if (cleanedUp) return;
    switch (ev.type) {
      case 'audio.ready': {
        upstreamReadyLogged = true;
        muteNextReplyAudio = false;
        suppressedRefusalQueryIds.clear();
        sendClientJson({
          type: 'live.ready',
          sessionId: activeSessionId,
          transport: transport.transportKind,
          mode: transport.protocolMode,
          protocol: transport.protocolMode,
          model: transport.modelId,
          voice: transport.currentVoiceName ?? voiceName,
          inputSampleRateHz: GEMINI_LIVE_INPUT_SAMPLE_RATE_HZ,
          outputSampleRateHz: ev.sampleRateHz,
          binaryAudioOut,
          capabilities: transport.capabilities,
        });
        bootstrapOrchestrator.onLiveReady();
        return;
      }
      case 'audio.output': {
        if (muteAudioOutput || muteNextReplyAudio) return;
        if (Date.now() < suppressDirectionalAckUntil) return;
        if (isUnsolicitedMonologueWindow()) return;
        if (!firstAudioOutLogged) {
          firstAudioOutLogged = true;
        }
        modelRepliedSinceLastTrigger = true;
        if (binaryAudioOut) {
          const pcmBytes =
            typeof ev.frame.pcm16 === 'string'
              ? Buffer.from(ev.frame.pcm16, 'base64')
              : Buffer.from(
                  ev.frame.pcm16.buffer,
                  ev.frame.pcm16.byteOffset,
                  ev.frame.pcm16.byteLength,
                );
          if (pcmBytes.byteLength > 0) {
            sendGuardedWsPayload(clientWs, pcmBytes, {
              binary: true,
              priority: 'droppable',
              softLimitBytes: registry.backpressureSoftBytes,
              hardLimitBytes: registry.backpressureHardBytes,
              sessionId: activeSessionId,
              isCleanedUp: () => cleanedUp,
              onTeardown: () => {
                void teardownClient({ terminate: true });
              },
            });
          }
          return;
        }
        const b64 =
          typeof ev.frame.pcm16 === 'string'
            ? ev.frame.pcm16
            : Buffer.from(
                ev.frame.pcm16.buffer,
                ev.frame.pcm16.byteOffset,
                ev.frame.pcm16.byteLength,
              ).toString('base64');
        sendClientJson({
          type: 'audio.output',
          sessionId: activeSessionId,
          sampleRateHz: ev.frame.sampleRateHz,
          channels: ev.frame.channels,
          data: b64,
          timestamp: ev.frame.timestamp,
        });
        return;
      }
      case 'audio.transcript.input': {
        const cleanTranscript = sanitizeLiveTranscriptText(redactSecretText(ev.text));
        const trimmedTranscript = cleanTranscript.trim();
        if (trimmedTranscript) {
          const inputNow = Date.now();
          markAllowedModelReplyTrigger(inputNow);
          visionStreamer.markActivity();
          if (isExplicitWorkerStopIntent(trimmedTranscript)) {
            lastExplicitUserStopIntentAt = inputNow;
          }
          if (ev.final) {
            currentUserTurnSeq += 1;
            recordSidecarTurn('user', trimmedTranscript);
          }
          latestUserSpeechTranscript = trimmedTranscript;

          let turnHandledLocally = false;

          // Tier-0 deterministic local fast path (routed through LiveActionArbiter, synced passively)
          const instantSys = matchInstantLiveSystemReflex(
            trimmedTranscript,
            transport.currentVoiceName ?? voiceName,
            { final: ev.final },
          );
          if (instantSys && !bootstrapOrchestrator.isBootstrapMode) {
            turnHandledLocally = true;
            void executeConfigureSystem(instantSys.patch, 'tier0_local_fast_path', {
              category: instantSys.category,
              signature: instantSys.signature,
            });
          }

          if (!bootstrapOrchestrator.isBootstrapMode && !isExplicitPrivacyTakeoverActive(deps.arbiter)) {
            const burstActive = reflexActuators.isKeyBurstActive();
            const recentCasualPlay =
              lastCasualPlayCommandAt > 0 && inputNow - lastCasualPlayCommandAt < 20_000;
            const controlMatch = matchInstantInteractiveControlReflex(trimmedTranscript, {
              final: ev.final,
              burstActive,
              recentCasualPlay,
            });
            const casualPlayMode =
              ev.final &&
              !burstActive &&
              Boolean(deps.hostBrowser?.isRunning())
                ? classifyInstantCasualPlayReflex(trimmedTranscript)
                : null;
            const parsedDirections = parseInstantDirectionalKeys(trimmedTranscript);

            if (parsedDirections && parsedDirections.length > 0) {
              turnHandledLocally = true;
              if (ev.final) {
                clearPartialDirectionTimer();
                const pendingIdx = findPendingPrefixMatchIndex(parsedDirections);
                if (pendingIdx >= 0) {
                  const matched = pendingInterimDirectionDispatches.splice(pendingIdx, 1)[0]!;
                  const suffix = parsedDirections.slice(matched.keys.length);
                  lastDirectionalTurnSeq = currentUserTurnSeq;
                  lastDirectionalReflexAt = Date.now();
                  suppressDirectionalAckUntil = Date.now() + 1_500;
                  if (suffix.length > 0) {
                    dispatchLocalDirections(suffix);
                  }
                  utteranceDispatchedDirections = [];
                } else {
                  const prefixMatches =
                    utteranceDispatchedDirections.length > 0 &&
                    utteranceDispatchedDirections.length <= parsedDirections.length &&
                    utteranceDispatchedDirections.every((k, i) => parsedDirections[i] === k);
                  const newSuffix = prefixMatches
                    ? parsedDirections.slice(utteranceDispatchedDirections.length)
                    : parsedDirections;
                  lastDirectionalTurnSeq = currentUserTurnSeq;
                  lastDirectionalReflexAt = Date.now();
                  suppressDirectionalAckUntil = Date.now() + 1_500;
                  if (newSuffix.length > 0) {
                    dispatchLocalDirections(newSuffix);
                  }
                  utteranceDispatchedDirections = [];
                }
              } else {
                const prefixMatches =
                  utteranceDispatchedDirections.length > 0 &&
                  utteranceDispatchedDirections.length <= parsedDirections.length &&
                  utteranceDispatchedDirections.every((k, i) => parsedDirections[i] === k);
                const newSuffix = prefixMatches
                  ? parsedDirections.slice(utteranceDispatchedDirections.length)
                  : parsedDirections;
                if (newSuffix.length > 0) {
                  const inDirectionalStreak = inputNow - lastDirectionalReflexAt <= 25_000;
                  const hasTerminalPunct = /[.。!！]\s*$/.test(trimmedTranscript);
                  const debounceMs = inDirectionalStreak ? 25 : hasTerminalPunct ? 35 : 90;
                  clearPartialDirectionTimer();
                  const snapshotParsed = [...parsedDirections];
                  const wasPrefixContinuation = prefixMatches;
                  partialDirectionTimer = setTimeout(() => {
                    partialDirectionTimer = null;
                    if (cleanedUp || isExplicitPrivacyTakeoverActive(deps.arbiter)) return;
                    const ts = Date.now();
                    const suffixNow = wasPrefixContinuation
                      ? utteranceDispatchedDirections.length <= snapshotParsed.length &&
                        utteranceDispatchedDirections.every((k, i) => snapshotParsed[i] === k)
                        ? snapshotParsed.slice(utteranceDispatchedDirections.length)
                        : []
                      : snapshotParsed;
                    if (suffixNow.length > 0) {
                      const existingIdx = wasPrefixContinuation
                        ? findPendingPrefixMatchIndex(snapshotParsed)
                        : -1;
                      if (existingIdx >= 0) {
                        pendingInterimDirectionDispatches[existingIdx] = {
                          keys: snapshotParsed,
                          at: ts,
                        };
                      } else {
                        pendingInterimDirectionDispatches.push({
                          keys: snapshotParsed,
                          at: ts,
                        });
                        while (pendingInterimDirectionDispatches.length > 16) {
                          pendingInterimDirectionDispatches.shift();
                        }
                      }
                      utteranceDispatchedDirections = snapshotParsed;
                      dispatchLocalDirections(suffixNow);
                    }
                  }, debounceMs);
                  partialDirectionTimer.unref?.();
                }
              }
            } else {
              clearPartialDirectionTimer();
              if (!controlMatch && !isExplicitWindowCloseIntent(trimmedTranscript)) {
                suppressDirectionalAckUntil = 0;
              }
            }

            if (controlMatch) {
              turnHandledLocally = true;
              const nowMs = Date.now();
              if (controlMatch.kind === 'stop') {
                clearCasualPlayFallbackTimer();
                if (nowMs - lastInstantStopReflexAt >= 400) {
                  const startedPerf = performance.now();
                  lastInstantStopReflexAt = nowMs;
                  suppressDirectionalAckUntil = nowMs + 1_500;
                  void actionArbiter
                    .execute(
                      {
                        tool: 'desktop_input',
                        args: { action: 'stop' },
                        origin: 'tier0_local_fast_path',
                        visualMutating: false,
                        dedupeWindowMs: 400,
                      },
                      async () => ({
                        ok: true,
                        action: 'stop',
                        stopped: reflexActuators.stopActiveKeyBurst() || true,
                      }),
                    )
                    .then((res) => {
                      emitInstantReflexTelemetry(
                        'desktop_input',
                        'instant_reflex:stop',
                        performance.now() - startedPerf,
                        res.ok !== false,
                      );
                    });
                }
              } else if (controlMatch.kind === 'speed' && nowMs - lastInstantSpeedReflexAt >= 450) {
                const startedPerf = performance.now();
                const adjusted = reflexActuators.adjustActiveKeyBurstSpeed(controlMatch.mode);
                if (adjusted.adjusted) {
                  lastInstantSpeedReflexAt = nowMs;
                  lastInstantSpeedMode = controlMatch.mode;
                  suppressDirectionalAckUntil = nowMs + 1_500;
                  emitInstantReflexTelemetry(
                    'desktop_input',
                    `instant_reflex:speed_${controlMatch.mode}`,
                    performance.now() - startedPerf,
                    true,
                  );
                } else if (recentCasualPlay && controlMatch.mode !== 'slower') {
                  clearCasualPlayFallbackTimer();
                  lastInstantSpeedReflexAt = nowMs;
                  lastInstantSpeedMode = controlMatch.mode;
                  suppressDirectionalAckUntil = nowMs + 1_500;
                  const fastInterval = controlMatch.mode === 'max' ? 20 : 55;
                  void actionArbiter
                    .execute(
                      {
                        tool: 'desktop_input',
                        args: {
                          action: 'key',
                          keys: [...AUTONOMOUS_PLAY_KEYS],
                          intervalMs: fastInterval,
                          repeat: 60,
                        },
                        origin: 'tier0_local_fast_path',
                        dedupeWindowMs: 400,
                      },
                      () =>
                        reflexActuators.desktopInput({
                          sessionId: activeSessionId,
                          action: 'key',
                          keys: [...AUTONOMOUS_PLAY_KEYS],
                          intervalMs: fastInterval,
                          repeat: 60,
                        }),
                    )
                    .then((res) => {
                      emitInstantReflexTelemetry(
                        'desktop_input',
                        `instant_reflex:speed_${controlMatch.mode}`,
                        performance.now() - startedPerf,
                        res.ok !== false,
                      );
                    })
                    .catch(() => undefined);
                }
              }
            }

            if (casualPlayMode) {
              if (casualPlayMode === 'continuous') {
                turnHandledLocally = true;
              }
              lastCasualPlayCommandAt = Date.now();
              clearCasualPlayFallbackTimer();
              const watchdogRepeat = casualPlayMode === 'few_moves' ? 2 : 60;
              const watchdogIntervalMs = casualPlayMode === 'few_moves' ? 180 : 140;
              const watchdogDelayMs = casualPlayMode === 'few_moves' ? 950 : 450;
              // Give Live vision (and Helium multimodal sidecar on `few_moves`) first chance
              // to choose vision-grounded moves; fall back cleanly so the screen never stalls.
              casualPlayFallbackTimer = setTimeout(() => {
                casualPlayFallbackTimer = null;
                if (
                  cleanedUp ||
                  isExplicitPrivacyTakeoverActive(deps.arbiter) ||
                  !deps.hostBrowser?.isRunning() ||
                  reflexActuators.isKeyBurstActive()
                ) {
                  return;
                }
                const startedPerf = performance.now();
                void actionArbiter
                  .execute(
                    {
                      tool: 'desktop_input',
                      args: {
                        action: 'key',
                        keys: [...AUTONOMOUS_PLAY_KEYS],
                        intervalMs: watchdogIntervalMs,
                        repeat: watchdogRepeat,
                      },
                      origin: 'tier0_local_fast_path',
                    },
                    () =>
                      reflexActuators.desktopInput({
                        sessionId: activeSessionId,
                        action: 'key',
                        keys: [...AUTONOMOUS_PLAY_KEYS],
                        intervalMs: watchdogIntervalMs,
                        repeat: watchdogRepeat,
                      }),
                  )
                  .then((res) => {
                    emitInstantReflexTelemetry(
                      'desktop_input',
                      casualPlayMode === 'few_moves'
                        ? 'autonomous_play:few_moves'
                        : 'autonomous_play:watchdog',
                      performance.now() - startedPerf,
                      res.ok !== false,
                    );
                  })
                  .catch(() => undefined);
              }, watchdogDelayMs);
              casualPlayFallbackTimer.unref?.();
            }

            if (
              ev.final &&
              isExplicitWindowCloseIntent(trimmedTranscript) &&
              (deps.hostBrowser?.isRunning() || Boolean(deps.getMcpRuntime?.())) &&
              Date.now() - lastInstantCloseReflexAt >= 1_500
            ) {
              turnHandledLocally = true;
              const closeStartedPerf = performance.now();
              clearCasualPlayFallbackTimer();
              lastInstantCloseReflexAt = Date.now();
              suppressDirectionalAckUntil = Date.now() + 1_500;
              void actionArbiter
                .execute(
                  {
                    tool: 'close_window',
                    args: { action: 'close' },
                    origin: 'tier0_local_fast_path',
                    dedupeWindowMs: 1_500,
                  },
                  () => closeActiveWindowUnified(),
                )
                .then((res) => {
                  emitInstantReflexTelemetry(
                    'close_window',
                    'instant_reflex:close',
                    performance.now() - closeStartedPerf,
                    res.ok !== false,
                  );
                })
                .catch(() => undefined);
            }
          } else {
            clearPartialDirectionTimer();
            clearCasualPlayFallbackTimer();
            suppressDirectionalAckUntil = 0;
          }

          if (ev.final) {
            if (!parseInstantDirectionalKeys(trimmedTranscript)) {
              utteranceDispatchedDirections = [];
            }
            clearPartialDirectionTimer();
            muteNextReplyAudio = false;
            if (
              !turnHandledLocally &&
              !bootstrapOrchestrator.isBootstrapMode &&
              !isExplicitPrivacyTakeoverActive(deps.arbiter) &&
              trimmedTranscript.length >= 2 &&
              trimmedTranscript.length <= 240
            ) {
              void runArbiterGatedHeliumSidecar(trimmedTranscript, inputNow, currentUserTurnSeq);
            }
            if (canPersistLiveTranscript() && shouldPersistUserTranscript(trimmedTranscript)) {
              try {
                ensurePersistedLiveSession();
                deps.host.appendLiveMessage?.(resolveVoiceTranscriptSessionId(), {
                  role: 'user',
                  text: trimmedTranscript,
                  titleHint: trimmedTranscript.slice(0, 48),
                  channel: 'voice',
                });
              } catch {
                // Non-fatal
              }
            }
          }
        }
        if (!trimmedTranscript && !ev.final) return;
        sendClientJson({
          type: 'transcript.input',
          sessionId: activeSessionId,
          text: cleanTranscript,
          final: ev.final,
          timestamp: ev.timestamp,
        });
        return;
      }
      case 'audio.transcript.output': {
        const qid = ev.queryId ?? 'default';
        if (suppressedRefusalQueryIds.has(qid)) {
          if (ev.final) {
            suppressedRefusalQueryIds.delete(qid);
          }
          return;
        }
        let state = rollingOutputByQuery.get(qid);
        if (!state) {
          if (Date.now() < suppressDirectionalAckUntil) return;
          if (isUnsolicitedMonologueWindow()) return;
          state = {
            redactor: new StreamingSecretRedactor(),
            sanitizer: new StreamingLiveTranscriptSanitizer(),
            emittedChunks: [],
            accumulatedText: '',
          };
          rollingOutputByQuery.set(qid, state);
        }

        let cleanDelta = '';
        const redactedChunk = state.redactor.push(ev.delta);
        if (redactedChunk) {
          cleanDelta += state.sanitizer.push(redactedChunk);
        }

        if (ev.final) {
          const flushedRedacted = state.redactor.flush();
          if (flushedRedacted) {
            cleanDelta += state.sanitizer.push(flushedRedacted);
          }
          cleanDelta += state.sanitizer.flush();
          if (cleanDelta) {
            state.emittedChunks.push(cleanDelta);
            state.accumulatedText += cleanDelta;
          }
          const finalText = state.accumulatedText.trim();
          rollingOutputByQuery.delete(qid);
          if (
            lastLocalOrSidecarActionAt > 0 &&
            Date.now() - lastLocalOrSidecarActionAt < 7_000 &&
            matchesContradictoryActionRefusal(finalText)
          ) {
            muteNextReplyAudio = true;
            transport.interruptOutput();
            return;
          }
          modelRepliedSinceLastTrigger = true;
          if (finalText) {
            recordSidecarTurn('assistant', finalText);
          }
          if (
            finalText &&
            canPersistLiveTranscript() &&
            shouldPersistAssistantTranscript(finalText)
          ) {
            try {
              ensurePersistedLiveSession();
              deps.host.appendLiveMessage?.(resolveVoiceTranscriptSessionId(), {
                role: 'assistant',
                text: finalText,
                channel: 'voice',
              });
            } catch {
              // Non-fatal
            }
          }
          sendClientJson({
            type: 'transcript.output',
            sessionId: activeSessionId,
            queryId: qid,
            delta: cleanDelta,
            text: finalText,
            final: true,
            timestamp: ev.timestamp,
          });
          return;
        }

        if (!cleanDelta) return;
        state.emittedChunks.push(cleanDelta);
        state.accumulatedText += cleanDelta;
        if (
          lastLocalOrSidecarActionAt > 0 &&
          Date.now() - lastLocalOrSidecarActionAt < 7_000 &&
          matchesContradictoryActionRefusal(state.accumulatedText)
        ) {
          rollingOutputByQuery.delete(qid);
          suppressedRefusalQueryIds.add(qid);
          muteNextReplyAudio = true;
          transport.interruptOutput();
          return;
        }
        modelRepliedSinceLastTrigger = true;

        if (clientSupportsDeltaTranscript) {
          sendClientJson(
            {
              type: 'transcript.output',
              sessionId: activeSessionId,
              queryId: qid,
              delta: cleanDelta,
              final: false,
              timestamp: ev.timestamp,
            },
            'droppable',
          );
        } else {
          sendClientJson({
            type: 'transcript.output',
            sessionId: activeSessionId,
            queryId: qid,
            delta: cleanDelta,
            text: state.accumulatedText.trim(),
            final: false,
            timestamp: ev.timestamp,
          });
        }
        return;
      }
      case 'audio.barge_in': {
        flushPendingAssistantTranscripts();
        sendClientJson({
          type: 'audio.barge_in',
          sessionId: activeSessionId,
          timestamp: ev.timestamp,
        });
        return;
      }
      case 'audio.turn_idle': {
        muteNextReplyAudio = false;
        sendClientJson({
          type: 'live.turn_idle',
          sessionId: activeSessionId,
          timestamp: ev.timestamp,
        });
        return;
      }
      case 'audio.usage': {
        sendClientJson({
          type: 'live.usage',
          sessionId: activeSessionId,
          ...(ev.interactionId ? { interactionId: ev.interactionId } : {}),
          ...(ev.responseId ? { responseId: ev.responseId } : {}),
          ...(ev.inputTokens !== undefined ? { inputTokens: ev.inputTokens } : {}),
          ...(ev.outputTokens !== undefined ? { outputTokens: ev.outputTokens } : {}),
          ...(ev.totalTokens !== undefined ? { totalTokens: ev.totalTokens } : {}),
          partial: Boolean(ev.partial),
          timestamp: ev.timestamp,
        });
        return;
      }
      case 'audio.reconnecting': {
        sendClientJson({
          type: 'live.reconnecting',
          sessionId: activeSessionId,
          attempt: ev.attempt,
          maxAttempts: ev.maxAttempts,
          delayMs: ev.delayMs,
          reason: redactSecretText(ev.reason),
          timestamp: ev.timestamp,
        });
        return;
      }
      case 'audio.error': {
        const safeErr = redactSecretText(ev.error);
        const fatal = classifyNonRetryableLiveError({ message: safeErr });
        sendClientJson({
          type: 'live.error',
          code: fatal?.code ?? 'upstream_error',
          error: safeErr,
        });
        return;
      }
      case 'audio.closed': {
        if (!cleanedUp) {
          const closeKind = ev.closeKind ?? 'clean';
          const safeReason = redactSecretText(ev.reason ?? 'closed');
          sendClientJson({
            type: 'live.closed',
            sessionId: activeSessionId,
            reason: safeReason,
            closeKind,
            ...(ev.code !== undefined ? { code: ev.code } : {}),
          });
          const fatal =
            closeKind === 'abnormal'
              ? classifyNonRetryableLiveError({ code: ev.code, message: safeReason })
              : null;
          const wsCloseCode = closeKind === 'abnormal' ? (fatal?.wsCloseCode ?? 1011) : 1000;
          const wsCloseReason =
            closeKind === 'abnormal'
              ? safeReason || 'Upstream live transport closed abnormally'
              : 'Session closed';
          void teardownClient({ code: wsCloseCode, reason: wsCloseReason });
        }
        return;
      }
    }
  });

  const teardownClient = async (closeOptions?: {
    code?: number;
    reason?: string;
    terminate?: boolean;
  }): Promise<void> => {
    if (cleanedUp) return;
    cleanedUp = true;
    flushPendingAssistantTranscripts();
    webrtcHandshakeEpoch = transport.advanceWebRtcHandshakeEpoch('client_teardown');
    activeWebRtcInteractionId = null;
    abortAllWebRtcSignaling('client_teardown', { abortTransport: true });
    reflexActuators.stopActiveKeyBurst();
    abortActiveSidecar();
    clearPartialDirectionTimer();
    clearCasualPlayFallbackTimer();
    clearSilentContextRefreshTimer();
    bootstrapOrchestrator.dispose();
    visionStreamer.stop();
    imBridge.stop();
    uiSynthesisBridge.dispose();
    unsubscribeTransport();

    registry.unregisterCleanup(teardownClient);
    registry.unregisterVoiceSwitcher(applyExternalVoiceSwitch);
    registry.unregisterSessionNotifier(notifySessionSystemText);
    registry.unregisterSynthesisAborter(abortMatchingSyntheses);
    registry.unregisterStageController(handleStageControlPush);
    registry.unregisterBridge(clientBridge);

    await transport.detach().catch(() => undefined);
    if (closeOptions?.terminate || clientWs.readyState === WebSocket.CLOSING) {
      if (clientWs.readyState !== WebSocket.CLOSED) {
        try {
          clientWs.terminate();
        } catch {
          // Ignore terminate errors
        }
      }
    } else if (
      clientWs.readyState === WebSocket.OPEN ||
      clientWs.readyState === WebSocket.CONNECTING
    ) {
      try {
        if (closeOptions?.code !== undefined) {
          clientWs.close(closeOptions.code, truncateWsCloseReason(closeOptions.reason ?? ''));
        } else {
          clientWs.close(1000, 'Session closed');
        }
      } catch {
        // Ignore close errors
      }
    }
  };
  teardownClientRef = teardownClient;

  const clientBridge: LiveClientBridge = {
    ws: clientWs,
    sessionId: activeSessionId,
    missedPongs: 0,
    autoAssignedLiveSession: !requestedSessionId && !bootstrapParam,
    teardown: teardownClient,
  };

  registry.registerBridge(clientBridge);
  registry.registerCleanup(teardownClient);
  registry.registerVoiceSwitcher(applyExternalVoiceSwitch);
  registry.registerSessionNotifier(notifySessionSystemText);
  registry.registerSynthesisAborter(abortMatchingSyntheses);
  registry.registerStageController(handleStageControlPush);

  const attachWebSocketUpstream = async (): Promise<void> => {
    try {
      await transport.attach(
        {
          sessionId: activeSessionId,
          inputSampleRateHz: GEMINI_LIVE_INPUT_SAMPLE_RATE_HZ,
          outputSampleRateHz: GEMINI_LIVE_OUTPUT_SAMPLE_RATE_HZ,
          ...(voiceName ? { voiceName } : {}),
        },
        () => deps.host.getLiveExecutionSnapshot(activeSessionId, { includeStageFrame: false }),
      );
    } catch (err) {
      const safeErr = redactSecretText(err instanceof Error ? err.message : String(err));
      const fatal = classifyNonRetryableLiveError({ message: safeErr });
      if (!cleanedUp) {
        sendClientJson({
          type: 'live.error',
          code: fatal?.code ?? 'attach_failed',
          error: safeErr,
        });
        await teardownClient({ code: fatal?.wsCloseCode ?? 1011, reason: safeErr });
      }
      return;
    }

    if (cleanedUp) {
      await transport.detach().catch(() => undefined);
      return;
    }
    visionStreamer.start();
  };

  clientWs.on('pong', () => {
    clientBridge.missedPongs = 0;
  });
  clientWs.on('close', () => {
    void teardownClient();
  });
  clientWs.on('error', () => {
    void teardownClient({ terminate: true });
  });

  clientWs.on('message', (data, isBinary) => {
    if (cleanedUp) return;
    if (isBinary) {
      if (webrtcActiveMode) return;
      const pcmBuf = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data as ArrayBuffer);
      if (pcmBuf.byteLength === 0) return;
      recordRollingMicChunk(pcmBuf);
      try {
        transport.sendAudioFrame({
          pcm16: pcmBuf,
          sampleRateHz: GEMINI_LIVE_INPUT_SAMPLE_RATE_HZ,
          channels: 1,
          timestamp: Date.now(),
        });
      } catch {
        // Ignore transient send errors
      }
      return;
    }

    const parsed = decodeLiveClientControlJson(data);
    if (!parsed) return;

    const msgType = typeof parsed.type === 'string' ? parsed.type : '';
    if (msgType === 'webrtc.offer' && typeof parsed.offerSdp === 'string' && parsed.offerSdp) {
      if (!webrtcActiveMode) return;
      const msgEpoch = parseHandshakeEpoch(parsed.handshakeEpoch);
      let epochAdvanced = false;
      if (msgEpoch !== null) {
        if (msgEpoch < webrtcHandshakeEpoch) return;
        if (msgEpoch > webrtcHandshakeEpoch) {
          webrtcHandshakeEpoch = transport.syncWebRtcHandshakeEpoch(msgEpoch);
          epochAdvanced = true;
        }
      } else if (webrtcHandshakeEpoch === 0) {
        webrtcHandshakeEpoch = transport.advanceWebRtcHandshakeEpoch('webrtc_offer_init');
      }
      if (epochAdvanced) {
        transport.suspendWebRtcDataChannelBridge();
      }
      const activeEpoch = webrtcHandshakeEpoch;
      const offerSdp = parsed.offerSdp;
      const overrideInteractionId =
        typeof parsed.interactionId === 'string' && parsed.interactionId.trim()
          ? parsed.interactionId.trim()
          : undefined;
      const offerController = new AbortController();
      activeWebRtcOfferControllers.add(offerController);
      void (async () => {
        let usedPrep: Promise<{ interactionId: string; model: string; voice: string }> | null =
          null;
        try {
          let targetInteractionId = overrideInteractionId;
          if (!targetInteractionId) {
            if (
              pendingWebRtcPrep &&
              pendingWebRtcPrepEpoch === activeEpoch &&
              !pendingWebRtcPrepController?.signal.aborted
            ) {
              usedPrep = pendingWebRtcPrep;
            } else {
              usedPrep = startPendingWebRtcPrep(activeEpoch);
            }
            const prepared = await usedPrep;
            targetInteractionId = prepared.interactionId;
          }
          if (
            cleanedUp ||
            !webrtcActiveMode ||
            webrtcHandshakeEpoch !== activeEpoch ||
            offerController.signal.aborted
          ) {
            return;
          }
          const exchanged = await transport.exchangeWebRtcOffer(offerSdp, targetInteractionId, {
            signal: offerController.signal,
            handshakeEpoch: activeEpoch,
            isEpochCurrent: () =>
              !cleanedUp && webrtcActiveMode && webrtcHandshakeEpoch === activeEpoch,
          });
          if (
            cleanedUp ||
            !webrtcActiveMode ||
            webrtcHandshakeEpoch !== activeEpoch ||
            offerController.signal.aborted
          ) {
            return;
          }
          activeWebRtcInteractionId = exchanged.interactionId;
          sendClientJson({
            type: 'webrtc.answer',
            sessionId: activeSessionId,
            handshakeEpoch: activeEpoch,
            interactionId: exchanged.interactionId,
            answerSdp: exchanged.answerSdp,
            model: exchanged.model,
            voice: exchanged.voice || voiceName,
          });
        } catch (err) {
          if (usedPrep && pendingWebRtcPrep === usedPrep) {
            pendingWebRtcPrep = null;
            pendingWebRtcPrepController = null;
            pendingWebRtcPrepEpoch = 0;
          }
          if (
            cleanedUp ||
            !webrtcActiveMode ||
            webrtcHandshakeEpoch !== activeEpoch ||
            offerController.signal.aborted
          ) {
            return;
          }
          registry.preconnectPool?.invalidateAll();
          const safeErr = redactSecretText(err instanceof Error ? err.message : String(err));
          sendClientJson({
            type: 'webrtc.error',
            sessionId: activeSessionId,
            handshakeEpoch: activeEpoch,
            error: safeErr,
          });
        } finally {
          activeWebRtcOfferControllers.delete(offerController);
        }
      })();
    } else if (msgType === 'webrtc.connected') {
      if (!webrtcActiveMode || cleanedUp) return;
      const msgEpoch = parseHandshakeEpoch(parsed.handshakeEpoch);
      if (msgEpoch !== null && msgEpoch !== webrtcHandshakeEpoch) return;
      const msgInteractionId =
        typeof parsed.interactionId === 'string' && parsed.interactionId.trim()
          ? parsed.interactionId.trim()
          : undefined;
      if (
        msgInteractionId &&
        activeWebRtcInteractionId &&
        msgInteractionId !== activeWebRtcInteractionId
      ) {
        return;
      }
      const bridgeEpoch = webrtcHandshakeEpoch;
      const isRenegotiated = upstreamReadyLogged;
      const negotiatedMaxMessageSize =
        typeof parsed.maxMessageSize === 'number' &&
        Number.isFinite(parsed.maxMessageSize) &&
        parsed.maxMessageSize > 0
          ? Math.floor(parsed.maxMessageSize)
          : undefined;
      transport.attachWebRtcDataChannelBridge(
        (payload) => {
          if (
            cleanedUp ||
            clientWs.readyState !== WebSocket.OPEN ||
            !webrtcActiveMode ||
            webrtcHandshakeEpoch !== bridgeEpoch
          ) {
            return false;
          }
          return sendClientJson({
            type: 'webrtc.dc_send',
            sessionId: activeSessionId,
            payload,
          });
        },
        {
          emitReady: !isRenegotiated,
          ...(bridgeEpoch > 0 ? { handshakeEpoch: bridgeEpoch } : {}),
          ...(negotiatedMaxMessageSize !== undefined
            ? { maxMessageSize: negotiatedMaxMessageSize }
            : {}),
        },
      );
      visionStreamer.start();
    } else if (
      msgType === 'webrtc.dc_event' &&
      parsed.event &&
      typeof parsed.event === 'object' &&
      !Array.isArray(parsed.event)
    ) {
      if (!webrtcActiveMode || cleanedUp) return;
      const msgEpoch = parseHandshakeEpoch(parsed.handshakeEpoch);
      if (msgEpoch !== null && msgEpoch !== webrtcHandshakeEpoch) return;
      const msgInteractionId =
        typeof parsed.interactionId === 'string' && parsed.interactionId.trim()
          ? parsed.interactionId.trim()
          : undefined;
      if (
        msgInteractionId &&
        activeWebRtcInteractionId &&
        msgInteractionId !== activeWebRtcInteractionId
      ) {
        return;
      }
      transport.handleExternalUpstreamEvent(parsed.event as Record<string, unknown>, {
        ...(msgEpoch !== null ? { handshakeEpoch: msgEpoch } : {}),
        ...(msgInteractionId ? { interactionId: msgInteractionId } : {}),
      });
    } else if (msgType === 'webrtc.fallback') {
      const msgEpoch = parseHandshakeEpoch(parsed.handshakeEpoch);
      if (msgEpoch !== null && msgEpoch < webrtcHandshakeEpoch) return;
      if (!webrtcActiveMode || webrtcFallbackTriggered || cleanedUp) return;
      webrtcFallbackTriggered = true;
      webrtcActiveMode = false;
      webrtcHandshakeEpoch = transport.syncWebRtcHandshakeEpoch(
        Math.max(webrtcHandshakeEpoch, msgEpoch ?? 0) + 1,
      );
      activeWebRtcInteractionId = null;
      abortAllWebRtcSignaling('webrtc_fallback', { abortTransport: true });
      registry.preconnectPool?.invalidateAll();
      bootstrapOrchestrator.onWebRtcFallback(firstAudioOutLogged || rollingOutputByQuery.size > 0);
      transport.resetWebRtcBridgeOnly();
      webrtcHandshakeEpoch = Math.max(webrtcHandshakeEpoch, transport.currentWebRtcHandshakeEpoch);
      void attachWebSocketUpstream();
    } else if (msgType === 'audio.input' && typeof parsed.data === 'string' && parsed.data) {
      if (webrtcActiveMode) return;
      const rate =
        typeof parsed.sampleRateHz === 'number' && Number.isFinite(parsed.sampleRateHz)
          ? parsed.sampleRateHz
          : GEMINI_LIVE_INPUT_SAMPLE_RATE_HZ;
      if (rate === GEMINI_LIVE_INPUT_SAMPLE_RATE_HZ) {
        recordRollingMicChunk(parsed.data);
      }
      try {
        transport.sendAudioFrame({
          pcm16: parsed.data,
          sampleRateHz: rate,
          channels: 1,
          timestamp: Date.now(),
        });
      } catch {
        // Ignore transient send errors
      }
    } else if (msgType === 'live.capabilities') {
      if (typeof parsed.deltaTranscript === 'boolean') {
        clientSupportsDeltaTranscript = parsed.deltaTranscript;
      }
    } else if (msgType === 'text.input' && typeof parsed.text === 'string') {
      const cleanText = sanitizeLiveTranscriptText(redactSecretText(parsed.text), { trim: true });
      if (!cleanText) return;
      const textNow = Date.now();
      markAllowedModelReplyTrigger(textNow);
      visionStreamer.markActivity();
      if (isExplicitWorkerStopIntent(cleanText)) {
        lastExplicitUserStopIntentAt = textNow;
      }
      muteNextReplyAudio = parsed.muteReplyAudio === true || muteAudioOutput;
      latestUserSpeechTranscript = cleanText;
      if (canPersistLiveTranscript() && shouldPersistUserTranscript(cleanText)) {
        try {
          ensurePersistedLiveSession();
          deps.host.appendLiveMessage?.(resolveVoiceTranscriptSessionId(), {
            role: 'user',
            text: cleanText,
            titleHint: cleanText.slice(0, 48),
            channel: 'voice',
          });
        } catch {
          // Non-fatal
        }
      }
      sendClientJson({
        type: 'transcript.input',
        sessionId: activeSessionId,
        text: cleanText,
        final: true,
        timestamp: Date.now(),
      });
      transport.notifySystemEvent(cleanText, {
        immediate: parsed.immediate === true,
      });
    } else if (msgType === 'audio.mute_output') {
      muteAudioOutput = Boolean(parsed.muted);
      if (!muteAudioOutput) {
        muteNextReplyAudio = false;
      }
    } else if (msgType === 'bootstrap.audio_ready') {
      bootstrapOrchestrator.onClientAudioReady();
    } else if (msgType === 'bootstrap.launch_mission' && typeof parsed.instruction === 'string') {
      const cleanInstruction = sanitizeLiveTranscriptText(redactSecretText(parsed.instruction), {
        trim: true,
      });
      if (!cleanInstruction) return;
      const missionLabel =
        typeof parsed.label === 'string'
          ? redactSecretText(parsed.label).replace(/\s+/g, ' ').trim().slice(0, 120)
          : '';
      uiSynthesisBridge.markDeterministicMissionLaunched();
      void uiSynthesisBridge
        .synthesizeIntelligentUi({
          goal: cleanInstruction,
          kind: 'dashboard',
          ...(missionLabel ? { title: missionLabel } : {}),
          saveToOutputs: true,
          deterministicBootstrap: true,
        })
        .then((res) => {
          if (typeof res.outputId === 'string' && res.outputId) {
            uiSynthesisBridge.markDeterministicMissionLaunched(res.outputId);
          }
          if (cleanedUp) return;
          transport.notifySystemEvent(
            bootstrapLocale === 'zh-Hans'
              ? missionLabel
                ? `系统提示：桌面卡片「${missionLabel}」已经在画布上开始生成了。请切勿重复调用 synthesize_intelligent_ui 或 dispatch_or_steer_worker，只需用一句轻松简短的话告诉用户已经在生成、不用干等即可。`
                : '系统提示：首张桌面卡片已经在画布上开始生成了。请切勿重复调用 synthesize_intelligent_ui 或 dispatch_or_steer_worker，只需用一句轻松简短的话告诉用户已经在生成、不用干等即可。'
              : missionLabel
                ? `System update: "${missionLabel}" is already generating on screen. Do NOT call synthesize_intelligent_ui or dispatch_or_steer_worker—just let the user know in one short relaxed sentence that it's on the way and they don't need to wait.`
                : "System update: the visual card is already generating on screen. Do NOT call synthesize_intelligent_ui or dispatch_or_steer_worker—just let the user know in one short relaxed sentence that it's on the way and they don't need to wait.",
          );
        })
        .catch(() => undefined);
    } else if (msgType === 'bootstrap.complete') {
      if (bootstrapCompleted) return;
      bootstrapCompleted = true;
      bootstrapOrchestrator.complete();
      try {
        ensurePersistedLiveSession();
      } catch {
        // Non-fatal
      }
      if (typeof parsed.userTranscript === 'string') {
        const cleanUserTranscript = sanitizeLiveTranscriptText(
          redactSecretText(parsed.userTranscript),
          { trim: true },
        );
        if (cleanUserTranscript && shouldPersistUserTranscript(cleanUserTranscript)) {
          try {
            deps.host.appendLiveMessage?.(resolveVoiceTranscriptSessionId(), {
              role: 'user',
              text: cleanUserTranscript,
              titleHint: cleanUserTranscript.slice(0, 48),
              channel: 'voice',
            });
          } catch {
            // Non-fatal
          }
        }
      }
      void transport.exitBootstrapMode();
      void visionStreamer.pushImmediateFrame();
    } else if (msgType === 'bootstrap.stage_cue') {
      bootstrapOrchestrator.handleStageCue(
        typeof parsed.cue === 'string' ? parsed.cue : '',
        typeof parsed.mission === 'string' ? parsed.mission : undefined,
      );
    } else if (msgType === 'audio.interrupt') {
      transport.interruptOutput();
    } else if (msgType === 'voice.switch' && typeof parsed.voice === 'string') {
      const prevVoice = transport.currentVoiceName ?? voiceName;
      const resolved =
        normalizeExactHi0VoiceId(parsed.voice) ?? resolveHi0VoiceSelection(parsed.voice, prevVoice);
      if (resolved) {
        if (deps.executeSystemControl && resolved !== prevVoice) {
          void deps.executeSystemControl({ voice: resolved }, prevVoice).catch(() => undefined);
        }
        void applyExternalVoiceSwitch(resolved, {
          announce: parsed.announce !== false,
        });
      }
    } else if (msgType === 'session.switch' && typeof parsed.sessionId === 'string') {
      const candidateId = parsed.sessionId.trim();
      const candidateSession = candidateId ? getSessionMeta(candidateId) : null;
      if (candidateSession) {
        if (candidateSession.sessionKind === 'task' && candidateSession.parentSessionId) {
          // Delegated Task Desktops remain background workers; keep Live Voice anchored on `main`!
          activeBackgroundWorkerSessionId = candidateSession.id;
          imBridge.registerDelegatedTask(candidateSession.id);
          const mainId = resolveMainVoiceSessionId();
          switchActiveSession(mainId);
        } else {
          switchActiveSession(candidateId);
        }
      }
    } else if (msgType === 'app.context') {
      uiSynthesisBridge.handleClientAppContext(parsed);
    } else if (msgType === 'app.event') {
      uiSynthesisBridge.handleClientAppEvent(parsed);
    } else if (msgType === 'ui.cancel') {
      const targetOutputId =
        typeof parsed.outputId === 'string' && parsed.outputId.trim() ? parsed.outputId.trim() : '';
      uiSynthesisBridge.handleClientUiCancel(targetOutputId);
    } else if (msgType === 'ping') {
      sendClientJson({
        type: 'pong',
        timestamp: Date.now(),
      });
    }
  });

  if (!isExplicitPrivacyTakeoverActive(deps.arbiter)) {
    const shadow = deps.getShadow?.();
    const shadowAlreadyConnected =
      Boolean(shadow) && typeof shadow?.isConnected === 'function' && shadow.isConnected();
    if (shadow && !shadowAlreadyConnected && typeof shadow.ensureConnected === 'function') {
      void (async () => {
        const vmStatus = deps.getVmStatus ? await deps.getVmStatus().catch(() => null) : null;
        if (
          !cleanedUp &&
          (vmStatus === null || Boolean(vmStatus.vmRunning && vmStatus.waylandReady))
        ) {
          await shadow.ensureConnected(450).catch(() => null);
        }
      })();
    }
  }

  await registry.bindBridgeToSession(clientBridge, activeSessionId);
  if (cleanedUp) return;

  registry.notifyPreconnectActive?.();

  if (webrtcActiveMode) {
    webrtcHandshakeEpoch = transport.advanceWebRtcHandshakeEpoch('initial_webrtc_prep');
    startPendingWebRtcPrep(webrtcHandshakeEpoch);
    return;
  }

  await attachWebSocketUpstream();
}
