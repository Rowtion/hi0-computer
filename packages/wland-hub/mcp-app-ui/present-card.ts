import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
  type McpUiHostContext,
} from '@modelcontextprotocol/ext-apps';
import {
  callPresentProxyRpc,
  postBridgeCommand,
  postBridgeInit,
  renderFallbackSnapshot,
  setStudioHostLocale,
  st,
  wireStudioIframeBridge,
  type ActiveStudioPayload,
  type PresentAppMeta,
  type StudioHistoryState,
} from './studio-bridge.js';

const elShell = document.getElementById('present-shell') as HTMLDivElement;
const elDot = document.getElementById('p-dot') as HTMLSpanElement;
const elTitle = document.getElementById('p-title') as HTMLDivElement;
const elSub = document.getElementById('p-sub') as HTMLSpanElement;
const elHistoryGroup = document.getElementById('p-history-group') as HTMLDivElement;
const elBtnUndo = document.getElementById('p-btn-undo') as HTMLButtonElement;
const elBtnRedo = document.getElementById('p-btn-redo') as HTMLButtonElement;
const elBtnFiles = document.getElementById('p-btn-files') as HTMLButtonElement;
const elBtnReopen = document.getElementById('p-btn-reopen') as HTMLButtonElement;
const elBtnOpen = document.getElementById('p-btn-open') as HTMLButtonElement;
const elBtnClose = document.getElementById('p-btn-close') as HTMLButtonElement;
const elBody = document.getElementById('p-body') as HTMLDivElement;
const elFrame = document.getElementById('p-frame') as HTMLIFrameElement;
const elFallback = document.getElementById('p-fallback') as HTMLDivElement;

const app = new App(
  { name: 'Hi0 Studio', version: '0.3.0' },
  { availableDisplayModes: ['inline', 'fullscreen'] },
);

let currentDisplayMode: 'inline' | 'fullscreen' | 'pip' = 'inline';

let currentStudio: ActiveStudioPayload | null = null;
let studioOnline = false;
let viewportAsleep = false;
let userClosed = false;
let wakingStudio = false;
let sleepTimer: number | null = null;
let offlineReason = '';
let loadedUrl = '';
let lastExportedPath = '';
let historyState: StudioHistoryState = { supported: false, canUndo: false, canRedo: false };
let toastText = '';
let toastTimer: number | null = null;
let currentTheme: 'dark' | 'light' =
  typeof window !== 'undefined' &&
  window.matchMedia &&
  window.matchMedia('(prefers-color-scheme: light)').matches
    ? 'light'
    : 'dark';
let hostThemeDriven = false;
document.documentElement.dataset.theme = currentTheme;
document.documentElement.dataset.hi0Theme = currentTheme;
let appConnected = false;

if (typeof window !== 'undefined' && window.matchMedia) {
  const mq = window.matchMedia('(prefers-color-scheme: light)');
  mq.addEventListener?.('change', (ev) => {
    if (hostThemeDriven) return;
    currentTheme = ev.matches ? 'light' : 'dark';
    document.documentElement.dataset.theme = currentTheme;
    document.documentElement.dataset.hi0Theme = currentTheme;
    postBridgeInit(elFrame, currentTheme, currentStudio?.files, currentStudio?.frameUrl);
  });
}

const VIEWPORT_SLEEP_DELAY_MS = 15_000;

function withInitialThemeParam(rawUrl: string, theme: 'dark' | 'light'): string {
  const sep = rawUrl.includes('?') ? '&' : '?';
  return `${rawUrl}${sep}__hi0_theme=${theme}`;
}
let canCallServerTools = true;
let hydratingId = '';
let canOpenLinks = false;
let canUpdateModelContext = false;
let canSendMessage = false;

function showToast(msg: string): void {
  toastText = msg;
  render();
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toastTimer = null;
    toastText = '';
    render();
  }, 3200);
}

function applyHostContext(hostCtx: McpUiHostContext | undefined): void {
  if (!hostCtx) return;
  if (typeof hostCtx.locale === 'string' && hostCtx.locale.trim()) {
    setStudioHostLocale(hostCtx.locale);
  }
  if (hostCtx.theme) {
    hostThemeDriven = true;
    applyDocumentTheme(hostCtx.theme);
    currentTheme = hostCtx.theme === 'light' ? 'light' : 'dark';
    document.documentElement.dataset.theme = currentTheme;
    document.documentElement.dataset.hi0Theme = currentTheme;
    postBridgeInit(elFrame, currentTheme, currentStudio?.files, currentStudio?.frameUrl);
  }
  if (hostCtx.displayMode) {
    currentDisplayMode = hostCtx.displayMode;
    document.documentElement.dataset.displayMode = hostCtx.displayMode;
  }
  if (hostCtx.styles?.variables) {
    applyHostStyleVariables(hostCtx.styles.variables);
  }
  render();
}

function revealDeliverableInFinder(explicitPath?: string): void {
  const s = currentStudio;
  const targetPath = explicitPath || lastExportedPath || s?.files?.[0]?.path || '';
  if (!s?.token || !targetPath) return;
  void callPresentProxyRpc({
    httpUrl: s.httpUrl,
    token: s.token,
    kind: 'reveal',
    payload: { path: targetPath },
    app,
    canCallServerTools,
  }).then((r) => {
    if (!r.ok) showToast(r.error || st('revealFailed'));
  });
}

function isStaleTokenFailure(res: { ok: boolean; status?: number; error?: string }): boolean {
  if (res.ok) return false;
  return res.status === 403 || /INVALID_PRESENT_TOKEN|expired|revoked/i.test(res.error ?? '');
}

function formatUserFacingOfflineReason(raw: string | undefined, fallback: string): string {
  if (!raw || /INVALID_PRESENT_TOKEN|Scoped present token/i.test(raw)) {
    return fallback;
  }
  return raw;
}

async function probeStudio(studio: ActiveStudioPayload): Promise<void> {
  if (!studio.hasApp || !studio.frameUrl || !studio.token) {
    studioOnline = false;
    offlineReason = '';
    render();
    return;
  }
  const id = studio.id;
  let res = await callPresentProxyRpc({
    httpUrl: studio.httpUrl,
    token: studio.token,
    kind: 'health',
    app,
    canCallServerTools,
  });
  if (currentStudio?.id !== id) return;
  if (!res.ok && isStaleTokenFailure(res) && id && appConnected && canCallServerTools) {
    const rehydrated = await hydrateStudio(id, { skipProbe: true });
    if (currentStudio?.id !== id) return;
    if (rehydrated && currentStudio?.token) {
      res = await callPresentProxyRpc({
        httpUrl: currentStudio.httpUrl,
        token: currentStudio.token,
        kind: 'health',
        app,
        canCallServerTools,
      });
      if (currentStudio?.id !== id) return;
    }
  }
  studioOnline = res.ok;
  offlineReason = res.ok
    ? ''
    : formatUserFacingOfflineReason(res.error, st('pausedClickReopen'));
  render();
}

async function closeStudioManually(): Promise<void> {
  const s = currentStudio;
  if (!s || !s.hasApp) return;
  cancelViewportSleep();
  userClosed = true;
  viewportAsleep = false;
  studioOnline = false;
  historyState = { supported: false, canUndo: false, canRedo: false };
  loadedUrl = '';
  elFrame.src = 'about:blank';
  offlineReason = st('closedBackendStopped');
  render();
  if (s.token) {
    await callPresentProxyRpc({
      httpUrl: s.httpUrl,
      token: s.token,
      kind: 'sleep',
      app,
      canCallServerTools,
    });
  }
}

async function wakeOrResumeStudio(): Promise<void> {
  const s = currentStudio;
  if (!s || !s.hasApp || wakingStudio) return;
  if (viewportAsleep && studioOnline && !userClosed && s.frameUrl) {
    viewportAsleep = false;
    loadedUrl = '';
    render();
    return;
  }
  if (!s.token && s.id && appConnected && canCallServerTools) {
    await hydrateStudio(s.id, { skipProbe: true });
  }
  if (!currentStudio?.token) return;
  const targetId = currentStudio.id;
  wakingStudio = true;
  offlineReason = st('startingStudio');
  render();
  try {
    let res = await callPresentProxyRpc({
      httpUrl: currentStudio.httpUrl,
      token: currentStudio.token,
      kind: 'wake',
      app,
      canCallServerTools,
    });
    if (currentStudio?.id !== targetId) return;
    if (!res.ok && isStaleTokenFailure(res) && targetId && appConnected && canCallServerTools) {
      const rehydrated = await hydrateStudio(targetId, { skipProbe: true });
      if (currentStudio?.id !== targetId) return;
      if (rehydrated && currentStudio?.token) {
        res = await callPresentProxyRpc({
          httpUrl: currentStudio.httpUrl,
          token: currentStudio.token,
          kind: 'wake',
          app,
          canCallServerTools,
        });
        if (currentStudio?.id !== targetId) return;
      }
    }
    if (res.ok) {
      userClosed = false;
      viewportAsleep = false;
      studioOnline = true;
      offlineReason = '';
      loadedUrl = '';
    } else {
      studioOnline = false;
      offlineReason = formatUserFacingOfflineReason(res.error, st('offlineSnapshot'));
    }
  } finally {
    wakingStudio = false;
    render();
  }
}

function scheduleViewportSleep(): void {
  if (sleepTimer !== null) return;
  sleepTimer = window.setTimeout(() => {
    sleepTimer = null;
    if (!currentStudio?.hasApp || !studioOnline || viewportAsleep || userClosed) return;
    viewportAsleep = true;
    loadedUrl = '';
    elFrame.src = 'about:blank';
    render();
  }, VIEWPORT_SLEEP_DELAY_MS);
}

function cancelViewportSleep(): void {
  if (sleepTimer !== null) {
    window.clearTimeout(sleepTimer);
    sleepTimer = null;
  }
}

if (typeof IntersectionObserver !== 'undefined') {
  const io = new IntersectionObserver(
    (entries) => {
      const visible = entries.some((e) => e.isIntersecting);
      if (visible && !(typeof document !== 'undefined' && document.hidden)) {
        cancelViewportSleep();
        if (viewportAsleep && currentStudio?.hasApp && studioOnline && !userClosed && currentStudio.frameUrl) {
          viewportAsleep = false;
          loadedUrl = '';
          render();
        }
      } else {
        scheduleViewportSleep();
      }
    },
    { threshold: 0.01, rootMargin: '160px' },
  );
  io.observe(elShell);
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      scheduleViewportSleep();
    } else if (viewportAsleep && currentStudio?.hasApp && studioOnline && !userClosed && currentStudio.frameUrl) {
      cancelViewportSleep();
      viewportAsleep = false;
      loadedUrl = '';
      render();
    }
  });
}

function render(): void {
  const s = currentStudio;
  elTitle.textContent = s?.title?.trim() || 'Hi0 Studio';
  // Keep top bar crisp: show transient toast, or subtle status when closed/starting
  const barStatus =
    toastText || (userClosed ? (wakingStudio ? st('startingShort') : st('closedShort')) : '');
  elSub.textContent = barStatus;
  elSub.style.display = barStatus ? 'inline' : 'none';

  const showLive = Boolean(s?.hasApp && s.frameUrl && studioOnline && !viewportAsleep && !userClosed);

  elDot.className = 'dot';
  if (showLive) {
    elDot.classList.add('dot-live');
  } else {
    elDot.classList.add('dot-offline');
  }

  const hasRevealTarget = Boolean(s?.token && (lastExportedPath || (s?.files && s.files.length > 0)));
  elHistoryGroup.style.display = showLive && historyState.supported ? 'inline-flex' : 'none';
  elBtnUndo.disabled = !historyState.canUndo;
  elBtnRedo.disabled = !historyState.canRedo;
  elBtnUndo.title = st('undoTitle');
  elBtnUndo.setAttribute('aria-label', st('undo'));
  elBtnRedo.title = st('redoTitle');
  elBtnRedo.setAttribute('aria-label', st('redo'));
  elBtnFiles.style.display = hasRevealTarget ? 'inline-flex' : 'none';
  elBtnFiles.title = st('showInFileManager');
  elBtnFiles.setAttribute('aria-label', st('showInFileManager'));
  const openHref = s?.openUrl || s?.frameUrl;
  elBtnReopen.style.display = userClosed && s?.hasApp && s?.token ? 'inline-flex' : 'none';
  elBtnReopen.disabled = wakingStudio;
  elBtnReopen.title = st('reopenStudio');
  elBtnReopen.setAttribute('aria-label', st('reopenStudio'));
  elBtnOpen.style.display = canOpenLinks && openHref && showLive ? 'inline-flex' : 'none';
  elBtnOpen.title = st('openInBrowser');
  elBtnOpen.setAttribute('aria-label', st('openInBrowser'));
  elBtnClose.style.display = showLive ? 'inline-flex' : 'none';
  elBtnClose.title = st('closeStudio');
  elBtnClose.setAttribute('aria-label', st('closeStudio'));

  elShell.classList.toggle('is-closed', userClosed);

  if (userClosed) {
    // Fold cleanly into a single 36px strip
    elShell.style.height = '36px';
    elBody.style.display = 'none';
    elFrame.style.display = 'none';
    elFallback.style.display = 'none';
    return;
  }

  elBody.style.display = 'flex';
  const targetHeight = Math.max(360, Math.min(780, s?.height ?? 620));
  // Preserve exact outer card height while off-screen sleeping so host chat scroll never jumps;
  // unlock to full container height when an inline host (e.g. Claude Desktop) expands to fullscreen.
  const isFullscreen = currentDisplayMode === 'fullscreen';
  const lockLiveHeight = showLive || Boolean(s?.hasApp && viewportAsleep && !userClosed);
  elShell.style.height = isFullscreen ? '100%' : lockLiveHeight ? `${targetHeight}px` : 'auto';
  elBody.style.height = isFullscreen
    ? 'calc(100% - 36px)'
    : lockLiveHeight
      ? `${targetHeight - 36}px`
      : 'auto';

  elFrame.style.display = showLive ? 'block' : 'none';
  elFallback.style.display = showLive ? 'none' : 'flex';

  if (showLive && s?.frameUrl && loadedUrl !== s.frameUrl) {
    loadedUrl = s.frameUrl;
    elFrame.src = withInitialThemeParam(s.frameUrl, currentTheme);
  }

  if (!showLive && s) {
    const canWakeOrResume = Boolean(
      s.hasApp &&
        (s.token || (s.id && canCallServerTools)) &&
        (viewportAsleep || s.canWake || !studioOnline),
    );
    renderFallbackSnapshot(elFallback, s, {
      offlineReason: s.hasApp
        ? viewportAsleep
          ? st('pausedOffscreen')
          : offlineReason || st('pausedClickReopen')
        : undefined,
      sleeping: viewportAsleep,
      waking: wakingStudio,
      onWakeStudio: canWakeOrResume ? () => void wakeOrResumeStudio() : undefined,
      onRevealFile: s.token
        ? (path) => {
            void callPresentProxyRpc({
              httpUrl: s.httpUrl,
              token: s.token,
              kind: 'reveal',
              payload: { path },
              app,
              canCallServerTools,
            }).then((r) => {
              if (!r.ok) showToast(r.error || st('revealFailed'));
            });
          }
        : undefined,
    });
  }
}

async function hydrateStudio(
  presentationId: string,
  opts?: { skipProbe?: boolean },
): Promise<boolean> {
  if (!presentationId || !appConnected || !canCallServerTools || hydratingId === presentationId) {
    return false;
  }
  hydratingId = presentationId;
  try {
    const res = await app.callServerTool({
      name: 'hi0_present_rpc',
      arguments: {
        kind: 'hydrate',
        payload: { presentationId },
      },
    });
    const resObj = res as {
      _meta?: Record<string, unknown>;
      structuredContent?: { ok?: boolean; data?: Partial<PresentAppMeta> };
    };
    const metaFromUi = resObj?._meta?.['hi0/present'] as PresentAppMeta | undefined;
    const sc = resObj?.structuredContent;
    const meta =
      metaFromUi && typeof metaFromUi === 'object'
        ? metaFromUi
        : sc?.ok && sc.data && typeof sc.data === 'object'
          ? (sc.data as PresentAppMeta)
          : null;
    if (!meta || currentStudio?.id !== presentationId) return false;
    currentStudio = {
      ...currentStudio,
      ...(meta.frameUrl ? { frameUrl: meta.frameUrl } : {}),
      ...(meta.token ? { token: meta.token } : {}),
      ...(meta.httpUrl ? { httpUrl: meta.httpUrl } : {}),
      ...(meta.port ? { port: meta.port } : {}),
      ...(meta.canWake ? { canWake: true } : {}),
    };
    if (!opts?.skipProbe) {
      viewportAsleep = false;
      userClosed = false;
      loadedUrl = '';
      studioOnline = Boolean(currentStudio.hasApp && currentStudio.frameUrl);
      offlineReason = '';
      render();
      if (currentStudio.hasApp && currentStudio.token) {
        void probeStudio(currentStudio);
      }
    }
    return Boolean(currentStudio.token && currentStudio.frameUrl);
  } catch {
    // Keep offline snapshot fallback when host blocks server tool calls
    return false;
  } finally {
    if (hydratingId === presentationId) hydratingId = '';
  }
}

function ingestToolResult(result: unknown): void {
  if (!result || typeof result !== 'object') return;
  const obj = result as Record<string, unknown>;
  const meta = obj._meta as Record<string, unknown> | undefined;
  const presentMeta = meta?.['hi0/present'] as PresentAppMeta | undefined;
  const sc = obj.structuredContent as ActiveStudioPayload | undefined;
  if (!sc || typeof sc !== 'object') return;

  currentStudio = {
    ...sc,
    ...(presentMeta?.frameUrl ? { frameUrl: presentMeta.frameUrl } : {}),
    ...(presentMeta?.token ? { token: presentMeta.token } : {}),
    ...(presentMeta?.httpUrl ? { httpUrl: presentMeta.httpUrl } : {}),
    ...(presentMeta?.port ? { port: presentMeta.port } : {}),
    ...(presentMeta?.canWake ? { canWake: true } : {}),
  };
  viewportAsleep = false;
  userClosed = false;
  lastExportedPath = '';
  historyState = { supported: false, canUndo: false, canRedo: false };
  loadedUrl = '';
  studioOnline = Boolean(currentStudio.hasApp && currentStudio.frameUrl);
  offlineReason = '';
  render();
  if (currentStudio.hasApp && currentStudio.token) {
    void probeStudio(currentStudio);
  } else if (currentStudio.hasApp && currentStudio.id && !currentStudio.frameUrl) {
    void hydrateStudio(currentStudio.id);
  }
}

elBtnUndo.addEventListener('click', () => {
  if (!historyState.canUndo) return;
  postBridgeCommand(elFrame, 'undo', currentStudio?.frameUrl);
});
elBtnRedo.addEventListener('click', () => {
  if (!historyState.canRedo) return;
  postBridgeCommand(elFrame, 'redo', currentStudio?.frameUrl);
});
window.addEventListener('keydown', (e) => {
  if (!historyState.supported || userClosed || viewportAsleep) return;
  const mod = e.metaKey || e.ctrlKey;
  if (!mod || e.altKey) return;
  const key = e.key.toLowerCase();
  if (key === 'z' && !e.shiftKey) {
    if (!historyState.canUndo) return;
    e.preventDefault();
    postBridgeCommand(elFrame, 'undo', currentStudio?.frameUrl);
  } else if ((key === 'z' && e.shiftKey) || (key === 'y' && !e.shiftKey && e.ctrlKey)) {
    if (!historyState.canRedo) return;
    e.preventDefault();
    postBridgeCommand(elFrame, 'redo', currentStudio?.frameUrl);
  }
});
elBtnFiles.addEventListener('click', () => {
  revealDeliverableInFinder();
});
elBtnReopen.addEventListener('click', () => {
  void wakeOrResumeStudio();
});
elBtnOpen.addEventListener('click', () => {
  const openHref = currentStudio?.openUrl || currentStudio?.frameUrl;
  if (openHref) {
    void app.openLink({ url: openHref });
  }
});
elBtnClose.addEventListener('click', () => {
  void closeStudioManually();
});

wireStudioIframeBridge({
  app,
  getIframe: () => elFrame,
  getStudio: () => currentStudio,
  getTheme: () => currentTheme,
  canCallServerTools: () => canCallServerTools,
  canOpenLinks: () => canOpenLinks,
  canUpdateModelContext: () => canUpdateModelContext,
  canSendMessage: () => canSendMessage,
  onHistoryChange: (next) => {
    historyState = next;
    render();
  },
  onFileRevealed: (path) => {
    lastExportedPath = path;
    render();
  },
  onToast: showToast,
});

app.ontoolinput = (input) => {
  const args = (input as { arguments?: Record<string, unknown> } | undefined)?.arguments;
  if (args && typeof args.title === 'string' && !currentStudio) {
    currentStudio = { title: args.title, hasApp: Boolean(args.app) };
    render();
  }
};
app.ontoolresult = (result) => ingestToolResult(result);
app.onhostcontextchanged = (ctx) => applyHostContext(ctx);

async function bootstrap(): Promise<void> {
  render();
  try {
    await app.connect();
    appConnected = true;
    applyHostContext(app.getHostContext());
    const caps = app.getHostCapabilities();
    canCallServerTools = Boolean(caps?.serverTools !== undefined);
    canOpenLinks = Boolean(caps?.openLinks !== undefined);
    canUpdateModelContext = Boolean(caps?.updateModelContext !== undefined);
    canSendMessage = Boolean(caps?.message !== undefined);
    render();
    if (currentStudio?.hasApp && currentStudio.token && !studioOnline) {
      void probeStudio(currentStudio);
    } else if (currentStudio?.hasApp && currentStudio.id && !currentStudio.frameUrl) {
      void hydrateStudio(currentStudio.id);
    }
  } catch {
    render();
  }
}

void bootstrap();
