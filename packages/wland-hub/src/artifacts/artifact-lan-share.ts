import { randomBytes } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { networkInterfaces } from 'node:os';
import { extname } from 'node:path';
import { pipeline } from 'node:stream';
import { listenServerSafely } from '../emitter-lifecycle.js';
import type { ArtifactAssetManager } from './artifact-assets.js';
import type { ArtifactCommentsManager } from './artifact-comments.js';
import { isTranspilableArtifactScript, transformArtifactScript } from './artifact-jsx.js';
import {
  COMPAT_ARTIFACT_LIBS_PREFIX,
  HI0_ARTIFACT_LIBS_PREFIX,
  readArtifactLib,
} from './artifact-libs.js';
import {
  ARTIFACT_CONTENT_SIGNAL,
  ARTIFACT_REFERENCE_ALIAS,
  ARTIFACT_REFERENCE_FILE,
  acceptsMarkdown,
  type ResolvedAgentReference,
} from './artifact-reference.js';
import { injectArtifactRuntime } from './artifact-runtime-client.js';
import { ARTIFACT_PAGE_FILE, type ArtifactStore } from './artifact-store.js';

export interface ArtifactLanShareState {
  shared: boolean;
  artifactId: string;
  token?: string;
  port?: number;
  urls?: string[];
  primaryUrl?: string;
  startedAt?: number;
  qrSvg?: string;
  reason?: string;
}

interface ActiveLanShare {
  artifactId: string;
  token: string;
  pageKey: string;
  startedAt: number;
}

const SKIP_IFACE_RE = /^(?:lo|utun|tun|tap|docker|br-|veth|virbr|vmnet|bridge|awdl|llw|anpi)/i;

function pickPrivateLanIPv4Addresses(): string[] {
  const ifaces = networkInterfaces();
  const out: string[] = [];
  for (const [name, list] of Object.entries(ifaces)) {
    if (!list || SKIP_IFACE_RE.test(name)) continue;
    for (const info of list) {
      if (info.family !== 'IPv4' || info.internal) continue;
      const ip = info.address;
      const parts = ip.split('.').map(Number);
      if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n))) continue;
      const [a, b] = parts as [number, number, number, number];
      // Exclude loopback, link-local (169.254.x.x), Tailscale CGNAT (100.64.0.0/10)
      if (a === 127 || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127)) continue;
      const isPrivate =
        a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
      if (isPrivate && !out.includes(ip)) {
        out.push(ip);
      }
    }
  }
  return out;
}

function isPrivateRemoteIp(rawIp: string | undefined): boolean {
  if (!rawIp) return false;
  const ip = rawIp.replace(/^::ffff:/i, '');
  if (ip === '127.0.0.1' || ip === '::1') return true;
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4) return false;
  const [a, b] = parts as [number, number, number, number];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

// ── Minimal Pure-TS QR Code SVG Encoder (Byte mode, ECC Level L, Versions 1..6) ──

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255]!;
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

function rsRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  let gen = new Uint8Array([1]);
  for (let i = 0; i < ecCount; i += 1) {
    const next = new Uint8Array(gen.length + 1);
    const factor = GF_EXP[i]!;
    for (let j = 0; j < gen.length; j += 1) {
      next[j] ^= gen[j]!;
      next[j + 1] ^= gfMul(gen[j]!, factor);
    }
    gen = next;
  }
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i += 1) {
    const coef = data[i]! ^ rem[0]!;
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    if (coef !== 0) {
      for (let j = 0; j < ecCount; j += 1) {
        rem[j] ^= gfMul(gen[j + 1]!, coef);
      }
    }
  }
  return rem;
}

// Version 1..6 ECC-L tables: [version, size, totalDataBytes, ecBytesPerBlock, alignCenter]
const QR_VERSIONS: ReadonlyArray<[number, number, number, number, number]> = [
  [1, 21, 19, 7, 0],
  [2, 25, 34, 10, 18],
  [3, 29, 55, 15, 22],
  [4, 33, 80, 20, 26],
  [5, 37, 108, 26, 30],
  [6, 41, 136, 18, 34], // V6-L uses 2 blocks of 68 data + 18 EC
];

export function renderUrlQrSvg(text: string): string {
  const bytes = Buffer.from(text, 'utf8');
  const spec = QR_VERSIONS.find((v) => bytes.length + 3 <= v[2]);
  if (!spec) return '';
  const [ver, size, dataCap, ecLen, alignPos] = spec;

  // Encode byte-mode bitstream
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i -= 1) bits.push((val >>> i) & 1);
  };
  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, 8);
  for (let i = 0; i < bytes.length; i += 1) pushBits(bytes[i]!, 8);
  pushBits(0, Math.min(4, dataCap * 8 - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);

  const dataBytes = new Uint8Array(dataCap);
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let k = 0; k < 8; k += 1) b = (b << 1) | bits[i + k]!;
    dataBytes[i >> 3] = b;
  }
  let padToggle = 0;
  for (let i = bits.length >> 3; i < dataCap; i += 1) {
    dataBytes[i] = padToggle === 0 ? 0xec : 0x11;
    padToggle ^= 1;
  }

  let codewords: Uint8Array;
  if (ver === 6) {
    const b1 = dataBytes.subarray(0, 68);
    const b2 = dataBytes.subarray(68, 136);
    const e1 = rsRemainder(b1, ecLen);
    const e2 = rsRemainder(b2, ecLen);
    codewords = new Uint8Array(136 + ecLen * 2);
    let idx = 0;
    for (let i = 0; i < 68; i += 1) {
      codewords[idx++] = b1[i]!;
      codewords[idx++] = b2[i]!;
    }
    for (let i = 0; i < ecLen; i += 1) {
      codewords[idx++] = e1[i]!;
      codewords[idx++] = e2[i]!;
    }
  } else {
    const ec = rsRemainder(dataBytes, ecLen);
    codewords = new Uint8Array(dataCap + ecLen);
    codewords.set(dataBytes, 0);
    codewords.set(ec, dataCap);
  }

  const mat = Array.from({ length: size }, () => new Int8Array(size)); // 0 empty, 1 dark, -1 light
  const reserved = Array.from({ length: size }, () => new Uint8Array(size));

  const setFixed = (r: number, c: number, dark: boolean) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    mat[r]![c] = dark ? 1 : -1;
    reserved[r]![c] = 1;
  };

  const drawFinder = (top: number, left: number) => {
    for (let r = -1; r <= 7; r += 1) {
      for (let c = -1; c <= 7; c += 1) {
        const dark =
          r >= 0 &&
          r <= 6 &&
          c >= 0 &&
          c <= 6 &&
          (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4));
        setFixed(top + r, left + c, dark);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i += 1) {
    setFixed(6, i, i % 2 === 0);
    setFixed(i, 6, i % 2 === 0);
  }
  // Alignment pattern
  if (alignPos > 0) {
    for (let dr = -2; dr <= 2; dr += 1) {
      for (let dc = -2; dc <= 2; dc += 1) {
        const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
        setFixed(alignPos + dr, alignPos + dc, dark);
      }
    }
  }
  // Dark module + reserve format info
  setFixed(size - 8, 8, true);
  for (let i = 0; i < 9; i += 1) {
    if (i !== 6) {
      reserved[8]![i] = 1;
      reserved[i]![8] = 1;
    }
  }
  for (let i = 0; i < 8; i += 1) {
    reserved[8]![size - 1 - i] = 1;
    reserved[size - 1 - i]![8] = 1;
  }

  // Place data bits with mask 0: (r + c) % 2 === 0
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step += 1) {
      const r = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx += 1) {
        const c = right - dx;
        if (reserved[r]![c]) continue;
        let bit = 0;
        if (bitIdx < totalBits) {
          bit = (codewords[bitIdx >> 3]! >>> (7 - (bitIdx & 7))) & 1;
          bitIdx += 1;
        }
        if ((r + c) % 2 === 0) bit ^= 1;
        mat[r]![c] = bit ? 1 : -1;
      }
    }
    upward = !upward;
  }

  // Write format info for ECC Level L (01) + Mask 0 (000) -> 0x77c4
  const fmt = 0x77c4;
  for (let i = 0; i < 15; i += 1) {
    const dark = ((fmt >>> i) & 1) === 1;
    if (i < 6) mat[i]![8] = dark ? 1 : -1;
    else if (i < 8) mat[i + 1]![8] = dark ? 1 : -1;
    else mat[size - 15 + i]![8] = dark ? 1 : -1;

    if (i < 8) mat[8]![size - 1 - i] = dark ? 1 : -1;
    else if (i < 9) mat[8]![15 - i] = dark ? 1 : -1;
    else mat[8]![14 - i] = dark ? 1 : -1;
  }

  const quiet = 2;
  const dim = size + quiet * 2;
  const paths: string[] = [];
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (mat[r]![c] === 1) {
        paths.push(`M${c + quiet},${r + quiet}h1v1h-1z`);
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" shape-rendering="crispEdges"><rect width="${dim}" height="${dim}" fill="#ffffff"/><path d="${paths.join('')}" fill="#111318"/></svg>`;
}

function lookupMime(pathStr: string): string {
  switch (extname(pathStr).toLowerCase()) {
    case '.html':
    case '.htm':
      return 'text/html; charset=utf-8';
    case '.css':
      return 'text/css; charset=utf-8';
    case '.js':
    case '.mjs':
    case '.jsx':
    case '.ts':
    case '.tsx':
      return 'text/javascript; charset=utf-8';
    case '.json':
    case '.map':
      return 'application/json; charset=utf-8';
    case '.wgsl':
    case '.glsl':
    case '.vert':
    case '.frag':
    case '.obj':
    case '.mtl':
    case '.txt':
      return 'text/plain; charset=utf-8';
    case '.md':
      return 'text/markdown; charset=utf-8';
    case '.glb':
      return 'model/gltf-binary';
    case '.gltf':
      return 'model/gltf+json; charset=utf-8';
    case '.svg':
      return 'image/svg+xml';
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.webp':
      return 'image/webp';
    case '.avif':
      return 'image/avif';
    case '.gif':
      return 'image/gif';
    case '.woff':
      return 'font/woff';
    case '.woff2':
      return 'font/woff2';
    case '.ttf':
      return 'font/ttf';
    case '.otf':
      return 'font/otf';
    case '.wasm':
      return 'application/wasm';
    case '.mp4':
      return 'video/mp4';
    case '.webm':
      return 'video/webm';
    case '.mp3':
      return 'audio/mpeg';
    case '.wav':
      return 'audio/wav';
    case '.ogg':
    case '.opus':
      return 'audio/ogg';
    case '.pdf':
      return 'application/pdf';
    default:
      return 'application/octet-stream';
  }
}

function escHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function buildLanViewerShellHtml(title: string, frameSrc: string, token: string): string {
  const safeTitle = escHtml(title);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${safeTitle} · Hi0 LAN Share</title>
<link rel="alternate" type="text/markdown" href="./${ARTIFACT_REFERENCE_FILE}" title="Agent Reference (Markdown)">
<style>
*{box-sizing:border-box}html,body{margin:0;height:100%;font:13.5px/1.4 -apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC",system-ui,sans-serif;background:#0e1218;color:#f2f5fa;overflow:hidden}
.shell{display:grid;grid-template-rows:44px 1fr;height:100%}
header{display:flex;align-items:center;gap:10px;padding:0 14px;background:#151b24;border-bottom:1px solid rgba(255,255,255,.09)}
header h1{margin:0 auto 0 0;font-size:13.5px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.badge{font-size:11px;padding:2px 8px;border-radius:999px;background:rgba(82,155,255,.16);color:#8ec5ff}
button{font:inherit;font-size:12px;padding:5px 10px;border-radius:7px;border:1px solid rgba(255,255,255,.12);background:rgba(255,255,255,.06);color:#f2f5fa;cursor:pointer}
.body{position:relative;min-height:0;display:flex}
iframe{flex:1;width:100%;height:100%;border:0;background:#fff}
aside{width:300px;background:#151b24;border-left:1px solid rgba(255,255,255,.09);display:none;flex-direction:column;padding:12px;gap:10px}
aside.open{display:flex}
.list{flex:1;overflow:auto;display:flex;flex-direction:column;gap:8px}
.cmt{background:#1b222e;border:1px solid rgba(255,255,255,.08);border-radius:10px;padding:9px}
.cmt-meta{font-size:11px;color:#8f9db2;margin-bottom:4px}
form{display:flex;flex-direction:column;gap:6px}
input,textarea{font:inherit;font-size:12.5px;padding:7px 9px;border-radius:8px;border:1px solid rgba(255,255,255,.12);background:#0e1218;color:#f2f5fa}
textarea{min-height:66px;resize:vertical}
</style>
</head>
<body>
<div class="shell">
  <header>
    <h1>${safeTitle}</h1>
    <span class="badge">LAN Preview</span>
    <button id="copyAgentRef" type="button">Copy for Agent</button>
    <button id="toggleCmt" type="button">Comments</button>
  </header>
  <div class="body">
    <iframe src="${escHtml(frameSrc)}" sandbox="allow-scripts allow-forms allow-modals allow-popups allow-downloads" referrerpolicy="no-referrer"></iframe>
    <aside id="drawer">
      <div style="font-weight:600;font-size:13px">Guest Comments</div>
      <div class="list" id="cmtList"></div>
      <form id="cmtForm">
        <input id="guestName" placeholder="Your name" maxlength="40" required>
        <textarea id="guestText" placeholder="Leave feedback on this artifact…" maxlength="2000" required></textarea>
        <button type="submit">Post comment</button>
      </form>
    </aside>
  </div>
</div>
<script>
const TOKEN=${JSON.stringify(token)};
const drawer=document.getElementById("drawer"),list=document.getElementById("cmtList"),nameEl=document.getElementById("guestName"),textEl=document.getElementById("guestText");
try{nameEl.value=localStorage.getItem("hi0.lan.guest")||"";}catch(_){}
const copyBtn=document.getElementById("copyAgentRef");
if(copyBtn){copyBtn.onclick=async()=>{try{const r=await fetch("/"+TOKEN+"/${ARTIFACT_REFERENCE_FILE}");if(!r.ok)return;const md=await r.text();if(navigator.clipboard&&navigator.clipboard.writeText){await navigator.clipboard.writeText(md);}else{const ta=document.createElement("textarea");ta.value=md;document.body.appendChild(ta);ta.select();document.execCommand("copy");ta.remove();}copyBtn.textContent="Copied";setTimeout(()=>{copyBtn.textContent="Copy for Agent";},1800);}catch(_){}};}
document.getElementById("toggleCmt").onclick=()=>{drawer.classList.toggle("open");if(drawer.classList.contains("open"))load();};
async function load(){
  const r=await fetch("/"+TOKEN+"/comments");if(!r.ok)return;
  const d=await r.json();list.textContent="";
  (d.threads||[]).forEach(th=>{
    const box=document.createElement("div");box.className="cmt";
    const first=th.messages&&th.messages[0];if(!first)return;
    const m=document.createElement("div");m.className="cmt-meta";m.textContent=(first.authorName||"Visitor")+" · v"+th.version;
    const p=document.createElement("div");p.textContent=first.text;
    box.append(m,p);list.appendChild(box);
  });
}
document.getElementById("cmtForm").onsubmit=async e=>{
  e.preventDefault();
  const n=nameEl.value.trim(),t=textEl.value.trim();if(!n||!t)return;
  try{localStorage.setItem("hi0.lan.guest",n);}catch(_){}
  const r=await fetch("/"+TOKEN+"/comments",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({name:n,text:t})});
  if(r.ok){textEl.value="";load();}
};
</script>
</body></html>`;
}

/**
 * Zero-cloud Local Network (LAN) sharing server for Hi0 Artifacts.
 * Listens ONLY when at least one artifact is actively shared, binds exclusively on private LAN IPv4
 * interfaces, serves read-only sandboxed pages + bundled libs + blobs, and isolates guest feedback
 * inside `visitors.json`.
 */
export class ArtifactLanShareManager {
  private readonly store: ArtifactStore;
  private readonly assets: ArtifactAssetManager;
  private readonly comments: ArtifactCommentsManager;
  private readonly getAgentReference?: (id: string, version?: number) => ResolvedAgentReference | null;
  private readonly activeByArtifact = new Map<string, ActiveLanShare>();
  private readonly activeByToken = new Map<string, ActiveLanShare>();
  private readonly activeByPageKey = new Map<string, ActiveLanShare>();
  private server: Server | null = null;
  private boundPort: number | null = null;
  private startServerPromise: Promise<number> | null = null;

  constructor(deps: {
    store: ArtifactStore;
    assets: ArtifactAssetManager;
    comments: ArtifactCommentsManager;
    getAgentReference?: (id: string, version?: number) => ResolvedAgentReference | null;
  }) {
    this.store = deps.store;
    this.assets = deps.assets;
    this.comments = deps.comments;
    this.getAgentReference = deps.getAgentReference;
  }

  private async ensureServerStarted(): Promise<number> {
    if (this.server && this.boundPort !== null) return this.boundPort;
    if (this.startServerPromise) return this.startServerPromise;

    const startTask = (async () => {
      const srv = createServer((req, res) => {
        void this.handleRequest(req, res).catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          console.error(`[artifact-lan-share] unexpected request error: ${message}`, err);
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
          }
          if (!res.writableEnded) {
            res.end('Internal Server Error');
          }
        });
      });
      await listenServerSafely(srv, 0, '0.0.0.0', {
        subsystem: 'artifact-lan-share',
        operation: 'http-server',
      });
      const addr = srv.address() as AddressInfo | null;
      if (!addr || typeof addr.port !== 'number') {
        const closePromise = new Promise<void>((r) => srv.close(() => r()));
        srv.closeIdleConnections?.();
        srv.closeAllConnections?.();
        await closePromise;
        throw new Error('Failed to bind LAN share port.');
      }
      this.server = srv;
      this.boundPort = addr.port;
      return this.boundPort;
    })().finally(() => {
      if (this.startServerPromise === startTask) {
        this.startServerPromise = null;
      }
    });

    this.startServerPromise = startTask;
    return startTask;
  }

  private async stopServerIfEmpty(): Promise<void> {
    if (this.startServerPromise) {
      await this.startServerPromise.catch(() => undefined);
    }
    if (this.activeByArtifact.size > 0 || !this.server) return;
    const srv = this.server;
    this.server = null;
    this.boundPort = null;
    const closePromise = new Promise<void>((r) => srv.close(() => r()));
    srv.closeIdleConnections?.();
    srv.closeAllConnections?.();
    await closePromise;
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const remoteIp = req.socket.remoteAddress;
    if (!isPrivateRemoteIp(remoteIp)) {
      res.writeHead(404);
      res.end();
      return;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = url.pathname;

    // 1. Offline libraries (`/__hi0_libs/*` & `/a/_libs/*`)
    for (const prefix of [HI0_ARTIFACT_LIBS_PREFIX, COMPAT_ARTIFACT_LIBS_PREFIX]) {
      if (pathname.startsWith(prefix)) {
        if (method !== 'GET' && method !== 'HEAD') {
          res.writeHead(405);
          res.end();
          return;
        }
        const libName = pathname.slice(prefix.length);
        const lib = readArtifactLib(libName, prefix);
        if (!lib) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, {
          'Content-Type': lib.contentType,
          'Content-Length': String(lib.data.byteLength),
          'Access-Control-Allow-Origin': '*',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
          'Cache-Control': 'public, max-age=3600',
        });
        if (method === 'HEAD') res.end();
        else res.end(lib.data);
        return;
      }
    }

    // 2. Shared artifact blobs (`/_blob/<assetId>`) — only for actively LAN-shared artifacts
    if (pathname.startsWith('/_blob/')) {
      const assetId = pathname.slice('/_blob/'.length);
      const resolved = this.assets.resolveBlob(assetId);
      if (!resolved || !this.activeByArtifact.has(resolved.artifactId)) {
        res.writeHead(404);
        res.end();
        return;
      }
      const st = statSync(resolved.absPath);
      res.writeHead(200, {
        'Content-Type': resolved.meta.contentType,
        'Content-Length': String(st.size),
        'Access-Control-Allow-Origin': '*',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        ...(resolved.meta.contentType !== 'application/pdf'
          ? { 'Content-Security-Policy': "sandbox; default-src 'none'" }
          : {}),
      });
      if (method === 'HEAD') res.end();
      else pipeline(createReadStream(resolved.absPath), res, () => {});
      return;
    }

    // 3. Sandboxed page content (`/p/<pageKey>/<file...>`)
    if (pathname.startsWith('/p/')) {
      const rest = pathname.slice('/p/'.length);
      const slash = rest.indexOf('/');
      const pageKey = slash >= 0 ? rest.slice(0, slash) : rest;
      const share = this.activeByPageKey.get(pageKey);
      if (!share) {
        res.writeHead(404);
        res.end();
        return;
      }
      const meta = await this.store.getAsync(share.artifactId);
      const latest = meta ? this.store.getLatestVersion(meta) : null;
      if (!meta || !latest) {
        res.writeHead(404);
        res.end();
        return;
      }
      const rel = slash >= 0 ? rest.slice(slash + 1) || ARTIFACT_PAGE_FILE : ARTIFACT_PAGE_FILE;
      const lowerRel = rel.toLowerCase();
      if (
        this.getAgentReference &&
        (lowerRel === ARTIFACT_REFERENCE_FILE ||
          lowerRel === ARTIFACT_REFERENCE_ALIAS ||
          (rel === ARTIFACT_PAGE_FILE && acceptsMarkdown(req.headers.accept)))
      ) {
        const resolvedRef = this.getAgentReference(share.artifactId, latest.n);
        if (resolvedRef) {
          const mdBuf = Buffer.from(resolvedRef.markdown, 'utf8');
          res.writeHead(200, {
            'Content-Type': 'text/markdown; charset=utf-8',
            'Content-Length': String(mdBuf.byteLength),
            'Access-Control-Allow-Origin': '*',
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'no-referrer',
            'Vary': 'Accept',
            'X-Markdown-Tokens': String(resolvedRef.tokens),
            'Content-Signal': ARTIFACT_CONTENT_SIGNAL,
            'X-Hi0-Agent-Reference': resolvedRef.explicit ? 'authored' : 'synthesized',
            'Cache-Control': 'no-store',
          });
          if (method === 'HEAD') res.end();
          else res.end(mdBuf);
          return;
        }
      }
      const resolved = await this.store.resolveVersionFileAsync(share.artifactId, latest.n, rel);
      if (!resolved.ok) {
        res.writeHead(404);
        res.end();
        return;
      }
      const buildLanPageHeaders = (
        contentType: string,
        contentLength: number,
      ): Record<string, string> => ({
        'Content-Type': contentType,
        'Content-Length': String(contentLength),
        'Access-Control-Allow-Origin': '*',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Cache-Control': 'no-store',
        'Content-Security-Policy':
          "sandbox allow-scripts allow-forms allow-modals allow-popups allow-downloads allow-pointer-lock; default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob:; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' data: blob:; connect-src 'self' data: blob:;",
      });

      if (rel === ARTIFACT_PAGE_FILE) {
        const rawHtml = await readFile(resolved.absPath, 'utf8');
        const injected = injectArtifactRuntime(rawHtml, {
          artifactId: share.artifactId,
          version: latest.n,
          apiBase: '',
          pageToken: '',
          capabilities: {},
          theme: 'dark',
          readOnlyShare: true,
        });
        const outBuf = Buffer.from(injected, 'utf8');
        res.writeHead(200, buildLanPageHeaders('text/html; charset=utf-8', outBuf.byteLength));
        if (method === 'HEAD') res.end();
        else res.end(outBuf);
        return;
      }

      if (isTranspilableArtifactScript(rel)) {
        const rawBuf = await readFile(resolved.absPath);
        const compiled = transformArtifactScript(rel, rawBuf.toString('utf8'));
        const outBuf = compiled.ok ? Buffer.from(compiled.code, 'utf8') : rawBuf;
        const ct = compiled.ok ? 'text/javascript; charset=utf-8' : lookupMime(rel);
        res.writeHead(200, buildLanPageHeaders(ct, outBuf.byteLength));
        if (method === 'HEAD') res.end();
        else res.end(outBuf);
        return;
      }

      res.writeHead(200, buildLanPageHeaders(lookupMime(rel), resolved.size));
      if (method === 'HEAD') {
        res.end();
        return;
      }
      pipeline(createReadStream(resolved.absPath), res, (err) => {
        if (err && !res.destroyed) {
          res.destroy();
        }
      });
      return;
    }

    // 4. Viewer shell (`/<token>/`) and guest comments (`/<token>/comments`)
    const segs = pathname.replace(/^\/+|\/+$/g, '').split('/');
    const token = segs[0] ?? '';
    const share = this.activeByToken.get(token);
    if (!share) {
      res.writeHead(404);
      res.end();
      return;
    }
    const meta = await this.store.getAsync(share.artifactId);
    const latest = meta ? this.store.getLatestVersion(meta) : null;
    if (!meta || !latest) {
      res.writeHead(404);
      res.end();
      return;
    }

    if (segs.length === 1) {
      if (this.getAgentReference && acceptsMarkdown(req.headers.accept)) {
        const resolvedRef = this.getAgentReference(share.artifactId, latest.n);
        if (resolvedRef) {
          const mdBuf = Buffer.from(resolvedRef.markdown, 'utf8');
          res.writeHead(200, {
            'Content-Type': 'text/markdown; charset=utf-8',
            'Content-Length': String(mdBuf.byteLength),
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'no-referrer',
            'Vary': 'Accept',
            'X-Markdown-Tokens': String(resolvedRef.tokens),
            'Content-Signal': ARTIFACT_CONTENT_SIGNAL,
            'X-Hi0-Agent-Reference': resolvedRef.explicit ? 'authored' : 'synthesized',
            'Cache-Control': 'no-store',
          });
          if (method === 'HEAD') res.end();
          else res.end(mdBuf);
          return;
        }
      }
      const html = buildLanViewerShellHtml(meta.title, `/p/${share.pageKey}/`, share.token);
      const buf = Buffer.from(html, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': String(buf.byteLength),
        'Vary': 'Accept',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
      });
      if (method === 'HEAD') res.end();
      else res.end(buf);
      return;
    }

    if (
      segs.length === 2 &&
      (segs[1] === ARTIFACT_REFERENCE_FILE || segs[1] === ARTIFACT_REFERENCE_ALIAS) &&
      (method === 'GET' || method === 'HEAD') &&
      this.getAgentReference
    ) {
      const resolvedRef = this.getAgentReference(share.artifactId, latest.n);
      if (!resolvedRef) {
        res.writeHead(404);
        res.end();
        return;
      }
      const mdBuf = Buffer.from(resolvedRef.markdown, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/markdown; charset=utf-8',
        'Content-Length': String(mdBuf.byteLength),
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Vary': 'Accept',
        'X-Markdown-Tokens': String(resolvedRef.tokens),
        'Content-Signal': ARTIFACT_CONTENT_SIGNAL,
        'X-Hi0-Agent-Reference': resolvedRef.explicit ? 'authored' : 'synthesized',
        'Cache-Control': 'no-store',
      });
      if (method === 'HEAD') res.end();
      else res.end(mdBuf);
      return;
    }

    if (segs.length === 2 && segs[1] === 'comments') {
      if (method === 'GET') {
        const threads = this.comments
          .list(share.artifactId, { includeVisitors: true })
          .filter((t) => t.visitor);
        const body = JSON.stringify({ ok: true, threads });
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': String(Buffer.byteLength(body)),
          'Cache-Control': 'no-store',
        });
        res.end(body);
        return;
      }
      if (method === 'POST') {
        const chunks: Buffer[] = [];
        let total = 0;
        for await (const ch of req) {
          const b = Buffer.isBuffer(ch) ? ch : Buffer.from(ch);
          total += b.byteLength;
          if (total > 16 * 1024) {
            res.writeHead(413);
            res.end();
            return;
          }
          chunks.push(b);
        }
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            name?: string;
            text?: string;
          };
          const thread = this.comments.create(share.artifactId, {
            version: latest.n,
            author: 'visitor',
            authorName: typeof parsed.name === 'string' ? parsed.name : 'Visitor',
            text: typeof parsed.text === 'string' ? parsed.text : '',
          });
          const body = JSON.stringify({ ok: true, thread });
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': String(Buffer.byteLength(body)),
          });
          res.end(body);
        } catch (err) {
          const body = JSON.stringify({ ok: false, error: (err as Error).message });
          res.writeHead(400, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': String(Buffer.byteLength(body)),
          });
          res.end(body);
        }
        return;
      }
    }

    res.writeHead(404);
    res.end();
  }

  isShared(artifactId: string): boolean {
    return this.boundPort !== null && this.activeByArtifact.has(artifactId);
  }

  getState(artifactId: string): ArtifactLanShareState {
    const share = this.activeByArtifact.get(artifactId);
    if (!share || this.boundPort === null) {
      return { shared: false, artifactId };
    }
    const ips = pickPrivateLanIPv4Addresses();
    const urls = ips.map((ip) => `http://${ip}:${this.boundPort}/${share.token}/`);
    const primaryUrl = urls[0] ?? `http://127.0.0.1:${this.boundPort}/${share.token}/`;
    return {
      shared: true,
      artifactId,
      token: share.token,
      port: this.boundPort,
      urls,
      primaryUrl,
      startedAt: share.startedAt,
      qrSvg: renderUrlQrSvg(primaryUrl),
    };
  }

  async share(artifactId: string): Promise<ArtifactLanShareState> {
    if (!(await this.store.getAsync(artifactId))) {
      return { shared: false, artifactId, reason: 'Artifact not found' };
    }
    const existing = this.activeByArtifact.get(artifactId);
    if (existing) {
      return this.getState(artifactId);
    }
    const ips = pickPrivateLanIPv4Addresses();
    if (ips.length === 0) {
      return {
        shared: false,
        artifactId,
        reason: 'No private LAN IPv4 interface detected on this machine.',
      };
    }
    await this.ensureServerStarted();
    const existingAfterStart = this.activeByArtifact.get(artifactId);
    if (existingAfterStart) {
      return this.getState(artifactId);
    }
    const entry: ActiveLanShare = {
      artifactId,
      token: randomBytes(20).toString('hex'),
      pageKey: randomBytes(16).toString('hex'),
      startedAt: Date.now(),
    };
    this.activeByArtifact.set(artifactId, entry);
    this.activeByToken.set(entry.token, entry);
    this.activeByPageKey.set(entry.pageKey, entry);
    return this.getState(artifactId);
  }

  async unshare(artifactId: string): Promise<ArtifactLanShareState> {
    const existing = this.activeByArtifact.get(artifactId);
    if (existing) {
      this.activeByArtifact.delete(artifactId);
      this.activeByToken.delete(existing.token);
      this.activeByPageKey.delete(existing.pageKey);
      await this.stopServerIfEmpty();
    }
    return { shared: false, artifactId };
  }

  async close(): Promise<void> {
    this.activeByArtifact.clear();
    this.activeByToken.clear();
    this.activeByPageKey.clear();
    await this.stopServerIfEmpty();
  }
}
