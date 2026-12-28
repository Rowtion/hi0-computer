import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { performance } from 'node:perf_hooks';
import {
  DEFAULT_HI0_LIVE_VOICE,
  GEMINI_LIVE_DEFAULT_MODEL,
  GEMINI_LIVE_INPUT_SAMPLE_RATE_HZ,
  GEMINI_LIVE_OUTPUT_SAMPLE_RATE_HZ,
  GeminiLiveTransport,
  matchInstantLiveSystemReflex,
  normalizeExactHi0VoiceId,
  normalizeLiveVoiceModel,
  resolveHi0VoiceSelection,
  sanitizeLiveTranscriptText,
  StreamingLiveTranscriptSanitizer,
  type GeminiLiveStageExtras,
  type Hi0SystemControlPatch,
  type LiveVoiceEngineMode,
  type LiveWebSocketLike,
  type SharedCapabilityRegistry,
} from '@hi0/managed-agent';
import type { LiveVoiceModel, ManagedSessionStatus, McpToolName } from '@hi0/protocol';
import WebSocket from 'ws';
import type { ActivityStreamEvent, WorkspaceOutputItem } from '../activity.js';
import { isExplicitPrivacyTakeoverActive, type ArbiterSnapshot } from '../arbiter.js';
import { withTimeoutOrNull } from '../async-timeout.js';
import type { ManagedAgentHost } from '../managed-agent-host.js';
import {
  createLiveReflexActuators,
  isBlankOrNewTabPageUrl,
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
  isExplicitWindowCloseIntent,
  isExplicitWorkerStopIntent,
  LiveActionArbiter,
  matchInstantCasualPlayReflex,
  matchInstantInteractiveControlReflex,
  parseInstantDirectionalKeys,
} from './live-action-arbiter.js';
import { LiveBootstrapOrchestrator } from './live-bootstrap-orchestrator.js';
import { LiveImBridge } from './live-im-bridge.js';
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

const MAX_ROLLING_MIC_CLIP_BYTES = 30 * GEMINI_LIVE_INPUT_SAMPLE_RATE_HZ * 2;
const STAGE_VISION_CDP_TIMEOUT_MS = 1_500;
const STAGE_VISION_SHADOW_TIMEOUT_MS = 1_500;
const STAGE_VISION_SNAPSHOT_TIMEOUT_MS = 1_500;
const STAGE_EXTRAS_CDP_TIMEOUT_MS = 600;
const STAGE_PRUNE_TARGETS_TIMEOUT_MS = 800;
const STAGE_HYDRATION_TARGETS_TIMEOUT_MS = 1_000;
const STAGE_HYDRATION_EVAL_TIMEOUT_MS = 1_500;
const EXPLICIT_WORKER_STOP_WINDOW_MS = 15_000;
const LOCAL_KEY_REFLEX_DEDUPE_WINDOW_MS = 5_500;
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

export interface ManagedLiveWebSocketDeps {
  host: ManagedAgentHost;
  getServerPort: () => number;
  extraAllowedOrigins?: readonly string[];
  authenticateRequest: (req: IncomingMessage, url: URL) => ManagedLiveRequestAuth;
  ensureVaultReady?: () => Promise<boolean>;
  getShadow?: () => ShadowCompositor | undefined;
  vm?: LiveReflexVmLike;
  hostBrowser?: LiveReflexHostBrowserLike | null;
  arbiter?: {
    getSnapshot?: () => Pick<ArbiterSnapshot, 'state' | 'locked'>;
    guardMcpTool?: (tool: McpToolName) => unknown;
  };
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
  heartbeatIntervalMs?: number;
  heartbeatMaxMissedPongs?: number;
  wsBackpressureSoftBytes?: number;
  wsBackpressureHardBytes?: number;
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
  const resolveMainVoiceSessionId = (): string => {
    if (typeof deps.host.getOrCreateMainSession === 'function') {
      return deps.host.getOrCreateMainSession().id;
    }
    if (!ephemeralLiveSessionId) {
      const created = deps.host.createSession({ title: 'Hi0', sessionKind: 'main' });
      ephemeralLiveSessionId = created.id;
    }
    return ephemeralLiveSessionId;
  };

  const requestedSessionId = url.searchParams.get('sessionId')?.trim() ?? '';
  let activeSessionId = '';
  if (bootstrapParam) {
    activeSessionId = `bootstrap_${randomUUID().slice(0, 8)}`;
  } else if (requestedSessionId) {
    const requestedSession = deps.host.getSession(requestedSessionId);
    if (
      requestedSession &&
      (requestedSession.sessionKind === 'main' ||
        isSessionBusyStatus(requestedSession.status) ||
        (requestedSession.status === 'idle' && requestedSession.messages.length === 0))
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
        code: 'missing_api_key',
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
  let muteAudioOutput = false;
  let muteNextReplyAudio = false;
  let upstreamReadyLogged = false;
  let firstAudioOutLogged = false;
  let latestUserSpeechTranscript = '';
  let lastPersistedUserTranscript = '';
  let lastPersistedUserTranscriptAt = 0;
  let lastPersistedAssistantTranscript = '';
  let lastPersistedAssistantTranscriptAt = 0;
  let activeBackgroundWorkerSessionId: string | null = null;
  let lastWorkerDispatchedAt = 0;
  let lastExplicitUserStopIntentAt = 0;
  let lastAllowedModelReplyTriggerAt = Date.now();
  let modelRepliedSinceLastTrigger = false;
  let currentUserTurnSeq = 0;
  let lastDirectionalTurnSeq = 0;
  let lastDirectionalReflexAt = 0;
  let lastInstantCloseReflexAt = 0;
  let lastInstantStopReflexAt = 0;
  let lastInstantSpeedReflexAt = 0;
  let lastInstantSpeedMode: 'faster' | 'max' | 'slower' | null = null;
  let lastCasualPlayCommandAt = 0;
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

  const rollingMicChunks: Buffer[] = [];
  let rollingMicBytes = 0;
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

  let teardownClientRef:
    | ((closeOptions?: { code: number; reason: string }) => Promise<void>)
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
        void teardownClientRef?.();
      },
    });

  const emitLiveAgentCursor = (opts: {
    summary: string;
    tool?: McpToolName;
    windowKey?: 'host-browser' | 'stage';
    kind?: 'click' | 'move' | 'drag' | 'element';
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    from?: { x: number; y: number };
    to?: { x: number; y: number };
    durationMs?: number;
  }): void => {
    if (cleanedUp || !deps.broadcastActivityEvent) return;
    const cleanSummary = redactSecretText(opts.summary).replace(/\s+/g, ' ').trim().slice(0, 72);
    if (!cleanSummary) return;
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
        x: opts.x ?? 760,
        y: opts.y ?? 140,
        width: opts.width ?? 0,
        height: opts.height ?? 0,
        ...(opts.from ? { from: opts.from } : {}),
        ...(opts.to ? { to: opts.to } : {}),
        space: 'viewport_logical',
        kind: opts.kind ?? 'move',
        windowKey: opts.windowKey ?? 'stage',
        durationMs: opts.durationMs ?? 2400,
      },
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
    const buf =
      typeof rawPcm === 'string'
        ? Buffer.from(rawPcm.replace(/^data:[^;,]+;base64,/i, '').replace(/\s+/g, ''), 'base64')
        : Buffer.isBuffer(rawPcm)
          ? rawPcm
          : Buffer.from(rawPcm.buffer, rawPcm.byteOffset, rawPcm.byteLength);
    const aligned = buf.byteLength & ~1;
    if (aligned <= 0) return;
    const copy = Buffer.from(buf.subarray(0, aligned));
    rollingMicChunks.push(copy);
    rollingMicBytes += copy.byteLength;
    while (rollingMicBytes > MAX_ROLLING_MIC_CLIP_BYTES && rollingMicChunks.length > 1) {
      const evicted = rollingMicChunks.shift();
      if (evicted) rollingMicBytes -= evicted.byteLength;
    }
  };

  const sliceRecentRollingMicBytes = (seconds: number): Buffer => {
    if (rollingMicBytes <= 0 || rollingMicChunks.length === 0) {
      return Buffer.alloc(0);
    }
    const clampedSec = Math.max(1, Math.min(30, seconds));
    const wantedBytes = Math.min(
      rollingMicBytes,
      (Math.round(clampedSec * GEMINI_LIVE_INPUT_SAMPLE_RATE_HZ) * 2) & ~1,
    );
    const full =
      rollingMicChunks.length === 1
        ? rollingMicChunks[0]!
        : Buffer.concat(rollingMicChunks, rollingMicBytes);
    const startOffset = Math.max(0, full.byteLength - wantedBytes) & ~1;
    return full.subarray(startOffset);
  };

  const canPersistLiveTranscript = (): boolean =>
    !bootstrapOrchestrator.isBootstrapMode &&
    Boolean(deps.host.getSession(resolveVoiceTranscriptSessionId()));

  const shouldPersistUserTranscript = (text: string): boolean => {
    const now = Date.now();
    if (
      text === lastPersistedUserTranscript &&
      now - lastPersistedUserTranscriptAt < TRANSCRIPT_REPEAT_DEDUPE_WINDOW_MS
    ) {
      return false;
    }
    lastPersistedUserTranscript = text;
    lastPersistedUserTranscriptAt = now;
    return true;
  };

  const shouldPersistAssistantTranscript = (text: string): boolean => {
    const now = Date.now();
    if (
      text === lastPersistedAssistantTranscript &&
      now - lastPersistedAssistantTranscriptAt < TRANSCRIPT_REPEAT_DEDUPE_WINDOW_MS
    ) {
      return false;
    }
    lastPersistedAssistantTranscript = text;
    lastPersistedAssistantTranscriptAt = now;
    return true;
  };

  const buildStageOpenWindows = async (
    canvasApp?: ActiveCanvasAppState | null,
    canvasCards?: readonly CanvasCardRef[],
    prefetchedHostBrowserTargets?: readonly CdpTarget[],
  ): Promise<NonNullable<GeminiLiveStageExtras['openWindows']>> => {
    const observeBlocked = isExplicitPrivacyTakeoverActive(deps.arbiter);
    const shadow = observeBlocked ? undefined : deps.getShadow?.();
    const rawWindows = shadow ? shadow.windows() : [];
    const visibleWaylandCount = rawWindows.filter(
      (w) => !w.hidden && !w.minimized && w.width > 0 && w.height > 0,
    ).length;
    const hostBrowserForeground =
      !observeBlocked &&
      Boolean(deps.hostBrowser?.isRunning()) &&
      (deps.hostBrowser?.shouldPreferForDesktopScreenshot
        ? deps.hostBrowser.shouldPreferForDesktopScreenshot(visibleWaylandCount)
        : visibleWaylandCount === 0);

    const openWindows = rawWindows
      .filter((w) => !w.hidden)
      .slice(0, 12)
      .map((w, idx) => ({
        ...(w.appId ? { appId: w.appId } : {}),
        ...(w.title ? { title: redactSecretText(w.title).slice(0, 140) } : {}),
        active: !hostBrowserForeground && !canvasApp && idx === 0 && !w.minimized,
      }));

    if (!observeBlocked && deps.hostBrowser?.isRunning()) {
      const targets =
        prefetchedHostBrowserTargets !== undefined
          ? prefetchedHostBrowserTargets
          : ((await withTimeoutOrNull(
              deps.hostBrowser
                .cdpTargets({ timeoutMs: stageExtrasCdpTimeoutMs })
                .catch(() => []),
              stageExtrasCdpTimeoutMs + 50,
            )) ?? []);
      const pageTargets = targets.filter(
        (t) =>
          t.type === 'page' &&
          !t.url.startsWith('devtools://') &&
          !t.url.startsWith('chrome-extension://') &&
          !isBlankOrNewTabPageUrl(t.url),
      );
      for (let i = 0; i < Math.min(4, pageTargets.length); i += 1) {
        const pt = pageTargets[i]!;
        const cleanTitle = redactSecretText(pt.title || pt.url).slice(0, 140);
        const entry = {
          appId: 'chromium',
          ...(cleanTitle ? { title: cleanTitle } : {}),
          active: !canvasApp && hostBrowserForeground && i === 0,
        };
        if (hostBrowserForeground && i === 0) {
          openWindows.unshift(entry);
        } else {
          openWindows.push(entry);
        }
      }
    }

    if (canvasCards && canvasCards.length > 0) {
      const seenCardIds = new Set<string>();
      for (const card of [...canvasCards].reverse()) {
        if (!card.outputId || seenCardIds.has(card.outputId)) continue;
        seenCardIds.add(card.outputId);
        const isPrimary = canvasApp?.outputId === card.outputId;
        const suffix = isPrimary && canvasApp?.lastEvent ? ` — ${canvasApp.lastEvent}` : '';
        openWindows.unshift({
          appId: card.kind === 'html' ? 'hi0-interactive-app' : 'hi0-canvas-card',
          title: redactSecretText(`[id=${card.outputId}] ${card.title}${suffix}`).slice(0, 180),
          active: isPrimary,
        });
      }
    } else if (canvasApp) {
      const appSummary = canvasApp.lastEvent
        ? `[id=${canvasApp.outputId}] ${canvasApp.title} — ${canvasApp.lastEvent}`
        : `[id=${canvasApp.outputId}] ${canvasApp.title}`;
      openWindows.unshift({
        appId: canvasApp.kind === 'html' ? 'hi0-interactive-app' : 'hi0-canvas-card',
        title: redactSecretText(appSummary).slice(0, 180),
        active: true,
      });
    }

    return openWindows.slice(0, 12);
  };

  const buildStageExtras = async (
    canvasApp?: ActiveCanvasAppState | null,
    canvasCards?: readonly CanvasCardRef[],
  ): Promise<GeminiLiveStageExtras> => {
    const observeBlocked = isExplicitPrivacyTakeoverActive(deps.arbiter);
    const [hostBrowserTargets, rawOutputs] = await Promise.all([
      !observeBlocked && deps.hostBrowser?.isRunning()
        ? withTimeoutOrNull(
            deps.hostBrowser
              .cdpTargets({ timeoutMs: stageExtrasCdpTimeoutMs })
              .catch(() => []),
            stageExtrasCdpTimeoutMs + 50,
          ).then((targets) => targets ?? [])
        : Promise.resolve<readonly CdpTarget[] | undefined>(undefined),
      (async () => (await deps.listRecentOutputs?.()) ?? [])(),
    ]);
    const openWindows = await buildStageOpenWindows(canvasApp, canvasCards, hostBrowserTargets);
    const seenOutNames = new Set<string>();
    const recentOutputs: Array<{ path: string; name: string }> = [];
    for (const item of rawOutputs) {
      if (recentOutputs.length >= 6) break;
      const rawName = (item.name || item.path.split('/').pop() || '').trim();
      if (!rawName) continue;
      const cleanRel = item.path.replace(/^\/?workspace\/(?:out\/)?/i, '').replace(/^\/+/, '');
      const segments = cleanRel.split('/').filter(Boolean);
      const displayName =
        segments.length >= 2 && /\.(?:js|mjs|cjs|ts|tsx|jsx|css|map)$/i.test(rawName)
          ? segments[0]!
          : rawName;
      const key = displayName.toLowerCase();
      if (seenOutNames.has(key)) continue;
      seenOutNames.add(key);
      recentOutputs.push({ path: displayName, name: displayName });
    }
    const userContextBlock = deps.host.getUserContextBlock?.(deps.getUiLanguage?.()) || '';
    const approximateLocation = deps.getApproximateLocation?.()?.trim() || '';

    const recentConversationTurns: Array<{ role: 'user' | 'model'; text: string }> = [];
    try {
      const existingMain = deps.host
        .listSessions(100)
        .sessions.find((sess) => sess.sessionKind === 'main');
      const mainSess = existingMain ? deps.host.getSession(existingMain.id) : null;
      if (mainSess && Array.isArray(mainSess.messages) && mainSess.messages.length > 0) {
        for (const msg of mainSess.messages.slice(-10)) {
          const text = typeof msg.text === 'string' ? msg.text.replace(/\s+/g, ' ').trim() : '';
          if (!text) continue;
          if (msg.role === 'user' || msg.role === 'assistant') {
            recentConversationTurns.push({
              role: msg.role === 'assistant' ? 'model' : 'user',
              text: text.slice(0, 480),
            });
          }
        }
      }
    } catch {
      // Non-fatal
    }

    return {
      openWindows,
      ...(recentOutputs.length > 0 ? { recentOutputs } : {}),
      ...(userContextBlock ? { userContextBlock } : {}),
      ...(approximateLocation ? { approximateLocation } : {}),
      ...(recentConversationTurns.length > 0 ? { recentConversationTurns } : {}),
    };
  };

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

  // 2. Single-Authority Action Arbiter (ZERO racing Tool Grounder!)
  const actionArbiter = new LiveActionArbiter({
    arbiter: deps.arbiter,
    getCleanFrameDigest: () => {
      const shadow = deps.getShadow?.();
      if (!shadow || typeof shadow.getDesktopFrameDigest !== 'function') return null;
      try {
        return shadow.getDesktopFrameDigest()?.hash ?? null;
      } catch {
        return null;
      }
    },
    onAfterVisualMutation: async () => {
      if (visionStreamer) {
        await visionStreamer.pushImmediateFrame();
      }
    },
    onLocalActionReceipt: (receipt) => {
      if (transport?.capabilities.supportsMidSessionInput) {
        transport.sendMidSessionInput(receipt, 'queue');
      }
    },
  });

  const reflexActuators = createLiveReflexActuators({
    arbiter: deps.arbiter,
    vm: deps.vm,
    hostBrowser: deps.hostBrowser,
    getShadow: deps.getShadow,
    getUiLanguage: deps.getUiLanguage,
    onPointerAction: (ev) => emitLiveAgentCursor(ev),
    onAfterVisualMutation: async () => {
      if (visionStreamer) {
        await visionStreamer.pushImmediateFrame();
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
  }): Promise<{
    accepted: true;
    sessionId: string;
    action: 'dispatched' | 'steered';
    status: string;
  }> => {
    bootstrapOrchestrator.markMissionStarted();
    reflexActuators.stopActiveKeyBurst();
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
    const mainSession =
      typeof deps.host.getOrCreateMainSession === 'function'
        ? deps.host.getOrCreateMainSession()
        : deps.host.getSession(activeSessionId) ??
          deps.host.createSession({ title: 'Hi0', sessionKind: 'main' });

    // Check if an existing delegated Task Desktop (or explicitly switched task desktop) is busy for steering
    const steerCandidateId =
      activeBackgroundWorkerSessionId && input.mode !== 'prompt'
        ? activeBackgroundWorkerSessionId
        : activeSessionId !== mainSession.id && input.mode !== 'prompt'
          ? activeSessionId
          : null;
    const steerCandidate = steerCandidateId ? deps.host.getSession(steerCandidateId) : null;
    const shouldSteer = Boolean(
      steerCandidate &&
        steerCandidate.sessionKind !== 'main' &&
        !steerCandidate.desktopClosedAt &&
        isSessionBusyStatus(steerCandidate.status) &&
        input.mode !== 'prompt',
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
    const currentSession = deps.host.getSession(activeSessionId);
    const isMainOrMissing =
      !currentSession ||
      currentSession.sessionKind === 'main' ||
      Boolean(currentSession.desktopClosedAt);
    const shouldSpawnNewDesktop = isMainOrMissing || input.mode === 'prompt';

    let targetTaskSession = currentSession;
    if (shouldSpawnNewDesktop) {
      const spawned = deps.host.createSession({
        title: cleanInstruction.slice(0, 48) || 'New Task',
        sessionKind: 'task',
        parentSessionId: mainSession.id,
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
              parentSessionId: mainSession.id,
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

  // 3. Configure System helper (shared by voice tool & Tier-0 local system fast path)
  const executeConfigureSystem = async (
    patch: Hi0SystemControlPatch,
    origin: 'voice_tool' | 'tier0_local_fast_path' = 'voice_tool',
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
        const isZhUi = deps.getUiLanguage?.() !== 'en';
        if (filteredPatch.wallpaper || filteredPatch.wallpaperPath) {
          emitLiveAgentCursor({
            summary: isZhUi ? '正在更换壁纸' : 'Changing wallpaper',
            tool: 'ui_pointer',
            windowKey: 'stage',
            x: 780,
            y: 140,
            durationMs: 2200,
          });
        } else if (filteredPatch.openSettings && filteredPatch.openSettings !== 'close') {
          emitLiveAgentCursor({
            summary: isZhUi ? '打开系统设置' : 'Opening settings',
            tool: 'ui_pointer',
            windowKey: 'stage',
            x: 780,
            y: 140,
            durationMs: 2200,
          });
        } else if (!filteredPatch.inspect) {
          emitLiveAgentCursor({
            summary: isZhUi ? '调整系统偏好' : 'Updating preferences',
            tool: 'ui_pointer',
            windowKey: 'stage',
            x: 780,
            y: 140,
            durationMs: 2000,
          });
        }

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
          sendClientJson({
            type: 'live.voice.changed',
            sessionId: activeSessionId,
            voice: nextVoice,
            timestamp: Date.now(),
          });
          if (nextVoice !== prevVoice && !cleanedUp) {
            voiceSwitched = await transport.switchVoice(nextVoice, {
              announce: true,
              ...(latestUserSpeechTranscript
                ? { userTranscript: latestUserSpeechTranscript }
                : {}),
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
    minVideoIntervalMs: Math.max(100, Math.floor(visionIntervalMs * 0.85)),
    fetchImpl: deps.fetchImpl ?? proxyFetch,
    onWebRtcRenegotiate: (payload) => {
      if (cleanedUp || clientWs.readyState !== WebSocket.OPEN) return;
      sendClientJson({
        type: 'webrtc.renegotiate',
        sessionId: activeSessionId,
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
      visionStreamer?.markActivity({ pushIfWoken: false });
      const rawDetail = (() => {
        const a = telemetry.args;
        if (!a || typeof a !== 'object') return '';
        if (typeof a.query === 'string' && a.query.trim()) return a.query.trim();
        if (Array.isArray(a.queries)) {
          const firstQ = a.queries.find(
            (q): q is string => typeof q === 'string' && q.trim().length > 0,
          );
          if (firstQ) return firstQ.trim();
        }
        const rawUrl =
          typeof a.url === 'string' && a.url.trim()
            ? a.url.trim()
            : Array.isArray(a.urls)
              ? a.urls
                  .find((u): u is string => typeof u === 'string' && u.trim().length > 0)
                  ?.trim() ?? ''
              : '';
        if (rawUrl) {
          try {
            const parsed = new URL(/^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`);
            return parsed.hostname.replace(/^www\./, '');
          } catch {
            return rawUrl;
          }
        }
        if (typeof a.app === 'string' && a.app.trim()) return a.app.trim();
        if (typeof a.title === 'string' && a.title.trim()) return a.title.trim();
        if (typeof a.goal === 'string' && a.goal.trim()) return a.goal.trim();
        if (typeof a.instruction === 'string' && a.instruction.trim()) return a.instruction.trim();
        if (typeof a.text === 'string' && a.text.trim()) return a.text.trim();
        if (Array.isArray(a.keys) && a.keys.length > 0) {
          return `keys:${a.keys.slice(0, 6).join(',')}${typeof a.repeat === 'number' && a.repeat > 1 ? `x${a.repeat}` : ''}`;
        }
        if (typeof a.key === 'string' && a.key.trim()) return `key:${a.key.trim()}`;
        if (typeof a.action === 'string' && a.action.trim()) return `action:${a.action.trim()}`;
        return '';
      })();
      const cleanDetail = rawDetail
        ? redactSecretText(rawDetail).replace(/\s+/g, ' ').trim().slice(0, 48)
        : '';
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
      if (telemetry.status === 'started') {
        const isZhUi = deps.getUiLanguage?.() !== 'en';
        const cursorSummary =
          telemetry.name === 'stage_control'
            ? cleanDetail
              ? isZhUi
                ? `整理窗口 · ${cleanDetail}`
                : `Stage · ${cleanDetail}`
              : isZhUi
                ? '正在整理桌面窗口'
                : 'Updating desktop stage'
            : telemetry.name === 'open_url_or_app'
              ? cleanDetail
                ? isZhUi
                  ? `打开 · ${cleanDetail}`
                  : `Opening ${cleanDetail}`
                : isZhUi
                  ? '正在打开页面…'
                  : 'Opening…'
              : telemetry.name === 'dispatch_or_steer_worker'
                ? isZhUi
                  ? '已在后台开启任务…'
                  : 'Starting background task…'
                : telemetry.name === 'synthesize_intelligent_ui'
                  ? isZhUi
                    ? '正在构建作品…'
                    : 'Building artifact…'
                  : telemetry.name === 'configure_system'
                    ? isZhUi
                      ? '正在调整系统设置…'
                      : 'Updating system…'
                    : '';
        if (cursorSummary) {
          emitLiveAgentCursor({
            summary: cursorSummary,
            tool: 'ui_pointer',
            windowKey: 'stage',
            x: 740,
            y: 360,
            durationMs: 2200,
          });
        }
      }
    },
    workerBridge: {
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
            status: deps.host.getSession(targetId)?.status ?? 'running',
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
    ensureSessionForSynthesis: (titleHint) => {
      if (!deps.host.getSession(activeSessionId)) {
        const created = deps.host.createSession({ title: titleHint });
        activeSessionId = created.id;
        transport.setSessionId(activeSessionId);
        void registry.bindBridgeToSession(clientBridge, activeSessionId);
        sendClientJson({
          type: 'session.switched',
          sessionId: activeSessionId,
        });
      }
      return activeSessionId;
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
          isSessionBusyStatus(deps.host.getSession(activeBackgroundWorkerSessionId)?.status),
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
      if (cleanedUp || bootstrapOrchestrator.isBootstrapMode || !transport.connected) return;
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

  let webrtcActiveMode = requestedTransport === 'webrtc';
  let webrtcFallbackTriggered = false;
  let webrtcHandshakeEpoch = 0;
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

  const abortAllWebRtcSignaling = (reason = 'webrtc_signaling_aborted'): void => {
    abortPendingWebRtcPrep(reason);
    for (const ctrl of Array.from(activeWebRtcOfferControllers)) {
      if (!ctrl.signal.aborted) {
        ctrl.abort(new Error(reason));
      }
    }
    activeWebRtcOfferControllers.clear();
  };

  const startPendingWebRtcPrep = (
    epoch: number,
  ): Promise<{ interactionId: string; model: string; voice: string }> => {
    abortPendingWebRtcPrep('superseded_by_new_prep');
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
    sendClientJson({
      type: 'live.voice.changed',
      sessionId: activeSessionId,
      voice: resolved,
      timestamp: Date.now(),
    });
    if (resolved === prev && transport.connected) return true;
    return transport.switchVoice(resolved, { announce: options?.announce !== false });
  };

  const notifySessionSystemText = (text: string): boolean => {
    if (cleanedUp || !transport.connected) return false;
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

  const resetSessionState = (): void => {
    rollingOutputByQuery.clear();
    latestUserSpeechTranscript = '';
    lastPersistedUserTranscript = '';
    lastPersistedUserTranscriptAt = 0;
    lastPersistedAssistantTranscript = '';
    lastPersistedAssistantTranscriptAt = 0;
    clearPartialDirectionTimer();
    clearCasualPlayFallbackTimer();
    clearSilentContextRefreshTimer();
    utteranceDispatchedDirections = [];
    pendingInterimDirectionDispatches.length = 0;
    recentLocalKeyReflexes.length = 0;
    suppressDirectionalAckUntil = 0;
    actionArbiter.reset();
    visionStreamer.reset();
    uiSynthesisBridge.reset();
  };

  const unsubscribeTransport = transport.subscribe((ev) => {
    if (cleanedUp) return;
    switch (ev.type) {
      case 'audio.ready': {
        upstreamReadyLogged = true;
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
                void teardownClient();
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
          }
          latestUserSpeechTranscript = trimmedTranscript;

          // Tier-0 deterministic local fast path (routed through LiveActionArbiter, synced to voice)
          const instantSys = matchInstantLiveSystemReflex(
            trimmedTranscript,
            transport.currentVoiceName ?? voiceName,
            { final: ev.final },
          );
          if (instantSys && !bootstrapOrchestrator.isBootstrapMode) {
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
            const casualPlayMatched =
              ev.final &&
              !burstActive &&
              Boolean(deps.hostBrowser?.isRunning()) &&
              matchInstantCasualPlayReflex(trimmedTranscript);
            const parsedDirections = parseInstantDirectionalKeys(trimmedTranscript);

            if (parsedDirections && parsedDirections.length > 0) {
              if (ev.final) {
                clearPartialDirectionTimer();
                const pendingIdx = findPendingPrefixMatchIndex(parsedDirections);
                if (pendingIdx >= 0) {
                  const matched = pendingInterimDirectionDispatches.splice(pendingIdx, 1)[0]!;
                  const suffix = parsedDirections.slice(matched.keys.length);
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

            if (casualPlayMatched) {
              lastCasualPlayCommandAt = Date.now();
              clearCasualPlayFallbackTimer();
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
                        intervalMs: 140,
                        repeat: 60,
                      },
                      origin: 'tier0_local_fast_path',
                    },
                    () =>
                      reflexActuators.desktopInput({
                        sessionId: activeSessionId,
                        action: 'key',
                        keys: [...AUTONOMOUS_PLAY_KEYS],
                        intervalMs: 140,
                        repeat: 60,
                      }),
                  )
                  .then((res) => {
                    emitInstantReflexTelemetry(
                      'desktop_input',
                      'autonomous_play:watchdog',
                      performance.now() - startedPerf,
                      res.ok !== false,
                    );
                  })
                  .catch(() => undefined);
              }, 450);
              casualPlayFallbackTimer.unref?.();
            }

            if (
              ev.final &&
              isExplicitWindowCloseIntent(trimmedTranscript) &&
              deps.hostBrowser?.isRunning() &&
              Date.now() - lastInstantCloseReflexAt >= 1_500
            ) {
              const closeStartedPerf = performance.now();
              clearCasualPlayFallbackTimer();
              lastInstantCloseReflexAt = Date.now();
              suppressDirectionalAckUntil = Date.now() + 1_500;
              const isZhUi = deps.getUiLanguage?.() !== 'en';
              emitLiveAgentCursor({
                summary: isZhUi ? '关闭当前窗口' : 'Closing window',
                tool: 'ui_pointer',
                windowKey: 'host-browser',
                x: 1220,
                y: 44,
                durationMs: 900,
              });
              void actionArbiter
                .execute(
                  {
                    tool: 'close_window',
                    args: { action: 'close' },
                    origin: 'tier0_local_fast_path',
                    dedupeWindowMs: 1_500,
                  },
                  () =>
                    reflexActuators.browserAction({
                      sessionId: activeSessionId,
                      action: 'close',
                    }),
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
            if (canPersistLiveTranscript() && shouldPersistUserTranscript(trimmedTranscript)) {
              try {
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
          modelRepliedSinceLastTrigger = true;
          if (
            finalText &&
            canPersistLiveTranscript() &&
            shouldPersistAssistantTranscript(finalText)
          ) {
            try {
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
        sendClientJson({
          type: 'live.error',
          code: 'upstream_error',
          error: redactSecretText(ev.error),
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
          const wsCloseCode = closeKind === 'abnormal' ? 1011 : 1000;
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
    code: number;
    reason: string;
  }): Promise<void> => {
    if (cleanedUp) return;
    cleanedUp = true;
    flushPendingAssistantTranscripts();
    webrtcHandshakeEpoch += 1;
    abortAllWebRtcSignaling('client_teardown');
    reflexActuators.stopActiveKeyBurst();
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
    if (
      clientWs.readyState === WebSocket.OPEN ||
      clientWs.readyState === WebSocket.CONNECTING
    ) {
      try {
        if (closeOptions) {
          clientWs.close(closeOptions.code, truncateWsCloseReason(closeOptions.reason));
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
      if (!cleanedUp) {
        sendClientJson({
          type: 'live.error',
          code: 'attach_failed',
          error: safeErr,
        });
        await teardownClient();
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
    void teardownClient();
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
      if (msgEpoch !== null) {
        if (msgEpoch < webrtcHandshakeEpoch) return;
        if (msgEpoch > webrtcHandshakeEpoch) webrtcHandshakeEpoch = msgEpoch;
      } else if (webrtcHandshakeEpoch === 0) {
        webrtcHandshakeEpoch = 1;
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
      const isRenegotiated = upstreamReadyLogged;
      transport.attachWebRtcDataChannelBridge(
        (payload) => {
          if (cleanedUp || clientWs.readyState !== WebSocket.OPEN || !webrtcActiveMode) {
            return false;
          }
          sendClientJson({
            type: 'webrtc.dc_send',
            sessionId: activeSessionId,
            payload,
          });
          return true;
        },
        { emitReady: !isRenegotiated },
      );
      visionStreamer.start();
    } else if (
      msgType === 'webrtc.dc_event' &&
      parsed.event &&
      typeof parsed.event === 'object' &&
      !Array.isArray(parsed.event)
    ) {
      if (!webrtcActiveMode || cleanedUp) return;
      transport.handleExternalUpstreamEvent(parsed.event as Record<string, unknown>);
    } else if (msgType === 'webrtc.fallback') {
      const msgEpoch = parseHandshakeEpoch(parsed.handshakeEpoch);
      if (msgEpoch !== null && msgEpoch < webrtcHandshakeEpoch) return;
      if (!webrtcActiveMode || webrtcFallbackTriggered || cleanedUp) return;
      webrtcFallbackTriggered = true;
      webrtcActiveMode = false;
      webrtcHandshakeEpoch = Math.max(webrtcHandshakeEpoch, msgEpoch ?? 0) + 1;
      abortAllWebRtcSignaling('webrtc_fallback');
      bootstrapOrchestrator.onWebRtcFallback(firstAudioOutLogged || rollingOutputByQuery.size > 0);
      transport.resetWebRtcBridgeOnly();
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
      bootstrapOrchestrator.complete();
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
      if (candidateId && deps.host.getSession(candidateId)) {
        if (candidateId !== activeSessionId) {
          resetSessionState();
        }
        activeSessionId = candidateId;
        transport.setSessionId(activeSessionId);
        void registry.bindBridgeToSession(clientBridge, activeSessionId);
        sendClientJson({
          type: 'session.switched',
          sessionId: activeSessionId,
        });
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

  if (webrtcActiveMode) {
    webrtcHandshakeEpoch += 1;
    startPendingWebRtcPrep(webrtcHandshakeEpoch);
    return;
  }

  await attachWebSocketUpstream();
}
