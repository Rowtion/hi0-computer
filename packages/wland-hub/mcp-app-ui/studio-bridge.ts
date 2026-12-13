import type { App } from '@modelcontextprotocol/ext-apps';

export interface StudioMetricItem {
  label: string;
  value: string;
  delta?: string;
}

export interface StudioFileItem {
  path: string;
  title?: string;
  sizeBytes?: number;
}

export interface PresentAppMeta {
  httpUrl?: string;
  frameUrl?: string;
  token?: string;
  expiresAt?: number;
  port?: number;
  entryPath?: string;
  healthPath?: string;
  canWake?: boolean;
}

export interface ActiveStudioPayload {
  id?: string;
  createdAt?: number;
  kind?: 'app' | 'card';
  title?: string;
  subtitle?: string;
  height?: number;
  frameUrl?: string;
  token?: string;
  httpUrl?: string;
  port?: number;
  canWake?: boolean;
  previewDataUrl?: string;
  previewNote?: string;
  markdown?: string;
  metrics?: StudioMetricItem[];
  files?: StudioFileItem[];
  openUrl?: string;
  hasApp?: boolean;
}

function formatBytes(n?: number): string {
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function basenameOf(p: string): string {
  const parts = p.split('/');
  return parts[parts.length - 1] || p;
}

let studioHostLocale = '';

export function setStudioHostLocale(raw?: string | null): void {
  const clean = (raw || '').trim();
  if (!clean) return;
  studioHostLocale = clean;
  if (typeof document !== 'undefined') {
    document.documentElement.lang = /^zh/i.test(clean) ? 'zh-Hans' : 'en';
  }
}

export function resolveStudioUiLocale(): 'zh-Hans' | 'en' {
  const candidates = [
    studioHostLocale,
    typeof navigator !== 'undefined' ? navigator.language : '',
    typeof document !== 'undefined' ? document.documentElement.lang : '',
  ];
  for (const raw of candidates) {
    const clean = (raw || '').trim();
    if (!clean) continue;
    return /^zh/i.test(clean) ? 'zh-Hans' : 'en';
  }
  return 'en';
}

function isWindowsHost(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = `${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`.toLowerCase();
  return ua.includes('win');
}

function isAppleHost(): boolean {
  if (typeof navigator === 'undefined') return true;
  const ua = `${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`.toLowerCase();
  return !ua.includes('win') && !ua.includes('linux');
}

export type StudioUiKey =
  | 'undo'
  | 'redo'
  | 'undoTitle'
  | 'redoTitle'
  | 'showInFileManager'
  | 'reopenStudio'
  | 'openStudio'
  | 'openingStudio'
  | 'openInBrowser'
  | 'closeStudio'
  | 'startingShort'
  | 'closedShort'
  | 'startingStudio'
  | 'closedBackendStopped'
  | 'backendOfflineSnapshot'
  | 'offlineSnapshot'
  | 'pausedOffscreen'
  | 'pausedClickReopen'
  | 'revealFailed'
  | 'previewAlt';

export function st(key: StudioUiKey): string {
  const zh = resolveStudioUiLocale() === 'zh-Hans';
  const apple = isAppleHost();
  const win = isWindowsHost();
  const fm = zh ? (win ? '文件资源管理器' : '访达') : win ? 'File Explorer' : 'Finder';
  const undoSc = apple ? '⌘Z' : 'Ctrl+Z';
  const redoSc = apple ? '⇧⌘Z' : 'Ctrl+Y';
  switch (key) {
    case 'undo':
      return zh ? '撤销' : 'Undo';
    case 'redo':
      return zh ? '重做' : 'Redo';
    case 'undoTitle':
      return zh ? `撤销 (${undoSc})` : `Undo (${undoSc})`;
    case 'redoTitle':
      return zh ? `重做 (${redoSc})` : `Redo (${redoSc})`;
    case 'showInFileManager':
      return zh ? `在${fm}中显示` : `Show in ${fm}`;
    case 'reopenStudio':
      return zh ? '重新打开 Studio' : 'Reopen Studio';
    case 'openStudio':
      return zh ? '打开 Studio' : 'Open Studio';
    case 'openingStudio':
      return zh ? '正在打开 Studio…' : 'Opening Studio…';
    case 'openInBrowser':
      return zh ? '在浏览器中打开' : 'Open in browser';
    case 'closeStudio':
      return zh ? '关闭 Studio' : 'Close Studio';
    case 'startingShort':
      return zh ? '启动中…' : 'Starting…';
    case 'closedShort':
      return zh ? '已关闭' : 'Closed';
    case 'startingStudio':
      return zh ? '正在启动 Studio…' : 'Starting Studio…';
    case 'closedBackendStopped':
      return zh ? '已关闭 · 后台已停止' : 'Closed · backend stopped';
    case 'backendOfflineSnapshot':
      return zh ? 'Studio 后台离线 — 当前显示快照' : 'Studio backend offline — showing snapshot';
    case 'offlineSnapshot':
      return zh ? 'Studio 离线 — 当前显示快照' : 'Studio offline — showing snapshot';
    case 'pausedOffscreen':
      return zh ? '移出视口已暂停以节省内存' : 'Paused off-screen to save GPU & memory';
    case 'pausedClickReopen':
      return zh ? '已暂停 · 点击重新打开' : 'Paused · click to reopen';
    case 'revealFailed':
      return zh ? '定位文件失败' : 'Reveal failed';
    case 'previewAlt':
      return zh ? '预览' : 'Preview';
  }
}

function resolveIframeTargetOrigin(iframe: HTMLIFrameElement | null, frameUrl?: string): string {
  if (!iframe) return '*';
  // Sandboxed Studio iframes run inside an opaque `null` origin;
  // concrete HTTP targetOrigins would be silently dropped by the browser for opaque origins.
  if (iframe.hasAttribute('sandbox')) {
    return '*';
  }
  const raw = frameUrl || iframe.getAttribute('src') || '';
  if (/^https?:\/\//i.test(raw)) {
    try {
      return new URL(raw).origin;
    } catch {
      return '*';
    }
  }
  return '*';
}

function isAllowedIframeEventOrigin(
  evOrigin: string,
  iframe: HTMLIFrameElement,
  frameUrl?: string,
): boolean {
  if (iframe.hasAttribute('sandbox')) {
    return evOrigin === 'null';
  }
  if (evOrigin === 'null') return true;
  if (frameUrl && /^https?:\/\//i.test(frameUrl)) {
    try {
      return evOrigin === new URL(frameUrl).origin;
    } catch {
      return false;
    }
  }
  return false;
}

export async function callPresentProxyRpc(params: {
  httpUrl?: string;
  token?: string;
  kind: 'health' | 'reveal' | 'open_desktop_app' | 'wake' | 'sleep';
  payload?: Record<string, unknown>;
  app: App;
  canCallServerTools: boolean;
}): Promise<{ ok: boolean; status?: number; data?: unknown; error?: string }> {
  const { httpUrl, token, kind, payload, app, canCallServerTools } = params;
  if (!token) return { ok: false, status: 403, error: 'Missing studio session token' };

  if (httpUrl) {
    try {
      const origin = httpUrl.replace(/\/+$/, '');
      const pathMap: Record<typeof kind, string> = {
        health: '/api/mcp-app-proxy/health',
        reveal: '/api/mcp-app-proxy/reveal',
        open_desktop_app: '/api/mcp-app-proxy/open-desktop',
        wake: '/api/mcp-app-proxy/wake',
        sleep: '/api/mcp-app-proxy/sleep',
      };
      const init: RequestInit =
        kind === 'health'
          ? { method: 'GET', headers: { 'X-Hi0-Present-Token': token } }
          : {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'X-Hi0-Present-Token': token,
              },
              body: JSON.stringify(payload ?? {}),
            };
      const res = await fetch(`${origin}${pathMap[kind]}`, init);
      const body = (await res.json().catch(() => null)) as
        | { ok?: boolean; status?: number; data?: unknown; error?: string }
        | null;
      if (body && typeof body === 'object') {
        return {
          ok: Boolean(body.ok ?? res.ok),
          status: typeof body.status === 'number' ? body.status : res.status,
          data: body.data,
          error: body.error,
        };
      }
      return { ok: res.ok, status: res.status, error: res.ok ? undefined : `HTTP ${res.status}` };
    } catch {
      // Fall through to MCP app-only tool fallback
    }
  }

  if (!canCallServerTools) return { ok: false, error: 'Studio backend unreachable' };
  try {
    const res = await app.callServerTool({
      name: 'hi0_present_rpc',
      arguments: {
        presentToken: token,
        kind,
        ...(payload ? { payload } : {}),
      },
    });
    const sc = (
      res as { structuredContent?: { ok?: boolean; status?: number; data?: unknown; error?: string } }
    )?.structuredContent;
    if (sc && typeof sc === 'object') {
      return { ok: Boolean(sc.ok), status: sc.status, data: sc.data, error: sc.error };
    }
    return { ok: false, error: 'Empty studio proxy response' };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export interface StudioHistoryState {
  supported: boolean;
  canUndo: boolean;
  canRedo: boolean;
}

export interface StudioBridgeHostCallbacks {
  app: App;
  getIframe: () => HTMLIFrameElement | null;
  getStudio: () => ActiveStudioPayload | null;
  getTheme: () => 'dark' | 'light';
  canCallServerTools: () => boolean;
  canOpenLinks: () => boolean;
  canUpdateModelContext: () => boolean;
  canSendMessage: () => boolean;
  onSwitchToDesktop?: () => void;
  onHistoryChange?: (history: StudioHistoryState) => void;
  onFileRevealed?: (path: string) => void;
  onToast?: (msg: string) => void;
}

export function postBridgeInit(
  iframe: HTMLIFrameElement | null,
  theme: 'dark' | 'light',
  files?: StudioFileItem[],
  frameUrl?: string,
): void {
  try {
    const targetOrigin = resolveIframeTargetOrigin(iframe, frameUrl);
    iframe?.contentWindow?.postMessage(
      {
        type: 'hi0:bridge:init',
        theme,
        locale: resolveStudioUiLocale(),
        files: files ?? [],
      },
      targetOrigin,
    );
  } catch {
    // Ignore cross-frame post failure while frame is navigating
  }
}

export function postBridgeCommand(
  iframe: HTMLIFrameElement | null,
  command: 'undo' | 'redo',
  frameUrl?: string,
): void {
  try {
    const targetOrigin = resolveIframeTargetOrigin(iframe, frameUrl);
    iframe?.contentWindow?.postMessage({ type: 'hi0:bridge:cmd', command }, targetOrigin);
  } catch {
    // Ignore cross-frame post failure
  }
}

export function wireStudioIframeBridge(cb: StudioBridgeHostCallbacks): () => void {
  const onMessage = (ev: MessageEvent) => {
    const iframe = cb.getIframe();
    if (!iframe || ev.source !== iframe.contentWindow) return;
    const studio = cb.getStudio();
    if (!isAllowedIframeEventOrigin(ev.origin, iframe, studio?.frameUrl)) return;
    const msg = ev.data as {
      type?: string;
      id?: string;
      action?: string;
      payload?: Record<string, unknown>;
      supported?: boolean;
      canUndo?: boolean;
      canRedo?: boolean;
    } | null;
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'hi0:bridge:ready') {
      postBridgeInit(iframe, cb.getTheme(), studio?.files, studio?.frameUrl);
      return;
    }

    if (msg.type === 'hi0:bridge:history') {
      cb.onHistoryChange?.({
        supported: Boolean(msg.supported),
        canUndo: Boolean(msg.canUndo),
        canRedo: Boolean(msg.canRedo),
      });
      return;
    }

    if (msg.type !== 'hi0:bridge:req' || !msg.id || !msg.action) return;
    const reqId = msg.id;
    const targetOrigin = resolveIframeTargetOrigin(iframe, studio?.frameUrl);
    const reply = (result: Record<string, unknown>) => {
      try {
        iframe.contentWindow?.postMessage({ type: 'hi0:bridge:res', id: reqId, result }, targetOrigin);
      } catch {
        // Ignore postMessage failure
      }
    };

    const payload = msg.payload ?? {};
    const action = msg.action;

    if (action === 'reveal') {
      const path = typeof payload.path === 'string' ? payload.path.trim() : '';
      void callPresentProxyRpc({
        httpUrl: studio?.httpUrl,
        token: studio?.token,
        kind: 'reveal',
        payload: { path },
        app: cb.app,
        canCallServerTools: cb.canCallServerTools(),
      }).then((r) => {
        if (r.ok && path) cb.onFileRevealed?.(path);
        if (!r.ok) cb.onToast?.(r.error || st('revealFailed'));
        reply(r);
      });
      return;
    }

    if (action === 'open_desktop_app') {
      const appId = typeof payload.app === 'string' ? payload.app.trim() : '';
      const args = Array.isArray(payload.args) ? payload.args.map(String) : [];
      void callPresentProxyRpc({
        httpUrl: studio?.httpUrl,
        token: studio?.token,
        kind: 'open_desktop_app',
        payload: { app: appId, args },
        app: cb.app,
        canCallServerTools: cb.canCallServerTools(),
      }).then((r) => {
        if (r.ok) {
          const zh = resolveStudioUiLocale() === 'zh-Hans';
          cb.onToast?.(zh ? `已在 ${appId} 中打开` : `Opened in ${appId}`);
          cb.onSwitchToDesktop?.();
        }
        reply(r);
      });
      return;
    }

    if (action === 'switch_to_desktop') {
      cb.onSwitchToDesktop?.();
      reply({ ok: true });
      return;
    }

    if (action === 'ask_ai') {
      const text = typeof payload.text === 'string' ? payload.text.trim() : '';
      const label = typeof payload.label === 'string' && payload.label.trim() ? payload.label.trim() : undefined;
      if (!text || !cb.canUpdateModelContext()) {
        reply({ ok: false, error: 'Model context attachment unavailable on this surface' });
        return;
      }
      const block: Record<string, unknown> = { type: 'text', text };
      if (label) {
        block._meta = { 'com.google.antigravity/ui': { label } };
      }
      void cb.app
        .updateModelContext({ content: [block as { type: 'text'; text: string }] })
        .then(() => {
          const zh = resolveStudioUiLocale() === 'zh-Hans';
          cb.onToast?.(
            zh
              ? `已将「${label || '参数'}」附加到下一条消息`
              : `Attached "${label || 'context'}" to your next message`,
          );
          reply({ ok: true });
        })
        .catch((err) => reply({ ok: false, error: String(err) }));
      return;
    }

    if (action === 'send_message') {
      const text = typeof payload.text === 'string' ? payload.text.trim() : '';
      if (!text || !cb.canSendMessage()) {
        reply({ ok: false, error: 'Message sending unavailable on this surface' });
        return;
      }
      void cb.app
        .sendMessage({ role: 'user', content: [{ type: 'text', text }] })
        .then(() => reply({ ok: true }))
        .catch((err) => reply({ ok: false, error: String(err) }));
      return;
    }

    if (action === 'open_link') {
      const rawUrl = typeof payload.url === 'string' ? payload.url.trim() : '';
      if (cb.canOpenLinks() && /^https?:\/\//i.test(rawUrl)) {
        void cb.app.openLink({ url: rawUrl }).then(() => reply({ ok: true })).catch(() => reply({ ok: false }));
      } else {
        reply({ ok: false, error: 'Link opening unavailable or unsupported URL' });
      }
      return;
    }

    reply({ ok: false, error: `Unknown bridge action: ${action}` });
  };

  window.addEventListener('message', onMessage);
  return () => window.removeEventListener('message', onMessage);
}

// ---------- Safe DOM-only Markdown & Offline Snapshot Fallback ----------

function renderInlineMarkdown(parent: HTMLElement, line: string): void {
  const tokenRe = /(`[^`]+`|\*\*[^*]+\*\*)/g;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(line)) !== null) {
    if (match.index > last) {
      parent.appendChild(document.createTextNode(line.slice(last, match.index)));
    }
    const tok = match[0];
    if (tok.startsWith('`') && tok.endsWith('`')) {
      const code = document.createElement('code');
      code.textContent = tok.slice(1, -1);
      parent.appendChild(code);
    } else if (tok.startsWith('**') && tok.endsWith('**')) {
      const strong = document.createElement('strong');
      strong.textContent = tok.slice(2, -2);
      parent.appendChild(strong);
    }
    last = match.index + tok.length;
  }
  if (last < line.length) {
    parent.appendChild(document.createTextNode(line.slice(last)));
  }
}

export function renderSafeMarkdown(container: HTMLElement, md: string): void {
  container.innerHTML = '';
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  let inCode = false;
  let codeLines: string[] = [];
  let listEl: HTMLUListElement | null = null;

  const flushList = () => {
    if (listEl) {
      container.appendChild(listEl);
      listEl = null;
    }
  };

  for (const rawLine of lines) {
    if (rawLine.trim().startsWith('```')) {
      flushList();
      if (!inCode) {
        inCode = true;
        codeLines = [];
      } else {
        const pre = document.createElement('pre');
        const code = document.createElement('code');
        code.textContent = codeLines.join('\n');
        pre.appendChild(code);
        container.appendChild(pre);
        inCode = false;
        codeLines = [];
      }
      continue;
    }
    if (inCode) {
      codeLines.push(rawLine);
      continue;
    }
    const trimmed = rawLine.trim();
    if (!trimmed) {
      flushList();
      continue;
    }
    const headingMatch = /^(#{1,3})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      flushList();
      const h = document.createElement(headingMatch[1]!.length === 1 ? 'h2' : 'h3');
      renderInlineMarkdown(h, headingMatch[2]!);
      container.appendChild(h);
      continue;
    }
    const listMatch = /^[-*•]\s+(.+)$/.exec(trimmed);
    if (listMatch) {
      if (!listEl) listEl = document.createElement('ul');
      const li = document.createElement('li');
      renderInlineMarkdown(li, listMatch[1]!);
      listEl.appendChild(li);
      continue;
    }
    flushList();
    const p = document.createElement('p');
    renderInlineMarkdown(p, trimmed);
    container.appendChild(p);
  }
  flushList();
}

export function renderFallbackSnapshot(
  container: HTMLElement,
  studio: ActiveStudioPayload,
  opts: {
    offlineReason?: string;
    sleeping?: boolean;
    waking?: boolean;
    onWakeStudio?: () => void;
    onRevealFile?: (path: string) => void;
  },
): void {
  container.innerHTML = '';

  const inner = document.createElement('div');
  inner.className = 'fb-inner';

  if (studio.previewDataUrl) {
    const imgWrap = document.createElement('div');
    imgWrap.className = opts.onWakeStudio ? 'fb-img-wrap fb-img-wrap--wakeable' : 'fb-img-wrap';
    const img = document.createElement('img');
    img.className = 'fb-img';
    img.src = studio.previewDataUrl;
    img.alt = studio.title || st('previewAlt');
    imgWrap.appendChild(img);
    if (opts.onWakeStudio) {
      imgWrap.addEventListener('click', () => opts.onWakeStudio?.());
    }
    inner.appendChild(imgWrap);
  }

  // Concise offline/sleeping status note (only when status exists, avoiding duplicate bottom title capsule)
  const metaText = opts.offlineReason || studio.subtitle || '';
  if (metaText) {
    const cap = document.createElement('div');
    cap.className = 'fb-ql-caption';
    const meta = document.createElement('div');
    meta.className = 'fb-ql-caption-meta';
    const dot = document.createElement('span');
    dot.className = opts.sleeping ? 'fb-ql-dot fb-ql-dot--sleep' : 'fb-ql-dot';
    meta.appendChild(dot);
    meta.appendChild(document.createTextNode(metaText));
    cap.appendChild(meta);
    inner.appendChild(cap);
  }

  if (studio.metrics && studio.metrics.length > 0) {
    const grid = document.createElement('div');
    grid.className = 'fb-metrics';
    for (const m of studio.metrics.slice(0, 6)) {
      const card = document.createElement('div');
      card.className = 'fb-metric';
      const lbl = document.createElement('div');
      lbl.className = 'fb-metric-label';
      lbl.textContent = m.label;
      const val = document.createElement('div');
      val.className = 'fb-metric-val';
      val.textContent = m.value;
      card.appendChild(lbl);
      card.appendChild(val);
      if (m.delta) {
        const d = document.createElement('div');
        d.className = 'fb-metric-delta';
        d.textContent = m.delta;
        card.appendChild(d);
      }
      grid.appendChild(card);
    }
    inner.appendChild(grid);
  }

  if (studio.markdown?.trim()) {
    const md = document.createElement('div');
    md.className = 'fb-md';
    renderSafeMarkdown(md, studio.markdown);
    inner.appendChild(md);
  }

  // Quick Look floating bottom action capsule (Wake Studio + Finder file pills)
  const hasFiles = Boolean(studio.files && studio.files.length > 0);
  if (opts.onWakeStudio || hasFiles) {
    const bar = document.createElement('div');
    bar.className = 'fb-ql-actions';
    if (opts.onWakeStudio) {
      const wakeBtn = document.createElement('button');
      wakeBtn.type = 'button';
      wakeBtn.className = 'fb-ql-btn fb-ql-btn--primary';
      wakeBtn.disabled = Boolean(opts.waking);
      wakeBtn.textContent = opts.waking
        ? st('openingStudio')
        : opts.sleeping
          ? st('reopenStudio')
          : st('openStudio');
      wakeBtn.addEventListener('click', () => opts.onWakeStudio?.());
      bar.appendChild(wakeBtn);
    }
    if (studio.files) {
      for (const f of studio.files) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'fb-ql-btn';
        btn.title = opts.onRevealFile ? `${st('showInFileManager')} · ${f.path}` : f.path;
        const sz = formatBytes(f.sizeBytes);
        btn.textContent = sz
          ? `${f.title || basenameOf(f.path)} · ${sz} ↗`
          : `${f.title || basenameOf(f.path)} ↗`;
        if (opts.onRevealFile && studio.token) {
          btn.addEventListener('click', () => opts.onRevealFile?.(f.path));
        } else {
          btn.disabled = true;
        }
        bar.appendChild(btn);
      }
    }
    inner.appendChild(bar);
  }

  container.appendChild(inner);
}
