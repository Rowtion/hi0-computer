import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
  type McpUiHostContext,
} from '@modelcontextprotocol/ext-apps';

interface ViewerGrantMeta {
  wsUrl?: string;
  httpUrl?: string;
  token?: string;
  expiresAt?: number;
  controlState?: string;
  epoch?: number;
}

interface WindowBadge {
  id: string;
  title: string;
  appId?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  focused?: boolean;
  maximized?: boolean;
  order?: number;
}

interface AgentCursorPayload {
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

interface ActivitySummaryPayload {
  actionId: string;
  agentName: string;
  agentColor?: string;
  tool: string;
  status: 'running' | 'ok' | 'error' | 'blocked' | string;
  phase?: string;
  summary: string;
  language?: string;
  codePreview?: string;
  outputTail?: string;
  elapsedMs?: number;
  startedAt: number;
  deliverables?: Array<{ path: string; title: string }>;
}

interface ViewerStateSnapshot {
  controlState: 'AGENT_CONTROL' | 'AWAITING_HUMAN' | 'HUMAN_TAKEOVER' | 'PAUSED' | string;
  epoch: number;
  locked: boolean;
  takeoverReason?: string | null;
  takeoverKind?: string | null;
  activePhase?: string | null;
  vmRunning?: boolean;
  waylandReady?: boolean;
  width?: number;
  height?: number;
  windows?: WindowBadge[];
  pinnedWindowId?: string | null;
  cursor?: AgentCursorPayload | null;
  liveActivity?: ActivitySummaryPayload | null;
  recentActivities?: ActivitySummaryPayload[];
  viewer?: ViewerGrantMeta;
}

interface FrameToolPayload {
  ok?: boolean;
  unchanged?: boolean;
  hasWindow?: boolean;
  commitSeq?: number;
  width?: number;
  height?: number;
  offsetX?: number;
  offsetY?: number;
  windowId?: string | null;
  dataBase64?: string;
  mimeType?: string;
  state?: ViewerStateSnapshot;
  viewer?: ViewerGrantMeta;
}

const elShell = document.getElementById('live-shell') as HTMLDivElement;
const elHubOfflineLabel = document.getElementById('hub-offline-label') as HTMLSpanElement;
const elHubOfflineHint = document.getElementById('hub-offline-hint') as HTMLParagraphElement | null;
const elHubOfflineRetry = document.getElementById('hub-offline-retry') as HTMLButtonElement | null;
const elConsoleFrame = document.getElementById('console-frame') as HTMLIFrameElement;
const elDot = document.getElementById('status-dot') as HTMLSpanElement;
const elStatusLabel = document.getElementById('status-label') as HTMLSpanElement;
const elSubLabel = document.getElementById('sub-label') as HTMLSpanElement;
const elWindows = document.getElementById('window-pills') as HTMLDivElement;
const elBtnTakeover = document.getElementById('btn-takeover') as HTMLButtonElement;
const elBtnOpen = document.getElementById('btn-open') as HTMLButtonElement;
const elStage = document.getElementById('stage') as HTMLDivElement;
const elCanvas = document.getElementById('screen') as HTMLCanvasElement;
const elOverlay = document.getElementById('agent-overlay') as HTMLDivElement;
const elTargetBox = document.getElementById('agent-target-box') as HTMLDivElement;
const elRipples = document.getElementById('agent-ripples') as HTMLDivElement;
const elCursor = document.getElementById('agent-cursor') as HTMLDivElement;
const elCursorName = document.getElementById('agent-cursor-name') as HTMLSpanElement;
const elCursorSep = document.getElementById('agent-cursor-sep') as HTMLSpanElement;
const elCursorAction = document.getElementById('agent-cursor-action') as HTMLSpanElement;
const elEmpty = document.getElementById('empty-state') as HTMLDivElement;
const elIdleStage = document.getElementById('idle-stage') as HTMLDivElement;
const elIdleDot = document.getElementById('idle-dot') as HTMLSpanElement;
const elEmptyLabel = document.getElementById('empty-label') as HTMLSpanElement;
const elIdleHint = document.getElementById('idle-hint') as HTMLParagraphElement;
const elIdleDock = document.getElementById('idle-dock') as HTMLDivElement;
const elQuickButtons = Array.from(
  document.querySelectorAll<HTMLButtonElement>('[data-quick-app]'),
);
const elScreenIntent = document.getElementById('screen-intent') as HTMLDivElement;
const elScreenIntentDot = document.getElementById('screen-intent-dot') as HTMLSpanElement;
const elScreenIntentAgent = document.getElementById('screen-intent-agent') as HTMLSpanElement;
const elScreenIntentSep = document.getElementById('screen-intent-sep') as HTMLSpanElement;
const elScreenIntentText = document.getElementById('screen-intent-text') as HTMLSpanElement;
const elScreenIntentTime = document.getElementById('screen-intent-time') as HTMLSpanElement;
const elLiveConsole = document.getElementById('live-console') as HTMLDivElement;
const elConsoleDot = document.getElementById('console-dot') as HTMLSpanElement;
const elConsoleAgent = document.getElementById('console-agent') as HTMLSpanElement;
const elConsolePhase = document.getElementById('console-phase') as HTMLSpanElement;
const elConsoleMeta = document.getElementById('console-meta') as HTMLSpanElement;
const elConsoleStream = document.getElementById('console-stream') as HTMLPreElement;
const elHandoffBar = document.getElementById('handoff-bar') as HTMLDivElement;
const elHandoffReason = document.getElementById('handoff-reason') as HTMLSpanElement;
const elBtnHandoffDone = document.getElementById('btn-handoff-done') as HTMLButtonElement;
const elImeSink = document.getElementById('ime-sink') as HTMLInputElement;
const ctx2d = elCanvas.getContext('2d', { alpha: false });

const app = new App(
  { name: 'Hi0 Computer', version: '0.3.0' },
  { availableDisplayModes: ['inline', 'fullscreen'] },
);

const SAFE_HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const CLICK_KINDS = new Set(['click', 'dblclick', 'double_click', 'down', 'mouse_down', 'tap', 'act']);
const CURSOR_FADE_MS = 4_500;

let currentGrant: ViewerGrantMeta | null = null;
let currentState: ViewerStateSnapshot = {
  controlState: 'AGENT_CONTROL',
  epoch: 0,
  locked: false,
  vmRunning: false,
  waylandReady: false,
  windows: [],
};

let transportMode: 'idle' | 'ws' | 'poll' = 'idle';
let ws: WebSocket | null = null;
let wsConnectTimer: number | null = null;
let wsReconnectTimer: number | null = null;
let pollTimer: number | null = null;
let pollInFlight = false;
let grantRefreshInFlight: Promise<boolean> | null = null;
let grantRefreshCooldownUntil = 0;
let grantRefreshFailures = 0;
let lastCommitSeq = -1;
let frameWidth = 0;
let frameHeight = 0;
let frameOffsetX = 0;
let frameOffsetY = 0;
let activeWindowId: string | null = null;
let selectedWindowId: string | null = null;
let hasFrame = false;
let decodingFrame = false;
let pendingBlob: Blob | null = null;
let pointerDown = false;
let lastMoveSentAt = 0;
let imeComposing = false;
let canCallServerTools = true;
let canOpenLinks = false;
let currentTheme: 'dark' | 'light' =
  typeof window !== 'undefined' &&
  window.matchMedia &&
  window.matchMedia('(prefers-color-scheme: light)').matches
    ? 'light'
    : 'dark';
let hostThemeDriven = false;
document.documentElement.dataset.theme = currentTheme;
document.documentElement.dataset.hi0Theme = currentTheme;
let activeCursor: AgentCursorPayload | null = null;
let lastRenderedCursorSeq = -1;
let cursorFadeTimer: number | null = null;
let intentFadeTimer: number | null = null;
let elapsedTickTimer: number | null = null;
let lastScreenIntentAt = 0;
let hostLocale = '';
let launchingQuickApp: string | null = null;
let embedState: 'idle' | 'loading' | 'ready' | 'failed' = 'idle';
let embeddedOrigin = '';
let embedFallbackTimer: number | null = null;
let embedRetryCount = 0;
let embedFailedAt = 0;
const EMBED_RETRY_COOLDOWN_MS = 10_000;
let hubOffline = false;
let hubOfflineRetryTimer: number | null = null;

function stopHubOfflineRetry(): void {
  if (hubOfflineRetryTimer !== null) {
    window.clearTimeout(hubOfflineRetryTimer);
    hubOfflineRetryTimer = null;
  }
}

function scheduleHubOfflineRetry(): void {
  stopHubOfflineRetry();
  if (!hubOffline || (typeof document !== 'undefined' && document.hidden)) return;
  hubOfflineRetryTimer = window.setTimeout(() => {
    hubOfflineRetryTimer = null;
    if (!hubOffline || (typeof document !== 'undefined' && document.hidden)) return;
    void refreshViewerGrant(true).then((ok) => {
      if (!ok && hubOffline) {
        scheduleHubOfflineRetry();
      }
    });
  }, 2_000);
}

function syncOfflineCopy(): void {
  elHubOfflineLabel.textContent = lt('hubNotRunning');
  if (elHubOfflineHint) elHubOfflineHint.textContent = lt('hubOfflineHint');
  if (elHubOfflineRetry) elHubOfflineRetry.textContent = lt('retry');
}

function setHubOffline(offline: boolean): void {
  syncOfflineCopy();
  if (hubOffline === offline) {
    if (offline && hubOfflineRetryTimer === null) {
      scheduleHubOfflineRetry();
    }
    return;
  }
  hubOffline = offline;
  elShell.classList.toggle('is-hub-offline', offline);
  if (offline) {
    clearEmbedTimer();
    closeWebSocket();
    stopPolling();
    embedState = 'idle';
    embeddedOrigin = '';
    embedRetryCount = 0;
    elShell.classList.remove('is-embed-loading', 'is-embedded');
    elConsoleFrame.removeAttribute('src');
    scheduleHubOfflineRetry();
  } else {
    stopHubOfflineRetry();
  }
}

elHubOfflineRetry?.addEventListener('click', () => {
  stopHubOfflineRetry();
  embedState = 'idle';
  embedRetryCount = 0;
  void refreshViewerGrant(true).then((ok) => {
    if (!ok && hubOffline) {
      scheduleHubOfflineRetry();
    }
  });
});

function degradeEmbedToCanvasFallback(grant: ViewerGrantMeta): void {
  clearEmbedTimer();
  embedState = 'failed';
  embedFailedAt = Date.now();
  elShell.classList.remove('is-embed-loading', 'is-embedded');
  elConsoleFrame.removeAttribute('src');
  setHubOffline(false);
  if (transportMode === 'idle') {
    connectWebSocket(grant);
  }
}

async function isHubStatusReachable(httpBase: string): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 1_500);
    try {
      const res = await fetch(`${httpBase}/api/status`, {
        method: 'GET',
        cache: 'no-store',
        signal: controller.signal,
      });
      return res.ok;
    } finally {
      window.clearTimeout(timer);
    }
  } catch {
    return false;
  }
}

function clearEmbedTimer(): void {
  if (embedFallbackTimer !== null) {
    window.clearTimeout(embedFallbackTimer);
    embedFallbackTimer = null;
  }
}

function postHostContextToConsole(): void {
  if (embedState !== 'ready' || !elConsoleFrame.contentWindow) return;
  try {
    elConsoleFrame.contentWindow.postMessage(
      {
        type: 'hi0-mcp-host-context',
        theme: currentTheme,
        locale: resolveUiLocale(),
      },
      embeddedOrigin || '*',
    );
  } catch {
    // Ignore cross-origin postMessage errors while frame is navigating
  }
}

function mountEmbeddedSpaceConsole(grant: ViewerGrantMeta, forceRetry = false): boolean {
  if (embedState === 'failed') {
    if (!forceRetry && Date.now() - embedFailedAt < EMBED_RETRY_COOLDOWN_MS) {
      return false;
    }
    embedState = 'idle';
    embeddedOrigin = '';
    embedRetryCount = 0;
  }
  if (!grant.httpUrl || !grant.token) return false;
  const cleanHttp = grant.httpUrl.replace(/\/+$/, '');
  if (embedState === 'ready' && embeddedOrigin === cleanHttp) {
    postHostContextToConsole();
    return true;
  }
  if (embedState === 'loading' && embeddedOrigin === cleanHttp) {
    return true;
  }
  embeddedOrigin = cleanHttp;
  embedState = 'loading';
  elShell.classList.add('is-embed-loading');
  const params = new URLSearchParams({
    embed: '1',
    mcp: '1',
    token: grant.token,
    theme: currentTheme,
    locale: resolveUiLocale(),
  });
  const targetUrl = `${cleanHttp}/embed-desktop?${params.toString()}`;
  clearEmbedTimer();
  elConsoleFrame.src = targetUrl;
  embedFallbackTimer = window.setTimeout(() => {
    embedFallbackTimer = null;
    if (embedState === 'ready') return;
    if (typeof document !== 'undefined' && document.hidden) {
      // Background/occluded global sidebar panel: pause without permanently failing
      embedState = 'idle';
      embeddedOrigin = '';
      elShell.classList.remove('is-embed-loading');
      return;
    }
    if (embedRetryCount < 1 && canCallServerTools) {
      embedRetryCount += 1;
      embedState = 'idle';
      embeddedOrigin = '';
      void refreshViewerGrant(true).then((refreshed) => {
        if (!refreshed && embedState !== 'ready') {
          void isHubStatusReachable(cleanHttp).then((reachable) => {
            if (embedState === 'ready') return;
            if (reachable) {
              degradeEmbedToCanvasFallback(currentGrant ?? grant);
            } else {
              setHubOffline(true);
            }
          });
        }
      });
      return;
    }
    void isHubStatusReachable(cleanHttp).then((reachable) => {
      if (embedState === 'ready') return;
      if (reachable) {
        degradeEmbedToCanvasFallback(currentGrant ?? grant);
      } else {
        setHubOffline(true);
      }
    });
  }, 6_000);
  return true;
}

if (typeof window !== 'undefined') {
  window.addEventListener('message', (ev: MessageEvent) => {
    if (ev.source !== elConsoleFrame.contentWindow) return;
    if (embeddedOrigin && ev.origin !== embeddedOrigin) return;
    const msg = ev.data as { type?: unknown; url?: unknown } | null;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'hi0-mcp-console-ready') {
      clearEmbedTimer();
      setHubOffline(false);
      embedState = 'ready';
      embedRetryCount = 0;
      elShell.classList.remove('is-embed-loading');
      elShell.classList.add('is-embedded');
      closeWebSocket();
      stopPolling();
      postHostContextToConsole();
      return;
    }
    if (msg.type === 'hi0-mcp-hub-offline') {
      const offline = Boolean((msg as { offline?: unknown }).offline);
      setHubOffline(offline);
      return;
    }
    if (msg.type === 'hi0-mcp-console-reload') {
      clearEmbedTimer();
      embedState = 'idle';
      embeddedOrigin = '';
      embedRetryCount = 0;
      elShell.classList.remove('is-embedded');
      if (canCallServerTools) {
        void refreshViewerGrant(true).then((refreshed) => {
          if (refreshed && currentGrant) {
            mountEmbeddedSpaceConsole(currentGrant);
          } else if (currentGrant) {
            mountEmbeddedSpaceConsole(currentGrant);
          }
        });
      } else if (currentGrant) {
        mountEmbeddedSpaceConsole(currentGrant);
      }
      return;
    }
    if (
      msg.type === 'hi0-mcp-open-url' &&
      typeof msg.url === 'string' &&
      /^https?:\/\//i.test(msg.url.trim()) &&
      canOpenLinks
    ) {
      void app.openLink({ url: msg.url.trim() });
    }
  });
}

function resolveUiLocale(): 'zh-Hans' | 'en' {
  const candidates = [
    hostLocale,
    typeof navigator !== 'undefined' ? navigator.language : '',
    document.documentElement.lang,
  ];
  for (const raw of candidates) {
    const clean = (raw || '').trim();
    if (!clean) continue;
    return /^zh/i.test(clean) ? 'zh-Hans' : 'en';
  }
  return 'en';
}

const LIVE_I18N = {
  'zh-Hans': {
    takeover: '已接管',
    awaitingYou: '等待确认',
    paused: '已暂停',
    live: '实时',
    working: '执行中',
    ready: '就绪',
    idle: '空闲',
    handBack: '交还控制',
    takeOver: '接管操作',
    takeOverTitle: '点击画面或按此按钮直接接管',
    confirmNeeded: '需要人工确认',
    readyFull: 'Hi0 Computer · 就绪',
    hubNotRunning: 'Hi0 Computer 未启动',
    hubOfflineHint: '请启动桌面端的 Hi0 Computer 应用，或点击重试重新连接。',
    retry: '重试',
    idleHint: '应用窗口运行后将在此实时直播，也可随时手动启动',
    idleOfflineHint: '等待隔离桌面容器就绪',
    quickBrowser: '浏览器',
    quickTerminal: '终端',
    launchingApp: '正在启动…',
    openInBrowser: '在浏览器中打开 Hi0',
    pinnedHint: '（已固定 — 点击恢复自动跟随）',
    clickToPin: '（点击固定）',
  },
  en: {
    takeover: 'Takeover',
    awaitingYou: 'Awaiting you',
    paused: 'Paused',
    live: 'Live',
    working: 'Working',
    ready: 'Ready',
    idle: 'Idle',
    handBack: 'Hand Back',
    takeOver: 'Take Over',
    takeOverTitle: 'Click window or press to take over',
    confirmNeeded: 'Human confirmation needed',
    readyFull: 'Hi0 Computer · Ready',
    hubNotRunning: 'Hi0 Computer is not running',
    hubOfflineHint: 'Open the Hi0 Computer desktop app or click Retry to reconnect.',
    retry: 'Retry',
    idleHint: 'Live desktop streams here when GUI apps run, or open one below',
    idleOfflineHint: 'Waiting for isolated desktop runtime',
    quickBrowser: 'Browser',
    quickTerminal: 'Terminal',
    launchingApp: 'Launching…',
    openInBrowser: 'Open Hi0 in browser',
    pinnedHint: ' (pinned — click to auto-follow)',
    clickToPin: ' (click to pin)',
  },
} as const;

function lt(key: keyof (typeof LIVE_I18N)['en']): string {
  return LIVE_I18N[resolveUiLocale()][key];
}

if (typeof window !== 'undefined' && window.matchMedia) {
  const mq = window.matchMedia('(prefers-color-scheme: light)');
  mq.addEventListener?.('change', (ev) => {
    if (hostThemeDriven) return;
    const nextTheme: 'dark' | 'light' = ev.matches ? 'light' : 'dark';
    if (nextTheme !== currentTheme) {
      currentTheme = nextTheme;
      document.documentElement.dataset.theme = currentTheme;
      document.documentElement.dataset.hi0Theme = currentTheme;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'theme', theme: currentTheme }));
      }
      postHostContextToConsole();
      renderAgentCursor(false);
    }
  });
}

function applyHostContext(hostCtx: McpUiHostContext | undefined): void {
  if (!hostCtx) return;
  if (typeof hostCtx.locale === 'string' && hostCtx.locale.trim()) {
    hostLocale = hostCtx.locale.trim();
    document.documentElement.lang = resolveUiLocale();
    syncOfflineCopy();
  }
  if (hostCtx.theme) {
    hostThemeDriven = true;
    applyDocumentTheme(hostCtx.theme);
    const nextTheme: 'dark' | 'light' = hostCtx.theme === 'light' ? 'light' : 'dark';
    document.documentElement.dataset.theme = nextTheme;
    document.documentElement.dataset.hi0Theme = nextTheme;
    if (nextTheme !== currentTheme) {
      currentTheme = nextTheme;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'theme', theme: currentTheme }));
      }
      postHostContextToConsole();
      renderAgentCursor(false);
    }
  }
  if (hostCtx.displayMode) {
    document.documentElement.dataset.displayMode = hostCtx.displayMode;
  }
  if (hostCtx.styles?.variables) {
    applyHostStyleVariables(hostCtx.styles.variables);
  }
  postHostContextToConsole();
  renderChrome();
}

function isInteractive(): boolean {
  return (
    (currentState.controlState === 'HUMAN_TAKEOVER' && currentState.locked) ||
    currentState.controlState === 'AWAITING_HUMAN'
  );
}

function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function resolveCursorAccent(rawColor?: string): string {
  if (rawColor && SAFE_HEX_COLOR_RE.test(rawColor)) return rawColor;
  return currentTheme === 'light' ? '#16803f' : '#1f9d55';
}

function hideAgentCursor(): void {
  activeCursor = null;
  elCursor.classList.remove('visible');
  elTargetBox.classList.remove('visible');
  if (cursorFadeTimer !== null) {
    window.clearTimeout(cursorFadeTimer);
    cursorFadeTimer = null;
  }
}

function computeCanvasDrawBox(): {
  left: number;
  top: number;
  width: number;
  height: number;
  scale: number;
} | null {
  if (!hasFrame || frameWidth <= 0 || frameHeight <= 0) return null;
  const stageRect = elStage.getBoundingClientRect();
  const rect = elCanvas.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0 || stageRect.width <= 0 || stageRect.height <= 0) {
    return null;
  }
  const scale = Math.min(rect.width / frameWidth, rect.height / frameHeight);
  const drawW = frameWidth * scale;
  const drawH = frameHeight * scale;
  const left = rect.left - stageRect.left + (rect.width - drawW) / 2;
  const top = rect.top - stageRect.top + (rect.height - drawH) / 2;
  return { left, top, width: drawW, height: drawH, scale };
}

function spawnClickRipple(px: number, py: number): void {
  const ring = document.createElement('div');
  ring.className = 'agent-ripple';
  ring.style.left = `${Math.round(px)}px`;
  ring.style.top = `${Math.round(py)}px`;
  elRipples.appendChild(ring);
  window.setTimeout(() => {
    ring.remove();
  }, 560);
}

function renderAgentCursor(triggerRipple = false): void {
  if (
    !hasFrame ||
    isInteractive() ||
    !activeCursor ||
    Date.now() - activeCursor.at > CURSOR_FADE_MS
  ) {
    elOverlay.style.display = 'none';
    hideAgentCursor();
    return;
  }
  const box = computeCanvasDrawBox();
  if (!box) {
    elOverlay.style.display = 'none';
    return;
  }
  if (activeCursor.windowKey && activeWindowId && activeCursor.windowKey !== activeWindowId) {
    hideAgentCursor();
    return;
  }

  elOverlay.style.display = 'block';
  elOverlay.style.left = `${Math.round(box.left)}px`;
  elOverlay.style.top = `${Math.round(box.top)}px`;
  elOverlay.style.width = `${Math.round(box.width)}px`;
  elOverlay.style.height = `${Math.round(box.height)}px`;

  const localX = (activeCursor.x - frameOffsetX) * box.scale;
  const localY = (activeCursor.y - frameOffsetY) * box.scale;
  const clampedX = Math.max(2, Math.min(box.width - 4, localX));
  const clampedY = Math.max(2, Math.min(box.height - 4, localY));

  const accent = resolveCursorAccent(activeCursor.agentColor);
  elOverlay.style.setProperty('--cursor-color', accent);

  elCursorName.textContent = activeCursor.agentName || 'Agent';
  const actionLabel =
    sanitizeActionCopy(activeCursor.label) || sanitizeActionCopy(currentState.activePhase);
  if (actionLabel && actionLabel !== elCursorName.textContent) {
    elCursorSep.style.display = 'inline';
    elCursorAction.textContent = actionLabel;
    elCursorAction.style.display = 'inline';
  } else {
    elCursorSep.style.display = 'none';
    elCursorAction.textContent = '';
    elCursorAction.style.display = 'none';
  }

  elCursor.classList.toggle('flip-x', clampedX > box.width * 0.6);
  elCursor.classList.toggle('flip-y', clampedY > box.height * 0.82);
  elCursor.style.transform = `translate3d(${Math.round(clampedX)}px, ${Math.round(clampedY)}px, 0)`;
  elCursor.classList.add('visible');

  if (
    activeCursor.width > 8 &&
    activeCursor.height > 8 &&
    activeCursor.kind.toLowerCase() !== 'move'
  ) {
    const bx = (activeCursor.x - activeCursor.width * 0.5 - frameOffsetX) * box.scale;
    const by = (activeCursor.y - activeCursor.height * 0.5 - frameOffsetY) * box.scale;
    const bw = activeCursor.width * box.scale;
    const bh = activeCursor.height * box.scale;
    if (bw < box.width * 0.92 && bh < box.height * 0.92) {
      elTargetBox.style.transform = `translate3d(${Math.round(bx)}px, ${Math.round(by)}px, 0)`;
      elTargetBox.style.width = `${Math.max(8, Math.round(bw))}px`;
      elTargetBox.style.height = `${Math.max(8, Math.round(bh))}px`;
      elTargetBox.classList.add('visible');
    } else {
      elTargetBox.classList.remove('visible');
    }
  } else {
    elTargetBox.classList.remove('visible');
  }

  if (triggerRipple && CLICK_KINDS.has(activeCursor.kind.toLowerCase())) {
    spawnClickRipple(clampedX, clampedY);
  }

  if (cursorFadeTimer !== null) window.clearTimeout(cursorFadeTimer);
  cursorFadeTimer = window.setTimeout(() => {
    hideAgentCursor();
  }, CURSOR_FADE_MS);
}

function sanitizeActionCopy(raw?: string | null): string {
  const clean = (raw || '').trim();
  if (!clean) return '';
  if (clean.startsWith('{') || clean.startsWith('[')) return '';
  if (/^(?:ui_act|ui_observe|ui_screenshot|shell_exec|hi0_execute|hi0_search)\b/i.test(clean)) {
    return '';
  }
  return clean;
}

function hideScreenIntent(): void {
  elScreenIntent.classList.remove('visible');
  if (intentFadeTimer !== null) {
    window.clearTimeout(intentFadeTimer);
    intentFadeTimer = null;
  }
}

function renderScreenIntent(): void {
  if (!hasFrame || isInteractive() || currentState.controlState === 'AWAITING_HUMAN') {
    hideScreenIntent();
    return;
  }
  const live = currentState.liveActivity?.status === 'running' ? currentState.liveActivity : null;
  const freshCursor =
    activeCursor && Date.now() - activeCursor.at < CURSOR_FADE_MS ? activeCursor : null;
  const text =
    sanitizeActionCopy(live?.phase) ||
    sanitizeActionCopy(live?.summary) ||
    sanitizeActionCopy(freshCursor?.label) ||
    sanitizeActionCopy(currentState.activePhase);
  const agentName = (live?.agentName || freshCursor?.agentName || '').trim();
  const isRunning = Boolean(live);

  if (!text && !isRunning) {
    if (Date.now() - lastScreenIntentAt > 3_400) {
      hideScreenIntent();
    }
    return;
  }

  lastScreenIntentAt = Date.now();
  const accent = resolveCursorAccent(live?.agentColor || freshCursor?.agentColor);
  elScreenIntentDot.style.background = accent;
  elScreenIntent.dataset.running = isRunning ? 'true' : 'false';
  elScreenIntentAgent.textContent = agentName || 'Agent';
  const showText = Boolean(text && text !== elScreenIntentAgent.textContent);
  elScreenIntentSep.style.display = showText ? 'inline' : 'none';
  elScreenIntentText.textContent = showText ? text : '';
  elScreenIntentText.style.display = showText ? 'inline' : 'none';

  if (isRunning && live) {
    elScreenIntentTime.style.display = 'inline';
    elScreenIntentTime.textContent = formatDurationMs(Math.max(0, Date.now() - live.startedAt));
  } else {
    elScreenIntentTime.style.display = 'none';
    elScreenIntentTime.textContent = '';
  }

  elScreenIntent.classList.add('visible');
  if (intentFadeTimer !== null) {
    window.clearTimeout(intentFadeTimer);
    intentFadeTimer = null;
  }
  if (!isRunning) {
    intentFadeTimer = window.setTimeout(() => {
      intentFadeTimer = null;
      if (currentState.liveActivity?.status !== 'running') {
        elScreenIntent.classList.remove('visible');
      }
    }, 3_400);
  }
}

function ingestCursor(next: AgentCursorPayload | null | undefined): void {
  if (!next) return;
  const isNew = next.seq !== lastRenderedCursorSeq;
  lastRenderedCursorSeq = next.seq;
  activeCursor = next;
  renderAgentCursor(isNew);
  renderScreenIntent();
}

function clearCanvas(): void {
  hasFrame = false;
  frameWidth = 0;
  frameHeight = 0;
  frameOffsetX = 0;
  frameOffsetY = 0;
  activeWindowId = null;
  elOverlay.style.display = 'none';
  hideAgentCursor();
  hideScreenIntent();
  if (ctx2d && elCanvas.width > 0 && elCanvas.height > 0) {
    ctx2d.clearRect(0, 0, elCanvas.width, elCanvas.height);
  }
}

function syncElapsedTicker(): void {
  const running = currentState.liveActivity?.status === 'running';
  if (running && elapsedTickTimer === null) {
    elapsedTickTimer = window.setInterval(() => {
      const live = currentState.liveActivity;
      if (!live || live.status !== 'running') {
        if (elapsedTickTimer !== null) {
          window.clearInterval(elapsedTickTimer);
          elapsedTickTimer = null;
        }
        return;
      }
      const formatted = formatDurationMs(Math.max(0, Date.now() - live.startedAt));
      if (hasFrame) {
        elScreenIntentTime.textContent = formatted;
      } else {
        elConsoleMeta.textContent = formatted;
      }
    }, 250);
  } else if (!running && elapsedTickTimer !== null) {
    window.clearInterval(elapsedTickTimer);
    elapsedTickTimer = null;
  }
}

function renderHeadlessStage(): void {
  const live = currentState.liveActivity?.status === 'running' ? currentState.liveActivity : null;

  // Never linger with a stale debug log box when idle or finished — show calm matte ready stage.
  if (!live) {
    elLiveConsole.style.display = 'none';
    elIdleStage.style.display = 'flex';
    const ready = Boolean(currentState.vmRunning);
    elIdleDot.className = ready ? 'dot dot-live' : 'dot dot-offline';
    elEmptyLabel.textContent = launchingQuickApp
      ? lt('launchingApp')
      : ready
        ? lt('readyFull')
        : 'Hi0 Computer';
    elIdleHint.textContent = ready ? lt('idleHint') : lt('idleOfflineHint');
    elIdleDock.style.display = ready ? 'inline-flex' : 'none';
    const labels: Record<string, string> = {
      chromium: lt('quickBrowser'),
      foot: lt('quickTerminal'),
    };
    for (const btn of elQuickButtons) {
      const appId = btn.dataset.quickApp || '';
      const span = btn.querySelector<HTMLElement>('[data-quick-label]');
      if (span && labels[appId]) span.textContent = labels[appId];
      btn.disabled = Boolean(launchingQuickApp) || !ready;
    }
    syncElapsedTicker();
    return;
  }

  elIdleStage.style.display = 'none';
  elLiveConsole.style.display = 'flex';

  const accent = resolveCursorAccent(live.agentColor);
  elConsoleDot.className = 'dot dot-awaiting';
  elConsoleDot.style.background = accent;
  elConsoleAgent.textContent = live.agentName || 'Agent';
  elConsolePhase.textContent =
    sanitizeActionCopy(live.phase) || sanitizeActionCopy(live.summary) || lt('working');
  elConsoleMeta.textContent = formatDurationMs(Math.max(0, Date.now() - live.startedAt));

  const streamBody = (live.outputTail || live.codePreview || '').trim();
  if (streamBody) {
    elConsoleStream.style.display = 'block';
    elConsoleStream.textContent = streamBody;
    elConsoleStream.scrollTop = elConsoleStream.scrollHeight;
  } else {
    elConsoleStream.style.display = 'none';
    elConsoleStream.textContent = '';
  }
  syncElapsedTicker();
}

function renderChrome(): void {
  const st = currentState.controlState;
  const wins = currentState.windows ?? [];
  const activeWin =
    (activeWindowId ? wins.find((w) => w.id === activeWindowId) : undefined) ??
    wins.find((w) => w.focused) ??
    wins[0];
  const interactive = isInteractive();
  const hasRunningJob = currentState.liveActivity?.status === 'running';

  elDot.className = 'dot';
  if (st === 'HUMAN_TAKEOVER' && currentState.locked) {
    elDot.classList.add('dot-takeover');
    elStatusLabel.textContent = lt('takeover');
  } else if (st === 'AWAITING_HUMAN') {
    elDot.classList.add('dot-awaiting');
    elStatusLabel.textContent = lt('awaitingYou');
  } else if (st === 'PAUSED') {
    elDot.classList.add('dot-paused');
    elStatusLabel.textContent = lt('paused');
  } else if (hasFrame || wins.length > 0) {
    elDot.classList.add('dot-live');
    elStatusLabel.textContent = activeWin?.title?.trim() || activeWin?.appId || lt('live');
  } else if (hasRunningJob) {
    elDot.classList.add('dot-live');
    elStatusLabel.textContent = currentState.liveActivity?.agentName || lt('working');
  } else {
    elDot.classList.add('dot-offline');
    elStatusLabel.textContent = currentState.vmRunning ? lt('ready') : 'Hi0 Computer';
  }

  const sub =
    st === 'HUMAN_TAKEOVER' && currentState.locked
      ? activeWin?.title?.trim() || ''
      : hasFrame
        ? ''
        : sanitizeActionCopy(currentState.activePhase);
  elSubLabel.textContent = sub;
  elSubLabel.style.display = sub && sub !== elStatusLabel.textContent ? 'inline' : 'none';

  const pillWins = wins.slice(0, 5);
  elWindows.innerHTML = '';
  if (pillWins.length > 1) {
    elWindows.style.display = 'flex';
    const currentId = activeWindowId ?? activeWin?.id ?? null;
    const pinnedId = currentState.pinnedWindowId ?? selectedWindowId;
    for (const w of pillWins) {
      const btn = document.createElement('button');
      btn.type = 'button';
      const isPinned = pinnedId === w.id;
      const isActive = w.id === currentId;
      btn.className = `win-pill${isActive ? ' active' : ''}${isPinned ? ' pinned' : ''}`;
      const label = (w.title || w.appId || w.id).slice(0, 16);
      btn.textContent = isPinned ? `• ${label}` : label;
      btn.title = isPinned
        ? `${w.title || w.id}${lt('pinnedHint')}`
        : `${w.title || w.id}${lt('clickToPin')}`;
      btn.addEventListener('click', () => {
        const nextPin = isPinned ? null : w.id;
        selectedWindowId = nextPin;
        void sendPinWindow(nextPin);
      });
      elWindows.appendChild(btn);
    }
  } else {
    elWindows.style.display = 'none';
  }

  elBtnTakeover.style.display = hasFrame || interactive || wins.length > 0 ? 'inline-flex' : 'none';
  if (interactive) {
    elBtnTakeover.textContent = lt('handBack');
    elBtnTakeover.title = '';
    elBtnTakeover.className = st === 'AWAITING_HUMAN' ? 'btn btn-accent' : 'btn btn-primary';
  } else {
    elBtnTakeover.textContent = lt('takeOver');
    elBtnTakeover.title = lt('takeOverTitle');
    elBtnTakeover.className = 'btn';
  }
  elBtnHandoffDone.textContent = lt('handBack');
  elBtnOpen.title = lt('openInBrowser');
  elBtnOpen.setAttribute('aria-label', lt('openInBrowser'));
  elBtnOpen.style.display = canOpenLinks && currentGrant?.httpUrl ? 'inline-flex' : 'none';

  elStage.classList.toggle('takeover', interactive);
  elStage.classList.toggle('live-watch', hasFrame && !interactive);
  elStage.classList.toggle('awaiting', st === 'AWAITING_HUMAN');

  if (st === 'AWAITING_HUMAN') {
    elHandoffBar.style.display = 'flex';
    elHandoffReason.textContent = currentState.takeoverReason?.trim() || lt('confirmNeeded');
  } else {
    elHandoffBar.style.display = 'none';
  }

  if (hasFrame) {
    launchingQuickApp = null;
    elCanvas.style.display = 'block';
    elEmpty.style.display = 'none';
    renderScreenIntent();
    syncElapsedTicker();
    renderAgentCursor(false);
  } else {
    elCanvas.style.display = 'none';
    elOverlay.style.display = 'none';
    hideScreenIntent();
    elEmpty.style.display = 'flex';
    renderHeadlessStage();
  }
}

function mergeState(next?: Partial<ViewerStateSnapshot> | null): void {
  if (!next) return;
  currentState = {
    ...currentState,
    ...next,
    windows: Array.isArray(next.windows) ? next.windows : currentState.windows,
  };
  if (Array.isArray(next.windows) && next.windows.length === 0) {
    clearCanvas();
  }
  if (next.viewer) {
    adoptGrant(next.viewer);
  }
  if (next.cursor) {
    ingestCursor(next.cursor);
  } else if (next.cursor === null && isInteractive()) {
    hideAgentCursor();
  }
  renderChrome();
}

function drawBitmap(bitmap: ImageBitmap | HTMLImageElement, w: number, h: number): void {
  if (!ctx2d || w <= 0 || h <= 0) return;
  const sizeChanged = frameWidth !== w || frameHeight !== h;
  frameWidth = w;
  frameHeight = h;
  if (elCanvas.width !== w || elCanvas.height !== h) {
    elCanvas.width = w;
    elCanvas.height = h;
  }
  ctx2d.drawImage(bitmap, 0, 0, w, h);
  if (!hasFrame) {
    hasFrame = true;
    renderChrome();
  } else if (sizeChanged) {
    renderAgentCursor(false);
  }
}

async function renderBlobFrame(blob: Blob): Promise<void> {
  if (decodingFrame) {
    pendingBlob = blob;
    return;
  }
  decodingFrame = true;
  try {
    let next: Blob | null = blob;
    while (next) {
      const current = next;
      pendingBlob = null;
      if (typeof createImageBitmap === 'function') {
        const bitmap = await createImageBitmap(current);
        drawBitmap(bitmap, bitmap.width, bitmap.height);
        bitmap.close();
      } else {
        const url = URL.createObjectURL(current);
        try {
          await new Promise<void>((resolve, reject) => {
            const img = new Image();
            img.onload = () => {
              drawBitmap(img, img.naturalWidth, img.naturalHeight);
              resolve();
            };
            img.onerror = () => reject(new Error('Image decode failed'));
            img.src = url;
          });
        } finally {
          URL.revokeObjectURL(url);
        }
      }
      next = pendingBlob;
    }
  } catch {
    // Ignore transient decode error on truncated frame
  } finally {
    decodingFrame = false;
  }
}

function base64ToBlob(b64: string, mimeType = 'image/jpeg'): Blob {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    bytes[i] = bin.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
}

function stopPolling(): void {
  if (pollTimer !== null) {
    window.clearTimeout(pollTimer);
    pollTimer = null;
  }
}

function closeWebSocket(): void {
  if (wsConnectTimer !== null) {
    window.clearTimeout(wsConnectTimer);
    wsConnectTimer = null;
  }
  if (wsReconnectTimer !== null) {
    window.clearTimeout(wsReconnectTimer);
    wsReconnectTimer = null;
  }
  if (ws) {
    try {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      ws.close();
    } catch {
      // Ignore
    }
    ws = null;
  }
}

async function refreshViewerGrant(force = false): Promise<boolean> {
  if (!canCallServerTools) return false;
  if (typeof document !== 'undefined' && document.hidden) return false;
  const now = Date.now();
  if (!force && now < grantRefreshCooldownUntil) return false;
  if (grantRefreshInFlight) return grantRefreshInFlight;
  grantRefreshInFlight = (async () => {
    try {
      let res = await app.callServerTool({
        name: 'hi0_app_control',
        arguments: { action: 'refresh_grant' },
      });
      let payload = extractFramePayload(res);
      if (!payload?.viewer?.token || !payload.viewer.wsUrl) {
        // Fallback for older Hubs that only refresh via empty-code hi0_execute({})
        res = await app.callServerTool({
          name: 'hi0_execute',
          arguments: {},
        });
        payload = extractFramePayload(res);
      }
      if (payload?.state) mergeState(payload.state);
      if (payload?.viewer?.token && payload.viewer.wsUrl) {
        grantRefreshFailures = 0;
        grantRefreshCooldownUntil = Date.now() + 2_000;
        setHubOffline(false);
        adoptGrant(payload.viewer);
        return true;
      }
    } catch {
      // Back off gently when host or Hub is restarting
    }
    grantRefreshFailures = Math.min(grantRefreshFailures + 1, 4);
    const backoffMs = Math.min(15_000, 2_000 * Math.pow(2, grantRefreshFailures - 1));
    grantRefreshCooldownUntil = Date.now() + backoffMs;
    if (embedState !== 'ready' && !hasFrame) {
      setHubOffline(true);
    }
    return false;
  })().finally(() => {
    grantRefreshInFlight = null;
  });
  return grantRefreshInFlight;
}

function startPollingFallback(): void {
  if (!canCallServerTools) return;
  transportMode = 'poll';
  stopPolling();
  const schedule = (delayMs: number) => {
    stopPolling();
    if (typeof document !== 'undefined' && document.hidden) return;
    pollTimer = window.setTimeout(() => {
      void pollOnce();
    }, delayMs);
  };
  const pollOnce = async () => {
    if (transportMode !== 'poll' || pollInFlight) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    pollInFlight = true;
    let changed = false;
    try {
      if (!currentGrant?.token) {
        const refreshed = await refreshViewerGrant();
        if (refreshed || transportMode !== 'poll') return;
        return;
      }
      const res = await app.callServerTool({
        name: 'hi0_app_frame',
        arguments: {
          sinceSeq: lastCommitSeq,
          quality: 90,
          theme: currentTheme,
          viewerToken: currentGrant.token,
          ...(selectedWindowId ? { windowId: selectedWindowId } : {}),
        },
      });
      const resObj = res as { isError?: boolean } | null | undefined;
      const payload = extractFramePayload(res);
      const errText =
        payload && typeof (payload as { error?: unknown }).error === 'string'
          ? String((payload as { error?: unknown }).error)
          : '';
      if (resObj?.isError || /INVALID_VIEWER_TOKEN/i.test(errText)) {
        const refreshed = await refreshViewerGrant();
        if (refreshed || transportMode !== 'poll') return;
        return;
      }
      if (payload) {
        if (payload.viewer) adoptGrant(payload.viewer);
        if (payload.state) mergeState(payload.state);
        if (typeof payload.commitSeq === 'number') {
          if (payload.commitSeq !== lastCommitSeq) changed = true;
          lastCommitSeq = payload.commitSeq;
        }
        if (payload.hasWindow === false) {
          clearCanvas();
          renderChrome();
        } else {
          if (typeof payload.offsetX === 'number') frameOffsetX = payload.offsetX;
          if (typeof payload.offsetY === 'number') frameOffsetY = payload.offsetY;
          if (typeof payload.windowId === 'string') activeWindowId = payload.windowId;
          if (typeof payload.dataBase64 === 'string' && payload.dataBase64.length > 0) {
            await renderBlobFrame(
              base64ToBlob(payload.dataBase64, payload.mimeType || 'image/jpeg'),
            );
            renderChrome();
          }
        }
      }
    } catch {
      // Keep retrying gently
    } finally {
      pollInFlight = false;
      if (transportMode === 'poll') {
        schedule(
          changed || isInteractive() || currentState.liveActivity?.status === 'running' ? 420 : 1500,
        );
      }
    }
  };
  void pollOnce();
}

function connectWebSocket(grant: ViewerGrantMeta): void {
  if (!grant.wsUrl || !grant.token) {
    startPollingFallback();
    return;
  }
  closeWebSocket();
  stopPolling();

  const sep = grant.wsUrl.includes('?') ? '&' : '?';
  const targetUrl = `${grant.wsUrl}${sep}token=${encodeURIComponent(grant.token)}`;
  let opened = false;
  try {
    const socket = new WebSocket(targetUrl);
    socket.binaryType = 'blob';
    ws = socket;

    wsConnectTimer = window.setTimeout(() => {
      if (!opened) {
        closeWebSocket();
        startPollingFallback();
      }
    }, 2500);

    socket.onopen = () => {
      opened = true;
      transportMode = 'ws';
      if (wsConnectTimer !== null) {
        window.clearTimeout(wsConnectTimer);
        wsConnectTimer = null;
      }
      socket.send(JSON.stringify({ type: 'theme', theme: currentTheme }));
      renderChrome();
    };

    socket.onmessage = (event) => {
      if (event.data instanceof Blob) {
        void renderBlobFrame(event.data);
        return;
      }
      if (typeof event.data === 'string') {
        try {
          const msg = JSON.parse(event.data) as {
            type?: string;
            state?: ViewerStateSnapshot;
            cursor?: AgentCursorPayload;
            commitSeq?: number;
            offsetX?: number;
            offsetY?: number;
            windowId?: string | null;
          };
          if (msg.type === 'state' && msg.state) {
            mergeState(msg.state);
          } else if (msg.type === 'cursor' && msg.cursor) {
            ingestCursor(msg.cursor);
          } else if (msg.type === 'frame_meta') {
            if (typeof msg.commitSeq === 'number') lastCommitSeq = msg.commitSeq;
            if (typeof msg.offsetX === 'number') frameOffsetX = msg.offsetX;
            if (typeof msg.offsetY === 'number') frameOffsetY = msg.offsetY;
            if (typeof msg.windowId === 'string') {
              activeWindowId = msg.windowId;
              renderChrome();
            } else {
              renderAgentCursor(false);
            }
          } else if (msg.type === 'no_window') {
            clearCanvas();
            renderChrome();
          }
        } catch {
          // Ignore malformed message
        }
      }
    };

    socket.onerror = () => {
      // Let onclose handle unified reconnect / grant refresh cleanly
    };

    socket.onclose = () => {
      if (ws !== socket) return;
      ws = null;
      if (wsConnectTimer !== null) {
        window.clearTimeout(wsConnectTimer);
        wsConnectTimer = null;
      }
      transportMode = 'idle';
      if (typeof document !== 'undefined' && document.hidden) {
        return;
      }
      if (!opened) {
        // Stale token after Hub restart -> request a fresh scoped grant before degrading to poll
        void refreshViewerGrant().then((refreshed) => {
          if (!refreshed && transportMode === 'idle') {
            startPollingFallback();
          }
        });
        return;
      }
      wsReconnectTimer = window.setTimeout(() => {
        wsReconnectTimer = null;
        if (typeof document !== 'undefined' && document.hidden) return;
        if (currentGrant?.wsUrl && currentGrant?.token) {
          connectWebSocket(currentGrant);
        } else {
          void refreshViewerGrant().then((refreshed) => {
            if (!refreshed && transportMode === 'idle') startPollingFallback();
          });
        }
      }, 1200);
    };
  } catch {
    startPollingFallback();
  }
}

function adoptGrant(grant: ViewerGrantMeta | null | undefined): void {
  if (!grant) return;
  setHubOffline(false);
  const changed =
    grant.wsUrl !== currentGrant?.wsUrl ||
    grant.token !== currentGrant?.token ||
    grant.httpUrl !== currentGrant?.httpUrl;
  currentGrant = { ...currentGrant, ...grant };
  if (typeof grant.controlState === 'string' || typeof grant.epoch === 'number') {
    currentState = {
      ...currentState,
      ...(typeof grant.controlState === 'string' ? { controlState: grant.controlState } : {}),
      ...(typeof grant.epoch === 'number' ? { epoch: grant.epoch } : {}),
    };
  }
  renderChrome();
  if (mountEmbeddedSpaceConsole(currentGrant, changed)) {
    return;
  }
  const wsAlive = Boolean(ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING));
  if (currentGrant.wsUrl && currentGrant.token && (changed || !wsAlive)) {
    connectWebSocket(currentGrant);
  }
}

function extractFramePayload(result: unknown): FrameToolPayload | null {
  if (!result || typeof result !== 'object') return null;
  const obj = result as Record<string, unknown>;
  const meta = obj._meta as Record<string, unknown> | undefined;
  const metaViewer = meta?.['hi0/viewer'] as ViewerGrantMeta | undefined;
  const sc = obj.structuredContent as FrameToolPayload | undefined;
  if (sc && typeof sc === 'object') {
    return { ...sc, ...(metaViewer ? { viewer: metaViewer } : {}) };
  }
  const content = Array.isArray(obj.content) ? obj.content : [];
  for (const part of content) {
    if (part && typeof part === 'object' && (part as Record<string, unknown>).type === 'text') {
      const text = (part as Record<string, unknown>).text;
      if (typeof text === 'string') {
        try {
          const parsed = JSON.parse(text) as FrameToolPayload;
          if (parsed && typeof parsed === 'object') {
            return { ...parsed, ...(metaViewer ? { viewer: metaViewer } : {}) };
          }
        } catch {
          // Non-JSON text
        }
      }
    }
  }
  return metaViewer ? { viewer: metaViewer } : null;
}

function handleToolResult(result: unknown): void {
  if (!result || typeof result !== 'object') return;
  const obj = result as Record<string, unknown>;
  const meta = obj._meta as Record<string, unknown> | undefined;
  const viewerMeta = meta?.['hi0/viewer'] as ViewerGrantMeta | undefined;
  if (viewerMeta) {
    adoptGrant(viewerMeta);
  }
  const sc = obj.structuredContent as Record<string, unknown> | undefined;
  if (sc && typeof sc === 'object' && typeof sc.controlState === 'string') {
    mergeState(sc as Partial<ViewerStateSnapshot>);
  }
}

async function sendPinWindow(windowId: string | null): Promise<void> {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'pin_window', windowId }));
    return;
  }
  if (windowId) {
    await sendControlAction('focus_window', windowId);
  } else {
    currentState = { ...currentState, pinnedWindowId: null };
    renderChrome();
  }
}

async function sendControlAction(
  action: 'takeover' | 'handback' | 'focus_window',
  windowId?: string,
): Promise<void> {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: action, ...(windowId ? { windowId } : {}) }));
    if (action === 'takeover') {
      focusImeSink();
    }
    return;
  }
  if (!canCallServerTools) return;
  try {
    const res = await app.callServerTool({
      name: 'hi0_app_control',
      arguments: {
        action,
        ...(windowId ? { windowId } : {}),
        ...(currentGrant?.token ? { viewerToken: currentGrant.token } : {}),
      },
    });
    const payload = extractFramePayload(res);
    if (payload?.viewer) adoptGrant(payload.viewer);
    if (payload?.state) mergeState(payload.state);
    if (action === 'takeover') {
      focusImeSink();
    }
  } catch {
    // Ignore transient failure
  }
}

async function sendInputEvent(input: Record<string, unknown>): Promise<void> {
  if (!isInteractive()) return;
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'input', ...input }));
    return;
  }
  if (!canCallServerTools) return;
  try {
    await app.callServerTool({
      name: 'hi0_app_input',
      arguments: {
        ...input,
        ...(currentGrant?.token ? { viewerToken: currentGrant.token } : {}),
      },
    });
  } catch {
    // Ignore transient failure
  }
}

function mapClientToDesktopCoords(clientX: number, clientY: number): { x: number; y: number } | null {
  const rect = elCanvas.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0 || frameWidth <= 0 || frameHeight <= 0) return null;
  const scale = Math.min(rect.width / frameWidth, rect.height / frameHeight);
  const drawW = frameWidth * scale;
  const drawH = frameHeight * scale;
  const offsetX = rect.left + (rect.width - drawW) / 2;
  const offsetY = rect.top + (rect.height - drawH) / 2;
  const rx = (clientX - offsetX) / drawW;
  const ry = (clientY - offsetY) / drawH;
  if (rx < 0 || rx > 1 || ry < 0 || ry > 1) return null;
  return {
    x: Math.round(frameOffsetX + rx * frameWidth),
    y: Math.round(frameOffsetY + ry * frameHeight),
  };
}

function focusImeSink(): void {
  try {
    elImeSink.focus({ preventScroll: true });
  } catch {
    // Ignore
  }
}

// Direct 0ms Click-to-Takeover: clicking anywhere on the live window engages takeover
// and immediately forwards that first pointer press on the serialized WS / RPC queue!
let takeoverInFlight: Promise<void> | null = null;

async function ensureInteractiveOnFirstClick(): Promise<void> {
  if (isInteractive()) return;
  hideAgentCursor();
  currentState = { ...currentState, controlState: 'HUMAN_TAKEOVER', locked: true };
  renderChrome();
  focusImeSink();
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'takeover' }));
    return;
  }
  if (!takeoverInFlight) {
    takeoverInFlight = sendControlAction('takeover').finally(() => {
      takeoverInFlight = null;
    });
  }
  await takeoverInFlight;
}

async function sendQuickLaunchApp(appId: string): Promise<void> {
  if (!appId || launchingQuickApp) return;
  launchingQuickApp = appId;
  renderChrome();
  const clearTimer = window.setTimeout(() => {
    if (launchingQuickApp === appId) {
      launchingQuickApp = null;
      renderChrome();
    }
  }, 6000);
  try {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'launch_app', appId }));
      return;
    }
    if (!canCallServerTools) return;
    const res = await app.callServerTool({
      name: 'hi0_app_control',
      arguments: {
        action: 'launch_app',
        appId,
        ...(currentGrant?.token ? { viewerToken: currentGrant.token } : {}),
      },
    });
    const payload = extractFramePayload(res);
    if (payload?.viewer) adoptGrant(payload.viewer);
    if (payload?.state) mergeState(payload.state);
  } catch {
    window.clearTimeout(clearTimer);
    launchingQuickApp = null;
    renderChrome();
  }
}

elBtnTakeover.addEventListener('click', () => {
  void sendControlAction(isInteractive() ? 'handback' : 'takeover');
});

for (const btn of elQuickButtons) {
  btn.addEventListener('click', () => {
    const appId = btn.dataset.quickApp;
    if (appId) void sendQuickLaunchApp(appId);
  });
}

elBtnHandoffDone.addEventListener('click', () => {
  void sendControlAction('handback');
});

elBtnOpen.addEventListener('click', () => {
  if (currentGrant?.httpUrl) {
    void app.openLink({ url: currentGrant.httpUrl });
  }
});

elCanvas.addEventListener('pointerdown', (e) => {
  const pt = mapClientToDesktopCoords(e.clientX, e.clientY);
  if (!pt) return;
  e.preventDefault();
  focusImeSink();
  const wasInteractive = isInteractive();
  pointerDown = true;

  const dispatchPress = async () => {
    if (!wasInteractive) {
      await ensureInteractiveOnFirstClick();
    }
    if (e.button === 2) {
      await sendInputEvent({ kind: 'right_click', x: pt.x, y: pt.y });
      pointerDown = false;
      return;
    }
    await sendInputEvent({ kind: 'mouse_down', x: pt.x, y: pt.y });
  };
  void dispatchPress();
});

elCanvas.addEventListener('pointermove', (e) => {
  if (!isInteractive() || !pointerDown) return;
  const now = performance.now();
  if (now - lastMoveSentAt < 28) return;
  const pt = mapClientToDesktopCoords(e.clientX, e.clientY);
  if (!pt) return;
  lastMoveSentAt = now;
  void sendInputEvent({ kind: 'move', x: pt.x, y: pt.y });
});

window.addEventListener('pointerup', (e) => {
  if (!pointerDown) return;
  pointerDown = false;
  const pt = mapClientToDesktopCoords(e.clientX, e.clientY);
  if (!pt) return;
  const dispatchRelease = async () => {
    if (takeoverInFlight) await takeoverInFlight;
    if (!isInteractive()) return;
    await sendInputEvent({ kind: 'mouse_up', x: pt.x, y: pt.y });
  };
  void dispatchRelease();
});

elCanvas.addEventListener('dblclick', (e) => {
  if (!isInteractive()) return;
  const pt = mapClientToDesktopCoords(e.clientX, e.clientY);
  if (!pt) return;
  e.preventDefault();
  void sendInputEvent({ kind: 'double_click', x: pt.x, y: pt.y });
});

elCanvas.addEventListener('contextmenu', (e) => {
  if (hasFrame) e.preventDefault();
});

elCanvas.addEventListener(
  'wheel',
  (e) => {
    if (!isInteractive()) return;
    const pt = mapClientToDesktopCoords(e.clientX, e.clientY);
    if (!pt) return;
    e.preventDefault();
    void sendInputEvent({
      kind: 'scroll',
      x: pt.x,
      y: pt.y,
      deltaX: Math.round(e.deltaX),
      deltaY: Math.round(e.deltaY),
    });
  },
  { passive: false },
);

if (typeof ResizeObserver === 'function') {
  const stageObserver = new ResizeObserver(() => {
    if (hasFrame && activeCursor && !isInteractive()) {
      renderAgentCursor(false);
    }
  });
  stageObserver.observe(elStage);
}

const SPECIAL_KEYS = new Set([
  'Enter',
  'Backspace',
  'Tab',
  'Escape',
  'Delete',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
]);

elImeSink.addEventListener('compositionstart', () => {
  imeComposing = true;
});

elImeSink.addEventListener('compositionend', () => {
  imeComposing = false;
  const text = elImeSink.value;
  elImeSink.value = '';
  if (text && isInteractive()) {
    void sendInputEvent({ kind: 'type', text });
  }
});

elImeSink.addEventListener('input', () => {
  if (imeComposing) return;
  const text = elImeSink.value;
  elImeSink.value = '';
  if (text && isInteractive()) {
    void sendInputEvent({ kind: 'type', text });
  }
});

elImeSink.addEventListener('keydown', (e) => {
  if (!isInteractive() || imeComposing) return;
  const mods: string[] = [];
  if (e.ctrlKey || e.metaKey) mods.push('ctrl');
  if (e.altKey) mods.push('alt');
  if (e.shiftKey && (mods.length > 0 || SPECIAL_KEYS.has(e.key))) mods.push('shift');

  if (SPECIAL_KEYS.has(e.key) || (mods.length > 0 && e.key.length === 1)) {
    e.preventDefault();
    const combo = [...mods, e.key.length === 1 ? e.key.toLowerCase() : e.key].join('+');
    void sendInputEvent({ kind: 'key', key: combo });
  }
});

app.ontoolinput = () => {
  renderChrome();
};

app.ontoolresult = (result) => {
  handleToolResult(result);
};

app.onhostcontextchanged = (ctx) => {
  applyHostContext(ctx);
};

async function bootstrap(): Promise<void> {
  renderChrome();
  try {
    await app.connect();
    applyHostContext(app.getHostContext());
    const caps = app.getHostCapabilities();
    canCallServerTools = Boolean(caps?.serverTools !== undefined);
    canOpenLinks = Boolean(caps?.openLinks !== undefined);
    renderChrome();

    window.setTimeout(async () => {
      if (embedState === 'ready' || embedState === 'loading') return;
      if (transportMode !== 'idle' || !canCallServerTools) return;
      if (currentGrant?.httpUrl && currentGrant?.token && mountEmbeddedSpaceConsole(currentGrant)) {
        return;
      }
      if (currentGrant?.wsUrl && currentGrant?.token) {
        connectWebSocket(currentGrant);
        return;
      }
      const refreshed = await refreshViewerGrant(true);
      if (!refreshed && embedState !== 'ready' && embedState !== 'loading' && transportMode === 'idle') {
        setHubOffline(true);
      }
    }, 120);
  } catch {
    renderChrome();
  }
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      stopPolling();
      stopHubOfflineRetry();
      return;
    }
    if (hubOffline) {
      void refreshViewerGrant(true).then((ok) => {
        if (!ok && hubOffline) scheduleHubOfflineRetry();
      });
      return;
    }
    if (embedState === 'ready' || embedState === 'loading') {
      postHostContextToConsole();
      return;
    }
    if (currentGrant?.httpUrl && currentGrant?.token && mountEmbeddedSpaceConsole(currentGrant, true)) {
      return;
    }
    const wsAlive = Boolean(ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING));
    if (!wsAlive) {
      if (currentGrant?.wsUrl && currentGrant?.token) {
        connectWebSocket(currentGrant);
      } else {
        void refreshViewerGrant(true);
      }
    }
  });
}

void bootstrap();
