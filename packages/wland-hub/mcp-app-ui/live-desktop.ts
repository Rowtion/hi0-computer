import {
  McpAppClient,
  applyDocumentTheme,
  applyHostStyleVariables,
  type McpUiHostContext,
} from './mcp-app-client.js';

interface ViewerGrantMeta {
  httpUrl?: string;
  embedUrl?: string;
  token?: string;
  expiresAt?: number;
  canControl?: boolean;
  controlState?: string;
  epoch?: number;
}

const elShell = document.getElementById('live-shell') as HTMLDivElement;
const elConsoleFrame = document.getElementById('console-frame') as HTMLIFrameElement;
const elStatusLabel = document.getElementById('status-label') as HTMLSpanElement;
const elStatusHint = document.getElementById('status-hint') as HTMLParagraphElement;
const elRetryBtn = document.getElementById('btn-retry') as HTMLButtonElement;

const app = new McpAppClient(
  { name: 'Hi0 Computer', version: '0.4.0' },
  { availableDisplayModes: ['inline', 'fullscreen'] },
);

let currentGrant: ViewerGrantMeta | null = null;
let embedState: 'idle' | 'loading' | 'ready' | 'offline' = 'idle';
let embeddedOrigin = '';
let embeddedToken = '';
let loadTimer: number | null = null;
let retryTimer: number | null = null;
let refreshInFlight: Promise<boolean> | null = null;
let canCallServerTools = true;
let canOpenLinks = false;
let hostLocale = '';
let currentTheme: 'dark' | 'light' =
  typeof window !== 'undefined' &&
  window.matchMedia &&
  window.matchMedia('(prefers-color-scheme: light)').matches
    ? 'light'
    : 'dark';
let hostThemeDriven = false;

document.documentElement.dataset.theme = currentTheme;
document.documentElement.dataset.hi0Theme = currentTheme;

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

const I18N = {
  'zh-Hans': {
    connecting: '正在连接 Hi0 Computer…',
    connectingHint: '正在加载实时桌面控制台',
    offline: 'Hi0 Computer 未启动',
    offlineHint: '请启动桌面端的 Hi0 Computer 应用，或点击重试重新连接。',
    retry: '重试',
  },
  en: {
    connecting: 'Connecting to Hi0 Computer…',
    connectingHint: 'Loading live desktop console',
    offline: 'Hi0 Computer is not running',
    offlineHint: 'Launch Hi0 Computer on your desktop or click Retry to reconnect.',
    retry: 'Retry',
  },
} as const;

function t(key: keyof (typeof I18N)['en']): string {
  return I18N[resolveUiLocale()][key];
}

function renderStatus(offline: boolean): void {
  elStatusLabel.textContent = offline ? t('offline') : t('connecting');
  elStatusHint.textContent = offline ? t('offlineHint') : t('connectingHint');
  elRetryBtn.textContent = t('retry');
  elRetryBtn.hidden = !offline;
  elShell.classList.toggle('is-offline', offline);
}

function clearTimers(): void {
  if (loadTimer !== null) {
    window.clearTimeout(loadTimer);
    loadTimer = null;
  }
  if (retryTimer !== null) {
    window.clearTimeout(retryTimer);
    retryTimer = null;
  }
}

function postHostContextToConsole(): void {
  if (embedState !== 'ready' || !elConsoleFrame.contentWindow || !embeddedOrigin) return;
  try {
    elConsoleFrame.contentWindow.postMessage(
      {
        type: 'hi0-mcp-host-context',
        locale: resolveUiLocale(),
        ...(embeddedToken ? { viewerToken: embeddedToken } : {}),
      },
      embeddedOrigin,
    );
  } catch {
    // Ignore cross-origin postMessage errors while frame is navigating
  }
}

function scheduleOfflineRetry(): void {
  if (retryTimer !== null || embedState !== 'offline' || document.hidden) return;
  retryTimer = window.setTimeout(() => {
    retryTimer = null;
    if (embedState !== 'offline' || document.hidden) return;
    void refreshViewerGrant().then((ok) => {
      if (!ok && embedState === 'offline') scheduleOfflineRetry();
    });
  }, 2_500);
}

function setOffline(): void {
  clearTimers();
  embedState = 'offline';
  embeddedOrigin = '';
  embeddedToken = '';
  elShell.classList.remove('is-ready');
  elConsoleFrame.removeAttribute('src');
  renderStatus(true);
  scheduleOfflineRetry();
}

function mountConsoleIframe(grant: ViewerGrantMeta): boolean {
  if (!grant.httpUrl || !grant.token) return false;
  const cleanHttp = grant.httpUrl.replace(/\/+$/, '');
  if (embedState === 'ready' && embeddedOrigin === cleanHttp) {
    if (embeddedToken !== grant.token) {
      embeddedToken = grant.token;
    }
    postHostContextToConsole();
    return true;
  }
  if (embedState === 'loading' && embeddedOrigin === cleanHttp && embeddedToken === grant.token) {
    return true;
  }

  clearTimers();
  embeddedOrigin = cleanHttp;
  embeddedToken = grant.token;
  embedState = 'loading';
  elShell.classList.remove('is-ready');
  renderStatus(false);

  const params = new URLSearchParams({
    embed: '1',
    mcp: '1',
    token: grant.token,
    locale: resolveUiLocale(),
  });
  elConsoleFrame.src = `${cleanHttp}/embed-desktop?${params.toString()}`;

  loadTimer = window.setTimeout(() => {
    loadTimer = null;
    if (embedState === 'ready') return;
    if (document.hidden) {
      embedState = 'idle';
      embeddedOrigin = '';
      embeddedToken = '';
      return;
    }
    setOffline();
  }, 8_000);
  return true;
}

function adoptGrant(meta: ViewerGrantMeta | undefined): boolean {
  if (!meta || typeof meta !== 'object') return false;
  const next: ViewerGrantMeta = {
    httpUrl: meta.httpUrl ?? currentGrant?.httpUrl,
    embedUrl: meta.embedUrl ?? currentGrant?.embedUrl,
    token: meta.token ?? currentGrant?.token,
    expiresAt: meta.expiresAt ?? currentGrant?.expiresAt,
    canControl: meta.canControl ?? currentGrant?.canControl,
    controlState: meta.controlState ?? currentGrant?.controlState,
    epoch: meta.epoch ?? currentGrant?.epoch,
  };
  if (!next.httpUrl || !next.token) return false;
  currentGrant = next;
  return mountConsoleIframe(next);
}

async function refreshViewerGrant(): Promise<boolean> {
  if (refreshInFlight) return refreshInFlight;
  if (!canCallServerTools) {
    return currentGrant ? mountConsoleIframe(currentGrant) : false;
  }
  refreshInFlight = (async () => {
    try {
      const res = await app.callServerTool({
        name: 'hi0_execute',
        arguments: {},
      });
      const obj = res as { _meta?: Record<string, unknown> } | null;
      const viewerMeta = obj?._meta?.['hi0/viewer'] as ViewerGrantMeta | undefined;
      return adoptGrant(viewerMeta);
    } catch {
      return false;
    } finally {
      refreshInFlight = null;
    }
  })();
  return refreshInFlight;
}

function applyHostContext(ctx: McpUiHostContext | undefined): void {
  if (!ctx) return;
  if (ctx.theme === 'dark' || ctx.theme === 'light') {
    hostThemeDriven = true;
    currentTheme = ctx.theme;
    document.documentElement.dataset.theme = ctx.theme;
    document.documentElement.dataset.hi0Theme = ctx.theme;
    applyDocumentTheme(ctx.theme);
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
  if (typeof ctx.locale === 'string' && ctx.locale.trim()) {
    hostLocale = ctx.locale.trim();
  }
  renderStatus(embedState === 'offline');
  postHostContextToConsole();
}

window.addEventListener('message', (ev: MessageEvent) => {
  if (ev.source !== elConsoleFrame.contentWindow) return;
  if (embeddedOrigin && ev.origin !== embeddedOrigin) return;
  const msg = ev.data as { type?: unknown; url?: unknown; offline?: unknown } | null;
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'hi0-mcp-console-ready') {
    clearTimers();
    embedState = 'ready';
    elShell.classList.remove('is-offline');
    elShell.classList.add('is-ready');
    postHostContextToConsole();
    return;
  }
  if (msg.type === 'hi0-mcp-hub-offline') {
    if (msg.offline) {
      setOffline();
    } else if (currentGrant) {
      mountConsoleIframe(currentGrant);
    }
    return;
  }
  if (msg.type === 'hi0-mcp-console-reload') {
    embedState = 'idle';
    embeddedOrigin = '';
    embeddedToken = '';
    elShell.classList.remove('is-ready');
    void refreshViewerGrant().then((ok) => {
      if (!ok && currentGrant) mountConsoleIframe(currentGrant);
    });
    return;
  }
  if (msg.type === 'hi0-mcp-token-expired') {
    void refreshViewerGrant();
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

if (typeof window !== 'undefined' && window.matchMedia) {
  const mql = window.matchMedia('(prefers-color-scheme: light)');
  mql.addEventListener('change', (ev) => {
    if (hostThemeDriven) return;
    currentTheme = ev.matches ? 'light' : 'dark';
    document.documentElement.dataset.theme = currentTheme;
    document.documentElement.dataset.hi0Theme = currentTheme;
    postHostContextToConsole();
  });
}

elRetryBtn.addEventListener('click', () => {
  clearTimers();
  embedState = 'idle';
  embeddedOrigin = '';
  embeddedToken = '';
  renderStatus(false);
  void refreshViewerGrant().then((ok) => {
    if (!ok) {
      if (currentGrant && mountConsoleIframe(currentGrant)) return;
      setOffline();
    }
  });
});

app.ontoolresult = (result) => {
  if (!result || typeof result !== 'object') return;
  const meta = (result as { _meta?: Record<string, unknown> })._meta;
  const viewerMeta = meta?.['hi0/viewer'] as ViewerGrantMeta | undefined;
  if (viewerMeta) {
    adoptGrant(viewerMeta);
  }
};

app.onhostcontextchanged = (ctx) => {
  applyHostContext(ctx);
};

const onSurfaceWake = () => {
  if (document.hidden) {
    clearTimers();
    return;
  }
  if (embedState === 'ready') {
    postHostContextToConsole();
  } else if (embedState === 'offline') {
    void refreshViewerGrant().then((ok) => {
      if (!ok && embedState === 'offline') scheduleOfflineRetry();
    });
  } else if (currentGrant) {
    mountConsoleIframe(currentGrant);
  }
};

document.addEventListener('visibilitychange', onSurfaceWake);
window.addEventListener('focus', onSurfaceWake);

function isEmbedActive(): boolean {
  return embedState === 'ready' || embedState === 'loading';
}

async function bootstrap(): Promise<void> {
  renderStatus(false);
  try {
    await app.connect();
    applyHostContext(app.getHostContext());
    const caps = app.getHostCapabilities();
    canCallServerTools = Boolean(caps?.serverTools !== undefined);
    canOpenLinks = Boolean(caps?.openLinks !== undefined);

    window.setTimeout(async () => {
      if (isEmbedActive()) return;
      if (currentGrant && mountConsoleIframe(currentGrant)) return;
      const ok = await refreshViewerGrant();
      if (!ok && !isEmbedActive()) {
        setOffline();
      }
    }, 120);
  } catch {
    renderStatus(true);
  }
}

void bootstrap();
