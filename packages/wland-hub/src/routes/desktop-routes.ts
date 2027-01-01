import { createReadStream, lstatSync, readdirSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, relative, resolve } from 'node:path';
import type { DesktopFileEntryDto, DesktopFilesListingDto, DesktopThemeContainerSync, HubServerEvent } from '@hi0/protocol';
import { isValidAppIconId, type AppIconStore, type ResolvedAppIcon } from '../app-icons.js';
import { readArtifactLib } from '../artifacts/artifact-libs.js';
import type { LinkedHostFolder } from '../space-config.js';
import { DesktopThemeService } from '../desktop/desktop-theme-service.js';

interface DesktopRoutesOptions {
  desktopTheme: DesktopThemeService;
  getSpaceDir: () => string | null;
  getLinkedFolders: () => LinkedHostFolder[];
  iconStore: AppIconStore;
  readContainerIcon?: (appId: string) => Promise<ResolvedAppIcon | null>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
}

export interface DesktopSubsystemOptions {
  getSpaceDir: () => string | null;
  getLinkedFolders: () => LinkedHostFolder[];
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
    getSpaceDir: options.getSpaceDir,
    getLinkedFolders: options.getLinkedFolders,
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

function normalizeRelDir(raw: string | null): string {
  const cleaned = (raw ?? '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
  if (!cleaned || cleaned === '.') return '';
  const parts = cleaned.split('/').filter(Boolean);
  if (parts.some((p) => p === '..' || p === '.')) {
    throw new Error('Invalid directory path');
  }
  return parts.join('/');
}

function listWorkspaceDirectory(
  spaceDir: string,
  relDir: string,
  linkedFolders: LinkedHostFolder[],
): DesktopFilesListingDto {
  const rootAbs = resolve(spaceDir);
  const targetAbs = relDir ? resolve(rootAbs, relDir) : rootAbs;
  const relCheck = relative(rootAbs, targetAbs);
  if (relCheck.startsWith('..') || relCheck.startsWith('/')) {
    throw new Error('Directory escapes workspace root');
  }

  const entries: DesktopFileEntryDto[] = [];
  const dirents = readdirSync(targetAbs, { withFileTypes: true });
  for (const dirent of dirents) {
    const name = dirent.name;
    if (name === '.DS_Store' || name === '.hi0-space.json') continue;
    // Hide dotfiles at workspace root except `.desktop` (the live theme directory)
    if (relDir === '' && name.startsWith('.') && name !== '.desktop') continue;
    const fullPath = join(targetAbs, name);
    try {
      const lst = lstatSync(fullPath);
      if (lst.isSymbolicLink()) continue;
      const st = statSync(fullPath);
      const kind = st.isDirectory() ? 'dir' : 'file';
      const relPath = relDir ? `${relDir}/${name}` : name;
      entries.push({
        name,
        relPath,
        kind,
        size: kind === 'file' ? st.size : 0,
        mtimeMs: st.mtimeMs,
        ext: kind === 'file' ? extname(name).toLowerCase() : '',
      });
    } catch {
      // Skip unreadable entries
    }
  }

  entries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  });

  return {
    dir: relDir,
    entries,
    linkedFolders: linkedFolders.map((lf) => ({
      id: lf.id,
      name: lf.name,
      relPath: lf.mountName,
      readOnly: Boolean(lf.readOnly),
    })),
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

    if (req.method === 'GET' && url.pathname === '/api/desktop/wallpaper') {
      const wp = options.desktopTheme.getWallpaperFile();
      if (!wp) {
        res.writeHead(404);
        res.end();
        return true;
      }
      try {
        const st = statSync(wp.path);
        res.writeHead(200, {
          'Content-Type': wp.contentType,
          'Content-Length': String(st.size),
          'Cache-Control': 'no-cache',
          'X-Content-Type-Options': 'nosniff',
        });
        createReadStream(wp.path).pipe(res);
      } catch {
        res.writeHead(404);
        res.end();
      }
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
  var listeners = new Set();
  var currentSdk = {
    locale: 'en',
    themeId: ${JSON.stringify(state.activeThemeId)},
    colorScheme: ${JSON.stringify(state.theme.colorScheme)},
    controlState: 'AGENT_CONTROL',
    agentActivity: null,
    windowCount: 0,
    ambient: { temperatureLabel: '24.5°', humidityLabel: '3%' }
  };
  var initialTokens = ${JSON.stringify(state.theme.tokens)};
  Object.keys(initialTokens).forEach(function (k) {
    if (k.indexOf('--hi0-desk-') === 0) document.documentElement.style.setProperty(k, initialTokens[k]);
  });
  window.addEventListener('message', function (ev) {
    var msg = ev && ev.data;
    if (!msg || msg.type !== 'hi0-desktop-sdk') return;
    if (msg.sdk && typeof msg.sdk === 'object') {
      currentSdk = msg.sdk;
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
  class WidgetBoundary extends __R.Component {
    constructor(props) { super(props); this.state = { err: false }; }
    static getDerivedStateFromError() { return { err: true }; }
    render() { return this.state.err ? null : this.props.children; }
  }
  var el = __R.createElement(WidgetBoundary, null, __R.createElement(__Hi0DesktopWidget, null));
  if (__RD.createRoot) __RD.createRoot(rootEl).render(el);
  else if (__RD.render) __RD.render(el, rootEl);
  try { window.parent.postMessage({ type: 'hi0-desktop-widget-ready', id: ${JSON.stringify(widgetId)} }, '*'); } catch (_) {}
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

    if (req.method === 'GET' && url.pathname === '/api/desktop/files') {
      const spaceDir = options.getSpaceDir();
      if (!spaceDir) {
        options.sendJson(res, 200, {
          dir: '',
          entries: [],
          linkedFolders: [],
        } satisfies DesktopFilesListingDto);
        return true;
      }
      try {
        const relDir = normalizeRelDir(url.searchParams.get('dir'));
        const listing = listWorkspaceDirectory(spaceDir, relDir, options.getLinkedFolders());
        options.sendJson(res, 200, listing);
      } catch (err) {
        options.sendJson(res, 400, { ok: false, error: (err as Error).message });
      }
      return true;
    }

    return false;
  };
}
