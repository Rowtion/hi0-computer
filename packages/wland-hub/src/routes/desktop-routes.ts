import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DesktopThemeContainerSync, HubServerEvent } from '@hi0/protocol';
import { isValidAppIconId, type AppIconStore, type ResolvedAppIcon } from '../app-icons.js';
import { readArtifactLib } from '../artifacts/artifact-libs.js';
import { DesktopThemeService } from '../desktop/desktop-theme-service.js';

interface DesktopRoutesOptions {
  desktopTheme: DesktopThemeService;
  iconStore: AppIconStore;
  readContainerIcon?: (appId: string) => Promise<ResolvedAppIcon | null>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
}

export interface DesktopSubsystemOptions {
  getSpaceDir: () => string | null;
  broadcastControlEvent: (event: HubServerEvent) => void;
  nextSeq: () => number;
  iconStore: AppIconStore;
  readContainerIcon?: (appId: string) => Promise<ResolvedAppIcon | null>;
  syncContainerTheme?: (
    colorScheme: 'dark' | 'light',
    sync?: DesktopThemeContainerSync,
  ) => Promise<boolean>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
}

export function createDesktopSubsystem(options: DesktopSubsystemOptions) {
  const desktopTheme = new DesktopThemeService({
    getSpaceDir: options.getSpaceDir,
    broadcastControlEvent: options.broadcastControlEvent,
    nextSeq: options.nextSeq,
    syncContainerTheme: options.syncContainerTheme,
    clearAppIconCache: () => options.iconStore.clearAll(),
  });
  if (options.getSpaceDir()) {
    desktopTheme.ensureInitialized();
  }
  const handleRequest = createDesktopRouteHandler({
    desktopTheme,
    iconStore: options.iconStore,
    readContainerIcon: options.readContainerIcon,
    sendJson: options.sendJson,
  });
  return {
    desktopTheme,
    handleRequest,
    syncContainer: (force = false) => desktopTheme.syncContainerIfChanged(force),
    stop: () => desktopTheme.stop(),
  };
}

function createDesktopRouteHandler(options: DesktopRoutesOptions) {
  return async function handleDesktopRoutes(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<boolean> {
    if (!url.pathname.startsWith('/api/desktop')) return false;

    if (req.method === 'GET' && url.pathname === '/api/desktop/state') {
      void options.desktopTheme.syncContainerIfChanged(false);
      const state = options.desktopTheme.getState();
      options.sendJson(res, 200, state);
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/desktop/reload') {
      const state = await options.desktopTheme.reload(true);
      options.sendJson(res, 200, { ok: true, state });
      return true;
    }

    const iconMatch =
      req.method === 'GET' ? url.pathname.match(/^\/api\/desktop\/icon\/([^/]+)$/) : null;
    if (iconMatch) {
      const iconId = decodeURIComponent(iconMatch[1]);
      if (!isValidAppIconId(iconId)) {
        res.writeHead(400);
        res.end();
        return true;
      }
      try {
        const customIcon = options.desktopTheme.resolveCustomIcon(iconId);
        if (customIcon) {
          res.writeHead(200, {
            'Content-Type': customIcon.contentType,
            'Content-Length': String(customIcon.data.byteLength),
            'Cache-Control': 'no-cache',
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': "default-src 'none'; sandbox",
          });
          res.end(customIcon.data);
          return true;
        }
        const resolved = await options.iconStore.resolveIcon(
          {
            id: iconId,
            title: iconId,
            kind: 'desktop',
            installed: true,
            preinstalled: true,
            running: false,
            pid: null,
            category: 'utility',
          },
          options.readContainerIcon,
        );
        if (!resolved) {
          res.writeHead(204, { 'Cache-Control': 'no-store' });
          res.end();
          return true;
        }
        res.writeHead(200, {
          'Content-Type': resolved.contentType,
          'Content-Length': String(resolved.data.byteLength),
          'Cache-Control': 'public, max-age=3600',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; sandbox",
        });
        res.end(resolved.data);
      } catch {
        res.writeHead(204, { 'Cache-Control': 'no-store' });
        res.end();
      }
      return true;
    }

    const widgetHtmlMatch =
      req.method === 'GET'
        ? url.pathname.match(/^\/api\/desktop\/widget\/([a-zA-Z0-9._-]{1,64})\.html$/)
        : null;
    if (widgetHtmlMatch) {
      const widgetId = widgetHtmlMatch[1]!;
      const state = options.desktopTheme.getState();
      const found = state.widgets.find((w) => w.id === widgetId && Boolean(w.compiledCode));
      if (!found || !found.compiledCode) {
        res.writeHead(404);
        res.end();
        return true;
      }
      const reactLib = readArtifactLib('react.js');
      const reactDomLib = readArtifactLib('react-dom.js');
      const safeInlineJs = (buf: Buffer | undefined): string =>
        (buf ? buf.toString('utf8') : '')
          .replace(/<\/(script)/gi, '<\\/$1')
          .replace(/<!--/g, '\\x3c!--');
      const safeCompiled = found.compiledCode
        .replace(/<\/(script)/gi, '<\\/$1')
        .replace(/<!--/g, '\\x3c!--');
      const widgetIdJson = JSON.stringify(widgetId);
      const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <style>
    :root, html, body { color-scheme: ${state.theme.colorScheme}; }
    html, body, #root { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: transparent !important; font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", system-ui, sans-serif; -webkit-font-smoothing: antialiased; }
  </style>
  <script>${safeInlineJs(reactLib?.data)}</script>
  <script>${safeInlineJs(reactDomLib?.data)}</script>
</head>
<body>
  <div id="root"></div>
  <script>
;(function () {
  var __R = window.React;
  var __RD = window.ReactDOM;
  var WIDGET_ID = ${widgetIdJson};
  var listeners = new Set();
  var explicitBounds = null;
  function postToHost(payload) {
    try { window.parent.postMessage(payload, '*'); } catch (_) {}
  }
  var sdkActions = {
    launchApp: function (appId) {
      if (typeof appId === 'string' && appId.trim()) {
        postToHost({ type: 'hi0-desktop-widget-action', id: WIDGET_ID, action: 'launchApp', appId: appId.trim() });
      }
    },
    openUrl: function (targetUrl) {
      if (typeof targetUrl === 'string' && targetUrl.trim()) {
        postToHost({ type: 'hi0-desktop-widget-action', id: WIDGET_ID, action: 'openUrl', url: targetUrl.trim() });
      }
    },
    reloadDesktop: function () {
      postToHost({ type: 'hi0-desktop-widget-action', id: WIDGET_ID, action: 'reloadDesktop' });
    },
    setInteractiveBounds: function (bounds) {
      explicitBounds = bounds && typeof bounds === 'object' ? bounds : null;
      reportInteractiveBounds();
    }
  };
  var currentState = {
    locale: 'en',
    themeId: ${JSON.stringify(state.activeThemeId)},
    colorScheme: ${JSON.stringify(state.theme.colorScheme)},
    controlState: 'AGENT_CONTROL',
    agentActivity: null,
    windowCount: 0
  };
  var currentSdk = Object.assign({}, currentState, sdkActions);
  var initialTokens = ${JSON.stringify(state.theme.tokens)};
  Object.keys(initialTokens).forEach(function (k) {
    if (k.indexOf('--hi0-desk-') === 0) document.documentElement.style.setProperty(k, initialTokens[k]);
  });
  window.addEventListener('message', function (ev) {
    var msg = ev && ev.data;
    if (!msg || msg.type !== 'hi0-desktop-sdk') return;
    if (msg.sdk && typeof msg.sdk === 'object') {
      currentState = msg.sdk;
      currentSdk = Object.assign({}, currentState, sdkActions);
      listeners.forEach(function (fn) { try { fn(); } catch (_) {} });
    }
    if (msg.tokens && typeof msg.tokens === 'object') {
      Object.keys(msg.tokens).forEach(function (k) {
        if (k.indexOf('--hi0-desk-') === 0) document.documentElement.style.setProperty(k, msg.tokens[k]);
      });
    }
  });
  function useDesktopSdk() {
    var pair = __R.useState(0);
    var bump = pair[1];
    __R.useEffect(function () {
      var onChange = function () { bump(function (n) { return n + 1; }); };
      listeners.add(onChange);
      return function () { listeners.delete(onChange); };
    }, []);
    return currentSdk;
  }
  var __Hi0DesktopWidget = null;
  try {
${safeCompiled}
  } catch (err) {
    console.error('[hi0-desktop-widget]', err);
  }
  var rootEl = document.getElementById('root');
  if (!rootEl || !__R || !__RD || typeof __Hi0DesktopWidget !== 'function') return;
  var lastBoundsJson = '';
  function reportInteractiveBounds() {
    if (explicitBounds) {
      var ebJson = JSON.stringify({ interactive: true, rect: explicitBounds });
      if (ebJson !== lastBoundsJson) {
        lastBoundsJson = ebJson;
        postToHost({ type: 'hi0-desktop-widget-bounds', id: WIDGET_ID, interactive: true, rect: explicitBounds });
      }
      return;
    }
    var nodes = rootEl.querySelectorAll('button, a[href], input, select, textarea, [role="button"], [data-hi0-interactive]');
    if (!nodes || nodes.length === 0) {
      if (lastBoundsJson !== 'none') {
        lastBoundsJson = 'none';
        postToHost({ type: 'hi0-desktop-widget-bounds', id: WIDGET_ID, interactive: false, rect: null });
      }
      return;
    }
    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (var i = 0; i < nodes.length; i++) {
      var r = nodes[i].getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      if (r.left < minX) minX = r.left;
      if (r.top < minY) minY = r.top;
      if (r.right > maxX) maxX = r.right;
      if (r.bottom > maxY) maxY = r.bottom;
    }
    var hasRect = isFinite(minX) && isFinite(minY) && maxX > minX && maxY > minY;
    var payload = hasRect
      ? { interactive: true, rect: { left: Math.max(0, Math.floor(minX - 4)), top: Math.max(0, Math.floor(minY - 4)), width: Math.ceil(maxX - minX + 8), height: Math.ceil(maxY - minY + 8) } }
      : { interactive: false, rect: null };
    var nextJson = JSON.stringify(payload);
    if (nextJson !== lastBoundsJson) {
      lastBoundsJson = nextJson;
      postToHost({ type: 'hi0-desktop-widget-bounds', id: WIDGET_ID, interactive: payload.interactive, rect: payload.rect });
    }
  }
  class WidgetBoundary extends __R.Component {
    constructor(props) { super(props); this.state = { err: false }; }
    static getDerivedStateFromError() { return { err: true }; }
    render() { return this.state.err ? null : this.props.children; }
  }
  var el = __R.createElement(WidgetBoundary, null, __R.createElement(__Hi0DesktopWidget, null));
  if (__RD.createRoot) __RD.createRoot(rootEl).render(el);
  else if (__RD.render) __RD.render(el, rootEl);
  if (typeof MutationObserver === 'function') {
    new MutationObserver(function () { requestAnimationFrame(reportInteractiveBounds); }).observe(rootEl, { childList: true, subtree: true, attributes: true });
  }
  window.addEventListener('resize', function () { requestAnimationFrame(reportInteractiveBounds); });
  setTimeout(reportInteractiveBounds, 30);
  postToHost({ type: 'hi0-desktop-widget-ready', id: WIDGET_ID });
})();
  </script>
</body>
</html>
`;
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy':
          "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:",
      });
      res.end(html);
      return true;
    }

    return false;
  };
}
