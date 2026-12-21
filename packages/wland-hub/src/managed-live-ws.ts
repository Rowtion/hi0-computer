import { randomUUID } from 'node:crypto';
import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Duplex } from 'node:stream';
import {
  buildGroundedFallbackHi0UiDocument,
  DEFAULT_HI0_LIVE_VOICE,
  extractInteractiveHtmlFromStream,
  extractRawHi0UiJsonFromStream,
  GEMINI_LIVE_INPUT_SAMPLE_RATE_HZ,
  GEMINI_LIVE_MAX_VIDEO_FRAME_BYTES,
  GEMINI_LIVE_OUTPUT_SAMPLE_RATE_HZ,
  GeminiLiveDuplexTransport,
  inferIntelligentUiSynthesisMode,
  matchInstantLiveSystemReflex,
  normalizeExactHi0VoiceId,
  normalizeHi0UiDocument,
  resolveHi0VoiceSelection,
  sanitizeInteractiveHtmlApp,
  sanitizeLiveTranscriptText,
  splitProgressiveOutputDeltas,
  wrapCanonicalHi0UiMarkdownFence,
  type GeminiLiveStageExtras,
  type Hi0SystemControlPatch,
  type IntelligentUiSynthesisRequest,
  type LiveWebSocketLike,
  type ManagedDuplexAudioEvent,
  type ManagedStageFrame,
  type SynthesizableStageSource,
} from '@hi0/managed-agent';
import type { ManagedSessionEvent, ManagedSessionStatus, McpToolName } from '@hi0/protocol';
import WebSocket, { WebSocketServer } from 'ws';
import type { WorkspaceOutputItem } from './activity.js';
import { isExplicitPrivacyTakeoverActive, type ArbiterSnapshot } from './arbiter.js';
import type { ManagedAgentHost } from './managed-agent-host.js';
import {
  createLiveReflexActuators,
  isBlankOrNewTabPageUrl,
  isSearchEnginePageUrl,
  normalizeComparableUrl,
  READ_PAGE_SUMMARY_EXPR,
  type LiveReflexHostBrowserLike,
  type LiveReflexVmLike,
  type RawDomPageSummary,
} from './managed-live-reflex.js';
import { redactSecretText } from './redaction.js';
import type { ShadowCompositor } from './shadow-compositor.js';
import type { VmStatus } from './vm-driver.js';

export const MANAGED_LIVE_WS_PATH = '/api/managed/live';
const STAGE_VISION_INTERVAL_MS = 1_000;
const MAX_WS_PAYLOAD_BYTES = 1 * 1024 * 1024;
/** Rolling 30s @ 16 kHz mono Int16LE in-memory ring buffer (`960,000 bytes`) for on-demand `capture_live_audio_clip` DSP inspection. */
const MAX_ROLLING_MIC_CLIP_BYTES = 30 * GEMINI_LIVE_INPUT_SAMPLE_RATE_HZ * 2;

export type ManagedLiveRequestAuth =
  | { kind: 'session'; canControl: true }
  | { kind: 'viewer'; canControl: boolean }
  | null;

export interface ManagedLiveWebSocketDeps {
  host: ManagedAgentHost;
  getServerPort: () => number;
  extraAllowedOrigins?: readonly string[];
  authenticateRequest: (req: IncomingMessage, url: URL) => ManagedLiveRequestAuth;
  getShadow?: () => ShadowCompositor | undefined;
  vm?: LiveReflexVmLike;
  hostBrowser?: LiveReflexHostBrowserLike | null;
  arbiter?: {
    getSnapshot?: () => Pick<ArbiterSnapshot, 'state' | 'locked'>;
    guardMcpTool?: (tool: McpToolName) => unknown;
  };
  getVmStatus?: () => Promise<VmStatus | null>;
  listRecentOutputs?: () => readonly WorkspaceOutputItem[];
  saveLiveOutput?: (input: {
    title?: string;
    content: string;
    filename?: string;
    sessionId: string;
  }) => Promise<{ path: string; relPath: string; title: string; previewUrl?: string } | null>;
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
  createUpstreamWebSocket?: (url: string) => LiveWebSocketLike;
  getDefaultVoice?: () => string | undefined;
  getDefaultVoiceModel?: () => 'gemini-live-duplex-1' | 'gemini-live-1' | undefined;
  getCurrentTheme?: () => 'light' | 'dark' | undefined;
  getUiLanguage?: () => string | null | undefined;
  executeSystemControl?: (
    patch: Hi0SystemControlPatch,
    currentVoice?: string | null,
  ) => Promise<Record<string, unknown>>;
}

export interface ManagedLiveWebSocketController {
  readonly path: string;
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, url: URL): boolean;
  switchActiveVoice(nextVoice: string, options?: { announce?: boolean }): Promise<number>;
  close(): Promise<void>;
}

export function isLoopbackRemoteAddress(remoteAddress: string | undefined): boolean {
  if (!remoteAddress) return false;
  const clean = remoteAddress.trim().toLowerCase();
  return (
    clean === '127.0.0.1' ||
    clean === '::1' ||
    clean === '::ffff:127.0.0.1' ||
    clean === '0:0:0:0:0:0:0:1'
  );
}

/**
 * Strict CSWSH-resistant Origin validation for `/api/managed/live`:
 * - Rejects `'null'` origins and cross-port / external websites (`403 Forbidden`).
 * - Allows native desktop shell custom `app://` origins from loopback.
 * - Allows `http(s)://127.0.0.1:<hubPort>`, `localhost:<hubPort>`, `[::1]:<hubPort>`,
 *   `hi0.localhost:<hubPort>` (or `HI0_CONSOLE_PORT` / `extraAllowedOrigins`).
 * - Allows missing `Origin` header ONLY from authenticated local loopback clients (e.g. CLI QA).
 */
export function isAllowedLiveWebSocketOrigin(
  origin: string | undefined,
  serverPort: number,
  extraAllowedOrigins: readonly string[] = [],
  remoteAddress?: string,
): boolean {
  if (!origin) {
    return isLoopbackRemoteAddress(remoteAddress);
  }
  const trimmed = origin.trim();
  if (!trimmed || trimmed.toLowerCase() === 'null') {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }

  if (parsed.protocol === 'app:') {
    return remoteAddress === undefined || isLoopbackRemoteAddress(remoteAddress);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }

  const lowerHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const effectivePort = parsed.port
    ? Number(parsed.port)
    : parsed.protocol === 'https:'
      ? 443
      : 80;

  const isLocalHost =
    lowerHost === '127.0.0.1' ||
    lowerHost === 'localhost' ||
    lowerHost === '::1' ||
    lowerHost === 'hi0.localhost';

  if (isLocalHost) {
    if (serverPort > 0 && effectivePort === serverPort) {
      return true;
    }
    const devConsolePort = Number(process.env.HI0_CONSOLE_PORT ?? '');
    if (Number.isInteger(devConsolePort) && devConsolePort > 0 && effectivePort === devConsolePort) {
      return true;
    }
    const hostWithPort = `${lowerHost}:${effectivePort}`;
    return extraAllowedOrigins.some((pat) => pat === '*' || pat.toLowerCase() === hostWithPort);
  }

  const hostWithPort = `${lowerHost}:${effectivePort}`;
  for (const rawPat of extraAllowedOrigins) {
    const pat = rawPat.trim().toLowerCase();
    if (!pat) continue;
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
}

function isSessionBusyStatus(status: ManagedSessionStatus | string | undefined): boolean {
  return (
    status === 'running' ||
    status === 'waiting_question' ||
    status === 'waiting_human'
  );
}

function sendSafeJson(ws: WebSocket, payload: Record<string, unknown>): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(payload));
  } catch {
    // Ignore transient send errors on closing sockets
  }
}

function buildHtmlAppFilename(titleOrGoal: string, outputId: string): string {
  const slug = titleOrGoal
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  const fallback = outputId.toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'interactive-app';
  return `${slug || fallback}.html`;
}

export function createManagedLiveWebSocketController(
  deps: ManagedLiveWebSocketDeps,
): ManagedLiveWebSocketController {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_WS_PAYLOAD_BYTES,
  });

  const activeClientCleanups = new Set<() => Promise<void>>();
  const activeVoiceSwitchers = new Set<
    (nextVoice: string, options?: { announce?: boolean }) => Promise<boolean>
  >();
  let closed = false;

  const captureCompactStageJpeg = async (
    sessionId: string,
  ): Promise<ManagedStageFrame | null> => {
    // Privacy Fence (`runtime-v1.md` §1.2 & §2.2 Rule 2): Never capture or stream desktop stage frames
    // to cloud Live models while an explicit human takeover or pause is locked (`AWAITING_HUMAN`,
    // `PAUSED`, or locked `HUMAN_TAKEOVER`), while allowing unlocked casual cursor movement.
    if (isExplicitPrivacyTakeoverActive(deps.arbiter)) {
      return null;
    }
    const shadow = deps.getShadow?.();
    const visibleWaylandWins = shadow
      ? shadow.windows().filter((w) => !w.hidden && !w.minimized && w.width > 0 && w.height > 0)
      : [];
    const preferHostBrowser =
      Boolean(deps.hostBrowser?.isRunning()) &&
      (deps.hostBrowser?.shouldPreferForDesktopScreenshot
        ? deps.hostBrowser.shouldPreferForDesktopScreenshot(visibleWaylandWins.length)
        : visibleWaylandWins.length === 0);

    if (preferHostBrowser && deps.hostBrowser) {
      for (const quality of [36, 22]) {
        const cdpShot = await deps.hostBrowser
          .cdpCommand<{ data?: string }>('Page.captureScreenshot', {
            format: 'jpeg',
            quality,
          })
          .catch(() => null);
        const b64 =
          cdpShot?.ok && typeof cdpShot.result?.data === 'string' ? cdpShot.result.data : '';
        if (b64) {
          const byteLen = Buffer.byteLength(b64, 'base64');
          if (byteLen > 0 && byteLen <= GEMINI_LIVE_MAX_VIDEO_FRAME_BYTES) {
            return {
              mimeType: 'image/jpeg',
              data: b64,
            };
          }
        }
      }
    }

    if (shadow) {
      const vmStatus = deps.getVmStatus ? await deps.getVmStatus().catch(() => null) : null;
      const canCaptureShadow =
        vmStatus === null || Boolean(vmStatus.vmRunning && vmStatus.waylandReady);
      if (canCaptureShadow) {
        try {
          let shot = await shadow.screenshotEncoded(undefined, {
            format: 'jpeg',
            quality: 58,
            scale: 0.5,
          });
          if (shot.data.length > GEMINI_LIVE_MAX_VIDEO_FRAME_BYTES - 1_024) {
            shot = await shadow.screenshotEncoded(undefined, {
              format: 'jpeg',
              quality: 42,
              scale: 0.36,
            });
          }
          if (shot.data.length > 0 && shot.data.length <= GEMINI_LIVE_MAX_VIDEO_FRAME_BYTES) {
            return {
              mimeType: shot.mimeType,
              data: shot.data.toString('base64'),
            };
          }
        } catch {
          // Fall back to host snapshot stage frame below
        }
      }
    }

    try {
      const snap = await deps.host.getLiveExecutionSnapshot(sessionId, {
        includeStageFrame: true,
      });
      if (
        snap.stageFrame?.data &&
        Buffer.byteLength(snap.stageFrame.data, 'base64') <= GEMINI_LIVE_MAX_VIDEO_FRAME_BYTES
      ) {
        return snap.stageFrame;
      }
    } catch {
      // Ignore fallback capture error
    }
    return null;
  };

  const buildStageExtras = async (
    canvasApp?: {
      outputId: string;
      title: string;
      kind: 'html' | 'hi0-ui';
      lastEvent?: string;
    } | null,
  ): Promise<GeminiLiveStageExtras> => {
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
      const targets = await deps.hostBrowser.cdpTargets().catch(() => []);
      const pageTargets = targets.filter(
        (t) =>
          t.type === 'page' &&
          !t.url.startsWith('devtools://') &&
          !t.url.startsWith('chrome-extension://'),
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

    if (canvasApp) {
      const appSummary = canvasApp.lastEvent
        ? `${canvasApp.title} — ${canvasApp.lastEvent}`
        : canvasApp.title;
      openWindows.unshift({
        appId: 'hi0-interactive-app',
        title: redactSecretText(appSummary).slice(0, 180),
        active: true,
      });
    }

    const rawOutputs = deps.listRecentOutputs?.() ?? [];
    const recentOutputs = rawOutputs.slice(0, 8).map((item) => ({
      path: item.path,
      name: item.name,
    }));
    const userContextBlock = deps.host.getUserContextBlock?.(deps.getUiLanguage?.()) || '';

    return {
      openWindows: openWindows.slice(0, 12),
      ...(recentOutputs.length > 0 ? { recentOutputs } : {}),
      ...(userContextBlock ? { userContextBlock } : {}),
    };
  };

  const handleClientConnection = async (clientWs: WebSocket, url: URL): Promise<void> => {
    const binaryAudioOut = url.searchParams.get('binary') === '1';
    const voiceName =
      url.searchParams.get('voice')?.trim() ||
      deps.getDefaultVoice?.()?.trim() ||
      DEFAULT_HI0_LIVE_VOICE;
    const requestedModel =
      url.searchParams.get('model')?.trim() ||
      deps.getDefaultVoiceModel?.()?.trim() ||
      undefined;
    const preferredModeParam = url.searchParams.get('mode')?.trim();
    const preferredMode =
      preferredModeParam === 'interactions_live' || preferredModeParam === 'bidi'
        ? preferredModeParam
        : 'auto';

    // Resolve or auto-create target Managed Session:
    // - Keep `requestedSessionId` ONLY when it is actively running (`running` / `waiting_*`)
    //   or already a clean untouched empty `idle` session (`messages.length === 0`).
    // - Otherwise (previous session is `idle` with old turns, `cancelled`, or `error`),
    //   attach to a currently running session if `sessionId` wasn't specified, or reuse/create
    //   a clean `'Live Voice'` session so stale prior conversations never bleed in.
    const resolveCleanOrIdleEmptySessionId = (): string => {
      const listed = deps.host.listSessions(10);
      const emptyIdle = listed.sessions.find((s) => {
        if (s.status !== 'idle') return false;
        const detail = deps.host.getSession(s.id);
        return Boolean(detail && detail.messages.length === 0);
      });
      return emptyIdle ? emptyIdle.id : deps.host.createSession({ title: 'Live Voice' }).id;
    };

    const requestedSessionId = url.searchParams.get('sessionId')?.trim() ?? '';
    let activeSessionId = '';
    if (requestedSessionId) {
      const requestedSession = deps.host.getSession(requestedSessionId);
      if (
        requestedSession &&
        (isSessionBusyStatus(requestedSession.status) ||
          (requestedSession.status === 'idle' && requestedSession.messages.length === 0))
      ) {
        activeSessionId = requestedSession.id;
      } else {
        activeSessionId = resolveCleanOrIdleEmptySessionId();
      }
    } else {
      const listed = deps.host.listSessions(10);
      const activeCandidate = listed.activeSessionId
        ? deps.host.getSession(listed.activeSessionId)
        : null;
      const busySession =
        activeCandidate && isSessionBusyStatus(activeCandidate.status)
          ? activeCandidate
          : listed.sessions.find((s) => isSessionBusyStatus(s.status));
      activeSessionId = busySession ? busySession.id : resolveCleanOrIdleEmptySessionId();
    }

    const creds = deps.host.resolveLiveVoiceCredentials(activeSessionId);
    if (!creds?.apiKey) {
      sendSafeJson(clientWs, {
        type: 'live.error',
        code: 'gemini_api_key_required',
        error:
          'Configure a Google Gemini API key in Models & Providers to enable Live Duplex Voice.',
      });
      try {
        clientWs.close(4400, 'Gemini API key required');
      } catch {
        // Ignore close error
      }
      return;
    }

    let cleanedUp = false;
    const connectedAtMs = Date.now();
    let firstMicFrameMs = -1;
    let firstNonZeroMicMs = -1;
    let firstAudioOutLogged = false;
    let preReadyMicBytes = 0;
    let upstreamReadyLogged = false;
    let stageVisionTimer: ReturnType<typeof setInterval> | null = null;
    let outputStreamTimer: ReturnType<typeof setInterval> | null = null;
    let activeUiSynthesisAbort: AbortController | null = null;
    let streamedOutputState: { id: string; emittedText: string } | null = null;
    let activeCanvasApp: {
      outputId: string;
      title: string;
      kind: 'html' | 'hi0-ui';
      lastEvent?: string;
      recentEvents: string[];
      updatedAt: number;
    } | null = null;
    let lastAppVoiceNoticeAt = 0;
    let latestUserSpeechTranscript = '';
    let lastPersistedUserTranscript = '';
    let lastPersistedAssistantTranscript = '';
    let stageVisionInFlight = false;
    let unsubscribeHostEvents: (() => void) | null = null;
    let unsubscribeTransport: (() => void) | null = null;
    const rollingOutputByQuery = new Map<string, string>();
    const discoveredSourcesByUrl = new Map<string, { label: string; url: string; domain: string }>();
    const discoveredPageSummariesByUrl = new Map<string, SynthesizableStageSource>();
    const rollingMicChunks: Buffer[] = [];
    let rollingMicBytes = 0;
    const utteranceFastReflexCategories = new Set<string>();
    const recentFastReflexByCategory = new Map<
      string,
      { at: number; signature: string; result: Record<string, unknown> }
    >();
    const FAST_REFLEX_DEDUPE_WINDOW_MS = 5_000;

    const getRecentFastReflex = (
      category: string,
    ): { at: number; signature: string; result: Record<string, unknown> } | null => {
      const entry = recentFastReflexByCategory.get(category);
      if (!entry) return null;
      if (Date.now() - entry.at > FAST_REFLEX_DEDUPE_WINDOW_MS) {
        recentFastReflexByCategory.delete(category);
        return null;
      }
      return entry;
    };

    const recordRollingMicChunk = (rawPcm: Uint8Array | string): void => {
      const buf =
        typeof rawPcm === 'string'
          ? Buffer.from(rawPcm.replace(/^data:[^;,]+;base64,/i, '').replace(/\s+/g, ''), 'base64')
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
    const visionIntervalMs = Math.max(
      250,
      deps.stageVisionIntervalMs ?? STAGE_VISION_INTERVAL_MS,
    );
    const outputIntervalMs = Math.max(0, deps.outputStreamIntervalMs ?? 36);

    const emitLiveActivity = (
      phase: 'browsing' | 'synthesizing' | 'idle',
      extra?: { activeUrls?: readonly string[]; activeTabIds?: readonly string[] },
    ): void => {
      if (cleanedUp || clientWs.readyState !== WebSocket.OPEN) return;
      sendSafeJson(clientWs, {
        type: 'live.activity',
        sessionId: activeSessionId,
        phase,
        activeUrls: extra?.activeUrls ? Array.from(new Set(extra.activeUrls)).slice(0, 8) : [],
        activeTabIds: extra?.activeTabIds ? Array.from(new Set(extra.activeTabIds)).slice(0, 8) : [],
        timestamp: Date.now(),
      });
    };

    const listEffectiveVisibleSources = (): Array<{ label: string; url: string; domain: string }> => {
      const all = Array.from(discoveredSourcesByUrl.values());
      const nonSearch = all.filter((s) => !isSearchEnginePageUrl(s.url));
      return (nonSearch.length > 0 ? nonSearch : all).slice(-8);
    };

    const pruneSourcesAgainstLiveTabs = async (): Promise<boolean> => {
      if (isExplicitPrivacyTakeoverActive(deps.arbiter)) return false;
      const targets = deps.hostBrowser?.isRunning()
        ? await deps.hostBrowser.cdpTargets().catch(() => null)
        : deps.vm?.cdpTargets
          ? await deps.vm.cdpTargets().catch(() => null)
          : null;
      if (!targets) return false;
      const alivePageTargets = targets.filter(
        (t) =>
          t.type === 'page' &&
          /^https?:\/\//i.test(t.url) &&
          !isBlankOrNewTabPageUrl(t.url),
      );
      if (alivePageTargets.length === 0) return false;
      const aliveKeys = new Set(
        alivePageTargets.map((t) => normalizeComparableUrl(t.url)).filter(Boolean),
      );
      if (aliveKeys.size === 0) return false;
      let removed = false;
      for (const key of Array.from(discoveredSourcesByUrl.keys())) {
        if (!aliveKeys.has(key)) {
          discoveredSourcesByUrl.delete(key);
          removed = true;
        }
      }
      for (const key of Array.from(discoveredPageSummariesByUrl.keys())) {
        if (!aliveKeys.has(key)) {
          discoveredPageSummariesByUrl.delete(key);
          removed = true;
        }
      }
      return removed;
    };

    const clearOutputStreamTimer = (): void => {
      if (outputStreamTimer) {
        clearInterval(outputStreamTimer);
        outputStreamTimer = null;
      }
    };

    const recordStagePageSummary = (rec: Record<string, unknown>): boolean => {
      const rawUrl = typeof rec.url === 'string' ? rec.url.trim() : '';
      if (!/^https?:\/\//i.test(rawUrl) || isBlankOrNewTabPageUrl(rawUrl)) return false;
      try {
        const parsed = new URL(rawUrl);
        const domain = parsed.hostname.toLowerCase().replace(/^www\./, '');
        if (!domain || domain === '127.0.0.1' || domain === 'localhost') return false;
        const normKey = normalizeComparableUrl(rawUrl) || rawUrl;
        const rawTitle =
          typeof rec.pageTitle === 'string'
            ? redactSecretText(rec.pageTitle).trim()
            : typeof rec.title === 'string'
              ? redactSecretText(rec.title).trim()
              : '';
        const label = (rawTitle || domain).slice(0, 72);
        const isNew = !discoveredSourcesByUrl.has(normKey);
        discoveredSourcesByUrl.set(normKey, { label, url: rawUrl, domain });

        const prev = discoveredPageSummariesByUrl.get(normKey);
        const rawHeadings = Array.isArray(rec.headings)
          ? rec.headings
              .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
              .map((x) => redactSecretText(x).trim())
          : undefined;
        const rawTopItems = Array.isArray(rec.topItems)
          ? rec.topItems
              .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
              .map((x) => redactSecretText(x).trim())
          : Array.isArray(rec.topHeadlinesOrTextPreview)
            ? rec.topHeadlinesOrTextPreview
                .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
                .map((x) => redactSecretText(x).trim())
            : undefined;
        const rawPreview =
          typeof rec.textPreview === 'string' && rec.textPreview.trim()
            ? redactSecretText(rec.textPreview).trim()
            : typeof rec.liveStateSummary === 'string' && rec.liveStateSummary.trim()
              ? redactSecretText(rec.liveStateSummary).trim()
              : undefined;

        discoveredPageSummariesByUrl.set(normKey, {
          url: rawUrl,
          domain,
          title: rawTitle || prev?.title || domain,
          headings: rawHeadings && rawHeadings.length > 0 ? rawHeadings : prev?.headings,
          topItems: rawTopItems && rawTopItems.length > 0 ? rawTopItems : prev?.topItems,
          textPreview: rawPreview || prev?.textPreview,
        });
        return isNew;
      } catch {
        return false;
      }
    };

    const emitDiscoveredStageSources = async (rawRes: Record<string, unknown>): Promise<void> => {
      if (rawRes.ok !== true) return;
      const rawList = Array.isArray(rawRes.sources)
        ? rawRes.sources
        : typeof rawRes.url === 'string' && rawRes.url
          ? [rawRes]
          : [];
      let changed = false;
      for (const item of rawList) {
        if (!item || typeof item !== 'object') continue;
        if (recordStagePageSummary(item as Record<string, unknown>)) {
          changed = true;
        }
      }
      const pruned = await pruneSourcesAgainstLiveTabs();
      const visibleSources = listEffectiveVisibleSources();
      if ((changed || pruned) && visibleSources.length >= 1) {
        sendSafeJson(clientWs, {
          type: 'live.sources',
          sessionId: activeSessionId,
          sources: visibleSources,
          timestamp: Date.now(),
        });
      }
    };

    const collectHydratedStageSources = async (): Promise<SynthesizableStageSource[]> => {
      if (!isExplicitPrivacyTakeoverActive(deps.arbiter)) {
        const cdpRunner = deps.hostBrowser?.isRunning()
          ? {
              targets: () => deps.hostBrowser!.cdpTargets().catch(() => []),
              evalTarget: (targetId: string) =>
                deps
                  .hostBrowser!.cdpCommand<{ result?: { value?: RawDomPageSummary } }>(
                    'Runtime.evaluate',
                    { expression: READ_PAGE_SUMMARY_EXPR, returnByValue: true },
                    targetId,
                  )
                  .catch(() => null),
            }
          : deps.vm?.cdpTargets && deps.vm?.cdpCommand
            ? {
                targets: () => deps.vm!.cdpTargets!().catch(() => []),
                evalTarget: (targetId: string) =>
                  deps
                    .vm!.cdpCommand!<{ result?: { value?: RawDomPageSummary } }>(
                      'Runtime.evaluate',
                      { expression: READ_PAGE_SUMMARY_EXPR, returnByValue: true },
                      targetId,
                    )
                    .catch(() => null),
              }
            : null;

        if (cdpRunner) {
          const rawTargets = await cdpRunner.targets();
          const pageTargets = rawTargets
            .filter(
              (t) =>
                t.type === 'page' &&
                /^https?:\/\//i.test(t.url) &&
                !isBlankOrNewTabPageUrl(t.url),
            )
            .slice(0, 6);

          const aliveKeys = new Set(
            pageTargets.map((pt) => normalizeComparableUrl(pt.url)).filter(Boolean),
          );
          let pruned = false;
          if (aliveKeys.size > 0) {
            for (const key of Array.from(discoveredSourcesByUrl.keys())) {
              if (!aliveKeys.has(key)) {
                discoveredSourcesByUrl.delete(key);
                pruned = true;
              }
            }
            for (const key of Array.from(discoveredPageSummariesByUrl.keys())) {
              if (!aliveKeys.has(key)) {
                discoveredPageSummariesByUrl.delete(key);
                pruned = true;
              }
            }
          }

          let newlyHydrated = false;
          await Promise.all(
            pageTargets.map(async (pt) => {
              const normKey = normalizeComparableUrl(pt.url) || pt.url;
              const existing = discoveredPageSummariesByUrl.get(normKey);
              if (
                existing &&
                ((existing.topItems && existing.topItems.length > 0) ||
                  (existing.headings && existing.headings.length > 0) ||
                  existing.textPreview)
              ) {
                return;
              }
              const evalRes = await cdpRunner.evalTarget(pt.targetId);
              const val = evalRes?.ok ? evalRes.result?.result?.value : null;
              if (
                recordStagePageSummary({
                  url: val?.url || pt.url,
                  title: val?.title || pt.title,
                  headings: val?.headings,
                  topItems: val?.topItems,
                  textPreview: val?.textPreview,
                })
              ) {
                newlyHydrated = true;
              }
            }),
          );
          const visibleSources = listEffectiveVisibleSources();
          if ((newlyHydrated || pruned) && visibleSources.length >= 1) {
            sendSafeJson(clientWs, {
              type: 'live.sources',
              sessionId: activeSessionId,
              sources: visibleSources,
              timestamp: Date.now(),
            });
          }
        }
      }
      const allSummaries = Array.from(discoveredPageSummariesByUrl.values());
      const nonSearchSummaries = allSummaries.filter((s) => !isSearchEnginePageUrl(s.url));
      return (nonSearchSummaries.length > 0 ? nonSearchSummaries : allSummaries).slice(-8);
    };

    let pushImmediateStageFrameHook: (() => Promise<boolean>) | null = null;
    const reflexActuators = createLiveReflexActuators({
      arbiter: deps.arbiter,
      vm: deps.vm,
      hostBrowser: deps.hostBrowser,
      getShadow: deps.getShadow,
      onAfterVisualMutation: async () => {
        if (pushImmediateStageFrameHook) {
          await pushImmediateStageFrameHook();
        }
      },
    });

    const transport: GeminiLiveDuplexTransport = new GeminiLiveDuplexTransport({
      ...(requestedModel ? { model: requestedModel } : {}),
      preferredMode,
      minVideoIntervalMs: Math.max(100, Math.floor(visionIntervalMs * 0.85)),
      ...(deps.createUpstreamWebSocket
        ? { createWebSocket: deps.createUpstreamWebSocket }
        : {
            createWebSocket: (upstreamUrl) =>
              new WebSocket(upstreamUrl) as unknown as LiveWebSocketLike,
          }),
      resolveCredentials: (sid) => {
        const latest = deps.host.resolveLiveVoiceCredentials(sid) ?? creds;
        return {
          apiKey: latest.apiKey,
          ...(latest.baseUrl ? { baseUrl: latest.baseUrl } : {}),
        };
      },
      onToolCall: (telemetry) => {
        sendSafeJson(clientWs, {
          type: 'tool.call',
          sessionId: activeSessionId || telemetry.sessionId,
          callId: telemetry.callId,
          name: telemetry.name,
          status: telemetry.status,
          ...(telemetry.durationMs !== undefined ? { durationMs: telemetry.durationMs } : {}),
          ...(telemetry.resultPreview
            ? { resultPreview: redactSecretText(telemetry.resultPreview) }
            : {}),
        });
      },
      workerBridge: {
        openUrlOrApp: async (input) => {
          const requestedUrls = [
            ...(typeof input.url === 'string' && input.url.trim() ? [input.url.trim()] : []),
            ...(Array.isArray(input.urls) ? input.urls.filter((u): u is string => typeof u === 'string' && u.trim().length > 0) : []),
          ];
          emitLiveActivity('browsing', { activeUrls: requestedUrls });
          try {
            const out = await reflexActuators.openUrlOrApp(input);
            await emitDiscoveredStageSources(out);
            const activeUrls: string[] = [];
            const activeTabIds: string[] = [];
            if (Array.isArray(out.sources)) {
              for (const s of out.sources) {
                if (s && typeof s === 'object') {
                  const rec = s as Record<string, unknown>;
                  if (typeof rec.url === 'string' && rec.url) activeUrls.push(rec.url);
                  if (typeof rec.targetId === 'string' && rec.targetId) activeTabIds.push(rec.targetId);
                }
              }
            } else {
              if (typeof out.url === 'string' && out.url) activeUrls.push(out.url);
              if (typeof out.targetId === 'string' && out.targetId) activeTabIds.push(out.targetId);
            }
            if (activeUrls.length > 0 || activeTabIds.length > 0) {
              emitLiveActivity('browsing', { activeUrls, activeTabIds });
            }
            return out;
          } finally {
            setTimeout(() => {
              if (!activeUiSynthesisAbort) {
                emitLiveActivity('idle');
              }
            }, 950).unref?.();
          }
        },
        browserAction: async (input) => {
          const activeTid = deps.hostBrowser?.getActiveTabId?.() ?? undefined;
          emitLiveActivity('browsing', activeTid ? { activeTabIds: [activeTid] } : undefined);
          try {
            const out = await reflexActuators.browserAction(input);
            await emitDiscoveredStageSources(out);
            return out;
          } finally {
            setTimeout(() => {
              if (!activeUiSynthesisAbort) {
                emitLiveActivity('idle');
              }
            }, 650).unref?.();
          }
        },
        desktopInput: (input) => reflexActuators.desktopInput(input),
        configureSubtitles: async ({ patch }) => {
          const cached = getRecentFastReflex('subtitles');
          if (cached) {
            return {
              applied: true,
              alreadyAppliedImmediately: true,
              ...cached.result,
            };
          }
          const sysRes = deps.executeSystemControl
            ? await deps.executeSystemControl({ subtitles: patch }, transport.currentVoiceName)
            : null;
          sendSafeJson(clientWs, {
            type: 'live.subtitles.style',
            sessionId: activeSessionId,
            patch,
            ...(sysRes?.subtitles ? { style: sysRes.subtitles } : {}),
            timestamp: Date.now(),
          });
          return {
            applied: true,
            ...(sysRes?.subtitles ? { subtitles: sysRes.subtitles } : {}),
          };
        },
        configureSystem: async ({ patch }) => {
          const prevVoice = transport.currentVoiceName ?? voiceName;
          const filteredPatch: Hi0SystemControlPatch = { ...patch };
          const alreadyApplied: Record<string, unknown> = {};

          if (filteredPatch.subtitles) {
            const cachedSub = getRecentFastReflex('subtitles');
            if (cachedSub) {
              delete filteredPatch.subtitles;
              Object.assign(alreadyApplied, cachedSub.result);
            }
          }
          if (filteredPatch.theme) {
            const cachedTheme = getRecentFastReflex('theme');
            if (cachedTheme) {
              delete filteredPatch.theme;
              Object.assign(alreadyApplied, cachedTheme.result);
            }
          }
          if (filteredPatch.wallpaper) {
            const cachedWp = getRecentFastReflex('wallpaper');
            if (cachedWp) {
              delete filteredPatch.wallpaper;
              Object.assign(alreadyApplied, cachedWp.result);
            }
          }
          if (filteredPatch.voice) {
            const cachedVoice = getRecentFastReflex('voice');
            if (cachedVoice) {
              delete filteredPatch.voice;
              Object.assign(alreadyApplied, cachedVoice.result);
            } else if (filteredPatch.voice === prevVoice) {
              // If the model blindly guessed its already-active voice (e.g. "Aoede" while on "Aoede")
              // and the user did NOT explicitly ask for that voice by name, auto-rotate to a genuinely
              // distinct voice so "change your voice / 改你的音色" never silently no-ops!
              const explicitlyNamedCurrent = new RegExp(`\\b${prevVoice}\\b`, 'i').test(
                latestUserSpeechTranscript,
              );
              if (!explicitlyNamedCurrent) {
                const rotated = resolveHi0VoiceSelection('next', prevVoice);
                if (rotated && rotated !== prevVoice) {
                  filteredPatch.voice = rotated;
                }
              }
            }
          }

          const hasRemainingMutation = Boolean(
            filteredPatch.inspect ||
              filteredPatch.voice ||
              filteredPatch.voiceModel ||
              filteredPatch.subtitles ||
              filteredPatch.theme ||
              filteredPatch.wallpaper ||
              filteredPatch.language ||
              filteredPatch.orbPreset ||
              filteredPatch.orbEyeStyle ||
              filteredPatch.openSettings,
          );

          if (!hasRemainingMutation && Object.keys(alreadyApplied).length > 0) {
            return {
              applied: true,
              alreadyAppliedImmediately: true,
              ...alreadyApplied,
            };
          }

          const sysRes = deps.executeSystemControl
            ? await deps.executeSystemControl(filteredPatch, prevVoice)
            : {
                ok: true,
                ...(filteredPatch.voice ? { voice: filteredPatch.voice } : {}),
                ...(filteredPatch.subtitles ? { subtitles: filteredPatch.subtitles } : {}),
              };
          if (filteredPatch.subtitles) {
            sendSafeJson(clientWs, {
              type: 'live.subtitles.style',
              sessionId: activeSessionId,
              patch: filteredPatch.subtitles,
              ...(sysRes.subtitles ? { style: sysRes.subtitles } : {}),
              timestamp: Date.now(),
            });
          }
          const nextVoice =
            typeof sysRes.voice === 'string' && sysRes.voice.trim()
              ? sysRes.voice.trim()
              : filteredPatch.voice;
          let voiceSwitched = false;
          if (nextVoice) {
            sendSafeJson(clientWs, {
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
          return {
            applied: true,
            ...(nextVoice ? { voiceSwitched } : {}),
            ...alreadyApplied,
            ...sysRes,
          };
        },
        synthesizeIntelligentUi: async ({ goal, kind, title, contextNotes, saveToOutputs }) => {
          clearOutputStreamTimer();
          if (activeUiSynthesisAbort) {
            activeUiSynthesisAbort.abort();
            activeUiSynthesisAbort = null;
          }
          const synthAbort = new AbortController();
          activeUiSynthesisAbort = synthAbort;
          const synthesisSessionId = activeSessionId;
          const outputId = `iui_${randomUUID().slice(0, 8)}`;
          const cleanTitle = title ? redactSecretText(title).trim() : undefined;
          const cleanGoal = redactSecretText(goal).trim();
          const theme = deps.getCurrentTheme?.() === 'light' ? 'light' : 'dark';
          const synthMode = inferIntelligentUiSynthesisMode({
            goal: cleanGoal,
            ...(kind ? { kind } : {}),
            ...(cleanTitle ? { title: cleanTitle } : {}),
            ...(contextNotes ? { contextNotes: redactSecretText(contextNotes) } : {}),
            ...(latestUserSpeechTranscript
              ? { recentUserTranscript: latestUserSpeechTranscript }
              : {}),
          });
          const deliverableKind: 'html' | 'hi0-ui' = synthMode === 'app' ? 'html' : 'hi0-ui';

          emitLiveActivity('synthesizing', {
            activeUrls: synthMode === 'app' ? [] : listEffectiveVisibleSources().map((s) => s.url),
          });

          // Immediately announce synthesizing skeleton card on the Spatial Canvas (< 5ms)
          sendSafeJson(clientWs, {
            type: 'live.output',
            sessionId: synthesisSessionId,
            outputId,
            kind: deliverableKind,
            ...(cleanTitle ? { title: cleanTitle } : {}),
            status: 'synthesizing',
            delta: '',
            text: '',
            final: false,
            timestamp: Date.now(),
          });

          void (async () => {
            const stageSources =
              synthMode === 'app' ? [] : await collectHydratedStageSources().catch(() => []);
            const stageExtras =
              synthMode === 'app' ? null : await buildStageExtras(activeCanvasApp).catch(() => null);
            if (cleanedUp || synthAbort.signal.aborted) return;

            const synthReq: IntelligentUiSynthesisRequest = {
              goal: cleanGoal,
              kind: synthMode,
              theme,
              ...(cleanTitle ? { title: cleanTitle } : {}),
              ...(contextNotes ? { contextNotes: redactSecretText(contextNotes) } : {}),
              ...(latestUserSpeechTranscript
                ? { recentUserTranscript: latestUserSpeechTranscript }
                : {}),
              stageSources,
              ...(stageExtras?.openWindows ? { openWindows: stageExtras.openWindows } : {}),
              ...(typeof saveToOutputs === 'boolean' ? { saveToOutputs } : {}),
            };

            const displayLabel = cleanTitle || cleanGoal.slice(0, 48) || 'Interactive UI';
            const preferZhNotice = /[\u4e00-\u9fff]/.test(
              `${displayLabel} ${cleanGoal} ${latestUserSpeechTranscript}`,
            );

            if (synthMode === 'app') {
              let safeHtml = '';
              try {
                const synthRes = await deps.host.synthesizeIntelligentUi(synthesisSessionId, {
                  ...synthReq,
                  outputId,
                  signal: synthAbort.signal,
                });
                if (cleanedUp || synthAbort.signal.aborted) return;
                const extractedHtml = extractInteractiveHtmlFromStream(synthRes.rawText).html;
                if (extractedHtml) {
                  const hardened = sanitizeInteractiveHtmlApp(extractedHtml, theme);
                  if (/<(?:div|canvas|svg|main|section|body|script|table)\b/i.test(hardened)) {
                    safeHtml = hardened;
                  }
                }
              } catch {
                safeHtml = '';
              }

              if (
                cleanedUp ||
                synthAbort.signal.aborted ||
                clientWs.readyState !== WebSocket.OPEN
              ) {
                return;
              }

              if (safeHtml) {
                let savedPath: string | undefined;
                let previewUrl: string | undefined;
                if (deps.saveLiveOutput) {
                  const saved = await deps
                    .saveLiveOutput({
                      title: cleanTitle || cleanGoal.slice(0, 72),
                      content: safeHtml,
                      filename: buildHtmlAppFilename(cleanTitle || cleanGoal, outputId),
                      sessionId: synthesisSessionId,
                    })
                    .catch(() => null);
                  if (saved?.path) {
                    savedPath = saved.path;
                  }
                  if (saved?.previewUrl) {
                    previewUrl = saved.previewUrl;
                  }
                }

                try {
                  const historyLabel = cleanTitle || cleanGoal.slice(0, 64);
                  deps.host.appendLiveMessage?.(synthesisSessionId, {
                    role: 'assistant',
                    text: savedPath
                      ? `Interactive app ready on canvas: ${historyLabel} (${savedPath})`
                      : `Interactive app ready on canvas: ${historyLabel}`,
                    titleHint: historyLabel,
                  });
                } catch {
                  // Non-fatal persistence safeguard
                }

                streamedOutputState = { id: outputId, emittedText: safeHtml };
                activeCanvasApp = {
                  outputId,
                  title: displayLabel,
                  kind: 'html',
                  recentEvents: [],
                  updatedAt: Date.now(),
                };
                if (activeUiSynthesisAbort === synthAbort) {
                  activeUiSynthesisAbort = null;
                }
                emitLiveActivity('idle');

                sendSafeJson(clientWs, {
                  type: 'live.output',
                  sessionId: synthesisSessionId,
                  outputId,
                  kind: 'html',
                  ...(cleanTitle ? { title: cleanTitle } : {}),
                  status: 'completed',
                  delta: '',
                  text: '',
                  html: safeHtml,
                  ...(previewUrl ? { previewUrl } : {}),
                  final: true,
                  ...(savedPath ? { savedOutputPath: savedPath } : {}),
                  timestamp: Date.now(),
                });

                transport.notifySystemEvent(
                  preferZhNotice
                    ? `[系统事件] 交互应用「${displayLabel}」已在画布上渲染完成并可直接操作（内置的即时引擎会代表你和用户实时配合，应用状态也会持续同步给你）。请用一句简短自然的中文告诉用户已经准备好了。`
                    : `[System event] Interactive app "${displayLabel}" is now rendered and ready to interact with on screen (its built-in engine acts on your behalf in real time and syncs updates back to you). Briefly tell the user in one short sentence that it is ready.`,
                );
                return;
              }
            }

            let lastFencedText = '';
            let finalFencedText = '';

            if (synthMode === 'dashboard') {
              try {
                const synthRes = await deps.host.synthesizeIntelligentUi(synthesisSessionId, {
                  ...synthReq,
                  outputId,
                  signal: synthAbort.signal,
                  onDelta: (_delta, accumulated) => {
                    if (
                      cleanedUp ||
                      synthAbort.signal.aborted ||
                      clientWs.readyState !== WebSocket.OPEN
                    ) {
                      return;
                    }
                    const fenced = redactSecretText(
                      wrapCanonicalHi0UiMarkdownFence(accumulated, false),
                    );
                    if (!fenced || fenced === lastFencedText) return;
                    const deltaChunk = fenced.startsWith(lastFencedText)
                      ? fenced.slice(lastFencedText.length)
                      : fenced;
                    lastFencedText = fenced;
                    streamedOutputState = { id: outputId, emittedText: fenced };
                    sendSafeJson(clientWs, {
                      type: 'live.output',
                      sessionId: synthesisSessionId,
                      outputId,
                      kind: 'hi0-ui',
                      ...(cleanTitle ? { title: cleanTitle } : {}),
                      status: 'streaming',
                      delta: deltaChunk,
                      text: fenced,
                      final: false,
                      timestamp: Date.now(),
                    });
                  },
                });

                if (cleanedUp || synthAbort.signal.aborted) return;

                const { jsonBody } = extractRawHi0UiJsonFromStream(synthRes.rawText);
                let parsedDoc = null;
                if (jsonBody) {
                  try {
                    parsedDoc = normalizeHi0UiDocument(JSON.parse(jsonBody));
                  } catch {
                    parsedDoc = null;
                  }
                }
                if (parsedDoc) {
                  finalFencedText = redactSecretText(
                    `\`\`\`hi0-ui\n${JSON.stringify(parsedDoc, null, 2)}\n\`\`\``,
                  );
                }
              } catch {
                // Fallback to grounded structured hi0-ui document below if not aborted
              }
            }

            if (
              cleanedUp ||
              synthAbort.signal.aborted ||
              clientWs.readyState !== WebSocket.OPEN
            ) {
              return;
            }

            if (!finalFencedText) {
              const fallbackDoc = buildGroundedFallbackHi0UiDocument(synthReq);
              finalFencedText = redactSecretText(
                `\`\`\`hi0-ui\n${JSON.stringify(fallbackDoc, null, 2)}\n\`\`\``,
              );
            }

            let savedPath: string | undefined;
            const shouldAutoSave = saveToOutputs !== false;
            if (shouldAutoSave && deps.saveLiveOutput) {
              const saved = await deps
                .saveLiveOutput({
                  title: cleanTitle || cleanGoal.slice(0, 72),
                  content: finalFencedText,
                  sessionId: synthesisSessionId,
                })
                .catch(() => null);
              if (saved?.path) {
                savedPath = saved.path;
              }
            }

            try {
              deps.host.appendLiveMessage?.(synthesisSessionId, {
                role: 'assistant',
                text: finalFencedText,
                titleHint: cleanTitle || cleanGoal.slice(0, 64),
              });
            } catch {
              // Non-fatal persistence safeguard
            }

            streamedOutputState = { id: outputId, emittedText: finalFencedText };
            if (activeUiSynthesisAbort === synthAbort) {
              activeUiSynthesisAbort = null;
            }
            emitLiveActivity('idle');

            sendSafeJson(clientWs, {
              type: 'live.output',
              sessionId: synthesisSessionId,
              outputId,
              kind: 'hi0-ui',
              ...(cleanTitle ? { title: cleanTitle } : {}),
              status: 'completed',
              delta: finalFencedText.startsWith(lastFencedText)
                ? finalFencedText.slice(lastFencedText.length)
                : finalFencedText,
              text: finalFencedText,
              final: true,
              ...(savedPath ? { savedOutputPath: savedPath } : {}),
              timestamp: Date.now(),
            });

            transport.notifySystemEvent(
              preferZhNotice
                ? `[系统事件] 交互视图「${displayLabel}」已在画布上渲染完成。请用一句简短自然的中文告诉用户已经准备好了。`
                : `[System event] Interactive view "${displayLabel}" is now rendered on screen. Briefly tell the user in one short sentence that it is ready.`,
            );
          })();

          return {
            ok: true,
            accepted: true,
            ready: false,
            uiChanged: false,
            mode: synthMode,
            outputId,
            status: 'generating_in_background',
            note: 'Still generating on screen (loading skeleton only). Briefly say you are building it now and do NOT claim it is ready yet; wait for the completion system event, and stay silent if the user sings or talks to themselves while waiting.',
            ...(cleanTitle ? { title: cleanTitle } : {}),
          };
        },
        renderLiveOutput: async ({ output }) => {
          clearOutputStreamTimer();
          if (activeUiSynthesisAbort) {
            activeUiSynthesisAbort.abort();
            activeUiSynthesisAbort = null;
          }
          let savedPath: string | undefined;
          if (output.saveToOutputs && deps.saveLiveOutput) {
            const saved = await deps
              .saveLiveOutput({
                title: output.title,
                content: output.markdown,
                sessionId: activeSessionId,
              })
              .catch(() => null);
            if (saved?.path) {
              savedPath = saved.path;
            }
          }

          const cleanMarkdown = redactSecretText(output.markdown);
          const cleanTitle = output.title ? redactSecretText(output.title) : undefined;
          if (!cleanMarkdown.trim()) {
            return {};
          }

          const canAppendIncremental =
            output.mode === 'append' &&
            streamedOutputState !== null &&
            streamedOutputState.id === output.id &&
            streamedOutputState.emittedText.length > 0 &&
            cleanMarkdown.startsWith(streamedOutputState.emittedText);

          let accumulated = canAppendIncremental ? streamedOutputState!.emittedText : '';
          const suffixToStream = canAppendIncremental
            ? cleanMarkdown.slice(accumulated.length)
            : cleanMarkdown;
          const chunks = splitProgressiveOutputDeltas(suffixToStream, 96, {
            preserveLeadingWhitespace: canAppendIncremental,
          });

          if (chunks.length === 0) {
            streamedOutputState = { id: output.id, emittedText: cleanMarkdown };
            sendSafeJson(clientWs, {
              type: 'live.output',
              sessionId: activeSessionId,
              outputId: output.id,
              ...(cleanTitle ? { title: cleanTitle } : {}),
              delta: '',
              text: cleanMarkdown,
              final: true,
              ...(savedPath ? { savedOutputPath: savedPath } : {}),
              timestamp: Date.now(),
            });
            return savedPath ? { savedOutputPath: savedPath } : {};
          }

          if (chunks.length === 1 || outputIntervalMs <= 0) {
            streamedOutputState = { id: output.id, emittedText: cleanMarkdown };
            sendSafeJson(clientWs, {
              type: 'live.output',
              sessionId: activeSessionId,
              outputId: output.id,
              ...(cleanTitle ? { title: cleanTitle } : {}),
              delta: suffixToStream,
              text: cleanMarkdown,
              final: true,
              ...(savedPath ? { savedOutputPath: savedPath } : {}),
              timestamp: Date.now(),
            });
            return savedPath ? { savedOutputPath: savedPath } : {};
          }

          let idx = 0;
          const emitNextChunk = () => {
            if (cleanedUp || clientWs.readyState !== WebSocket.OPEN || idx >= chunks.length) {
              clearOutputStreamTimer();
              return;
            }
            const delta = chunks[idx]!;
            accumulated += delta;
            streamedOutputState = { id: output.id, emittedText: accumulated };
            idx += 1;
            const isFinal = idx >= chunks.length;
            if (isFinal) {
              clearOutputStreamTimer();
            }
            sendSafeJson(clientWs, {
              type: 'live.output',
              sessionId: activeSessionId,
              outputId: output.id,
              ...(cleanTitle ? { title: cleanTitle } : {}),
              delta,
              text: accumulated,
              final: isFinal,
              ...(isFinal && savedPath ? { savedOutputPath: savedPath } : {}),
              timestamp: Date.now(),
            });
          };

          emitNextChunk();
          if (idx < chunks.length) {
            outputStreamTimer = setInterval(emitNextChunk, outputIntervalMs);
            outputStreamTimer.unref?.();
          }

          return savedPath ? { savedOutputPath: savedPath } : {};
        },
        dispatchOrSteer: async ({ instruction, mode }) => {
          const cleanInstruction = instruction.trim();
          let currentSession = deps.host.getSession(activeSessionId);
          if (!currentSession) {
            currentSession = deps.host.createSession({ title: 'Live Voice' });
            activeSessionId = currentSession.id;
            sendSafeJson(clientWs, {
              type: 'session.switched',
              sessionId: activeSessionId,
            });
          }
          const sessionBusy = isSessionBusyStatus(currentSession.status);
          // Only steer when a turn is genuinely running/waiting; if the session is `idle`,
          // `cancelled`, or `error`, ALWAYS dispatch a real prompt turn via `submitInput`.
          const shouldSteer = sessionBusy && mode !== 'prompt';

          // Fire `libfx` Managed Session execution asynchronously without awaiting full turn completion
          // so the voice model receives immediate confirmation (< 50ms) and keeps speaking naturally!
          if (shouldSteer) {
            const targetSessionId = activeSessionId;
            void deps.host.steerSession(targetSessionId, cleanInstruction).catch((err) => {
              const safeErr = redactSecretText(
                err instanceof Error ? err.message : String(err),
              );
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

          const dispatchSessionId = activeSessionId;
          const recoverOnCancelledOrError =
            currentSession.status === 'cancelled' || currentSession.status === 'error';

          void deps.host
            .submitInput(dispatchSessionId, cleanInstruction, { mode: 'prompt' })
            .catch(async (err) => {
              if (recoverOnCancelledOrError && !cleanedUp) {
                try {
                  const fresh = deps.host.createSession({ title: 'Live Voice' });
                  activeSessionId = fresh.id;
                  sendSafeJson(clientWs, {
                    type: 'session.switched',
                    sessionId: activeSessionId,
                  });
                  await deps.host.submitInput(fresh.id, cleanInstruction, { mode: 'prompt' });
                  return;
                } catch (retryErr) {
                  const safeRetryErr = redactSecretText(
                    retryErr instanceof Error ? retryErr.message : String(retryErr),
                  );
                  transport.pushWorkerMilestone({
                    kind: 'turn.failed',
                    sessionId: activeSessionId,
                    summary: safeRetryErr,
                    timestamp: Date.now(),
                  });
                  return;
                }
              }
              const safeErr = redactSecretText(
                err instanceof Error ? err.message : String(err),
              );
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
        },
        stopWorker: async () => {
          const cancelled = await deps.host.cancelSession(activeSessionId);
          return {
            stopped: Boolean(cancelled),
            sessionId: activeSessionId,
            status: cancelled?.status ?? 'cancelled',
          };
        },
        getStageExtras: () => buildStageExtras(activeCanvasApp),
        captureSnapshotWithFrame: async () => {
          const snap = await deps.host.getLiveExecutionSnapshot(activeSessionId, {
            includeStageFrame: false,
          });
          const frame = await captureCompactStageJpeg(activeSessionId);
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
          return {
            ok: true,
            count: items.length,
            items,
          };
        },
        rememberPreference: ({ action, fact }) => {
          if (!deps.host.updateUserProfile) {
            return { ok: false, error: 'user_memory_unavailable' };
          }
          return { ...deps.host.updateUserProfile({ action, fact }) } as Record<string, unknown>;
        },
      },
    });

    const flushPendingAssistantTranscripts = (): void => {
      if (rollingOutputByQuery.size === 0) return;
      for (const [, pendingText] of Array.from(rollingOutputByQuery.entries())) {
        const finalSpoken = sanitizeLiveTranscriptText(redactSecretText(pendingText), {
          trim: true,
        });
        if (finalSpoken && finalSpoken !== lastPersistedAssistantTranscript) {
          lastPersistedAssistantTranscript = finalSpoken;
          try {
            deps.host.appendLiveMessage?.(activeSessionId, {
              role: 'assistant',
              text: finalSpoken,
            });
          } catch {
            // Non-fatal
          }
        }
      }
      rollingOutputByQuery.clear();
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
      sendSafeJson(clientWs, {
        type: 'live.voice.changed',
        sessionId: activeSessionId,
        voice: resolved,
        timestamp: Date.now(),
      });
      if (resolved === prev && transport.connected) {
        return true;
      }
      return transport.switchVoice(resolved, {
        announce: options?.announce !== false,
        ...(latestUserSpeechTranscript ? { userTranscript: latestUserSpeechTranscript } : {}),
      });
    };
    activeVoiceSwitchers.add(applyExternalVoiceSwitch);

    const teardownClient = async (): Promise<void> => {
      if (cleanedUp) return;
      cleanedUp = true;
      flushPendingAssistantTranscripts();
      activeClientCleanups.delete(teardownClient);
      activeVoiceSwitchers.delete(applyExternalVoiceSwitch);
      if (stageVisionTimer) {
        clearInterval(stageVisionTimer);
        stageVisionTimer = null;
      }
      clearOutputStreamTimer();
      if (activeUiSynthesisAbort) {
        activeUiSynthesisAbort.abort();
        activeUiSynthesisAbort = null;
      }
      streamedOutputState = null;
      discoveredSourcesByUrl.clear();
      discoveredPageSummariesByUrl.clear();
      if (unsubscribeHostEvents) {
        unsubscribeHostEvents();
        unsubscribeHostEvents = null;
      }
      if (unsubscribeTransport) {
        unsubscribeTransport();
        unsubscribeTransport = null;
      }
      rollingOutputByQuery.clear();
      rollingMicChunks.length = 0;
      rollingMicBytes = 0;
      await transport.detach().catch(() => undefined);
      if (
        clientWs.readyState === WebSocket.OPEN ||
        clientWs.readyState === WebSocket.CONNECTING
      ) {
        try {
          clientWs.close(1000, 'Session closed');
        } catch {
          // Ignore close error
        }
      }
    };
    activeClientCleanups.add(teardownClient);

    clientWs.on('close', () => {
      void teardownClient();
    });
    clientWs.on('error', () => {
      void teardownClient();
    });

    unsubscribeTransport = transport.subscribe((ev: ManagedDuplexAudioEvent) => {
      if (cleanedUp || clientWs.readyState !== WebSocket.OPEN) return;

      switch (ev.type) {
        case 'audio.ready': {
          if (!upstreamReadyLogged) {
            upstreamReadyLogged = true;
            console.log(
              `[hi0-live] ready session=${activeSessionId} model=${transport.modelId} mode=${transport.protocolMode} voice=${transport.currentVoiceName ?? voiceName} readyMs=${Date.now() - connectedAtMs} preReadyMicBytes=${preReadyMicBytes} firstMicMs=${firstMicFrameMs} firstVoiceMs=${firstNonZeroMicMs}`,
            );
          }
          sendSafeJson(clientWs, {
            type: 'live.ready',
            sessionId: activeSessionId,
            transportId: ev.transportId,
            model: transport.modelId,
            mode: transport.protocolMode,
            voice: transport.currentVoiceName ?? voiceName,
            inputSampleRateHz: GEMINI_LIVE_INPUT_SAMPLE_RATE_HZ,
            outputSampleRateHz: ev.sampleRateHz || GEMINI_LIVE_OUTPUT_SAMPLE_RATE_HZ,
            timestamp: ev.timestamp,
          });
          return;
        }
        case 'audio.output': {
          if (binaryAudioOut) {
            const bytes =
              typeof ev.frame.pcm16 === 'string'
                ? Buffer.from(ev.frame.pcm16, 'base64')
                : Buffer.from(
                    ev.frame.pcm16.buffer,
                    ev.frame.pcm16.byteOffset,
                    ev.frame.pcm16.byteLength,
                  );
            if (!firstAudioOutLogged) {
              firstAudioOutLogged = true;
              console.log(
                `[hi0-live] first_audio_out session=${activeSessionId} bytes=${bytes.byteLength} rate=${ev.frame.sampleRateHz} binary=true`,
              );
            }
            try {
              clientWs.send(bytes, { binary: true });
            } catch {
              // Ignore close race
            }
          } else {
            const b64 =
              typeof ev.frame.pcm16 === 'string'
                ? ev.frame.pcm16
                : Buffer.from(
                    ev.frame.pcm16.buffer,
                    ev.frame.pcm16.byteOffset,
                    ev.frame.pcm16.byteLength,
                  ).toString('base64');
            if (!firstAudioOutLogged) {
              firstAudioOutLogged = true;
              console.log(
                `[hi0-live] first_audio_out session=${activeSessionId} b64Len=${b64.length} rate=${ev.frame.sampleRateHz} binary=false`,
              );
            }
            sendSafeJson(clientWs, {
              type: 'audio.output',
              sessionId: activeSessionId,
              data: b64,
              sampleRateHz: ev.frame.sampleRateHz,
              timestamp: ev.frame.timestamp,
            });
          }
          return;
        }
        case 'audio.transcript.input': {
          const cleanTranscript = sanitizeLiveTranscriptText(redactSecretText(ev.text), {
            trim: true,
          });
          const trimmedTranscript = cleanTranscript;
          if (trimmedTranscript) {
            latestUserSpeechTranscript = trimmedTranscript;

            // Skydive-speed (< 5ms) local system reflex on direct subtitle/theme/wallpaper/voice commands
            // so visual UI changes react immediately before cloud VAD silence timeout finishes!
            const instantMatch = matchInstantLiveSystemReflex(
              trimmedTranscript,
              transport.currentVoiceName ?? voiceName,
              { final: ev.final },
            );
            if (instantMatch && !utteranceFastReflexCategories.has(instantMatch.category)) {
              utteranceFastReflexCategories.add(instantMatch.category);
              const prevVoiceBeforeReflex = transport.currentVoiceName ?? voiceName;
              const reflexPromise = deps.executeSystemControl
                ? deps.executeSystemControl(instantMatch.patch, prevVoiceBeforeReflex)
                : Promise.resolve<Record<string, unknown>>({
                    ok: true,
                    ...(instantMatch.patch.subtitles ? { subtitles: instantMatch.patch.subtitles } : {}),
                    ...(instantMatch.patch.voice ? { voice: instantMatch.patch.voice } : {}),
                  });
              // Record provisional dedupe slot immediately so a tool call arriving mid-flight never double-applies
              recentFastReflexByCategory.set(instantMatch.category, {
                at: Date.now(),
                signature: instantMatch.signature,
                result: { ok: true, applied: true },
              });
              void reflexPromise
                .then((sysRes) => {
                  if (cleanedUp) return;
                  recentFastReflexByCategory.set(instantMatch.category, {
                    at: Date.now(),
                    signature: instantMatch.signature,
                    result: sysRes,
                  });
                  if (instantMatch.patch.subtitles) {
                    sendSafeJson(clientWs, {
                      type: 'live.subtitles.style',
                      sessionId: activeSessionId,
                      patch: instantMatch.patch.subtitles,
                      ...(sysRes.subtitles ? { style: sysRes.subtitles } : {}),
                      timestamp: Date.now(),
                    });
                  }
                  const nextVoice =
                    typeof sysRes.voice === 'string' && sysRes.voice.trim()
                      ? sysRes.voice.trim()
                      : instantMatch.patch.voice;
                  if (nextVoice) {
                    sendSafeJson(clientWs, {
                      type: 'live.voice.changed',
                      sessionId: activeSessionId,
                      voice: nextVoice,
                      timestamp: Date.now(),
                    });
                    if (nextVoice !== prevVoiceBeforeReflex) {
                      void transport.switchVoice(nextVoice, {
                        announce: true,
                        userTranscript: trimmedTranscript,
                      });
                    }
                  }
                })
                .catch(() => undefined);
            }

            if (ev.final) {
              utteranceFastReflexCategories.clear();
            }

            if (ev.final && trimmedTranscript !== lastPersistedUserTranscript) {
              flushPendingAssistantTranscripts();
              lastPersistedUserTranscript = trimmedTranscript;
              try {
                deps.host.appendLiveMessage?.(activeSessionId, {
                  role: 'user',
                  text: trimmedTranscript,
                  titleHint: trimmedTranscript.slice(0, 48),
                });
              } catch {
                // Non-fatal
              }
            }
          }
          if (!trimmedTranscript && !ev.final) {
            return;
          }
          sendSafeJson(clientWs, {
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
          const cleanDelta = sanitizeLiveTranscriptText(redactSecretText(ev.delta));
          const prev = rollingOutputByQuery.get(qid) ?? '';
          const nextText = prev + cleanDelta;
          const cleanFull = sanitizeLiveTranscriptText(nextText, { trim: true });
          if (ev.final) {
            rollingOutputByQuery.delete(qid);
            if (cleanFull && cleanFull !== lastPersistedAssistantTranscript) {
              lastPersistedAssistantTranscript = cleanFull;
              try {
                deps.host.appendLiveMessage?.(activeSessionId, {
                  role: 'assistant',
                  text: cleanFull,
                });
              } catch {
                // Non-fatal
              }
            }
          } else {
            rollingOutputByQuery.set(qid, nextText);
          }
          if (!cleanDelta && !cleanFull && !ev.final) {
            return;
          }
          sendSafeJson(clientWs, {
            type: 'transcript.output',
            sessionId: activeSessionId,
            queryId: qid,
            delta: cleanDelta,
            text: cleanFull,
            final: ev.final,
            timestamp: ev.timestamp,
          });
          return;
        }
        case 'audio.barge_in': {
          flushPendingAssistantTranscripts();
          sendSafeJson(clientWs, {
            type: 'audio.barge_in',
            sessionId: activeSessionId,
            timestamp: ev.timestamp,
          });
          return;
        }
        case 'audio.error': {
          sendSafeJson(clientWs, {
            type: 'live.error',
            code: 'upstream_error',
            error: redactSecretText(ev.error),
          });
          return;
        }
        case 'audio.closed': {
          if (!cleanedUp) {
            sendSafeJson(clientWs, {
              type: 'live.closed',
              sessionId: activeSessionId,
              reason: redactSecretText(ev.reason ?? 'closed'),
            });
            void teardownClient();
          }
          return;
        }
      }
    });

    unsubscribeHostEvents = deps.host.subscribeEvents((ev: ManagedSessionEvent) => {
      if (cleanedUp || ev.sessionId !== activeSessionId) return;
      if (ev.type === 'turn.completed') {
        const rawText = ev.message?.text?.replace(/\s+/g, ' ').trim() ?? '';
        const summary = redactSecretText(rawText || 'Background task completed.').slice(0, 260);
        transport.pushWorkerMilestone({
          kind: 'turn.completed',
          sessionId: activeSessionId,
          summary,
          timestamp: ev.timestamp,
        });
        sendSafeJson(clientWs, {
          type: 'live.milestone',
          sessionId: activeSessionId,
          kind: 'turn.completed',
          summary,
          timestamp: ev.timestamp,
        });
      } else if (ev.type === 'question.asked') {
        const firstPrompt = ev.question?.questions?.[0]?.question ?? 'Worker needs confirmation.';
        const summary = redactSecretText(firstPrompt).slice(0, 260);
        transport.pushWorkerMilestone({
          kind: 'question.asked',
          sessionId: activeSessionId,
          summary,
          timestamp: ev.timestamp,
        });
        sendSafeJson(clientWs, {
          type: 'live.milestone',
          sessionId: activeSessionId,
          kind: 'question.asked',
          summary,
          timestamp: ev.timestamp,
        });
      } else if (ev.type === 'turn.failed') {
        const summary = redactSecretText(ev.error || 'Background task failed.').slice(0, 260);
        transport.pushWorkerMilestone({
          kind: 'turn.failed',
          sessionId: activeSessionId,
          summary,
          timestamp: ev.timestamp,
        });
        sendSafeJson(clientWs, {
          type: 'live.milestone',
          sessionId: activeSessionId,
          kind: 'turn.failed',
          summary,
          timestamp: ev.timestamp,
        });
      }
    });

    clientWs.on('message', (data, isBinary) => {
      if (cleanedUp) return;

      if (isBinary) {
        const bytes = Buffer.isBuffer(data)
          ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
          : data instanceof ArrayBuffer
            ? new Uint8Array(data)
            : Array.isArray(data)
              ? new Uint8Array(Buffer.concat(data))
              : new Uint8Array(0);
        if (bytes.byteLength > 0) {
          if (firstMicFrameMs < 0) {
            firstMicFrameMs = Date.now() - connectedAtMs;
          }
          if (!upstreamReadyLogged) {
            preReadyMicBytes += bytes.byteLength;
          }
          if (firstNonZeroMicMs < 0) {
            const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength & ~1);
            let peak = 0;
            for (let i = 0; i < view.byteLength; i += 2) {
              const abs = Math.abs(view.getInt16(i, true));
              if (abs > peak) peak = abs;
            }
            if (peak >= 220) {
              firstNonZeroMicMs = Date.now() - connectedAtMs;
              console.log(
                `[hi0-live] first_voice session=${activeSessionId} atMs=${firstNonZeroMicMs} firstMicMs=${firstMicFrameMs} upstreamReady=${upstreamReadyLogged} peak=${peak}`,
              );
            }
          }
          recordRollingMicChunk(bytes);
          transport.sendAudioFrame({
            pcm16: bytes,
            sampleRateHz: GEMINI_LIVE_INPUT_SAMPLE_RATE_HZ,
            channels: 1,
            timestamp: Date.now(),
          });
        }
        return;
      }

      const rawText = Buffer.isBuffer(data)
        ? data.toString('utf8')
        : typeof data === 'string'
          ? data
          : Array.isArray(data)
            ? Buffer.concat(data).toString('utf8')
            : '';
      if (!rawText) return;

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(rawText) as Record<string, unknown>;
      } catch {
        return;
      }

      const msgType = typeof parsed.type === 'string' ? parsed.type : '';
      if (msgType === 'audio.input' && typeof parsed.data === 'string' && parsed.data) {
        const rate =
          typeof parsed.sampleRateHz === 'number' && Number.isFinite(parsed.sampleRateHz)
            ? parsed.sampleRateHz
            : GEMINI_LIVE_INPUT_SAMPLE_RATE_HZ;
        if (rate === GEMINI_LIVE_INPUT_SAMPLE_RATE_HZ) {
          recordRollingMicChunk(parsed.data);
        }
        transport.sendAudioFrame({
          pcm16: parsed.data,
          sampleRateHz: rate,
          channels: 1,
          timestamp: Date.now(),
        });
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
          if (candidateId !== activeSessionId && activeUiSynthesisAbort) {
            activeUiSynthesisAbort.abort();
            activeUiSynthesisAbort = null;
          }
          activeSessionId = candidateId;
          sendSafeJson(clientWs, {
            type: 'session.switched',
            sessionId: activeSessionId,
          });
        }
      } else if (msgType === 'app.context') {
        const active = Boolean(parsed.active);
        if (!active) {
          activeCanvasApp = null;
        } else {
          const outId = typeof parsed.outputId === 'string' ? parsed.outputId.trim() : '';
          const titleText = typeof parsed.title === 'string' ? redactSecretText(parsed.title).trim() : '';
          const appKind: 'html' | 'hi0-ui' = parsed.kind === 'html' ? 'html' : 'hi0-ui';
          if (outId && titleText) {
            const prevSame = activeCanvasApp && activeCanvasApp.outputId === outId ? activeCanvasApp : null;
            activeCanvasApp = {
              outputId: outId,
              title: titleText.slice(0, 80),
              kind: appKind,
              ...(prevSame?.lastEvent ? { lastEvent: prevSame.lastEvent } : {}),
              recentEvents: prevSame?.recentEvents ?? [],
              updatedAt: Date.now(),
            };
          }
        }
      } else if (msgType === 'app.event') {
        const summary =
          typeof parsed.summary === 'string'
            ? redactSecretText(parsed.summary).replace(/\s+/g, ' ').trim().slice(0, 220)
            : '';
        if (summary) {
          const outId =
            typeof parsed.outputId === 'string' && parsed.outputId.trim()
              ? parsed.outputId.trim()
              : activeCanvasApp?.outputId || 'canvas_app';
          const titleText =
            typeof parsed.title === 'string' && parsed.title.trim()
              ? redactSecretText(parsed.title).trim().slice(0, 80)
              : activeCanvasApp?.title || 'Interactive App';
          const prevEvents =
            activeCanvasApp && activeCanvasApp.outputId === outId
              ? activeCanvasApp.recentEvents
              : [];
          activeCanvasApp = {
            outputId: outId,
            title: titleText,
            kind: 'html',
            lastEvent: summary,
            recentEvents: [...prevEvents.slice(-5), summary],
            updatedAt: Date.now(),
          };
          const isImportant = Boolean(parsed.important);
          const now = Date.now();
          if (isImportant && now - lastAppVoiceNoticeAt >= 4_000) {
            lastAppVoiceNoticeAt = now;
            const preferZh = /[\u4e00-\u9fff]/.test(
              `${titleText} ${summary} ${latestUserSpeechTranscript}`,
            );
            transport.notifySystemEvent(
              preferZh
                ? `[应用动态] 「${titleText}」：${summary}。你可以用一句极简短自然的话回应用户，无需复述规则。`
                : `[App update] "${titleText}": ${summary}. Reply with one brief natural reaction if appropriate.`,
            );
          }
        }
      } else if (msgType === 'ui.cancel') {
        clearOutputStreamTimer();
        if (activeUiSynthesisAbort) {
          activeUiSynthesisAbort.abort();
          activeUiSynthesisAbort = null;
        }
        streamedOutputState = null;
        emitLiveActivity('idle');
      } else if (msgType === 'client.audio_diag') {
        const stage = typeof parsed.stage === 'string' ? parsed.stage.slice(0, 32) : 'unknown';
        const ctxState = typeof parsed.ctxState === 'string' ? parsed.ctxState.slice(0, 24) : 'none';
        const sampleRate = typeof parsed.sampleRate === 'number' ? Math.round(parsed.sampleRate) : 0;
        const t = typeof parsed.currentTime === 'number' ? parsed.currentTime.toFixed(3) : '-1';
        const enq = typeof parsed.enqueuedChunks === 'number' ? parsed.enqueuedChunks : 0;
        const sched = typeof parsed.scheduledSources === 'number' ? parsed.scheduledSources : 0;
        const gain = typeof parsed.playbackGain === 'number' ? parsed.playbackGain.toFixed(2) : '-1';
        const spkRms = typeof parsed.speakerRms === 'number' ? parsed.speakerRms.toFixed(4) : '0';
        const micRms = typeof parsed.micRms === 'number' ? parsed.micRms.toFixed(4) : '0';
        const amb = typeof parsed.ambientFloor === 'number' ? parsed.ambientFloor.toFixed(4) : '0';
        const bargeIn = typeof parsed.bargeInCount === 'number' ? parsed.bargeInCount : 0;
        const extra = typeof parsed.detail === 'string' ? ` ${parsed.detail.slice(0, 80)}` : '';
        console.log(
          `[hi0-live] client_audio session=${activeSessionId} stage=${stage} ctx=${ctxState} rate=${sampleRate} t=${t} enq=${enq} sched=${sched} gain=${gain} spkRms=${spkRms} micRms=${micRms} amb=${amb} bargeIn=${bargeIn}${extra}`,
        );
      } else if (msgType === 'ping') {
        sendSafeJson(clientWs, {
          type: 'pong',
          timestamp: Date.now(),
        });
      }
    });

    // Warm ShadowCompositor asynchronously in the background so `transport.attach(...)`
    // dials Google Live immediately at t=0ms with ZERO 450–950ms VM/shadow cold-start block!
    if (!isExplicitPrivacyTakeoverActive(deps.arbiter)) {
      const shadow = deps.getShadow?.();
      const shadowAlreadyConnected =
        Boolean(shadow) &&
        typeof shadow?.isConnected === 'function' &&
        shadow.isConnected();
      if (shadow && !shadowAlreadyConnected && typeof shadow.ensureConnected === 'function') {
        void (async () => {
          const vmStatus = deps.getVmStatus ? await deps.getVmStatus().catch(() => null) : null;
          if (!cleanedUp && (vmStatus === null || Boolean(vmStatus.vmRunning && vmStatus.waylandReady))) {
            await shadow.ensureConnected(450).catch(() => null);
          }
        })();
      }
    }

    try {
      await transport.attach(
        {
          sessionId: activeSessionId,
          inputSampleRateHz: GEMINI_LIVE_INPUT_SAMPLE_RATE_HZ,
          outputSampleRateHz: GEMINI_LIVE_OUTPUT_SAMPLE_RATE_HZ,
          ...(voiceName ? { voiceName } : {}),
        },
        () =>
          deps.host.getLiveExecutionSnapshot(activeSessionId, {
            includeStageFrame: false,
          }),
      );
    } catch (err) {
      if (!cleanedUp) {
        sendSafeJson(clientWs, {
          type: 'live.error',
          code: 'attach_failed',
          error: redactSecretText(err instanceof Error ? err.message : String(err)),
        });
        await teardownClient();
      }
      return;
    }

    if (cleanedUp) {
      await transport.detach().catch(() => undefined);
      return;
    }

    // Stream 1 FPS desktop stage frames directly from host ShadowCompositor / HostBrowser (< 44 KiB JPEG)
    const pushLiveStageVisionFrame = async (force = false): Promise<boolean> => {
      if (cleanedUp || !transport.connected) return false;
      if (!force && stageVisionInFlight) return false;
      if (!force) {
        stageVisionInFlight = true;
      }
      try {
        const frame = await captureCompactStageJpeg(activeSessionId);
        if (
          frame &&
          !cleanedUp &&
          transport.connected &&
          !isExplicitPrivacyTakeoverActive(deps.arbiter)
        ) {
          return transport.sendVideoFrame(frame, force ? { force: true } : undefined);
        }
        return false;
      } catch {
        return false;
      } finally {
        if (!force) {
          stageVisionInFlight = false;
        }
      }
    };
    pushImmediateStageFrameHook = () => pushLiveStageVisionFrame(true);

    // Push an immediate t=0 desktop JPEG frame right after `transport.attach(...)` succeeds!
    void pushLiveStageVisionFrame(true);

    stageVisionTimer = setInterval(() => {
      void pushLiveStageVisionFrame(false);
    }, visionIntervalMs);
    stageVisionTimer.unref?.();
  };

  return {
    path: MANAGED_LIVE_WS_PATH,
    handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, url: URL): boolean {
      if (url.pathname !== MANAGED_LIVE_WS_PATH) {
        return false;
      }
      if (closed) {
        socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
        socket.destroy();
        return true;
      }

      const remoteAddr = req.socket?.remoteAddress;
      if (
        !isAllowedLiveWebSocketOrigin(
          req.headers.origin,
          deps.getServerPort(),
          deps.extraAllowedOrigins ?? [],
          remoteAddr,
        )
      ) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return true;
      }

      const auth = deps.authenticateRequest(req, url);
      if (!auth) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return true;
      }
      if (!auth.canControl) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return true;
      }

      wss.handleUpgrade(req, socket, head, (ws) => {
        void handleClientConnection(ws, url);
      });
      return true;
    },
    async switchActiveVoice(
      nextVoice: string,
      options?: { announce?: boolean },
    ): Promise<number> {
      if (closed || activeVoiceSwitchers.size === 0) return 0;
      const results = await Promise.allSettled(
        Array.from(activeVoiceSwitchers).map((fn) => fn(nextVoice, options)),
      );
      return results.filter((r) => r.status === 'fulfilled' && r.value).length;
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      const cleanups = Array.from(activeClientCleanups);
      activeClientCleanups.clear();
      await Promise.allSettled(cleanups.map((fn) => fn()));
      await new Promise<void>((resolveClose) => {
        wss.close(() => resolveClose());
      });
    },
  };
}

/**
 * Convenience standalone upgrade binder when attaching `/api/managed/live` directly to an
 * `http.Server` instance.
 */
export function attachManagedLiveWebSocketUpgrade(
  httpServer: HttpServer,
  deps: ManagedLiveWebSocketDeps,
): ManagedLiveWebSocketController {
  const controller = createManagedLiveWebSocketController(deps);
  httpServer.on('upgrade', (req, socket, head) => {
    let url: URL;
    try {
      url = new URL(req.url ?? '/', `http://127.0.0.1:${deps.getServerPort() || 80}`);
    } catch {
      return;
    }
    controller.handleUpgrade(req, socket, head, url);
  });
  return controller;
}
