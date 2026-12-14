import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import * as http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type * as net from 'node:net';
import { dirname, extname, join, posix, resolve, sep } from 'node:path';
import { pipeline, type Duplex } from 'node:stream';
import type { DevPortProxyManager } from './dev-port-proxy.js';
import { isLegacyTunnelUnsupportedError, isValidDevPort } from './dev-port-proxy.js';
import { deriveStudioPortlessSlug } from './declared-studios.js';
import { safeReadSharedFile, safeWriteSharedFile } from './space-config.js';
import { HI0_STUDIO_KIT_CSS, HI0_STUDIO_KIT_JS } from './studio-kit.js';

export const HI0_MCP_PRESENT_RESOURCE_URI = 'ui://hi0/present-card.html';
export const HI0_MCP_PRESENT_TOOL_NAME = 'hi0_present';
export const HI0_MCP_PRESENT_RPC_TOOL_NAME = 'hi0_present_rpc';

export function isStudioAppsEnabled(override?: boolean): boolean {
  if (typeof override === 'boolean') return override;
  const raw = (process.env.HI0_ENABLE_STUDIO_APPS ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

const DEFAULT_PRESENT_GRANT_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_STUDIO_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_MAX_ACTIVE_STUDIOS = 3;
const MAX_PRESENT_GRANTS = 256;
const MAX_LEGACY_PROXY_RES_BYTES = 64 * 1024 * 1024;
const MAX_INLINE_IMAGE_BYTES = 480 * 1024; // Keeps CallToolResult safely under Antigravity's 1 MiB cap
const MAX_PROXY_REQ_BODY_BYTES = 4 * 1024 * 1024;
const MAX_HTML_INJECT_BYTES = 2 * 1024 * 1024;
const MAX_KIT_STATE_BODY_BYTES = 32 * 1024;
const MAX_STORED_KIT_STATES = 64;
const FRAME_CSP_HEADER = 'sandbox allow-scripts allow-forms allow-downloads';
const PORTLESS_FRAME_CSP_HEADER =
  'sandbox allow-scripts allow-forms allow-downloads allow-same-origin';
const ALLOWED_PRESENT_DESKTOP_APPS: ReadonlySet<string> = new Set([
  'chromium',
  'foot',
  'pcmanfm',
  'nautilus',
  'l3afpad',
  'blender',
  'gimp',
  'inkscape',
  'libreoffice',
]);
const SAFE_STUDIO_SCRIPT_RE = /^\/workspace\/[a-zA-Z0-9._/-]+\.(?:py|mjs|js)$/;

const CONTAINER_STUDIO_SITECUSTOMIZE_PY = [
  'import os',
  'try:',
  '    import http.server as _hs',
  '    _KIT_DIR = os.path.dirname(os.path.abspath(__file__))',
  '    _ORIG_PARSE = _hs.BaseHTTPRequestHandler.parse_request',
  '    def _hi0_parse_request(self):',
  '        ok = _ORIG_PARSE(self)',
  '        if not ok:',
  '            return False',
  '        raw_p = (getattr(self, "path", "") or "").split("?", 1)[0]',
  '        if self.command in ("GET", "HEAD") and (raw_p.endswith("/__hi0/studio.css") or raw_p.endswith("/__hi0/studio.js")):',
  '            is_css = raw_p.endswith(".css")',
  '            fp = os.path.join(_KIT_DIR, "studio.css" if is_css else "studio.js")',
  '            if os.path.isfile(fp):',
  '                with open(fp, "rb") as f:',
  '                    data = f.read()',
  '                self.send_response(200)',
  '                self.send_header("Content-Type", "text/css; charset=utf-8" if is_css else "text/javascript; charset=utf-8")',
  '                self.send_header("Content-Length", str(len(data)))',
  '                self.send_header("Cache-Control", "no-store")',
  '                self.end_headers()',
  '                if self.command == "GET":',
  '                    self.wfile.write(data)',
  '                self.close_connection = True',
  '                return False',
  '        if raw_p.endswith("/__hi0/state") and self.command in ("GET", "POST"):',
  '            body = b\'{"ok":true,"data":null}\'',
  '            if self.command == "POST":',
  '                try:',
  '                    ln = int(self.headers.get("Content-Length") or "0")',
  '                    if ln > 0:',
  '                        self.rfile.read(min(ln, 65536))',
  '                except Exception:',
  '                    pass',
  '                body = b\'{"ok":true}\'',
  '            self.send_response(200)',
  '            self.send_header("Content-Type", "application/json; charset=utf-8")',
  '            self.send_header("Content-Length", str(len(body)))',
  '            self.end_headers()',
  '            self.wfile.write(body)',
  '            self.close_connection = True',
  '            return False',
  '        return True',
  '    _hs.BaseHTTPRequestHandler.parse_request = _hi0_parse_request',
  'except Exception:',
  '    pass',
  '',
].join('\n');

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
};

export interface PresentBackendGrant {
  token: string;
  sessionKey: string;
  userId: string;
  targetPort: number;
  entryPath: string;
  healthPath: string;
  scriptPath?: string;
  expiresAt: number;
}

export interface PresentAppMeta {
  httpUrl: string;
  frameUrl: string;
  token: string;
  expiresAt: number;
  port: number;
  entryPath: string;
  healthPath: string;
  canWake?: boolean;
}

export class McpPresentGrantStore {
  private readonly grantsByToken = new Map<string, PresentBackendGrant>();
  private readonly tokensBySession = new Map<string, Set<string>>();
  private readonly ttlMs: number;

  constructor(ttlMs = DEFAULT_PRESENT_GRANT_TTL_MS) {
    this.ttlMs = ttlMs;
  }

  private pruneExpired(now = Date.now()): void {
    for (const [token, grant] of this.grantsByToken) {
      if (grant.expiresAt <= now) {
        this.grantsByToken.delete(token);
        const set = this.tokensBySession.get(grant.sessionKey);
        if (set) {
          set.delete(token);
          if (set.size === 0) this.tokensBySession.delete(grant.sessionKey);
        }
      }
    }
  }

  issue(params: {
    sessionKey: string;
    userId: string;
    targetPort: number;
    entryPath: string;
    healthPath: string;
    scriptPath?: string;
  }): PresentBackendGrant {
    const now = Date.now();
    this.pruneExpired(now);

    if (this.grantsByToken.size >= MAX_PRESENT_GRANTS) {
      const oldest = this.grantsByToken.keys().next().value;
      if (oldest !== undefined) {
        const dropped = this.grantsByToken.get(oldest);
        this.grantsByToken.delete(oldest);
        if (dropped) {
          const set = this.tokensBySession.get(dropped.sessionKey);
          set?.delete(oldest);
          if (set && set.size === 0) this.tokensBySession.delete(dropped.sessionKey);
        }
      }
    }

    const token = randomBytes(32).toString('hex');
    const grant: PresentBackendGrant = {
      token,
      sessionKey: params.sessionKey,
      userId: params.userId,
      targetPort: params.targetPort,
      entryPath: params.entryPath,
      healthPath: params.healthPath,
      ...(params.scriptPath ? { scriptPath: params.scriptPath } : {}),
      expiresAt: now + this.ttlMs,
    };
    this.grantsByToken.set(token, grant);
    let set = this.tokensBySession.get(params.sessionKey);
    if (!set) {
      set = new Set<string>();
      this.tokensBySession.set(params.sessionKey, set);
    }
    set.add(token);
    return grant;
  }

  validate(candidate: string | null | undefined): PresentBackendGrant | null {
    if (!candidate || candidate.length < 16) return null;
    const now = Date.now();
    this.pruneExpired(now);
    const direct = this.grantsByToken.get(candidate);
    if (!direct || direct.expiresAt <= now) return null;
    const a = Buffer.from(direct.token, 'utf8');
    const b = Buffer.from(candidate, 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    return direct;
  }

  revokeSession(sessionKey: string): void {
    const set = this.tokensBySession.get(sessionKey);
    if (!set) return;
    for (const token of set) {
      this.grantsByToken.delete(token);
    }
    this.tokensBySession.delete(sessionKey);
  }
}

export const HI0_PRESENT_TOOL_DEFINITION = {
  name: HI0_MCP_PRESENT_TOOL_NAME,
  title: 'Hi0 Studio App',
  description:
    'Present a deliverable or mount an interactive Studio App inline in the conversation (with one-click pop-out to a full browser tab). Pass `app: { port, path, scriptPath }` pointing to your container HTTP server — Hi0 serves the offline Hi0 Studio Kit (`./__hi0/studio.css` & `./__hi0/studio.js`, with explicit async action buttons for heavy compute/export jobs and Undo/Redo via `window.hi0.kit.mount`) and injects `window.hi0` (`revealFile`, `askAI`, `sendMessage`, `openDesktopApp`, `switchToDesktop`, `theme`) plus native dark/light scrollbars. Narrow inline craft rules (~640px wide): NEVER render a second title header inside the HTML (the outer card already renders the title bar); keep fixed top controls to one compact bar (<=44px); use clean hairline editorial rows (`.hi0-editorial`) or Studio Kit stage+inspector without box-in-box clutter. Passing `scriptPath` enables Scale-to-Zero idle sleep with 0.3s Click-to-Wake. Always include `imagePath` and `files` so history stays viewable offline.',
  inputSchema: {
    type: 'object',
    properties: {
      title: { type: 'string', description: 'Clean, concise Studio or deliverable title in the user language.' },
      subtitle: {
        type: 'string',
        description: 'Optional compact metadata tag (omit unless essential; keep Studio titles clean).',
      },
      app: {
        type: 'object',
        description:
          'Container HTTP server serving your Deliverable Studio UI (recommended: load `./__hi0/studio.css` + `./__hi0/studio.js` for unified Stage + Inspector + Action Dock grammar, with live backend APIs on `./api/...`).',
        properties: {
          port: { type: 'number', description: 'Container TCP port (1024-65535).' },
          alias: { type: 'string', description: 'Optional registered DevPortProxy alias.' },
          path: { type: 'string', description: 'Entry HTML path on that port (default "/").' },
          healthPath: {
            type: 'string',
            description: 'Optional GET liveness path (default "/health", falls back to entry path).',
          },
          scriptPath: {
            type: 'string',
            description:
              'Optional container script path under /workspace/ (e.g. from `hi0.studio.serve_http()["scriptPath"]`) enabling automatic Scale-to-Zero idle stop and one-click Wake Studio.',
          },
        },
        additionalProperties: false,
      },
      height: {
        type: 'number',
        description: 'Optional preferred height in px (360-780) when rendered inline on non-side-pane hosts.',
      },
      imagePath: {
        type: 'string',
        description:
          'Optional workspace image path (e.g. "/workspace/out/preview.jpg") embedded as an offline-safe snapshot.',
      },
      markdown: { type: 'string', description: 'Optional crisp Markdown summary for static preview / offline fallback.' },
      metrics: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            label: { type: 'string' },
            value: { type: 'string' },
            delta: { type: 'string' },
          },
          required: ['label', 'value'],
          additionalProperties: false,
        },
      },
      files: {
        type: 'array',
        description: 'Deliverable files inside /workspace shown in the Studio header for one-click Finder reveal.',
        items: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            title: { type: 'string' },
            sizeBytes: { type: 'number' },
          },
          required: ['path'],
          additionalProperties: false,
        },
      },
      openUrl: { type: 'string', description: 'Optional http/https URL for the Open button.' },
    },
    required: ['title'],
    additionalProperties: false,
  },
  _meta: {
    ui: { resourceUri: HI0_MCP_PRESENT_RESOURCE_URI },
    'ui/resourceUri': HI0_MCP_PRESENT_RESOURCE_URI,
  },
} as const;

export const HI0_PRESENT_RPC_TOOL_DEFINITION = {
  name: HI0_MCP_PRESENT_RPC_TOOL_NAME,
  description:
    'Internal MCP App bridge: proxy Deliverable Studio hydration, health checks, Scale-to-Zero sleep/wake, host Finder reveal, and desktop app handoff.',
  inputSchema: {
    type: 'object',
    properties: {
      presentToken: { type: 'string' },
      token: { type: 'string' },
      grantToken: { type: 'string' },
      kind: { type: 'string', enum: ['health', 'reveal', 'open_desktop_app', 'hydrate', 'wake', 'sleep'] },
      payload: { type: 'object' },
    },
    required: ['kind'],
    additionalProperties: false,
  },
  _meta: {
    ui: { visibility: ['app'] },
  },
} as const;

export function sanitizeStudioScriptPath(
  workspaceDir: string | undefined,
  raw: unknown,
): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return undefined;
  const normalized = trimmed.startsWith('/workspace/')
    ? trimmed
    : trimmed.startsWith('/')
      ? ''
      : `/workspace/${trimmed.replace(/^\.\/+/, '')}`;
  if (!normalized || normalized.includes('..') || !SAFE_STUDIO_SCRIPT_RE.test(normalized)) {
    return undefined;
  }
  if (workspaceDir && !resolveConfinedWorkspaceFile(workspaceDir, normalized)) {
    return undefined;
  }
  return normalized;
}

export function sanitizeBackendPath(raw: unknown, fallback: string): string | null {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/') || trimmed.length > 512) return null;
  if (/[\r\n\0]/.test(trimmed) || trimmed.includes('..') || trimmed.startsWith('//')) {
    return null;
  }
  return trimmed;
}

function sanitizeOpenUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
  } catch {
    // Reject non-http(s) URLs
  }
  return undefined;
}

function resolveConfinedWorkspaceFile(workspaceDir: string | undefined, rawPath: string): string | null {
  if (!workspaceDir) return null;
  const cleaned = rawPath.trim().replace(/^\/workspace\/?/, '').replace(/^\/+/, '');
  if (!cleaned || cleaned.includes('\0')) return null;
  try {
    const rootReal = realpathSync(workspaceDir);
    const candidate = resolve(rootReal, cleaned);
    if (candidate !== rootReal && !candidate.startsWith(rootReal + sep)) {
      return null;
    }
    if (!existsSync(candidate)) return null;
    const realTarget = realpathSync(candidate);
    if (realTarget !== rootReal && !realTarget.startsWith(rootReal + sep)) {
      return null;
    }
    return realTarget;
  } catch {
    return null;
  }
}

function loadPreviewImageSnapshot(
  workspaceDir: string | undefined,
  rawImagePath: string,
): { previewDataUrl?: string; previewNote?: string } {
  const fullPath = resolveConfinedWorkspaceFile(workspaceDir, rawImagePath);
  if (!fullPath) {
    return { previewNote: `Preview file not found in workspace: ${rawImagePath}` };
  }
  const ext = extname(fullPath).toLowerCase();
  const mime = IMAGE_MIME_BY_EXT[ext];
  if (!mime) {
    return { previewNote: `Unsupported preview image format: ${ext || 'unknown'}` };
  }
  try {
    const st = statSync(fullPath);
    if (!st.isFile()) return { previewNote: 'Preview target is not a file.' };
    if (st.size > MAX_INLINE_IMAGE_BYTES) {
      return {
        previewNote: `Preview image (${(st.size / 1024).toFixed(0)} KB) exceeds inline snapshot cap (${Math.round(MAX_INLINE_IMAGE_BYTES / 1024)} KB).`,
      };
    }
    const bytes = readFileSync(fullPath);
    return {
      previewDataUrl: `data:${mime};base64,${bytes.toString('base64')}`,
    };
  } catch {
    return { previewNote: 'Failed to read preview image.' };
  }
}

export interface PersistedStudioKitState {
  state: Record<string, string | number | boolean>;
  stageView?: string;
  updatedAt: number;
}

export interface BridgeInjectionOptions {
  initialTheme?: 'light' | 'dark';
  initialKitState?: PersistedStudioKitState | null;
  standaloneToken?: string;
}

function serializeInlineScriptJson(value: unknown): string {
  return JSON.stringify(value ?? null)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function sanitizePersistedKitState(raw: unknown): PersistedStudioKitState | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const rawState = obj.state;
  const cleanState: Record<string, string | number | boolean> = {};
  if (rawState && typeof rawState === 'object' && !Array.isArray(rawState)) {
    const entries = Object.entries(rawState as Record<string, unknown>).slice(0, 48);
    for (const [k, v] of entries) {
      const key = k.trim().slice(0, 64);
      if (!key) continue;
      if (typeof v === 'boolean') {
        cleanState[key] = v;
      } else if (typeof v === 'number' && Number.isFinite(v)) {
        cleanState[key] = v;
      } else if (typeof v === 'string') {
        cleanState[key] = v.slice(0, 512);
      }
    }
  }
  const stageView =
    typeof obj.stageView === 'string' && obj.stageView.trim()
      ? obj.stageView.trim().slice(0, 64)
      : undefined;
  return {
    state: cleanState,
    ...(stageView ? { stageView } : {}),
    updatedAt: Date.now(),
  };
}

function buildInjectedBridgeScript(baseHref: string, opts?: BridgeInjectionOptions): string {
  const safeBaseHref = baseHref.replace(/["<>]/g, '');
  const explicitThemeJson =
    opts?.initialTheme === 'light' || opts?.initialTheme === 'dark'
      ? JSON.stringify(opts.initialTheme)
      : 'null';
  const savedStateJson = serializeInlineScriptJson(opts?.initialKitState ?? null);
  const explicitTokenJson =
    typeof opts?.standaloneToken === 'string' && opts.standaloneToken
      ? JSON.stringify(opts.standaloneToken)
      : '""';
  const bridgeJs = `(function(){
if(window.hi0&&window.hi0.__bridge)return;
var pending={};var seq=0;var themeListeners=[];var cmdListeners=[];
var standalone=(function(){try{return window.parent===window;}catch(_){return false;}})();
var frameMatch=/^\\/api\\/mcp-app-proxy\\/frame\\/([^\\/]+)/.exec(location.pathname||'');
var standaloneToken=frameMatch?decodeURIComponent(frameMatch[1]):${explicitTokenJson};
var explicitTheme=${explicitThemeJson};
var sysLight=Boolean(window.matchMedia&&window.matchMedia('(prefers-color-scheme: light)').matches);
var defaultTheme=explicitTheme||(sysLight?'light':'dark');
function stampTheme(t){
  document.documentElement.dataset.theme=t;
  document.documentElement.dataset.hi0Theme=t;
  document.documentElement.style.colorScheme=t==='light'?'light':'dark';
}
stampTheme(defaultTheme);
var hi0={
  __bridge:true,
  isStandalone:standalone,
  theme:defaultTheme,
  initialKitState:${savedStateJson},
  files:[],
  onThemeChange:function(fn){if(typeof fn==='function'){themeListeners.push(fn);fn(hi0.theme);}},
  onCommand:function(fn){if(typeof fn==='function'){cmdListeners.push(fn);}},
  setHistoryState:function(info){
    if(standalone||!info||typeof info!=='object')return;
    try{window.parent.postMessage({type:'hi0:bridge:history',supported:Boolean(info.supported),canUndo:Boolean(info.canUndo),canRedo:Boolean(info.canRedo)},'*');}catch(_){}
  },
  saveKitState:function(snap){
    if(!snap||typeof snap!=='object')return Promise.resolve({ok:false});
    hi0.initialKitState=snap;
    return fetch('./__hi0/state',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(snap)}).then(function(r){return r.json().catch(function(){return {ok:r.ok};});}).catch(function(){return {ok:false};});
  },
  _call:function(action,payload){
    if(standalone&&standaloneToken&&(action==='reveal'||action==='open_desktop_app')){
      var ep=action==='reveal'?'/api/mcp-app-proxy/reveal':'/api/mcp-app-proxy/open-desktop';
      return fetch(ep,{method:'POST',headers:{'Content-Type':'application/json','X-Hi0-Present-Token':standaloneToken},body:JSON.stringify(payload||{})}).then(function(r){return r.json().catch(function(){return {ok:r.ok};});}).catch(function(e){return {ok:false,error:String(e)};});
    }
    if(standalone&&action==='open_link'&&payload&&payload.url){
      try{window.open(String(payload.url),'_blank','noopener');return Promise.resolve({ok:true});}catch(e){return Promise.resolve({ok:false,error:String(e)});}
    }
    return new Promise(function(resolve){
      var id='h'+(++seq)+'_'+Date.now();
      pending[id]=resolve;
      try{window.parent.postMessage({type:'hi0:bridge:req',id:id,action:action,payload:payload||{}},'*');}
      catch(e){delete pending[id];resolve({ok:false,error:String(e)});}
      setTimeout(function(){if(pending[id]){delete pending[id];resolve({ok:false,error:'timeout'});}},15000);
    });
  },
  revealFile:function(path){return hi0._call('reveal',{path:String(path||'')});},
  askAI:function(text,label){return hi0._call('ask_ai',{text:String(text||''),label:label?String(label):undefined});},
  sendMessage:function(text){return hi0._call('send_message',{text:String(text||'')});},
  openDesktopApp:function(app,args){return hi0._call('open_desktop_app',{app:String(app||''),args:Array.isArray(args)?args.map(String):[]});},
  switchToDesktop:function(){return hi0._call('switch_to_desktop',{});},
  openLink:function(url){return hi0._call('open_link',{url:String(url||'')});}
};
window.addEventListener('message',function(ev){
  var d=ev.data;if(!d||typeof d!=='object')return;
  if(d.type==='hi0:bridge:res'&&d.id&&pending[d.id]){var fn=pending[d.id];delete pending[d.id];fn(d.result||{ok:true});}
  else if(d.type==='hi0:bridge:init'){
    if(d.theme==='light'||d.theme==='dark'){hi0.theme=d.theme;stampTheme(d.theme);themeListeners.forEach(function(fn){try{fn(d.theme);}catch(_){}});}
    if(Array.isArray(d.files))hi0.files=d.files;
  }
  else if(d.type==='hi0:bridge:cmd'&&typeof d.command==='string'){
    cmdListeners.forEach(function(fn){try{fn(d.command);}catch(_){}});
  }
});
window.hi0=hi0;
try{window.parent.postMessage({type:'hi0:bridge:ready'},'*');}catch(_){}
})();`;
  const hygieneCss = [
    ':root{color-scheme:dark;}',
    ':root[data-theme="light"],:root[data-hi0-theme="light"]{color-scheme:light;}',
    '*{scrollbar-width:thin;scrollbar-color:rgba(196,226,248,0.18) transparent;}',
    ':root[data-theme="light"] *,:root[data-hi0-theme="light"] *{scrollbar-color:rgba(17,19,24,0.16) transparent;}',
    '*::-webkit-scrollbar{width:6px;height:6px;}',
    '*::-webkit-scrollbar-track{background:transparent;}',
    '*::-webkit-scrollbar-thumb{background:rgba(196,226,248,0.18);border-radius:999px;}',
    '*::-webkit-scrollbar-thumb:hover{background:rgba(196,226,248,0.3);}',
    ':root[data-theme="light"] *::-webkit-scrollbar-thumb,:root[data-hi0-theme="light"] *::-webkit-scrollbar-thumb{background:rgba(17,19,24,0.16);}',
    ':root[data-theme="light"] *::-webkit-scrollbar-thumb:hover,:root[data-hi0-theme="light"] *::-webkit-scrollbar-thumb:hover{background:rgba(17,19,24,0.28);}',
  ].join('');
  return `<base href="${safeBaseHref}"><style data-hi0-frame-hygiene>${hygieneCss}</style><script>${bridgeJs}</script>`;
}

export function injectHi0BridgeIntoHtml(
  html: string,
  baseHref: string,
  opts?: BridgeInjectionOptions,
): string {
  const snippet = buildInjectedBridgeScript(baseHref, opts);
  // Avoid adding duplicate <base> if the page already defines one
  const hasBase = /<base\b/i.test(html);
  const toInsert = hasBase ? snippet.replace(/<base[^>]*>/i, '') : snippet;
  if (/<head\b[^>]*>/i.test(html)) {
    return html.replace(/<head\b[^>]*>/i, (m) => `${m}\n${toInsert}`);
  }
  if (/<html\b[^>]*>/i.test(html)) {
    return html.replace(/<html\b[^>]*>/i, (m) => `${m}\n<head>${toInsert}</head>`);
  }
  return `${toInsert}\n${html}`;
}

function readRawRequestBody(req: IncomingMessage, maxBytes = MAX_PROXY_REQ_BODY_BYTES): Promise<Buffer> {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        rejectPromise(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => resolvePromise(Buffer.concat(chunks)));
    req.on('error', rejectPromise);
  });
}

export interface McpPresentControllerDeps {
  devPortProxy: Pick<
    DevPortProxyManager,
    'resolveGuestBackendPort' | 'requestGuestJson' | 'requestGuestHttp'
  > & {
    openTunnel?: (guestPort: number) => Promise<{ socket: net.Socket; initialData: Buffer }>;
  };
  grantStore: McpPresentGrantStore;
  getWorkspaceDir: () => string | undefined;
  getHttpOrigin: () => string;
  readJsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  revealWorkspaceFile?: (absoluteHostPath: string) => Promise<void>;
  launchDesktopApp?: (app: string, args: string[]) => Promise<{ ok: boolean; error?: string }>;
  canLaunchDesktopApp?: () => boolean | { ok: boolean; error?: string };
  arbiter?: {
    getSnapshot: () => { state: string; locked?: boolean; idleYielded?: boolean };
  };
  stopStudioBackend?: (target: { port: number; scriptPath?: string }) => Promise<void>;
  reconcileOrphanedStudios?: (opts: {
    activePorts: number[];
    idleTimeoutMs: number;
    maxActiveStudios: number;
  }) => Promise<number>;
  wakeStudioBackend?: (target: {
    port: number;
    scriptPath: string;
    healthPath: string;
    entryPath: string;
  }) => Promise<{ ok: boolean; error?: string }>;
  onPresentDelivered?: (record: {
    presentationId: string;
    slug?: string;
    kind: 'app' | 'card';
    title: string;
    subtitle?: string;
    port?: number;
    entryPath?: string;
    healthPath?: string;
    scriptPath?: string;
    imagePath?: string;
    files?: Array<{ path: string; title?: string }>;
    sessionKey: string;
    userId: string;
  }) => void;
  resolvePersistedPresentation?: (presentationId: string) => {
    port: number;
    entryPath: string;
    healthPath: string;
    scriptPath?: string;
    userId?: string;
  } | null;
  resolvePersistedStudioBySlug?: (slug: string) => {
    port: number;
    entryPath: string;
    healthPath: string;
    scriptPath?: string;
    userId?: string;
  } | null;
  idleTimeoutMs?: number;
  maxActiveStudios?: number;
}

const MAX_STORED_PRESENTATIONS = 64;

function rewriteProxyLocationHeader(
  rawLoc: string,
  framePrefix: string,
  token: string,
  subPath: string,
  guestPort: number,
): string {
  const trimmed = rawLoc.replace(/[\r\n\0]/g, '').trim();
  if (!trimmed) return trimmed;
  const scopedBase = `${framePrefix}${token}`;
  if (trimmed.startsWith(`${scopedBase}/`) || trimmed === scopedBase) {
    return trimmed;
  }
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    return `${scopedBase}${trimmed}`;
  }
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const hostLow = parsed.hostname.toLowerCase();
      const portNum = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
      if (
        (hostLow === '127.0.0.1' || hostLow === 'localhost' || hostLow.endsWith('.hi0.localhost')) &&
        portNum === guestPort
      ) {
        return `${scopedBase}${parsed.pathname || '/'}${parsed.search}${parsed.hash}`;
      }
    } catch {
      return trimmed;
    }
    return trimmed;
  }
  if (!trimmed.includes('://') && !trimmed.startsWith('//')) {
    const dirPath = subPath.endsWith('/') ? subPath : subPath.slice(0, subPath.lastIndexOf('/') + 1) || '/';
    const qHashIdx = trimmed.search(/[?#]/);
    const relPathPart = qHashIdx === -1 ? trimmed : trimmed.slice(0, qHashIdx);
    const suffixPart = qHashIdx === -1 ? '' : trimmed.slice(qHashIdx);
    const joined = posix.normalize(posix.join(dirPath, relPathPart));
    if (joined.startsWith('/') && !joined.startsWith('/..')) {
      return `${scopedBase}${joined}${suffixPart}`;
    }
  }
  return trimmed;
}

function buildStudioUpgradeRawHeaders(
  req: IncomingMessage,
  targetPath: string,
  guestPort: number,
): string {
  const lines: string[] = [`GET ${targetPath} HTTP/1.1`];
  const raw = req.rawHeaders;
  let hasHost = false;
  for (let i = 0; i < raw.length; i += 2) {
    const key = raw[i];
    const val = (raw[i + 1] ?? '').replace(/[\r\n\0]/g, '');
    const low = key.toLowerCase();
    if (low === 'host') {
      lines.push(`Host: 127.0.0.1:${guestPort}`);
      hasHost = true;
      continue;
    }
    if (low === 'origin') {
      lines.push(`Origin: http://127.0.0.1:${guestPort}`);
      continue;
    }
    lines.push(`${key}: ${val}`);
  }
  if (!hasHost) {
    lines.push(`Host: 127.0.0.1:${guestPort}`);
  }
  return `${lines.join('\r\n')}\r\n\r\n`;
}

export function createMcpPresentController(deps: McpPresentControllerDeps) {
  const presentationsById = new Map<string, PresentAppMeta>();
  const presentationOwnersById = new Map<string, string>();
  const presentationIdsBySession = new Map<string, Set<string>>();
  const revokedPresentationIds = new Set<string>();
  const kitStateByKey = new Map<string, PersistedStudioKitState>();
  const activeStudios = new Map<number, { port: number; scriptPath?: string; lastActivityAt: number }>();
  const wakeInFlight = new Map<
    number,
    Promise<{ ok: boolean; status: number; data?: unknown; error?: string }>
  >();
  const studiosBySlug = new Map<
    string,
    {
      port: number;
      entryPath: string;
      healthPath: string;
      scriptPath?: string;
      userId: string;
    }
  >();
  let syncedStudioKitWorkspace = '';

  const buildLocalPortlessStudioUrl = (
    httpOrigin: string,
    slug: string,
    normalizedEntry: string,
  ): string | undefined => {
    try {
      const parsed = new URL(httpOrigin);
      const hostLow = parsed.hostname.toLowerCase();
      if (
        parsed.protocol === 'http:' &&
        (hostLow === '127.0.0.1' ||
          hostLow === 'localhost' ||
          hostLow === 'hi0.localhost' ||
          hostLow.endsWith('.hi0.localhost'))
      ) {
        const portSuffix = parsed.port ? `:${parsed.port}` : '';
        return `http://${slug}.hi0.localhost${portSuffix}${normalizedEntry}`;
      }
    } catch {
      // Fall back to undefined on invalid/non-local origin
    }
    return undefined;
  };

  const ensureWorkspaceStudioKitSynced = (wsDir: string | undefined): void => {
    if (!wsDir || !wsDir.trim() || syncedStudioKitWorkspace === wsDir || !existsSync(wsDir)) return;
    try {
      safeWriteSharedFile(wsDir, '.hi0/studio-kit/studio.css', HI0_STUDIO_KIT_CSS, {
        createParents: true,
      });
      safeWriteSharedFile(wsDir, '.hi0/studio-kit/studio.js', HI0_STUDIO_KIT_JS, {
        createParents: true,
      });
      safeWriteSharedFile(
        wsDir,
        '.hi0/studio-kit/sitecustomize.py',
        CONTAINER_STUDIO_SITECUSTOMIZE_PY,
        { createParents: true },
      );
      syncedStudioKitWorkspace = wsDir;
    } catch {
      // Non-fatal in read-only or ephemeral test workspaces
    }
  };
  const idleTimeoutMs = deps.idleTimeoutMs ?? DEFAULT_STUDIO_IDLE_TIMEOUT_MS;
  const maxActiveStudios = Math.max(1, deps.maxActiveStudios ?? DEFAULT_MAX_ACTIVE_STUDIOS);

  const kitStateKeyForGrant = (grant: PresentBackendGrant): string =>
    `${grant.scriptPath || `port:${grant.targetPort}`}:${grant.entryPath}`;

  const resolveConfinedKitStateTarget = (
    grant: PresentBackendGrant,
  ): { rootReal: string; diskFile: string } | null => {
    if (!grant.scriptPath) return null;
    const wsDir = deps.getWorkspaceDir();
    if (!wsDir || !existsSync(wsDir)) return null;
    try {
      const rootReal = realpathSync(wsDir);
      const cleaned = grant.scriptPath.trim().replace(/^\/workspace\/?/, '').replace(/^\/+/, '');
      if (!cleaned || cleaned.includes('\0') || cleaned.includes('..')) return null;
      const lexicalScript = resolve(rootReal, cleaned);
      if (!lexicalScript.startsWith(rootReal + sep)) return null;
      // Reject if the script itself or any ancestor directory is a symlink
      const relParts = cleaned.split('/').filter(Boolean);
      let cur = rootReal;
      for (let i = 0; i < relParts.length; i += 1) {
        cur = join(cur, relParts[i]!);
        const lst = lstatSync(cur);
        if (lst.isSymbolicLink()) return null;
        if (i < relParts.length - 1 && !lst.isDirectory()) return null;
        if (i === relParts.length - 1 && !lst.isFile()) return null;
      }
      const scriptDir = realpathSync(dirname(lexicalScript));
      if (!scriptDir.startsWith(rootReal + sep)) return null;
      // Only persist alongside studio subdirectory scripts (never clutter workspace root)
      if (scriptDir === rootReal) return null;
      return { rootReal, diskFile: join(scriptDir, '.hi0-kit-state.json') };
    } catch {
      return null;
    }
  };

  const readKitStateForGrant = (grant: PresentBackendGrant): PersistedStudioKitState | null => {
    const key = kitStateKeyForGrant(grant);
    const mem = kitStateByKey.get(key);
    if (mem) return mem;
    const target = resolveConfinedKitStateTarget(grant);
    if (!target) return null;
    try {
      const rawBuf = safeReadSharedFile(target.rootReal, target.diskFile, {
        maxBytes: MAX_KIT_STATE_BODY_BYTES,
      });
      const parsed = JSON.parse(rawBuf.toString('utf8')) as unknown;
      const clean = sanitizePersistedKitState(parsed);
      if (clean) {
        if (kitStateByKey.size >= MAX_STORED_KIT_STATES) {
          const oldest = kitStateByKey.keys().next().value;
          if (oldest !== undefined) kitStateByKey.delete(oldest);
        }
        kitStateByKey.set(key, clean);
      }
      return clean;
    } catch {
      return null;
    }
  };

  const saveKitStateForGrant = (grant: PresentBackendGrant, next: PersistedStudioKitState): void => {
    const key = kitStateKeyForGrant(grant);
    kitStateByKey.delete(key);
    if (kitStateByKey.size >= MAX_STORED_KIT_STATES) {
      const oldest = kitStateByKey.keys().next().value;
      if (oldest !== undefined) kitStateByKey.delete(oldest);
    }
    kitStateByKey.set(key, next);
    const target = resolveConfinedKitStateTarget(grant);
    if (target) {
      try {
        safeWriteSharedFile(target.rootReal, target.diskFile, JSON.stringify(next));
      } catch {
        // Non-fatal if workspace is read-only or a hostile symlink was rejected
      }
    }
  };

  const touchStudioPort = (port: number, scriptPath?: string): void => {
    const existing = activeStudios.get(port);
    activeStudios.set(port, {
      port,
      scriptPath: scriptPath || existing?.scriptPath,
      lastActivityAt: Date.now(),
    });
  };

  const enforceStudioLruCap = (keepPort: number): void => {
    if (activeStudios.size <= maxActiveStudios) return;
    const candidates = [...activeStudios.values()]
      .filter((s) => s.port !== keepPort)
      .sort((a, b) => a.lastActivityAt - b.lastActivityAt);
    while (activeStudios.size > maxActiveStudios && candidates.length > 0) {
      const victim = candidates.shift()!;
      activeStudios.delete(victim.port);
      if (deps.stopStudioBackend) {
        void deps.stopStudioBackend({ port: victim.port, scriptPath: victim.scriptPath }).catch(() => undefined);
      }
    }
  };

  const sweepIdleStudios = (now = Date.now()): number => {
    if (!deps.stopStudioBackend || idleTimeoutMs <= 0) return 0;
    let stopped = 0;
    for (const [port, entry] of activeStudios) {
      if (now - entry.lastActivityAt >= idleTimeoutMs) {
        activeStudios.delete(port);
        stopped += 1;
        void deps.stopStudioBackend({ port: entry.port, scriptPath: entry.scriptPath }).catch(() => undefined);
      }
    }
    return stopped;
  };

  let lastOrphanReconcileAt = 0;
  const ORPHAN_RECONCILE_MIN_INTERVAL_MS = 120_000;

  const reconcileOrphans = async (force = false): Promise<number> => {
    if (!deps.reconcileOrphanedStudios || idleTimeoutMs <= 0) return 0;
    const now = Date.now();
    if (!force && now - lastOrphanReconcileAt < ORPHAN_RECONCILE_MIN_INTERVAL_MS) return 0;
    lastOrphanReconcileAt = now;
    try {
      return await deps.reconcileOrphanedStudios({
        activePorts: [...activeStudios.keys()],
        idleTimeoutMs,
        maxActiveStudios,
      });
    } catch {
      return 0;
    }
  };

  const sweepTimer =
    (deps.stopStudioBackend || deps.reconcileOrphanedStudios) && idleTimeoutMs > 0
      ? setInterval(() => {
          sweepIdleStudios();
          void reconcileOrphans(false);
        }, Math.min(60_000, Math.max(1_000, Math.floor(idleTimeoutMs / 2))))
      : null;
  sweepTimer?.unref?.();

  // Reap orphaned Studio/Blender processes left over across Hub restarts once runtime settles
  const bootReconcileTimer =
    deps.reconcileOrphanedStudios && idleTimeoutMs > 0
      ? setTimeout(() => {
          void reconcileOrphans(true);
        }, 6_000)
      : null;
  bootReconcileTimer?.unref?.();

  const dispose = (): void => {
    if (sweepTimer) clearInterval(sweepTimer);
    if (bootReconcileTimer) clearTimeout(bootReconcileTimer);
  };

  const listActiveStudios = () => [...activeStudios.values()];

  const rememberPresentationMeta = (
    id: string,
    meta: PresentAppMeta,
    sessionKey?: string,
    ownerUserId?: string,
  ): void => {
    if (presentationsById.size >= MAX_STORED_PRESENTATIONS) {
      const oldest = presentationsById.keys().next().value;
      if (oldest !== undefined) {
        presentationsById.delete(oldest);
        presentationOwnersById.delete(oldest);
      }
    }
    presentationsById.set(id, meta);
    if (ownerUserId) {
      presentationOwnersById.set(id, ownerUserId);
    }
    if (sessionKey) {
      let set = presentationIdsBySession.get(sessionKey);
      if (!set) {
        set = new Set<string>();
        presentationIdsBySession.set(sessionKey, set);
      }
      set.add(id);
    }
  };

  const revokeSession = (sessionKey: string): void => {
    deps.grantStore.revokeSession(sessionKey);
    const ids = presentationIdsBySession.get(sessionKey);
    if (ids) {
      for (const id of ids) {
        revokedPresentationIds.add(id);
        presentationsById.delete(id);
        presentationOwnersById.delete(id);
      }
      presentationIdsBySession.delete(sessionKey);
    }
  };

  const handlePresentToolCall = async (
    args: Record<string, unknown>,
    ctx: { sessionKey: string; userId: string; resourceUri?: string },
  ): Promise<{
    isError: boolean;
    content: Array<Record<string, unknown>>;
    structuredContent: Record<string, unknown>;
    _meta?: Record<string, unknown>;
  }> => {
    const title = typeof args.title === 'string' ? args.title.trim().slice(0, 140) : '';
    if (!title) {
      const err = { ok: false, error: 'hi0_present requires a non-empty `title`.' };
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify(err) }],
        structuredContent: err,
      };
    }

    const subtitle = typeof args.subtitle === 'string' ? args.subtitle.trim().slice(0, 200) : undefined;
    const markdown = typeof args.markdown === 'string' ? args.markdown.slice(0, 16_000) : undefined;
    const height =
      typeof args.height === 'number' && Number.isFinite(args.height)
        ? Math.max(360, Math.min(780, Math.round(args.height)))
        : undefined;
    const workspaceDir = deps.getWorkspaceDir();
    if (args.app) {
      ensureWorkspaceStudioKitSynced(workspaceDir);
    }

    const imageSnap =
      typeof args.imagePath === 'string' && args.imagePath.trim()
        ? loadPreviewImageSnapshot(workspaceDir, args.imagePath.trim())
        : {};

    const metrics = Array.isArray(args.metrics)
      ? args.metrics
          .filter(
            (m): m is { label: string; value: string; delta?: string } =>
              Boolean(
                m &&
                  typeof m === 'object' &&
                  typeof (m as { label?: unknown }).label === 'string' &&
                  typeof (m as { value?: unknown }).value === 'string',
              ),
          )
          .slice(0, 6)
          .map((m) => ({
            label: m.label.slice(0, 64),
            value: m.value.slice(0, 64),
            ...(typeof m.delta === 'string' && m.delta.trim() ? { delta: m.delta.trim().slice(0, 32) } : {}),
          }))
      : undefined;

    const files = Array.isArray(args.files)
      ? args.files
          .filter(
            (f): f is { path: string; title?: string } =>
              Boolean(f && typeof f === 'object' && typeof (f as { path?: unknown }).path === 'string'),
          )
          .slice(0, 12)
          .map((f) => {
            const confined = resolveConfinedWorkspaceFile(workspaceDir, f.path);
            let sizeBytes: number | undefined;
            if (confined) {
              try {
                const st = statSync(confined);
                if (st.isFile()) sizeBytes = st.size;
              } catch {
                // Ignore stat failure
              }
            }
            return {
              path: f.path.trim(),
              ...(typeof f.title === 'string' && f.title.trim() ? { title: f.title.trim().slice(0, 80) } : {}),
              ...(sizeBytes !== undefined ? { sizeBytes } : {}),
            };
          })
      : undefined;

    let presentMeta: PresentAppMeta | undefined;
    let resolvedScriptPath: string | undefined;
    let resolvedStudioSlug: string | undefined;
    let hasApp = false;
    let openUrl = sanitizeOpenUrl(args.openUrl);

    if (args.app && typeof args.app === 'object' && !Array.isArray(args.app)) {
      const a = args.app as {
        port?: unknown;
        alias?: unknown;
        path?: unknown;
        healthPath?: unknown;
        scriptPath?: unknown;
      };
      const entryPath = sanitizeBackendPath(a.path, '/');
      const healthPath = sanitizeBackendPath(a.healthPath, '/health');
      if (!entryPath || !healthPath) {
        const err = { ok: false, error: 'Invalid app.path or app.healthPath.' };
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify(err) }],
          structuredContent: err,
        };
      }
      const rawPort = typeof a.port === 'number' && Number.isInteger(a.port) ? a.port : undefined;
      const rawAlias = typeof a.alias === 'string' ? a.alias.trim() : undefined;
      if (rawPort !== undefined && !isValidDevPort(rawPort)) {
        const err = { ok: false, error: `Invalid or reserved app port: ${rawPort}` };
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify(err) }],
          structuredContent: err,
        };
      }
      const resolvedPort = await deps.devPortProxy.resolveGuestBackendPort({
        port: rawPort,
        alias: rawAlias,
      });
      if (!resolvedPort) {
        const err = { ok: false, error: 'Unable to resolve container app port or alias.' };
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify(err) }],
          structuredContent: err,
        };
      }

      const scriptPath = sanitizeStudioScriptPath(workspaceDir, a.scriptPath);
      resolvedScriptPath = scriptPath;
      const canWake = Boolean(scriptPath && deps.wakeStudioBackend);

      const grant = deps.grantStore.issue({
        sessionKey: ctx.sessionKey,
        userId: ctx.userId,
        targetPort: resolvedPort,
        entryPath,
        healthPath,
        ...(scriptPath ? { scriptPath } : {}),
      });
      touchStudioPort(resolvedPort, scriptPath);
      enforceStudioLruCap(resolvedPort);
      const httpUrl = deps.getHttpOrigin().replace(/\/+$/, '');
      const normalizedEntry = entryPath.startsWith('/') ? entryPath : `/${entryPath}`;
      const frameUrl = `${httpUrl}/api/mcp-app-proxy/frame/${grant.token}${normalizedEntry}`;
      const studioSlug = deriveStudioPortlessSlug({
        alias: rawAlias,
        title,
        scriptPath,
        port: resolvedPort,
      });
      resolvedStudioSlug = studioSlug;
      studiosBySlug.set(studioSlug, {
        port: resolvedPort,
        entryPath: normalizedEntry,
        healthPath,
        ...(scriptPath ? { scriptPath } : {}),
        userId: ctx.userId,
      });
      if (!openUrl) {
        openUrl = buildLocalPortlessStudioUrl(httpUrl, studioSlug, normalizedEntry);
      }
      presentMeta = {
        httpUrl,
        frameUrl,
        token: grant.token,
        expiresAt: grant.expiresAt,
        port: resolvedPort,
        entryPath: normalizedEntry,
        healthPath,
        ...(canWake ? { canWake: true } : {}),
      };
      hasApp = true;
    }

    const kind: 'app' | 'card' = hasApp ? 'app' : 'card';
    const presentationId = `pres_${Date.now().toString(36)}_${randomBytes(16).toString('hex')}`;

    if (presentMeta) {
      rememberPresentationMeta(presentationId, presentMeta, ctx.sessionKey, ctx.userId);
    }

    const rawImagePath =
      typeof args.imagePath === 'string' && args.imagePath.trim() ? args.imagePath.trim() : undefined;
    deps.onPresentDelivered?.({
      presentationId,
      ...(resolvedStudioSlug ? { slug: resolvedStudioSlug } : {}),
      kind,
      title,
      ...(subtitle ? { subtitle } : {}),
      ...(presentMeta
        ? {
            port: presentMeta.port,
            entryPath: presentMeta.entryPath,
            healthPath: presentMeta.healthPath,
          }
        : {}),
      ...(resolvedScriptPath ? { scriptPath: resolvedScriptPath } : {}),
      ...(rawImagePath ? { imagePath: rawImagePath } : {}),
      ...(files && files.length > 0
        ? { files: files.map((f) => ({ path: f.path, ...(f.title ? { title: f.title } : {}) })) }
        : {}),
      sessionKey: ctx.sessionKey,
      userId: ctx.userId,
    });

    const structuredContent: Record<string, unknown> = {
      ok: true,
      id: presentationId,
      kind,
      title,
      ...(subtitle ? { subtitle } : {}),
      ...(height ? { height } : {}),
      ...(presentMeta?.canWake ? { canWake: true } : {}),
      ...(imageSnap.previewDataUrl ? { previewDataUrl: imageSnap.previewDataUrl } : {}),
      ...(imageSnap.previewNote ? { previewNote: imageSnap.previewNote } : {}),
      ...(markdown ? { markdown } : {}),
      ...(metrics && metrics.length > 0 ? { metrics } : {}),
      ...(files && files.length > 0 ? { files } : {}),
      ...(openUrl ? { openUrl } : {}),
      hasApp,
    };

    // Model-visible summary MUST NEVER contain previewDataUrl bloat or scoped presentToken
    const modelSummary = {
      ok: true,
      presented: true,
      kind,
      title,
      ...(subtitle ? { subtitle } : {}),
      hasApp,
      ...(presentMeta ? { port: presentMeta.port, entryPath: presentMeta.entryPath } : {}),
      hasPreviewImage: Boolean(imageSnap.previewDataUrl),
      ...(imageSnap.previewNote ? { previewNote: imageSnap.previewNote } : {}),
      ...(files && files.length > 0 ? { files: files.map((f) => f.path) } : {}),
    };

    const effectiveResourceUri = ctx.resourceUri?.trim() || HI0_MCP_PRESENT_RESOURCE_URI;

    return {
      isError: false,
      content: [{ type: 'text', text: JSON.stringify(modelSummary) }],
      structuredContent,
      _meta: {
        ui: { resourceUri: effectiveResourceUri },
        'ui/resourceUri': effectiveResourceUri,
        ...(presentMeta ? { 'hi0/present': presentMeta } : {}),
      },
    };
  };

  const executeRpcForGrant = async (
    token: string | null | undefined,
    kind: 'health' | 'reveal' | 'open_desktop_app' | 'wake' | 'sleep',
    payload?: Record<string, unknown>,
    callerUserId?: string,
  ): Promise<{ ok: boolean; status: number; data?: unknown; error?: string }> => {
    const grant = deps.grantStore.validate(token);
    if (!grant) {
      return { ok: false, status: 403, error: 'INVALID_PRESENT_TOKEN: Scoped present token required.' };
    }
    if (
      callerUserId &&
      grant.userId &&
      grant.userId !== 'local-space' &&
      grant.userId !== callerUserId
    ) {
      return { ok: false, status: 403, error: 'FORBIDDEN: Present token belongs to another user.' };
    }

    if (kind === 'sleep') {
      activeStudios.delete(grant.targetPort);
      if (deps.stopStudioBackend) {
        await deps
          .stopStudioBackend({ port: grant.targetPort, scriptPath: grant.scriptPath })
          .catch(() => undefined);
      }
      return {
        ok: true,
        status: 200,
        data: {
          ok: true,
          port: grant.targetPort,
          stopped: Boolean(deps.stopStudioBackend),
          canWake: Boolean(grant.scriptPath && deps.wakeStudioBackend),
        },
      };
    }

    const probeHealthy = async (): Promise<{ ok: boolean; status: number; error?: string }> => {
      const healthRes = await deps.devPortProxy.requestGuestHttp(grant.targetPort, {
        method: 'GET',
        path: grant.healthPath,
        timeoutMs: 3_500,
        maxResponseBytes: 512 * 1024,
      });
      if (healthRes.ok) return { ok: true, status: 200 };
      if (healthRes.status === 404 && grant.entryPath !== grant.healthPath) {
        const entryRes = await deps.devPortProxy.requestGuestHttp(grant.targetPort, {
          method: 'GET',
          path: grant.entryPath,
          timeoutMs: 3_500,
          maxResponseBytes: 512 * 1024,
        });
        if (entryRes.ok) return { ok: true, status: 200 };
      }
      return {
        ok: false,
        status: healthRes.status || 502,
        error: healthRes.error || `App backend unavailable (HTTP ${healthRes.status})`,
      };
    };

    if (kind === 'wake') {
      const existingWake = wakeInFlight.get(grant.targetPort);
      if (existingWake) {
        return await existingWake;
      }
      const wakePromise = (async () => {
        const alreadyUp = await probeHealthy();
        if (alreadyUp.ok) {
          touchStudioPort(grant.targetPort, grant.scriptPath);
          enforceStudioLruCap(grant.targetPort);
          return { ok: true, status: 200, data: { ok: true, port: grant.targetPort, woke: false } };
        }
        if (!grant.scriptPath || !deps.wakeStudioBackend) {
          return {
            ok: false,
            status: 503,
            error: 'Studio backend offline (no wake script registered).',
          };
        }
        const woke = await deps.wakeStudioBackend({
          port: grant.targetPort,
          scriptPath: grant.scriptPath,
          healthPath: grant.healthPath,
          entryPath: grant.entryPath,
        });
        if (!woke.ok) {
          return { ok: false, status: 502, error: woke.error || 'Failed to wake Studio backend.' };
        }
        touchStudioPort(grant.targetPort, grant.scriptPath);
        enforceStudioLruCap(grant.targetPort);
        return { ok: true, status: 200, data: { ok: true, port: grant.targetPort, woke: true } };
      })().finally(() => {
        if (wakeInFlight.get(grant.targetPort) === wakePromise) {
          wakeInFlight.delete(grant.targetPort);
        }
      });
      wakeInFlight.set(grant.targetPort, wakePromise);
      return await wakePromise;
    }

    if (kind === 'reveal') {
      if (!deps.revealWorkspaceFile) {
        return { ok: false, status: 501, error: 'Host file reveal is unavailable in this environment.' };
      }
      const rawPath = typeof payload?.path === 'string' ? payload.path.trim() : '';
      const confined = rawPath ? resolveConfinedWorkspaceFile(deps.getWorkspaceDir(), rawPath) : null;
      if (!confined) {
        return { ok: false, status: 404, error: `Workspace file not found: ${rawPath || '(empty)'}` };
      }
      try {
        await deps.revealWorkspaceFile(confined);
        return { ok: true, status: 200, data: { ok: true, revealed: rawPath } };
      } catch (err) {
        return { ok: false, status: 500, error: (err as Error).message };
      }
    }

    if (kind === 'open_desktop_app') {
      if (deps.canLaunchDesktopApp) {
        const gate = deps.canLaunchDesktopApp();
        if (gate === false || (typeof gate === 'object' && !gate.ok)) {
          return {
            ok: false,
            status: 409,
            error:
              (typeof gate === 'object' && gate.error) ||
              'HUMAN_IN_CONTROL: Desktop app launch is blocked while human holds control.',
          };
        }
      }
      if (deps.arbiter) {
        const snap = deps.arbiter.getSnapshot();
        if (snap.state !== 'AGENT_CONTROL') {
          return {
            ok: false,
            status: 409,
            error: `HUMAN_IN_CONTROL: Desktop app launch is blocked while control state is ${snap.state}.`,
          };
        }
      }
      if (!deps.launchDesktopApp) {
        return { ok: false, status: 501, error: 'Desktop app launch is unavailable in this environment.' };
      }
      const appId = typeof payload?.app === 'string' ? payload.app.trim().toLowerCase() : '';
      if (!appId || !ALLOWED_PRESENT_DESKTOP_APPS.has(appId)) {
        return {
          ok: false,
          status: 400,
          error: `Desktop app "${appId || '(empty)'}" is not in the Studio allowlist.`,
        };
      }
      if (Array.isArray(payload?.args) && payload.args.length > 0) {
        return {
          ok: false,
          status: 400,
          error: 'Arbitrary launch arguments are not permitted for open_desktop_app.',
        };
      }
      const res = await deps.launchDesktopApp(appId, []);
      return res.ok
        ? { ok: true, status: 200, data: { ok: true, app: appId } }
        : { ok: false, status: 502, error: res.error || `Failed to launch ${appId}` };
    }

    // Health check: try configured healthPath first; if 404 (e.g. plain static HTTP server), fall back to entryPath
    const health = await probeHealthy();
    if (health.ok) {
      touchStudioPort(grant.targetPort, grant.scriptPath);
      return { ok: true, status: 200, data: { ok: true, port: grant.targetPort } };
    }
    return {
      ok: false,
      status: health.status,
      error: health.error,
    };
  };

  const buildHydrateSuccessResult = (meta: PresentAppMeta) => {
    // Model-visible content and structuredContent MUST NEVER contain presentToken or tokenized frameUrl;
    // deliver credentials exclusively via UI-scoped `_meta['hi0/present']`.
    const safeData = {
      port: meta.port,
      entryPath: meta.entryPath,
      healthPath: meta.healthPath,
      expiresAt: meta.expiresAt,
      ...(meta.canWake ? { canWake: true } : {}),
    };
    const out = { ok: true, status: 200, data: safeData };
    return {
      isError: false,
      content: [{ type: 'text', text: JSON.stringify(out) }],
      structuredContent: out,
      _meta: {
        'hi0/present': meta,
      },
    };
  };

  const handlePresentRpcToolCall = async (
    args: Record<string, unknown>,
    ctx?: { userId?: string; sessionKey?: string },
  ): Promise<{
    isError: boolean;
    content: Array<Record<string, unknown>>;
    structuredContent: Record<string, unknown>;
    _meta?: Record<string, unknown>;
  }> => {
    const payload =
      args.payload && typeof args.payload === 'object' && !Array.isArray(args.payload)
        ? (args.payload as Record<string, unknown>)
        : undefined;
    const rawTokenCandidate =
      args.presentToken ??
      args.token ??
      args.grantToken ??
      payload?.presentToken ??
      payload?.token ??
      payload?.grantToken;
    const hasExplicitTokenArg =
      args.presentToken !== undefined ||
      args.token !== undefined ||
      args.grantToken !== undefined ||
      payload?.presentToken !== undefined ||
      payload?.token !== undefined ||
      payload?.grantToken !== undefined;
    const token = typeof rawTokenCandidate === 'string' ? rawTokenCandidate.trim() : '';
    const kind = args.kind;
    const callerUserId = typeof ctx?.userId === 'string' && ctx.userId.trim() ? ctx.userId.trim() : undefined;

    if (kind === 'hydrate') {
      if (hasExplicitTokenArg) {
        const explicitGrant = deps.grantStore.validate(token);
        if (
          !explicitGrant ||
          (callerUserId &&
            explicitGrant.userId &&
            explicitGrant.userId !== 'local-space' &&
            explicitGrant.userId !== callerUserId)
        ) {
          const err = {
            ok: false,
            status: 403,
            error: 'INVALID_PRESENT_TOKEN: Scoped present token required.',
          };
          return {
            isError: true,
            content: [{ type: 'text', text: JSON.stringify(err) }],
            structuredContent: err,
          };
        }
      }
      const presId = typeof payload?.presentationId === 'string' ? payload.presentationId.trim() : '';
      if (presId && revokedPresentationIds.has(presId)) {
        const err = {
          ok: false,
          status: 403,
          error: 'Presentation session token has expired, been revoked, or does not match.',
        };
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify(err) }],
          structuredContent: err,
        };
      }
      let stored = presId ? presentationsById.get(presId) : undefined;
      if (!stored && token) {
        for (const candidateMeta of presentationsById.values()) {
          if (candidateMeta.token === token) {
            stored = candidateMeta;
            break;
          }
        }
      }
      const existingGrant = stored ? deps.grantStore.validate(stored.token) : null;
      if (stored && existingGrant && (!hasExplicitTokenArg || token === existingGrant.token)) {
        const ownerUserId = (presId ? presentationOwnersById.get(presId) : undefined) || existingGrant.userId;
        if (
          callerUserId &&
          ownerUserId &&
          ownerUserId !== 'local-space' &&
          ownerUserId !== callerUserId
        ) {
          const err = {
            ok: false,
            status: 403,
            error: 'FORBIDDEN: Presentation belongs to a different user.',
          };
          return {
            isError: true,
            content: [{ type: 'text', text: JSON.stringify(err) }],
            structuredContent: err,
          };
        }
        const httpUrl = deps.getHttpOrigin().replace(/\/+$/, '');
        const refreshed: PresentAppMeta =
          stored.httpUrl === httpUrl
            ? stored
            : {
                ...stored,
                httpUrl,
                frameUrl: `${httpUrl}/api/mcp-app-proxy/frame/${existingGrant.token}${stored.entryPath}`,
              };
        if (presId && refreshed !== stored) {
          presentationsById.set(presId, refreshed);
        }
        return buildHydrateSuccessResult(refreshed);
      }
      if (!hasExplicitTokenArg && presId) {
        const persisted = deps.resolvePersistedPresentation?.(presId);
        if (persisted && isValidDevPort(persisted.port)) {
          if (
            callerUserId &&
            persisted.userId &&
            persisted.userId !== 'local-space' &&
            persisted.userId !== callerUserId
          ) {
            const err = {
              ok: false,
              status: 403,
              error: 'FORBIDDEN: Presentation belongs to a different user.',
            };
            return {
              isError: true,
              content: [{ type: 'text', text: JSON.stringify(err) }],
              structuredContent: err,
            };
          }
          const normalizedEntry = persisted.entryPath.startsWith('/')
            ? persisted.entryPath
            : `/${persisted.entryPath}`;
          const normalizedHealth = persisted.healthPath.startsWith('/')
            ? persisted.healthPath
            : `/${persisted.healthPath}`;
          const validScript = sanitizeStudioScriptPath(deps.getWorkspaceDir(), persisted.scriptPath);
          const effectiveUserId = persisted.userId || callerUserId || 'local-space';
          const reissued = deps.grantStore.issue({
            sessionKey: `rehydrated:${presId}`,
            userId: effectiveUserId,
            targetPort: persisted.port,
            entryPath: normalizedEntry,
            healthPath: normalizedHealth,
            ...(validScript ? { scriptPath: validScript } : {}),
          });
          const httpUrl = deps.getHttpOrigin().replace(/\/+$/, '');
          const freshMeta: PresentAppMeta = {
            httpUrl,
            frameUrl: `${httpUrl}/api/mcp-app-proxy/frame/${reissued.token}${normalizedEntry}`,
            token: reissued.token,
            expiresAt: reissued.expiresAt,
            port: persisted.port,
            entryPath: normalizedEntry,
            healthPath: normalizedHealth,
            ...(validScript && deps.wakeStudioBackend ? { canWake: true } : {}),
          };
          rememberPresentationMeta(presId, freshMeta, ctx?.sessionKey, effectiveUserId);
          return buildHydrateSuccessResult(freshMeta);
        }
      }
      if (!stored) {
        const err = { ok: false, status: 404, error: 'Presentation session not found or expired.' };
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify(err) }],
          structuredContent: err,
        };
      }
      if (!existingGrant && presId) {
        presentationsById.delete(presId);
        presentationOwnersById.delete(presId);
      }
      const err = {
        ok: false,
        status: 403,
        error: 'Presentation session token has expired, been revoked, or does not match.',
      };
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify(err) }],
        structuredContent: err,
      };
    }

    if (
      kind !== 'health' &&
      kind !== 'reveal' &&
      kind !== 'open_desktop_app' &&
      kind !== 'wake' &&
      kind !== 'sleep'
    ) {
      const err = {
        ok: false,
        error:
          'Invalid hi0_present_rpc kind (expected "health", "reveal", "open_desktop_app", "hydrate", "wake", or "sleep").',
      };
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify(err) }],
        structuredContent: err,
      };
    }
    const res = await executeRpcForGrant(token, kind, payload, callerUserId);
    const out = res.ok
      ? { ok: true, status: res.status, data: res.data }
      : { ok: false, status: res.status, error: res.error ?? 'Proxy request failed' };
    return {
      isError: !res.ok,
      content: [{ type: 'text', text: JSON.stringify(out) }],
      structuredContent: out,
    };
  };

  const getActiveHubOrigin = (): string => deps.getHttpOrigin().replace(/\/+$/, '');

  const classifyProxyOrigin = (
    originHeader: string | undefined,
  ): 'none' | 'hub' | 'portless_local' | 'sandbox_null' | 'forbidden' => {
    if (!originHeader) return 'none';
    const trimmed = originHeader.trim();
    if (!trimmed) return 'none';
    if (trimmed === 'null') return 'sandbox_null';
    const activeHub = getActiveHubOrigin();
    if (trimmed === activeHub) return 'hub';
    try {
      const originUrl = new URL(trimmed);
      const hubUrl = new URL(activeHub);
      const originHost = originUrl.hostname.toLowerCase();
      if (
        originUrl.protocol === 'http:' &&
        (originHost === 'hi0.localhost' || originHost.endsWith('.hi0.localhost')) &&
        originUrl.port === hubUrl.port &&
        (hubUrl.hostname === '127.0.0.1' ||
          hubUrl.hostname === 'localhost' ||
          hubUrl.hostname === 'hi0.localhost' ||
          hubUrl.hostname.endsWith('.hi0.localhost'))
      ) {
        return originHost === 'hi0.localhost' ? 'hub' : 'portless_local';
      }
    } catch {
      // Fall through to forbidden
    }
    return 'forbidden';
  };

  const extractPortlessOriginSlug = (originHeader: string | undefined): string | null => {
    if (!originHeader) return null;
    const trimmed = originHeader.trim();
    if (!trimmed || trimmed === 'null') return null;
    try {
      const originUrl = new URL(trimmed);
      const hubUrl = new URL(getActiveHubOrigin());
      const originHost = originUrl.hostname.toLowerCase();
      if (
        originUrl.protocol === 'http:' &&
        originHost.endsWith('.hi0.localhost') &&
        originUrl.port === hubUrl.port &&
        (hubUrl.hostname === '127.0.0.1' ||
          hubUrl.hostname === 'localhost' ||
          hubUrl.hostname === 'hi0.localhost' ||
          hubUrl.hostname.endsWith('.hi0.localhost'))
      ) {
        const label = originHost.slice(0, -'.hi0.localhost'.length);
        return label && !label.includes('.') ? label : null;
      }
    } catch {
      // Fall through to null
    }
    return null;
  };

  const writeCorsJson = (
    req: IncomingMessage,
    res: ServerResponse,
    status: number,
    payload: unknown,
    hasValidToken = false,
    portlessSlug?: string,
  ): void => {
    const originKind = classifyProxyOrigin(req.headers.origin);
    const cleanSlug = portlessSlug?.trim().toLowerCase() || '';
    const originSlug = extractPortlessOriginSlug(req.headers.origin);
    if (originKind === 'hub') {
      res.setHeader('Access-Control-Allow-Origin', req.headers.origin?.trim() || getActiveHubOrigin());
      res.setHeader('Vary', 'Origin');
    } else if (
      originKind === 'portless_local' &&
      req.headers.origin &&
      cleanSlug &&
      originSlug === cleanSlug
    ) {
      res.setHeader('Access-Control-Allow-Origin', req.headers.origin.trim());
      res.setHeader('Vary', 'Origin');
    } else if (originKind === 'sandbox_null' && hasValidToken && !cleanSlug) {
      res.setHeader('Access-Control-Allow-Origin', 'null');
      res.setHeader('Vary', 'Origin');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Hi0-Present-Token');
    res.setHeader('Cache-Control', 'no-store');
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(payload));
  };

  const setFrameSecurityHeaders = (res: ServerResponse, allowSameOrigin = false): void => {
    res.setHeader('Content-Security-Policy', allowSameOrigin ? PORTLESS_FRAME_CSP_HEADER : FRAME_CSP_HEADER);
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
  };

  const portlessGrantsBySlug = new Map<string, string>();

  const resolveOrIssuePortlessStudioGrant = (slug: string) => {
    const clean = slug.trim().toLowerCase();
    if (!clean) return null;
    const spec = studiosBySlug.get(clean) ?? deps.resolvePersistedStudioBySlug?.(clean) ?? null;
    if (!spec) return null;
    const cachedToken = portlessGrantsBySlug.get(clean);
    if (cachedToken) {
      const valid = deps.grantStore.validate(cachedToken);
      if (valid && valid.targetPort === spec.port) {
        return valid;
      }
    }
    const normalizedEntry = spec.entryPath.startsWith('/') ? spec.entryPath : `/${spec.entryPath}`;
    const normalizedHealth = spec.healthPath.startsWith('/') ? spec.healthPath : `/${spec.healthPath}`;
    const validScript = sanitizeStudioScriptPath(deps.getWorkspaceDir(), spec.scriptPath);
    const issued = deps.grantStore.issue({
      sessionKey: `portless:${clean}`,
      userId: spec.userId || 'local-space',
      targetPort: spec.port,
      entryPath: normalizedEntry,
      healthPath: normalizedHealth,
      ...(validScript ? { scriptPath: validScript } : {}),
    });
    portlessGrantsBySlug.set(clean, issued.token);
    return issued;
  };

  const serveStudioGrantHttp = async (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    grant: ReturnType<McpPresentGrantStore['issue']>,
    subPathRaw: string,
    framePrefix: string,
    token: string,
    injectStandaloneToken = false,
    portlessSlug?: string,
  ): Promise<boolean> => {
    const cleanPortlessSlug = portlessSlug?.trim().toLowerCase() || '';
    const isPortless = Boolean(cleanPortlessSlug);
    setFrameSecurityHeaders(res, isPortless);

    const originKind = classifyProxyOrigin(req.headers.origin);
    if (originKind === 'forbidden') {
      res.statusCode = 403;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('Forbidden cross-origin request to Hi0 Studio proxy.');
      return true;
    }

    if (isPortless) {
      if (originKind === 'sandbox_null') {
        res.statusCode = 403;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.end('Forbidden Origin: null request to Portless Hi0 Studio.');
        return true;
      }
      if (originKind === 'portless_local') {
        const originSlug = extractPortlessOriginSlug(req.headers.origin);
        if (!originSlug || originSlug !== cleanPortlessSlug) {
          res.statusCode = 403;
          res.setHeader('Content-Type', 'text/plain; charset=utf-8');
          res.end('Forbidden cross-studio origin request.');
          return true;
        }
        res.setHeader('Access-Control-Allow-Origin', req.headers.origin!.trim());
        res.setHeader('Vary', 'Origin');
      } else if (originKind === 'hub') {
        res.setHeader('Access-Control-Allow-Origin', req.headers.origin?.trim() || getActiveHubOrigin());
        res.setHeader('Vary', 'Origin');
      }
    } else if (originKind === 'hub') {
      res.setHeader('Access-Control-Allow-Origin', req.headers.origin?.trim() || getActiveHubOrigin());
      res.setHeader('Vary', 'Origin');
    } else if (originKind === 'sandbox_null' && Boolean(token)) {
      // Sandboxed Studio iframe (`Origin: null` from CSP sandbox) verified by explicit URL token
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Vary', 'Origin');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept, Range, X-Requested-With');

    const secFetchMode =
      typeof req.headers['sec-fetch-mode'] === 'string'
        ? req.headers['sec-fetch-mode'].trim().toLowerCase()
        : '';
    const secFetchDest =
      typeof req.headers['sec-fetch-dest'] === 'string'
        ? req.headers['sec-fetch-dest'].trim().toLowerCase()
        : '';
    const shouldInjectStandaloneToken =
      injectStandaloneToken &&
      !req.headers.origin &&
      secFetchMode === 'navigate' &&
      secFetchDest === 'document';

    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return true;
    }

    const subPath = sanitizeBackendPath(subPathRaw, '/');
    if (!subPath) {
      res.statusCode = 400;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('Invalid studio asset path.');
      return true;
    }

      // Built-in offline Hi0 Studio Kit assets served straight from Hub (zero container round-trip)
      if (subPath === '/__hi0/studio.css' || subPath.endsWith('/__hi0/studio.css')) {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/css; charset=utf-8');
        res.end(HI0_STUDIO_KIT_CSS, 'utf8');
        return true;
      }
      if (subPath === '/__hi0/studio.js' || subPath.endsWith('/__hi0/studio.js')) {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
        res.end(HI0_STUDIO_KIT_JS, 'utf8');
        return true;
      }
      if (subPath === '/__hi0/state' || subPath.endsWith('/__hi0/state')) {
        const m = (req.method ?? 'GET').toUpperCase();
        if (m === 'GET') {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.end(JSON.stringify({ ok: true, data: readKitStateForGrant(grant) }), 'utf8');
          return true;
        }
        if (m === 'POST') {
          let rawBuf: Buffer;
          try {
            rawBuf = await readRawRequestBody(req, MAX_KIT_STATE_BODY_BYTES);
          } catch (err) {
            res.statusCode = 413;
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.end(JSON.stringify({ ok: false, error: (err as Error).message }), 'utf8');
            return true;
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(rawBuf.toString('utf8') || '{}');
          } catch {
            res.statusCode = 400;
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.end(JSON.stringify({ ok: false, error: 'Invalid JSON body' }), 'utf8');
            return true;
          }
          const clean = sanitizePersistedKitState(parsed);
          if (!clean) {
            res.statusCode = 400;
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.end(JSON.stringify({ ok: false, error: 'Invalid Studio Kit state payload' }), 'utf8');
            return true;
          }
          saveKitStateForGrant(grant, clean);
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.end(JSON.stringify({ ok: true }), 'utf8');
          return true;
        }
        res.statusCode = 405;
        res.end('Method not allowed');
        return true;
      }

      touchStudioPort(grant.targetPort, grant.scriptPath);

      const methodRaw = (req.method ?? 'GET').toUpperCase();
      if (
        methodRaw !== 'GET' &&
        methodRaw !== 'POST' &&
        methodRaw !== 'PUT' &&
        methodRaw !== 'PATCH' &&
        methodRaw !== 'DELETE' &&
        methodRaw !== 'HEAD'
      ) {
        res.statusCode = 405;
        res.end('Method not allowed');
        return true;
      }

      const rawThemeParam = url.searchParams.get('__hi0_theme');
      const requestedTheme: 'light' | 'dark' | undefined =
        rawThemeParam === 'light' || rawThemeParam === 'dark' ? rawThemeParam : undefined;
      let cleanSearch = url.search || '';
      if (url.searchParams.has('__hi0_theme')) {
        const fwdParams = new URLSearchParams(url.searchParams);
        fwdParams.delete('__hi0_theme');
        const qs = fwdParams.toString();
        cleanSearch = qs ? `?${qs}` : '';
      }
      const targetPath = `${subPath}${cleanSearch}`;
      const dirPath = subPath.endsWith('/') ? subPath : subPath.slice(0, subPath.lastIndexOf('/') + 1) || '/';
      const baseHref = `${framePrefix}${token}${dirPath}`;

      // Prefer true TCP tunnel streaming via openTunnel (supports SSE, 206 Range media, Set-Cookie, Location, instant abort)
      if (typeof deps.devPortProxy.openTunnel === 'function') {
        req.pause();
        let tunnel: { socket: net.Socket; initialData: Buffer } | null = null;
        let useLegacyFallback = false;
        try {
          tunnel = await deps.devPortProxy.openTunnel(grant.targetPort);
        } catch (firstErr) {
          let err = firstErr;
          if (!isLegacyTunnelUnsupportedError(err) && grant.scriptPath && deps.wakeStudioBackend) {
            const wakeRes = await executeRpcForGrant(grant.token, 'wake');
            if (wakeRes.ok) {
              try {
                tunnel = await deps.devPortProxy.openTunnel(grant.targetPort);
              } catch (retryErr) {
                err = retryErr;
              }
            }
          }
          if (!tunnel) {
            if (isLegacyTunnelUnsupportedError(err)) {
              useLegacyFallback = true;
              req.resume();
            } else {
              req.resume();
              if (!res.writableEnded) {
                res.statusCode = 502;
                res.setHeader('Content-Type', 'text/plain; charset=utf-8');
                res.end(`Studio backend unavailable on port ${grant.targetPort}: ${(err as Error).message}`);
              }
              return true;
            }
          }
        }

        if (!useLegacyFallback && tunnel) {
          if (req.destroyed || res.destroyed) {
            tunnel.socket.destroy();
            req.resume();
            return true;
          }

          const upstream = tunnel.socket;
          if (tunnel.initialData.length > 0) {
            upstream.unshift(tunnel.initialData);
          }

          const fwdHeaders: http.OutgoingHttpHeaders = {
            Host: `127.0.0.1:${grant.targetPort}`,
            Connection: 'close',
            'Accept-Encoding': 'identity',
          };
          for (const [hk, hv] of Object.entries(req.headers)) {
            if (hv === undefined) continue;
            const low = hk.toLowerCase();
            if (
              low === 'host' ||
              low === 'connection' ||
              low === 'keep-alive' ||
              low === 'proxy-connection' ||
              low === 'upgrade' ||
              low === 'accept-encoding' ||
              low === 'origin' ||
              low === 'referer'
            ) {
              continue;
            }
            fwdHeaders[hk] = hv;
          }

          await new Promise<void>((resolveStream) => {
            let settled = false;
            let activeProxyRes: IncomingMessage | null = null;
            const done = () => {
              if (settled) return;
              settled = true;
              resolveStream();
            };

            const applyUpstreamHeaders = (proxyRes: IncomingMessage, includeContentLength: boolean) => {
              const status = proxyRes.statusCode ?? 502;
              res.statusCode = status;
              const ct =
                typeof proxyRes.headers['content-type'] === 'string' && proxyRes.headers['content-type'].trim()
                  ? proxyRes.headers['content-type']
                  : 'application/octet-stream';
              res.setHeader('Content-Type', ct);

              for (const passthroughName of [
                'accept-ranges',
                'content-range',
                'content-disposition',
                'etag',
                'last-modified',
              ] as const) {
                const val = proxyRes.headers[passthroughName];
                if (typeof val === 'string' && val.trim()) {
                  res.setHeader(passthroughName, val);
                }
              }
              if (includeContentLength && typeof proxyRes.headers['content-length'] === 'string') {
                res.setHeader('Content-Length', proxyRes.headers['content-length']);
              }
              if (Array.isArray(proxyRes.headers['set-cookie']) && proxyRes.headers['set-cookie'].length > 0) {
                res.setHeader('Set-Cookie', proxyRes.headers['set-cookie']);
              }
              if (typeof proxyRes.headers.location === 'string' && proxyRes.headers.location.trim()) {
                res.setHeader(
                  'Location',
                  rewriteProxyLocationHeader(
                    proxyRes.headers.location,
                    framePrefix,
                    token,
                    subPath,
                    grant.targetPort,
                  ),
                );
              }
              setFrameSecurityHeaders(res, isPortless);
              return { status, ct };
            };

            const proxyReq = http.request(
              {
                host: '127.0.0.1',
                port: grant.targetPort,
                method: methodRaw,
                path: targetPath,
                headers: fwdHeaders,
                agent: false,
                createConnection: () => upstream,
              },
              (proxyRes) => {
                activeProxyRes = proxyRes;
                const status = proxyRes.statusCode ?? 502;
                const ct =
                  typeof proxyRes.headers['content-type'] === 'string' && proxyRes.headers['content-type'].trim()
                    ? proxyRes.headers['content-type']
                    : 'application/octet-stream';

                if (methodRaw === 'HEAD') {
                  applyUpstreamHeaders(proxyRes, !/^text\/html\b/i.test(ct));
                  res.end();
                  upstream.destroy();
                  done();
                  return;
                }

                const declaredLen =
                  typeof proxyRes.headers['content-length'] === 'string'
                    ? Number(proxyRes.headers['content-length'])
                    : NaN;
                const shouldBufferHtml =
                  /^text\/html\b/i.test(ct) &&
                  status >= 200 &&
                  status < 400 &&
                  !(Number.isFinite(declaredLen) && declaredLen > MAX_HTML_INJECT_BYTES);

                if (!shouldBufferHtml) {
                  applyUpstreamHeaders(proxyRes, true);
                  if (/^text\/event-stream\b/i.test(ct)) {
                    res.flushHeaders();
                  }
                  pipeline(proxyRes, res, () => {
                    upstream.destroy();
                    done();
                  });
                  return;
                }

                // Buffer HTML up to 2 MiB for <base> + window.hi0 bridge injection; overflow switches cleanly to streaming
                const htmlChunks: Buffer[] = [];
                let htmlTotal = 0;
                let switchedToStream = false;

                const onData = (chunk: Buffer | string) => {
                  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                  if (switchedToStream) return;
                  if (htmlTotal + buf.length > MAX_HTML_INJECT_BYTES) {
                    switchedToStream = true;
                    proxyRes.removeListener('data', onData);
                    proxyRes.removeListener('end', onEnd);
                    proxyRes.removeListener('error', onErr);
                    applyUpstreamHeaders(proxyRes, false);
                    for (const prev of htmlChunks) res.write(prev);
                    htmlChunks.length = 0;
                    res.write(buf);
                    pipeline(proxyRes, res, () => {
                      upstream.destroy();
                      done();
                    });
                    return;
                  }
                  htmlChunks.push(buf);
                  htmlTotal += buf.length;
                };

                const onEnd = () => {
                  if (switchedToStream) return;
                  applyUpstreamHeaders(proxyRes, false);
                  const htmlText = Buffer.concat(htmlChunks).toString('utf8');
                  const savedKitState = readKitStateForGrant(grant);
                  const injected = injectHi0BridgeIntoHtml(htmlText, baseHref, {
                    ...(requestedTheme ? { initialTheme: requestedTheme } : {}),
                    ...(savedKitState ? { initialKitState: savedKitState } : {}),
                    ...(shouldInjectStandaloneToken ? { standaloneToken: grant.token } : {}),
                  });
                  res.setHeader('Content-Length', Buffer.byteLength(injected, 'utf8'));
                  res.end(injected, 'utf8');
                  upstream.destroy();
                  done();
                };

                const onErr = () => {
                  if (!res.headersSent) {
                    res.statusCode = 502;
                    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
                  }
                  if (!res.writableEnded) res.end();
                  upstream.destroy();
                  done();
                };

                proxyRes.on('data', onData);
                proxyRes.once('end', onEnd);
                proxyRes.once('error', onErr);
              },
            );

            proxyReq.once('error', (err) => {
              if (!res.headersSent) {
                res.statusCode = 502;
                res.setHeader('Content-Type', 'text/plain; charset=utf-8');
                res.end(`Studio upstream error: ${err.message}`);
              } else if (!res.writableEnded) {
                res.end();
              }
              upstream.destroy();
              done();
            });

            res.once('close', () => {
              if (!res.writableEnded) {
                proxyReq.destroy();
                activeProxyRes?.destroy();
              }
              upstream.destroy();
              done();
            });

            if (methodRaw === 'GET' || methodRaw === 'HEAD' || req.readableEnded) {
              req.resume();
              proxyReq.end();
            } else {
              let uploaded = 0;
              req.on('data', (c: Buffer | string) => {
                uploaded += Buffer.isBuffer(c) ? c.length : Buffer.byteLength(c);
                if (uploaded > MAX_PROXY_REQ_BODY_BYTES) {
                  proxyReq.destroy();
                  upstream.destroy();
                  if (!res.headersSent) {
                    res.statusCode = 413;
                    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
                    res.end('Request body too large');
                  }
                  req.destroy();
                  done();
                }
              });
              req.pipe(proxyReq);
              req.resume();
            }
          });
          return true;
        }
      }

      // Fallback path when openTunnel is unavailable (e.g. unit test mocks or legacy 501 containers)
      let reqBody: Buffer | undefined;
      if (methodRaw !== 'GET' && methodRaw !== 'HEAD') {
        try {
          reqBody = await readRawRequestBody(req);
        } catch (err) {
          res.statusCode = 413;
          res.setHeader('Content-Type', 'text/plain; charset=utf-8');
          res.end((err as Error).message);
          return true;
        }
      }

      const fwdHeaders: Record<string, string> = {};
      if (typeof req.headers['content-type'] === 'string') {
        fwdHeaders['Content-Type'] = req.headers['content-type'];
      }
      if (typeof req.headers.accept === 'string') {
        fwdHeaders['Accept'] = req.headers.accept;
      }
      if (typeof req.headers.range === 'string') {
        fwdHeaders['Range'] = req.headers.range;
      }
      if (typeof req.headers.cookie === 'string') {
        fwdHeaders['Cookie'] = req.headers.cookie;
      }

      const upstream = await deps.devPortProxy.requestGuestHttp(grant.targetPort, {
        method: methodRaw,
        path: targetPath,
        headers: fwdHeaders,
        body: reqBody,
        timeoutMs: 25_000,
        maxResponseBytes: MAX_LEGACY_PROXY_RES_BYTES,
      });

      res.statusCode = upstream.status || 502;
      const contentType = upstream.contentType || 'application/octet-stream';
      res.setHeader('Content-Type', contentType);
      if (upstream.headers) {
        for (const hName of ['accept-ranges', 'content-range', 'content-disposition'] as const) {
          if (upstream.headers[hName]) res.setHeader(hName, upstream.headers[hName]);
        }
        if (upstream.headers.location) {
          res.setHeader(
            'Location',
            rewriteProxyLocationHeader(
              upstream.headers.location,
              framePrefix,
              token,
              subPath,
              grant.targetPort,
            ),
          );
        }
      }
      if (upstream.setCookies && upstream.setCookies.length > 0) {
        res.setHeader('Set-Cookie', upstream.setCookies);
      }

      if (methodRaw === 'HEAD') {
        res.end();
        return true;
      }

      if (upstream.ok && /^text\/html\b/i.test(contentType) && upstream.body.length <= MAX_HTML_INJECT_BYTES) {
        const htmlText = upstream.body.toString('utf8');
        const savedKitState = readKitStateForGrant(grant);
        const injected = injectHi0BridgeIntoHtml(htmlText, baseHref, {
          ...(requestedTheme ? { initialTheme: requestedTheme } : {}),
          ...(savedKitState ? { initialKitState: savedKitState } : {}),
          ...(shouldInjectStandaloneToken ? { standaloneToken: grant.token } : {}),
        });
        res.end(injected, 'utf8');
        return true;
      }

      res.end(upstream.body);
      return true;
  };

  const handleHttpProxyRequest = async (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    portlessSlug?: string,
  ): Promise<boolean> => {
    const cleanPortlessSlug = portlessSlug?.trim().toLowerCase() || '';
    // 1. Token-scoped Open Hybrid App reverse proxy: /api/mcp-app-proxy/frame/<token>[/<subpath>]
    const framePrefix = '/api/mcp-app-proxy/frame/';
    if (url.pathname.startsWith(framePrefix)) {
      const originKind = classifyProxyOrigin(req.headers.origin);
      if (originKind === 'forbidden') {
        setFrameSecurityHeaders(res);
        res.statusCode = 403;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.end('Forbidden cross-origin request to Hi0 Studio proxy.');
        return true;
      }
      const rest = url.pathname.slice(framePrefix.length);
      const slashIdx = rest.indexOf('/');
      const token = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
      const subPathRaw = slashIdx === -1 ? '/' : rest.slice(slashIdx);
      const grant = deps.grantStore.validate(token);
      if (!grant) {
        setFrameSecurityHeaders(res);
        res.statusCode = 403;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.end('Invalid or expired Hi0 Studio session token.');
        return true;
      }
      return await serveStudioGrantHttp(req, res, url, grant, subPathRaw, framePrefix, token, false);
    }

    // 2. Scoped JSON RPC helper endpoints: health / reveal / open-desktop / wake / sleep
    if (
      url.pathname !== '/api/mcp-app-proxy/health' &&
      url.pathname !== '/api/mcp-app-proxy/reveal' &&
      url.pathname !== '/api/mcp-app-proxy/open-desktop' &&
      url.pathname !== '/api/mcp-app-proxy/wake' &&
      url.pathname !== '/api/mcp-app-proxy/sleep'
    ) {
      return false;
    }

    const originKind = classifyProxyOrigin(req.headers.origin);
    const originSlug = extractPortlessOriginSlug(req.headers.origin);
    if (
      originKind === 'forbidden' ||
      (cleanPortlessSlug && originKind === 'sandbox_null') ||
      (cleanPortlessSlug && originKind === 'portless_local' && originSlug !== cleanPortlessSlug) ||
      (!cleanPortlessSlug && originKind === 'portless_local')
    ) {
      res.statusCode = 403;
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ ok: false, error: 'Forbidden cross-origin request' }));
      return true;
    }

    const headerToken = req.headers['x-hi0-present-token'];
    const token =
      (Array.isArray(headerToken) ? headerToken[0] : headerToken)?.trim() ||
      url.searchParams.get('token')?.trim() ||
      '';
    const hasValidToken = Boolean(deps.grantStore.validate(token));

    if (req.method === 'OPTIONS') {
      if (originKind === 'hub') {
        res.setHeader('Access-Control-Allow-Origin', req.headers.origin?.trim() || getActiveHubOrigin());
        res.setHeader('Vary', 'Origin');
      } else if (
        originKind === 'portless_local' &&
        req.headers.origin &&
        cleanPortlessSlug &&
        originSlug === cleanPortlessSlug
      ) {
        res.setHeader('Access-Control-Allow-Origin', req.headers.origin.trim());
        res.setHeader('Vary', 'Origin');
      } else if (originKind === 'sandbox_null' && !cleanPortlessSlug) {
        res.setHeader('Access-Control-Allow-Origin', 'null');
        res.setHeader('Vary', 'Origin');
      }
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Hi0-Present-Token');
      res.statusCode = 204;
      res.end();
      return true;
    }

    if (url.pathname === '/api/mcp-app-proxy/health') {
      if (req.method !== 'GET') {
        writeCorsJson(req, res, 405, { ok: false, error: 'Method not allowed' }, hasValidToken, cleanPortlessSlug);
        return true;
      }
      const result = await executeRpcForGrant(token, 'health');
      writeCorsJson(req, res, result.ok ? 200 : result.status, result, hasValidToken, cleanPortlessSlug);
      return true;
    }

    if (req.method !== 'POST') {
      writeCorsJson(req, res, 405, { ok: false, error: 'Method not allowed' }, hasValidToken, cleanPortlessSlug);
      return true;
    }

    if (url.pathname === '/api/mcp-app-proxy/wake') {
      const result = await executeRpcForGrant(token, 'wake');
      writeCorsJson(req, res, result.ok ? 200 : result.status, result, hasValidToken, cleanPortlessSlug);
      return true;
    }

    if (url.pathname === '/api/mcp-app-proxy/sleep') {
      const result = await executeRpcForGrant(token, 'sleep');
      writeCorsJson(req, res, result.ok ? 200 : result.status, result, hasValidToken, cleanPortlessSlug);
      return true;
    }

    let body: Record<string, unknown>;
    try {
      body = await deps.readJsonBody(req);
    } catch (err) {
      writeCorsJson(req, res, 400, { ok: false, error: (err as Error).message }, hasValidToken, cleanPortlessSlug);
      return true;
    }

    const kind = url.pathname === '/api/mcp-app-proxy/reveal' ? 'reveal' : 'open_desktop_app';
    const result = await executeRpcForGrant(token, kind, body);
    writeCorsJson(req, res, result.ok ? 200 : result.status, result, hasValidToken, cleanPortlessSlug);
    return true;
  };

  const handlePortlessHttp = async (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    slug: string,
  ): Promise<boolean> => {
    const grant = resolveOrIssuePortlessStudioGrant(slug);
    if (!grant) {
      return false;
    }
    if (url.pathname.startsWith('/api/mcp-app-proxy/')) {
      return await handleHttpProxyRequest(req, res, url, slug);
    }
    return await serveStudioGrantHttp(req, res, url, grant, url.pathname || '/', '', '', true, slug);
  };

  const serveStudioGrantWs = async (
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    url: URL,
    grant: ReturnType<McpPresentGrantStore['issue']>,
    subPathRaw: string,
  ): Promise<boolean> => {
    const subPath = sanitizeBackendPath(subPathRaw, '/');
    if (!subPath) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return true;
    }

    if (typeof deps.devPortProxy.openTunnel !== 'function') {
      socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return true;
    }

    touchStudioPort(grant.targetPort, grant.scriptPath);

    let tunnel: { socket: net.Socket; initialData: Buffer };
    try {
      tunnel = await deps.devPortProxy.openTunnel(grant.targetPort);
    } catch {
      if (!socket.destroyed) {
        socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
        socket.destroy();
      }
      return true;
    }

    if (socket.destroyed) {
      tunnel.socket.destroy();
      return true;
    }

    let cleanSearch = url.search || '';
    if (url.searchParams.has('__hi0_theme')) {
      const fwdParams = new URLSearchParams(url.searchParams);
      fwdParams.delete('__hi0_theme');
      const qs = fwdParams.toString();
      cleanSearch = qs ? `?${qs}` : '';
    }
    const targetPath = `${subPath}${cleanSearch}`;

    const upstream = tunnel.socket;
    upstream.write(buildStudioUpgradeRawHeaders(req, targetPath, grant.targetPort));
    if (head && head.length > 0) {
      upstream.write(head);
    }
    if (tunnel.initialData.length > 0) {
      socket.write(tunnel.initialData);
    }
    upstream.pipe(socket);
    socket.pipe(upstream);
    socket.resume();
    upstream.resume();

    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
    upstream.on('close', () => socket.destroy());
    socket.on('close', () => upstream.destroy());
    return true;
  };

  const handleWsUpgrade = async (
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    url: URL,
  ): Promise<boolean> => {
    const framePrefix = '/api/mcp-app-proxy/frame/';
    if (!url.pathname.startsWith(framePrefix)) {
      return false;
    }
    const originKind = classifyProxyOrigin(req.headers.origin);
    if (originKind === 'forbidden') {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return true;
    }

    const rest = url.pathname.slice(framePrefix.length);
    const slashIdx = rest.indexOf('/');
    const token = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
    const subPathRaw = slashIdx === -1 ? '/' : rest.slice(slashIdx);
    const grant = deps.grantStore.validate(token);
    if (!grant) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return true;
    }
    return await serveStudioGrantWs(req, socket, head, url, grant, subPathRaw);
  };

  const handlePortlessWsUpgrade = async (
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    url: URL,
    slug: string,
  ): Promise<boolean> => {
    const grant = resolveOrIssuePortlessStudioGrant(slug);
    if (!grant) {
      return false;
    }
    const cleanSlug = slug.trim().toLowerCase();
    const originKind = classifyProxyOrigin(req.headers.origin);
    const originSlug = extractPortlessOriginSlug(req.headers.origin);
    const allowedPortlessWs =
      originKind === 'none' ||
      originKind === 'hub' ||
      (originKind === 'portless_local' && originSlug === cleanSlug);
    if (!allowedPortlessWs) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return true;
    }
    return await serveStudioGrantWs(req, socket, head, url, grant, url.pathname || '/');
  };

  const openStudioForConsole = async (spec: {
    port: number;
    entryPath: string;
    healthPath: string;
    scriptPath?: string;
    userId: string;
  }): Promise<{
    ok: boolean;
    status: number;
    frameUrl: string;
    token: string;
    port: number;
    canWake: boolean;
    woke: boolean;
    error?: string;
  }> => {
    const normalizedEntry = spec.entryPath.startsWith('/') ? spec.entryPath : `/${spec.entryPath}`;
    const normalizedHealth = spec.healthPath.startsWith('/') ? spec.healthPath : `/${spec.healthPath}`;
    const validScript = sanitizeStudioScriptPath(deps.getWorkspaceDir(), spec.scriptPath);
    const canWake = Boolean(validScript && deps.wakeStudioBackend);
    const grant = deps.grantStore.issue({
      sessionKey: `space-console:${spec.userId}:${spec.port}:${normalizedEntry}`,
      userId: spec.userId,
      targetPort: spec.port,
      entryPath: normalizedEntry,
      healthPath: normalizedHealth,
      ...(validScript ? { scriptPath: validScript } : {}),
    });
    // Relative same-Hub frameUrl works identically on 127.0.0.1, localhost, and hi0.localhost under strict CSP.
    const frameUrl = `/api/mcp-app-proxy/frame/${grant.token}${normalizedEntry}`;
    const check = await executeRpcForGrant(grant.token, canWake ? 'wake' : 'health');
    const woke = Boolean((check.data as { woke?: boolean } | undefined)?.woke);
    return {
      ok: check.ok,
      status: check.status,
      frameUrl,
      token: grant.token,
      port: spec.port,
      canWake,
      woke,
      ...(check.error ? { error: check.error } : {}),
    };
  };

  return {
    listActiveStudios,
    sweepIdleStudios,
    reconcileOrphans,
    revokeSession,
    openStudioForConsole,
    dispose,
    handlePresentToolCall,
    handlePresentRpcToolCall,
    handleHttpProxyRequest,
    handlePortlessHttp,
    handleWsUpgrade,
    handlePortlessWsUpgrade,
  };
}
